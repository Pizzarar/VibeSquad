# UX review @desk R1: WF2 F1 "Apply to Promise"

Date: 2026-12-15 · Commit: `9395cd0a` on `desk-wf2-f1-apply` (base `7ff23fc7`) · Previous @desk round: none for this feature.

**Verdict: PASS 0/0/4** (critical/major/minor).

## Setup
- vite dev from this worktree, `?demo`, Chromium headless. 3200x1800 and 1920x1080, dark and light (4 configs).
- Demo has no local token, so the tab is read-only and the sheet is not mounted (`App.tsx:2119`). I mocked `/__vibesquad/health` (`localAccess: full`) and `/__vibesquad/proposals*`. No real data touched.
- Drivers and logs live in scratch, not committed. 0 page errors in all 4 configs.
- **Not covered:**
  - Hub Brainstorm chat (demo has no hub pin in view).
  - The Godot playtest Note/Apply toggle. The brief's "Timeline Note/Apply toggle" is the message-row button, and that is what I reviewed.
  - Real server writes.

## Jobs checked
Job 1 (turn a lead message into a promise) and job 4 (review what was captured).

| Check | Result | Evidence |
|---|---|---|
| Button appears on assistant messages in a lead chat | Yes, 4 of 4 messages; hover or selection reveals it | `d3200-selected.png` |
| Selected row shows Apply, Copy, Park together | Yes, wraps, no overlap | `d3200-selected.png` |
| New promise flow | Source quote, destination, title (prefilled), type, plain-language consequence line | `d3200-sheet-new.png` |
| Existing promise flow | Title and type hide. Copy says "Adds a note. Authorization stays unchanged." Button reads "Add note" | `l3200-sheet-existing.png` |
| Submit | POST body correct (`proposalId`, `kind` from the promise). Sheet closes, toast "Captured in Save-format migration" | POST log |
| Esc | Closes, focus returns to the Apply button | `afterEsc.focus=promise-action` |
| Empty title | Submit disabled | `l3200-sheet-empty.png` |
| Save error | Message shown, sheet stays open, button re-enabled | `l1920-err-long.png` |
| 60-line source | Quote box scrolls (238px), sheet fits at 1080 high | `l1920-err-long.png` |
| Doc view | `Captured notes · N` fold, long notes wrap, no overflow | `d3200-doc-open.png` |
| Light theme | Contrast fine on sheet and button | `l3200-sheet-existing.png` |

## Findings

### Minor
- **m1. The save error reads like a hint.** The `role=alert` span takes the muted colour of `.promise-sheet form > span`, so "Promise store is locked…" looks like the helper line above it.
  - Job hurt: 3. Evidence: `l1920-err-long.png`.
  - Fix: give `[role=alert]` the error colour (`--st-err`) in `applyToPromise.css`.
  - Effort: XS.
- **m2. The Apply button only exists on hover, selection or focus.** At rest its opacity is 0, so it has no cue on touch, and a first-time owner has to find it by accident. It does work by keyboard, because focus-within reveals it.
  - Job hurt: 1. Evidence: `restOpacity` 0 for all 4.
  - Fix: show it at about 50% opacity at rest on the last message, or on `(hover: none)`.
  - Effort: XS. Files: `src/applyToPromise.css`.
- **m3. Initial focus lands on the source quote.** `showModal()` focuses the first focusable element, which is the `tabIndex=0` blockquote. Typing does nothing until the owner tabs twice to Title. The sheet also changes height when "Existing" is picked, so it recentres and jumps (y 679 to 603).
  - Fix: `autoFocus` on Destination, or drop `tabIndex` from the quote.
  - Effort: XS. Files: `src/ApplyToPromiseSheet.tsx`.
- **m4. The doc view hides what was captured and the promise type.** Notes sit behind a closed fold, and the Explore/Deliver kind chosen in the sheet appears nowhere in `ProposalsDocView`. The owner cannot confirm what the sheet did without opening each fold.
  - Job hurt: 4.
  - Fix: show the kind next to Authorization, and open the fold when a note is new.
  - Effort: S. Files: `src/ProposalsDocView.tsx`.

## Owner decisions
None required. Recommendation on m2: do the touch/rest cue, since the feature is otherwise invisible.
