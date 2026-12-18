# Room Slate · How we review (round 2)

# Prevent recurring review findings at write time

## Pitch

Choose the three cheapest changes that prevent recurring defects before independent review. Measure their effect after 14 days.

## Ranked decisions proposed for Astra

### 1. Write the failing example first

Location — Implement profile bodies in server/profiles.mjs, shared across writer models.

Writer instruction — Before fixing a bug, reproduce it with a failing regression test. Before adding behavior, identify the invalid input, boundary or failure path most likely to break it. Exercise that path and the intended success case. Record the observed failure and subsequent passing command. For behavior that cannot reasonably be automated, name the manual reproduction.

Covers — Missing or weak tests, validation and error handling.

Two-week measure — Compare first-review H/M findings for weak tests and validation per 100 applicable units against the preceding 14 days. Target a 30% relative reduction in each. Check a sample of claimed failures for the intended reason, including tests that fail because of broken setup.

Drop — Mandatory stash-and-rerun for every new test, a new mutation harness and a separate completion-form parser.

### 2. Deliver task-specific guards through the existing digest

Location — lessonsDigestBlock in server/hooks/agent-duties.ts.

Writer instruction — Reserve up to two existing digest slots for stable guards selected from task scope. Use declared paths and behavior where available, with lane as fallback.

- UI changes — Run existing click and overlap checks where supported. Exercise narrow and desktop layouts, cold focus navigation and safe-area behavior.
- State mutations — Exercise repeated submission, remount and failed-save rollback where applicable.

Keep the remaining slots for recent lessons. Keep the existing five-item and 1,500-character limits.

Two-week measure — Record which guards were delivered. Compare UI/layout H/M findings per 100 UI-touching first reviews and race/state findings per 100 state-changing first reviews. Target a 30% relative reduction. Report missing guard delivery separately from defects that survived a delivered guard.

Drop — Automatic rotation based on recent finding counts, wholesale lesson retagging and new browser infrastructure. Verify existing script coverage before prescribing commands.

### 3. Search for invalidated facts while editing

Location — Implement profile body in server/profiles.mjs.

Writer instruction — When changing a named default, limit, duration, command or public behavior, search for its old representation and identifying name. Update affected tests, documentation and comments. Check changed files against the requested scope before handing off.

Covers — Stale facts, misleading comments and unintended scope expansion.

Two-week measure — Compare confirmed stale-fact and scope H/M findings per 100 applicable first reviews. Target a 25% relative reduction. Separate factual mismatches from design disagreements so the result measures what this instruction can prevent.

Drop — A new brief template, repository-wide documentation lint and mandatory documentation edits for unrelated changes.

## Reversible Explore

Expose the complete proposed writer experience across all lanes behind one reversible configuration switch. Let the owner inspect the actual assembled prompts against representative UI, backend, mixed-scope and documentation tasks, including a task whose lane would otherwise select the wrong guard.

Show the old and proposed prompts, selected guards, displaced lessons and prompt length. Include examples where a guard is inapplicable.

Keep independent review, merge requirements and existing UX coverage unchanged. No new review stage.

## Measurement contract

- Freeze category definitions before comparing periods. Apply the same classifier to both periods.
- Count distinct original units at first review. Exclude retries from the primary denominator.
- Count a unit once per applicable category. Publish numerator, denominator and unmatched units.
- Compare like-for-like repositories, lanes and change types where coverage permits.
- Track writer elapsed time and first-review turnaround alongside findings. A reduction bought through substantial additional writer time deserves scrutiny.
- Treat the proposed percentage targets as decision thresholds, not forecasts. Mark sparse results inconclusive.
- Inspect repeat findings that survive the guards to distinguish missing delivery, ignored instructions and inadequate checks.

## Evidence informing the ranking

The broader evidence pack found 84 validation, 80 docs/scope, 54 UI/state, 51 weak-test and 51 race/state matches among 751 H/M-bearing verdicts. The stricter guard analysis used 737 verdicts and found particularly strong weak-test concentrations in ui-screens and bug-chaser. Categories overlap and summaries are frequently truncated.

The lesson store contains 334 entries, only three tagged ui-screens. Spawn injection is capped at five lessons and 1,500 characters. The long lessons document is not injected. The proposed writer brief template does not exist.

Of 530 mapped branches, 59.2% finished in one review round and 86.7% within two. These figures cover one repository and are secondary indicators.

Only 24 of 545 FAIL summaries explicitly identified scriptable blockers. This is a lower bound and provides limited justification for building new automation before using existing checks.

