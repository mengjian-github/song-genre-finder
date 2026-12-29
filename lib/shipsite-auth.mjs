// Platform-owned unified visitor Google sign-in via a standalone OAuth bridge
// deployed in the site owner's own Cloudflare account (Shipsite's platform
// never runs in the login path). Rewritten on every build; never edit in a site.
//
// When SHIPSITE_SIGN_IN_BROKER and SHIPSITE_SIGN_IN_BROKER_KEY are both bound,
// this module owns GET /api/auth/config, GET /api/auth/me, GET/POST
// /api/auth/logout, GET /api/auth/google/start and GET /api/auth/google/callback.
// Without them it returns null so the site's
// previous auth handler serves the request (instant rollback by removing the
// two Worker secrets, with no code or deployment rollback).
//
// Session and account contract (shared/site-account-area.ts, owner-accounts.md):
// - stores standard sessions in the site database (id, token_hash, user_sub,
//   user_email, expires_at as an ISO time), so the site's existing
//   /api/auth/me, /api/auth/logout and entitlement checks read the session;
// - maps a new Google OAuth client's `sub` to the site's previous user_sub by
//   Google-verified email (shipsite_auth_identities), preserving existing
//   orders, credits and entitlements across the client migration.
// - provider and subject-only profiles use a separate subject-bound mapping.
//   An email can flag a conflict there, never establish account ownership.

const SESSION_COOKIE = "shipsite_session";
const HINT_COOKIE = "shipsite_session_hint";
const ATTEMPT_COOKIE = "shipsite_oauth_attempts";
const MAX_ATTEMPTS_PER_COOKIE = 6;
const ATTEMPT_TTL_MS = 600_000;
const SESSION_TTL_SEC = 30 * 24 * 3600;
const MAX_ASSERTION_AGE_SEC = 360;

const encoder = new TextEncoder();
const readyDb = new WeakMap();

function json(body, status = 200, headers = {}) {
  const out = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  for (const [k, v] of Object.entries(headers)) out.set(k, v);
  return new Response(JSON.stringify(body), { status, headers: out });
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const pad = text.length % 4 === 0 ? "" : "=".repeat(4 - (text.length % 4));
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + pad);
    return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacKey(secret, usages) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usages);
}

function randomHex(bytes = 32) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken(bytes = 32) {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

/**
 * Standalone OAuth bridge endpoint owned by this tenant's own runtime
 * infrastructure (never Shipsite's platform runtime). The bridge URL is an
 * HTTPS URL ending in /start on a standalone bridge Worker; Google only ever
 * sees that bridge's one fixed /google/callback URL.
 */
export function unifiedBrokerConfig(env) {
  const urlRaw = typeof env?.SHIPSITE_SIGN_IN_BROKER === "string" ? env.SHIPSITE_SIGN_IN_BROKER.trim() : "";
  const key = typeof env?.SHIPSITE_SIGN_IN_BROKER_KEY === "string" ? env.SHIPSITE_SIGN_IN_BROKER_KEY.trim() : "";
  if (!urlRaw || key.length < 32) return null;
  let url;
  try { url = new URL(urlRaw); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  if (!/\/start\/?$/.test(url.pathname)) return null;
  url.pathname = url.pathname.replace(/\/+$/, "");
  return { url, key };
}

/** Safe destination on the site's own origin only; never //host, backslash or javascript:. */
export function safeSiteDestination(raw, origin) {
  const fallback = origin + "/";
  if (typeof raw !== "string" || !raw || raw.length > 2048 || /[\u0000-\u001f\u007f\\]/.test(raw)) return fallback;
  try {
    const url = raw.startsWith("/") && !raw.startsWith("//")
      ? new URL(raw, origin)
      : new URL(raw);
    if (url.origin !== origin || url.protocol !== "https:" || url.username || url.password) return fallback;
    return url.toString();
  } catch {
    return fallback;
  }
}

/** Verify the broker's HMAC-SHA256 assertion (`base64url(json).base64url(hmac)`). */
export async function verifyBrokerAssertion(token, secret, audience, expectedState, nowMs = Date.now()) {
  if (typeof token !== "string" || token.length < 20 || token.length > 8192 || typeof secret !== "string" || secret.length < 32) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const sig = base64UrlDecode(parts[1]);
  if (!sig || sig.byteLength !== 32) return null;
  let valid = false;
  try {
    const key = await hmacKey(secret, ["verify"]);
    valid = await crypto.subtle.verify("HMAC", key, sig, encoder.encode(parts[0]));
  } catch {
    return null;
  }
  if (!valid) return null;
  const payloadBytes = base64UrlDecode(parts[0]);
  if (!payloadBytes) return null;
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(payloadBytes)); } catch { return null; }
  if (!payload || payload.v !== 1 || payload.aud !== audience || payload.st !== expectedState) return null;
  const nowSec = Math.floor(nowMs / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec || payload.exp > nowSec + MAX_ASSERTION_AGE_SEC) return null;
  if (typeof payload.sub !== "string" || !payload.sub || payload.sub.length > 255) return null;
  if (typeof payload.email !== "string" || payload.email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)) return null;
  return {
    sub: payload.sub,
    email: payload.email.trim().toLowerCase(),
    name: typeof payload.name === "string" && payload.name.length <= 300 ? payload.name : null,
    picture: typeof payload.pic === "string" && payload.pic.length <= 1024 && payload.pic.startsWith("https://") ? payload.pic : null,
  };
}

