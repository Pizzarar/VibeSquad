# VibeSquad UX review: per-lane Crunch (PLAN_LANE_CRUNCH L2)

Date: 2026-11-29 · Build: `unit-ui-lane-crunch-l2` @ `1baecf7f` · Baseline: `docs/UX_REVIEW_R26.md` (Crunch toggle C3, PASS 0/0/3 @ `45a4a533`).

**Setup.** `vite --port 5461` from the unit worktree, `?demo`, Chromium via `scripts/ui-overlap/env.mjs` (`resolvePlaywright` + `findBrowser`). No SKIP: every run launched. Playwright served `/api/teams` and `/__vibesquad/teams` from an in-memory fixture. The fixture is the registry shape with only three squads, renamed VibeSquad / Project A / Project B. Writes (PUT/POST) were captured and applied to that fixture, so nothing reached a real registry. `/__vibesquad/{decisions,log,inbox,…}` and `/api/storybook/**` returned 404. Fixture overrides:
- VibeSquad (Squad off): Desk lane = On, UI Bois = On, Art Direction = Off. Art Direction's Off is the same as the Squad value.
- Project A (Squad on): Sim Core = Off.

Viewports were 3200×1800 @ dpr 1.2 (4K@120%), 1920×1080 and 1280×720, each in dark and light, plus phone 390×844 @ dpr 3 (touch). There were 0 page errors in every run. I made no source edits and no git writes. Shots are in `docs/ux-review-lanecrunch/`. I read the plan only after the first pass.

**Verdict at `1baecf7f`: FAIL 1/2/4** (plus 2 nits).
- **Critical:** the lane ⋯ menu's Crunch choices can't be reached with a mouse.
- **Major:** the topbar override count disagrees with the sidebar marks.
- **Major:** on the Decision Desk (the default landing), the topbar pill says "Crunch all lanes" but doesn't say which squad it controls.

## Status vs R26

| R26 item | Now | Evidence |
|---|---|---|
| m1: Normal pill label doesn't show state | **Fixed** | Reads "Crunch all lanes on" / "Crunch all lanes off", with the "(N lanes override)" suffix when there are overrides. On state keeps the accent fill (`1080d-desk-pill.png`, `1080d-projA.png`). |
| m2: phone path slow, Settings search can't find Crunch | **Fixed** | Phone ⋯ drawer has a 44 px row "Crunch all lanes on · Project A" (`phd-drawer.png`). Settings search "crunch" → "Crunch all lanes (per-Squad auto-pilot) · Team · Open →" (`1080d-settings-search.png`). |
| m3: sb-head pill weight 600 vs 400 | Not re-driven | Out of scope. |
| n1: pill moves when an agent opens | **Fixed** | The pill is now last in the action row: x=1043 at 1280 on both Overview and the agent page; x=2963 at 4K. |

## L2 checks

| Check | Result | Evidence |
|---|---|---|
| Topbar label fits | **Pass** | Width 216–221 px, 28 px tall, no wrap, `scrollWidth == clientWidth`, document overflow 0 at every size and theme. Worst case, 1280×720 agent page: Search@737 · Shortcuts · ◫ Split · ⋯ Details · "Crunch all lanes off (3 lanes override)"@1043–1264. The breadcrumb ends at 543, so 194 px stay free (`720d-agent-topbar.png`, `720l-agent-topbar.png`). |
| Row mark legibility | **Pass** | 10 px text, 45×15 ("Crunch") / 61×15 ("Crunch off"). Contrast: on-mark 10.97:1 dark / 10.89:1 light; off-mark 9.36:1 dark / 7.94:1 light. Opacity 1 everywhere, dimmed by colour only (`1080d-sidebar-marks.png`, `1080l-sidebar-marks.png`, `4kl-sidebar-marks.png`). |
| Row mark squeeze/overlap | **Pass** | No overlap with the label or age, no label truncation, the mark stays inside the row at every size. See n1 for a column-alignment nit. |
| Mark only when effective ≠ Squad | **Pass (as specced)**, but see M1 | UI Bois and Desk lane (On in an Off squad) are marked "Crunch". Sim Core (Off in an On squad) is marked "Crunch off". Art Direction (explicit Off in an Off squad) gets no mark. |
| Lane ⋯ menu wording | **Pass** | "Crunch: On ▸" / "Crunch: Off ▸" / "Crunch: Inherit (Squad off) ▸". Submenu: "Inherit (Squad off) · ✓ On · Off", and the current choice is ticked and disabled (`1080d-menu.png`, `1080d-submenu.png`). "Inherit (Squad on/off)" is the clearest part of the design. See m2. |
| Lane ⋯ menu, keyboard | **Pass** | Enter on ⋯ → ↓ to "Crunch: …" → → opens the submenu → Enter on "Inherit". That made exactly 1 PUT `/api/teams`, removed the `crunch` key, dropped the mark, and updated the topbar suffix. |
| Lane ⋯ menu, mouse | **FAIL** | See C1. |
| Palette | **Pass**, with m3 | "Crunch lane: Sim Core · Off → On" and "Crunch lane: Economy & Balance · Inherit (Squad on) → Off" read well. Enter made 1 write (`1080d-palette-sim.png`). |
| Team Settings | **Pass**, with m4 | The checkbox reads "Crunch all lanes: lanes act on their leans until …" (`1080d-settings-cb.png`). |
| Phone | **Pass** | The drawer row names the squad. Phone lane rows have no marks, which is out of L2 scope. |
| Compact contract | **Mostly pass** | The submenu opens in place with 3 rows. The palette "crunch" query is the exception: see m3. |

## Findings

### Critical

- **C1 · Clicking "Crunch: … ▸" closes the menu, so Inherit/On/Off can't be reached with a mouse.**
  - **Job hurt:** job 5 (intervene). Setting one lane's autonomy is the whole point of L2, and the ⋯ menu is the main desktop path. The menu just vanishes and nothing is written.
  - **Evidence:**
    - 0 of 5 clicks opened the submenu. Real mouse clicks at the item centre, and Enter on the focused item, both closed the menu with 0 writes (`1080d-menu-before-click.png` → `1080d-menu-after-click.png`).
    - An instrumented window `click` listener saw the target as `{connected:false, inMenu:false}`.
    - Only the keyboard → path works.
  - **Cause:** `src/CommandPalette.tsx:243-246`, the submenu branch, calls `setCtx({...s, items: it.submenu})`. The rows are keyed by label (`key={it.label}`, `:237`), so React swaps them synchronously and unmounts the clicked button. The click then bubbles to `onWinClick` (`:184-186`). That handler runs `closest('[data-testid="custom-context-menu"]')` on a detached node, gets null, and calls `close()`. The parent item's own `run` (the 3-step cycle) is also unreachable.
  - **Fix:** call `e.stopPropagation()` in the submenu branch (or check `e.composedPath()` in `onWinClick`). Add a DOM/Playwright test that clicks the parent and expects the 3 sub-items. `test/lane-crunch.test.mjs` only checks the pure item list.
  - **Files:** `src/CommandPalette.tsx`, `test/lane-crunch.test.mjs` · **Effort:** XS

### Major

- **M1 · "(N lanes override)" counts lanes the sidebar never marks.**
  - **Job hurt:** job 2 (monitor). The owner reads "Crunch all lanes off (3 lanes override)" and finds only 2 marks. The third override can only be found by opening every lane's menu or scrolling the palette.
  - **Evidence:**
    - The fixture gives VibeSquad 3 explicit flags: the topbar says "(3 lanes override)", but only 2 rows are marked (`1080d-projA.png`, `1080d-sidebar-marks.png`).
    - The palette's own cycle creates this state. "Crunch lane: Sim Core · Off → On" + Enter wrote `crunch:true` in an On squad. The mark disappeared, but the topbar still reads "Crunch all lanes on (1 lane overrides)" with no marked row anywhere.
    - Turning the Squad toggle on after pinning a lane On has the same result.
  - **Cause:** `crunchOverrideCount` (`src/crunchMode.ts:140-143`) counts any explicit `crunch`. The mark uses `laneCrunchDiffers` (`:130-137`), which only fires when the effective value differs from the Squad. On top of that, `nextLaneCrunch` (`:151-162`) cycles Off → On → Inherit, so its second step always creates a pin that matches the Squad.
  - **Fix (lean):**
    - Count in the suffix only what differs, so it matches the marks.
    - Make the palette/parent cycle 2-way: Inherit ↔ opposite-of-Squad. Explicit same-as-Squad pins stay available in the submenu only.
    - If pins that match the Squad must stay visible, give them a faint "pinned" mark, so every lane in the count has a mark.

    See Owner decisions.
  - **Files:** `src/crunchMode.ts`, `src/CrunchToggle.tsx` · **Effort:** S

- **M2 · On the Decision Desk the pill says "Crunch all lanes" but controls one unnamed squad.**
  - **Job hurt:** job 5. The Decision Desk is the default landing and spans every project. Its pill read "Crunch all lanes on (1 lane overrides)", but it was Project A's toggle: the current squad is the expanded project. One click writes a squad-wide autonomy policy to the wrong place, as far as the owner can tell. The L2 rename to "all lanes" makes "all projects" the natural reading.
  - **Evidence:** `1080d-desk-pill.png`. The tooltip doesn't name the squad either. Phone ("Crunch all lanes on · Project A", `phd-drawer.png`) and the palette ("Turn Crunch off · Project A") do name it, so only the desktop pill is anonymous.
  - **Cause:** `src/CrunchToggle.tsx`. The `label` is `${CRUNCH_LABEL} ${state}${overPart}`, with no squad name for the boring variant.
  - **Fix:** append " · <Squad>" on squad-agnostic pages (Decision Desk, Usage), or always. At the 1280 worst case that adds about 70–90 px into a 194 px gap. Or hide the pill where no squad page is open. Put the squad in the tooltip either way.
  - **Files:** `src/CrunchToggle.tsx`, `src/BoringAde.tsx` · **Effort:** XS–S

