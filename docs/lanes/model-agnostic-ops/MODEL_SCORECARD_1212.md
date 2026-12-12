# Model scorecard (block S2 of docs/PLAN_MODEL_ROUTING_STUDY_1212.md), 12-12

Scope: per model x role, from VS history: runs, first-try review PASS (writers), rework, review findings per run (c/M/m),
reviewer misses, $/run, peak context, cap hits. Sources are the runner agent records (23,531 runs on disk), the team logs
(3,486 verdict lines, 11-01 to 12-12) and the perfection EXP docs. Any cell with fewer than 5 runs is marked **thin**.

Re-run: `python3 -I docs/lanes/model-agnostic-ops/scripts/model_scorecard.py` (read-only, about 6 s). The script
docstring has the definitions. The generated tables are in the Appendix below, unedited.

## Headline (routing-relevant rows)

Sources: `L` = this script's log instrument (first review verdict per worktree). `E` = merge-subject instrument from
the EXP docs: first-try is `reviewRounds <= 1`, fam = fix-after-merge (`EXP6.md:11`). That one is valid only for the
VibeSquad repo.

| model | role | runs (L) | first-try PASS | fix-after-merge (E) | first-review c/M/m (L) | median $/run (L) | notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Gemini 4 Neon (agy) | Implement | 280 | L 88% (113 units; 87% VS repo); E .60 n50 (EXP13), .53 n121 (SUBS_1211) | 2/50 (EXP13), 5/121 (SUBS) | .03/.42/1.66 | 1.17 | L and E disagree, see caveat 1 |
| Gemini 4 Carbon (agy) | Implement | 132 | L 90% (42); E .79 n29 (EXP13), .69 n48 (SUBS) | 0/29, 2/48 | .00/.40/1.81 | 2.35 | largest diffs (median 397 LOC) |
| Gemini 3.8 Flash (agy) | Implement | 371 | L 92% (242, 227 of them game repos); E .74 n42 (SUBS) | 2/42 | .03/.15/.74 | 0.90 | small units on game repos |
| Gemini 4 Argon (agy) | Implement | 24 | E .50 server n10, .78 ui n9* (EXP10) | 10% | - | 0.51 | retired arm |
| Gemini 4 Neon (agy) | Review | 1,782 / 1,726 verdicts | PASS rate 75% | 1.4% n141 (EXP12) | .16/.46/1.22 per verdict | 0.58 | PASS later overturned 269/1295 (21%), same tip 12 (0.9%) |
| Gemini 4 Argon (agy) | Review | 810 / 230 | 80% | - | .17/.28/.56 | 0.42 | overturned 49/185, same tip 3 |
| Gemini 3.8 Flash (agy) | Review (mechanical) | 145 / 110 | 92% | - | .07/.05/.21 | 0.11 | overturned 31/102, same tip 0 |
| Gemini 3.8 Flash (agy) | Pre-check | 89 | no verdict line (1 parsed) | - | - | 0.29 | quality not measurable from logs |
| Gemini 4 Neon (agy) | UX Review | 5 **thin** / 3 verdicts | 33% | - | 0/1/2.3 | 1.15 | |
| Gemini 4 Argon / Neon (agy) | Lead | 108 / 27 | no quality metric | - | - | 6.47 / 6.58 | EXP8 lead proxy not computed per model |
| Gemini 4 Argon / Neon (agy) | Buddy | 81 / 20 | no quality metric | - | - | 1.06 / 4.82 | |
| Gemini 4 Argon / Neon (agy) | Art Director | 105 / 43 | 2 verdicts **thin** | - | - | 0.13 / 0.32 | |
| DeepSeek v4 Pro (opencode) | Work Order (Implement) | 379 | L 66% (83 units); E .54 n50 (SUBS), .69 n55 (EXP6) | 2/50, 2/55 | .34/.65/1.45 | 0.26 | highest critical rate per first review; drops to .45 on diffs over 3 files (EXP6_VALUE_READ:74-77); 15% never started |
| DeepSeek Flash (opencode) | Mechanical | 82 | L 90% (21); E .92 n25 (SUBS) | 0/25 | .05/.10/.29 | 0.01 | |
| DeepSeek (any) | Review / UX / Pre-check / Planner / Lead / Buddy / Art | **0** | - | - | - | - | never routed |
| GPT / codex | any | **1 record, 0 turns** | - | - | - | - | never run (GPT_CENSUS_1211); agy gpt-* 0 runs |
| Claude Sonnet 5.5 | Implement | 2,290 | L 68% (509; 57% VS repo); E .57 n463 (SUBS) | 22/463 (4.8%) | .20/.61/1.58 | 0.55 | baseline |
| Claude Opus 5.5 | Implement (Tier A heavy) | 932 | L 67% (237); E .44 n199 (SUBS) | 5/199 | .20/.58/1.48 | 2.57 | |
| Claude Haiku 5.5 | Implement | 305 | L 89% (175, game repos: VS repo 3 **thin**); E .78 n32 (SUBS) | 2/32 | .02/.14/.93 | 0.05 | |
| Claude Sonnet 5.5 | Review | 761 / 638 | 90% | 7.1% n28 (EXP12) | .03/.27/1.23 | 0.26 | overturned 85/577, same tip 5 |
| Claude Opus 5.5 | Review | 431 / 266 | 77% | - | .06/.42/2.32 | 0.78 | overturned 60/207, same tip 15 (7.2%, highest) |
| Claude Opus 5.5 | UX Review | 252 / 132 | 53% | - | .02/.65/2.57 | 1.60 | only model with UX Review data |
| Claude Opus 5.5 | Lead / Buddy | 518 / 238 | no quality metric | - | - | 7.21 / 2.12 | |
| Claude via agy (agy-claude) | Implement | 87 | L 60% Sonnet n15, 40% Opus n5 **thin** | - | - | unknown | pricing.mjs has no row, so cost reads 0; burned a 5h window in 23 min (SUBS) |

