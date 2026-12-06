# EXP14 · worker context limit 120k vs 160k (Opus/Sonnet workers) · @per idea-1518

Plan: `docs/PLAN_PER_REVIEW_FAMILY_1206.md` V2 (design + arm), V3 (read). Source: usage-review idea-1518 (restart/handoff waste $4047, the largest bucket; 6 recent soft-limit FAILs; proposal 120k -> 160k for opus/sonnet workers).

## Hypothesis
Moving the first worker context rung from 120k to 160k for Opus/Sonnet workers cuts partial handoffs (successor spawns, re-reads) by more than it adds in per-turn cost at 120-160k, with no loss of quality.

## Today's ladder (what the control arm keeps)
`server/worker-context-guard.mjs` (driven by `server/token-watch.mjs`, worker branch):
- WIP checkpoint `WORKER_WIP_DEFAULT` 120k: steer "commit WIP now" (no stop).
- Wrap-up / handoff `WORKER_SOFT_DEFAULT` = `LEAD_FLAG_DEFAULT` 150k: "start no new work, commit, end your turn", lead pinged to spawn a fresh worker.
- Hard `WORKER_HARD_DEFAULT` 250k: lead told "respawn fresh now".
- Overrides: teams.json `workerWipTokens` / `workerSoftTokens` / `workerHardTokens` (none set today).

Note: the idea text calls 120k "the soft-limit handoff threshold". On the server, 120k is the first rung (the WIP checkpoint) and the wrap-up is at 150k. The arm therefore moves the **first context rung**: a 160 worker gets no context nudge before 160k.

## Arms (label `vs.ctx`)
| Arm | `vs.ctx` | Ladder |
|---|---|---|
| Control | `120` | today's ladder unchanged (WIP 120k, wrap-up 150k, hard 250k, or the teams.json overrides) |
| Treatment | `160` | WIP and wrap-up both at max(configured, 160k): one wrap-up at 160k (it already says "commit your WIP"); hard unchanged (never below soft) |

- Who: spawn_worker WORKER spawns whose model is Claude Opus or Sonnet (`isCtxModel`). Leads, Buddies, digests, Haiku/Fable, Gemini, DeepSeek: no arm, thresholds untouched.
- Pick: `server/exp14-ctx.mjs` `decideCtx`, the `server/exp6-arm.mjs` pattern: per lane, the arm with fewer armed workers wins (tie -> 120). State = the agents' own labels (archived included), so it survives restarts and lead handoffs.
- Override: a caller `vs.ctx=120|160` is kept with `vs.ctx-reason=override` and never counts toward the alternation. Invalid values are ignored. On a non-eligible spawn the caller's label is stripped.
- Runtime: `ctxOfAgent` honours `vs.ctx` only on a worker whose current model (agent.model, else `vs.model`) is Opus/Sonnet. A spawn the hook failed over onto another family keeps today's ladder and is not counted.
- Kill switch: `ctx.exp14 === false` in the MCP context (tests). Removing the arm = delete the `decideCtx` call in `server/mcp/tools.mjs`; existing `vs.ctx` labels then still apply until those workers end.

## Metrics (lane log, `type: metric`)
- At spawn: `worker-ctx-arm: ctx=<120|160|none> reason=<alternation|override|fail-open> model=<m> lane=<lane> counts=120:<n>,160:<n>`, `refs` = the new agent id.
- At each rung of an armed worker, the existing `worker-context <stage> ...` line gains ` ctx=<n> model=<m> outcome=<o>`:
  - `worker-context wip <id> <k> (wip 120k) ctx=120 model=... outcome=wip` (control only)
  - `worker-context soft <id> <k> (soft <k>) lead=<id> ctx=<n> model=... outcome=handoff`
  - `worker-context hard <id> <k> (hard <k>) running lead=<id> ctx=<n> model=... outcome=fail`
  - `outcome=compact` never appears: workers do not compact (K2 compaction is the lead/Buddy path only; `server/compact-step.mjs` and the token-watch order are unchanged).
- Unarmed workers' lines are byte for byte as before.
- **Crossing** (for the read rule) = one `worker-context soft ... ctx=<n>` line (the wrap-up/handoff point of that arm). `hard ... outcome=fail` lines = the soft-limit FAIL count.

## Yardstick (best use, in order)
1. First-try review PASS rate of the units the armed workers wrote.
2. Fix-after-merge rate (guard).
3. Soft-limit FAIL count (`outcome=fail` lines, plus workers that errored over the limit).
4. $/merged unit, including successor cost (a handoff's fresh worker is charged to the unit).

## Read rule
Read at >= 20 crossings per arm or on 2026-12-20, whichever comes first (V3). Verdict line: `vs log decision "@per EXP14 verdict keep|change|ruled-out: <evidence>"`.

## Change rule
Ship 160k as the Opus/Sonnet worker default only if it is no worse on quality (1 and 2 within noise, 3 not higher) and cheaper all-in (4). Otherwise keep 120k and remove the arm.

## Confounds
- Lead briefs that say "past ~150k, stop and hand off" override the 160 arm in the prompt. Leads should not add a context line to `vs.ctx=160` briefs (the spawn result carries `ctx`).
- Per-lane alternation: lanes with few spawns may sit on one arm for a while; pool across lanes at the read.
