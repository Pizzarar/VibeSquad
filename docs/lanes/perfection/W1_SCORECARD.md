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
| Stalls by cause | See the December 15 follow-up for the revised classification and live counts. |
| Lost work, duplicate ops and regressions | Archived-unmerged commits unavailable (no retention log). 2 duplicate dispatches, 17 fix-after-merge. |
| Delivery time and cost per plan | Median card→handoff 2.42 min (n=6), handoff→done 1.52 h (n=32), done→pushed 0.574 min (n=3), total 1.2 h (n=1). Agent cost median $15.133, mean $43.8084 (n=105). |
| Explore spend per useful discovery | $11.1844/GO. $67.1063 across 95 Explore agents and 6 cards reaching GO. |
| Actual monetary cost | Actual $: unset (owner enters plan prices) |

### December 15 follow-up

The live rerun for December 1 onward reported **112 open Desk questions**, with a median age of **9.54 d** and a p90 age of **10.9 d**. The open count and ages come from the Decision Desk snapshot at the end of the report window. Decide clearance reported **too few (n=1)**.

The stall cohort contains logged blockers and failed completions. Earlier stall counts were inflated by PASS reports containing failure language such as “0 fail.” The completion filter reads the effective verdict before discarding zero-failure counts from the fallback text check. A FAIL verdict counts even when its first severity count is zero. An explicit review verdict takes precedence over a digest status prefix.

A blocker or failed completion that reports “review pending” or “awaiting re-review” counts as a review wait when no more specific cause applies. A PASS completion that notes pending review is a normal handoff and stays outside the stall cohort. Specific causes such as test or build failure and owner approval take precedence over review-wait wording. The review-failed bucket covers completed FAIL verdicts and historical review summaries that report findings. The partial-handoff bucket includes explicit reports of unfinished or partly completed work. The scorecard also shows up to five redacted excerpts from the residual classification cohort.

~~~text
Stalls by cause: quota 20, restart/drain 5, quiet-hours 0, owner-wait 12, crash/no-report 11, missing-context 0, review-waits 3, review-failed 398, unverified-report 50, soft/context-limit 84, interrupted 38, partial-handoff 46, test/build-failure 7, other 142
~~~

Manual validation on the prior rerun used 20 rows per bucket, selected by sorting stable row hashes in each of the three largest buckets. Rows had to belong to the stall cohort and match the cause to count as correct.

| Bucket | Correct | What the sample showed |
| --- | ---: | --- |
| review-failed | 20/20 | All sampled rows reported a completed review with findings that blocked PASS. |
| other | 6/20 | Remaining misses included free-form test and timeout reports, incomplete work, mixed review summaries, and a review pass embedded in a NO-VERDICT report. |
| soft/context-limit | 20/20 | All sampled rows identified the soft or context limit as the reason work stopped. |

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
