# UX review: usa-82 tab shell (@usa, R1)

Date: 2026-12-12. Branch `unit-usa-82-tab-shell`, tip `84174c64`. Reviewer: UX Reviewer (worker).
Scope: the Usage dashboard's collapses replaced by 6 tabs (Overview | Providers | Routing | Quality | Cost | Lanes) under the Squad filter. Providers tab and the Overview providers strip are intentional placeholders (usa-83).

**Verdict: FAIL 0/3/8** (0 critical, 3 major, 8 minor).

## Method

- Real app (`index.html?demo`, vite dev on :5233 from this worktree), Boring/Normal mode, usage API mocked with the worker's fixture (`~/.cache/usa3/export5.json`); every other `/__vibesquad/**` call stubbed `{}`. Playwright scripts: `~/.cache/vs-test-tmp/usa-82-ux/pass{1,2,3}.mjs`.
- Viewports: 3200x1800 and 1920x1080, light and dark; phone 390x844 (`isMobile`, `?usage=1`).
- Driven: every tab at each size, keyboard (ArrowLeft/Right, Home/End, Tab out), Back/Forward, reload, leave and come back, phone tab bar sideways scroll and tap.
- Not driven: the app-wide standard sequences (project A→B, Ctrl+J, Needs-you, `?agent=`, expand two projects, 10+ alerts). This unit only touches the Usage screen, and the sidebar and chat in the shots match master.
- No previous `@usa` UX round exists, so there is no status table. This is the baseline.

## Invariants (Usage screen)

| Check | Result |
|---|---|
| Counts agree where repeated | OK: 126 loops / 1136 storms match on Routing (badges), Cost (Roles header) and Lanes (Lane breakdown header). The 1st-try PASS figures differ (50% last-10, 58% savings, 61/55/59% burst) but each has its own label. |
| Exactly one selected tab | OK: `aria-selected` on exactly one tab, roving `tabindex` 0/-1 (`src/UsageDashboard.tsx:1083-1100`) |
| Breadcrumb = screen | OK while on Usage ("Escape From Idle › Usage & workflows"). **Breaks after Back** (M1). |
| Nothing that explains WHY is truncated | OK: notes under the quality and burst tables wrap in full. |

## Findings

### Major

**M1 · Desktop Back after a tab click leaves Usage, and every tab click leaves a dead Back entry.**
- Job hurt: 2 (monitor). Back is the owner's undo for navigation.
- Evidence: `pass3` d0→d2. On Usage at `?team=efi`, click Cost → `?team=efi&tab=cost`. Back → `?team=efi`, crumb "Escape From Idle › Overview" (the project page), no tablist (`docs/ux-usa-r1/back-after-cost.png`). After Cost → Routing → Quality, three Backs give three project-page landings that look identical. Reload on `?tab=routing` also lands on the project page.
- Cause: `pickTab` pushes history (`src/UsageDashboard.tsx:421`). The desktop Usage screen is not in the URL, though. On popstate, `BoringAde` re-derives the mode from the URL (`src/BoringAde.tsx:648-677`, `boringLandingFromUrl`). It has no usage mode, so it falls through to `setMode("project")`. `?tab=` is also the project page's own key (`TAB_FROM_URL`, `src/BoringAde.tsx:55`; `CommandPalette.tsx:60`).
- Phone is fine: `?usage=1` is routed, and Back walks lanes → overview → out (`pass3` p3-p5).
- Fix: either (a) make desktop Usage URL-addressable (`?view=usage` or reuse `?usage=1`), teach `boringLandingFromUrl` a usage mode, and rename the param to `?utab=` so it can't collide with the project tabs; or (b) on desktop, `replaceState` instead of `pushState` until (a) lands. (a) also fixes reload.
- Files: `src/UsageDashboard.tsx`, `src/usageHelpers.ts:1270-1284`, `src/BoringAde.tsx`, `src/pinFocusLogic.ts:158`. Effort: S for (b), M for (a).