Cap hits (per provider account, not per model):
- agy-claude: 4 `capped for N min`, 10 quota respawns.
- opencode: 11 `capped` (upstream "Internal service failure", not quota).
- `limits.jsonl` samples at 100% (distinct reset windows): agy 5h 2, agy weekly 1, agy `claude-gpt` 5h 3, claude 5h 2.
- The agy weekly hit is the Gemini cap of 12-06, which held Gemini for 6 days (SUBS_1211).
- At an agy turn cap of 6, 55.8% of Gemini spawns queued; at 12 it was 16.4% (EXP12).
- `claude-gpt` is the bucket agy GPT models would share with agy-claude. It already hit 100% three times without any GPT runs.

## Thin cells that matter for routing (drives S3)

Ordered by how much a routing decision depends on them:
1. **GPT (codex or agy gpt-*) in every role.** There are 0 runs, so nothing to compare. A codex row in S4 needs S3 data
   (Implement, Review, Pre-check first).
2. **DeepSeek Review / Pre-check.** 0 runs. This is the cheap candidate for a third review family when Gemini is capped
   (claude-cross is the only fallback today).
3. **Gemini Pre-check quality.** 89 runs, but the logs hold no verdict or outcome, so quality is unmeasured. Gemini
   already takes 92% of pre-checks (EXP12).
4. **Gemini UX Review.** 5 runs, 3 verdicts. Opus is the only measured UX reviewer, at $1.60/run.
5. **Gemini Planner.** 1 run. DeepSeek Planner and GPT Planner have 0. Claude Planner is also near-thin (Sonnet 20, Opus 5).
6. **Gemini Art Director quality.** 2 verdicts. There is no Gemini Art Painter run at all; Opus has 195 runs with 4
   verdicts, also thin on quality.
