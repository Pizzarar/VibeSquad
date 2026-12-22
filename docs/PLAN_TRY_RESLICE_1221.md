# PLAN · Try A3 + B2 re-slice (12-21, owner OK 8:52 PM ET)
Planning only. Base a4f73b3a. Parked: `try-a3-adopt` 81c12108 (r1 5/3/1, r2 4/3/0, r3 0/3/0), `try-b2-upgrade` 8c1e95e9 (r1 4/2/1, r2 4/2/0, r3 2/3/0). Everything stays behind `VS_TRY_COMPOSE` (default off). Findings: digest `rn-27866280a6fd`; reviewers `rn-afecc2eac6de` (A3), `rn-dbfd87b3039c` (B2).

## Why they keep failing
Both blocks hand-roll process/lock/cleanup machinery (~490 and ~560 lines) and every round patches a new hole in it. The slices below delete the machinery instead of fencing it.

## Existing primitives checked (R14)
- `server/file-lock.mjs` + `runner/lock.mjs` (`tryCreateLock`, `readLock`, `pidAlive`, start-time-aware stale reap, half-written lock goes stale after 15s). A1's `withLock` and B2's succession lock both re-implement this. **Reuse for B2 lock (B2-b). Do NOT migrate A1's lock here** (scope).
- `try-compose.mjs` already has `readRefExact`, `cleanGitEnv`, `writeOwnRef` (CAS, no-deref), `compositionBranch`, `appendDecisionLocked`, `withCompositionLock`: keep, A3 reuses them.
- `branch-preview.mjs startPreview({createdBy})` + `readPreview`: ownership tag exists; moot after the web cut.
- `git merge-tree --write-tree` (git 2.53 here; needs >=2.38): no existing use in `server/` (grepped). New to the repo, but it is a plain git primitive.
- `makeWriteGuard`, `assertOutsideSaveDir`, `boundedRun` (B1/B2 boundary): keep as is, no r3 finding against them.
- Not checked live: I could not run `merge-tree` here (git-guard refused `git commit`); first A3-b test must prove the exit codes below.

## Scope cut (plainly)
1. **Cut B2's web-only fallback entirely** (`previewWriteClash`, `shadowNodeModules`, `VITE_CACHES`, `web()`, preview/webFallback/previewRoot options, their tests, ~100+ lines). It caused B2 r1 H4, r2 H3, r3 H1 and r3 M3: TS2 preview start writes `.git` admin, preview records and node_modules links that no boundary/guard can bind. Without a launcher B2 reports `not covered`. A bounded web build (git archive into run dir + `boundedRun`, no TS2) may return later as its own block; not now.
2. **Cut A3's scratch worktree, marker, pid fence, sweep and registry code** (~250 lines of `try-adopt.mjs`) for a worktree-less merge (A3-b).

