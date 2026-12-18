# Conference · Interface redesign · all rounds (12-17)

# Round 1

## Seat 1 · Fable 5.2

**Make the timeline the top band of the main screen, not the whole screen.** It shows progress, but your worst failure today is approving. The concept's only approval control is "Accept proposed", a demo button that accepts every ghost card at once. Approvals need their own permanent column.

## Layout
**Top bar:** project picker, search, `Needs you 3`, spend, menu, `Back to classic`.

**Track, full width:** remove the mockup's 1216px cap. On your 3840 screen at 120% zoom it would leave about 60% of the width empty, the same complaint you have now.

**Three columns below, filling the width:**
- **Needs you (left):** approvals, oldest blocker first, always visible.
- **Chat (centre, widest).**
- **Selected card (right):** status, agents, latest build to try, review result.

**Behind a tap:** activity history, agent roster, full proposal text, spend breakdown, finished cards once the track overflows.

**Cut from the concept:**
- **Overall % and per-card %:** nothing in the packet shows work records holding a real percentage, so it would be invented. Fill slots by recorded stage instead: building, in review, merged.
- **Agents live tile:** the badges already show it.
- **All "Try it" controls.**

Save the kickoff card list with the first Promise. The mockup's marker only counts positions, so it goes wrong once a card is dropped or reordered.

## One-tap approval
- Each row shows the visible id, title, spending cap and a button naming the effect: `Start prop-13 · up to $40`.
- The row, the ghost slot and the chat button all call the same Apply action. Remove any chat button that only replies.
- The tap is tied to the revision on screen. If the proposal changed, refuse and show the difference.
- Success turns the ghost into a queued slot, with Undo until work dispatches. Failure leaves the ghost and says why.
- Releases, deletes and cap increases get a second confirmation. There is no "approve all".

## Nav

| Today | Becomes |
|---|---|
| Home | This screen |
| Decide | Needs you column |
| Try | Button on the selected card |
| Conference | Action inside chat |
| Projects | Picker |
| Before you leave / While you were away | One "since you last looked" line above chat |
| Usage | Spend figure, tap to open |
| Settings | Menu |
| Breadcrumb | Gone |

## Mascots
- Use the **lane's** mascot plus the agent's number (Mod22, Stu3). Agents turn over too often for individual portraits.
- Crop to the head; full busts will be mush at this size. Use 40px badges, not 28px: at 120% zoom that is exactly 48 screen pixels, so 24px art doubles cleanly.
- Don't overlap faces. Show two, then `+N`.
- Ring colour means lane, and a corner mark means working, stuck or reviewing. Fall back to initials where art is missing.
- The mockup breaks your art spec in three places: it dims inactive agents by opacity, uses three fonts, and is dark only.

## Build order
1. **Fix Apply in the classic screen first** (ideas 2694, 2697, 2698, 2699), as a shared component. You get relief even if you reject everything else.
2. **Full-size shell with the live track**, read-only, plus `Back to classic`.
3. **Needs you column**, using the shared Apply.
4. **Chat and selected card.**
5. **Mascot badges**, with initials until then.
6. **Remove old nav** only after you say keep.

**Keep the screen switch separate from the `controller` flag.** Rejecting a look should not pause agents or re-prime a lead. That also lets the shell run on today's classic controller without waiting for the week-1 dispatch work.

**Don't judge it on `@mod`.** Its four units are all blocked, so the track would look dead. View a busy lane instead, while `@mod` stays the controller pilot.

**Your keep-or-reject test:** open it cold, find a named proposal, approve it, and see its slot change, with no help. If you hesitate, reject it.

## Seat 2 · gpt-6.3-astra

**Give each Promise its own expandable timeline.** A proposal can authorize 11 units, as the week-one plan does. Turning one ghost into one queued card would hide ten units of work. Turning it into eleven without warning would make approval look like scope creep.

Show the consequence before you tap:

> **prop-13 · One Chat revamp**  
> 11 units · up to $600 · due Dec 24  
> **[Approve 11 units]**　[Edit limits]　[Discuss]

After approval, keep that row in place as a receipt. Expand its eleven slots underneath. Make the receipt clickable from chat, activity and the timeline.

**Keep the decision target still.** Incoming proposals must never reorder the list beneath your pointer. Append them behind a `2 new` indicator while you're reviewing. A live scheduler makes accidental approval a real risk.

**Give blocked work a distinct visual state.** An empty slot with a lock and `Waiting for provider messages` tells you why nothing is moving. Distinguish `Needs you` from `Waiting elsewhere`. Only the former belongs in your decision queue.

