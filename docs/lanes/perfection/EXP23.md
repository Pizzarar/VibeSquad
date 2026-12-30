# EXP23 · Lead self-handoff and turn rotation

**Lean · keep.** Keep turn-count rotation retired and the 150k wrap-up instruction removed. The relevant knobs were `LEAD_TURN_HANDOFF_DEFAULT` in `server/lead-thresholds.mjs` and the rotation and soft-flag branches of `evaluateLead` in `server/lead-handoff.mjs`. The remaining discretionary entry point is `checkLeadSelfHandoff` in that file. The audit supports keeping its healthy-lead check.

## Reading

- At least 45 of 54 rotations (83%) had a recent normal turn and context below 150k. The historical 80-turn rule alone could replace a lead under those conditions.
- Fifteen of 20 sampled self-handoffs were rule-driven, including one explicit owner transfer. Six of 20 look avoidable on the available evidence, and another below-150k lead had an unclear motive.
- First successor turns averaged $0.496 across 134 priced handoffs, totaling $6.16/day observed. Rotation and the 150k wrap-up instruction were removed before the end of the window.

## Method

Reused the EXP20 Block 4 filter (`63fd66e67`) on local Squad logs. The window is Dec 19 at 6:42:40 AM ET through Dec 30 at 1:18:55 AM ET, end exclusive (10.775 days). Scan `~/.vibesquad/logs/*.jsonl` and `~/.vibesquad/teams/*/log.jsonl` for completed lead replacements, including Overlord successor rows. Skip test refs under `/vs-test-tmp/` and dedupe on lane, timestamp and the first 60 text characters. Count the logged trigger. Join predecessor and successor IDs to `~/.vibesquad/runner/{agents,agents-archive}/<rn>.jsonl`.

Chronologically sort the 59 self rows by timestamp then predecessor ID and take the midpoint of each of 20 equal-width rank bins (zero-based index `floor((i + 0.5) * 59 / 20)`). Prefer the logged reason, then the successor's captured Judgment and predecessor records. Match the literal historical `SOFT_FLAG_NUDGE` in the predecessor's last 15 minutes. Use the latest pre-handoff context-bearing runner event, either `usage.contextTokens` or `compacted.after`. This is the last recorded context, which may differ from the earlier crossing that started the handoff. Count a provider switch as a motive only when the handoff evidence says so.

Charge only the successor's first `turn_done.costUsd`, including any work it did that turn. Means use records with numeric cost. Totals and daily rates use recorded costs across the full window. Seven legacy hub rows had no resolvable runner pair in the join, so their costs are unknown. These are runner-recorded costs, and the daily rate is an observed subtotal. Rotated or missing logs can reduce coverage.

## What shipped

- `3337b092e` implemented idea-3051, merged via `6463c2e92` and verified live in the Dec 20 4:50 PM ET server-start stamp. In that tree, `server/token-watch.mjs:284` calls the coordinator on roster and agent updates. `server/lead-handoff.mjs:387` reads the runner's completed-turn counter, with explicit override and test-label paths. At lines 2172–2175 the check was `turnHandoff > 0 && turns >= turnHandoff`. The default was 80 completed turns. Precedence was `VS_LEAD_TURN_HANDOFF`, Squad `leadTurnHandoff`, global `leadTurnHandoff`, then default. Zero disabled it.
- When due, rotation bypassed compact-first (line 2312). The rotation branch (line 2449) ran after capped and higher token-stage handling. It checked existing claims and successors. A regular active lead needed an idle turn boundary and a packet, with a write instruction if needed. One Chat used chips and waited for idle. The stale-predecessor path could bypass the packet/idle wait. The coordinator stamped the rotation and spawned the successor with `trigger=turn-rotation`. No minimum token count or degradation signal was required.
- The last observed rotation was Dec 25 at 9:04:21 PM ET, `rn-25b5bd8cd30e → rn-f8ed81d17286`. `591988e39` set the default to zero, with the first-parent change in `758a0fec1` on Dec 26 at 12:23 PM ET. The Dec 26 12:34 PM ET server-start stamp `a3754443b` already has default zero. The observed stop predates that stamp.
- `ea22d8580` retired the rotation path and `82b44600e` removed the ~150k wrap-up instruction and re-nudge loop. Both are in the `f9b2afaa9` merge, verified live Dec 27 at 12:17 PM ET. The decline to 3–5/day overlaps those changes. Rotation was already at zero on Dec 26, and aggregate counts cannot isolate the later changes from activity levels or establish causality.

## Daily distribution

