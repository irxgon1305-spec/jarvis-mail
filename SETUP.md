# Jarvis Mail: one-time setup (about 40 minutes)

You need: a free Cloudflare account, the Google Cloud console, and the Google
Workspace admin console (you are the admin of prstgevents.com). Nothing here
changes how your mail works today. Nothing is forwarded.

Order matters: Cloudflare first (to get the URL), then Google, then link
mailboxes, then add it to Claude.

## 1. Deploy to Cloudflare (on the home PC, ~10 min)

Needs Node.js 22+ (`node -v`). If missing: https://nodejs.org (LTS).

```powershell
git clone https://github.com/<you>/jarvis-mail C:\Jarvis-Mail
cd C:\Jarvis-Mail
npm install
npx wrangler login                        # opens the browser; sign up free if needed
npx wrangler kv namespace create OAUTH_KV
npx wrangler kv namespace create ACCOUNTS_KV
```

Edit `wrangler.jsonc`:
- paste the two KV ids it printed,
- set `OWNER_EMAILS` to your four addresses, comma-separated,
- optionally add `"STRATEGIC_DOMAINS": "embassy-domain.example,..."` under `vars`
  for the red warning on the approval page.

Generate the encryption key and store secrets (paste when asked):

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
npx wrangler secret put MASTER_KEY            # paste the value above, keep a copy in your password manager
npx wrangler deploy                            # prints https://jarvis-mail.<subdomain>.workers.dev
```

Put that URL into `PUBLIC_URL` in `wrangler.jsonc` and run `npx wrangler deploy` again.
Below, `<URL>` means that address.

## 2. Google Cloud OAuth client (~15 min)

Sign in at https://console.cloud.google.com (any of your accounts; using
irving@prstgevents.com keeps it under the business).

1. **New project** named `Jarvis Mail`.
2. **APIs & Services → Library → Gmail API → Enable.**
3. **Google Auth Platform → Branding:** app name `Jarvis Mail`, your support
   email, home page `<URL>/`, privacy policy `<URL>/privacy`. Under
   *Authorized domains* add `<subdomain>.workers.dev`.
4. **Audience:** User type **External**. Click **Publish app** so it is
   **In production**. (Testing mode makes Google expire access every 7 days.)
   Do *not* submit for verification; a private app with a few users doesn't need it.
5. **Data access → Add scopes:** `.../auth/gmail.readonly`,
   `.../auth/gmail.compose`, `.../auth/gmail.modify`, `openid`,
   `.../auth/userinfo.email`.
6. **Clients → Create client → Web application**, name `Jarvis Mail`.
   Authorized redirect URIs:
   - `<URL>/callback`
   - `<URL>/accounts/callback`
7. Copy the client ID and secret, then on the PC:

```powershell
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

## 3. Allow it in Google Workspace (~3 min, prstgevents.com only)

https://admin.google.com → **Security → Access and data control → API
controls → Manage Third-Party App Access → Configure new app** → search the
client ID → select it → **Trusted**. Without this, Workspace may block an
unverified app from reading Gmail.

## 4. Link the four mailboxes (~5 min)

Open `<URL>/accounts`, sign in with any owner address, then for each mailbox
enter a label and click **Link with Google**:

| Label | Address |
|---|---|
| `personal` | main personal Gmail |
| `jobs` | job-application Gmail |
| `prestige-client` | Prestige general Gmail |
| `business` | prstgevents.com Workspace |

Google will say *"Google hasn't verified this app"*: click **Advanced → Go to
Jarvis Mail**, and tick **both** Gmail permission boxes. That's expected for
your own private app.

## 5. Add it to Claude (~2 min)

claude.ai → **Settings → Connectors → Add custom connector**:
- Name: `Jarvis Mail`
- URL: `<URL>/mcp`

Click **Connect**, approve, sign in with an owner address. Then make sure it's
enabled for the Jarvis project. Try: *"Search all my inboxes for unread mail
from the last 2 days."*

## Sending

Ask Jarvis to draft a reply. It returns an approval link; open it on your
phone, sign in with Google (once a week), check the email and tap **Send now**.
Or just send from the Drafts folder in iPhone Mail.

## Maintenance

- **Remove a mailbox:** `<URL>/accounts` → Unlink (also revokes Google access).
- **Rotate everything:** change `MASTER_KEY` (`wrangler secret put`), then
  re-link the mailboxes.
- **Logs:** Cloudflare dashboard → Workers → jarvis-mail → Logs. Mail content
  is never logged.
- **Cost:** within Cloudflare's free Workers + KV limits at this volume.
