# Carbon (Gemini app) final pass — verdict 12-17

Owner relayed 12-17. Verdict: **BUILD WITH CHANGES**. Source slate: conference d8c8bad3 + existing-primitives.md.

## Reclassification
- **Exists:** Explore slots, dual builds, playable versions (vs version), judgments (vs judgment, vs evidence), WF1 durable worker identity (minus idea-2684 handoff bug), hold/grant guards (teams.json, vs scheduler hold, WF2 assertAuthorizedPromise), attention queue (Desk lean/alt cards, WF2 1/3 question caps, vs inbox).
- **Small extension:** Dispatcher (vs scheduler + vs watch: unit dispatch/merge gate); work records + intent receipts (vs scheduler work, vs task, Apply to Promise + SHA binding, auto-writes, corrections/supersession, in-flight publish); persistent chat (WF2 thinking space + context chips); context reconstruction (replace prose vs lead handoff); independent review (server routing + typed SHA-bound vs verdict); cross-project requests (vs inbox add --lane return ID); studio rules (vs pref --scope studio + CLAUDE.md/AGENTS.md); routing (teams.json controller flag); reporting (controller spend tag).
- **Truly new:** bounded exception triager, bidirectional adapters, lease generations, incident grouping, cycle detection, rule preview/acks, behavior sub-judgments, auto-fallback.

## Hardest gap
Not a shared decision record (scheduler work, Proposals, vs task, teams.json hold most state). It is running the unattended unit-to-merge loop in code without bloating One Chat into a 590k-token/turn lead. Leads today dispatch, parse messy verdicts (58.9% clean on Gemini; 398 review stalls/15d), gate 439 unattended merges ($5,472; 94M-token days). vs scheduler must inject parent decisions, require typed cross-family verdicts, retry within cap, gate merges silently.

## Week-1 ten
1. WF2 chat + Apply to Promise
2. teams.json controller mutex pausing leads/digests
3. idea-2684 stale-wake fix
4. vs scheduler dispatch, retry, merge gate
5. typed SHA-bound vs verdict (code + plan)
6. corrections/supersession in worker briefs
7. SHA-bound Promise/mobile assent
8. capped context builder
9. typed bug, pref, owner-confirm cards
10. shared return ID on vs inbox add --lane (27% cross-Squad)

**Defer:** lease generations, adapters, parallel coordinators, incident grouping, cycle detection, rule preview/acks, behavior sub-judgments, Phase 0 replay gates, auto-fallback.

## Try-it-big check
- Over-cautious: Phase 0 replay + 10 fault tests blocking live use; rule preview/acks; baseline on both Done PASS and merges (~11 merges/absence → noisy rollbacks); re-confirming routine edits under autonomy=build (83 avoidable asks).
- Under-cautious: Money (parallel coordinators/borrowing lack hard spend/tier caps; 427M-token review/art leaks; silent Opus failover). Deletes omitted from Pitch controls. Releases/Holds missing in-flight publish state. Review: pausing Buddies without cross-family plan challenge risks self-review; quota caps triggered 466 same-family --model opus overrides instead of failing closed.

## Side by side and Reject
One store: both controllers read/write vs scheduler work, vs task, vs inbox, teams.json. `controller: "classic"|"one-chat"` in studio-scheduler.mjs; one-chat pauses leads/digests, Classic Desk stays live read-only + holds. Reject flips to classic in ~5s, keeps WF1 workers, re-primes lead from checkpoints in ~30–90s. Cost: sunk build tokens + ~$1–3 re-prime; work/holds persist, unpromised drafts archive.

## First project
Skip VibeSquad hub/Desk (scheduler bugs must not impair recovery). Pick Mod22 (or Per10 after pruning 51 pre-Dec workers) once teams.json confirms message volume, autonomy=build backlog, cross-squad dependency, no pending release.

## Ordered build list
1. exists: keep WF1 slots/checkpoints, teams.json holds, vs version/judgment, WF2 assertAuthorizedPromise
2. extend: fix idea-2684 (handoff/pause leaves parked workers asleep)
3. extend: teams.json controller mutex in studio-scheduler.mjs; pause leads/digests
4. extend: hard spend/tier caps + fail-closed cross-family review in studio-allocator.mjs; gate holds, releases, master merges, deletes
5. extend: typed SHA-bound vs verdict on code and plan reviews
6. extend: bind Apply to Promise to SHA; corrections, supersession, in-flight publish on vs scheduler work
7. extend: vs scheduler dispatches units (with parent decisions), review, retry, gates branch merges
8. new: wake One Chat (or bounded triager) only on exhausted retries or conflicting promises
9. extend: capped context builder from vs records for chat turns + Classic re-prime
10. extend: shared request ID + return status on vs inbox add --lane
11. extend: unify vs pref --scope studio with CLAUDE.md/AGENTS.md prompts
12. extend: ship One Chat UI (WF2 thinking space, bug/confirm cards, 1-click Reject) on Mod22