| ET date | Self | Rotation | All lead handoffs |
|---|---:|---:|---:|
| Dec 19 (partial) | 9 | 0 | 12 |
| Dec 20 | 6 | 9 | 16 |
| Dec 21 | 5 | 14 | 21 |
| Dec 22 | 8 | 13 | 21 |
| Dec 23 | 4 | 5 | 9 |
| Dec 24 | 5 | 5 | 10 |
| Dec 25 | 11 | 8 | 21 |
| Dec 26 | 10 | 0 | 19 |
| Dec 27 | 1 | 0 | 3 |
| Dec 28 | 0 | 0 | 4 |
| Dec 29 | 0 | 0 | 5 |
| Dec 30 (partial) | 0 | 0 | 0 |
| **Total** | **59** | **54** | **141** |

## First successor turn cost

| Logged trigger | Priced / total | Mean USD | Observed USD | USD/day |
|---|---:|---:|---:|---:|
| Self | 56/59 | 0.6295 | 35.2540 | 3.2718 |
| Turn rotation | 54/54 | 0.4622 | 24.9575 | 2.3162 |
| Auto-250 | 10/10 | 0.1173 | 1.1732 | 0.1089 |
| Hard-300 | 1/1 | 0.5309 | 0.5309 | 0.0493 |
| Capped | 8/8 | 0.2835 | 2.2680 | 0.2105 |
| Overlord | 3/3 | 0.3145 | 0.9436 | 0.0876 |
| Buddy | 2/2 | 0.6455 | 1.2909 | 0.1198 |
| Owner | 0/4 | — | — | — |
| **Total** | **134/141** | **0.4957** | **66.4181** | **6.1640** |

| Sampled self-handoff motive | Priced / sampled | Mean USD |
|---|---:|---:|
| Rule-driven | 15/15 | 0.6750 |
| Context high at compaction fall-through | 1/1 | 0.2289 |
| Proactive context below 150k | 1/1 | 0.8460 |
| Wedged | 0/0 | — |
| Provider switch as stated motive | 0/0 | — |
| Unclear | 2/3 | 0.3447 |

## Self-handoff sample

| ET date | Predecessor → successor | Context tokens | First turn USD | Motive | Evidence |
|---|---|---:|---:|---|---|
| Dec 19 | rn-e65db131df26 → rn-71ff23ae3ed6 | 156,467 | 0.5299 | Unclear | Hub42 packet covers rollout and the next suite. No motive stated. |
| Dec 19 | EFI ord6 → ord7 | — | — | Unclear | EFI ord6 → ord7. Legacy hub row lacks runner IDs and a reason. |
| Dec 19 | rn-0a0345abe3f2 → rn-460b22a800f7 | 125,347 | 0.1596 | Unclear | Dra2 packet covers Wireframe Station and a pending restart. |
| Dec 20 | rn-3735f286f151 → rn-b1ff09823993 | 155,804 | 0.2289 | Context high | Bug53 packet covers zero-drain restarts. A 150,241-token compact-life-cap event preceded the wrap-up instruction and provider change. |
| Dec 20 | rn-e779943fa6f3 → rn-8015dbcc593a | 160,726 | 0.0825 | Rule-driven | Stu12 packet covers One Chat. Wrap-up instruction preceded the provider change. |
| Dec 21 | rn-fd27bf1cc003 → rn-784f6ec99d76 | 164,491 | 0.5235 | Rule-driven | Des31 packet covers the watched release suite. Wrap-up instruction. |
| Dec 21 | rn-43b546080596 → rn-6462e276be75 | 50,339 | 0.5760 | Rule-driven | Hub52 packet covers restart and Wave 1. Wrap-up instruction plus runner compaction 160,064 → 11,405. |
| Dec 22 | rn-140d031e9da3 → rn-1c0d29ea8a30 | 47,316 | 0.5108 | Rule-driven | Des35 packet covers a pending push. Wrap-up instruction plus runner compaction 154,119 → 10,997. |
| Dec 22 | rn-c5895cf461f0 → rn-cf6a4e018682 | 157,699 | 0.7743 | Rule-driven | Des37 packet covers Desk freeze and outstanding reviews. Wrap-up instruction. |
| Dec 23 | rn-a7441ea2735b → rn-a7e92ea0df03 | 160,279 | 0.3264 | Rule-driven | Desk8 packet covers One Decide and Timeline. Wrap-up instruction. |
| Dec 23 | rn-6e1d1aaf67f6 → rn-74c10e26ec61 | 100,331 | 0.7121 | Rule-driven | Hub62 packet covers final mock pages. Wrap-up instruction, followed by a stated intent to hand off after checking a live issue. |
| Dec 24 | rn-a60247f6bb45 → rn-484667858781 | 63,300 | 0.5392 | Rule-driven | Hub67 packet covers the 15-page preview. Wrap-up instruction plus runner compaction 155,121 → 10,653. |
| Dec 24 | rn-84a14479329b → rn-7b87c454809d | 53,714 | 0.8838 | Rule-driven | Hub71 packet covers Map and Donut. Wrap-up instruction, no-boundary failure in the judgment, and runner compaction 160,089 → 10,820. |
| Dec 25 | rn-836c09d6293d → rn-4f2cf701363a | 158,116 | 0.6709 | Rule-driven | And6 packet covers Android 0.5. Wrap-up instruction. |
| Dec 25 | rn-6cf5e46e1fdd → rn-9b5570b4e3c2 | 163,580 | 1.3158 | Rule-driven | Bug65 packet covers merges held for 0.5. Wrap-up instruction. |
| Dec 25 | rn-9b5570b4e3c2 → rn-22ecfe4848c3 | 162,184 | 0.3426 | Rule-driven | Bug66 packet covers the running batch suite. Wrap-up instruction preceded the provider change. |
| Dec 26 | rn-043f5f1e4409 → rn-8c0a048f0ebb | 154,225 | 0.5099 | Rule-driven | And8 packet covers Android polish. Wrap-up instruction. |
| Dec 26 | rn-559494d6710b → rn-66cc6db82cc6 | 155,001 | 1.5701 | Rule-driven | Sol4 packet covers saved ideas. Wrap-up instruction. |
| Dec 26 | rn-200bb6c031b5 → rn-8a05389fb652 | 121,760 | 0.8460 | Proactive context | QA11 reason cites context >111k and a clean stopping point before T5a. Provider changed on takeover. |
| Dec 26 | rn-2438510adc42 → rn-ecf12aa56d34 | 226,383 | 0.7870 | Rule-driven | Sim13 reason and judgment both say the owner requested wrap-up and lane transfer. |

