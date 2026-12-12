# UX review: usa-84 Routing tab (@usa, R3)

Date: 2026-12-12. Branch `usa-84-routing-tab-ui`, tip `f6f8568a`. Reviewer: UX Reviewer (worker).
Scope: re-check the R2 findings (`docs/UX_REVIEW_usa84_R2.md`, FAIL 0/1/2) against the r2 fix commit, then look for regressions on Overview, Providers and the tab-bar fade. Normal/Boring mode.

**Verdict: PASS 0/0/3** (0 critical, 0 major, 3 minor, plus 4 nits).

All three R2 findings are fixed:
- **M1:** the log now carries all 18 real all-capped rows, and the totals agree everywhere.
- **m1:** on phone, the "Role" corner and the role names stay put when the grid scrolls sideways.
- **m2:** the phone Providers table no longer breaks names, statuses or money mid-word, and the stale age is visible.

Three minor issues are left, and none of them hides data:
1. The log header says "Showing 418" while 20 rows are on screen.
2. Scrolled to its money columns, the phone Providers table loses the provider names.
3. The expanded log still has an unmarked seam where plain failovers stop at 17h. This is a leftover from R2 M1.

## Method

- **Harness:** the same as R1/R2.
  - The app is the real `dist/index.html?demo`, rebuilt from this worktree at `f6f8568a` (`UI_OVERLAP_REBUILD=1` through `scripts/ui-overlap/env.mjs` `ensureDist`) and served from a local static server.
  - Chromium is launched with `resolvePlaywright` + `findBrowser`.
  - `/__vibesquad/providers/usage` is mocked. Every other `/__vibesquad/**` call is stubbed `{}`.
- **Data:**
  - **live**: a fresh `getUsageAsync()` snapshot from **this branch's** server code. `failoverTotals.total7d` is 2503, with `byWhy` failover 2246 · soft 239 · all-capped 18.
    - `failovers` has **418** rows: 200 failover (newest 2m, oldest 17.2h), 200 soft (21.8h–46.1h) and **18 all-capped** (5.3d–5.7d).
    - The server returns them newest first.
  - **fixture**: `test/fixtures/usage-providers.json`, used to check the styling of all three kinds.
