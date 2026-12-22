/* AI, Unboxed: progress sync behind one password, plus a read-only parent view.
   Cloudflare Worker + one KV namespace (binding: KV). No secrets live in this file.
   Secrets set in Cloudflare:
     SITE_PASSWORD     the page asks for it once per device; reads and saves progress
     PARENT_PASSWORD   opens the parent view; can only read

   KV keys
     s:<sha256(token)> -> { v, r }        session, expires after SESSION_DAYS; v ties it to the current password, r is the role
     p:main  -> { data, updated, hist }   progress JSON from the page, and when it changed
     fi:<ip> -> failed tries, expire after LOCK_MINUTES
*/
const SESSION_DAYS = 180;
const LOCK_MINUTES = 15;
const MAX_FAILS = 8;
const MAX_BODY = 64 * 1024;
const VISIT_GAP = 30 * 60 * 1000;   // saves closer together than this count as one visit
const KEEP = 300;                   // how many of the newest visits and events are kept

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
const secret = (env, role) => (role === "parent" ? env.PARENT_PASSWORD : env.SITE_PASSWORD) || "";
/* changes when the password changes, so old sessions stop working */
async function version(env, role) { return (await sha256((role === "parent" ? "vp:" : "v:") + secret(env, role))).slice(0, 16); }
async function fails(env, key) { return parseInt((await env.KV.get(key)) || "0", 10) || 0; }

async function signIn(request, env) {
  const key = "fi:" + (request.headers.get("CF-Connecting-IP") || "local");
  const n = await fails(env, key);
  if (n >= MAX_FAILS) return reply(request, env, 429, { error: "locked" });
  const b = await readJson(request);
  const role = b.role === "parent" ? "parent" : "student";
  if (!secret(env, role)) return reply(request, env, 503, { error: "no_password" });
  if (typeof b.password !== "string" || !(await same(b.password.slice(0, 200), secret(env, role)))) {
    await env.KV.put(key, String(n + 1), { expirationTtl: LOCK_MINUTES * 60 });
    return reply(request, env, 401, { error: "wrong" });
  }
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await env.KV.put("s:" + (await sha256(token)), JSON.stringify({ v: await version(env, role), r: role }), { expirationTtl: SESSION_DAYS * 86400 });
  return reply(request, env, 200, { token, role });
}
async function session(request, env) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("Authorization") || "");
  if (!m) return null;
  const key = "s:" + (await sha256(m[1]));
  const s = await env.KV.get(key, "json");
  if (!s) return null;
  const role = s.r === "parent" ? "parent" : "student";
  return secret(env, role) && s.v === (await version(env, role)) ? { key, role } : null;
}
/* a short history for the parent view: when progress was saved and when each mission was finished */
function track(prev, data, now) {
  const old = (prev && prev.hist) || {};
  const visits = Array.isArray(old.visits) ? old.visits : [];
  const events = Array.isArray(old.events) ? old.events : [];
  const last = visits[visits.length - 1];
  if (last && now - last[1] < VISIT_GAP) last[1] = now; else visits.push([now, now]);
  const was = (prev && prev.data && prev.data.done) || {};
  const is = data.done && typeof data.done === "object" ? data.done : {};
  for (const id of Object.keys(is)) if (is[id] && !was[id] && /^m[0-9]{1,2}$/.test(id)) events.push([now, "done", id]);
  if (prev && prev.data && (data.ep || 0) > (prev.data.ep || 0)) events.push([now, "reset", ""]);
  return { first: old.first || now, visits: visits.slice(-KEEP), events: events.slice(-KEEP) };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request, env) });
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    try {
      if (!env.KV) return reply(request, env, 500, { error: "no_storage" });
      if (path === "/api/health" && request.method === "GET") return reply(request, env, 200, { ok: true, ready: !!env.SITE_PASSWORD, parent: !!env.PARENT_PASSWORD });
      if (path === "/api/login" && request.method === "POST") return await signIn(request, env);

      const me = await session(request, env);
      if (!me) return reply(request, env, 401, { error: "signed_out" });

      if (path === "/api/logout" && request.method === "POST") {
        await env.KV.delete(me.key);
        return reply(request, env, 200, { ok: true });
      }
      if (path === "/api/parent" && request.method === "GET" && me.role === "parent") {
        const p = await env.KV.get("p:main", "json");
        return reply(request, env, 200, { data: p ? p.data : null, updated: p ? p.updated : 0, hist: (p && p.hist) || null });
      }
      if (me.role !== "student") return reply(request, env, 403, { error: "read_only" });

      if (path === "/api/progress" && request.method === "GET") {
        const p = await env.KV.get("p:main", "json");
        return reply(request, env, 200, { data: p ? p.data : null, updated: p ? p.updated : 0 });
      }
      if (path === "/api/progress" && request.method === "PUT") {
        const b = await readJson(request);
        if (!b.data || typeof b.data !== "object" || Array.isArray(b.data)) return reply(request, env, 400, { error: "bad_data" });
        const updated = Date.now();
        const hist = track(await env.KV.get("p:main", "json"), b.data, updated);
        await env.KV.put("p:main", JSON.stringify({ data: b.data, updated, hist }));
        return reply(request, env, 200, { ok: true, updated });
      }
      return reply(request, env, 404, { error: "not_found" });
    } catch (e) {
      const known = e && (e.message === "too_large" || e.message === "bad_json" || e instanceof SyntaxError);
      return reply(request, env, known ? 400 : 500, { error: known ? "bad_request" : "server" });
    }
  },
};
