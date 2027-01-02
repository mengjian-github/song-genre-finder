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
- 2027-01-02 · 2027-01-02 在正式站（ver_fc3dabbe-f74）电脑与手机各实点一次「Try a sample」：Electronic / Dance 16.9%、Rock 12.4%、Pop 11.4%、Hip-Hop 10.5%、Reggae 9.3%（手机 9.4%）、118 BPM、能量 71/100、89% 低于 250 Hz、节拍相关 0.75（手机 0.74）、分段 0:00 与 0:12 一致；首页「A real sa — why: 该增长项已交付并复核，避免在观察期和构建通道故障期间重复排队改首页或重复上报 (from dijiang:turn_7cdb8500cad64f59aecc)
- 2027-01-01 · 首页「A real sample run, start to finish」实测示例已上线（ver_fc3dabbe-f74），2027-01-01 复跑 Try a sample 一致：Electronic / Dance 17.0%、Rock 12.4%、Pop 11.5%、Hip-Hop 10.6%、Reggae 9.2%、118 BPM、能量 71/100、89% 低于 250 Hz、节拍相关 0.75、分段 0:00/0:12 — why: 该增长项的首页实测示例已交付并复核，避免重复排队修改观察期内的首页 (from dijiang:turn_23c5126dab024e90842a)
- 2026-12-31 · Site Song Genre Finder: 首页「真实识别结果」与判读方法已在 ver_fc3dabbe-f74 上线并复测一致（Electronic / Dance 16.8%、118 BPM、能量 71/100、89% 低于 250 Hz、节拍相关度 0.74、分段 0:00 与 0:12 一致）。今日 strat-2026-12-31 指南页 run_4b1afae1-e54 因文案 1547/1700 词被拒两次而失败，本窗 — why: 避免重复提交与误报已上线状态 (from dijiang:turn_5eb02b2845a24a019dfc)