### Minor

- **m1 · The project Overview never shows which lanes override.** The VibeSquad Overview lane table lists UI Bois and Desk lane with no Crunch cue, while the topbar says "(3 lanes override)". With the Desk expanded, the marked sidebar rows sit below the fold (`1080d-projA.png`, `720d-projA.png`).
  - **Fix:** reuse the row mark next to the lane name in the Overview table. Or make the topbar suffix a button that opens the palette filtered to `crunch lane`.
  - **Files:** `src/BoringAde.tsx` (Overview table) · **Effort:** S
- **m2 · The submenu loses its context.** It replaces the menu in place with "Inherit (Squad off) · ✓ On · Off" and no title or back row. "On" of what? Esc closes the whole menu.
  - **Fix:** add a disabled header "Crunch · <lane>", or label the items "Crunch on" / "Crunch off".
  - **Files:** `src/CommandPalette.tsx:440-460` · **Effort:** XS
- **m3 · A bare "crunch" in the palette floods it.** You get 18 rows: the squad toggle, 16 lanes and Settings (`1080d-palette-crunch.png`). The list includes the hidden lanes Bug Runner and Perfection (`hidden: true`), which the sidebar never shows. This strains the compact contract.
  - **Fix:**
    - List lane rows only once the query has `lane`, a lane name or an `@code`.
    - Exclude `hidden` lanes in `crunchLanePaletteItems`.
  - **Files:** `src/crunchMode.ts:220-245`, `src/CommandPalette.tsx` · **Effort:** XS
- **m4 · Team Settings doesn't mention overrides.** The "Crunch all lanes" checkbox for VibeSquad is unchecked while 2 lanes are pinned On, and checking it leaves pinned-Off lanes off. The topbar shows "(N lanes override)"; Settings shows nothing.
  - **Fix:** reuse `crunchOverrideSuffix` after the label.
  - **Files:** `src/TeamSettingsModal.tsx` · **Effort:** XS

### Nits

- **n1 · The mark column jumps.** The mark sits left of the age when a row has one (UI Bois), and at the row's right edge when it doesn't (Desk lane), about 55 px apart (`4kl-sidebar-marks.png`). A fixed slot before the age would line marks up.
- **n2 · The on-mark reads just "Crunch"; the off-mark reads "Crunch off".** "Crunch on" would mirror it and match the topbar's state-in-label fix from R26 m1.

## Owner decisions

- **What counts as a "lane override"?**
  - (a) Any explicit per-lane value, as shipped. The count can then exceed the visible marks (M1).
  - (b) Only lanes whose effective Crunch differs from the Squad. The count always equals the marks.
  - (c) Any explicit value, with every one of them marked, using a faint "pinned" mark for values that match the Squad.

  **Recommendation: (b)**, plus the 2-way palette cycle. A pin that matches the Squad has no effect today, and the owner reads the count as "how many lanes behave differently". If pins must survive Squad flips visibly, choose (c).

## Not driven / not charged

- Ctrl+J and 10+ alerts sequences were not driven: they're outside this unit's area. Breadcrumb = open agent held on `?agent=demo-impl-1` ("VibeSquad › Desk › Worker").
- The Psycho Toolbar chip shares the new label (`CrunchToggle` tchip). Not driven: Psycho is retired.
- R26 m3 (sb-head font weight) was not re-driven.

---

# Round 2 (re-review of the fix commit)

Date: 2026-11-29 · Build: `unit-ui-lane-crunch-l2` @ `99260771` (fix on top of `1baecf7f`) · Previous: Round 1 above (FAIL 1/2/4).

**Setup.** Same as Round 1: `vite --port 5462` from the unit worktree, `?demo`, Chromium through `resolvePlaywright` + `findBrowser`. No SKIP: every run launched. `/api/teams` and `/__vibesquad/teams` were served from the Round 1 in-memory fixture (VibeSquad / Project A / Project B), and writes were captured. Sizes: 3200×1800 @ dpr 1.2, 1920×1080 and 1280×720, each in dark and light, plus phone 390×844 @ dpr 3. Page errors were 0 in every run. I made no source edits and no git writes. Shots are in `docs/ux-review-lanecrunch/r2/`.

**Verdict at `99260771`: FAIL 0/1/3** (plus 2 nits).
- C1, M1, m1, m2 and m4 are fixed.
- M2 is fixed as the lead scoped it (tooltip and aria). The visible label is still not named; that is now minor m7.
- The one major is new and in this unit's area: a palette Crunch pick on a removed lane writes a duplicate lane record into the registry (M3).

## Status vs Round 1

| R1 item | Now | Evidence |
|---|---|---|
| **C1** mouse/Enter can't open the "Crunch: … ▸" submenu | **Fixed** | Real mouse clicks at the item centre opened the submenu 5/5 times at 1080d, 4kl and 720d: "Crunch for Sim Core · Inherit (Squad on) · On · ✓ Off". There were 0 writes on open. A mouse pick of "Inherit" made 1 write, removed the `crunch` key, dropped the mark, and changed the topbar to "Crunch all lanes on". Enter on the focused parent opened the submenu with focus on "On". ↓ to "Off" and Enter made 1 write (`crunch:false`), brought the mark back and set "(1 lane overrides)". On Economy & Balance, a mouse pick of On and then Off made exactly 1 write each. Shots: `r2/1080d-c1-mouse-sub.png`, `r2/4kl-c1-mouse-sub.png`, `r2/720d-c1-mouse-sub.png`, `r2/1080d-c1-enter-sub.png`. |
| **M1** "(N lanes override)" ≠ row marks | **Fixed** | VibeSquad (Squad off) has Desk lane = On, UI Bois = On and Art Direction = Off. The topbar said "(2 lanes override)", with 2 sidebar marks and 2 Overview marks. The palette cycle then went: UI Bois On→Inherit (1 = 1 mark), Inherit→On (2 = 2), Art Direction explicit Off→Inherit (2 = 2, no effective change), Inherit→On (3 = 3). Flipping the Squad on gave 0 = 0, because all three pins now match the Squad. Flipping it off again gave 3 = 3. The suffix equals the marks at every step. The palette cycle is now 2-way (Inherit ↔ opposite-of-Squad). An explicit same-as-Squad pin first goes to Inherit (`r2/1080d-m1-overview.png`, `r2/1080d-m1-after-flip.png`). |
| **M2** Desk pill doesn't name the Squad | **Fixed as scoped** (tooltip/aria) | On the Decision Desk, the aria-label reads "Crunch all lanes on (1 lane overrides) · Project A". The tooltip reads "Crunch all lanes (1 lane overrides) · Project A: … Click to turn off for Project A." The Usage page does the same. The visible text is unchanged: "Crunch all lanes on (1 lane overrides)" (`r2/1080d-m2-desk-pill.png`). See m7 and Owner decisions. |
| m1 Overview never shows which lanes override | **Fixed** | The VibeSquad Overview table shows a "Crunch on" pill after UI Bois and Desk lane (`r2/1080d-m1-overview.png`). |
| m2 submenu loses context | **Fixed** | The submenu now has the disabled heading "Crunch for Sim Core". Esc closes the whole menu, which is acceptable. |
| m3 bare "crunch" floods the palette | **Partly fixed** | Hidden lanes are gone: "crunch bug runner" and "crunch perfection" return 0 rows. A bare "crunch" still lists 16 rows: the Squad toggle, 14 lanes and Settings (`r2/1080d-m3-crunch.png`). Two of those rows are registry-removed lanes (Main Game, UI Lab), which feeds M3. Still minor. |
| m4 Settings silent on overrides | **Fixed** | The label now ends "… Lanes with their own Crunch setting keep it (see the lane ⋯ menu)." (`r2/1080d-settings-cb.png`). It gives no count, which is fine. |
| n1 mark column jumps | **Open** | The mark is 58 px from the row's right edge when the row has an age, and 12 px when it doesn't (`r2/4kd-sidebar-marks.png`). |
| n2 "Crunch" vs "Crunch off" | **Fixed, but caused m5** | The mark now reads "Crunch on" (59 px, up from 45 px). |
| Topbar pill fit | **Pass** | 216–220 px wide, 28 px tall, no wrap, `scrollWidth == clientWidth`, document overflow 0 at 4K, 1080 and 720 in both themes. At 720 the pill starts at x=1044 and the title ends at 502. |
| Phone | **Pass** | The drawer row reads "Crunch all lanes on · Project A", 44 px tall, with no overflow (`r2/phd-drawer-crop.png`). |
| Deep link `?agent=demo-impl-1` | **Pass** | The breadcrumb reads "VibeSquad › Desk › Worker" and exactly one sidebar row is selected. The pill aria reads "… · VibeSquad" and 2 marks are shown. |

## Findings (Round 2)

### Major

