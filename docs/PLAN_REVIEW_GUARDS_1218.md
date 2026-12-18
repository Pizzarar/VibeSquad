# Write-time review guards · 12-18

Owner question (12-17, "janky conference on how we review"): why do the same review findings repeat, and how does VS learn so they stop? Not about removing cross-family review.

Sources: conference "How we review · Fable ↔ Astra" round 2 (`docs/research/review-process/room-slate-round2-1218.md`), evidence (`evidence-pack.md`, `repeats-vs-guards.md`), Carbon (Gemini app) final pass relayed by owner 12-18 ~12:15 AM ET (summarized in Decided).

## Decided
- **Carbon cut the round-2 slate to:** one static ~700-char writer block in the Implement profile bodies, a 1-line Tier A security Review check, a lane-only lessons digest, a minimal verdict schema fix, and three process cuts. Dropped: dynamic digest routing and 30-day guard rotation, the reversible Explore and prompt-preview harness (a static string edit is previewed by `git diff` and rolled back by `git revert`), the 7-point measurement contract with per-category % targets, mandatory stash-and-rerun, a Pre-check text parser, and any cut to cross-family review (mode=self n=15; writer family unknown on 1,993 verdicts).
- **Carbon defaults taken by Hub30 (R13 lean; owner can override):** (1) Low findings on PASS: stop filing L cards; fix in-branch only on re-touch; real deferred work becomes an M or a cause-gate follow-up. (2) `lessonsDigestBlock`: lane-tagged lessons only, drop the 5-recent-global fallback. (3) Writer handoff: prompt-only "done" line now; add a Pre-check bounce only if the 14-day audit shows writers skipping it.
- **Existing primitives checked:** `server/profiles.mjs` NOTE_BODIES (Implement ~:152-162, Review ~:174-181, Pre-check ~:193-195, `CAUSE_GATE_NOTE` ~:145); `lessonsDigestBlock` `server/hooks/agent-duties.ts:1535` (cap at :1437-1438, injected ~:3918); `server/verdict.mjs` severity fold :104-107; `vs lesson add`; `scripts/ui-clicks.mjs` / `ui-overlap.mjs`. No new command, rule surface or feature flag.
- **Ownership** (git log, last 21 days): profiles.mjs → @mod (9 of the last 21-day commits); agent-duties.ts + verdict.mjs → @bug; measurement → @perfection.

## Blocks

| Block | Lane | Touches | Clashes with | Stakes |
|---|---|---|---|---|
| G1 writer block + security line | @mod | `server/profiles.mjs` (+ its tests) | none live | normal |
| G2 lane-only lessons digest | @bug | `server/hooks/agent-duties.ts` `lessonsDigestBlock` (+ tests) | @usage idea-2746 (agent-duties.ts, other functions): rebase after it lands | normal |
| G3 verdict category + branch + writer_family | @bug | `server/verdict.mjs`, done.verdict writer (+ tests) | none live | tierA-invariant (merge gate parser) |
| G4 stale review reaper | @bug | review spawn queue/watch (find owner in code) | G2/G3 only if same file | tierA-invariant |
| G5 process cuts (docs) | @perfection | `docs/LESSONS.md` header, lead/Buddy rule text for L cards | none | mechanical |
| G6 14-day check | @perfection | read-only report, due ~01-01 | after G1-G3 land | normal |

G1, G2, G3 and G5 run in parallel (disjoint files). G4 runs after G3 if both touch the verdict/watch path.

### G1 · writer block (Implement bodies, all writer models)
Paste verbatim into every Implement profile body:

```
Before coding a bug fix, reproduce it with a failing test (or name the manual repro if non-automatable).
For new behavior, test both the intended path and the likeliest null, boundary, or error/catch failure path.
When changing a default, limit, duration, command, or contract, search the old value and name; update invalidated tests, comments, and docs.
If touching UI: run ui:clicks / ui-overlap where supported; check 1920x1080 and 320px widths, safe-area insets, and cold ?focus load.
If mutating state: check double-submit, remount, failed-save rollback, and TOCTOU.
Run affected suites green, check git diff --stat matches scope, and record the failing->passing test command in done.
```
Plus one line in the Review body, applied for `tierA-security` stakes (conditional if the body is shared): "Check fail-closed routes, no default-allow branch, path/symlink traversal, and HTTP origin/topic binding."
- Verify first: the UI scripts' support for 320px, safe-area and cold `?focus`. Keep "where supported"; do not make either script a required gate.
- Verify: the bodies have room for ~700 chars across writer models (boot-size metric before/after).

### G2 · lessons digest
`lessonsDigestBlock` injects lane-tagged lessons only; remove the 5-most-recent global fallback. The net prompt size should drop (up to 1,500 chars removed vs ~700 added by G1). A test asserts no untagged global lessons are injected.

### G3 · verdict schema
Each H/M finding carries a one-token category: `validation | docs-scope | ui | weak-test | race-state | security | other`. `done.verdict` also logs `branch` and `writer_family`. Old verdict lines without tags must still parse (backward compatible); a missing tag maps to `other`. Review profile verdict-line instructions get the tag format.

### G4 · stale review reaper
Reap or time out queued or running review spawns with no progress for more than 1 hour (evidence: 47 over 1 h, 5 over 24 h, the longest 23.7 days). Log each reap and never touch a review that is making progress.

### G5 · process cuts
- Stop filing inbox cards from L findings on PASS (lead/Buddy rule text plus any automation that files them).
- Mark `docs/LESSONS.md` as an archive: durable guards go into tests, lint or `server/profiles.mjs`, not global process lessons.

### G6 · 14-day check (~01-01)
Three checks instead of per-category targets: (1) one-round PASS rate on mapped branches vs the 59.2% baseline, and review share of spawns vs 19.5% (~30–36% for Dec 13–18); (2) median writer elapsed time; (3) a manual read of 20 tagged H/M FAILs, separating ignored instructions from weak checks. Historical regex counts aren't comparable to the new tags.

## Done when
G1–G3 are live on origin with a restart (G1/G2 change spawn prompts; G3 changes verdict parsing), G5 is committed, and G6 is scheduled with @perfection.
