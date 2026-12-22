# PLAN · Try re-slice 2: one claim primitive (12-22)
Planning only. Base origin/master b1d42b6d. Everything stays behind `VS_TRY_COMPOSE` (default off). Parents: `PLAN_TRY_FIRST_1221.md`, `PLAN_TRY_RESLICE_1221.md`, `PLAN_TRY_RESLICE_C2P1_1221.md`. Format follows them.

## Wave 1 result
| Slice | Branch @tip | r1 | r2 | Status |
|---|---|---|---|---|
| A3-a | try-a3a-heal 4ae73172 | `rn-6ed4f6d84809` 0/2/0 | `rn-6be0af9e9b83` 1/2/0 | **cut** (idea-3207) |
| B2-a | try-b2a-boundary 9e28c2b6 | `rn-b727684ae89e` 2/5/1 | `rn-5b290a5a21ee` 2/1/0 | **cut** (idea-3212) |
| B2-c | try-b2c-runlock 54582929 | `rn-881d1c60311f` 2/4/1 | `rn-b215f1f76a4e` 1/2/1 | **cut** (Hub148) |
| C2-a | try-c2a-breaker ceae033a | `rn-af88394cb944` 0/5/1 | `rn-a89b9917fe98` 0/4/0 | **cut** (idea-3214) |
| B2-b | try-b2b-verdict 08b9bdac | PASS | | keep, unmerged |
| P1-a | try-p1a-identity e1691c58 | unreviewed | | keep, needs review |

## Why they failed again
Race findings, by slice, all in hand-rolled exclusion code:
- A3-a: PID reuse strands the claim chain (r1 M2); `?` boot-id fallback lets a waiter steal a live lock (r2 M2). Plus git-ref CAS issues: symref swap (r1 M1), unvalidated `tipSha` in `update-ref --stdin` (r2 H1), probe errors commit and probe binds another repo path (r2 M1).
- B2-c: age-based reap of a live claimant (r1 H1) and of a live recovery guard (r2 H1); release errors strand the lock (r1 M1/M4) and recovery only works in the same process (r2 M1); wall-clock order (r1 M2), run-id reuse (r1 M3), unreadable newest record hides behind an older pass (r2 M2); evidence not bound to the composition SHA (r1 H2).
- C2-a: none in a lock. It failed on the input: timeline rows instead of raw completion events (r1 M3, r2 M2), whitespace chunks dropped (r2 M1), branch-ref fallback (r1 M4, r2 M3), ack vs re-review (r1 M5, r2 M4).
Each exclusion bug comes from the same design: a lock file, a PID check and a stale-recovery rule. If the kernel drops the lock when the holder dies, there is no stale state left to recover, so that whole class of finding cannot happen.

## Existing primitives checked (R14)
- `server/file-lock.mjs` (`withFileLock[Sync]`, `reapStaleLock`, `updateJsonFile`, 32 importers): O_EXCL + pid + `processStart` (boot_id/starttime, :55-76) + `.reap` guard. **It reaps a live holder after `FILE_LOCK_STALE_MS` = 30 s (:19, :91).** That is fine for short commits but wrong for an upgrade run or a merge rehearsal, which is why each slice wrote its own lock. Keep it for its current callers. Try code stops using it.
- `runner/lock.mjs` (`tryCreateLock`, `acquireStartLock`, `pidAlive`): the same family, plus `STALE_START_LOCK_MS` 15 s. Not for try.
- `server/try-compose.mjs:107-143` `withLock` on master (A1, merged): this is a 4th hand-roll (link/rename steal, token check). It gets replaced in A3-a2.
- `server/proc-tree.mjs parseProcStat` gives the start time. It is used only by file-lock. Once the kernel owns the lock, nothing needs it.
- **flock(2):** Node 22 has no binding, and the repo has no `fs-ext`/`proper-lockfile`-style dependency (package.json checked). `/usr/bin/flock` and python3 exist on Linux only.
- **`node:sqlite`** (built in, Node v22.23.5 here; already imported by `runner/limits.mjs:405`): SQLite takes fcntl/LockFileEx byte locks. The OS releases them when the process dies, and SQLite manages its own fd/inode lock table, so two connections in one process exclude each other correctly. It prints an `ExperimentalWarning` on first import (seen live).
- Mount namespace / bwrap for B2-a: `unshare --user --map-root-user` → `Operation not permitted`, `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` = 1, `bwrap` not installed. So an unprivileged read-only view is not available on this host.

