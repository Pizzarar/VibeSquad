# PLAN · Try C2 + P1 re-slice (12-22)
Planning only; no source edits, no git writes. Base a4f73b3a. Parked: `try-c2-breaker` c77b693b (r1 3/1/0 `rn-3247e7cd37eb`, r2 3/1/0 `rn-db3b4f4873e7`, r3 1/3/0 `rn-39ea7ba807ad`), `try-p1-served` 9c58ac88 (r1 4/2/0 `rn-2d8f8d6de33a`, r2 3/1/0 `rn-d633114ad6c6`, r3 4/2/0 `rn-c67cd03ee170`). Both stay behind `VS_TRY_COMPOSE` (default off). Format follows `PLAN_TRY_RESLICE_1221.md`.

## Why they keep failing
- **C2** (+468 hook lines, +645 test lines): the unreadable-retry ladder is a hand-built state machine over re-read history. Each round fixes one reconstruction path and the next one shows. r1 H2 (count) -> r2 H2 (admit while in flight) -> r3 H1 (check/reserve not atomic); r1 H3 / r2 H3 (park card) closed; r2 M1 -> r3 M1 (plan scope) never closed because the plan row was never amended; r1 H2 -> r3 M3 (unreadable turns dropped) and r3 M2 (failed timeline reads). The no-progress park (lineage, stale order) is what passed r3: no finding.
- **P1** (+247 lines): two server slots, two copies of the pin (record + pin file), a stage marker, a pid lock with a `.brk` breaker, and a 12 min wait. Each round patches a window between those parts: r1 H2 (two writes) -> r2 H1 (stop vs pin) -> r3 H1 (same, write failure); r1 H3 (lock) -> r2 H2 -> r3 H3 (same lock, one level down); r3 H2 (stop outside lock), H4 (post-commit crash forgets old server). Identity hash (r1 H1, r1 M2, r2 M1) has been quiet since r2 except the registry timing (r3 M1).
- Same class both times: **hand-rolled mutual exclusion / multi-step commits**, plus unlocked read-then-act. The re-slice deletes the parts that need them.

## Existing primitives checked (R14)
- `server/file-lock.mjs` `withFileLock`/`withFileLockSync`: O_EXCL lock, pid-liveness + token, **`reapStaleLock` already serializes stale breaking under `<lock>.reap`** (this is exactly P1 H3), `handle.assertOwned()` before the write, `updateJsonFile`. Caveat read at `file-lock.mjs:58-62,160`: a holder older than `staleMs` (30 s) is reaped even if alive, so hold it only for a short commit, never across a build. Same-pid contenders wait, never steal.
- `runner/lock.mjs` (`tryCreateLock`, `readLock`, `pidAlive`, `acquireStartLock`): it is the layer under file-lock; P1 needs nothing from it directly. Not for C2.
- C2 admission: nothing single-writer exists per branch. `createDispatchSlots.reserve` (`server/dispatch-slots.mjs:71`, atomic via `updateJsonFile`) and `reviewWaivers.reserve` are keyed by pool/waiver, not by branch, and a ladder run does not need a persisted slot. The hook is an in-process async function, so a **synchronous** check-and-set (no `await` between read and write) is already atomic in one event loop. **Not verified:** that exactly one server process runs the hook.
- `branch-preview.mjs` base (a4f73b3a, 295 lines): one state record + pin file, no lock. `hashArtifact`, `registerVersion`, `hashStateDir`, `cpSync` skip-links walk: reuse as parked.

## Scope cut (plainly)
1. **C2: cut the unreadable retry ladder** (bounded retry on same reviewer, one cross-family re-run, in-flight admission, format pin; about 250 of the 468 hook lines and ~half the tests). Replacement: an unreadable newest review **parks at once with a card carrying the raw text**, lead decides (re-review / waive with logged override). Still meets "ends in a human-visible decision, never an endless retry or a silent pass". **Lost:** automatic retries; the lead pays one decision per unreadable review. Differs from the parent C2 row: see D1.
2. **P1: cut the second slot's bookkeeping, `recoverStaged`, `reconcilePin`, `.brk`/pid lock, 12 min wait, stage marker** (~150 lines) for CAS-commit under the shared short lock (P1-b). If P1-b fails once more on the same class, cut staged refresh entirely and ship P1-a alone. **Lost in that case:** a failed refresh no longer leaves the previous Try playable (base behavior stops it first).

