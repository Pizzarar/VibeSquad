# EXP21 · Is gpt-6.2-sol[high] a good tierA-security reviewer? (@per, read-only)

Plan: docs/PLAN_PER_EXP21_SOL_TIERA_REVIEW.md (main checkout, untracked at audit time). Source: idea-4139 (reviewer-pass 0.037 lifetime vs Opus 0.506, fixAfterMerge 0.063 vs 0).
Window: 2026-12-16 to 2026-12-28, origin/master @ 35c4fa1e3. No routing, profile, cap or gate change was made.

## Lean: KEEP Sol as a Tier A reviewer
Its FAILs are real catches (0 overturned). The low PASS rate comes from Sol being strict and being handed the hardest guard units. Do not demote on the 3.7% number. n is small (14 branches), so this is a lean, not a verdict.

## Method
- Run records: `~/.vibesquad/runner/agents/rn-*.jsonl`. A run counts if `created.meta.labels.stakes=tierA-security`, `vs.route` has `role=review`, and ts >= 2026-12-16. That gave 217 review runs (628 tierA-security runs in all: 405 implement, 6 planner).
- Verdict: first line `PASS|FAIL h/m/l <tip>` of the final message (after the last tool call). Sol often skips the verdict line and opens with `H1 [..]` findings; I read those as FAIL (11 runs) and counted H/M/L from the finding lines. About 40 Opus/Grok runs also lacked a verdict line; I classified those by reading them (9 Opus "PASS" misread by keyword were corrected by hand, 1 plan review excluded).
- Chains: runs grouped by `vs.review-branch`, ordered by ts, tip = `vs.review-tip`.
- Metric check (`server/providers-catalog.mjs:1021` messageVerdict, `:2174-2175`, `:6335`): pass = first or last output line says PASS. Blocked counts only for an explicit BLOCKED verdict and is removed from the denominator. A refusal, quota stop or cancel is neither pass nor blocked, so it sits in the denominator as non-PASS. Sol had 0 such runs (see A), so refusals do not explain its 3.7%. My run-level rate is 5/64 = 7.8%; the catalog lifetime number counts all time and differs in windowing, not in logic.
- Block B proxy "real": the next reviewed tip on the branch is a descendant of the FAIL tip (`git merge-base --is-ancestor`) and its diff touches a file the findings cite (`git diff --name-only`). For the sampled FAILs I also read the next review text. "False" = a later reviewer PASSes the same tip unchanged. "Unclear" = no later review in the runner records.
- Block C: merge = first first-parent commit on origin/master whose ancestry holds the unit's final PASS tip (fallback: branch name in merge subject). Fix = non-merge commit with subject starting `fix`/`bug`, committed 0-24h or 0-72h after the merge, touching a non-test, non-doc file from the merge diff, not an ancestor of the merge, and naming one of the unit's ids (idea-N, SolidN, branch) with word boundaries. A looser file-overlap-only version was tried and dropped: hot files and batch merges gave 30+ hits per unit.

## A · Census (2026-12-16 .. 12-28, review runs, stakes=tierA-security)
| Reviewer | runs | PASS | FAIL | infra/cancel/plan | H/M/L found | branches | first-try PASS (branch level) | cost/run (turn_done costUsd) |
|---|---:|---:|---:|---:|---|---:|---|---|
| gpt-6.2-sol high | 64 | 5 | 59 | 0 | 89/107/50 | 14 | 1/14 | $0.50 |
| claude-opus-5-5 (+ -high) | 97 | 70 | 22 | 5 (3 quota stops, 1 cancel, 1 plan review) | 16/81/257 | 52 | 33/48 known | $1.15 |
| grok-4.7 | 53 | 25 | 25 | 3 cancelled | 22/58/122 | 22 | 10/20 known | not recorded |
| gemini-4-neon | 3 | 3 | 0 | 0 | 0/0/5 | 3 | 3/3 | $0.83 |
Writers behind the reviewed branches: Sol 9 gemini, 4 claude, 1 mixed; Opus 44 gemini, 7 codex; Grok 15 gemini, 6 claude. Sol reviewed 4.6 rounds per branch on average: conf-dropoff-handoff 16 runs, hub-agy-mcp-guard 10, mod-review-denylist 5, bug-3760-buttons-catchup 5, bug-4050 5. Sol ran as a failover pick (`vs.route ... why=failover`, e.g. rn-020e00d2d4c4). All 64 Sol runs are listed at the end.

