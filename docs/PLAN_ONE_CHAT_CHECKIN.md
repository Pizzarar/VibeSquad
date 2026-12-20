# PLAN: One Chat expectation check-in (idea-2986)

Owner principle 12-19 ~5:15 PM ET: after a change the owner can see goes live, post ONE check-in in One Chat:
"You should see X now. Is that what you expected?" + a screenshot/diff + **Yes / Not quite / Show me**.
Purpose: catch plan/mock-vs-build drift fast (the cockpit mock slate was never dispatched; stale Error badges went unnoticed).
Status: work order, docs only. Blocks C1-C4 below; nothing implemented yet. Owner-gated: none new (see Limits).

> Source docs named in the brief (`docs/PLAN_ONE_CHAT_W1.md`, `_W2.md`, `docs/PLAN_DESK_SHELL_V2.md`) are NOT in this branch
> (`git ls-files` finds none; only referenced from `docs/lanes/studio-scheduler/W2_3_DRILL.md:3` and `docs/lanes/drawing-board/SPEC.md:19`).
> Implement must read them from origin/master before C3/C4. This plan relies only on code quoted below.

## Primitives checked (what exists; nothing here is invented)
| Need | Existing primitive | Where |
|---|---|---|
| "owner-visible change" signal | Merge trailer `Live-Needs: build, frontend-reload, runner-restart, server-restart \| none`; `readLiveNeeds(repo, from, to)`; `parseLiveNeeds` | `server/sync-runtime.mjs:304-312,395`; `LIVE_NEEDS` at :305 |
| "it is live" signal | restart-request `done`: logs `restart-done <tip> (restart-request <id>)` + `doneText(at)` | `server/restart-request.mjs:1080-1088`; `server/restart-coord.mjs:21,231` |
| live == tip proof | `~/.vibesquad/runtime/build-stamp.json` `{commit,builtAt}`; `readBuildStamp(rootDir)` | `server/stale-runtime.mjs:9,29`; stamp now `88946aed` |
| Typed card + answer | `INBOX_CARD_TYPES = ["bug","pref","owner-confirm"]`; owner-confirm payload needs non-empty `question`; payload cap 4096 chars | `server/inbox.mjs:22-43` |
| Card on the Desk | `typedMetaOf` copies cardType+payload onto Desk items | `server/decisions.mjs:127-133` |
| Card writers | `addInboxCards` / `addInboxCardsAsync(body, root, scope)` | `server/inbox.mjs:532,547` |
| Which lanes are One Chat | `laneControllerOf(team, lane, cfg) === "one-chat"`; `lead-handoff` already special-cases it | `server/teams-file.mjs:55`; `server/lead-handoff.mjs:504-534` |
| Screenshot tooling | Playwright harness + png helper, scratch via `vs scratch create` | `scripts/ui-overlap/env.mjs`, `png.mjs`; rule R19 |

