# UX review: @bug idea-945/985, Normal-mode overlap fixes

Date: 2026-11-25 · Build: `unit-bug-945-ui-overlap` @ `99707036` · Lane: @bug (lane-safe file name per idea-984, so no global R-number).

**Verdict: PASS 0/0/4.** All four briefed overlaps are fixed in dark and light, with no regression at 1920×1080 or 390×844. The four minor findings below can be queued.

## Setup and baselines

- **Builds:** `npx vite build` of three trees, each served by a static harness (`/api` and `/ws` → 404) with `?demo`. Headless Chromium @1x. No page errors in any run.
  - **head** = `99707036`
  - **pre** = `822f3fb5`, the commit's own parent
  - **base** = `ea027586`, as briefed
- **Why there are two baselines.** `ea027586` doesn't have the Crunch pill, because the branch picked that up from master (`git merge-base --is-ancestor 63163ba3 ea027586` → false). Against `ea027586`, the topbar looks like it gained a pill. That is the master merge, not this fix. So all before/after claims about the CSS commit below use **pre**. **base** is used only for the phone tabs, which are identical in pre and base.
- **Sizes:** 1280×720, 1920×1080 and 390×844, each in dark and light, as briefed. The 3200×1800 pass was skipped because the brief limited sizes.
- **Sequences:** home → open the Needs-you "Audit" item → open Context, Workers tab → expand projects → open the "Art Direction" lead. The phone run taps every tab.
- **Stress probes** (DOM text injected after render, measurement only):
  - long ancestor crumbs
  - a 69-character current crumb
  - 4 phone tabs with long names
- **Evidence:** `docs/ux-review-bug-945/` holds the PNGs and the raw measurement logs (`matrix.log`, `pre.log`, `stress.log`, `phone.log`).

## Status vs baseline (pre `822f3fb5` → head `99707036`)

| Item | Before | Now | Evidence |
|---|---|---|---|
| Context → Workers rows at 1280×720 | ✗ Two-line rows squashed to 32px. Meta lines overrun the next row ("pick option A or B" under "Implement - legacy hook", the EOF line under "Implement - Cursor"). | **Fixed.** Rows are 32/54px. 0 overlaps found by the bounding-box check. The list scrolls (`.boring-ctx-body` overflow:auto, 368/436px). | `pre-1280x720-dark-3-ctx-workers.png` vs `head-1280x720-{dark,light}-3-ctx-workers.png`; `pre.log` `ov:[2 hits]` vs `matrix.log` `ov:[]` |
| Breadcrumb with long ancestors at 1280 + ctx | ✗ "Main Game Project Remast… / Art Direction… / Review…" are drawn on top of each other, so nothing is readable | **Fixed.** Ancestors collapse to "M…" and "A…" (43/37px), and the current crumb stays readable. | `pre-vs-head-1280-{dark,light}-longcrumb.png` |
| Topbar actions at 1280 (Search, Shortcuts, Split, Details, Crunch) | Visible, no overflow | Visible and 4px narrower each (Crunch is 76px). `scrollWidth − clientWidth = 0` in every run. | `stress.log` `acts` |
| Lane-tree labels at 1280 ("Art Direction", "Runner Pilot") | ✗ Ellipsized (75/77, 71/73 px) | **Fixed.** Both fit. | `pre.log` vs `matrix.log` `treeTrunc` |
| Phone tabs at 390 | Equal 130/130/130 | Sized to content: 158/123/110. Spacing between labels is even, no ellipsis. | `base-vs-head-390-{dark,light}-tabs.png` |
| Phone tabs, 4 long names (stress) | 98 ×4 | 102/96/98/94, no overflow (bar 390/390) | `pre-vs-head-390-tabs4-stress.png` |
| 1920×1080, dark and light | — | Unchanged apart from 4px narrower pills. No new truncation. | `head-1920x1080-*.png`, `matrix.log` |

## Judgements asked for in the brief

**Chrome readability: OK.**
- The separators keep 2px padding, and the crumb buttons keep 4px, so "VibeSquad › Desk › Worker" still reads as three targets. Pre had 6px and 4px.
- Collapsed ancestors ("M…") are only placeholders. See m2.

**Click targets after the padding cuts: OK.**
- Only horizontal padding was cut. Every topbar pill and crumb button is still 28px tall.
- The narrowest targets are the "Site" crumb at 40×28 and a collapsed crumb at 37×28. Both are above the 24×24 minimum.
- The Crunch pill is 76×28, down from 80.

**Phone tabs: balanced.**
- Because the free space is shared equally, the gaps between labels are equal, even though the tab widths and the active underline differ (158 vs 110).
- This looks fine in both themes. It also scales to 4 long tabs without ellipsis.

**720 timeline compact-scroll: minor, not major.** See m4. In my demo run, at 1280×720 with Context open:

| Part of the column | Height |
|---|---|
| Permission card | 176px (y 104–280) |
| Transcript | 175px (y 321–496) |
| Composer | 199px (y 509–708) |

