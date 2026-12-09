# Text In Church connector for Claude

A small remote MCP server that lets Claude read your Text In Church (TIC) groups, contacts and messages, and send a text to a group or one person when you approve it. It runs as one Supabase Edge Function on your own Supabase, so your TIC key never leaves your account.

The server never sends on its own. A text goes out only when Claude calls a send tool, sending is off until you switch it on, and group sends can be locked to the Plug groups you name.

## What's in this folder

- `supabase/functions/tic-mcp/index.ts`: the whole connector, one file, no outside libraries
- `supabase/config.toml`: turns off Supabase's JWT check for this one function (the function checks its own secret instead)
- `DEPLOY.md`: step-by-step setup for Kev

## Tools Claude gets

Read only:
- `whoami`: checks the connection; shows the TIC user, account time zone, texting registration status, and whether sending is on
- `list_groups`: group ids and names, with a search
- `list_group_members`: who is in a group, and how many can actually get a text
- `find_contacts`: search people by name, phone or email
- `list_messages`: recent messages, by group or person, with delivery status
- `get_message`: one message and its status
- `preview_text_to_group`: sends nothing; shows the group, how many people it reaches and roughly how many SMS segments it uses

Sends (marked destructive, so Claude asks before using them):
- `send_text_to_group`
- `send_text_to_contact`

Both take an optional `send_time` ("YYYY-MM-DD HH:MM:SS") to schedule instead of sending now.

## Secrets

Set these in Supabase (Edge Functions > Secrets). Never put them in the code or in a chat.

| Name | Needed | What it is |
|---|---|---|
| `TIC_API_KEY` | yes | Your TIC personal API key (TIC > Account Settings > Developer API) |
| `MCP_SECRET` | yes | A random string of 32+ letters and numbers. It goes in the connector link. The function refuses to run with one shorter than 24 |
| `TIC_SENDING_ENABLED` | no | `true` switches the two send tools on. Leave it unset while you test |
| `TIC_ALLOWED_GROUP_IDS` | no | Comma-separated TIC group ids that group sends may go to, e.g. Plug Youth and Plug Parents. Every other group is refused |
| `TIC_CONNECTION_ID` | no | The TIC phone number id to send from, if you have more than one. TIC picks the default otherwise |

## How Claude gets in

Claude custom connectors can't send a custom header on most accounts, so the secret rides in the link:

`https://<project-ref>.supabase.co/functions/v1/tic-mcp/<MCP_SECRET>`

Anyone with that link can use the connector, so treat it like a password. If it ever leaks, change `MCP_SECRET` in Supabase and update the link in Claude. If your account ever shows a "Request headers" option when adding a connector, you can instead use the plain link and send `Authorization: Bearer <MCP_SECRET>`; the function accepts either.

Wrong or missing secret gets a plain 404.

## What the TIC docs don't settle

Built only from the documented API (https://api-docs.textinchurch.com/). These points weren't spelled out, so the first test will confirm them:

- **List shape**: the reference documents each record's fields but not whether lists come back as a bare array or wrapped. The code accepts either.
- **How send parameters are passed**: the overview says form-encoded bodies; the message reference lists the fields without saying body or query. The code sends a form body. If your first test send fails saying a field like `msg_type` is missing, that's the cause and it's a one-line change.
- **Time zone for `send_time`**: not stated. Most likely your TIC account's time zone, which `whoami` shows. Schedule one test text to yourself first.
- **Rate limits**: not documented.
- **Opt-outs**: TIC records a failed receipt for anyone with no valid phone; the preview counts people with a phone who haven't opted out, but TIC itself decides who actually gets it.

## Local test

With Deno installed:

```
MCP_SECRET=<a long test secret> TIC_API_KEY=<key> deno run --allow-net --allow-env supabase/functions/tic-mcp/index.ts
```

Then POST MCP JSON-RPC to `http://localhost:8000/<secret>`. It was checked against a stand-in for the TIC API (not the real one): wrong secret 404, initialize, tools/list, reads, send blocked while disabled, send blocked to a group outside the allowed list, bad time refused, form body and bearer key sent correctly, API tokens from `getMe` never echoed.