// Some sites already have tables with these names for their own provider
// records or integer accounts. Never put a Google subject in a numeric user_id,
// or use a site's session_key as the broker's public session id. Only the two
// known, incompatible layouts use separate tables in the SAME site database.
const visitorStorage = new WeakMap();
async function visitorTables(db) {
  let pending = visitorStorage.get(db);
  if (!pending) {
    pending = (async () => {
      const info = async (name) => {
        const { results } = await db.prepare(`PRAGMA table_info(${name})`).all();
        if (!Array.isArray(results)) throw new Error("auth_schema_unavailable");
        return results;
      };
      const ids = await info("shipsite_auth_identities");
      const sessions = await info("shipsite_sessions");
      const matches = (rows, spec) => rows.length === Object.keys(spec).length && rows.every((r) =>
        Object.hasOwn(spec, r.name) && spec[r.name] === String(r.type).toUpperCase());
      const hasKey = (rows, key) => rows.filter((r) => Number(r.pk)).length === 1 &&
        rows.some((r) => r.name === key && Number(r.pk) === 1);
      const providerRows = hasKey(ids, "id") && matches(ids, {
        id: "TEXT", user_id: "TEXT", provider: "TEXT", provider_id: "TEXT", email: "TEXT", created_at: "TEXT",
      });
      // Older sites also keyed a Google subject by (provider, provider_sub)
      // or kept just the profile under user_sub. Never infer a provider from
      // an arbitrary table containing an email or a local id.
      const providerPair = matches(ids, {
        user_sub: "TEXT", provider: "TEXT", provider_sub: "TEXT", email: "TEXT", created_at: "TEXT",
      }) && ids.every(r => Number(r.pk) === (r.name === "provider" ? 1 : r.name === "provider_sub" ? 2 : 0));
      const profile = { user_sub: "TEXT", name: "TEXT", picture: "TEXT", email: "TEXT", created_at: "TEXT" };
      const subjectProfile = (hasKey(ids, "user_sub") && matches(ids, profile))
        || (hasKey(ids, "id") && matches(ids, { ...profile, id: "TEXT" }));
      const binding = providerRows ? "provider_id" : providerPair ? "provider_sub" : subjectProfile ? "user_sub" : null;
      // A previous callback may already have added these nullable columns.
      const native = sessions.filter((r) => !(
        ["user_sub", "user_email", "token_hash"].includes(r.name)
        && String(r.type).toUpperCase() === "TEXT" && !Number(r.notnull) && !Number(r.pk)
      ));
      const numericSession = hasKey(sessions, "session_key") && matches(native, {
        session_key: "TEXT", user_id: "INTEGER", expires_at: "INTEGER", created_at: "TEXT",
      });
      return {
        binding,
        identities: binding ? "shipsite_bridge_identities" : "shipsite_auth_identities",
        sessions: numericSession ? "shipsite_bridge_sessions" : "shipsite_sessions",
      };
    })().catch((err) => { visitorStorage.delete(db); throw err; });
    visitorStorage.set(db, pending);
  }
  return pending;
}

