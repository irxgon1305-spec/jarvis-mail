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
| `list_labels` | Lists a mailbox's labels (system and your own) |
| `create_label` | Creates a label (`Parent/Child` nests) |
| `label_email` | Adds/removes labels, stars, marks read/unread, on message ids, thread ids or a search |
| `archive_email` | Removes from the Inbox (kept in All Mail); `undo` moves back |
| `mark_spam` | Moves to Spam (trains Gmail's filter); `undo` moves back |

Organize tools take `message_ids` (up to 1000), `thread_ids` (up to 25) or a
Gmail `query`. A query only previews the match count and a sample until it is
called again with `apply: true` (cap 500 messages per call).

It **cannot** trash or delete mail: there is no trash or delete endpoint in the
allowlist, and label changes that add or remove `TRASH` are refused.

## Approve-to-send

Claude never sends. It saves a draft and hands you a link (valid 72 hours,
single use). Opening it requires your Google sign-in; the page shows the exact
From / To / Cc / Bcc / Subject / body, with a red warning if any recipient is in
`STRATEGIC_DOMAINS`. Only pressing **Send now** sends, and only if the draft is
unchanged since the page loaded. Each send is logged in KV (`sent:*`, 180 days).

Every Gmail call passes through an allowlist (`src/gmail.ts`, `assertAllowed`)
that permits only read endpoints, draft creation and reading, and label
changes (`labels`, `messages/batchModify`, `threads/{id}/modify`). `drafts/send` is
reachable only with an `ApprovedSend` value, which only `src/approve.ts`
creates after the checks above; a test asserts the MCP layer never references
it. Delete, trash, forwarding, filters and settings are unreachable.

## Security model

- Claude connects with OAuth 2.1 (`@cloudflare/workers-oauth-provider`). The
  consent step ends in a Google sign-in, and only addresses in `OWNER_EMAILS`
  are accepted.
- Mailboxes are linked on `/accounts` (owner sign-in required). Google refresh
  tokens are AES-256-GCM encrypted in Workers KV with a key derived from the
  `MASTER_KEY` secret; nothing is logged.
- Unlinking a mailbox deletes its token and revokes it at Google.
- Scopes requested per mailbox: `gmail.readonly`, `gmail.compose` (needed for
  drafts), `gmail.modify` (labels, archive, spam), `openid`, `email`. None of
  them allows permanent deletion. Mailboxes linked before `gmail.modify` was
  added keep reading and drafting; re-link them on `/accounts` to sort.

## Develop

```sh
npm install
npm test          # unit + MCP tests (no network)
npm run typecheck
npx wrangler dev  # needs a .dev.vars file, see SETUP.md
```

See [SETUP.md](SETUP.md) to deploy.
