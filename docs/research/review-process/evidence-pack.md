# Review-process conference — evidence pack

**Window:** 2026-11-18 03:44Z → 2026-12-18 03:44Z (last 30 days), all Squads.
**Sources:** `~/.vibesquad/teams/*/log.jsonl` (metric `route-agent`, `done.verdict`, `decision`), `~/.vibesquad/inbox.json`, git `origin/master` merges, `server/verdict.mjs`.
**Denominators:** 2,696 unique structured verdict records (`done.verdict`, deduped by reviewer ID): 2,148 Review-family PASS / 545 Review-family FAIL, plus 3 Art verdicts. Structured records begin **2026-11-25T04:15Z** (logs contain no earlier structured verdicts in this window). Severity is folded C/H/M/L → H/M/L per `server/verdict.mjs:104-107`; the plan's census is at `docs/PLAN_PER_2742_EARNED_TRUST.md:23-27` (48 PASS / 25 FAIL / 5 unresolved of 78 Tier A branches; 7 with high/critical).

## 1. Lows/nits after PASS

Sample: deterministic every-9th pick from **224 PASS reviews with L>0** whose merge subject names an idea id (n=25). “Follow-up” = later inbox card or re-review explicitly naming the low/reviewer/unit. “None found” = no later card, commit summary or re-review mention inside the window (not proof the fix never happened).

| Date | Idea id(s) | Branch | L | Later follow-up found | Status |
|---|---|---|---:|---|---|
| 11-25 | idea-834 | unit-ui-sb-tabs | 1 | — | none found |
| 11-25 | idea-962 | unit-per-r2-spawn-transparency | 4 | — | none found |
| 11-25 | idea-783 | unit-bug-783-duet-live | 2 | — | none found |
| 11-25 | idea-1064 | unit-per-r10-agy-claude | 2 | card only for unrelated flake | none found |
| 11-25 | idea-738 | unit-fh-ci-priority | 1 | — | none found |
| 11-26 | idea-1079, idea-1080 | bug-1080-1077-lows | 1 | — | none found |
| 11-26 | idea-1126 | bug-1126-impl-label | 2 | — | none found |
| 11-27 | idea-1195 | bug-1195-cwdcheck | 2 | — | none found |
| 11-27 | idea-1215 | bug-1215-reltag | 1 | — | none found |
| 11-27 | idea-1216 | rel-sb446-race-rel | 1 | — | none found |
| 11-30 | idea-1382 | unit-ui-crumb-tooltip | 1 | card idea-1388 is UX m13, not this low | none found |
| 11-30 | idea-1393 | bug-1393-wingitlows | 2 | — | none found |
| 12-01 | idea-1410 | bug-1410-ssltransient | 2 | card idea-1428 `[bug-low] idea-1410 follow-up` | follow-up card |
| 12-01 | idea-1443, idea-1444 | unit-usa-77-compact-retry-reason | 1 | later r2 review, 1 different/new low | none found |
| 12-06 | idea-1707 | bug-1707-followup | 1 | — | none found |
| 12-11 | idea-2040 | bug-2040c-rules | 2 | cards idea-2180 (+ decision “Lows -> idea-2180”) | follow-up card |
| 12-12 | idea-2303 | mod-go-pool | 3 | — | none found |
| 12-12 | idea-2001, idea-2037, idea-2038, idea-2192 | bug-2037-nudge-base | 1 | — | none found |
| 12-12 | idea-2385 | bug-1212c-w1 | 1 | card idea-2464 quotes reviewer `rn-3508e38a3dfc` | follow-up card |
| 12-13 | idea-2241, idea-2369, idea-2425 | bug-1212i2-e2e-a | 1 | card idea-2489 for `1212I I2a` fixed-sleep low | follow-up card |
| 12-13 | idea-2535 | bug-1213f-parked-kick | 1 | — | none found |
| 12-16 | idea-2607 | usa-110-w3-window-paidusd | 3 | — | none found |
| 12-16 | idea-2611, idea-2619 | usa-112-dated-ratios | 3 | decision: “Lows idea-2645..2647”; 3 parked cards exist | follow-up cards |
| 12-16 | idea-2583, idea-2585 | unit-ui-compact-defaults-r2 | 1 | card idea-2669 quotes `795cf763` + `rn-5b93a007de` | follow-up card |
| 12-17 | idea-2704 | mod-grok-g4 | 3 | card idea-2747 is unrelated Grok seating | none found |

