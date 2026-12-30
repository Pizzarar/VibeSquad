# EXP22 · Neon vs Sonnet on normal review FAILs

Source: idea-4390, emitted by the usage review on Dec 29 at 11:06 PM ET. Run window starts Dec 16 00:00 UTC. The latest matching run began Dec 29 at 10:34 PM ET. Block C uses `origin/master` at `ecbd01b35`.

**Lean · KEEP Neon in its current position.** Both arms' sampled FAILs had similar follow-up evidence, with zero observed same-tip reversals or misses. The reviewer cohorts differ substantially by writer family.

## Method

- Run records: `~/.vibesquad/runner/agents/rn-*.jsonl`. A run counts if `created.meta.labels.stakes=normal`, `vs.route` has `role=review`, and ts >= 2026-12-16. Merge direct Claude Sonnet 5.5 and Antigravity Claude Sonnet 5.5 into one arm.
- Verdict: first line `PASS|FAIL h/m/l <tip>` of the final message (after the last tool call). Also read verdicts at the end of a message and those with a `VERDICT:` prefix. Four-field verdicts include a leading critical count, which is grouped with high. Use finding lines when the explicit verdict is missing. Exclude plan verdicts from the code-review outcomes. Count explicit PASS calls with medium findings as PASS and include their findings in H/M/L.
- Chains: runs grouped by `vs.review-branch`, ordered by ts, tip = `vs.review-tip`. Ignore no-verdict runs and plan reviews when stepping through reviewed tips. First-try means the first observed code verdict in the window, including when another model handles the rest.
- Block B proxy “real”: the next reviewed tip on the branch is a descendant of the FAIL tip (`git merge-base --is-ancestor`) and its diff touches a file the findings cite (`git diff --name-only`). For the sampled FAILs I also read the next review text. “False” = a later reviewer PASSes the same tip unchanged. “Unclear” = no later review in the runner records. Sample terminal FAILs first, then each branch's first arm FAIL, then remaining FAILs, in chronological order within each group. A miss requires a later reviewer to FAIL the same tip after an arm PASS and an H/M finding to be fixed.
- Block C: merge = first first-parent commit on origin/master whose ancestry holds the unit's final PASS tip (fallback: branch name in merge subject). Fix = non-merge commit with subject starting `fix`/`bug`, committed 0–24h or 0–72h after the merge, touching a non-test, non-doc file from the merge diff, outside the ancestry of the merge, and naming one of the unit's IDs (idea-N, SolidN, branch) with word boundaries. Use the ref tip's commit time to identify complete follow-up windows. This is the EXP21 Git workaround for idea-3717.
- Metric check: EXP21's snapshot `35c4fa1e3:server/providers-catalog.mjs:6335` computes PASS lines / (runs − explicit BLOCKED). Commit `cad65cd5e` changed the basis to confirmed FAILs / (confirmed + false FAILs) and excludes unknown FAILs. The current definition and prompt are at `server/providers-catalog.mjs:2762–2798,4963–4967,4996,6599–6604`. Same-tip PASS must be cross-family in the catalog. A changed tip with none of the cited paths changed can also score false if it passes and the diff is complete (`f5d2a629b`). A cited-path edit is a proxy for confirmation. The scheduled record in `runner/usage-reviews.jsonl` (machine timestamp `2026-12-30T04:06:09.209Z`) records the card's lifetime 0.564 and 0.885, but preserves neither model's source counts or breakdown by stakes. The current catalog groups reviewer rows by provider/profile/role across stakes. These are reported precision proxies on that basis. The two values could not be reproduced from the saved review record alone.

## A · Census

| Reviewer | Runs | PASS | FAIL | No verdict / plan | H/M/L | Linked branches | First-try PASS | Arm runs per linked branch |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| gemini-4-neon | 165 | 135 | 20 | 3 / 7 | 24/70/174 | 117 | 94/110 | 1.26 |
| claude-sonnet-5-5 (both providers) | 425 | 389 | 30 | 2 / 4 | 13/170/786 | 318 | 289/311 | 1.31 |
| gpt-6.2-sol | 547 | 150 | 326 | 4 / 67 | 202/765/264 | 168 | 64/165 | 2.61 |
| grok-4.7 | 105 | 58 | 33 | 14 / 0 | 28/60/150 | 47 | 22/36 | 2.02 |
| claude-haiku-5-5 | 58 | 41 | 17 | 0 / 0 | 4/81/151 | 33 | 21/30 | 1.76 |
| opencode-go/kimi-k3.1-pro | 30 | 17 | 9 | 4 / 0 | 0/11/0 | 2 | — | 2.00 |
| opencode-go/minimax-m3 | 4 | 2 | 1 | 1 / 0 | 1/4/2 | 1 | — | 1.00 |

| Arm | Writer family, linked branches | All reviewers' verdict rounds on those branches, mean | Median first available unit size, files / lines changed |
|---|---|---:|---:|
| Neon | 67 Codex, 34 Claude, 9 Gemini, 5 mixed, 2 Kimi | 1.48 | 7 / 273.5 (106 branches) |
| Sonnet | 228 Gemini, 69 Codex, 12 Claude, 7 mixed, 2 Kimi | 1.36 | 5 / 374 (305 branches) |

Writer family uses the arm's `vs.review-writers` labels across each branch. Count a branch as mixed if it has multiple families. Size uses the base-to-tip diff of the first decisive arm review wherever Git resolves both endpoints. Neon had 135/155 (87.1%) PASS among code verdicts and Sonnet 389/419 (92.8%). Sonnet's cohort includes 386 direct Claude runs and 39 Antigravity runs. Just five branches had both arms, and the only shared tip was `abc48ecbb4`, which both passed (`rn-cf7f8fcc3918`, `rn-5895f186559e`).

## B · Manual read of FAILs

| Arm | FAILs in window | Sample | Real | False | Unclear | Real / sample | Real / adjudicated | Observed misses / linked PASS runs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Neon | 20 | 20 | 13 | 0 | 7 | 65% | 13/13 | 0/125 |
| Sonnet | 30 | 20 | 14 | 0 | 6 | 70% | 14/14 | 0/384 |

There were zero observed PASS → FAIL pairs on the same branch and tip for either arm in the census. Ten Neon PASS runs and five Sonnet PASS runs lack a branch or tip and could not enter the miss check. The review following each real case was on the same arm. A PASS on a revised tip provides evidence of a repair. Independent adjudication would require a separate read of the original finding.

| Arm | FAIL run | Branch | FAIL tip | Next reviewed tip and run | Call and evidence |
|---|---|---|---|---|---|
| Neon | rn-9eb66aa15507 | wireframe-reg | 9be2f78b1b | — | Unclear, terminal |
| Neon | rn-de071190f280 | desk-spotcheck-cockpit | bd658b0173 | — | Unclear, terminal |
| Neon | rn-4ecbd3f0c193 | hub-live-blueprint | 3ae3450949 | — | Unclear, terminal |
| Neon | rn-1316210fc959 | hub-live-frame | 8b6118179d | — | Unclear, terminal |
| Neon | rn-1b427cdeb75c | hub-timeline-redux | 7a124d70b5 | — | Unclear, terminal |
| Neon | rn-401565afd6fc | hub-mixed-live | f6101d4111 | — | Unclear, terminal |
| Neon | rn-60334cc54c4f | solid-w26-liveness-truth | bbd9f9b2bc | — | Unclear, terminal |
| Neon | rn-e9c4ff726869 | desk-col-rstack | 23f62c6ed2 | d44ebd1913 rn-eb8ecae1f936 | Real, owner-action filtering and wrapping in `shellV2RightStackLogic.ts` and `shellV2RightStack.css` |
| Neon | rn-e2e661a34961 | desk-col-phone | 01343ba1a3 | 659705de87 rn-3886a2ce0923 | Real, prop order in `PhoneCockpit.tsx` and confirmation test pass |
| Neon | rn-09e96d3e0d2b | desk-sticky-decisions | 3e3504a58d | 7ec3feba25 rn-189e4e6102fa | Real, repaired imports in `boring-mode.test.mjs` |
| Neon | rn-27d5494c5c9d | desk-promise-track-real-state | dd69429f7f | b8a9f2d5e8 rn-141fe2011173 | Real, test harnesses and lane matching in `ShellV2PromiseTrack.tsx` |
| Neon | rn-c795b1b2e03a | desk-feature-timeline | a496f4603a | 1e24518e86 rn-767e215fa6a8 | Real, writer filter and loading display in `featureTimelineLogic.ts` and `FeatureTimelineView.tsx` |
| Neon | rn-64ddaa2a509f | hub-keep-going | 87b4f3104f | f9266fa7ce rn-d3337d1beefb | Real, dispatch guards in `idle-lane-kick.mjs`. Follow-up still lists two medium findings |
| Neon | rn-915352a86634 | hub-live-wireframe | 1086abcfed | 7842c4d10b rn-1da67b113840 | Real, screen persistence and project switching in `WireframeBody.tsx` |
| Neon | rn-d21a95551412 | hub-live-blueprint | fbf95627a6 | 3ae3450949 rn-4ecbd3f0c193 | Real, changed React and Godot adapter files. Follow-up still reports a React adapter finding |
| Neon | rn-6ca6317d4a8d | hub-live-home-decide | 5fd694b8ac | 71ac727412 rn-8b30eb4b1759 | Real, promise progress and separate rows in `homePortfolio.ts` |
| Neon | rn-e5b3c720ae2d | unit-and-phone-proposal-chat | 84b35ebc88 | ca653054bd rn-f20fd102e737 | Real, proposal question restored and browser coverage in `and-redesign-p4-chat-browser.test.mjs` |
| Neon | rn-7a35264f8a9a | unit-and-phone-back-r3 | c973f19025 | 892a602f34 rn-f19953ac0a86 | Real, phone Back handling in `PhoneCockpit.tsx` and browser coverage |
| Neon | rn-8ea047f253ce | usa-4306-reviewer-fail-precision | 539894edcf | 19131ed3ee rn-a781a3518793 | Real, `providers-catalog.mjs` review output parsing and tests |
| Neon | rn-3a248d4226f5 | bug-4283-honest-stage | 333f26c613 | 98a8a1f4d5 rn-3d29195bfde9 | Real, stage status and route behavior in `useTryStageStatus.ts` and `try-frame.mjs` |
| Sonnet | rn-d8e40fe7845d | desk-shell-v2-snags1 | 623ec81d25 | — | Unclear, terminal |
| Sonnet | rn-3671d55f107f | wire-l4-one-tab | 61a45c72a2 | — | Unclear, terminal |
| Sonnet | rn-a5fc249939fd | hub-timeline-true-states | 8972d1aed3 | — | Unclear, terminal |
| Sonnet | rn-1a25515758f2 | hub-darkroom-sort | 714cc1c323 | — | Unclear, terminal |
| Sonnet | rn-bd0179e0fe1f | sb-vault | cdbb254fb6 | — | Unclear, terminal |
| Sonnet | rn-967653c2ecf7 | bug-audit-schedules | f2ca0fc73d | — | Unclear, terminal |
| Sonnet | rn-310265ee8ecb | desk-chat-stays | cd38cfb865 | 61f4f51a95 rn-78261007f7c4 | Real, changed clipped right-stack layout in `boring.css`. Follow-up still finds a Timeline layout issue |
| Sonnet | rn-2e27f8e1571f | desk-chat-full-tools | 1591c3a33b | e4fde42cb8 rn-fbccc142750b | Real, Bugs hits restored in `ShellV2RightStack.tsx` and cited browser test changes |
| Sonnet | rn-db57b8844a5c | hub-timeline-one-row | e4fffa9d8d | 8977345c66 rn-f9d26a83d87e | Real, row chronology and checks in `featureGroups.ts` and cited test |
| Sonnet | rn-6505c1cb3c21 | desk-tabs-nav | f510dda2dd | 7573efe1f9 rn-4922024d08bc | Real, overview history handling in `BoringAde.tsx` |
| Sonnet | rn-f1ea50a6ae3d | hub-promise-data | bbdd6e85f3 | a54ab5946a rn-1a9981905e45 | Real, image-path validation and re-import merge in `timeline-promises.mjs` |
| Sonnet | rn-c2c208bec8cc | hub-timeline-gates | 1e39158a87 | d6fa1d9e38 rn-42120f2390f0 | Real, superseded and stale work in `featureGroups.ts` |
| Sonnet | rn-e7e9a87e3c7a | hub-newlook-links | e8a5c66d90 | 3f243511bc rn-8c5e9dd6c4a0 | Real, restored View/Apply check in `chat-mock-browser.test.mjs` |
| Sonnet | rn-d9a59f306fb4 | hub-promise-live | 9831251fc6 | c4af676052 rn-68e0be004119 | Real, preserved manual reopen across re-import in `timeline-promises.mjs` |
| Sonnet | rn-a0a049440f6f | hub-piece-gallery-look | 29d3054ba1 | 2d486fb302 rn-7ddd8ac7e19e | Real, removed runtime React import from `pixel.tsx` |
| Sonnet | rn-02d34b84effd | hub-piece-plan-picture | 805027449d | 8b3a0a206e rn-ce0d9a7486c6 | Real, aligned legend totals in `featureDetailLogic.ts` and `FeatureDetailView.tsx` |
| Sonnet | rn-3601c710862f | wik2-w31 | 5e4b96eb26 | 6016db690f rn-1407518411cd | Real, corrected phone pairing instructions in `guide/Setup/modules/core/phone.md` |
| Sonnet | rn-e04d27cacf99 | bug-solid-3-drafts | 64b4373e12 | be3972f0ee rn-91b8f0c3f7f4 | Real, stable draft keys and save handling in `ContextAnswerForm.tsx` |
| Sonnet | rn-0f1b4a44e978 | dr-s2-redo-return | fa9490d708 | c85ca2d174 rn-a3bc202e755e | Real, changed redo UI and cited browser test. Follow-up finds another redo state issue |
| Sonnet | rn-3c95f25e3f6e | solid-w26-blocked-holds | 83cdd7a704 | 178fa807cd rn-89b41e4422da | Real, hold labels and test expectations in `desk-timeline.test.mjs` |

Ten terminal FAIL tips are ancestors of `ecbd01b35`, six Neon and four Sonnet. They remain unclear under this method. The terminal evidence rows below give the first-parent landing hashes.

## C · Fix-after-merge

| Final-PASS reviewer | Merged branches | Fix within 24h, complete windows | Fix within 72h, complete windows | Final-PASS branches without a qualifying landing |
|---|---:|---:|---:|---:|
| Neon | 71 | 4/65 (6.2%) | 4/63 (6.3%) | 35 |
| Sonnet | 222 | 8/222 (3.6%) | 7/187 (3.7%) | 86 |

The 72h Sonnet cohort excludes `solid-w37-cockpit-lows`, already observed with a fix but still short of 72h at the ref cutoff. Each row below shows a matching commit. The appendix records all qualifying fix hashes. Shared idea IDs can still match parallel work on the same files. In particular, idea-3140 links two Neon matches and idea-3240 links five Sonnet matches. Treat these as strict-screen rates, with uncertain direct attribution on the shared IDs.

| Arm | Branch | Final PASS run | Landing | Example fix within 24h |
|---|---|---|---|---|
| Neon | desk-feature-timeline | rn-767e215fa6a8 | 1bee884383 | e8a9c45aef |
| Neon | desk-promise-track-removal | rn-69eec4bffdf9 | d35be9842a | 3f73c31c8e |
| Neon | hub-live-gallery | rn-9a5cd6cdfb36 | f70a05e447 | 5324f8997c |
| Neon | hub-timeline-redux | rn-f8d7474ff245 | d8e51fcf7a | 7a124d70b5 |
| Sonnet | desk-oc-f1 | rn-75b2e221c766 | 30b6962086 | 519a88bfb7 |
| Sonnet | desk-oc-f2f3 | rn-ec70f574a417 | 30672fb6c3 | 519a88bfb7 |
| Sonnet | desk-oc-f4 | rn-45917d16f66d | 1afbe098f7 | 19be016489 |
| Sonnet | desk-oc-f5 | rn-850835c21b7c | 1b392e9012 | 5098635a70 |
| Sonnet | desk-oc-f8 | rn-eb320f3abd2c | 4d7137cb91 | ff86ed74a4 |
| Sonnet | solid-w24-quiet-chat | rn-df1ad0d67311 | df91b5ab71 | 002d0b5734 |
| Sonnet | solid-w37-cockpit-lows | rn-c14b1881d9d3 | 31ac9eec04 | b005e267c4 |
| Sonnet | unit-and-phone-back | rn-9ac9ae91119c | b1e057467c | 4d8cf58b36 |

## Reading

The sample found no evidence that Neon produces more false FAILs than Sonnet. The 65% vs 70% real-FAIL share is a difference of one terminal case in a sample that deliberately prioritizes terminal FAILs. Most Neon branches had Codex or Claude writers. Most Sonnet branches had Gemini writers. Review rounds were close on average, and unit size had different rankings by files and lines. With one same-tip comparison, the cohorts offer little evidence about how the arms would review identical work. Neon's higher fix-after-merge screen rate is based on four matches and includes shared-ID work.

## Data gaps · asks for @usa

1. Preserve the usage review's input snapshot with provider, model, stakes, confirmed/false/unknown denominators, and scoring version.
2. Record machine-readable verdicts and finding-level dispositions with exact tip and next reviewer, including authorized merges after a FAIL. This would distinguish repairs, waivers, and genuine reversals.
3. Link reviews and post-merge fixes to stable unit IDs and landing hashes. Shared idea IDs can currently attribute one fix to several units (idea-3717).

## Evidence

<details>
<summary>Terminal FAIL landing checks</summary>

```text
arm | branch | FAIL run | tip | first-parent landing
Sonnet | desk-shell-v2-snags1 | rn-d8e40fe7845d | 623ec81d25 | —
Neon | wireframe-reg | rn-9eb66aa15507 | 9be2f78b1b | d308db33e0
Sonnet | wire-l4-one-tab | rn-3671d55f107f | 61a45c72a2 | c70dd3748d
Neon | desk-spotcheck-cockpit | rn-de071190f280 | bd658b0173 | 7179115b03
Neon | hub-live-blueprint | rn-4ecbd3f0c193 | 3ae3450949 | f371d64d5b
Neon | hub-live-frame | rn-1316210fc959 | 8b6118179d | d0f201d235
Neon | hub-timeline-redux | rn-1b427cdeb75c | 7a124d70b5 | 2126c73bdb
Neon | hub-mixed-live | rn-401565afd6fc | f6101d4111 | —
Sonnet | hub-timeline-true-states | rn-a5fc249939fd | 8972d1aed3 | 748ee409b2
Sonnet | hub-darkroom-sort | rn-1a25515758f2 | 714cc1c323 | 1344091714
Neon | solid-w26-liveness-truth | rn-60334cc54c4f | bbd9f9b2bc | 6537d11eb7
Sonnet | sb-vault | rn-bd0179e0fe1f | cdbb254fb6 | —
Sonnet | bug-audit-schedules | rn-967653c2ecf7 | f2ca0fc73d | aebd5718b0
```
</details>

<details>
<summary>Run census index (all models)</summary>


Rows are ordered by creation time within each reviewer. All dates below use UTC for reproducibility. A missing base or diff is shown as a dash. Size is files/lines changed.

**opencode-go/kimi-k3.1-pro**

```text
run | UTC date | branch | base | tip | verdict H/M/L | writer label | size (first decisive arm review)
rn-b028bcf30e06 | 2026-12-16T00:05:27+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-fa89303a64f4 | 2026-12-16T00:08:04+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-5d04b97eedf4 | 2026-12-16T00:09:54+00:00 | - | - | - | FAIL 0/1/0 | - | -
rn-5d7b222e6880 | 2026-12-16T00:15:47+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-cc2c7ae74aec | 2026-12-16T00:23:55+00:00 | - | - | - | FAIL 0/2/0 | - | -
rn-308423497043 | 2026-12-16T00:24:46+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-de130f067584 | 2026-12-16T00:36:02+00:00 | - | - | - | FAIL 0/1/0 | - | -
rn-a984dd555294 | 2026-12-16T00:54:15+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-e13755d21af6 | 2026-12-16T01:04:29+00:00 | - | - | - | FAIL 0/1/0 | - | -
rn-ecd4a7a38fcd | 2026-12-16T01:04:38+00:00 | - | - | - | FAIL 0/2/0 | - | -
rn-7fbaf8852a53 | 2026-12-16T01:09:13+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-0f2ded29efe4 | 2026-12-16T01:35:22+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-4eeea2f00d0c | 2026-12-16T01:56:29+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-7215e6ffac67 | 2026-12-16T02:10:28+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-4408108ab72b | 2026-12-16T02:18:37+00:00 | - | - | - | FAIL 0/1/0 | - | -
rn-7bcd57629eb2 | 2026-12-16T02:22:17+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-c7374c5007ea | 2026-12-16T02:23:14+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-7bf89eac5e5e | 2026-12-16T03:53:46+00:00 | - | - | - | FAIL 0/1/0 | - | -
rn-cc470e10c479 | 2026-12-16T19:07:17+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-66f4c18c27fb | 2026-12-16T19:40:53+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-d720ad1f689f | 2026-12-16T20:02:46+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-26d604251ecc | 2026-12-16T22:20:33+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-2837da9287be | 2026-12-16T22:31:18+00:00 | - | - | - | FAIL 0/1/0 | - | -
rn-68a086e7bf49 | 2026-12-16T23:54:38+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-fd1b73c870d5 | 2026-12-18T06:03:32+00:00 | - | - | - | FAIL 0/1/0 | - | -
rn-afb63ca7ddf9 | 2026-12-18T06:12:30+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-c8836a37b845 | 2026-12-21T05:10:34+00:00 | desk-onechat-ux-polish | 6fc393afb6 | d1270751a9 | ? - | gemini | -
rn-5ce01d4e7e2b | 2026-12-21T05:10:59+00:00 | desk-onechat-ux-polish | 6fc393afb6 | d1270751a9 | ? - | gemini | -
rn-0649955c0072 | 2026-12-21T06:01:20+00:00 | desk-phone-pwa-fixes | c64ad5a834 | 06ba153528 | ? - | gemini | -
rn-c978a77e62ff | 2026-12-21T06:13:12+00:00 | desk-phone-pwa-fixes | ae3687a211 | 3995ec5db3 | ? - | gemini | -
```

**opencode-go/minimax-m3**

```text
run | UTC date | branch | base | tip | verdict H/M/L | writer label | size (first decisive arm review)
rn-c12ea4f9599d | 2026-12-16T22:41:12+00:00 | - | - | - | FAIL 1/2/1 | - | -
rn-8c6db9fdb6c5 | 2026-12-16T23:08:30+00:00 | - | - | - | PASS 0/2/0 | - | -
rn-5b93a007de13 | 2026-12-16T23:16:25+00:00 | - | - | - | PASS 0/0/1 | - | -
rn-4fac573b1ab4 | 2026-12-21T05:21:31+00:00 | desk-v2-promise-track-live | 6fc393afb6 | 80747b6adb | ? - | kimi+gemini | -
```

**gpt-6.2-sol**

```text
run | UTC date | branch | base | tip | verdict H/M/L | writer label | size (first decisive arm review)
rn-904297e6a67d | 2026-12-16T23:43:15+00:00 | - | - | - | FAIL 0/3/1 | - | -
rn-a93eb2be248e | 2026-12-17T14:12:11+00:00 | - | - | - | FAIL 0/0/0 | - | -
rn-11f9e1085231 | 2026-12-17T14:16:55+00:00 | - | - | - | FAIL 0/1/2 | - | -
rn-73f7240197a4 | 2026-12-17T14:25:15+00:00 | - | - | - | PASS 0/0/1 | - | -
rn-8f66986b39af | 2026-12-17T17:54:19+00:00 | - | - | - | FAIL 0/3/1 | - | -
rn-12524203b211 | 2026-12-17T17:54:22+00:00 | - | - | - | FAIL 0/1/1 | - | -
rn-a910a6b0a25b | 2026-12-17T18:01:00+00:00 | - | - | - | FAIL 0/3/1 | - | -
rn-fd6168e1328d | 2026-12-18T00:43:52+00:00 | - | - | - | FAIL 0/2/0 | - | -
rn-dc43fc02800d | 2026-12-18T00:43:56+00:00 | - | - | - | FAIL 0/3/1 | - | -
rn-dd3d9a3d4e8d | 2026-12-18T01:45:26+00:00 | - | - | - | FAIL 0/4/1 | - | -
rn-1fcb13dd5497 | 2026-12-18T01:56:01+00:00 | - | - | - | FAIL 0/3/0 | - | -
rn-3f37dc7d2b04 | 2026-12-18T01:59:30+00:00 | - | - | - | FAIL 0/2/0 | - | -
rn-6ac7aacb8c91 | 2026-12-18T02:05:38+00:00 | - | - | - | FAIL 0/4/0 | - | -
rn-fe389a6ab0d0 | 2026-12-18T05:17:27+00:00 | - | - | - | FAIL 0/4/1 | - | -
rn-3996f1f25c82 | 2026-12-18T05:20:32+00:00 | - | - | - | FAIL 0/6/0 | - | -
rn-c1cecdaf105b | 2026-12-18T05:28:43+00:00 | - | - | - | FAIL 0/3/0 | - | -
rn-bcf74b36b480 | 2026-12-18T05:29:49+00:00 | - | - | - | FAIL 2/3/1 | - | -
rn-16fd0e65dc44 | 2026-12-18T05:40:14+00:00 | - | - | - | FAIL 0/4/1 | - | -
rn-5a9fbdc722f1 | 2026-12-18T05:42:22+00:00 | - | - | - | FAIL 0/2/1 | - | -
rn-bd83f81c99ae | 2026-12-18T05:46:27+00:00 | - | - | - | FAIL 0/1/0 | - | -
rn-4a83930b2088 | 2026-12-18T05:53:11+00:00 | - | - | - | FAIL 0/3/0 | - | -
rn-9b8350ae599e | 2026-12-18T05:54:03+00:00 | - | - | - | FAIL 0/1/1 | - | -
rn-be7a241c418d | 2026-12-18T06:03:08+00:00 | - | - | - | FAIL 0/4/2 | - | -
rn-14acf1370d1b | 2026-12-18T06:04:31+00:00 | - | - | - | FAIL 0/3/1 | - | -
rn-f269de1fdc53 | 2026-12-18T06:06:16+00:00 | - | - | - | FAIL 0/3/0 | - | -
rn-1427bd064bc7 | 2026-12-18T06:18:10+00:00 | - | - | - | FAIL 0/3/2 | - | -
rn-65644122bbd3 | 2026-12-18T06:33:42+00:00 | unit-ui-decide-reason | 1bf43c00da | 627c55af32 | FAIL 0/2/2 | claude | 5/144
rn-b64d63e984ba | 2026-12-18T06:42:09+00:00 | usa-123-measured-cohorts | 1bf43c00da | e513d000fb | FAIL 0/4/1 | claude | 2/168
rn-bcd9735e02e4 | 2026-12-18T06:48:12+00:00 | unit-ui-decide-reason | 1bf43c00da | ac8d67ea69 | FAIL 0/3/0 | claude | -
rn-6b50a5d9a401 | 2026-12-18T06:51:56+00:00 | usa-123-measured-cohorts | 1bf43c00da | 4f50d4228f | FAIL 0/3/2 | claude | -
rn-d437555eb609 | 2026-12-18T06:54:54+00:00 | usa-123-measured-cohorts | 1bf43c00da | 1f2cf0ff53 | FAIL 0/1/0 | claude | -
rn-75b417832b6d | 2026-12-18T06:55:12+00:00 | unit-ui-decide-reason | 1bf43c00da | c287fe235f | FAIL 0/1/0 | claude | -
rn-5c3ce2f5e455 | 2026-12-18T06:57:44+00:00 | usa-123-measured-cohorts | 1bf43c00da | 43c8ba140d | PASS 0/0/0 | claude | -
rn-3d5ba86a3564 | 2026-12-18T06:58:51+00:00 | unit-ui-decide-reason | 1bf43c00da | 5146157556 | PASS 0/0/0 | claude | -
rn-1aa065ebb984 | 2026-12-18T06:59:05+00:00 | usa-123-measured-cohorts | 1bf43c00da | 43c8ba140d | PASS 0/0/1 | claude | -
rn-917a75b9f7c3 | 2026-12-18T07:45:27+00:00 | desk-apply-a24-merge | fb8873b832 | c99a50efeb | PASS 0/0/1 | claude | 19/1584
rn-3b0fba6745ee | 2026-12-18T07:53:40+00:00 | desk-apply-a24-merge | fb8873b832 | 63111680e3 | FAIL 0/1/2 | claude | -
rn-a145c00429be | 2026-12-18T07:55:06+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | 4cdcf6df21 | FAIL 0/3/1 | claude | 12/908
rn-c140ee204664 | 2026-12-18T08:00:27+00:00 | desk-apply-a24-merge | fb8873b832 | dfa199762b | FAIL 0/1/1 | claude | -
rn-0a46632dd394 | 2026-12-18T08:05:16+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | 08a5cf29d2 | FAIL 0/3/0 | claude | -
rn-0130e8daf47c | 2026-12-18T08:06:36+00:00 | desk-apply-a24-merge | fb8873b832 | 05098d5137 | FAIL 0/2/1 | claude | -
rn-1419c3369e6c | 2026-12-18T08:12:02+00:00 | desk-apply-a24-merge | fb8873b832 | 05098d5137 | FAIL 0/4/1 | claude | -
rn-4a3519a9f97b | 2026-12-18T08:12:37+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | 199db177fd | FAIL 0/2/0 | claude | -
rn-718548976a49 | 2026-12-18T08:17:20+00:00 | desk-apply-a24-merge | fb8873b832 | b494d9aa91 | FAIL 0/2/1 | claude | -
rn-8b548d97616e | 2026-12-18T08:24:05+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | db53f017a4 | FAIL 0/1/3 | claude | -
rn-93d1b9861fb7 | 2026-12-18T08:27:03+00:00 | desk-apply-a24-merge | fb8873b832 | a91c85bc5a | FAIL 0/2/2 | claude | -
rn-efc8a8a29cc3 | 2026-12-18T08:41:36+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | 4b26767045 | FAIL 0/1/1 | claude | -
rn-1f3def99246b | 2026-12-18T08:49:46+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | 695dd181b0 | FAIL 0/1/1 | claude | -
rn-936adaf54b6b | 2026-12-18T09:06:09+00:00 | desk-apply-a24-merge | fb8873b832 | 5cd5bba521 | FAIL 0/1/2 | claude | -
rn-817b381e35ae | 2026-12-18T09:17:28+00:00 | desk-apply-a24-merge | fb8873b832 | 8a631be232 | FAIL 0/0/2 | claude | -
rn-7115422bb469 | 2026-12-18T09:21:20+00:00 | desk-apply-a24-merge | fb8873b832 | ae8d391f84 | PASS 0/0/0 | claude | -
rn-c90266bd0936 | 2026-12-18T09:53:36+00:00 | desk-apply-a24-merge | a63257bd70 | e68103ba0b | PASS 0/0/0 | claude | -
rn-ee5e79efa3f6 | 2026-12-18T16:58:28+00:00 | - | 07a3501238 | 123026f09d | FAIL 0/1/2 | - | -
rn-1fddd2d7d244 | 2026-12-18T17:02:00+00:00 | desk-phone-actions | 07a3501238 | f1a2388dbd | FAIL 0/1/0 | claude | 6/431
rn-9990026767ea | 2026-12-18T17:08:40+00:00 | desk-phone-actions | 07a3501238 | e749eb6bd9 | PASS 0/0/1 | claude | -
rn-e179e2de7297 | 2026-12-18T21:17:18+00:00 | desk-shell-v2-u3 | 4a13042a9f | c36cae7163 | FAIL 0/3/1 | claude | 12/1108
rn-d9a0c0313180 | 2026-12-18T21:26:27+00:00 | desk-shell-v2-u3 | 4a13042a9f | d7de5a836d | FAIL 0/1/0 | claude | -
rn-8260660af0d5 | 2026-12-18T21:32:53+00:00 | desk-shell-v2-u3 | 4a13042a9f | 654b03e875 | FAIL 0/1/1 | claude | -
rn-9be052150c6f | 2026-12-18T21:37:53+00:00 | desk-shell-v2-u3 | 4a13042a9f | 7a690a0871 | PASS 0/0/0 | claude | -
rn-879b6ffb95ea | 2026-12-18T23:45:21+00:00 | onechat-pilot-dryrun | 1f5a758af8 | 0e33464fba | FAIL 0/2/1 | claude | 3/150
rn-59cf16ff09bd | 2026-12-18T23:49:51+00:00 | onechat-pilot-dryrun | 800d095e9c | f958eaf671 | FAIL 0/1/0 | claude | -
rn-facfd48c24c9 | 2026-12-18T23:52:29+00:00 | onechat-pilot-dryrun | 800d095e9c | 74ad1b026e | ? - | claude | -
rn-fb514415ded1 | 2026-12-18T23:53:44+00:00 | onechat-pilot-dryrun | 800d095e9c | 74ad1b026e | FAIL 0/1/1 | claude | -
rn-d3007da49b02 | 2026-12-18T23:57:00+00:00 | onechat-pilot-dryrun | 800d095e9c | 92ac4adbea | FAIL 0/2/0 | claude | -
rn-b9f24d12faa2 | 2026-12-19T00:00:51+00:00 | onechat-pilot-dryrun | 800d095e9c | 44f7d9dcf3 | PASS 0/0/0 | claude | -
rn-0ebb7091d59f | 2026-12-19T00:11:43+00:00 | bug-1219a-backstage | b19a5f8867 | aebd47f449 | FAIL 0/2/1 | claude | 2/19
rn-d8752613bdd4 | 2026-12-19T01:06:32+00:00 | desk-shell-v2-u4 | 7c0bf62b46 | bc63185e91 | PASS 0/0/1 | claude | 13/500
rn-dde85249ed7f | 2026-12-19T02:18:29+00:00 | ts2-branch-preview | a715b21de3 | e132436101 | FAIL 2/6/1 | claude | 6/611
rn-f932e732e675 | 2026-12-19T06:07:09+00:00 | unit-and-phone-p1a | 827c2325e7 | b15536d0f9 | PASS 0/0/0 | claude | 3/447
rn-f617906de6c8 | 2026-12-19T11:58:51+00:00 | - | - | - | FAIL 1/1/2 | - | -
rn-635379b14e06 | 2026-12-19T16:08:38+00:00 | per-e2-lead-boot | d12306fb6e | eff4d5d40e | FAIL 0/2/0 | claude | 3/154
rn-eeaa58e52ab6 | 2026-12-19T16:12:38+00:00 | per-e2-lead-boot | d12306fb6e | a01a205772 | FAIL 0/1/0 | claude | -
rn-6a120271eee5 | 2026-12-19T16:29:36+00:00 | per-e2-binding | d12306fb6e | 2b03ac62c2 | FAIL 0/1/0 | claude | -
rn-e5494427c2bd | 2026-12-19T16:32:22+00:00 | per-e2-binding | d12306fb6e | aaf146223b | PASS 0/0/0 | claude | 3/253
rn-653c4a32a981 | 2026-12-19T16:54:50+00:00 | skill-xp-header-scale | 6d03786e7f | f782d0bf77 | PASS 0/0/1 | claude | -
rn-7775cb5b5c87 | 2026-12-19T18:11:52+00:00 | scroll-budget-pin | e4a771ce74 | 4d40f36e91 | FAIL 0/2/0 | claude | -
rn-a6ed7c18d07c | 2026-12-19T18:33:49+00:00 | bug-2948-short-ids | eb2e7231de | 56eee9386f | FAIL 0/2/1 | claude | 2/90
rn-2cd13d1730d1 | 2026-12-19T18:40:44+00:00 | bug-2948-short-ids | eb2e7231de | ad4637d1e1 | FAIL 0/2/0 | claude | -
rn-759434250dae | 2026-12-19T18:49:48+00:00 | bug-2948-short-ids | eb2e7231de | d6cd058b64 | FAIL 0/2/0 | claude | -
rn-5e9a8cc05775 | 2026-12-19T18:56:34+00:00 | scroll-budget-pin | e4a771ce74 | 58239e8d6d | FAIL 0/2/0 | claude | -
rn-19e9851cae5f | 2026-12-19T18:58:11+00:00 | bug-2948-short-ids | eb2e7231de | e692b251f9 | FAIL 0/3/1 | claude | -
rn-808621765938 | 2026-12-19T19:02:41+00:00 | bug-2949-rule-gates | eb2e7231de | 5f73895325 | FAIL 0/5/0 | claude | 7/102
rn-7121eb363583 | 2026-12-19T19:16:25+00:00 | bug-2949-rule-gates | eb2e7231de | beaeaeef33 | PASS 0/1/2 | claude | -
rn-77b653800d61 | 2026-12-19T20:14:55+00:00 | - | - | - | PASS 0/0/1 | - | -
rn-9f276f55d008 | 2026-12-19T20:21:45+00:00 | scroll-budget-pin | e4a771ce74 | 5e5f92fd01 | FAIL 0/3/1 | claude | -
rn-cbad25b7df64 | 2026-12-19T21:07:00+00:00 | scroll-budget-pin | e4a771ce74 | 3f5b3bd621 | FAIL 0/1/0 | claude | -
rn-c71d4340910c | 2026-12-19T21:08:38+00:00 | scroll-budget-pin | e4a771ce74 | 3f5b3bd621 | FAIL 0/1/2 | claude | -
rn-2f65631c0768 | 2026-12-19T21:30:04+00:00 | pto-r1-hit | 18345cff79 | 84e62b8537 | FAIL 0/3/1 | claude | 3/205
rn-cdfd6c972b46 | 2026-12-19T21:34:06+00:00 | pto-r1-hit | 18345cff79 | 0ed407dc33 | PASS 0/2/2 | claude | -
rn-a192780f926b | 2026-12-19T21:40:20+00:00 | pto-r1b-hit-fixes | 0b5d065b28 | 9c378029a0 | FAIL 0/3/1 | claude | 4/66
rn-e2314c2947ef | 2026-12-19T21:43:09+00:00 | pto-r1b-hit-fixes | 0b5d065b28 | 36a274409e | FAIL 0/1/1 | claude | -
rn-0dbba20cd0e8 | 2026-12-19T21:45:29+00:00 | pto-r1b-hit-fixes | 0b5d065b28 | 19c3f44e46 | PASS 0/0/1 | claude | -
rn-5e5b42c59bef | 2026-12-19T21:56:59+00:00 | scroll-budget-pin | e4a771ce74 | 09cf9dfac4 | FAIL 0/2/2 | claude | -
rn-be2c272ae7a4 | 2026-12-19T22:09:05+00:00 | storybook-v3-b12 | 88946aed3b | 38dbb711cb | FAIL 1/4/1 | claude | 5/366
rn-16df0ea74807 | 2026-12-19T22:19:06+00:00 | storybook-v3-b12 | 88946aed3b | c8a3db6ecb | FAIL 1/2/0 | claude | -
rn-0fe73e27f204 | 2026-12-19T22:32:46+00:00 | wireframe-u2 | 88946aed3b | 8781676344 | FAIL 1/5/2 | claude | 8/1085
rn-61a45af492c9 | 2026-12-19T22:34:01+00:00 | storybook-v3-b12 | 88946aed3b | e9cf98b476 | FAIL 1/1/0 | claude | -
rn-d9124ed8b8b5 | 2026-12-19T22:40:23+00:00 | storybook-v3-b12 | 88946aed3b | 152cc60568 | FAIL 0/2/0 | claude | -
rn-5fad1d295dd2 | 2026-12-19T22:43:54+00:00 | storybook-v3-b12 | 88946aed3b | e5a20eb5fa | FAIL 0/2/0 | claude | -
rn-b6ffe943351d | 2026-12-19T22:47:26+00:00 | wireframe-u2 | 88946aed3b | 81266ae151 | FAIL 1/3/0 | claude | -
rn-717182bbf66c | 2026-12-19T22:47:30+00:00 | storybook-v3-b12 | 88946aed3b | f68151c55c | FAIL 0/1/0 | claude | -
rn-263e7cd5367c | 2026-12-19T23:51:51+00:00 | neon-st-playtest | b72804c25a | 904ede60d9 | PASS 0/2/1 | gemini | 2/679
rn-2f260c0c6215 | 2026-12-19T23:51:54+00:00 | neon-st-phone | b72804c25a | 0ea479c1fa | PASS 0/2/2 | gemini | 2/758
rn-ce24a0dad1be | 2026-12-19T23:52:02+00:00 | neon-st-dials | b72804c25a | 5611ba9cf5 | PASS 0/4/0 | gemini | 2/593
rn-e0147667d25e | 2026-12-19T23:52:06+00:00 | neon-st-sound | b72804c25a | c15e0c4c47 | PASS 0/2/2 | gemini | 2/866
rn-175e0b07d648 | 2026-12-20T00:04:45+00:00 | neon-fix-phone | a8e0ae7932 | 832d3f08d6 | PASS 0/0/3 | gemini | 2/171
rn-07eefbccc2c7 | 2026-12-20T00:04:47+00:00 | neon-fix-dials | a8e0ae7932 | 2aa74b2093 | PASS 0/2/0 | gemini | 1/50
rn-3fe3186dca28 | 2026-12-20T00:04:49+00:00 | neon-fix-sound | a8e0ae7932 | ca96b46678 | PASS 0/2/1 | gemini | 2/186
rn-8232d30cec59 | 2026-12-20T00:20:35+00:00 | neon-fix2-inbox | 1c505f5596 | f2ef868e2b | PASS 0/0/0 | gemini | 1/2
rn-d6923f04235f | 2026-12-20T00:20:50+00:00 | neon-fix2-dials | 1c505f5596 | 991738d15f | PASS 0/0/0 | gemini | 1/4
rn-503427b681a7 | 2026-12-20T00:28:45+00:00 | neon-b-phone | 1c505f5596 | 1dc9d5575a | FAIL 1/3/1 | gemini | 2/444
rn-23dc4d6fb78f | 2026-12-20T00:28:55+00:00 | neon-b-sound | 1c505f5596 | 575feb6b5d | FAIL 0/4/2 | gemini | 2/304
rn-168bbe4e1184 | 2026-12-20T00:32:01+00:00 | neon-c-inbox | 1c505f5596 | bf7919c70c | FAIL 1/2/1 | gemini | 3/1044
rn-7b6d0a4edcc1 | 2026-12-20T00:32:03+00:00 | neon-c-squad | 1c505f5596 | 2a39b09b03 | FAIL 0/3/2 | gemini | 3/835
rn-03fffeac8109 | 2026-12-20T00:32:30+00:00 | neon-c-playtest | 1c505f5596 | 173bb3959a | FAIL 0/3/0 | gemini | 2/325
rn-78cb7912c193 | 2026-12-20T00:32:41+00:00 | neon-c-phone | 1c505f5596 | 44ca95110a | FAIL 0/2/1 | gemini | 2/975
rn-d1d2583724a8 | 2026-12-20T00:33:13+00:00 | neon-c-sound | 1c505f5596 | e2d2be3e8d | FAIL 0/4/1 | gemini | 2/1354
rn-5cd1b83495a7 | 2026-12-20T00:47:11+00:00 | neon-b-inbox | b72804c25a | 8257fc24b5 | FAIL 0/4/2 | gemini | 3/1316
rn-a3c684f80c82 | 2026-12-20T00:47:40+00:00 | neon-b-phone | b72804c25a | 08c1836925 | PASS 0/2/2 | gemini | -
rn-e68333a7f9d7 | 2026-12-20T00:55:58+00:00 | neon-h-squad | b72804c25a | 9986a9a5c8 | FAIL 0/2/0 | gemini | 3/692
rn-0a99f298b1c9 | 2026-12-20T00:56:06+00:00 | neon-h-playtest | b72804c25a | 55639eab4d | PASS 0/1/3 | gemini | 2/718
rn-72211b353bd9 | 2026-12-20T00:56:13+00:00 | neon-h-phone | b72804c25a | 5da460586d | PASS 0/2/1 | gemini | 2/745
rn-3dd2cbf06391 | 2026-12-20T01:05:48+00:00 | neon-s-gallery | b72804c25a | b37a671ca9 | PASS 0/2/2 | gemini | 2/1086
rn-5b7103d7269b | 2026-12-20T01:05:52+00:00 | neon-s-inbox | b72804c25a | c86abdeb1e | FAIL 0/3/1 | gemini | 3/1149
rn-dce5bda14340 | 2026-12-20T01:05:56+00:00 | neon-s-squad | b72804c25a | ba27f369a1 | PASS 0/1/1 | gemini | 3/1037
rn-4cd8d5295e24 | 2026-12-20T01:06:03+00:00 | neon-s-playtest | b72804c25a | 248dc54776 | FAIL 0/1/2 | gemini | 2/830
rn-b705345b4bcf | 2026-12-20T01:06:06+00:00 | neon-s-phone | b72804c25a | dbeb55d334 | PASS 0/1/2 | gemini | 2/836
rn-2e78633fd5f6 | 2026-12-20T01:06:09+00:00 | neon-s-dials | b72804c25a | ae98381303 | PASS 0/2/1 | gemini | 2/851
rn-009d94253c37 | 2026-12-20T01:06:12+00:00 | neon-s-sound | b72804c25a | 4bf1e1820e | FAIL 0/3/0 | gemini | 2/1205
rn-813934f91189 | 2026-12-20T01:26:20+00:00 | select-agent-guard | 889ed3afa9 | d3a3548d92 | PASS 0/0/1 | gemini | 3/100
rn-5f8ccd9e6a6d | 2026-12-20T05:36:07+00:00 | bug-2973-shots-leak | a80d2e4976 | b1581f814e | FAIL 0/1/0 | gemini | 2/47
rn-8abdb483fafc | 2026-12-20T05:46:00+00:00 | bug-2973-shots-leak | a80d2e4976 | 17c0433281 | PASS 0/0/0 | gemini | -
rn-12f5a184b162 | 2026-12-20T07:41:55+00:00 | bug-2974b-restart-lights | 0f624495ca | 89190f2138 | FAIL 1/2/0 | gemini | 6/809
rn-5886e0ba4a03 | 2026-12-20T08:01:41+00:00 | bug-2974b-restart-lights | 0f624495ca | c90a65431c | FAIL 1/1/0 | gemini | -
rn-99baf8f51ef5 | 2026-12-20T08:19:10+00:00 | bug-2974b-restart-lights | 0f624495ca | fa1c67d552 | PASS 0/0/0 | gemini | -
rn-63e650200121 | 2026-12-20T08:51:11+00:00 | bug-2975-p2-dist-swap | 58a60a710f | 3a619b94be | FAIL 3/1/0 | gemini | 4/864
rn-aea05c168ca6 | 2026-12-20T09:18:27+00:00 | bug-2975-p2-dist-swap | 58a60a710f | 8e5daf7ed6 | FAIL 2/1/0 | gemini | -
rn-cf5ccca0b164 | 2026-12-20T09:30:38+00:00 | bug-2975-p2-dist-swap | 58a60a710f | 2b01fcaa1f | FAIL 2/2/0 | gemini | -
rn-a6b655e697b6 | 2026-12-20T09:36:22+00:00 | bug-2975-p2-dist-swap | 58a60a710f | a983daefde | FAIL 1/1/0 | gemini | -
rn-55f3179add1d | 2026-12-20T09:42:31+00:00 | bug-2975-p2-dist-swap | 58a60a710f | 23e2dc6613 | FAIL 1/2/0 | gemini | -
rn-b9ce979dc1b6 | 2026-12-20T09:47:16+00:00 | bug-2975-p2-dist-swap | 58a60a710f | c8bfedf1ce | FAIL 1/1/0 | gemini | -
rn-d4cac7d5eca9 | 2026-12-20T09:52:28+00:00 | bug-2975-p2-dist-swap | 58a60a710f | 62d65b83f8 | FAIL 1/0/0 | gemini | -
rn-d9244f72188a | 2026-12-20T09:55:43+00:00 | bug-2975-p2-dist-swap | 58a60a710f | 473b01fd87 | PASS 0/0/0 | gemini | -
rn-31a66fdaf28f | 2026-12-20T12:07:42+00:00 | bug-2979-godot-uid-leak | e2ac1de690 | b719df893d | PASS 0/1/0 | gemini | 2/37
rn-2ea9163e8d12 | 2026-12-20T14:01:42+00:00 | bug-2991-preview-leak | 8f92d29c36 | bf03fc4c77 | FAIL 0/2/0 | gemini | 4/211
rn-6da170fbc7fa | 2026-12-20T14:01:43+00:00 | bug-3000-worktree-base-ref | 8f92d29c36 | 93d118a209 | PASS 0/1/0 | gemini | 3/273
rn-2d3b15e4cf30 | 2026-12-20T14:08:13+00:00 | bug-2991-preview-leak | 8f92d29c36 | 02d9148bd7 | PASS 0/1/1 | gemini | -
rn-1ba56d82db97 | 2026-12-20T22:20:33+00:00 | bug-3055-decide-restart-card | 6463c2e928 | 772b6e4af6 | FAIL 1/2/0 | gemini | 4/109
rn-3fc6e56295a0 | 2026-12-20T22:24:42+00:00 | bug-3055-decide-restart-card | 6463c2e928 | 582a7015cc | FAIL 1/1/1 | gemini | -
rn-3c62a556c74a | 2026-12-20T22:30:46+00:00 | bug-3055-decide-restart-card | 6463c2e928 | f49fd0628b | FAIL 1/1/0 | gemini | -
rn-2833095dd972 | 2026-12-20T22:34:28+00:00 | bug-3055a-truncation | 6463c2e928 | 557e2d0435 | PASS 0/1/0 | gemini | 2/58
rn-3c4eff306718 | 2026-12-20T22:49:29+00:00 | bug-3055b-autoclose | bd1d8b100c | 9c7a67c3c8 | FAIL 1/2/0 | gemini | 4/426
rn-eb7c096af9bc | 2026-12-20T22:55:06+00:00 | bug-3055b-autoclose | bd1d8b100c | 5a0ceb4dd9 | FAIL 1/2/0 | gemini | -
rn-28a7664dd8a7 | 2026-12-20T23:01:07+00:00 | bug-3055b-autoclose | bd1d8b100c | 47add7ed2c | FAIL 1/2/0 | gemini | -
rn-80d4ff841f15 | 2026-12-21T02:45:20+00:00 | onechat-exp-3092 | 3ea320dc73 | e6b6529b36 | FAIL 0/4/1 | gemini | 1/78
rn-ed635358cb4b | 2026-12-21T02:48:44+00:00 | onechat-exp-3092 | 3ea320dc73 | 4f160c52de | FAIL 0/2/2 | gemini | -
rn-7991d6a8b4ab | 2026-12-21T02:53:51+00:00 | onechat-exp-3092 | 3ea320dc73 | 0701198490 | FAIL 0/2/0 | gemini | -
rn-4a9870262ddf | 2026-12-21T02:55:38+00:00 | desk-one-chat-ui | e69ff17260 | f4e8c12fbe | PASS 0/0/0 | gemini | 7/1821
rn-8b86cbad5be1 | 2026-12-21T03:11:38+00:00 | onechat-k2-prompt-fix | 3ea320dc73 | ba0dc678ce | PASS 0/0/0 | gemini | 12/3193
rn-783601dec52f | 2026-12-21T03:21:16+00:00 | onechat-k3 | e69ff17260 | 6d6dfcba47 | FAIL 1/2/0 | gemini | 13/4172
rn-a77514ce1d35 | 2026-12-21T03:23:02+00:00 | desk-v2-playtest-phone | 3ea320dc73 | 233e3e84d5 | FAIL 1/5/1 | gemini | 5/1424
rn-18662f6cea55 | 2026-12-21T03:23:04+00:00 | desk-v2-dials-sound | 3ea320dc73 | 836785c0d1 | FAIL 0/3/2 | gemini | 5/1532
rn-f85cf0036248 | 2026-12-21T03:25:43+00:00 | onechat-k3 | e69ff17260 | 8946bb8b67 | FAIL 1/2/0 | gemini | -
rn-371b5ce75cfd | 2026-12-21T03:33:12+00:00 | desk-v2-playtest-phone | 3ea320dc73 | 0a6683b9c2 | FAIL 0/2/0 | gemini | -
rn-0c85b3fa7f4c | 2026-12-21T03:33:15+00:00 | desk-v2-dials-sound | 3ea320dc73 | 6737a636c3 | FAIL 0/1/0 | gemini | -
rn-6b1323d277f2 | 2026-12-21T03:38:36+00:00 | onechat-k3 | 6da4ec0115 | fb123a0837 | FAIL 1/0/0 | gemini | -
rn-169fe31cd604 | 2026-12-21T03:41:47+00:00 | desk-v2-playtest-phone | 3ea320dc73 | 3f749d8867 | PASS 0/0/0 | gemini | -
rn-a9d220f96124 | 2026-12-21T03:41:49+00:00 | desk-v2-dials-sound | 3ea320dc73 | 324af46a96 | PASS 0/0/1 | gemini | -
rn-cf7df1981f02 | 2026-12-21T03:41:57+00:00 | onechat-k4 | 3ea320dc73 | ac42ee23bd | FAIL 1/1/0 | gemini | 4/430
rn-94832d447feb | 2026-12-21T03:44:30+00:00 | onechat-k3 | 6da4ec0115 | fe89daa382 | PASS 0/0/0 | gemini | -
rn-f6cad3b14640 | 2026-12-21T03:46:23+00:00 | onechat-k4 | 3ea320dc73 | c78ae8af87 | PASS 0/1/0 | gemini | -
rn-1b5ffdf1c453 | 2026-12-21T03:51:52+00:00 | onechat-k5 | ba0dc678ce | 4ca87ef60a | FAIL 2/2/0 | gemini | 5/822
rn-ee79011a7468 | 2026-12-21T03:57:00+00:00 | onechat-k5 | ba0dc678ce | 93be1f4ee9 | FAIL 1/2/0 | gemini | -
rn-31ae0bc07c23 | 2026-12-21T04:00:06+00:00 | onechat-k4 | 3ea320dc73 | 89633e56f0 | PASS 0/0/0 | gemini | -
rn-60fb57573d72 | 2026-12-21T04:11:55+00:00 | desk-onechat-k2-live | 0fb1596be8 | 1061e0a021 | FAIL 0/2/1 | gemini | 4/383
rn-4edc63f78e15 | 2026-12-21T04:11:58+00:00 | desk-v2-block-c-icons | 0fb1596be8 | 0cdc2510ee | FAIL 0/1/1 | gemini | 8/188
rn-b3c1fb4a71e4 | 2026-12-21T04:17:17+00:00 | desk-onechat-k2-live | 0fb1596be8 | 2c4389036b | PASS 0/1/0 | gemini | -
rn-c53d09b37b5a | 2026-12-21T04:31:00+00:00 | onechat-k4 | 0fb1596be8 | f743db0fc6 | PASS 0/1/0 | gemini | -
rn-011b31ff3880 | 2026-12-21T04:54:57+00:00 | desk-onechat-backstage-fold | 6fc393afb6 | 51c6559634 | PASS 0/0/0 | gemini | 1/60
rn-5b524eeb6d31 | 2026-12-21T04:56:41+00:00 | desk-v2-promise-track-live | 6fc393afb6 | 2a01ccf1c5 | FAIL 0/1/0 | gemini | 5/150
rn-51583547b2e2 | 2026-12-21T05:04:59+00:00 | desk-onechat-ux-polish | 6fc393afb6 | ed2c202fb3 | FAIL 0/2/0 | gemini | 8/215
rn-50b6495ab721 | 2026-12-21T05:07:10+00:00 | desk-v2-promise-track-live | 6fc393afb6 | faf6bcc27e | FAIL 0/1/0 | gemini | -
rn-46cdcc787b86 | 2026-12-21T05:20:58+00:00 | desk-onechat-ux-polish | 6fc393afb6 | d1270751a9 | FAIL 0/1/0 | gemini | -
rn-30ff76ee31de | 2026-12-21T05:21:50+00:00 | desk-v2-promise-track-live | 6fc393afb6 | 80747b6adb | FAIL 0/2/1 | kimi+gemini | -
rn-c54acdc3e33e | 2026-12-21T05:40:30+00:00 | desk-onechat-ux-polish | 6fc393afb6 | dc21219021 | PASS 0/0/1 | gemini+kimi | -
rn-302adcf4cd8b | 2026-12-21T05:42:23+00:00 | desk-v2-promise-track-live | 6fc393afb6 | 8bbcab0c99 | PASS 0/2/0 | kimi+gemini | -
rn-5321f66b4d91 | 2026-12-21T05:55:10+00:00 | desk-v2-block-d-icons | c64ad5a834 | 1f1dbce7a1 | PASS 0/0/1 | kimi | 24/311
rn-2f0fee637f01 | 2026-12-21T06:06:24+00:00 | desk-v2-promise-track-live | 6fc393afb6 | 077cda7369 | FAIL 0/2/0 | kimi+gemini | -
rn-7ca477289faf | 2026-12-21T06:06:48+00:00 | desk-phone-pwa-fixes | c64ad5a834 | 06ba153528 | FAIL 0/2/1 | gemini | 8/302
rn-f9c8c7c299b5 | 2026-12-21T06:13:36+00:00 | desk-v2-promise-track-live | ae3687a211 | d4ff7e2ed7 | PASS 0/2/1 | gemini+kimi | -
rn-2dbbb6dc3e5e | 2026-12-21T06:14:06+00:00 | desk-phone-pwa-fixes | ae3687a211 | 3995ec5db3 | PASS 0/1/1 | gemini | -
rn-ffbd3d262b2d | 2026-12-21T06:35:35+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-dc78205b4bc1 | 2026-12-21T06:47:35+00:00 | bug-3121-desk-v2-stale-tests | dbf0206dec | d7bc9004ea | PASS 0/0/0 | kimi | 2/22
rn-62162dd645fd | 2026-12-21T17:24:57+00:00 | desk-onechat-unowned-fold | 94202ef7e8 | e41288ca18 | FAIL 0/1/1 | kimi | 2/104
rn-7a76b89f076b | 2026-12-21T17:37:33+00:00 | desk-onechat-unowned-fold | 94202ef7e8 | 41fa0c3fee | FAIL 0/1/0 | kimi | -
rn-c03c0f984b02 | 2026-12-21T17:40:55+00:00 | desk-onechat-model-swap | 94202ef7e8 | 5464dc5103 | FAIL 3/6/0 | kimi | 9/284
rn-a1107e774f01 | 2026-12-21T17:55:27+00:00 | desk-onechat-unowned-fold | 94202ef7e8 | b2c81727d0 | PASS 0/0/1 | kimi | -
rn-6ac9dc149579 | 2026-12-21T19:00:20+00:00 | - | - | - | plan - | - | -
rn-a5506da99ea8 | 2026-12-21T19:03:43+00:00 | try-a1-compose | 94202ef7e8 | 2a9d3df340 | FAIL 1/3/0 | claude | 3/291
rn-60d44183349d | 2026-12-21T19:13:17+00:00 | try-a1-compose | 94202ef7e8 | 188a02e085 | FAIL 1/1/0 | claude | -
rn-26b8136c91cf | 2026-12-21T19:52:10+00:00 | try-a1-compose | 94202ef7e8 | 616f268960 | FAIL 2/0/1 | claude | -
rn-46083df5c1cc | 2026-12-21T19:54:41+00:00 | desk-shellv2-rail-chat | 94202ef7e8 | b1d4f46e21 | FAIL 0/4/1 | claude | 20/286
rn-035af49f1219 | 2026-12-21T20:00:39+00:00 | try-a1-compose | 94202ef7e8 | a8afb2bd58 | FAIL 2/1/1 | claude | -
rn-f497da86d94c | 2026-12-21T20:15:07+00:00 | desk-shellv2-rail-chat | 94202ef7e8 | 1efc6bd9a7 | PASS 0/1/1 | claude | -
rn-e6bd8d90c643 | 2026-12-21T20:32:27+00:00 | desk-shellv2-rail-chat | 94202ef7e8 | 5e6fb3c539 | FAIL 0/4/0 | claude | -
rn-726bc33cc239 | 2026-12-21T20:35:02+00:00 | hub80-no-disk-cards | 94202ef7e8 | 5b3f87f790 | FAIL 0/3/1 | claude | 8/275
rn-8c0ca7eba1ca | 2026-12-21T20:40:39+00:00 | hub80-no-disk-cards | 94202ef7e8 | aeae090548 | FAIL 0/1/2 | claude | -
rn-6050a2c27789 | 2026-12-21T21:04:44+00:00 | try-a2-eject | a4f73b3a36 | 6ebc01b708 | FAIL 3/4/0 | claude | 3/528
rn-2d8f8d6de33a | 2026-12-21T21:05:00+00:00 | try-p1-served | a4f73b3a36 | a07716725f | FAIL 4/2/0 | claude | 2/331
rn-0bfc512d57c1 | 2026-12-21T21:12:18+00:00 | desk-hidden-needs-you | a4f73b3a36 | 6ddcac6e04 | FAIL 0/1/0 | claude | 2/24
rn-3661baf0e5e7 | 2026-12-21T21:16:33+00:00 | desk-hidden-needs-you | a4f73b3a36 | 1b7811396d | PASS 0/0/0 | claude | -
rn-d633114ad6c6 | 2026-12-21T21:25:38+00:00 | try-p1-served | a4f73b3a36 | 270760dd89 | FAIL 3/1/0 | claude | -
rn-ee618d52f734 | 2026-12-21T21:25:42+00:00 | try-a2-eject | a4f73b3a36 | b9f031f12f | FAIL 3/2/0 | claude | -
rn-f648028ebe22 | 2026-12-21T21:37:29+00:00 | bug-3124-onechat-bleh | a4f73b3a36 | a1070bdff0 | FAIL 1/1/0 | claude | 2/61
rn-bcaa1d151d8c | 2026-12-21T21:37:47+00:00 | desk-hidden-needs-you | a4f73b3a36 | 6bc3e9df32 | PASS 0/0/0 | claude | -
rn-f3a250edde1a | 2026-12-21T21:51:09+00:00 | bug-3124-onechat-bleh | a4f73b3a36 | f004446f66 | FAIL 1/1/0 | claude | -
rn-352457dbb3c1 | 2026-12-21T22:04:23+00:00 | bug-3124-onechat-bleh | a4f73b3a36 | a145c2bf16 | FAIL 1/1/0 | claude | -
rn-c4b99bcf49f6 | 2026-12-21T22:11:30+00:00 | bug-3124-onechat-bleh | a4f73b3a36 | d982a9e558 | FAIL 1/1/0 | claude | -
rn-9366b1e32d76 | 2026-12-21T22:14:16+00:00 | desk-w1-selected | 9204f5f4dc | e29333a2f0 | FAIL 0/2/0 | claude | 6/202
rn-626cd2527933 | 2026-12-21T22:17:56+00:00 | mod-3138-leadrule | 879121803a | 1c9d40de13 | PASS 0/0/0 | claude | 6/25
rn-2ee517b4209d | 2026-12-21T22:22:40+00:00 | timeline-promises-t1 | 879121803a | 8e6bcdd51b | FAIL 0/2/1 | claude | 5/226
rn-9152bf5e6746 | 2026-12-21T22:22:58+00:00 | desk-timeline-pulse | 879121803a | 8e4fd5ba5a | FAIL 0/3/1 | claude | 3/106
rn-9a8e9d0c3cd7 | 2026-12-21T22:27:34+00:00 | desk-rail-chat-polish | 879121803a | 9a98557fd1 | FAIL 0/3/0 | claude | 7/169
rn-de86cdf1433b | 2026-12-21T22:28:06+00:00 | timeline-promises-t1 | 879121803a | 85c2903c2e | FAIL 0/1/0 | claude | -
rn-917610ae87b6 | 2026-12-21T22:29:25+00:00 | desk-w1-selected | 9204f5f4dc | ee1d921202 | FAIL 0/2/0 | claude | -
rn-9c4d5e92aac0 | 2026-12-21T22:31:53+00:00 | desk-timeline-board | 879121803a | 51ebb16364 | FAIL 0/2/0 | claude | 8/730
rn-3d1f74d637b5 | 2026-12-21T22:36:27+00:00 | desk-rail-chat-polish | 879121803a | 547a6f7a9f | PASS 0/0/0 | claude | -
rn-15cfc0631325 | 2026-12-21T22:36:28+00:00 | desk-w1-selected | 9204f5f4dc | 7d4041e984 | PASS 0/2/0 | claude | -
rn-eef5c1c5831f | 2026-12-21T22:39:11+00:00 | timeline-promises-t1 | 879121803a | dfa5f50d57 | FAIL 0/3/0 | claude | -
rn-01e9b5598b72 | 2026-12-21T22:39:22+00:00 | desk-timeline-board | 879121803a | fb06af1b45 | FAIL 0/2/0 | claude | -
rn-2a3cba5ffd07 | 2026-12-21T22:46:07+00:00 | timeline-promises-t1 | 879121803a | f928d9041a | FAIL 0/4/0 | claude | -
rn-a4ea8431997c | 2026-12-21T22:53:21+00:00 | desk-timeline-reader | 5a067d8ad4 | 9e2d7df872 | FAIL 0/3/1 | claude | 5/427
rn-5b58141fe325 | 2026-12-21T22:59:22+00:00 | desk-timeline-reader | 5a067d8ad4 | 99985e60ca | PASS 0/2/0 | claude | -
rn-9c7bc39123ce | 2026-12-21T23:03:49+00:00 | desk-timeline-reader-fu | 5a067d8ad4 | 8f2aa89cb1 | PASS 0/1/1 | claude | 5/520
rn-c15134139d8c | 2026-12-21T23:16:36+00:00 | desk-cockpit-layout | 879121803a | 490ffaa618 | PASS 0/4/2 | claude | 21/1064
rn-25612c6f1620 | 2026-12-21T23:27:11+00:00 | desk-timeline-view | bef1c647c5 | 46cbe7bbf5 | FAIL 0/5/2 | claude | 15/1801
rn-aabba5a4a014 | 2026-12-21T23:32:53+00:00 | desk-track-fixes | bef1c647c5 | c3caa509d9 | FAIL 0/4/1 | claude | 10/119
rn-6006f8728c4d | 2026-12-21T23:40:37+00:00 | desk-track-fixes | 96d841d437 | 77f269fff6 | PASS 0/1/0 | claude | -
rn-3691f696076f | 2026-12-21T23:49:07+00:00 | desk-timeline-view | 96d841d437 | 829f88824e | FAIL 0/5/0 | claude | -
rn-c5b9955d0c33 | 2026-12-22T00:02:07+00:00 | mod-mix-p1 | c09da0fb87 | 9b21c6a0b4 | FAIL 0/1/3 | claude | 2/126
rn-296bd0069c91 | 2026-12-22T00:14:08+00:00 | desk-shellv2-rail-chat | 94202ef7e8 | 6534a97775 | FAIL 0/4/1 | claude | -
rn-0a6e36eb5848 | 2026-12-22T00:17:44+00:00 | - | - | - | plan - | - | -
rn-671327ad667b | 2026-12-22T00:17:49+00:00 | - | - | - | plan - | - | -
rn-b29839d38664 | 2026-12-22T00:20:30+00:00 | try-a2-eject | a4f73b3a36 | 042a4983f3 | FAIL 2/1/0 | claude | -
rn-e9994982e57b | 2026-12-22T00:24:51+00:00 | desk-cockpit-layout | 96d841d437 | 36ab7a76a0 | FAIL 0/3/0 | claude | -
rn-e6491a416e3f | 2026-12-22T00:25:14+00:00 | desk-shellv2-rail-chat | 94202ef7e8 | 5b168b3139 | PASS 0/0/1 | claude | -
rn-ff5573185581 | 2026-12-22T00:25:37+00:00 | - | - | - | plan - | - | -
rn-76dda32c27d9 | 2026-12-22T00:27:33+00:00 | unit-conf-fold-3166 | c09da0fb87 | a66011c2d8 | FAIL 0/1/1 | claude | 5/341
rn-8dcbda29ff03 | 2026-12-22T00:29:58+00:00 | - | - | - | plan - | - | -
rn-9f5b4cf0522c | 2026-12-22T00:32:45+00:00 | unit-conf-fold-3166 | c09da0fb87 | 1616dd43a1 | FAIL 0/1/0 | claude | -
rn-80c0d36586a0 | 2026-12-22T00:33:31+00:00 | - | - | - | plan - | - | -
rn-674aa63c3e9b | 2026-12-22T00:37:09+00:00 | - | - | - | plan - | - | -
rn-50e34a6e143c | 2026-12-22T00:38:44+00:00 | - | - | - | plan - | - | -
rn-f4928a2fd0f5 | 2026-12-22T00:41:33+00:00 | desk-timeline-view | c09da0fb87 | b8dcff982f | FAIL 0/3/1 | claude | -
rn-c9721e553dde | 2026-12-22T00:41:33+00:00 | unit-conf-fold-3166 | c09da0fb87 | ebb4a2edf4 | FAIL 0/1/0 | claude | -
rn-13c4d769537e | 2026-12-22T00:41:46+00:00 | - | - | - | plan - | - | -
rn-3f497bfb3d5a | 2026-12-22T00:46:39+00:00 | - | - | - | plan - | - | -
rn-228d7ca7e310 | 2026-12-22T00:48:25+00:00 | unit-conf-draft-gen-3166 | c09da0fb87 | a3ae768341 | PASS 0/0/0 | claude | 7/449
rn-7f4f675179c8 | 2026-12-22T00:50:33+00:00 | desk-timeline-view | c09da0fb87 | b777f4acb8 | PASS 0/0/2 | claude | -
rn-2af94b45f85c | 2026-12-22T00:50:50+00:00 | - | - | - | plan - | - | -
rn-31912b7a2962 | 2026-12-22T00:51:15+00:00 | desk-cockpit-layout | 96d841d437 | 729cf4e5a6 | FAIL 0/1/1 | claude | -
rn-803050da3ebe | 2026-12-22T00:53:55+00:00 | - | - | - | plan - | - | -
rn-3d5f8d0a3220 | 2026-12-22T00:58:56+00:00 | - | - | - | plan - | - | -
rn-c0ff5eee14fe | 2026-12-22T01:02:33+00:00 | - | - | - | plan - | - | -
rn-0d306cca00c6 | 2026-12-22T01:06:44+00:00 | - | - | - | plan - | - | -
rn-b02024df311d | 2026-12-22T01:09:14+00:00 | - | - | - | plan - | - | -
rn-10770764646e | 2026-12-22T01:12:15+00:00 | - | - | - | plan - | - | -
rn-814397372138 | 2026-12-22T01:12:43+00:00 | desk-cockpit-layout | 96d841d437 | d6950165e1 | FAIL 0/2/1 | claude | -
rn-c38666414c0f | 2026-12-22T01:37:31+00:00 | desk-cockpit-layout | 96d841d437 | 88b14dc902 | PASS 0/1/2 | claude | -
rn-b01705d55305 | 2026-12-22T01:41:44+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-271f9b49a473 | 2026-12-22T01:58:09+00:00 | - | - | - | FAIL 0/2/1 | - | -
rn-35f1981c8b46 | 2026-12-22T01:58:47+00:00 | desk-stuck-a1 | d0a13f6741 | d0dfca06b4 | PASS 0/1/0 | claude | 4/220
rn-ce7df2f7b68d | 2026-12-22T02:01:05+00:00 | - | - | - | plan - | - | -
rn-3ae78a9712f3 | 2026-12-22T02:07:49+00:00 | - | - | - | plan - | - | -
rn-3cb3a3c046f2 | 2026-12-22T02:13:50+00:00 | desk-stuck-a2 | d0a13f6741 | 434e382669 | FAIL 0/3/1 | claude | 3/218
rn-7fe7d62074a3 | 2026-12-22T02:13:55+00:00 | desk-quiet-q1 | d0a13f6741 | 282bb82405 | FAIL 2/3/0 | claude | 16/624
rn-9fb7225b7c32 | 2026-12-22T02:20:24+00:00 | desk-stuck-a3 | d0a13f6741 | 64e37507a9 | FAIL 0/2/0 | claude | 9/591
rn-925983e5d888 | 2026-12-22T02:21:58+00:00 | - | - | - | FAIL 0/3/0 | - | -
rn-a97dbdb3e8d6 | 2026-12-22T02:22:15+00:00 | desk-working-signal | beb7bc4453 | fc56e8c6fd | FAIL 1/4/0 | claude | 11/146
rn-a9b390aefd36 | 2026-12-22T02:22:54+00:00 | desk-swap-ui | d0a13f6741 | a99e6878b5 | FAIL 1/3/1 | claude | 12/727
rn-d59075c42124 | 2026-12-22T02:25:32+00:00 | desk-chrome-trim | beb7bc4453 | 51f35868ce | FAIL 0/3/1 | claude | 9/184
rn-fdedb3e8c8b3 | 2026-12-22T02:25:57+00:00 | desk-stuck-v2 | d0a13f6741 | b4b9fff376 | FAIL 0/2/0 | claude | 7/584
rn-b4b847aba83d | 2026-12-22T02:29:44+00:00 | desk-stuck-a3 | d0a13f6741 | 4085e1dc2d | PASS 0/0/1 | claude | -
rn-fd40c30c51ce | 2026-12-22T02:35:43+00:00 | desk-working-signal | beb7bc4453 | 7604144048 | FAIL 1/1/0 | claude | -
rn-8024fb9c8a50 | 2026-12-22T02:35:44+00:00 | - | - | - | plan - | - | -
rn-1923831f6abc | 2026-12-22T02:39:02+00:00 | desk-swap-ui | d0a13f6741 | ca9b904f16 | FAIL 1/1/0 | claude | -
rn-6ea786d49836 | 2026-12-22T02:39:23+00:00 | desk-stuck-v2 | d0a13f6741 | ae2e2706bf | FAIL 0/2/0 | claude | -
rn-32988b7ab570 | 2026-12-22T02:48:50+00:00 | desk-cockpit-layout | cf72e6b046 | e3bf1e90f8 | PASS 0/0/1 | claude | -
rn-355fd695d81b | 2026-12-22T02:55:02+00:00 | desk-chrome-trim | beb7bc4453 | c125862c5c | FAIL 0/1/1 | claude | -
rn-d5f0a3a5ed86 | 2026-12-22T02:59:12+00:00 | - | - | - | FAIL 2/2/0 | - | -
rn-f87f96438821 | 2026-12-22T03:06:24+00:00 | desk-swap-ui | d0a13f6741 | 639750044d | ? - | claude | -
rn-5fea7afadab0 | 2026-12-22T03:10:13+00:00 | bug-3224-codex-bwrap | 568d8f03a8 | ba613f46b1 | FAIL 1/2/2 | claude | 3/120
rn-d89e86fcf3d2 | 2026-12-22T03:12:50+00:00 | bug-3224-codex-bwrap | 568d8f03a8 | a40bbadbad | FAIL 1/1/1 | claude | -
rn-89b5df723d97 | 2026-12-22T03:17:59+00:00 | bug-3224-codex-bwrap | 568d8f03a8 | ba906c5ee2 | FAIL 1/1/1 | claude | -
rn-b831bfe35b6c | 2026-12-22T03:23:58+00:00 | unit-conf-fold-fc2b-3166 | f4fa0a4c03 | 499c50ae31 | FAIL 1/2/2 | claude | 11/364
rn-15b6387b9715 | 2026-12-22T03:34:47+00:00 | unit-conf-fold-fc2b-3166 | 568d8f03a8 | 378deed50b | PASS 0/0/1 | claude | -
rn-d6577a3d73ff | 2026-12-22T03:55:56+00:00 | desk-c1-residuals | 568d8f03a8 | d9a377ace1 | FAIL 0/5/1 | claude | 17/169
rn-425690882cbf | 2026-12-22T04:00:36+00:00 | desk-swap-ui | d0a13f6741 | 639750044d | FAIL 0/3/0 | claude | -
rn-48a57836e11b | 2026-12-22T04:13:48+00:00 | desk-c1-residuals | 568d8f03a8 | 0c5c071fb4 | FAIL 0/3/0 | claude | -
rn-442a0eb2badb | 2026-12-22T11:03:42+00:00 | - | - | - | PASS 0/0/1 | - | -
rn-97d96996c152 | 2026-12-23T04:52:19+00:00 | mock-b2-timeline | 415664b8a7 | 518dba2039 | FAIL 6/3/0 | gemini+claude | 97/10553
rn-d39249af959a | 2026-12-26T22:29:51+00:00 | tryout-story-text | f10f6973f3 | ae679dabd2 | PASS 0/1/2 | gemini | -
rn-f400efe452ea | 2026-12-26T22:51:35+00:00 | sim-tryout-starts | f10f6973f3 | ad19c36625 | ? - | gemini+claude | -
rn-c53a6c441a7e | 2026-12-26T22:53:51+00:00 | sim-tryout-starts | f10f6973f3 | ad19c36625 | plan - | gemini+claude | -
rn-c2d08ca6aeda | 2026-12-26T22:59:35+00:00 | sim-tryout-starts | f10f6973f3 | d35037fcab | FAIL 3/2/1 | gemini+claude | -
rn-82c1efd218a2 | 2026-12-26T23:50:30+00:00 | qa-t5a-spec-r3 | f10f6973f3 | dbf91ea2ef | plan - | gemini+claude | -
rn-5540502bfcb1 | 2026-12-26T23:50:31+00:00 | sim-tryout-starts | f10f6973f3 | d22336dba0 | FAIL 3/2/1 | gemini+claude | -
rn-e443b3841b85 | 2026-12-26T23:50:32+00:00 | solid-w39-desk-more-menu | 0dbdd0bab7 | ebd5c974ee | PASS 0/1/0 | gemini | 2/391
rn-a2dfb7ca4236 | 2026-12-26T23:51:05+00:00 | - | - | - | PASS 0/2/1 | - | -
rn-4b4022ddbcd6 | 2026-12-26T23:57:23+00:00 | qa-t5a-spec-r3 | f10f6973f3 | cc82f79b5d | plan - | gemini+claude | -
rn-357a8d136552 | 2026-12-27T00:01:24+00:00 | sim-tryout-starts | f10f6973f3 | d6788d37dc | FAIL 2/2/1 | gemini+claude | -
rn-87362df6087f | 2026-12-27T00:05:18+00:00 | qa-t5a-spec-r3 | f10f6973f3 | 4331f0df02 | plan - | gemini+claude | -
rn-504f18a9289d | 2026-12-27T00:07:36+00:00 | unit-and-spotcheck-fixes | 0dbdd0bab7 | ba27173a07 | FAIL 0/1/0 | gemini | 5/242
rn-b133b4e662ef | 2026-12-27T00:09:55+00:00 | sim-tryout-starts | f10f6973f3 | 4b5971c931 | plan - | gemini+claude | -
rn-51b26a805857 | 2026-12-27T00:17:47+00:00 | unit-and-spotcheck-fixes | 0dbdd0bab7 | 38f570100b | FAIL 0/2/0 | gemini | -
rn-75e89256a271 | 2026-12-27T00:34:26+00:00 | unit-and-spotcheck-fixes | 0dbdd0bab7 | 361b81106c | PASS 0/0/0 | gemini | -
rn-86bcc1ba2c21 | 2026-12-27T00:34:51+00:00 | qa-t5a-s10-p1 | f10f6973f3 | cb748cc6fe | PASS 0/0/1 | gemini+claude | -
rn-1673263346b8 | 2026-12-27T00:35:33+00:00 | eco-t2-data | f10f6973f3 | 357d5ff44b | PASS 0/1/2 | gemini+claude | -
rn-426c1c0408ae | 2026-12-27T00:35:55+00:00 | con-t3-data | f10f6973f3 | cffafadf7a | PASS 0/0/0 | gemini+claude | -
rn-320233a1aeb8 | 2026-12-27T00:40:12+00:00 | tryout-story-text | f10f6973f3 | cf5d1804c8 | FAIL 1/1/0 | gemini | -
rn-ffe09a9094b9 | 2026-12-27T00:53:09+00:00 | unit-and-phone-history | 0dbdd0bab7 | 9c337cd17e | FAIL 1/0/0 | gemini | 4/275
rn-dd22b36f58c5 | 2026-12-27T01:02:35+00:00 | sim-t1-spec | f10f6973f3 | e6fa639aaf | plan - | gemini+claude | -
rn-140fcf1fb985 | 2026-12-27T01:06:32+00:00 | unit-and-phone-history | 0dbdd0bab7 | eb4c0510d0 | FAIL 3/0/0 | gemini | -
rn-3dd75ae39697 | 2026-12-27T01:23:13+00:00 | sim-t1-spec | f10f6973f3 | f468b3c115 | plan - | gemini+claude | -
rn-49926b9a9b9d | 2026-12-27T01:28:26+00:00 | unit-and-phone-history | 0dbdd0bab7 | 5534f1db58 | FAIL 1/1/1 | gemini | -
rn-d17a86164b6c | 2026-12-27T01:32:46+00:00 | solid-w39-chromium-nss-isolation | fd01eefd1d | 1a3586ae9c | FAIL 2/1/0 | gemini | 4/5295
rn-b454a074c254 | 2026-12-27T01:33:34+00:00 | conf-context-placement | 0dbdd0bab7 | 85b9f2e993 | FAIL 0/2/2 | gemini | 4/537
rn-efccaa54ec29 | 2026-12-27T01:38:47+00:00 | conf-context-placement | 0dbdd0bab7 | d4343753fd | PASS 0/1/1 | gemini | -
rn-a9449f1c92d2 | 2026-12-27T01:40:15+00:00 | solid-w39-chromium-nss-isolation | fd01eefd1d | ce46e1ea47 | FAIL 3/2/1 | gemini | -
rn-a89f72503860 | 2026-12-27T01:40:49+00:00 | sim-t1-spec | f10f6973f3 | ffb3cf508a | plan - | gemini+claude | -
rn-3397472e0864 | 2026-12-27T01:47:25+00:00 | solid-w39-chromium-nss-isolation | fd01eefd1d | 4b39f05527 | FAIL 1/3/0 | gemini | -
rn-aa0f0fa3ef86 | 2026-12-27T01:56:08+00:00 | solid-w39-chromium-nss-isolation | fd01eefd1d | ffd8956295 | FAIL 1/4/0 | gemini | -
rn-2cf924be6530 | 2026-12-27T02:04:13+00:00 | eco-t2-data | f10f6973f3 | 6c35d96f34 | PASS 0/0/0 | gemini+claude | -
rn-cffd010b82a3 | 2026-12-27T02:05:08+00:00 | solid-w39-chromium-nss-isolation | fd01eefd1d | 150192c912 | FAIL 1/2/0 | gemini | -
rn-6c73967fd186 | 2026-12-27T02:10:01+00:00 | solid-w39-chromium-nss-isolation | fd01eefd1d | a9e6f8cee0 | FAIL 1/2/0 | gemini | -
rn-cae370eb4393 | 2026-12-27T02:10:47+00:00 | sim-t1-spec | f10f6973f3 | 7fa51e1538 | plan - | gemini+claude | -
rn-55c3507798c9 | 2026-12-27T02:14:10+00:00 | solid-w39-chromium-nss-isolation | fd01eefd1d | bd67a3ea7d | PASS 0/2/0 | gemini | -
rn-32edbb85aee3 | 2026-12-27T02:34:16+00:00 | sim-t1-spec | f10f6973f3 | 8a4d45b4e3 | plan - | gemini+claude | -
rn-f94201ee9fc8 | 2026-12-27T02:34:52+00:00 | conf-changes-view | 0dbdd0bab7 | 5298a15d98 | ? - | gemini | -
rn-0566e80a08db | 2026-12-27T02:48:41+00:00 | floor-refine | 0dbdd0bab7 | 243d528712 | FAIL 1/5/1 | gemini | 11/2030
rn-708922a67cb3 | 2026-12-27T02:49:02+00:00 | conf-changes-view | 0dbdd0bab7 | 8d8ba27f46 | FAIL 1/5/1 | gemini | 8/4677
rn-d87447dd9d81 | 2026-12-27T02:50:28+00:00 | sim-t1-spec | f10f6973f3 | 9a4ae77884 | plan - | gemini+claude | -
rn-289dcf7beeef | 2026-12-27T02:56:30+00:00 | conf-changes-view | 0dbdd0bab7 | 995b82badc | FAIL 1/6/1 | gemini | -
rn-864f2085a231 | 2026-12-27T03:06:05+00:00 | sim-t1-spec | f10f6973f3 | 3a0b328a37 | plan - | gemini+claude | -
rn-6c5bf0ae8c53 | 2026-12-27T03:13:06+00:00 | conf-changes-view | 0dbdd0bab7 | 918bade0b8 | FAIL 2/5/1 | gemini | -
rn-72d8602812db | 2026-12-27T03:29:04+00:00 | sim-t1-spec | f10f6973f3 | fc839a0f66 | plan - | gemini+claude | -
rn-e9ed80120de6 | 2026-12-27T03:42:44+00:00 | floor-refine | 0dbdd0bab7 | 28a54b69b3 | FAIL 2/2/2 | gemini | -
rn-f494922dd1aa | 2026-12-27T03:46:31+00:00 | sim-t1-spec | f10f6973f3 | 3835b342cd | plan - | gemini+claude | -
rn-3f8717043238 | 2026-12-27T03:56:56+00:00 | sim-t1-spec | f10f6973f3 | d4dc75b9e2 | plan - | gemini+claude | -
rn-c187a0b7d65e | 2026-12-27T04:00:36+00:00 | eco-t2-data | f10f6973f3 | 7000c5c4ad | FAIL 1/2/1 | gemini+claude | -
rn-e3d69fd3f7ec | 2026-12-27T04:09:33+00:00 | sim-t1-spec | f10f6973f3 | a5e1325dc5 | plan - | claude+gemini | -
rn-9f7336dd6aa2 | 2026-12-27T04:20:00+00:00 | floor-refine | 0dbdd0bab7 | adc4c42a48 | FAIL 3/2/0 | gemini | -
rn-ccd3e37b063f | 2026-12-27T04:25:12+00:00 | sim-t1-spec | f10f6973f3 | 323b32f61f | plan - | claude+gemini | -
rn-59f0e5a2d9ab | 2026-12-27T04:53:28+00:00 | floor-refine | 0dbdd0bab7 | 66038f4b7b | FAIL 3/2/0 | gemini | -
rn-1dc863b67922 | 2026-12-27T04:55:13+00:00 | sim-t1-spec | f10f6973f3 | 3af511af97 | plan - | claude+gemini | -
rn-95dce09f845d | 2026-12-27T04:59:55+00:00 | sim-t1-spec | f10f6973f3 | 722159582a | plan - | claude+gemini | -
rn-4450856fee33 | 2026-12-27T05:17:06+00:00 | srclink-probe-visible | f10f6973f3 | 61a2c87f3a | PASS 0/0/0 | gemini | -
rn-238b7131fbc4 | 2026-12-27T05:30:11+00:00 | conf-changes-view | 0dbdd0bab7 | f87505f047 | FAIL 1/2/0 | gemini | -
rn-84c4b7ff5007 | 2026-12-27T05:39:35+00:00 | conf-changes-view | 0dbdd0bab7 | d9a0952753 | FAIL 2/1/0 | gemini | -
rn-0a554c0e7ffe | 2026-12-27T05:46:29+00:00 | conf-changes-view | 0dbdd0bab7 | ac5e89d10b | FAIL 2/2/0 | gemini | -
rn-7df5eb107830 | 2026-12-27T05:46:31+00:00 | floor-refine | 0dbdd0bab7 | 81974e4597 | FAIL 2/2/0 | gemini | -
rn-46fe7f8cceca | 2026-12-27T05:56:55+00:00 | conf-changes-view | 0dbdd0bab7 | 36d65ef25b | FAIL 2/4/0 | gemini | -
rn-274bb0833374 | 2026-12-27T06:12:03+00:00 | conf-changes-view | 0dbdd0bab7 | 2fe7c156c0 | FAIL 1/2/0 | gemini | -
rn-dcc6d27b287d | 2026-12-27T06:18:54+00:00 | floor-refine | 0dbdd0bab7 | c7b6497693 | FAIL 1/1/1 | gemini | -
rn-549ce2eef13c | 2026-12-27T06:20:03+00:00 | conf-changes-view | 0dbdd0bab7 | efbad2de1d | FAIL 1/2/0 | gemini | -
rn-fb9bb8a561c2 | 2026-12-27T06:31:08+00:00 | conf-changes-view | 0dbdd0bab7 | 9675cf03d0 | FAIL 1/1/0 | gemini | -
rn-42ad09e7748d | 2026-12-27T06:42:57+00:00 | conf-changes-view | 0dbdd0bab7 | c0d6f88b29 | FAIL 1/2/0 | gemini | -
rn-dcc9d257c87d | 2026-12-27T06:49:27+00:00 | conf-changes-view | 0dbdd0bab7 | f47402171f | FAIL 1/1/0 | gemini | -
rn-5958304fbced | 2026-12-27T06:54:53+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 651318f158 | FAIL 1/2/0 | gemini | 4/317
rn-0d03b532b8de | 2026-12-27T06:58:14+00:00 | conf-changes-view | 0dbdd0bab7 | 4e28c6f6eb | FAIL 1/2/0 | gemini | -
rn-c9050bc362a1 | 2026-12-27T07:01:14+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 8350cf82a3 | FAIL 1/3/0 | gemini | -
rn-c03e30286010 | 2026-12-27T07:05:58+00:00 | solid-w40-desk-lean-wrap | 0dbdd0bab7 | 9206cc29e9 | PASS 0/0/1 | gemini | 3/110
rn-fd67aa0bc274 | 2026-12-27T07:11:13+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 00bc225c21 | FAIL 2/2/0 | gemini | -
rn-46997f2e95ce | 2026-12-27T07:12:06+00:00 | conf-changes-view | 0dbdd0bab7 | 0fcb765639 | FAIL 1/2/0 | gemini | -
rn-0cba125b9af7 | 2026-12-27T07:22:39+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 652380c732 | FAIL 2/1/0 | gemini | -
rn-49829e12f24c | 2026-12-27T07:23:57+00:00 | solid-w40-readonly-apply | 0dbdd0bab7 | 67087410c9 | PASS 0/0/2 | gemini | 7/538
rn-baf90b97e46a | 2026-12-27T07:31:15+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 78a5b4b90c | FAIL 2/1/0 | gemini | -
rn-2f1fb85f8da0 | 2026-12-27T07:38:39+00:00 | floor-refine | 0dbdd0bab7 | daf295bb37 | FAIL 1/5/3 | gemini | -
rn-38b7e3000a2a | 2026-12-27T07:38:39+00:00 | conf-changes-view | 0dbdd0bab7 | 751a2c7e35 | FAIL 1/2/0 | gemini | -
rn-f3bc9927c269 | 2026-12-27T07:41:47+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 6db13c9c9e | FAIL 2/1/0 | gemini | -
rn-0708d81ab978 | 2026-12-27T07:56:11+00:00 | conf-changes-view | 0dbdd0bab7 | d1c5068ddc | FAIL 1/1/0 | gemini | -
rn-1a9dd5c5e9eb | 2026-12-27T07:57:03+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 6737b3063b | FAIL 1/1/0 | gemini | -
rn-71dd35da3466 | 2026-12-27T08:08:37+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 13a20f28bc | FAIL 2/0/0 | gemini | -
rn-d24355c54e8f | 2026-12-27T08:13:11+00:00 | conf-changes-view | 0dbdd0bab7 | 70526600c4 | FAIL 1/2/0 | gemini | -
rn-c1781fa3d5b9 | 2026-12-27T08:13:31+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 80e4ffcf28 | FAIL 1/0/0 | gemini | -
rn-eac947bf38ab | 2026-12-27T08:21:00+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | a9a211ab93 | FAIL 2/0/0 | gemini | -
rn-14c45bddd844 | 2026-12-27T08:28:05+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | b6b86c11a0 | FAIL 3/0/0 | gemini | -
rn-d0d6993eb853 | 2026-12-27T08:30:59+00:00 | conf-changes-view | 0dbdd0bab7 | 5bb581839a | FAIL 1/1/0 | gemini | -
rn-6662cad2790f | 2026-12-27T08:31:27+00:00 | floor-refine-r8 | 0dbdd0bab7 | 9f21b87447 | FAIL 2/7/1 | gemini | 44/8479
rn-7d7c43ce2645 | 2026-12-27T08:35:08+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 8217b37014 | FAIL 0/1/0 | gemini | -
rn-cd32adc83502 | 2026-12-27T08:49:35+00:00 | conf-changes-view | 0dbdd0bab7 | dcd2990e08 | FAIL 1/1/0 | gemini | -
rn-8904efe73786 | 2026-12-27T08:50:49+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 0a65bb1597 | FAIL 0/2/0 | gemini | -
rn-4af0b6ffffbc | 2026-12-27T09:03:06+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 2d48687547 | FAIL 2/1/0 | gemini | -
rn-b30c2a7e28df | 2026-12-27T09:03:12+00:00 | floor-refine-r8 | 0dbdd0bab7 | 72715ae361 | FAIL 2/5/1 | gemini | -
rn-45fa42251eed | 2026-12-27T09:03:27+00:00 | conf-changes-view | 0dbdd0bab7 | 57f2a931a4 | FAIL 0/2/0 | gemini | -
rn-89110461035d | 2026-12-27T09:09:04+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 024b479d5f | FAIL 2/1/0 | gemini | -
rn-f5dd477d8e38 | 2026-12-27T09:13:20+00:00 | conf-changes-view | 0dbdd0bab7 | e1a0c6ea8c | FAIL 0/1/1 | gemini | -
rn-e3dd18363de8 | 2026-12-27T09:17:43+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 7d161aa967 | FAIL 2/1/0 | gemini | -
rn-bf0b991b9bcc | 2026-12-27T09:23:44+00:00 | conf-changes-view | 0dbdd0bab7 | 9a8200456e | FAIL 0/2/1 | gemini | -
rn-cd51f800f702 | 2026-12-27T09:24:09+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 7b92d14106 | FAIL 2/0/0 | gemini | -
rn-65af49e9b122 | 2026-12-27T09:30:51+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 674f09bc2a | FAIL 2/0/0 | gemini | -
rn-8943537393e6 | 2026-12-27T09:34:08+00:00 | conf-changes-view | 0dbdd0bab7 | a3886eb7e9 | FAIL 0/2/0 | gemini | -
rn-3f56e8548a17 | 2026-12-27T09:35:47+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 7e7d607580 | FAIL 1/1/0 | gemini | -
rn-184d22ee0169 | 2026-12-27T09:41:25+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | d9d0e2d61e | FAIL 2/0/0 | gemini | -
rn-3d250fe94140 | 2026-12-27T09:44:19+00:00 | conf-changes-view | 0dbdd0bab7 | 30c2b379e5 | FAIL 0/2/0 | gemini | -
rn-da85b5cbc7a1 | 2026-12-27T09:48:17+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | c20f858d86 | FAIL 3/0/0 | gemini | -
rn-59e91971721f | 2026-12-27T09:50:53+00:00 | floor-refine-r8 | 0dbdd0bab7 | fbad2cd910 | FAIL 1/3/1 | gemini | -
rn-3dddb09ce648 | 2026-12-27T09:52:48+00:00 | conf-changes-view | 0dbdd0bab7 | 73ff0370a5 | FAIL 0/2/0 | gemini | -
rn-38a674cc21de | 2026-12-27T09:56:41+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 455c975daf | FAIL 1/1/0 | gemini | -
rn-c366cebb4a6d | 2026-12-27T10:06:51+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | b637b76779 | FAIL 1/1/0 | gemini | -
rn-dd70349c21ac | 2026-12-27T10:08:34+00:00 | conf-changes-view | 0dbdd0bab7 | 8be8405185 | FAIL 0/1/0 | gemini | -
rn-f8e0a6116dd0 | 2026-12-27T10:11:04+00:00 | uir-header-fold-flake | 1ddcafbbd9 | 13bbb81af1 | PASS 0/1/2 | gemini | -
rn-620ef0716c0b | 2026-12-27T10:14:13+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 0c10061bf0 | FAIL 0/1/0 | gemini | -
rn-964b44a90e4e | 2026-12-27T10:16:44+00:00 | challenges-filter-tooltip | 1ddcafbbd9 | a0f6123ddc | PASS 0/0/1 | gemini | -
rn-27cd1a4f5941 | 2026-12-27T10:16:48+00:00 | conf-changes-view | 0dbdd0bab7 | f86ee13dae | FAIL 0/2/0 | gemini | -
rn-bd1e6c1e90f9 | 2026-12-27T10:19:23+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 7621f75ca2 | FAIL 0/1/0 | gemini | -
rn-a4577b556abd | 2026-12-27T10:25:37+00:00 | conf-changes-view | 0dbdd0bab7 | 9c50dc2292 | FAIL 0/1/0 | gemini | -
rn-8c10060d5e63 | 2026-12-27T10:27:04+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | a387f5b80e | FAIL 0/1/0 | gemini | -
rn-254a359d6ca1 | 2026-12-27T10:30:43+00:00 | floor-refine-r8 | 0dbdd0bab7 | ce2fc9d076 | FAIL 1/4/0 | gemini | -
rn-61c9675df4b1 | 2026-12-27T10:35:00+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 0e57090780 | FAIL 0/1/0 | gemini | -
rn-3adb85176c76 | 2026-12-27T10:37:16+00:00 | bug-vault-refresh-m1 | a49c5c031b | f23e5ae9bc | FAIL 0/2/0 | gemini | 2/186
rn-be90215310cc | 2026-12-27T10:42:46+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | e88c5858ea | FAIL 0/1/0 | gemini | -
rn-8bbf7ad2d38d | 2026-12-27T10:45:20+00:00 | conf-changes-view | 0dbdd0bab7 | a8e1fa5609 | FAIL 0/2/0 | gemini | -
rn-c555b3e4e101 | 2026-12-27T10:47:55+00:00 | hub-handoff-56 | 0dbdd0bab7 | 3b5ad0d614 | FAIL 0/1/1 | gemini | 4/351
rn-1fd889418cf3 | 2026-12-27T10:49:14+00:00 | bug-vault-refresh-m1 | a49c5c031b | 4964f34ca5 | PASS 0/0/3 | gemini | -
rn-c937fc888fdd | 2026-12-27T10:51:56+00:00 | solid-w40-dir-guard | 0dbdd0bab7 | 66af0d5e1f | PASS 0/0/0 | gemini | -
rn-cc77b4113550 | 2026-12-27T10:57:48+00:00 | floor-refine-r8 | 0dbdd0bab7 | 4ced385ed7 | FAIL 1/4/1 | gemini | -
rn-e11ab2468672 | 2026-12-27T10:58:27+00:00 | hub-handoff-56 | 0dbdd0bab7 | df541ed00c | FAIL 0/2/0 | gemini | -
rn-4d3b79b519f6 | 2026-12-27T11:00:43+00:00 | conf-changes-view | 0dbdd0bab7 | a72c507ee8 | FAIL 0/1/0 | gemini | -
rn-0156d4392886 | 2026-12-27T11:09:32+00:00 | hub-handoff-56 | 0dbdd0bab7 | f54cf79396 | FAIL 0/1/0 | gemini | -
rn-2b531cf93e0e | 2026-12-27T11:12:39+00:00 | conf-changes-view | 0dbdd0bab7 | 90bc67c866 | FAIL 0/1/0 | gemini | -
rn-3319e9aa139b | 2026-12-27T11:26:14+00:00 | conf-changes-view | 0dbdd0bab7 | 9de653356c | FAIL 1/0/0 | gemini | -
rn-af2400b349c7 | 2026-12-27T11:29:53+00:00 | uir-header-fold-flake | 1ddcafbbd9 | a7c99a53c6 | PASS 0/0/1 | gemini | -
rn-3b908a60179d | 2026-12-27T11:38:42+00:00 | conf-changes-view | 0dbdd0bab7 | 7ef23c2819 | FAIL 1/2/0 | gemini | -
rn-9ee38db75c22 | 2026-12-27T11:49:25+00:00 | floor-refine-r8 | 0dbdd0bab7 | 69c71b6391 | FAIL 0/4/1 | gemini | -
rn-4687e21204b3 | 2026-12-27T12:14:45+00:00 | floor-refine-r8 | 0dbdd0bab7 | 9169700235 | FAIL 0/2/0 | gemini | -
rn-287e2b4d662a | 2026-12-27T12:21:46+00:00 | conf-changes-view | 0dbdd0bab7 | 3090de571e | FAIL 1/2/0 | gemini | -
rn-20c2ae0ff02c | 2026-12-27T12:25:41+00:00 | floor-refine-r8 | 0dbdd0bab7 | 7f8a4d0e5b | FAIL 0/4/2 | gemini | -
rn-fe82e0c9981e | 2026-12-27T12:27:00+00:00 | solid-w41-chromium-nss-followups | 8704f541cb | a3fa674c0d | FAIL 0/2/1 | gemini | 7/497
rn-e7631bc20ab4 | 2026-12-27T12:31:49+00:00 | solid-w41-chromium-nss-followups | 8704f541cb | 3b214dbfc8 | PASS 0/2/1 | claude+gemini | -
rn-5c50988e1970 | 2026-12-27T12:32:25+00:00 | conf-changes-view | 0dbdd0bab7 | 08d1368b62 | PASS 0/3/0 | gemini | -
rn-def438ad669b | 2026-12-27T12:35:30+00:00 | solid-w41-branch-preview-test | 8704f541cb | a951b22bfb | PASS 0/0/0 | gemini | 1/32
rn-d6e98bd22d95 | 2026-12-27T12:43:31+00:00 | conf-changes-followups | 0dbdd0bab7 | 5d5cf3e361 | PASS 0/0/1 | gemini | 13/17240
rn-d437252292d6 | 2026-12-27T13:03:43+00:00 | conf-changes-m2 | 0dbdd0bab7 | f704d36b9b | FAIL 0/3/0 | gemini | 13/17591
rn-49e16d43120d | 2026-12-27T13:15:44+00:00 | conf-changes-m2 | 0dbdd0bab7 | 28f97239aa | FAIL 0/1/0 | gemini | -
rn-d8b800ed584a | 2026-12-27T14:22:14+00:00 | conf-changes-m2 | d4343753fd | 153b08d678 | FAIL 0/1/0 | gemini | -
rn-5c0abe4e1259 | 2026-12-27T14:25:45+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-462f66868db9 | 2026-12-27T14:40:48+00:00 | conf-changes-m2 | d4343753fd | 028d68a8db | FAIL 0/2/2 | gemini | -
rn-d816dfe6738d | 2026-12-27T14:41:12+00:00 | - | - | - | PASS 0/0/1 | - | -
rn-b62a8ae069ca | 2026-12-27T14:50:21+00:00 | conf-changes-m2 | d4343753fd | 83e0cc94ba | FAIL 0/1/0 | gemini | -
rn-4f86024d4c2e | 2026-12-27T15:00:16+00:00 | conf-changes-m2 | d4343753fd | 2294496dcd | FAIL 0/1/0 | gemini | -
rn-c58f97c4cb34 | 2026-12-27T15:02:03+00:00 | - | - | - | FAIL 9/4/0 | - | -
rn-abae8cc8e5ae | 2026-12-27T15:11:44+00:00 | conf-changes-m2 | d4343753fd | e9dfe9dd22 | FAIL 0/2/0 | gemini | -
rn-bf552eff7d27 | 2026-12-27T15:16:20+00:00 | eco-t2-data | f10f6973f3 | 331b0430f6 | PASS 0/1/0 | gemini+claude | -
rn-ce98f51c38e7 | 2026-12-27T16:02:49+00:00 | solid-w42-test-compile-cache | e77944645d | b3e13f4d84 | FAIL 0/1/0 | claude | 3/13
rn-ae414b0fe93e | 2026-12-27T16:06:14+00:00 | conf-changes-m2 | 5d5cf3e361 | 2c53394d11 | FAIL 0/1/1 | gemini | -
rn-afc8af3aecf6 | 2026-12-27T16:07:22+00:00 | solid-w42-chromium-nss-m1m2 | e77944645d | 264f1672cb | FAIL 0/2/1 | gemini | 4/160
rn-1b1af9294d5c | 2026-12-27T16:14:06+00:00 | conf-changes-m2 | 5d5cf3e361 | c9f69c82db | FAIL 0/2/0 | gemini | -
rn-69585fb0d40e | 2026-12-27T16:14:42+00:00 | solid-w42-chromium-nss-m1m2 | e77944645d | 935ae8447e | PASS 0/1/1 | gemini | -
rn-6a5f7aaec61d | 2026-12-27T16:21:26+00:00 | solid-w42-ui-shell-rail-polish | e77944645d | b3b6e72b13 | PASS 0/1/1 | gemini | 5/50
rn-0b8475fb3217 | 2026-12-27T16:24:04+00:00 | conf-changes-m2 | 5d5cf3e361 | f04e9f17db | FAIL 0/2/1 | gemini | -
rn-83f7f5d7829c | 2026-12-27T16:25:45+00:00 | solid-w42-ui-decide-polish | e77944645d | acd97a0652 | PASS 0/1/2 | claude | 7/200
rn-df4c7a13377f | 2026-12-27T16:32:37+00:00 | conf-changes-m2 | 5d5cf3e361 | 930fa5a2d9 | PASS 0/1/0 | gemini | -
rn-16123c823f85 | 2026-12-27T16:32:49+00:00 | solid-w42-ui-station-palette-polish | e77944645d | f5ea6fd677 | PASS 0/0/2 | gemini | 5/55
rn-5dc705d79cf5 | 2026-12-27T16:37:42+00:00 | solid-w42-ui-decide-polish | e77944645d | 0bcc99dd24 | PASS 0/1/0 | claude | -
rn-a133deec9df3 | 2026-12-27T17:27:45+00:00 | eco-t2-data | f10f6973f3 | bf82c976e1 | PASS 0/1/1 | gemini+claude | -
rn-50014d26f911 | 2026-12-27T17:31:10+00:00 | solid-w43-test-hygiene-and-skills | f9b2afaa9a | 65acc67ac8 | PASS 0/2/2 | claude | 9/117
rn-88c0aa40c10a | 2026-12-27T17:37:18+00:00 | solid-w43-test-hygiene-and-skills | f9b2afaa9a | d942c67417 | PASS 0/0/0 | claude | -
rn-1af21622005e | 2026-12-27T17:47:39+00:00 | solid-w43-idle-sync-quiet-lows | f9b2afaa9a | 189fa5bb5e | FAIL 0/2/3 | claude | 4/100
rn-ee37854f01f6 | 2026-12-27T17:55:19+00:00 | solid-w43-idle-sync-quiet-lows | f9b2afaa9a | 0502b36d6b | FAIL 0/1/0 | claude | -
rn-a9cbac0f202b | 2026-12-27T17:58:03+00:00 | solid-w43-idle-sync-quiet-lows | f9b2afaa9a | a96b96235d | FAIL 0/1/1 | claude | -
rn-c9d316b53471 | 2026-12-27T18:01:19+00:00 | solid-w43-idle-sync-quiet-lows | f9b2afaa9a | a2410a4dd1 | PASS 0/0/1 | claude | -
rn-2f7204284e6f | 2026-12-27T18:33:39+00:00 | hub-floor-doing-review | 6c678c5d7a | 734a4239a1 | FAIL 0/2/0 | gemini | 5/304
rn-126d59c90da0 | 2026-12-27T18:55:36+00:00 | solid-w44-test-drop-guard-lows | 39d31bdadf | 07aac8291e | FAIL 0/1/1 | claude | 7/81
rn-0d8ada9fdfde | 2026-12-27T19:00:04+00:00 | solid-w44-test-drop-guard-lows | 39d31bdadf | a6fb3cc4f3 | PASS 0/0/0 | claude | -
rn-649ad15147a3 | 2026-12-27T19:03:35+00:00 | hub-floor-doing-review | 6c678c5d7a | 4eaafca6fb | PASS 0/1/0 | gemini | -
rn-0803cd3ce925 | 2026-12-27T19:06:29+00:00 | solid-w44-css-and-pin-polish | 39d31bdadf | c8bec15407 | FAIL 0/2/0 | claude | 2/17
rn-31d162faa765 | 2026-12-27T19:06:35+00:00 | solid-w44-playwright-flake-fixes | 39d31bdadf | 0f9616ea6b | PASS 0/0/0 | claude | 3/18
rn-9a5d44fba9a4 | 2026-12-27T19:16:08+00:00 | solid-w44-css-and-pin-polish | 39d31bdadf | d579692220 | PASS 0/1/1 | claude | -
rn-78d623d1e941 | 2026-12-27T19:22:20+00:00 | solid-w44-playwright-flake-fixes-r2 | 39d31bdadf | 57ae57b4a2 | FAIL 0/3/0 | claude | 3/29
rn-69ae1467e583 | 2026-12-27T19:25:06+00:00 | hub-floor-doing-review | 6c678c5d7a | 16639b2f50 | PASS 0/2/0 | gemini | -
rn-7bcfc6871c82 | 2026-12-27T19:25:29+00:00 | solid-w44-playwright-flake-fixes-r2 | 39d31bdadf | 32cd9c6c6e | PASS 0/0/1 | claude | -
rn-d70da3d33dd4 | 2026-12-27T19:33:27+00:00 | solid-w44-shell-v2-frame-polish | 39d31bdadf | a88d9c19fc | PASS 0/0/0 | claude | 3/14
rn-b95bb40fa458 | 2026-12-27T19:49:49+00:00 | floor-short-window-rest | 6c678c5d7a | 0daa210353 | FAIL 0/2/0 | gemini | 6/833
rn-584bc56b808f | 2026-12-27T20:11:07+00:00 | floor-short-window-rest | 16639b2f50 | 85201d971b | PASS 0/1/0 | gemini | -
rn-ceb781042e40 | 2026-12-27T20:12:54+00:00 | solid-w45-ui-decide-and-styles-lows | 482453e512 | 9aae041c96 | PASS 0/1/0 | claude | 8/35
rn-e43d832cfd26 | 2026-12-27T20:24:58+00:00 | solid-w45-cli-sync-lows | 482453e512 | 1ffbb9dd2a | FAIL 0/1/0 | claude | 10/158
rn-d1814fc68f89 | 2026-12-27T20:37:32+00:00 | solid-w45-cli-sync-lows | 482453e512 | af77472f85 | PASS 0/0/1 | claude | -
rn-0fd98ea72249 | 2026-12-27T21:14:01+00:00 | solid-w46-tls-and-nav-lows | 9245823f09 | bb5171d731 | FAIL 0/2/0 | claude | 5/35
rn-24ab387d7af7 | 2026-12-27T21:14:04+00:00 | solid-w46-decision-drafts-and-copy-lows | 9245823f09 | 3e5f8eeda7 | PASS 0/1/0 | claude | 7/78
rn-d9c2531c8920 | 2026-12-27T21:20:18+00:00 | solid-w46-tls-and-nav-lows | 9245823f09 | c85fbc86ee | FAIL 0/2/0 | claude | -
rn-68a102e674bb | 2026-12-27T21:25:39+00:00 | solid-w46-tls-and-nav-lows | 9245823f09 | 7ba8bf05f4 | FAIL 0/2/0 | claude | -
rn-77d7bc2412fc | 2026-12-27T21:29:17+00:00 | solid-w46-tls-and-nav-lows | 9245823f09 | 5ad5abcdb2 | PASS 0/0/0 | claude | -
rn-b70f0cd96a51 | 2026-12-27T21:33:51+00:00 | solid-w45-cli-sync-lows | 482453e512 | 9aa4bda2a0 | PASS 0/0/2 | claude | -
rn-c8b79497d0bd | 2026-12-27T21:44:04+00:00 | solid-w46-playwright-flake-fixes-r3 | 9245823f09 | 67fef8ffc5 | FAIL 1/1/0 | claude | 2/34
rn-4174876ac388 | 2026-12-27T21:45:57+00:00 | solid-w47-model-drift-and-quiet-hours-lows | 3474c6bb0f | bd3d272561 | PASS 0/0/0 | claude | 4/91
rn-3364aa80df38 | 2026-12-27T21:49:10+00:00 | solid-w46-playwright-flake-fixes-r3 | 9245823f09 | a2c3e916b2 | PASS 0/1/0 | claude | -
rn-5bfc36646540 | 2026-12-27T22:00:48+00:00 | solid-w47-idea-box-and-decide-polish | 3474c6bb0f | dc3c7dc98d | FAIL 0/2/0 | claude | 6/66
rn-26867556ff2b | 2026-12-27T22:10:22+00:00 | solid-w47-idea-box-and-decide-polish | 3474c6bb0f | 1970ee13b3 | PASS 0/3/0 | claude | -
rn-cd64fc8409b1 | 2026-12-27T22:19:24+00:00 | solid-w47-idea-box-and-decide-polish | 3474c6bb0f | 08a19b18e4 | PASS 0/1/1 | claude | -
rn-98bfe8339f6c | 2026-12-27T22:53:52+00:00 | solid-w48-test-temp-lows | 6496e6fd65 | 68d4cf88a6 | PASS 0/0/2 | claude | 3/34
rn-87e40ad20ccc | 2026-12-27T22:54:34+00:00 | solid-w48-loud-empty-build | 6496e6fd65 | 3a356dfe8d | FAIL 0/2/0 | claude | 6/308
rn-5b5d56ca157d | 2026-12-27T23:02:00+00:00 | solid-w48-loud-empty-build | 6496e6fd65 | 8e49153835 | PASS 0/2/1 | claude | -
rn-c144bd39b022 | 2026-12-27T23:33:02+00:00 | solid-w48-idea-box-decide-tests | 3474c6bb0f | ded746430b | PASS 0/1/0 | claude | 15/177
rn-d2e6bc30190d | 2026-12-28T00:17:37+00:00 | solid-w49-build-dist-and-shim-lows | e5e50eec49 | 52bb19f6b7 | PASS 0/0/1 | claude | 3/86
rn-e3ca20d1bb57 | 2026-12-28T01:12:16+00:00 | solid-w50-decide-copy-and-empty-vite-lows | ab54d28bcc | 35ab5d4a0b | PASS 0/1/2 | claude | 3/23
rn-dfef99d352a2 | 2026-12-28T01:19:25+00:00 | - | - | - | PASS 0/0/2 | - | -
rn-8b5e68c08579 | 2026-12-28T02:08:23+00:00 | solid-w52-decide-copy-edge-cases | 35c4fa1e31 | d74690a40e | PASS 0/0/1 | claude | 3/52
rn-c0f4576a8a4f | 2026-12-28T02:17:42+00:00 | solid-w52-decide-copy-edge-cases | 35c4fa1e31 | 2c2fe9803b | PASS 0/1/1 | claude | -
rn-4c6ff1f3a8c1 | 2026-12-28T02:31:25+00:00 | solid-w53-4062-remote-gui-lows | 35c4fa1e31 | 2d762135a3 | PASS 0/0/1 | claude | 3/84
rn-8278696641b2 | 2026-12-28T02:34:21+00:00 | hub-outage-timer | 35c4fa1e31 | 0f1f1d2688 | PASS 0/2/0 | claude | 6/426
rn-9503909f75f2 | 2026-12-28T02:34:27+00:00 | hub-rules-owed | 35c4fa1e31 | 105bc04ae1 | PASS 0/0/0 | claude | 4/220
rn-10064ea63c69 | 2026-12-28T06:13:31+00:00 | gbx-cp1-integ | 1f377c8647 | b9270989c7 | PASS 0/2/1 | gemini | -
rn-f92f0d2008ed | 2026-12-28T06:31:08+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-c3743248cd75 | 2026-12-28T07:05:58+00:00 | solid-w64-4051-dead-decision-open-css | 35c4fa1e31 | 586c524eaf | PASS 0/0/1 | claude | 2/35
rn-13f3a1b3188e | 2026-12-28T07:23:40+00:00 | solid-w66-4174-cockpit-grid-dead-css | 35c4fa1e31 | a5534de77d | PASS 0/0/0 | claude | 1/5
rn-29c6379eff84 | 2026-12-28T13:29:45+00:00 | - | - | - | plan - | - | -
rn-e2a3f1423aec | 2026-12-28T13:35:55+00:00 | - | - | - | plan - | - | -
rn-477eed387b09 | 2026-12-28T13:44:59+00:00 | - | - | - | plan - | - | -
rn-892b2ca2bdb4 | 2026-12-28T13:53:32+00:00 | - | - | - | plan - | - | -
rn-76521e797027 | 2026-12-28T13:53:34+00:00 | - | - | - | plan - | - | -
rn-2ef1959b334a | 2026-12-28T13:59:47+00:00 | - | - | - | plan - | - | -
rn-37a5d3ac9e6f | 2026-12-28T14:01:40+00:00 | - | - | - | plan - | - | -
rn-39d418fa8717 | 2026-12-28T14:13:28+00:00 | - | - | - | plan - | - | -
rn-b9a7fbdc565b | 2026-12-28T14:13:33+00:00 | - | - | - | plan - | - | -
rn-e611edb5d621 | 2026-12-28T14:14:01+00:00 | hub-45-docs-routing | 35c4fa1e31 | 44a6b0f3ef | PASS 0/3/0 | gemini | 1/3
rn-601f1b4f1f06 | 2026-12-28T14:22:33+00:00 | hub-45-docs-routing | 35c4fa1e31 | 229091ad6b | PASS 0/0/1 | gemini | -
rn-d43e1368c3b6 | 2026-12-28T14:22:35+00:00 | - | - | - | plan - | - | -
rn-e96fd8110063 | 2026-12-28T14:24:26+00:00 | - | - | - | plan - | - | -
rn-9a4f1d8f7647 | 2026-12-28T14:26:32+00:00 | hub-45-docs-routing | 35c4fa1e31 | 395028e9a3 | PASS 0/0/0 | gemini | -
rn-d6030c12d0f8 | 2026-12-28T14:30:53+00:00 | - | - | - | plan - | - | -
rn-c2005f600104 | 2026-12-28T14:33:47+00:00 | - | - | - | plan - | - | -
rn-ed117f636118 | 2026-12-28T14:40:08+00:00 | - | - | - | plan - | - | -
rn-8b178f823926 | 2026-12-28T14:42:09+00:00 | - | - | - | plan - | - | -
rn-89dc6c590d39 | 2026-12-28T14:55:36+00:00 | - | - | - | plan - | - | -
rn-ac925ef26295 | 2026-12-28T14:55:40+00:00 | - | - | - | plan - | - | -
rn-4e864d13a69a | 2026-12-28T15:03:42+00:00 | - | - | - | plan - | - | -
rn-7c09a2f1dd32 | 2026-12-28T15:03:45+00:00 | - | - | - | plan - | - | -
rn-92d25c90ef49 | 2026-12-28T15:18:52+00:00 | - | - | - | plan - | - | -
rn-11888f3c728c | 2026-12-28T15:37:23+00:00 | - | - | - | plan - | - | -
rn-3d58c3a320a7 | 2026-12-28T15:55:21+00:00 | - | - | - | plan - | - | -
rn-d8aa08253514 | 2026-12-28T16:04:39+00:00 | - | - | - | plan - | - | -
rn-19055fb04a01 | 2026-12-29T17:36:11+00:00 | - | - | - | plan - | - | -
rn-523488cb81c7 | 2026-12-29T17:54:52+00:00 | - | - | - | plan - | - | -
rn-236c091807ed | 2026-12-29T18:10:46+00:00 | - | - | - | plan - | - | -
rn-e46260c819a4 | 2026-12-29T18:39:37+00:00 | - | - | - | plan - | - | -
rn-f724bf4512a9 | 2026-12-29T18:57:59+00:00 | - | - | - | plan - | - | -
```

**Sonnet**

```text
run | UTC date | branch | base | tip | verdict H/M/L | writer label | size (first decisive arm review)
rn-0cd00b32ded2 | 2026-12-18T02:33:03+00:00 | - | - | - | PASS 0/0/3 | - | -
rn-9bb39c0a6f49 | 2026-12-18T07:04:32+00:00 | bug-2705-osc52 | e0d6f31073 | 79a6630e96 | PASS 0/0/2 | codex | 3/87
rn-a7ae744e5121 | 2026-12-18T10:28:30+00:00 | bug-2791-sweep-merged | fab5af3b0a | be7cdf28ed | PASS 0/0/0 | codex | 6/500
rn-eff40d2c81be | 2026-12-18T16:58:04+00:00 | - | 07a3501238 | 123026f09d | ? - | - | -
rn-3671be90f0fd | 2026-12-18T22:41:08+00:00 | desk-shell-v2-u4 | 62d276872d | bb424ee732 | PASS 0/0/1 | codex | 9/339
rn-860299b0767f | 2026-12-18T22:50:30+00:00 | desk-shell-v2-u4 | 62d276872d | 7b4d689584 | PASS 0/0/2 | codex | -
rn-640fdfa835f9 | 2026-12-19T02:28:26+00:00 | desk-shell-v2-u6 | 8bb345c849 | f0d1b71590 | PASS 0/0/2 | codex | 11/280
rn-296069e97216 | 2026-12-19T04:19:12+00:00 | desk-shell-v2-u10 | 827c2325e7 | 0542e387ae | PASS 0/0/3 | codex | 2/308
rn-3119f57b5ba1 | 2026-12-19T07:19:30+00:00 | hub39-w2-fix | a8c09d0d8a | 627db4b4f3 | PASS 0/0/0 | codex | 4/32
rn-d8e40fe7845d | 2026-12-19T22:15:15+00:00 | desk-shell-v2-snags1 | 88946aed3b | 623ec81d25 | FAIL 0/1/1 | codex | 14/219
rn-5a1a928336d2 | 2026-12-19T22:24:29+00:00 | desk-cockpit-d1 | 88946aed3b | 766d34ea6c | PASS 0/0/3 | codex | 21/1153
rn-8a7946be614f | 2026-12-19T22:24:32+00:00 | desk-cockpit-d3 | 88946aed3b | 3711d5a455 | PASS 0/1/2 | codex | 6/344
rn-fde9e0416ba6 | 2026-12-19T22:24:35+00:00 | desk-cockpit-d4 | 88946aed3b | bd548d5d9e | PASS 0/0/2 | codex | 6/470
rn-1c5f06b7b0a9 | 2026-12-19T22:35:10+00:00 | desk-cockpit-d2 | 88946aed3b | 855e940523 | PASS 0/0/3 | codex | 6/460
rn-46b3db73930b | 2026-12-19T22:35:16+00:00 | desk-shell-v2-snags2 | 88946aed3b | ed20b7e3c3 | PASS 0/0/3 | codex | 7/146
rn-4182d2b42a3d | 2026-12-19T22:41:16+00:00 | mock-mount | 88946aed3b | ccc17221ab | PASS 0/0/3 | gemini | 6/211
rn-b76fdbfce3e7 | 2026-12-19T23:04:10+00:00 | mock-mount | e5c07dc072 | bf8f88ca22 | PASS 0/0/1 | gemini | -
rn-908fff857087 | 2026-12-19T23:51:20+00:00 | neon-st-gallery | b72804c25a | ee9c4bb722 | PASS 0/1/3 | gemini | 2/746
rn-fa2adb3b86c2 | 2026-12-19T23:51:29+00:00 | neon-st-inbox | b72804c25a | 9ba19e0473 | PASS 0/2/2 | gemini | 3/1010
rn-3da47cd8b394 | 2026-12-19T23:51:43+00:00 | neon-st-squad | b72804c25a | e0d804b9a2 | PASS 0/1/2 | gemini | 3/714
rn-75ba21f8b81a | 2026-12-20T00:04:38+00:00 | neon-fix-gallery | a8e0ae7932 | 0d73e99508 | PASS 0/0/1 | gemini | 1/79
rn-b9a5297637d7 | 2026-12-20T00:04:39+00:00 | neon-fix-inbox | a8e0ae7932 | 2e5b4b3fb8 | PASS 0/1/1 | gemini | 2/117
rn-7b5f13eac410 | 2026-12-20T00:04:41+00:00 | neon-fix-squad | a8e0ae7932 | 90720e1bc3 | PASS 0/0/1 | gemini | 2/26
rn-6deb1a82093d | 2026-12-20T00:04:43+00:00 | neon-fix-playtest | a8e0ae7932 | df6e30d124 | PASS 0/0/1 | gemini | 2/72
rn-728fa383dd7a | 2026-12-20T00:21:04+00:00 | neon-fix2-sound | 1c505f5596 | 81346d8dcb | PASS 0/0/1 | gemini | 1/106
rn-93307d0780f8 | 2026-12-20T00:28:00+00:00 | neon-b-gallery | 1c505f5596 | 2a5cc93303 | PASS 0/0/3 | gemini | 2/1439
rn-2845edc34a37 | 2026-12-20T00:28:11+00:00 | neon-b-inbox | 1c505f5596 | 6345c66426 | PASS 0/1/3 | gemini | 2/68
rn-232d7a3ce296 | 2026-12-20T00:28:19+00:00 | neon-b-squad | 1c505f5596 | 743cd28715 | PASS 0/2/1 | gemini | 3/96
rn-707289bf28cd | 2026-12-20T00:28:30+00:00 | neon-b-playtest | 1c505f5596 | d572433fe7 | PASS 0/0/3 | gemini | 2/964
rn-ff8792dbd9c2 | 2026-12-20T00:28:51+00:00 | neon-b-dials | 1c505f5596 | 6436f14754 | PASS 0/0/3 | gemini | 2/48
rn-9f8507247b92 | 2026-12-20T00:31:59+00:00 | neon-c-gallery | 1c505f5596 | 7b5575266c | PASS 0/0/3 | gemini | 2/854
rn-0b20fce89c40 | 2026-12-20T00:32:55+00:00 | neon-c-dials | 1c505f5596 | bcefd0d5ed | PASS 0/1/1 | gemini | 2/795
rn-723ca1b2c7f7 | 2026-12-20T00:46:59+00:00 | neon-b-gallery | b72804c25a | 52771352f6 | PASS 0/0/3 | gemini | -
rn-c2f8781be5b0 | 2026-12-20T00:47:21+00:00 | neon-b-squad | b72804c25a | 4ac419e040 | PASS 0/1/3 | gemini | -
rn-508c17232957 | 2026-12-20T00:47:34+00:00 | neon-b-playtest | b72804c25a | 414c0a895f | PASS 0/0/3 | gemini | -
rn-2658c1425028 | 2026-12-20T00:48:08+00:00 | neon-b-dials | b72804c25a | c403e5fa31 | PASS 0/1/1 | gemini | -
rn-8d9efc7256c8 | 2026-12-20T00:48:36+00:00 | neon-b-sound | b72804c25a | ccc9c9b89b | PASS 0/0/1 | gemini | 2/1320
rn-1ca1249f412b | 2026-12-20T00:55:54+00:00 | neon-h-gallery | b72804c25a | 61242e3155 | PASS 0/0/3 | gemini | 2/866
rn-c3522396d47b | 2026-12-20T00:55:56+00:00 | neon-h-inbox | b72804c25a | 3c8cf32bf0 | PASS 0/2/2 | gemini | 3/781
rn-cbbc5c47d827 | 2026-12-20T00:56:20+00:00 | neon-h-dials | b72804c25a | 2f89a0af29 | PASS 0/0/3 | gemini | 2/606
rn-d7963f03174f | 2026-12-20T00:56:23+00:00 | neon-h-sound | b72804c25a | e708ec901a | PASS 0/0/3 | gemini | 2/887
rn-d1d4f5825fa0 | 2026-12-20T05:34:34+00:00 | desk-live-scale | a80d2e4976 | fdc5659039 | PASS 0/0/2 | codex | 8/186
rn-e34fa9bdc9cd | 2026-12-20T06:15:42+00:00 | desk-live-metrics-filter | 2480b785f9 | f64e3cc3a9 | PASS 0/0/2 | codex | 6/153
rn-e1386b34c067 | 2026-12-20T06:40:36+00:00 | desk-fix-origin-red | 073edd565e | adab69bfdf | PASS 0/0/1 | codex | 4/53
rn-196520a106a8 | 2026-12-20T06:58:35+00:00 | desk-cockpit-rstack-polish | cc98f1d04c | afd706fabb | PASS 0/0/2 | codex | 5/77
rn-cff07edba1ee | 2026-12-20T07:34:53+00:00 | desk-new-project-2884 | 0f624495ca | 0742a44d05 | PASS 0/0/1 | codex | 5/73
rn-af57e1dc4302 | 2026-12-20T07:34:56+00:00 | desk-fix-suite-3008-3012 | 0f624495ca | 37a144805d | PASS 0/0/2 | codex | 10/174
rn-cc179a71987f | 2026-12-20T08:31:59+00:00 | desk-home-error-2984 | 58a60a710f | f15caaabdd | PASS 0/0/2 | codex | 7/94
rn-11a893f446d0 | 2026-12-21T01:23:00+00:00 | desk-cockpit-rail-polish | 80049939ed | 91e35bfe31 | PASS 0/1/1 | kimi | 3/189
rn-af1336dacb06 | 2026-12-21T01:23:02+00:00 | desk-cockpit-promise-transport | 80049939ed | 9ad5a3ad8f | PASS 0/0/1 | kimi | 4/374
rn-7d24f954f9b3 | 2026-12-21T01:37:36+00:00 | desk-timeline-station | 80049939ed | 865ada1ee9 | PASS 0/1/1 | kimi | 8/1635
rn-47b064808c46 | 2026-12-21T01:37:39+00:00 | desk-station-tab-reorder | 628d737f6d | 2a1cc7a1f2 | PASS 0/1/1 | kimi | 4/585
rn-78b2bea6911e | 2026-12-21T01:40:21+00:00 | desk-cockpit-promise-transport | 80049939ed | 2bbf638efb | PASS 0/0/0 | codex+kimi | -
rn-481d30cc5e89 | 2026-12-21T01:52:01+00:00 | desk-station-tab-reorder | 628d737f6d | dc27f922f8 | PASS 0/0/1 | codex+kimi | -
rn-d6d7d6499498 | 2026-12-21T01:59:47+00:00 | desk-s134-1280-fix | fc9f57da22 | e69ff17260 | PASS 0/0/0 | codex | 16/2673
rn-3fec0522220f | 2026-12-21T02:30:28+00:00 | desk-one-chat-ui | e69ff17260 | 0bf077f5b9 | PASS 0/1/1 | gemini | 7/1494
rn-68a38002ede5 | 2026-12-21T02:30:35+00:00 | ts7b-hit-meta | e69ff17260 | a4580342fe | PASS 0/0/2 | gemini | 4/527
rn-e46383134ed9 | 2026-12-21T02:38:55+00:00 | desk-build-page-layout | e69ff17260 | bb32b98197 | PASS 0/1/1 | kimi+codex | 12/2524
rn-3ea187b35d41 | 2026-12-22T04:59:39+00:00 | bug-3257-applyid-deps | 1d6a8f97d5 | 41f8115343 | PASS 0/0/1 | claude | 2/93
rn-ef28125f9753 | 2026-12-22T06:44:55+00:00 | desk-pin-apply | 41f8115343 | 87f680024d | PASS 0/1/2 | claude | 15/96
rn-f47154f5f3b0 | 2026-12-22T06:53:56+00:00 | desk-pin-apply | 41f8115343 | 8b4b991a87 | PASS 0/0/2 | claude | -
rn-eb320f3abd2c | 2026-12-22T08:20:33+00:00 | desk-oc-f8 | bd8cc1a207 | a2e55c0991 | PASS 0/0/2 | claude | 12/314
rn-1942ffe03511 | 2026-12-22T08:22:58+00:00 | desk-oc-f10 | bd8cc1a207 | 38b7393d2e | PASS 0/1/2 | claude | 8/257
rn-45917d16f66d | 2026-12-22T08:23:30+00:00 | desk-oc-f4 | bd8cc1a207 | 9d75045ed8 | PASS 0/0/3 | claude | 11/382
rn-850835c21b7c | 2026-12-22T08:23:34+00:00 | desk-oc-f5 | bd8cc1a207 | 300c8f0a0e | PASS 0/0/2 | claude | 10/227
rn-0bf73d7927b8 | 2026-12-22T09:03:35+00:00 | desk-oc-f2f3 | 67da7799c3 | a39d892e98 | PASS 0/0/2 | claude | 12/506
rn-0d4927e5b360 | 2026-12-22T09:23:44+00:00 | desk-oc-f1 | 67da7799c3 | 09f9fa8764 | PASS 0/0/1 | claude | 11/373
rn-75b2e221c766 | 2026-12-22T09:30:17+00:00 | desk-oc-f1 | 67da7799c3 | 4a9dff8d4b | PASS 0/0/1 | claude | -
rn-ec70f574a417 | 2026-12-22T09:30:22+00:00 | desk-oc-f2f3 | 67da7799c3 | 19be016489 | PASS 0/0/1 | claude | -
rn-a8afcdf96737 | 2026-12-22T09:39:38+00:00 | desk-oc-w2-merge | 67da7799c3 | 519a88bfb7 | PASS 0/0/1 | claude | 38/1111
rn-026f858818ac | 2026-12-22T10:03:29+00:00 | desk-oc-w2-merge | b5cb0e0c3a | bfb5e9e698 | PASS 0/0/1 | claude | -
rn-f7843b147d85 | 2026-12-22T10:31:15+00:00 | desk-oc-f15 | bfb5e9e698 | 4ab93515ec | PASS 0/0/2 | claude | 7/237
rn-5116e9e7c207 | 2026-12-22T12:36:47+00:00 | desk-s1-clock | cd65d494d9 | 99f827acb8 | PASS 0/0/2 | claude | 10/277
rn-ac15baa52409 | 2026-12-22T21:47:26+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-9e65eb1f2525 | 2026-12-23T01:03:41+00:00 | desk-weird-slots | 7c5b933baf | d169f42b1b | PASS 0/0/2 | claude | 12/291
rn-16bc6b446314 | 2026-12-23T01:23:15+00:00 | desk-spotcheck-fixes | 7c5b933baf | cd8db2d53f | PASS 0/0/3 | gemini | 6/69
rn-310265ee8ecb | 2026-12-23T01:38:47+00:00 | desk-chat-stays | 7c5b933baf | cd38cfb865 | FAIL 0/1/3 | gemini | 5/538
rn-db199dd6689f | 2026-12-23T01:38:53+00:00 | desk-plain-jumps | 7c5b933baf | e377aae35a | PASS 0/2/1 | gemini | 9/106
rn-78261007f7c4 | 2026-12-23T01:58:30+00:00 | desk-chat-stays | 7c5b933baf | 61f4f51a95 | FAIL 0/1/0 | gemini | -
rn-3671d55f107f | 2026-12-23T02:00:01+00:00 | wire-l4-one-tab | 7c5b933baf | 61a45c72a2 | FAIL 0/3/2 | gemini | 9/502
rn-e420d1c0376c | 2026-12-23T02:03:18+00:00 | desk-chat-stays | 7c5b933baf | fe6bdb450a | PASS 0/0/2 | gemini | -
rn-7b1b748d266d | 2026-12-23T02:07:25+00:00 | bug-3519-chat-asks | 7c5b933baf | 92450aa7dc | PASS 0/2/1 | gemini | 4/193
rn-2e27f8e1571f | 2026-12-23T02:11:14+00:00 | desk-chat-full-tools | 7c5b933baf | 1591c3a33b | FAIL 2/1/1 | gemini | 14/1235
rn-fbccc142750b | 2026-12-23T02:29:18+00:00 | desk-chat-full-tools | 7c5b933baf | e4fde42cb8 | FAIL 0/3/1 | gemini | -
rn-9cf2ee8edee1 | 2026-12-23T02:47:27+00:00 | desk-chat-full-tools | 7c5b933baf | eba5e40f00 | PASS 0/0/2 | gemini | -
rn-f509c38b4e22 | 2026-12-23T02:59:20+00:00 | bug-3501-browser-slot-timeout | 87e7630299 | e547de54d4 | PASS 0/3/2 | gemini | 6/142
rn-2be1f582e801 | 2026-12-23T03:52:34+00:00 | batch2-fixes | ff9152520d | 07f499b3aa | PASS 0/0/2 | gemini | 8/219
rn-1ebc5952207c | 2026-12-23T13:09:49+00:00 | desk-palette-draft | 823839cd86 | bccadb7988 | PASS 0/0/2 | gemini | 2/219
rn-208df7bb356a | 2026-12-24T14:47:48+00:00 | bug-3610-back-twice | ac13f2592b | 768fe70333 | PASS 0/0/3 | gemini | 7/311
rn-6b6aab4720f8 | 2026-12-24T14:59:03+00:00 | onechat-split-ask | 34c4a273c5 | afdf1e1826 | PASS 0/0/2 | gemini | 7/672
rn-8d0e08e1e5e3 | 2026-12-24T15:04:45+00:00 | promise-reauth-stamp | ac13f2592b | 5b301c90cb | PASS 0/0/1 | gemini | 3/141
rn-023a4b8b6973 | 2026-12-24T15:51:12+00:00 | bug-3567-rail-unmount | 7be0c42b80 | f6912485c2 | PASS 0/0/2 | gemini | 7/630
rn-0b5b11474602 | 2026-12-24T15:57:26+00:00 | bug-3567-rail-unmount | 7be0c42b80 | e1abc63af6 | PASS 0/0/1 | gemini | -
rn-88b36ccc364f | 2026-12-24T16:21:50+00:00 | hub-sweep-reflog | 9a4c9e58c6 | e973247b32 | PASS 0/0/2 | gemini | 3/203
rn-fb5abe8a3be0 | 2026-12-24T16:45:05+00:00 | hub-slim-copies | 9a4c9e58c6 | 81b3949512 | PASS 0/2/3 | gemini | 2/948
rn-28231240ee11 | 2026-12-24T17:17:28+00:00 | hub-page-address | c2d54caf98 | 0b8854efa7 | PASS 0/0/2 | gemini | 15/520
rn-838dc94c8447 | 2026-12-24T17:22:02+00:00 | hub-walk-fixes-3 | 70bfc0f70d | 800762230c | PASS 0/0/2 | gemini | 26/1113
rn-8e915f729efa | 2026-12-24T17:26:54+00:00 | hub-team-save | 70bfc0f70d | 0e36a55391 | PASS 0/0/3 | gemini | 30/2082
rn-b16eb45e3401 | 2026-12-24T17:41:28+00:00 | hub-team-save | 70bfc0f70d | 55b2a7d166 | PASS 0/0/2 | gemini | -
rn-de3cb4ee1489 | 2026-12-24T18:58:14+00:00 | hub-timeline-calm | 63ba8a9b9c | 30f152233f | PASS 0/1/2 | gemini | 9/2153
rn-6f457d4cb9e2 | 2026-12-24T19:12:29+00:00 | unit-and-upgrade-guard-3654 | 60a0ad481f | 91a485204a | PASS 0/0/2 | gemini | 1/151
rn-a734b0993dcf | 2026-12-24T19:21:13+00:00 | hub-calm-followup | 30f152233f | 179acb992b | PASS 0/0/2 | gemini | 7/576
rn-04295a295f3a | 2026-12-24T19:21:22+00:00 | hub-stale-tests | 63ba8a9b9c | a07f79244c | PASS 0/0/3 | gemini | 13/115
rn-772bace8f270 | 2026-12-24T19:45:43+00:00 | hub-chat-across-handoffs | 60a0ad481f | f019fb9f2a | PASS 1/0/2 | gemini | 13/1457
rn-07e2cd3b5ed4 | 2026-12-24T19:54:38+00:00 | hub-chat-across-handoffs | 60a0ad481f | f1ea5e446a | PASS 0/1/0 | gemini | -
rn-17132d60b255 | 2026-12-24T20:03:17+00:00 | hub-chat-across-handoffs | 60a0ad481f | f4c0193bef | PASS 0/0/3 | gemini | -
rn-64b31df068e5 | 2026-12-24T20:09:04+00:00 | unit-judgments-3390 | 60a0ad481f | 7df3a886f2 | PASS 0/1/1 | gemini | 3/87
rn-e694389d83ec | 2026-12-24T20:11:49+00:00 | unit-landing-default-branch | 60a0ad481f | 1a931f68b6 | PASS 0/0/1 | gemini | 2/85
rn-501adc7599be | 2026-12-24T20:22:12+00:00 | unit-wave-residuals-3 | 03bc3cc474 | a3734990c3 | PASS 0/0/2 | gemini | 5/634
rn-434f9b926436 | 2026-12-24T20:22:15+00:00 | unit-judgments-crash | 60a0ad481f | bd52119fd9 | PASS 0/0/2 | gemini | 3/139
rn-ac971d763c48 | 2026-12-24T20:25:05+00:00 | desk-tabs-nav | 09f684c037 | af356371c8 | PASS 0/0/3 | gemini | 13/383
rn-47e9eadfe08b | 2026-12-24T20:28:17+00:00 | unit-and-phone-frame-3658 | 60a0ad481f | ebbad92955 | PASS 0/0/1 | gemini | 8/4260
rn-ce7757fb21f5 | 2026-12-24T20:28:45+00:00 | desk-phone-leftovers | 09f684c037 | ac1260dd97 | PASS 0/0/3 | gemini | 11/610
rn-af9103796dd5 | 2026-12-24T20:29:06+00:00 | hub-chat-handoff-lows | 09f684c037 | 9846d103aa | PASS 0/0/2 | gemini | 5/378
rn-a5fc249939fd | 2026-12-24T20:29:16+00:00 | hub-timeline-true-states | 09f684c037 | 8972d1aed3 | FAIL 1/2/1 | gemini | 15/1309
rn-1275f048e597 | 2026-12-24T20:33:53+00:00 | unit-and-phone-frame-3658 | 60a0ad481f | 2d25cbad83 | PASS 0/0/1 | gemini | -
rn-db57b8844a5c | 2026-12-24T20:47:17+00:00 | hub-timeline-one-row | 09f684c037 | e4fffa9d8d | FAIL 1/1/2 | gemini | 22/2668
rn-6505c1cb3c21 | 2026-12-24T20:47:18+00:00 | desk-tabs-nav | 09f684c037 | f510dda2dd | FAIL 1/1/2 | gemini | -
rn-5f45ed126b07 | 2026-12-24T20:47:32+00:00 | desk-phone-leftovers | 09f684c037 | b8888ce116 | PASS 0/0/3 | gemini | -
rn-f9d26a83d87e | 2026-12-24T21:05:57+00:00 | hub-timeline-one-row | 09f684c037 | 8977345c66 | PASS 0/0/2 | gemini | -
rn-cd5de6a85817 | 2026-12-24T21:28:51+00:00 | bug-3671-earned-trust | 748ee409b2 | 5bcac192f4 | PASS 0/0/1 | gemini | 1/12
rn-4922024d08bc | 2026-12-24T21:32:12+00:00 | desk-tabs-nav | 748ee409b2 | 7573efe1f9 | PASS 0/1/2 | gemini | -
rn-854cc8a242fb | 2026-12-24T21:43:20+00:00 | hub-chat-blank | 748ee409b2 | d322d02ba4 | PASS 0/2/2 | gemini | 7/1119
rn-163f611869dc | 2026-12-24T21:43:23+00:00 | hub-lag-stalls | 748ee409b2 | 86f42807cc | PASS 0/0/3 | gemini | 8/550
rn-01f34918e1b8 | 2026-12-24T21:57:07+00:00 | hub-lag-archived | 748ee409b2 | 3835b858ff | PASS 0/2/2 | gemini | 20/1741
rn-6be204ea7489 | 2026-12-24T21:58:15+00:00 | desk-tabs-nav | 748ee409b2 | dbb05ef57c | PASS 0/0/2 | gemini | -
rn-c389f5352700 | 2026-12-24T22:03:01+00:00 | hub-lag-stalls | 748ee409b2 | c1135660cd | PASS 0/0/0 | gemini | -
rn-f1ea50a6ae3d | 2026-12-24T22:05:09+00:00 | hub-promise-data | 748ee409b2 | bbdd6e85f3 | FAIL 0/2/2 | gemini | 5/1391
rn-1a9981905e45 | 2026-12-24T22:07:46+00:00 | hub-promise-data | 748ee409b2 | a54ab5946a | PASS 0/1/2 | gemini | -
rn-f1a858e03d1c | 2026-12-24T22:30:39+00:00 | hub-phone-gone-link | 07fac6a157 | a4d2f3bc16 | PASS 0/0/3 | gemini | 4/417
rn-d6f6fcbad11c | 2026-12-24T22:36:45+00:00 | hub-master-reds | 07fac6a157 | 786a5a9b2d | PASS 0/0/2 | gemini | 6/1888
rn-c2c208bec8cc | 2026-12-24T22:38:20+00:00 | hub-timeline-gates | 07fac6a157 | 1e39158a87 | FAIL 1/1/1 | gemini | 4/330
rn-42120f2390f0 | 2026-12-24T22:49:19+00:00 | hub-timeline-gates | 07fac6a157 | d6fa1d9e38 | PASS 0/1/2 | gemini | -
rn-62f95b5e9bc1 | 2026-12-24T22:51:14+00:00 | hub-newlook-chat | 07fac6a157 | 911f201233 | PASS 0/2/2 | gemini | 14/1178
rn-e7e9a87e3c7a | 2026-12-24T22:57:15+00:00 | hub-newlook-links | 07fac6a157 | e8a5c66d90 | FAIL 0/1/1 | gemini | 13/523
rn-8c5e9dd6c4a0 | 2026-12-24T23:09:18+00:00 | hub-newlook-links | 07fac6a157 | 3f243511bc | PASS 0/0/1 | gemini | -
rn-dfab1839c5e3 | 2026-12-24T23:35:22+00:00 | unit-and-phone-pane-ux-3664 | 5827f01135 | 3606f2b7df | PASS 0/0/2 | gemini | 4/700
rn-3e37e5da94fd | 2026-12-24T23:50:22+00:00 | unit-and-phone-pane-ux-3664 | 5827f01135 | e86304d2fa | PASS 0/1/2 | gemini | -
rn-4e40b140f099 | 2026-12-25T00:55:24+00:00 | hub-chat-gap-fill | 895928389b | b1e99df0d6 | PASS 0/1/1 | gemini | 4/616
rn-f840dfe484ea | 2026-12-25T00:55:48+00:00 | hub-timeline-stale-work | 895928389b | a24fc47f31 | PASS 0/0/2 | gemini | 2/121
rn-42efa771b870 | 2026-12-25T01:00:00+00:00 | hub-views-screen-fixes | 895928389b | c5b5191251 | PASS 0/2/2 | gemini | 3/402
rn-f4e3e0f3bafb | 2026-12-25T01:21:12+00:00 | hub-chat-gap-retry | 0b36ccc511 | af1486711f | PASS 0/0/2 | gemini | 2/295
rn-8e3ef7ee3d5a | 2026-12-25T01:21:16+00:00 | hub-views-test-gaps | 0b36ccc511 | 93ea457503 | PASS 0/1/2 | gemini | 3/774
rn-471019140632 | 2026-12-25T01:35:55+00:00 | hub-map-tab-trap | 1e6e2a1836 | 71ec964103 | PASS 0/1/2 | gemini | 2/362
rn-d8269f236454 | 2026-12-25T01:43:21+00:00 | unit-and-phone-scroll-3688 | 1e6e2a1836 | 4cb8fe1043 | PASS 0/0/2 | gemini | 4/340
rn-b5f23843afee | 2026-12-25T01:43:28+00:00 | hub-map-tab-trap | 1e6e2a1836 | 6af1432f99 | PASS 0/0/2 | gemini | -
rn-55b240a9bde2 | 2026-12-25T02:01:38+00:00 | hub-phone-gone-worker | be5ddfa839 | 3a8dd550bc | PASS 0/0/1 | gemini | 1/28
rn-a546e2768be0 | 2026-12-25T02:14:11+00:00 | unit-and-phone-scroll-3688 | 1e6e2a1836 | 78c92256e4 | PASS 0/1/2 | gemini | -
rn-400aba4352f0 | 2026-12-25T03:17:03+00:00 | unit-and-phone-card-polish-3703 | 12dae32af6 | ed44491d36 | PASS 0/0/3 | gemini | 5/1071
rn-347e992fe39d | 2026-12-25T03:54:09+00:00 | unit-and-phone-card-minors-3706 | c640d53c05 | 0037dc8ba0 | PASS 0/0/3 | gemini | 4/1210
rn-087251f9fe9c | 2026-12-25T03:57:49+00:00 | hub-map-fit | c640d53c05 | cda6516d7a | PASS 0/0/2 | gemini | 3/331
rn-d9a59f306fb4 | 2026-12-25T04:09:50+00:00 | hub-promise-live | c640d53c05 | 9831251fc6 | FAIL 0/1/0 | gemini | 15/2720
rn-68e0be004119 | 2026-12-25T04:26:17+00:00 | hub-promise-live | ef6699f48e | c4af676052 | FAIL 0/1/1 | gemini | -
rn-8009beab5a8c | 2026-12-25T04:42:42+00:00 | unit-and-card-leftovers-3709 | ef6699f48e | 0d00853604 | PASS 0/0/3 | gemini | 4/260
rn-b689f8599816 | 2026-12-25T05:47:46+00:00 | hub-master-reds-1225 | c0d27a54df | 0ae8f5e889 | PASS 0/0/3 | gemini | 16/119
rn-f75d38feace8 | 2026-12-25T05:57:13+00:00 | hub-promise-live | ef6699f48e | af555a9177 | PASS 0/1/2 | gemini | -
rn-a1078ece46ce | 2026-12-25T06:05:23+00:00 | hub-play-local | e3c611b4f1 | 61a6073400 | PASS 0/4/5 | gemini | 9/1395
rn-1809884876e4 | 2026-12-25T06:19:56+00:00 | hub-play-local | e3c611b4f1 | 5f90b9e681 | PASS 0/2/4 | gemini | -
rn-476a685d3f6d | 2026-12-25T06:28:13+00:00 | hub-play-local | e3c611b4f1 | af3082e3e6 | PASS 0/0/3 | gemini | -
rn-16029096c6bd | 2026-12-25T06:31:34+00:00 | hub-piece-wireframe-accept | b8dcad6809 | d85ba82030 | PASS 0/1/2 | gemini | 6/388
rn-b47d018a29c9 | 2026-12-25T06:33:11+00:00 | hub-piece-blueprint-open | b8dcad6809 | 88601def8a | PASS 0/0/4 | gemini | 5/739
rn-a0a049440f6f | 2026-12-25T06:36:23+00:00 | hub-piece-gallery-look | b8dcad6809 | 29d3054ba1 | FAIL 0/1/3 | gemini | 11/1083
rn-b2aebc5cb6df | 2026-12-25T06:37:37+00:00 | unit-and-phone-pane-layout-fixes | 7d01b4b9f0 | 2fa8ca8c4a | PASS 0/0/4 | gemini | 5/1019
rn-f2451d354500 | 2026-12-25T06:38:51+00:00 | narr-rp-regen-6 | 893d51d6e0 | 9c61b9dd9b | PASS 0/0/0 | gemini | -
rn-d2a75c29f48b | 2026-12-25T06:48:30+00:00 | hub-piece-wireframe-accept | b8dcad6809 | dd48f5b521 | PASS 0/0/2 | gemini | -
rn-7ddd8ac7e19e | 2026-12-25T06:48:34+00:00 | hub-piece-gallery-look | b8dcad6809 | 2d486fb302 | PASS 0/0/1 | gemini | -
rn-02d34b84effd | 2026-12-25T06:48:37+00:00 | hub-piece-plan-picture | b8dcad6809 | 805027449d | FAIL 0/1/2 | gemini | 4/1765
rn-ce0d9a7486c6 | 2026-12-25T06:59:05+00:00 | hub-piece-plan-picture | b8dcad6809 | 8b3a0a206e | PASS 0/0/1 | gemini | -
rn-ebe52bdbbe4e | 2026-12-25T07:02:47+00:00 | unit-and-phone-pane-layout-fixes | 7d01b4b9f0 | 931f78cbd6 | PASS 0/0/3 | gemini | -
rn-8d7af3c8999b | 2026-12-25T07:05:10+00:00 | unit-playtest-addon-click-point | a93448b758 | 54308383cb | PASS 0/1/3 | gemini | 7/420
rn-d20fa20960fb | 2026-12-25T07:19:59+00:00 | hub-donut-preview | a93448b758 | d7fee6b1bc | PASS 0/0/3 | gemini | 4/651
rn-24ea94c5e7e8 | 2026-12-25T07:21:37+00:00 | hub-page-freeze | a93448b758 | abf3b5481d | PASS 0/1/3 | gemini | 8/738
rn-7e81023e0cd0 | 2026-12-25T07:55:37+00:00 | hub-page-freeze | a93448b758 | f72dd51b04 | PASS 0/0/2 | gemini | -
rn-0e590d599dc9 | 2026-12-25T08:03:11+00:00 | unit-playtest-review-timeout | 7b7dfdab3e | 2a5c4c13bd | PASS 0/0/3 | gemini | 4/245
rn-dc3c0baec653 | 2026-12-25T13:25:56+00:00 | unit-and-redesign-p1-look | 277ed1319e | f6301bcabc | PASS 0/1/3 | gemini | 18/641
rn-a34071c0a607 | 2026-12-25T13:30:45+00:00 | unit-and-redesign-p4-bug-draw | 277ed1319e | 098a4b333d | PASS 0/3/3 | gemini | 5/2222
rn-9ec8c57ddf00 | 2026-12-25T13:38:37+00:00 | unit-and-redesign-p2-home-try | 277ed1319e | bc959465a7 | ? - | gemini | -
rn-a50ce29fa305 | 2026-12-25T14:04:02+00:00 | unit-and-redesign-p2-home-try | f6301bcabc | bc959465a7 | PASS 0/0/5 | gemini | 7/1649
rn-d9e8f3eba08b | 2026-12-25T14:04:23+00:00 | unit-and-redesign-p4-chat | f6301bcabc | 3f0491e6fa | PASS 0/1/0 | gemini | 10/1036
rn-c33b8608452d | 2026-12-25T14:04:30+00:00 | unit-and-redesign-p3-timeline | 277ed1319e | c06a845ea4 | PASS 0/2/2 | gemini | 4/2843
rn-217adb6bbeb8 | 2026-12-25T14:04:38+00:00 | unit-and-redesign-p4-needs-limits | 277ed1319e | c5d2e0516b | PASS 0/0/3 | gemini | 8/516
rn-43f14e9aa5c0 | 2026-12-25T14:04:46+00:00 | unit-and-redesign-p4-bug-draw | 277ed1319e | 0584f2ed74 | PASS 0/0/2 | gemini | -
rn-14263952443e | 2026-12-25T14:18:25+00:00 | unit-and-redesign-p4-chat | f6301bcabc | 08b4633f93 | PASS 0/0/3 | gemini | -
rn-947648482e99 | 2026-12-25T14:19:47+00:00 | unit-and-redesign-p2-home-try | f6301bcabc | 3223500ca4 | PASS 0/0/3 | gemini | -
rn-332f25cdac57 | 2026-12-25T14:20:20+00:00 | unit-and-redesign-p4-needs-limits | 277ed1319e | 9da97106bf | PASS 0/0/3 | gemini | -
rn-afae3a4e1e75 | 2026-12-25T14:23:29+00:00 | wik4-050 | 8ceeeac521 | a37bd4acca | PASS 0/4/4 | gemini | 25/615
rn-0576af8e41e3 | 2026-12-25T14:25:09+00:00 | unit-and-redesign-p6-fresh-apk | 8ceeeac521 | e688e4b0ca | PASS 0/1/2 | gemini | 3/140
rn-21388e485895 | 2026-12-25T14:25:44+00:00 | unit-and-redesign-p3-timeline | 277ed1319e | b031f26a06 | PASS 0/0/3 | gemini | -
rn-b59b50b23317 | 2026-12-25T14:28:36+00:00 | unit-and-play-local-private-url | 8ceeeac521 | 49ac897eb5 | PASS 0/0/2 | gemini | 9/468
rn-9b9aea2fcee1 | 2026-12-25T14:33:03+00:00 | wik4-050 | 5007cc14cb | 65ac22fb74 | PASS 0/0/4 | gemini | -
rn-9701dbeec8d6 | 2026-12-25T14:36:57+00:00 | unit-and-sdk-default-3737 | 8ceeeac521 | 96827b25b0 | PASS 0/0/2 | gemini | 8/187
rn-49b7f97c8fd7 | 2026-12-25T14:37:13+00:00 | unit-and-redesign-p1b-followup | f6301bcabc | 72e0f90b61 | PASS 0/1/2 | gemini | 25/708
rn-7862caac85f5 | 2026-12-25T14:37:25+00:00 | unit-and-redesign-p4-needs-limits | 277ed1319e | b16feeb4b2 | PASS 0/0/2 | gemini | -
rn-d03273022207 | 2026-12-25T14:40:09+00:00 | unit-and-redesign-p2-home-try | f6301bcabc | e0fa2c2ca7 | PASS 0/1/2 | gemini | -
rn-3601c710862f | 2026-12-25T14:50:03+00:00 | wik2-w31 | e070ce2186 | 5e4b96eb26 | FAIL 0/3/3 | gemini | 31/696
rn-1407518411cd | 2026-12-25T14:52:23+00:00 | wik2-w31 | e070ce2186 | 6016db690f | PASS 0/0/1 | gemini | -
rn-bd7f71ad4e92 | 2026-12-25T14:55:39+00:00 | unit-and-redesign-p1b-followup | f6301bcabc | a59420bff9 | PASS 0/0/1 | gemini | -
rn-96cf30dc5523 | 2026-12-25T15:19:14+00:00 | unit-and-redesign-p4-chat | ee51bb5226 | a82c62d93d | PASS 0/0/1 | gemini | -
rn-32f56dfdaccc | 2026-12-25T15:25:08+00:00 | rel-050-notes | 7b470f7ba6 | 565a65d0cc | PASS 0/2/3 | gemini | 1/152
rn-1bd8437aea4a | 2026-12-25T15:33:55+00:00 | unit-and-redesign-p4-chat | 7b470f7ba6 | 52df67b5c6 | PASS 0/1/3 | gemini | -
rn-9ac9ae91119c | 2026-12-25T15:36:42+00:00 | unit-and-phone-back | 7b470f7ba6 | 63b5ac87e4 | PASS 0/0/1 | gemini | 21/873
rn-368476b9b58b | 2026-12-25T15:41:53+00:00 | wik2-w32 | 7b470f7ba6 | c0a928d8fa | PASS 0/0/2 | gemini | 35/761
rn-97f70d5ee811 | 2026-12-25T15:46:48+00:00 | unit-and-redesign-p2-home-try | 7b470f7ba6 | 0a10b2b429 | PASS 0/0/3 | gemini | -
rn-2d42b4399941 | 2026-12-25T16:07:45+00:00 | unit-and-redesign-p2-home-try | 7b470f7ba6 | f1bfbfc922 | PASS 0/0/2 | gemini | -
rn-6476f406744f | 2026-12-25T16:13:54+00:00 | unit-hub-android-cert-pin | 5688a2a346 | 330017d5ee | PASS 0/0/1 | gemini | 2/12
rn-01c27a5b7d96 | 2026-12-25T16:16:36+00:00 | wik2-w33 | 5688a2a346 | eb17a12361 | PASS 0/0/2 | gemini | 35/761
rn-dbb0a330149f | 2026-12-25T16:23:55+00:00 | bug-3753-npm-ci-guard | 39041237e4 | 5a3c548f07 | PASS 0/2/3 | gemini | 13/536
rn-023977f0a93c | 2026-12-25T16:35:13+00:00 | unit-and-phone-back-followups | 3297f68057 | 7a89aec4a6 | PASS 0/0/1 | gemini | 6/359
rn-945328148875 | 2026-12-25T16:44:27+00:00 | unit-and-redesign-timeline-tab | 3297f68057 | d583b2d317 | PASS 0/0/2 | gemini | 28/7320
rn-1c49c32fe8f1 | 2026-12-25T17:05:34+00:00 | unit-and-redesign-timeline-tab | 3297f68057 | cefe7a7d69 | PASS 0/1/2 | gemini | -
rn-adf2ee8d38e8 | 2026-12-25T17:05:57+00:00 | bug-3753-npm-ci-guard | 39041237e4 | 89bffb8723 | PASS 0/0/5 | gemini | -
rn-e08eab1ab7df | 2026-12-25T17:37:32+00:00 | bug-red-master-tests | 3297f68057 | 1642e53787 | PASS 0/0/3 | gemini | 3/188
rn-ce9bc0ee31ee | 2026-12-25T17:45:53+00:00 | unit-and-redesign-timeline-tab | fe7ffc6d2d | 043c93111f | PASS 0/0/2 | gemini | -
rn-1502ae1331e6 | 2026-12-25T18:57:22+00:00 | bug-3756-runtime-node-modules | 86ff7d70db | 2cd4894911 | PASS 0/0/2 | gemini | 7/717
rn-1cdd311c602b | 2026-12-25T19:20:53+00:00 | unit-and-oldlook-no-scheduler | 86ff7d70db | 97bab7450d | PASS 0/0/2 | gemini | 1/45
rn-02fce30e2857 | 2026-12-25T19:39:00+00:00 | wik2-w33 | 4cbeb68303 | c756ba9b82 | PASS 0/0/3 | gemini | -
rn-29fbf6c74221 | 2026-12-25T20:35:19+00:00 | unit-and-test-hardening | 4cbeb68303 | a353fb897b | PASS 0/0/3 | gemini | 2/37
rn-5fc50565f551 | 2026-12-25T20:45:47+00:00 | unit-and-redesign-p5-notify-limits | 4cbeb68303 | 473e962d23 | PASS 0/0/2 | gemini | 4/522
rn-ccb3449b1d58 | 2026-12-25T20:51:38+00:00 | unit-and-redesign-p5-notify-limits | 4cbeb68303 | ec5886ad69 | PASS 0/0/2 | gemini | -
rn-dab42a47b583 | 2026-12-25T21:03:36+00:00 | unit-and-phone-back-l1-l4 | 4cbeb68303 | 326ec59fa4 | PASS 0/1/1 | gemini | 4/130
rn-ccf9e7ab09cd | 2026-12-25T21:13:19+00:00 | unit-and-phone-back-synthetic-nav | 4cbeb68303 | 0787367345 | PASS 0/0/2 | gemini | 8/249
rn-eb2837aedf03 | 2026-12-25T21:34:34+00:00 | unit-and-phone-usage-bar | 4cbeb68303 | 852e166739 | PASS 0/0/2 | gemini | 18/945
rn-944a485b38fd | 2026-12-25T21:36:34+00:00 | unit-and-phone-project-sort | 4cbeb68303 | 45434fb99c | PASS 0/0/2 | gemini | 13/1310
rn-e6be4b64c2dd | 2026-12-25T21:39:35+00:00 | unit-and-phone-project-sort | 4cbeb68303 | 3c952b9281 | PASS 0/0/1 | gemini | -
rn-b4d4b052d6e8 | 2026-12-25T22:20:41+00:00 | rel-050-lows | 4cbeb68303 | f0ef784fab | PASS 0/0/2 | gemini | 6/350
rn-f87fc241bc3d | 2026-12-25T22:22:40+00:00 | unit-and-phone-chat-msg-menu | 4cbeb68303 | 32a2e038cb | PASS 0/0/2 | gemini | 17/2261
rn-d63191dad3f2 | 2026-12-25T22:41:31+00:00 | unit-and-phone-chat-sheet-polish | 4cbeb68303 | d5830c60f6 | PASS 0/0/1 | gemini | 17/2449
rn-63ca81e424e2 | 2026-12-25T22:41:36+00:00 | unit-and-phone-folder-move | 4cbeb68303 | d70026a29e | PASS 0/0/2 | gemini | 13/1952
rn-975e09ee3f4f | 2026-12-25T22:48:08+00:00 | unit-and-phone-minors-r2 | 4cbeb68303 | 53c762520a | PASS 0/0/1 | gemini | 17/3158
rn-9833e3a80b0a | 2026-12-25T23:02:59+00:00 | unit-and-phone-undo-chat-polish | 4cbeb68303 | 927410a17c | PASS 0/0/2 | gemini | 20/3547
rn-e50c02d73089 | 2026-12-25T23:09:35+00:00 | unit-and-apk-buildtask-guard | 4cbeb68303 | f8ca8afb37 | PASS 0/0/2 | gemini | 2/92
rn-5b21f60cc4c8 | 2026-12-25T23:09:41+00:00 | unit-and-limits-stale-rows | 4cbeb68303 | 7bada3a1e8 | PASS 0/0/1 | gemini | 5/339
rn-756c3dfca5f0 | 2026-12-25T23:15:00+00:00 | unit-and-phone-composer-minors-r3 | 4cbeb68303 | 5b7c43ebc3 | PASS 0/0/1 | gemini | 22/3690
rn-f07cf1e31bd8 | 2026-12-25T23:55:40+00:00 | bug-solid-4-task-set | 4cbeb68303 | 13130d8934 | PASS 0/0/1 | gemini | 3/248
rn-912aa5b22cae | 2026-12-26T00:03:19+00:00 | unit-and-phone-seven-fixes | 4cbeb68303 | e53f83de7e | PASS 0/0/2 | gemini | 46/8011
rn-e04d27cacf99 | 2026-12-26T00:05:48+00:00 | bug-solid-3-drafts | 4cbeb68303 | 64b4373e12 | FAIL 1/1/3 | gemini | 14/979
rn-91b8f0c3f7f4 | 2026-12-26T00:25:02+00:00 | bug-solid-3-drafts | 4cbeb68303 | be3972f0ee | PASS 0/0/3 | gemini | -
rn-4194d18d2765 | 2026-12-26T00:44:46+00:00 | solid-w18-usage | a1989420c3 | 397c191e02 | PASS 0/3/2 | gemini | 5/367
rn-ffb1b72591ec | 2026-12-26T00:48:23+00:00 | solid-w19-timeline-chat | a1989420c3 | 6be599a426 | PASS 0/0/3 | gemini | 10/227
rn-3a0018f37d2a | 2026-12-26T01:03:40+00:00 | unit-and-p4-needs-limits-flake | a1989420c3 | 297e930a1a | PASS 0/0/2 | gemini | 3/51
rn-0b1acf1603e5 | 2026-12-26T01:13:40+00:00 | unit-and-phone-stack-onto-live | a1989420c3 | faaac835ee | PASS 0/0/1 | gemini | 17/1565
rn-2c78dff6a1ef | 2026-12-26T01:13:48+00:00 | solid-w19-timeline-chat | a1989420c3 | 2d3fde9301 | PASS 0/0/3 | gemini | -
rn-03a7e238eb64 | 2026-12-26T01:27:43+00:00 | solid-promise-poll | a1989420c3 | 86bcfe8a74 | PASS 0/0/2 | gemini | 3/473
rn-6821b68d2fb6 | 2026-12-26T01:27:54+00:00 | unit-and-phone-stack-onto-live | a1989420c3 | 43d4bf551e | PASS 0/0/1 | gemini | -
rn-2e52e56c7cb8 | 2026-12-26T01:45:03+00:00 | unit-and-limits-stale-amber-value | 4cbeb68303 | 29fff60099 | PASS 0/0/1 | gemini | 5/372
rn-1719721f95ee | 2026-12-26T01:45:08+00:00 | unit-and-pending-scroll-negative-test | a1989420c3 | 7fbf2ef29c | PASS 0/0/3 | gemini | 17/1813
rn-46acc2612635 | 2026-12-26T01:52:14+00:00 | hub-donut-promise-nav | a1989420c3 | b555d1b881 | PASS 0/0/3 | gemini | 5/1471
rn-b2c6b258b4bb | 2026-12-26T01:53:47+00:00 | unit-and-pending-reveal-hidden-tab | a1989420c3 | 8bfa8c4202 | PASS 0/0/2 | gemini | 17/1989
rn-1a25515758f2 | 2026-12-26T01:53:50+00:00 | hub-darkroom-sort | a1989420c3 | 714cc1c323 | FAIL 0/2/2 | gemini | 15/4415
rn-508950ccf7cc | 2026-12-26T01:59:03+00:00 | unit-and-demo-retry-browser-test | a1989420c3 | 753fe27a19 | PASS 0/0/2 | gemini | 17/2025
rn-c2a670e50ef7 | 2026-12-26T02:14:05+00:00 | sb-review-speed | 752496f27b | ab86f00af1 | PASS 0/4/3 | gemini | 6/2011
rn-52e616a90ea6 | 2026-12-26T02:46:35+00:00 | settings-projects | 752496f27b | ee536be5df | PASS 0/1/1 | gemini | 13/1476
rn-2e4211e9d065 | 2026-12-26T02:49:38+00:00 | sb-review-flow | 752496f27b | 28845b5fa5 | PASS 0/1/1 | gemini | 10/3396
rn-e806d5049130 | 2026-12-26T02:57:13+00:00 | sb-apply-to-game | 752496f27b | fe93a4ce06 | PASS 0/1/1 | gemini | 9/2273
rn-868c35ae3a0c | 2026-12-26T03:03:50+00:00 | sb-review-flow | 752496f27b | 7e16116ae8 | PASS 0/0/0 | gemini | -
rn-6610449fa41d | 2026-12-26T03:13:53+00:00 | solid-w18-followups | bc43d96f70 | 366f2e7d66 | PASS 0/0/2 | gemini | 5/412
rn-a68475f45365 | 2026-12-26T03:22:00+00:00 | solid-w19-followups | bc43d96f70 | 8ebc1fd616 | PASS 0/0/2 | gemini | 7/379
rn-4d64da83c7ca | 2026-12-26T03:30:21+00:00 | solid-u13-host-home | bc43d96f70 | 2085202e4e | PASS 0/0/2 | gemini | 12/213
rn-e7d8d8bfb7b1 | 2026-12-26T03:34:18+00:00 | bug-3760-launch-card-buttons | bc43d96f70 | c0a612e1d7 | PASS 0/0/0 | gemini | 12/2571
rn-cdd3d4f62311 | 2026-12-26T03:39:48+00:00 | bug-batch4-test-pins | bc43d96f70 | cef196256c | PASS 0/0/1 | gemini | 3/14
rn-503eed32213b | 2026-12-26T03:40:51+00:00 | hub-blueprint-open | a1989420c3 | 80a349d166 | PASS 0/0/0 | gemini | 13/2708
rn-5b3de57bbd0d | 2026-12-26T03:41:17+00:00 | sb-apply-to-game | 752496f27b | 1719f8da31 | PASS 0/0/0 | gemini | -
rn-0f1b4a44e978 | 2026-12-26T04:57:09+00:00 | dr-s2-redo-return | d58786dba4 | fa9490d708 | FAIL 0/2/1 | gemini | 27/11667
rn-f6a92828f946 | 2026-12-26T04:58:39+00:00 | sb-review-flow | 752496f27b | 47bd27edb4 | PASS 0/0/1 | gemini | -
rn-cc839f725c10 | 2026-12-26T04:58:43+00:00 | hub-try-godot | a1989420c3 | 3d90d08160 | PASS 0/0/1 | gemini | 9/3237
rn-f17243419843 | 2026-12-26T05:14:02+00:00 | sb-freshness-ref | d58786dba4 | cfa3c7c84a | PASS 0/0/1 | gemini | 10/1097
rn-a3bc202e755e | 2026-12-26T05:14:14+00:00 | dr-s2-redo-return | d58786dba4 | c85ca2d174 | FAIL 0/1/0 | gemini | -
rn-6d08467b5b0a | 2026-12-26T05:21:24+00:00 | dr-s2-redo-return | d58786dba4 | e1c9928559 | PASS 0/0/2 | gemini | -
rn-97a08b6aa0cc | 2026-12-26T05:24:31+00:00 | bug-timeline-midnight-date | f1419d3350 | f6b602cdef | PASS 0/0/0 | gemini | 1/7
rn-e937e306b241 | 2026-12-26T05:43:41+00:00 | solid-u17-dismiss-storage | f1419d3350 | b457ad4ca6 | PASS 0/0/3 | gemini | 10/284
rn-fe6fd419c9e4 | 2026-12-26T05:45:00+00:00 | dr-s3-use-ui | f1419d3350 | 43b38ec737 | PASS 0/0/4 | gemini | 33/18416
rn-30484448f13f | 2026-12-26T05:58:37+00:00 | unit-and-phone-proposal-chat | 4065f1bc5f | cdd9f140ff | PASS 0/0/0 | gemini | 4/413
rn-c208a5a80e76 | 2026-12-26T06:08:38+00:00 | sb-freshness-ref | d58786dba4 | fd4217ee35 | PASS 0/0/2 | gemini | -
rn-6971e7fe51e4 | 2026-12-26T06:19:52+00:00 | dr-s3-use-ui | bed3f21229 | f16a064cae | PASS 0/0/5 | gemini | -
rn-1964ead7dcd4 | 2026-12-26T06:44:55+00:00 | unit-and-native-push-plan | 499a169b81 | aaff24969e | plan - | gemini | -
rn-c189d3436e75 | 2026-12-26T06:49:18+00:00 | unit-and-native-push-plan | 499a169b81 | 98f5987408 | PASS 0/0/3 | gemini | 1/101
rn-8881053035a8 | 2026-12-26T07:29:22+00:00 | solid-w26-overview-nav | d3952ab0c9 | 5902c0cc09 | PASS 0/2/3 | gemini | 12/683
rn-7c83c16c3c31 | 2026-12-26T07:52:53+00:00 | solid-w26-overview-nav | d3952ab0c9 | e4a96a3874 | PASS 0/0/3 | gemini | -
rn-ef84b48b262d | 2026-12-26T08:10:29+00:00 | solid-w22-error-causes | 3a50478d1e | 5023a223c0 | PASS 0/2/3 | gemini | 7/544
rn-f088d3ec423f | 2026-12-26T08:16:03+00:00 | solid-w24-queue-reasons | 3a50478d1e | 30a2199151 | PASS 0/0/3 | gemini | 10/428
rn-06eec80f10b2 | 2026-12-26T08:37:51+00:00 | solid-w24-queue-reasons | 3a50478d1e | 16f04beb9c | PASS 0/0/3 | gemini | -
rn-058414248ce3 | 2026-12-26T08:51:38+00:00 | solid-w24-quiet-chat | f345fd4127 | fb4b9be322 | PASS 0/0/3 | gemini | 9/648
rn-2f506e48a17d | 2026-12-26T09:04:29+00:00 | hub-conference-lows | f345fd4127 | c140bb1f31 | PASS 0/0/2 | gemini | 4/312
rn-169fd0679853 | 2026-12-26T09:10:07+00:00 | solid-w24-quiet-chat | f345fd4127 | a92f7e2c66 | PASS 0/0/3 | gemini | -
rn-36c90329fe65 | 2026-12-26T09:11:33+00:00 | sb-head-phone-wrap | f345fd4127 | 5fd4bbcde1 | PASS 0/0/2 | gemini | 2/53
rn-e240aa3802d3 | 2026-12-26T09:23:41+00:00 | unit-and-push-lows | b6dd1a2bec | b27be126d1 | PASS 0/0/3 | gemini | 3/528
rn-77628e207f94 | 2026-12-26T09:24:20+00:00 | solid-w24-queue-reasons | 3a50478d1e | 2add9a8405 | PASS 0/0/0 | gemini | -
rn-df1ad0d67311 | 2026-12-26T09:27:13+00:00 | solid-w24-quiet-chat | f345fd4127 | d376d60c23 | PASS 0/1/2 | gemini | -
rn-46e8bcbce9c2 | 2026-12-26T09:31:05+00:00 | - | - | - | PASS 0/0/2 | - | -
rn-925d1efb429a | 2026-12-26T09:39:00+00:00 | hub-blueprint-residuals | f345fd4127 | 3311d97157 | PASS 0/1/1 | gemini | 5/287
rn-aa19737aef4a | 2026-12-26T09:51:10+00:00 | solid-w23-verdict-digests | 6320bce01d | 1f201f2405 | PASS 0/1/3 | gemini | 4/88
rn-eadc31447961 | 2026-12-26T09:52:26+00:00 | dr-s2-ui-residuals | 6320bce01d | 02bf0dba5c | PASS 0/0/1 | gemini | 4/230
rn-ff23d57f149e | 2026-12-26T09:57:55+00:00 | solid-w27-lint-lows | 6320bce01d | d30f1d0b27 | PASS 0/0/3 | gemini | 1/254
rn-5dd88589e3c4 | 2026-12-26T10:01:10+00:00 | solid-w26-blocked-holds | 6320bce01d | f3e648853b | PASS 0/2/3 | gemini | 13/462
rn-07366d5d92b0 | 2026-12-26T10:09:58+00:00 | hub-donut-minors | 6320bce01d | 8dd4b904e4 | PASS 0/0/2 | gemini | 5/752
rn-428045ea4f4e | 2026-12-26T10:19:24+00:00 | solid-w26-overview-lows | 6320bce01d | 6dd7c9c990 | PASS 0/1/2 | gemini | 6/293
rn-13ba41302acd | 2026-12-26T10:38:00+00:00 | sb-freshness-residuals | 6320bce01d | 9df627d93e | PASS 0/0/3 | gemini | 5/131
rn-0c32c03c522e | 2026-12-26T10:48:59+00:00 | solid-w24-wake-emitter | ef5a36fd1a | 85a9704cf4 | PASS 0/0/3 | gemini | 3/562
rn-87c2ca8610f6 | 2026-12-26T10:50:07+00:00 | solid-w26-blocked-holds | 6320bce01d | 4ef1110bbf | PASS 0/2/4 | gemini | -
rn-bb0e8450358c | 2026-12-26T10:55:00+00:00 | sb-review-flow-residuals | ef5a36fd1a | dc7e1efb2b | PASS 0/0/2 | gemini | 4/202
rn-3c95f25e3f6e | 2026-12-26T11:29:24+00:00 | solid-w26-blocked-holds | 6320bce01d | 83cdd7a704 | FAIL 0/1/2 | gemini | -
rn-89b41e4422da | 2026-12-26T11:43:37+00:00 | solid-w26-blocked-holds | 6320bce01d | 178fa807cd | PASS 0/0/3 | gemini | -
rn-6a7d03b0479d | 2026-12-26T11:53:06+00:00 | dr-s3-use-lows | b31052f0b9 | e4f5c040a8 | PASS 0/0/2 | gemini | 7/764
rn-6d228eeeec26 | 2026-12-26T12:38:26+00:00 | solid-w34-flaky-tests | b31052f0b9 | a3ff1b122c | PASS 0/1/3 | gemini | 11/79
rn-ac9047e32cf7 | 2026-12-26T12:58:59+00:00 | hub-darkroom-sort-ux | 7291227ad6 | 60128fd908 | PASS 0/0/2 | gemini | 6/337
rn-495b3d18b5c1 | 2026-12-26T15:15:59+00:00 | solid-w36-phone-lows | b31052f0b9 | 473d93d899 | PASS 0/0/3 | gemini | 18/1383
rn-72dc043d4cd1 | 2026-12-26T15:24:45+00:00 | solid-w26-holds-lows | 1568cce820 | 08d8f0c8b3 | PASS 0/0/3 | gemini | 17/666
rn-5895f186559e | 2026-12-26T15:38:30+00:00 | settings-projects-residuals | f345fd4127 | abc48ecbb4 | PASS 0/1/1 | gemini | 4/175
rn-15b883461f90 | 2026-12-26T15:47:31+00:00 | solid-w37-ui-wave3 | 1568cce820 | 9b4227ec4b | PASS 0/0/1 | gemini | 7/257
rn-75235528563b | 2026-12-26T15:53:45+00:00 | solid-w37-chat-lows | 1568cce820 | 9ca41e4d7c | PASS 0/0/2 | gemini | 10/441
rn-8e62be4a2919 | 2026-12-26T16:02:10+00:00 | solid-w37-allocator-lows | 1568cce820 | c17566dd2f | PASS 0/0/1 | gemini | 5/171
rn-c14b1881d9d3 | 2026-12-26T16:22:48+00:00 | solid-w37-cockpit-lows | ccb082f5ef | 5a2979ac1d | PASS 0/0/2 | gemini | 13/375
rn-c083247cb253 | 2026-12-26T16:32:34+00:00 | solid-w37-stations-lows | ccb082f5ef | a32b21b6fe | PASS 0/0/2 | gemini | 17/609
rn-a53f21db36f4 | 2026-12-26T16:37:58+00:00 | solid-w37-launcher-lows | ccb082f5ef | e48ba50af7 | PASS 0/0/1 | gemini | 10/212
rn-cf2c690b493b | 2026-12-26T16:39:02+00:00 | hub-floor-view | ccb082f5ef | 7be38b93c1 | PASS 0/1/2 | gemini | 12/4835
rn-acffdfcde37e | 2026-12-26T16:42:59+00:00 | solid-w37-chat-lows | 1568cce820 | 92eefd9d77 | PASS 0/0/2 | gemini | -
rn-8da92a5587f4 | 2026-12-26T16:44:04+00:00 | solid-w36-phone-lows | d486a6baf0 | 8d01683818 | PASS 0/0/1 | gemini | -
rn-a4418dc0e686 | 2026-12-26T16:48:15+00:00 | solid-w38-proxy-timeout | ccb082f5ef | bd5981821f | PASS 0/0/2 | gemini | 3/192
rn-2fba106a55a8 | 2026-12-26T17:00:12+00:00 | solid-w37-ui-wave3 | 1568cce820 | 4d0f185f34 | PASS 0/0/3 | gemini | -
rn-ca58dc1635b0 | 2026-12-26T17:01:02+00:00 | hub-floor-view | ccb082f5ef | 98590f3206 | PASS 0/3/3 | gemini | -
rn-9ef7f7a42da1 | 2026-12-26T17:07:03+00:00 | solid-w37-ui-wave3 | 1568cce820 | 06b8424eca | PASS 0/0/0 | gemini | -
rn-49d3c9f11c29 | 2026-12-26T17:17:15+00:00 | hub-floor-view | ccb082f5ef | 49d85033f6 | FAIL 0/1/0 | gemini | -
rn-f9c21cb7e083 | 2026-12-26T17:35:35+00:00 | hub-floor-view | ccb082f5ef | f60178e9d5 | PASS 0/0/2 | gemini | -
rn-bd0179e0fe1f | 2026-12-26T17:47:47+00:00 | sb-vault | a3754443bd | cdbb254fb6 | FAIL 0/3/4 | gemini | 13/3866
rn-9b9fd3c134b8 | 2026-12-26T18:03:59+00:00 | sb-vault-r2 | a3754443bd | b6f942cb3c | FAIL 0/2/3 | gemini | 13/4917
rn-c676ae3ae30e | 2026-12-26T18:14:35+00:00 | sb-vault-r2 | a3754443bd | fb2bb367f0 | PASS 0/0/3 | gemini | -
rn-bba722d3a14e | 2026-12-26T18:37:11+00:00 | bug-vault-diff-css | a3754443bd | 68fd6f30cd | PASS 0/0/0 | gemini | 13/5903
rn-3280d973505f | 2026-12-26T18:51:02+00:00 | content-checks | f0f0570c98 | 13ddc14639 | PASS 0/0/3 | gemini | 15/1021
rn-2f047a4cc4d9 | 2026-12-26T18:54:09+00:00 | bug-audit-parked-cards | f0f0570c98 | a7e4428cde | PASS 0/1/4 | gemini | 9/913
rn-b97e8551c4ea | 2026-12-26T18:54:09+00:00 | solid-w37-cockpit-lows-fix | ccb082f5ef | b0ed7665d7 | PASS 0/0/1 | gemini | 13/377
rn-3d584429df38 | 2026-12-26T18:54:16+00:00 | bug-audit-marks-symlink | f0f0570c98 | 9b30c66c21 | PASS 0/2/3 | gemini | 2/416
rn-967653c2ecf7 | 2026-12-26T19:15:21+00:00 | bug-audit-schedules | f0f0570c98 | f2ca0fc73d | FAIL 2/1/4 | gemini | 9/465
rn-8711042c3da0 | 2026-12-26T19:15:33+00:00 | bug-audit-parked-cards | f0f0570c98 | 09fcdede57 | PASS 0/0/4 | gemini | -
rn-b40734cf9d9b | 2026-12-26T19:26:44+00:00 | bug-floor-test-fixes | f60178e9d5 | c2f32c8133 | PASS 0/0/2 | gemini | 3/30
rn-899842031786 | 2026-12-26T19:26:55+00:00 | solid-w37-stations-lows-fix | a32b21b6fe | 3951d23f94 | PASS 0/0/1 | gemini | 2/18
rn-e2e54b92df6e | 2026-12-26T19:27:01+00:00 | solid-w37-launcher-lows-fix | e48ba50af7 | f0d3539fbc | PASS 0/0/1 | gemini | 4/90
rn-21e5a972960d | 2026-12-26T19:53:51+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-5894d2fba796 | 2026-12-26T20:00:42+00:00 | solid-w38-back-forward-leftovers | 028b4d6e35 | 9101dc9aef | PASS 0/0/1 | gemini | 6/239
rn-19fefa7a2479 | 2026-12-26T20:21:49+00:00 | vault-apply-fix | 74763a0b86 | aeb1586c31 | PASS 0/1/2 | gemini | 3/506
rn-77c8f35cb0d8 | 2026-12-26T20:26:59+00:00 | conf-card-followups | 74763a0b86 | 4afa607aa7 | PASS 0/0/3 | gemini | 13/998
rn-5cc1836275c0 | 2026-12-26T20:27:10+00:00 | bug-audit-false-fine | 4d31f83dab | 71124cd003 | PASS 0/1/4 | gemini | 17/597
rn-3a55f229522b | 2026-12-26T20:32:59+00:00 | content-dismiss | 74763a0b86 | dbcc34e8a2 | PASS 0/0/3 | gemini | 10/1797
rn-5e6c02a4256f | 2026-12-26T20:32:59+00:00 | bug-3890-clone-rewrites-vs | 74763a0b86 | 1d3f6b1639 | FAIL 1/2/1 | gemini | 3/926
rn-be528e2557ec | 2026-12-26T20:38:43+00:00 | bug-3890-clone-rewrites-vs | 74763a0b86 | 84b95d7ad2 | PASS 0/0/2 | gemini | -
rn-af1cac38c3cf | 2026-12-26T20:45:09+00:00 | solid-w38-part-pictures-leftovers | 74763a0b86 | f140aad116 | PASS 0/0/2 | gemini | 2/324
rn-b0ea317d3809 | 2026-12-26T20:49:18+00:00 | - | - | - | PASS 0/0/2 | - | -
rn-891bd8e2d95a | 2026-12-26T20:54:43+00:00 | solid-w38-vs-shim-guard | 74763a0b86 | 5c93b37e9e | PASS 0/0/2 | gemini | 3/366
rn-9006088fedc9 | 2026-12-26T21:46:42+00:00 | solid-w39-inbox-load-error | ff2f72bd8c | 01dc203a2c | PASS 0/0/2 | gemini | 5/380
rn-eb30be1ac596 | 2026-12-26T21:47:00+00:00 | vault-apply-3 | ff2f72bd8c | 805507ead9 | PASS 0/2/3 | gemini | 10/4105
rn-47c01887dad4 | 2026-12-26T21:51:00+00:00 | solid-w39-phone-storybook-clip | fd01eefd1d | af9e0825cc | PASS 0/0/0 | gemini | 2/66
rn-a24c56c1aa4d | 2026-12-26T21:56:31+00:00 | solid-w39-retention-owner-shell | fd01eefd1d | 18af0ff2f8 | PASS 0/0/1 | gemini | 2/63
rn-5c11cbad3612 | 2026-12-26T21:56:46+00:00 | solid-w39-vs-shim-addon | fd01eefd1d | 0cdd434a89 | PASS 0/0/2 | gemini | 3/466
rn-0b5747a41309 | 2026-12-26T22:00:35+00:00 | narr-roster-names | f10f6973f3 | f2093b6d83 | PASS 0/0/2 | gemini | -
rn-fea03fd387f1 | 2026-12-26T22:02:40+00:00 | solid-w39-non-owner-240s | fd01eefd1d | 35a2005ec0 | PASS 0/0/0 | gemini | 1/15
rn-29ddb136ed2e | 2026-12-26T22:03:44+00:00 | vault-apply-4 | fd01eefd1d | 4d7ec70914 | FAIL 1/2/3 | gemini | 8/2019
rn-838902337ecd | 2026-12-26T22:04:40+00:00 | narr-t4-text | f10f6973f3 | 6e9fd1c5eb | PASS 0/0/3 | gemini | -
rn-c0f7279f4700 | 2026-12-26T22:06:22+00:00 | narr-t4-text | f10f6973f3 | 44ab8a4452 | PASS 0/0/1 | gemini | -
rn-10a3321d2cc6 | 2026-12-26T22:09:51+00:00 | eco-t2-rows | f10f6973f3 | dc107bdcd5 | PASS 0/5/4 | gemini | -
rn-4931cf28ff3a | 2026-12-26T22:14:39+00:00 | qa-t5a-s10-spec | f10f6973f3 | 3fe02898e1 | plan - | gemini | -
rn-db8d78d41dfa | 2026-12-26T22:22:43+00:00 | solid-w39-blueprint-inspector | fd01eefd1d | b9ec07b19a | PASS 0/0/1 | gemini | 2/21
rn-49395478d5d0 | 2026-12-26T22:26:24+00:00 | solid-w39-dropped-banner | fd01eefd1d | cc7f8bb09f | PASS 0/0/2 | gemini | 3/294
rn-6d0dec3272be | 2026-12-26T22:29:08+00:00 | vault-apply-4 | fd01eefd1d | bd590205b7 | FAIL 1/1/2 | gemini | -
rn-04db98d9cc3f | 2026-12-26T22:32:19+00:00 | solid-w39-queue-ui-lows | fd01eefd1d | dcfc998cc7 | PASS 0/0/1 | gemini | 6/216
rn-31675131f664 | 2026-12-26T22:47:03+00:00 | vault-apply-4 | fd01eefd1d | cec801df98 | PASS 0/1/3 | gemini | -
rn-fa3c092b2ee5 | 2026-12-27T21:58:41+00:00 | bug-3769-android-win32 | 3474c6bb0f | 8df17f19e8 | FAIL 0/2/2 | gemini | 2/354
rn-be03207cbbae | 2026-12-27T22:03:04+00:00 | bug-3769-android-win32 | 3474c6bb0f | ed7906d5bf | PASS 0/0/3 | gemini | -
rn-b4f047965b6c | 2026-12-28T02:21:03+00:00 | bug-audit8-dialogue-kind | 35c4fa1e31 | fddb05d54b | PASS 0/0/1 | gemini | 4/45
rn-0ba2aafafd64 | 2026-12-28T02:22:44+00:00 | bug-audit10-copy-tests | 35c4fa1e31 | cc46faf861 | PASS 0/1/1 | gemini | 14/1542
rn-69801a474140 | 2026-12-28T02:30:36+00:00 | bug-audit10-copy-tests | 35c4fa1e31 | 076ceb8bd7 | PASS 0/0/2 | gemini | -
rn-108bc387fc39 | 2026-12-28T02:50:35+00:00 | solid-w54-4081-android-redact-async | 35c4fa1e31 | 713ef07cfe | PASS 0/0/2 | codex | 7/468
rn-00319d0b554e | 2026-12-28T03:06:28+00:00 | solid-w54-3800-home-mock-flake | 35c4fa1e31 | 5bf0e54777 | PASS 0/0/2 | codex | 1/57
rn-d34487030ff8 | 2026-12-28T03:19:18+00:00 | solid-w54-4074-drain-release-log | 35c4fa1e31 | 8471478d3b | PASS 0/0/0 | codex | 2/94
rn-bea4f7bf416a | 2026-12-28T03:29:57+00:00 | solid-w55-4105-ade-b11-real-import | 35c4fa1e31 | d4e16f8d06 | PASS 0/0/2 | codex | 1/20
rn-73ed5d984f25 | 2026-12-28T04:24:36+00:00 | solid-w56-4136-redaction-querycache-timing | 35c4fa1e31 | 7e05c6b10a | PASS 0/0/0 | codex | 1/25
rn-be547b378e6f | 2026-12-28T04:40:02+00:00 | raid-board-order | 1f377c8647 | b5a61a1de3 | PASS 0/0/1 | codex | -
rn-7106efe074b2 | 2026-12-28T04:49:51+00:00 | solid-w57-conf-packet-lows | 35c4fa1e31 | 2b3b729d6c | PASS 0/0/0 | codex | 2/169
rn-af2f0630c27b | 2026-12-28T04:53:16+00:00 | hub-picture-replies | 35c4fa1e31 | a3a8e296b8 | PASS 0/0/1 | codex | 2/57
rn-d450394f674d | 2026-12-28T04:55:57+00:00 | hub-rule-gate-fixture | 35c4fa1e31 | 7f064b2a1f | PASS 0/0/0 | codex | 1/5
rn-749da6964d04 | 2026-12-28T05:03:55+00:00 | solid-w58-4018-idle-kick-drain-skip | 35c4fa1e31 | 9bd4d0654c | PASS 0/0/1 | codex | 2/67
rn-4d0f1c7f3e8d | 2026-12-28T05:48:09+00:00 | solid-w59-3891-composer-queue-rescue | 35c4fa1e31 | d2196c487c | PASS 0/0/2 | codex | 3/205
rn-c06441ecc0be | 2026-12-28T06:03:43+00:00 | solid-w60-3885-home-portfolio-damaged-inbox | 35c4fa1e31 | 24793c9db8 | PASS 0/0/2 | codex | 2/42
rn-224484e3d61b | 2026-12-28T06:03:43+00:00 | solid-w60-3891-timeline-code-truth | 35c4fa1e31 | a2205a8ecc | PASS 0/0/3 | codex | 2/154
rn-d7fa2bc425cb | 2026-12-28T06:12:23+00:00 | solid-w61-4019-worktree-trash-recovery | 35c4fa1e31 | 35caa6bd0c | PASS 0/0/2 | codex | 2/226
rn-0c1e6bffe103 | 2026-12-28T06:12:43+00:00 | solid-w61-4150-owner-reply-thumb | 35c4fa1e31 | 8dddb01188 | PASS 0/0/1 | codex | 3/59
rn-53a9c401158c | 2026-12-28T06:17:41+00:00 | gbx-ending-ui | 1f377c8647 | 40aee3755f | PASS 0/0/2 | codex | -
rn-f1cd18544f92 | 2026-12-28T06:41:22+00:00 | solid-w62-3799-wake-scratch-recreate | 35c4fa1e31 | 41f8a701e9 | PASS 0/1/1 | codex | 3/157
rn-fc371493fe87 | 2026-12-28T06:43:27+00:00 | solid-w62-3891-build-freshness-noise | 35c4fa1e31 | f39112564d | PASS 0/0/0 | codex | 2/34
rn-f6e66c93fc98 | 2026-12-28T06:46:09+00:00 | solid-w62-3799-wake-scratch-recreate | 35c4fa1e31 | 4bf6481647 | PASS 0/0/0 | codex | -
rn-c4facdbe9cc8 | 2026-12-28T06:51:08+00:00 | solid-w63-4102-schema-reserved-test | 35c4fa1e31 | dfc2511075 | PASS 0/0/0 | codex | 1/1
rn-93d81750e994 | 2026-12-28T07:05:38+00:00 | solid-w64-4106-ade-batch-g-fake-timers | 35c4fa1e31 | 9a968210b8 | PASS 0/0/0 | codex | 1/41
rn-2c80be8e956f | 2026-12-28T07:15:12+00:00 | solid-w65-3968-conf-reply-head-320px | 35c4fa1e31 | ef0a10adac | PASS 0/0/1 | codex | 2/10
rn-afc0bd217732 | 2026-12-28T07:17:07+00:00 | hub-41-audit10-g7 | 35c4fa1e31 | 941256cec7 | PASS 0/0/1 | codex+gemini | 14/1613
rn-c47d62f48f44 | 2026-12-28T07:24:44+00:00 | rungodot-reltmp | 68d62050eb | d86a8e1bc2 | PASS 0/0/2 | codex | -
rn-d8a366c024a5 | 2026-12-28T07:29:53+00:00 | solid-w66-3963-storymap-collapse-groups | 35c4fa1e31 | 08154e1ee5 | PASS 0/0/2 | codex | 5/78
rn-ead665490002 | 2026-12-28T07:38:59+00:00 | solid-w67-3873-api-caller-gate-lows | 35c4fa1e31 | 999f846a1a | PASS 0/0/2 | codex | 6/84
rn-9ed65df1ef6b | 2026-12-28T07:50:58+00:00 | gbx-ending-ui-b | 1f377c8647 | 95a34653b1 | PASS 0/1/2 | codex | -
rn-c3892e91639d | 2026-12-28T08:30:46+00:00 | solid-w70-3991-lead-model-pick-lows | 35c4fa1e31 | 14ac9a4418 | PASS 0/0/1 | codex | 3/50
rn-cc37e03ff8e2 | 2026-12-28T08:36:37+00:00 | solid-w71-3836-storybook-light-pill-contrast | 35c4fa1e31 | 7aba18b0d2 | PASS 0/0/2 | codex | 2/41
rn-b5837ca8fb04 | 2026-12-28T08:37:42+00:00 | solid-w71-3855-handoff-log-plan-and-cleared | 35c4fa1e31 | 358dc44906 | PASS 0/0/0 | codex | 4/72
rn-dd054376c514 | 2026-12-28T08:39:46+00:00 | hub-42-mask-timing | 35c4fa1e31 | d9550ab8ca | PASS 0/0/1 | codex | 1/64
rn-88978f0def14 | 2026-12-28T08:39:54+00:00 | hub-42-sync-scratch | 35c4fa1e31 | 18355efe3e | PASS 0/0/1 | codex | 5/222
rn-a37c7d8d6921 | 2026-12-28T08:44:51+00:00 | solid-w72-3860-agy-dropped-reading-lows | 35c4fa1e31 | e3fb07c2e8 | PASS 0/0/1 | codex | 4/169
rn-7ec19845dac1 | 2026-12-28T08:45:15+00:00 | gbx-cp1-integ-d | 56203b8dc7 | 7e5f7ddf22 | PASS 0/0/2 | gemini+codex | -
rn-a2e3f982cbcc | 2026-12-28T08:49:33+00:00 | gbx-ending-ui-c | 1f377c8647 | b069c3b186 | PASS 0/0/2 | codex | -
rn-b3a0dec86b56 | 2026-12-28T08:54:17+00:00 | solid-w73-3884-usage-review-mem-attempt | 35c4fa1e31 | f489191308 | PASS 0/0/1 | codex | 2/63
rn-dee3822474fa | 2026-12-28T08:54:57+00:00 | solid-w73-3946-conf-context-sheet-focus | 35c4fa1e31 | 84659ac93a | PASS 0/0/1 | codex | 3/64
rn-8fd5e6de8a84 | 2026-12-28T09:04:41+00:00 | solid-w74-3717-audit-git-merges | 35c4fa1e31 | 8e54a5ee37 | PASS 0/0/2 | codex | 2/44
rn-7691b4622b8f | 2026-12-28T09:11:06+00:00 | solid-w74-3803-donut-label-clipping | 35c4fa1e31 | 6b312b399d | PASS 0/0/0 | codex | 3/88
rn-4e2a4ea2227a | 2026-12-28T09:25:26+00:00 | solid-w75-3653-conf-finalizer-timeout | 35c4fa1e31 | b7ec839a73 | PASS 0/0/2 | codex | 5/289
rn-ce2b270b0e2b | 2026-12-28T09:36:00+00:00 | solid-w76-3183-commitments-sha256 | 35c4fa1e31 | a23a9305d0 | PASS 0/0/0 | codex | 3/54
rn-064afe06c540 | 2026-12-28T10:09:50+00:00 | stinger-haul | 56203b8dc7 | 080feab11c | PASS 0/0/2 | codex | -
rn-6da86d3907ca | 2026-12-28T10:18:02+00:00 | bug-4209-pair-escape | 35c4fa1e31 | a14938a596 | PASS 0/0/1 | codex | 2/26
rn-2052c3fcf77e | 2026-12-28T10:20:25+00:00 | bug-3800-home-mock-search | 35c4fa1e31 | 03708b0775 | PASS 0/0/2 | codex | 1/60
rn-91efd2b81ca0 | 2026-12-28T10:32:44+00:00 | solid-w79-3004-staged-thinking-switch | 35c4fa1e31 | b2c276c130 | PASS 0/0/0 | codex | 5/136
rn-393b13dcd338 | 2026-12-28T10:32:59+00:00 | hub-44-home-search | 35c4fa1e31 | cd9c761825 | PASS 0/0/1 | codex | 1/85
rn-7f55cf03005a | 2026-12-28T10:43:55+00:00 | solid-w79-4101-acp-fallback-archive-pending | 35c4fa1e31 | 981a30a8a2 | PASS 0/0/0 | codex | 2/49
rn-30f1528fb1de | 2026-12-28T11:26:18+00:00 | bug-3795-revive-gaps | 35c4fa1e31 | dc0d317c8e | PASS 0/0/2 | codex | 2/83
rn-636937d869d3 | 2026-12-28T11:30:52+00:00 | rungodot-result-acct | 56203b8dc7 | 6883a1b078 | PASS 0/0/1 | codex | -
rn-31bafe928e03 | 2026-12-28T11:31:42+00:00 | hub-44-conf-recovery-tests | 35c4fa1e31 | 0e9ba6cc3e | PASS 0/0/1 | codex | 15/730
rn-938cba78342b | 2026-12-28T12:55:45+00:00 | solid-w80-4232-f9-shots-temp | 35c4fa1e31 | 8968bca3c5 | PASS 0/0/0 | codex | 1/46
rn-03e42556d64a | 2026-12-28T13:05:54+00:00 | stinger-lost-haul | 56203b8dc7 | 7e208146a0 | PASS 0/0/2 | codex | -
rn-04ff68666d4f | 2026-12-28T16:45:57+00:00 | - | - | - | plan - | - | -
rn-8b36e60b6de4 | 2026-12-28T16:57:17+00:00 | - | - | - | plan - | - | -
rn-b843a4668b2b | 2026-12-29T01:08:16+00:00 | hub-wave-snapshot-lifetime | 281dc02210 | ca81ff5432 | PASS 0/0/1 | codex+gemini | 1/97
rn-086a0050e571 | 2026-12-29T06:03:45+00:00 | hub-project-map-equivalence | 8a9e9bddb8 | d8ad707344 | PASS 0/0/0 | codex+gemini | 19/1756
```

**grok-4.7**

```text
run | UTC date | branch | base | tip | verdict H/M/L | writer label | size (first decisive arm review)
rn-1309adbfb2ec | 2026-12-18T22:17:07+00:00 | onechat-b8 | 922680c9bb | 4d26bf54f5 | PASS 0/0/0 | claude+codex | 18/343
rn-b541005811e6 | 2026-12-18T22:17:18+00:00 | onechat-b8 | 922680c9bb | 4d26bf54f5 | PASS 0/0/0 | claude+codex | -
rn-f3c730da01e4 | 2026-12-19T00:21:27+00:00 | bug-1219a-backstage | b19a5f8867 | 461dea9dd8 | FAIL 0/1/2 | claude | 2/101
rn-9962d9832207 | 2026-12-19T00:24:11+00:00 | desk-shell-v2-u4 | 7c0bf62b46 | e44df84433 | FAIL 1/0/1 | claude | 13/483
rn-4315482e280e | 2026-12-19T00:27:14+00:00 | desk-shell-v2-u4 | 7c0bf62b46 | e44df84433 | ? - | claude | -
rn-6a8f4b706712 | 2026-12-19T00:39:57+00:00 | bug-1219a-backstage | b19a5f8867 | f85a3ba739 | FAIL 0/1/2 | claude | -
rn-32abb6adf2a8 | 2026-12-19T00:56:15+00:00 | bug-1219a-backstage | b19a5f8867 | 99c810e4c2 | PASS 0/1/2 | claude | -
rn-be0239761ebc | 2026-12-19T02:23:53+00:00 | ts2-branch-preview | a715b21de3 | 63a39fff78 | PASS 0/0/1 | claude | 7/861
rn-36a518a225f5 | 2026-12-19T02:51:22+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | 8f9695dfd5 | PASS 0/0/0 | claude | 18/1646
rn-0f01bc05cfa5 | 2026-12-19T02:56:45+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | 9ad7fa67c1 | PASS 0/0/0 | claude | -
rn-a9034ef90d6a | 2026-12-19T04:14:52+00:00 | storybook-v3-b4-watch | c0fab2ee07 | bc374963de | FAIL 1/2/2 | codex+claude | 4/339
rn-75a12506cd01 | 2026-12-19T05:07:45+00:00 | bug-1219b-2860 | 827c2325e7 | e2f8cb970d | FAIL 1/0/0 | claude | 2/59
rn-b53c6dca61c5 | 2026-12-19T05:07:50+00:00 | bug-1219b-2844 | 827c2325e7 | 13882c3a2d | FAIL 1/1/1 | claude | 2/106
rn-07743d4ab9be | 2026-12-19T05:07:54+00:00 | bug-1219b-2851 | 827c2325e7 | feb2241941 | PASS 0/0/0 | claude | 2/111
rn-fe7fd9c6a30f | 2026-12-19T05:15:02+00:00 | bug-1219b-2850 | 827c2325e7 | 9fa51a26d4 | PASS 0/1/2 | claude | 5/73
rn-edbad487f841 | 2026-12-19T05:22:21+00:00 | bug-1219b-2860 | 827c2325e7 | ae7622ce47 | FAIL 1/0/0 | claude | -
rn-876b28c7a2c0 | 2026-12-19T05:22:25+00:00 | bug-1219b-2844 | 827c2325e7 | f9ed2fc04c | PASS 0/0/0 | claude | -
rn-03edd453a8ef | 2026-12-19T05:29:46+00:00 | unit-and-phone-p2 | 827c2325e7 | 20f7a46f73 | PASS 0/1/4 | claude | 2/271
rn-8e68ccc19f19 | 2026-12-19T05:30:34+00:00 | - | - | - | FAIL 1/4/2 | - | -
rn-b59c433742a3 | 2026-12-19T05:35:27+00:00 | unit-and-phone-p2 | 827c2325e7 | 17bd88136b | PASS 0/0/2 | claude | -
rn-c170d79298bc | 2026-12-19T05:36:13+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | e24cc641f2 | FAIL 1/0/0 | claude | -
rn-56c85ee24c48 | 2026-12-19T05:38:53+00:00 | bug-1219b-2860 | 827c2325e7 | a49b7f42cc | PASS 0/0/2 | claude | -
rn-f3002560a6a1 | 2026-12-19T05:42:29+00:00 | - | - | - | FAIL 0/3/3 | - | -
rn-aaa08560f101 | 2026-12-19T05:46:34+00:00 | - | - | - | FAIL 0/1/0 | - | -
rn-4ae1be7231ca | 2026-12-19T05:48:36+00:00 | wireframe-u1 | 827c2325e7 | 58e072cdfc | PASS 0/0/2 | claude | 4/1117
rn-f6cc99cbd34e | 2026-12-19T05:51:05+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | e24cc641f2 | PASS 0/1/1 | claude | -
rn-fe3ec7d89d55 | 2026-12-19T05:59:53+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | e24cc641f2 | FAIL 0/1/1 | claude | -
rn-1afddfc87512 | 2026-12-19T06:04:44+00:00 | unit-ui-chat-file-actions-v2 | d0fe60b823 | ef9fc1e298 | PASS 0/0/0 | claude | -
rn-7aa5527b26a2 | 2026-12-19T06:05:14+00:00 | unit-and-phone-p1a | 827c2325e7 | b15536d0f9 | ? - | claude | -
rn-ee1aa33d77fa | 2026-12-19T07:24:53+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-c1aad72f5b04 | 2026-12-19T07:59:17+00:00 | wireframe-u1 | 827c2325e7 | a9ade71692 | PASS 0/2/1 | claude | -
rn-aedf81f426c5 | 2026-12-19T08:02:10+00:00 | wireframe-u1 | 827c2325e7 | 59652e47c8 | FAIL 0/1/1 | claude | -
rn-c32a43da4a2d | 2026-12-19T08:04:05+00:00 | wireframe-u1 | 827c2325e7 | 117d2d91ea | PASS 0/0/0 | claude | -
rn-f539259c82cb | 2026-12-19T08:19:00+00:00 | wireframe-u1 | 827c2325e7 | 40493a08c9 | PASS 0/0/0 | claude | -
rn-dea3b6a7b76e | 2026-12-19T08:19:16+00:00 | mock-artifacts-m1 | 627db4b4f3 | e14737d870 | FAIL 1/2/3 | claude | 2/187
rn-c02c546876a6 | 2026-12-19T08:23:26+00:00 | mock-artifacts-m1 | 627db4b4f3 | 31093732af | PASS 0/0/0 | claude | -
rn-67aee94e3a9d | 2026-12-19T08:59:49+00:00 | mock-artifacts-m3 | 7ccc91dcfb | 4f7a040223 | FAIL 1/1/2 | claude | 22/5510
rn-6df99c3c81e5 | 2026-12-19T09:04:01+00:00 | mock-artifacts-m3 | 7ccc91dcfb | 21382a60fc | FAIL 0/2/1 | claude | -
rn-a4d40f5cfb49 | 2026-12-19T09:08:03+00:00 | mock-artifacts-m3 | 7ccc91dcfb | 6a14b10356 | FAIL 1/1/0 | claude | -
rn-4931f0790416 | 2026-12-19T09:11:38+00:00 | mock-artifacts-m3 | 7ccc91dcfb | 02de9e51d6 | PASS 0/0/0 | claude | -
rn-e90514d857ac | 2026-12-19T09:47:28+00:00 | mock-artifacts-b3fix | 2a3083bed3 | 5cbc635903 | PASS 0/0/1 | claude | 21/1896
rn-d37604db17e3 | 2026-12-19T11:45:36+00:00 | - | - | - | FAIL 1/0/4 | - | -
rn-627c76c2221b | 2026-12-19T11:46:13+00:00 | conf-2700-w2-i5 | 66ce412159 | 44a17107a6 | FAIL 1/4/4 | claude | 4/357
rn-b3e1f676c8fa | 2026-12-19T11:55:53+00:00 | - | - | - | PASS 0/0/2 | - | -
rn-af6d6ee5cfac | 2026-12-19T12:11:56+00:00 | mock-artifacts-m3b2 | 66ce412159 | dbcff319e7 | FAIL 1/1/2 | claude | 26/1200
rn-3d9d795d9bf2 | 2026-12-19T12:13:12+00:00 | desk-apply-a3-clean | 8df7377513 | cefc8ac83c | PASS 0/2/4 | claude+codex | 8/641
rn-3152cc106c39 | 2026-12-19T12:20:23+00:00 | mock-artifacts-m3b2 | 66ce412159 | 9cdb981923 | FAIL 1/1/2 | claude | -
rn-a34091e4b9a9 | 2026-12-19T12:30:57+00:00 | storybook-v3-b9 | 66ce412159 | 9a34a0dd60 | PASS 0/0/2 | claude | 23/1919
rn-ca4eb1d8483d | 2026-12-19T12:31:23+00:00 | storybook-v3-b9 | 66ce412159 | 9a34a0dd60 | PASS 0/1/4 | claude | -
rn-dc63b2e5f3d8 | 2026-12-19T12:37:21+00:00 | storybook-v3-b9 | 66ce412159 | a2efbba02a | PASS 0/0/2 | claude | -
rn-ce65ebd49212 | 2026-12-19T12:38:59+00:00 | - | - | - | FAIL 1/4/3 | - | -
rn-801047d80c68 | 2026-12-19T12:40:52+00:00 | storybook-v3-b10 | 66ce412159 | 02142e61a1 | PASS 0/1/4 | claude | 29/2172
rn-cd4f94a3e159 | 2026-12-19T12:44:17+00:00 | storybook-v3-b10 | 66ce412159 | 4505f771a8 | PASS 0/0/1 | claude | -
rn-200a365cbb7f | 2026-12-19T15:07:12+00:00 | - | - | - | FAIL 1/0/2 | - | -
rn-494e406ff792 | 2026-12-19T15:19:41+00:00 | mock-m3b1-minors | 3d45b5ba76 | 83ddcd688e | ? - | claude | -
rn-51b896c0405d | 2026-12-19T15:20:10+00:00 | mock-m3b1-minors | 3d45b5ba76 | 83ddcd688e | PASS 0/0/2 | claude | 8/571
rn-09fa138d1d70 | 2026-12-19T21:26:53+00:00 | pto-r1-hit | 18345cff79 | 84e62b8537 | ? - | claude | -
rn-7861c36a39b9 | 2026-12-19T21:28:52+00:00 | pto-r1-hit | 18345cff79 | 84e62b8537 | ? - | claude | -
rn-01508180ae7f | 2026-12-21T02:25:59+00:00 | - | - | - | ? - | - | -
rn-8918591754d8 | 2026-12-21T02:29:54+00:00 | desk-build-page-layout | e69ff17260 | 7373e707a0 | ? - | kimi+codex | -
rn-3ae82353f084 | 2026-12-22T12:46:48+00:00 | desk-unknown-gate | f8574e3481 | a3fb71613e | ? - | claude | -
rn-9c4f48e06f96 | 2026-12-22T12:48:18+00:00 | desk-unknown-gate | f8574e3481 | a3fb71613e | ? - | claude | -
rn-8f11251b2fbe | 2026-12-22T12:50:03+00:00 | desk-unknown-gate | f8574e3481 | a3fb71613e | FAIL 3/2/2 | claude | 33/573
rn-cd69691d97a0 | 2026-12-22T12:52:57+00:00 | bug-3372-grok-cancel-reprompt | 99f827acb8 | bb7eb3d872 | PASS 0/0/3 | claude | 3/84
rn-ea5f35400164 | 2026-12-22T13:04:36+00:00 | feature-waves-f4 | 99f827acb8 | d1272e67a2 | ? - | claude | -
rn-ddcbc84a47dc | 2026-12-22T13:06:08+00:00 | desk-unknown-gate | f8574e3481 | 62cd93a5ee | ? - | claude | -
rn-e2adeb0c82e1 | 2026-12-22T13:09:39+00:00 | feature-waves-f4 | 99f827acb8 | d1272e67a2 | PASS 0/1/4 | claude | 5/272
rn-7cc3cb810fc3 | 2026-12-22T13:16:47+00:00 | bug-3372-grok-cancel-reprompt | 99f827acb8 | 156aa49447 | PASS 0/0/1 | claude | -
rn-bab3a43b3985 | 2026-12-22T13:17:48+00:00 | desk-one-needs-you | cd65d494d9 | 967d4164fb | ? - | claude | -
rn-36b861337f8f | 2026-12-22T13:18:50+00:00 | desk-q1-quiet-rule | 99f827acb8 | 7d741428df | ? - | claude | -
rn-4e538c0ca6ac | 2026-12-22T13:19:17+00:00 | bug-3277-browser-test-load | 548d661f14 | 44e1453072 | ? - | claude | -
rn-90530fa7aaa4 | 2026-12-22T13:21:32+00:00 | desk-q1-quiet-rule | 99f827acb8 | 7d741428df | PASS 0/0/2 | claude | 2/140
rn-7d0f153f430f | 2026-12-22T13:27:51+00:00 | desk-oc-d1 | 3c62fd5e9e | e60b264e48 | FAIL 1/1/2 | claude | 3/70
rn-1879af54e8cc | 2026-12-22T13:33:36+00:00 | desk-oc-d1 | 3c62fd5e9e | c750fbcac1 | PASS 0/0/2 | claude | -
rn-c1cb87e8d37b | 2026-12-22T13:42:06+00:00 | bug-3277-browser-test-load | 548d661f14 | 44e1453072 | FAIL 1/1/0 | claude | 3/219
rn-56bd99d80b5d | 2026-12-22T13:42:07+00:00 | desk-unknown-gate | f8574e3481 | 4a470e85f2 | PASS 0/1/3 | claude | -
rn-feb4845c20d3 | 2026-12-22T13:42:12+00:00 | desk-one-needs-you | cd65d494d9 | 967d4164fb | FAIL 1/1/4 | claude | 20/648
rn-beba754b4c5f | 2026-12-22T13:45:17+00:00 | bug-3277-browser-test-load | 548d661f14 | 06f6256d47 | PASS 0/0/0 | claude | -
rn-b5cbbbc69b48 | 2026-12-22T14:04:02+00:00 | desk-one-needs-you | cd65d494d9 | d8a883942f | PASS 0/0/3 | claude | -
rn-9e309a1d4b1c | 2026-12-22T14:23:20+00:00 | desk-q1-worker-err | dab0bee971 | 9c5d0464ed | FAIL 0/1/2 | claude | 3/58
rn-c7c7821d5a24 | 2026-12-22T14:24:37+00:00 | feature-waves-f4 | dab0bee971 | 7f90337aea | PASS 0/1/3 | claude | -
rn-1c26aa0670b7 | 2026-12-22T15:54:01+00:00 | bug-3367-ui-route-setup | 08a4c4ca37 | 0e604970b9 | FAIL 1/0/2 | claude | 4/67
rn-b904f993e303 | 2026-12-22T15:57:29+00:00 | desk-one-needs-you | 7179115b03 | 514eb0af8d | PASS 0/1/3 | claude | -
rn-4a5b67a690d4 | 2026-12-22T16:02:40+00:00 | bug-3367-ui-route-setup | 08a4c4ca37 | b0cf74b514 | PASS 0/0/1 | claude | -
rn-18675dfe73d2 | 2026-12-22T16:28:08+00:00 | desk-residual-sweep | 53755c1a46 | b8473b4015 | FAIL 2/2/2 | claude | 19/143
rn-b136031b270e | 2026-12-22T16:55:28+00:00 | desk-residual-sweep | 53755c1a46 | 9a1ed12351 | PASS 0/0/2 | claude | -
rn-7925cece3f74 | 2026-12-22T17:21:59+00:00 | - | - | - | PASS 0/0/1 | - | -
rn-d35f9e6b2265 | 2026-12-22T17:37:17+00:00 | desk-residual-2 | be60ab7299 | af989c9662 | PASS 0/1/2 | claude | 9/89
rn-6528fd82b166 | 2026-12-22T17:51:50+00:00 | bug-3398-overlap-hits | 2c1f153b7b | a55b8de3d1 | PASS 0/0/1 | claude | 3/36
rn-45fd20d147de | 2026-12-22T17:54:13+00:00 | art-light-provider-g | e4e6144ae7 | 80f8559817 | PASS 0/0/1 | claude | 2/3
rn-7c986a46809a | 2026-12-22T17:59:51+00:00 | desk-residual-2 | be60ab7299 | 7ed4f07062 | PASS 0/0/0 | claude | -
rn-3e7817d46e01 | 2026-12-22T19:21:08+00:00 | desk-decide-inline | cab36ab73f | 4430cbaaff | PASS 0/0/2 | claude | 4/55
rn-0e36e7029d0c | 2026-12-22T20:31:04+00:00 | desk-oc-d1-fix | 66b92441e8 | 5098635a70 | FAIL 1/1/3 | claude | 6/73
rn-60b4294ca112 | 2026-12-22T20:38:59+00:00 | desk-oc-d1-fix | 66b92441e8 | b4e8a14294 | FAIL 1/1/2 | claude | -
rn-c9e7844e44e0 | 2026-12-24T14:22:18+00:00 | bug-3609-chat-tools-esc | 1be7fde035 | 9cf1d6850b | PASS 0/1/1 | gemini | 5/283
rn-8b0437ce914c | 2026-12-24T14:24:51+00:00 | bug-3610-back-twice | 1be7fde035 | e1c10d160b | PASS 0/0/2 | gemini | 2/201
rn-b9e5a0481f74 | 2026-12-24T14:27:23+00:00 | bug-home-status-prune | 34c4a273c5 | 99e51789c4 | PASS 0/0/1 | gemini | 2/66
rn-7a306800ddb8 | 2026-12-24T14:33:19+00:00 | bug-3610-back-twice | 34c4a273c5 | 50f2351115 | PASS 0/0/2 | gemini | -
rn-5d5b13a4e077 | 2026-12-25T17:51:55+00:00 | bug-3756-runtime-node-modules | d93532d26a | 77f09cb965 | PASS 0/2/3 | gemini | 7/414
rn-7cf289e53cca | 2026-12-25T17:52:38+00:00 | wik2-w33 | d93532d26a | 9600ddb532 | PASS 0/0/3 | gemini | 35/779
rn-9cc2802218ce | 2026-12-25T18:04:08+00:00 | bug-3756-runtime-node-modules | d93532d26a | d43924b8b1 | PASS 0/0/2 | gemini | -
rn-ed5efb67bb61 | 2026-12-25T18:21:15+00:00 | unit-and-p2-master-reds | d93532d26a | 49a83e058d | PASS 0/0/1 | gemini | 7/46
rn-29b668b9c677 | 2026-12-25T18:24:15+00:00 | rel-050-apk-remap | d93532d26a | ff74136d92 | FAIL 1/1/2 | gemini | 4/1025
rn-3ca55dfd1e61 | 2026-12-25T18:24:25+00:00 | bug-red-master-tests | 3297f68057 | 719e19189e | PASS 0/0/1 | gemini | 4/194
rn-d7cb1d3e6bd6 | 2026-12-25T18:43:35+00:00 | rel-050-apk-remap | d93532d26a | f19033efd2 | PASS 0/0/2 | gemini | -
```

**Neon**

```text
run | UTC date | branch | base | tip | verdict H/M/L | writer label | size (first decisive arm review)
rn-4da1f68b7247 | 2026-12-19T22:50:05+00:00 | storybook-v3-b12 | 88946aed3b | c0b54f095e | PASS 0/0/0 | claude | 5/713
rn-d9bf9dd29a63 | 2026-12-19T22:54:16+00:00 | scroll-budget-pin | e4a771ce74 | 4404715f62 | PASS 0/0/1 | claude | -
rn-7a7e37e77e0d | 2026-12-19T22:58:32+00:00 | wireframe-u2 | 88946aed3b | d572ce2673 | PASS 0/1/2 | claude | 9/1301
rn-0e0108b3ef19 | 2026-12-19T23:02:41+00:00 | desk-cockpit-d3b | dd389d44cc | bb1d51e0e4 | PASS 0/0/2 | codex | 6/191
rn-6bff8d740a68 | 2026-12-19T23:03:02+00:00 | desk-cockpit-d3b | dd389d44cc | bb1d51e0e4 | PASS 0/0/2 | codex | -
rn-9eb66aa15507 | 2026-12-19T23:10:02+00:00 | wireframe-reg | bf8f88ca22 | 9be2f78b1b | FAIL 1/0/2 | claude | 7/52
rn-e2c68f643af6 | 2026-12-19T23:28:09+00:00 | desk-cockpit-d8 | b72804c25a | 4066e3a7cc | PASS 0/0/2 | codex | 6/333
rn-c669d189a325 | 2026-12-19T23:28:29+00:00 | desk-cockpit-p0chat | b72804c25a | c158bf486b | PASS 0/0/1 | codex | 2/96
rn-a854f73e5691 | 2026-12-19T23:34:08+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-6b17d10bc72b | 2026-12-19T23:47:00+00:00 | desk-cockpit-d9 | b72804c25a | bf5b29fcf3 | PASS 0/0/2 | codex | 20/599
rn-78af3dc365a7 | 2026-12-19T23:50:04+00:00 | desk-cockpit-ux1 | b72804c25a | 49b9ca42ce | PASS 0/1/2 | codex | 16/256
rn-645c81bb370c | 2026-12-19T23:50:31+00:00 | wireframe-u3 | d308db33e0 | cbbf0fded4 | PASS 0/2/2 | claude | 6/189
rn-a32927fcf97b | 2026-12-19T23:50:55+00:00 | wireframe-fu | d308db33e0 | d172f09fe1 | PASS 0/0/2 | claude | 3/32
rn-ee1fb78e00d7 | 2026-12-19T23:57:47+00:00 | wireframe-u3 | d308db33e0 | d676909b50 | PASS 0/0/1 | claude | -
rn-682c92691abb | 2026-12-20T00:04:48+00:00 | wireframe-u3 | d308db33e0 | 5704643f73 | PASS 0/1/4 | claude | -
rn-514cc9abb59d | 2026-12-20T00:14:47+00:00 | wireframe-u3 | d308db33e0 | bb17659f6a | PASS 0/0/2 | claude | -
rn-e9c4ff726869 | 2026-12-20T00:28:33+00:00 | desk-col-rstack | 35ac376af8 | 23f62c6ed2 | FAIL 1/1/2 | codex | 9/231
rn-6254731a1013 | 2026-12-20T00:28:45+00:00 | desk-col-bar | 35ac376af8 | 5bcec69a4c | PASS 0/0/3 | codex | 4/267
rn-ddba07434a14 | 2026-12-20T00:28:52+00:00 | desk-col-try | 35ac376af8 | 2b689c3005 | PASS 0/0/2 | codex | 5/252
rn-e2e661a34961 | 2026-12-20T00:28:56+00:00 | desk-col-phone | 35ac376af8 | 01343ba1a3 | FAIL 0/1/1 | codex | 4/59
rn-8858ae32904c | 2026-12-20T00:47:10+00:00 | desk-pol-lanes | 4429e2e7f5 | 4b9466536f | PASS 0/0/2 | codex | 27/1519
rn-3c4519404a78 | 2026-12-20T00:52:57+00:00 | desk-pol-chat | 4429e2e7f5 | 43ea86a015 | PASS 0/2/3 | codex | 34/1751
rn-eb8ecae1f936 | 2026-12-20T00:54:10+00:00 | desk-col-rstack | 35ac376af8 | d44ebd1913 | PASS 0/0/0 | codex | -
rn-3886a2ce0923 | 2026-12-20T00:54:13+00:00 | desk-col-phone | 35ac376af8 | 659705de87 | PASS 0/0/0 | codex | -
rn-7d3c2744db6f | 2026-12-20T01:13:11+00:00 | desk-pol-rail2 | 3f34d805d9 | 59720611a0 | PASS 0/1/2 | codex | 3/264
rn-49acbedcda43 | 2026-12-20T01:13:16+00:00 | desk-pol-bar | 3f34d805d9 | ff9ac0b91d | PASS 0/1/2 | codex | 10/360
rn-51c1b468d4ae | 2026-12-20T02:11:13+00:00 | desk-chat-picker | ce2e1e7f94 | 40c76feab5 | PASS 0/0/3 | codex | 6/183
rn-151b06d2a8bf | 2026-12-20T02:15:02+00:00 | desk-send-dedupe-client | ce2e1e7f94 | 4e2e7390ca | PASS 0/1/0 | codex | 5/189
rn-f52b32cf6444 | 2026-12-20T03:27:25+00:00 | desk-cockpit-center | d678dbbdf5 | 45b6781f4e | PASS 0/0/2 | codex | 2/41
rn-c00e08cea1e5 | 2026-12-20T04:11:48+00:00 | desk-live-toast | cdc195138f | e84b60641b | PASS 0/0/1 | codex | 2/91
rn-5effaf6d52c4 | 2026-12-20T04:11:52+00:00 | desk-live-promise | cdc195138f | f004bc350a | PASS 0/2/2 | codex | 6/242
rn-de7b906c8fd4 | 2026-12-20T04:11:56+00:00 | desk-live-inspector | cdc195138f | c7b63287a4 | PASS 0/0/3 | codex | 3/123
rn-ae3cf809eb97 | 2026-12-20T04:12:04+00:00 | desk-live-try | cdc195138f | 8c808c9fdd | PASS 0/0/1 | codex | 3/199
rn-85057c55fc8d | 2026-12-20T05:33:06+00:00 | desk-live-scale | a80d2e4976 | fdc5659039 | ? - | codex | -
rn-074b80f777a7 | 2026-12-20T07:15:13+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-225899eaca13 | 2026-12-20T10:36:20+00:00 | desk-fix-red-aa95 | 0381e4784f | e6cd54eddc | PASS 0/0/1 | codex | 3/14
rn-f91869fe3be3 | 2026-12-20T11:07:28+00:00 | desk-ux-minors-0ab9 | 0ab90bf326 | ff793cf47a | PASS 0/0/1 | codex | 12/132
rn-8541b07ccc73 | 2026-12-20T11:08:22+00:00 | desk-ux-minors-0ab9 | 0ab90bf326 | ff793cf47a | PASS 0/0/0 | codex | -
rn-8276531834c9 | 2026-12-20T14:30:16+00:00 | desk-stations-top-swap | 8f92d29c36 | 91fd434f22 | PASS 0/1/1 | codex | 8/311
rn-6c640b4a4d15 | 2026-12-20T14:39:48+00:00 | desk-sticky-decisions | da550938d2 | 5066a6fd92 | PASS 0/2/2 | codex | 13/478
rn-b368d81849bd | 2026-12-20T14:40:26+00:00 | desk-sticky-decisions | da550938d2 | 5066a6fd92 | ? - | codex | -
rn-1c170b1abae1 | 2026-12-20T14:50:07+00:00 | desk-stations-top-swap | 8f92d29c36 | 4d68b572fe | PASS 0/0/0 | codex | -
rn-09e96d3e0d2b | 2026-12-20T14:50:13+00:00 | desk-sticky-decisions | da550938d2 | 3e3504a58d | FAIL 1/0/0 | codex | -
rn-189e4e6102fa | 2026-12-20T14:58:53+00:00 | desk-sticky-decisions | da550938d2 | 7ec3feba25 | PASS 0/0/0 | codex | -
rn-a9e30822f900 | 2026-12-20T15:25:06+00:00 | desk-direction-queue-tab | e4aef08557 | 50d34132cb | PASS 0/0/2 | codex | 21/406
rn-349bca246ec2 | 2026-12-20T15:49:06+00:00 | desk-ux-fix-fc87 | fc87155866 | 9e6ebde8b4 | PASS 0/1/1 | codex | 17/285
rn-1436a3c360ca | 2026-12-20T16:03:32+00:00 | desk-fix-d5-phone-approval | 411a425d39 | f98890718d | PASS 0/0/0 | codex | 1/3
rn-d9158b35c13d | 2026-12-20T16:27:42+00:00 | desk-ux-minors-9e6e | 3d751cce43 | 89a5810593 | PASS 0/0/1 | codex | 9/168
rn-27d5494c5c9d | 2026-12-20T17:47:59+00:00 | desk-promise-track-real-state | d102d5f27e | dd69429f7f | FAIL 2/2/1 | codex | 7/292
rn-141fe2011173 | 2026-12-20T17:59:56+00:00 | desk-promise-track-real-state | d102d5f27e | b8a9f2d5e8 | PASS 0/0/0 | codex | -
rn-40e14056081f | 2026-12-20T20:50:56+00:00 | desk-overlord-backstage-fold | 4c986f6284 | bc036986e6 | PASS 0/0/1 | codex | 5/137
rn-7b0d605137e6 | 2026-12-21T00:58:02+00:00 | desk-cockpit-promise-transport | 80049939ed | 538c940059 | PASS 0/0/0 | kimi | 4/231
rn-8f9a0128f324 | 2026-12-21T01:36:45+00:00 | desk-build-page-layout | 628d737f6d | fb1d64f441 | PASS 0/0/2 | kimi | 5/2272
rn-d4e1cc5eacf8 | 2026-12-21T01:42:54+00:00 | desk-build-page-layout | 628d737f6d | 40bad0fa5c | PASS 0/0/1 | kimi | -
rn-1d50834f9c20 | 2026-12-21T02:27:07+00:00 | - | - | - | PASS 0/2/3 | - | -
rn-7175362514e7 | 2026-12-23T01:14:36+00:00 | art-u7-k3 | 527a068fad | 59483b8e55 | PASS 0/2/2 | claude | 3/6
rn-7ca67b09b7e5 | 2026-12-23T01:17:27+00:00 | art-u7-k3b | 7c5b933baf | 36c6fe6d96 | PASS 0/0/0 | claude | 3/51
rn-c795b1b2e03a | 2026-12-23T01:39:22+00:00 | desk-feature-timeline | a8fd332638 | a496f4603a | FAIL 1/2/0 | claude | 17/2126
rn-767e215fa6a8 | 2026-12-23T02:42:32+00:00 | desk-feature-timeline | a8fd332638 | 1e24518e86 | PASS 0/0/1 | claude | -
rn-69eec4bffdf9 | 2026-12-23T04:02:49+00:00 | desk-promise-track-removal | 122b9b3509 | 19cddafccc | PASS 0/3/2 | claude | 41/3105
rn-de071190f280 | 2026-12-23T12:00:18+00:00 | desk-spotcheck-cockpit | f8574e3481 | bd658b0173 | FAIL 0/3/3 | claude | 30/564
rn-f9a428174d20 | 2026-12-23T20:23:10+00:00 | hub-chat-bars-hotfix | 6fa6879c53 | 4e9e15a5e6 | PASS 0/1/1 | claude | 12/519
rn-7b639049c931 | 2026-12-23T21:01:07+00:00 | hub-chat-bars-hotfix | 6fa6879c53 | b73349e03e | PASS 0/1/1 | claude | -
rn-39090a89664b | 2026-12-24T02:41:51+00:00 | - | - | - | ? - | - | -
rn-64ddaa2a509f | 2026-12-24T12:37:19+00:00 | hub-keep-going | 6efa61cd77 | 87b4f3104f | FAIL 2/3/4 | claude | 8/520
rn-915352a86634 | 2026-12-24T12:45:17+00:00 | hub-live-wireframe | 6efa61cd77 | 1086abcfed | FAIL 1/3/1 | claude | 6/193
rn-d21a95551412 | 2026-12-24T12:46:44+00:00 | hub-live-blueprint | 6efa61cd77 | fbf95627a6 | FAIL 1/2/1 | claude | 10/460
rn-0ebee581fea3 | 2026-12-24T12:47:44+00:00 | hub-live-art-pages | 6efa61cd77 | 3dd62cd8ff | PASS 0/0/3 | claude | 14/438
rn-9a5cd6cdfb36 | 2026-12-24T12:47:56+00:00 | hub-live-gallery | 6efa61cd77 | c10ed5ab33 | PASS 0/1/2 | claude | 10/681
rn-6ca6317d4a8d | 2026-12-24T12:48:26+00:00 | hub-live-home-decide | 6efa61cd77 | 5fd694b8ac | FAIL 1/1/2 | claude | 7/321
rn-d764d5022807 | 2026-12-24T13:01:23+00:00 | hub-live-conference | 6efa61cd77 | 26c1ec8338 | PASS 0/0/2 | claude | 10/386
rn-864b2b8e38b4 | 2026-12-24T13:01:28+00:00 | hub-try-list-guards | 6efa61cd77 | f9e2c95d5d | PASS 0/1/1 | claude | 6/128
rn-d3337d1beefb | 2026-12-24T13:01:49+00:00 | hub-keep-going | 6efa61cd77 | f9266fa7ce | PASS 0/2/3 | claude | -
rn-1da67b113840 | 2026-12-24T13:06:13+00:00 | hub-live-wireframe | 6efa61cd77 | 7842c4d10b | PASS 0/0/0 | claude | -
rn-4ecbd3f0c193 | 2026-12-24T13:06:18+00:00 | hub-live-blueprint | 6efa61cd77 | 3ae3450949 | FAIL 1/0/1 | claude | -
rn-8b30eb4b1759 | 2026-12-24T13:06:21+00:00 | hub-live-home-decide | 6efa61cd77 | 71ac727412 | PASS 0/0/1 | claude | -
rn-1316210fc959 | 2026-12-24T13:11:44+00:00 | hub-live-frame | 6efa61cd77 | 8b6118179d | FAIL 2/1/0 | claude | 15/437
rn-3bcaffc55abf | 2026-12-24T14:26:13+00:00 | hub-final-walk | ac8b1976b8 | 3adb531d49 | PASS 0/1/1 | claude | 10/375
rn-d5a1445f4f5a | 2026-12-24T14:26:16+00:00 | hub-final-words | ef3fff460d | 4a773f5f0b | PASS 0/0/1 | claude | 12/134
rn-048d6a66b800 | 2026-12-24T14:33:27+00:00 | hub-decide-skips | ac8b1976b8 | bcd5951cc4 | PASS 0/0/1 | claude | 4/667
rn-94ef4f2c3b44 | 2026-12-24T14:34:37+00:00 | hub-final-walk-try | ac8b1976b8 | 8107d97268 | PASS 0/0/2 | claude | 12/174
rn-d820bda5ff33 | 2026-12-24T15:07:07+00:00 | hub-hold-fix | 03fb135f28 | cb71db441e | PASS 0/0/0 | claude | 6/152
rn-97003eb12d72 | 2026-12-24T15:28:40+00:00 | hub-unstick-asks | 7be0c42b80 | f2c74ea66c | PASS 0/0/1 | claude | 9/565
rn-f8d7474ff245 | 2026-12-24T15:46:53+00:00 | hub-timeline-redux | c94fe45fbf | 5c0b1a9c65 | PASS 0/3/3 | claude | 21/4496
rn-1b427cdeb75c | 2026-12-24T16:10:17+00:00 | hub-timeline-redux | 5c0b1a9c65 | 7a124d70b5 | FAIL 1/0/0 | claude | -
rn-401565afd6fc | 2026-12-24T16:20:44+00:00 | hub-mixed-live | 5c0b1a9c65 | f6101d4111 | FAIL 2/0/1 | claude | 12/427
rn-be898166216c | 2026-12-24T16:30:07+00:00 | hub-timeline-ready | 5c0b1a9c65 | 214abe48d4 | PASS 0/0/1 | claude | 12/373
rn-21b27eeab286 | 2026-12-24T16:51:53+00:00 | hub-walk-fixes-2 | 72a7dd8857 | 70bfc0f70d | PASS 0/2/2 | claude | 21/493
rn-7013b7cf0726 | 2026-12-24T20:02:03+00:00 | - | - | - | PASS 0/1/2 | - | -
rn-e5b3c720ae2d | 2026-12-26T04:19:23+00:00 | unit-and-phone-proposal-chat | 4065f1bc5f | 84b35ebc88 | FAIL 1/1/1 | gemini | 3/375
rn-7a35264f8a9a | 2026-12-26T04:19:30+00:00 | unit-and-phone-back-r3 | 4065f1bc5f | c973f19025 | FAIL 2/0/1 | gemini | 4/280
rn-1aa83d21d653 | 2026-12-26T04:19:33+00:00 | unit-and-phone-approval-copy | 4065f1bc5f | 42025722dd | PASS 0/0/0 | gemini | 7/189
rn-600b27e869cb | 2026-12-26T04:35:33+00:00 | bug-solid-5-playtest-role | 4065f1bc5f | a9833837cb | PASS 0/0/2 | gemini | 9/229
rn-f20fd102e737 | 2026-12-26T04:39:14+00:00 | unit-and-phone-proposal-chat | 4065f1bc5f | ca653054bd | PASS 0/0/0 | gemini | -
rn-f19953ac0a86 | 2026-12-26T04:39:19+00:00 | unit-and-phone-back-r3 | 4065f1bc5f | 892a602f34 | PASS 0/0/1 | gemini | -
rn-fce7d93c88fc | 2026-12-26T04:40:18+00:00 | unit-and-phone-undo-msg-wrap | 4065f1bc5f | 5fb1d83ba5 | PASS 0/0/1 | gemini | 8/315
rn-60334cc54c4f | 2026-12-26T05:56:02+00:00 | solid-w26-liveness-truth | f1419d3350 | bbd9f9b2bc | FAIL 1/1/1 | gemini+claude+codex+kimi | 13/254
rn-ebd18d20a316 | 2026-12-26T05:57:21+00:00 | solid-w25-phone-polish | f1419d3350 | d99a0881f2 | PASS 0/0/2 | gemini+claude+codex+kimi | 9/432
rn-cf7f8fcc3918 | 2026-12-26T09:39:06+00:00 | settings-projects-residuals | f345fd4127 | abc48ecbb4 | PASS 0/0/1 | gemini | 4/175
rn-0dd00041306c | 2026-12-26T13:36:31+00:00 | solid-w24-decide-counts | d75c8fe12a | bd660430c0 | PASS 0/0/0 | gemini | 2/16
rn-f8ff7d9c851b | 2026-12-26T13:36:48+00:00 | solid-w24-chat-card | 460ac0c794 | 99e1cf1ecc | PASS 0/0/0 | gemini | 3/6
rn-f1aaf287e683 | 2026-12-26T13:36:54+00:00 | solid-w26-blocked-holds | 6320bce01d | 3b3a9a75bb | PASS 0/0/1 | gemini | 20/1356
rn-7d7d18568bd4 | 2026-12-26T20:27:38+00:00 | lead-rules-trim | dd611302b1 | 955a4f2617 | PASS 0/0/2 | claude | -
rn-74a6a5174162 | 2026-12-26T22:04:20+00:00 | - | - | - | PASS 0/4/2 | - | -
rn-34277b5e70be | 2026-12-26T22:11:17+00:00 | - | - | - | PASS 0/1/1 | - | -
rn-2edab48a4fd5 | 2026-12-26T22:13:53+00:00 | sim-tryout-spec | f10f6973f3 | 39573b119f | plan - | claude | -
rn-2607b2afbdfa | 2026-12-26T22:17:03+00:00 | - | - | - | PASS 0/2/2 | - | -
rn-3b8ae18775c0 | 2026-12-26T22:18:29+00:00 | sim-tryout-spec | f10f6973f3 | ce4a74c119 | plan - | claude | -
rn-021c6e40e234 | 2026-12-26T22:23:07+00:00 | - | - | - | plan - | - | -
rn-af40955cc86e | 2026-12-26T22:39:08+00:00 | sim-tryout-spec-r14 | f10f6973f3 | 48a8663974 | plan - | claude | -
rn-c7cde18404c2 | 2026-12-26T22:54:51+00:00 | - | - | - | plan - | - | -
rn-6778dff7d1d8 | 2026-12-27T00:01:37+00:00 | sim-tryout-spec-r15 | f10f6973f3 | 0389b9e555 | plan - | claude | -
rn-a0686a3fe138 | 2026-12-27T00:09:34+00:00 | sim-tryout-spec-r15 | f10f6973f3 | 3a17dc6080 | plan - | claude | -
rn-2b0c16630b55 | 2026-12-27T16:09:21+00:00 | solid-w42-test-bundle | e77944645d | 7fea18f341 | PASS 0/0/2 | claude | 6/86
rn-2744a8bdb191 | 2026-12-27T18:43:30+00:00 | solid-w44-ui-polish-r2 | 39d31bdadf | 0909d321b3 | PASS 0/0/1 | claude | 7/194
rn-61a8cd6b37e8 | 2026-12-28T06:30:34+00:00 | phc1-art-packet-lows | 1f377c8647 | fac448dd82 | PASS 0/0/0 | codex+claude | -
rn-d51eb2683441 | 2026-12-28T07:59:55+00:00 | hub-42-stale-hermetic | 35c4fa1e31 | 8e51850b71 | PASS 0/0/0 | claude+codex | 2/35
rn-2b2131b3f1dc | 2026-12-28T09:46:02+00:00 | solid-w76-4033-phone-waiver-wrap | 35c4fa1e31 | e6b1f4ca38 | PASS 0/0/0 | codex | 2/59
rn-d37cbdbaca52 | 2026-12-28T10:02:41+00:00 | solid-w78-3100-install-shim-dst-symlink | 35c4fa1e31 | 5656424802 | PASS 0/0/0 | codex | 2/179
rn-9fc27bef150b | 2026-12-28T10:03:00+00:00 | hub-43-routing-3991 | 35c4fa1e31 | 917c525698 | PASS 0/0/1 | codex | 3/50
rn-2af3b5c18562 | 2026-12-28T10:06:13+00:00 | solid-w78-3032-role-spawn-badge-m1 | 35c4fa1e31 | 9a254aa946 | PASS 0/0/1 | codex | 2/81
rn-513cc7f14aa2 | 2026-12-28T12:47:40+00:00 | uir-sublevels-corridor-art | 56203b8dc7 | 3dc19f3087 | PASS 0/0/0 | codex | -
rn-8970fb918648 | 2026-12-28T14:56:12+00:00 | wipe-clear-pops | 56203b8dc7 | 3ab40fc815 | PASS 0/3/2 | codex+claude | -
rn-70e63640e610 | 2026-12-28T16:00:59+00:00 | wipe-clear-pops | 56203b8dc7 | 3aeb88516a | PASS 0/0/1 | codex+claude | -
rn-753501cea625 | 2026-12-28T22:07:17+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-ba087074edbc | 2026-12-28T22:09:03+00:00 | narr-rp-regen-7 | 6ddb78c549 | c51ca2dfd7 | PASS 0/0/0 | codex | -
rn-8df316462539 | 2026-12-28T23:02:35+00:00 | sim-gbx-followup | 6ddb78c549 | 739a6b6844 | PASS 0/0/0 | codex | -
rn-3a327bf0c29d | 2026-12-29T00:01:18+00:00 | floor-card-context | 35c4fa1e31 | 84068ef940 | PASS 0/0/0 | codex | 5/409
rn-43e2bd80e747 | 2026-12-29T02:00:43+00:00 | try-card-context | 35c4fa1e31 | 129caa19e3 | PASS 0/0/2 | codex | 17/614
rn-9702cf6323f5 | 2026-12-29T02:04:37+00:00 | floor-card-context | 35c4fa1e31 | 7288d7a110 | PASS 0/0/1 | codex | -
rn-8042ed3ab99f | 2026-12-29T03:21:39+00:00 | hub-project-map-metadata | 35c4fa1e31 | 1124dc3b10 | PASS 0/0/0 | codex | 16/1423
rn-1f58af676cb3 | 2026-12-29T03:25:51+00:00 | hub-project-map-metadata | 35c4fa1e31 | 99fda65e62 | PASS 0/0/1 | codex | -
rn-13b8276508f0 | 2026-12-29T03:34:28+00:00 | bug-floor-4290-4291 | 35c4fa1e31 | 1d086964a2 | PASS 0/0/1 | codex | 13/1449
rn-634269040007 | 2026-12-29T03:57:58+00:00 | hub-project-map-ready | 35c4fa1e31 | 1f0e42dc8e | PASS 0/0/0 | codex | 17/1611
rn-8ea047f253ce | 2026-12-29T04:29:02+00:00 | usa-4306-reviewer-fail-precision | 8a9e9bddb8 | 539894edcf | FAIL 2/0/0 | codex | 5/381
rn-81e1f1dc4f24 | 2026-12-29T04:37:32+00:00 | bug-4310-f9-shots | 8a9e9bddb8 | fd973434c0 | PASS 0/0/0 | codex | 1/9
rn-c9702b7db299 | 2026-12-29T04:40:01+00:00 | hub-project-map-repair | 35c4fa1e31 | e10af12963 | PASS 0/1/1 | codex | 17/1611
rn-207721c25e87 | 2026-12-29T04:41:32+00:00 | bug-try-station-games-only | 35c4fa1e31 | ffa042f738 | PASS 0/0/2 | codex | 3/188
rn-f96370ac918f | 2026-12-29T04:56:16+00:00 | hub-project-map-title-fix | 35c4fa1e31 | 620755b64b | PASS 0/1/1 | codex | 17/1705
rn-87635030affb | 2026-12-29T05:04:57+00:00 | hub-project-map-title-membership | 35c4fa1e31 | 0ae8fa1ebb | PASS 0/0/0 | codex | 17/1730
rn-e4d9da8866db | 2026-12-29T05:06:17+00:00 | bug-4318-try-loop-selected | 35c4fa1e31 | b9bec1179c | PASS 0/0/0 | codex | 18/623
rn-a781a3518793 | 2026-12-29T05:15:03+00:00 | usa-4306-reviewer-fail-precision | 8a9e9bddb8 | 19131ed3ee | PASS 0/0/0 | codex | -
rn-9d0cc6308fd8 | 2026-12-29T05:25:32+00:00 | bug-3888-newpage-startup | 8a9e9bddb8 | c98352708d | PASS 0/0/2 | codex | 2/365
rn-e7f74f8cfb27 | 2026-12-29T05:26:46+00:00 | bug-4302-ui-hide | 35c4fa1e31 | e0fa507cd0 | PASS 0/0/2 | codex | 53/868
rn-8fd24ddbc662 | 2026-12-29T06:33:57+00:00 | bug-4302-ui-hide | 35c4fa1e31 | 0ad18e7fde | PASS 0/0/0 | codex | -
rn-76e78053aad6 | 2026-12-29T06:54:30+00:00 | bug-4302-ui-composite2 | 35c4fa1e31 | 0efbe83a3e | PASS 0/0/1 | codex | 73/2125
rn-4d695dd4b4ac | 2026-12-29T09:03:21+00:00 | usa-4328-false-fail-successor | 802d537789 | f5d2a629ba | PASS 0/0/2 | codex | 2/46
rn-3a248d4226f5 | 2026-12-29T09:25:50+00:00 | bug-4283-honest-stage | 35c4fa1e31 | 333f26c613 | FAIL 1/0/2 | codex | 68/1463
rn-3bfe1b16ef08 | 2026-12-29T09:42:02+00:00 | bug-4340-tmp-git-root | 802d537789 | 49c3cb5437 | PASS 0/0/1 | codex | 4/63
rn-96d8e3a728d0 | 2026-12-29T10:31:50+00:00 | uir-raids-list-refresh | 8944895cc4 | 8725a884d5 | PASS 0/0/1 | codex | -
rn-5ec08ab0cb0c | 2026-12-29T10:50:14+00:00 | bug-try-7e9-browser | 802d537789 | 92c49d314e | PASS 0/0/0 | codex | 75/2145
rn-3d29195bfde9 | 2026-12-29T11:25:42+00:00 | bug-4283-honest-stage | 35c4fa1e31 | 98a8a1f4d5 | PASS 0/0/0 | codex | -
rn-98228fe1af6f | 2026-12-29T13:10:26+00:00 | settings-newgame-pops | 639d1a4e9d | aa8b5902e3 | PASS 0/0/0 | codex | -
rn-b7fa5194cea8 | 2026-12-29T14:55:44+00:00 | title-newgame-pops | 639d1a4e9d | da5e063d07 | PASS 0/0/1 | codex | -
rn-364cea54196e | 2026-12-29T16:04:27+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-12160fcefab1 | 2026-12-29T16:07:12+00:00 | usa-4337-review-range-evidence | 7229ad77a1 | ecbd01b353 | PASS 0/0/2 | codex | 2/200
rn-898e680901bd | 2026-12-29T22:25:59+00:00 | wireframe-run-phone | ecbd01b353 | a76772273f | PASS 0/0/2 | codex | 2/66
rn-41a5a8cd03db | 2026-12-29T22:27:11+00:00 | desk-feature-page-stands | ecbd01b353 | cdbcea65ab | PASS 0/0/1 | codex | 4/185
rn-84f806007b22 | 2026-12-29T22:27:49+00:00 | - | - | - | PASS 0/0/0 | - | -
rn-4afe89b2baf4 | 2026-12-29T22:29:35+00:00 | desk-feature-page-stands | ecbd01b353 | 0e7a79cdaa | PASS 0/0/1 | codex | -
rn-ff1ef15221c9 | 2026-12-29T22:29:43+00:00 | try-pipe-playable-check | ecbd01b353 | 013291f729 | PASS 0/0/0 | codex | 3/413
rn-51af0961d9d6 | 2026-12-29T22:43:40+00:00 | try-pipe-playable-check | ecbd01b353 | f2a0e91029 | PASS 0/0/0 | codex | -
rn-94a1667e453d | 2026-12-29T22:48:35+00:00 | bug-try-ready-clock | ecbd01b353 | aeff98f456 | PASS 0/1/1 | codex | 10/331
rn-c8cde1831e50 | 2026-12-30T03:33:36+00:00 | desk-timeline-cleanup | ecbd01b353 | a8fe1800e5 | PASS 0/0/0 | codex | 3/56
rn-8d3262b937c4 | 2026-12-30T03:34:28+00:00 | desk-feature-touchups | ecbd01b353 | acb672a9f1 | PASS 0/0/1 | codex | 4/194
```

**claude-haiku-5-5**

```text
run | UTC date | branch | base | tip | verdict H/M/L | writer label | size (first decisive arm review)
rn-2bd0f065eb3a | 2026-12-22T04:27:40+00:00 | desk-swap-ui | d0a13f6741 | 02a6e702b9 | PASS 0/0/2 | claude | 12/938
rn-adbc6c0357cf | 2026-12-22T04:27:46+00:00 | desk-pol-rail | 568d8f03a8 | e800207ff0 | PASS 0/1/2 | claude | 55/2262
rn-687930f2d7cc | 2026-12-22T04:27:59+00:00 | desk-pol-board | 568d8f03a8 | 59f5e7c5c3 | PASS 0/1/3 | claude | 54/2270
rn-3270219731bf | 2026-12-22T04:28:03+00:00 | desk-stuck-a3v3 | b1d42b6d10 | f5b045d0df | PASS 0/1/3 | claude | 18/1573
rn-1903d5d28fb2 | 2026-12-22T04:28:23+00:00 | bug-3163-base-fails | 568d8f03a8 | a18c87b3b3 | PASS 0/3/0 | claude | 7/156
rn-f5f34022fc1e | 2026-12-22T04:28:54+00:00 | desk-c1-residuals | 568d8f03a8 | aaea6a547a | FAIL 1/1/1 | claude | 28/729
rn-f02552771605 | 2026-12-22T04:50:59+00:00 | desk-stuck-a3v4 | b1d42b6d10 | 75ddb86ea0 | PASS 0/0/3 | claude | 18/1667
rn-cc5c64071e31 | 2026-12-22T05:43:25+00:00 | desk-flakes | 41f8115343 | 900a471bfc | PASS 0/1/3 | claude | 2/16
rn-d7b3c49b1d1d | 2026-12-22T05:43:32+00:00 | desk-onechat-plan | 41f8115343 | 9f317fdbe9 | PASS 0/5/7 | claude | 1/126
rn-853cee32d651 | 2026-12-22T06:15:35+00:00 | desk-redesign-int | 41f8115343 | 02a5c46133 | PASS 0/1/2 | claude | 80/3724
rn-168fe542a25a | 2026-12-22T06:54:01+00:00 | desk-onechat-plan | 41f8115343 | f7418ed435 | PASS 0/3/3 | claude | -
rn-05e46efac94a | 2026-12-22T07:10:38+00:00 | desk-redesign-int | 41f8115343 | 2ee4af1699 | PASS 0/1/3 | claude | -
rn-50618e2a78da | 2026-12-22T07:23:48+00:00 | desk-redesign-int | 41f8115343 | 5e3d88ecd6 | PASS 0/1/5 | claude | -
rn-dda09f585472 | 2026-12-22T07:23:48+00:00 | desk-oc-f0 | ec8547eb4c | 5a5769138c | FAIL 0/2/4 | claude | 21/800
rn-29d97711cf47 | 2026-12-22T07:23:57+00:00 | desk-oc-f13 | ec8547eb4c | 6cea46da3c | PASS 0/1/1 | claude | 7/226
rn-b21802dda59f | 2026-12-22T07:27:32+00:00 | desk-oc-f6 | ec8547eb4c | 297b696c29 | PASS 0/0/3 | claude | 11/445
rn-efb5bb7f4f36 | 2026-12-22T07:31:06+00:00 | desk-oc-f0 | ec8547eb4c | e0758cde85 | FAIL 0/1/3 | claude | -
rn-28b8f15a18ba | 2026-12-22T07:31:11+00:00 | desk-oc-f13 | ec8547eb4c | 1175bfdc4e | PASS 0/0/3 | claude | -
rn-7b4d78e5a447 | 2026-12-22T07:45:18+00:00 | desk-oc-f0 | ec8547eb4c | b00cc8c035 | PASS 0/0/1 | claude | -
rn-bf978943d67b | 2026-12-22T08:22:51+00:00 | desk-oc-f7 | bd8cc1a207 | 23b72397b2 | PASS 0/3/3 | claude | 4/70
rn-dfa960db30cb | 2026-12-22T08:22:55+00:00 | desk-oc-f9 | bd8cc1a207 | 3e00a10418 | FAIL 0/1/2 | claude | 5/116
rn-8e5adbda54e0 | 2026-12-22T08:28:18+00:00 | desk-oc-f7 | bd8cc1a207 | c2238f0242 | PASS 0/0/2 | claude | -
rn-ec518e9b22aa | 2026-12-22T08:28:22+00:00 | desk-oc-f9 | bd8cc1a207 | 7405d2fca0 | PASS 0/0/2 | claude | -
rn-4b70a4977c0e | 2026-12-22T08:28:27+00:00 | desk-oc-w1-merge | bd8cc1a207 | 74a1222c94 | PASS 0/0/1 | claude | 40/1304
rn-cebe29d747c2 | 2026-12-22T08:46:23+00:00 | desk-redesign-int | ec8547eb4c | b34a33209b | PASS 0/3/3 | claude | -
rn-0bb17cc045d6 | 2026-12-22T08:51:32+00:00 | desk-oc-f11 | 6b2600426e | e248aed19e | FAIL 1/0/0 | claude | 5/136
rn-95ecabd54bbc | 2026-12-22T09:09:16+00:00 | desk-redesign-int | 67da7799c3 | 7594c6e5cd | PASS 0/3/3 | claude | -
rn-ac721ab81f80 | 2026-12-22T09:26:50+00:00 | desk-oc-f11 | 67da7799c3 | 1b5d403ed9 | PASS 0/1/5 | claude | -
rn-16556284705d | 2026-12-22T10:00:11+00:00 | desk-fx-r4 | 3ea97f7864 | c1817764cd | FAIL 0/1/3 | claude | 10/146
rn-c1a05229dbe3 | 2026-12-22T10:18:35+00:00 | desk-fx-r4 | 3ea97f7864 | f8574e3481 | PASS 0/0/5 | claude | -
rn-923b2cddb84e | 2026-12-22T10:34:21+00:00 | desk-oc-f12 | bfb5e9e698 | e895d52e38 | PASS 0/3/1 | claude | 5/202
rn-b28db169eead | 2026-12-22T10:38:43+00:00 | desk-oc-f14 | bfb5e9e698 | b7cf756e48 | PASS 0/1/2 | claude | 7/81
rn-8685e48f7ea3 | 2026-12-22T10:43:28+00:00 | desk-oc-f12 | bfb5e9e698 | cd77c2fd30 | PASS 0/0/3 | claude | -
rn-d7114773ce57 | 2026-12-22T10:46:24+00:00 | desk-unknown-gate | 3ea97f7864 | 8d94f06407 | FAIL 0/3/2 | claude | 26/570
rn-0a185a4b7b15 | 2026-12-22T11:19:00+00:00 | desk-unknown-gate | f8574e3481 | 7b4ebfe0f7 | FAIL 0/3/2 | claude | -
rn-f694cf35189e | 2026-12-22T11:22:03+00:00 | desk-oc-w3-merge | 548d661f14 | cd65d494d9 | PASS 0/0/1 | claude | 21/698
rn-226c432a0b99 | 2026-12-22T11:45:41+00:00 | desk-unknown-gate | f8574e3481 | 866090a8e2 | FAIL 1/2/1 | claude | -
rn-19dfd2588099 | 2026-12-22T12:21:01+00:00 | desk-unknown-gate | f8574e3481 | bd658b0173 | PASS 0/6/5 | claude | -
rn-eee6cf7ce096 | 2026-12-22T12:33:58+00:00 | bug-3277-browser-test-load | 548d661f14 | a7a3265905 | FAIL 0/3/2 | claude | 3/160
rn-589f20ad4a4c | 2026-12-22T12:39:57+00:00 | bug-3277-browser-test-load | 548d661f14 | 05a1e8c8ed | PASS 0/0/3 | claude | -
rn-ac79993b312e | 2026-12-22T20:55:07+00:00 | desk-decide-inline-r2 | 66b92441e8 | eb0de03621 | FAIL 0/1/0 | claude | 8/192
rn-46e455dabbc6 | 2026-12-22T21:14:12+00:00 | desk-decide-inline-r2 | 66b92441e8 | 026f967289 | FAIL 0/1/5 | claude | -
rn-9ed9410d954f | 2026-12-22T21:29:18+00:00 | desk-oc-d1-fix | 66b92441e8 | 82060ec2e0 | FAIL 0/1/2 | claude | 7/132
rn-cda1eeccbac8 | 2026-12-22T21:34:16+00:00 | desk-oc-d1-fix | 66b92441e8 | 03ed4366d4 | PASS 0/1/7 | claude | -
rn-a5db11af38cc | 2026-12-22T22:00:24+00:00 | bug-3400-kick-blocker | 7ade6a83e2 | 45dac1450f | PASS 0/0/4 | claude | 2/65
rn-587d2b5dbbb0 | 2026-12-22T22:03:32+00:00 | desk-decide-inline-r2 | 66b92441e8 | f27c2a8b9d | FAIL 0/4/5 | claude | -
rn-dcd3601eb6ea | 2026-12-22T22:16:15+00:00 | bug-3426-drift-autoclose | fb74642ffa | 65a92e6a93 | PASS 0/1/1 | claude | 2/76
rn-e5e4eeb46eee | 2026-12-22T22:32:06+00:00 | desk-d1-residuals | fb74642ffa | b744c2b45b | PASS 0/1/3 | claude | 3/161
rn-57b9a07bb726 | 2026-12-22T22:38:05+00:00 | bug-3462-test-drop-guard | fb74642ffa | f3f5ae0dd5 | PASS 0/1/2 | claude | 7/135
rn-e39cacaf2796 | 2026-12-22T22:38:40+00:00 | bug-3464-focus-race | a8fd332638 | 3c646c6ba3 | FAIL 0/1/1 | claude | 2/8
rn-a242889d0675 | 2026-12-22T22:50:39+00:00 | bug-3464-focus-race | a8fd332638 | fe72b327b0 | PASS 0/0/2 | claude | -
rn-4ae5de559c11 | 2026-12-22T22:56:32+00:00 | desk-decide-inline-r2 | 66b92441e8 | e5ac4c708f | FAIL 1/1/4 | claude | -
rn-c1382dd9416e | 2026-12-22T23:02:29+00:00 | desk-d1-residuals | a8fd332638 | b335171837 | PASS 0/0/3 | claude | -
rn-fa3cd7255f83 | 2026-12-22T23:31:12+00:00 | art-u7-k3 | 6a93fde077 | db9fddfbcd | PASS 0/4/3 | claude | 130/2198
rn-4d9ccb2cd82c | 2026-12-22T23:38:45+00:00 | bug-3483-sparse-worktrees | 6a93fde077 | 8c1e6c4f98 | PASS 0/1/3 | claude | 4/135
rn-daba04bf8720 | 2026-12-22T23:41:26+00:00 | art-u7-k3 | 6a93fde077 | 527a068fad | PASS 0/3/1 | claude | -
rn-878e974efa10 | 2026-12-22T23:46:04+00:00 | desk-feature-timeline | a8fd332638 | a84d611011 | FAIL 0/4/1 | claude | 14/1608
rn-daa16da3ba8a | 2026-12-23T01:03:19+00:00 | desk-feature-timeline | a8fd332638 | f4f8053a90 | PASS 0/0/1 | claude | -
```

</details>

<details>
<summary>Final-PASS landing and fix index</summary>

```text
arm | branch | PASS run | reviewed tip | landing | observed hours | basis | fix commit @ hours (overlap examples)
Neon | art-u7-k3 | rn-7175362514e7 | 59483b8e55 | 7c5b933baf | 159 | exact | -
Neon | art-u7-k3b | rn-7ca67b09b7e5 | 36c6fe6d96 | 433ab4468b | 158 | exact | -
Sonnet | batch2-fixes | rn-2be1f582e801 | 07f499b3aa | a6dfb91586 | 156 | exact | -
Sonnet | bug-2705-osc52 | rn-9bb39c0a6f49 | 79a6630e96 | c01f75d3f7 | 260 | exact | -
Sonnet | bug-2791-sweep-merged | rn-a7ae744e5121 | be7cdf28ed | c01f75d3f7 | 260 | exact | -
Sonnet | bug-3257-applyid-deps | rn-3ea187b35d41 | 41f8115343 | 41f8115343 | 179 | exact | -
Sonnet | bug-3501-browser-slot-timeout | rn-f509c38b4e22 | e547de54d4 | 4f77a8461f | 156 | exact | -
Sonnet | bug-3519-chat-asks | rn-7b1b748d266d | 92450aa7dc | 2b0f0ff89e | 157 | exact | -
Sonnet | bug-3567-rail-unmount | rn-0b5b11474602 | e1abc63af6 | 55e28e8b00 | 120 | exact | -
Sonnet | bug-3610-back-twice | rn-208df7bb356a | 768fe70333 | 124ecaf178 | 121 | exact | -
Sonnet | bug-3671-earned-trust | rn-cd5de6a85817 | 5bcac192f4 | 3d0d74ceb8 | 114 | exact | -
Sonnet | bug-3753-npm-ci-guard | rn-adf2ee8d38e8 | 89bffb8723 | d93532d26a | 94 | exact | -
Sonnet | bug-3756-runtime-node-modules | rn-1502ae1331e6 | 2cd4894911 | - | - | no qualifying landing | -
Sonnet | bug-3760-launch-card-buttons | rn-e7d8d8bfb7b1 | c0a612e1d7 | - | - | no qualifying landing | -
Sonnet | bug-3769-android-win32 | rn-be03207cbbae | ed7906d5bf | 3e5e3ea415 | 41 | exact | -
Sonnet | bug-3795-revive-gaps | rn-30f1528fb1de | dc0d317c8e | - | - | no qualifying landing | -
Sonnet | bug-3800-home-mock-search | rn-2052c3fcf77e | 03708b0775 | - | - | no qualifying landing | -
Neon | bug-3888-newpage-startup | rn-9d0cc6308fd8 | c98352708d | d970e9ffe8 | 9 | exact | -
Sonnet | bug-3890-clone-rewrites-vs | rn-be528e2557ec | 84b95d7ad2 | 9a873f05cc | 66 | exact | -
Sonnet | bug-4209-pair-escape | rn-6da86d3907ca | a14938a596 | - | - | no qualifying landing | -
Neon | bug-4283-honest-stage | rn-3d29195bfde9 | 98a8a1f4d5 | - | - | no qualifying landing | -
Neon | bug-4302-ui-composite2 | rn-76e78053aad6 | 0efbe83a3e | - | - | no qualifying landing | -
Neon | bug-4302-ui-hide | rn-8fd24ddbc662 | 0ad18e7fde | - | - | no qualifying landing | -
Neon | bug-4310-f9-shots | rn-81e1f1dc4f24 | fd973434c0 | 802d537789 | 9 | exact | -
Neon | bug-4318-try-loop-selected | rn-e4d9da8866db | b9bec1179c | - | - | no qualifying landing | -
Neon | bug-4340-tmp-git-root | rn-3bfe1b16ef08 | 49c3cb5437 | 7229ad77a1 | 4 | exact | -
Sonnet | bug-audit-false-fine | rn-5cc1836275c0 | 71124cd003 | f6c052b590 | 67 | exact | -
Sonnet | bug-audit-marks-symlink | rn-3d584429df38 | 9b30c66c21 | ff240f9e0c | 68 | exact | -
Sonnet | bug-audit-parked-cards | rn-8711042c3da0 | 09fcdede57 | 0f14cb5824 | 68 | exact | -
Sonnet | bug-audit10-copy-tests | rn-69801a474140 | 076ceb8bd7 | - | - | no qualifying landing | -
Sonnet | bug-audit8-dialogue-kind | rn-b4f047965b6c | fddb05d54b | - | - | no qualifying landing | -
Sonnet | bug-batch4-test-pins | rn-cdd3d4f62311 | cef196256c | 540ee8b8bf | 84 | exact | -
Neon | bug-floor-4290-4291 | rn-13b8276508f0 | 1d086964a2 | - | - | no qualifying landing | -
Sonnet | bug-floor-test-fixes | rn-b40734cf9d9b | c2f32c8133 | a0a94a7207 | 68 | exact | -
Sonnet | bug-solid-3-drafts | rn-91b8f0c3f7f4 | be3972f0ee | a8968d91e3 | 87 | exact | -
Sonnet | bug-solid-4-task-set | rn-f07cf1e31bd8 | 13130d8934 | a1989420c3 | 87 | exact | -
Neon | bug-solid-5-playtest-role | rn-600b27e869cb | a9833837cb | b1aefb9b32 | 82 | exact | -
Sonnet | bug-timeline-midnight-date | rn-97a08b6aa0cc | f6b602cdef | 2ab4e42716 | 82 | exact | -
Neon | bug-try-7e9-browser | rn-5ec08ab0cb0c | 92c49d314e | - | - | no qualifying landing | -
Neon | bug-try-ready-clock | rn-94a1667e453d | aeff98f456 | - | - | no qualifying landing | -
Neon | bug-try-station-games-only | rn-207721c25e87 | ffa042f738 | - | - | no qualifying landing | -
Sonnet | bug-vault-diff-css | rn-bba722d3a14e | 68fd6f30cd | d540b72ae3 | 69 | exact | -
Sonnet | conf-card-followups | rn-77c8f35cb0d8 | 4afa607aa7 | cae010026e | 67 | exact | -
Sonnet | content-checks | rn-3280d973505f | 13ddc14639 | 4cd2de4058 | 68 | exact | -
Sonnet | content-dismiss | rn-3a55f229522b | dbcc34e8a2 | c5ee51b14d | 66 | exact | -
Sonnet | desk-build-page-layout | rn-e46383134ed9 | bb32b98197 | 80ea84d269 | 204 | exact | -
Sonnet | desk-chat-full-tools | rn-9cf2ee8edee1 | eba5e40f00 | - | - | no qualifying landing | -
Neon | desk-chat-picker | rn-51c1b468d4ae | 40c76feab5 | 80de7725d3 | 229 | exact | -
Sonnet | desk-chat-stays | rn-e420d1c0376c | fe6bdb450a | - | - | no qualifying landing | -
Neon | desk-cockpit-center | rn-f52b32cf6444 | 45b6781f4e | cdc195138f | 228 | exact | -
Sonnet | desk-cockpit-d1 | rn-5a1a928336d2 | 766d34ea6c | - | - | no qualifying landing | -
Sonnet | desk-cockpit-d2 | rn-1c5f06b7b0a9 | 855e940523 | bf8f88ca22 | 232 | exact | -
Sonnet | desk-cockpit-d3 | rn-8a7946be614f | 3711d5a455 | bf8f88ca22 | 232 | exact | -
Neon | desk-cockpit-d3b | rn-6bff8d740a68 | bb1d51e0e4 | 88b19cda5e | 232 | exact | -
Sonnet | desk-cockpit-d4 | rn-fde9e0416ba6 | bd548d5d9e | bf8f88ca22 | 232 | exact | -
Neon | desk-cockpit-d8 | rn-e2c68f643af6 | 4066e3a7cc | 35ac376af8 | 232 | exact | -
Neon | desk-cockpit-d9 | rn-6b17d10bc72b | bf5b29fcf3 | 35ac376af8 | 232 | exact | -
Neon | desk-cockpit-p0chat | rn-c669d189a325 | c158bf486b | 35ac376af8 | 232 | exact | -
Sonnet | desk-cockpit-promise-transport | rn-78b2bea6911e | 2bbf638efb | 81e701e366 | 206 | exact | -
Sonnet | desk-cockpit-rail-polish | rn-11a893f446d0 | 91e35bfe31 | b732ba1588 | 206 | exact | -
Sonnet | desk-cockpit-rstack-polish | rn-196520a106a8 | afd706fabb | caa4aa123c | 225 | exact | -
Neon | desk-cockpit-ux1 | rn-78af3dc365a7 | 49b9ca42ce | 35ac376af8 | 232 | exact | -
Neon | desk-col-bar | rn-6254731a1013 | 5bcec69a4c | 33398a5f5c | 230 | exact | -
Neon | desk-col-phone | rn-3886a2ce0923 | 659705de87 | 33398a5f5c | 230 | exact | -
Neon | desk-col-rstack | rn-eb8ecae1f936 | d44ebd1913 | 33398a5f5c | 230 | exact | -
Neon | desk-col-try | rn-ddba07434a14 | 2b689c3005 | 33398a5f5c | 230 | exact | -
Neon | desk-direction-queue-tab | rn-a9e30822f900 | 50d34132cb | fc87155866 | 216 | exact | -
Neon | desk-feature-page-stands | rn-4afe89b2baf4 | 0e7a79cdaa | - | - | no qualifying landing | -
Neon | desk-feature-timeline | rn-767e215fa6a8 | 1e24518e86 | 1bee884383 | 157 | exact | 06315646bc @ 0.23h (src/ShellV2Timeline.tsx); 90f563fea5 @ 1.14h (src/ShellV2StationStrip.tsx); bf74b19f27 @ 1.51h (src/ShellV2StationStrip.tsx); 450b7d52e5 @ 1.77h (src/ShellV2StationStrip.tsx); e8a9c45aef @ 8.27h (src/ShellV2Timeline.tsx, src/featureTimelineLogic.ts)
Neon | desk-feature-touchups | rn-8d3262b937c4 | acb672a9f1 | - | - | no qualifying landing | -
Neon | desk-fix-d5-phone-approval | rn-1436a3c360ca | f98890718d | 3d751cce43 | 215 | exact | -
Sonnet | desk-fix-origin-red | rn-e1386b34c067 | adab69bfdf | cc98f1d04c | 225 | exact | -
Neon | desk-fix-red-aa95 | rn-225899eaca13 | e6cd54eddc | 0ab90bf326 | 221 | exact | -
Sonnet | desk-fix-suite-3008-3012 | rn-af57e1dc4302 | 37a144805d | 58a60a710f | 224 | exact | -
Sonnet | desk-home-error-2984 | rn-cc179a71987f | f15caaabdd | 78f9baedaa | 223 | exact | -
Neon | desk-live-inspector | rn-de7b906c8fd4 | c7b63287a4 | e724b45c8c | 227 | exact | -
Sonnet | desk-live-metrics-filter | rn-e34fa9bdc9cd | f64e3cc3a9 | 073edd565e | 225 | exact | -
Neon | desk-live-promise | rn-5effaf6d52c4 | f004bc350a | e724b45c8c | 227 | exact | -
Sonnet | desk-live-scale | rn-d1d4f5825fa0 | fdc5659039 | 2480b785f9 | 226 | exact | -
Neon | desk-live-toast | rn-c00e08cea1e5 | e84b60641b | e724b45c8c | 227 | exact | -
Neon | desk-live-try | rn-ae3cf809eb97 | 8c808c9fdd | e724b45c8c | 227 | exact | -
Sonnet | desk-new-project-2884 | rn-cff07edba1ee | 0742a44d05 | e3f8c2582e | 224 | exact | -
Sonnet | desk-oc-f1 | rn-75b2e221c766 | 4a9dff8d4b | 30b6962086 | 174 | exact | 519a88bfb7 @ 0.11h (src/ShellV2RightStack.tsx, src/shellV2Chat.css)
Sonnet | desk-oc-f10 | rn-1942ffe03511 | 38b7393d2e | 74a1222c94 | 175 | exact | -
Sonnet | desk-oc-f15 | rn-f7843b147d85 | 4ab93515ec | df472a1d1e | 173 | exact | -
Sonnet | desk-oc-f2f3 | rn-ec70f574a417 | 19be016489 | 30672fb6c3 | 174 | exact | 519a88bfb7 @ 0.11h (src/shellV2Chat.css); c750fbcac1 @ 4.01h (src/Composer.tsx, src/styles.css); 5098635a70 @ 10.97h (src/Composer.tsx, src/styles.css); b4e8a14294 @ 11.1h (src/Composer.tsx)
Sonnet | desk-oc-f4 | rn-45917d16f66d | 9d75045ed8 | 1afbe098f7 | 175 | exact | 19be016489 @ 1.04h (src/ContextAnswerForm.tsx, src/oneChatPrefill.ts); c750fbcac1 @ 5.11h (src/AgentDrawer.tsx)
Sonnet | desk-oc-f5 | rn-850835c21b7c | 300c8f0a0e | 1b392e9012 | 175 | exact | c750fbcac1 @ 5.11h (src/styles.css); 5098635a70 @ 12.07h (src/styles.css)
Sonnet | desk-oc-f8 | rn-eb320f3abd2c | a2e55c0991 | 4d7137cb91 | 175 | exact | ff86ed74a4 @ 1.07h (src/oneChatVerbs.ts); cd77c2fd30 @ 2.27h (src/oneChatVerbs.ts); c750fbcac1 @ 5.1h (src/AgentDrawer.tsx)
Sonnet | desk-oc-w2-merge | rn-026f858818ac | bfb5e9e698 | bfb5e9e698 | 174 | exact | -
Neon | desk-overlord-backstage-fold | rn-40e14056081f | bc036986e6 | a8115cd5f1 | 210 | exact | -
Sonnet | desk-palette-draft | rn-1ebc5952207c | bccadb7988 | cc83943927 | 146 | exact | -
Sonnet | desk-phone-leftovers | rn-5f45ed126b07 | b8888ce116 | 7d0a4676a2 | 114 | exact | -
Sonnet | desk-pin-apply | rn-f47154f5f3b0 | 8b4b991a87 | e35772381a | 177 | exact | -
Sonnet | desk-plain-jumps | rn-db199dd6689f | e377aae35a | b58663b75d | 157 | exact | -
Neon | desk-pol-bar | rn-49acbedcda43 | ff9ac0b91d | 7c6c137e8f | 229 | exact | -
Neon | desk-pol-chat | rn-3c4519404a78 | 43ea86a015 | ae35f55451 | 230 | exact | -
Neon | desk-pol-lanes | rn-8858ae32904c | 4b9466536f | 7c6c137e8f | 229 | exact | -
Neon | desk-pol-rail2 | rn-7d3c2744db6f | 59720611a0 | 7c6c137e8f | 229 | exact | -
Neon | desk-promise-track-real-state | rn-141fe2011173 | b8a9f2d5e8 | a5c7f297c0 | 213 | exact | -
Neon | desk-promise-track-removal | rn-69eec4bffdf9 | 19cddafccc | d35be9842a | 155 | exact | 450b7d52e5 @ 0.24h (src/ShellV2StationStrip.tsx); 1e0279cb0e @ 0.38h (src/shellV2RightStack.css); 0fe12002b0 @ 0.97h (src/BoringAde.tsx); 320da5ac43 @ 2.48h (src/BoringAde.tsx, src/ShellV2CockpitGrid.tsx); b0f3312967 @ 3.18h (src/BoringAde.tsx); f919b4d492 @ 3.19h (src/boring.css); 9a14705475 @ 3.21h (src/BoringAde.tsx); d894f7c591 @ 3.22h (src/BoringAde.tsx); a6cb96c674 @ 4.09h (src/BoringAde.tsx); 815a11e6bd @ 4.1h (src/boring.css); b09544e747 @ 4.11h (src/boring.css); 915668844e @ 4.12h (src/BoringAde.tsx); c247dc1728 @ 4.12h (src/BoringAde.tsx); 2b02d3be00 @ 4.39h (src/BoringAde.tsx); ff70cc6ee0 @ 4.9h (src/BoringAde.tsx); e8a9c45aef @ 6.74h (src/BoringAde.tsx, src/BoringShellV2.tsx); cd4894e80b @ 6.8h (src/BoringAde.tsx); e3acaed11f @ 7.01h (src/boring.css); 8838e32f82 @ 7.51h (src/BoringShellV2.tsx, src/boringShellV2.css); 442c3ea1c2 @ 7.82h (src/boring.css, src/boringShellV2.css); 3f73c31c8e @ 8.07h (src/shellV2Stations.css)
Sonnet | desk-s1-clock | rn-5116e9e7c207 | 99f827acb8 | 99f827acb8 | 171 | exact | -
Sonnet | desk-s134-1280-fix | rn-d6d7d6499498 | e69ff17260 | e69ff17260 | 206 | exact | -
Neon | desk-send-dedupe-client | rn-151b06d2a8bf | 4e2e7390ca | 80de7725d3 | 229 | exact | -
Sonnet | desk-shell-v2-snags2 | rn-46b3db73930b | ed20b7e3c3 | bf8f88ca22 | 232 | exact | -
Sonnet | desk-shell-v2-u10 | rn-296069e97216 | 0542e387ae | 066b533f16 | 251 | exact | -
Sonnet | desk-shell-v2-u6 | rn-640fdfa835f9 | f0d1b71590 | 2a20a3e96d | 251 | exact | -
Sonnet | desk-spotcheck-fixes | rn-16bc6b446314 | cd8db2d53f | 9ab707e3a0 | 157 | exact | -
Sonnet | desk-station-tab-reorder | rn-481d30cc5e89 | dc27f922f8 | ea2bc1647f | 206 | exact | -
Neon | desk-stations-top-swap | rn-1c170b1abae1 | 4d68b572fe | dd53de2680 | 216 | exact | -
Neon | desk-sticky-decisions | rn-189e4e6102fa | 7ec3feba25 | e4aef08557 | 216 | exact | -
Sonnet | desk-tabs-nav | rn-6be204ea7489 | dbb05ef57c | - | - | no qualifying landing | -
Neon | desk-timeline-cleanup | rn-c8cde1831e50 | a8fe1800e5 | - | - | no qualifying landing | -
Sonnet | desk-timeline-station | rn-7d24f954f9b3 | 865ada1ee9 | 56a0404b7c | 206 | exact | -
Neon | desk-ux-fix-fc87 | rn-349bca246ec2 | 9e6ebde8b4 | 411a425d39 | 216 | exact | -
Neon | desk-ux-minors-0ab9 | rn-8541b07ccc73 | ff793cf47a | c19f7762c1 | 220 | exact | -
Neon | desk-ux-minors-9e6e | rn-d9158b35c13d | 89a5810593 | ad4df6c89f | 215 | exact | -
Sonnet | desk-weird-slots | rn-9e65eb1f2525 | d169f42b1b | 31e3b01885 | 157 | exact | -
Sonnet | dr-s2-redo-return | rn-6d08467b5b0a | e1c9928559 | 1344091714 | 82 | exact | -
Sonnet | dr-s2-ui-residuals | rn-eadc31447961 | 02bf0dba5c | fe27cbbcc2 | 77 | exact | -
Sonnet | dr-s3-use-lows | rn-6a7d03b0479d | e4f5c040a8 | 53cd8cf092 | 75 | exact | -
Sonnet | dr-s3-use-ui | rn-6971e7fe51e4 | f16a064cae | f178270ddf | 80 | exact | -
Sonnet | eco-t2-rows | rn-10a3321d2cc6 | dc107bdcd5 | - | - | no qualifying landing | -
Neon | floor-card-context | rn-9702cf6323f5 | 7288d7a110 | - | - | no qualifying landing | -
Sonnet | gbx-cp1-integ-d | rn-7ec19845dac1 | 7e5f7ddf22 | - | - | no qualifying landing | -
Sonnet | gbx-ending-ui | rn-53a9c401158c | 40aee3755f | - | - | no qualifying landing | -
Sonnet | gbx-ending-ui-b | rn-9ed65df1ef6b | 95a34653b1 | - | - | no qualifying landing | -
Sonnet | gbx-ending-ui-c | rn-a2e3f982cbcc | b069c3b186 | - | - | no qualifying landing | -
Sonnet | hub-41-audit10-g7 | rn-afc0bd217732 | 941256cec7 | - | - | no qualifying landing | -
Sonnet | hub-42-mask-timing | rn-dd054376c514 | d9550ab8ca | - | - | no qualifying landing | -
Neon | hub-42-stale-hermetic | rn-d51eb2683441 | 8e51850b71 | - | - | no qualifying landing | -
Sonnet | hub-42-sync-scratch | rn-88978f0def14 | 18355efe3e | - | - | no qualifying landing | -
Neon | hub-43-routing-3991 | rn-9fc27bef150b | 917c525698 | - | - | no qualifying landing | -
Sonnet | hub-44-conf-recovery-tests | rn-31bafe928e03 | 0e9ba6cc3e | - | - | no qualifying landing | -
Sonnet | hub-44-home-search | rn-393b13dcd338 | cd9c761825 | - | - | no qualifying landing | -
Sonnet | hub-blueprint-open | rn-503eed32213b | 80a349d166 | 2bc4981e2e | 84 | exact | -
Sonnet | hub-blueprint-residuals | rn-925d1efb429a | 3311d97157 | 1e05b6cbb5 | 77 | exact | -
Sonnet | hub-calm-followup | rn-a734b0993dcf | 179acb992b | 6988a07c18 | 116 | exact | -
Sonnet | hub-chat-across-handoffs | rn-17132d60b255 | f4c0193bef | 09f684c037 | 116 | exact | -
Neon | hub-chat-bars-hotfix | rn-7b639049c931 | b73349e03e | cc9f7a7678 | 138 | exact | -
Sonnet | hub-chat-blank | rn-854cc8a242fb | d322d02ba4 | fcdbac1e08 | 114 | exact | -
Sonnet | hub-chat-gap-fill | rn-4e40b140f099 | b1e99df0d6 | cebe52c245 | 111 | exact | -
Sonnet | hub-chat-gap-retry | rn-f4e3e0f3bafb | af1486711f | e82fb46a7c | 110 | exact | -
Sonnet | hub-chat-handoff-lows | rn-af9103796dd5 | 9846d103aa | 6dc017ce62 | 115 | exact | -
Sonnet | hub-conference-lows | rn-2f506e48a17d | c140bb1f31 | 6693c43764 | 78 | exact | -
Sonnet | hub-darkroom-sort-ux | rn-ac9047e32cf7 | 60128fd908 | ff68de95dd | 72 | exact | -
Neon | hub-decide-skips | rn-048d6a66b800 | bcd5951cc4 | 0f09bc0646 | 121 | exact | -
Sonnet | hub-donut-minors | rn-07366d5d92b0 | 8dd4b904e4 | 07199a84ed | 77 | exact | -
Sonnet | hub-donut-preview | rn-d20fa20960fb | d7fee6b1bc | bdabcd67b3 | 104 | exact | -
Sonnet | hub-donut-promise-nav | rn-46acc2612635 | b555d1b881 | 9c4b2a7fdb | 86 | exact | -
Neon | hub-final-walk | rn-3bcaffc55abf | 3adb531d49 | ba0886034d | 121 | exact | -
Neon | hub-final-walk-try | rn-94ef4f2c3b44 | 8107d97268 | addd29842b | 121 | exact | -
Neon | hub-final-words | rn-d5a1445f4f5a | 4a773f5f0b | 1aab426fea | 121 | exact | -
Sonnet | hub-floor-view | rn-f9c21cb7e083 | f60178e9d5 | b3eded0f76 | 70 | exact | -
Neon | hub-hold-fix | rn-d820bda5ff33 | cb71db441e | 811c1ed239 | 121 | exact | -
Neon | hub-keep-going | rn-d3337d1beefb | f9266fa7ce | 4b82ba8dce | 123 | exact | -
Sonnet | hub-lag-archived | rn-01f34918e1b8 | 3835b858ff | 0df67f2acf | 114 | exact | -
Sonnet | hub-lag-stalls | rn-c389f5352700 | c1135660cd | 07fac6a157 | 114 | exact | -
Neon | hub-live-art-pages | rn-0ebee581fea3 | 3dd62cd8ff | 5e4a5c6017 | 123 | exact | -
Neon | hub-live-conference | rn-d764d5022807 | 26c1ec8338 | 7625836e15 | 123 | exact | -
Neon | hub-live-gallery | rn-9a5cd6cdfb36 | c10ed5ab33 | f70a05e447 | 123 | exact | 167e514fb5 @ 0.26h (src/stations/galleryLook.ts); 5324f8997c @ 0.26h (src/stations/gallery.tsx, src/stations/galleryLook.ts)
Neon | hub-live-home-decide | rn-8b30eb4b1759 | 71ac727412 | 12f2fe520b | 122 | exact | -
Neon | hub-live-wireframe | rn-1da67b113840 | 7842c4d10b | 90c44d194e | 122 | exact | -
Sonnet | hub-map-fit | rn-087251f9fe9c | cda6516d7a | ef6699f48e | 108 | exact | -
Sonnet | hub-map-tab-trap | rn-b5f23843afee | 6af1432f99 | 8c57e0473e | 110 | exact | -
Sonnet | hub-master-reds | rn-d6f6fcbad11c | 786a5a9b2d | 1e4d679cc5 | 113 | exact | -
Sonnet | hub-master-reds-1225 | rn-b689f8599816 | 0ae8f5e889 | edbeaff75a | 106 | exact | -
Sonnet | hub-newlook-chat | rn-62f95b5e9bc1 | 911f201233 | 50eb56340f | 113 | exact | -
Sonnet | hub-newlook-links | rn-8c5e9dd6c4a0 | 3f243511bc | 5827f01135 | 112 | exact | -
Sonnet | hub-page-address | rn-28231240ee11 | 0b8854efa7 | 177065432f | 118 | exact | -
Sonnet | hub-page-freeze | rn-7e81023e0cd0 | f72dd51b04 | a8b462f109 | 104 | exact | -
Sonnet | hub-phone-gone-link | rn-f1a858e03d1c | a4d2f3bc16 | 6e12fa4179 | 113 | exact | -
Sonnet | hub-phone-gone-worker | rn-55b240a9bde2 | 3a8dd550bc | 7cc46acc21 | 110 | exact | -
Sonnet | hub-picture-replies | rn-af2f0630c27b | a3a8e296b8 | - | - | no qualifying landing | -
Sonnet | hub-piece-blueprint-open | rn-b47d018a29c9 | 88601def8a | a93448b758 | 105 | exact | -
Sonnet | hub-piece-gallery-look | rn-7ddd8ac7e19e | 2d486fb302 | fa71dfc495 | 105 | exact | -
Sonnet | hub-piece-plan-picture | rn-ce0d9a7486c6 | 8b3a0a206e | 8f0aeb1768 | 105 | exact | -
Sonnet | hub-piece-wireframe-accept | rn-d2a75c29f48b | dd48f5b521 | 88ba65cb76 | 105 | exact | -
Sonnet | hub-play-local | rn-476a685d3f6d | af3082e3e6 | 038c56dcc6 | 105 | exact | -
Sonnet | hub-project-map-equivalence | rn-086a0050e571 | d8ad707344 | - | - | no qualifying landing | -
Neon | hub-project-map-metadata | rn-1f58af676cb3 | 99fda65e62 | - | - | no qualifying landing | -
Neon | hub-project-map-ready | rn-634269040007 | 1f0e42dc8e | - | - | no qualifying landing | -
Neon | hub-project-map-repair | rn-c9702b7db299 | e10af12963 | - | - | no qualifying landing | -
Neon | hub-project-map-title-fix | rn-f96370ac918f | 620755b64b | - | - | no qualifying landing | -
Neon | hub-project-map-title-membership | rn-87635030affb | 0ae8fa1ebb | - | - | no qualifying landing | -
Sonnet | hub-promise-data | rn-1a9981905e45 | a54ab5946a | 3fb8f570af | 113 | exact | -
Sonnet | hub-promise-live | rn-f75d38feace8 | af555a9177 | 201fe9a2e5 | 106 | exact | -
Sonnet | hub-rule-gate-fixture | rn-d450394f674d | 7f064b2a1f | - | - | no qualifying landing | -
Sonnet | hub-slim-copies | rn-fb5abe8a3be0 | 81b3949512 | - | - | no qualifying landing | -
Sonnet | hub-stale-tests | rn-04295a295f3a | a07f79244c | 23ffa1e1e5 | 116 | exact | -
Sonnet | hub-sweep-reflog | rn-88b36ccc364f | e973247b32 | c2d54caf98 | 119 | exact | -
Sonnet | hub-team-save | rn-b16eb45e3401 | 55b2a7d166 | 7dc7a38943 | 118 | exact | -
Sonnet | hub-timeline-calm | rn-de3cb4ee1489 | 30f152233f | 60a0ad481f | 116 | exact | -
Sonnet | hub-timeline-gates | rn-42120f2390f0 | d6fa1d9e38 | 408f400aee | 113 | exact | -
Sonnet | hub-timeline-one-row | rn-f9d26a83d87e | 8977345c66 | 748ee409b2 | 114 | exact | -
Neon | hub-timeline-ready | rn-be898166216c | 214abe48d4 | 4084bbd46c | 119 | exact | -
Neon | hub-timeline-redux | rn-f8d7474ff245 | 5c0b1a9c65 | d8e51fcf7a | 120 | exact | 44d7498cd7 @ 0.21h (src/featureGroups.ts); b213cf3970 @ 0.22h (server/lane-open-units.mjs, server/studio-scheduler.mjs); 7a124d70b5 @ 0.28h (src/FeatureGantt.tsx, src/featureGanttOrder.ts)
Sonnet | hub-timeline-stale-work | rn-f840dfe484ea | a24fc47f31 | 6d53ed883f | 111 | exact | -
Sonnet | hub-try-godot | rn-cc839f725c10 | 3d90d08160 | f4647a74a8 | 83 | exact | -
Neon | hub-try-list-guards | rn-864b2b8e38b4 | f9e2c95d5d | 66ebaa9002 | 122 | exact | -
Neon | hub-unstick-asks | rn-97003eb12d72 | f2c74ea66c | 097c034754 | 120 | exact | -
Sonnet | hub-views-screen-fixes | rn-42efa771b870 | c5b5191251 | 0b36ccc511 | 111 | exact | -
Sonnet | hub-views-test-gaps | rn-8e3ef7ee3d5a | 93ea457503 | 1e6e2a1836 | 110 | exact | -
Neon | hub-walk-fixes-2 | rn-21b27eeab286 | 70bfc0f70d | 6baacffb88 | 118 | exact | -
Sonnet | hub-walk-fixes-3 | rn-838dc94c8447 | 800762230c | 8f46e2419e | 118 | exact | -
Sonnet | hub-wave-snapshot-lifetime | rn-b843a4668b2b | ca81ff5432 | - | - | no qualifying landing | -
Sonnet | hub39-w2-fix | rn-3119f57b5ba1 | 627db4b4f3 | 627db4b4f3 | 250 | exact | -
Neon | lead-rules-trim | rn-7d7d18568bd4 | 955a4f2617 | - | - | no qualifying landing | -
Sonnet | mock-mount | rn-b76fdbfce3e7 | bf8f88ca22 | bf8f88ca22 | 232 | exact | -
Sonnet | narr-roster-names | rn-0b5747a41309 | f2093b6d83 | - | - | no qualifying landing | -
Sonnet | narr-rp-regen-6 | rn-f2451d354500 | 9c61b9dd9b | - | - | no qualifying landing | -
Neon | narr-rp-regen-7 | rn-ba087074edbc | c51ca2dfd7 | - | - | no qualifying landing | -
Sonnet | narr-t4-text | rn-c0f7279f4700 | 44ab8a4452 | - | - | no qualifying landing | -
Sonnet | neon-b-dials | rn-2658c1425028 | c403e5fa31 | - | - | no qualifying landing | -
Sonnet | neon-b-gallery | rn-723ca1b2c7f7 | 52771352f6 | - | - | no qualifying landing | -
Sonnet | neon-b-inbox | rn-2845edc34a37 | 6345c66426 | - | - | no qualifying landing | -
Sonnet | neon-b-playtest | rn-508c17232957 | 414c0a895f | - | - | no qualifying landing | -
Sonnet | neon-b-sound | rn-8d9efc7256c8 | ccc9c9b89b | - | - | no qualifying landing | -
Sonnet | neon-b-squad | rn-c2f8781be5b0 | 4ac419e040 | - | - | no qualifying landing | -
Sonnet | neon-c-dials | rn-0b20fce89c40 | bcefd0d5ed | - | - | no qualifying landing | -
Sonnet | neon-c-gallery | rn-9f8507247b92 | 7b5575266c | - | - | no qualifying landing | -
Sonnet | neon-fix-gallery | rn-75ba21f8b81a | 0d73e99508 | c0a4b287db | 231 | exact | -
Sonnet | neon-fix-inbox | rn-b9a5297637d7 | 2e5b4b3fb8 | 94b1253637 | 231 | exact | -
Sonnet | neon-fix-playtest | rn-6deb1a82093d | df6e30d124 | 1d3cc79719 | 231 | exact | -
Sonnet | neon-fix-squad | rn-7b5f13eac410 | 90720e1bc3 | 8f45347d16 | 231 | exact | -
Sonnet | neon-fix2-sound | rn-728fa383dd7a | 81346d8dcb | 4429e2e7f5 | 231 | exact | -
Sonnet | neon-h-dials | rn-cbbc5c47d827 | 2f89a0af29 | - | - | no qualifying landing | -
Sonnet | neon-h-gallery | rn-1ca1249f412b | 61242e3155 | - | - | no qualifying landing | -
Sonnet | neon-h-inbox | rn-c3522396d47b | 3c8cf32bf0 | - | - | no qualifying landing | -
Sonnet | neon-h-sound | rn-d7963f03174f | e708ec901a | - | - | no qualifying landing | -
Sonnet | neon-st-gallery | rn-908fff857087 | ee9c4bb722 | d0bc2a0b4b | 232 | exact | -
Sonnet | neon-st-inbox | rn-fa2adb3b86c2 | 9ba19e0473 | 53d01627ec | 232 | exact | -
Sonnet | neon-st-squad | rn-3da47cd8b394 | e0d804b9a2 | bec5396cff | 232 | exact | -
Sonnet | onechat-split-ask | rn-6b6aab4720f8 | afdf1e1826 | c94fe45fbf | 121 | exact | -
Neon | phc1-art-packet-lows | rn-61a8cd6b37e8 | fac448dd82 | - | - | no qualifying landing | -
Sonnet | promise-reauth-stamp | rn-8d0e08e1e5e3 | 5b301c90cb | 7be0c42b80 | 120 | exact | -
Sonnet | raid-board-order | rn-be547b378e6f | b5a61a1de3 | - | - | no qualifying landing | -
Sonnet | rel-050-lows | rn-b4d4b052d6e8 | f0ef784fab | - | - | no qualifying landing | -
Sonnet | rel-050-notes | rn-32f56dfdaccc | 565a65d0cc | 39041237e4 | 95 | fallback | -
Sonnet | rungodot-reltmp | rn-c47d62f48f44 | d86a8e1bc2 | - | - | no qualifying landing | -
Sonnet | rungodot-result-acct | rn-636937d869d3 | 6883a1b078 | - | - | no qualifying landing | -
Sonnet | sb-apply-to-game | rn-5b3de57bbd0d | 1719f8da31 | 4065f1bc5f | 84 | exact | -
Sonnet | sb-freshness-ref | rn-c208a5a80e76 | fd4217ee35 | 499a169b81 | 81 | exact | -
Sonnet | sb-freshness-residuals | rn-13ba41302acd | 9df627d93e | e28fdb1747 | 76 | exact | -
Sonnet | sb-head-phone-wrap | rn-36c90329fe65 | 5fd4bbcde1 | 246626c33d | 78 | exact | -
Sonnet | sb-review-flow | rn-f6a92828f946 | 47bd27edb4 | b8a7711045 | 83 | exact | -
Sonnet | sb-review-flow-residuals | rn-bb0e8450358c | dc7e1efb2b | a86ef146d9 | 76 | exact | -
Sonnet | sb-review-speed | rn-c2a670e50ef7 | ab86f00af1 | 2a6e5234dd | 84 | exact | -
Sonnet | sb-vault-r2 | rn-c676ae3ae30e | fb2bb367f0 | 14bd6cb092 | 69 | exact | -
Neon | scroll-budget-pin | rn-d9bf9dd29a63 | 4404715f62 | - | - | no qualifying landing | -
Neon | settings-newgame-pops | rn-98228fe1af6f | aa8b5902e3 | - | - | no qualifying landing | -
Sonnet | settings-projects | rn-52e616a90ea6 | ee536be5df | 3c4d1eba51 | 85 | exact | -
Sonnet | settings-projects-residuals | rn-5895f186559e | abc48ecbb4 | fbee535b4a | 77 | exact | -
Neon | sim-gbx-followup | rn-8df316462539 | 739a6b6844 | - | - | no qualifying landing | -
Sonnet | solid-promise-poll | rn-03a7e238eb64 | 86bcfe8a74 | 4c2ef51fce | 86 | exact | -
Sonnet | solid-u13-host-home | rn-4d64da83c7ca | 2085202e4e | 512bd85d25 | 84 | exact | -
Sonnet | solid-u17-dismiss-storage | rn-e937e306b241 | b457ad4ca6 | 45f0b41590 | 81 | exact | -
Sonnet | solid-w18-followups | rn-6610449fa41d | 366f2e7d66 | 0ff7872b93 | 84 | exact | -
Sonnet | solid-w18-usage | rn-4194d18d2765 | 397c191e02 | 6970e324e4 | 86 | exact | -
Sonnet | solid-w19-followups | rn-a68475f45365 | 8ebc1fd616 | 870e91baab | 84 | exact | -
Sonnet | solid-w19-timeline-chat | rn-2c78dff6a1ef | 2d3fde9301 | 92e7aac09b | 86 | exact | -
Sonnet | solid-w22-error-causes | rn-ef84b48b262d | 5023a223c0 | d7ac0d96b6 | 78 | exact | -
Sonnet | solid-w23-verdict-digests | rn-aa19737aef4a | 1f201f2405 | 2dbf2d351d | 77 | exact | -
Neon | solid-w24-chat-card | rn-f8ff7d9c851b | 99e1cf1ecc | 1568cce820 | 73 | exact | -
Neon | solid-w24-decide-counts | rn-0dd00041306c | bd660430c0 | ad9e1af71a | 73 | exact | -
Sonnet | solid-w24-queue-reasons | rn-77628e207f94 | 2add9a8405 | dce9f731d9 | 78 | exact | -
Sonnet | solid-w24-quiet-chat | rn-df1ad0d67311 | d376d60c23 | df91b5ab71 | 78 | exact | 002d0b5734 @ 0.09h (src/Timeline.tsx); 85a9704cf4 @ 1.18h (server/backend/runner-backend.mjs)
Sonnet | solid-w24-wake-emitter | rn-0c32c03c522e | 85a9704cf4 | 0e08dd8a01 | 76 | exact | -
Neon | solid-w25-phone-polish | rn-ebd18d20a316 | d99a0881f2 | 2b5a4b1f81 | 81 | exact | -
Neon | solid-w26-blocked-holds | rn-f1aaf287e683 | 3b3a9a75bb | 6361fd40f9 | 73 | exact | -
Sonnet | solid-w26-holds-lows | rn-72dc043d4cd1 | 08d8f0c8b3 | 53c66543b1 | 72 | exact | -
Sonnet | solid-w26-overview-lows | rn-428045ea4f4e | 6dd7c9c990 | f90dc1e36c | 76 | exact | -
Sonnet | solid-w26-overview-nav | rn-7c83c16c3c31 | e4a96a3874 | 57bb3c0a38 | 79 | exact | -
Sonnet | solid-w27-lint-lows | rn-ff23d57f149e | d30f1d0b27 | d9734338fc | 77 | exact | -
Sonnet | solid-w34-flaky-tests | rn-6d228eeeec26 | a3ff1b122c | aa4150ff11 | 72 | exact | -
Sonnet | solid-w36-phone-lows | rn-8da92a5587f4 | 8d01683818 | 93f11885b9 | 71 | exact | -
Sonnet | solid-w37-allocator-lows | rn-8e62be4a2919 | c17566dd2f | 9cf8abd82f | 70 | exact | -
Sonnet | solid-w37-chat-lows | rn-acffdfcde37e | 92eefd9d77 | b37cff5eb8 | 71 | exact | -
Sonnet | solid-w37-cockpit-lows | rn-c14b1881d9d3 | 5a2979ac1d | 31ac9eec04 | 70 | exact | b005e267c4 @ 1.46h (src/shellV2CockpitGrid.css); b0ed7665d7 @ 1.47h (src/shellV2Timeline.css)
Sonnet | solid-w37-cockpit-lows-fix | rn-b97e8551c4ea | b0ed7665d7 | 028b4d6e35 | 68 | exact | -
Sonnet | solid-w37-launcher-lows | rn-a53f21db36f4 | e48ba50af7 | e87415512d | 70 | exact | -
Sonnet | solid-w37-launcher-lows-fix | rn-e2e54b92df6e | f0d3539fbc | a50257a704 | 68 | exact | -
Sonnet | solid-w37-stations-lows | rn-c083247cb253 | a32b21b6fe | 2a98a3a4e7 | 70 | exact | -
Sonnet | solid-w37-stations-lows-fix | rn-899842031786 | 3951d23f94 | 875a6fcc6c | 68 | exact | -
Sonnet | solid-w37-ui-wave3 | rn-9ef7f7a42da1 | 06b8424eca | b49836a155 | 70 | exact | -
Sonnet | solid-w38-back-forward-leftovers | rn-5894d2fba796 | 9101dc9aef | 315727df8b | 67 | exact | -
Sonnet | solid-w38-part-pictures-leftovers | rn-af1cac38c3cf | f140aad116 | f03a3e567a | 66 | exact | -
Sonnet | solid-w38-proxy-timeout | rn-a4418dc0e686 | bd5981821f | 9c52947081 | 70 | exact | -
Sonnet | solid-w38-vs-shim-guard | rn-891bd8e2d95a | 5c93b37e9e | - | - | no qualifying landing | -
Sonnet | solid-w39-blueprint-inspector | rn-db8d78d41dfa | b9ec07b19a | 58baeaa01e | 55 | exact | -
Sonnet | solid-w39-dropped-banner | rn-49395478d5d0 | cc7f8bb09f | 654e6611ef | 55 | exact | -
Sonnet | solid-w39-inbox-load-error | rn-9006088fedc9 | 01dc203a2c | b0017a615d | 55 | exact | -
Sonnet | solid-w39-non-owner-240s | rn-fea03fd387f1 | 35a2005ec0 | d04b32c2ac | 55 | exact | -
Sonnet | solid-w39-phone-storybook-clip | rn-47c01887dad4 | af9e0825cc | f4c3c67d3b | 55 | exact | -
Sonnet | solid-w39-queue-ui-lows | rn-04db98d9cc3f | dcfc998cc7 | - | - | no qualifying landing | -
Sonnet | solid-w39-retention-owner-shell | rn-a24c56c1aa4d | 18af0ff2f8 | 14a0d439b1 | 55 | exact | -
Sonnet | solid-w39-vs-shim-addon | rn-5c11cbad3612 | 0cdd434a89 | ed19c781bb | 55 | exact | -
Neon | solid-w42-test-bundle | rn-2b0c16630b55 | 7fea18f341 | 321678aef4 | 46 | exact | -
Neon | solid-w44-ui-polish-r2 | rn-2744a8bdb191 | 0909d321b3 | 020dfd5b62 | 44 | exact | -
Sonnet | solid-w54-3800-home-mock-flake | rn-00319d0b554e | 5bf0e54777 | - | - | no qualifying landing | -
Sonnet | solid-w54-4074-drain-release-log | rn-d34487030ff8 | 8471478d3b | - | - | no qualifying landing | -
Sonnet | solid-w54-4081-android-redact-async | rn-108bc387fc39 | 713ef07cfe | - | - | no qualifying landing | -
Sonnet | solid-w55-4105-ade-b11-real-import | rn-bea4f7bf416a | d4e16f8d06 | - | - | no qualifying landing | -
Sonnet | solid-w56-4136-redaction-querycache-timing | rn-73ed5d984f25 | 7e05c6b10a | - | - | no qualifying landing | -
Sonnet | solid-w57-conf-packet-lows | rn-7106efe074b2 | 2b3b729d6c | - | - | no qualifying landing | -
Sonnet | solid-w58-4018-idle-kick-drain-skip | rn-749da6964d04 | 9bd4d0654c | - | - | no qualifying landing | -
Sonnet | solid-w59-3891-composer-queue-rescue | rn-4d0f1c7f3e8d | d2196c487c | - | - | no qualifying landing | -
Sonnet | solid-w60-3885-home-portfolio-damaged-inbox | rn-c06441ecc0be | 24793c9db8 | - | - | no qualifying landing | -
Sonnet | solid-w60-3891-timeline-code-truth | rn-224484e3d61b | a2205a8ecc | - | - | no qualifying landing | -
Sonnet | solid-w61-4019-worktree-trash-recovery | rn-d7fa2bc425cb | 35caa6bd0c | - | - | no qualifying landing | -
Sonnet | solid-w61-4150-owner-reply-thumb | rn-0c1e6bffe103 | 8dddb01188 | - | - | no qualifying landing | -
Sonnet | solid-w62-3799-wake-scratch-recreate | rn-f6e66c93fc98 | 4bf6481647 | - | - | no qualifying landing | -
Sonnet | solid-w62-3891-build-freshness-noise | rn-fc371493fe87 | f39112564d | - | - | no qualifying landing | -
Sonnet | solid-w63-4102-schema-reserved-test | rn-c4facdbe9cc8 | dfc2511075 | - | - | no qualifying landing | -
Sonnet | solid-w64-4106-ade-batch-g-fake-timers | rn-93d81750e994 | 9a968210b8 | - | - | no qualifying landing | -
Sonnet | solid-w65-3968-conf-reply-head-320px | rn-2c80be8e956f | ef0a10adac | - | - | no qualifying landing | -
Sonnet | solid-w66-3963-storymap-collapse-groups | rn-d8a366c024a5 | 08154e1ee5 | - | - | no qualifying landing | -
Sonnet | solid-w67-3873-api-caller-gate-lows | rn-ead665490002 | 999f846a1a | - | - | no qualifying landing | -
Sonnet | solid-w70-3991-lead-model-pick-lows | rn-c3892e91639d | 14ac9a4418 | - | - | no qualifying landing | -
Sonnet | solid-w71-3836-storybook-light-pill-contrast | rn-cc37e03ff8e2 | 7aba18b0d2 | - | - | no qualifying landing | -
Sonnet | solid-w71-3855-handoff-log-plan-and-cleared | rn-b5837ca8fb04 | 358dc44906 | - | - | no qualifying landing | -
Sonnet | solid-w72-3860-agy-dropped-reading-lows | rn-a37c7d8d6921 | e3fb07c2e8 | - | - | no qualifying landing | -
Sonnet | solid-w73-3884-usage-review-mem-attempt | rn-b3a0dec86b56 | f489191308 | - | - | no qualifying landing | -
Sonnet | solid-w73-3946-conf-context-sheet-focus | rn-dee3822474fa | 84659ac93a | - | - | no qualifying landing | -
Sonnet | solid-w74-3717-audit-git-merges | rn-8fd5e6de8a84 | 8e54a5ee37 | - | - | no qualifying landing | -
Sonnet | solid-w74-3803-donut-label-clipping | rn-7691b4622b8f | 6b312b399d | - | - | no qualifying landing | -
Sonnet | solid-w75-3653-conf-finalizer-timeout | rn-4e2a4ea2227a | b7ec839a73 | - | - | no qualifying landing | -
Sonnet | solid-w76-3183-commitments-sha256 | rn-ce2b270b0e2b | a23a9305d0 | - | - | no qualifying landing | -
Neon | solid-w76-4033-phone-waiver-wrap | rn-2b2131b3f1dc | e6b1f4ca38 | - | - | no qualifying landing | -
Neon | solid-w78-3032-role-spawn-badge-m1 | rn-2af3b5c18562 | 9a254aa946 | - | - | no qualifying landing | -
Neon | solid-w78-3100-install-shim-dst-symlink | rn-d37cbdbaca52 | 5656424802 | - | - | no qualifying landing | -
Sonnet | solid-w79-3004-staged-thinking-switch | rn-91efd2b81ca0 | b2c276c130 | - | - | no qualifying landing | -
Sonnet | solid-w79-4101-acp-fallback-archive-pending | rn-7f55cf03005a | 981a30a8a2 | - | - | no qualifying landing | -
Sonnet | solid-w80-4232-f9-shots-temp | rn-938cba78342b | 8968bca3c5 | - | - | no qualifying landing | -
Sonnet | stinger-haul | rn-064afe06c540 | 080feab11c | - | - | no qualifying landing | -
Sonnet | stinger-lost-haul | rn-03e42556d64a | 7e208146a0 | - | - | no qualifying landing | -
Neon | storybook-v3-b12 | rn-4da1f68b7247 | c0b54f095e | bf8f88ca22 | 232 | exact | -
Neon | title-newgame-pops | rn-b7fa5194cea8 | da5e063d07 | - | - | no qualifying landing | -
Neon | try-card-context | rn-43e2bd80e747 | 129caa19e3 | - | - | no qualifying landing | -
Neon | try-pipe-playable-check | rn-51af0961d9d6 | f2a0e91029 | - | - | no qualifying landing | -
Sonnet | ts7b-hit-meta | rn-68a38002ede5 | a4580342fe | 0164d95e2a | 205 | exact | -
Neon | uir-raids-list-refresh | rn-96d8e3a728d0 | 8725a884d5 | - | - | no qualifying landing | -
Neon | uir-sublevels-corridor-art | rn-513cc7f14aa2 | 3dc19f3087 | - | - | no qualifying landing | -
Sonnet | unit-and-apk-buildtask-guard | rn-e50c02d73089 | f8ca8afb37 | - | - | no qualifying landing | -
Sonnet | unit-and-card-leftovers-3709 | rn-8009beab5a8c | 0d00853604 | 2acbe72f76 | 107 | exact | -
Sonnet | unit-and-demo-retry-browser-test | rn-508950ccf7cc | 753fe27a19 | 411ea6d1e7 | 86 | exact | -
Sonnet | unit-and-limits-stale-amber-value | rn-2e52e56c7cb8 | 29fff60099 | 516debaf09 | 86 | exact | -
Sonnet | unit-and-limits-stale-rows | rn-5b21f60cc4c8 | 7bada3a1e8 | d23f95eac0 | 87 | exact | -
Sonnet | unit-and-native-push-plan | rn-c189d3436e75 | 98f5987408 | a80392332a | 80 | exact | -
Sonnet | unit-and-oldlook-no-scheduler | rn-1cdd311c602b | 97bab7450d | 4cbeb68303 | 92 | exact | -
Sonnet | unit-and-p4-needs-limits-flake | rn-3a0018f37d2a | 297e930a1a | 9c1dc2ba4d | 86 | exact | -
Sonnet | unit-and-pending-reveal-hidden-tab | rn-b2c6b258b4bb | 8bfa8c4202 | cf97ebd279 | 86 | exact | -
Sonnet | unit-and-pending-scroll-negative-test | rn-1719721f95ee | 7fbf2ef29c | 534861c337 | 86 | exact | -
Neon | unit-and-phone-approval-copy | rn-1aa83d21d653 | 42025722dd | 37d08ecfe7 | 82 | exact | -
Sonnet | unit-and-phone-back | rn-9ac9ae91119c | 63b5ac87e4 | b1e057467c | 95 | exact | 4d8cf58b36 @ 0.17h (src/StorybookView.tsx, src/phoneBack.ts)
Sonnet | unit-and-phone-back-followups | rn-023977f0a93c | 7a89aec4a6 | b8568e8269 | 94 | exact | -
Sonnet | unit-and-phone-back-l1-l4 | rn-dab42a47b583 | 326ec59fa4 | 0ae5f68e5c | 87 | exact | -
Neon | unit-and-phone-back-r3 | rn-f19953ac0a86 | 892a602f34 | d40e0facde | 82 | exact | -
Sonnet | unit-and-phone-back-synthetic-nav | rn-ccf9e7ab09cd | 0787367345 | 0ae5f68e5c | 87 | exact | -
Sonnet | unit-and-phone-card-minors-3706 | rn-347e992fe39d | 0037dc8ba0 | ba24096b3a | 108 | exact | -
Sonnet | unit-and-phone-card-polish-3703 | rn-400aba4352f0 | ed44491d36 | 464e00cbce | 108 | exact | -
Sonnet | unit-and-phone-chat-msg-menu | rn-f87fc241bc3d | 32a2e038cb | 0ae5f68e5c | 87 | exact | -
Sonnet | unit-and-phone-chat-sheet-polish | rn-d63191dad3f2 | d5830c60f6 | 130eb66265 | 86 | exact | -
Sonnet | unit-and-phone-composer-minors-r3 | rn-756c3dfca5f0 | 5b7c43ebc3 | 130eb66265 | 86 | exact | -
Sonnet | unit-and-phone-folder-move | rn-63ca81e424e2 | d70026a29e | 130eb66265 | 86 | exact | -
Sonnet | unit-and-phone-frame-3658 | rn-1275f048e597 | 2d25cbad83 | 0688976c30 | 115 | exact | -
Sonnet | unit-and-phone-minors-r2 | rn-975e09ee3f4f | 53c762520a | 130eb66265 | 86 | exact | -
Sonnet | unit-and-phone-pane-layout-fixes | rn-ebe52bdbbe4e | 931f78cbd6 | 7b7dfdab3e | 104 | exact | -
Sonnet | unit-and-phone-pane-ux-3664 | rn-3e37e5da94fd | e86304d2fa | 895928389b | 112 | exact | -
Sonnet | unit-and-phone-project-sort | rn-e6be4b64c2dd | 3c952b9281 | 0ae5f68e5c | 87 | exact | -
Sonnet | unit-and-phone-proposal-chat | rn-30484448f13f | cdd9f140ff | 546fc9bcef | 82 | exact | -
Sonnet | unit-and-phone-scroll-3688 | rn-a546e2768be0 | 78c92256e4 | 57e90f45fb | 109 | exact | -
Sonnet | unit-and-phone-seven-fixes | rn-912aa5b22cae | e53f83de7e | 0ae5f68e5c | 87 | exact | -
Sonnet | unit-and-phone-stack-onto-live | rn-6821b68d2fb6 | 43d4bf551e | 130eb66265 | 86 | exact | -
Sonnet | unit-and-phone-undo-chat-polish | rn-9833e3a80b0a | 927410a17c | 130eb66265 | 86 | exact | -
Neon | unit-and-phone-undo-msg-wrap | rn-fce7d93c88fc | 5fb1d83ba5 | 37d08ecfe7 | 82 | exact | -
Sonnet | unit-and-phone-usage-bar | rn-eb2837aedf03 | 852e166739 | 0ae5f68e5c | 87 | exact | -
Sonnet | unit-and-play-local-private-url | rn-b59b50b23317 | 49ac897eb5 | e070ce2186 | 97 | exact | -
Sonnet | unit-and-push-lows | rn-e240aa3802d3 | b27be126d1 | 658f0a8286 | 78 | exact | -
Sonnet | unit-and-redesign-p1-look | rn-dc3c0baec653 | f6301bcabc | 84a15e00f9 | 98 | exact | -
Sonnet | unit-and-redesign-p1b-followup | rn-bd7f71ad4e92 | a59420bff9 | 7b470f7ba6 | 96 | exact | -
Sonnet | unit-and-redesign-p2-home-try | rn-2d42b4399941 | f1bfbfc922 | 8598791617 | 94 | exact | -
Sonnet | unit-and-redesign-p3-timeline | rn-21388e485895 | b031f26a06 | 0ae5f68e5c | 87 | exact | -
Sonnet | unit-and-redesign-p4-bug-draw | rn-43f14e9aa5c0 | 0584f2ed74 | 8ceeeac521 | 97 | exact | -
Sonnet | unit-and-redesign-p4-chat | rn-1bd8437aea4a | 52df67b5c6 | 5688a2a346 | 96 | exact | -
Sonnet | unit-and-redesign-p4-needs-limits | rn-7862caac85f5 | b16feeb4b2 | ee51bb5226 | 97 | exact | -
Sonnet | unit-and-redesign-p5-notify-limits | rn-ccb3449b1d58 | ec5886ad69 | 0ae5f68e5c | 87 | exact | -
Sonnet | unit-and-redesign-p6-fresh-apk | rn-0576af8e41e3 | e688e4b0ca | 5007cc14cb | 97 | exact | -
Sonnet | unit-and-redesign-timeline-tab | rn-ce9bc0ee31ee | 043c93111f | 0ae5f68e5c | 87 | exact | -
Sonnet | unit-and-sdk-default-3737 | rn-9701dbeec8d6 | 96827b25b0 | 70fea82107 | 97 | exact | -
Sonnet | unit-and-test-hardening | rn-29fbf6c74221 | a353fb897b | 0ae5f68e5c | 87 | exact | -
Sonnet | unit-and-upgrade-guard-3654 | rn-6f457d4cb9e2 | 91a485204a | 2efb860704 | 116 | exact | -
Sonnet | unit-hub-android-cert-pin | rn-6476f406744f | 330017d5ee | 9592d3b38f | 95 | exact | -
Sonnet | unit-judgments-3390 | rn-64b31df068e5 | 7df3a886f2 | dcb44e8c6b | 115 | exact | -
Sonnet | unit-judgments-crash | rn-434f9b926436 | bd52119fd9 | 4af1e7556b | 115 | exact | -
Sonnet | unit-landing-default-branch | rn-e694389d83ec | 1a931f68b6 | 33d85894b2 | 115 | exact | -
Sonnet | unit-playtest-addon-click-point | rn-8d7af3c8999b | 54308383cb | 4d296e06e2 | 104 | exact | -
Sonnet | unit-playtest-review-timeout | rn-0e590d599dc9 | 2a5c4c13bd | 5cf10a8b2c | 103 | exact | -
Sonnet | unit-wave-residuals-3 | rn-501adc7599be | a3734990c3 | f2d8794564 | 115 | exact | -
Neon | usa-4306-reviewer-fail-precision | rn-a781a3518793 | 19131ed3ee | 19131ed3ee | 10 | exact | -
Neon | usa-4328-false-fail-successor | rn-4d695dd4b4ac | f5d2a629ba | f5d2a629ba | 7 | exact | -
Neon | usa-4337-review-range-evidence | rn-12160fcefab1 | ecbd01b353 | ecbd01b353 | 0 | exact | -
Sonnet | vault-apply-3 | rn-eb30be1ac596 | 805507ead9 | bd23a5fb80 | 55 | exact | -
Sonnet | vault-apply-4 | rn-31675131f664 | cec801df98 | bd23a5fb80 | 55 | exact | -
Sonnet | vault-apply-fix | rn-19fefa7a2479 | aeb1586c31 | 68d82fb42c | 66 | exact | -
Sonnet | wik2-w31 | rn-1407518411cd | 6016db690f | - | - | no qualifying landing | -
Sonnet | wik2-w32 | rn-368476b9b58b | c0a928d8fa | - | - | no qualifying landing | -
Sonnet | wik2-w33 | rn-02fce30e2857 | c756ba9b82 | - | - | no qualifying landing | -
Sonnet | wik4-050 | rn-9b9aea2fcee1 | 65ac22fb74 | - | - | no qualifying landing | -
Neon | wipe-clear-pops | rn-70e63640e610 | 3aeb88516a | - | - | no qualifying landing | -
Neon | wireframe-fu | rn-a32927fcf97b | d172f09fe1 | f567e29d1e | 232 | exact | -
Neon | wireframe-run-phone | rn-898e680901bd | a76772273f | - | - | no qualifying landing | -
Neon | wireframe-u2 | rn-7a7e37e77e0d | d572ce2673 | bf8f88ca22 | 232 | exact | -
Neon | wireframe-u3 | rn-514cc9abb59d | bb17659f6a | 6cb8fc3221 | 231 | exact | -
```
</details>
