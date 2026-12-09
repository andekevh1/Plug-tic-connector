// Text In Church MCP connector for Claude
// A remote MCP server (Streamable HTTP, stateless JSON responses) that runs as
// a single Supabase Edge Function. No external imports, so it can be pasted
// straight into the Supabase dashboard editor.
//
// Secrets (Supabase > Edge Functions > Secrets):
//   TIC_API_KEY            required. Your Text In Church personal API key.
//   MCP_SECRET             required. A long random string. Claude must present it.
//   TIC_SENDING_ENABLED    optional. "true" turns the two send tools on. Default off.
//   TIC_ALLOWED_GROUP_IDS  optional. Comma-separated TIC group ids that group sends
//                          may go to (e.g. your Plug youth + Plug parents groups).
//                          If set, every other group is refused.
//   TIC_CONNECTION_ID      optional. TIC phone number (connection) id to send from.
//
// The server never sends anything on its own. A text goes out only when Claude
// calls send_text_to_group or send_text_to_contact, and only if sending is enabled.

const TIC_BASE = "https://api.textinchurch.com/API/1_0/";
const SERVER_NAME = "text-in-church";
const SERVER_VERSION = "1.0.0";
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_SMS_CHARS = 1600;

const env = (k: string) => (Deno.env.get(k) ?? "").trim();

// ---------------------------------------------------------------------------
// Auth: accept the secret as a header (Authorization: Bearer <secret>, or
// x-api-key) when the connector can send one, or as a path segment
// (.../tic-mcp/<secret>) for Claude custom connectors that take only a URL.
// ---------------------------------------------------------------------------
function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) {
    diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  }
  return diff === 0;
}

function isAuthorized(req: Request): boolean {
  const secret = env("MCP_SECRET");
  if (secret.length < 24) {
    // Logged for setup troubleshooting; never logs the value.
    console.warn(`MCP_SECRET is ${secret ? `only ${secret.length} characters` : "not set"}; refusing all requests.`);
    return false; // refuse to run with a weak or missing secret
  }
  const auth = req.headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("bearer ") && timingSafeEqual(auth.slice(7).trim(), secret)) {
    return true;
  }
  const apiKey = req.headers.get("x-api-key") ?? "";
  if (apiKey && timingSafeEqual(apiKey.trim(), secret)) return true;
  const segments = new URL(req.url).pathname.split("/").filter(Boolean);
  const ok = segments.some((s) => {
    let seg = s;
    try { seg = decodeURIComponent(s); } catch { /* keep raw */ }
    return timingSafeEqual(seg, secret);
  });
  if (!ok) {
    const last = segments[segments.length - 1] ?? "";
    console.warn(`Rejected request: link secret is ${last.length} characters, MCP_SECRET is ${secret.length}; they don't match.`);
  }
  return ok;
}

// ---------------------------------------------------------------------------
// Text In Church API client
// Docs: https://api-docs.textinchurch.com/ (bearer key, form-encoded bodies, JSON out)
// ---------------------------------------------------------------------------
type Params = Record<string, string | number | boolean | undefined | null>;

function cleanParams(p: Params): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) {
    if (v === undefined || v === null || v === "") continue;
    out[k] = typeof v === "boolean" ? (v ? "1" : "0") : String(v);
  }
  return out;
}