7. **Lead / Buddy quality for every model.** Runs exist (Gemini Argon lead 108, Opus lead 518), but no per-model quality
   instrument exists. EXP8's "first-try by dispatching lead" proxy was never cut by model.
8. **Gemini Implement first-try.** The two instruments disagree (L 88-92% vs E .53-.79), and the E samples since 12-01
   are under the floor (EXP10_REREAD: Carbon n5, Neon n0). This is not a thin run count, but the cell is unresolved.
9. **agy-claude Implement.** Opus n5, and cost is unknown. Matters only if agy-claude stays a failover path.
10. **Haiku Implement in the VibeSquad repo.** n3; the other 172 units are game repos.

## Data-quality caveats

1. **The two first-try instruments disagree for Gemini.**
   - L (this script) counts every worktree whose first code-Review verdict was parsed.
   - E (EXP13/SUBS) counts merged units by the review round in the merge subject.
   - For Gemini, L reads 88-92% and E reads .53-.79. For Sonnet and DeepSeek Pro the two are within about 12 points. Opus differs by 23, because its E sample is Tier A heavy.
   - Likely causes:
     - Leniency: Sonnet as reviewer passes 90%, and Claude is the cross-family reviewer for Gemini writers.
     - Unparsed verdicts: 37% of Gemini reviewer outputs once missed the strict verdict line (VERDICT_LINE.md:12-16).
       L can only use parsed lines, so it drops verdicts unevenly.
     - L counts units that never merged.
   - Treat Gemini writer quality as unresolved until S3.
2. **Game repos inflate first-try.** EFI and the other game teams carry 227 of 242 Flash units and 172 of 175 Haiku
   units. Their reviewers and their task size differ from the VibeSquad repo. Use the "VibeSquad repo only" column
   (Appendix B).
3. **Reviewer miss is a proxy.** "Overturned" means a later FAIL with c+M on the same worktree, which can be new code.
   Only "same tip" (the same sha FAILed later by another reviewer) is a clear miss.
   - Suite or CI catches are not in the logs per reviewer, so they are not counted.
   - Fix-after-merge is not derivable from the logs, so it is cited from the EXP docs (E).
4. **Cost.** agy costs are VS estimates (pricing.mjs), not billed amounts. agy-claude has no pricing row. claude and
   opencode costs come from session-cumulative totals turned into deltas (script docstring). Tokens are reported as
   peak context only, because the usage fields differ by provider.
5. **Unmatched and missing records.** 308 verdict lines (9%) do not match a review run on disk. Verdicts start 11-01;
   `limits.jsonl` starts 11-23. Cap logging (`capped for N min`) began late, so cap counts are lower bounds.
6. **Roles come from the profile name** (role= label as fallback). Pre-check verdicts are almost never verdict lines,
   so Pre-check has runs and cost but no quality data.

## Appendix: script output (12-12)


### A. Runs, cost and context per model x role