- **M3 · A palette Crunch pick on a registry-removed lane writes a duplicate lane record (it un-removes the lane).**
  - **Job hurt:** job 5 (intervene) and registry integrity. Main Game and UI Lab are `state:"removed"` in Project A but still show in the sidebar because agents run there. A bare "crunch" lists both. Picking "Crunch lane: Main Game · Inherit (Squad on) → Off" does not touch the removed record. It appends a second `{"id":"main-game","name":"Main Game","crunch":false}` with no `state`. Picking Inherit afterwards strips `crunch` but leaves `{"id":"main-game","name":"Main Game"}` behind for good. The registry now holds two `main-game` records: one removed, one live. The owner sees nothing different (Overview still lists 15 lanes), so the resurrected lane only surfaces after its agents leave, and no UI can remove just the duplicate.
  - **Evidence:** driver `removed.mjs` / `removed2.mjs`. After both picks, the captured registry had `main-game` records `[{…,"state":"removed","removedAt":"2026-11-05T23:03:46.658Z"},{"id":"main-game","name":"Main Game"}]`. After the Off pick, the topbar read "(1 lane overrides)" and the sidebar marked `boring-lane-crunch-main-game`.
  - **Cause:**
    - `src/CommandPalette.tsx:743-753` feeds `crunchLanePaletteItems` with `curView.lanes` that are `dynamic`. That includes lanes whose registry record is removed, so the `state !== "removed"` filter at `src/crunchMode.ts:227` never sees the removed record.
    - `patchLaneCrunch` (`src/crunchMode.ts:172-184`) skips removed records, finds no hit, and `lanes.push({id, name, crunch})`.
  - **Fix:**
    - In `patchLaneCrunch`, never push when a record with that id exists, removed or not. Either no-op and return `{disk:false}` with a toast, or patch the removed record only if lanes are meant to be revivable.
    - Drop dynamic lanes whose id or alias matches a removed record from the palette list, and from the ⋯ menu if it offers Crunch there.
    - Add a unit test: a removed lane plus a dynamic duplicate means the palette has no row, and `patchLaneCrunch` returns teams with no added record.
  - **Files:** `src/crunchMode.ts`, `src/CommandPalette.tsx`, `test/lane-crunch.test.mjs` · **Effort:** XS

### Minor

- **m5 · Lane names on marked rows truncate at 1080 and 720.** The wider "Crunch on" mark plus the age leave the label too little room.
  - **Job hurt:** job 2 (monitor). The mark says "this lane differs", but the name of the lane it marks is cut.
  - **Evidence** (`r2/1080d-trunc.png`, `r2/720l-trunc.png`; shown/needed px):

    | Lane | 1080 | 1280×720 |
    |---|---|---|
    | Art Direction | "Art D…" 39/77 | 22/77 |
    | UI Bois | "UI B…" 40/42 | "UI…" 22/42 |
    | Wiki | fits | 17/26 |
    | Platform, QA & Security | 84/143 | 67/143 |

    4K has no truncation (`r2/4kd-trunc.png`). The row `title` has the full name, and the Overview table (m1 fix) names them in full.
  - **Cause:** the mark text change at `src/BoringAde.tsx:1058` adds about 14 px. `.boring-lane-crunch` is `flex: 0 0 auto` (`src/boring.css:1649`), so the label absorbs the whole squeeze.
  - **Fix:** when the sidebar is narrow (a container query on the lane row), shorten the mark to "On"/"Off" (or a glyph, with the full text in `title`). Or let the mark replace the age on marked rows, which also fixes n1.
  - **Files:** `src/BoringAde.tsx`, `src/boring.css` · **Effort:** XS–S
- **m3 (carried) · A bare "crunch" still lists 16 rows.** The rows also include removed lanes (see M3).
  - **Fix:** list lane rows only when the query has `lane`, a lane name or an `@code`.
  - **Files:** `src/crunchMode.ts`, `src/CommandPalette.tsx` · **Effort:** XS
- **m7 · The Desk pill's visible label still doesn't name the Squad (residual of M2).** The tooltip and aria now say "· Project A", but a click without hovering still writes a Squad-wide policy from a page that spans every project, under a label that reads as global.
  - **Fix:** append " · <Squad>" to the visible label on Squad-agnostic pages (Decision Desk, Usage). The 1280 worst case still has about 190 px free.
  - **Files:** `src/CrunchToggle.tsx` · **Effort:** XS
  - This is an Owner decision, because the lead scoped M2 to the tooltip.

### Nits

