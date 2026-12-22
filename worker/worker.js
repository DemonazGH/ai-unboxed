/* AI, Unboxed: progress sync behind one password.
   Cloudflare Worker + one KV namespace (binding: KV). No secrets live in this file.
   Secret set in Cloudflare: SITE_PASSWORD. The page asks for it once per device.

   KV keys
     s:<sha256(token)> -> { v }     session, expires after SESSION_DAYS; v ties it to the current password
     p:main  -> { data, updated }   progress JSON from the page
     fi:<ip> -> failed tries, expire after LOCK_MINUTES
*/
const SESSION_DAYS = 180;
const LOCK_MINUTES = 15;
const MAX_FAILS = 8;
const MAX_BODY = 64 * 1024;

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

function cors(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || "*").split(",").map((s) => s.trim());
  const origin = request.headers.get("Origin") || "";
  const ok = allowed.includes("*") ? "*" : allowed.includes(origin) ? origin : allowed[0];
  return {
    "Access-Control-Allow-Origin": ok,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function reply(request, env, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors(request, env) },
  });
}
async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Error("too_large");
  const o = JSON.parse(text || "{}");
  if (!o || typeof o !== "object") throw new Error("bad_json");
  return o;
}
async function sha256(text) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(text))); }
/* compare without leaking where two strings differ */
async function same(a, b) {
  const [x, y] = await Promise.all([sha256("c:" + a), sha256("c:" + b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
/* changes when the password changes, so old sessions stop working */
async function version(env) { return (await sha256("v:" + env.SITE_PASSWORD)).slice(0, 16); }
async function fails(env, key) { return parseInt((await env.KV.get(key)) || "0", 10) || 0; }

async function signIn(request, env) {
  const key = "fi:" + (request.headers.get("CF-Connecting-IP") || "local");
  const n = await fails(env, key);
  if (n >= MAX_FAILS) return reply(request, env, 429, { error: "locked" });
  const b = await readJson(request);
  if (typeof b.password !== "string" || !(await same(b.password.slice(0, 200), env.SITE_PASSWORD))) {
    await env.KV.put(key, String(n + 1), { expirationTtl: LOCK_MINUTES * 60 });
    return reply(request, env, 401, { error: "wrong" });
  }
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await env.KV.put("s:" + (await sha256(token)), JSON.stringify({ v: await version(env) }), { expirationTtl: SESSION_DAYS * 86400 });
  return reply(request, env, 200, { token });
}
async function session(request, env) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("Authorization") || "");
  if (!m) return null;
  const key = "s:" + (await sha256(m[1]));
  const s = await env.KV.get(key, "json");
  return s && s.v === (await version(env)) ? key : null;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request, env) });
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    try {
      if (!env.KV) return reply(request, env, 500, { error: "no_storage" });
      if (path === "/api/health" && request.method === "GET") return reply(request, env, 200, { ok: true, ready: !!env.SITE_PASSWORD });
      if (!env.SITE_PASSWORD) return reply(request, env, 503, { error: "no_password" });
      if (path === "/api/login" && request.method === "POST") return await signIn(request, env);

      const me = await session(request, env);
      if (!me) return reply(request, env, 401, { error: "signed_out" });

      if (path === "/api/progress" && request.method === "GET") {
        const p = await env.KV.get("p:main", "json");
        return reply(request, env, 200, { data: p ? p.data : null, updated: p ? p.updated : 0 });
      }
      if (path === "/api/progress" && request.method === "PUT") {
        const b = await readJson(request);
        if (!b.data || typeof b.data !== "object" || Array.isArray(b.data)) return reply(request, env, 400, { error: "bad_data" });
        const updated = Date.now();
        await env.KV.put("p:main", JSON.stringify({ data: b.data, updated }));
        return reply(request, env, 200, { ok: true, updated });
      }
      if (path === "/api/logout" && request.method === "POST") {
        await env.KV.delete(me);
        return reply(request, env, 200, { ok: true });
      }
      return reply(request, env, 404, { error: "not_found" });
    } catch (e) {
      const known = e && (e.message === "too_large" || e.message === "bad_json" || e instanceof SyntaxError);
      return reply(request, env, known ? 400 : 500, { error: known ? "bad_request" : "server" });
    }
  },
};
