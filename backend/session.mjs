// Session routes for the shipsite_sessions table written by
// lib/shipsite-auth.mjs (id, token_hash = SHA-256 hex of the shipsite_session
// cookie token, user_sub, user_email, expires_at as an ISO time). Every
// existing, unexpired row stays valid; no session is created here.
const SESSION_COOKIE = "shipsite_session";
const HINT_COOKIE = "shipsite_session_hint";

function json(data, status = 200, headers = []) {
  const out = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", Pragma: "no-cache" });
  for (const header of headers) out.append("Set-Cookie", header);
  return new Response(JSON.stringify(data), { status, headers: out });
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function readCookie(request, name) {
  const raw = request.headers.get("cookie") || "";
  for (const piece of raw.split(";")) {
    const eq = piece.indexOf("=");
    if (eq < 0) continue;
    if (piece.slice(0, eq).trim() !== name) continue;
    let value = piece.slice(eq + 1).trim();
    try { value = decodeURIComponent(value); } catch { /* raw */ }
    if (value) return value;
  }
  return null;
}

async function sessionFromRequest(request, env) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token || !env?.DB) return null;
  let row;
  try {
    row = await env.DB.prepare("SELECT id,user_sub,user_email,expires_at FROM shipsite_sessions WHERE token_hash=?")
      .bind(await sha256Hex(token)).first();
  } catch { return null; }
  if (!row) return null;
  const expires = Date.parse(String(row.expires_at ?? ""));
  if (!Number.isFinite(expires) || expires <= Date.now()) return null;
  return row;
}

function wantsHtmlNavigation(request) {
  const mode = (request.headers.get("sec-fetch-mode") || "").toLowerCase();
  if (mode === "navigate" || mode === "nested-navigate") return true;
  const accept = (request.headers.get("accept") || "").toLowerCase();
  return accept.includes("text/html") && !accept.includes("application/json");
}

function clearCookieHeaders(request) {
  const secure = new URL(request.url).protocol === "https:";
  const base = secure ? "Path=/; Secure; SameSite=Lax" : "Path=/; SameSite=Lax";
  return [
    `${SESSION_COOKIE}=; ${base}; HttpOnly; Max-Age=0`,
    `${HINT_COOKIE}=; ${base}; Max-Age=0`,
  ];
}

async function entitlementState(env, userSub) {
  const projectId = env?.SHIPSITE_PROJECT_ID ?? "";
  if (!projectId || !env?.DB) return { plan: "free", subscription: false };
  try {
    const rows = await env.DB.prepare(
      "SELECT kind,source,status,expires_at FROM shipsite_entitlements WHERE project_id=? AND status='active' AND (expires_at IS NULL OR expires_at>?) ORDER BY expires_at DESC"
    ).bind(projectId, new Date().toISOString()).all();
    const active = (rows.results || []).filter((row) => {
      const expires = row.expires_at == null ? Infinity : Date.parse(String(row.expires_at));
      return !Number.isFinite(expires) || expires > Date.now();
    });
    let plan = "free";
    let subscription = false;
    for (const row of active) {
      const kind = String(row.kind || "");
      const source = String(row.source || "");
      if (source === "subscription" || kind.endsWith("-subscription")) subscription = true;
      if (plan === "free" && kind && kind !== "subscription") plan = kind;
    }
    return { plan, subscription };
  } catch { return { plan: "free", subscription: false }; }
}

/** GET /api/auth/me — the session the shipsite_session cookie names. */
export async function handleAuthMe(request, env) {
  const session = await sessionFromRequest(request, env);
  if (!session) return json({ signedIn: false }, 401);
  let name = null;
  let picture = null;
  try {
    const identity = await env.DB.prepare(
      "SELECT name,picture FROM shipsite_auth_identities WHERE user_sub=? ORDER BY updated_at_ms DESC LIMIT 1"
    ).bind(session.user_sub).first();
    if (identity) { name = identity.name ?? null; picture = identity.picture ?? null; }
  } catch { /* profile table layout differs; email-only session stays valid */ }
  const { plan, subscription } = await entitlementState(env, session.user_sub);
  return json({
    signedIn: true,
    user: { email: session.user_email ?? null, name, picture },
    plan,
    subscription,
  });
}

/** POST /api/auth/logout — revoke the session row, clear both cookies. */
export async function handleAuthLogout(request, env) {
  const token = readCookie(request, SESSION_COOKIE);
  const cookies = clearCookieHeaders(request);
  if (token && env?.DB) {
    try {
      await env.DB.prepare("DELETE FROM shipsite_sessions WHERE token_hash=?").bind(await sha256Hex(token)).run();
    } catch { /* a failed revoke must still clear the cookies below */ }
  }
  if (wantsHtmlNavigation(request)) {
    const headers = new Headers({ Location: new URL(request.url).origin + "/", "Cache-Control": "no-store", Pragma: "no-cache" });
    for (const cookie of cookies) headers.append("Set-Cookie", cookie);
    return new Response(null, { status: 303, headers });
  }
  return json({ ok: true, signedIn: false }, 200, cookies);
}
