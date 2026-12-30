# EXP20 verdict: context cap (@per, Per12, 2026-12-19)

Plan: docs/PLAN_PER_EXP20_CONTEXT_CAP.md. Read-only; no config, prompt or routing change.

## FINAL (Dec 19, after A2): KEEP caps; compact-first for leads is supported (owner already restored it 1:48 AM ET)

A2 before/after (Dec 5-12 compact-first vs Dec 13-19 handoff-only; window end = 2026-12-19T11:42:40Z (idea-2880 live, 66ce4121; 7:42 AM ET)):
- Handoffs/day 6.0 -> 27.0 (24 on Dec 13). Lead compactions 143 (17.9/day) -> 0.
- Observed catch-up spend $3.62/day -> $11.98/day; compaction spend was $3.30/day before. Net cost of handoff-only is about +$5/day observed, cost is a tiebreak only.
- Pooled first-try PASS 73.2% (n=220) before vs 74.3% (n=35) after; 68.5% for inclusive Dec 13-19 (n=73). Fix-after-merge ~0% both. No readable same-model pair (Sonnet leads started Dec 12; after-window Opus n=6-9). No quality difference is demonstrable either way. Confounds: Sonnet lead rollout, 100k nudge, worker mix, merged-only join.
- Conclusion: handoff-only bought no readable quality and cost more and restarts the chat (one-chat direction). Restoring compact-first is consistent with the data. Cap size: 150k flag stays (see below); raise/tier not readable (150-250k n<=22).

