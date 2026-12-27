# EXP14 · worker context limit 120k vs 160k (Opus/Sonnet workers) · @per idea-1518

Plan: `docs/PLAN_PER_REVIEW_FAMILY_1206.md` V2 (design + arm), V3 (read). Source: usage-review idea-1518 (restart/handoff waste $4047, the largest bucket; 6 recent soft-limit FAILs; proposal 120k -> 160k for opus/sonnet workers).

## Hypothesis
Retired for workers (`hub-worker-no-wrap`): workers are no longer nudged to wrap up or hand off at ~150k. Agents compact in place and carry on, with no hand-off at about 150k. `server/worker-context-guard.mjs` now records once-per-life size marks as metric log lines only (zero messages to workers or leads, no VS-initiated worker compaction).

## Historical ladder (metric marks only today)
`server/worker-context-guard.mjs` (driven by `server/token-watch.mjs`, worker branch):
- WIP mark `WORKER_WIP_DEFAULT` 120k: metric log line only (no message).
- Soft mark `WORKER_SOFT_DEFAULT` 150k: metric log line only (no wrap-up nudge, no lead ping, no hand-off).
- Hard mark `WORKER_HARD_DEFAULT` 250k: metric log line only (no lead ping).
- Overrides: teams.json `workerWipTokens` / `workerSoftTokens` / `workerHardTokens` (none set today).

Note: previously 120k triggered a WIP steer and 150k triggered a wrap-up nudge. Both now only write metric lines. Workers rely on the provider's own compaction and the existing context-full error path.

## Arms (label `vs.ctx`)
| Arm | `vs.ctx` | Ladder |
|---|---|---|
| Control | `120` | WIP mark 120k, soft mark 150k, hard mark 250k (or the teams.json overrides) |
| Treatment | `160` | WIP and soft marks both at max(configured, 160k); hard unchanged (never below soft) |

- Who: spawn_worker WORKER spawns whose model is Claude Opus or Sonnet (`isCtxModel`). Leads, Buddies, digests, Haiku/Fable, Gemini, DeepSeek: no arm, thresholds untouched.
- Pick: `server/exp14-ctx.mjs` `decideCtx`, the `server/exp6-arm.mjs` pattern: per lane, the arm with fewer armed workers wins (tie -> 120). State = the agents' own labels (archived included), so it survives restarts and lead handoffs.
- Override: a caller `vs.ctx=120|160` is kept with `vs.ctx-reason=override` and never counts toward the alternation. Invalid values are ignored. On a non-eligible spawn the caller's label is stripped.
- Runtime: `ctxOfAgent` honours `vs.ctx` only on a worker whose current model (agent.model, else `vs.model`) is Opus/Sonnet. A spawn the hook failed over onto another family keeps today's ladder and is not counted.
- Kill switch: `ctx.exp14 === false` in the MCP context (tests). Removing the arm = delete the `decideCtx` call in `server/mcp/tools.mjs`; existing `vs.ctx` labels then still apply until those workers end.

## Metrics (lane log, `type: metric`)
- At spawn: `worker-ctx-arm: ctx=<120|160|none> reason=<alternation|override|fail-open> model=<m> lane=<lane> counts=120:<n>,160:<n>`, `refs` = the new agent id.
- At each mark of an armed worker, the existing `worker-context <stage> ...` line gains ` ctx=<n> model=<m> outcome=<o>`:
  - `worker-context wip <id> <k> (wip 120k) ctx=120 model=... outcome=wip` (control only)
  - `worker-context soft <id> <k> (soft <k>) ctx=<n> model=... outcome=handoff`
  - `worker-context hard <id> <k> (hard <k>) running ctx=<n> model=... outcome=fail`
  - Workers are never compacted or nudged by VS; they compact in place via the provider and carry on.
- Unarmed workers' lines omit the `ctx=` suffix.
- **Crossing** (for the read rule) = one `worker-context soft ... ctx=<n>` line. Crossing 150k or 250k is **not** a failure: workers compact in place via their provider and can finish normally in the same turn. `outcome=handoff` and `outcome=fail` are kept strictly as historical metric suffixes for log compatibility; only real context-full provider errors count as failures.

## Yardstick (best use, in order)
1. First-try review PASS rate of the units the armed workers wrote.
2. Fix-after-merge rate (guard).
3. Context-full provider errors (not `hard` / `outcome=fail` metric lines — crossing 250k is not a failure).
4. $/merged unit, including successor cost (a handoff's fresh worker is charged to the unit).

## Read rule
Read at >= 20 crossings per arm or on 2026-12-20, whichever comes first (V3). Verdict line: `vs log decision "@per EXP14 verdict keep|change|ruled-out: <evidence>"`.

## Change rule
Ship 160k as the Opus/Sonnet worker default only if it is no worse on quality (1 and 2 within noise, 3 not higher) and cheaper all-in (4). Otherwise keep 120k and remove the arm.

## Confounds
- Lead briefs that say "past ~150k, stop and hand off" override the 160 arm in the prompt. Leads should not add a context line to `vs.ctx=160` briefs (the spawn result carries `ctx`).
- Per-lane alternation: lanes with few spawns may sit on one arm for a while; pool across lanes at the read.