## Design calls for the lead
- D1 Cut the C2 ladder (Scope 1). Lean **yes**: it caused 5 of the 8 C2 findings, and the park card already covers the goal. If no: add C2-c below.
- D2 **Amend the C2 plan row** (`docs/PLAN_TRY_FIRST_1221.md:42`, lead-owned) before C2-b: from "`agent-duties.ts:1453-1520` and `:4262-4290` only" to "new `server/review-breaker.mjs` + test; `server/hooks/agent-duties.ts`: one import, the review round-cap block, one turn-end call". Lean **yes**; r2 M1 and r3 M1 are only closeable this way (the code needs those three sites). Line ranges are stale anyway: master moved the block (4416-4460).
- D3 P1 keeps a single state record that carries the pin; the pin file is written only by stop, **write-then-delete, aborting stop if the write fails**. Lean **yes**. Flag-off bytes unchanged.
- D4 Concurrent refreshes both build and the loser discards its slot (CAS), instead of queueing behind a lock. Lean **yes**: costs a wasted build in a rare race, removes REFRESH_BUSY and the 12 min gate (r3 M2).
- D5 Registry registration moves **after** the commit, best-effort (r3 M1). Verdict binds `{commit, artifactHash}` from the record, not the version id. Lean **yes**.
- D6 When any reviewer timeline fails to load, C2 reports `unknown` and the **old 2-FAIL cap** (still in the hook) applies. Lean **yes** (fail closed to the existing rule).

## C2 slices

### C2-a · Breaker module (pure, no hook edit)
- Goal: all breaker logic in one owned file with injected dependencies.
- Files: new `server/review-breaker.mjs`, `test/review-breaker.test.mjs`.
- Ends: **r3 M1 for ~380 lines** (nothing outside the owned file) and **r3 M2** (design: `collectRounds` returns `{rounds, complete}`; any failed timeline or log read => `complete:false` => caller uses `unknown`, D6). **r3 M3** and **r3 H1 / r2 H2** by deletion: the only unreadable rule is "newest review turn on the branch is unreadable => `park(unreadable)`"; no per-reviewer history, no admission list, nothing to reserve.
- Reuse from parked (c77b693b, `agent-duties.ts` 1537-1830): `assessReviewLoop` lineage filter + completion-order stale-verdict skip (r2 H1 fix, passed r3), `reviewBranchHistory`, the per-event `writeReviewParkCard` key (r2 H3 fix), raw cap. Drop: `inflight`, `reviewLadderAdmissions`, `pendingReviewAdmissions`, `recordReviewAdmission`, `REVIEW_FORMAT_PIN`, retry/cross-family actions.
- Tests (fail before: module missing): table over rounds: shrinking FAIL(5)->FAIL(2) with a late FAIL(5) does not park; equal totals on unrelated tips do not park; unreadable never counts as FAIL; unreadable newest => park; stale PASS does not reset; a failed timeline read => `unknown`; second park after a PASS cards again. Run `test/review-breaker.test.mjs`, `tsc`.
- Depends: none (C1 landed).

### C2-b · Hook wiring on current master
- Goal: flag-on, the round-cap site consults the breaker; Tier A refusal untouched.
- Files: `server/hooks/agent-duties.ts` (import; round-cap block; one turn-end call), `test/review-breaker-hook.test.mjs`.
- Ends: **r3 M1** by D2. Rebuild on `origin/master`: do not cherry-pick; the parked hunk at 4416-4430 conflicts with idea-3172's rewritten block (caller verification, grants, `REVIEW_ROUND_CAP` throws). Design: inside `tryComposeEnabled(process.env)` call `assessReviewLoop`; `park` => same refusal path, same override check (`independentDecision` / `isGrantRef`), card via `parkCard`; `open` or `unknown` => the existing cap code runs unchanged. Final Tier A writer-family refusal not edited (r3 confirmed it still runs after).
- Tests: flag off => byte-identical behavior (existing `test/review-round-cap.test.mjs`, `review-override.test.mjs` pass unmodified); park refuses with 409 and a card; logged override passes; grant ref passes only per idea-3172 rules; unverifiable caller still fails closed; Tier A refusal still fires after a breaker override. Run those plus `review-override-grants.test.mjs`, `tsc`.
- Depends: C2-a, D2. **Clash: `@bug` lane (idea-3172) owns the same block on master; confirm it is idle before starting.**

### C2-c · Unreadable ladder (only if D1 = keep)
- Goal: bounded retry then one cross-family re-run, race-free.
- Files: `review-breaker.mjs`, `agent-duties.ts` (same sites), tests.
- Ends r3 H1 by design: `reserveLadderRun(key)` is one synchronous function (read pending + roster busy, refuse or push) called immediately after the last `await` of the assessment; released on refusal. No `await` between check and set. r3 M2/M3: rounds keyed per reviewer turn in time order, unknown read => park. Reuse: parked ladder, pin, tests. Depends: C2-b. Expect another 2 rounds; apply the two-strike cut rule.

## P1 slices