**M2 · Phone: limit windows (the lane's main goal) dropped below the fold, and the Perfection bar sits between the tabs and every tab's content.**
- Job hurt: 2 (check caps from the phone).
- Evidence: `docs/ux-usa-r1/p-usage-overview.png`. Order is tabs, "Workflows & Perfection" bar, Bug and perfection inbox, then the first limit card at y≈455 of 844. Only one card shows above the fold. Before this unit, phone CSS put limits right under the Squad filter (`.usage-limits { order: -1 }`). On Lanes (`p-usage-lanes.png`) the same Perfection bar takes about 80px between the tab bar and the table.
- Cause: `src/styles.css:5954` replaced the limits' `order: -1` with `.usage-tabs { order: -2 }`. The limits now live inside `.usage-tabpanel`, so nothing orders them. `AngelBezel` renders before the tablist (`src/UsageDashboard.tsx:1062`) and lands after it on phone. The comment at `styles.css:5952` still describes the old order.
- Fix: `.phone-usage-body .usage-tabpanel .usage-limits { order: -1 }` (the tabpanel is already a flex column). On phone, either render `AngelBezel` only on Overview or give it `order: 1` after the tabpanel. Update the comment.
- Files: `src/styles.css`, `src/UsageDashboard.tsx`. Effort: XS.

**M3 · The tab bar scrolls away on long tabs, so changing tabs means scrolling back up.**
- Job hurt: 2. It also works against the plan's stated goal of "fewer clicks/scrolls".
- Evidence: `.boring-dashboard-wrap` scroll heights at 1080p: Quality 1852px, Cost 4250px, Lanes 6151px. After scrolling Lanes to the plan drilldown, the tablist sits at top −2740px (`pass2` "tabsVisibleAfterScroll"; `docs/ux-usa-r1/lanes-scrolled.png`). On phone, Lanes is 7120px tall and the tabs sit at −1883px. Tab switches do reset the scroll to the top (phone check: `scrollAfterSwitch 0`).
- Cause: `.usage-tabs` is `position: static` (`src/styles.css:6945`).
- Fix: `position: sticky; top: 0; z-index` with the panel background, on `.usage-tabs` inside `.boring-dashboard-wrap` and `.phone-usage-body`. The Squad filter can scroll away; the tabs stay.
- Files: `src/styles.css`, `src/boring.css`. Effort: XS.

### Minor

**m1 · Focus ring is invisible in dark and barely visible in light.**
- Evidence: `focus-arrowd.png` vs `focus-arrow.png`. Dark: the `:focus-visible` outline is `rgb(155,114,232)`, exactly the selected tab's background (`pass2` infod/arrowRightd). Light: a lavender ring on a purple fill. Roving focus always sits on the selected tab, so the ring never lands on a neutral pill.
- Fix: in Boring, add a 2px `--text` outline with a 2px offset (or an inner ring in `--on-accent`) on `.usage-tab:focus-visible`. Files: `src/boring.css:2560-2562`. XS.

**m2 · "Roles, Loops & Storms" header on Cost lists loops and storms that live on Routing.**
- Evidence: the Cost tab's last panel reads "Roles, Loops & Storms · coord 35% / exec 65% · 126 loops · 1136 storms" but shows only the role split. The loop and storm lists are under Routing.
- Cause: `rolesSummary` (`src/usageHelpers.ts:550-553`), used at `src/UsageDashboard.tsx:652`.
- Fix: rename to "Roles · coord 35% / exec 65%". Optionally link "126 loops →" to the Routing tab. XS.

**m3 · Related views are split across tabs.**
- Plans: completion is on Quality, drilldown on Lanes.
- Long turns: "Lead turns > 80" is inside Efficiency on Cost; "Long turns by lane × role" is on Lanes.
- Autonomy & Dogfood (a per-Squad table) is on Lanes.
- Quality metrics sit on Cost: 1st-try PASS and rev rounds lead the Efficiency strip.
- An owner scanning for "how are plans going" or "who is looping" has to visit two tabs. Grouping I'd expect:
  - Quality: quality by model, burst, plan completion and drilldown.
  - Lanes: lane breakdown, long turns.
  - Routing: ready time, loops/storms.
  - Cost: efficiency floor, savings, profiles, roles.
- Files: `src/UsageDashboard.tsx:1113-1116`. S.

**m4 · Tabs look like a second row of filter chips.**
- The Boring override strips the tab shape (top radius, baseline rule, inset bar) and gives every pill the same `--panel-hi` fill (`src/boring.css:2560-2561`), so tabs and Squad pills are one visual family.
- Tabs and Squad pills also mark "selected" differently: the selected tab is filled accent, the selected Squad pill ("All Squads") is just bold. The tabs read as stronger than the filter that scopes them.
- The plan's "light Hypnospace touch on the tab bar" is absent in Boring.
- Fix: keep the baseline rule plus a 2px accent underline on the selected tab, or similar, so tabs read as navigation and pills as filters. Art Direction owns the Hypnospace touch. XS-S.

**m5 · 4K: limit cards wrap 5+1 with one orphan card.**
- Evidence: `4k-overview.png`. The dashboard is capped at 1600px (`src/boring.css:553`) and the grid is `minmax(220px,1fr)` (`src/styles.css:3975`), so 6 windows give a lone Claude 5H card on row 2 even at 3200px. At 1080p it is the same 5+1.
- Fix: `minmax(180px,1fr)`, or group per provider (usa-83 may do this). XS. Pre-existing, but Overview is now the first screen.

**m6 · Leftover collapses inside tabs follow stale localStorage.**
- Lane breakdown and Implementer/Profile comparison are still `<details>` with `defaultOpen` (`src/UsageDashboard.tsx:710,755`). Anyone with `vs.usage.open.lanes=0` / `profiles=0` from the old collapses opens the Lanes or Cost tab to a closed header.
- Fix: make them `Panel`s, or ignore the old keys (e.g. rename the key id). XS.

**m7 · Phone tab bar clips "Cost" with no overflow cue.**
- At 390px the bar is 440px wide inside a 350px clip. "Co|" is cut (`p-usage-overview.png`) and there is no edge fade. Tapping Lanes does scroll it into view (`pass3` p1), which is good.
- Fix: a right-edge mask fade while `scrollLeft < max`. XS.

**m8 · The Squad filter takes two full rows above the tabs at every desktop size.**
- 23 chips wrap to 2 rows (~72px) at 1080p and at 4K inside the 1600px cap (`1080-overview.png`), and push the tabs to y=277.
- Pre-existing, but it eats the space this unit is meant to save. See Owner decision 2.

## What works

- ARIA tablist is correct: `role=tablist/tab/tabpanel`, `aria-controls`, `aria-labelledby`, roving tabindex. Arrow, Home and End move and select. Tab from the bar goes to the panel.
- Selected-state contrast is good: light white on `#6d4bc9` ≈ 6.0:1; dark `#14111c` on `#9b72e8` ≈ 5.3:1.
- The last tab persists via `vs.usage.tab` across leave and return. Unknown `?tab=bogus` falls back cleanly.
- 1080p Overview fits without scrolling (bottom at y≈930 with the placeholder). Re-check once usa-83 fills the providers strip.
- Phone: 44px tap targets, sideways tab scroll, Back walks tabs then exits (`?usage=1` route).

## Owner decisions

1. **What comes first on Overview: the Bug and perfection inbox or the limit windows?** Today the inbox (115px even when empty, "no inbox cards yet") sits above the limit cards; the old layout had the same order. **Recommend:** limits first, inbox below (or collapsed to one line when empty), since limit windows are the lane's stated main goal. Alt: keep the current order.
2. **Squad filter form.** **Recommend:** a single-row control (a dropdown, or one scrolling chip row like on phone) to free about 40-70px above the tabs. Alt: keep the two wrapping rows.
3. **Should desktop Usage be URL-addressable (reload and Back stay on Usage)?** This is fix M1(a). **Recommend:** yes, with its own `?utab=` key. Alt: `replaceState` only (M1(b)): the tab is remembered via localStorage, and Back exits Usage in one step.

## Inbox cards (for @usa)

- M1 desktop Back/tab history, M2 phone order and Perfection bar, M3 sticky tab bar.
- m1-m8 as above. m4's Hypnospace touch goes to Art Direction.
