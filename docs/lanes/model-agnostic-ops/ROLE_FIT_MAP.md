# ROLE_FIT_MAP (registry R5): where each reachable model fits the owner's work

Each cell says **use**, **don't** or **trial**, then why, then the evidence. The plan is `docs/PLAN_MODEL_REGISTRY_1212.md` R5.

- **Rows:** every model VS can reach, including models it reaches but never routes to.
- **How rows become routing:** an accepted row becomes a registry `bestRoles` edit, through review, in R2. Until R2 lands, the rows below are lead routing practice, applied by hand at spawn.
- **Refresh:** each R4 market run refreshes this file.
- **Cells not filled yet** are marked "not scored". The S3 Gemini bake-off and later stages fill them.

## Rows from the Astra trial (decided 12-12, ~5:20 PM ET)

Source: the A1/A5 table of `docs/PLAN_ASTRA_TRIAL_1212.md`, sent to the Hub 12-12. Three normal-stakes @mod units were each run on all three models below. Review was always cross-family.

| Model | Implement, normal stakes | Implement, high stakes / Tier A | Review | Extra final pass, Tier A security | Evidence |
|---|---|---|---|---|---|
| codex gpt-6.2-sol, medium | **use (default)**. This is the default for normal-stakes Codex writer units and task fixes. | trial | not scored | not scored | 3/3 first-try review PASS (0/0/1, 0/0/1, 0/1/1). Zero fix rounds. Smallest diffs. $0.51 for all 3 units ($0.13 / $0.13 / $0.25). 94–177 s per unit. |
| codex gpt-6.3-astra, medium/high | **don't by default**. Use it only when Sol fails the unit. | **use** when the unit is high stakes | not scored | not scored | 3/3 review PASS (0/0/2, 0/0/1, 0/0/2). One post-review fix round: on U3 it ran only the touched tests, and the full suite caught a stale test. $9.92 for 3 units. This is overstated, because the price table has no cache-read rate for Astra, so cached input was billed at $8/M (task astra-registry-gaps). Even so, the gap to Sol is large. AGNOSTIC_FIX U1 (astra-high) is one more data point. |
| claude-fable-5-2 | **don't**. It wrote past the brief: on U3 it added +135 lines and an unasked-for UI option. | don't | not scored | **use** as an extra final pass after the normal review of tierA-security merges | As a writer: 1/3 PASS, 2 FAILs at 0/1/2, $2.00. As an extra pass on 3 merges that had already passed Sonnet review (215923ab, a5224e30, 8af56dfb): it found **4 new mediums** for $2.95 total, 318–437 s each. |

### Caveats

- **Quota per run is NOT-FOUND.** There are no Codex readings in limits.jsonl. Claude's weekly meter went from 77% to 79% over the whole trial.
- **Codex output counts** probably leave out reasoning tokens.
- **Fable's cost is understated.** Cache writes were billed at the input rate.

## Rows still to fill (R5 proper)

- **Columns still to add:**
  - Godot games
  - VS server/UI
  - art duet Director and Painter (trial A4)
  - planning/Buddy
  - lead (trial A3)
- **Rows still to add:** Claude Opus/Sonnet/Haiku, Gemini (S3 bake-off), OpenCode Go DeepSeek, and local Ollama (qwen3-coder; llama parked).