### P1-a · Served identity
- Goal: every build hashes `dist`; the state record carries `artifactHash`; `servedIdentity` re-hashes the served dir.
- Files: `server/branch-preview.mjs` (new function + flag-on call in `startPreview` after build), `test/branch-preview-p1.test.mjs`.
- Ends: r1 H1 / r2 M1 stay closed; **r3 M1** by D5: `registerVersion` runs after the record is written, failure logged, record stays authoritative. No lock, no second slot.
- Reuse: `hashArtifact(dist,{roots})`, the post-ready re-hash check (`ARTIFACT_CHANGED`), `servedIdentity` incl. "stopped => null hash, running:false". Not-run, mutated, same-SHA rebuild cases as parked tests.
- Tests (fail before: no identity): same-SHA rebuild stores a fresh hash; mutate dist => `stale`; stopped Try has no identity; registry has no entry when the record write fails; flag-off serialized record bytes equal base. Run `test/branch-preview*.test.*`, `tsc`. Depends: none.

### P1-b · Staged refresh, CAS commit
- Goal: refresh builds in a fresh slot, switches only after ready, a failure keeps the old Try.
- Files: `server/branch-preview.mjs`, `test/branch-preview-p1.test.mjs`.
- Design: slot unit = ref slug + random id (no `-b` toggle). Build + ready outside any lock. Commit = `withFileLock(stateFile)` (short): re-read the record, compare `gen` to the one read at start, `assertOwned()`, one `atomicWrite` of the record, which carries `prev:{pid,scratch,cfg}`. Then kill `prev` and clean its scratch. Loser of a race discards its own slot and throws `REFRESH_SUPERSEDED`.
- Ends: **r3 H3** (`.brk`) by deletion: file-lock's `reapStaleLock` is the only breaker. **r3 M2** by deletion of the 12 min wait; contention is a 5 s lock timeout on a millisecond hold. **r3 H4**: the committed record names the previous server, so recovery (any later start/stop/refresh under the lock) kills `rec.prev` if `isOurPreview`. **r3 H2**: `stopPreview` takes the same lock, reads the record under it, and kills `rec` and `rec.prev`. **r3 H1**: stop writes the pin file from the record first and aborts (throws, deletes nothing, kills nothing) if that write fails; there is no `reconcilePin`.
- Reuse: link-skipping save copy (r2 H3 fix), build gets a copy of the save, `scrubbedEnv`, `waitReady`, `killPreview`, test seams `afterHash/afterBuild/afterCommit`. Drop: `recoverStaged`, `reconcilePin`, `stageFile`, `acquireLock`, `claimFile`, `chains`, `.brk`, `LOCK_WAIT_MS`.
- Tests (fail before): two processes refresh at once => exactly one commit, loser's server and scratch gone; stop concurrent with refresh => no live server without a record; kill after commit => next start/stop kills the previous port (assert it no longer answers); stop with an unwritable pin file => record and server intact; build failure => old Try still serves; a dead lock holder is reaped by file-lock. Run `test/branch-preview*.test.*`, `test/try-compose.test.mjs`, `tsc`.
- Depends: P1-a. Net P1 about +160 lines (parked +247).

## Parallel table
| Block | Touches | Clashes with | After |
|---|---|---|---|
| C2-a | new review-breaker.mjs (+test) | none | none |
| C2-b | agent-duties.ts (3 sites), tests | `@bug` idea-3172 round-cap block (landed on master since a4f73b3a; may still be active); 5 other master commits touched the file | C2-a, D2 |
| C2-c | review-breaker.mjs, agent-duties.ts | C2-b | C2-b, D1=keep |
| P1-a | branch-preview.mjs (+test) | none open; master has no change to it | none |
| P1-b | branch-preview.mjs (+test) | P1-a (same file); `try-compose.mjs` calls `startPreview`, so the signature must not change | P1-a |
Against running slices: A3-a (try-compose), A3-b (try-adopt), B2-a/b/c (boundary, try-state, upgrade-run), B2-d (try-upgrade): **no file overlap** with C2 or P1. Master since a4f73b3a (118 commits): no change to `branch-preview.mjs`, `verdict.mjs`, `playable-versions.mjs`, `try-compose.mjs`; `agent-duties.ts` +75/-12 as above. Wave: C2-a and P1-a in parallel now; then C2-b and P1-b in parallel.

## Reviews
One cross-family review per slice, own diff only. C2-b and P1-b are Tier A-adjacent (spawn gate, live Try). Two-strike rule: a slice failing twice on the same class is cut (P1-b => P1-a only; C2-c => park-only C2). C3 will need P1's `servedIdentity` production caller: not in these slices (r3 noted none exists).

## Not verified
Could not run tests or builds here. Not checked: single server process for the hook; `registerVersion` dedupe by hash; whether `listPreviews`/`readPreview` tolerate the new record fields (`gen`, `prev`); whether `@bug` idea-3172 is still editing `agent-duties.ts`; master line numbers beyond the diff hunks.
