# UX review: usa-86 usage polish (@usa, R1)

Date: 2026-12-12. Branch `usa-86-usage-polish`, tip `68cbb710`. Reviewer: UX Reviewer (worker).
Scope: the usa-86 polish of the Usage dashboard's Routing and Providers tabs. It closes `docs/UX_REVIEW_usa84_R3.md` m1–m3 and `docs/UX_REVIEW_usa83_R1.md` m2 ("cli cap"), and adds an "Unknown" reviewer family. I also checked Overview, Providers and Routing for regressions. Normal/Boring mode (`data-vibe="boring"` confirmed).

**Verdict: FAIL 0/1/4** (0 critical, 1 major, 4 minor, plus 5 nits).

Four of the five asks work:
- The collapsed log header is honest.
- On phone, the Providers name column sticks next to the money with no overlap.
- The seam rows mark where each kind of row runs out.
- The OpenCode reason names the DeepSeek credit.

The fifth does not:
- **M1:** the new "Unknown" family lands on the matrix diagonal, so **Unknown × Unknown (17) is labelled "self-review"** and counted in the headline. The 7d headline goes from the true **44%** to **51% self-review**. All time goes from 11.7% to 15%. The change meant to remove false self-review (Gemini × Gemini) and added a bigger one.

## Method

- **Harness:** the usa-84 R1–R3 harness, pointed at this worktree.
  - The app is the real `dist/index.html?demo`, rebuilt from `68cbb710` (`UI_OVERLAP_REBUILD=1` through `scripts/ui-overlap/env.mjs` `ensureDist`) and served from a local static server.
  - Chromium is launched with `resolvePlaywright` + `findBrowser`.
  - `/__vibesquad/providers/usage` is mocked. Every other `/__vibesquad/**` call is stubbed `{}`.
- **Data:** a fresh `getUsageAsync()` snapshot from **this branch's** `server/providers-catalog.mjs`.
  - `failoverTotals.total7d` is 2509, with `byWhy` failover 2252 · soft 239 · all-capped 18.
  - The list has 418 rows: 200 failover, 200 soft and 18 all capped.
  - OpenCode is `capped` with `statusDetail` "cli cap · DeepSeek credit −$0.06". The live DeepSeek credit is −$0.06 and flagged capped.
  - `reviewMatrix7d` is `{claude:{claude:100,unknown:46,gemini:40}, unknown:{unknown:17,claude:7,gemini:3}, gemini:{claude:19,unknown:1,gemini:3}}`.
