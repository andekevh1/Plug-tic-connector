# Setting up the Text In Church connector

About 15 minutes, all in your browser. Nothing here needs code.

## Before you start

- **Which Supabase project**: if you can open Tend's project at supabase.com/dashboard, you can use it. If Tend runs on Lovable Cloud and you can't open it there, make a new free project at supabase.com (call it something like "plug-connectors"). A separate project also keeps your TIC key apart from Tend's data, which is the cleaner choice either way.
- **Your TIC API key**: in Text In Church, Account Settings > Developer API > create a key. Keep that tab open; you'll paste it into Supabase, never into a chat.
- **A secret for the link**: 32 or more random letters and numbers, no symbols. On a Mac, open Terminal and run `openssl rand -hex 32`, or use your password manager's generator.

## 1. Create the function

1. In the Supabase dashboard, open the project and go to **Edge Functions**.
2. Choose **Deploy a new function**, then **Via Editor**.
3. Name it exactly `tic-mcp`.
4. Delete the sample code and paste in everything from `supabase/functions/tic-mcp/index.ts`.
5. Deploy.
6. Open the function's settings and turn **off** JWT verification ("Enforce JWT verification" or similar). Claude can't send a Supabase login token; the function checks its own secret instead. If this stays on, Claude gets a 401.

(Or deploy from GitHub: put this folder at the root of a GitHub repo, then in Supabase open **Project Settings > Integrations > GitHub**, connect the repo, set the working directory to `.`, and turn on **Deploy to production**. Every push to the main branch then deploys `tic-mcp`, and `supabase/config.toml` turns JWT verification off for you, so you can skip step 6.)

(If you'd rather use the Supabase CLI: copy this folder into your Supabase project folder and run `supabase functions deploy tic-mcp --no-verify-jwt`.)

## 2. Add the secrets

In **Edge Functions > Secrets**, add:

- `TIC_API_KEY`: your TIC key
- `MCP_SECRET`: the random string you made

Leave `TIC_SENDING_ENABLED` off for now. You'll test reading first.

## 3. Point Claude at it

Your connector link is:

`https://<project-ref>.supabase.co/functions/v1/tic-mcp/<MCP_SECRET>`

`<project-ref>` is in the function's URL on its Supabase page (or Project Settings > General). Treat the full link like a password.

In Claude, go to **Settings > Connectors** (Connections in Claude Duet), remove the Text In Church connector that isn't connecting, and add a custom connector with the new link. Leave the OAuth fields empty.

## 4. Test it, reading only

Ask Claude: "Check my Text In Church connection" (runs `whoami`), then "List my Text In Church groups." You should see your name, account time zone and groups.

Note the ids of the Plug groups you want texts to go to (youth, parents).

## 5. Turn on sending

Back in Supabase secrets, add:

- `TIC_ALLOWED_GROUP_IDS`: those group ids, comma-separated, e.g. `1234,5678`
- `TIC_SENDING_ENABLED`: `true`

In Claude's connector settings, set the two send tools to **Needs approval** if your account offers per-tool permissions, so every send shows you a confirm button too.

First real send: ask Claude to text **just you**, so you can check it arrives, shows the right number, and any scheduled time lands in your time zone.

## Things to check

- **Text costs**: the TIC API itself is free on any plan, but every text it sends uses your TIC message credits the same as sending from the app. A long text or one with emoji can count as 2 or more segments per person; the preview tool shows the estimate. Check your plan's monthly credits and overage rate.
- **Texting registration**: carriers require churches to be registered (10DLC) to send texts. `whoami` shows the status; if it isn't approved, sends may fail.
- **Supabase free plan**: plenty for this (it allows hundreds of thousands of function calls a month). Free projects can pause after a week with no activity; if that happens, restore it from the dashboard.
- **Turning it off**: set `TIC_SENDING_ENABLED` to `false` (or delete it) and the send tools stop working right away. Changing `MCP_SECRET` cuts Claude off entirely.