| family | model | role | runs | turns/run | median $/run | mean $/run | median peak ctx | error stops |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude | claude:claude-sonnet-5-5 | Art Director | 50 | 3.9 | 0.13 | 0.27 | 39904 | 0 |
| claude | claude:claude-opus-5-5 | Art Painter | 195 | 1.7 | 2.82 | 3.04 | 149384 | 2 |
| claude | claude:claude-opus-5-5 | Buddy | 238 | 24.2 | 2.12 | 4.96 | 83476 | 11 |
| claude | claude:claude-haiku-5-5 | Digest | 1929 | 1.0 | 0.01 | 0.01 | 32670 | 38 |
| claude | claude:claude-sonnet-5-5 | Implement | 2307 | 1.9 | 0.54 | 0.72 | 79394 | 3 |
| claude | claude:claude-opus-5-5 | Implement | 947 | 1.5 | 2.56 | 2.47 | 132533 | 1 |
| claude | claude:claude-haiku-5-5 | Implement | 306 | 1.3 | 0.05 | 0.08 | 87295 | 2 |
| claude | agy:claude-sonnet-5-5-medium | Implement | 67 | 1.1 | - | - | 66474 | 0 |
| claude | agy:claude-opus-5-5-high | Implement | 20 | 1.6 | - | - | 119856 | 0 |
| claude | claude:claude-fable-5-1 | Implement | 15 | 3.6 | 12.64 | 15.14 | 265112 | 0 |
| claude | claude:claude-opus-5-5 | Lead | 518 | 49.6 | 7.21 | 10.05 | 152979 | 3 |
| claude | claude:claude-sonnet-5-5 | Other | 18 | 2.4 | 0.97 | 1.79 | 0 | 0 |
| claude | claude:claude-opus-5-5 | Other | 11 | 2.5 | 2.77 | 2.84 | 156013 | 0 |
| claude | claude:claude-haiku-5-5 | Other | 4 thin | 0.8 | 0.00 | 0.00 | 0 | 0 |
| claude | claude:? | Other | 3 thin | 0.0 | - | - | - | 0 |
| claude | claude:claude-sonnet-5-5 | Planner | 20 | 1.1 | 0.79 | 0.76 | 116835 | 0 |
| claude | claude:claude-opus-5-5 | Planner | 5 | 1.0 | 1.72 | 1.71 | 104272 | 0 |
| claude | agy:claude-opus-5-5-high | Planner | 2 thin | 2.0 | - | - | 119187 | 0 |
| claude | claude:claude-haiku-5-5 | Planner | 2 thin | 2.0 | 0.02 | 0.02 | 51796 | 0 |
| claude | agy:claude-sonnet-5-5-medium | Planner | 2 thin | 1.0 | - | - | 59866 | 0 |
| claude | claude:claude-haiku-5-5 | Pre-check | 55 | 1.1 | 0.02 | 0.03 | 57261 | 0 |
| claude | claude:claude-opus-5-5 | Pre-check | 32 | 1.4 | 0.98 | 1.14 | 72677 | 0 |
| claude | claude:claude-sonnet-5-5 | Pre-check | 9 | 1.0 | 0.24 | 0.25 | 50219 | 0 |
| claude | claude:claude-sonnet-5-5 | Review | 779 | 1.1 | 0.26 | 0.33 | 54405 | 2 |
| claude | claude:claude-opus-5-5 | Review | 466 | 1.1 | 0.78 | 0.92 | 62542 | 0 |
| claude | claude:claude-haiku-5-5 | Review | 81 | 1.2 | 0.01 | 0.02 | 49298 | 1 |
| claude | claude:claude-fable-5-1 | Review | 6 | 2.7 | 8.29 | 9.02 | 174062 | 0 |
| claude | agy:claude-sonnet-5-5-medium | Review | 2 thin | 1.0 | - | - | 40460 | 0 |
| claude | claude:claude-opus-5-5 | UX Review | 252 | 1.2 | 1.60 | 1.73 | 101744 | 0 |
| claude | agy:claude-opus-5-5-high | UX Review | 3 thin | 1.3 | - | - | 145010 | 0 |
| deepseek | opencode:deepseek/deepseek-flash | Audit | 3 thin | 0.3 | 0.11 | 0.11 | 187852 | 0 |
| deepseek | opencode:deepseek/deepseek-flash | Mechanical | 82 | 1.0 | 0.01 | 0.02 | 39154 | 0 |
| deepseek | opencode:deepseek/deepseek-v4-pro | Work Order | 379 | 1.6 | 0.26 | 0.38 | 158765 | 0 |
| gemini | agy:gemini-4-argon | Art Director | 105 | 3.6 | 0.13 | 0.89 | 27964 | 0 |
| gemini | agy:gemini-4-neon | Art Director | 43 | 2.4 | 0.32 | 0.66 | 35288 | 0 |
| gemini | agy:gemini-4-argon | Buddy | 81 | 4.5 | 1.06 | 1.81 | 155270 | 0 |
| gemini | agy:gemini-4-neon | Buddy | 20 | 19.2 | 4.82 | 9.94 | 143753 | 0 |
| gemini | agy:gemini-4-neon-high | Buddy | 1 thin | 1.0 | 0.25 | 0.25 | 30852 | 0 |
| gemini | agy:gemini-3.8-flash | Digest | 10639 | 1.0 | 0.08 | 0.09 | 34597 | 0 |
| gemini | agy:gemini-3.8-flash | Implement | 371 | 1.1 | 0.90 | 0.94 | 94686 | 0 |
| gemini | agy:gemini-4-neon | Implement | 280 | 1.3 | 1.17 | 1.65 | 108740 | 0 |
| gemini | agy:gemini-4-carbon | Implement | 132 | 1.3 | 2.35 | 2.85 | 157369 | 0 |
| gemini | agy:gemini-4-argon | Implement | 24 | 3.2 | 0.51 | 4.58 | 190829 | 0 |
| gemini | agy:gemini-4-argon | Lead | 108 | 14.5 | 6.47 | 7.55 | 177372 | 0 |
| gemini | agy:gemini-4-neon | Lead | 27 | 40.9 | 6.58 | 12.24 | 169590 | 0 |
| gemini | agy:gemini-4-argon | Other | 26 | 1.0 | - | - | 0 | 0 |
| gemini | agy:gemini-3.8-flash | Other | 2 thin | 2.5 | - | - | 0 | 0 |
| gemini | agy:gemini-4-neon | Planner | 1 thin | 1.0 | 0.81 | 0.81 | 100240 | 0 |
| gemini | agy:gemini-3.8-flash | Pre-check | 89 | 1.2 | 0.29 | 0.46 | 82300 | 0 |
| gemini | agy:gemini-4-neon | Review | 1782 | 1.3 | 0.58 | 0.76 | 67099 | 0 |
| gemini | agy:gemini-4-argon | Review | 810 | 1.9 | 0.42 | 0.99 | 82292 | 0 |
| gemini | agy:gemini-3.8-flash | Review | 145 | 1.3 | 0.11 | 0.33 | 44952 | 0 |
| gemini | agy:gemini-3.8-flash | Scout | 24 | 1.5 | 0.34 | 0.56 | 97279 | 0 |
| gemini | agy:gemini-4-neon | UX Review | 5 | 1.0 | 1.15 | 1.08 | 105740 | 0 |
| gpt | codex:? | Implement | 1 thin | 0.0 | - | - | - | 0 |

