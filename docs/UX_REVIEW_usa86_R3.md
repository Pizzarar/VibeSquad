# UX review: usa-86 usage polish (@usa, R3)

Date: 2026-12-12. Branch `usa-86-usage-polish`, tip `101b3162`. Reviewer: UX Reviewer (worker).
Scope: a focused re-check of `docs/UX_REVIEW_usa86_R2.md` (PASS 0/0/3) after the r2 fix commit. That commit fixes R2's three minors plus a code-review major on the sticky column backdrop. I checked the sticky columns, the edge, the scroll fade and the all-time matrix on phone, then did a quick regression pass on Overview, Providers and Routing at 1080p and 4K. This was not a full re-audit.

**Verdict: FAIL 0/1/0** (0 critical, 1 major, 0 minor, plus 2 nits).

- **All three R2 minors and the sticky-backdrop major are fixed.** Every check passes in all four phone combos (Boring and Fun, light and dark):
  - The sticky cells match the surface behind them.
  - The edge line draws.
  - Tables that fit show no fade.
  - "336" shows whole.
- **New major (M1), a side effect of the m1 fix:** the phone wrap rule for row labels also applies to the Role × provider grid. Every Role label now breaks mid-word: "pre / - / che / ck", "impl / eme / nt", "brai / nst / orm". The grid is 25% taller, and nothing recovers the labels. The fix is one selector (XS).

## Method

- **Harness:** the usa-84/86 harness, pointed at this worktree.
  - The app is the real `dist/index.html?demo`, rebuilt from `101b3162` (`UI_OVERLAP_REBUILD=1` through `scripts/ui-overlap/env.mjs` `ensureDist`) and served from a local static server.
  - Chromium is launched with `resolvePlaywright` + `findBrowser`.
  - `/__vibesquad/providers/usage` is mocked. Every other `/__vibesquad/**` call is stubbed `{}`.
  - Transitions and animations are off before reading colours.
- **Data:** a fresh `getUsageAsync()` snapshot from **this branch's** `server/providers-catalog.mjs`.
  - `failoverTotals.total7d` is 2520.
  - `reviewMatrix7d` matches R2: 236 units, 44% self-review, 64 reviewer unknown.
  - All time adds the `dsp` (DeepSeek/OpenCode) writer row, with Claude × Unknown = 336.
- **Vibes:** set through the real pref (`app.vibe`), and the theme through `app.theme`.
  - "Psycho" is the label of the `fun` vibe (`src/prefs.ts:114`), so the Fun runs are the Psycho runs. The brief's five combos are four distinct renders.
- **Phone, 390x844** (`isMobile`, touch), with Boring and Fun each in light and dark. Per table (Providers, Routing grid, matrix 7d, matrix all time) I recorded:
  - (a) the computed sticky `background`, the first opaque ancestor behind the wrap, and the resolved `--usage-tbl-bg`;
  - (b) a pixel inside the sticky cell against a pixel of the surface just outside the wrap;
  - (c) **a fade-only render**: the table is set to `visibility: hidden`, the wrap's own background is shot, and the left and right 30px are compared with the middle (largest channel difference). This isolates the scroll cue from the cell content;
  - (d) a pixel scan across the sticky cell's right edge, at rest and scrolled 80px;
  - (e) the wrap's `scrollWidth`/`clientWidth`, and each Unknown cell's text right edge against the wrap's right edge.