## Design calls (leans; act unless the lead says otherwise)
- **D1 Primitive = `node:sqlite`**, one DB file per key under `tryStateDir()/claims/`. Lean yes: it is cross-platform (Windows on mediapp), built in, the kernel drops the lock on death, and it gives an atomic monotonic seq and atomic rows. Fallback if L0's tests show a blocker, such as the experimental API changing or Windows lock semantics: a python `fcntl.flock` holder child (Linux/mac only; Windows → `not covered`).
- **D2 Drop the B2-a boundary from v1** (see B2 below). Lean yes.
- **D3 C2 does not use the primitive.** It is pure and owns no state. Its park card keeps the per-event key from the parent plan.
- **D4 P1-b moves its commit lock from `withFileLock` to L0 `claim`**, so that every try slice uses one primitive. It is a short hold either way. Lean yes.

## L0 · `try-claim` (new, stakes A)
- Goal: one claim/lock primitive with no PID check, no age reap and no stale recovery.
- Files: new `server/try-claim.mjs`, new `test/try-claim.test.mjs`, new `test/fixtures/try-claim-child.mjs` (contender process).
- API:
  - `claim(key, {dir, timeoutMs=5000, pollMs=25}) → Promise<Claim>`. Opens `<dir>/<sha256(key)>.db` with `busy_timeout=0` and runs `BEGIN EXCLUSIVE`. On SQLITE_BUSY it retries with an async `setTimeout`, never a sync busy-wait, because `DatabaseSync` would block the event loop. On timeout it throws `CLAIM_BUSY`.
  - Under the lock: `seq = ++meta.seq`. This connection holds the lock for the whole claim, and the counter is written through a second, short connection to `<db>.seq.db`, so the seq stays durable even if the holder later dies.
  - `Claim = {key, seq, token, assertHeld(), append(row), release()}`. `release()` = `ROLLBACK` + `close()`, idempotent, and it never throws after the lock is gone, because closing the fd frees the lock.
  - `probe(key) → "held"|"free"` (nonblocking `BEGIN IMMEDIATE` + rollback).
  - `ledger(key).list() → rows ordered by seq`. `append` writes `{seq, ...row}` in one transaction to `<db>.ledger.db` and refuses unless this claim's `seq` is the current one (fencing).
  - A read error throws `CLAIM_UNREADABLE`. It never yields a partial list.
