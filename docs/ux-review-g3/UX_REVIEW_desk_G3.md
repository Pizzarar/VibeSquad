# UX Review: @desk G3 (PLAN_DESK_DD_FRICTION): bundled send, "Note to all", "asked by N lanes"

- **Branch / tip:** `desk-dd-g3` @ `cd34e4b2`
- **Spec:** `docs/PLAN_DESK_DD_FRICTION.md` Decided (c) and (d), the G3 block row, and the G3 done-checks
- **Gate:** Normal-mode UI (`docs/UX_REVIEW_PROCESS.md`). PASS needs 0 critical and 0 major.
- **Verdict: PASS 0/0/8.** 6 minors are new in G3 and 2 are pre-existing. Chrome stays readable in every state, theme and width I drove.

## Method
- **Stack:** the real `vibesquad-api` + `decisions` + `decision-assistant` stack, the built `dist/` from this tip, and a stubbed grouping model. The drive script is `docs/ux-review-g3/drive/ux.mjs` (`node docs/ux-review-g3/drive/ux.mjs <dark-1920|light-1920|dark-3200|light-3200|keyboard|focus|dismiss|narrow|wrap>`).
- **Fixture:**
  - one 9-lane card: reviewer caps across 8 VibeSquad lanes plus one Main Game Project lane (a shared topic, so the group crosses Squads);
  - one 2-lane card: a merge gate in @desk and @bug;
  - one single-lane yes/no card, one answer card, and one Main Game Project card.
