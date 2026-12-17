# VibeSquad evidence pack — chat-per-project conference

## 1. Owner load
- 525 owner messages/12 days (11-14..11-25 ET): 9–39/day on 11-14..17 rising to 48–78/day on 11-20..24; 101 sessions (≈8.4/day). [measured] HOP_AUDIT_1125.md
- 301/525 (57%) to leads, 216/525 (41%) to Buddies, 8 (2%) to workers; status pokes ≈40 (8%). [measured] HOP_AUDIT_1125.md, 11-14..11-25
- 217/525 (41%) hopped to a different agent within 30 min; 142/525 (27%) crossed Squads. [measured] HOP_AUDIT_1125.md, 11-14..11-25
- 115 needs-you (≈9.6/day); only 12/115 (10%) got an owner reply in-lane within 2 h (median 44 min); 507/525 (97%) owner messages were not preceded by a needs-you within 2 h. [measured] HOP_AUDIT_1125.md, 11-14..11-25
- Owner attention 15.05 inputs/day, 30.18 active min/day (587 inputs); Desk ask→answer median 58.0 h, p90 118 h (n=65); card→plan handoff median 19.5 min, p90 3.14 d (n=13). [measured] TRUST.md, 11-08..12-15
- 112 Desk questions open, median age 9.54 d, p90 10.9 d; 0 clearance observations; 74/242 (30.6%) inputs tied to a plan, 168/242 (69.4%) Squad-level. [measured] W1_SCORECARD.md, Dec 1–15
- Feedback per 100 of 587 inputs: perspective 13.12, revision 5.96, reversals 4.77, presentation 3.41, misunderstood 3.24. [measured] TRUST.md, 11-08..12-15

## 2. Routing cost
- 8 inbox bounces, 30 unintended dispatches, 6 RiffBot/Hub re-routes, 2 duplicate dispatches in 15 days. [measured] W1_SCORECARD.md, Dec 1–15
- 96 stale November workers woken by one lead handoff (~1% Claude weekly burned); parked-worker census Per10 93 (51 pre-Dec), Usa13 29, Mod22 50. [measured] vs log, 12-17
- 545/607 Opus review runs were stakes=normal, 466 via caller `--model opus` override (mostly claude-cross during Gemini cap). [measured] SPAWN_LEAKS_1213.md, 12-06..12-12

## 3. Agent cost
- 35-day API-equivalent spend: worker $10,247 (60.3%), lead $5,472 (32.2%), Buddy $1,277 (7.5%); Opus $9,853 of Claude $12,095 (81.5%). [measured, API-eq] SUBS_1211.md, 11-06..12-11
- Cost per plan median $15.13, mean $43.81 (n=105). [measured, API-eq] W1_SCORECARD.md, Dec 1–15
- Agent count spiked 754–1,846/day; Haiku digests = 51–65% of Claude agents (101+170+~136/day). [measured/estimate] SPAWN_LEAKS_1213.md, 12-11..12-12
- Lead wake churn: one lead 159 Opus turns / 94M tokens in a day from ~100 completions + 101 digest pings. [measured] SPAWN_LEAKS_1213.md, 12-12
- Reviews: UX Review ran every unit up to 4 rounds (23 runs, 168M tok, 12-12); 38 Opus Art Painters = 259M (79%), 30 for 3 unmerged batches. [measured] SPAWN_LEAKS_1213.md, 12-11..12-12
- Leak savings estimate: 145–270M tok/day reviews, 150–200M art, 45–55M lead wakes. [estimate] SPAWN_LEAKS_1213.md, 12-13
- Stalls Dec 1–15: review-failed 398, soft/context-limit 84, unverified 50, partial-handoff 46, interrupted 38, quota 20, crash 11. [measured] W1_SCORECARD.md
- Handoff/compaction: 9 pending needs-you at one moment all said "Lead at 150k+ tokens: wrap up and hand off" (one context ~88k). [measured] HANDOFF.md, 11-08
- Overhead share 28% after fix (was 53% pre-rebaseline); handoff catch-up ~$567; Explore $67.11/95 agents → 6 GO. [measured] SUBS_1211.md 12-11; W1_SCORECARD.md Dec 1–15

