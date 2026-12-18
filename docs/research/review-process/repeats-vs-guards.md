# Repeat findings vs guards — why the same categories keep coming back

**Window:** 2026-11-18 03:44Z → 2026-12-18 03:44Z, all `~/.vibesquad/teams/*/log.jsonl`, deduped by `done.verdict.reviewer`.
**Corpus:** 737 H/M-bearing verdicts (FAIL or PASS with H+M>0; evidence-pack n=751). Category counts below use a stricter keyword set than §3 of `evidence-pack.md`, so absolute numbers are lower; the lane ranking is the signal.
**Writer family:** UNVERIFIED / unknown. `route-agent` metrics key reviewer IDs (`rn-*`) to models; verdict records carry only the reviewer ref. `review-writer-scope` metrics map branch→writer (846 entries, mostly `writer=claude`) but the verdict log has no branch field, so writer family is not joinable cheaply.
**Guard reach:** `lessonsDigestBlock` (server/hooks/agent-duties.ts:1547-1580, injected at :4020) caps at **5 lessons / 1,500 chars** (server/hooks/agent-duties.ts:1437-1438), lane-category lessons first then 5 most-recent global. Store has 334 lessons, only 3 tagged `ui-screens`; the rest are `general`/`process`. So every spawn sees ~5 recent items, not category guards. The 463-line `docs/LESSONS.md` is never injected. `docs/lanes/perfection/BRIEF_TEMPLATE.md` **does not exist**; the only Writer-facing profile body is `server/profiles.mjs` NOTE_BODIES (Implement - Sonnet/Opus ~:152-162 = routing + cause gate, no category checklist). Reviewer bodies (:174-181) = scope/diff, rerun tests, verdict line, cause gate.

## 1. validation / error handling
- **Top lanes:** ui-screens 11, model-agnostic-ops 10, bug-chaser 5.
- **Guard before review?** Partial: cause-vs-symptom gate, server/profiles.mjs:145 (swallowed error/retry loop = FAIL); no error-path/null/boundary checklist anywhere. Lesson store has no category rule for it.
- **Reaches writers?** Only the cause gate reaches Review, not Implement; the gate fires after the bug exists. No validation guard is in the writer prompt or lessons digest.
- **Cheapest guard:** reviewer-first 3-line check in `CAUSE_GATE_NOTE` / Review body: every new error path, null/boundary branch, and swallowed catch must be named with a test. (Or a repo lint rule for empty catch / unguarded `res.json` / save.)

## 2. docs / comment / scope
- **Top lanes:** economy-glue 10, bug-chaser 10, model-agnostic-ops 8.
- **Guard before review?** Partial: Pre-check checks `git diff --stat` matches brief scope, server/profiles.mjs:193; attribution tested in `test/credits-attribution.test.mjs`; cause gate for "symptom with no follow-up" (:145). No stale-comment/doc-fact check.
- **Reaches writers?** Scope check reaches Pre-check (post-write); credits test runs only in repo suite. Writer prompt has no brief template (`BRIEF_TEMPLATE.md` absent).
- **Cheapest guard:** writer-brief line: "Update or delete every comment/doc line your diff invalidates; name the follow-up for any accepted design symptom." Add a docs-fact diff check to Pre-check.

## 3. UI / layout / state
- **Top lanes:** ui-screens 17, perfection 9, usage 6.
- **Guard before review?** Yes but gated: UX Reviewer gate for Normal-mode files (docs/lanes/boring-mode/SPEC.md:6,22; docs/lanes/ui-bois/SPEC.md:13; profile text server/profiles.mjs:130-140 checks 3200x1800/1920x1080, dark/light, phone key sequences). `scripts/ui-overlap.mjs` / `ui-clicks.mjs` geometry exist (docs/UX_REVIEW_PROCESS.md:11).
- **Reaches writers?** UX gate reaches leads/UX Reviewer, not the Implement prompt; geometry scripts are opt-in and not named in the writer body. Phone/safe-area specifically is absent from the injected writer text and not in the 5-lesson digest.
- **Cheapest guard:** add the two viewport checks (1920x1080 + 320px phone, safe-area/`?focus` cold load) to the Review profile body; make `npm run ui:clicks` a required unit command in the brief.

## 4. missing / weak test
- **Top lanes:** ui-screens 29, bug-chaser 19, model-agnostic-ops 10.
- **Guard before review?** Partial: Review body says "rerun the tests yourself" (server/profiles.mjs:176); Pre-check checks test counts (server/profiles.mjs:195); STANDING_RULES merge gate only requires PASS verdict (server/lessons.mjs:204). Mutation rule exists as a lesson ("Name the mutant behind 'survives'", lessons.jsonl id 76df6803…, category `process`) but no mutation gate.
- **Reaches writers?** No. The mutation lesson is not among the 5 most-recent items injected at spawn; no revert-and-fail check in any profile or test harness.
- **Cheapest guard:** require in Review body: "For each new behavioral test, revert the fix and confirm the test fails, or FAIL." One line, no harness needed.

## 5. race / state / concurrency
- **Top lanes:** bug-chaser 8, ui-screens 7, desk 3 / ui-2 3 (tie).
- **Guard before review?** Partial: `tierA-invariant` stake (state machines/locks/migrations) routes to top rung and cross-family Review, docs/lanes/perfection/SPEC.md:24 and server/review-rule.mjs:159; normal-stakes double-submit/remount/rollback has no check.
- **Reaches writers?** Stakes routing reaches leads (server/profiles.mjs:87), not the Implement body; no concurrency checklist in the injected writer prompt or digest.
- **Cheapest guard:** add to Review body: "Check double-submit, remount, rollback and TOCTOU on every state mutation; require a test." Add the same line to tierA-invariant writer briefs.

## 6. auth / security
- **Top lanes:** bug-chaser 13, ui-2 5, model-agnostic-ops 4.
- **Guard before review?** Yes, routing only: `tierA-security` (auth/crypto/relay/remote-proxy) requires full base..tip cross-family Review (server/profiles.mjs:87; server/review-rule.mjs:159; docs/lanes/perfection/SPEC.md:24). No route-table/fail-closed/symlink checklist in the reviewer body.
- **Reaches writers?** Tier A routing reaches leads; the Review body (server/profiles.mjs:174-181) has no auth check, and only one `security` lesson exists in 334 (not injected).
- **Cheapest guard:** add 4 reviewer-first auth checks to the Tier A Review body: every route fail-closed, no default-allow branch, symlink/path traversal, HTTP origin/topic binding.

## Biggest gap: "we learned it" vs "the writer saw it" (3 lines)
1. Lessons are stored (334, incl. mutation and process rules) but spawn injects only the 5 most recent global items (server/hooks/agent-duties.ts:1437-1438); category guards are effectively invisible to Implement/Review.
2. There is no writer brief template (`docs/lanes/perfection/BRIEF_TEMPLATE.md` is missing); writer-facing profile bodies (server/profiles.mjs:152-162) carry routing + cause gate only, so validation, tests, race and auth guards live in docs/lessons nobody loads.
3. The only enforced pre-review guards are scope (Pre-check :193), cause (:145), UX gate (SPEC files) and Tier A cross-family routing (:159); the four highest-repeat areas have no reviewer-first checklist line and no spawn/prompt injection path.
