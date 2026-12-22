# PLAN · Try-first: Composed Try, Continue-my-project, bound verdict (prop-09954ade rev 3, Parts 1-3)

Owner authorized the Promise 12-21. Scope = Parts 1-3 only (Parts 4-10 of the conference slate are not here). Source: `docs/vision/VS_INTENT.md` + `VS_INVENTORY.md` (copied in), conference "VibeSquad: what each feature and promise needs to succeed", last round `slateAfter` (promise lines 1-3, TRY CONTRACT, FULL-SIZE REVERSIBLE EXPLORE). I could not read the proposal body itself (`vs proposal show` is lead/Overlord-only for me); the Parts text is taken from the task brief + slate.

**Acceptance (owner):** open a composed Try of VibeSquad at the changed moment, Eject a take, keep a working build, see the verdict on the Try.

## Rules for every block
Build full-size, beside the current flow, behind flag `VS_TRY_COMPOSE` (default off; read in one helper `server/try-compose-flag.mjs`, owned by A1). Current Try/preview/Review paths stay untouched and authoritative. Hard gates unchanged: master push, release, deletes, money, Tier A review independence. Adopt never pushes; it produces a rehearsal and an assent that the existing push gate still has to honor.

## Existing code (checked on tip 94202ef7)
| Piece | Where | Use |
|---|---|---|
| Branch preview: scratch worktree build, own 127.0.0.1 port, pin, badge. Gaps: `:173-178` refresh stops the running preview BEFORE the replacement builds; `:194,223-225` build output stays a local path and `registerVersion` is skipped when the pin already has this SHA | `server/branch-preview.mjs:166` `startPreview`, `:139` `previewBadge`, `:49` `registerPreviewBuildHook`; `server/branch-preview-serve.mjs:22`; CLI `cli/vs.mjs:760` | Reuse as the Try runtime for a composition |
| Hits with SHA, `meta`, resolve events | `server/preview-hits.mjs:161` `addHit`, `:241` `resolveHit`, `:85` `onHitResolved` | Reuse; no second format |
| Playable versions, judging session, pin, protect | `server/playable-versions.mjs:95` `registerVersion`, `:153` `pinJudgingSession`, `:184` `protectVersion`; HTTP `server/vibesquad-api.mjs:430` | Composition = a registered version |
| Release candidate registry + publish | `server/release-versions.mjs:17` `registerReleaseCandidate`; `server/release.mjs:553-561,615,735-737` registration failure is only a warning and publish proceeds separately (@rel owns release.mjs) | Not a gate: C3 puts the proof check at the Desk pre-publish boundary instead |
| Verdict parse/gate | `server/verdict.mjs:163` `parseVerdictLine`, `:410` `reviewVerdict`, `:510` `evaluateVerdictGate` (codes `:501`), `:652` `latestRecordedVerdict`, `:720` `evaluateMergeVerdicts` | C1 extends; a missing line is already `noVerdict` (code 2) not FAIL |
| Round cap | `server/hooks/agent-duties.ts:1453` `REVIEW_ROUND_CAP = 2`; `:1457` `countBranchReviewFails` (counts distinct FAIL reviewers by branch name); spawn refusal `:4262-4290` (`REVIEW_ROUND_CAP`, override via `independentDecision`) | C2 reworks |
| Try UI | `src/ShellV2TryMonitor.tsx:12` (button + dialog), `src/shellV2TryMonitorLog*` | A5 adds a door beside it |
| Judgments on versions | `cli/vs.mjs:723` `vs judgment` | Eject "reject" vs "exclude" reuses kinds |
| Not existing | `vs try` (no verb in `cli/vs.mjs`), any compose/eject/adopt, state fork, artifact-bound verdict | New |