## Design calls for the lead (leans, not decided by me)
- D1 A3 writes **unreachable objects** (merge-tree, commit-tree) into the repo object db; never a ref, index or worktree. Old invariant "no git writes" narrows to "no ref/index/worktree writes". Lean yes (content-addressed, atomic, gc'd).
- D2 "no classifier, no changed files": lean **`not covered`** for both B1 and B2 (absence of a check is not equivalence). Changes B1 `restoreState` output for that one case.
- D3 B2 lock moves to `tryStateDir` (not the run dir) on the shared lock primitive. Lean yes.

## A3 slices

### A3-a · Ref heal bound to its lock (A1 hardening)
- Goal: a heal can only touch the ref of the composition whose lock it holds.
- Files: `server/try-compose.mjs`, `test/try-compose.test.mjs`. Parked branch: take the whole `try-compose.mjs` diff (cleanGitEnv, readRefExact, writeOwnRef, flat claim chain `removeIfDead`, appendDecisionLocked, exports) and its existing behavior.
- Ends: r3 M3 / r1 H1 class "trust record fields". Design: `heal(rec, key)` takes `{project, n, repoId}` from the **lock key the caller locked** (`loadHealed`, `lockDir`), refuses unless rec.project/n/repoId equal it; ref name comes from the key via `compositionBranch`, never `rec.branch`; CAS old value is the value read under that lock. `readComposition` (unlocked) stays read-only and never heals.
- Drops: nothing. Add the missing try-compose tests for the parked lock/ref code (the A3 branch added none; all its tests sit in `try-adopt.test.mjs`).
- Tests: fail-before for (1) a record file for n=2 edited to say n=1/other project, healed under lock 2: no ref moves; (2) sibling ref moved while lock A held: untouched; (3) symref refused; (4) removeIfDead 5-crash chain unwinds. Run `test/try-compose.test.mjs` + `tsc`.
- Depends: none. **Clash: `try-a2-eject` (+63 lines in `try-compose.mjs`, unmerged).** Land A2 first or rebase A3-a on it.

### A3-b · Worktree-less adopt rehearsal
- Goal: compute the dry merge with no scratch dir, so nothing can outlive a fence or be left registered.
- Files: `server/try-adopt.mjs`, `test/try-adopt.test.mjs`.
- Ends: **r3 M1 (delayed git child) and r3 M2 (registry read failure = success)** by deletion. `git merge-tree --write-tree --name-only -z <master> <tip>` (exit 0 clean, 1 conflict, tree id first) then `git commit-tree` with the fixed identity/dates for the deterministic candidate. No worktree, no checkout, so no marker/pid/sweep/registry. A late git child is a read plus content-addressed object writes; it cannot touch a ref, so a dead run has nothing to fence. Windows is the same code path (no `sh` guard). git < 2.38 => refuse with `not covered`.
- Reuse: `recordDigest`, `loadTarget`, `masterNow/Sha`, `verdictInput`, `CONSEQUENCES`, `dirtyPaths` (read-only `status` in the main checkout), BOUND fields, `assentAdopt/checkAssent/latestAssent`, lease `{ref, expectSha}`, single-lock + end re-read of master. Drop: `GUARD`, `inflightGit`, `sweepCrashed`, `removeScratch`, `dropOwnAdmin`, `ownedScratch`, `markersOf`, managed-scratch imports, UNIT_RE.
- Tests: clean/conflict/empty outcomes match the parked tests' expectations; candidate sha identical across two runs; master moved mid-run => blocked; **a git shim that sleeps then writes after the run returns changes no ref/index/worktree and `git worktree list` stays unchanged**; no `.git/worktrees`, no scratch registry record created at all; git-version gate. Run `test/try-adopt.test.mjs`, `test/try-compose.test.mjs`, `tsc`.
- Depends: A3-a (imports). Net size drops from 491 to roughly 230 lines.

## B2 slices

### B2-a · Boundary
- Goal: land the Landlock boundary alone (security surface, its own Tier A).
- Files: `server/try-boundary.mjs`, `server/try-boundary-landlock.py`, new `test/try-boundary.test.mjs` (split out of `try-upgrade.test.mjs`).
- Ends: nothing new (no r3 finding); takes it out of the blast radius of the run logic. Reuse as is, 100%. Needs `try-state` `makeWriteGuard` export (one line, exists on branch): include in B2-c, not here.
- Tests: ABI >=3 gate, write inside root ok, write to save EACCES, truncate refused, helper env/cwd fixed, unavailable => `boundaryAvailable()` false. Depends: none.

### B2-b · Verdict single source (B1 file)
- Goal: one function decides equivalence for B1 and B2.
- Files: `server/try-state.mjs`, `test/try-state.test.mjs`.
- Ends: r3 H2 (and r2 H4) by design: export `equivalenceOf({files, reasons, skipped, classifier})`; `restoreState` uses it, and B2 consumes the report's status and never recomputes. No classifier + no changed files => per D2. Include the parked `extraReasons` param and `makeWriteGuard` export.
- Tests: table test over {classifier?, changed files?, skipped?, extraReasons?} asserting B1 report status == B2 evidence equivalence for every row. Depends: none.

### B2-c · Upgrade lock and run ledger
- Goal: one-file lock; the evidence reader cannot show a stale pass.
- Files: new `server/try-upgrade-run.mjs` (lock + `listRuns` + `latestEvidence`), new `test/try-upgrade-run.test.mjs`.
- Ends: **r3 M1** (stranded lock): the lock is one O_EXCL file on the shared primitive, so there is no temp owner file to clean and nothing between "published" and "returned". **r3 M2** (stale pass): the lock file carries the runId; `latestEvidence` returns `null`/"crashed" while the lock names a run with no settled run record (live or dead), and compares by (lock runId, then newest settled), not by directory scan alone. Release = token-checked unlink.
- Drops: succession chain (`succ-*`, `own-*`, `lockHolder` walk). Reuse: run.json shape, `markCrashed`, `listRuns`.
- Tests: throw injected after the claim => lock free; kill between acquire and run publish => reader says crashed, not the older pass; dead-owner steal; live owner BUSY; two racers => one winner. Depends: none (D3).

### B2-d · Upgrade run (command mode only)
- Goal: the Continue/upgrade rehearsal over a bounded launcher, no web path.
- Files: `server/try-upgrade.mjs` (now only `runUpgrade`, launcher contract, `rehearse`), `test/try-upgrade.test.mjs` (trimmed).
- Ends: **r3 H1** (writes outside verified dir) and **r3 M3** (preview teardown) by deletion of all preview code: every launched thing runs in `boundedRun` with writable roots inside the run dir. Keeps B2's invariant list; `mode` is `command` or `none`.
- Reuse: install via `git archive`, `launch`, `lastJson`, `evidenceOf`, `statusOf`, original-digest re-checks. Drop: everything in Scope cut 1; the web option docs.
- Tests: no launcher => `not covered` and nothing launched (assert no process spawned, no files outside run dir via a before/after tree hash of home, repo `.git`, scratch root); command launcher writes outside root => EACCES; ORIGINAL_TOUCHED; verdict from B2-b. Run all four B2 test files + `tsc`. Depends: B2-a, B2-b, B2-c.

## Parallel table
| Block | Touches | Clashes with | After |
|---|---|---|---|
| A3-a | try-compose.mjs (+test) | **try-a2-eject** (same file) | A2 merged or rebase |
| A3-b | try-adopt.mjs (+test) | none | A3-a |
| B2-a | try-boundary.mjs/.py (+new test) | none | none |
| B2-b | try-state.mjs (+test) | try-b1-state is merged; none open | none |
| B2-c | try-upgrade-run.mjs (new, +test) | none | none |
| B2-d | try-upgrade.mjs (+test) | none | B2-a, B2-b, B2-c |
Wave 1 in parallel: A3-a, B2-a, B2-b, B2-c (4 workers, disjoint files). Wave 2: A3-b, B2-d. `try-p1-served` (branch-preview.mjs) no longer clashes with B2 after the web cut.

## Reviews
Each slice gets one cross-family Tier A review on its own diff only (stakes A: lock/ref/boundary/verdict). Rule for the loop: a slice that fails twice on the same class is cut, not patched a third time. Blocks A3-b and B2-d must not re-add a process fence or any preview/worktree path.
