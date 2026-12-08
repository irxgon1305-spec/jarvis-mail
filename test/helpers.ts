import type { Env } from "../src/env";

export class MemKV {
  m = new Map<string, string>();
  async get(k: string, type?: string) {
    const v = this.m.get(k);
    if (v === undefined) return null;
    return type === "json" ? JSON.parse(v) : v;
  }
  async put(k: string, v: string) {
    this.m.set(k, v);
  }
  async delete(k: string) {
    this.m.delete(k);
  }
  async list({ prefix = "" }: { prefix?: string; cursor?: string } = {}) {
    return { keys: [...this.m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
  }
}

export function fakeEnv(): Env {
  return {
    OAUTH_KV: new MemKV() as unknown as KVNamespace,
    ACCOUNTS_KV: new MemKV() as unknown as KVNamespace,
    GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "secret",
    MASTER_KEY: "x".repeat(40),
    OWNER_EMAILS: "owner@gmail.com",
    PUBLIC_URL: "https://jarvis-mail.test.workers.dev",
    OAUTH_PROVIDER: undefined as never,
  };
}