### B. Writers: first review of the unit

| family | writer model | role | units (with a code verdict / all worktrees written) | first-try PASS | VibeSquad repo only | cross-family first reviewer only | rework FAILs/unit | first-review c/M/m per unit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude | claude:claude-sonnet-5-5 | Implement | 509 / 1192 | 348/509 (68%) | 94/163 (57%) | 293/440 (66%) | 0.38 | 0.20/0.61/1.58 |
| claude | claude:claude-opus-5-5 | Implement | 237 / 380 | 161/237 (67%) | 53/87 (60%) | 136/201 (67%) | 0.38 | 0.20/0.58/1.48 |
| claude | claude:claude-haiku-5-5 | Implement | 175 / 234 | 157/175 (89%) | 3/3 (100%) thin | 152/168 (90%) | 0.11 | 0.02/0.14/0.93 |
| claude | agy:claude-sonnet-5-5-medium | Implement | 15 / 26 | 9/15 (60%) | 1/3 (33%) thin | 3/6 (50%) | 0.53 | 0.13/0.67/2.27 |
| claude | agy:claude-opus-5-5-high | Implement | 5 / 5 | 2/5 (40%) | 1/4 (25%) thin | 2/5 (40%) | 1.00 | 0.80/0.60/1.00 |
| deepseek | opencode:deepseek/deepseek-v4-pro | Work Order | 83 / 184 | 55/83 (66%) | 25/39 (64%) | 55/83 (66%) | 0.41 | 0.34/0.65/1.45 |
| deepseek | opencode:deepseek/deepseek-flash | Mechanical | 21 / 35 | 19/21 (90%) | 10/12 (83%) | 19/21 (90%) | 0.10 | 0.05/0.10/0.29 |
| gemini | agy:gemini-3.8-flash | Implement | 242 / 312 | 224/242 (92%) | 13/15 (86%) | 224/242 (92%) | 0.09 | 0.03/0.15/0.74 |
| gemini | agy:gemini-4-neon | Implement | 113 / 114 | 100/113 (88%) | 51/58 (87%) | 96/109 (88%) | 0.13 | 0.03/0.42/1.66 |
| gemini | agy:gemini-4-carbon | Implement | 42 / 49 | 38/42 (90%) | 12/12 (100%) | 38/41 (92%) | 0.10 | 0.00/0.40/1.81 |
| other | mixed | Implement | 117 / 313 | 84/117 (71%) | 29/45 (64%) | - | 0.31 | 0.14/0.54/1.81 |
| other | mixed | Work Order | 1 thin / 313 | 0/1 (0%) | 0/1 (0%) thin | - | 1.00 | 0.00/1.00/1.00 |

