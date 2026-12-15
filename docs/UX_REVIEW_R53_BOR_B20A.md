# UX Review R53 · @bor B20a — Direction indicator (Normal mode)

Reviewer: UX Reviewer (Sonnet 5.5). Tip `22e04bc8`, range `2122d48f..22e04bc8`. 2026-12-15.
Method: built `dist/`, drove it with `?demo=1` and a **fixture Squad registry** (not the live teams file) via Playwright. Fixtures: all four signals on (Held, Push, Polish stopped, Frozen 0.4.1), long release name (`Frozen 2026.12.15-release-candidate-3` + Park), maintain/unset (no badges), and Hold-only. Viewports 1280×720 and 1920×1080, dark and light, `localAccess` owner and read-only. Scripts and raw logs: `~/.cache/vs-test-tmp/bor-b20a-ux/`. Shots: `artifacts/ux-review-bor-b20a/`.
Previous round for this lane: none for B20a (nearest: R43_BOR_1062).

## Status table (checks asked for)

| Check | Result |
|---|---|
| Badge contrast ≥ 4.5:1 | PASS. Measured 14.92 (dark), 14.79 (light), every badge, both widths. |
| Badge wording | PARTIAL. See M2, m1. |
| Header fit, overlap, clipping — Overview | PASS at 1920 (48px, one row). 1280: wraps to 83px, no clip. |
| Header fit — lane chat | **FAIL at 1280** (M1). 1920: 83px vs 48px baseline, acceptable but wasteful (m2). |
| Menu open/close | PASS. Enter opens, `aria-expanded` toggles, Escape closes and returns focus to trigger, outside click closes, Tab walks Push→…→Release hold in DOM order, focus ring 2px accent. Popover stays in viewport at 1280×720 (x 920–1240, y 154–582). |
| Group omitted when nothing active | PASS (`efi`, unset project: no group, topbar 48px). |
| Clicking a badge from chat opens Overview | PASS (spans in Overview, buttons in chat). |
| Owner-only edit state on non-owner device | PASS with a caveat (m3). |
| Consistency with Normal chrome | PASS (same pill radius/tokens), except M1/m1. |
| Invariant: breadcrumb = selected row | **FAIL in chat at 1280 when any badge is on** (M1). |

## Findings

### Major

**M1 — Any active badge breaks the lane-chat header at 1280×720.** Job hurt: 2 monitor / 5 intervene; the header is where the owner knows which lane they are in.
Evidence (`base-*` runs, dark, vibesquad lane chat):

| Direction | 1280 header | 1440 header |
|---|---|---|
| none | 53px, `VibeSquad › UI… › Lead` | 53px |
| Held only | **119px** | 83px |
| all four | **187px** (26% of a 720px window) | 119px |

Shots: `base-none-1280-chat.png` (good) vs `base-held-1280-chat.png` and `owner-dark-1280-chat.png` (bad). With a badge on, the breadcrumb loses the lane (`VibeSquad » Lead`) and the "UI…" crumb paints **on top of** "Lead" (visible glyph smear at x≈430,y≈21). The Brainstorm|Lead switcher floats beside it and the badges stack one per line under the tab chips. The owner loses the lane identity and ~130px of chat on the common laptop size.
The worker's e2e passes because `checkHeader` only tests the listed selectors for box overlap, and the crumbs are children of one element, so the overlap is inside `.boring-breadcrumb`.
Cause: `src/boring.css:2623` lets `.boring-topbar-lead` wrap and `:2624` forces `.boring-topbar-switcher { min-width: max-content }` (306px), which starves `.boring-topbar-lead` to 181px (measured), so `.boring-topbar-title` (`flex:0 1 auto`, `overflow:hidden`, line 159/1669) is squeezed while its crumbs overflow.
Fix: don't let badges consume the title row. Put the badge group on its own slim strip under the topbar (or inside the `⋯ Details` area at ≤1400px), or collapse to a single `Direction · 3` chip that opens Overview; keep `min-width:0` on the switcher so the crumb keeps its lane. Add a test that asserts the crumb text equals the selected row and that header height ≤ baseline + 36px at 1280.
Files: `src/boring.css:2623-2626`, `src/BoringAde.tsx:72-80` (mount in `.boring-topbar-lead`, ~:1407). Effort: S.

