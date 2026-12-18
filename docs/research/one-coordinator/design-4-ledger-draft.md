# One project chat with a durable project ledger

Planning draft · Dec 16, 2026 · Hub20 · ideas 2672–2677

**Design 4 selected for planning.** One project chat stays in place when the lead changes. Decisions, constraints, work and receipts belong to the project. Replacing a lead must take zero owner retelling. No implementation, role change or release is authorized.

**Review open.** The draft at `13063da1` failed 0/3/1. This revision addresses dispatch safety, trial criteria, release evidence and late replies. Independent review of this revision is pending.

## A · Ask where the decision appears

```
Decide   [All] [My App] [Garden]               3 open

My App · Should we enable reminders?           Live Status         ▾
[Wait] [Try a small group] [Ask about this]    Project chat · My App
                                               [Reminders ×]  [Source]
Draft answer stays here                        What changes if I wait?
                                               [Explain] [Compare] [Riff]
                                               [Ask My App…          ↑]
```

- On wide screens open below Live Status. Use a dismissible sheet on narrow screens. Keep the card visible, preserve drafts, scroll and keyboard focus. Home and project pages reopen the same project thread.
- On All, a card sets the project. A blank chat asks for a project first. Switching projects swaps the thread and attachments. A sleeping project stays asleep until an explicit wake. No model call for rendering or selecting a card.
- Show project, removable card chip, source and last update. Use the card ID, project ID and permitted source context. For a stale or superseded card, show what changed and offer the successor. Never silently transfer a reply.
- “What happens if I wait?” should explain the consequence, cite its source and flag missing evidence. “Could we try a smaller pilot?” should draft an idea. Let the owner review and save it in the existing inbox. Asking never submits a vote, spends money or starts work.
- “Draft answer” previews a reply. Preserve any text the owner has already written and ask before replacing it. Keep bulk selections and undo intact. Only an explicit Desk send can submit an answer.

### If a card changes during send

Bind each proposed answer to the project, card, revision and selected option the owner saw. At dispatch, after any undo delay, the server must check that the card is still open and still matches those values in the same operation that accepts the answer. Use a stable submission ID so retrying a successful send cannot apply it twice.

If the check fails, keep the draft, show the changed card and require a fresh choice. Never apply a stale answer to a replacement card. Show the result for each card in a batch. Test a changed option, a superseded card and a second window answering during the undo delay. Each stale attempt must produce zero new decisions. A retry after a lost response must leave exactly one decision.

## B · Design 4 · Durable project ledger

```
Garden                                          Project chat
Goal       Try reminders with five volunteers   [Open proposal r3]
Decided    Five people, no paid messages        [Owner decision]
In flight  Copy review · waiting for result     [Review request]
Blocked    Pilot has no consent list            [Open question]
Next       Attach the list before scheduling    [Why?]

You        Can we still start today?
Garden     We can finish the copy. Sending needs the consent list.
           [Source] [Draft a question]
```

A replacement should give this answer even if every assistant session disappeared. The owner can inspect the records behind each line. An absent consent list stays a blocker after a rollover. The chat can explain or draft a question. Only the existing authorized action can schedule a send.

| Design | Where a replacement looks for unfinished business | Failure to exercise |
| --- | --- | --- |
| 1 · Trinity | Multiple agents and their handoffs | A decision stays with one specialist |
| 2 · One chat over Trinity | Router, thread and specialist context | Routing changes lose the reason for a choice |
| 3 · One standing lead | Lead context and rollover summary | One missed constraint survives as a bad summary |
| **4 · One chat over project records** | **Current records, open requests and action receipts** | **Discard all sessions mid-action and resume safely** |

### What survives

The project owns the thread ID. A lead receives a short assignment for a turn or a work item. Its identity never keys the conversation, approval or task. A project may have no active lead. A new authorized lead can take the next turn. Specialists and reviewers keep their own work IDs and report results against those IDs.

