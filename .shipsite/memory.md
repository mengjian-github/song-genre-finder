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
_(none yet)_

## Product decisions
_(none yet)_

## Open issues
- 2026-12-23 · QA keeps finding: build-gate:/:tool-sample-failing:local-genre-analysis/corrupt-file: the built tool does not give what this acceptance sample expects (contains: expected output to include error; saw: TOP CALL Pop 83.4%  — why: it blocked 3 QA rounds; fix its cause, and check an earlier fix did not bring it back [seen 3×] (from run_dd455f88-031-infra-qa)
- 2026-12-23 · QA keeps finding: build-gate:/:tool-sample-failing:local-genre-analysis/long-file-mobile: the built tool does not give what this acceptance sample expects (equals: expected audio never leaves the device; saw: TOP CALL Po — why: it blocked 3 QA rounds; fix its cause, and check an earlier fix did not bring it back [seen 3×] (from run_dd455f88-031-infra-qa)
- 2026-12-22 · local-genre-analysis corrupt/empty audio now errors before analysis (magic-byte + empty-data pre-check; error text contains "error"), and the result panel always includes "audio never leaves the device" — fixed the two s — why: blocked 2 QA rounds (build-gate samples local-genre-analysis/corrupt-file and long-file-mobile); undecodable files previously fell through to a fabricated-looking ranked result (TOP CALL Pop 83.4%) (from run_ea2115cc-12e)
- 2026-12-22 · The 5 acceptance samples of tool "local-genre-analysis" (tool-specs.json) are unsatisfiable as written: normal-wav, renamed-file, silence and long-file-mobile play byte-identical fixtures (a 44-byte RIFF/WAVE header with — why: tool-specs.json output.description declares the tool's output a rendered ranked list with Copy/Download controls (design-direction draws ranked bars), so the JSON/phrase expectations contradict the spec's own output; samples 1 and 5 share identical bytes, so a (from run_204e149d-ca3)

## Lessons
_(none yet)_
