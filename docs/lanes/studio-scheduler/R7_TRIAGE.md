# R7 triage: invariant harness vs master and 161eadc4

Harness: `test/onechat-w2-2-invariants.test.mjs`. Spec: `W2_2_REBUILD.md` §4 (branch `w2-2-rebuild-note`).
Runs: default seed 1592594968, 500 cases, `VS_TEST_INV_FORCE=1 VS_TEST_INV_ALL=1`, TMPDIR=~/.cache/vs-test-tmp/w2-2-r7.
161eadc4 checkout: scratch `r7-triage/wt` (detached), with the test file copied in. I1/I2/I3/I5/I8 on 161eadc4 also re-run on seeds 1-4: same picture.

Repro: `VS_TEST_INV_SEED=1592594968 VS_TEST_INV_CASE=<n> VS_TEST_INV_ONLY=<Ix> VS_TEST_INV_FORCE=1 node --test test/onechat-w2-2-invariants.test.mjs`

## Harness bugs fixed in this commit

| # | Bug | Fix |
|---|---|---|
| H1 | `test/setup/hermetic.mjs` strips every `VS_*` env var except `VS_TEST_*`, so none of the `VS_INV_*` knobs (FORCE/CASE/SEED/ONLY) ever reached the test | renamed them to `VS_TEST_INV_*`; added `VS_TEST_INV_ALL=1` (prints every violation) and `VS_TEST_INV_DEBUG=1` (I5 dump) |
| H2 | I5 counted the op's own target row as "untouched" when its value came out equal (a setLaneController to the value it already has, setTeamFolder null on a folderless row), but the splicer may re-serialize an addressed row | a row whose id matches `op.teamId` is touched (cases 7, 23, 117) |
| H3 | I2 required `queued/blocked` after an ok work-unhold, but the same commit may grant the item a slot | `active` accepted (case 147) |
| H4 | I8 checked `release` (allocator `markWorkBlocked`). That op runs an UNSCOPED reconcile by design (like allocateSlots), so it is not one of the §2 scoped lifecycle ops | release is excluded from I8 (cases 66, 76, 90) |
| H5 | I6: the spawn gate and isWorkWakeBlocked got `world.opts` without `teamsConfig`; the static grep dumped a whole file and blocked the dynamic half | every reader gets `teamsConfig`; split into `I6 static` (file:line hits) and `I6 agree` |
| H6 | FORCE on code without the R1/R5 block crashed with a TypeError (`resolver` null, `projectPause` undefined) | under FORCE only, a §2 model `modelProjectPause` / `modelResolver` stands in (diagnostics), and the failure messages show the facts (direction, team posture, saved posture, registryFaulted) |
| H7 | I3 counted cases with no cancel as checked | those are vacuous now: 146/500 cases on 161eadc4 actually cancel a worker |

## Results (violations / cases, after the fixes)

| Inv | master 7c0bf62b | 161eadc4 | Verdict on 161eadc4 | Repro (161eadc4) |
|---|---|---|---|---|
| I1 atomic op | 270 | 281 | **real**: park/posture/resume write the `teams.json` posture mirror (root cause 1). All 281 are "lifecycle op changed teams.json" | case 0 |
| I2 accepted=committed | 93 | 45 | **real**: an effect failure (runner 503) is thrown after `state.json` committed (`mutate` rethrow, root cause 4). After H3, all 45 are this | cases 6, 8, 11 |
| I3 release scope | 205 | 0 (146 checked) | pass. On master it's real: legacy and unscoped drains cancel by team, incl. orphan resume drain (case 5), no-provenance and wrong-lane workers | n/a |
| I4 grep (forced) | 4 hits | 4 hits | **design gap, R1**: `scheduler:78`, `allocator:67`, `allocator:437`, `identity:244` | — |
| I4 fault (forced) | 500 | 500 | **design gap, R1**: no whole-registry 409 `REGISTRY_AMBIGUOUS` at the write boundary (ops succeed, or refuse with per-call messages) | case 0 |
| I5 PATCH bytes | 169 (336 checked) | 0 | pass after H2. Master: real (no splicer, R6 absent: createFolder/setTeamFolder/setDirection rewrite rows) | n/a |
| I6 static (forced) | fail | fail | **design gap, R5**: `restart-request.mjs:1436` re-derives `p.posture === "park"` | — |
| I6 agree (forced, model) | 133 | 136 | **real vs §2** (root cause 3): `isWorkWakeBlocked` ignores direction hold/park (125); `eligible` reads the legacy `team.posture` park over the scheduler's own posture (11) | cases 2, 4, 106 |
| I7 pressure⇒alloc | 0 (49 checked) | 0 (48 checked) | pass | n/a |
| I8 scoped ops | 80 | 0 | pass after H4. Master: real (unscoped lifecycle reconcile demotes other Squads, MEDIUM1) | n/a |
| I9a controller (forced, model) | 404 | 45 | **design gap**: every one of the 45 is `registryFaulted=true`. 161eadc4 handles ambiguity per call, Hub36 decided on a whole-registry fault | case 0 |
| I9b revert-all | 500 (op absent, forced) | 0 | pass | n/a |

Note (not W2-2 scope): `setLaneController`, `setDirection` and `setTeamFolder` have no noop check, so an idempotent call writes the file again and bumps the revision.

## Left

- Re-run master after H7 (only I3's checked count changes) and the full table on seeds 1-4 for I6/I9a.
- The rebuild branches (onechat-w2-2-a/b) run this file without FORCE. Gated tests auto-enable once `server/registry-resolve.mjs` / `projectPause` exist.
