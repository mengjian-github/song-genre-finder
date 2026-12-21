// Mount on POST /api/tasks/resume after the site's own session verification.
// The site supplies an atomic transaction on its existing queue. The worker
// consumes resume_queued using the original inputs and execution key, never
// the checkout path. No client-supplied price, user, input or URL is accepted.
export async function resumePaidTask(request, { projectId, userId, origin, transaction }) {
  const reply = (state, status) => Response.json({ state }, { status, headers: { "cache-control": "no-store" } });
  if (request.method !== "POST") return reply("method", 405);
  if (!userId) return reply("login", 401);
  if (!projectId || !origin || request.headers.get("Origin") !== origin || new URL(request.url).origin !== origin) return reply("forbidden", 403);
  const body = await request.json().catch(() => null);
  const valid = id => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
  if (!valid(body?.taskId) || !Number.isSafeInteger(body.attempt) || body.attempt < 0) return reply("invalid", 400);
  // Return data, not a side effect, from the transaction. A racing completion,
  // refund or competing click must conflict with the same transactional read.
  const state = await transaction(async tx => {
    const task = await tx.task(projectId, userId, body.taskId);
    if (!task || task.projectId !== projectId || task.userId !== userId || task.id !== body.taskId || !valid(task.orderId)) return "missing";
    const order = await tx.order(projectId, userId, task.orderId);
    if (!order || order.id !== task.orderId || order.projectId !== projectId || order.userId !== userId ||
        order.payment !== "paid" || order.access !== "active" || order.refund !== "none" ||
        task.compensated !== false || task.debitCount !== 1 || !valid(task.executionKey)) return "review";
    if (task.state === "delivered") return "result";
    if (task.state === "running" || task.state === "resume_queued") return "pending";
    if (task.state !== "failed" || task.attempt !== body.attempt || task.inputs == null || task.retrySafe !== true) return "review";
    await tx.saveTask({ ...task, state: "resume_queued", attempt: task.attempt + 1 });
    return "queued";
  });
  return reply(state, state === "missing" ? 404 : state === "review" ? 409 : state === "result" ? 200 : 202);
}
