# UX Review R54 — @bor B20b (Leave & Return overlays) + B20c (Optional Home), round 1

Reviewer: UX Reviewer (Sonnet 5.5), 2026-12-15. Commit `15fa4aec` (branch `unit-bor-b20bc-leave-return-home`).
Method: built `dist/`, drove `?demo=1` with a fixture registry (VibeSquad+direction, Garden; owner access; leave/return/decisions mocked) via Playwright. Matrix: dark/light × 1280×720 / 1920×1080; Overview, Chat (with B20a direction chip), Leave, Return, Home. Scripts/logs: `~/.cache/vs-test-tmp/bor-b20bc-ux1/` (`run.mjs`, `side.mjs`, `log.txt`). Shots: `artifacts/ux-review-bor-b20bc/r1/`. Zero pageerrors in every run.

## Status

| Check | Result | Evidence |
|---|---|---|
| Pills left of CrunchToggle (Overview + Chat + direction chip) | PASS | Order search, shortcuts, [split, details], Leave, While you were away, Crunch. No overlap, no clip, no overflow, H=48 (Chat 1920: 53). 1280: Leave 986–1027, Away 1030–1155, Crunch 1158–1272 (all y10 h28). |
| Truncation | PASS | No `scrollWidth>clientWidth` on any action or lead item in any of the 4 combos. |
| Contrast ≥4.5 (topbar pills) | PASS | 9.36 dark / 7.94 light (pixel-sampled from shots). |
| Leave: opens dialog, Esc, backdrop, inside click | PASS | Native modal `<dialog>` (1120px wide, centred, no scroll). Esc and backdrop both return focus to the trigger; heading click stays open; Close autofocused. Panel contrast 16.06 / 17.14. |
| Return: opens dialog, Esc, backdrop, inside click | PASS | `role=dialog aria-modal=true`, panel 80–1200 × 38–682 at 1280×720 (fits), 400–1520 × 209–871 at 1920. Sticky Close, focus restored. |
| Return action navigates cleanly | PASS | "Garden" closes overlay and lands on `?team=garden` Overview with the topbar intact (no direction chip, correct). "Decide · 1" opens Decisions (not screenshotted). |
| Home | PASS | Default landing still `?view=decisions` with no Home view. Sidebar Home → `?view=home`, Decide / Try / Watch render, no clipping, no errors. Project row → project view with Overlord / RiffBot / Bugs still present; Trinity RiffBot click leaves Home. |

## Findings

**Critical: none. Major: none.**

### Minor

**m1 — Sidebar is squeezed at 1280×720 once Home + Before-you-leave are added.** With the demo's 4 Needs-you items the Projects tree is ~120px tall (y 610–730) and the footer (Before you leave / Usage / Settings) sits at y 738–855, below the fold; the whole sidebar scrolls (scrollHeight 940 vs 720), so nothing is unreachable, but Trinity and Settings need scrolling in a nested scroller. Job hurt: jump to a project/Trinity room at laptop size. Evidence: `dark-1280-sidebar-overview.png`, `dark-1280-topbar-chat.png`. Fix: cap Needs-you height or collapse "Before you leave" into the footer cluster; consider giving the tree min-height. Files: `src/boring.css` (sidebar layout), `src/BoringAde.tsx:1438,1481`. Effort: S.

**m2 — 1280-wide topbar is legible but cramped.** The `@container boring-main (max-width:1140px)` block (boring.css B20b) turns Search/Shortcuts/Split/Details into tiny glyphs (search button 15px wide, "?" 24px, split/details ~20px, below the 24px target size), drops text to caption size, and Leave / While you were away / Crunch render as borderless text, so they read as labels rather than buttons. No collision, but discoverability and hit area are weak. Fix: keep a min 24px width on icon buttons and a subtle pill background on the three right-hand text buttons. Files: `src/boring.css` B20b block. Effort: XS.

**m3 — Two names for the same two surfaces.** Sidebar "Return" (full page) and topbar "While you were away" (overlay) show the same content; sidebar "Before you leave" and topbar "Leave" open the same sheet. Owner decision below.

### Observations (no action required)
- Tab from the last control in either dialog lands on a non-dialog element before wrapping (Return: Mark as seen → … → Close → outside → back). Native modal dialogs usually keep focus inside; I did not confirm what that element is and nothing in the background is focus-visible, so not rated.
- After a Return action, focus lands back on the "While you were away" trigger rather than on the destination. Acceptable.
- Home "Running" chip contrast is 4.55 light (9.2 dark), just above the line. Watch card is taller than Decide/Try; at 1920×1080 about 70% of Home is empty. No empty-state copy when Decide/Try have nothing was not tested.

## Owner decisions

1. Keep both "Return" (sidebar page) and "While you were away" (topbar overlay), or retire the sidebar one? Recommendation: keep the overlay as the quick peek, rename the sidebar entry "Return" → "Since you left" or fold it into Home. Likewise align "Leave" and "Before you leave" to one label ("Before you leave" in both; the topbar can use an icon at 1280).

VERDICT: PASS 0/0/3 15fa4aec