## Potentially avoidable

**Rotation · 45/54 (83.3%).** A conservative proxy required the last recorded context to be positive and below 150k and the last pre-handoff `turn_done` to say `end_turn` within one hour. Fifty-one rotations had context below 150k. The other six below the cutoff did not meet this recency or stop-reason proxy. This is evidence of ongoing normal turns, with no claim about unlogged lead state, quality, or realized savings.

- `rn-9e993f179c34`, `rn-b1ff09823993`, `rn-4571b1a555e9`, `rn-8015dbcc593a`, `rn-45514f6761cc`, `rn-32ab4a520b7a`, `rn-ff4b9349bca1`, `rn-eb9bd7118483`, `rn-9887584fdd2d`
- `rn-a556f9fb26d2`, `rn-43c59717564a`, `rn-f750f74f9ad6`, `rn-94ef09906d46`, `rn-605b3f953538`, `rn-d2ab696b61cc`, `rn-e09f9208dcbf`, `rn-059bfbb10889`, `rn-2fd0f92c1d49`
- `rn-6462e276be75`, `rn-ead3f2eb875d`, `rn-4edcfa297b67`, `rn-715216ba86b6`, `rn-b267257e8aa0`, `rn-301fb8d6673f`, `rn-a08ef237d4f4`, `rn-f6ac21d81453`, `rn-a32324efaeb5`
- `rn-fd55c09e8da9`, `rn-a0b3ff5ed8cd`, `rn-1c0d29ea8a30`, `rn-d9aacf9a0fc5`, `rn-8c91fbe41e2d`, `rn-ce5f22a3cf00`, `rn-bdf69504a4cd`, `rn-be0ab26f60d5`, `rn-74c10e26ec61`
- `rn-3ac09728f3b8`, `rn-03fc83163f84`, `rn-1e164a52a168`, `rn-4384acb88bc4`, `rn-1e01c81e15e7`, `rn-b650b232d067`, `rn-d44bcdd02fa4`, `rn-defb2d99ffee`, `rn-25b5bd8cd30e`

**Self sample · 6/20 (30%).** Five had the historical wrap-up instruction and context below 150k at handoff (`rn-43b546080596`, `rn-140d031e9da3`, `rn-6e1d1aaf67f6`, `rn-a60247f6bb45`, `rn-84a14479329b`). The sixth explicitly cited a clean stopping point with context below 150k (`rn-200bb6c031b5`). Their first successor turns cost $4.07 combined. `rn-0a0345abe3f2` also had context below 150k and stays unclear. The sample does not establish a census of avoidable self-handoffs.
