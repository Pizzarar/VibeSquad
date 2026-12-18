# Carbon (Gemini app) final pass, review guards · 12-18

Owner relayed 12-18 ~12:15 AM ET. Input: room-slate-round2-1218.md + evidence-pack.md + repeats-vs-guards.md.

**Verdict: cut the round-2 slate** (three mechanisms, a dynamic digest router, a preview harness, a 7-point measurement contract) down to one static ~700-char writer block in server/profiles.mjs, three process deletions, and a minimal done.verdict schema fix.

**Cut:** dynamic digest routing + 30-day rotation (rotation drops a guard right after it works; a spawn-time classifier misses files added mid-task); the reversible Explore / prompt preview (git diff previews, git revert rolls back); the 7-point measurement contract (23 days of structured verdicts, daily spawns swing 1-2,483, summaries truncate at ~200 chars, 1,526/2,696 reviewed commits outside origin/master; 14-day category slices of ~25-35 hits can't resolve a 25-30% shift); mandatory stash-and-rerun + a Pre-check prose parser; L-finding follow-up cards (349 in ~23 days, 0/25 sampled produced a verified fix); global-recency lesson injection + docs/LESSONS.md as a guard vehicle; any cut to cross-family review (mode=self n=15, writer family unknown on 1,993).

**Ship:** the 6-line Implement block (see PLAN_REVIEW_GUARDS_1218.md G1); a 1-line tierA-security Review check (39 auth/security hits omitted by round 2); lane-tagged-only lessons digest; stop L cards; archive docs/LESSONS.md; reap stale review spawns (>1 h idle; 47 >1 h, 5 >24 h, max 23.7 d); verdict.mjs per-finding category token + branch + writer_family on done.verdict.

**14-day check:** 1-round PASS rate on mapped branches (vs 59.2%) and review share of spawns (vs 19.5% overall, ~30-36% Dec 13-18); median writer elapsed time; manual read of 20 tagged H/M FAILs.

**Gotchas:** ui-clicks/ui-overlap support for 320px, safe-area and cold ?focus is unverified (keep "where supported"); no historical category tags, so old regex counts aren't comparable; done.verdict lacks branch + writer_family today.

**Defaults it recommended (Hub30 took all three):** drop L cards; lane-only digest; prompt-only done line, Pre-check bounce only if the audit shows skipping.