**Result: 6/25 (24%) had a later follow-up artifact; 19/25 (76%) had none found.** No sampled case had a verified follow-up fix commit; cards are mostly parked/archived. Context: 349 inbox cards created 11-25→12-18 contain low/nit/minor language (253 archived, 96 parked).

## 2. Fix loops — review rounds per branch

Method: group each verdict by its reviewed commit's branch using `origin/master` merge history (including nested merge commits); 530 branches, 860 verdicts mapped in VibeSquad. Other Squads/projects do not resolve in this repo history (gap below).

| Rounds | Branches | Share |
|---:|---:|---:|
| 1 | 314 | 59.2% |
| 2 | 146 | 27.5% |
| 3 | 48 | 9.1% |
| 4+ | 22 | 4.2% |

**Five longest loops (tie at 6 broken by FAIL count):**

| Branch | Idea / plan id | Rounds (FAILs) | What kept failing |
|---|---|---:|---|
| `Blueprint` | no idea id in merge (`PLAN_BLUEPRINT_V1`) | 9 (6) | B1 scanner false positives on Godot truncated unwired-controls + missing handler check; B2 map pan/click edges, Escape/focus, test harness; B3 submit controls bypass form validation + Link href, screen flood 20→228 / Row duplicates / target picking (`decisions 12-15T22:47`, `12-15T23:51`, `12-16T00:28`). |
| `mod-b5-headroom-spill` | no idea id in merge (MOD B5) | 7 (3) | Headroom-spill ranker rework (first H1/M1/L1/L2), then later re-reviews still at 1H/1M and 1M (`95c407da`, `ac712c3c`) before final PASS `cf6158bf`. |
| `mod-wf1-w1` | idea-2576 | 7 (2) | Eligibility-gate rework (1H/3M/2L), then H1 unchecked `ctx.env.VIBESQUAD_HOME` dereference breaks `spawn_worker` / `vs spawn` when `ctx.env` is undefined (`c2b8c647`). |
| `per-trust-t4` | no idea id in merge (@per T4; branch also carries W1f audit work) | 7 (5) | Audit-trust verification-form guard oscillated: first too narrow, then broadened guard rejects genuine clarification requests; preference-audit deadline could delay daily report; final `d638718e` PASS. |
| `storybook-v3-b1` | no idea id in merge (`PLAN_STORYBOOK_V3 B1`) | 6 (5) | Project-schema scanner DoS: no file-size limit / regex freeze, keyword block still freezes, then token/graph caps reject a mid-size project or trip (`a499682f`, `91805932`, `1b006eea`, `b8145318`, `cd6f0a15`), final `100429c8` PASS. |

**Longest loops with explicit idea ids:** `bug-2217-self-review` idea-2217, 5 rounds / 3 FAIL (self-review label/known=false bypass; M1 partly fixed; branch/unit records still fill reviewer coverage) · `desk-b1-popstate` idea-735, 5 / 2 (popArm outside BoringApp; vacuous e2e/swallowed click) · `desk-r1-palette` idea-2562, 5 / 2 (objectRef M1/M2; later H1 regression) · `unit-bor-b17-deadspace` idea-1052, 4 / 3 (dead pills/alignment; active-lane/empty-state; split-close race) · `bug-1782-r2` idea-1782, 4 / 3 (shell wrapper smuggling, sed/uniq bypasses, comment desync).

## 3. Repeat findings (H/M-bearing verdicts, n=751)

Keyword categories over the logged verdict text; multi-label, a review can hit several. Counts are approximate lower bounds because many summaries are truncated at ~200 chars.