### C. Reviewers

| family | reviewer model | role | verdicts | PASS rate | c/M/m per verdict | PASSes later overturned (any tip) | same-tip overturned |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude | claude:claude-opus-5-5 | Art Painter | 4 thin | 75% | 0.00/2.50/2.50 | - | - |
| claude | claude:claude-sonnet-5-5 | Review | 638 | 90% | 0.03/0.27/1.23 | 85/577 | 5/577 |
| claude | claude:claude-opus-5-5 | Review | 266 | 77% | 0.06/0.42/2.32 | 60/207 | 15/207 |
| claude | claude:claude-haiku-5-5 | Review | 64 | 78% | 0.11/0.45/1.08 | 13/50 | 0/50 |
| claude | claude:claude-opus-5-5 | UX Review | 132 | 53% | 0.02/0.65/2.57 | - | - |
| claude | agy:claude-opus-5-5-high | UX Review | 2 thin | 100% | 0.00/0.00/0.50 | - | - |
| gemini | agy:gemini-4-neon | Art Director | 2 thin | 100% | 0.00/1.00/3.00 | - | - |
| gemini | agy:gemini-3.8-flash | Pre-check | 1 thin | 100% | 0.00/0.00/0.00 | - | - |
| gemini | agy:gemini-4-neon | Review | 1726 | 75% | 0.16/0.46/1.22 | 269/1295 | 12/1295 |
| gemini | agy:gemini-4-argon | Review | 230 | 80% | 0.17/0.28/0.56 | 49/185 | 3/185 |
| gemini | agy:gemini-3.8-flash | Review | 110 | 92% | 0.07/0.05/0.21 | 31/102 | 0/102 |
| gemini | agy:gemini-4-neon | UX Review | 3 thin | 33% | 0.00/1.00/2.33 | - | - |

### D. Cap hits

| source | provider | count |
| --- | --- | --- |
| team log `capped for N min` | opencode | 11 |
| team log `capped for N min` | agy-claude | 4 |
| team log `upstream-respawn cause=quota` | agy-claude | 10 |
| runner/limits.jsonl usedPct>=100 (distinct resets) | antigravity-cli/claude-gpt/5h | 3 |
| runner/limits.jsonl usedPct>=100 (distinct resets) | claude/5h | 2 |
| runner/limits.jsonl usedPct>=100 (distinct resets) | antigravity-cli/5h | 2 |
| runner/limits.jsonl usedPct>=100 (distinct resets) | antigravity-cli/weekly | 1 |
