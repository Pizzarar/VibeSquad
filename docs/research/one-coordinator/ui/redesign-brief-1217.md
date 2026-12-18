# Interface redesign brief (owner, 12-17)

## Owner feedback (screenshots, 12-17)
- Couldn't find how to approve a proposal: no picker with visible ids, and the chat decision buttons only reply in chat. "Not very intuitive yet."
- Thin top bar crammed with nav (Home, Decide, Try, Conference, Search, Projects, Before you leave, While you were away, Usage, Settings) plus a breadcrumb.
- Wide unused side margins. Decide content is a narrow column on the right; most of the screen is empty.
- "I don't think this system is ready for me to use like this just yet."

## Owner concept: Dynamic progress timeline
Source: C:\DropOff "VibeSquad dynamic progress timeline - Dynamic progress timeline.html"; markup and logic in timeline-concept.txt (same folder).
- Header: "Desktop shell rebuild · one slot per card, filled as lanes finish work".
- Stat row: Overall % (counts partial work) · Cards done N/M (+ in progress) · Scope growth vs kickoff · Agents live of squad.
- Track: one slot per card, states Done / In progress / Queued / Proposed (ghost). A kickoff-scope marker shows growth past the original card count. Agent initials stack on the slots they are working, with "+N".
- Detail panel: click a slot to see card #, title, status, %, and which agents are on it.
- Activity feed of events.
- "Try it" controls (demo only): advance, complete, add card, accept proposed, swarm one card, auto, reset; toggle agents on/off.
- Agents are colored initials badges. Our existing pixel mascots/agent art (docs/lanes/art-direction/SPEC.md) could fill those badges.

## Where it connects
- One Chat (docs/PLAN_ONE_CHAT_W1.md, carbon-verdict-1217.md): ordered item 12 "One Chat UI" is deferred out of week 1. The timeline could be the One Chat progress view over vs scheduler work records and Promises (cards = units, slots = work ids, Proposed = unpromised proposals with one-tap Apply).
- Queued fixes: idea-2694/2697/2698 (@desk one-tap Apply), idea-2699 (@bug: owner gates reachable in one tap), idea-2572 (shell chrome, held), idea-2689 (conference page redesign, @boring-mode).
- Owner principle R22: try it big, keep it reversible. A full-size alternate shell the owner can switch to and reject.