| Category | Reviews | Two examples | Fixed checklist catch it? |
|---|---:|---|---|
| validation / error handling | 84 | `c0ce68f` unguarded `server.save` breaks item conservation; `9e69af5` purchase+null deposit marked confident, 1-income bypass | Partly: error-path/null/boundary checklist could catch many; domain checks still needed. |
| docs / comment / scope | 80 | `6e46e27` doc facts mismatch code; `434ab3de` 40→60 min cap is a symptom with no named follow-up, stale comment | Yes for stale comments/scope/credits; design-symptom requires reviewer judgment. |
| UI / layout / state | 54 | `8144149` 29px button-row shift moves one-click Call/Fold under click; `ff65898e` cold `/?focus=usage` dropped on phone, missing safe-area | Partly: viewport/phone/focus/keyboard checks help; visual specifics remain manual. |
| missing / weak test | 51 | `3cf5c58` missing test that fails without RaceHost bind; `287dc3d` chip-amount test does not fail when min forced to 16 | Yes: “does this test fail when the fix is reverted?” checklist/mutation gate. |
| race / state / concurrency | 51 | `45a4a533` double-click race overwrites state; `d3b92ebf` save-race rollback restores unsaved goal | Partly: prompt for double-submit/remount/rollback/TOCTOU; still needs code reasoning. |
| auth / security | 39 | `cab2ff65` `overrideAuthRef` authorization bypass; `8ecc4f9e` HTTP topic smuggling bypasses Buddy-less invariant | Partly: route-table/fail-closed/symlink checklist; attack paths remain manual. |

## 4. Plan-level misses

Strict screen of 545 FAIL summaries for wrong approach / redesign / scope / symptom / plan-brief mismatch yielded 8 hits; manual read left **6 clear plan/approach/scope misses (1.1% of FAILs)**: `bba77fb4` (codex fallback order contradicts brief), `59dc5c11` (item 3 hides the symptom via a test selector), `d0495541` and `74965186` (hardcoded provider identity → hide symptom instead of registry replacement), `434ab3de` (40→60 min suite cap symptom, no follow-up), `7615390b` (theme-census regen adds ~59.7k test/tool lines with no tools/ exclusion, no follow-up). Excluded 2 keyword hits that were ordinary code/test defects (`5c05732a`, `cab2ff65`). This is a summary-screen floor; full reviewer reports are often truncated.

## 5. Cost / time

- **Wall time spawn→verdict (role=review, n=2,694):** median **232.5s (3.9 min)**, p75 919s (15.3 min), p90 1,906s (31.8 min), mean 2,063s swollen by 47 runs >1h and 5 >24h (max 23.7d — queued/stale tail). PASS median 224.7s (n=2,149); FAIL median 244.4s (n=545). Source: matching `route-agent id=` timestamp to `done.verdict` reviewer id, deduped.
- **Review share of spawns:** 4,000 role=review route spawns of 20,488 unique route-agent spawns = **19.5%**. Median day share (25 days with ≥20 spawns) **21.3%**, range 13.2%→36.0%. No role=review route metrics on 11-18→11-20; records ramp from 11-21.

```
11-18 0/307 0.0%     11-19 0/146 0.0%     11-20 0/422 0.0%     11-21 176/1177 15.0%
11-22 100/635 15.7%  11-23 204/1190 17.1% 11-24 267/1426 18.7% 11-25 529/2332 22.7%
11-26 231/980 23.6%  11-27 234/1097 21.3% 11-28 217/1044 20.8% 11-29 191/869 22.0%
11-30 101/484 20.9%  12-01 106/488 21.7%  12-02 95/432 22.0%   12-03 52/229 22.7%
12-04 100/495 20.2%  12-05 50/248 20.2%   12-06 433/2483 17.4% 12-07 0/3 0.0%
12-08 0/1 0.0%       12-09 0/1 0.0%       12-10 60/340 17.6%   12-11 152/1155 13.2%
12-12 173/874 19.8%  12-13 200/650 30.8%  12-14 14/46 30.4%    12-15 160/438 36.5%
12-16 87/286 30.4%   12-17 41/135 30.4%   12-18 27/75 36.0%     (per-day review/all, %)
```

## 6. Same-family vs cross-family

| Slice | n | PASS | FAIL | PASS rate | H+M >0 | mean H+M |
|---|---:|---:|---:|---:|---:|---:|
| explicit `mode=cross` | 84 | 64 | 20 | 76.2% | 40.5% | 0.58 |
| explicit `mode=self` | 15 | 12 | 3 | 80.0% | 20.0% | 0.47 |
| explicit `mode=waived` | 3 | 1 | 2 | 33.3% | 66.7% | 1.00 |
| route writer family ≠ reviewer family | 475 | 351 | 124 | 73.9% | 30.9% | 0.51 |
| route same family | 228 | 173 | 55 | 75.9% | 32.5% | 0.46 |