See [Block 4](#block-4--after-compact-first-48h--to-date) for the 48h and to-date compact-first read.

Appendix A2: ~/.vibesquad/scratch/VibeSquad/per-exp20/A2.md (a2.py, read.py there).

Earlier A+B read (superseded framing, data still valid):

## Verdict: KEEP current caps (flag 150k, handoff 250k, hard 300k). Raise/tier: NOT READABLE. Auto-compact: keep, it is no worse than handoff.

Pre-registered rules applied:
- keep: quality flat to 150k and compaction no worse than handoff by >10 pts. Met. Opus first-try PASS 75.8 / 71.0 / 72.7% in <50k / 50-100k / 100-150k (n=33/272/282); fix-after-merge ~0-0.5%. Compaction arm 76.4% (n=237) vs handoff 70.5% (n=112) vs neither 69.5% (n=344); runway after compaction 26 turns / 6.3h vs 23 turns / 4.4h after handoff.
- raise/tier: needs n>=20 at 150-250k on a model line. Only opus has any (22 joined, 12/20 PASS = 60%, fix n=15). Directionally lower, not significant, and units rarely dispatch there because the flag fires. Not readable; no per-model raise proposed. Sonnet/Gemini/GPT lines have n<8 in most cells.
- compact earlier: no drop inside buckets below the flag. Not triggered.
- Per-turn cost (tiebreak): opus median $0.095 (50-100k), $0.134 (100-150k), $0.184 (150-250k); cost per turn rises with context, favoring compacting at the flag.

## Continuity (Block B, one-chat proxy)
20 cases/arm sampled: 0/20 continuity loss after compaction for Buddy and for lead; handoff restart 1/10 Buddy (a peer resend, not memory loss), 0/20 lead. No difference detectable at n=20; not randomized. Evidence supports compact-in-place being at least as continuous as restart. Missing: owner-message ids and delivery provenance; 10+ more Buddy restart cases.

## Compaction failures
Latest 400 attempts (Nov 26 - Dec 18): 386 OK (96.5%), 7 failed (6 no-boundary, 1 turn-failed), 7 timeout (all queue timeouts). Claude 350 attempts / 13 fall-through; antigravity 50 / 1. The plan's "35/20/15" tally was not reproduced. Queue-timeout cause unexplained.

## Caveats
Merged units only (review-failed never-merged units excluded); context sampled at last meter before spawn; fix attribution is a 24h-rule proxy; cohorts not randomized.

## Missing data (asks, not built here)
- @usa: context snapshot at dispatch plus a stable dispatch-to-unit id; first-review records for unmerged units.
- @usa: compaction attempt start-to-finish trace and successor linkage.
- Re-read EXP20 when 150-250k has n>=20 on a second model line (needs a config trial; owner decision, not started).

Full reports: A.md and B.md appended below (commands used are in them).

---
# Appendix A
# EXP20 Block A

Window begins 2026-11-09 2:11 PM ET. Snapshot 2026-12-19 01:46 AM ET. 26,735 runner files, 816 created-as-lead transcripts. {'merged ledger rows': 2145, 'joined merged units': 745, 'ambiguous parents': 46, 'overlapping arms': 9}. Parse skips {}.

## 1. Lead context at dispatch

| Lead model | Context | Joined units | First-try PASS | Attributed fix within 24h |
|---|---|---:|---:|---:|
| claude-opus-5-5 | <50k | 39 | 25/33 (75.8%) | 1/22 (4.5%) |
| claude-opus-5-5 | 50–100k | 299 | 193/272 (71.0%) | 0/183 (0.0%) |
| claude-opus-5-5 | 100–150k | 297 | 205/282 (72.7%) | 1/203 (0.5%) |
| claude-opus-5-5 | 150–250k | 22 | 12/20 (60.0%) | not readable (n=15) |
| claude-sonnet-5-5 | <50k | 0 | not readable (n=0) | not readable (n=0) |
| claude-sonnet-5-5 | 50–100k | 7 | not readable (n=7) | not readable (n=5) |
| claude-sonnet-5-5 | 100–150k | 3 | not readable (n=3) | not readable (n=3) |
| claude-sonnet-5-5 | 150–250k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-argon-medium | <50k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-argon-medium | 50–100k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-argon-medium | 100–150k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-argon-medium | 150–250k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-carbon-medium | <50k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-carbon-medium | 50–100k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-carbon-medium | 100–150k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-carbon-medium | 150–250k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-neon-high | <50k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-neon-high | 50–100k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-neon-high | 100–150k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-neon-high | 150–250k | 0 | not readable (n=0) | not readable (n=0) |
| gemini-4-neon-medium | <50k | 4 | not readable (n=4) | not readable (n=4) |
| gemini-4-neon-medium | 50–100k | 38 | 29/38 (76.3%) | 0/24 (0.0%) |
| gemini-4-neon-medium | 100–150k | 22 | 15/22 (68.2%) | not readable (n=17) |
| gemini-4-neon-medium | 150–250k | 2 | not readable (n=2) | not readable (n=1) |
| gpt-6.2-sol[high] | <50k | 1 | not readable (n=1) | not readable (n=1) |
| gpt-6.2-sol[high] | 50–100k | 5 | not readable (n=5) | not readable (n=5) |
| gpt-6.2-sol[high] | 100–150k | 1 | not readable (n=1) | not readable (n=1) |
| gpt-6.2-sol[high] | 150–250k | 0 | not readable (n=0) | not readable (n=0) |
| gpt-6.2-sol[medium] | <50k | 0 | not readable (n=0) | not readable (n=0) |
| gpt-6.2-sol[medium] | 50–100k | 0 | not readable (n=0) | not readable (n=0) |
| gpt-6.2-sol[medium] | 100–150k | 0 | not readable (n=0) | not readable (n=0) |
| gpt-6.2-sol[medium] | 150–250k | 0 | not readable (n=0) | not readable (n=0) |
| gpt-6.3-astra[high] | <50k | 0 | not readable (n=0) | not readable (n=0) |
| gpt-6.3-astra[high] | 50–100k | 0 | not readable (n=0) | not readable (n=0) |
| gpt-6.3-astra[high] | 100–150k | 0 | not readable (n=0) | not readable (n=0) |
| gpt-6.3-astra[high] | 150–250k | 0 | not readable (n=0) | not readable (n=0) |
| gpt-6.3-astra[medium] | <50k | 2 | not readable (n=2) | not readable (n=2) |
| gpt-6.3-astra[medium] | 50–100k | 3 | not readable (n=3) | not readable (n=3) |
| gpt-6.3-astra[medium] | 100–150k | 0 | not readable (n=0) | not readable (n=0) |
| gpt-6.3-astra[medium] | 150–250k | 0 | not readable (n=0) | not readable (n=0) |

## 2. Dispatch after reset

| Arm | Joined units | First-try PASS | Attributed fix within 24h | Completed runway n / anchors | Median turns / hours |
|---|---:|---:|---:|---:|---:|
| ok compaction | 251 | 181/237 (76.4%) | 0/144 (0.0%) | 395/493 | 26 / 6.31 |
| handoff | 120 | 79/112 (70.5%) | 0/74 (0.0%) | 406/545 | 23 / 4.38 |
| neither | 365 | 239/344 (69.5%) | 2/267 (0.7%) | 0/0 | No reset anchor |

## 4. Per-turn cost

| Model | Context | Cost n | Mean / median USD | Cache-read ≥90% n | Mean / median USD |
|---|---|---:|---:|---:|---:|
| All | <50k | 1495 | $0.1742 / $0.1228 | 1032 | $0.1514 / $0.0880 |
| All | 50–100k | 11002 | $0.1592 / $0.0948 | 9110 | $0.1299 / $0.0874 |
| All | 100–150k | 11986 | $0.2243 / $0.1232 | 9705 | $0.1574 / $0.1122 |
| All | 150–250k | 1133 | $0.2141 / $0.1753 | 450 | $0.1692 / $0.1018 |
| claude-opus-5-5 | <50k | 1149 | $0.1932 / $0.1577 | 820 | $0.1618 / $0.1043 |
| claude-opus-5-5 | 50–100k | 9537 | $0.1660 / $0.1025 | 7915 | $0.1343 / $0.0960 |
| claude-opus-5-5 | 100–150k | 10558 | $0.2367 / $0.1337 | 8517 | $0.1649 / $0.1239 |
| claude-opus-5-5 | 150–250k | 680 | $0.2111 / $0.1840 | 110 | $0.2134 / $0.1733 |
| claude-sonnet-5-5 | <50k | 32 | $0.0301 / $0.0092 | 30 | $0.0233 / $0.0087 |
| claude-sonnet-5-5 | 50–100k | 689 | $0.0620 / $0.0483 | 668 | $0.0543 / $0.0466 |
| claude-sonnet-5-5 | 100–150k | 737 | $0.0866 / $0.0626 | 711 | $0.0725 / $0.0614 |
| claude-sonnet-5-5 | 150–250k | 70 | $0.1190 / $0.1003 | 66 | $0.0972 / $0.0976 |
| gemini-4-argon-medium | <50k | 155 | $0.1267 / $0.0753 | 44 | $0.2043 / $0.0387 |
| gemini-4-argon-medium | 50–100k | 248 | $0.2208 / $0.1309 | 90 | $0.3537 / $0.1258 |
| gemini-4-argon-medium | 100–150k | 215 | $0.2752 / $0.1907 | 83 | $0.3720 / $0.1239 |
| gemini-4-argon-medium | 150–250k | 103 | $0.3009 / $0.2496 | 55 | $0.2314 / $0.0939 |
| gemini-4-carbon-medium | <50k | 0 | not readable | 0 | not readable |
| gemini-4-carbon-medium | 50–100k | 0 | not readable | 0 | not readable |
| gemini-4-carbon-medium | 100–150k | 1 | not readable | 0 | not readable |
| gemini-4-carbon-medium | 150–250k | 0 | not readable | 0 | not readable |
| gemini-4-neon-high | <50k | 0 | not readable | 0 | not readable |
| gemini-4-neon-high | 50–100k | 0 | not readable | 0 | not readable |
| gemini-4-neon-high | 100–150k | 0 | not readable | 0 | not readable |
| gemini-4-neon-high | 150–250k | 2 | not readable | 1 | not readable |
| gemini-4-neon-medium | <50k | 129 | $0.1102 / $0.0458 | 110 | $0.0974 / $0.0345 |
| gemini-4-neon-medium | 50–100k | 414 | $0.1119 / $0.0699 | 326 | $0.0880 / $0.0543 |
| gemini-4-neon-medium | 100–150k | 421 | $0.1344 / $0.0821 | 344 | $0.0940 / $0.0643 |
| gemini-4-neon-medium | 150–250k | 275 | $0.2065 / $0.1016 | 215 | $0.1483 / $0.0930 |
| gpt-6.2-sol[high] | <50k | 13 | not readable | 13 | not readable |
| gpt-6.2-sol[high] | 50–100k | 43 | $0.0791 / $0.0739 | 43 | $0.0791 / $0.0739 |
| gpt-6.2-sol[high] | 100–150k | 27 | $0.1304 / $0.0902 | 25 | $0.1265 / $0.0902 |
| gpt-6.2-sol[high] | 150–250k | 2 | not readable | 2 | not readable |
| gpt-6.2-sol[medium] | <50k | 0 | not readable | 0 | not readable |
| gpt-6.2-sol[medium] | 50–100k | 0 | not readable | 0 | not readable |
| gpt-6.2-sol[medium] | 100–150k | 2 | not readable | 1 | not readable |
| gpt-6.2-sol[medium] | 150–250k | 0 | not readable | 0 | not readable |
| gpt-6.3-astra[high] | <50k | 13 | not readable | 13 | not readable |
| gpt-6.3-astra[high] | 50–100k | 53 | $0.3518 / $0.1998 | 50 | $0.3348 / $0.1854 |
| gpt-6.3-astra[high] | 100–150k | 19 | not readable | 18 | not readable |
| gpt-6.3-astra[high] | 150–250k | 1 | not readable | 1 | not readable |
| gpt-6.3-astra[medium] | <50k | 4 | not readable | 2 | not readable |
| gpt-6.3-astra[medium] | 50–100k | 18 | not readable | 18 | not readable |
| gpt-6.3-astra[medium] | 100–150k | 6 | not readable | 6 | not readable |
| gpt-6.3-astra[medium] | 150–250k | 0 | not readable | 0 | not readable |
## Definitions and missing data

- Dispatch is proxied by the earliest recorded creation of a child with a matching worktree basename, repository, squad and lane before merge, using the explicit `vs.parent` lead ID. Multiple candidate lead IDs are excluded. The dispatch join covers merged units only. Units that failed review and never merged are outside the denominator. A stable dispatch-to-unit ID, first review records for unmerged units, and review verdicts missing from the ledger are needed for a full-cohort estimate.
- Context is the last positive adapter-reported `contextTokens` at or before child creation, using the lead's observed model ID. The sample can lag the spawn, especially during multi-tool turns. A context snapshot captured at dispatch would eliminate this uncertainty. Bucket endpoints are lower-inclusive, upper-exclusive.
- First-try PASS uses known Boolean ledger verdicts. Fix outcomes are detected follow-ups. The ledger marks the **fix unit**, and its source rule looks for a prior merge in the same squad and lane within 24 hours. This read credits a fix to the original unit only when exactly one recorded predecessor fits that rule. Ambiguous predecessors and original units without 24 hours of follow-up are excluded from the fix denominator. An unflagged original means no attributable fix was observed. Explicit fix-to-original links and complete follow-up are needed to estimate true rates. Sparse cells also need more qualifying units.
- Reset cohorts use team-log timestamps and the same lead ID after compaction or the successor ID after handoff. Overlapping two-hour windows are excluded. Neither means no matching recorded reset in the preceding two hours. A complete timestamped handoff and compaction history is needed to verify this baseline. Cohort comparisons are descriptive and unadjusted for lead model, lane, or unit mix.
- Runway is measured from each reset timestamp to the next observed upward crossing of 150k in the same or successor lead transcript. Turns are completed turns in that interval. This holds the threshold fixed across providers and time. It is a transcript proxy for policy crossings. Completed-event medians exclude leads without a later observed crossing, including retired leads and leads with incomplete follow-up. Authoritative crossing events, lifecycle end states and a defined control anchor would support censoring-aware comparisons.
- Cost uses the cumulative `turn_done.costUsd` delta and the last context reading before the turn started. Turns without that reading or a valid cost delta are excluded. Cache-read-heavy means cache-read input tokens are at least 90% of reported input tokens summed across the turn. Missing provider cache counters limit that subset. Cost distributions are descriptive and include variation in idle gap, workload, and model mix.

## Reproduction

Run from the EXP20 worktree. The exact aggregation script is [read.py](read.py).

```bash
s="$HOME/.vibesquad/scratch/VibeSquad/per-exp20"
python "$s/read.py" > "$s/A.md"
node --input-type=module -e 'import { getUsage } from "./server/providers-catalog.mjs"; import os from "node:os"; const u=getUsage({home:os.homedir()+"/.vibesquad",noSyncGit:true}); console.log(JSON.stringify({compaction:u.compaction,postHandoffCost:u.postHandoffCost}));' > "$s/usage.json"
git diff --stat
```

The Python command generates the tables. This methods section and the usage cross-check are appended to its output. The data sources and turn/cost definitions follow EXP17 and EXP3.

The [raw getUsage snapshot](usage.json) returned 603 successful compaction attempts out of 687 across roles, with a median context drop from 152,586 to 11,002 tokens. The lead-only runway table uses timestamped team-log anchors matched to transcripts. The aggregate endpoint provides the cross-check and does not supply the dispatch or runway joins.

# Appendix B
# EXP20 Block B — continuity and compaction failures

## 3. Continuity in the next ten completed turns

| Role | Transition | Cases read | Distinct receiving agents | Already settled question asked again | Context explicitly re-sent | Open question carried forward | Any continuity loss |
|---|---|---:|---:|---:|---:|---:|---:|
| Buddy | OK compaction | 20 | 10 | 0 | 0 | 2 | 0/20 |
| Buddy | Handoff restart | 10 | 10 | 0 | 1 | 0 | 1/10 · not readable |
| Lead | OK compaction | 20 | 14 | 0 | 0 | 2 | 0/20 |
| Lead | Handoff restart | 20 | 20 | 0 | 0 | 0 | 0/20 |

The Buddy resend was a peer forwarding the same screenshot paths because the first send might have reached the retired Buddy. The sample yielded no confirmed owner resends. Lead results show no detected continuity losses in either arm. Twenty cases per arm, clustered compactions, and incomplete visibility into owner chat leave meaningful differences unresolved. Buddy is a proxy for a one-chat coordinator. Tracked Buddy restarts include provider switches, and lead handoffs include self-triggered transfers. These cohorts were neither randomized nor matched.

**Detector.** A case is one boundary. Count a repeat question when the agent asks for the same decision or fact already supplied before the boundary. Count a resend when a human or peer supplies materially unchanged context again and the text links the resend to lost or uncertain delivery. Record repeated unresolved asks separately, including declarative reminders of an outstanding choice. Ignore watch templates, system rebroadcasts, startup packets, paraphrases in progress updates, and messages that add new evidence. Each column counts cases with at least one qualifying incident. I reviewed the candidate questions and near-duplicate excerpts by hand, checking the surrounding transcript records for ambiguous matches. This is a high-specificity screen of recorded text. It can miss paraphrases, implicit resends, or context outside the retained window.

**Frame.** Fourteen days ending Dec 19 at 1:42 AM ET. OK metric plus same-agent `compacted` boundary within 30 seconds before the metric. Start after the compaction turn closes. A successor's creation label establishes the predecessor (`vs.restarted-from` for Buddy, `vs.handoff-from` for lead). Skip the successor's first completed turn as boot. Compare with the last 20 predecessor input/output records. Keep ten completed turns before another visible compaction and the cutoff. Sort and shuffle eligible anchor candidates with seed 20, screen in order, stop after 20 usable cases per arm. Cutoff and turn-completeness rules favor active sessions. The candidate extract includes all input/output records within the selected windows, and the shortlist uses completed-turn outputs for question candidates and same-direction word overlap for duplicate candidates.

| Role / arm | Anchors found | Sample | Screened exclusions |
|---|---:|---:|---|
| Buddy compact | 32 | 20 | 11 thin baseline or short follow-up |
| Buddy restart | 53 | 10 | 43 thin baseline or short follow-up, full candidate frame screened |
| Lead compact | 136 | 20 | 1 thin baseline or short follow-up |
| Lead restart | 209 | 20 | 5 thin baseline or short follow-up |

**Case references** use runner event sequences, with pre → post.

- Buddy compact case 7, `rn-c91c11b89f97` 847 → 952. The guest-art choice was open on both sides.
- Buddy compact case 9, `rn-5799c9782709` 959 → 989. The same open approval card was carried forward and later recognized as closed at 1174.
- Buddy restart case 27, `rn-84b6364d0c47` 1595/1607 → `rn-f61d3a354e5a` 41. Usa4 resent the same screenshot pointers in case the first delivery went to the retired Buddy.
- Lead compact case 35, `rn-c15e6f3bb537` 3085 → 3104. Two outstanding art decisions remained open.
- Lead compact case 50, `rn-80e3226a144f` 703 → 746. The lead carried forward the same pending approval as Buddy case 9, so this evidence overlaps across roles.
- Lead restart case 58, `rn-9ee49eeb0e51` 667/680 → `rn-80e3226a144f` 84. The predecessor discussed a failed live proof, and the observed baseline does not contain the later specific approval question. Case 60 reused a worker ID but the before/after reports concern different revisions. Case 65 replayed an automatic idle notification.

For the Buddy restart comparison, the missing data are at least ten more paired transcripts with usable before/after observations of the same length. For a claim about memory loss, also needed are linked owner-message IDs and delivery/replay provenance, including tool-mediated chats and sends.

## 5. Recent compaction failures

Latest 400 distinct `compact-step` metric rows as of the same cutoff, from Nov 26 at 8:50 AM ET through Dec 18 at 11:45 PM ET. Deduplication follows `server/providers-catalog.mjs:2267` (agent + timestamp) and reads both team and lane log paths. Provider comes from the runner's creation record. Lane uses the logged squad and lane, with source filename fallback for squad. Size is the logged **before** meter value, bucketed in decimal tokens. Claude accounts for 350 attempts and 13 fall-throughs (6 failed, 7 timeout). Antigravity CLI accounts for 50 attempts and one fall-through (failed).

The plan's approximate earlier tally of 35 fall-throughs, 20 failed and 15 timeouts was not reproduced in this window. I found **386 OK, 7 failed and 7 timeout**. The 14 fall-through markers are on those same 14 attempts. `server/compact-step.mjs:260` appends that marker to non-OK rows, and `server/compact-crossing.mjs:8` describes falling through into the handoff path. The metric records the compaction outcome, with no confirmation that the handoff finished. There were no logged still-over attempts in these 400.

All seven timeouts were queue timeouts, which indicates expiration before the compaction turn began. Six failures logged `no-boundary` and one `turn-failed`. The available reason codes do not establish why each turn lacked a boundary or why queue admission was delayed. A start-to-finish attempt/queue trace and successor linkage would be needed for causal attribution. Additionally, early skips and life-cap bypasses are outside the logged-attempt denominator. No provider, lane or bucket with zero observed attempts is rate-readable. Sparse rows need additional attempts in that same cell. The plan does not identify the earlier tally's exact date range or event query.

### Full breakdown

| Provider | Squad/lane | Context before attempt | n | OK | Fall-through marker | Failed | Timeout | Still over | Readability |
|---|---|---|---:|---:|---:|---:|---:|---:|---|
| All | All | All | 400 | 386 | 14 | 7 | 7 | 0 | readable |
| antigravity-cli | All | 150–<250k | 49 | 48 | 1 | 1 | 0 | 0 | readable |
| antigravity-cli | All | 250–<300k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| antigravity-cli | All | All | 50 | 49 | 1 | 1 | 0 | 0 | readable |
| antigravity-cli | efi/ui-screens | 150–<250k | 40 | 40 | 0 | 0 | 0 | 0 | readable |
| antigravity-cli | efi/ui-screens | 250–<300k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| antigravity-cli | efi/ui-screens | All | 41 | 41 | 0 | 0 | 0 | 0 | readable |
| antigravity-cli | team-9/auto-trader | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| antigravity-cli | team-9/auto-trader | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| antigravity-cli | vibesquad/android-app | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| antigravity-cli | vibesquad/android-app | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| antigravity-cli | vibesquad/boring-mode | 150–<250k | 2 | 1 | 1 | 1 | 0 | 0 | not readable |
| antigravity-cli | vibesquad/boring-mode | All | 2 | 1 | 1 | 1 | 0 | 0 | not readable |
| antigravity-cli | vibesquad/bug-chaser | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| antigravity-cli | vibesquad/bug-chaser | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| antigravity-cli | vibesquad/model-agnostic-ops | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| antigravity-cli | vibesquad/model-agnostic-ops | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| antigravity-cli | vibesquad/vibesquad | 150–<250k | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| antigravity-cli | vibesquad/vibesquad | All | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| claude | All | 150–<250k | 350 | 337 | 13 | 6 | 7 | 0 | readable |
| claude | All | All | 350 | 337 | 13 | 6 | 7 | 0 | readable |
| claude | efi/art-pipeline | 150–<250k | 14 | 14 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/art-pipeline | All | 14 | 14 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/audio | 150–<250k | 5 | 5 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/audio | All | 5 | 5 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/bugs | 150–<250k | 4 | 3 | 1 | 0 | 1 | 0 | not readable |
| claude | efi/bugs | All | 4 | 3 | 1 | 0 | 1 | 0 | not readable |
| claude | efi/content-breadth | 150–<250k | 10 | 10 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/content-breadth | All | 10 | 10 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/economy-balance | 150–<250k | 5 | 5 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/economy-balance | All | 5 | 5 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/efi | 150–<250k | 6 | 6 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/efi | All | 6 | 6 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/narrative | 150–<250k | 4 | 4 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/narrative | All | 4 | 4 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/platform-qa-security | 150–<250k | 10 | 10 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/platform-qa-security | All | 10 | 10 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/sim-core | 150–<250k | 8 | 7 | 1 | 0 | 1 | 0 | not readable |
| claude | efi/sim-core | All | 8 | 7 | 1 | 0 | 1 | 0 | not readable |
| claude | efi/ui-raid | 150–<250k | 17 | 17 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/ui-raid | All | 17 | 17 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/ui-screens | 150–<250k | 29 | 27 | 2 | 2 | 0 | 0 | readable |
| claude | efi/ui-screens | All | 29 | 27 | 2 | 2 | 0 | 0 | readable |
| claude | efi/ui-shell-hideout | 150–<250k | 10 | 10 | 0 | 0 | 0 | 0 | not readable |
| claude | efi/ui-shell-hideout | All | 10 | 10 | 0 | 0 | 0 | 0 | not readable |
| claude | team-9/auto-trader | 150–<250k | 6 | 5 | 1 | 0 | 1 | 0 | not readable |
| claude | team-9/auto-trader | All | 6 | 5 | 1 | 0 | 1 | 0 | not readable |
| claude | team-9/ledger | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-9/ledger | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-9/orders | 150–<250k | 1 | 0 | 1 | 0 | 1 | 0 | not readable |
| claude | team-9/orders | All | 1 | 0 | 1 | 0 | 1 | 0 | not readable |
| claude | team-9/proof | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-9/proof | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-9/screener | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-9/screener | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-9/team-9 | 150–<250k | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| claude | team-9/team-9 | All | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| claude | team-babybets/determinism | 150–<250k | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| claude | team-babybets/determinism | All | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| claude | team-babybets/leaderboard | 150–<250k | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | team-babybets/leaderboard | All | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | team-babybets/netcode | 150–<250k | 4 | 4 | 0 | 0 | 0 | 0 | not readable |
| claude | team-babybets/netcode | All | 4 | 4 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/3d-floor-tables | 150–<250k | 5 | 5 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/3d-floor-tables | All | 5 | 5 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/art-direction-2 | 150–<250k | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/art-direction-2 | All | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/back-room-games | 150–<250k | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/back-room-games | All | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/card-poker-games | 150–<250k | 5 | 5 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/card-poker-games | All | 5 | 5 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/core-multiplayer | 150–<250k | 6 | 5 | 1 | 1 | 0 | 0 | not readable |
| claude | team-back-room-games/core-multiplayer | All | 6 | 5 | 1 | 1 | 0 | 0 | not readable |
| claude | team-back-room-games/pit-racebook-games | 150–<250k | 4 | 4 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/pit-racebook-games | All | 4 | 4 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/table-ui-hud | 150–<250k | 12 | 12 | 0 | 0 | 0 | 0 | not readable |
| claude | team-back-room-games/table-ui-hud | All | 12 | 12 | 0 | 0 | 0 | 0 | not readable |
| claude | team-drat/core-2 | 150–<250k | 9 | 9 | 0 | 0 | 0 | 0 | not readable |
| claude | team-drat/core-2 | All | 9 | 9 | 0 | 0 | 0 | 0 | not readable |
| claude | team-drat/drat | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-drat/drat | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-drat/engine | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-drat/engine | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-drat/import | 150–<250k | 5 | 4 | 1 | 0 | 1 | 0 | not readable |
| claude | team-drat/import | All | 5 | 4 | 1 | 0 | 1 | 0 | not readable |
| claude | team-drat/spend-insights | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-drat/spend-insights | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-drat/ux | 150–<250k | 6 | 5 | 1 | 0 | 1 | 0 | not readable |
| claude | team-drat/ux | All | 6 | 5 | 1 | 0 | 1 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/collection-recon | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/collection-recon | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/conflict-scanner | 150–<250k | 10 | 10 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/conflict-scanner | All | 10 | 10 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/contracts | 150–<250k | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/contracts | All | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/coop-nola | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/coop-nola | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/dlc-areas | 150–<250k | 4 | 3 | 1 | 0 | 1 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/dlc-areas | All | 4 | 3 | 1 | 0 | 1 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/economy-glue | 150–<250k | 12 | 12 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/economy-glue | All | 12 | 12 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/faction-war | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/faction-war | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/grounded | 150–<250k | 6 | 6 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/grounded | All | 6 | 6 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/immersion | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/immersion | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/merc-sim-game | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/merc-sim-game | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/packaging | 150–<250k | 8 | 8 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/packaging | All | 8 | 8 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/server-spike | 150–<250k | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/server-spike | All | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/stalker-2-benius-grand-adventure | 150–<250k | 5 | 5 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/stalker-2-benius-grand-adventure | All | 5 | 5 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/verify | 150–<250k | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | team-stalker-2-benius-grand-adventure/verify | All | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/android-app | 150–<250k | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/android-app | All | 3 | 3 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/art-direction | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/art-direction | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/boring-mode | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/boring-mode | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/bug-chaser | 150–<250k | 21 | 21 | 0 | 0 | 0 | 0 | readable |
| claude | vibesquad/bug-chaser | All | 21 | 21 | 0 | 0 | 0 | 0 | readable |
| claude | vibesquad/conference | 150–<250k | 1 | 0 | 1 | 1 | 0 | 0 | not readable |
| claude | vibesquad/conference | All | 1 | 0 | 1 | 1 | 0 | 0 | not readable |
| claude | vibesquad/desk | 150–<250k | 4 | 4 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/desk | All | 4 | 4 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/forge-host | 150–<250k | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/forge-host | All | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/model-agnostic-ops | 150–<250k | 12 | 10 | 2 | 2 | 0 | 0 | not readable |
| claude | vibesquad/model-agnostic-ops | All | 12 | 10 | 2 | 2 | 0 | 0 | not readable |
| claude | vibesquad/perfection | 150–<250k | 10 | 10 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/perfection | All | 10 | 10 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/playtest-overlay | 150–<250k | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/playtest-overlay | All | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/release-desk | 150–<250k | 6 | 6 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/release-desk | All | 6 | 6 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/storybook | 150–<250k | 6 | 6 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/storybook | All | 6 | 6 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/ui-bois | 150–<250k | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/ui-bois | All | 2 | 2 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/usage | 150–<250k | 8 | 8 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/usage | All | 8 | 8 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/vibesquad | 150–<250k | 9 | 9 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/vibesquad | All | 9 | 9 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/wiki | 150–<250k | 1 | 1 | 0 | 0 | 0 | 0 | not readable |
| claude | vibesquad/wiki | All | 1 | 1 | 0 | 0 | 0 | 0 | not readable |

### Reproduction

Commands below run from the linked worktree or the managed scratch directory, as indicated. The extraction scripts and candidate shortlist are in that scratch directory. The machine cutoff in the script is UTC. The JSONL window extract contains internal transcript text.

```bash
vs who lead
vs scratch create per-exp20
git log --all --oneline -- docs/PLAN_PER_EXP20_CONTEXT_CAP.md
head -50 ~/projects/VibeSquad/docs/PLAN_PER_EXP20_CONTEXT_CAP.md
sed -n '215,280p' server/compact-step.mjs
sed -n '2267,2302p' server/providers-catalog.mjs
sed -n '4449,4473p' server/providers-catalog.mjs
rg -n 'emit|fall.through|timeout|failed|event' server/compact-{step,crossing}.mjs | head -50
rg -n 'restart-from|handoff-from|buddy-restart' server/brainstorm.mjs | head -30
cd ~/.vibesquad/scratch/VibeSquad/per-exp20 || exit
python extract.py | tee counts.txt
python candidates.py > candidates.txt
wc -l failure.md sample.jsonl
sed -n '1,100p' candidates.txt
sed -n '101,240p' candidates.txt | head -120
grep '| readable |' failure.md | head -35
sha256sum sample.jsonl
```

The plan was available in the shared checkout and absent from the worker branch. Its read and all Git operations were read-only.

## Block 4 · after compact-first (48h + to date)

Pooled across local squads. From Dec 19 at 6:42:40 AM ET (`66ce4121`) to Dec 30 at 1:18:55 AM ET. The exact 48h subtotal ends Dec 21 at 6:42:40 AM ET and overlaps the daily rows. Dec 19 and Dec 30 are partial ET dates. Compaction columns show OK / failed / timeout / still-over.

| ET date or window | Flag / threshold | Provider capped | Other | Handoffs | Claude lead | Gemini / Antigravity lead |
|---|---:|---:|---:|---:|---:|---:|
| Dec 19 | 0 | 1 | 11 | 12 | 34/1/0/0 | 9/0/0/1 |
| Dec 20 | 0 | 0 | 16 | 16 | 9/1/0/0 | 30/0/0/0 |
| Dec 21 | 0 | 2 | 19 | 21 | 33/3/0/0 | 2/0/0/0 |
| Dec 22 | 0 | 0 | 21 | 21 | 49/5/0/0 | 0/0/0/0 |
| Dec 23 | 0 | 0 | 9 | 9 | 30/3/1/0 | 0/0/0/0 |
| Dec 24 | 0 | 0 | 10 | 10 | 42/3/0/0 | 0/0/0/0 |
| Dec 25 | 0 | 0 | 21 | 21 | 54/0/0/0 | 5/0/0/0 |
| Dec 26 | 2 | 5 | 12 | 19 | 72/0/0/0 | 18/0/0/0 |
| Dec 27 | 1 | 0 | 2 | 3 | 64/0/0/0 | 22/0/0/0 |
| Dec 28 | 4 | 0 | 0 | 4 | 24/0/0/0 | 13/0/0/0 |
| Dec 29 | 4 | 0 | 1 | 5 | 7/0/0/0 | 1/0/0/0 |
| Dec 30 | 0 | 0 | 0 | 0 | 0/0/0/0 | 0/0/0/0 |
| 48h | 0 | 3 | 30 | 33 | 43/2/0/0 | 41/0/0/1 |
| Full | 11 | 8 | 122 | 141 | 418/16/1/0 | 100/0/0/1 |

- Count `compact-step lead` metric rows from `~/.vibesquad/logs/*.jsonl` and `~/.vibesquad/teams/*/log.jsonl` once per agent and timestamp, following `readCompactStepEvents` in `server/providers-catalog.mjs`. Resolve provider from the first creation row in `~/.vibesquad/runner/{agents,agents-archive}/<agent>.jsonl`. All 536 attempts resolved. The first Claude OK was `rn-0a0345abe3f2` at 7:02:45 AM ET in `logs/vibesquad--drawing-board.jsonl`.
- Count completed lead replacements from the same logs, including hub successor entries, deduped by lane, timestamp and first 60 text characters. Exclude test refs and plan transfers. Threshold was ten `auto-250` and one `hard-300`. Other was 59 self, 54 turn rotation, four owner, three Overlord and two Buddy. The capped example is `rn-e294498aae33 → rn-e9f1570dec53` at 10:48:50 AM ET in `logs/efi--ui-screens.jsonl`. Its cap metric two seconds earlier flags the attempt, and the successor row supplies the count.
- Fall-through is a metric marker. All 18 non-OK rows carried it. It records the fallback path rather than completion of a matching handoff. The data cannot establish coverage for rotated or absent logs or isolate the effect of compact-first from changes in lead activity and rotation.
- A2 reported 6.0 handoffs and 17.9 compactions/day on Dec 5–12, and 27.0 handoffs and zero compactions/day in the handoff-only window. Reapplying the Block 4 filter to those ET dates, through the same deployment cutoff, gives 49 handoffs and 145 attempts over 8 days, then 184 handoffs and zero attempts over 6.28 days. The reported and recounted baselines support the same direction.

**Reading.** Compact-first resolved 518/536 attempts (96.6%) in place. Fall-through was 3/87 (3.4%) at 48h and 18/536 (3.4%) to date, split 17/435 Claude (3.9%) and 1/101 Gemini / Antigravity (1.0%) to date.
Handoffs fell from the reported 27.0/day to 16.5/day at 48h and 13.1/day to date, still above 6.0/day. Compaction returned at 43.5 and 49.7 attempts/day respectively.

Recount command (Python 3.11+):

```bash
python3 - <<'PY'
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo
import json, re

home = Path.home() / ".vibesquad"
et = ZoneInfo("America/New_York")
start, split, end = map(datetime.fromisoformat, (
    "2026-12-19T11:42:40+00:00", "2026-12-21T11:42:40+00:00",
    "2026-12-30T06:18:55+00:00"))
compact, handoff = set(), set()
counts = defaultdict(Counter)
markers = Counter()
triggers = Counter()
gaps = Counter()
last = {}
logs = sorted((home / "logs").glob("*.jsonl")) + sorted((home / "teams").glob("*/log.jsonl"))
for path in logs:
    for line in path.open():
        try:
            row = json.loads(line)
            ts = datetime.fromisoformat(row["ts"].replace("Z", "+00:00"))
        except (ValueError, KeyError, AttributeError, TypeError):
            gaps["unparseable log rows (all dates)"] += 1
            continue
        if not start <= ts < end:
            continue
        msg = row.get("text", "")
        day = ts.astimezone(et).date().isoformat()
        windows = (day, "Full", "48h") if ts < split else (day, "Full")
        if row.get("type") == "metric" and msg.startswith("compact-step lead "):
            agent, outcome = re.search(r"agent=(\S+).*?outcome=(\S+)", msg).groups()
            if (agent, ts) in compact:
                continue
            compact.add((agent, ts))
            provider = "unknown"
            for folder in ("agents", "agents-archive"):
                file = home / "runner" / folder / (agent + ".jsonl")
                if file.is_file():
                    with file.open() as source:
                        creation = json.loads(source.readline())
                    if creation.get("type") == "created":
                        provider = creation.get("provider", "unknown")
                        break
            if provider in {"agy", "antigravity-cli", "antigravity", "gemini", "gemini-cli"}:
                provider = "Gemini/agy"
            markers[(outcome, "falling through to handoff" in msg)] += 1
            key = (provider, outcome)
            last["compact"] = max(ts, last.get("compact", ts))
        elif row.get("type") == "handoff" and (
            re.match(r"^lead rn-[\w-]+ -> rn-[\w-]+ ", msg)
            or (row.get("agent") == "Overlord" and "successor spawned (trigger=" in msg)
        ):
            if any("/vs-test-tmp/" in str(ref) for ref in row.get("refs", [])):
                continue
            identity = (row.get("lane"), ts, msg[:60])
            if identity in handoff:
                continue
            handoff.add(identity)
            match = re.search(r"\(trigger=([^)]*)\)", msg)
            trigger = match[1] if match else "unknown"
            triggers[trigger] += 1
            key = ("handoff", "capped" if trigger == "capped" else
                   "threshold" if re.match(r"^(flag|soft|auto|hard)(-|$)", trigger)
                   else "other")
            last["handoff"] = max(ts, last.get("handoff", ts))
        else:
            continue
        for window in windows:
            counts[window][key] += 1

print("files", len(logs), "gaps", gaps, "triggers", triggers, "last", last)
for period in sorted(counts):
    print(period, dict(sorted(counts[period].items())))
print("fall-through markers", markers)
PY
```
