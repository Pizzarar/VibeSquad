# UX review: usa-84 Routing tab (@usa, R2)

Date: 2026-12-12. Branch `usa-84-routing-tab-ui`, tip `669a6bc7`. Reviewer: UX Reviewer (worker).
Scope: re-check the R1 findings (`docs/UX_REVIEW_usa84_R1.md`, FAIL 0/2/6) against the r1 fix commit, then look for regressions on Overview and Providers. Normal/Boring mode.

**Verdict: FAIL 0/1/2** (0 critical, 1 major, 2 minor, plus 4 nits).

Seven of the eight R1 findings are fixed:
- M2 storms are fixed.
- m1, m2 and m4 (matrix and phone sticky labels) are fixed.
- m6, the tab-bar fade, is fixed: the overlay hides nothing, and the last tab is visible and tappable once scrolled to.
- m3, the log rows, is fixed on desktop.
- m5, the phone Providers table, no longer cuts the stale age, but it now breaks names and money mid-token (m2 below).

M1 is only half fixed:
- The header and the by-move summary now give real 7d counts, and they agree with the Providers detail.
- But with real data the log still contains **zero** all-capped rows, while its header says "18 all capped".
- The header's "newest 400" isn't true either. The list is two separately cut buckets, so the expanded list shows no plain failovers between 17h and 46h ago.

The server test that should guard this uses one soft row. Real data has 239.

## Method

- Real app (`dist/index.html?demo`, rebuilt from this worktree at `669a6bc7` with `UI_OVERLAP_REBUILD=1` through `scripts/ui-overlap/env.mjs` `ensureDist`) served from a local static server. Browser launched through `resolvePlaywright` + `findBrowser`. `/__vibesquad/providers/usage` was mocked. Every other `/__vibesquad/**` call was stubbed `{}`. Same harness as R1.
  - **live**: a fresh `getUsageAsync()` snapshot taken from **this branch's** server code. Routing keys are now `roleProvider7d, failovers, failoverTotals, reviewMatrix, reviewMatrix7d`. `failoverTotals.total7d` is 2499, with `byWhy` failover 2242 · soft 239 · all-capped 18. `failovers` has 400 rows: 200 failover, 200 soft, **0 all-capped**.
  - **live + recent storms**: the same snapshot with the 3 *oldest* storms moved to 1h, 2d and 6d ago. It checks the order and the 7d badge, because no real storm falls in the last 7d.
  - **fixture**: `test/fixtures/usage-providers.json`. It is used only to see the all-capped row styling, because the real list has none.
