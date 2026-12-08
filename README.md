# Jarvis Mail

A private Claude connector (remote MCP server on Cloudflare Workers) that reads
several Gmail / Google Workspace mailboxes side by side, like the iPhone Mail
app, with no forwarding. Each mailbox signs in separately; drafts are saved in
that mailbox's own Drafts folder, so they go out from the right address when
you press Send yourself.

## What it can and cannot do

| Tool | What it does |
|---|---|
| `list_accounts` | Lists linked mailboxes and their short labels |
| `search_email` | Gmail search syntax across one, several or all mailboxes |
| `read_email` | Full text of one message (attachments listed by name) |
| `read_thread` | A whole conversation |
| `create_draft` | Saves a plain-text draft (new or reply / reply-all) in the chosen mailbox and returns a one-time approval link |
| `request_send` | Returns a fresh approval link for an existing draft (e.g. one you edited) |

## Approve-to-send

Claude never sends. It saves a draft and hands you a link (valid 72 hours,
single use). Opening it requires your Google sign-in; the page shows the exact
From / To / Cc / Bcc / Subject / body, with a red warning if any recipient is in
`STRATEGIC_DOMAINS`. Only pressing **Send now** sends, and only if the draft is
unchanged since the page loaded. Each send is logged in KV (`sent:*`, 180 days).

Every Gmail call passes through an allowlist (`src/gmail.ts`, `assertAllowed`)
that permits only read endpoints, draft creation and reading. `drafts/send` is
reachable only with an `ApprovedSend` value, which only `src/approve.ts`
creates after the checks above; a test asserts the MCP layer never references
it. Delete, trash, modify, labels, forwarding and settings are unreachable.

## Security model

- Claude connects with OAuth 2.1 (`@cloudflare/workers-oauth-provider`). The
  consent step ends in a Google sign-in, and only addresses in `OWNER_EMAILS`
  are accepted.
- Mailboxes are linked on `/accounts` (owner sign-in required). Google refresh
  tokens are AES-256-GCM encrypted in Workers KV with a key derived from the
  `MASTER_KEY` secret; nothing is logged.
- Unlinking a mailbox deletes its token and revokes it at Google.
- Scopes requested per mailbox: `gmail.readonly`, `gmail.compose` (needed for
  drafts), `openid`, `email`.

## Develop

```sh
npm install
npm test          # unit + MCP tests (no network)
npm run typecheck
npx wrangler dev  # needs a .dev.vars file, see SETUP.md
```

See [SETUP.md](SETUP.md) to deploy.