**M2 — Project-level badges sit inside a lane's header with no scope label, so "Held"/"Push" read as lane or git state.** Job hurt: 3 respond / 5 intervene. In chat the row reads `VibeSquad › UI Bois › Lead` then `Polish stopped · Frozen 0.4.1 · Held · Push`. Nothing says these apply to the whole project (`owner-light-1920-chat.png`). "Held" in a lane chat plausibly means "this lane is held". "Push" and "Park" alone read as git push / parking a lane, not Priority.
Fix: lead the group with a muted label, `VibeSquad direction:`, or word the badges as `Priority: Push`, `Parked`, `Held by owner`. `Held` should also say since when (the popover has `hold.at`, `hold.by` but never shows them). Owner decision O1.
Files: `src/BoringAde.tsx:19-24` (labels), `:72`. Effort: XS.

### Minor

**m1 — Overview badges and chat badges look identical but only the chat ones are clickable.** Spans in Overview, buttons in chat (`BoringAde.tsx:74-77`); only a pointer cursor and hover tint differ and the `title` tooltip is the only hint. Fix: add a trailing `›` or underline on hover for the button form. XS.

**m2 — Even at 1920 the badges force a second header row in chat (48→83px)** (`owner-light-1920-chat.png`), though there is space right of the switcher. Folds into the M1 fix. XS.

**m3 — Non-owner popover is correct but weak.** Message "Only the owner can change direction." is on top, all controls disabled (good), but disabled uses `opacity:.6` (`boringDirection.css:25`), so the current Priority/Autonomy selection, the one thing a non-owner wants from the popover, drops to ~2.7:1 light / ~3:1 dark (white on 60% purple, `read-only-light-1920-menu-open.png`). The trigger itself looks identical to the owner's, so the lock is only discovered after opening. Also, disabled Tab stops: Tab from the trigger in read-only goes past the popover and closes it (focusin-outside), so a keyboard user hears nothing. Fix: for read-only render selected values as plain text/read-only chips at full contrast, add a lock glyph to the trigger, and give the message `role="status"`. `src/boringDirection.css:25`, `src/BoringDirectionMenu.tsx:100-104`. XS.

**m4 — Popover has no semantics.** No `role="dialog"`/`aria-label`, no `aria-haspopup`/`aria-controls` on the trigger (`BoringDirectionMenu.tsx:98-101`; measured `role: null`). Escape and focus return work, which is the important part. XS.

**m5 — Autonomy is settable but never visible after the popover closes.** Fine per spec (only Held/Push/Park/Polish/Frozen), but a project set to `Leave` or `Health` shows no cue. Owner decision O2.

## Owner decisions

- **O1 — Badge wording.** Recommend scope label + plain words: `VibeSquad direction: Held · Priority push · Polish stopped · Frozen 0.4.1`. Alt: keep short words but add tooltips. Not chosen for the owner.
- **O2 — Show Autonomy when not the default?** Recommend yes, only when set to Health or Leave (they change agent behaviour); keep Explore/Build silent.

## Verdict

M1 is open: the new badges break the breadcrumb and triple the header height in lane chat at 1280×720, and M2 is a clarity defect on the owner's primary jobs. Contrast, Overview fit, and menu keyboard/focus/Escape behavior are good.

VERDICT: FAIL 0/2/5

---

# r2 — fix round 1 (`eac560aa`)

Reviewer: UX Reviewer (Sonnet 5.5), 2026-12-15. Same method as above (built `dist/`, `?demo=1`, fixture Squad registry). Matrix: dark/light × 1280×720/1920×1080 × owner/read-only, plus mixed fixtures (Held only, Park only, Frozen only, Autonomy Leave, Autonomy Health, Build+Maintain = none). Scripts/logs: `~/.cache/vs-test-tmp/bor-b20a-ux2/` (`run.mjs`, `mixed.mjs`, `shots/log.txt`). Shots: `artifacts/ux-review-bor-b20a/r2/`.

## R53 finding status