- Viewports: 1920x1080 light and dark, 3200x1800 light and dark (the owner's 4K at 120%), phone 390x844 (`isMobile`, touch) light and dark. Phone opened with the deep link `?usage=1&usageTab=routing`.
- Sequences:
  - Sidebar "Usage & workflows", then Overview, Providers, Routing.
  - On Providers: open Antigravity, then Close.
  - On Routing: "Show 380 older", then collapse. Use the keyboard (focus + Enter) on the matrix "Show all time" toggle.
  - On phone: scroll the grid sideways; scroll the tab bar to its end and back; tap the last tab (Lanes); tap Overview and Providers.
- Tab-bar checks were done by hit-testing (`elementFromPoint` at the last tab's right edge) and by reading the computed `::after` style, on desktop and on phone.
- The app-wide sequences (project A → B, Ctrl+J, Needs-you item, `?agent=`, workers, 10+ alerts) were not re-driven. This unit touches only the Usage screen, and the sidebar is unchanged in every shot.

## Status vs previous round (R1, FAIL 0/2/6)

| R1 item | Status now | Evidence |
|---|---|---|
| **M1** Log says "200 recorded" vs 2472 in 7d; hides all-capped | **Half fixed, still major.** The header now reads "newest 400 of 2499 (7d) · 18 all capped". The summary reads "Antigravity (Gemini) → Claude 2241 · … → Claude 229 (soft) · ran on Antigravity (Gemini) (capped) 18 · Claude → Antigravity (Gemini) 5 (soft) · +2 more". Both agree with the Providers detail ("5 in · 2470 out · 18 all-capped"; 2241 + 229 = 2470). **But the list has 0 all-capped rows, and "Show 380 older" still shows none.** "Newest 400" is wrong too; see M1 below. | `1080d-routing.png`, `1080d-log.png`, `1080d-log-expanded-end.png`, `1080d-detail-antigravity.png` |
| **M2** Storms oldest-first under an alarm badge | **Fixed.** Newest first, and each row shows the date with a relative age ("2026-12-12 (1h 0m ago)"). The badge counts 7d only ("3 in 7d · 45 older"). With no recent storm there is no badge, just "none in 7d (48 older, last 2026-11-29)". 11-30 03:38 UTC is 11-29 ET, which is correct. | `1080d-storms.png`, `st1080d-storms-recent.png`, `stpd-storms-recent.png` |
| **m1** Matrix: family ids, no diagonal | **Fixed.** The labels are Claude, Gemini, DeepSeek/OpenCode and Unknown. Rows and columns share one order, and the self-review cells sit at (1,1) and (2,2). "Unknown" has a hover line ("Merged before the implementer provider was recorded"). | `1080d-matrix-7d.png`, `1080d-matrix-all.png` |
| **m2** Matrix: no window | **Fixed.** The header reads "last 7 days · 235 reviewed units · 44% self-review". "Show all time" switches it to "all time · 1730 · 13%". The toggle works with Enter, keeps focus, and sets `aria-pressed`. | same |
| **m3** Log rows a tinted wall | **Fixed on desktop.** Rows have no fill, just a divider, and are capped at 960px. Only all-capped rows get a tint and a pink left bar (seen in the fixture). On phone, 20 rows are still 1770px tall (see nit). | `1080-log.png`, `1080d-log.png`, `fx1080d-log.png`, `p-log.png` |
| **m4** Phone matrix scrolls, loses labels | **Fixed.** The matrix fits (318 = 318, no scroll), and the headers wrap. Grid row labels are sticky (`th` left 36 = wrap left 36 after scrolling 151px). The grid's corner header still scrolls away; see m1 below. | `p-matrix.png`, `p-grid-right.png` |
| **m5** Phone Providers table cuts the stale age | **Stale age fixed, new break.** The table now fits (350/350), and "sampled 17h 45m ago" wraps in full. But `overflow-wrap: anywhere` splits names, headers and money mid-token; see m2 below. | `p-providers.png`, `pd-providers.png` |
| **m6** Phone: content shows through the tab-bar fade | **Fixed, and it doesn't block.** The mask is gone (`mask-image: none`). The overlay `::after` is a 28px gradient with `pointer-events: none`. When scrolled to the end, `.is-end` hides it: the last tab (Lanes) spans 310–370 in a bar ending at 370, and the hit test returns the tab. Tapping Lanes selects it (`usageTab=lanes`). On desktop all tabs fit (`is-end`, no overlay `content`), and the hit test returns the last tab. | `pd-tabbar-over-grid.png`, `p-tabbar-end.png`, `p-last-tab.png`, `1080-routing.png` |
| Overview fits 1080p and 4K with no scroll | **PASS** (scroller 1080/1080). The strip is unchanged from R1. | `1080-overview.png`, `1080d-overview.png`, `4k-overview.png` |
| Providers desktop (table, detail, Close focus) | **No regression.** | `1080-providers.png`, `1080d-detail-antigravity.png` |

## Invariants

- **Counts agree everywhere they're shown: one break left (M1).**
  - These agree:
    - Routing header total: 2499.
    - Summary: 2241 + 229 + 18 + 5 + 5 + 1 = 2499.
    - Providers detail: Antigravity out 2470, all-capped 18; Claude in 2476.
  - This doesn't: the header's "18 all capped" has no rows behind it.
- **Exactly one selected row:** OK. One `aria-selected` tab. On phone, tapping the last tab selects it and updates the URL.
- **Breadcrumb = view:** OK.
- **No page scroll sideways (phone):** OK (`scrollWidth` 390).
- **Nothing that explains WHY is truncated: broken.** The all-capped events are still unreachable (M1). On phone the Providers table breaks names and money mid-token (m2).

## Findings

### Major

#### M1 (R1 M1, narrowed) · The log promises "18 all capped" but shows none, and "newest 400" is not the newest 400
- **Job hurt:** Monitor ("which spawns ran capped, when, in which lane?"). The owner sees "18 all capped" in the header and "ran on Antigravity (Gemini) (capped) 18" in the summary. Clicking "Show 380 older" lists 400 rows and none of them is all-capped. The expanded list is also misleading:
  - Rows 1–200 are plain failovers from the last 17.3h.
  - Rows 201–400 are all soft, from 17.3h to 45.9h ago.
  - So between 17h and 46h ago the list looks soft-only, although plain failovers kept happening (2241 in 7d).
- **Evidence:**
  - Live snapshot: `failovers` holds 200 failover rows (oldest 17.3h) and 200 soft rows (oldest 45.9h). All 200 soft rows are older than the oldest failover row. There are 0 all-capped rows, while `failoverTotals.byWhy["all-capped"]` is 18.
  - Screenshots: `1080d-routing.png`, `1080d-log-expanded-end.png` (ends at "45h 58m ago … soft (near cap)").
- **Cause:**
  - `server/providers-catalog.mjs:4241` puts soft and all-capped in **one** 200-row bucket. Real traffic has 239 soft rows in 7d, so the 18 older all-capped rows are cut, which is exactly what r1 claimed to prevent.
  - `test/usage-routing-health.test.mjs:93-106` uses a single soft row, so it can't catch this.
  - `failoverHeaderText` (`src/usageHelpers.ts:1463`) prints the list length as "newest N".
- **Fix:**
  1. Server: give all-capped its own bucket, or keep every all-capped row in 7d (they're rare).
  2. Header: describe what is shown, e.g. "showing newest 20 · 2499 in 7d · 18 all capped". Or add kind chips (All / failover / soft / all capped), each listing that kind newest first. Then the 17–46h gap can't mislead.
  3. Test: add a case with more than 200 soft rows plus older all-capped rows.
- **Files:** `server/providers-catalog.mjs:4240-4242`, `src/usageHelpers.ts:1463-1467`, `src/UsageDashboard.tsx:676`, `test/usage-routing-health.test.mjs`. **Effort:** XS–S.

### Minor

#### m1 · Phone grid: after scrolling sideways, the "Claude" column header sits above the sticky role labels
- **Job hurt:** Monitor on phone. The row labels stay put (good), but the corner header "Role" is a plain `th[scope=col]` and scrolls away. Scrolled right, the first header cell over the role-name column reads "Claude", and the Claude values are hidden behind the sticky labels. A quick read pairs "Claude" with the role names.
- **Evidence:** `p-grid-right.png`.
- **Cause:** `src/styles.css:6738` makes only `th[scope="row"]` sticky.
- **Fix:** also make the first `thead th` sticky (`left: 0`, same background, `z-index: 2`) in both routing tables.
- **Effort:** XS.

#### m2 (R1 m5, new form) · Phone Providers table breaks names, headers and money mid-token
- **Job hurt:** Monitor on phone (reading spend per provider).
  - Names wrap as "Antigravit / y (Gemini)" and "OpenCod / e".
  - The headers read "To / da / y" and "$/u / nit".
  - Money splits across lines: "$4. / 58", "$2 / 09", "$0. / 86". "$4." over "58" can be read as two values.
  - The stale-age text, the R1 complaint, now wraps correctly.
- **Evidence:** `p-providers.png`, `pd-providers.png`.
- **Cause:** `src/styles.css:6741` sets `.usage-prov-table th, td { white-space: normal; overflow-wrap: anywhere; }` on every cell, numbers included.
- **Fix:** keep `white-space: nowrap` on `.num` cells and headers. Use `overflow-wrap: normal` (or `break-word`) for the name and limit text, so it wraps at spaces. If that still doesn't fit, drop the Status column text on phone (fold it into the name as a dot), or reuse the Overview strip rows as the phone picker (the R2 recommendation).
- **Effort:** XS.

### Nits

- **Phone log height.** 20 near-identical rows take 1770px on phone, so the matrix sits about two screens down. On phone, show the newest 5, or collapse runs of the same move ("×9 in 40m").
- **"+2 more" in the summary isn't reachable.** The hidden moves are "Claude → Claude 5 (soft)" and "Claude → Claude 1". They are self-moves the owner may want to question, and there's no title or expand. Show all moves when there are 6 or fewer, or put the rest in a `title`. The wording "ran on Antigravity (Gemini) (capped) 18" has a double parenthesis. "Antigravity (Gemini) capped-run 18" reads better.
- **Light-mode sticky labels.** On phone, the sticky row labels use `--well`, a strong mauve band in light mode. It's the same fill as the self-review cells, which weakens that highlight (the outline still marks it). Use `--panel` for the sticky labels.
- **Storms.** "2334 fan-out" is still unexplained (R1 M2 fix item 4). Older storms listed under recent ones use the same amber "STORM" pill. Mute the pill on rows older than 7d.

## Spec questions

- The usa-81 contract now has `failoverTotals`, which is good. It should also say how the list is bounded **per kind**. "Newest 200 overall plus every all-capped in 7d" is simpler to explain than two 200-row buckets (M1).

## Owner decisions

None needed. Every finding is a lane-level fix.

## Screenshots (`docs/ux-usa84-r2/`)

Live snapshot (this branch's server):
- Routing: `1080-routing.png`, `1080d-routing.png`, `4k-routing.png`.
- Log: `1080-log.png`, `1080d-log.png`, `1080d-log-expanded-end.png`, `4kd-log.png`.
- Matrix: `1080-matrix-7d.png`, `1080d-matrix-7d.png`, `1080d-matrix-all.png`.
- Storms: `1080d-storms.png`.
- Regression: `1080-overview.png`, `1080d-overview.png`, `4k-overview.png`, `1080-providers.png`, `1080d-detail-antigravity.png`.
- Phone (p = light, pd = dark): `p-routing.png`, `pd-routing.png`, `p-grid-right.png`, `p-tabbar-over-grid.png`, `pd-tabbar-over-grid.png`, `p-tabbar-end.png`, `p-last-tab.png`, `p-log.png`, `p-matrix.png`, `pd-matrix.png`, `p-providers.png`, `pd-providers.png`, `pd-overview.png`.

Live + recent storms: `st1080d-storms-recent.png`, `stpd-storms-recent.png`.

Fixture (all three failover kinds): `fx1080d-log.png`, `fx1080-log.png`.
