# Trust telemetry

## Baseline since November 8, 2026 UTC

Live snapshot through December 15, 2026 at 9:16:35 PM ET (exclusive), starting at midnight UTC on November 8. The backfill took 269.04 seconds. Rerun against current data with `node scripts/audit-trust.mjs --since 2026-11-08 --cached-only`.

The scan joined owner inputs and preceding replies from runner transcripts with team logs, Decision Desk references, inbox card timestamps, and merge records from the usage ledger. It reused 240 cached Haiku labels and added 347 through `--backfill --max-budget-usd 1`, for 587 Haiku-labelled inputs and 0 without Haiku (100% coverage). The CLI reported $0.38530660 and 1,773,007 tokens for the backfill, including retries. Haiku and regex agreed on 248 of 587 inputs (42.25%). Agreement measures consistency between the two classifiers, with no human accuracy check in this run.

| Communication signal | Count | Per 100 inputs |
|---|---:|---:|
| Presentation failures | 20 | 3.41 |
| Perspective requests | 77 | 13.12 |
| Misunderstood decisions | 19 | 3.24 |
| Reversals | 28 | 4.77 |
| Revision requests | 35 | 5.96 |
| Other inputs | 408 | 69.51 |

Presentation failures included 15 clarifications and five requests for missing options. The scan found zero repeated clarification clusters. The 28 reopened judgments came from reversal labels, with zero same-lane Desk re-asks meeting the 14-day and 0.6 token-overlap criteria.

| Timing | Samples | Median | p90 |
|---|---:|---:|---:|
| Revision input to next lane evidence | 53 | 52.2 s | 96.6 min |
| Card to plan handoff | 13 | 19.5 min | 3.14 days |
| Handoff to done PASS | 77 | 2.66 hr | 18.8 hr |
| Done PASS to matched Hub push | 6 | 30.8 s | 7.11 min |
| Card to matched Hub push | 1 | 72.3 min | 72.3 min |
| Desk ask to answer | 65 | 58.0 hr | 118 hr |

Owner attention averaged 15.05 inputs per UTC day and 30.18 active minutes per day (1,177.02 total). The scan grouped inputs with gaps under ten minutes and counted at least one minute per group. The usage ledger yielded 0.64 owner touches per merged unit and a median stall unblock time of 4.09 minutes.

The live transcript and log history available at scan time constrains coverage. The day averages include the partial final UTC day. Reported communication rates apply the classifier's explicit feedback overrides to model labels. Haiku coverage in later windows can vary by time and cohort. Revision latency uses the next evidence on the same lane as a proxy for a completed revision. Ship timings require matching references and include stages whose ending event falls inside the window. The matched stages have different sample sizes, with one complete card-to-push chain.

The daily Trust section reads the shared Haiku cache and labels eligible cache misses in its rolling 24-hour window, or in the daily audit's `--since` window. Successful labels go into the same cache that usage export reads. Usage export remains cached-only. Daily approval and status fast paths stay on regex, and the report counts those inputs, model failures, and inputs left at the deadline as without Haiku. Model requests share the first 55 seconds of the 60-second Trust deadline. A failed or timed-out pass emits one status line.

## Presentation preference contract

Run `node scripts/audit-trust.mjs --prefs` for preference candidates. The default window starts December 1, 2026 UTC. `--since` and `--until` select another window, and `--json` returns the same candidates as structured data.

The miner joins owner inputs to the current Haiku cache by agent ID and input sequence. It groups cached presentation failures by clarify, reformat, and missing-options. Each group counts distinct input events and needs two distinct readable excerpts after redaction. The output ranks groups by evidence count and shows at most five. Each candidate includes two excerpts of at most 60 characters. Cache misses, stale labels, and other feedback such as perspective requests and bug reports are excluded. The run reads local data without calling the labeler model or writing to the cache.

The @per lead can file one Decision Desk card per candidate with a rule title, proposed wording, a lean, and alternatives. After owner confirmation, the lead saves the approved rule with `vs lesson add "<title>" "<rule>" --category presentation`. Lessons apply across projects. The @structured-proposals renderer reads `vs lesson list presentation` for presentation defaults.
