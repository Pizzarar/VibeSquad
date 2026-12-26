# Plan: Calm Restarts (Simplify First, Then Zero-Drain Server & Optional Rolling Runner)

Addresses **idea-2975** (supersedes **idea-2974**'s drain-classification approach).

> **Owner go (Dec 26, 2026, 7:57 AM ET, `ny-7d5815b63ca83cdcd9e2`):** "Yes, tidy then build: simplify restart code first, then make server-only restarts leave agents running." This covers `S1–S5` then `U1–U3`. `U4–U7` still wait for the live measurement checkpoint. It replaces the deferral below.
>
> **Earlier decision (Dec 20, 2026, 12:19 PM ET, `ny-b19eadb5cceafd383e0a`):** Stop idea-2975 at live P2 (`e2ac1de6`, atomic `dist/` swap + `runnerRestartNeeded`) and defer P1 (`server-only` / `build-only` restarts) **until `restart-request` / `sync-runtime` are simplified**. Four P1 branches failed **13 consecutive Tier A reviews** (39 High, 30 Medium) on Dec 20. Since then, `server/restart-request.mjs` grew from 1,744 to **2,057 lines** and `scripts/restart-runtime.mjs` from 1,586 to **1,834 lines**.
>
> **Phase 1 of this plan is that simplification** — 5 small, behaviour-preserving commits (`S1–S5`) that delete duplicated decision paths and remove all 7 root causes before any new restart mode is added.

---

## 1. What the owner will notice

- **Phase 1 (`S1–S5`, simplification):** No behavioural change to live restarts; removes the duplicated locks, readers, guards, and mode calculators that caused 13 failed Tier A reviews.
- **Phase 2 (`U1–U3`, zero-drain `--server-only`):** **~75–77% of all restarts** (every batch where runner code did not change) drop from **10 minutes -> ~0.8 seconds** with **zero** drain and **zero** cut turns. Open browser tabs blink briefly and resync.
- **UI-only (`build` / `frontend-reload`) batches:** Use the same ~0.8 s `--server-only` path instead of a separate `build-only` mode (see §7 for why `build-only` is dropped).
- **Phase 3 (`U4–U7`, rolling runner handoff — gated on Phase 2 results):** Optionally removes the remaining **~23–25% of restarts** where runner code changed, using a draining old runner + primary new runner.

---

## 2. Raw restart records & honest expected gain

Measured read-only across all **357** `~/.vibesquad/restart-20*.json` records (Nov 23 – Dec 26, 2026), `~/.vibesquad/restart-request.json` (last 10 batched requests), and `origin/master` `Live-Needs:` trailers (last 14 days).

### 2.1 Actual restarts (`restart-20*.json`)

| Metric | All 32.8 days (n=357) | Last 14 days (n=319) | Last 7 days (n=159) |
| --- | ---: | ---: | ---: |
| Restarts / day | 10.9 | **22.9** | **22.7** |
| Stopped **both** runner + server | **346 / 346 (100%)** | **312 / 312 (100%)** | **157 / 157 (100%)** |
| Server-only restarts | **0** | **0** | **0** |
| Deferred (background hold) | 11 (3.1%) | 7 (2.2%) | 2 (1.3%) |
| Hit drain timeout & cut agents | **286 (80.1%)** | **256 (80.3%)** | **138 (86.8%)** |
| Reached idle before timeout | 60 (16.8%) | 56 (17.6%) | 19 (11.9%) |
| Agent turns cut mid-flight | **1,342** | **1,074** | **590** |
| Median drain wait (`waitStart` -> `waitEnd`) | **601.3 s** | **601.4 s** | **601.6 s** |
| Total drain wait (`waitStart` -> `waitEnd`) | **50.18 h** (1.53 h/d) | **45.00 h** (**3.23 h/d**) | **23.32 h** (**3.33 h/d**) |
| Median stop-to-healthy downtime | **0.75 s** (max 1.47 s) | **0.75 s** (max 0.96 s) | **0.77 s** (max 0.96 s) |

*Corrections vs. the earlier draft:*
- Earlier draft reported 52.02 h / 46.16 h / 24.66 h of drain wait (3–6% high: summed total `finishedAt - startedAt` instead of `waiting for runner idle` -> `timed out`/`runner idle`) and 166 restarts / 605 cut turns in 7d (calendar-date cutoff instead of 7x24h).
- 8 of the 286 timeouts exited in `< 590 s` (shorter `--timeout` or early exit), not at 600 s.

### 2.2 Per-commit shares vs. actual batched restarts

Per-commit `Live-Needs:` shares overstate the gain because multiple commits batch into one restart: if even one commit in a batch touches `runner/`, the whole batch needs a runner restart.

Every non-deferred `restart-20*.json` record carries `oldHash` and `newHash` (runner code hash before and after restart, 0 missing across all 346 records). Comparing `oldHash === newHash` gives the **ground-truth batched share** of restarts that did not need a runner restart:

| Slice (non-deferred restarts) | `oldHash === newHash` (no runner change) | `oldHash !== newHash` (runner changed) | Drain wait on unchanged runner | Cut turns on unchanged runner |
| --- | ---: | ---: | ---: | ---: |
| **All 32.8 days** (n=346) | **258 (74.6%)** | 88 (25.4%) | **36.88 / 50.18 h (73.5%)** | **952 / 1,342 (70.9%)** |
| **Last 14 days** (n=312) | **241 (77.2%)** | 71 (22.8%) | **34.49 / 45.00 h (76.6%)** | **851 / 1,074 (79.2%)** |
| **Last 7 days** (n=157) | **119 (75.8%)** | 38 (24.2%) | **17.69 / 23.32 h (75.9%)** | **450 / 590 (76.3%)** |

Cross-checks on batch composition:
- `git log` (last 14d, 5,100 commits; 1,324 with `Live-Needs:`): 83.5% of tagged commits had no `runner-restart` (715 server-only, 237 build-only, 152 none, 218 runner-restart, 2 other). Grouping those commits into the 311 inter-restart intervals (208 with trailers): **67 (32.2%)** included `runner-restart`, **109 (52.4%)** were `server-only`, **22 (10.6%)** were `build-only`, and **10 (4.8%)** were `none`. (The 32.2% trailer rate vs. 22.8% actual hash-change rate reflects commits that declared `runner-restart` conservatively without changing the runner's runtime hash.)
- `restart-request.json` history (last 10 batches on Dec 26): **4 / 10 (40%)** had no `runner-restart`, **0 / 10 (0%)** were `build-only` — too small a window to extrapolate from, and confirms `build-only` batches are rare in practice.

**Honest expected gain:**
- **Phase 2 (`--server-only`, after `S1–S5`)** removes **~75–77% of all drains** (~2.5 h/day of drain wait and ~60–64 cut turns/day at current 23/day cadence).
- **Separate `build-only` mode** would only add **~0–10% of batches** over `--server-only` (saving ~0.8 s per batch) while adding an entire second execution/completion path — **not worth it; dropped**.
- **Phase 3 (rolling runner handoff)** targets the remaining **~23–25% of restarts** (~5–6/day, ~0.8 h/day of drain wait, ~16–20 cut turns/day). Keep it **gated behind Phase 2 live measurement**.

---

## 3. Why Dec 20 P1 failed 13 Tier A reviews (69 H+M findings grouped by root cause)

Four branches were attempted on Dec 20 (`bug-2975-p1-server-only` r1–r6 -> `be759a0dd`, `bug-2975-p1b-server-only` r7–r8 -> `d2a5b1d38`, `bug-2975-p1-minimal` r1–r3 -> `43c80a52d`, `bug-2975-p1a-build-only` r1–r2 -> `cbab7378d`). Across **13 Tier A Sol reviews**, reviewers found **39 Highs and 30 Mediums** (plus 2 Lows):

| Round | Reviewer | Branch | Verdict | H/M |
| --- | --- | --- | --- | --- |
| p1 r1 | `rn-4701f7224f06` | `bug-2975-p1-server-only` | FAIL | 4H / 3M (+1L) |
| p1 r2 | `rn-48fc72258431` | `bug-2975-p1-server-only` | FAIL | 3H / 3M |
| p1 r3 | `rn-d12e2d4791b3` | `bug-2975-p1-server-only` | FAIL | 3H / 2M |
| p1 r4 | `rn-016ccedde1e1` | `bug-2975-p1-server-only` | FAIL | 3H / 2M |
| p1 r5 | `rn-1e16e637d816` | `bug-2975-p1-server-only` | FAIL | 4H / 1M |
| p1 r6 | `rn-7159ff80c384` | `bug-2975-p1-server-only` | FAIL | 3H / 1M |
| p1b r7 | `rn-52f313928faf` | `bug-2975-p1b-server-only` | FAIL | 3H / 1M |
| p1b r8 | `rn-72179d14fad6` | `bug-2975-p1b-server-only` | FAIL | 3H / 3M (+1L) |
| minimal r1 | `rn-b61990d82874` | `bug-2975-p1-minimal` | FAIL | 2H / 2M |
| minimal r2 | `rn-3566b953a01c` | `bug-2975-p1-minimal` | FAIL | 2H / 3M |
| minimal r3 | `rn-0035734163f0` | `bug-2975-p1-minimal` | FAIL | 4H / 3M |
| p1a r1 | `rn-c03de2d2ec47` | `bug-2975-p1a-build-only` | FAIL | 3H / 2M |
| p1a r2 | `rn-229f1c6fb2d8` | `bug-2975-p1a-build-only` | FAIL | 2H / 4M |

Every High and Medium finding came from **7 structural root causes** in the current code:

### RC1 — Unpinned, multi-stage target & mode classification (18 findings)
- **Code property:** Tip resolution (`resolveSyncTip`, `server/sync-runtime.mjs:1126`), baseline reading (`build-stamp.json`, `sync-runtime.mjs:1261` and `server/restart-request.mjs:279, 1877`), and mode/needs classification happen in three separate phases across two processes. `runRestartSync` (`sync-runtime.mjs:1178`) imports the target commit's `sync-runtime.mjs` *outside* `sync.lock` (so older tips ignore new guards like `expectedBase`). `restart-request.mjs` mutates `req.needs` in place by auto-adding `"build"` (`:281, :1884`), making legacy/blank requests indistinguishable from explicit `build-only` requests.
- **Findings:** `p1 r1 H1` (fold downgrades full / stale stamp turns blank into build-only), `p1 r2 H1` (pre-P1 request becomes build-only on upgrade), `p1 r3 H3` (mode chosen before sync, never reconciled with promoted range), `p1 r5 H2` (preflight runs git in installed runtime mirror, sync resolves checkout separately), `p1 r6 H1` (production sync drops `baseSha`, re-reads baseline and folded tips), `p1b r7 H1` (P2-era target publisher ignores `expectedBase`), `p1b r8 H1` (legacy publisher path releases `sync.lock` before dispatch), `minimal r1 H2` (publication drift loses original request pin), `minimal r1 M2` (direct `--server-only` bypasses closure check with no stamp), `minimal r2 H2` (commit pin lost on baseline drift fallback), `minimal r2 M2` (CLI accepts fake `--request-id` + `--expected-commit` as closure proof), `minimal r3 H2` (fallback passes mutable refs to sync without `expectedBase`), `minimal r3 H3` (full launch checks `--expected-commit` once before drain, no lock), `minimal r3 M2` (runner `/health` has no boot commit; repeat sync makes closure baseline equal target), `p1a r1 H2` (legacy empty-needs request with auto-added `build` runs build-only), `p1a r2 H1` (guard checks last submitted tip outside `sync.lock` while sync picks descendant of all folded tips), `p1a r2 M1` (`frontend-reload` downgrade to full drops sync).

### RC2 — Unbound, timestamp-guessed completion & 4 duplicate `restart-*.json` readers (13 findings)
- **Code property:** `restart-request.mjs:698` (`matchingResult`) guesses which `restart-<ts>.json` belongs to a firing request by timestamp + `previousResult` (no `requestId` in `restart-<ts>.json` or `restart-progress.json`). Four separate readers (`restart-request.mjs:698`, `restart-coord.mjs:292`, `sync-runtime.mjs:952`, `watch-sets.mjs:633`) independently scan `restart-*.json` without a shared process-coverage contract. Adding a non-`restart-runtime` `build-only` completion path bypassed `reconcileRestartWithWork`, stranded `req.next`, tracked server PID instead of the sync child PID, and stalled `watch-sets`.
- **Findings:** `p1 r1 H3` (build-only record clears deferral + server-restart debt), `p1 r1 M2` (status guesses historical mode from `needs`; failed boot reports 0 start time), `p1 r1 M3` (`vs restart status` opens `result.file` without runtime-home containment/type check), `p1 r2 H3` (full request completes on build-only or manual server-only record), `p1 r2 M2` (build-only skips `reconcileRestartWithWork`), `p1 r3 H1` (unbound completion & progress matching on records without `requestId`), `p1 r3 M2` (build-only writes `ok: true` before verification), `minimal r3 H4` (chained full request stranded when build-only marks parent done), `p1a r1 H3` (crash during build-only sync aborts parent + chained successor after 3h), `p1a r1 M1` (bound restart watch suppresses direct ping then stalls `no-result`), `p1a r2 H2` (crash recovery tracks server PID while child writer still holds `sync.lock`), `p1a r2 M2` (build-only completes on unrelated manual restart; unbound watch completes on build-only), `p1a r2 M3` (failed result write still persists `done` with `result.file: null`).

### RC3 — Two uncoordinated runner stoppers & conflicting staleness/drain models (12 findings)
- **Code property:** `server/runner-supervisor.mjs` (RR1) polls `/health` every 5 s and kills idle runners via `POST /restart-gate` + `killTree`, while `restart-request` / `restart-runtime` use `POST /drain/request` and `POST /drain` + `POST /shutdown`. `/restart-gate` and `/drain*` in `runner/server.mjs` did not mutually exclude cleanly (race between gate admission and drain admission; `409` -> transport error -> `503` rediscovery gaps). `hashRunnerFiles` (`runner/server.mjs:52`) hashes every `.mjs` under `runner/`, conflicting with `runner-closure.mjs` (import graph, excludes `runner/measure.mjs`), and `sync-runtime` always promotes `runner/` files even during a `build-only` sync (causing RR1 to restart the runner).
- **Findings:** `p1 r1 H4` (RR1 restarts idle runner mid-sync between backup/promote renames), `p1 r2 M3` (RR1 hashes `runner/measure.mjs` that closure excludes), `p1 r4 M1` (mode promotion after sync lets RR1 kill runner during request drain), `p1 r5 M1` (drain starting after RR1 health sample races `/restart-gate`), `p1 r6 M1` (drain routes accept drain after `/restart-gate` closes), `p1b r7 M1` (callers log HTTP 409 from closed gate and proceed anyway), `p1b r8 M1` (transport error after 409 drops pending drain admission during RR1 swap), `p1b r8 M3` (pre-step admission writes `(requested)` and suppresses `(draining)` refresh), `minimal r1 M1` (HTTP 503 after 409 clears drain admission and proceeds to shutdown), `minimal r2 M1` (concurrent fold discards 409 deferral and launches), `minimal r3 M1` (suite release between preview and commit persists `firing` on disk before 409 revert), `p1a r1 H1` (build-only sync publishes `runner/` files, triggering RR1 restart).

### RC4 — Split locks with no handoff across publish -> restart (overlaps RC1/RC6)
- **Code property:** `sync.lock` (`sync-runtime.mjs:1374`) is released before `restart-runtime.mjs:970` acquires `restart-runtime.lock`; `restart-request.json` has its own brief lock (`restart-request.mjs:234`). A concurrent sync or manual restart can replace the published runtime in the gap between preflight, sync, and server stop.
- **Findings:** `p1b r7 H2`, `p1b r8 H2`, `minimal r3 H3`, `p1a r2 H1`, `p1a r2 H2`.

### RC5 — Duplicated drain-guard & detachment checks across `cli/vs.mjs` and `restart-runtime.mjs` (7 findings)
- **Code property:** The D2 deferral retry guard (`drainGuard`) lives only in `cli/vs.mjs:4463`, not in `scripts/restart-runtime.mjs` — so promoting `server-only` -> `full` inside `restart-runtime` bypassed it (and duplicating it drifted on missing `heldAgents`). On Windows, `restart-runtime.mjs` uses `taskkill /T /F` (`serverStopMode = 'tree-kill'`), and its runner-detachment checks looked only at `runner.json`, missing a live runner holding `runner.lock` before publishing discovery or a replacement runner spawned mid-wait.
- **Findings:** `p1 r1 H2` (Win32 tree-kills runner with unknown identity / fresh server PID), `p1 r2 H2` (Win32 tree-kills booting runner holding `runner.lock` before `runner.json`), `p1 r3 H2` (Win32 fallback detects lock holder then loses track of it), `p1 r4 H1` (replacement runner holding `runner.lock` during wait gets tree-killed), `p1 r5 H1` (replacement branches call `/shutdown` without draining; supervisor can spawn before either file), `minimal r2 M3` (Linux CLI skips D2 retry guard for `--server-only`, never reapplied on promotion), `minimal r3 M3` (Linux promotion treats missing `heldAgents` as empty).

### RC6 — Bolted-on custom file-copy rollback & fallback recovery on a mutable runtime dir (17 findings)
- **Code property:** Because `syncRuntimeDir` mutates one live runtime dir in place (`server/`, `cli/`, `dist/`, `package.json`, `build-stamp.json`, `live-needs.json`, dist ledgers), P1 added a custom snapshot/restore/delete path (`server/runtime-dir.mjs` + `--rollback-dir`), and `p1-minimal` added a fallback from failed server-only relaunch into full-restart drain. Every layer of custom rollback/fallback opened new security, partial-restore, and availability bugs.
- **Findings:** `p1 r1 M1` (failed boot never restores previous generation), `p1 r2 M1` (production entry point supplies no `rollbackServer`), `p1 r3 M1` (snapshot failure silently ignored; launch throw skips rollback), `p1 r4 H2` (build-only ignores snapshot failure then promotes to server-only without backup), `p1 r4 H3` (`--rollback-dir` CLI arg allows recursive delete outside managed root), `p1 r4 M2` (rollback relaunch reopens failing log file), `p1 r5 H3` (rollback accepts nested dirs / optional requestId / unvalidated entries), `p1 r5 H4` (CLI launch failure deletes snapshot while stamp points to new files), `p1 r6 H2` (snapshot basename != requestId; deletes existing dir before validating manifest), `p1 r6 H3` (failed restore + healthy relaunch deletes snapshot), `p1b r7 H3` (snapshot omits `cli/` and `dist/`, leaving mixed generation), `p1b r8 H2` (snapshot taken outside `sync.lock`), `p1b r8 H3` (rollback silently skips missing manifest entry and reports `restored: true`), `p1b r8 M2` (rollback omits `live-needs.json` and dist retention ledgers), `minimal r1 H1` (failed server-only relaunch + deferred full fallback leaves server down), `minimal r2 H1` (recovery waits 10 min drain before retrying), `minimal r3 H1` (0-s immediate recovery deadline falls into timeout path and cuts active runner turn).

### RC7 — Hardcoded CLI mode copy & uncontained status reads (2 findings + 2 Lows)
- **Code property:** `cli/vs.mjs` prints hardcoded prose predicting how `restart-request` will behave before the state machine runs, contradicting actual transitions.
- **Findings:** `p1a r1 M2` (CLI says build-only drains leads and cancels successor on failure), `p1a r2 M4` (chained CLI copy contradicts itself; active-fold promises build-only before diff check), plus `p1b r8 L1` (unhandledRejection on publication-lock timeout) and `p1 r1 L1` (spike math).

---

## 4. Current decision ownership map (HEAD `b31052f0b`)

| Decision | `cli/vs.mjs` | `server/restart-request.mjs` | `server/sync-runtime.mjs` | `scripts/restart-runtime.mjs` | `server/runner-supervisor.mjs` | Duplicated / conflicting? |
| --- | --- | --- | --- | --- | --- | --- |
| **Choose mode / what needs restarting** | Parses `--needs`, `--kill-background`, `--no-force`, `--timeout` (`:4409, :4444`) | Auto-adds `"build"` into `req.needs` on stale stamp (`:281, :1884`); always fires full `vs restart` (`:1611`) | `liveNeedsSince` + `maybeTrimRunnerRestart` (`:848, :873`) via `runner-closure.mjs` import graph | Ignores `live-needs.json`; always drains + stops both runner & server (`:1066, :1366`) | `hashRunnerFiles(runtimeRunnerDir())` (`:197`) hashes *all* `runner/*.mjs` | **CONFLICT:** `runner-closure.mjs` vs `hashRunnerFiles` disagree on non-imported files (`runner/measure.mjs`). **DUPLICATED:** 4 places interpret `needs`. |
| **Locks held** | None | `restart-request.json` lock (`:234`, brief JSON mutations only); reads `restart-runtime.lock` (`:254`) | `sync.lock` (`:1374`, held for build+copy only; `runRestartSync` `:1178` imports tip *outside* lock) | `restart-runtime.lock` (`:970`, held for detect -> verify); reads `runner.lock` | In-memory `oncePerOwner` WeakMap (`:39`); reads `runner.lock` | **CONFLICT / GAP:** 5 locks; `sync.lock` releases before `restart-runtime.lock` starts; `oncePerOwner` is invisible to `restart-runtime`. |
| **Record & clear debt / deferrals** | Writes synthetic failed `restart-<ts>.json` on launch error (`:4344`); reads `drainGuard` (`:4463`) | Reads `restart-*.json` (`:698`); updates `restart-request.json` | Writes `live-needs.json` (`:1327`); clears debt by scanning `restart-*.json` (`:952`) | Writes `restart-<ts>.json` (`:1020`) and `restart-progress.json` (`:981`) | None | **DUPLICATED:** 2 writers + 4 independent `restart-*.json` readers (`restart-request`, `restart-coord:292`, `sync-runtime:952`, `watch-sets:633`) with no `requestId`. |
| **Hold runner drains & start/stop processes** | Enforces D2 `drainGuard` (`:4463`); spawns `restart-runtime.mjs` detached (`:4525`) | Holds `POST /drain/request` (`:1656`); spawns `sync-runtime` and `vs restart` | Never stops/starts server or runner (publishes files in place, triggering RR1) | Holds `POST /drain` (`:1066`); stops runner (`POST /shutdown`), stops server (systemd / SIGTERM / Win32 `taskkill /T`), starts server + fallback runner | Starts runner on boot/crash (`:192`); kills+restarts idle runner via `POST /restart-gate` + `killTree` (`:59, :145`) | **CONFLICT:** 2 runner stoppers (RR1 vs `restart-runtime`); `/restart-gate` vs `/drain*` not mutually exclusive. **DUPLICATED:** D2 guard only in `cli/vs.mjs`. |
| **Judge success** | Prints hardcoded status copy (`:4418-4440`) | Matches `restart-*.json` by timestamp (`:698`), checks `build-stamp.json`, reconciles work/commitments (`:1770`), promotes `req.next` (`:1840`) | Returns `{synced, commit, live, pending}` | Checks server `/api/health`, systemd `MainPID`, runner `/health` + `newHash`, agent resume (`:1666-1755`) | Logs `restartedFor = disk` (`:268`) | **DUPLICATED:** 3 independent judges (`restart-runtime`, `restart-request`, `watch-sets:674`) with no shared request-bound outcome. |

---

## 5. Phase 1 — Behaviour-preserving simplification (`S1–S5`)

Five small, independently reviewable commits. **Zero behavioural change** to live restarts; each commit pins current behaviour with tests first, merges/deletes duplicated paths instead of adding abstractions, and reverts cleanly with `git revert`.

| Step | Commit goal & what gets merged/deleted | Root causes removed | Files | Pin tests first | Undo |
| --- | --- | --- | --- | --- | --- |
| **S1** | **Unify runner-staleness hash & make `/restart-gate` mutually exclusive with `/drain*`.** Have `hashRunnerFiles` (`runner/server.mjs`) hash the exact file list from `runnerImportClosure` (`server/runner-closure.mjs`) so RR1 and `sync-runtime` always agree. In `runner/server.mjs`, make `POST /restart-gate` return `busy: true` whenever any drain (`vs restart` or `request`) is active, and make `POST /drain` + `POST /drain/request` return `409` while the restart gate is closed; give both callers one shared retry/deferral handler across `409` -> `503`/transport rediscovery. **Intentional behaviour changes in S1:** (a) RR1 now waits while a restart *request* drain is open (mutex with `POST /restart-gate`), and (b) RR1 now hashes the runner's full static import closure (matching `runnerRestartNeeded`, rather than only `runner/**/*.mjs`). | **RC3** | `runner/server.mjs`, `server/runner-closure.mjs`, `server/runner-supervisor.mjs`, `server/restart-request.mjs`, `scripts/restart-runtime.mjs` | `test/runner-supervisor.test.mjs`, `test/drain-bg-hold.test.mjs`, `test/restart-request.test.mjs` | `git revert <S1>` |
| **S2** | **One `restart-*.json` reader + `requestId`-bound result schema.** Add `--request-id <id>` to `restart-runtime.mjs` (passed by `restart-request.mjs:fireArgs`), written into `restart-<ts>.json` (`requestId`, `mode: "full"`, `serverRestarted: true`, `runnerRestarted: true`, `targetCommit`) and `restart-progress.json` (`requestId`). Consolidate the 4 duplicate `restart-*.json` scanners into `server/restart-coord.mjs` with path-containment + regular-file validation, strict `requestId` matching (legacy timestamp fallback only when `requestId` is absent), and shared `coversServer` / `coversRunner` / `coversFull` predicates. | **RC2**, **RC7** (status file read) | `server/restart-coord.mjs`, `scripts/restart-runtime.mjs`, `server/restart-request.mjs`, `server/sync-runtime.mjs`, `server/watch-sets.mjs`, `cli/vs.mjs` | `test/restart-coord.test.mjs`, `test/restart-request.test.mjs`, `test/watch-sets.test.mjs`, `test/sync-runtime-live-needs.test.mjs` | `git revert <S2>` (additive JSON fields) |
| **S3** | **Pin `(baseSha, targetSha)` once under `sync.lock`; stop mutating `req.needs`.** Inside `sync.lock` in `server/sync-runtime.mjs`, resolve folded tips, read `build-stamp.json`, verify optional `expectedBase` (refusing legacy target publishers that cannot honor it when requested), and return `{ baseSha, targetSha, live, pending }`. In `server/restart-request.mjs`, stop mutating `req.needs` with auto-added `"build"` (store `req.autoBuild: true` separately) and pass `--expected-commit <targetSha>` to `restart-runtime.mjs` so it verifies `build-stamp.json` before stopping anything. | **RC1**, **RC4** | `server/sync-runtime.mjs`, `server/restart-request.mjs`, `scripts/restart-runtime.mjs` | `test/sync-runtime.test.mjs`, `test/sync-runtime-live-needs.test.mjs`, `test/restart-request.test.mjs` | `git revert <S3>` |
| **S4** | **Move D2 `drainGuard` into `restart-runtime.mjs` & unify `runner.lock` detection.** Delete the duplicate `drainGuard` call in `cli/vs.mjs:4463` and run it once inside `scripts/restart-runtime.mjs` right after acquiring `restart-runtime.lock` (so direct CLI, `restart-request`, and any future mode promotion all hit the exact same guard with the same `heldAgents` truth). Unify runner detection (`runner.json` + live `runner.lock` PID) into one `detectRunnerState()` helper so a booting runner is never treated as absent. | **RC5** | `scripts/restart-runtime.mjs`, `cli/vs.mjs`, `server/restart-coord.mjs` | `test/restart-runtime.test.mjs`, `test/cli-restart.test.mjs` | `git revert <S4>` |
| **S5** | **Single terminal transition `finishRequest()` + single CLI status formatter.** Merge all terminal completion paths in `server/restart-request.mjs` into one `finishRequest(doc, req, outcome, ctx)` helper that runs stamp verification -> `reconcileRestartWithWork` -> `reconcileCommitments` -> `req.next` promotion -> `notifyClosed` atomically (never persisting `done` before its result exists). Replace the 4 hardcoded prose templates in `cli/vs.mjs:commandRestartRequest` with `rr.formatRequestStatus(req)`. | **RC2** (request side), **RC7** | `server/restart-request.mjs`, `cli/vs.mjs` | `test/restart-request.test.mjs`, `test/cli-restart.test.mjs` | `git revert <S5>` |

### Definition of "simplified enough" (checkable gate before Phase 2)

Phase 2 (`U1–U3`) may start **only when all 5 checks pass**:
1. **One runner-staleness definition & mutex (RC3):** `hashRunnerFiles` imports its file set from `runner-closure.mjs`; a unit test proves `POST /restart-gate` returns `busy: true` under an active drain and `POST /drain*` returns `409` under a closed gate.
2. **One `restart-*.json` reader (RC2):** `git grep -n "restart-20\|restart-\\*" server/ cli/ scripts/` shows only `server/restart-coord.mjs` reading/matching restart records; every `restart-request` fire writes and matches `requestId`.
3. **One pinned sync tuple under `sync.lock` (RC1, RC4):** `runSync` resolves tips, reads `build-stamp.json`, and checks `expectedBase` inside `sync.lock`; `restart-request.mjs` never appends `"build"` into `req.needs` (uses `req.autoBuild`).
4. **One D2 drain-guard site & lock-aware detection (RC5):** `cli/vs.mjs` has **0** calls to `drainGuard()`; `scripts/restart-runtime.mjs` enforces it under `restart-runtime.lock` and checks both `runner.json` and `runner.lock`.
5. **One terminal request transition & status formatter (RC2, RC7):** `restart-request.mjs` sets `state = "done" | "aborted"` only through `finishRequest()`, and `cli/vs.mjs:commandRestartRequest` formats all user replies via `formatRequestStatus()`.

---

## 6. Revised later units (Phase 2 & gated Phase 3)

### Key design changes vs. the original plan
1. **Drop `build-only` mode:** Covers only ~0–10% of batched restarts (0/10 in recent `restart-request.json`), yet caused a disproportionate share of Dec 20 bugs (`p1a` r1–r2, `p1` r1 H3, r2 M2, r3 M2, `minimal` r3 H4). UI-only batches simply use `--server-only` (~0.8 s, 0 drain, 0 cut turns) through the exact same `restart-runtime.mjs` result/watch/reconcile pipeline.
2. **Drop custom file-copy rollback (`server/runtime-dir.mjs` + `--rollback-dir`):** Caused 17 High/Medium findings (`RC6`). On a failed `--server-only` server boot, `restart-runtime.mjs` leaves the live runner untouched (0 cut turns), writes `ok: false` with the error, and lets the server/owner alert via `needs-you` — **never** falling back into a 10-minute full drain or attempting in-place file-copy restore.
3. **Linux/POSIX-only for `--server-only` in U1:** On `win32` (`serverStopMode === "tree-kill"`), `--server-only` unconditionally promotes to `full` before the D2 guard in `restart-runtime.mjs` (eliminating all 5 Win32 detachment Highs until Windows stops `serve.mjs` without `/T`).
4. **Runner `/health` exposes `bootCommit` (in U1):** So closure checks against the live runner never fall back to a repeat-sync `build-stamp.json` (eliminates `minimal r3 M2`).

### Ordered units

| # | Unit | Goal & standalone value | Files | Stakes | Verification | Depends on |
| --- | --- | --- | --- | --- | --- | --- |
| **U1** | **Zero-drain `--server-only` in `restart-runtime.mjs` + `bootCommit` on runner `/health`** | Add `--server-only` to `scripts/restart-runtime.mjs` (Linux/POSIX only; `win32` promotes to `full` before D2 guard). Under `sync.lock` + `restart-runtime.lock`: verify `build-stamp.json === --expected-commit`, verify `runnerRestartNeeded(runner.health.bootCommit, target)` is false AND `pending["runner-restart"]` is empty (fail closed -> promote to `full` before D2 guard), skip runner drain/stop/sweep/resume, keep `runner.json`, bounce `serve.mjs` only (~0.8 s), verify runner PID unchanged + server `/api/health`, write `restart-<ts>.json` (`mode: "server-only", serverRestarted: true, runnerRestarted: false, requestId`). On server relaunch failure: leave runner alive, record `ok: false`, exit non-zero (no custom rollback, no full-drain fallback). | `scripts/restart-runtime.mjs`, `runner/server.mjs`, `cli/vs.mjs`, `test/restart-runtime-server-only.test.mjs` | **high** (Tier A) | Fake server + live fake runner stays same PID, 0 drain calls, `runnerRestarted: false`, `win32` promotes to `full` and hits D2 guard, missing/stale `bootCommit` fails closed to `full`, failed server boot leaves runner alive | `S1–S5` |
| **U2** | **Transient `ECONNREFUSED` retry in MCP & CLI** | Bounded retry (3 attempts: 250 / 500 / 1000 ms) ONLY on pre-connect `ECONNREFUSED` in `server/mcp/tools.mjs:189` (`requestAsCaller`) and `cli/vs.mjs` local server fetches so running agents don't see spurious errors during the ~0.8 s server bounce. Never retries 4xx/5xx or post-connect timeouts. | `server/mcp/tools.mjs`, `cli/vs.mjs`, `test/mcp-server-reconnect-retry.test.mjs` | normal | Stub server down 600 ms then up -> succeeds; 500 and post-connect timeout do NOT retry | Independent (can run alongside `S1–S5`) |
| **U3** | **Mode-aware `restart-request.mjs` (`server-only` fast path)** | After `S3`'s locked sync returns `{ baseSha, targetSha, live, pending }`, if `pending["runner-restart"]` is empty and `runnerRestartNeeded(runner.health.bootCommit, targetSha)` is false (and no `--force-full` flag): skip lead drain-asks and `POST /drain/request`, and fire `vs restart --server-only --request-id <id> --expected-commit <targetSha>` immediately. Uses the exact same `finishRequest()` path. **Eliminates ~75–77% of all drains.** | `server/restart-request.mjs`, `test/restart-request-modes.test.mjs` | **high** (Tier A) | Server-only batch (0 drain asks, fires `--server-only`), UI-only batch (same `--server-only` path), runner-touching batch (still drains & fires `full`), pre-upgrade request defaults to `full` | `U1`, `U2` |
| **—** | **Live measurement checkpoint** | Measure real drain frequency and cut turns for 3–5 days after `U3` is live. Proceed to `U4–U7` only if the remaining ~23–25% runner-touching restarts (~5–6/day, ~0.8 h/day) still justify two-runner complexity. | — | — | Compare `restart-20*.json` before/after `U3` | `U3` live |
| **U4** | **Per-PID child ledgers & safe boot reap** *(Phase 3)* | Move `<home>/children.json` to `<home>/children-<pid>.json` so `sweepOrphans` only sweeps dead PIDs; teach `runner/detached.mjs` boot reap to skip live draining runners. | `runner/children.mjs`, `runner/spawn.mjs`, `runner/server.mjs`, `runner/detached.mjs`, `test/runner-child-ledger-pid.test.mjs` | normal | Live sibling ledger untouched; dead ledger swept | Checkpoint |
| **U5** | **Per-agent ownership lease & `POST /begin-handoff`** *(Phase 3)* | Add draining state to `runner/server.mjs` + `runner/runner.mjs` (`draining/<pid>.json`, release `runner.lock` without killing live agents, `409 HANDOFF_DRAINING` / `409 AGENT_HANDED_OFF`, single-writer log lease, exit 0 when empty + 2 h max cap). | `runner/server.mjs`, `runner/runner.mjs`, `runner/lock.mjs`, `test/runner-handoff.test.mjs` | **high** (Tier A) | Two real runner processes in temp home; duplicate-agent single-writer log invariant | `U4` |
| **U6** | **Dual-runner routing & SSE fan-in in `RunnerClient` / `RunnerBackend`** *(Phase 3)* | While `draining/*.json` is non-empty, fall back to live draining runners on `/verify-agent` `403`, route `input`/`cancel`/`stop-background` (retrying `409 AGENT_HANDED_OFF` on primary), and fan in draining `/events` SSE through the existing `hwm` gate. | `server/backend/runner-client.mjs`, `server/backend/runner-backend.mjs`, `test/runner-client-handoff.test.mjs` | **high** (Tier A) | Old-runner agent verifies MCP token after primary boots; mid-park input retries cleanly; zero duplicate SSE events | `U5` |
| **U7** | **Wire rolling handoff into `superviseRunner`, `restart-runtime.mjs`, and `restart-request.mjs`** *(Phase 3)* | When `runner-restart` is needed and target supports `/begin-handoff`, hand off instead of draining+stopping; keep `404` fallback to existing full drain. | `server/runner-supervisor.mjs`, `scripts/restart-runtime.mjs`, `server/restart-request.mjs`, `test/restart-rolling-handoff.test.mjs` | normal | End-to-end rolling restart with mid-turn mock agent -> 0 cut turns, 0 drain wait, 404 fallback works | `U3`, `U6` |

---

## 7. Traceability: how every Dec 20 finding is made impossible

| Dec 20 findings | Root cause | Made impossible by |
| --- | --- | --- |
| `p1 r1 H1`, `p1 r2 H1`, `p1a r1 H2` | RC1 (auto-adding `build` into `req.needs`; legacy mode fallback) | **S3** (`req.autoBuild` kept separate from `req.needs`; legacy requests default to `full`) + **dropped `build-only` mode** |
| `p1 r3 H3`, `p1 r5 H2`, `p1 r6 H1`, `p1b r7 H1`, `p1b r8 H1`, `minimal r1 H2`, `r2 H2`, `r3 H2`, `r3 H3`, `p1a r2 H1`, `r2 M1` | RC1 & RC4 (unpinned target/base across `restart-request` -> `sync-runtime` -> `restart-runtime`; unlocked legacy publisher) | **S3** (resolve tips + read stamp + check `expectedBase` inside `sync.lock`; `--expected-commit` verified before stop) + **U1** (verifies stamp under `sync.lock` + `restart-runtime.lock`) |
| `minimal r1 M2`, `r2 M2`, `r3 M2` | RC1 (direct `--server-only` bypasses closure check; runner `/health` lacks `bootCommit`) | **U1** (`runner/server.mjs` exposes `bootCommit` on `/health`; `restart-runtime.mjs` always runs closure check against `bootCommit` and fails closed to `full`) |
| `p1 r1 H3`, `r1 M2`, `r1 M3`, `r2 H3`, `r3 H1`, `p1a r2 M2` | RC2 (timestamp-guessed completion, 4 duplicate readers, uncontained `result.file`) | **S2** (single reader in `server/restart-coord.mjs`, path-contained, strict `requestId` matching + `coversServer`/`coversRunner` predicates) |
| `p1 r2 M2`, `r3 M2`, `minimal r3 H4`, `p1a r1 H3`, `r1 M1`, `r2 H2`, `r2 M3` | RC2 (`build-only` skipped `restart-runtime`, `reconcileRestartWithWork`, watches, and `req.next`) | **S5** (single `finishRequest()` transition) + **dropped `build-only` mode** (every request goes through `restart-runtime.mjs` and writes a `requestId`-bound result) |
| `p1 r1 H4`, `r2 M3`, `r4 M1`, `r5 M1`, `r6 M1`, `p1b r7 M1`, `r8 M1`, `r8 M3`, `minimal r1 M1`, `r2 M1`, `r3 M1`, `p1a r1 H1` | RC3 (RR1 vs `restart-runtime` drain/gate races; `hashRunnerFiles` vs closure mismatch; `build-only` promoting `runner/`) | **S1** (shared closure hash + `/restart-gate` vs `/drain*` mutex + unified `409`/rediscovery handler) + **dropped `build-only` mode** |
| `p1 r1 H2`, `r2 H2`, `r3 H2`, `r4 H1`, `r5 H1`, `minimal r2 M3`, `r3 M3` | RC5 (D2 guard only in CLI; Win32 `taskkill /T` detachment heuristics) | **S4** (single D2 `drainGuard` inside `restart-runtime.mjs` + `detectRunnerState()` reading `runner.lock`) + **U1** (`win32` unconditionally promotes `--server-only` to `full` before D2 guard) |
| `p1 r1 M1`, `r2 M1`, `r3 M1`, `r4 H2`, `r4 H3`, `r4 M2`, `r5 H3`, `r5 H4`, `r6 H2`, `r6 H3`, `p1b r7 H3`, `r8 H2`, `r8 H3`, `r8 M2`, `minimal r1 H1`, `r2 H1`, `r3 H1` | RC6 (custom file-copy rollback + failed-relaunch full-drain fallback) | **Dropped custom rollback & full-drain fallback in U1** (failed `--server-only` boot leaves runner alive, records `ok: false`, alerts via `needs-you`) |
| `p1a r1 M2`, `p1a r2 M4`, `p1b r8 L1`, `p1 r1 L1` | RC7 (hardcoded CLI prose, lock-timeout unhandledRejection, spike math) | **S5** (CLI uses `formatRequestStatus()`), **S3** (handled lock-timeout rejection), **§2** (corrected raw-record math) |

---

## 8. Remaining spikes (before or during Phase 2)

1. **`serve.mjs` SIGTERM latency with open SSE streams (before U1):** Time `SIGTERM` on a temp `serve.mjs` with an active `/__vibesquad/runner/events` SSE client; if keep-alive SSE sockets delay shutdown, destroy SSE responses explicitly on `SIGTERM` in U1.
2. **Try-frame & interactive web terminals on `--server-only` (during U1):** `server/terminals.mjs:52` and `server/workspace-scripts.mjs:30` exit on `onServerExit` and `server/try-frame.mjs:316` drops ephemeral tokens. Confirm whether silently closing them (same as today's full restart) is fine or should log a note.
3. **Windows non-tree server stop (only if Windows `--server-only` is later wanted):** Verify `taskkill /F /PID <servePid>` (without `/T`) leaves a detached runner untouched and cleans up terminals/workspace scripts cleanly; until then, Windows stays on `full`.
