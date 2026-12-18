# Carbon final pass: interface redesign (12-17)

Owner relayed. Finalizes conference dce11a96 (Fable + Astra) + casting-brief-1217.md. Paths in the build list are Carbon's logical module names: map them to src/Boring*.tsx / server/* before building.

## Slate verdicts
- Pitch KEEP: One Chat + full-width Promise timeline, full-size alternate shell, one-click Back to Classic.
- Decisions CHANGE: keep 3-col grid (Needs you | Chat | Selected card) + Promise grouping; add header Casting, inline Try/Keep/Reject on cards, phone layout; expand active Promises, collapse finished.
- Approval CHANGE: SHA-bound shared Apply + stationary rows; add token caps next to $; Holds 1-tap instant; 8s pre-dispatch Undo buffer now; blast-radius diffs on deletes, releases, cap hikes.
- Art CHANGE: keep >=4.5:1, dark/light, solid muted fills, one 40px PC-98 lead mascot + "+N"; add a late-90s weird chrome layer with a 1-tap plain toggle.
- Build order CHANGE: Classic Apply first; shell != controller; add casting, taste capture, phone; split today's-data vs post-W1.
- Delivery CHANGE: ship shell-v2 ahead of One Chat item 12; read @mod files for casting until @mod unblocks.
- Open questions CUT: resolved into defaults.

## Casting in the shell
- Header Cast chip next to Spend: coordinator model + amber dot on auto-swap or pool >85%.
- "Since you last looked" strip above chat logs role changes with a one-line reason.
- Card/chat badges: Agent · Role · Model.
- Cast drawer: 6 roles (Coordinator/Riff, Implementer, UI Designer, Art/Spatial, Reviewer, Side Chores); per row model pill, pool meter + reset day, one-line winning signal; lock badges for fixed gates; footer: subscriptions editor + latest market notes.
- 1-tap pin/unpin; tap a runner-up pill to swap-and-pin. Fixed gates outrank pins (pinning Claude to Implementer removes Claude from Reviewer). An empty pinned pool holds the unit; it never silently goes to metered overage.
- Taste capture: Keep = +1 (role, model, task tags) into vs judgment + @mod scorecard; Reject or fix-after-merge revert = -1 with a 4s optional toast [Wrong vibe][Broke][Slow][Retry with runner-up]. Optional [Audition 2] runs top-2 in parallel; Keep logs a pairwise preference.

## Phone (<768px)
- Sticky 2 bars (84px): [Project] · $ spent/cap (tap: $ + tokens + pools) · [Hold] · [menu: Back to Classic, plain mode]; then Promise progress (7/11 · 1 blocked · +1 prop), tap jumps to active/blocked.
- Bottom tabs: Decide (N, auto-focus when N>0) · Chat · Track · Cast.
- Track: vertical Promise accordion; unit -> bottom sheet with status, crew, review, Try/Keep/Reject.
- Decide: stationary stack, oldest blocker first, "+2 new" pill; card shows prop-id, title, units, $ + token caps, deadline, 2-line impact; 48px button names the effect ("Start prop-13 · 11 units · up to $600"), SHA-bound; receipt + 8s Undo; deletes/releases/cap hikes need slide-to-confirm in a diff sheet.
- Cast: swap banner with [Pin previous]; 6 rows with why + pool bar, model sheet, pin toggle.

## Art: read layer vs weird layer
- Read layer (sacred): chat, diffs, proposal terms, $/tokens, IDs, buttons. Solid surfaces, >=4.5:1 (>=7:1 IDs/caps), Inter + JetBrains Mono for IDs/SHAs/caps/times only.
- Weird layer (5 zones): mascot badges (24px art 2x integer-scaled, state overlays: melting hourglass blocked, CRT static stuck, third eye reviewing, Zs idle); window/track chrome (1px bevels, dithered titlebars [NEEDS_YOU.SYS], pixel barber-pole on active slots, static under reduced motion); stamps + odometers (PROMISED, HELD, CROSS-CHECKED); liminal empty-state vignettes; RPG stat bars in Cast drawer.
- 1-tap plain mode strips the weird layer without moving any control.

## Gates (R22 check)
- Too cautious: waiting on item 12; keeping Classic's 10-item nav inside shell-v2 (cut it; Back to Classic is the net); Undo gated on atomic scheduler (add 8s buffer now); Try buried in details; sanitized art.
- Money: $ and token caps + burn rate in header and approval rows; warn 80%, pause at cap. Block subscription -> metered failover behind a needs-you unless a metered cap is pre-approved.
- Deletes: list exact targets + recovery path; target-specific button.
- Releases: merge to preview stays fast; external release / live controller flip needs cross-family PASS badge + visible rollback.
- Holds: placing is 1-tap instant (Card / Lane / All, second tap kills in-flight); only lifting a spend/safety hold confirms.

## Build list
| # | Unit | Wave / deps | Ships on |
|---|---|---|---|
| U1 | Shared SHA-bound Apply + 8s Undo (idea-2694/2697/2698/2699) | W1, none | today |
| U2 | Casting read/pin adapter over @mod files | W1, parallel | today |
| U3 | Reversible shell-v2 frame, Promise track, spend pill, 1-tap Hold | W2, U1 | today |
| U4 | 3-col workspace + Keep/Reject taste hook | W3, U1-U3 | today |
| U5 | Cast chip + 6-role drawer, pin/unpin | W3, U2-U3 | today |
| U6 | Phone 4-tab + slide-to-confirm | W4, U4-U5 | today |
| U7 | PC-98 mascots, weird chrome, plain toggle (idea-2689) | W4, U3 | today |
| U8 | W1 typed gates, atomic revoke, One Chat seat | W5, U4 + One Chat W1 | post-W1 |
| U9 | Live auto-caster, swap feed, metered-failover hold | W5, U5 + W1/@mod | post-W1 |
| U10 | 100-unit scale test, cold-approval test, Classic nav cut (idea-2572) | W6, U6-U9 + owner Keep | after Keep |

Done-checks per unit: see the owner's relayed Carbon reply (12-17); key ones: U1 cold-approve named prop in 1 tap, stale SHA rejects with diff, Undo within 8s. U3 flip to shell-v2 and back without touching controller; Hold Lane pauses dispatch. U10 never removes Classic nav before owner Keep.

## Carbon's unconfirmed assumptions
- Component paths are logical. 8s dispatch buffer acceptable until W1 atomic withdrawal. Empty flat pool holds instead of metered failover unless pre-approved. Active Promises expand, finished collapse once slots overflow.
