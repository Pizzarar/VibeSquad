# UX review: usa-86 usage polish (@usa, R2)

Date: 2026-12-12. Branch `usa-86-usage-polish`, tip `bd19af64`. Reviewer: UX Reviewer (worker).
Scope: re-check of `docs/UX_REVIEW_usa86_R1.md` (FAIL 0/1/4) after the r1 fix commit, plus regressions on Overview, Providers and Routing. Normal (Boring) mode first, with a phone pass in Legacy Psycho mode for the sticky columns.

**Verdict: PASS 0/0/3** (0 critical, 0 major, 3 minor, plus 5 nits).

- **M1 is fixed.** The 7d headline now reads "236 reviewed units · 44% self-review · 64 reviewer unknown", which is the true figure. All time reads "1731 reviewed units · 12% self-review · 463 reviewer unknown". Unknown × Unknown has no outline and no label.
- **m1 (strip overlap) and m4 (Unknown explained) are fixed.** The log header wording is fixed.
- **m2 (phone matrix) is fixed for 7d,** but the all-time matrix is 17px too wide, and the biggest Unknown cell is cut to "33" (new m1).
- **m3 (sticky columns) is half fixed.** The columns are opaque and the mauve fill is gone. **The edge is not painted at all** (m2): the box-shadow is computed, but `border-collapse: collapse` stops Chromium from drawing it. The fix also moved a colour mismatch onto the phone Routing tables. A false "more to the right" fade now shows on tables that fit (m3).

## Method

- **Harness:** the usa-84/86 harness, pointed at this worktree.
  - The app is the real `dist/index.html?demo`, rebuilt from `bd19af64` (`UI_OVERLAP_REBUILD=1` through `scripts/ui-overlap/env.mjs` `ensureDist`) and served from a local static server.
  - Chromium is launched with `resolvePlaywright` + `findBrowser`.
  - `/__vibesquad/providers/usage` is mocked. Every other `/__vibesquad/**` call is stubbed `{}`.
- **Data:** a fresh `getUsageAsync()` snapshot from **this branch's** `server/providers-catalog.mjs`.
  - `failoverTotals.total7d` is 2514 (failover 2257 · soft 239 · all-capped 18). The list has 418 rows.
  - OpenCode is `capped` with `statusDetail` "cli cap · DeepSeek credit −$0.06".
  - `reviewMatrix7d` is `{claude:{claude:100,unknown:46,gemini:40}, unknown:{unknown:17,claude:7,gemini:3}, gemini:{claude:19,unknown:1,gemini:3}}`.
  - All time adds a `dsp` (DeepSeek/OpenCode) writer row.