- Path safety: `dir` is `realpath`'d once, each component is `lstat`-checked (not a symlink) before open, and the key is hashed, never used raw (closes the B2-c L1 class for claims).
- Tests (concurrency suite, real child processes, `TMPDIR=~/.cache/vs-test-tmp/l0`):
  `mutual exclusion: 8 children x 50 increments of a non-atomic counter file == 400`,
  `SIGKILL holder mid-hold: next contender acquires < 1 s, seq strictly increases`,
  `kill during BEGIN: no stuck lock`,
  `same process, two claims on one key: second CLAIM_BUSY until release`,
  `no pid logic: try-claim.mjs reads no pid/boot_id/start time` (static grep test; PID reuse can't affect a kernel lock),
  `release twice / release after close error: lock free, no throw`,
  `probe held/free across processes`,
  `append from a superseded claim refused (fence)`,
  `ledger list after torn write (kill mid-append): last row absent or complete, never partial`,
  `unreadable db → CLAIM_UNREADABLE, never []`,
  `symlinked dir component refused`,
  `no busy-wait: event loop ticks while contending`.
  Also run `npm run typecheck`.
- Depends: none.

## A3 on L0
### A3-a2 · Compose lock + ref CAS (stakes A)
- Files: `server/try-compose.mjs`, `test/try-compose.test.mjs`. Start from origin/master, not the cut branch. Port only the parts the reviews accepted from 4ae73172: the lock-key-derived ref/record name, the symbolic-ref refusal and the stale-CAS rejection.
- Change: replace `withLock` (:107-143) with `claim("compose/<repoId>/<project>/<n>")`. Delete the claim chain, `removeIfDead`, the boot-id/PID code and `.own/.dead` files. `heal(rec, key)` takes its identity from the claim key.
- Must close: r1 M2 and r2 M2 by deletion. r2 H1: `tipSha`/`old` must match `^[0-9a-f]{40}$` (sha1) or `^[0-9a-f]{64}$`, checked against `git rev-parse --show-object-format`, before any line reaches `update-ref --stdin`. r1 M1 + r2 M1: `realpath` the repo once, pass `--git-dir=<real>/.git` to both the probe and the writer, check the ref type while the prepared transaction holds the ref lock, and `abort` on **any** probe error.
- Tests: `heal: tipSha with newline/space/short/wrong-format refused, no ref moves`, `symref created after locked read, before commit: aborted`, `probe throws: transaction aborted, ref unchanged`, `repo symlink retargeted mid-op: second repo untouched`, `holder SIGKILLed: next op proceeds, no LOCKED`, plus the 27 existing tests.
- Clash: `try-a2-eject` (open, +848 lines, touches try-compose.mjs). Land A2 first or rebase on it, as the parent plan says.
### A3-b · unchanged from the parent plan. It depends on A3-a2 and must call `claim`, not a new lock.

## B2
### B2-a · boundary: drop from v1 (D2)
A Landlock-only design cannot guarantee "the original save is unwritable". chmod/chown/utime/xattr are outside Landlock (r1 H1). The post-hoc restore fails open (r2 H1). The root scan skips unreadable subtrees (r2 H2). A real read-only view needs a mount namespace or bwrap, which this host refuses to unprivileged processes (see the R14 check). Enabling that needs an owner sudo change: AppArmor profile + bwrap.
- **v1 replacement (folds into B2-d, no new file):** copy-in plus detect-and-refuse.
  1. Before launch, snapshot the original save: content digest + mode/uid/gid/mtime/xattr per entry. Use `readdir` with errors → **refuse to run** (fail closed, never skip).
  2. Give the workload an independent copy (`copyFile`, no links). Assert `nlink == 1` for every copied file.
  3. Point the workload only at the copy, through the launcher env/cwd.
  4. After the run, re-snapshot. Any drift → `ORIGINAL_TOUCHED`, the run fails, and the card names B1's pre-run snapshot for restore.
- **Risk stated:** in v1, a same-user command can still change the original save (content via an absolute path, or metadata). VS detects this and fails the run, but **does not prevent it**. The UI must say "runs as you; changes to your save are detected, not blocked". Accept it for v1: launchers are the owner's own project commands, not untrusted code.
- v2 (carded, not planned): `B2-a2` read-only view via bwrap + a VS AppArmor profile. Needs an owner machine change.
### B2-c2 · Run ledger on L0 (stakes A)
- Files: new `server/try-upgrade-run.mjs`, new `test/try-upgrade-run.test.mjs`. Port the run-record shape from 54582929. Do not port the lock or recovery code.
- Design: `claim("upgrade/<composition>")` is held for the whole run. `runId = claim.seq`. Settlement goes through `claim.append({runId, compositionSha, status})` **before** `release()`. `latestEvidence(composition, currentSha)` works as follows: `probe` held → `running`; the newest row by seq unsettled and the claim free → `crashed`; newest row `compositionSha ≠ currentSha` → `null`; `CLAIM_UNREADABLE` → `indeterminate`. It never falls back to an older row.
- Must close, each with a test: r1 H1 / r2 H1 `live claimant never reaped: 4 procs x 20 runs, max one in callback`. r1 H2 `tip changed under same n hides old pass`. r1 M1 `callback returns without settle → crashed, not prior pass`. r1 M2 `same-ms settles ordered by seq`. r1 M3 `runId never reused across crash` (seq monotonic). r1 M4 / r2 M1 `release error in proc A: proc B acquires immediately`. r2 M2 `unreadable ledger → indeterminate`. L1: covered by L0 path safety.
- Depends: L0.
### B2-d · as in the parent plan, with B2-a removed. It adds the copy-in/detect steps above and runs only on B2-b + B2-c2. Tests add `snapshot readdir EACCES → refuse, nothing launched`, `chmod/utime on original → ORIGINAL_TOUCHED`, `hard-linked source file → copy has nlink 1`.

## C2 on raw events (no L0)
### C2-a2 · Breaker over runner events (stakes B, pure module)
- Files: new `server/review-breaker.mjs`, new `test/review-breaker.test.mjs`. Port `assessReviewLoop`'s ancestry checks and its PASS-reset fix from ceae033a. Both passed r2.
- Input is **only** the raw JSONL events (`turn_done`, `output`, `input` with `seq`/`steerOnly`/provenance, as appended at `runner/runner.mjs:2703,2729`). Delete `completedReviewTurns(entries)` and every `toTimeline` path. The C2-b caller loads events, not timeline rows.
- Must close: r1 M3 / r2 M2 `queued follow-up finishing empty: two completed turns, verdict kept` (fixture taken from a real log). r2 M1 `chunks "PASS"," ","0/0/0 <sha>" assemble with the space` (join the raw chunks and trim once at the end, never per chunk). r1 M4 / r2 M3 `explicit tip unreadable → unknown, no branch-ref fallback`. r1 M5 / r2 M4: a turn counts as a review only if the `input` event that opened it is a review request. That means the spawn prompt (`runner.mjs:1126`), or an input whose provenance matches the caller-supplied `requestSeqs` set. A request turn with an empty reply → `park/unreadable`. Non-request chatter after a PASS is ignored. Tests: `ack after PASS stays open`, `requested re-review with empty reply parks`.
- **Design note for the lead:** C2-b must pass `requestSeqs`, which are the input seqs Hub/lead sent as review asks. If the provenance does not identify them, C2-b needs a one-field `review:true` on `send`, and that touches the runner. Flag it before C2-b starts.
- Depends: none. C2-b follows (parent plan, D2 there).

## P1
P1-a e1691c58 goes to review as is. P1-b follows the parent plan, with its commit lock = L0 `claim("preview/<slug>")` instead of `withFileLock` (D4).

## Parallel table
| Block | Touches | Clashes with | After | Stakes |
|---|---|---|---|---|
| L0 | try-claim.mjs (new), test + fixture (new) | none | none | A |
| C2-a2 | review-breaker.mjs (new), test (new) | none | none | B |
| P1-a review | (review only) | none | none | A-adj |
| A3-a2 | try-compose.mjs, test | **try-a2-eject** (same file) | L0, A2 | A |
| B2-c2 | try-upgrade-run.mjs (new), test (new) | none | L0 | A |
| A3-b | try-adopt.mjs, test | none | A3-a2 | A |
| B2-d | try-upgrade.mjs, test | none | B2-b, B2-c2 | A |
| C2-b | agent-duties.ts (3 sites), test | `@bug` idea-3172 block | C2-a2 | A-adj |
| P1-b | branch-preview.mjs, test | P1-a (same file) | P1-a, L0 | A-adj |
Wave 1 now: L0, C2-a2, P1-a review (3 in parallel, disjoint files). Wave 2: A3-a2, B2-c2, C2-b, P1-b. Wave 3: A3-b, B2-d.

## Reviews and cut rule
Each slice gets one cross-family review of its own diff. L0's reviewer gets the concurrency suite and is asked to break it. Two FAILs on the same class cut the slice. **If L0 is cut, stop the try lock work and escalate. Do not let a slice hand-roll a lock again.** Rule for every slice: `grep -nE "pidAlive|boot_id|processStart|staleMs|\.own|\.dead|\.reap" server/try-*.mjs` must be empty.

## Decided
- Primitives checked: `server/file-lock.mjs` (30 s live reap, not for long holds), `runner/lock.mjs`, master `try-compose.mjs:107-143 withLock`, `proc-tree.mjs parseProcStat`, `node:sqlite` (`runner/limits.mjs:405`), `/usr/bin/flock`, python3 `fcntl`, package.json deps (no lock dependency), `unshare`/bwrap/AppArmor userns sysctl (=1, refused).
- Chosen: `node:sqlite` exclusive transaction as the single try claim primitive (D1), with the flock helper as fallback. B2-a is dropped from v1 for copy-in + detect, risk stated (D2). C2 stays free of the primitive (D3). P1-b moves to it (D4).

## Not verified
- I did not run `BEGIN EXCLUSIVE` cross-process or on Windows. L0's first test proves it.
- The experimental-warning noise in server logs.
- Whether runner `input` provenance identifies review asks (C2 note).
- The current state of `try-a2-eject`.