- **n1 (carried)** The mark column jumps between rows with and without an age (see m5's fix).
- **n3** After a mouse click on "Crunch: … ▸", focus drops to `<body>`, so ↓/Enter can't continue from the keyboard. (Enter on the parent does focus "On".) Fix: focus the first enabled sub-item after the swap.

## Owner decisions (Round 2)

- **Should the Desk pill name the Squad in its visible label, or only in its tooltip?**
  - (a) Tooltip/aria only, as shipped.
  - (b) Visible " · <Squad>" on Squad-agnostic pages only (Decision Desk, Usage).
  - (c) Always visible.

  **Recommendation: (b).** The Desk is the default landing and spans every project. The label alone should say which Squad one click changes. On Squad pages the breadcrumb already says it.

## Not driven / not charged (Round 2)

- The 10+ alerts and worker-open sequences are outside this unit's area. Ctrl+J from the deep link held the breadcrumb "VibeSquad › Desk › Worker".
- The C1 driver's second lane (Economy & Balance) timed out at 720. Playwright was clicking an off-screen ⋯ while the sidebar scrolled. Once the row was scrolled into view first, the menu opened ("Stop All Running · Crunch: Off ▸ · Kill / remove lane…"). Not charged.
- I couldn't open the ⋯ menu on the removed Main Game row from the driver, so it's unverified whether that menu offers Crunch too. M3 is charged on the palette path only.

# Round 3 (re-review of fix 2)

Date: 2026-11-29 · Build: `unit-ui-lane-crunch-l2` @ `e04f4be9` (fix 2 on top of `99260771`) · Previous: Round 2 above (FAIL 0/1/3).

**Setup.** Same as Rounds 1 and 2: `vite --port 5463` from the unit worktree, `?demo`, Chromium through `resolvePlaywright` + `findBrowser`. No SKIP: every run launched. `/api/teams` and `/__vibesquad/teams` were served from the same in-memory fixture (VibeSquad / Project A / Project B), and writes were captured. Sizes: 3200×1800 @ dpr 1.2, 1920×1080 and 1280×720, each in dark and light, plus phone 390×844 @ dpr 3. Page errors were 0 in every run. I made no source edits and no git writes. Drivers are in `~/.cache/ux-lanecrunch/r3/`. Shots are in `docs/ux-review-lanecrunch/r3/`.

**Verdict at `e04f4be9`: PASS 0/0/4** (m7 is with the owner and not counted).
- M3, n1 and n3 are fixed. M3 now holds on both the palette and the ⋯ menu.
- m5 is mostly fixed. One marked name per size still truncates.
- There are two new minors:
  - m8: the removed-lane filter also drops a live lane from the palette.
  - m9: after a mouse open, the hover highlight and the Enter target can be different rows.

## Status vs Round 2

| R2 item | Now | Evidence |
|---|---|---|
| **M3** palette pick on a removed lane writes a duplicate record | **Fixed** | See the three rows below. |
| ↳ Palette | No row | In Project A, a bare "crunch" lists 12 lanes, and Main Game and UI Lab are gone. "crunch lane main" and "crunch lane ui lab" return 0 rows, and Enter on the empty list made 0 writes (`r3/1080d-pal-efi.png`). |
| ↳ ⋯ menu | No Crunch item | This time the menu opened on both removed rows, by ⋯ click and by right-click. Main Game (agents running, "3m ago") shows "Stop All Running (1)… · Kill / remove lane…". UI Lab shows "Stop All Running (none running) · Kill / remove lane…". Neither has a Crunch item. The Sim Core control row in the same Squad still shows "Crunch: Inherit (Squad on) ▸" (`r3/1080d-main-game-menu.png`, `r3/1080d-ui-lab-menu.png`, `r3/1080d-sim-core-menu.png`). |
| ↳ Registry | No duplicate | Every removed-lane path made 0 writes, so `main-game` is still one removed record. `patchLaneCrunch` (pure, from the source at `e04f4be9`) leaves the registry unchanged for a removed id. |
| m5 lane names truncate on marked rows | **Mostly fixed** (see m5 below) | On marked rows the compact mark ("On" 25 px / "Off" 27 px) now replaces the age. Rows that had an age gain 21–27 px: at 1080, Art Direction is 129/129 (was 39/77 in R2) and UI Bois is 129/129 (was 40/42). At 720, Art Direction is 111/111 and UI Bois is 111/111. Rows with no age lose 24–27 px instead. At 4K nothing truncates in either theme. |
| ↳ Legibility | Pass | 10 px, weight 600, opacity 1. Contrast is about 12:1 for On and 9–10:1 for Off, in both themes. `aria-label` is "Crunch on"/"Crunch off", and the `title` is "Crunch on for this lane (Squad off)" / "Crunch off for this lane (Squad on)". The row `title` still holds the full lane name (`r3/1080d-m5-marks.png`, `r3/1080d-m5-efi.png`, `r3/720l-m5-efi.png`, `r3/4kl-m5-efi.png`). |
| ↳ Bugs desk tile | Pass | The compact "Off" (27 px) sits under "no agent" with no clip at 4K, 1080 or 720 (`r3/1080d-bugs-tile.png`). |
| **n3** mouse click on "Crunch: … ▸" leaves focus on `<body>` | **Fixed** (see m9) | After a real mouse click on the parent at 1080d, 4kl and 720d, on Sim Core and on Economy & Balance, `document.activeElement` is "Inherit (Squad on)", the first enabled choice and inside the menu. ↓ moves to "On", and Enter makes 1 write (`crunch:true`) and closes the menu. |
| n1 mark column jumps | **Fixed** | At 4K every mark and every age ends 26 px from the row's right edge (the one exception is Main Game, whose badge sits after the age). |
| m3 bare "crunch" floods the palette | **Open (carried)** | 14 rows in Project A and 19 in VibeSquad (`r3/1080d-pal-vibesquad.png`). Removed lanes are gone. |
| m7 Desk pill's visible label doesn't name the Squad | With the owner, not counted | Unchanged. |

**Spot checks (still hold):**
- **C1:** a mouse click on the parent opened the submenu 5/5 times at 1080d, 4kl and 720d, with 0 writes on open. Mouse Inherit makes 1 write and removes the key. Keyboard Enter → ↓ Off → Enter makes 1 write. Economy & Balance mouse On / Off make 1 write each (`r3/*-c1-mouse-sub.png`).
- **M1:** within the current Squad, the topbar suffix equals the marks at every step: 2 → 1 → 2 → 2 → 3, Squad on 0, Squad off 3. The Overview marks agree. Project A's own mark shows too when it is expanded, which is expected (`r3/1080d-m1-overview.png`, `r3/1080d-m1-after-flip.png`).
- **M2:** tooltip and aria name the Squad on the Desk and Usage pages (`r3/1080d-m2-desk.png`).
- **Phone:** the drawer row reads "Crunch all lanes on · Project A", 44 px tall, with no overflow (`r3/phd-drawer.png`).
- **Deep link `?agent=demo-impl-1`:** the breadcrumb reads "VibeSquad › Desk › Worker", 2 marks show, and Ctrl+J holds (`r3/1080d-agent-deeplink.png`).

## Findings (Round 3)

### Critical / Major

None open.

### Minor

- **m8 (new, regression in `e04f4be9`) · The removed-lane filter also hides a live lane from the palette.**
  - **The case:** VibeSquad's live, standing lane "Workflows" (`id: perfection`, `state: pinned`, `aliases: ["perfection-2","perf"]`) was renamed over an old record that is now `perfection-2`, `state: removed`. This is a real registry case, not a made-up one.
  - **Job hurt:** job 5 (intervene). At `99260771` the palette listed "Crunch lane: Workflows · Inherit (Squad off) → On". At `e04f4be9` it doesn't: VibeSquad drops from 18 lane rows to 17, and "crunch workflows" returns 0. When the lane is idle it has no sidebar row, so the palette was its only Crunch path. Once it runs, its ⋯ menu still offers Crunch, because `isLaneRemoved(team,"perfection")` is false.
  - **Evidence:** I ran `crunchLanePaletteItems` from both commits on the same fixture (`r3/wfcheck.mjs`). In the browser, "crunch workflows" returned n=0 (`r3/1080d-pal-vibesquad.png`).
  - **Cause:** `src/crunchMode.ts:242-248`. `matchesRemoved` also tests a **live** registry lane's own aliases against removed ids, so a lane that took over a removed id by rename is filtered out. The dynamic-lane guard at `src/CommandPalette.tsx:749` already covers the M3 case.
  - **Fix:**
    - Apply the removed-key test only to lanes that have no live registry record: dynamic lanes, or ids where `findCrunchLane(team, id)` is undefined.
    - Do the same in `isLaneRemoved` (`:444`, `:749`), so that an agent still using an old aliased id resolves to the live lane instead of losing Crunch.
    - Add a test for this alias-takeover shape.
  - **Files:** `src/crunchMode.ts`, `test/lane-crunch.test.mjs` · **Effort:** XS
- **m9 (new, side effect of the n3 fix) · After a mouse open, the highlighted submenu row and the Enter target can be different rows.**
  - **Job hurt:** job 5 (intervene). It only bites a user who mixes mouse and keyboard.
  - **What happens:** at 1080d the pointer stays where the parent was, and after the swap that spot is over "On", so "On" gets the hover background (`rgb(38,38,50)`). Focus sits on "Inherit (Squad on)" with no visible style, because `:focus-visible` is false after programmatic focus following a mouse click. Pressing Enter without moving the mouse writes **Inherit**, not the highlighted On.
  - **Impact here:** in this case (Squad on) the outcome happens to be the same, so the mark stays off. With the other geometry, or Squad off, the wrong pick shows only as a mark change. At 4kl the pointer happened to land on Inherit, so the two agreed.
  - **Evidence:** `r3/1080d-n3-hover-vs-focus.png`, driver `n3b.mjs`. The computed styles were: Inherit `focus=true` with a transparent background, and On `hover=true` with `bg rgb(38,38,50)`.
  - **Cause:** `src/CommandPalette.tsx:246` sets `kbd:true` on a mouse open, so `:216` focuses item 0 programmatically. `src/boring.css:1292-1293` styles only `:hover` and `:focus-visible`.
  - **Fix:** move focus to an item on `pointerenter` (the standard roving menu), so hover and focus are the same row. Or style `[role=menuitem]:focus` inside `.ctx-menu` the same as hover.
  - **Files:** `src/CommandPalette.tsx`, `src/boring.css` · **Effort:** XS
- **m5 (residual) · A marked row with no age still loses 24–27 px of name, so one long name per size truncates.**
  - **Evidence** (shown/needed px, against the same row unmarked):

    | Size | Lane | Marked | Unmarked |
    |---|---|---|---|
    | 1080, both themes | Platform, QA & Security | 126/143 | 153/153 |
    | 720, both themes | Economy & Balance | 109/123 ("Economy & Bala…") | 136/136 |

    Platform, QA & Security is already 136/143 unmarked at 720, so it was truncating before this unit too. 4K is clean. The full names are in the row `title` and the Overview table.
  - **Fix (optional):** on narrow sidebars, use a ~10 px glyph or tint the status dot ring instead of a text pill. Or accept this: it is now 1 row per size, down from 4.
  - **Files:** `src/BoringAde.tsx:1060,1088`, `src/boring.css` · **Effort:** XS
- **m3 (carried) · A bare "crunch" lists every lane** (14 in Project A, 19 in VibeSquad).
  - **Fix:** as in R2, list lane rows only once the query names a lane, `lane` or an `@code`.

### Nits

- **n4** The compact "Off" mark has the word "Crunch" only in its tooltip. Next to an idle lane's hollow dot it can read as "lane is off". "On" next to a pinned lane reads fine. If m5's glyph route is taken, this goes away. Otherwise consider "⚡Off" and "⚡On" (about 8 px more).
- **n5** A marked row hides its age: Art Direction's "8m ago" and Wiki's "15m ago" are not shown while the mark is up. This was the R2 suggestion and the Overview still shows activity, so I accept it. I'm only noting the trade.

## Owner decisions (Round 3)

- **m7 (from R2)** is still open with the owner. My recommendation is unchanged: (b), a visible " · <Squad>" on Squad-agnostic pages.

## Not driven / not charged (Round 3)

- The 10+ alerts and worker-open sequences are outside this unit's area.
- The R2 C1 driver timed out again at 720 on an off-screen ⋯ for Economy & Balance. I added `scrollIntoViewIfNeeded` and the full 720d run then passed. Not charged.
- The sidebar shows marks for every expanded Squad, while the topbar suffix counts only the current Squad. This is consistent per Squad and was not charged in R2.

# Round 4 (polish unit: idea-1352 + idea-1353)

Date: 2026-11-29 · Build: `unit-ui-lane-crunch-polish` @ `2c79897f` (on top of shipped `782d2438`) · Previous: Round 3 above (PASS 0/0/4 at `e04f4be9`; fix 3 `6768d343` shipped after it).

**Setup.** Same as Rounds 1–3, except vite ran on port 5464 from the polish worktree. I used `?demo` and Chromium through `resolvePlaywright` + `findBrowser`, with no SKIP: every run launched. The in-memory teams fixture served `/api/teams` and `/__vibesquad/teams`, and writes were captured. Sizes were 3200×1800 @ dpr 1.2, 1920×1080 and 1280×720, each in dark and light, plus phone 390×844 @ dpr 3 in dark and light. Page errors were 0 in every run. I made no source edits and no git writes. Drivers are in `~/.cache/ux-lanecrunch/r4/`. Shots are in `docs/ux-review-lanecrunch/r4/`.

**Verdict at `2c79897f`: PASS 0/0/3.**
- m3, m8, m9 and n4 are fixed. No Crunch submenu flow regressed.
- m5 is down to 1–4 px on one row per size.
- idea-1353 is fixed for the lane menus. One case is left: right-click on a timeline message while typing (m10, new).
- m11 is pre-existing and newly recorded: after you pick a menu item, focus drops to `<body>`.
- m7 is still with the owner and is not counted.

## Status vs Round 3

| R3 item | Now | Evidence |
|---|---|---|
| **m5** a marked row with no age truncates its name | **Mostly fixed, residual 1–4 px** (see m5 below) | Narrow sidebars (1080: 307 px, 720: 290 px) now show only the glyph pill, 14×14 px. Before, the "On"/"Off" pill was 25–27 px. Rows with an age gain 32–37 px. Rows with no age lose 14 px (they lost 24–27 px in R3). Truncated now: **1080, both themes:** Platform, QA & Security 139/143 (126/143 in R3; 153/153 unmarked). **720, both themes:** Economy & Balance 122/123 (109/123 in R3; 136/136 unmarked). Platform, QA & Security already truncates unmarked at 720. At **4K, both themes**, the sidebar is 380 px, so glyph and word both show ("⚡ On" 38 px, "⚡̸ Off" 40 px) and nothing truncates (`r4/*-m5-marks.png`, `r4/4kl-glyph-off.png`). |
| ↳ Glyph On vs Off | Pass | On is a filled bolt on an accent ring with an accent tint. Off is a grey hollow bolt with a strike, on a neutral pill. The two are easy to tell apart in both themes by colour and ring (`r4/1080-glyph-zoom6x.png`, 6× zoom of 1080d/1080l). At 1× the Off bolt's shape is hard to read (n6). |
| ↳ Tooltip / aria | Kept | `title` is "Crunch on/off for this lane (Squad off/on)" and `aria-label` is "Crunch on/off". The SVG and the word are `aria-hidden`. |
| ↳ Phone 390×844 | Pass | The phone shell has no lane-row marks, as in R3. The drawer pill reads "Crunch all lanes on (2 lanes override) · Project A", which matches the 2 overridden lanes. There is no horizontal overflow (`r4/phd-drawer-marks.png`, `r4/phl-drawer-marks.png`). |
| **n4** a compact "Off" can read as "lane is off" | **Fixed** | On narrow sidebars the word is gone and the struck bolt does not look like a lane state. At 4K the pill reads "⚡̸ Off", with the bolt saying what is off (`r4/4kl-glyph-off.png`). |
| **m3** a bare "crunch" lists every lane | **Fixed** | In Project A, "crunch" shows 2 rows: "Turn Crunch off · Project A" and "Settings: Crunch all lanes" (it was 14). In VibeSquad it also shows 2 (was 19). These return 1 row each: "crunch sim", "crunch lane sim", "crunch @eco", "sim core". "@ui crunch" returns the 3 UI lanes. "crunch lane" and "lane" list every lane (13 and 19). Picking a row from a filtered list made 1 write, and the menus made 0 writes on open (`r4/1080d-m3-crunch.png`, `r4/1080d-m3vs-crunch.png`, `r4/4kl-m3-*.png`). |
| **m8** a live alias-takeover lane is missing from the palette | **Fixed** (fix 3, confirmed) | In VibeSquad, "crunch workflows" returns "Crunch lane: Workflows · Inherit (Squad off) → On", and so does the alias query "crunch perf". |
| **m9** the hover highlight and the Enter target can be different rows | **Fixed** | After a mouse open of the submenu, the focused row is the hovered row at every size: 1080d Inherit, 4kl Inherit, 720d On. Enter wrote that row: 1080d/4kl Inherit (key removed), 720d `crunch:true` (`r4/*-m9-sub.png`). |
| **idea-1353** hover pulls focus out of a text box; Escape leaves focus on `<body>` | **Fixed for lane menus; one case open** (m10) | Escape from the ⋯ menu returns to the ⋯ button at 1080d, 4kl and 720d. Escape from a right-clicked lane row returns to that row's button. Right-clicking a timeline message while typing in the composer still ends on `<body>` (m10). The hover guard is in place (`CommandPalette.tsx:174`). In a real browser, though, the right mousedown has already blurred the text box before the menu opens, so I could not get a menu open with a text box still focused. |
| m7 the Desk pill's label doesn't name the Squad | With the owner, not counted | Unchanged. |

**Regression checks (all hold):**
- **C1 / n3:** a mouse click on the parent opened the submenu 5/5 times with 0 writes. Mouse Inherit, keyboard Enter→Off, and Economy & Balance On/Off each made exactly 1 write. Escape in the submenu closes the menu (driver `c1.mjs`, 6 writes total, as in R3).
- **Keyboard only:** focus the ⋯ button, press Enter, then ↓ to the Crunch parent. → opens the submenu with focus on "Inherit (Squad on)". ↓ moves to On, and Enter writes `crunch:true` and clears the mark. This holds at 1080d and 4kl (`r4/1080d-kbd-sub.png`, `r4/4kl-kbd-sub.png`).
- **Compact by default:** the lane menu is 218×120 with 3 items and the submenu is 210×138 with 4 items. Neither scrolls. A bare "crunch" palette shows 2 rows.
- **Container query:** `.boring-sidebar` has an explicit width (`clamp(290px, 16vw, 380px)`, `boring.css:150`), so `container-type: inline-size` does not change its size. Sidebar widths are 307 px at 1080, 290 px at 720 and 380 px at 4K, the same as R3.

## Findings (Round 4)

### Critical / Major

None open.

### Minor

- **m5 (residual, smaller) · A marked row with no age still loses 14 px, so one long name per size truncates by 1–4 px.**
  - **Evidence:** 1080 Platform, QA & Security 139/143 (fits unmarked). 720 Economy & Balance 122/123, i.e. "Economy & Balanc…" (fits unmarked). 4K is clean. The full name is in the row `title` and in the Overview.
  - **Fix:** inside the `@container (max-width: 340px)` block, drop the pill padding and ring (`padding: 0`, about 10 px), or overlay the glyph on the status dot. A 4 px gain clears both rows.
  - **Files:** `src/boring.css:1657` · **Effort:** XS. Accepting the residual is also reasonable: it went from 4 rows (R2) to 1 row per size, and now by 1–4 px.
- **m10 (new, rest of idea-1353) · Right-clicking a timeline message while typing loses the composer's focus, and Escape leaves it on `<body>`.**
  - **Job hurt:** job 5 (intervene). The owner is drafting a reply, right-clicks a message for "Copy Agent ID" or "Park in Inbox", presses Escape and keeps typing. The keystrokes go nowhere. The draft text is kept ("hello world" unchanged).
  - **Evidence:** at 1080d, 4kl and 720l the sequence of `activeElement` is TEXTAREA → right-click `.tl` → BODY → Escape → BODY (`r4/1080d-1353-msg-hover.png`, driver `focus2.mjs`).
  - **Cause:** the right mousedown on the non-focusable `.tl` div (`src/Timeline.tsx:803,840`) blurs the textarea before `contextmenu` fires. So `prevFocus` captures `<body>` (`src/CommandPalette.tsx:196`), and `restoreFocus` falls back to `s.anchor`, which is the same div and can't take focus (`:197-202`).
  - **Fix:** remember the last focused element from a document `focusout` that happens just before the menu opens, and use it when `activeElement` is `<body>`. Or call `preventDefault()` on right-button `mousedown` on `.tl` rows so the composer keeps focus. In that case the new `hoverFocus` guard becomes what protects the composer.
  - **Files:** `src/CommandPalette.tsx`, maybe `src/Timeline.tsx` · **Effort:** XS
- **m11 (pre-existing, not from this unit) · Picking a menu item drops focus to `<body>`.**
  - **Job hurt:** job 5, for keyboard use. After setting a lane's Crunch from the keyboard (⋯ → Crunch → On → Enter), focus goes to `<body>` instead of back to the ⋯ button. The next Tab starts from the top of the page.
  - **Evidence:** `activeElement` was BODY after Enter at 1080d, 4kl and 720d, for both mouse and keyboard picks (drivers `focus.mjs` K, `kbd.mjs`).
  - **Cause:** the item `onClick` runs `setCtx(null); it.run()` with no focus hand-back (`src/CommandPalette.tsx:288-290`). Escape and Tab do hand focus back. Items that open a confirm already return focus through `rememberCtxAnchor`.
  - **Fix:** after `it.run()`, if no confirm captured the anchor and focus is on `<body>` or inside the unmounting menu, focus `s.anchor`, using the same `restoreFocus` path as Escape.
  - **Effort:** XS

### Nits

- **n6** At 1× (1080/720) the Off glyph is a 10 px hollow bolt with a 0.9 px stroke plus a strike, and it reads as a hatched smudge (`r4/1080-glyph-zoom6x.png`). It is still clearly not On, and the tooltip explains it. Consider a 1.2 px stroke, or drop the strike and rely on hollow + grey (`src/BoringAde.tsx:1064`).
- **n7** A bare "crunch" offers "Turn Crunch off · Project A", while the topbar pill and Settings call the same switch "Crunch all lanes". Consider "Crunch all lanes: turn off · Project A". This dates from L1 and is not from this unit.

## Owner decisions (Round 4)

- **m7 (from R2)** is still open with the owner. My recommendation is unchanged: (b), a visible " · <Squad>" on Squad-agnostic pages.

## Not driven / not charged (Round 4)

- The 10+ alerts and worker-open sequences are outside this unit's area. The `?agent=demo-impl-1` deep link was used as the base for the focus runs.
- My first 1080 timeline right-click missed: the first two messages were scrolled off-screen (negative y). I re-ran on the last message. That was a driver issue, not charged.
- The idea-1353 note also mentioned the bbox fallback ignoring `rootZoom`. The new comment at `CommandPalette.tsx:244-245` explains why no scaling is needed. At 4K (dpr 1.2) the m9 hover/focus agreement held, so I did not charge it.

# Round 5 (m7 owner decision: Squad name on the Desk/Usage pill)

Date: 2026-11-30 · Build: `unit-ui-crunch-pill-squad` @ `ec264eb6` (one commit on origin/master `639e8591`) · Previous: Round 4 above (PASS 0/0/3 at `2c79897f`).

**Scope.** The owner picked (b) for m7: the pill reads "Crunch all lanes … · <Squad>" on the Decision Desk and Usage pages only, and Squad Overview, Squad chat and phone stay as they were. Tooltip and aria are unchanged, "(N lanes override)" stays, and long Squad names truncate with an ellipsis at 160 px. I kept this round tight and covered only the change and its direct neighbours.

**Setup.** Same as Rounds 1–4. Vite ran on port 5465 from the unit worktree, with `?demo`, the in-memory teams fixture (writes captured) and Chromium via `resolvePlaywright` + `findBrowser`. Every run launched, so there was no SKIP. I ran 3200×1800 @ dpr 1.2, 1920×1080 and 1280×720, each in dark and light, plus a long-name variant at 4K dark, 1080 light, 720 dark and 720 light. In that variant VibeSquad was renamed "Extremely Long Squad Name For The Ellipsis Check" and Project A was renamed "Project A With A Long Name Too". I also checked the phone drawer at 390×844 @ dpr 3 in dark and light. Page errors were 0 in every run. I made no source edits and no git writes. Drivers are in `~/.cache/ux-lanecrunch/r5/` (`m7.mjs`, `phone.mjs`). Shots are in `docs/ux-review-lanecrunch/r5/`.

**Verdict at `ec264eb6`: PASS 0/0/1** (plus 1 nit). m7 is closed. There is no critical or major finding.

## Status vs Round 4

| Item | Now | Evidence |
|---|---|---|
| **m7** the Desk pill doesn't name the Squad | **Fixed as decided** | Decision Desk (landing): "Crunch all lanes on (1 lane overrides) · Project A". Usage after selecting VibeSquad: "Crunch all lanes off (2 lanes override) · VibeSquad". Usage after selecting Project A: "… · Project A". This is the same at all 6 size/theme combos (`r5/*-desk-top.png`, `r5/*-usage-top.png`, `r5/*-usage-vs-top.png`). |
| ↳ Absent on Squad pages | Pass | Squad Overview for VibeSquad reads "Crunch all lanes off (2 lanes override)" and for Project A "Crunch all lanes on (1 lane overrides)". Squad chat (VibeSquad › Art Direction) reads "Crunch all lanes off (2 lanes override)". `crunch-toggle-squad` is absent on all of them, at all 6 combos (`r5/*-overview-top.png`, `r5/*-chat-top.png`). |
| ↳ On / off / override states with the Squad part | Pass | Desk click 1 gives "Crunch all lanes off · Project A" (aria-pressed false). Click 2 brings back the on state with "(1 lane overrides)". That is 2 writes for 2 clicks. The Squad part survives both flips, and the label span is never clipped (`labTrunc` false everywhere). |
| ↳ Tooltip / aria | Unchanged | `title` is "Crunch all lanes (N …) · <full Squad name>: …" and `aria-label` is "Crunch all lanes <state> (N …) · <full Squad name>" on every page, the same as R4. The full long name is in both. |
| ↳ Long name truncates at 160 px | Pass | The Squad span is 160 px with `scrollWidth > clientWidth` and an ellipsis ("Extremely Long Squad Na…"). State and override count stay fully visible. Pill widths: on + override 383 px, off + 2 override 388 px, off only 290 px. Height stays 28 px (no wrap) and the topbar is 48 px, as before. Doc horizontal overflow is 0, and there is no overlap with Search, Shortcuts, "?" or the breadcrumb at 4K, 1080 or 720 (`r5/720d-long-usage-vs-top.png`, `r5/4kd-long-desk-top.png`). |
| ↳ Compact by default | Pass | The pill stays one line and is the last item in `.boring-topbar-actions` (right edge 16 px from the viewport edge at every size). No new menu or panel. |
| ↳ Phone | Unchanged from R4 | The drawer pill reads "Crunch all lanes on (1 lane overrides) · Project A" with doc overflow 0 (`r5/phd-drawer.png`, `r5/phl-drawer.png`). The phone variant already showed the Squad name before this unit (R4 row "Phone 390×844"), and `ec264eb6` does not touch it (`PhoneCockpit.tsx:396` passes no `showSquad`). The brief's "phone keeps Crunch all lanes" matches that existing label. Psycho (`App.tsx:1343`) is untouched. |

**Regression checks (m7-adjacent, all hold):** the pill stays last in the topbar actions (R26 n1), so Search and Shortcuts shift left when the width changes with state, as before. The override count still agrees with the Overview/chat label for the same Squad (VibeSquad 2, Project A 1). Writes are 1 per click. I did not re-drive the lane ⋯ menu, palette or focus flows: `ec264eb6` only touches `CrunchToggle.tsx`, the topbar call site (`BoringAde.tsx:1407`) and 3 scoped CSS rules (`boring.css:1600-1603`).

## Findings (Round 5)

### Critical / Major

None open.

### Minor

- **m12 · On Usage at 1280 with a long Squad name, the wider pill truncates the breadcrumb Squad, and the breadcrumb button has no tooltip.**
  - **Job hurt:** job 1/3 (orient: which Squad am I looking at). On Usage the header reads "Extremely Long Squad … › Usage & workflows … Crunch all lanes off (2 lanes override) · Extremely Long Squad Na…". Both copies of the name are cut. Only the pill's tooltip has the full name. On Overview, where the pill is 168 px narrower, the same crumb shows in full (`r5/720d-long-overview-top.png` vs `r5/720d-long-usage-vs-top.png`). It doesn't happen at 1080 or 4K, or with normal-length names.
  - **Cause:** `.boring-crumb-btn` truncates with an ellipsis (`src/boring.css:1671`) but has no `title` (`src/BoringAde.tsx:1361`). The truncation predates this unit. The +93–168 px pill on Usage is what triggers it at 1280.
  - **Fix:** add `title={c.label}` to the crumb button (and to `.boring-crumb-cur`). XS. Optional: also drop the pill's Squad span on Usage, since its breadcrumb already names the Squad. That would change the owner's decision, so see the owner note below.
  - **Files:** `src/BoringAde.tsx:1359-1361` · **Effort:** XS

### Nits

- **n8** The Squad name now shows twice on Usage: in the breadcrumb ("Project A › Usage & workflows") and in the pill ("· Project A"). This is harmless and was the owner's explicit choice. I'm noting it only because it is the root of m12.

## Owner decisions (Round 5)

- None needed. If the owner wants to recover header room on Usage, (b′) would keep the Squad name on the Decision Desk only and drop it on Usage, because Usage's breadcrumb already names the Squad. My recommendation: keep the decision as shipped and fix m12 with the tooltip.

## Not driven / not charged (Round 5)

- Lane ⋯ menu, palette, focus (m10/m11) and sidebar-mark flows: not touched by `ec264eb6`, so not re-driven. Their R4 status carries over (m5 residual, m10, m11 and n6/n7 stay open as in R4).
- 10+ alerts, worker open and `?agent=` deep link: outside this change's area.
- My first phone run reported no toggle because the phone button overrides `data-testid` to `phone-crunch-btn`. That was a driver selector issue, and the screenshot confirms the pill. Not charged.

---

# Round 6 (m12 fix: breadcrumb tooltip)

Date: 2026-11-30 · Build: throwaway detached merge of `unit-ui-crumb-tooltip` @ `b2fd0939` into origin/master `ca8ac02d` (which already has the m7 Squad-name pill). Nothing was committed, and the worktree went back to its branch afterwards. · Previous: Round 5 above (PASS 0/0/1 at `ec264eb6`).

**Scope.** `b2fd0939` adds `title={c.label}` to both breadcrumb crumb types: the ancestor `.boring-crumb-btn` and the current `.boring-crumb-cur` (`src/BoringAde.tsx:1359`, `:1361`). It also adds 4 `title` asserts to `test/boring-mode.test.mjs`. The diff touches no CSS and no other markup. I kept the round tight: the crumb tooltip on every page that has a breadcrumb, plus the topbar around it.

**Setup.** Same as Rounds 1–5. Vite ran on port 5466 from the unit worktree, with `?demo`, the in-memory teams fixture and Chromium via `resolvePlaywright` + `findBrowser`. Every run launched, so there was no SKIP. I used the Round 5 long-name fixture: VibeSquad renamed "Extremely Long Squad Name For The Ellipsis Check" and Project A renamed "Project A With A Long Name Too". For a truncated lane crumb, I also renamed the Art Direction lane to "Art Direction And Pixel Pipeline Long Lane Name". Sizes were 3200×1800 @ dpr 1.2, 1920×1080 and 1280×720, each in dark and light. I added normal-name control runs at 720 dark and 4K dark. Each run drove these pages in order: Decision Desk (landing), Usage with VibeSquad selected, Desk lane chat, Art Direction lane chat (Lead), a Desk worker, and then a click on the Squad crumb (back to Overview). That is 8 runs × 6 pages (48 page measurements, 112 crumbs), with 40 hovers. Page errors were 0 in every run. I made no source edits and no commits. Drivers are in `~/.cache/ux-lanecrunch/r6/` (`crumbs.mjs`, `runs.log`, `runs-720d-long.log`). Shots are in `docs/ux-review-lanecrunch/r6/` (`<size><theme>-<long|norm>-<page>.png`).

**How "hover shows the full label" was checked.** Headless Chromium does not paint native `title` tooltips, so no screenshot can show the bubble. For every crumb on every page I checked four things instead. First, `title` equals the crumb's own text, which is the full label. Second, whether the crumb is visibly truncated (`scrollWidth > clientWidth`). Third, `elementFromPoint` at the crumb's centre is the crumb itself, so nothing covers it and steals the hover. Fourth, after `locator.hover()` the crumb matches `:hover`. The shots show the hovered crumb with its hover background.

**Verdict at `b2fd0939`: PASS 0/0/1** (on the merged tree). m12 is closed. There is no critical or major finding. The new minor (m13) predates this unit and is not caused by it.

## Status vs Round 5

| Item | Now | Evidence |
|---|---|---|
| **m12** On Usage at 1280 with a long Squad name, the breadcrumb Squad truncates with no tooltip | **Fixed** | 720 dark and 720 light, Usage: the project crumb is truncated (310 px, "Extremely Long Squad Name For Th…") and has `title` = "Extremely Long Squad Name For The Ellipsis Check". The hit-test passes and `:hover` is true (`r6/720d-long-usage.png`, `r6/720l-long-usage.png`). The pill still carries the name in its own tooltip, as in R5. |
| ↳ Usage page, all sizes | Pass | "Usage & workflows" (current crumb) has a matching `title` at all 6 combos. At 1080 and 4K the Squad crumb is not truncated (420 px), and its `title` is present but redundant, which does no harm. |
| ↳ Decision Desk | Pass | There is a single current crumb, "Decision Desk" (124 px), never truncated, with a matching `title`, at all 6 combos plus both controls (`r6/*-desk.png`). |
| ↳ Lane / agent crumbs | Pass | Art Direction lane at 720 dark and 720 light: the Squad crumb is truncated to 223 px, the lane crumb is truncated to 205 px ("Art Direction And Pixel …"), and both have full-text titles. "Lead" (current) is full (`r6/720d-long-artlane.png`). Desk lane chat: "… › Desk lane › Brainstorm", all titled. Worker: "… › Desk › Worker", all titled. In 112/112 crumbs, `title === text` and the hit-test was OK. |
| ↳ Current crumb never clips | Pass | The breadcrumb `nav` never overflows (`navClip` false everywhere). The current crumb (`flex: 0 0 auto`) is never truncated, so its new `title` only matters for very long agent labels. |
| ↳ Crumb click still navigates | Pass | Clicking the Squad crumb from the worker view lands on "<Squad> › Overview" at every combo (`after-project-crumb-click` in `runs.log`). |
| ↳ Accessible name | Unchanged | The `title` equals the text content, so the button's accessible name is still the full label (truncation is visual only), and screen readers get no duplicate description. |

**Topbar regression checks (all hold):** there is no change from R5. The topbar is 48 px on Desk, Usage, Overview and worker views and 53 px on lane chat views (the Brainstorm/Lead switcher row). That 53 px is the same in the normal-name controls, so it is not caused by this unit, which changes no CSS. Doc horizontal overflow is 0 everywhere. The breadcrumb never overlaps `.boring-topbar-actions` or `.boring-topbar-switcher` (overlap count 0 in all 48 page measurements). The pill reads as in R5 ("Crunch all lanes off · Extremely Long Squad Na…" on Usage at 720). With normal names (720d/4kd `norm`), no crumb truncates anywhere and the shots match R5.

## Findings (Round 6)

### Critical / Major

None open.

### Minor

- **m13 · At 1280 with a long Squad name, a short lane crumb is cut to 2 letters ("De…") while the Squad crumb keeps 385 px.** This predates this unit.
  - **Job hurt:** job 1/3 (orient: which lane does this worker belong to). On a Desk worker at 1280×720 the header reads "Extremely Long Squad Name For The Ellipsis … › De… › Worker" (`r6/720d-long-worker.png`, `r6/720l-long-worker.png`). The lane crumb needs 49 px and gets 44 px. Since `b2fd0939`, hover recovers "Desk", and the sidebar highlight also shows the lane, so the job is slowed rather than blocked. It does not happen at 1080 or 4K, or with normal-length names.
  - **Cause:** every ancestor segment has the same `flex: 0 1 auto` (`src/boring.css:1668`). Flex shrink is weighted by basis, so the 420 px Squad crumb gives up about 35 px and the 49 px lane crumb gives up about 5 px. That is enough to ellipsize a 4-letter name, down to the `min-width: 3ch` floor (`src/boring.css:1671`). The section's own comment says "breadcrumb ellipsizes ancestors first" (`src/boring.css:1665`), but nothing tells the outermost ancestor (the Squad) to give way before the lane.
  - **Fix:** make the Squad segment shrink first, for example `html[data-vibe="boring"] .boring-crumb-seg:first-child { flex-shrink: 20; }` (it stays floored by `min-width: 3ch`). Then re-run 720 with the long-name fixture: "De…" should read "Desk", and the long-lane case should still ellipsize both crumbs.
  - **Files:** `src/boring.css:1668` · **Effort:** XS

### Nits

None new. n8 (Squad name twice on Usage) carries over from R5 as the owner's choice.

## Owner decisions (Round 6)

- None needed.

## Not driven / not charged (Round 6)

- The native tooltip bubble itself was not painted, because headless Chromium doesn't draw `title` tooltips. The check above stands in for it (title text, truncation, hit-test, `:hover`).
- Keyboard focus does not show a native `title` tooltip in any browser. Keyboard users get the full label from the accessible name. Not charged.
- Phone (390×844): `b2fd0939` does not touch the phone header, and the phone drawer has no Boring breadcrumb. Not re-driven.
- Lane ⋯ menu, palette, focus (m10/m11), sidebar marks, 10+ alerts and the `?agent=` deep link are outside this change. Their R4/R5 status carries over (m5 residual, m10, m11 and n6/n7 stay open as in R4).

---

# Round 7 (m13 fix: Squad crumb shrinks first)

Date: 2026-11-30 · Build: throwaway detached merge of `unit-ui-crumb-shrink` @ `a6f9c315` into origin/master `a21d9738` (which has the idea-1382 crumb tooltip). Nothing was committed, and the worktree went back to its branch afterwards. · Previous: Round 6 above (PASS 0/0/1 at `b2fd0939`).

**Scope.** `a6f9c315` adds one rule, `.boring-crumb-seg:first-child:not(:last-child) { flex-shrink: 1000000; min-width: 3ch; }` (`src/boring.css:1669`), plus a test assert. In practice the Squad crumb now gives up all its width, down to the 3ch floor, before any lane crumb shrinks. I kept the round tight: the breadcrumb on every page that has one, the floor, the tooltips and the topbar around it.

**Setup.** Same as Round 6. Vite ran on port 5467 from the merged tree, with `?demo`, the in-memory teams fixture and Chromium via `resolvePlaywright` + `findBrowser`. Every run launched, so there was no SKIP. I used the Round 6 long-name fixture: VibeSquad renamed "Extremely Long Squad Name For The Ellipsis Check", Project A renamed "Project A With A Long Name Too", and the Art Direction lane renamed "Art Direction And Pixel Pipeline Long Lane Name". Sizes were 3200×1800 @ dpr 1.2, 1920×1080 and 1280×720, each in dark and light. I added normal-name controls at 720 dark and 4K dark, and a 720 dark run with the Storybook probe answering 200, so the Code | Storybook tabs sit in the topbar and squeeze the breadcrumb further. Each run drove these pages: Decision Desk, Usage (VibeSquad), Desk lane chat, Art Direction lane chat (Lead), a Desk worker, Squad crumb click (Overview), then the Idea Inbox and Standup Feed sub-tabs. That is 9 runs × 8 pages (72 page measurements). Visible text of truncated crumbs was computed from canvas text metrics. Last, I injected candidate floors (3/8/10/12ch and `min(10ch, label width)`) at 1280 with long, short ("VS") and Storybook variants. Page errors were 0 in every run. I made no source edits. Drivers are in the reviewer's scratch dir (`ux-lanecrunch/r7/`: `crumbs.mjs`, `floor.mjs`, `runs.log`, `floor.log`). Shots are in `docs/ux-review-lanecrunch/r7/` (`<size><theme>-<long|norm>[-sb]-<page>.png`, `floor-*.png`).

**Verdict at `a6f9c315`: PASS 0/0/1** (on the merged tree). m13 is closed. There is no critical or major finding. The new minor (m14) is caused by this unit: the 3ch floor is too small. I recommend fixing it in this unit before merge, because the fix is XS.

## Status vs Round 6

| Item | Now | Evidence |
|---|---|---|
| **m13** At 1280 with a long Squad name, the Desk worker lane crumb reads "De…" | **Fixed** | 720 dark and 720 light, Desk worker: "Extremely Long Squad Name For The Ellipsis … › Desk › Worker". The lane crumb is 49 px and not truncated, and the Squad crumb takes the squeeze (420 → 380 px) (`r7/720d-long-worker.png`, `r7/720l-long-worker.png`). With the Storybook tabs present, the Squad crumb drops to 225 px ("Extremely Long Squad N…") and "Desk" still stays whole (`r7/720d-long-sb-worker.png`). |
| ↳ Lane crumb keeps full text, Squad absorbs | Pass, with one exception | Usage (310 px Squad, "Usage & workflows" whole), Desk lane chat, the Overview / Idea Inbox / Standup Feed sub-tabs and the worker all keep the lane or sub-tab crumb whole at every combo. The exception is when the lane crumb is itself too long to fit: there the Squad floors at 3ch, see m14. |
| ↳ Project sub-tabs | Pass | Without Storybook tabs the nav has room and nothing truncates at any size. With the Storybook tabs at 1280: "Extremely Long Squad Name For The Ellipsis C… › Idea Inbox" and "… For The Ellips… › Standup Feed". The sub-tab crumb stays whole and the Squad absorbs (`r7/720d-long-sb-tab-inbox.png`, `-tab-feed.png`). |
| ↳ Squad crumb recognisable | **Fails at the floor** (m14) | Art Direction lane at 1280, dark and light: "E… › Art Direction And Pixel Pipeline Long Lane Na… › Lead". The Squad crumb is 37 px. In R6 the same view read "Extremely Long Squad N… › Art Direction And Pixel …" (`r7/720d-long-artlane.png`, `r7/720d-long-sb-artlane.png`). |
| ↳ Tooltips | Pass | In 56/56 measured page states (the 7 main runs), every crumb has `title` = its full text, the `elementFromPoint` hit-test is OK, and all 28 hovers match `:hover`. That includes the 37 px "E…" crumb, whose `title` carries the full Squad name. |
| ↳ 1080 and 4K | Unchanged from R6 | Nothing truncates at 1920×1080 or 3200×1800 @1.2 in either theme. The Art lane reads in full at 885 px nav width. |
| ↳ Normal names | Unchanged | 720d / 4kd `norm`: no crumb truncates anywhere. "VibeSquad" stays 99 px. The new rule does nothing when there is room. |

**Topbar regression checks (all hold):** the topbar is 48 px on Desk, Usage, Overview, sub-tabs and worker views and 53 px on lane chat views, the same as R6. Doc horizontal overflow is 0 everywhere. The breadcrumb `nav` never overflows, and it never overlaps `.boring-topbar-actions`, `.boring-topbar-switcher` or `.project-tabs` (overlap count 0 in all 72 page measurements). The current crumb (`:last-child`, `flex: 0 0 auto`) is never truncated. The pill reads as in R5/R6. The Decision Desk (a single crumb) is untouched by the `:not(:last-child)` guard (124 px, "Decision Desk").

## Findings (Round 7)

### Critical / Major

None open.

### Minor

- **m14 · When the lane crumb is long too, the Squad crumb collapses to "E…": the 3ch floor is too small.** This unit introduced it.
  - **Job hurt:** job 1/3 (orient: which Squad am I in). At 1280 with a long Squad and a long lane, the header reads "E… › Art Direction And Pixel Pipeline Long Lane Na… › Lead" (`r7/720d-long-artlane.png`, `r7/720l-long-artlane.png`). With the Storybook tabs present it also reads "E… › Art Direction And Pixel Pip… › Lead" (`r7/720d-long-sb-artlane.png`). That is one letter of the Squad name, so the Squad is not recognisable. Hover recovers it, and the sidebar highlight sits under the Squad header, so the job is slowed rather than blocked. It does not happen at 1080 or 4K, or when either name is normal length. It is the reverse of m13: the lane crumb now gets everything.
  - **Cause:** `flex-shrink: 1000000` makes the Squad give up all of its width before the lane shrinks at all, which is the intended order. But the floor that stops it, `min-width: 3ch` (`src/boring.css:1669`), leaves 37 px including padding: one character plus the ellipsis.
  - **Fix:** keep the shrink order and raise the floor to about 10ch, which shows "Extremely L…" (122 px), and the lane keeps "Art Direction And Pixel Pipeline Lon…". Measured on the long fixture at 1280:

    | Floor | Squad crumb | Lane crumb (no tabs) | Lane crumb (Storybook tabs) |
    |---|---|---|---|
    | 3ch (shipped) | 37 px "E…" | 392 px "…Long Lane Na…" | 237 px "…Pixel Pip…" |
    | 8ch | 97 px "Extremel…" | 331 px | 176 px "Art Direction And P…" |
    | **10ch** | 122 px "Extremely L…" | 306 px | 151 px "Art Direction An…" |
    | 12ch | 146 px "Extremely Lon…" | 282 px | 127 px "Art Direction…" |

    A plain `min-width: 10ch` has a catch. With a short Squad name ("VS"), the segment grows to the floor and leaves an 85 px blank gap before the "›" (`floor.log`, "short" rows). So the floor must be capped at the label's own width: `min-width: min(10ch, var(--crumb-w))`, with `--crumb-w` set inline on the first segment from the label (for example `calc(${label.length}ch + 12px)`). That gives the same 122 px "Extremely L…" for the long name, no gap for "VS", and leaves m13 fixed (worker "Desk" whole in every variant). Re-run the 1280 long and long+Storybook cases afterwards.
  - **Files:** `src/boring.css:1669`, `src/BoringAde.tsx:1356` (inline var on the first `.boring-crumb-seg`) · **Effort:** XS

### Nits

None new. n8 (Squad name twice on Usage) carries over from R5 as the owner's choice.

## Owner decisions (Round 7)

- None needed.

## Not driven / not charged (Round 7)

- The native tooltip bubble itself was not painted (headless Chromium), so the R6 stand-in check (title text, truncation, hit-test, `:hover`) was used again.
- `test/boring-mode.test.mjs` changes in `a6f9c315` were not run by this review. The merge gate's full suite covers them.
- Phone (390×844): `a6f9c315` does not touch the phone header, and the phone drawer has no Boring breadcrumb. Not re-driven.
- Lane ⋯ menu, palette, focus (m10/m11), sidebar marks, 10+ alerts, `?agent=` deep link, and Ctrl+J / Needs-you jumps: outside this change (one CSS rule on the breadcrumb). Their R4–R6 status carries over (m5 residual, m10, m11 and n6/n7 stay open as in R4).

# Round 7b (delta: m14 fix, Squad crumb floor)

**Setup.** Throwaway merge of `be850c90` onto origin/master `fa089f41` in the unit worktree (aborted afterwards). Vite on port 5468, `?demo`, the same in-memory teams fixture as R6/R7, and Chromium via `resolvePlaywright` + `findBrowser`. Every run launched, so there was no SKIP. Lane fixture: Art Direction renamed "Art Direction And Pixel Pipeline Long Lane Name". I tested four Squad name variants: long ("Extremely Long Squad Name For The Ellipsis Check"), short ("VS"), normal ("VibeSquad", the real default) and "Project A". Combos: 1280×720 dark and light (long, short, normal), 1280 dark with the Storybook tabs (long, short), 1920×1080 (dark long, light normal) and 3200×1800 @1.2 (dark long, dark normal). Pages: Usage, Desk lane, Art lane (Lead), Desk worker, Overview. Page errors were 0 in every run. I made no source edits. Shots are in `r7b/` (`<size><theme>-<variant>-<page>.png`).

**Verdict at `be850c90`: FAIL 0/1/0.** m14 is fixed, but the new floor adds a blank gap after every normal-length Squad name, at every size (M15).

| Item | Status | Evidence |
|---|---|---|
| **m14** Long Squad + long lane: Squad collapses to "E…" | **Fixed** | 720 dark and light, Art lane: "Extremely Lo… › Art Direction And Pixel Pipeline Lo… › Lead". The Squad crumb is 130 px and the lane 298 px (`r7b/720d-long-artlane.png`, `720l-long-artlane.png`). With the Storybook tabs it reads "Extremely Lo… › Art Direction A… › Lead" (130 / 143 px). 1080 and 4K: both crumbs show in full. |
| **m13** Desk worker | Holds | "Extremely Long Squad Name For The Ellipsis … › Desk › Worker" at 720 dark and light. "Desk" is 49 px and not truncated. With the Storybook tabs: "Extremely Long Squad N… › Desk › Worker" (`r7b/720d-long-worker.png`). |
| Short "VS" | No ellipsis, 6 px gap | "VS" is 31 px with no ellipsis. The segment floors at 36.5 px (3ch), so 6 px of blank space sits before "›" (`r7b/720d-short-worker.png`). Alone this would be a nit; see M15. |
| Tooltips / hit-test | Hold | `title` equals the full label on every truncated crumb. `:hover` is true for the Squad and lane crumbs in every combo. |
| Topbar | Holds | 48 px (53 px on lane chat, as in R6/R7). Doc overflow 0, no nav clip, 0 overlaps with actions, switcher or tabs. |

## Findings

- **M15 (major) · Normal-length Squad names get a 15–39 px blank gap before "›" on every page with ancestors, at every size.** The delta introduced this.
  - **Job hurt:** job 1/3 (orient). The main breadcrumb looks broken on the default path. At 4K the owner's own Squad reads "VibeSquad␣␣␣␣ › Desk › Worker", with a 23 px gap (`r7b/4kd-norm-worker.png`). The same gap shows at 1080 light and 720 dark and light (`1080l-norm-worker.png`, `720l-norm-worker.png`). Measured gaps at 1280: VibeSquad 23, Project A 39, IRL Flipper 36, SerbiseNow 21, Squadz Meet 15, VS 6 px. Long names have no gap.
  - **Cause:** `src/BoringAde.tsx:1359` sets `--crumb-w` to `label.length + 1` ch. In Plus Jakarta Sans at 17 px, 1ch (the "0" glyph) is 12.17 px, wider than an average letter, so the cap overshoots the real label width for any name shorter than about 11 characters. `src/boring.css:1669` applies that `min-width` even when nothing is squeezed, so the segment is always wider than its button.
  - **Fix (verified by injection at 1280):** set `--crumb-w` from the button's measured width, i.e. `${btn.scrollWidth}px` (a ref plus a layout effect keyed on the label, or canvas `measureText` plus 8 px padding). With that change, every name above has 0 gap, and the long name is unchanged: 130 px "Extremely Lo…", lane 298 px. Update the test regex at `test/boring-mode.test.mjs`.
  - **Files:** `src/BoringAde.tsx`, `test/boring-mode.test.mjs`. **Effort:** XS–S.

# Round 7c (delta: M15 fix, measured Squad crumb floor)

**Setup.** Throwaway merge of `d0e7732b` onto origin/master `fa089f41` in the unit worktree, aborted afterwards. Vite on port 5468, `?demo`, the same teams fixture and r7b drivers, and Chromium via `resolvePlaywright` + `findBrowser`. Every run launched (no SKIP), and page errors were 0 in every run. The merge **conflicts** in `src/BoringAde.tsx` on the crumb `<button>` line: master added `title={c.label}` and the branch added `ref`. For the review I resolved it by keeping both. The touched tests (`boring-mode`, `bor-b14b-overview`, `desk-nav-history`) pass 184/0 on that tree. Shots are in `r7c/`.

**Verdict at `d0e7732b`: PASS 0/0/0.** M15 is fixed.

| Item | Status | Evidence |
|---|---|---|
| **M15** Blank gap after normal Squad names | **Fixed** | 1280×720 dark and light. Seven names (VS, VibeSquad, Project A, Squadz Meet, SerbiseNow, IRL Flipper, the long name) on the Usage, Art lane and Desk worker pages. The worst segment-minus-button gap is 1 px, from rounding, where r7b measured 6–39 px. `--crumb-w` equals the measured width: VibeSquad 99, Project A 83, VS 31 px. The lane crumb gets the freed space back: Art lane is 329 px next to VibeSquad (306 in r7b). Shots: `1280d-VibeSquad-worker.png`, `1280l-VibeSquad-artlane.png`, `1280d-VS-artlane.png`. |
| **m14** Long Squad + long lane | Holds | 720 dark and light: "Extremely Lo… › Art Direction And Pixel Pipeline Lo… › Lead", 130 / 298 px, the same as r7b (`720d-long-artlane.png`, `720l-long-artlane.png`). |
| **m13** Desk worker | Holds | "Extremely Long Squad Name For The Ellipsis … › Desk › Worker". "Desk" is 49 px with no ellipsis (`720d-long-worker.png`). |
| 1080 / 4K@1.2 | Hold | VibeSquad is 99 px with a 99 px floor and no gap at 1080 light and 3200×1800 @1.2 dark (`1080l-norm-worker.png`, `4kd-norm-worker.png`). The long name shows in full at 1080 dark and 4K light. |
| Squad switch in-session | Clean | VibeSquad → long Squad → VS → VibeSquad → long → VibeSquad, on both Overview and lane pages. On the first painted frame after each click, the segment width equals the button width and `--crumb-w` belongs to the new name, so there is no stale floor (`switch-*.png`). |
| Theme toggle | Clean | Dark ↔ light in-session: widths and `--crumb-w` are unchanged, with no gap (`toggle-*.png`). |
| Tooltips / topbar | Hold | `title` equals the label, and `:hover` is true for the Squad and lane crumbs. Topbar height is 48 px (53 px on lane chat). Doc overflow 0, no nav clip, 0 overlaps. |

**Merge note (not a UX finding):** the branch needs the conflict above resolved before merging. Keep both the master `title={c.label}` and the branch `ref={i === 0 ? firstCrumbRef : undefined}`.