## Decided
1. **Trigger = restart-done + Live-Needs, not a lane label.** Detector is the server restart-request completion path (it already knows tip, request id and merged `--needs`). A check-in is eligible only when (a) the done request's merged needs include `build` or `frontend-reload`, (b) `readBuildStamp().commit` == request tip (proof live), (c) the merge range contains >=1 owner-visible file (UI: `src/**`, `index.html`, css; not tests/docs/server-only). Server-only or `none` merges never ask.
2. **X = one derived line, no LLM.** Per merge in range: strip `Merge `, take the `(@lane ...)` subject head, plus the top 1-3 changed UI file basenames. Example: `cockpit: Error badge clears on recovery (src/Cockpit.tsx)`. Capped 160 chars/item; max 3 items, then "+N more".
3. **Evidence = screenshot first, diff fallback.** Playwright shot of the touched surface at 1280x800, downscaled/JPEG to <=150 KB, stored under the managed scratch root (R19), referenced by path in payload. If no shot (no route mapped, harness fails): `git diff --stat` text, capped 1.5 KB. Evidence failure never blocks the card.
4. **Card shape = `owner-confirm`**, payload `{question:"You should see <X> now. Is that what you expected?", tip, requestId, items:[{lane,subject,files}], evidence:{kind:"shot|diff", ref}, answers:["Yes","Not quite","Show me"]}` (well under 4096; evidence is a ref, not bytes).
5. **Answers reuse typed cards, no new type.** Yes -> closes the card (the existing owner-confirm close). Not quite -> adds a `bug` card to the owning lane (`scope` = lane of the first item; payload cites tip + item + owner note). Show me -> a short One Chat reply from the coordinator with the evidence expanded (full-size shot/diff), card stays open until Yes/Not quite. Unanswered cards expire silently after 48 h (no nag, no re-ask).
6. **Batching: one request id = one card.** All merges between the previous `done` tip and this tip fold into ONE card (items list). `restart-request` already batches tips into one successor, so there is one `done` per drain; dedupe key = `requestId`. A successor `done` makes a new card only if its range has new owner-visible items.
7. **Where it posts: One Chat (the owner's single thread) only.** Delivered through the coordinator seat/adoption delivery used by B7b (`lead-handoff.mjs` one-chat path) as an owner-confirm card in the Desk. Classic lanes get nothing: no lane send, no `vs log`, no lead ping. Items for classic lanes are still listed inside the single card (owner sees all), but nothing is posted to those lanes unless the owner answers Not quite.

## Parallel table
| Block | Touches | Clashes with |
|---|---|---|
| C1 eligibility + X + batching (pure) | new `server/checkin-plan.mjs`, `test/checkin-plan.test.mjs` | none (new files) |
| C2 evidence capture | new `server/checkin-evidence.mjs`, `test/checkin-evidence.test.mjs` | none; reads `scripts/ui-overlap/env.mjs` only |
| C3 post on restart-done | `server/restart-request.mjs` (done branch ~1080), `server/inbox.mjs` (caller only) | any @bug/restart lane edit of restart-request.mjs: serialize after them |
| C4 answer handling | `server/decisions.mjs` close hook ~129, `server/inbox.mjs`, tests | C3 (shares the payload shape): run after C3 |

C1 and C2 run in parallel; C3 needs C1+C2; C4 needs C3.

## Blocks
**C1 (stakes: normal)** `server/checkin-plan.mjs` exports `planCheckin({requestId, tip, needs, merges, stampCommit, now})` -> `null | {question, items, evidenceTargets}`. Pure: no git, no fs (callers pass `merges=[{sha,subject,files,trailerNeeds}]`). Rules per Decided 1, 2, 6. Test cases: server-only -> null; `none` -> null; stamp != tip -> null; docs/tests-only -> null; 5 UI merges -> 1 item list capped at 3 + "+2 more"; 160-char cap; duplicate requestId -> null via injected `seen` set.
doneCheck: `node --test test/checkin-plan.test.mjs` -> all pass, 0 fail.

**C2 (stakes: normal)** `server/checkin-evidence.mjs` exports `captureEvidence({targets, scratchDir, shoot, git})` -> `{kind, ref, bytes}`. `shoot` injected (real = Playwright via `scripts/ui-overlap/env.mjs`; tests fake it). Cap 150 KB shot / 1.5 KB diff; any throw -> diff fallback; diff failure -> `{kind:"none"}`. Never throws. Writes only under the scratch dir it is given.
doneCheck: `node --test test/checkin-evidence.test.mjs` -> pass; test proves oversized shot is rejected to diff and a throwing `shoot` still returns a result.

**C3 (stakes: normal)** In the restart-request done path (`server/restart-request.mjs:~1080`, after the existing `log`/`send` actions), build the merge list from `git log <prevDoneTip>..<tip>` + `readLiveNeeds`, call `planCheckin` then `captureEvidence`, then `addInboxCards({cardType:"owner-confirm", payload}, root, scope)`. Post only when `anyOneChatLane(registry)` (use the check at `server/lead-handoff.mjs:528-534`; export it if needed). Wrap in try/catch: a check-in failure must never change the request outcome or the `restart-done` log line. Store last-done tip in the request record to bound the range.
doneCheck: `node --test test/restart-request*.test.mjs test/checkin-plan.test.mjs` -> pass; new test: done with UI merge -> exactly 1 owner-confirm card; done with server-only -> 0; two batched tips -> 1 card; thrown `addInboxCards` -> request still `done`; no one-chat lane -> 0 cards.

**C4 (stakes: normal)** Answer handlers keyed on `payload.requestId`: Yes -> close; Not quite -> `bug` card to the first item's lane (payload tip, subject, note); Show me -> coordinator reply with full evidence, card stays open; 48 h expiry closes silently. No new card type, no new endpoint if the existing Desk answer route carries the choice text (verify at `server/decisions.mjs` answer path first; if it cannot, stop and report: that is a design call).
doneCheck: `node --test test/decisions*.test.mjs test/inbox*.test.mjs` -> pass; tests for each of the three answers + expiry.

## Final verify (Implement, foreground)
`npm test -- --test-name-pattern "checkin|restart-request|decisions|inbox"` -> 0 fail. Live check after merge+restart: `cat ~/.vibesquad/runtime/build-stamp.json` commit == tip, then the owner sees exactly one card in One Chat.

## Limits
- No lane spam: nothing posts to lane leads, classic lanes, `vs log`, or `needs-you`. One card per restart-request id.
- No new owner gates: the card is advisory; unanswered never blocks restarts, merges, or reviews. No new card type; no new CLI verb in this plan.
- No restart/release/sync changes: only a post-`done` side effect, fully try/caught.
- Evidence capped (150 KB / 1.5 KB); payload stays inside the 4096-char inbox cap.
- Owner-visible detection is file-path based; mapping files to routes is best effort. Wrong guess means a diff fallback, not a wrong card.
- Open design flag for the lead: if W1/W2/Shell v2 specify a different One Chat delivery surface than the Desk owner-confirm card, C3's post call changes but C1/C2/C4 do not.
