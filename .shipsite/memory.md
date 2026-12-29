# Site memory

<!-- site-memory/1 -->

What this site's agents (the engineer, its repairs, the designer and the maker) decided and learned, so a mistake fixed once stays fixed.
Every build, repair and design run reads it first. It is your file: edit, add or delete any line, and add sections of your own.
One line per entry: `- date · what — why: reason (from where)`.
An owner decision that relays your words reads `- date · intent — owner's words: "…" — examples, not rules: … — why: …`: your words kept verbatim, the intent in one sentence, and what you named only as an example.

## Owner decisions
- 2026-12-27 · 本站保留本机解码、工具首屏、技术细节折叠、反馈入口及排名和隐私提示，样例和有效文件的前五名结果可下载和复制，窄屏不截断。 — owner's words: "保留本机解码、工具首屏、技术细节折叠、反馈入口及排名和隐私提示" — examples, not rules: 前五名可下载和复制; 窄屏无截断 — why: 操作者要求在本次小范围修复中不改动这些既有功能与提示。 (from owner)
- 2026-12-25 · Add the unified Google sign-in and Stripe relay modules on Song Genre Finder's existing code, keep fulfillment logic shared, and set the verified isolated preview and production D1 bindings plus worker-first API handling — owner's words: "Mount the platform unified Google sign-in bridge and verified Stripe relay modules in worker.mjs on the current code (exact provided files), sharing the site fulfillment logic; never create pages or change pricing, and set the verified isolated preview and production D1 bindings and worker-first API handling in wrangler.toml." — examples, not rules: never create pages; change pricing — why: The operator wants the platform's verified sign-in and payment capability wired into this site's existing worker without expanding its pages or altering its prices. (from owner)

## Never do
- 2026-12-29 · Never stub or short-circuit Stripe fulfillment: worker.mjs must mount handleShipsiteRelay with fulfill: (event, e) => fulfillStripeEvent(event, e), and backend/api.mjs /api/pay/webhook must call that same shared fulfillS — why: Publish was refused (site_tree_unpublishable) because worker.mjs relay acknowledged every event without processing payment, and backend/api.mjs granted on completed-but-unpaid sessions and mismatched order columns/plan keys. (from run_3a81540b-95d)

## Product decisions
- 2026-12-29 · Maker chose build_backend: Fix the Stripe relay mount and payment fulfillment in worker.mjs and backend/api.mjs (plus backend/ helpers and a new additive migration under migrations/ only — why: Both build-check refusals are server-side payment handlers (worker.mjs relay mount and backend/api.mjs Stripe return/webhook/plan/fulfillment), so this is a backend code defect, not a page, design, copy or pricing-ladder problem. owner-acco (from run_3a81540b-95d)

## Open issues
- 2026-12-23 · QA keeps finding: build-gate:/:tool-sample-failing:local-genre-analysis/corrupt-file: the built tool does not give what this acceptance sample expects (contains: expected output to include error; saw: TOP CALL Pop 83.4%  — why: it blocked 3 QA rounds; fix its cause, and check an earlier fix did not bring it back [seen 3×] (from run_dd455f88-031-infra-qa)
- 2026-12-23 · QA keeps finding: build-gate:/:tool-sample-failing:local-genre-analysis/long-file-mobile: the built tool does not give what this acceptance sample expects (equals: expected audio never leaves the device; saw: TOP CALL Po — why: it blocked 3 QA rounds; fix its cause, and check an earlier fix did not bring it back [seen 3×] (from run_dd455f88-031-infra-qa)

## Lessons
_(none yet)_
