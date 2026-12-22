# Answer-where-you-see-it census (idea-3425, 12-22)

Read-only census at `origin/master`. Line numbers are from `git show origin/master:<path>`.
Rule: an owner-facing needs-you / decision card answers inline, and its copy never sends the owner elsewhere to answer.

| surface | file:line | inline answer? | redirect copy | fix lean |
|---|---|---|---|---|
| Decisions page (Decision Desk), answer items | src/BoringDecisionDesk.tsx:1359-1368, 2280-2283 | Yes (choice buttons, reply) | "Answer in context" button, 2282 (opens chat context form) | Keep choice buttons; put the reply box inline for live-asker items and drop the redirect |
| Context answer form (chat) | src/ContextAnswerForm.tsx:166, 191 | Yes (inline form) | "Answer in One Chat" chip, 191 | Answer in the form; remove the chip redirect |
| Permission / question card | src/PermissionCard.tsx:301-360, 524 | Yes when expanded (option buttons, textarea, input) | "Answer in One Chat" when folded, 524 | Expand inline on click; folded state should not redirect |
| Decision card (chat) | src/DecisionCard.tsx:141 (openContextAnswer) | Partly (apply slot, answered state) | openContextAnswer hands the answer to chat, 141 | Inline reply for the answer kind; keep apply buttons |
| Needs you, right rail (decision row) | src/ShellV2RightStack.tsx:178, 224, 230 | Yes (14 answer handlers in-rail) | "Answer in One Chat" button, 230; "Open Decision Desk" link, 224 | Reply in-rail; make One Chat a secondary path, not the answer path |
| Needs you sheet (decide dialog) | src/ShellV2DecideSheet.tsx:44-58 | Container only; answers come from children | none | Keep (compliant) |
| Needs you, Inbox section | src/BoringInbox.tsx:265-302 | Yes (Allow/Deny 301-302, snooze, dismiss) | "Decisions live in Decisions" tooltip, 268; "boring-needs-chat-decision" opens chat, 286 | Keep Allow/Deny; change tooltip copy; answer decision rows inline |
| Build timeline strip (gated tiles) | src/ShellV2BuildTimelineStrip.tsx:343-355 | No (tiles only jump to rail) | "open it in the right rail", "open Needs you (N)", "Gated — open in the right rail", 343-355 | Put the decision's reply control on the tile or in a popover; remove redirect copy |
| Timeline needs-you state | src/Timeline.tsx:98, 219, 559 | No (select card only) | none; "Needs you" labels only | Add the answer control to the card or label it as status only |
| Sidebar "Decide (N)" badge | src/ShellV2ProjectRail.tsx:36-42 | No (link to Decisions page) | "Decide" link to ?view=decisions, 36-42 | Badge is a count, OK; the link is the redirect, so answer inline on the rail row |
| Context panel badge | src/BoringContextPanel.tsx:206-223, 97 | No (badge + open-agent buttons) | "N need attention" badge, 223; worker buttons open agent, 97 | Badge can stay if the panel row carries the inline answer |
| Working-now chip | src/BoringWorkingNow.tsx:65-69 | Permission card renders directly below (inline) | "needs your OK" chip title "Open <agent>" | Compliant (answer sits in the permission card below) |
| Station strip (cockpit) | src/ShellV2StationStrip.tsx:66 | Yes (rail is the only answer place) | none | Compliant |

Not inspected (no redirect copy found by grep; answer controls not traced): src/IdeaInbox.tsx, src/BoringProposalsWaiting.tsx, src/AttentionList.tsx, src/SquadQueue.tsx, src/FocusRail.tsx, src/ShellV2DirectionQueue.tsx, src/BoringAde.tsx, src/PhoneCockpit.tsx (Decide at 220 and 651). Android: no in-repo Android app found in the origin/master tree (no Kotlin/Java/Swift sources).

## Counts

- Surfaces verified: 13 (the rows above)
- Compliant: 3 (ShellV2DecideSheet, BoringWorkingNow, ShellV2StationStrip)
- Violating: 10
- Not inspected: 8 (listed above)

## Top 3 violations

1. **Build timeline strip** — src/ShellV2BuildTimelineStrip.tsx:343-355: tiles say "open it in the right rail" and "open Needs you (N)"; they hold no answer control. This is the owner's example copy.
2. **Decisions page** — src/BoringDecisionDesk.tsx:2282: "Answer in context" sends a live-asker answer to the chat context form.
3. **Right rail Needs you** — src/ShellV2RightStack.tsx:230: "Answer in One Chat" is the answer path for a rail decision, so the rail's own reply box hands off to chat.
