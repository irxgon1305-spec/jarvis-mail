export const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function page(title: string, body: string, status = 200, headers?: Headers, formTargets: string[] = []): Response {
  const h = headers ?? new Headers();
  h.set("content-type", "text/html; charset=utf-8");
  h.set("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://accounts.google.com${formTargets.map((t) => ` ${t}`).join("")}; frame-ancestors 'none'`);
  h.set("x-frame-options", "DENY");
  h.set("cache-control", "no-store");
  h.set("referrer-policy", "no-referrer");
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#1a1a1a}
h1{font-size:22px}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:6px 8px;border-bottom:1px solid #ddd}
button{font:inherit;padding:6px 14px;border-radius:6px;border:1px solid #888;background:#fff;cursor:pointer}
button.primary{background:#1a1a1a;color:#fff;border-color:#1a1a1a}input{font:inherit;padding:6px;border:1px solid #888;border-radius:6px}
.muted{color:#666;font-size:14px}.warn{background:#fff4e5;padding:8px 12px;border-radius:6px}</style></head>
<body>${body}</body></html>`,
    { status, headers: h },
  );
}