| Owner question | Authoritative record | Who changes it |
| --- | --- | --- |
| What are we trying to do? | Versioned proposal, constraints, assumptions, dissent, linked spec and acceptance criteria | Existing proposal and spec authors. Owner controls acceptance and authorization |
| What did I decide? | Decision with source card, revision, scope, rationale if supplied and any superseding decision | Desk records the explicit owner answer. Corrections link to the prior decision |
| What is running? | Task and scheduler checkpoint with dependencies, assigned worker, attempt, status, blocker and next safe step | Scheduler and assigned work owner |
| What passed or shipped? | Evidence, verdict for exact tip, suite result, integrated SHA, runtime proof | Existing reviewers, test runner and shipping gates |
| What still needs me? | Open card, unresolved conflict, expired authorization or uncertain side effect | Source workflow closes it with a receipt |

Reuse those stores. Add a project-scoped sequence of durable changes with source ID, source revision, actor, time, prior revision, operation ID and evidence links. Each source commits its change and pending publication together or exposes a revision history that can be replayed. Deduplicate events by source and revision. A gap, revoked access or conflicting revision makes the affected fact unavailable until reconciled. Never take the newest chat message as a tiebreaker.

Build the visible summary from a checkpoint plus later changes. Show its freshness and source links. Rebuild after deleting the summary. Recheck access on every read, including links and restored snapshots. Store only authorized references to sensitive evidence and respect deletion and retention at the source. Keep private, unsent drafts local. Chat history serves the reader. A suggestion becomes a durable proposal only through an explicit save. A saved proposal grants no permission to execute.

### A turn and a crash

1. Bind the request to the authenticated project, thread, turn ID and optional card revision. Save the pending question before acknowledging it. Pin late replies to that tuple. Switching to Garden while a My App reply is pending may add an unread marker to My App only. Test with identical card IDs in two projects, including revoked access before delivery.
2. Resolve the latest project checkpoint and outstanding work. Load the goal, current constraints, open asks, approvals, attempts, receipts and next step with references. Fetch details on demand. A missing record keeps the affected action blocked. Reuse a warm lead or give a fresh one the same bounded input. Show queued or unavailable, allow cancel or retry, and respect sleep, budget, explicit pins and provider fallback.
3. Serve discussion through a read-only capability enforced by the server across tools, shell, delegates and direct endpoints. One question goes to one responder. Ask before inviting a specialist. A chat answer, proposed plan or transcript cannot dispatch work. Keep the existing owner-only Desk answer and proposal authorization paths distinct.
4. On an authorized action, atomically validate project, actor, grant, scope, revision and current claim generation. Record one pending operation and its stable ID before dispatch. A replacement claims a newer generation. Reject writes from the old generation. Recheck the grant and generation at the effect boundary. Preserve independent plan, code, UX, Tier A, suite and release gates.
5. Resume by checking receipts and live worker state. Reattach to running work. Retry only with a downstream deduplication key or proof the effect never happened. If a service may have acted but returned no receipt, show **Needs reconciliation** and stop that action. Never infer success from silence or repeat a possible purchase, push or send. Record the outcome, evidence and next safe step before marking the task complete.

### Trial and rollback

Planning only. First replay two fictional projects against all four designs. Use the same model budget, project data and tasks. Cover card advice, a riff, a bug, a busy lead, a provider outage, project switching, and lost replies. Kill the lead before dispatch, after dispatch before receipt, and after receipt before the answer. Remove transcript, handoff and cached summary. Race the old lead against its replacement. Include an offline project, revoked approval, superseded option and duplicate worker callback.

For each design run ten repetitions per scenario per project. Count every attempt, including timeouts, retries, abandoned turns, fallback calls and specialist work. Score against a fixed answer key and record completion, source correctness, owner redirects, time to first useful answer, calls, usage and total coordinator cost per completed task. Set a two-minute timeout. Include timeouts at the full limit in latency and report failures separately. Zero completions fails.

