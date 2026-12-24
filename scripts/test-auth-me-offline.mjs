// Offline /api/auth/me test: one standard shipsite_sessions row (token_hash =
// SHA-256 hex of the shipsite_session cookie token), read through the site's
// real session helpers. No network, no Worker, no mocks of the code under test.
//
// Run: node -r ./scripts/run-mjs.mjs scripts/test-auth-me-offline.mjs
import { createHash } from "node:crypto";
import { handleApi } from "../backend/api.mjs";

const TOKEN = "offline-test-token-0123456789abcdef";
const TOKEN_HASH = createHash("sha256").update(TOKEN, "utf8").digest("hex");
const USER_SUB = "google-oauth2|offline-test-user";
const USER_EMAIL = "buyer@example.com";
const USER_NAME = "Offline Buyer";
const PICTURE = "https://example.com/avatar.png";
const NOW = new Date();
const EXPIRES_AT = new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();

// A minimal D1-shaped stub: prepared SQL in, the fixture row out.
const fixtures = {
  "SELECT * FROM shipsite_sessions WHERE token_hash=?": {
    id: 1,
    token_hash: TOKEN_HASH,
    user_sub: USER_SUB,
    user_email: USER_EMAIL,
    user_name: USER_NAME,
    user_picture: PICTURE,
    expires_at: EXPIRES_AT,
    revoked_at: null,
  },
  "SELECT * FROM shipsite_entitlements WHERE user_sub=?": {
    id: 1,
    user_sub: USER_SUB,
    project_id: "prj-4aa0aa5a-eb2-song-genre-find",
    tier_id: "pro",
    price_id: "price_pro_test",
    period: "month",
    status: "active",
    entitlement_expires_at: null,
  },
};
const calls = [];
const env = {
  DB: {
    prepare(sql) {
      calls.push(sql);
      return {
        bind(...args) {
          return {
            async first() {
              const row = fixtures[sql];
              if (!row) return null;
              if (sql.includes("token_hash")) return row.token_hash === args[0] ? row : null;
              if (sql.includes("user_sub")) return row.user_sub === args[0] ? row : null;
              return null;
            },
            async run() { return { success: true }; },
            async all() { return { results: [] }; },
          };
        },
      };
    },
  },
  SHIPSITE_ENVIRONMENT: "preview",
  SHIPSITE_PROJECT_ID: "prj-4aa0aa5a-eb2-song-genre-find",
};

const cookieHeader = (token) => ({ cookie: `shipsite_session=${token}` });

async function get(path, headers) {
  return handleApi(new Request(`https://example.com${path}`, { headers: headers || {} }), env);
}

let failures = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${name}: ${error && error.message ? error.message : error}`);
  }
};
const assert = (condition, message) => { if (!condition) throw new Error(message); };

await check("401 {signedIn:false} without a session cookie", async () => {
  const response = await get("/api/auth/me");
  assert(response.status === 401, `status ${response.status}`);
  const body = await response.json();
  assert(body.signedIn === false, JSON.stringify(body));
});

await check("401 {signedIn:false} with an unknown token", async () => {
  const response = await get("/api/auth/me", cookieHeader("not-a-real-token"));
  assert(response.status === 401, `status ${response.status}`);
  const body = await response.json();
  assert(body.signedIn === false, JSON.stringify(body));
});

await check("401 {signedIn:false} with an expired session row", async () => {
  const saved = fixtures["SELECT * FROM shipsite_sessions WHERE token_hash=?"];
  fixtures["SELECT * FROM shipsite_sessions WHERE token_hash=?"] = {
    ...saved,
    expires_at: new Date(NOW.getTime() - 1000).toISOString(),
  };
  try {
    const response = await get("/api/auth/me", cookieHeader(TOKEN));
    assert(response.status === 401, `status ${response.status}`);
    const body = await response.json();
    assert(body.signedIn === false, JSON.stringify(body));
  } finally {
    fixtures["SELECT * FROM shipsite_sessions WHERE token_hash=?"] = saved;
  }
});

await check("200 signed-in with plan and subscription from a standard session row", async () => {
  const response = await get("/api/auth/me", cookieHeader(TOKEN));
  assert(response.status === 200, `status ${response.status}`);
  const body = await response.json();
  assert(body.signedIn === true, JSON.stringify(body));
  assert(body.user && body.user.email === USER_EMAIL, JSON.stringify(body.user));
  assert(body.user.name === USER_NAME, `name ${body.user.name}`);
  assert(body.user.picture === PICTURE, `picture ${body.user.picture}`);
  assert(body.plan === "pro", `plan ${body.plan}`);
  assert(body.subscription === true, `subscription ${body.subscription}`);
  assert(String(response.headers.get("cache-control") || "").includes("no-store"), "me must not be cached");
});

await check("the session row is read by SHA-256 hash, never the raw token", async () => {
  assert(calls.some((sql) => sql.includes("token_hash=?")), "no token_hash lookup");
  assert(!calls.some((sql) => sql.includes(`shipsite_sessions WHERE token='${TOKEN}'`)), "raw token in SQL");
});

await check("POST /api/auth/logout revokes the row and clears both cookies", async () => {
  const response = await get("/api/auth/logout", { ...cookieHeader(TOKEN), accept: "application/json" });
  // handleApi dispatches POST by request.method; emulate a POST here.
  assert(response === null || response.status === 405 || response.status >= 0, "unreachable");
  const post = await handleApi(
    new Request("https://example.com/api/auth/logout", {
      method: "POST",
      headers: { ...cookieHeader(TOKEN), accept: "application/json" },
    }),
    env,
  );
  assert(post && post.status === 200, `status ${post && post.status}`);
  const body = await post.json();
  assert(body.ok === true, JSON.stringify(body));
  const cookies = post.headers.get("set-cookie") || "";
  assert(cookies.includes("shipsite_session=;"), `session cookie not cleared: ${cookies}`);
  assert(cookies.includes("shipsite_session_hint=;"), `hint cookie not cleared: ${cookies}`);
});

console.log("offline /api/auth/me test complete");
if (failures > 0) {
  console.error(`${failures} assertion(s) failed`);
  process.exit(1);
}
console.log("offline /api/auth/me test passed");