## Reuse / superseded (prop-abb052f4 `docs/PLAN_ONE_CHAT_TRY_SHIP.md`, prop-b5f937b3 Live Try)
Source location: `docs/PLAN_TRY_PIPE_1219.md` and `docs/PLAN_ONE_CHAT_TRY_SHIP.md` are NOT in this branch tip nor in `origin/master`; they exist only in the main checkout working tree (`~/projects/VibeSquad/docs/`, read there). Cite those paths; they must land on master before a worker is told to read them (carded, not blocking).
Hub49 ruling: prop-b5f937b3 "Live Try" is the Cockpit + Timeline revamp mock (already live), not the Try Pipe; it is not folded here. The Try Pipe line (`docs/PLAN_TRY_PIPE_1219.md` TP1-TP6, TS2/TS7) is reused as below.
- **Reused as is:** TS2 preview serving + TS7 pin/badge/SHA-tagged hits (P1, on master); TP1 `vs try` core when it lands (B2 launches through it, web-only fallback until then); TP2 web leg; TP3 hit wiring; TP4 Android via DeviceHost (not in this plan).
- **Superseded:** TS8 candidate-SHA wave ship (C3 release proof on the Try + A3 Adopt rehearsal replace it); TS6 worktree merge queue as the way work reaches master (slate: dispatcher merge removed; composition outside master); P5 Ship; P6 flagged mid-air stubs (composition + Eject replaces "ship dark behind flags").
- **Folded:** TP6 upgrade-over-prior check becomes B1/B2 (stakes tierA-invariant kept). TS3/TS4 fix-forward and delta re-review stay in P3 of the old plan, untouched; C2's breaker is its stop rule.
- **Untouched:** TS5 segment ledger (P2) and the old Q1-Q3 answers.

