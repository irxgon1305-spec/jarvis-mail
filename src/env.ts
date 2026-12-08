import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  /** KV used by the OAuth library (Claude's sign-in to this connector). */
  OAUTH_KV: KVNamespace;
  /** KV holding the linked mailboxes (refresh tokens are AES-GCM encrypted). */
  ACCOUNTS_KV: KVNamespace;
  /** Google OAuth client (Web application type). */
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** 32+ random characters. Encrypts stored tokens and signs cookies. Never commit it. */
  MASTER_KEY: string;
  /** Comma-separated Google addresses allowed to use this connector and manage mailboxes. */
  OWNER_EMAILS: string;
  /** This Worker's public https URL, e.g. https://jarvis-mail.example.workers.dev */
  PUBLIC_URL: string;
  /** Optional comma-separated domains that trigger a red "Strategic Account" warning on the approval page. */
  STRATEGIC_DOMAINS?: string;
  /** Injected by OAuthProvider. */
  OAUTH_PROVIDER: OAuthHelpers;
}

export interface OwnerProps {
  owner: string;
}

export function ownerEmails(env: Env): string[] {
  return (env.OWNER_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isOwner(env: Env, email: string | undefined | null): boolean {
  return !!email && ownerEmails(env).includes(email.toLowerCase());
}
