// Platform-owned. Wrap the site's existing fetch handler, not the provider client.
// Only advertise this on sites whose checkout returns a hosted redirect or sign-in.
export function checkoutHandoff(handle, unavailable = () => false) {
  return async function (request, env, ctx) {
    const url = new URL(request.url);
    if (request.method !== "GET") return handle.call(this, request, env, ctx);
    if (url.pathname === "/api/pay/status") {
      const response = await handle.call(this, request, env, ctx);
      if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return response;
      const copy = new Response(response.body, response);
      copy.headers.set("X-Shipsite-Checkout", "inline-v1");
      return copy;
    }
    if (!/^\/api\/pay\/checkout\/?$/.test(url.pathname) ||
        request.headers.get("X-Shipsite-Checkout") !== "inline-v1") {
      return handle.call(this, request, env, ctx);
    }
    const reply = (value, status) => Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
    const failed = () => reply({ error: "checkout_unavailable" }, 503);
    try {
      // Only a fresh explicit refusal for the current live store should skip the provider.
      if (await unavailable(request, env) === true) return failed();
      const response = await handle.call(this, request, env, ctx);
      const destination = response.headers.get("Location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !destination) return failed();
      const next = new URL(destination, url);
      if (next.protocol !== "https:" || next.username || next.password ||
          (next.origin === url.origin && /^\/api\/pay\/checkout\/?$/.test(next.pathname))) return failed();
      // Preserve session cookies (including the sign-in state), never the provider's error body.
      const out = reply({ redirect: next.href }, 200);
      if (response.headers.has("Set-Cookie")) {
        const cookies = response.headers.getSetCookie?.() ?? response.headers.getAll("Set-Cookie");
        for (const cookie of cookies) out.headers.append("Set-Cookie", cookie);
      }
      return out;
    } catch {
      return failed();
    }
  };
}