## B · Manual read of FAILs
Sol sample 20 (all 7 terminal FAILs + the first FAIL of every branch + 3 more). Next-tip evidence read in each next review.
| Sol FAIL (rn) | branch @ FAIL tip | next tip / next reviewer | call |
|---|---|---|---|
| rn-972d49f5e795 | unit-and-phone-p1b fc354eb98 | 32fe04dda, rn-e04240a1b84b (race M1 still open then fixed through r6 PASS 46b88f46e by Neon rn-d87194df0a7d) | real |
| rn-9581b988610b | bug-2921-deny-resume f8783c729 | 3a2da96cf, rn-974272eeb0be (H2 verdict-boundary issue reproduced in successor) | real |
| rn-974272eeb0be | bug-2921-deny-resume 3a2da96cf | none | unclear (terminal, H1 still open, not merged) |
| rn-8e96854bd533 | bug-2938-webrtc-egress 4917bcb33 | 0dd572cde, rn-3275255d0a25, then Neon PASS 94ed89bfb (rn-9326b73ef0e3), merged 899986849 | real |
| rn-2e5c1b440cfe | mod-review-denylist c1daaccc1 | 8c38fb1cf, rn-b0aa9d56e026 (env shim still leaks) | real |
| rn-a9c623975dba | mod-review-denylist 125f3e3a8 (8 H) | none | unclear (terminal r5, never merged) |
| rn-89f4175fbd0a | bug-3031-screenshots f7b9f2d24 | 06e27d582, rn-a8577f6ddb41 (copy-back symlink M1) | real |
| rn-b96c9dd2e0c9 | bug-3031-screenshots 4b0d5858f | none; merged as-is at 8f92d29c3 (12-20T12:43Z, 14 min later) | unclear (merged with 3 M open, no waiver found) |
| rn-ae77c148f944 | mod-denylist-s3-shell 1ca9e6c50 | 3123d75ce, rn-50d46c862c83 | real |
| rn-24fa594e450c | mod-denylist-s3-shell e6154083c (4 H) | none | unclear (terminal, not merged) |
| rn-45e53d34a00a | mod-review-allowlist-census 98aaecb06 | 51d614fcd, rn-5386bdb47d04 | real |
| rn-ca12a4270d1c | mod-review-allowlist-census 1a1668f34 | none; merged at 80049939e "owner-approved ny-acd7bd30ad901c577d9d" | unclear (merged by owner approval with H1 open) |
| rn-37aa839d0ec5 | onechat-k2 2a69bea85 | 6da4ec011, rn-90a9cc6ae239 PASS (H1/H2 gone, one M left); merged 4e47147f7 | real |
| rn-b727684ae89e | try-b2a-boundary 7b07043ba | 9e28c2b6d, rn-5b290a5a21ee (landlock fails open) | real |
| rn-5b290a5a21ee | try-b2a-boundary 9e28c2b6d | none | unclear (terminal, not merged) |
| rn-6611cd42529d | conf-dropoff-handoff 97581a5f3 | ee7b14632, rn-4582eaeba872; chain ends PASS ecef212a6 rn-f2b2a830ed8c | real |
| rn-8a7dff5a1cbc | hub-agy-mcp-guard 05ce23775 | 373a88657, rn-6c1d4d5519de; PASS baf14f870 rn-be17659f9b1a; merged 68590e2cb | real |
| rn-e6e050686c88 | bug-3760-buttons-catchup bea1bd44d | 8dea9b10d (3 commits), rn-6bd2138c2c56 | real |
| rn-020e00d2d4c4 | bug-3760-buttons-catchup c20e58cb5 (5 H) | none | unclear (terminal r5, not merged) |
| rn-a3d6e47c0187 | bug-4050-gui-encoding-metric 5929c14e5 | 08ae5e6e6, rn-755925ee9669; PASS 11340c3ce rn-8b8bc7928b8d; merged 9ff7a9f2b | real |
Sol result: 13 real, 7 unclear, 0 false. Real share of the sample = 13/20 = 65% (13/13 where a later review exists). Over all 59 Sol FAILs: 52 (88%) had a descendant next tip touching cited files, 7 terminal, 0 had a later reviewer PASS the same tip. No Sol FAIL was an infra/refusal stop (0 runs without findings).

