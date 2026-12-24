// Session rows for the site's own /api/auth routes.
//
// The rows live in shipsite_sessions, which the platform auth module
// (lib/shipsite-auth.mjs) owns and writes: one row per sign-in, keyed by
// token_hash = SHA-256 hex of the shipsite_session cookie's value. The
// routes only read it, so a session the auth module created stays valid and
// a revoke stays revoked.

// The claim set the checkout and the account area read from a signed-in
// caller. A name or picture the row does not carry is a display nicety, not
// part of the contract: /api/auth/me always answers a real name and never a
// placeholder.
const defaultNameFromEmail = (email) => {
  const local = String(email || "").split("@")[0].replace(/[._-]+/g, " ").trim();
  if (!local) return "";
  return local.charAt(0).toUpperCase() + local.slice(1);
};

// One signed-in answer, or null when there is no unexpired session.
export async function readSession(env, request) {
  const token = readCookie(request, "shipsite_session");
  if (!token || token.length < 16 || token.length > 512) return null;
  const row = await findSessionByToken(env, token);
  if (!row) return null;

  const email = String(row.user_email || row.email || "").trim();
  const name = String(row.user_name || row.name || defaultNameFromEmail(email)).trim();
  return {
    id: String(row.id || ""),
    email,
    name,
    picture: String(row.user_picture || row.picture || ""),
  };
}

// The session row behind a raw cookie token, or null when there is no
// unexpired one. Used by the checkout route, which must never grant a plan
// to an anonymous caller while the sale needs a signed-in buyer.
export async function findSessionByToken(env, token) {
  if (typeof token !== "string" || !token) return null;
  const db = env?.DB;
  if (!db) return null;
  const hash = await sha256Hex(token);
  const row = await db.prepare("SELECT * FROM shipsite_sessions WHERE token_hash=?").bind(hash).first()
    .catch(() => null);
  if (!row) return null;
  const expiresAt = String(row.expires_at || "");
  if (!expiresAt || Number.isNaN(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now()) return null;
  return row;
}

// End the session behind the shipsite_session cookie. Returns true when a
// row was revoked.
export async function revokeSession(request, env) {
  const token = readCookie(request, "shipsite_session");
  if (!token || !env?.DB) return false;
  try {
    const hash = await sha256Hex(token);
    const run = await env.DB.prepare("DELETE FROM shipsite_sessions WHERE token_hash=?").bind(hash).run();
    return (run?.meta?.changes ?? 0) > 0;
  } catch {
    return false;
  }
}

// The two Set-Cookie values a logout sends: the session cookie gone, and the
// hint cookie the UI reads gone with it.
export function clearSessionCookies(env) {
  const secure = isSecureEnv(env);
  return [
    cookie("shipsite_session", "", { path: "/", maxAge: 0, httpOnly: true, sameSite: "Lax", secure }),
    cookie("shipsite_session_hint", "", { path: "/", maxAge: 0, sameSite: "Lax", secure }),
  ];
}

// The tier a signed-in caller currently holds: the active entitlement's
// tier, or "free" when there is none. Never throws — an unanswered question
// about entitlements falls back to the free tier, which is what free use
// means.
export async function planForSession(env, sessionId) {
  try {
    const db = env?.DB;
    if (!db || !sessionId) return "free";
    const row = await db.prepare(
      "SELECT tier_id FROM shipsite_entitlements WHERE active=1 AND buyer_type='session' AND buyer_id=? AND (ends_at IS NULL OR ends_at='' OR ends_at > ?) ORDER BY ends_at IS NULL DESC, ends_at DESC LIMIT 1"
    ).bind(String(sessionId), new Date().toISOString()).first();
    const tier = row && String(row.tier_id || "").trim();
    return tier || "free";
  } catch {
    return "free";
  }
}

// Whether a paid subscription backs this session: an active entitlement
// whose period is monthly or yearly (not a one-time pass or pack).
export async function hasActiveSubscription(env, sessionId) {
  try {
    const db = env?.DB;
    if (!db || !sessionId) return false;
    const row = await db.prepare(
      "SELECT period FROM shipsite_entitlements WHERE active=1 AND buyer_type='session' AND buyer_id=? AND (ends_at IS NULL OR ends_at='' OR ends_at > ?) LIMIT 1"
    ).bind(String(sessionId), new Date().toISOString()).first();
    const period = row ? String(row.period || "").trim().toLowerCase() : "";
    return period === "month" || period === "year" || period === "annual" || period === "yearly";
  } catch {
    return false;
  }
}

// A browser navigation (Accept includes text/html) gets a 303 to the page;
// a fetch gets JSON.
export function acceptsHtml(request) {
  const accept = request?.headers?.get?.("accept") || "";
  return accept.includes("text/html");
}

// Response headers for a JSON body of session state.
export function jsonHeaders() {
  return { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
}

export function readCookie(request, name) {
  const header = request?.headers?.get?.("cookie");
  if (!header) return null;
  const wanted = `${name}=`;
  for (const part of header.split(";")) {
    const piece = part.trim();
    if (piece.startsWith(wanted)) {
      const raw = piece.slice(wanted.length);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

export async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

// The worker is behind https. On a plain-http local worker no cookie would
// be sent back at all, so Secure follows the site's own origin.
function isSecureEnv(env) {
  if (typeof env?.NEXT_PUBLIC_SITE_URL === "string" && env.NEXT_PUBLIC_SITE_URL.startsWith("http://")) return false;
  return true;
}

function cookie(name, value, attrs = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${attrs.path || "/"}`);
  if (attrs.maxAge != null) parts.push(`Max-Age=${attrs.maxAge}`);
  if (attrs.expires != null) parts.push(`Expires=${attrs.expires}`);
  if (attrs.httpOnly) parts.push("HttpOnly");
  if (attrs.secure) parts.push("Secure");
  if (attrs.sameSite) parts.push(`SameSite=${attrs.sameSite}`);
  return parts.join("; ");
}
