# PLAN: One Chat continuous conversation (idea-3077, idea-3072)

Owner GO 12-20 ~9:21 PM ET: "otherwise lets just get ot implimenting it all." Sources: Conference ac340802, Grok critique rn-e3c376a098f8 (REVISE: mixed input must become separate visible commitments). No new design round.
Split: **@sch (this plan) = server: intake ledger, commitments, recovery, wait reasons, Try wiring. @desk Des27 = owner-facing UI** (`desk-one-chat-ui`, `src/oneChatAck.ts`, `Timeline.tsx`, `Composer.tsx`, `oneChatQueueReason.ts`). First test: full-size reversible real-lane Explore on `@mod` (already One Chat): Flip back stays available, master untouched, existing protected gates kept.

## Reuse (checked, nothing parallel built)
W1 owner receipt/ack and recovery `server/owner-replies.mjs` (seq, positive receipt, admitPilotInput, adoption); B7 capped context builder (`lead-handoff.mjs`); One Chat controller (`teams-file.mjs`); WF1 work records + holds (`studio-scheduler.mjs`); Try/Ship `server/branch-preview.mjs` + `preview-hits.mjs` (+ TS7b meta/resolved event, now unparked); typed inbox cards (`inbox.mjs`); build stamp + Live-Needs (`stale-runtime.mjs`, `sync-runtime.mjs`).

## Server contract (locked; Des27 aligns to these names)
Commitment `{id "cmt_<base36>_<6hex>", kind "feedback"|"bug"|"idea"|"work", title (owner language, <=120), state "noted"|"claimed"|"building"|"ready_to_try"|"held"|"adopted"|"superseded", waitReason?, waitNext?, revision (int, +1 per owner change), supersededBy?, sourceMsgId, sourceIndex, workId?, ref?, sha?, previewRef?, buildRevision, createdAt, updatedAt}`.
Ledger entry on the chat entry: `entry.commitments[]` + optional `entry.oneChatAck {summary?, commitments[]}` (same shape as Des27 proposal; `state` snake `ready_to_try`). Queued-item fields: `waitReason, waitNext, steerEffect ("interrupt"|"note"|"new"), deliveryBlocked`.
Idempotent key: `sourceMsgId + sourceIndex` (replayed message never makes a second commitment). Default policy for mixed input: **show the split and proceed**; owner correction in chat supersedes/merges rows (revision bump), no confirm gate before `noted`.
Ready rule: `ready_to_try` only when that commitment's build finished AND its revision is current AND build stamp matches; otherwise stays `building` (no stale "ready").

## Blocks (parallel table)
| Block | Touches | Clashes with |
|---|---|---|
| K1 ledger store: `server/commitments.mjs` (+test): file-locked store per team/lane, CAS, idempotent add, supersede, hold/release, state machine, revision | new files | none |
| K2 intake: API+CLI `POST /api/commitments`, `vs commitment add\|set\|list\|hold\|supersede` (coordinator/lead-only writes), ack text builder `buildAck()` pure; coordinator prompt snippet to split mixed input | `server/vibesquad-api.mjs`, `cli/vs.mjs` (small hunks), new `server/commitment-ack.mjs` | other API edits: rebase small |
| K3 recovery: reconcile ledger vs W1 receipts on restart/handoff; unsent draft untouched; accepted msg deduped by sourceMsgId; holds carried; B7 context includes open commitments | `server/lead-handoff.mjs`, `server/owner-replies.mjs` (read), `server/restart-request.mjs` (hook) | @bug restart edits: serialize |
| K4 wait reasons: producer for `waitReason/waitNext/steerEffect/deliveryBlocked` on queued owner items from live turn/restart state | `server/vibesquad-api.mjs` queue path | K2 (same file) |
| K5 Try wiring: commitment `ready_to_try` <- TS7b `resolved` event + preview ref; Use for me / Flip back / Propose for master (master stays gated); hits carry commitmentId | `server/preview-hits.mjs`, `server/branch-preview.mjs` | TS7b (do TS7b first, same files) |
K1+TS7b parallel; K2 after K1; K3 and K4 after K2; K5 after K1+TS7b.
Stakes: K1/K3/K5 **tierA-invariant** (state machine, recovery); K2/K4 normal. Cross-family Review each.

## Acceptance (Grok's three, run as scripted scenarios in `scripts/studio-scheduler-scenarios.mjs`)
1. Mixed message "cramped / Reorder didn't work / Timeline beside Build" -> 3 commitments (feedback, bug, idea) with starting states.
2. Mid-build "drop Timeline, only fix Reorder" -> Timeline superseded/held, Reorder scoped, no stale ready.
3. Restart before ready -> draft kept, last message not acked twice, holds held, ready only if build finished and revision current.

## Limits
Deferred: composing independent Explores in one Try; rich activity buffer (60s buffer undecided: not built; bug report may attach revision + short redacted slice only); auto-routing with no visible classification. No new owner gates; existing push/restart/merge gates unchanged.