- **Viewports:**
  - 1920x1080, light and dark.
  - 3200x1800, light and dark (the owner's 4K at 120%).
  - Phone 390x844 (`isMobile`, touch), light and dark. The phone is opened by deep link (`?usage=1&usageTab=routing`).
- **Sequences:**
  - Desktop: from the sidebar, "Usage & workflows", then Overview, Providers, open Antigravity, Close, Routing.
  - Log: "Show 398 older", jump to the soft seam and then the first all-capped row, then collapse.
  - Matrix: "Show all time" with the keyboard.
  - Phone grid: scroll sideways to 50% and 100%.
  - Phone tab bar: scroll to the end, back to the start, then tap the last tab (Lanes).
  - Phone Providers table: scroll sideways to 50% and 100%, then open Antigravity.
- **Measurements** (DOM, not just pixels):
  - Header boxes against the sticky corner's box.
  - `elementFromPoint` hit tests on the sticky corner and the role label.
  - A line count for every Providers table cell, from text-node client rects.
  - Which cells are fully inside the scroller at each scroll position.
  - The tab-bar `::after` state.
  - `document.scrollWidth`.
- **Not re-driven:** the app-wide sequences (project A → B, Ctrl+J, Needs-you, `?agent=`, workers, 10+ alerts). This unit touches only the Usage screen, and the sidebar is unchanged in every shot.
- **Errors:** no page errors in any run.

## Status vs previous round (R2, FAIL 0/1/2)

| R2 item | Status now | Evidence |
|---|---|---|
| **M1** The log says "18 all capped" but shows none; "newest 400" is untrue | **Fixed.** <br>• Expanded, the list holds 418 rows: 200 failover, 200 soft, **18 all capped**. All 18 are at the bottom with the pink bar and tint (5d–6d ago). <br>• The header reads "Showing 418 of 2503 (7d) · 18 all capped", and the false "newest" claim is gone. <br>• The totals agree: header 2503 = summary 2245+229+18+5+5+1, and the Providers detail shows "5 in · 2474 out · 18 all-capped" (2245+229 = 2474). <br>• Two leftovers: "Showing 418" is wrong while collapsed (new m1), and the per-kind seam is still unmarked (m3). | `1080d-log-allcapped.png`, `1080d-log-expanded-end.png`, `1080d-log.png`, `1080d-detail-antigravity.png` |
| **m1** Phone grid: "Claude" header sits over the sticky role labels | **Fixed.** <br>• `th.usage-routing-corner` is `position: sticky`, `z-index: 2`. Scrolled 76px and 151px, the corner stays at left 36–123, the same box as the role labels. <br>• Hit tests at the corner and at a role label return the corner and the label. The Claude and Antigravity headers pass *under* the corner. <br>• Seen at 50% and 100% scroll, light and dark, with no overlap. | `p-grid-mid.png`, `p-grid-end.png`, `pd-grid-mid.png`, `pd-grid-end.png` |
| **m2** Phone Providers table breaks names and money mid-token | **Fixed.** <br>• Only two cells wrap, both at spaces: "100% · weekly · / sampled 17h / 53m ago" and "capped / cli cap". Every other cell is one line. <br>• Names ("Antigravity (Gemini)", "OpenCode"), headers ("Today", "$/unit") and money ("$4.58", "$0.86", "$213") are whole. <br>• Scrolled to the end, "$4.58" is fully inside the scroller. <br>• The stale age "sampled 17h 53m ago" is visible (left 280, right 388 of 390). <br>• New side effect: the names scroll away when the money is shown (new m2). | `p-providers.png`, `p-providers-mid.png`, `p-providers-end.png`, `pd-providers.png`, `pd-providers-end.png` |
| Overview fits 1080p and 4K, no scroll | **PASS** (scroller 1080/1080). | `1080-overview.png`, `1080d-overview.png`, `4k-overview.png` |
| Providers desktop (table, detail, Close) | **No regression.** All 8 columns show on one line each at 1080. | `1080-providers.png`, `1080d-providers.png`, `1080d-detail-antigravity.png` |
| Phone Overview and Providers detail | **No regression.** No page scroll sideways (`scrollWidth` 390). The detail lists every field in full. | `p-overview.png`, `pd-overview.png`, `pd-detail-antigravity.png` |
| Tab-bar fade (R1 m6) | **No regression.** <br>• Desktop: `is-end`, no overlay, and the hit test at the last tab returns Lanes. <br>• Phone at start: a 28px `::after` fade over "Cost". <br>• Phone at end: `is-end`, the `::after` is `display: none`, Lanes spans 310–370 in a bar ending at 370, and the hit test returns Lanes. <br>• Tapping Lanes selects it and sets `usageTab=lanes`. `mask-image: none`. | `p-tabbar-start.png`, `p-tabbar-end.png`, `pd-tabbar-over-grid.png` |
| Matrix (R1 m1/m2) | **No regression.** <br>• 7d: 235 reviewed units, 44% self-review, with the diagonal at (1,1) and (2,2). <br>• All time: 1730 units, 13% self-review. <br>• Enter on the toggle keeps focus and sets `aria-pressed=true`. <br>• On phone the matrix fits (318/318). | `1080d-matrix-7d.png` |

## Invariants

- **Counts agree everywhere they're shown: one wording slip (m1).**
  - The totals agree: 2503 in the header and the summary, and 18 all capped in the header, the summary and the Providers detail.
  - The header's "Showing 418" counts the loaded list, not the rows on screen (20).
- **Exactly one selected tab:** OK, on desktop and phone.
- **Breadcrumb = view:** OK.
- **No page scroll sideways on phone:** OK (390 on Routing, Overview, Providers and the detail).
- **Nothing that explains WHY is truncated:** OK.
  - The stale age, the status reason ("cli cap"), the all-capped rows and the Providers detail are all whole.
  - The phone Providers name column scrolls out of view (m2), but it isn't truncated.

## Findings

### Critical
None.

### Major
None.

### Minor

#### m1 (new) · The collapsed log header says "Showing 418" with 20 rows on screen
- **Job hurt:** Monitor ("how many capped runs, and where are they?").
  - The owner reads "Showing 418 of 2503 (7d) · 18 all capped" over a list of 20 plain failovers. None of the 18 all-capped rows are in view.
  - To reach them, the owner must click "Show 398 older" and scroll past 400 rows (`1080d-log-allcapped.png` is at the very bottom).
  - The numbers do reconcile (20 + 398 = 418), but "Showing" names the wrong count.
- **Evidence:**
  - `1080d-log.png` and `4k-routing.png`: the header says "Showing 418", 20 rows are visible, and the button says "Show 398 older".
  - The fixture shows the same pattern: "Showing 26 of 140", 20 rows.
- **Cause:** `src/UsageDashboard.tsx:676` passes `foTotal` (the full list length) to `failoverHeaderText` (`src/usageHelpers.ts:1463`), not the number of visible rows.
- **Fix:**
  1. Pass the visible count: collapsed reads "Showing 20 of 2503 (7d)", expanded reads "Showing 418 of 2503 (7d)".
  2. Better, make "18 all capped" a link or chip that expands the list and scrolls to the first all-capped row. This also covers m3.
- **Files:** `src/UsageDashboard.tsx:676`, `src/usageHelpers.ts:1463-1467`, `test/usage-routing.test.mjs` (header asserts). **Effort:** XS.

#### m2 (new, side effect of the R2 m2 fix) · Phone Providers table: money columns appear only after the names have scrolled away
- **Job hurt:** Monitor on phone ("what did each provider cost?").
  - The table is now 471px wide in a 350px scroller.
  - At scroll 0, Today and $/unit are off-screen behind the fade.
  - Scrolled to the end (121px), the Provider column is gone. The rows show "capped · 100% · weekly · … · $0 · $4.58" with no name. The owner has to remember the row order, or read the identity off the status and limit text.
  - The Routing grid already fixed this pattern with a sticky first column.
- **Evidence:** `p-providers.png` (money off-screen), `p-providers-end.png` and `pd-providers-end.png` (no name column). The fully-visible-cell probe at scroll end lists Status, Nearest limit, Today and $/unit, but no names.
- **Cause:** `src/styles.css:6741` makes every Providers cell `nowrap`. That is right for money, but the name cell is not sticky, unlike `.usage-routing-table th[scope="row"]` at `:6738`.
- **Fix:**
  1. Make the Provider cell sticky (`left: 0`, `--panel` background, `z-index: 1`), and let it wrap at spaces ("Antigravity / (Gemini)"). That also saves about 40px.
  2. Or, on phone, fold Status into the name cell as a coloured pill under the name, so Today and $/unit fit without scrolling.
- **Files:** `src/styles.css:6740-6742`, `src/UsageDashboard.tsx` (Providers table row). **Effort:** XS.

#### m3 (R2 M1 leftover, downgraded) · The expanded log has an unmarked seam: plain failovers stop at 17h, soft at 46h
- **Job hurt:** Monitor ("when did failovers happen?").
  - Expanded, the list runs:
    - plain failovers down to "17h 14m ago" (`1080-log-seam.png`);
    - then only soft rows from "21h 47m ago" to "46h 5m ago";
    - then all-capped rows at 5d–6d.
  - A reader scrolling down sees failovers "stop" at 17h, although about 2046 more plain failovers happened in the 7d window.
  - Since R2, the header no longer claims "newest", so this is no longer a false statement. It is still a misleading picture, so it is minor.
- **Evidence:**
  - `1080-log-seam.png`.
  - The run sequence from the DOM: failover rows 0–199, soft rows 200–399, all-capped rows 400–417.
- **Cause:** `server/providers-catalog.mjs` cuts each kind to its own 200-row bucket (all-capped kept in full). The client then merges them by time, so the seam isn't visible.
- **Fix:** add kind chips over the list (All / Failover 2246 / Soft 239 / All capped 18). Each chip lists that kind newest first, with its own "showing N of M". The "All" view could insert a divider row at the seam ("older plain failovers not loaded · 2046 more in 7d"). The chips also make m1's all-capped jump one tap.
- **Files:** `src/UsageDashboard.tsx:676-700`, `src/usageHelpers.ts` (`failoverLogRows`). **Effort:** S.

### Nits (carried from R2, unchanged)
- **Phone log height:** 20 rows still take most of two screens on phone (`p-log.png`).
- **Summary wording:**
  - "+2 more" in the move summary has no title or expand, and it hides "Claude → Claude 5 (soft) · Claude → Claude 1".
  - "ran on Antigravity (Gemini) (capped)" has a double parenthesis, in the summary and on every all-capped row.
- **Light-mode sticky labels:** on phone, the sticky labels and corner use `--well` (mauve, `rgb(220,203,215)`). It is the same fill as the self-review cells (`p-grid-mid.png`, `p-tabbar-start.png`). Use `--panel`.
- **All-capped timestamps:** all 18 rows read "5d ago" / "6d ago", which can't be told apart. For rows older than 24h, show the date and time in ET ("12-06 6:12 PM ET") or put it in a `title`.

## Spec questions

- **Failover list contract.** The usa-81 contract should state the list contract that now exists: "newest 200 per kind, all all-capped in 7d". It should also say how the UI shows that the list has per-kind cuts (see m3). Kind chips are the simplest way to keep "showing N of M" honest per kind.

## Owner decisions

None needed. Every finding is a lane-level fix.

## Screenshots (`docs/ux-usa84-r3/`)

All shots use the live snapshot from this branch's server, unless marked as fixture.
- **Routing:** `1080-routing.png`, `1080d-routing.png`, `4k-routing.png`, `4kd-routing.png`.
- **Log:**
  - `1080d-log.png`, `4k-log.png` (collapsed header).
  - `1080-log-seam.png` (failover → soft seam).
  - `1080d-log-allcapped.png`, `1080d-log-expanded-end.png` (the 18 all-capped rows).
  - `fx1080d-log.png` (fixture: all three kinds).
- **Matrix:** `1080d-matrix-7d.png`.
- **Regression (desktop):** `1080-overview.png`, `1080d-overview.png`, `4k-overview.png`, `1080-providers.png`, `1080d-providers.png`, `1080d-detail-antigravity.png`.
- **Phone** (p = light, pd = dark):
  - Routing: `p-routing.png`, `pd-routing.png`.
  - Grid scrolled sideways (m1): `p-grid-mid.png`, `p-grid-end.png`, `pd-grid-mid.png`, `pd-grid-end.png`.
  - Log: `p-log.png`.
  - Providers scrolled sideways (m2): `p-providers.png`, `p-providers-mid.png`, `p-providers-end.png`, `pd-providers.png`, `pd-providers-end.png`.
  - Tab-bar fade: `p-tabbar-start.png`, `p-tabbar-end.png`, `pd-tabbar-over-grid.png`.
  - Overview and detail: `p-overview.png`, `pd-overview.png`, `pd-detail-antigravity.png`.