async function ensureTables(db) {
  if (!db) throw new Error("auth_db_missing");
  let pending = readyDb.get(db);
  if (!pending) {
    pending = (async () => {
      const { identities, sessions } = await visitorTables(db);
      await db.prepare(`CREATE TABLE IF NOT EXISTS shipsite_auth_attempts (
        state_hash TEXT PRIMARY KEY,
        proof_hash TEXT NOT NULL,
        return_to TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        used_at_ms INTEGER
      )`).run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS ${identities} (
        sub TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        user_sub TEXT NOT NULL,
        name TEXT,
        picture TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      )`).run();
      if (identities === "shipsite_bridge_identities") {
        await db.prepare("CREATE INDEX IF NOT EXISTS idx_shipsite_bridge_identities_email ON shipsite_bridge_identities(email)").run();
      } else {
        await db.prepare("CREATE INDEX IF NOT EXISTS idx_shipsites_auth_identities_email ON shipsite_auth_identities(email)").run();
      }
      await db.prepare(`CREATE TABLE IF NOT EXISTS ${sessions} (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        user_sub TEXT NOT NULL,
        user_email TEXT,
        expires_at TEXT NOT NULL
      )`).run();
    })().catch((error) => { readyDb.delete(db); throw error; });
    readyDb.set(db, pending);
  }
  return pending;
}

function readCookieValues(request, name) {
  const raw = request.headers.get("cookie") || "";
  const values = [];
  for (const piece of raw.split(";")) {
    const eq = piece.indexOf("=");
    if (eq < 0) continue;
    if (piece.slice(0, eq).trim() !== name) continue;
    let value = piece.slice(eq + 1).trim();
    try { value = decodeURIComponent(value); } catch { /* raw */ }
    values.push(value);
  }
  return values;
}

function parseAttemptCookie(request) {
  const out = [];
  for (const value of readCookieValues(request, ATTEMPT_COOKIE).slice(0, 1)) {
    for (const item of value.split("~")) {
      const dot = item.indexOf(".");
      if (dot < 1) continue;
      const state = item.slice(0, dot), proof = item.slice(dot + 1);
      if (/^[0-9a-f]{32,128}$/.test(state) && /^[A-Za-z0-9_-]{20,100}$/.test(proof)) out.push({ state, proof });
    }
  }
  return out.slice(-MAX_ATTEMPTS_PER_COOKIE);
}

function attemptCookieHeader(request, attempts) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  const value = attempts.map((a) => `${a.state}.${a.proof}`).join("~");
  return `${ATTEMPT_COOKIE}=${encodeURIComponent(value)}; Path=/api/auth; HttpOnly${secure}; SameSite=Lax; Max-Age=${Math.floor(ATTEMPT_TTL_MS / 1000)}`;
}

function sessionCookieHeaders(request, token, maxAgeSec = SESSION_TTL_SEC) {
  const secure = new URL(request.url).protocol === "https:";
  const base = secure ? "Path=/; Secure; SameSite=Lax" : "Path=/; SameSite=Lax";
  return [
    `${SESSION_COOKIE}=${token}; ${base}; HttpOnly; Max-Age=${maxAgeSec}`,
    `${HINT_COOKIE}=1; ${base}; Max-Age=${maxAgeSec}`,
  ];
}

function wantsJson(request) {
  const mode = (request.headers.get("sec-fetch-mode") || "").toLowerCase();
  if (mode === "navigate" || mode === "nested-navigate") return false;
  const accept = (request.headers.get("accept") || "").toLowerCase();
  return accept.includes("application/json") && !accept.includes("text/html");
}

async function legacyUserSub(db, identity) {
  const tables = ["shipsite_users", "site_end_users", "users"];
  for (const table of tables) {
    let cols;
    try {
      const result = await db.prepare(`PRAGMA table_info(${table})`).all();
      cols = (result.results || []).map((row) => String(row.name || ""));
    } catch { continue; }
    if (!cols.length) continue;
    const emailCol = ["email", "user_email", "primary_email"].find((c) => cols.includes(c));
    const keyCol = ["user_sub", "sub", "google_sub"].find((c) => cols.includes(c));
    if (!emailCol || !keyCol) continue;
    try {
      const row = await db.prepare(`SELECT ${keyCol} AS k FROM ${table} WHERE LOWER(${emailCol})=LOWER(?) LIMIT 1`)
        .bind(identity.email).first();
      if (row && typeof row.k === "string" && row.k) return row.k;
    } catch { /* column layout differs */ }
  }
  return null;
}

function nativeBindings(db, binding, { sub, email }) {
  if (binding === "user_sub") {
    // A profile has no separate provider key. The signed subject itself
    // must match user_sub. The profile's id is never an account mapping.
    return db.prepare(`SELECT user_sub AS user_id, user_sub AS provider_id FROM shipsite_auth_identities
      WHERE user_sub=? OR LOWER(email)=LOWER(?) LIMIT 2`).bind(sub, email).all();
  }
  if (binding === "provider_sub") {
    // Reject a collision with a non-Google account and more than one
    // Google subject pointing at the same local user, even across emails.
    return db.prepare(`SELECT user_sub AS user_id, CASE WHEN provider='google' THEN provider_sub END AS provider_id
      FROM shipsite_auth_identities WHERE user_sub=? OR (provider='google' AND
        (provider_sub=? OR LOWER(email)=LOWER(?) OR user_sub IN (
          SELECT user_sub FROM shipsite_auth_identities WHERE provider='google' AND provider_sub=?
        ))) LIMIT 2`).bind(sub, sub, email, sub).all();
  }
  return db.prepare(`SELECT DISTINCT user_id, provider_id FROM shipsite_auth_identities
    WHERE provider='google' AND (provider_id=? OR LOWER(email)=LOWER(?) OR user_id=?) LIMIT 2`)
    .bind(sub, email, sub).all();
}

async function providerUserSub(db, identity, binding) {
  // Recheck the site's Google binding even when a bridge row already exists.
  // Other providers, profile resolvers and email-based migrations cannot prove it.
  const { sub, email, name, picture } = identity;
  const { results } = await nativeBindings(db, binding, identity);
  let userSub = sub;
  if (results.length) {
    const row = results[0];
    if (results.length !== 1 || row.provider_id !== sub || typeof row.user_id !== "string"
      || !row.user_id || row.user_id.length > 255) throw new Error("auth_legacy_identity_unconfirmed");
    userSub = row.user_id;
  }

  // Keep the conflict check and write atomic across concurrent callbacks.
  // A repeat may refresh the profile, but cannot change either account key.
  const now = Date.now();
  const saved = await db.prepare(`INSERT INTO shipsite_bridge_identities
    (sub,email,user_sub,name,picture,created_at_ms,updated_at_ms)
    SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (
      SELECT 1 FROM shipsite_bridge_identities
      WHERE sub<>? AND (LOWER(email)=LOWER(?) OR user_sub=?)
    )
    ON CONFLICT(sub) DO UPDATE SET name=excluded.name,picture=excluded.picture,updated_at_ms=excluded.updated_at_ms
    WHERE shipsite_bridge_identities.user_sub=excluded.user_sub`)
    .bind(sub, email, userSub, name, picture, now, now, sub, email, userSub).run();
  if (Number(saved?.meta?.changes) !== 1) throw new Error("auth_legacy_identity_unconfirmed");
  return userSub;
}

async function stableUserSub(db, identity, options) {
  const { identities, binding } = await visitorTables(db);
  if (binding) return providerUserSub(db, identity, binding);
  const now = Date.now();
  const bySub = await db.prepare(`SELECT user_sub FROM ${identities} WHERE sub=?`).bind(identity.sub).first();
  if (bySub?.user_sub) {
    await db.prepare(`UPDATE ${identities} SET name=?,picture=?,updated_at_ms=? WHERE sub=?`)
      .bind(identity.name, identity.picture, now, identity.sub).run();
    return bySub.user_sub;
  }
  const byEmail = await db.prepare(`SELECT user_sub FROM ${identities} WHERE LOWER(email)=LOWER(?) ORDER BY updated_at_ms DESC LIMIT 1`)
    .bind(identity.email).first();
  if (byEmail?.user_sub) {
    await db.prepare(`UPDATE ${identities} SET sub=?,name=?,picture=?,updated_at_ms=? WHERE user_sub=?`)
      .bind(identity.sub, identity.name, identity.picture, now, byEmail.user_sub).run();
    return byEmail.user_sub;
  }
  let resolved = null;
  if (typeof options.resolveUserSub === "function") resolved = await options.resolveUserSub(identity, db);
  if (!resolved) resolved = await legacyUserSub(db, identity);
  const userSub = typeof resolved === "string" && resolved ? resolved.slice(0, 255) : identity.sub;
  try {
    await db.prepare(`INSERT INTO ${identities} (sub,email,user_sub,name,picture,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?)`)
      .bind(identity.sub, identity.email, userSub, identity.name, identity.picture, now, now).run();
  } catch (error) {
    const raced = await db.prepare(`SELECT user_sub FROM ${identities} WHERE sub=? AND LOWER(email)=LOWER(?) LIMIT 1`)
      .bind(identity.sub, identity.email).first();
    if (raced?.user_sub) return raced.user_sub;
    throw error;
  }
  return userSub;
}

async function handleConfig(env, options) {
  const ready = Boolean(unifiedBrokerConfig(env));
  const body = { sign_in_ready: ready, unified_broker: true };
  const flags = options.publicFlags && typeof options.publicFlags === "object" ? options.publicFlags : {};
  for (const [key, value] of Object.entries(flags)) {
    if (typeof value === "boolean" && key !== "sign_in_ready" && key !== "unified_broker" && /^[a-z0-9_]{1,48}$/i.test(key)) body[key] = value;
  }
  return json(body, 200);
}

async function handleStart(request, env, options) {
  const config = unifiedBrokerConfig(env);
  const origin = new URL(request.url).origin;
  const url = new URL(request.url);
  const destination = safeSiteDestination(url.searchParams.get("returnTo") ?? url.searchParams.get("return_to") ?? url.searchParams.get("return"), origin);
  if (!config || !env.DB) {
    if (wantsJson(request)) return json({ error: "google_auth_not_configured" }, 409);
    return Response.redirect(origin + "/?sign_in=google_auth_not_configured", 302);
  }
  await ensureTables(env.DB);
  const now = Date.now();
  const state = randomHex(32);
  const proof = randomToken(32);
  await env.DB.prepare("INSERT INTO shipsite_auth_attempts (state_hash,proof_hash,return_to,expires_at_ms) VALUES (?,?,?,?)")
    .bind(await sha256Hex(state), await sha256Hex(proof), destination, now + ATTEMPT_TTL_MS).run();
  // Opportunistic cleanup of expired attempts (at most once per isolate minute).
  if (!options.skipCleanup) await env.DB.prepare("DELETE FROM shipsite_auth_attempts WHERE expires_at_ms<?").bind(now - ATTEMPT_TTL_MS).run().catch(() => {});

  const callback = origin + "/api/auth/google/callback";
  const boundProject = typeof env.SHIPSITE_BRIDGE_PROJECT === "string" && env.SHIPSITE_BRIDGE_PROJECT.trim() ? env.SHIPSITE_BRIDGE_PROJECT.trim() : "";
  const projectId = boundProject || options.projectId || env.SHIPSITE_PROJECT_ID || "";
  if (!/^prj_[A-Za-z0-9_-]{4,64}$/.test(projectId)) return json({ error: "project_id_missing" }, 503);
  const brokerUrl = new URL(config.url);
  brokerUrl.searchParams.set("project", projectId);
  brokerUrl.searchParams.set("siteState", state);
  brokerUrl.searchParams.set("returnTo", callback);

  const prior = parseAttemptCookie(request).filter((entry) => entry.state !== state);
  prior.push({ state, proof });
  const cookie = attemptCookieHeader(request, prior.slice(-MAX_ATTEMPTS_PER_COOKIE));
  if (wantsJson(request)) return json({ url: brokerUrl.toString() }, 200, { "Set-Cookie": cookie });
  return new Response(null, { status: 302, headers: { Location: brokerUrl.toString(), "Cache-Control": "no-store", "Set-Cookie": cookie } });
}

/**
 * Insert only columns the live table has. Required columns without defaults are
 * filled only for known session semantics (timestamps, user identity, host, numeric
 * expires, profile JSON); any other required column refuses before INSERT so no
 * permission, tenant or unknown field is ever guessed.
 */
async function insertSessionRow(db, fields) {
  const { sessions } = await visitorTables(db);
  let info = await db.prepare(`PRAGMA table_info(${sessions})`).all();
  let rows = info.results || [];
  const present = new Set(rows.map((r) => String(r.name || "")));
  if (!present.has("id") || !present.has("expires_at")) throw new Error("shipsite_sessions_unreadable");
  for (const col of ["token_hash", "user_sub", "user_email"]) {
    if (!present.has(col)) {
      try { await db.prepare(`ALTER TABLE ${sessions} ADD COLUMN ${col} TEXT`).run(); } catch { /* concurrent add or unsupported */ }
    }
  }
  info = await db.prepare(`PRAGMA table_info(${sessions})`).all();
  rows = info.results || [];
  const cols = rows.map((r) => String(r.name || ""));
  if (!["id", "token_hash", "user_sub", "user_email", "expires_at"].every((c) => cols.includes(c))) {
    throw new Error("shipsite_sessions_unreadable");
  }
  const nowIso = new Date().toISOString();
  const base = {
    id: fields.id,
    token_hash: fields.tokenHash,
    user_sub: fields.userSub,
    user_email: fields.userEmail,
    expires_at: fields.expiresAt,
  };
  const names = Object.keys(base).filter((k) => {
    if (!cols.includes(k)) return false;
    if (k === "id") {
      const idCol = rows.find((r) => String(r.name || "") === "id");
      if (idCol && Number(idCol.pk || 0) !== 0 && /INT/i.test(String(idCol.type || ""))) return false;
    }
    return true;
  });
  const params = names.map((k) => base[k]);
  for (const c of rows) {
    const name = String(c.name || "");
    if (!name || names.includes(name) || Number(c.pk || 0) !== 0) continue;
    if (Number(c.notnull || 0) === 1 && (c.dflt_value === null || c.dflt_value === undefined)) {
      if (/(_at|_time|date)$/i.test(name)) {
        names.push(name);
        params.push(nowIso);
      } else if (/^user(_id)?$/i.test(name) || name === "sub" || name === "google_sub") {
        names.push(name);
        params.push(fields.userSub);
      } else if (name === "email") {
        names.push(name);
        params.push(fields.userEmail);
      } else {
        const ctype = String(c.type || "").toUpperCase();
        if (name === "host" && /TEXT|CHAR|CLOB/i.test(ctype)) {
          if (!fields.host) throw new Error("shipsite_sessions_required_column_unmapped");
          names.push(name);
          params.push(String(fields.host));
        } else if (name === "expires" && /INT/i.test(ctype)) {
          names.push(name);
          params.push(Math.floor(Date.now() / 1000) + SESSION_TTL_SEC);
        } else if (name === "profile" && /TEXT|CHAR|CLOB/i.test(ctype)) {
          names.push(name);
          params.push(JSON.stringify({ sub: fields.userSub, email: fields.userEmail }));
        } else {
          throw new Error("shipsite_sessions_required_column_unmapped");
        }
      }
    }
  }
  await db.prepare(`INSERT INTO ${sessions} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`)
    .bind(...params).run();
}

async function handleCallback(request, env, options) {
  if (!env.DB) return json({ error: "auth_db_missing" }, 503);
  await ensureTables(env.DB);
  const url = new URL(request.url);
  const origin = url.origin;
  const brokerState = url.searchParams.get("broker_state") || "";
  const brokerError = url.searchParams.get("shipsite_broker_error");

  const consumeAttempt = async (requireProof) => {
    if (!/^[0-9a-f]{16,128}$/.test(brokerState)) return null;
    const stateHash = await sha256Hex(brokerState);
    const row = await env.DB.prepare("SELECT state_hash,proof_hash,return_to,expires_at_ms,used_at_ms FROM shipsite_auth_attempts WHERE state_hash=?")
      .bind(stateHash).first();
    if (!row || row.used_at_ms || Number(row.expires_at_ms) <= Date.now()) return null;
    if (requireProof) {
      const cookieEntry = parseAttemptCookie(request).find((entry) => entry.state === brokerState);
      if (!cookieEntry || await sha256Hex(cookieEntry.proof) !== row.proof_hash) return null;
    }
    const changed = await env.DB.prepare("UPDATE shipsite_auth_attempts SET used_at_ms=? WHERE state_hash=? AND used_at_ms IS NULL AND expires_at_ms>?")
      .bind(Date.now(), stateHash, Date.now()).run();
    if (Number(changed?.meta?.changes ?? 0) !== 1) return null;
    return row;
  };

  const remainingCookie = (consumedState) => {
    const rest = parseAttemptCookie(request).filter((entry) => entry.state !== consumedState);
    return attemptCookieHeader(request, rest);
  };

  if (brokerError) {
    const row = await consumeAttempt(false);
    const target = row ? new URL(row.return_to) : new URL(origin + "/");
    target.searchParams.set("sign_in_error", "google_login_cancelled");
    const headers = new Headers({ Location: target.toString(), "Cache-Control": "no-store" });
    headers.append("Set-Cookie", remainingCookie(brokerState));
    return new Response(null, { status: 302, headers });
  }

  const config = unifiedBrokerConfig(env);
  if (!config) return json({ error: "google_auth_not_configured" }, 409);
  const assertion = url.searchParams.get("shipsite_assertion") || "";
  const identity = await verifyBrokerAssertion(assertion, config.key, origin, brokerState);
  if (!identity) return json({ error: "assertion_invalid" }, 400);
  const row = await consumeAttempt(true);
  if (!row) return json({ error: "state_invalid_expired_or_used" }, 400);

  let destination = safeSiteDestination(row.return_to, origin);
  if (new URL(destination).origin !== origin) destination = origin + "/";

  const userSub = await stableUserSub(env.DB, identity, options);
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + SESSION_TTL_SEC * 1000).toISOString();
  await insertSessionRow(env.DB, { id, tokenHash, userSub, userEmail: identity.email, expiresAt, host: url.host });
  if (typeof options.onUser === "function") {
    try { await options.onUser({ userSub, ...identity, sessionId: id }, env); } catch { /* profile sync is non-fatal */ }
  }

  const headers = new Headers({ Location: destination, "Cache-Control": "no-store", Pragma: "no-cache" });
  for (const cookie of sessionCookieHeaders(request, token)) headers.append("Set-Cookie", cookie);
  headers.append("Set-Cookie", remainingCookie(brokerState));
  return new Response(null, { status: 302, headers });
}

// Display only. This code neither grants access nor links identities. A
// receipt for a session remains authoritative. For the local account
// layouts, require an unexpired grant AND a matching settled purchase in
// this site's main database. A plan catalog, guest or email never identifies
// the owner. Do not probe native numeric-account IDs with a Google subject.
function validThrough(value, now) {
  if (value == null) return true; // existing active, non-expiring plan
  const numeric = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value));
  const end = numeric ? Number(value) : Date.parse(value);
  return Number.isFinite(end) && (numeric && end < 1e12 ? end * 1000 : end) > now;
}

// The site's payment runtime keeps a separate guest row and user row.
// Never turn an email, a plan name, or a subscription update by itself
// into evidence of a signed-in user's purchase. No order or grant writes.
async function paidSubject(env, row) {
  const project = env.SHIPSITE_PROJECT_ID;
  const mode = env.SHIPSITE_ENVIRONMENT === "production" ? "live" : env.SHIPSITE_ENVIRONMENT === "preview" ? "test" : null;
  const sub = row.user_sub;
  if (!mode || typeof project !== "string" || !/^prj_[A-Za-z0-9_-]{4,64}$/.test(project) ||
      project !== env.SHIPSITE_BRIDGE_PROJECT || typeof sub !== "string" || !sub.trim() ||
      sub !== sub.trim() || sub.length > 200 || /^(?:guest|anonymous|null|undefined)$/i.test(sub)) return null;
  // payOrder inserts "owner" before checkout. Settlement upserts that row
  // without changing its creator. The grant must still be issued by Stripe.
  const { results } = await env.DB.prepare(
    "SELECT e.plan_key, e.subscription_id, e.current_period_end, o.payment_id " +
    "FROM main.shipsite_entitlements e JOIN main.shipsite_pay_orders o ON o.id=e.order_id " +
    "WHERE e.subject=? AND e.user_sub=? AND o.user_sub=? AND e.mode=? AND o.mode=? " +
    "AND e.provider='stripe' AND o.provider IN ('stripe','owner') AND e.status='active' AND o.status='paid' " +
    "AND length(trim(e.order_id))>0 AND e.plan_key=o.plan AND e.subscription_id IS o.subscription_id " +
    "AND typeof(o.amount_minor)='integer' AND o.amount_minor>0 AND lower(o.currency)='usd' LIMIT 2",
  ).bind("user:" + sub, sub, sub, mode, mode).all();
  if (results?.length !== 1) return null;
  const { plan_key: plan, current_period_end: end, subscription_id: subscription, payment_id: payment } = results[0];
  if (typeof plan !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(plan) || plan === "free") return null;
  const until = typeof end === "string" ? Date.parse(end) : NaN;
  if (!Number.isFinite(until) || until <= Date.now() ||
      new Date(until).toISOString() !== end.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) return null;
  if (subscription === null) {
    return typeof payment === "string" && /^pi_[A-Za-z0-9]+$/.test(payment) ? { plan, subscription: false } : null;
  }
  return typeof subscription === "string" && /^sub_[A-Za-z0-9]+$/.test(subscription) ? { plan, subscription: true } : null;
}

async function accountTier(db, sessions, row, tables) {
  const now = Date.now();
  if (!tables || tables.has("shipsite_plans")) {
    const plan = await db.prepare("SELECT tier,current_period_end FROM shipsite_plans WHERE client_ref=? AND status='active' ORDER BY current_period_end DESC LIMIT 1")
      .bind(row.id).first();
    if (plan) return validThrough(plan.current_period_end, now) ? plan.tier : null;
  }
  if (tables && (!tables.has("plans") || !tables.has("orders"))) return null;
  if (sessions !== "shipsite_sessions" || typeof row.user_sub !== "string" || !row.user_sub.trim()) return null;
  const { results } = await db.prepare("PRAGMA main.table_info(plans)").all();
  const names = new Set(results.map(r => r.name));
  if (!names.has("user_id") || !names.has("tier")) return null;
  const byOrder = names.has("order_id") && names.has("tier_id") && names.has("expires_at") && names.has("source");
  const bySubscription = names.has("paid_until") && names.has("subscription_id") && names.has("verified_at") && names.has("refunded_at");
  if (byOrder === bySubscription) return null;
  if (byOrder) {
    const plan = await db.prepare(
      "SELECT p.tier FROM main.plans p JOIN main.orders o ON o.id=p.order_id AND o.user_id=p.user_id " +
      "AND o.tier_id=p.tier_id AND o.tier=p.tier WHERE p.user_id=? AND p.source='stripe_verified' " +
      "AND typeof(p.expires_at)='integer' AND p.expires_at>? AND o.status='paid' " +
      "AND length(trim(o.stripe_session_id))>0 AND typeof(o.amount_paid_usd) IN ('integer','real') " +
      "AND o.amount_paid_usd>0 AND lower(o.currency)='usd' LIMIT 1",
    ).bind("usr_" + row.user_sub, now).first();
    return plan?.tier;
  }
  if (tables && !tables.has("users")) return null;
  const plan = await db.prepare(
    "SELECT p.tier FROM main.users u JOIN main.plans p ON p.user_id=u.id " +
    "JOIN main.orders o ON o.user_id=u.id AND o.subscription_id=p.subscription_id AND o.tier=p.tier " +
    "WHERE u.google_sub=? AND length(trim(u.customer_id))>0 AND length(trim(p.subscription_id))>0 " +
    "AND p.status='active' AND typeof(p.paid_until)='integer' AND p.paid_until>? AND p.refunded_at IS NULL " +
    "AND typeof(p.verified_at)='integer' AND p.verified_at>0 AND o.status='paid' AND o.refunded_at IS NULL " +
    "AND typeof(o.paid_at)='integer' AND o.paid_at>0 AND length(trim(o.invoice_id))>0 " +
    "AND typeof(o.amount_cents)='integer' AND o.amount_cents>0 AND length(trim(o.currency))=3 LIMIT 1",
  ).bind(row.user_sub, now).first();
  return plan?.tier === "studio-year" ? "studio" : plan?.tier === "pro-year" ? "pro" : plan?.tier;
}

async function handleMe(request, env) {
  const token = readCookieValues(request, SESSION_COOKIE)[0] || "";
  if (!token || !/^[A-Za-z0-9_-]{16,128}$/.test(token) || !env.DB) return json({ signedIn: false }, 401);
  try {
    const tokenHash = await sha256Hex(token);
    const { sessions, identities } = await visitorTables(env.DB);
    const row = await env.DB.prepare(`SELECT id, user_sub, user_email, expires_at FROM ${sessions} WHERE token_hash=? LIMIT 1`).bind(tokenHash).first();
    if (!row) return json({ signedIn: false }, 401);
    const rawExp = row.expires_at;
    let expMs = typeof rawExp === "number" ? rawExp : Date.parse(String(rawExp || ""));
    if (typeof rawExp === "number" && expMs < 1e12) expMs *= 1000;
    if (!Number.isFinite(expMs) || expMs <= Date.now()) return json({ signedIn: false }, 401);
    let name = null, picture = null, tables;
    try {
      // Old sites can have either, both, or neither layout. Avoid probing
      // absent tables with failing statements on every account read.
      const schema = await env.DB.prepare(
        "SELECT name FROM main.sqlite_master WHERE (type IN ('table','view') AND name IN (?,'shipsite_plans')) " +
        "OR (type='table' AND name IN ('plans','orders','users','shipsite_pay_orders','shipsite_entitlements'))",
      ).bind(identities).all();
      tables = new Set(schema.results.map(r => r.name));
    } catch { /* preserve the session-keyed read on older database adapters */ }
    try {
      if (!tables || tables.has(identities)) {
        const identity = await env.DB.prepare(`SELECT name, picture FROM ${identities} WHERE user_sub=? LIMIT 1`).bind(row.user_sub).first();
        if (identity) { name = identity.name || null; picture = identity.picture || null; }
      }
    } catch { /* identity table optional */ }
    let plan = "free", subscription = false;
    try {
      if (sessions === "shipsite_sessions" && tables?.has("shipsite_entitlements") && tables.has("shipsite_pay_orders") &&
          !tables.has("shipsite_plans") && !tables.has("plans") && !tables.has("orders")) {
        const paid = await paidSubject(env, row);
        if (paid) ({ plan, subscription } = paid);
      } else {
        const tier = await accountTier(env.DB, sessions, row, tables);
        if (typeof tier === "string" && tier.trim() && tier !== "free") { plan = tier; subscription = true; }
      }
    } catch { /* plan table optional */ }
    return json({ signedIn: true, user: { email: row.user_email, name, picture }, plan, subscription }, 200);
  } catch {
    return json({ signedIn: false }, 401);
  }
}

async function handleLogout(request, env) {
  const token = readCookieValues(request, SESSION_COOKIE)[0] || "";
  if (token && env.DB) {
    try {
      const tokenHash = await sha256Hex(token);
      const { sessions } = await visitorTables(env.DB);
      await env.DB.prepare(`DELETE FROM ${sessions} WHERE token_hash=?`).bind(tokenHash).run();
    } catch { /* best-effort session cleanup */ }
  }
  const headers = new Headers({ "Cache-Control": "no-store", Pragma: "no-cache" });
  for (const c of sessionCookieHeaders(request, "", 0)) headers.append("Set-Cookie", c);
  if (wantsJson(request) || (request.headers.get("x-requested-with") || "").toLowerCase() === "fetch") {
    headers.set("Content-Type", "application/json");
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }
  headers.set("Location", new URL(request.url).origin + "/");
  return new Response(null, { status: 303, headers });
}

/**
 * Handle unified Google broker auth. When broker secrets are bound it serves
 * sign-in plus /api/auth/me and /api/auth/logout in the same site database;
 * when unbound it returns null for all of them so site handlers serve them.
 */
export async function handleShipsiteAuth(request, env, options = {}) {
  let pathname = "/";
  try { pathname = new URL(request.url).pathname.replace(/\/+$/, "") || "/"; } catch { return null; }
  // Inert status probe for the platform's control-plane migrator only: works
  // even before broker secrets are bound, never creates a session or redirects.
  if (request.method === "GET" && pathname === "/api/_shipsite/unified-status") {
    return json({ unified_broker: true, bridge_bound: Boolean(unifiedBrokerConfig(env)), module_rev: 4 }, 200);
  }
  if (!unifiedBrokerConfig(env)) return null;
  if (pathname === "/api/auth/logout" && (request.method === "GET" || request.method === "POST")) {
    try { return await handleLogout(request, env); } catch { return json({ ok: false }, 500); }
  }
  if (request.method !== "GET") return null;
  if (pathname === "/api/auth/me") {
    try { return await handleMe(request, env); } catch { return json({ signedIn: false }, 401); }
  }
  if (pathname === "/api/auth/config") return handleConfig(env, options);
  if (pathname === "/api/auth/google/start") return handleStart(request, env, options);
  if (pathname === "/api/auth/google/callback") {
    try {
      return await handleCallback(request, env, options);
    } catch (error) {
      try { console.warn("shipsite_auth_callback_failed", String((error && error.message) || error).slice(0, 160)); } catch {}
      const origin = new URL(request.url).origin;
      if (wantsJson(request)) return json({ error: "auth_callback_failed" }, 503);
      return Response.redirect(origin + "/?sign_in=auth_callback_failed", 302);
    }
  }
  return null;
}
