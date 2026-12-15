# Workflow #1 scorecard baseline

## Method

`node scripts/w1-scorecard.mjs --since 2026-12-01 --no-llm` captured live data from December 1 through December 15, 2026. The daily audit uses a rolling 24-hour window by default. Pass `--since 2026-12-01` to display the baseline window.

The unit is **plan (proxy)**. The starting cohort contains unique plan paths from accepted plan handoffs in the window. Completion and push coverage use that same denominator. An unfinished plan has neither a matched Done PASS nor a matched push. The full scorecard lists unfinished paths with age and last state. The daily section shows their count.

The scorecard matches owner-input labels and timing evidence to active plans by Squad and lane. It counts presentation failures, qualifying status nags, stall intervention, avoidable Desk answers, and owner execution of agent steps as rescues. Creative steering has its own count. Squad-level rescues remain visible and contribute to the inclusive rate. The return and absence rows use owner-input gaps of at least 60 minutes. Durations in both text views use minutes, hours or days. Decide clearance suppresses the median and p90 until there are five observations. An asker closing their own card still removes it from the Desk, but does not by itself provide a clearance observation.

The run read Haiku labels from `<VIBESQUAD_HOME>/trust/labels.jsonl` and `<VIBESQUAD_HOME>/trust/needs-you-labels.jsonl`. Cache misses used local regex classification. New model spend was **$0**. Costs in the delivery and Explore rows are API-equivalent usage estimates.

## Headline baseline

| Metric | December 1–15 baseline |
| --- | --- |
| Starting cohort | 105 accepted plans |
| Done PASS | 32/105 (30.48%) |
| Pushed | 14/105 (13.33%). All 8 cohort plans named by 7 Hub push decisions were marked pushed. |
| Unfinished | 71 |
| Plan-attributed rescues | Mean 0.17/plan, median 0, total 18 |
| Rescues including Squad-level | Mean 0.37/plan, total 39 including 21 at Squad level |
| Intentional steering | Mean 0.36/plan, median 0, total 38 |
| Input attribution | 74/242 (30.58%) to a plan, 168/242 (69.42%) at Squad level |
| Haiku coverage | 240/242 owner inputs (99.17%) |
| Reopened judgments | 12 reversals, 0 Desk re-asks. Repeated clarification clusters: 0. |
| 8k brief guard | 0 worker boots over 8k/day, target 0 |

## W2 friction baseline

| Metric | December 1–15 baseline |
| --- | --- |
| Time to first meaningful decision | Median 1.34 min, p90 21.7 min, 24 decisions across 40 returns |
| Minutes to clear Decide | Too few (n=1, original baseline) |
| Authorized progress during absence | 2,357 Done PASS events, 439 merges, 37 Hub pushes across 41 gaps |
| Genuine blockers vs. avoidable permission requests | 96 genuine, 83 avoidable. 177 Haiku labels, 2 regex fallback, 0 unclassified. STAMPS bucket-5 fix offers: 95. |
| Outstanding questions and age | 112 open. Median age 9.09 d, p90 10.4 d. |
| Misrouted thoughts and unintended dispatches | 8 inbox bounces, 30 unintended dispatches, 6 RiffBot/Hub re-routes |
| Stalls by cause | Other 483, review-waits 472, quota 25, owner-wait 11, restart/drain 9, crash/no-report 7, quiet-hours 0, missing-context 0 |
| Lost work, duplicate ops and regressions | Archived-unmerged commits unavailable (no retention log). 2 duplicate dispatches, 17 fix-after-merge. |
| Delivery time and cost per plan | Median card→handoff 2.42 min (n=6), handoff→done 1.52 h (n=32), done→pushed 0.574 min (n=3), total 1.2 h (n=1). Agent cost median $15.133, mean $43.8084 (n=105). |
| Explore spend per useful discovery | $11.1844/GO. $67.1063 across 95 Explore agents and 6 cards reaching GO. |
| Actual monetary cost | Actual $: unset (owner enters plan prices) |

### December 15 follow-up

The live rerun for December 1 onward reported **111 open Desk questions**, with a median age of **9.54 d** and a p90 age of **10.8 d**. The open count and ages come from the Decision Desk snapshot at the end of the report window. @desk can use this snapshot to check which questions are stale and which still need an answer. Decide clearance reported **too few (n=1)**.

The old rules would put 484 stalls in Other in this rerun. The report shows the five most frequent raw texts from that cohort as redacted excerpts. For example, `FAIL` occurred three times, while one report said a handoff was unfinished and another began with `PASS` despite also matching the failed-completion criteria.

| Stall cause added in the follow-up | Count |
| --- | ---: |
| Conflicting completion result | 114 |
| Soft or context limit | 71 |
| Unverified report | 41 |
| Interrupted work | 33 |
| Partial handoff | 28 |
| Test or build failure | 2 |
| Remaining Other | 195 |

Existing cause rules take precedence. A completion that opens with `PASS` but enters the stall cohort through a failure flag or text is counted as a conflicting result. The stall cohort still consists of logged blockers and failed completions.

### Top five plans by delivery cost

| Plan | Squad / lane | API-equivalent USD |
| --- | --- | ---: |
| `docs/PLAN_UI_SCREENS.md` | efi / ui-screens | $495.2476 |
| `docs/PLAN_table-ui-hud-p1.md` | team-back-room-games / table-ui-hud | $366.6147 |
| `docs/PLAN_SCROLL_AUDIT.md` | efi / ui-screens | $265.5024 |
| `docs/PLAN_ICON_THEME_AUDIT.md` | efi / art-pipeline | $221.9279 |
| `docs/PLAN_CORE_M2_SYNC.md` | team-drat / core-2 | $212.8221 |

## Buddy recall spot-checks

The cached-only JSON read verified both recall items in the named plans' rescue lists.

| Recall item | Input transcript | Landing spot |
| --- | --- | --- |
| Conference scroll | `rn-94497afc7738` | `docs/PLAN_INBOX_1212B.md`, @bug, classified as `bug-report` |
| Cursor/Grok omission | `rn-8e24c90344d3` | `docs/PLAN_PER_REVIEW_FAMILY_1206.md`, @per, classified as `missing-options` |

## Label calibration

| Hand-labeled fixture | Haiku | Regex |
| --- | ---: | ---: |
| 46-line comms | 45/46 (97.83%) | 27/46 (58.7%) |
| 30-item Desk needs-you | 29/30 (96.67%) | 27/30 (90%) |

## Limits and open gates

- **O1** switches the scorecard key to a promise ID once promise records ship. Log-based plan matching and incomplete push attribution limit the proxy coverage today.
- **O2** adds playable promises when @vj U2 and the @desk Promise Board can surface ready, unjudged versions.
- **O3** adds Park/resume time and cost and replaces the Conference/research Explore proxy with real slots. E17 Phase B waits on @studio-scheduler checkpoint and idle-release records. Its arms are `vs.warm=keep|60`.
- **W3** is owned by @usage (`idea-2582`) for the usage-export fields and actual subscription costs.
- **Trust T4** presentation preferences are parked behind the Workflow #1 gate.