**Seat 1 #Mascots:** Two 40px faces plus a count cannot fit the concept's 76px slot. Show one lead mascot and a small `+3` badge. Expand the full crew on selection. Reserve larger portraits for the detail panel.

**Add a scale test before judging the layout.** Try 100 units, 12 pending decisions, four blocked units and eight agents on one card. The mockup's thirteen slots conceal the navigation problem. At that density, collapse completed Promises into labeled summaries and provide `Jump to active` and `Jump to blocker`.

# Current slate

Pitch
Make One Chat the main workspace, with a full-width progress timeline over scheduler work records, Promises and pending proposals. Let the owner try the entire alternate shell and return to Classic in one click.

Recommended decisions
- Use a compact header with project picker, search, Needs you count, spend, menu and Back to Classic.
- Put the timeline across the available width. Below it, place decisions on the left, chat in the widest central column and selected work on the right.
- Group work by Promise. Each accepted unit has a stable work ID and slot. A proposed Promise previews its unit count and limits before approval.
- Preserve kickoff membership by ID. Count subsequent authorized scope changes separately from pending proposals.
- Show recorded stages, completed units, blockers and scope changes. Omit estimated percentages until trustworthy progress data exists.
- Distinguish owner decisions from external blockers. Show the blocking reason and responsible party.
- Collapse completed groups when space runs out. Provide jumps to active work and blockers.
- Keep history, full roster, proposal details, cost breakdown and review evidence behind a tap.
- Replace Home and Decide with the workspace and decision queue. Move Try into work details, Conference into chat, Projects into the picker, Usage into spend and Settings into the menu. Combine departure and return summaries. Remove the breadcrumb from the alternate shell.
- Remove simulation controls from production.

Approval contract
- Show proposal ID, title, unit count, money limit, deadline and explicit action.
- Use one shared Apply-to-Promise action across chat, decision cards and proposal details. Bind assent to the displayed revision or SHA.
- Keep decision rows stationary during review. Announce incoming items separately.
- On success, show a durable receipt linked to the resulting Promise and work IDs. On failure, retain the proposal and explain the reason. Reject stale revisions and show changes.
- No bulk acceptance. Preserve existing authorization, hold, spend, review and destructive-operation gates.
- Offer withdrawal before dispatch only if the scheduler can enforce it atomically.

Art
- Use canonical PC-98 lane portraits with agent numbers and initials fallback.
- Show one lead portrait plus overflow count in narrow slots. Show the full crew in details.
- Target Normal mode, dark and light, 3840×2160 at 120% zoom. Use one UI font, at least 4.5:1 text contrast, muted colors instead of opacity and compact expandable panels.

Build order
1. Fix shared Apply and owner-gate discovery in Classic through ideas 2694, 2697, 2698 and 2699.
2. Build a reversible full-size alternate shell reading existing records. Keep shell preference independent of controller selection.
3. Add Promise grouping, blocked states, decision queue and linked receipts.
4. Connect chat, work details, playable versions and review evidence.
5. Add mascot badges and test high-density layouts.
6. Run an unassisted approval test, a stale-revision test, a multi-unit approval test and a one-click return to Classic. Retain existing navigation until the owner accepts the replacement.

Delivery constraints
- One Chat UI is ordered item 12, currently deferred beyond week one. An earlier shell experiment needs separate scheduling.
- Week one covers scheduler foundations, including authorization binding, controller isolation, typed review and spend gates before unattended dispatch.
- The proposed week-one Promise contains 11 units, a $600 cap, 600M-token cap and Dec 24 UTC deadline.
- Controller rollback preserves workers and work records. The planned controller flip takes about five seconds, followed by roughly 30–90 seconds of lead reconstruction. A visual shell switch should require neither.
- The proposed @mod pilot has four blocked units. Its team contains 41 lanes. Controller selection must remain lane-scoped for that pilot.

Open questions and dissent
- Should the default timeline show all active Promises or expand only the selected Promise? Test both at 100 units.
- A single ghost per proposal cannot reliably become a single work slot. Confirm the proposal-to-Promise-to-unit mapping, including units created after assent.
- One lead mascot plus overflow preserves slot density. Two visible faces improve collaboration visibility but require wider slots.
- Which exceptional actions require additional confirmation, and can pre-dispatch withdrawal be guaranteed?
- Should the shell experiment move ahead of ordered item 12 without delaying scheduler safeguards?
- Choose a busy lane for visual evaluation. Resolve @mod versus a small separate team for the controller pilot independently. The live controller flip still requires owner authorization.