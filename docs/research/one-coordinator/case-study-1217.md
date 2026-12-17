# Case study: one front chat, 12-17 (the Overlord session that set up this conference)

The owner talked to one chat (the hub Overlord) for about two hours. They never named a lane or an agent. Everything below happened from plain requests. Times are ET. Evidence is tagged [measured] (from this session's logs) or [observed] (seen in the session, not counted).

## What the owner asked, and what the chat did in the background
| Owner said | Background work | Agents |
|---|---|---|
| "Do we have any data for the conference?" | Found the telemetry docs, spawned a Pre-check to build an evidence pack, checked several numbers against sources, copied the pack to DropOff | 1 worker (DeepSeek Flash) |
| "I can't paste a photo, that would be good" | Filed an inbox card to the lane that owns Conference Room | 0 |
| Screenshot: "the context box is off, zips too" | Filed a second card, merged it into the first, briefed that lane's Buddy, logged the routing decision | 0 (one message to an existing Buddy) |
| "Can you see the conference? What's the next message?" | Read the room store, the seat replies and the Slate, drafted the next round | 0 |
| "Has this already been figured out?" | Spawned web research, gave a provisional answer while it ran, then checked its citations | 1 worker (Haiku) |
| "Compare the standard against what we have" | Produced an ahead/behind/different-by-choice scorecard | 0 |
| "Gemini died, write me an md for the Gemini app" | Built a final-pass prompt plus the Slate and seat replies, copied it to DropOff | 0 |
| "I'm describing it wrong: one coordinator, not a relay" | Reframed the design, saved the direction to memory | 0 |
| "Clean DropOff and start a new conference" | Archived 6 stale files, moved the docs into the repo, wrote a launch card | 0 |

[measured] 2 workers spawned across about 9 owner requests. Most requests were handled by the front chat directly.

## Where it was rough (input for the design)
- [observed] The front chat could not open a conference room. Rooms are owner-only, so the owner had to tap a launch card. A coordinator needs a "prepared, owner confirms" path for owner-gated actions.
- [observed] Launch-card docs must live in the repo, so the evidence was copied from scratch into `docs/research/`. Context has three homes: scratch, repo and DropOff.
- [observed] The model ladder picked DeepSeek Flash and Haiku for research. The chat had to verify the output by hand because the worker's FAIL/PASS label did not match its content.
- [observed] The chat answered the owner while workers ran, so the front stayed responsive. Waits used one `vs watch` ping each, with no polling.
- [observed] The owner corrected the design goal twice ("not Trinity behind it", "one coordinator"). The chat saved the second correction to memory so later sessions keep it.
- [observed] The chat carried over 100k tokens of context. Continuity came from that one long context, not from records. A replaced chat would have lost the drafts and the owner's corrections, except the one saved to memory.

## What it suggests [guess]
- One front chat already works for owner-paced, mostly read-and-route work: most requests needed no worker at all.
- The weak spots are owner-gated actions, scattered context storage and continuity across replacement. These match the conference's questions (d) and (e).