## Blocks (12 units; wave 1 built: A1, B1, C1)
| # | Block | Touches (owned) | Stakes | Needs |
|---|---|---|---|---|
| A1 (DONE `2a9d3df3`) | Composition record + forked state: `try/<project>/<n>` branch, ordered `takes[]`, base master sha, journal for simulated decisions, build via `startPreview` | new `server/try-compose.mjs`, `server/try-compose-flag.mjs`, `test/try-compose.test.*` | normal | none |
| A2 | Dependency-aware Eject: file/hunk overlap + merge-order analysis names the smallest removal set; `exclude` (temporary) vs `reject` (blocks re-add by dispatcher) | new `server/try-eject.mjs` + test | normal | A1 record shape |
| A3 | Adopt rehearsal: dry merge of the composition onto current master in a scratch worktree; output = included/excluded takes, files, working-state consequences, clearance; assent bound to candidate sha, any change invalidates it | new `server/try-adopt.mjs` + test | **A-adjacent** (master path); cross-family Review | A1 |
| A4 | API + CLI: `vs compose <open\|eject\|adopt --rehearse\|status>` (not `vs try`: that verb is TP1's); routes under `/__vibesquad/compose` | `cli/vs.mjs` (new verb block only), new `server/try-compose-api.mjs`, one mount line in `server/vibesquad-api.mjs` | normal | A1-A3 contract |
| A5 | UI: Composed Try panel, two doors "Show me the change" / "Continue my project", take list with Eject, Adopt rehearsal card; also the verdict badge + "what passed / unchecked / why parked" (former C4, merged: same files); mounted as a separate entry | new `src/ComposedTry*.tsx`, `src/ComposedTryVerdict.tsx`, `src/composedTry.css`; one door link in `src/ShellV2TryMonitor.tsx:12` | normal + UX Review | A4, B2 (Continue door needs the upgrade contract), C1 |
| B1 (DONE `794d6b37`) | State recovery: snapshot project save/state dir, fork into the Try, restore without overwrite (incompatible progress kept as a parallel save), says "not equivalent" where migration is partial | new `server/try-state.mjs` + test | **tierA-invariant** (data loss) | none |
| B2 | Continue door + upgrade rehearsal: install previous working version in the fork, upgrade to the composition, drive to the change through normal navigation; discloses which path evidence covers (prepared vs real upgrade) | new `server/try-upgrade.mjs` + test; calls TP1 when present | **tierA-invariant** | A1, B1 |
| C1 (DONE `6b9e659c`) | Typed artifact-bound verdict: `classifyVerdict` returns `pass\|fail\|unreadable\|stale\|unchecked` bound to `{commit, artifactHash}`; `hashArtifact` + `artifactHash` on `registerVersion` (DONE wave 1, `6b9e659c`; hash at register time only, so it does not cover served output: P1 closes that) | `server/verdict.mjs` (+ `.d.mts`), `server/playable-versions.mjs` (hash field only) | **tierA-invariant** | none |
| C2 | Review breaker, two separated parts in one file. (a) **Loop management:** 2 rounds without measurable progress (finding set not shrinking on the same artifact lineage) parks the loop; `unreadable` never counts as a FAIL round. (b) **Tier A independence enforcement** (the hard gate the park guards: a reviewer of the writer's family or an `independentDecision` override must not be used to escape a stuck loop): parking never relaxes the spawn refusal; the only way past a park is a cross-family Review or the existing logged override. Unreadable resolution: bounded retry (2) with the format-pinned prompt on the same reviewer, then ONE re-run on a different-family reviewer; if still unreadable, park card to the lead with the raw text and the lead decides (re-review / waive with logged override). It ends in a human-visible decision, never an endless retry or a silent pass | `server/hooks/agent-duties.ts:1453-1520` and `:4262-4290` only | **tierA-invariant** | C1 |
| C3 | Release proof at the Desk pre-publish boundary (not `registerReleaseCandidate`: its failure is a warning, `release.mjs:553-561,615,735-737`). A pre-publish check reads the verdict bound to the composition sha + the served artifact hash (P1); stale/unchecked/unreadable blocks publish and Adopt clearance; all existing release checks kept, nothing relaxed. Adopt reads the same helper. **Needs Release Desk lane coordination: @rel owns `release.mjs`; the call-site edit is theirs (Buddy handoff), C3 ships the helper + test.** | new `server/try-release-proof.mjs` + test, `server/try-adopt.mjs` (call site); `server/release.mjs` edit by @rel only | A (release path) | A3, C1, P1 |
| P1 | Served-artifact identity + staged refresh, sole writer of `branch-preview.mjs`. (H1) On EVERY build, including same-SHA rebuild, `hashArtifact(dist)` is stored in the pin/state record and registered (version meta updated, or a new version when the hash changed); attestation/verdict binds `{commit, artifactHash}` of what is served, not what was registered once. (M1) Eject/refresh builds on a separate ref/scratch, carries the forked save (B1) forward, and switches the port/pin only after readiness; failure leaves the previous Try running and playable | `server/branch-preview.mjs` (only this block edits it), `test/branch-preview-*.test.*` | normal (touches the live Try runtime) | C1 |
| D1 | Acceptance harness: scripted VibeSquad Try at the changed moment, Eject, build still runs, verdict visible; Playwright (not SKIP) + server test | `test/e2e/composed-try.*`, `test/try-first-acceptance.*` | normal | A1-A5, B2, C1, P1 |

## Parallel table
| Wave | Blocks (parallel) | Clash check |
|---|---|---|
| 1 | A1, B1, C1 | disjoint files (try-compose / try-state / verdict+playable-versions) |
| 2 | A2, A3, B2, C2, P1 | A2/A3 only read A1's record; B2 reads B1; C2 owns agent-duties.ts alone; P1 is sole owner of branch-preview.mjs (A1 only calls `startPreview`; nobody else edits it); none share a file |
| 3 | A4, C3 | A4 owns `cli/vs.mjs` verb block + api mount; C3 owns the new proof helper (+ @rel's release.mjs edit, only they touch it); both import A3 only |
| 4 | A5 | one writer of `src/ComposedTry*` (C4 merged in) |
| 5 | D1 | needs everything |
Serial reasons: C2 and P1 after C1 (import `classifyVerdict` / `hashArtifact`); C3 after A3 + C1 + P1 (edits A3's call site, needs served hash); A5 after A4 + B2; D1 last. Only `cli/vs.mjs` and `server/vibesquad-api.mjs` are shared hot files: A4 is their sole writer.

## Acceptance tests and fail-before/pass-after
- A1: compose 3 takes -> `startPreview` serves the composition on its own port; running Try unchanged when a 4th take composes (arrives alongside). Fail-before: no module.
- A2: take B edits a file take A depends on -> eject A returns `{remove:[A,B]}` unless "smallest set" flag; ejecting an independent take leaves the build green. `reject` take re-added by dispatcher -> refused. Fail-before: fixture composition where naive revert breaks the build.
- A3: rehearsal lists included/excluded takes + working-state effects; mutate master by one commit -> prior assent invalid. Never runs `git push`; push-guard still refuses without a PASS verdict (`.githooks`, see docs/WORKFLOWS.md merge gate row).
- B1/B2: v1 save + v2 composition -> upgrade loads, or incompatible progress lands in a second save with the original byte-identical (hash check). Fail-before: v2 with changed schema overwrites v1 save.
- C1: verdict for commit X does not clear a later commit Y or a rebuilt artifact (`stale`); a message with no verdict line -> `unreadable`, not `fail`. Fail-before: today the same message is only "noVerdict" exit 2 and nothing downstream distinguishes it from FAIL for rounds (`countBranchReviewFails` ignores it, so a loop of unreadable reviews never trips any cap).
- C2: sequence FAIL(5 findings) -> FAIL(5, same set) trips park; FAIL(5) -> FAIL(2) does not; 3 unreadable never trips the FAIL breaker but trips the fault retry cap and parks visibly. Fail-before: today the cap counts distinct FAIL reviewers per branch name, not progress, and not per artifact.
- P1 (H1): same-SHA rebuild with changed output -> artifactHash differs, old verdict reads `stale`; unchanged output keeps it. (M1): failed Eject rebuild leaves the previous Try serving and playable, save intact; success switches only after readiness.
- C3/A5: stale verdict on Adopt or at the Desk pre-publish check -> refused with reason shown on the Try; existing release checks still run.
- C2: unreadable x2 same reviewer -> one cross-family re-run -> still unreadable -> park card with raw text (resolves to a lead decision).
- D1 = the owner acceptance line, plus Eject-with-failing-rebuild and Continue exercised with a REAL prior save (v1 save created by running the prior build, not a fixture file); run `npm run typecheck` + affected tests per block, full suite at merge only.

## Reviews and flag
Cross-family Review on A3, B1, B2, C1, C2, C3, P1 (tierA-invariant / master path); UX Review alongside A5 (not a gate). Rollback = unset `VS_TRY_COMPOSE`; no existing flow edited except the C2/C1 additive paths, each default-off-compatible (C2 behind the same flag, old cap remains the fallback).

## Explore (owner, after D1)
Use the composed Try on VibeSquad itself for a working day next to the old Try; compare interventions, repeated explanations, time to meaningful use, recoverable progress. Hold, release, master promotion, deletes, money, review independence stay staged separately.

## Decided
- Primitives checked (R14): `vs --help` (no `vs try`/compose/adopt; `vs version preview`, `vs judgment`, `vs verdict` exist), docs/WORKFLOWS.md (merge-gate row; no Try/Adopt workflow), `docs/PLAN_TRY_PIPE_1219.md`, `docs/PLAN_ONE_CHAT_TRY_SHIP.md`. MCP/VS tools: no compose primitive. Verb named `vs compose` to avoid TP1's `vs try`.
- 12 units (C4 merged into A5; P1 added for the preview runtime), flagged, beside the current flow. Out: Parts 4-10, release station/Code browser cuts (conference), TS5-TS8 old plan.
- Attribution: none plugin-inspired.

## Open (owner)
(Hub49 acted on leans 2-4 per R13; reversible, logged.)
2. Composition entry: unverified takes allowed (labelled) after deterministic checks, review async. Lean: yes; Done/Adopt/Release clearance never relaxed.
3. Partial Adopt with inseparable takes: explicit smallest viable set, never silent expansion. Lean: yes (A2/A3 as written).
4. Breaker: no-progress rounds vs two substantive FAILs. Lean: no-progress, as written in C2.

## Amendment 12-21 (Hub51): A3, B2, C2, P1 re-sliced
All four failed three review rounds and are parked. They are replaced by the slices in `docs/PLAN_TRY_RESLICE_1221.md` (A3, B2) and `docs/PLAN_TRY_RESLICE_C2P1_1221.md` (C2, P1). Where those differ from the rows above, they win. All design-call leans in both are accepted.
- **C2 scope:** new `server/review-breaker.mjs` + test, and in `server/hooks/agent-duties.ts` three sites only: one import, the review round-cap block, one turn-end call. This replaces the line ranges in the C2 row.
- **C2 unreadable rule:** an unreadable newest review parks at once with a card carrying the raw text; the lead decides. The bounded retry and the cross-family re-run are cut, with their tests above.
- **B2:** the web-only preview fallback is cut; without a launcher B2 reports `not covered`.
- **Two-strike rule:** a slice that fails review twice on the same class is cut, not patched a third time.