## 4. Trust / outcomes
- 105 accepted plans: 32 Done PASS (30.48%), 14 pushed (13.33%), 71 unfinished; rescues 0.17/plan (18), incl. Squad 0.37 (39, 21 Squad); steering 0.36 (38); 17 fix-after-merge. [measured] W1_SCORECARD.md, Dec 1–15
- First-try / fix-after-merge / $/unit since 11-20: Sonnet .57/22/$0.71 (n=463); Opus .44/5/$3.36 (n=199); Neon .53/5/$1.60 (n=121); DeepSeek Flash .92/0/$0.02 (n=25); Haiku .78/2/$0.02 (n=32). [measured] SUBS_1211.md
- Pilot 1 (9 units): 9/9 first-try PASS, 0 code-review fails; Gemini reviewed Gemini; 1 fix-after-merge. Pilot 2 wave 1: rework reached R2/R3/R4 on 4 of 8 merged units. [measured, n small] PILOT_1.md; PILOT_2.md
- Gemini verdict parser: only 129/219 (58.9%) runs start a line PASS/FAIL; 81 (37.0%) put verdict elsewhere; 3 none; 6 truncated. [measured] VERDICT_LINE.md, 11-06..11-09
- 12 reversals, 0 Desk re-asks, 0 repeated clarification clusters; 96 genuine blockers vs 83 avoidable permission requests; 95 STAMPS fix offers. [measured] W1_SCORECARD.md, Dec 1–15
- Cross-family: Gemini needs non-Gemini reviewer; no tested non-Claude lead path; no Claude reviewer profile. Progress during absence: 2,357 Done PASS, 439 merges, 37 Hub pushes across 41 gaps. [measured] SUBS_1211.md; PILOT_2.md; W1_SCORECARD.md Dec 1–15

## 5. Multi-lane failure modes (1-line examples)
- Quota failover: Gemini hit 99% weekly → capped 6 d (12-06..12-12), no Gemini review/impl; quota stalls 20. [measured] SUBS_1211.md; W1_SCORECARD.md
- Live failover: antigravity-cli at 100% routed a normal lead turn to Opus top tier. [measured] vs log, 12-17 09:48Z
- Lead replacement/stale state: handoff re-parent woke 96 stale Nov workers (idea-2684 queued); 112 open Desk questions median age 9.54 d. [measured] vs log 12-17; W1_SCORECARD.md Dec 1–15
- Stakes inflation: 18/30 (60%) tierA samples were UI/HUD/docs/fixes, all lead-labelled. [measured] SPAWN_LEAKS_1213.md, 12-13
- Waste metric booked whole successor-lead lifetimes; corrected 53%→28%. [measured] SUBS_1211.md, 12-11
- Overlord 3-step ladder (steer → cancel+steer → handoff_lead/spawn) exists for cross-lane stalls. [measured] overlord-role/SPEC.md

## 6. Gaps
- No paired one-chat vs multi-lane measurement: per-chat owner minutes, messages, or context-reload cost. [gap]
- No per-day role spend (35-day totals only), no billed subscription cost (API-equivalent only), no review dollars. [gap]
- No spawn counts/day by role (2 days, includes digests); no global retry/rework rate; pilots n=3/arm, results unfilled. [gap]
- No handoff/compaction/replacement totals; no needs-you latency series beyond 10% within 2 h and 58 h n=65; no owner-time-saved estimate. [gap]
- No cross-family vs same-family comparison; no auto-compacting lead cost/outcome; GPT/Codex arms untested; no archived-unmerged retention; source windows differ. [gap]