- **Viewports:**
  - 1920x1080, light and dark.
  - 3200x1800, light and dark (the owner's 4K at 120%).
  - Phone 390x844 (`isMobile`, touch), light and dark, opened by deep link (`?usage=1&usageTab=…`).
- **Sequences:**
  - Desktop: from the sidebar, "Usage & workflows", then Overview, Providers, open OpenCode, Close, open Antigravity, Close, Routing.
  - Log: "Show 398 older", jump to each seam and the first all-capped row, then collapse again.
  - Matrix: "Show all time" with the keyboard.
  - Phone: the Routing grid sideways; the log expanded to each seam; the tab bar to the end and back, then tap Lanes; the Providers table sideways to 50% and 100%; the Antigravity detail.
- **Measurements** (DOM, not just pixels):
  - Hit tests (`elementFromPoint`) at each sticky name cell.
  - The cells whose boxes pass under the sticky name.
  - The background and fade gradient of the table wrapper.
  - The order of seams and rows, and each seam's neighbours.
  - Overflow of the strip text against the spend box.
  - `document.scrollWidth`.
- **Not re-driven:** the app-wide sequences (project A → B, Ctrl+J, Needs-you, `?agent=`, workers, 10+ alerts). This unit touches only the Usage screen, and the sidebar is unchanged in every shot.
- **Errors:** no page errors in any run.

## Status vs previous rounds

| Item | Status now | Evidence |
|---|---|---|
| **usa84 R3 m1** Collapsed header said "Showing 418" with 20 rows on screen | **Fixed.** <br>• Collapsed, the header reads "20 of 2509 shown (7d) · 418 loaded · 18 all capped". Expanded, it reads "Showing 418 of 2509 (7d) · 18 all capped". Collapsing again restores the first text. <br>• The fixture reads "20 of 140 shown (7d) · 26 loaded · 8 all capped". <br>• It's clear enough to act on. Two wording nits remain (n1): "loaded" is engineer-speak, and the two states use two phrasings. The "18 all capped" jump that R3 suggested isn't there, so those rows are still 400 rows down. | `1080-log.png`, `1080d-log.png`, `4k-log.png` |
| **usa84 R3 m2** Phone Providers: the names scroll away from the money | **Fixed.** <br>• `.usage-prov-name-cell` is sticky at `left: 0`. At scroll 0, 61px and 121px (end), every name cell stays at 0–127px. <br>• The hit test at each name returns the name cell, in all 5 rows, light and dark. Status and limit cells pass *under* it. <br>• At the end, "Antigravity (Gemini) … $0 · $4.58" sits on one row. <br>• The right-edge fade still shows at 0 and mid-scroll, and is gone at the end, which is correct. The left-edge fade is now hidden under the sticky column, and the column has no edge (m3). | `p-providers.png`, `p-providers-mid.png`, `p-providers-end.png`, `pd-providers.png`, `pd-providers-mid.png`, `pd-providers-end.png` |
| **usa84 R3 m3** Unmarked seam in the expanded log | **Fixed.** <br>• Two dashed seam rows sit at the right places: <br>  – "Older from here: 2052 failover not loaded", between "17h 16m ago … failover" and "22h 0m ago … soft". <br>  – "Older from here: 39 soft (near cap) not loaded", between "46h 18m ago … soft" and the first all-capped row at "5d ago". <br>• The all-capped kind is complete (18/18), so it has no seam, which is correct. <br>• The seams are visible in light and dark (amber dashes in dark, dark dashes in light), and they wrap on phone. Collapsing removes them. <br>• There are wording and width nits (n2). | `1080-seam-0.png`, `1080-seam-1.png`, `1080d-seam-0.png`, `1080d-seam-1.png`, `p-seam-0.png`, `pd-seam-1.png` |
| **usa83 R1 m2** Why OpenCode is capped | **Improved.** <br>• "cli cap · DeepSeek credit −$0.06" shows in the Overview strip (and its title), the Providers table and the detail header, all whole. <br>• A negative credit explains the cap. "cli cap" is still jargon (n3). | `1080-strip-opencode.png`, `1080d-strip-opencode.png`, `1080d-providers.png`, `1080d-detail-opencode.png` |
| **New** "Unknown" reviewer column | **Shows, but the self-review count is wrong (M1).** The phone matrix no longer fits (m2), and the column has no explanation (m4). | `1080-matrix-7d.png`, `1080d-matrix-7d.png`, `1080d-matrix-all.png`, `p-matrix.png`, `pd-matrix.png` |
| Overview fits 1080p and 4K, no scroll | **No regression** (scroller 1080/1080). There is an old overlap in the strip that R3 missed (m1). | `1080-overview.png`, `1080d-overview.png`, `4k-overview.png`, `4kd-overview.png` |
| Providers desktop | **No regression.** Every cell is whole, and the OpenCode row has no overflow. | `1080-providers.png`, `1080d-providers.png` |
| Phone Overview, Routing grid, tab bar, detail | **No regression.** <br>• No page scroll sideways (`scrollWidth` 390 on Overview, Providers, the detail, and the log expanded). <br>• Grid end: the corner and the label hit-test true. <br>• Tab bar: `is-end` at the end, and tapping Lanes selects it and sets `usageTab=lanes`. | `p-overview.png`, `pd-overview.png`, `p-routing.png`, `p-grid-end.png` |

## Invariants

- **Counts agree everywhere they're shown: not met (M1).**
  - The log totals agree: 2509 in the header and the summary, and 18 all capped in the header and the Providers detail.
  - The matrix headline (51% self-review) disagrees with its own definition ("Cells where both are the same family are self-review"). "Unknown" is not a family.
- **Exactly one selected tab:** OK, on desktop and phone.
- **Breadcrumb = view:** OK.
- **No page scroll sideways on phone:** OK. The phone matrix now scrolls inside its own box (m2).
- **Nothing that explains WHY is truncated: not met (m1).**
  - In the Overview strip at 1080 and 4K, the Antigravity "sampled 18h 5m ago" is drawn on top of "$0 today".
  - The OpenCode reason and the seam text are whole.

## Findings

### Critical
None.

### Major

#### M1 (new, caused by this unit) · Unknown × Unknown is counted and labelled as self-review, which inflates the headline
- **Job hurt:** Review output / routing ("how much of our work is checked by a different family?").
  - The owner's rule is that Gemini mainly reviews Claude work, and self-review % is the number that shows whether that holds.
  - The 7d header reads **"236 reviewed units · 51% self-review"**. The true value is (100 Claude×Claude + 3 Gemini×Gemini) / 236 = **44%**, the same as R3.
  - All time reads 15%. The true value is (175 + 27) / 1731 = **11.7%**.
  - The Unknown × Unknown cell (17 in 7d, 62 all time) gets the amber self-review outline and the text "17 self-review". These units have no recorded writer *and* no recorded reviewer, so nothing says they were self-reviewed.
  - The unit set out to stop false Gemini × Gemini self-review. It moved those units to Unknown and created a larger false self-review on the new diagonal.
- **Evidence:**
  - `1080d-matrix-7d.png`, `1080-matrix-7d.png`, `p-matrix.png`.
  - DOM: `selfCells` are `claude/claude`, `unknown/unknown` and `gemini/gemini`. The header is "last 7 days · 236 reviewed units · 51% self-review". After the toggle: "all time · 1731 reviewed units · 15% self-review".
- **Cause:**
  - `src/usageHelpers.ts:1451`: `self` sums every `w === r` cell, including `unknown`.
  - `src/UsageDashboard.tsx:725`: `const self = w === r && n > 0` marks the cell.
  - The server change (`server/providers-catalog.mjs:2859`, "gemini-review" → "unknown-review") is what made an `unknown/unknown` pair possible.
- **Fix:**
  1. Treat `unknown` as never self: `w === r && w !== "unknown"` in both places.
  2. Say the gap in the header: "236 reviewed units · 44% self-review · 64 reviewer unknown". The 64 is the sum of the Unknown column, which the owner otherwise has to add up.
  3. Add a test to `test/usage-helpers.test.mjs` with an `unknown/unknown` cell, asserting it is not counted as self.
- **Files:** `src/usageHelpers.ts:1443-1453`, `src/UsageDashboard.tsx:708,725-728`, `test/usage-helpers.test.mjs`, `test/usage-routing.test.mjs`. **Effort:** XS.

### Minor

#### m1 (pre-existing, missed by usa-84 R3) · Overview strip: Antigravity's limit text is drawn over "$0 today" at 1080 and 4K
- **Job hurt:** Monitor ("which provider is capped, and is the reading fresh?").
  - The capped provider's row reads "100% · weekly · sa$0 today 18h 5m". The stale age, which explains why the 100% may be out of date, is unreadable. It also spills past the card's right edge.
  - The limit card directly above shows "sampled 18h 5m ago" and STALE, so no data is lost. That is why this is minor.
  - The same overlap is in R3's `4k-overview.png`, so this unit didn't cause it.
- **Evidence:**
  - `1080-strip-overlap.png`, `4k-strip-overlap.png`.
  - DOM: `.usage-prov-limit` is `white-space: nowrap` and `overflow: visible`, with a 96px box holding 206px of text. Its text right edge is 103px past the spend's left edge, at both 1080 and 4K.
- **Cause:** `src/styles.css:6675`. The strip row grid gives the limit `minmax(0, 1fr)` of a 363px card, and the limit span inherits `nowrap` with no overflow handling.
- **Fix:** let `.usage-prov-row .usage-prov-limit` wrap (`white-space: normal`), or put the "sampled … ago" part on its own line, the way `.usage-prov-why` spans `1 / -1`. Don't clip it with an ellipsis: that would hide the stale age again.
- **Files:** `src/styles.css:6675-6693`, `src/UsageDashboard.tsx:591`. **Effort:** XS.

#### m2 (new, side effect of M1's column) · Phone matrix no longer fits: the Gemini column is behind the fade
- **Job hurt:** Review output on phone.
  - In R3 the 7d matrix fit (318/318). Now its three columns plus "100 self-review" labels make it 386px in a 318px box.
  - The Gemini column (40 / 3 / "3 se…") starts under the right-edge fade. The owner has to swipe to see who reviewed Claude's work.
- **Evidence:** `p-matrix.png` and `pd-matrix.png`; matrix wrap `sw 386 / cw 318`.
- **Cause:**
  - `src/UsageDashboard.tsx:728` prints " self-review" as text inside every diagonal cell.
  - The new Unknown column adds about 110px.
- **Fix:** on phone (≤600px), hide the `.usage-matrix-self` text and keep the outline, with a one-line legend under the table ("outlined = self-review"). Fixing M1 also removes one outlined cell.
- **Files:** `src/styles.css` (the `@media (max-width: 600px)` routing block at :6735), `src/UsageDashboard.tsx:728`. **Effort:** XS.

#### m3 (new, from the R3 m2 fix) · The sticky Providers name column has no edge, and its light fill reads as a highlight
- **Job hurt:** Monitor on phone.
  - Mid-scroll, the Status pills are cut by the name column with no divider. Pink "]" fragments of "capped" peek out next to the names (`pd-providers-mid.png`).
  - At the end, Status is fully hidden under the names and nothing shows that a column is there. The left scroll fade now paints under the opaque sticky cell.
  - In light mode the column is `--well` mauve (`rgb(220,203,215)`) on a white table. A 127px mauve band reads as a selected column (`p-providers-end.png`).
  - Usable, so minor.
- **Evidence:** `p-providers-end.png`, `pd-providers-mid.png`. In the probe, the sticky cell's `backgroundColor` is `rgb(220,203,215)` in light, while the wrapper's fade colour is `rgb(255,255,255)`.
- **Cause:** `src/styles.css:6748` uses `background: var(--well)`. In Boring mode the table fade uses `--usage-tbl-bg: var(--panel)` (`:6984`), and the sticky cell has no right border or shadow.
- **Fix:**
  1. Use `background: var(--usage-tbl-bg, var(--well))` on the sticky cell.
  2. Add `box-shadow: 1px 0 0 var(--line), 6px 0 6px -6px color-mix(in srgb, var(--text) 25%, transparent)` so the edge shows that content scrolls under it.
  3. The same `--well` fill is on the Routing grid's sticky labels (a usa-84 R3 nit), so fix both together.
- **Files:** `src/styles.css:6735-6749`. **Effort:** XS.

#### m4 (new) · The "Unknown" reviewer column has no explanation, and the Unknown row's tooltip may be wrong for recent units
- **Job hurt:** Review output.
  - "Claude × Unknown 46" is the second-largest 7d cell. Nothing on screen says what Unknown means. The only explanation, "no reviewer run was found for this unit", is in a code comment.
  - The table `<caption>` is screen-reader only.
  - The Unknown *writer* row's title says "Merged before the implementer provider was recorded". But 27 Unknown-writer units fall in the last 7 days, when the provider is recorded. Either that title is stale or those units have another cause. The lane should check which.
- **Evidence:** `1080d-matrix-7d.png`. The matrix's only `title` attribute is the writer-row one. The reviewer column `th[data-family="unknown"]` has none.
- **Fix:**
  1. Add `title="No reviewer run found for this unit (not recorded, or merged without a review run)"` on the reviewer-Unknown header.
  2. Fold the count into the header, as in M1 fix 2.
  3. Re-check the writer-row tooltip against what makes the writer unknown in 7d units.
- **Files:** `src/UsageDashboard.tsx:718,722`. **Effort:** XS.

### Nits
- **n1 · Log header wording.**
  - "418 loaded" is internal language; "newest 418 kept" says why "Show 398 older" stops at 418.
  - Collapsed reads "20 of 2509 shown (7d)" and expanded reads "Showing 418 of 2509 (7d)": two phrasings for one idea. Use "N of 2509 shown (7d)" for both.
  - R3's other suggestion is still open: make "18 all capped" a link that expands the list and scrolls to the first all-capped row.
- **n2 · Seam rows.**
  - "Older from here: 2052 failover not loaded" should be plural, and "from here" is vague. "2052 older failovers not in this list" says it plainly.
  - On desktop the seam spans 1456px, while the rows it splits end at 960px, so the dashed line runs past the rows into empty panel (`1080-seam-0.png`). Cap it at the rows' width.
- **n3 · OpenCode reason.**
  - "cli cap" is still unexplained.
  - "DeepSeek credit −$0.06" uses U+2212, while the detail's Credits row prints "-$0.06" with a hyphen (`1080d-detail-opencode.png`). Use one sign.
- **n4 (carried from R3):**
  - "+2 more" in the move summary still has no expand.
  - "ran on Antigravity (Gemini) (capped)" still has a double parenthesis.
  - All-capped rows still read "5d ago" / "6d ago", which can't be told apart.
- **n5 · Phone sticky name width.** The name column takes 127 of 350px (36%) because "Antigravity (Gemini)" doesn't wrap. Letting it break at the space ("Antigravity / (Gemini)"), as R3 suggested, would free about 40px and might bring Today into view at scroll 0.

## Spec questions

- **What counts as self-review?** The matrix caption defines it as "same family". The spec should say that `unknown` is not a family for this purpose, and whether the % denominator includes units with no known reviewer.
  - Recommendation: a denominator of all units, with the unknown count shown next to it. That keeps 236 comparable to earlier rounds.

## Owner decisions

None needed. Every finding is a lane-level fix.

## Screenshots (`docs/ux-usa86-r1/`)

All shots use the live snapshot from this branch's server.
- **Overview:** `1080-overview.png`, `1080d-overview.png`, `4k-overview.png`, `4kd-overview.png`, `1080-strip-opencode.png`, `1080d-strip-opencode.png`, `1080-strip-overlap.png`, `4k-strip-overlap.png` (crops).
- **Providers:** `1080-providers.png`, `1080d-providers.png`, `1080d-detail-opencode.png`.
- **Routing log:** `1080-log.png`, `1080d-log.png`, `4k-log.png`, `1080-seam-0.png`, `1080-seam-1.png`, `1080d-seam-0.png`, `1080d-seam-1.png`, `1080d-routing.png`.
- **Matrix:** `1080-matrix-7d.png`, `1080d-matrix-7d.png`, `1080d-matrix-all.png`.
- **Phone:** `p-overview.png`, `pd-overview.png`, `p-routing.png`, `p-grid-end.png`, `p-matrix.png`, `pd-matrix.png`, `p-seam-0.png`, `pd-seam-1.png`, `p-providers.png`, `p-providers-mid.png`, `p-providers-end.png`, `pd-providers.png`, `pd-providers-mid.png`, `pd-providers-end.png`.
