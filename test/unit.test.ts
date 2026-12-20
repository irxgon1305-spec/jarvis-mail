import { describe, expect, it } from "vitest";
import { decryptString, encryptString, signPayload, verifyPayload, b64urlDecode } from "../src/crypto";
import { addressOf, assertAllowed, BlockedCallError, buildMime, extractBody, htmlToText, splitAddresses } from "../src/gmail";
import { normalizeLabel } from "../src/accounts";

const K = "k".repeat(40);
const b64u = (s: string) => Buffer.from(s, "utf8").toString("base64url");

describe("crypto", () => {
  it("round-trips encryption and binds to AAD", async () => {
    const blob = await encryptString(K, "refresh-123", "a@x.com");
    expect(await decryptString(K, blob, "a@x.com")).toBe("refresh-123");
    await expect(decryptString(K, blob, "b@x.com")).rejects.toThrow();
    await expect(decryptString("z".repeat(40), blob, "a@x.com")).rejects.toThrow();
  });
  it("rejects tampered or expired signed payloads", async () => {
    const t = await signPayload(K, { email: "a@x.com", exp: Date.now() + 1000 });
    expect((await verifyPayload<{ email: string; exp: number }>(K, t))?.email).toBe("a@x.com");
    expect(await verifyPayload(K, t.slice(0, -2) + "AA")).toBeNull();
    expect(await verifyPayload(K, await signPayload(K, { exp: Date.now() - 1 }))).toBeNull();
    expect(await verifyPayload("z".repeat(40), t)).toBeNull();
  });
  it("refuses a short master key", async () => {
    await expect(encryptString("short", "x", "y")).rejects.toThrow(/MASTER_KEY/);
  });
});

describe("gmail allowlist", () => {
  const base = "https://gmail.googleapis.com/gmail/v1/users/me";
  it("only allows read-only inner requests in a batch", async () => {
    const { batchGet } = await import("../src/gmail");
    await expect(batchGet("t", [`${base}/settings/forwardingAddresses`])).rejects.toThrow(BlockedCallError);
    expect(() => assertAllowed("POST", "https://www.googleapis.com/batch/gmail/v1?x=1")).toThrow(BlockedCallError);
    expect(() => assertAllowed("POST", "https://www.googleapis.com/batch/other/v1")).toThrow(BlockedCallError);
  });
  it("allows label changes but never moving to or from Trash", async () => {
    const { assertSafeBody } = await import("../src/gmail");
    expect(() => assertAllowed("GET", `${base}/labels`)).not.toThrow();
    expect(() => assertAllowed("POST", `${base}/labels`)).not.toThrow();
    expect(() => assertAllowed("POST", `${base}/messages/batchModify`)).not.toThrow();
    expect(() => assertAllowed("POST", `${base}/threads/abc/modify`)).not.toThrow();
    expect(() => assertAllowed("DELETE", `${base}/labels/Label_1`)).toThrow(BlockedCallError);
    expect(() => assertAllowed("POST", `${base}/threads/abc/trash`)).toThrow(BlockedCallError);
    expect(() => assertSafeBody(`${base}/messages/batchModify`, { ids: ["a"], addLabelIds: ["TRASH"] })).toThrow(BlockedCallError);
    expect(() => assertSafeBody(`${base}/threads/abc/modify`, { removeLabelIds: ["trash"] })).toThrow(BlockedCallError);
    expect(() => assertSafeBody(`${base}/messages/batchModify`, { addLabelIds: "TRASH" })).toThrow(BlockedCallError);
    expect(() => assertSafeBody(`${base}/messages/batchModify`, { addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] })).not.toThrow();
  });
  it("allows reads and draft creation", () => {
    expect(() => assertAllowed("GET", `${base}/messages?q=x`)).not.toThrow();
    expect(() => assertAllowed("GET", `${base}/messages/abc123`)).not.toThrow();
    expect(() => assertAllowed("GET", `${base}/threads/abc123?format=full`)).not.toThrow();
    expect(() => assertAllowed("POST", `${base}/drafts`)).not.toThrow();
  });
  it.each([
    ["POST", `${base}/messages/send`],
    ["POST", `${base}/drafts/send`],
    ["POST", `${base}/messages/abc/trash`],
    ["POST", `${base}/messages/abc/modify`],
    ["DELETE", `${base}/messages/abc`],
    ["POST", `${base}/messages/batchDelete`],
    ["PUT", `${base}/drafts/abc`],
    ["POST", `${base}/settings/forwardingAddresses`],
    ["GET", `${base}/messages/abc/attachments/x`],
    ["GET", "https://evil.example.com/gmail/v1/users/me/messages"],
    ["POST", `${base}/messages`],
  ])("blocks %s %s", (m, u) => {
    expect(() => assertAllowed(m, u)).toThrow(BlockedCallError);
  });
});