- **Viewports:**
  - 1920x1080, light and dark.
  - 3200x1800, light and dark (the owner's 4K at 120%): Overview, Providers, the OpenCode detail, Routing log and matrix.
  - Phone 390x844 (`isMobile`, touch), light and dark, in Normal mode and in Psycho mode (`app.vibe: "fun"`).
- **Sequences:** the same as R1.
  - Desktop: sidebar, then "Usage & workflows", then Overview, Providers, open OpenCode, Close, open Antigravity, Close, Routing.
  - Log: "Show 398 older", jump to each seam, then collapse.
  - Matrix: "Show all time" with the keyboard.
  - Phone: the grid sideways to mid and end; the matrix in 7d and all time; the tab bar to the end, then tap Lanes; Providers sideways to 50% and 100%; the Antigravity detail.
- **Measurements** (DOM and pixels):
  - The matrix header, legend, caption, `title`s, `data-self` cells, and wrapper `scrollWidth`/`clientWidth`.
  - Strip limit-text right edge against the spend box.
  - Sticky cell computed `background`/`box-shadow` against the first opaque ancestor.
  - Pixel scans across the sticky edge.
  - An A/B probe with `border-collapse: separate` injected.
- **Errors:** no page errors in any run (8 contexts).

## Status vs R1

| R1 item | Status now | Evidence |
|---|---|---|
| **M1** Unknown × Unknown counted as self-review (51% vs true 44%) | **Fixed.** <br>• 7d header: "236 reviewed units · 44% self-review · 64 reviewer unknown". (100 + 3) / 236 = 43.6%; 17 + 46 + 1 = 64. <br>• All time: "1731 reviewed units · 12% self-review · 463 reviewer unknown". (175 + 27) / 1731 = 11.7%; 62 + 336 + 16 + 49 = 463. <br>• `data-self` is only on `claude/claude` and `gemini/gemini`. The Unknown × Unknown cell (17, or 62 all time) has class `num usage-matrix-cell`, no outline, and no "self-review" text. <br>• Same at 1080, 4K and phone, light and dark. | `1080-matrix-7d-el.png`, `1080d-matrix-7d-el.png`, `1080d-matrix-all-el.png`, `4kd-matrix-7d.png`, `p-matrix-head.png`, `pd-matrix-head.png` |
| **m1** Strip: Antigravity limit text over "$0 today" | **Fixed.** <br>• At 1080 and 4K, light and dark, "100% · weekly · sampled 18h 16m ago" wraps to 3 lines in its own column. <br>• The text's right edge is 18px *left* of the spend (R1: 103px over). Nothing spills past the card. <br>• The full text is also in a `title`. <br>• The other rows are unchanged and on one line. | `1080-strip.png`, `1080d-strip.png`, `4k-strip.png`, `4kd-strip.png`, `1080-overview.png`, `4k-overview.png` |
| **m2** Phone matrix no longer fits | **Fixed for 7d** (wrap 318/318). The "self-review" word is hidden on phone, the outline stays, and the legend sits under the table. **All time is still 335/318** (new m1). | `p-matrix-head.png`, `pd-matrix-head.png`, `pd-matrix-all-el.png` |
| **m3** Sticky name column: no edge, mauve fill | **Half fixed.** <br>• Opaque: hit tests return the name cell in all 5 rows at mid and end. The Providers fill now equals the page (247,246,243 light; 18,18,24 dark), so there's no mauve band. <br>• **No edge is painted** (new m2). <br>• The Routing labels now don't match their panel (new m3). | `p-providers-mid.png`, `pd-providers-mid.png`, `p-providers-end.png`, `zoom-p-prov-noedge.png`, `zoom-pd-prov-noedge.png` |
| **m4** Unknown column unexplained | **Fixed.** <br>• The reviewer-Unknown header has the title "No reviewer run found for this unit". <br>• The writer-Unknown row has the title "No implementer run found for this unit", which replaces the stale "Merged before…" text. <br>• A visible legend: "Outlined cell = self-review (same known family wrote and reviewed). Unknown = no run found for that side." It reads on phone too, where tooltips don't. <br>• The caption says "same known family". | `1080-matrix-7d-el.png`, `p-matrix-head.png` |
| **n1** Log header wording | **Fixed.** <br>• Collapsed: "Showing 20 of 2514 (7d) · 418 in this list · 18 all capped". Expanded: "Showing 418 of 2514 (7d) · 18 all capped". One phrasing for both. <br>• The fixture reads "Showing 20 of 140 (7d) · 26 in this list · 8 all capped". <br>• Collapsing again restores the first text and removes the seams. <br>• Small leftovers are in the nits. | `1080-log.png`, `1080d-log.png`, `4k-log.png` |
| **usa83 R1 m2** OpenCode "cli cap · DeepSeek credit" (first viewed at 4K this round) | **Holds.** <br>• Whole in the Overview strip (its own line under the row), the Providers table at 1080 and 4K, and the detail header. <br>• No overflowing cells (`prov cut []`, `scrollWidth` 3200). | `1080d-strip-opencode.png`, `4k-providers.png`, `4kd-providers.png`, `1080d-detail-opencode.png`, `4kd-detail-opencode.png` |
| Overview, 1080 and 4K | **No regression.** The cards and strip fit with no page scroll. | `1080-overview.png`, `1080d-overview.png`, `4k-overview.png`, `4kd-overview.png` |
| Providers desktop (first viewed at 4K this round) | **No regression.** Every cell is whole at 1080 and 4K, light and dark. | `1080-providers.png`, `1080d-providers.png`, `4k-providers.png`, `4kd-providers.png` |
| Routing log and seams | **No regression.** <br>• The seams sit in the same places: "Older from here: 2057 failover not loaded" and "39 soft (near cap) not loaded". <br>• 18/18 all capped rows are loaded. | `1080d-seam-0.png` |
| Phone: grid, tab bar, overview, detail | **No regression.** <br>• `scrollWidth` is 390 on Overview, Providers, the detail, and the log expanded. <br>• Grid end: the corner and the row label hit-test true. <br>• Tapping Lanes sets `usageTab=lanes`. | `p-overview.png`, `pd-overview.png`, `p-grid-mid.png`, `pd-grid-mid.png` |

## Invariants

- **Counts agree everywhere they're shown:** OK.
  - Matrix headline = sum of the outlined cells / total.
  - The "reviewer unknown" count = the Unknown column's sum, in both windows.
  - Log: 2514 in the header and the summary, 18 all capped in the header and the detail.
- **Exactly one selected tab:** OK, on desktop and phone.
- **Breadcrumb = view:** OK.
- **No page scroll sideways on phone:** OK. The tables scroll inside their own boxes.
- **Nothing that explains WHY is truncated:** OK.
  - The stale age, the OpenCode reason, the legend and the seam text are all whole.
  - The one cut is a number in the phone all-time matrix (m1), not an explanation.

## Findings

### Critical
None.

### Major
None.

### Minor

#### m1 (R1 m2 left over, all-time window) · Phone all-time matrix is 17px too wide, and Claude × Unknown 336 shows as "33"
- **Job hurt:** Review output on phone ("how much of Claude's work had no reviewer, ever?").
  - The 7d matrix fits.
  - "Show all time" adds the "DeepSeek/OpenCode" writer row. Its one-line label widens the sticky label column, so the wrapper is 335 / 318.
  - The Unknown column sits under the right fade: header "Unknow", values "33" / "1" / "6" / "4". The real values are 336 / 16 / 62 / 49.
  - 336 is the largest reviewer-unknown cell, so reading it as 33 understates the gap 10x. Swiping shows it, which is why this is minor.
- **Evidence:** `pd-matrix-all-el.png`. DOM: all-time matrix wrap `sw 335 / cw 318` (7d: 318/318), light and dark.
- **Cause:** `src/UsageDashboard.tsx:722`. The row `th` prints `familyLabel("dsp")` = "DeepSeek/OpenCode" on one line. The phone block (`src/styles.css:6743-6756`) only lets column headers wrap (`th[scope="col"] { white-space: normal }`).
- **Fix:** let the row label break after the slash: `<wbr>` after "/" in the label, or `.usage-routing-table th[scope="row"] { white-space: normal; overflow-wrap: anywhere }` in the phone block. Add an all-time case to the phone fit assertion in `test/usage-routing.test.mjs`.
- **Files:** `src/styles.css:6743`, `src/UsageDashboard.tsx:722`, `test/usage-routing.test.mjs`. **Effort:** XS.

#### m2 (R1 m3 left over) · The sticky columns' edge line and shadow are never painted
- **Job hurt:** Monitor on phone.
  - Mid-scroll, the Status column is cut flush against the name column with nothing between them.
  - What peeks out reads as stray glyphs: a lone pink "]" from "capped", and "DeepSeek / $0.06" with no "cli cap".
  - At the end, the name column covers Status entirely, and nothing shows that a column is hidden under it.
  - The fix report says "the edge shadow is very faint; only a thin line shows where the pills are cut". That thin line is the cut pill borders, not the edge.
- **Evidence:**
  - Pixel scan of `p-providers-mid.png` at x 100–175 across 5 rows. The only non-background pixels are the link text and the cut pill border at x=152. At x=147 (the cell's right edge, measured `right: 146.5`) the pixel is the page colour (247,246,243). Dark is the same (18,18,24).
  - The computed style *has* `box-shadow: rgb(218,214,206) 1px 0 0, … 6px 0 6px -6px` (light).
  - A/B: injecting `.usage-prov-table { border-collapse: separate; border-spacing: 0 }` makes the line and fade appear at x=147–153: 218 → 229 → 235 → … → 246 light, 43 → 35 → … → 19 dark.
  - Compare `zoom-p-prov-noedge.png` with `zoom-p-prov-edge-if-separate.png`. The Routing grid, corner and matrix labels behave the same.
- **Cause:** `src/styles.css:4012`. `.usage-table { border-collapse: collapse }`, and Chromium does not paint `box-shadow` on cells of a collapsed-border table. The new rules at `src/styles.css:6743`, `:6752` and `:6754` therefore have no visible effect. A test that checks the computed `box-shadow` will pass while nothing is drawn.
- **Fix:** pick one.
  - (a) In the phone block, `.usage-prov-table, .usage-routing-table { border-collapse: separate; border-spacing: 0 }`. Then check that the row dividers still draw: they are `border-bottom` on cells, which works in the separate model.
  - (b) Draw the edge with a pseudo-element on the sticky cell: `::after { content: ""; position: absolute; top: 0; bottom: 0; right: -6px; width: 6px; border-left: 1px solid var(--line); background: linear-gradient(to right, color-mix(in srgb, var(--text) 18%, transparent), transparent); pointer-events: none }`. The sticky `th`/`td` is the containing block.

  If the shot test asserts the edge, it should sample a pixel, not the computed style.
- **Files:** `src/styles.css:4012,6743,6752,6754`, `test/usage-providers.test.mjs`. **Effort:** XS–S.

#### m3 (new, side effect of the m3 fix) · Phone Routing tables show a "scroll for more" fade at the right edge even when nothing is hidden, and the sticky labels don't match their panel
- **Job hurt:** Review output / routing on phone.
  - The 7d matrix fits exactly (318/318), yet a 28px grey band sits over the Gemini column (`zoom-p-matrix-false-fade.png`). That is the same cue the table uses for "more to the right", so the owner swipes and finds nothing.
  - The same band sits at both edges of the Role × provider grid at rest.
  - The sticky Role and family labels are the page grey (247,246,243) on the white Routing panel (255,255,255). That reads as a header column. It's tolerable, but it's not the "same colour as the table" that R1 asked for.
  - Dark has the same mismatch, but it's hard to see: 18,18,24 on 22,22,29.
- **Evidence:**
  - `p-matrix-head.png`, `zoom-p-matrix-false-fade.png`.
  - Pixel row through the matrix: 255 → 254 → 251 → 245 → 241 across the last cell, then 247,246,243 at the wrapper edge. The panel is 255.
  - Sticky probe: Routing labels `bg rgb(247,246,243)`, behind them `usage-panel usage-routing-sec = rgb(255,255,255)`. Providers labels `bg = behind = rgb(247,246,243)`, which is correct there because Providers on phone has no panel.
- **Cause:** `src/styles.css:6990`. `html[data-vibe="boring"] .usage-table-wrap { --usage-tbl-bg: var(--bg) }` sets the fade's "cover" colour to the page colour for every table. It is right for Providers, whose backdrop on phone is the page, and wrong for tables inside a `.usage-panel` (`--panel`). The sticky cells hard-code `var(--bg)` (`:6743`, `:6752`, `:6754`).
- **Fix:**
  1. Scope the backdrop: `html[data-vibe="boring"] .usage-panel .usage-table-wrap { --usage-tbl-bg: var(--panel) }`.
  2. Make the sticky cells use `background: var(--usage-tbl-bg, var(--bg))`. Cover and sticky fill then always match whatever is behind them.
  3. In Psycho mode the same variable fixes the dark name column on the purple dashboard (nit n5).

  With m2's edge in place, white-on-white labels still read as a column.
- **Files:** `src/styles.css:6743,6752,6754,6990`. **Effort:** XS.

### Nits
- **n1 · Log header and seam vocabulary.**
  - The header says "418 in this list" while the list shows 20. "in this list" is ambiguous next to "Showing 20". "418 loaded newest-first" or "newest 418 kept" says why "Show 398 older" stops there.
  - The seams still say "not loaded" ("Older from here: 2057 failover not loaded"), so the header and seams use two words for the same gap. R1 n2's plural ("failovers") is still open.
  - R1's "18 all capped" jump link is still not there.
- **n2 (R1 n3, carried) · Two minus signs.** "DeepSeek credit −$0.06" uses U+2212 while the detail's Credits row prints "-$0.06". "cli cap" is still unexplained.
- **n3 (R1 n4, carried).**
  - "+2 more" in the move summary has no expand.
  - "ran on Antigravity (Gemini) (capped)" has a double parenthesis.
  - All-capped rows read "5d ago" / "6d ago".
- **n4 (R1 n5, carried) · Phone sticky name width.** The column is 127 of 350px because "Antigravity (Gemini)" doesn't wrap.
- **n5 · Psycho (Legacy) mode, phone.**
  - The sticky Providers name column is `--bg` (20,12,38) on the purple dashboard (51,37,92), a dark block beside lighter cells (`ppd-providers-mid.png`). Light is the same idea, milder (`pp-providers-mid.png`).
  - It's opaque and usable, and Psycho is the legacy layout. m3's fix 2 resolves it.

## Spec questions

- **Self-review denominator:** the fix keeps reviewer-unknown units in the denominator (236, 1731) and shows the count beside the %, which is R1's recommendation.
  - All time, 463 of 1731 (27%) have no reviewer run. So "12% self-review" is a floor, not a measurement.
  - The spec (`docs/lanes/usage/SPEC.md`) should say this in one line, so a later round doesn't "fix" it by dropping unknowns from the denominator.

## Owner decisions

None needed. Every finding is a lane-level fix.

## Screenshots (`docs/ux-usa86-r2/`)

All shots use the live snapshot from this branch's server, Normal mode unless prefixed `pp`/`ppd` (Psycho, phone). Suffix `d` is dark.
- **Overview:** `1080-overview.png`, `1080d-overview.png`, `4k-overview.png`, `4kd-overview.png`, `1080-strip.png`, `1080d-strip.png`, `4k-strip.png`, `4kd-strip.png`, `1080d-strip-opencode.png`.
- **Providers:** `1080-providers.png`, `1080d-providers.png`, `4k-providers.png`, `4kd-providers.png`, `1080d-detail-opencode.png`, `4kd-detail-opencode.png`.
- **Routing log:** `1080-log.png`, `1080d-log.png`, `4k-log.png`, `1080d-seam-0.png`.
- **Matrix:** `1080-matrix-7d-el.png`, `1080d-matrix-7d-el.png`, `1080d-matrix-all-el.png`, `4kd-matrix-7d.png`.
- **Phone:**
  - Matrix: `p-matrix-head.png`, `pd-matrix-head.png`, `pd-matrix-all-el.png`. The element shots' header sits under the sticky tab bar; the `-head` shots show it.
  - Providers: `p-providers-mid.png`, `pd-providers-mid.png`, `p-providers-end.png`.
  - Grid: `p-grid-mid.png`, `pd-grid-mid.png`.
  - Overview: `p-overview.png`, `pd-overview.png`.
  - Psycho: `pp-providers-mid.png`, `ppd-providers-mid.png`, `pp-grid-mid.png`, `ppd-grid-mid.png`.
- **Zoom crops:** `zoom-p-prov-noedge.png`, `zoom-pd-prov-noedge.png`, `zoom-p-prov-edge-if-separate.png` (the A/B with `border-collapse: separate`), `zoom-p-matrix-false-fade.png`.