With Context closed, the transcript gets 217px.
- **Why minor:** for job 3 ("respond when something needs me"), the card is the content. It names the tool and the command ("Bash: rg --stats") and has Allow / Allow for session / Deny…. The transcript still shows the latest message and scrolls.
- **This unit didn't cause it:** pre and head are byte-identical here.
- **It's a stress size:** at 1920×1080 the transcript is 577px, and the owner's 4K@120% is larger again.
- **What would make it major:** if the card hid what's being approved. It doesn't.
- **The bigger cost is the composer.** It is taller than the transcript, because its controls wrap onto 3 rows in the 530px column.

## Findings

### Critical

None.

### Major

None.

### Minor

**m1. A long current crumb overlaps the ancestors and is clipped with no ellipsis.**
- **Job hurt:** 2 (monitor: which agent am I looking at).
- **Evidence:** a 69-character agent name at 1280 with Context open is drawn over "M…" and cut off at the Code pill, with no ellipsis (`head-1280x720-dark-8-longcur.png`). Pre was worse: the name ran under the Search pill (`cur.right` 1007 > Search x 861).
- **Cause:**
  - `src/boring.css:1568` gives the last segment `flex: 0 0 auto`, so it can never shrink.
  - `.boring-crumb-cur` has no `min-width:0`, `overflow`, or `text-overflow` (`src/boring.css:937`, `:1574`).
- **Fix:** make the last segment `flex: 0 1 auto; min-width: 12ch;`, give `.boring-crumb-cur` the same ellipsis trio as `.boring-crumb-btn`, and add `title={c.label}`.
- **Files:** `src/boring.css`, `src/BoringAde.tsx:1047`.
- **Effort:** XS.
- **Real names that trigger it:** only very long ones (more than about 45 characters at 1280 with Context open).

**m2. Collapsed ancestor crumbs have no tooltip.**
- **Job hurt:** 2.
- **Evidence:** "M…" and "A…" give no hint of their full name on hover (`pre-vs-head-1280-dark-longcrumb.png`).
- **Cause:** `src/BoringAde.tsx:1049` renders `<button className="boring-crumb-btn">{c.label}</button>` with no `title`. The accessible name is fine; mouse users get nothing.
- **Fix:** `title={c.label}` on both the crumb button (1049) and the current crumb span (1047).
- **Effort:** XS.

**m3. "Main Game" is still ellipsized in the lane tree when the row has a needs-you badge.**
- **Job hurt:** 2.
- **Evidence:** at 1280, home, the row shows "Main Ga…" next to the ① badge. The label is 64 of 69px, up from 50/69 in pre (`head-1280x720-dark-9-tree-maingame.png`, `matrix.log` `treeTrunc`).
- **Mitigation already present:** the label has `title="Main Game"`.
- **Cause:** the badge and the age column eat the space that `src/boring.css:1577-1578` freed up.
- **Fix:** hide the "3m ago" age on rows that show a badge, or let the age shrink first.
- **Effort:** S.
- **Queue to:** the tree owner.

**m4. At 720px height, the permission card and composer leave about 175px of transcript.** This is pre-existing and not caused by this unit.
- **Job hurt:** 3 (respond with context).
- **Evidence:** see the table in the Judgements section (`head-1280x720-dark-2-needs-audit.png`, `head-1280x720-*-3-ctx-workers.png`).
- **Cause:**
  - `.perm-card` (`src/boring.css:828-831`) puts the buttons on their own row, separated by a band of empty space, and always shows the "Tell the agent what to do instead" input. That accounts for about 40px.
  - The composer controls wrap to 3 rows in narrow columns.
- **Fix:** add a compact variant at `max-height: 800px`:
  - the buttons go on the title row;
  - the reason input appears only after "Deny…";
  - the composer selects collapse into one row or a "⚙" popover.
- **Gain:** roughly 60–100px back.
- **Effort:** S–M.
- **Queue to:** the timeline/composer owner, not @bug.

### Notes (no card)

- **Code hygiene, no UX impact.** The fix adds a second rule for selectors that already exist, instead of editing them in place. `.boring-breadcrumb`, `.boring-crumb-seg`, `.boring-crumb-sep`, `.boring-crumb-btn` and `.boring-topbar-lead` are redefined at `src/boring.css:1566-1575`, overriding `:933-937` and `:1542`. That leaves dead declarations (for example the `gap: 2px` and `padding: 0 4px` at 933-934). Fold them in on the next touch.
- **Needs-you row (pre-existing).** At 1280, the "Lead 75" row shows "Main Ga… · Main Game Project", so the lane name is cut and the project isn't. Only the label is affected; nothing that explains why the item needs you is truncated.

## Invariants (1280 and 1920, dark and light; `invariants.log`)

- **Counts agree:** Needs you shows 5 in the header and has 5 rows.
- **One selected row:** exactly one row is selected in each state.
- **Breadcrumb matches:** the breadcrumb, the selected row and the open agent agree. VibeSquad › Desk › Worker = Audit, and VibeSquad › Art Direction › Lead = the Art Direction lead.
- **Agent listings:** no agent is listed more than twice.
- **Nothing that explains why an item needs you is truncated.**

## Owner decisions

None needed for this unit.

For m4 (720 compact mode for the permission card and composer), my recommendation is to queue it as a normal-priority polish card and not to block on it.