Opus control, 10 FAILs (first 10 in the chain list): rn-5b8e42205497, rn-6a511398d280, rn-eb3bf8da6b05, rn-0bb8f932f1cb, rn-bae36572e48f, rn-56051b0c833c, rn-fb013ccd8f3b, rn-accd57bf04b7, rn-23e16db7e972, rn-1353a249f691. Nine were closed by an explicit next-round Opus PASS naming the finding fixed (rn-b0a35f13f4e2, rn-86291c367efb, rn-eb09dcd2ef7c, rn-77f56289848b, rn-721dd7425c22, rn-8e2febf34dd9, rn-c7cd258d98bf, rn-a2fc8ceb082e; rn-accd57bf04b7 led to another real FAIL rn-e7b2d3f75389). rn-1353a249f691 hit an Opus quota stop (rn-ac62c5755108) and passed later (db2cf3f27 reviewed). Opus result: 10 real, 0 false, 0 unclear = 100% of the 10; over all 22 Opus FAILs 21 (95%) had a descendant tip, 1 terminal (rn-61169393fa3e sb-author-branch).
Caveat: the only independent test of "real" is the writer changing the cited files and the next round agreeing. Sol's follow-up reviewer is usually Sol, so its closure statements are not independent. Only 3 branches had another family look afterwards (p1b, 2938, conf-launch-transfer), all consistent with Sol.

## C · Fix-after-merge (origin/master 35c4fa1e3; strict method above)
| Final-PASS reviewer | merged units | fix <=24h | fix <=72h | units |
|---|---:|---:|---:|---|
| gpt-6.2-sol | 4 | 1 | 1 | onechat-k2 (merge 4e47147f7 12-21T03:01Z; fixes ba0dc678c 03:11Z and 90fd7da28 03:17Z "keep commitment intake prompt in context-chips only"). No fix found for conf-launch-transfer be0060b9a, hub-agy-mcp-guard 68590e2cb, bug-4050 9ff7a9f2b |
| claude-opus-5-5 | 34 | 2 | 2 | solid-u2-remote-cli (92db3ddb6; fix 2c7a087df 2h22m after), solid-w16-cli-reads (9ccb23549; fix 0cdf493a7 27m after). mod-denylist-s2-acp matched 1a1668f34 but that is a different unit sharing idea-2832, excluded |
| grok-4.7 | 12 | 6 | 6 | phone deploy family: conf-2700-w2-i4, unit-and-phone-lease-l1/p4/p4b/p5a, unit-and-practice-phone-start-stop (several share the same fix commits dc28086f3, 27b25d1bc) |
| gemini-4-neon | 3 | 1 | 1 | unit-and-phone-p1b (after 4 Sol FAILs) |
Rates: Sol 1/4 = 25% (n=4), Opus 2/34 = 6%. This does not reproduce the 0.063 vs 0 in the usage review and is too small to read: one unit moves Sol by 25 points. Not-merged by tip (so excluded): conf-dropoff-handoff (Sol PASS ecef212a6) and others. Workaround for idea-3717.

## Reading
Sol's FAILs hold up: in every sampled case where a later review exists the writer changed the cited files and the findings were real classes (shell-guard bypasses, symlink publication, fail-open sandbox, secret exposure), none overturned. Its 3.7% lifetime PASS rate is not a refusal or blocked artifact. It is produced by strictness, long chains (4.6 reviews per branch, 16 on one) and unit selection: Sol is the failover reviewer for the hardest guard units, which also fail Opus in round 1 more often (Opus first-try PASS 33/48 on easier units). Because the metric counts every review round, a unit that ends in PASS after five FAIL rounds scores 1/6. Real costs show elsewhere: the 7 terminal FAILs (5 branches never merged) and rounds that keep adding new bypass classes (mod-review-denylist 8 H in r5) look like unbounded scope rather than false alarms. Two merges (bug-3031-screenshots, mod-review-allowlist-census) landed on Sol's FAIL tip. Fix-after-merge cannot separate the arms (Sol 1/4 vs Opus 2/34).