| R53 | Result | Evidence |
|---|---|---|
| M1 header breaks in lane chat at 1280 | **CLOSED** | Header 53px (= no-direction baseline) with all four signals, long release name, read-only, dark and light, 1280 and 1920. Crumb keeps the lane (`Vib… › UI Bois › Lead`), no overlap or off-right overflow. Overview header 48px everywhere. `owner-dark-1280-chat.png`. |
| M2 no scope / ambiguous words | **PARTLY CLOSED → new M1 below** | Scope label (`VibeSquad direction:`), `Priority push/park`, and hold author+time in the tooltip (`by owner since Dec 14, 2026, 9:00 PM ET`) all present. But the wording now often cannot be seen (see M1). |
| m1 chat vs Overview affordance | CLOSED | Chat: pill with `›`, click opens Overview (verified). Overview: plain text with divider next to the tabs. |
| m2 second header row at 1920 | CLOSED | 53px single row. |
| m3 read-only popover | MOSTLY CLOSED | Trigger reads `Direction · Owner only`; selected Priority/Autonomy are full-contrast plain chips (`read-only-light-1280-menu-open.png`); dialog is a tab stop (verified: Tab from trigger lands on `role=dialog`; Esc closes and returns focus to trigger). Leftover: n1. |
| m4 dialog ARIA | CLOSED | `role="dialog"`, `aria-label="Project direction"`, `aria-haspopup="dialog"`, `aria-expanded` toggles, `aria-controls` when open, `role="status"` on the owner-only message. |
| m5/O2 autonomy | CLOSED | `Leave`/`Health` show `Autonomy: Leave/Health`; `Build`/`Explore` silent (fixture "Build+Maintain" renders no chip, header 48px). |
| Contrast ≥ 4.5:1 | PASS | Chat chip 14.92 dark / 14.79 light (opaque bg 29,29,38 / 240,238,234). Overview text is the standard topbar text colour on the translucent topbar (my script's 18.7 / 1.2 there is an artefact of the `color()` bg value, visually fine). Owner menu and focus ring 2px accent unchanged. |
| Menu keyboard / viewport | PASS | Popover stays in viewport at 1280×720 (y 119–547 owner, 138–586 read-only). |

## New findings

### Major

**M1 (r2) — The reason text is truncated at every size tested, and at 1280 in chat it is replaced by a bare count.** Job hurt: 3 respond / 5 intervene (the owner must see *Held* and *Park* without hovering). Violates the invariant "nothing that explains WHY is truncated".
Evidence:
- Lane chat 1280: chip reads `Direction · 4 ›` — and `Direction · 1 ›` when only **Held**, only **Park**, only **Frozen** or only **Leave** is set (`mixed-light-park-chat.png`, `mixed-dark-frozen-chat.png`). One short word would fit; the count tells the owner nothing, not even that an agent is on hold. The only way to learn it is a hover tooltip (no touch) or a click-through to Overview.
- Overview 1280: `VibeSquad direction: H…` for a **single** Held signal (`mixed-dark-held-overview.png`); `Long Release direction: Held · Priority p…` (`owner-light-1280-overview-longp.png`) — the priority is cut mid-word, Polish/Frozen invisible; the project name in the breadcrumb is also clipped (`Long Rele.`).
- Lane chat 1920: `VibeSquad direction: Held · Priori…›` (`owner-light-1920-chat.png`); Polish stopped and Frozen are never visible in chat.
Cause: `src/BoringAde.tsx:76-87` renders one long string (`${project} direction: …`) whose scope prefix, already shown in the breadcrumb, eats the width; `src/boring.css:1636-1637` swaps it for `Direction · n` at the narrow breakpoint; `:2656-2660` ellipsis-truncates the rest.
Fix (S): put the highest-severity word first and never hide it — drop the `<project> direction:` prefix from the visible text (keep it in `aria-label`/tooltip; the breadcrumb already names the Squad), and make the narrow form `Held +3` / `Park` (first item + count) instead of `Direction · n`. Alternatively show one small dot/pill per signal with a one-letter-plus-icon form. Add an assertion that with Hold set the word `Held` is visible at 1280 in chat and Overview.
Files: `src/BoringAde.tsx:59-94`, `src/boring.css:1632-1639, 2656-2665`.

### Minor

**n1 — Read-only dialog: disabled Release hold / Stop polish / Unfreeze at 0.6 opacity** (`read-only-dark-1280-menu-open.png`). Disabled controls are exempt from WCAG, but `Release hold` still reads as an offered action and the state it carries (hold is on) is faint. Show state as text (`Held by owner since …`) instead of a disabled button for read-only. `src/BoringDirectionMenu.tsx` hold button, `src/boringDirection.css:25`. XS.

**n2 — Breadcrumb project name clips at 1280 when the chip is present** (`Vib…` in chat, `Long Rele.` in Overview). The lane is kept (good, M1 closed) but the project is now the sacrificed crumb; the same width fix as M1 (drop the redundant prefix) gives it back. XS.

**n3 — Tab from the read-only dialog leaves it and closes it** (focusin-outside), no focus trap and no announcement; acceptable for a status popover, noted only. XS.

## Owner decisions

- **O3 — Narrow-width chip form.** Recommend `Held +3` (first/most severe item + count). Alt: `Direction · n` as now, accepting that hold is hover-only on laptops.

## Verdict (r2)

R53 M1 (header break, breadcrumb) is closed and the contrast, ARIA, read-only, autonomy and affordance fixes verify. The compact chip overshot: the reason is truncated or reduced to a count at both widths, so the clarity goal of M2 is not met on the common 1280 laptop size.

VERDICT: FAIL 0/1/3