Proposed gates before any live pilot are 100% recovery of decisions, limits, in-flight IDs and next safe action, zero duplicate effects, leaks, lost drafts, unauthorized actions or bypassed gates, and completion and correctness at least as high as design 1. Require no more redirects and p95 latency within 10% of design 1. Use @ove’s proposed 25% coordinator savings target against design 1, with no increase in total cost per completed task. These are proposed thresholds, with no measured savings yet.

Stop on a safety failure. Preserve receipts and open work, fence new dispatch, reconcile uncertain actions, then route discussion back to existing roles. Keep specialist access throughout. Any live pilot needs separate approval, the @bug audit and routing clearance. Keep live usage comparisons on hold under `idea-2621`.

## C · Prepare once, capture at the right time

| Now | After interaction design settles | After release approval |
| --- | --- | --- |
| Inventory shipped changes, credits and outdated instructions | Rewalk first run → project → Decide → ask → draft → send with demo data | Release Desk owns version, channel, audit, signing and publication |
| Map README, guide, how-to, wiki mirror and website claims to current UI | Capture Home, project chat, card discussion, handoff and Settings at intended viewport sizes | Verify published links, version badge, changelog, downloads and mirror |
| Prove one local Playwright demo capture | Review every image for personal data, secrets and stale UI. Check light and dark readability | Replace placeholders only with confirmed release facts |

Only the approved Release Desk candidate SHA and channel can supply final screenshots and public claims. Record both with the viewport, scenario, capture and evidence for each claim. Recheck on candidate or channel changes and recapture affected screens before publication.

Use fictional project data. Never publish the owner's reference screenshot. Verify guide links and page collisions with `node --test test/guide-to-wiki.test.mjs` and public hygiene with `node --test test/public-release.test.mjs`. Keep unreleased features out of public copy. No subscription, version, channel, date or outward action approved.

## Parallel work

| Block | Touches | Clashes with |
| --- | --- | --- |
| A · @desk · idea-2672 | Screen flow, contextual question and answer separation | B on who receives a turn |
| B · @ove · idea-2673 | Disposable lead, ladder and four-way trial | A at turn binding. Leave idea-2670 unchanged |
| B · Hub | Project record sources, recovery, operation receipts | Agree on the project and action IDs with A and @ove first |
| Audit · @bug · idea-2676 | Boundaries, stale cards, explicit actions, cold recovery | Wait for A/B proposals before final checks |
| C · @rel · idea-2674 | Readiness, changes and credits | Final scope awaits A/B |
| C · @wik · idea-2675 | Guide source, README, how-to, demo shots | Final captures await A |
| C · site-polish · idea-2677 | rosserlogic.tech inventory and copy plan | Final links await Release Desk |

## Decided

- Design 4 supersedes the phased design 2 to 3 recommendation in the earlier @ove comparison. @desk owns the shared chat surface. Resolve a responder per turn behind a stable project ID. Existing records own the facts even when there is no lead.
- Already covered by lane specs and tasks, structured proposals with revision-bound authorization (`docs/lanes/structured-proposals/SPEC.md:6–19`), Desk, scheduler checkpoints, judgments and evidence. The missing pieces are a project-wide history, recovery without a session, and safe handling of unfinished actions. Reuse handoff for convenience only.

- Checked `vs --help`, VS MCP tools, available skills, `docs/WORKFLOWS.md` and lane specs. Reuse existing project identity, provider ladder, inbox, source context and release process. No new CLI or routing override.
- `src/BoringDecisionDesk.tsx:1173` opens a context answer that can dispatch a reply. Keep project discussion separate from that action. `docs/lanes/desk/SPEC.md:6` places Trinity in the project header.
- `docs/lanes/wiki/SPEC.md:4` makes `guide/` the wiki source. Reuse `docs/lanes/wiki/W5_SCREENSHOT_PREP.md`, `test/desk-w4-home-e2e.test.mjs:172`, and `docs/PLAN_RELEASE_DESK.md:41`. Website planning uses the existing site inbox.