- **Viewports:**
  - 1920x1080 at DPR 1;
  - 3200x1800 at DPR 1.2 (the owner's 4K at 120%);
  - dark and light themes;
  - narrow widths 1024, 1280, 1366, 1536, 1600, 1899 and 1900 (the wide-rail breakpoint is `(min-width: 1900px)`).
- **States driven:**
  - nothing staged;
  - a note with no answers;
  - answers staged with an empty note, a spaces-only note, and a 330-character note;
  - the 5 s undo countdown, then Undo;
  - Send now with the server slowed to 1.5 s per prompt, so the E3 sending state is visible;
  - after send, including Details;
  - a dismiss-only batch with a note;
  - Tab order from the answer fields to the note to Send;
  - focus rings;
  - typing shortcut letters into the note.
- **Delivery check:** all 4 full runs made 11 prompts: the 9 cap askers, then @desk (3 answers bundled) and @bug. Each prompt contained `Note for all:` exactly once. There were 0 page errors.
- **Worker screenshots:** the worker's own screenshots (`dark-1920-staged-note.png` and the other 5) stay as committed. I took my own screenshots independently: every `ux-*` file in this folder.

## Status vs the previous round (E3 UX PASS 0/0/2 `rn-85f62a5d23f1`)
| E3 / G3 item | Status at `cd34e4b2` | Evidence |
|---|---|---|
| E3 left-bar sending message (`boring-decision-sending-msg`) | **Holds.** "Sending answers…" reads clearly at the left with the disabled note box present, in both themes and at every width. | `ux-dark-1920-10-bar-sending.png`, `ux-light-1920-10-bar-sending.png`, `ux-dark-3200-10-bar-sending.png` |
| E3 stable-width Send button | **Regressed (minor, m1).** "+ note" widens the button from 158 px to 168–174 px, so the bar jumps by 10–16 px when you type a note and again when sending starts. | Drive log: Send width goes 158 → 174 → 158 |
| G3 "asked by N lanes" chip, lane list in `title=` | **Works.** "asked by 9 lanes" / "asked by 2 lanes". Single-lane cards have no chip. | `ux-dark-1920-02-card-cap.png`, `ux-light-1920-02-card-merge.png`, `ux-dark-3200-02-card-cap.png` |
| G3 "Note to all…" box beside Send | **Works.** Same height and top as Send, no bar overflow at any width. A spaces-only note counts as empty. | `ux-dark-3200-06-bar-spaces-note.png` |
| G3 "Send N answers + note" | **Works** when at least one real answer is staged. It is wrong for note-only and dismiss-only batches (m2). | `ux-dark-1920-07-bar-long-note.png`, `ux-dark-1920-13-dismiss-only-note.png` |
| After send | **Works.** "Sent 4 answers + note.", the note clears, and a failed send keeps the note (worker e2e). The note is not shown in Details (m3). | `ux-dark-1920-11-bar-after-send.png`, `ux-dark-1920-12-after-send-full.png` |

## Invariants
- **Counts agree:**
  - the header reads "5 open"; the sidebar `Decisions · 5`;
  - "4 ready to send" matches "Send 4 answers", the undo text, and "Sent 4 answers + note.";
  - "Use all leans (N)" plus the staged count adds up to the lean total.
- **Nothing that explains WHY is truncated:** the chip label is never cut, and the lane list is in `title=`. The long note is clipped, but it is the owner's own input, not chrome (m3).
- **Shortcuts don't leak:** typing `j k ? / y n 1 2` into the note stays in the note. The URL does not change and focus does not move.

## Findings
No critical or major findings.

### m1 · Minor (new): "+ note" breaks E3's stable-width Send button, so the bar jumps
- **Job hurt:** 3 (respond). The controls move under the cursor at the moment of sending, which is what E3 fixed.
- **Evidence:**
  - Send width is 158 px for "Send 4 answers", 174 px for "Send 4 answers + note" and 158 px for "Sending…".
  - The note box moves from x 1377 to 1361 and back to 1377 (1920 dark drive log). At 1280 it moves 817 → 827.
  - Screenshots: `ux-dark-1920-07-bar-long-note.png` against `ux-dark-1920-10-bar-sending.png`.
- **Cause:** `src/boring.css:2272` sets `min-width: 158px`, which was sized for the pre-G3 labels. The label comes from `formatSendButtonLabel`, `src/BoringDecisionDesk.tsx:238-241`.
- **Fix:** size the minimum for the longest common label, "Send 25 answers + note" (about 190 px), or use `min-width: 23ch` with tabular numbers.
- **Files:** `src/boring.css`.
- **Effort:** XS.

### m2 · Minor (new): the label promises "+ note" when the note can't go anywhere
- **Job hurt:** 3. The owner reads the label as "my note will be delivered".
- **Evidence:**
  - **Note only, nothing staged:** "Send 0 answers + note" (disabled). See `ux-dark-1920-04-bar-note-no-answers.png`.
  - **Dismiss-only batch:** "Send 1 answer + note" before sending (`ux-dark-1920-13-dismiss-only-note.png`). After sending it shows "Sent 1 answer." with the note still in the box and Send reading "Send 0 answers + note" (`ux-dark-1920-14-dismiss-only-after.png`). The code is right not to deliver the note, but the label said it would.
- **Cause:** `formatSendButtonLabel` (`src/BoringDecisionDesk.tsx:238-241`) adds "+ note" whenever the note is not empty. It does not check for at least one non-dismiss answer.
- **Fix:**
  - Add "+ note" only when the batch contains at least one delivered-kind answer.
  - With a note but no answers, show the hint "Note goes out with your next answers" in the bar status.
- **Files:** `src/BoringDecisionDesk.tsx`.
- **Effort:** S.

### m3 · Minor (new): a long note can't be reviewed before or after sending
- **Job hurt:** 3 and 5. One note reaches every recipient (11 prompts in this fixture), so a typo goes to every lane.
- **Evidence:**
  - **Before sending:** the box is a single-line `<input>` 200–320 px wide. A 330-character note shows only its tail: `scrollWidth` 1895 against `clientWidth` 296. See `ux-dark-1920-07-bar-long-note.png` and `ux-light-1920-07-bar-long-note.png`.
  - **At 1024 and 1280:** even a 35-character note is clipped (`scrollWidth` 218 against `clientWidth` 176 and 206). See `ux-narrow-dark-1024-bar.png`.
  - **During the 5 s undo:** the note box is hidden (`ux-dark-1920-09-bar-pending.png`).
  - **After sending:** the note is cleared, and Details lists the answers but not the note (`ux-light-1920-12b-bar-details.png`; Details text in the drive log).
- **Cause:**
  - the `<input type="text" maxLength={2000}>` at `src/BoringDecisionDesk.tsx:1678-1688`;
  - the width `clamp(200px, 18vw, 320px)` at `src/boring.css:2516`;
  - the Details list at `src/BoringDecisionDesk.tsx:1631-1644`, which has no note row.
- **Fix:**
  - make it an auto-grow `<textarea>` of 1–4 rows, or grow it on focus;
  - put the note text in `title=` on the undo message;
  - add a "Note for all: …" row to Details.
- **Files:** `src/BoringDecisionDesk.tsx`, `src/boring.css`.
- **Effort:** S.

### m4 · Minor (new): two chips say the same number
- **Job hurt:** 2 and 3. Header noise: two near-identical mono chips sit side by side.
- **Evidence:** "asked by 9 lanes ×9 grouped" and "asked by 2 lanes ×2 grouped". See `ux-dark-1920-02-card-cap.png`, `ux-light-1920-02-card-merge.png` and `ux-dark-3200-02-card-cap.png`.
- **Cause:** the D3 `×N grouped` chip and the new G3 chip render independently, at `src/BoringDecisionDesk.tsx:1332-1341`.
- **Fix:** when the G3 chip shows, merge the two into one chip, "asked by N lanes". Add "· M asks" only when M ≠ N. Keep "×M grouped" for single-lane groups.
- **Files:** `src/BoringDecisionDesk.tsx`.
- **Effort:** XS.

### m5 · Minor (new): the chip tooltip uses internal Squad ids, not project names
- **Job hurt:** 2. "efi" is not a name the owner uses for Main Game Project.
- **Evidence:** the cross-Squad tooltip reads "vibesquad › @import, … efi › @combat" (drive log, `chip cap`). The card header itself says "Main Game Project".
- **Cause:** `formatAskedByChip` (`src/BoringDecisionDesk.tsx:211-234`) prints `askedBy[].squad`, and G1's `askedBy` carries only `{squad, lane}` (`server/decision-assistant.mjs:422-423`).
- **Fix:** carry `squadName` in `askedBy`, or map ids to names from the teams list on the client. Show "Main Game Project › @combat".
- **Files:** `server/decision-assistant.mjs`, `src/BoringDecisionDesk.tsx`.
- **Effort:** S.

### m6 · Minor (new): at 1280 px or narrower, the bar switches between 2 rows and 1 row
- **Job hurt:** 3. Send moves under the cursor.
- **Evidence:**
  - **1280, nothing staged:** the 396 px hint, "Use all leans", the note and Send don't fit on one line. The actions wrap to a second, left-aligned row (bar 92 px tall, Send at x 714).
  - **1280, first answer staged:** the shorter hint lets the bar fall back to 1 row (60 px, Send at x 1065). See `ux-wrap-dark-1280-a-nothing.png` against `ux-wrap-dark-1280-b-staged.png`.
  - **1024:** the same flip happens when sending starts. See `ux-narrow-dark-1024-bar.png` against `ux-narrow-dark-1024-sending.png`.
  - **1366 px and wider:** the bar stays on 1 row.
- **Cause:** G3 added `flex-wrap: wrap` to `.boring-decision-bar` and `.boring-decision-bar-actions` (`src/boring.css:2512-2513`).
- **Fix:** keep the bar on one row. Give the status `flex: 1 1 0; min-width: 0` with a 2-line clamp, and let the note box shrink to its 160 px minimum before anything wraps. If it must wrap, give the actions `margin-left: auto` so Send stays on the right.
- **Files:** `src/boring.css`.
- **Effort:** XS.

### m7 · Minor (pre-existing, now on the main keyboard path): the focus ring on Send is invisible
- **Job hurt:** 3, for keyboard use: type the note, press Tab, press Enter.
- **Evidence:**
  - **Dark:** the focused Send has `outline: 2px solid rgb(155,114,232)`, which is the same colour as its fill (`rgb(155,114,232)`), with offset −2 px. Nothing marks it. See `ux-kbd-dark-1920-send-focus-zoom.png` and `ux-kbd-dark-1920-send-focus.png`.
  - **Light:** `#9a7fe0` on `#6d4bc9`, drawn inside the button, is faint.
- **Cause:** the global `:is(button, …):focus-visible { outline: 2px solid var(--violet) !important }` at `src/styles.css:5534-5536` beats the Normal `--focus` rule at `src/boring.css:719`. Dark `--violet` equals `--accent` (#9b72e8).
- **Fix:** add `html[data-vibe="boring"] .boring-decision-send-btn:focus-visible { outline: 2px solid var(--focus) !important; outline-offset: 2px; }`. Better, add it to every accent-filled button.
- **Files:** `src/boring.css`.
- **Effort:** XS.

### m8 · Minor (pre-existing): Tab from the answers reaches the note only after the whole Live Status strip
- **Job hurt:** 3, for keyboard use.
- **Evidence:** from the last answer field, Tab passes the Quests card's 5 controls, then 14 strip stops (one per Squad and per lane; the real install has more), then "Use all leans", then the note, then Send (drive log `TAB from answer field`).
- **Cause:** the footer comes after the strip in the DOM: the strip is at `src/BoringDecisionDesk.tsx:1518` and `<footer class="boring-decision-bar">` at `:1592`. The grid only reorders them visually in `.is-wide`.
- **Fix:** put the footer before the strip in the DOM. `grid-area: bar` keeps it visually at the bottom.
- **Files:** `src/BoringDecisionDesk.tsx`.
- **Effort:** S.

### Nits (not counted)
- **Enter does nothing:** Enter in the note, or in an answer field, does nothing. Enter in the note could start the same 5 s undo send as clicking Send.
- **Disabled note looks live:** while sending, the disabled note keeps the `has-note` accent border, so it looks editable (`ux-dark-1920-10-bar-sending.png`). Use `--border` when `:disabled`.

## Owner decisions
None needed. All findings fit the plan as written.

## Inbox cards (for the @desk lead to file)
- m1 + m6 (bar geometry): XS
- m2 + m3 (note honesty and review): S
- m4 + m5 (chip): S
- m7 + m8 (keyboard path; pre-existing, could go to @bug): XS–S