**No evidence that cross-family catches more.** Point estimates are flat/slightly worse for cross-family on H/M incidence; `mode=self` n=15 is too small, assignments are non-random (Tier A/quota cap/writer risk), and 1,993 reviews have unknown/legacy writer-family metadata. Cannot support a causal claim either way.

## 7. Findings a script/lint/test could have caught

Across 545 FAIL summaries, manually verified explicit scriptable blockers: **red suite/test failure 8** (e.g. `305a9886` breaks 2 parser tests; `a96ec606` stale `.ctex` MD5 causes 3 suite failures; `c8836bc9` 6 tests fail after ARM_WEIGHTS), **missing/weak test 13** (`3cf5c58`, `287dc3d`, `a54ebd0`), **lockfile 1** (`fd748e9e` `node_modules` mismatches lockfile while stamped current), **lint/dead code 2** (`8abbbf9`, `131a04f3`), **typecheck failure 0**, **CREDITS/license 0**. Union: **24/545 FAIL verdicts (4.4%)** had an explicit scriptable finding in the logged summary; this is a floor because summaries are truncated.

## What the numbers say

1. Lows are mostly not followed up: 19/25 sampled PASS-with-L reviews had no later card/commit mention (6/25 did); follow-up cards exist in volume (349 low/nit/minor cards) but rarely tied to a specific review low.
2. Most branches converge fast: 59.2% one review round and 86.7% ≤2; yet 22 branches (4.2%) hit 4+ rounds, with the longest (Blueprint 9, then 7s) dominated by real FAIL→rework→re-review cycles.
3. Repeated H/M findings cluster in validation/error handling (84), docs/scope (80), UI/state (54), missing/weak tests (51), and race/state (51); a fixed checklist plus “test fails without fix” gate would hit many but not replace judgment.
4. Plan/design misses are rare in logged summaries (6/545 FAILs, 1.1%, mostly symptom-hiding/workaround or brief contradiction), though the longest loops are design/approach cycles rather than one-line defects.
5. Review is ~1 in 5 spawns (19.5%; daily median 21.3%) and median 3.9 min; cross-family vs same-family shows no detectable catch-rate advantage in available data (PASS 73.9% vs 75.9%, H/M>0 30.9% vs 32.5%; self n=15).

## Gaps: couldn't measure

- **Truncated evidence:** many `done.text` verdict summaries stop at ~200 chars; full review reports are not in the team logs, so category counts are keyword lower bounds and “what kept failing” for some loops is count-level.
- **Window coverage:** structured verdict logs start 11-25T04:15Z, so the first ~7 days of the 30-day window have no structured review verdicts; 11-18→11-20 also have no role=review route metrics.
- **Round mapping coverage:** only VibeSquad git commits resolve against this repo's `origin/master`; 530 branches / 860 reviews used. 1,526 reviewed hashes in the window are absent from this repo (other Squads/projects) and 191 existing hashes were not mapped to an `origin/master` merge; per-branch rounds for those Squads are UNVERIFIED.
- **Idea mapping:** only 437 of 948 git-mapped reviews had an explicit `idea-N` in the merge subject; low sample deliberately uses those 224 PASS/L idea-linked reviews, so it may not represent non-idea/plan work.
- **“Never fixed” is absence of evidence:** no later card/commit summary/log mention in-window; inbox card status does not prove whether the underlying low was fixed or rejected.
- **Plan-level misses:** classification relies on short verdict summaries; plan-review artifacts are not in these logs, so the 6 count is likely an undercount.
- **Cross-family comparison:** self n=15, waived n=3; writer-family metadata missing for 1,993 reviews; routing is confounded by stakes/caps/writer risk, not a controlled experiment.
- **Environment note:** `vs verdict --help` on this build printed general `vs` help (and warned 1 commit behind); fold behavior was verified directly at `server/verdict.mjs:104-107`. `PLAN_PER_2742_EARNED_TRUST.md` is in the main checkout, not this worktree.