Six of 25 sampled PASS-with-lows reviews had a later follow-up artifact. No follow-up fix was verified in the sample. Missing evidence does not establish that an issue remained unfixed.

Cross-family comparisons are observational, with 1,993 unknown writer-family records and only 15 explicit self-mode reviews. They do not establish equivalence or justify weakening review independence.

## Open questions and dissent

- Should the third slot fund stale-fact prevention or mandatory UI geometry execution? The proposed ranking retains UI execution inside the task-specific digest and gives docs/scope its own intervention.
- Can task scope be identified reliably at spawn? If files emerge during implementation, should writers receive a refreshed guard when scope changes?
- Which existing UI scripts genuinely cover narrow screens, cold navigation and safe areas?
- Is a lightweight writer evidence requirement sufficient, or does observed noncompliance justify a mechanical pre-check later?
- Can first-attempt units and applicable change types be reconstructed consistently for both measurement periods?
- Should low findings be resolved or explicitly dismissed in-branch? Eliminating follow-up cards outright risks losing legitimate deferred work. Keep that policy decision separate from the three changes.
- What additional writer time would outweigh the value of fewer review findings?

---
# Round 2 seat replies

## Fable 5.2

**Most of the "cheapest guards" in rvg.md are Review-body lines, which is still review time.** Put them in front of the writer instead, as proof the writer must hand over, and ship all three to every lane at once behind one flag. Line references below come from rvg.md; I have not read the code.

1. **Proof block in the Implement body** (`server/profiles.mjs:152-162`). This covers weak tests, validation and docs with one edit, by requiring three fields in every done message:
   - **Red run:** each new behavioral test shown failing with the change stashed, with the failing line pasted.
   - **Failure branches:** each new catch, null or boundary branch named with the test that hits it, or "none".
   - **Stale text:** each comment or doc line the diff invalidates, updated or deleted, or "none".
   - **Enforcement:** Pre-check (`:193-195`) bounces a done without the block, or one that says "none" while the diff adds tests. Keep it a bounce to the writer, not a merge gate.
   - **2-week read:** "missing/weak test" H/M hits per 100 first-round reviews at half the baseline or lower (51 hits in the 11-25→12-18 window), and one-round branches above 59.2%.
   - **Drop:** the matching Review-body lines and `BRIEF_TEMPLATE.md`. The template would be a second surface that depends on leads adopting it.

2. **Digest slots by the lane's own repeats** (`server/hooks/agent-duties.ts:1437-1438`, `:1547-1580`). Write six guards of about 200 characters each, one per category, and give the first two slots to the lane's top two H/M categories over the trailing 30 days. Recent lessons fill the other three.
   - **Why here:** this is how viewport and safe-area lines reach ui-screens and race lines reach bug-chaser without bloating every prompt.
   - **2-week read:** each lane's top category rate falls and the slot rotates on its own.
   - **Drop:** retagging the 334 lessons, and `docs/LESSONS.md` as a guard vehicle.

3. **UI geometry scripts as a required writer command** on UI-touching diffs: `ui:clicks` and `ui-overlap` at 1920x1080 and 320px, with a cold `?focus` load. Check first whether the scripts cover phone width; if not, adding it is the real work.
   - **2-week read:** ui-screens UI/layout hits fall from about 10 expected to 4 or fewer. That is directional only at this volume.
   - **Drop:** manual viewport geometry checks in the UX gate wherever the script covers them.

**Measurement risk:** the category counts are keyword matches on summaries truncated at about 200 characters, and daily volume swings from 1 to 2,483 spawns. Add a one-token category field per H/M finding to the verdict line now, or the 2-week comparison is noise. Only the test category has enough volume to read clearly in two weeks.

**Also drop low cards.** 349 were created and the sample found no verified fix commit. Have lows fixed in-branch or discarded in the verdict.

**Don't cut cross-family review on this evidence.** The self-review sample is 15, routing is confounded, and writer family is unknown for 1,993 reviews.

## gpt-6.3-astra

**Make the first instruction change what the writer does before editing.** A completion checklist still lets the writer discover the problem after building the wrong thing.

Seat 1 #1: Requiring a stash-and-rerun for every test adds avoidable work. For bug fixes, run the regression test against the original code first and retain that failure as evidence.

Seat 1 #2: Rotating guards by historical lane counts risks removing a successful guard precisely because it worked. Select guards by the current task’s affected behavior.

My third choice would be a **stale-fact check**. When changing a default, limit, duration, command or public behavior, search for the previous value alongside its identifying name. Update affected assertions, comments and documentation in the same change. This is a cheap writer instruction with a concrete action, and it addresses the second-largest category in the broader evidence pack.