## Data gaps (ask @usa, not built)
1. Review run records carry no verdict/finding fields; I parsed final message text. A `verdict` + H/M/L label on run end would remove the guesswork (~40 verdict-less runs).
2. No unit/lane id on reviews, so merge-to-review mapping needed branch names and subject greps; bucket 4 (idea-3717) still broken.
3. No per-finding disposition (fixed/waived/false), which is what "real FAIL share" really needs; and no marker for merges that overrode a FAIL.
4. Per-review cost is missing for Grok (0 in costUsd).
5. Sol n is 14 branches; a dated re-read at ~30 Sol branches would be needed for fix-after-merge.

## Appendix: every Sol run (rn | branch | tip | verdict | H/M/L)
| rn | branch | tip | verdict | H/M/L |
|---|---|---|---|---|
| rn-972d49f5e795 | unit-and-phone-p1b | fc354eb98 | FAIL | 0/0/4 |
| rn-e04240a1b84b | unit-and-phone-p1b | 32fe04dda | FAIL | 0/0/6 |
| rn-159aa33a6a2d | unit-and-phone-p1b | 5951ceeca | FAIL | 0/0/5 |
| rn-9581b988610b | bug-2921-deny-resume | f8783c729 | FAIL | 2/4/1 |
| rn-974272eeb0be | bug-2921-deny-resume | 3a2da96cf | FAIL | 1/3/0 |
| rn-055da67467aa | unit-and-phone-p1b | f4b251796 | FAIL | 0/0/3 |
| rn-8e96854bd533 | bug-2938-webrtc-egress | 4917bcb33 | FAIL | 0/2/1 |
| rn-3275255d0a25 | bug-2938-webrtc-egress | 0dd572cde | FAIL | 0/1/0 |
| rn-2e5c1b440cfe | mod-review-denylist | c1daaccc1 | FAIL | 8/1/1 |
| rn-b0aa9d56e026 | mod-review-denylist | 8c38fb1cf | FAIL | 8/1/0 |
| rn-e08007a577d9 | mod-review-denylist | 09f861f75 | FAIL | 7/0/0 |
| rn-89f4175fbd0a | bug-3031-screenshots | f7b9f2d24 | FAIL | 0/5/1 |
| rn-a8577f6ddb41 | bug-3031-screenshots | 06e27d582 | FAIL | 0/2/1 |
| rn-b96c9dd2e0c9 | bug-3031-screenshots | 4b0d5858f | FAIL | 0/3/0 |
| rn-507f8ac896e1 | mod-review-denylist | a9e3c4308 | FAIL | 7/1/0 |
| rn-a9c623975dba | mod-review-denylist | 125f3e3a8 | FAIL | 8/0/0 |
| rn-ae77c148f944 | mod-denylist-s3-shell | 1ca9e6c50 | FAIL | 2/3/0 |
| rn-50d46c862c83 | mod-denylist-s3-shell | 3123d75ce | FAIL | 3/2/0 |
| rn-24fa594e450c | mod-denylist-s3-shell | e6154083c | FAIL | 4/2/0 |
| rn-45e53d34a00a | mod-review-allowlist-census | 98aaecb06 | FAIL | 4/2/0 |
| rn-5386bdb47d04 | mod-review-allowlist-census | 51d614fcd | FAIL | 1/1/1 |
| rn-fa092456a1b9 | mod-review-allowlist-census | 700872387 | FAIL | 1/0/0 |
| rn-ca12a4270d1c | mod-review-allowlist-census | 1a1668f34 | FAIL | 1/0/0 |
| rn-37aa839d0ec5 | onechat-k2 | 2a69bea85 | FAIL | 2/3/1 |
| rn-90a9cc6ae239 | onechat-k2 | 6da4ec011 | PASS | 0/2/1 |
| rn-4ac12a98392c | conf-launch-transfer | 9ec74528e | PASS | 0/0/3 |
| rn-b727684ae89e | try-b2a-boundary | 7b07043ba | FAIL | 2/5/1 |
| rn-5b290a5a21ee | try-b2a-boundary | 9e28c2b6d | FAIL | 2/1/0 |
| rn-6611cd42529d | conf-dropoff-handoff | 97581a5f3 | FAIL | 0/5/2 |
| rn-4582eaeba872 | conf-dropoff-handoff | ee7b14632 | FAIL | 0/4/2 |
| rn-a0ccc69d08e6 | conf-dropoff-handoff | 44abdf96e | FAIL | 0/3/3 |
| rn-fd57634cffaa | conf-dropoff-handoff | e45c4357b | FAIL | 0/3/0 |
| rn-ddb006ae1fae | conf-dropoff-handoff | dc0a218ac | FAIL | 0/2/0 |
| rn-760c7abbf530 | conf-dropoff-handoff | e51ab5785 | FAIL | 1/4/1 |
| rn-8699027cbd95 | conf-dropoff-handoff | 9bbe643d2 | FAIL | 1/3/0 |
| rn-df85d7f82815 | conf-dropoff-handoff | b2a4f653a | FAIL | 2/1/0 |
| rn-d3ae4f0bcc07 | conf-dropoff-handoff | 6f9ae184c | FAIL | 2/1/0 |
| rn-4c3021696123 | conf-dropoff-handoff | 0ce182c98 | FAIL | 2/1/0 |
| rn-a278fb8eba58 | conf-dropoff-handoff | c0ce3841e | FAIL | 2/1/0 |
| rn-59653eab2632 | conf-dropoff-handoff | 1cfb349fe | FAIL | 0/2/0 |
| rn-7c59821331bb | conf-dropoff-handoff | 2fc6f39b1 | FAIL | 0/2/0 |
| rn-4289e4e8abb2 | conf-dropoff-handoff | 092e99ea2 | FAIL | 0/2/0 |
| rn-944c576b702d | conf-dropoff-handoff | ae6665591 | FAIL | 0/1/1 |
| rn-f2b2a830ed8c | conf-dropoff-handoff | ecef212a6 | PASS | 0/0/1 |
| rn-8a7dff5a1cbc | hub-agy-mcp-guard | 05ce23775 | FAIL | 1/2/0 |
| rn-6c1d4d5519de | hub-agy-mcp-guard | 373a88657 | FAIL | 1/0/0 |
| rn-6b69ef894b0f | hub-agy-mcp-guard | 51491074e | FAIL | 1/0/0 |
| rn-06287d7b44d7 | hub-agy-mcp-guard | 964604839 | FAIL | 1/1/0 |
| rn-695e62940b8a | hub-agy-mcp-guard | ea7a8e478 | FAIL | 1/2/0 |
| rn-e6e050686c88 | bug-3760-buttons-catchup | bea1bd44d | FAIL | 2/2/1 |
| rn-fad303e0e664 | hub-agy-mcp-guard | b9ff3651e | FAIL | 0/2/1 |
| rn-bca65c76ce48 | hub-agy-mcp-guard | 018471e45 | FAIL | 0/3/1 |
| rn-c178f289fe0b | hub-agy-mcp-guard | 223a1be3a | FAIL | 0/2/1 |
| rn-7a25cbbed1cb | hub-agy-mcp-guard | cedb0c060 | FAIL | 0/1/0 |
| rn-6bd2138c2c56 | bug-3760-buttons-catchup | 8dea9b10d | FAIL | 1/2/0 |
| rn-be17659f9b1a | hub-agy-mcp-guard | baf14f870 | PASS | 0/0/0 |
| rn-999141766552 | bug-3760-buttons-catchup | ce6e52ee0 | FAIL | 1/1/0 |
| rn-11fbacd1d090 | bug-3760-buttons-catchup | bcefe569a | FAIL | 2/2/1 |
| rn-020e00d2d4c4 | bug-3760-buttons-catchup | c20e58cb5 | FAIL | 5/1/0 |
| rn-a3d6e47c0187 | bug-4050-gui-encoding-metric | 5929c14e5 | FAIL | 0/1/0 |
| rn-755925ee9669 | bug-4050-gui-encoding-metric | 08ae5e6e6 | FAIL | 0/1/0 |
| rn-0af0473951fb | bug-4050-gui-encoding-metric | 4e68f8854 | FAIL | 0/3/1 |
| rn-1288a4885362 | bug-4050-gui-encoding-metric | 071d72f66 | FAIL | 0/2/1 |
| rn-8b8bc7928b8d | bug-4050-gui-encoding-metric | 11340c3ce | PASS | 0/0/3 |
