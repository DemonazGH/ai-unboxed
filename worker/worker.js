/* AI, Unboxed: account and progress sync.
   Cloudflare Worker + one KV namespace (binding: KV). No secrets live in this file.
   Secret set in Cloudflare: INVITE_CODE (needed once, to create an account).

   KV keys
     u:<login>  -> { salt, hash, iter, created }     password is stored only as a PBKDF2 hash
     s:<sha256(token)> -> { login }                  session, expires after SESSION_DAYS
     p:<login>  -> { data, updated }                 progress JSON from the page
     f:<login>, fi:<ip> -> failed sign-in counters, expire after LOCK_MINUTES
*/
const ITER = 100000;            // the most PBKDF2 rounds Workers allow
const SESSION_DAYS = 180;
const LOCK_MINUTES = 15;
const MAX_FAILS = 8;
const MAX_BODY = 64 * 1024;
const MAX_ACCOUNTS = 20;

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s) => new Uint8Array(s.match(/.{2}/g).map((h) => parseInt(h, 16)));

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
async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256));
}
async function sha256(text) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(text))); }
/* compare without leaking where two strings differ */
async function same(a, b) {
  const [x, y] = await Promise.all([sha256("c:" + a), sha256("c:" + b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
function cleanLogin(v) {
  const s = String(v || "").trim().toLowerCase();
  return /^[a-z0-9_-]{3,20}$/.test(s) ? s : null;
}
function goodPassword(v) { return typeof v === "string" && v.length >= 8 && v.length <= 200; }

async function fails(env, key) { return parseInt((await env.KV.get(key)) || "0", 10) || 0; }
async function addFail(env, key) {
  await env.KV.put(key, String((await fails(env, key)) + 1), { expirationTtl: LOCK_MINUTES * 60 });
}
async function newSession(env, login) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await env.KV.put("s:" + (await sha256(token)), JSON.stringify({ login }), { expirationTtl: SESSION_DAYS * 86400 });
  return token;
}
async function whoAmI(request, env) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("Authorization") || "");
  if (!m) return null;
  const key = "s:" + (await sha256(m[1]));
  const s = await env.KV.get(key, "json");
  return s ? { login: s.login, key } : null;
}

async function register(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  if ((await fails(env, "fi:" + ip)) >= MAX_FAILS) return reply(request, env, 429, { error: "locked" });
  const b = await readJson(request);
  const login = cleanLogin(b.login);
  if (!login) return reply(request, env, 400, { error: "bad_login" });
  if (!goodPassword(b.password)) return reply(request, env, 400, { error: "bad_password" });
  if (!env.INVITE_CODE || !(await same(String(b.invite || "").trim(), env.INVITE_CODE))) {
    await addFail(env, "fi:" + ip);
    return reply(request, env, 403, { error: "bad_invite" });
  }
  if (await env.KV.get("u:" + login)) return reply(request, env, 409, { error: "taken" });
  const list = await env.KV.list({ prefix: "u:", limit: MAX_ACCOUNTS + 1 });
  if (list.keys.length >= MAX_ACCOUNTS) return reply(request, env, 403, { error: "full" });
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(b.password, salt, ITER);
  await env.KV.put("u:" + login, JSON.stringify({ salt: hex(salt), hash, iter: ITER, created: Date.now() }));
  return reply(request, env, 200, { login, token: await newSession(env, login) });
}

async function signIn(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const b = await readJson(request);
  const login = cleanLogin(b.login);
  if (!login || typeof b.password !== "string") return reply(request, env, 401, { error: "wrong" });
  if ((await fails(env, "f:" + login)) >= MAX_FAILS || (await fails(env, "fi:" + ip)) >= MAX_FAILS * 3) {
    return reply(request, env, 429, { error: "locked" });
  }
  const u = await env.KV.get("u:" + login, "json");
  /* hash even when the login is unknown, so the timing is the same */
  const hash = await pbkdf2(b.password.slice(0, 200), u ? unhex(u.salt) : new Uint8Array(16), u ? u.iter : ITER);
  if (!u || !(await same(hash, u.hash))) {
    await addFail(env, "f:" + login);
    await addFail(env, "fi:" + ip);
    return reply(request, env, 401, { error: "wrong" });
  }
  return reply(request, env, 200, { login, token: await newSession(env, login) });
}

async function changePassword(request, env, me) {
  const b = await readJson(request);
  const u = await env.KV.get("u:" + me.login, "json");
  if ((await fails(env, "f:" + me.login)) >= MAX_FAILS) return reply(request, env, 429, { error: "locked" });
  if (!u || typeof b.old !== "string" || !(await same(await pbkdf2(b.old.slice(0, 200), unhex(u.salt), u.iter), u.hash))) {
    await addFail(env, "f:" + me.login);
    return reply(request, env, 401, { error: "wrong" });
  }
  if (!goodPassword(b.password)) return reply(request, env, 400, { error: "bad_password" });
  const salt = crypto.getRandomValues(new Uint8Array(16));
  await env.KV.put("u:" + me.login, JSON.stringify({ salt: hex(salt), hash: await pbkdf2(b.password, salt, ITER), iter: ITER, created: u.created }));
  return reply(request, env, 200, { ok: true });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request, env) });
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    try {
      if (!env.KV) return reply(request, env, 500, { error: "no_storage" });
      if (path === "/api/health" && request.method === "GET") return reply(request, env, 200, { ok: true, invite: !!env.INVITE_CODE });
      if (path === "/api/register" && request.method === "POST") return await register(request, env);
      if (path === "/api/login" && request.method === "POST") return await signIn(request, env);

      const me = await whoAmI(request, env);
      if (!me) return reply(request, env, 401, { error: "signed_out" });

      if (path === "/api/progress" && request.method === "GET") {
        const p = await env.KV.get("p:" + me.login, "json");
        return reply(request, env, 200, { login: me.login, data: p ? p.data : null, updated: p ? p.updated : 0 });
      }
      if (path === "/api/progress" && request.method === "PUT") {
        const b = await readJson(request);
        if (!b.data || typeof b.data !== "object" || Array.isArray(b.data)) return reply(request, env, 400, { error: "bad_data" });
        const updated = Date.now();
        await env.KV.put("p:" + me.login, JSON.stringify({ data: b.data, updated }));
        return reply(request, env, 200, { ok: true, updated });
      }
      if (path === "/api/password" && request.method === "POST") return await changePassword(request, env, me);
      if (path === "/api/logout" && request.method === "POST") {
        await env.KV.delete(me.key);
        return reply(request, env, 200, { ok: true });
      }
      return reply(request, env, 404, { error: "not_found" });
    } catch (e) {
      const known = e && (e.message === "too_large" || e.message === "bad_json" || e instanceof SyntaxError);
      return reply(request, env, known ? 400 : 500, { error: known ? "bad_request" : "server" });
    }
  },
};