describe("mime", () => {
  it("builds a UTF-8 reply with threading headers", () => {
    const raw = buildMime({
      from: "me@x.com",
      to: ["Ben <ben@y.com>"],
      cc: ["c@z.com"],
      subject: "Re: Café menu",
      body: "Hola,\nGracias — Irving",
      inReplyTo: "<abc@mail>",
      references: "<r1@mail> <abc@mail>",
    });
    const [head, body] = raw.split("\r\n\r\n");
    expect(head).toContain("From: me@x.com");
    expect(head).toContain("To: Ben <ben@y.com>");
    expect(head).toContain("Cc: c@z.com");
    expect(head).toMatch(/Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=/);
    expect(head).toContain("In-Reply-To: <abc@mail>");
    expect(Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8")).toBe("Hola,\r\nGracias — Irving");
    const enc = /Subject: =\?UTF-8\?B\?(.+)\?=/.exec(head)![1];
    expect(Buffer.from(enc, "base64").toString("utf8")).toBe("Re: Café menu");
  });
  it("rejects header injection", () => {
    expect(() => buildMime({ from: "a@x", to: ["b@y\r\nBcc: evil@z"], subject: "s", body: "b" })).toThrow(/Line breaks/);
    expect(() => buildMime({ from: "a@x", to: ["b@y"], subject: "s\nBcc: evil@z", body: "b" })).toThrow(/Line breaks/);
  });
  it("splits address lists with quoted commas", () => {
    const parts = splitAddresses('"Doe, Jane" <jane@x.com>, bob@y.com,  <c@z.com>');
    expect(parts).toEqual(['"Doe, Jane" <jane@x.com>', "bob@y.com", "<c@z.com>"]);
    expect(parts.map(addressOf)).toEqual(["jane@x.com", "bob@y.com", "c@z.com"]);
  });
});

describe("body extraction", () => {
  it("prefers text/plain and lists attachments", () => {
    const out = extractBody({
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "multipart/alternative", parts: [
          { mimeType: "text/plain", headers: [{ name: "Content-Type", value: 'text/plain; charset="UTF-8"' }], body: { data: b64u("Plain ñ") } },
          { mimeType: "text/html", body: { data: b64u("<p>HTML</p>") } },
        ] },
        { mimeType: "application/pdf", filename: "contract.pdf", body: { attachmentId: "a1", size: 1234 } },
      ],
    });
    expect(out.text).toBe("Plain ñ");
    expect(out.attachments).toEqual([{ filename: "contract.pdf", mimeType: "application/pdf", size: 1234 }]);
  });
  it("falls back to html converted to text", () => {
    const out = extractBody({ mimeType: "text/html", body: { data: b64u("<style>x{}</style><p>Hi&nbsp;there</p><p>Line&amp;2</p>") } });
    expect(out.text).toBe("Hi there\nLine&2");
  });
  it("htmlToText strips scripts", () => {
    expect(htmlToText("<script>alert(1)</script>ok")).toBe("ok");
  });
});

describe("labels", () => {
  it("normalizes", () => {
    expect(normalizeLabel(" Prestige Business ")).toBe("prestige-business");
    expect(() => normalizeLabel("all")).toThrow();
    expect(() => normalizeLabel("!!!")).toThrow();
  });
});
void b64urlDecode;