- **Desktop:**
  - 1920x1080 and 3200x1800 (the owner's 4K at 120%), Boring light and dark.
  - Overview, then Providers, then Routing, then "Show all time" with the keyboard.
  - Measured page `scrollWidth`, clipped elements, the matrix headline and cells, and the sticky computed style.
- **Errors:** no page errors in any run (8 contexts).

## Status vs R2

| R2 item | Status now | Evidence |
|---|---|---|
| **m1** Phone all-time matrix 335/318, "336" cut to "33" | **Fixed.** <br>• All time: wrap 318/318 in Boring, 322/322 in Fun. "DeepSeek/OpenCode" wraps to 2 lines in a 90px label column. <br>• The Unknown column text ends at x=346, the wrap at 354: "336", "16", "62" and "49" are whole. <br>• 7d still fits (318/318). | `p-boring-light-mxall-rest.png`, `p-boring-dark-mxall-rest.png`, `p-fun-light-mxall-rest.png`, `p-fun-dark-mxall-rest.png`, `p-*-mx7d-rest.png` |
| **m2** Sticky edge never painted | **Fixed.** The `::after` draws, and pixel scans show it at rest and scrolled: <br>• Boring light Providers: 247 → **218,214,206** (line) → 210 → 216 → 221 → … → 247 over 8px. <br>• Boring dark: 18 → **43,43,56** → 55 → 49 → 43. <br>• Fun light grid: 220 → **176,146,167** → 190. <br>• Fun dark grid: 7 → **84,66,138** → 46 → 41. <br>• The same line is on the Routing grid, the matrix label column and the corner in every combo. | `zoom-p-boring-light-prov-edge.png`, `zoom-p-boring-dark-prov-edge.png`, `p-*-prov-scrolled.png`, `p-*-grid-scrolled.png` |
| **m3** False fade on tables that fit; Routing labels on the page grey | **Fixed.** <br>• **Fade-only render:** both 7d and all-time matrices show edge differences of 4–6 levels (left and right) in every combo, which is noise, not a band. R2 measured a 28px grey band. <br>• Overflowing tables still cue correctly: 38–52 levels on the side with hidden content, and back to 4–6 at the end. <br>• **Sticky = surface, computed and painted.** Boring Routing is 255,255,255 on the 255 panel (light) and 22,22,29 on 22,22,29 (dark). Boring Providers is 247,246,243 / 18,18,24 on the page. Fun Routing is 220,203,215 / 7,4,15 on `--well`. | `p-*-mx7d-rest.png`, `p-*-grid-rest.png` |
| Code-review major: sticky backdrop per surface | **Fixed.** <br>• `--usage-sticky-bg` resolves to the real surface everywhere I measured. <br>• In Fun, Providers is `--panel-hi` = the dashboard base: 214,194,208 light, 51,37,92 dark. The R2 n5 dark block (20,12,38 on 51,37,92) is gone. <br>• The dashboard's pixel-art dither (`bg-panel-*.png`) only shows in the band at the top. Below it, the sticky column and the cells are the same flat purple (nit n1). | `p-fun-dark-prov-rest.png`, `zoom-p-fun-dark-prov-sticky.png`, `p-fun-light-prov-rest.png` |
| Overview, Providers, Routing, 1080 and 4K | **No regression.** <br>• Page `scrollWidth` equals the viewport. No clipped visible text; the only "clipped" elements are the screen-reader captions (`.usage-sr`). <br>• Sticky cells are `position: static` with no `::after` on desktop, so the phone rules don't leak. <br>• Matrix headline: 7d "236 reviewed units · 44% self-review · 64 reviewer unknown"; all time "1731 · 12% · 463", with 336 whole. <br>• Strip and Providers rows are unchanged from R2. | `1080-overview.png`, `1080d-overview.png`, `4k-overview.png`, `1080-providers.png`, `1080d-providers.png`, `4kd-providers.png`, `1080-routing.png`, `1080d-routing.png`, `4kd-routing.png`, `*-matrix-all.png` |
| Phone page width | **OK.** `document.scrollWidth` is 390 in all four combos. | — |

## Invariants (focused)

- **Counts agree:** OK. Matrix headline = outlined cells / total, and "reviewer unknown" = the Unknown column's sum. Both hold for 7d and all time on phone and desktop.
- **Exactly one selected tab:** OK.
- **No sideways page scroll on phone:** OK.
- **Nothing that explains WHY is truncated:** **broken by M1.** The Role labels are the row identity of the routing grid, and they are now split mid-word.

## Findings

### Critical
None.

### Major

#### M1 (new, regression from the r2 m1 fix) · Phone Routing grid: every Role label breaks mid-word, and the grid grows 25% taller
- **Job hurt:** Routing on phone ("which roles run on which provider, at what cost?"). R2 showed "pre-check", "art-director" and "brainstorm" on one line (`docs/ux-usa86-r2/pd-grid-mid.png`). Now, in every vibe and scheme:
  - "pre / - / che / ck" (4 lines);
  - "impl / eme / nt", "ux- / revi / ew", "art- / dire / ctor", "brai / nst / orm" (3 lines);
  - "revi / ew", "plan / ner", "wor / ker" (2 lines).
  - Only "lead" survives.
- **Why this is major:** it hits every row of a primary table, the labels name the row, and swiping can't fix it.
- **Evidence:**
  - DOM in Boring light and dark: label column **42px**, 9 of 10 labels on 2–4 lines, grid height **701px**.
  - Fun: column 45px, grid 569px.
  - A/B with the wrap rule removed from the grid labels only: column 87px (Fun 102px), every label on **1 line**, grid **561px** (Fun 473px). The grid still scrolls inside its box, as before.
  - Shots: `ab-pd-grid-now.png` vs `ab-pd-grid-scoped-fix.png`; `p-boring-light-grid-rest.png`, `p-fun-dark-grid-scrolled.png`.
- **Cause:** `src/styles.css:6743`. `.usage-routing-table th[scope="row"] { … white-space: normal; overflow-wrap: anywhere; width: 7.5em }` targets both tables with class `usage-routing-table`: the grid (`src/UsageDashboard.tsx:653`) and the matrix (`:716`).
  - `overflow-wrap: anywhere` lowers the label's min-content width to one character.
  - The grid is wider than the box (424/318), so auto table layout gives each column its min-content width. `width: 7.5em` doesn't hold the column open: it measures 42px, not 90.
  - The matrix fits its box, so it keeps 90px there, which is why the matrix looks fine.
- **Fix:** scope the wrap to the matrix.
  1. Keep `position: sticky; left: 0; z-index: 1; background: var(--usage-sticky-bg, var(--bg))` on `.usage-routing-table th[scope="row"]`.
  2. Move `white-space: normal; overflow-wrap: anywhere; width: 7.5em` to `[data-testid="usage-routing-matrix-table"] th[scope="row"]`, or to a `usage-matrix-table` class.
  3. Don't switch the matrix to `overflow-wrap: normal`. In the A/B, "DeepSeek/OpenCode" then stays on one line (149px) and the all-time matrix overflows again (335/318).
  4. Add a phone assertion to the usa-84 phone e2e (`test/usage-routing.test.mjs:252`): each grid row label's text sits on one line (the `Range.getClientRects()` tops form one set), or the label `th` `scrollWidth <= clientWidth` with `white-space: nowrap`.
- **Files:** `src/styles.css:6743`, `test/usage-routing.test.mjs:252`. **Effort:** XS.

### Minor
None.

### Nits
- **n1 · Psycho (Fun), dither band.**
  - The Fun dashboard paints a pixel-art dither near its top (`.squads-dashboard` background images).
  - The opaque sticky Provider column, and the 28px fade cover at the scrolled-to edge, are flat `--panel-hi`. They cut that dither off in the top rows (`zoom-p-fun-dark-prov-sticky.png`).
  - Below the band the colours match exactly (51,37,92). It's legacy mode and cosmetic; no action unless the Art Director cares.
- **n2 · Edge at rest.**
  - The 1px line and soft shadow are drawn even when the table is unscrolled, so a table with nothing hidden under the label column still shows a frozen-column divider.
  - This is a common frozen-column convention and it reads fine. Drawing it only once scrolled would need JS (a scroll-state class), so it isn't worth it now.
- R2 nits n1–n4 (log wording, minus signs, "+2 more", sticky name width) were not rechecked in this focused round.

## Owner decisions
None needed. M1 is a lane-level CSS fix.

## Screenshots (`docs/ux-usa86-r3/`)

All shots use the live snapshot from this branch's server. `p-<vibe>-<scheme>-…` are phone 390 shots; `fun` is the Psycho layout.
- **Phone Providers:** `p-{boring,fun}-{light,dark}-prov-rest.png`, `…-prov-scrolled.png` (scrolled 80px).
- **Phone Routing grid:** `p-{boring,fun}-{light,dark}-grid-rest.png`, `…-grid-scrolled.png`. These show M1.
- **Phone matrix:** `p-{boring,fun}-{light,dark}-mx7d-rest.png`, `…-mxall-rest.png`.
- **A/B for M1:** `ab-pd-grid-now.png`, `ab-pd-grid-scoped-fix.png` (Boring dark, the grid-label wrap removed by an injected style).
- **Zoom crops (4x):** `zoom-p-boring-light-prov-edge.png`, `zoom-p-boring-dark-prov-edge.png`, `zoom-p-fun-dark-prov-sticky.png`.
- **Desktop (Boring):**
  - `1080-{overview,providers,routing,matrix-all}.png` and `1080d-…`.
  - `4k-overview.png`, `4k-matrix-all.png`, `4kd-providers.png`, `4kd-routing.png`, `4kd-matrix-all.png`.