async function tic(method: "GET" | "POST", endpoint: string, params: Params = {}): Promise<unknown> {
  const key = env("TIC_API_KEY");
  if (!key) throw new Error("TIC_API_KEY is not set in the Supabase function secrets.");
  const p = cleanParams(params);
  let url = TIC_BASE + endpoint; // endpoint names are case-sensitive
  const init: RequestInit = {
    method,
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  };
  if (method === "GET") {
    const qs = new URLSearchParams(p).toString();
    if (qs) url += "?" + qs;
  } else {
    (init.headers as Record<string, string>)["Content-Type"] = "application/x-www-form-urlencoded";
    init.body = new URLSearchParams(p).toString();
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`Text In Church returned non-JSON (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  const err = (data as { error?: { msg?: string; code?: number } } | null)?.error;
  if (!res.ok || err) {
    const msg = err?.msg ?? `HTTP ${res.status}`;
    throw new Error(`Text In Church error on ${endpoint}: ${msg}${err?.code ? ` (code ${err.code})` : ""}`);
  }
  return data;
}

// The reference documents each record's fields but not whether lists come back
// as a bare array or wrapped in a key, so accept any of those shapes.
function asList(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data as Record<string, unknown>[];
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    for (const v of Object.values(obj)) {
      if (Array.isArray(v) && v.every((x) => x && typeof x === "object")) {
        return v as Record<string, unknown>[];
      }
    }
    const vals = Object.values(obj);
    if (vals.length && vals.every((x) => x && typeof x === "object" && !Array.isArray(x))) {
      return vals as Record<string, unknown>[]; // keyed by id
    }
    return [obj];
  }
  return [];
}

function pick(o: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== "") out[k] = o[k];
  return out;
}

const GROUP_FIELDS = ["group_id", "hash", "group_name", "group_type", "group_keyword", "group_is_shared", "group_syncing", "group_sync_last_count", "counts"];
const CONTACT_FIELDS = ["contact_id", "hash", "contact_first_name", "contact_last_name", "primary_phone", "contact_email", "contact_optout_sms", "contact_active", "contact_is_child"];
const MESSAGE_FIELDS = ["msg_id", "hash", "msg_name", "msg_type", "recipient_type", "recipient_id", "msg_content", "msg_send_time", "msg_sent", "msg_incoming", "rcp_status", "rcp_notes", "contact_id"];

// SMS segment estimate so Kev can see roughly what a send costs before approving.
const GSM7 = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM7_EXT = "^{}\\[~]|€";
function smsSegments(text: string): { encoding: string; segments: number } {
  let units = 0;
  let gsm = true;
  for (const ch of text) {
    if (GSM7.includes(ch)) units += 1;
    else if (GSM7_EXT.includes(ch)) units += 2;
    else { gsm = false; break; }
  }
  if (gsm) return { encoding: "GSM-7", segments: units <= 160 ? 1 : Math.ceil(units / 153) };
  const n = [...text].length;
  return { encoding: "Unicode (emoji or special characters)", segments: n <= 70 ? 1 : Math.ceil(n / 67) };
}

function validateMessage(message: unknown): string {
  if (typeof message !== "string" || !message.trim()) throw new Error("message is required.");
  if ([...message].length > MAX_SMS_CHARS) throw new Error(`message is longer than ${MAX_SMS_CHARS} characters.`);
  return message;
}

function validateSendTime(t: unknown): string | undefined {
  if (t === undefined || t === null || t === "") return undefined;
  if (typeof t !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(t)) {
    throw new Error('send_time must look like "YYYY-MM-DD HH:MM:SS".');
  }
  return t;
}

function allowedGroups(): string[] {
  return env("TIC_ALLOWED_GROUP_IDS").split(",").map((s) => s.trim()).filter(Boolean);
}

function requireSending() {
  if (env("TIC_SENDING_ENABLED").toLowerCase() !== "true") {
    throw new Error("Sending is turned off on this connector. Set the TIC_SENDING_ENABLED secret to true in Supabase to allow it.");
  }
}

async function groupMembers(groupId: string) {
  const contacts = asList(await tic("GET", "contact.php", { group_id: groupId, limit: 1500 }));
  const reachable = contacts.filter(
    (c) => c.primary_phone && String(c.contact_optout_sms ?? "0") !== "1" && String(c.contact_active ?? "1") !== "0",
  );
  return { contacts, reachable };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  run: (args: Record<string, unknown>) => Promise<unknown>;
};

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const SEND = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

const tools: Tool[] = [
  {
    name: "whoami",
    title: "Check the Text In Church connection",
    description: "Returns the Text In Church user the API key belongs to, plus whether sending is enabled on this connector. Use it to test the connection.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ,
    run: async () => {
      const raw = ((await tic("GET", "getMe.php")) ?? {}) as Record<string, unknown>;
      // Field names are documented; nesting isn't, so flatten user/account objects if present.
      const me = { ...raw, ...((raw.user as object) ?? {}), ...((raw.account as object) ?? {}) } as Record<string, unknown>;
      return {
        // Only a few safe fields: getMe also returns tokens, which must never be echoed.
        user: pick(me, ["user_id", "user_first_name", "user_last_name", "account_id", "account_name", "account_timezone", "account_10dlc_campaign_status"]),
        sending_enabled: env("TIC_SENDING_ENABLED").toLowerCase() === "true",
        allowed_group_ids: allowedGroups(),
      };
    },
  },
  {
    name: "list_groups",
    title: "List Text In Church groups",
    description: "Lists Text In Church groups (id and name). Optionally filter by a search term. Use this to find the group_id for a send.",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Part of a group name to search for." },
        limit: { type: "integer", minimum: 1, maximum: 1500, default: 100 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    annotations: READ,
    run: async (a) => {
      const groups = asList(await tic("GET", "group.php", {
        search: a.search as string, limit: (a.limit as number) ?? 100, offset: a.offset as number, load_counts: 1,
      }));
      return { count: groups.length, groups: groups.map((g) => pick(g, GROUP_FIELDS)) };
    },
  },
  {
    name: "list_group_members",
    title: "List the people in a group",
    description: "Lists contacts in one Text In Church group, and how many of them can get a text (have a phone, not opted out, not archived).",
    inputSchema: {
      type: "object",
      properties: { group_id: { type: "string", description: "The group's id from list_groups." } },
      required: ["group_id"],
      additionalProperties: false,
    },
    annotations: READ,
    run: async (a) => {
      const { contacts, reachable } = await groupMembers(String(a.group_id));
      return {
        group_id: a.group_id,
        members: contacts.length,
        reachable_by_text: reachable.length,
        contacts: contacts.map((c) => pick(c, CONTACT_FIELDS)),
        note: contacts.length >= 1500 ? "Text In Church caps results at 1500, so the list may be cut short." : undefined,
      };
    },
  },
  {
    name: "find_contacts",
    title: "Find contacts",
    description: "Searches Text In Church contacts by name, phone or email.",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Name, phone number or email to match." },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 25 },
      },
      required: ["search"],
      additionalProperties: false,
    },
    annotations: READ,
    run: async (a) => {
      const contacts = asList(await tic("GET", "contact.php", { search: a.search as string, limit: (a.limit as number) ?? 25 }));
      return { count: contacts.length, contacts: contacts.map((c) => pick(c, CONTACT_FIELDS)) };
    },
  },
  {
    name: "list_messages",
    title: "List recent messages",
    description: "Lists messages in Text In Church, newest first, optionally only those sent to one group or one contact. Use it to check what already went out before sending, and to see delivery status.",
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string" },
        contact_id: { type: "string" },
        incoming: { type: "boolean", description: "true for replies people sent in, false for outgoing." },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 20 },
      },
      additionalProperties: false,
    },
    annotations: READ,
    run: async (a) => {
      const msgs = asList(await tic("GET", "message.php", {
        group_id: a.group_id as string,
        contact_id: a.contact_id as string,
        msg_incoming: a.incoming === undefined ? undefined : (a.incoming ? 1 : 0),
        limit: (a.limit as number) ?? 20,
        sort_dir: "DESC",
      }));
      return { count: msgs.length, messages: msgs.map((m) => pick(m, MESSAGE_FIELDS)) };
    },
  },
  {
    name: "get_message",
    title: "Get one message and its status",
    description: "Gets one message by its hash (returned by a send), including whether it has been handed to the carrier.",
    inputSchema: {
      type: "object",
      properties: { hash: { type: "string" } },
      required: ["hash"],
      additionalProperties: false,
    },
    annotations: READ,
    run: async (a) => {
      const msgs = asList(await tic("GET", "message.php", { hash: a.hash as string }));
      return { messages: msgs.map((m) => pick(m, MESSAGE_FIELDS)) };
    },
  },
  {
    name: "preview_text_to_group",
    title: "Preview a group text (sends nothing)",
    description: "Sends nothing. Shows who a group text would reach and roughly how many SMS segments it uses, so the minister can approve it. Call this before send_text_to_group and show the result to the user.",
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string" },
        message: { type: "string" },
      },
      required: ["group_id", "message"],
      additionalProperties: false,
    },
    annotations: READ,
    run: async (a) => {
      const message = validateMessage(a.message);
      const gid = String(a.group_id);
      const allow = allowedGroups();
      // group.php documents no group_id filter, so list groups and match by id.
      const groups = asList(await tic("GET", "group.php", { limit: 1500 })).filter((g) => String(g.group_id) === gid);
      const { contacts, reachable } = await groupMembers(gid);
      const seg = smsSegments(message);
      return {
        group_id: gid,
        group_name: groups[0]?.group_name ?? "(name not returned)",
        allowed_on_this_connector: allow.length === 0 || allow.includes(gid),
        sending_enabled: env("TIC_SENDING_ENABLED").toLowerCase() === "true",
        members: contacts.length,
        reachable_by_text: reachable.length,
        characters: [...message].length,
        encoding: seg.encoding,
        segments_per_person: seg.segments,
        estimated_total_segments: seg.segments * reachable.length,
        message,
        note: "Variables like {FIRST_NAME} are filled in by Text In Church, so real length per person can differ.",
      };
    },
  },
  {
    name: "send_text_to_group",
    title: "SEND a text to a whole group",
    description: "SENDS a real SMS to every member of a Text In Church group. Only call this after the user has seen the exact message and the group (use preview_text_to_group) and said yes in this conversation. Never call it on your own initiative, never retry it without first checking list_messages, and never use it for a group the user did not name.",
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string" },
        message: { type: "string", description: "Exact text to send. May use Text In Church variables such as {FIRST_NAME}." },
        send_time: { type: "string", description: 'Optional. Schedule for later, "YYYY-MM-DD HH:MM:SS". Omit to send now.' },
        name: { type: "string", description: "Optional label for the message in Text In Church." },
      },
      required: ["group_id", "message"],
      additionalProperties: false,
    },
    annotations: SEND,
    run: async (a) => {
      requireSending();
      const message = validateMessage(a.message);
      const sendTime = validateSendTime(a.send_time);
      const gid = String(a.group_id);
      const allow = allowedGroups();
      if (allow.length && !allow.includes(gid)) {
        throw new Error(`Group ${gid} is not in TIC_ALLOWED_GROUP_IDS, so this connector will not send to it.`);
      }
      const res = (await tic("POST", "message.php", {
        msg_type: "sms",
        recipient_type: "group",
        recipient_id: gid,
        msg_content: message,
        msg_send_time: sendTime,
        msg_name: a.name as string,
        connection_id: env("TIC_CONNECTION_ID"),
      })) as Record<string, unknown>;
      return { result: sendTime ? "scheduled" : "submitted", message: pick(res ?? {}, MESSAGE_FIELDS) };
    },
  },
  {
    name: "send_text_to_contact",
    title: "SEND a text to one person",
    description: "SENDS a real SMS to one Text In Church contact. Only call this after the user has seen the exact message and the person and said yes in this conversation. Never call it on your own initiative, and never retry it without first checking list_messages.",
    inputSchema: {
      type: "object",
      properties: {
        contact_id: { type: "string" },
        message: { type: "string" },
        send_time: { type: "string", description: 'Optional. "YYYY-MM-DD HH:MM:SS". Omit to send now.' },
        name: { type: "string" },
      },
      required: ["contact_id", "message"],
      additionalProperties: false,
    },
    annotations: SEND,
    run: async (a) => {
      requireSending();
      const message = validateMessage(a.message);
      const sendTime = validateSendTime(a.send_time);
      const res = (await tic("POST", "message.php", {
        msg_type: "sms",
        recipient_type: "contact",
        recipient_id: String(a.contact_id),
        msg_content: message,
        msg_send_time: sendTime,
        msg_name: a.name as string,
        connection_id: env("TIC_CONNECTION_ID"),
      })) as Record<string, unknown>;
      return { result: sendTime ? "scheduled" : "submitted", message: pick(res ?? {}, MESSAGE_FIELDS) };
    },
  },
];

// ---------------------------------------------------------------------------
// MCP JSON-RPC over Streamable HTTP (stateless, JSON responses, no SSE)
// ---------------------------------------------------------------------------
type RpcReq = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> };

function rpcResult(id: RpcReq["id"], result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id: RpcReq["id"], code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function handleRpc(msg: RpcReq): Promise<unknown | null> {
  const isNotification = msg.id === undefined;
  try {
    switch (msg.method) {
      case "initialize": {
        const asked = String(msg.params?.protocolVersion ?? "");
        return rpcResult(msg.id, {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, title: "Text In Church", version: SERVER_VERSION },
          instructions:
            "Text In Church tools for The Plug youth ministry. Read tools are safe. send_text_to_group and send_text_to_contact send real texts: use them only after the user approves the exact message and recipients in the conversation, and preview group texts first.",
        });
      }
      case "ping":
        return rpcResult(msg.id, {});
      case "tools/list":
        return rpcResult(msg.id, {
          tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })),
        });
      case "tools/call": {
        const name = String(msg.params?.name ?? "");
        const tool = tools.find((t) => t.name === name);
        if (!tool) return rpcError(msg.id, -32602, `Unknown tool: ${name}`);
        try {
          const out = await tool.run((msg.params?.arguments as Record<string, unknown>) ?? {});
          return rpcResult(msg.id, {
            content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
            structuredContent: out,
          });
        } catch (e) {
          return rpcResult(msg.id, { content: [{ type: "text", text: (e as Error).message }], isError: true });
        }
      }
      default:
        if (isNotification) return null; // e.g. notifications/initialized
        return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (e) {
    return isNotification ? null : rpcError(msg.id, -32603, (e as Error).message);
  }
}

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };

Deno.serve(async (req) => {
  // Unknown callers get a plain 404, not a 401, so nothing advertises that a server is here
  // (and Claude doesn't go looking for an OAuth sign-in this server doesn't offer).
  if (!isAuthorized(req)) return new Response("Not found", { status: 404 });

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Use POST (MCP Streamable HTTP)." }), {
      status: 405,
      headers: { ...JSON_HEADERS, Allow: "POST" },
    });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify(rpcError(null, -32700, "Parse error")), { status: 400, headers: JSON_HEADERS });
  }

  const batch = Array.isArray(body);
  const msgs = (batch ? body : [body]) as RpcReq[];
  const replies = (await Promise.all(msgs.map(handleRpc))).filter((r) => r !== null);

  if (replies.length === 0) return new Response(null, { status: 202 });
  return new Response(JSON.stringify(batch ? replies : replies[0]), { status: 200, headers: JSON_HEADERS });
});
