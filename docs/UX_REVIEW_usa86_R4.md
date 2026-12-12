# UX review: usa-86 usage polish (@usa, R4)

Date: 2026-12-12. Branch `usa-86-usage-polish`, tip `42932a40`. Reviewer: UX Reviewer (worker).
Scope: a focused re-check of `docs/UX_REVIEW_usa86_R3.md` (FAIL 0/1/0) after the r3 fix commit. I checked the phone (390) Routing grid labels, the matrix label wrap, matrix fit, the sticky column backdrop and edge, and the scroll fade, then did a quick 1080p regression pass on Providers and Routing. This was not a full re-audit.

**Verdict: PASS 0/0/0** (0 critical, 0 major, 0 minor, plus 1 new nit on test strength).

- **R3 M1 is fixed.** All 10 Routing grid role labels sit on one line in Boring and Fun, light and dark. The grid is back to its R2 height: 561px in Boring, 473px in Fun. That matches R3's "scoped fix" A/B exactly.
- **The matrix wraps only at "/".** The all-time row reads "DeepSeek / /OpenCode" on 2 lines. Every other matrix label is on 1 line.
- **No regression:**
  - Both matrices fit (318/318 in Boring, 322/322 in Fun).
  - The sticky cells match the surface, the edge draws, tables that fit show no fade, and tables that overflow still show it.
  - Desktop 1080p matches R3.

## Method

- **Harness:** the R3 harness (`usa-86-uxr3/drive.mjs`), copied to `~/.vibesquad/scratch/VibeSquad/usa-86-uxr4/`.
  - The app is the real `dist/index.html?demo`, rebuilt from `42932a40` with `UI_OVERLAP_REBUILD=1` and served from a local static server.
  - `/__vibesquad/providers/usage` is mocked. Transitions and animations are off. TMPDIR is `~/.cache/vs-test-tmp/usa-86-ux4`.
- **Data:** a fresh `getUsageAsync()` snapshot from this branch's `server/providers-catalog.mjs`.
  - `failoverTotals.total7d` is 2525.
  - `reviewMatrix7d` is the same as in R3: 236 units, 44% self-review, 64 reviewer unknown.
  - All time includes the `dsp` (DeepSeek/OpenCode) writer row, with Claude × Unknown = 336.
- **New in R4, for each row label `th`** (Routing grid, matrix 7d, matrix all time) I recorded:
  - the number of distinct line tops from `Range.getClientRects()` over the label text;
  - the label width and height;
  - the computed `white-space` and `overflow-wrap`;
  - the text's right edge against the cell's right edge.
- **Carried over from R3:**
  - computed sticky background against the first opaque ancestor;
  - a pixel inside the sticky cell against the surface;
  - the fade-only render (table hidden; the largest channel difference in the left and right 30px against the middle);
  - a pixel scan across the sticky edge, at rest and scrolled 80px;
  - the wrap's `scrollWidth`/`clientWidth`.
- **Screens:**
  - Phone: 390x844 (`isMobile`, touch), Boring and Fun (Psycho), each in light and dark.
  - Desktop: 1920x1080, Boring light and dark. Overview → Providers → Routing → "Show all time" with the keyboard.
- **Errors:** no page errors in any of the 6 contexts.
- **Tests:** `node --test --test-name-pattern=phone test/usage-routing.test.mjs` gave pass 3, fail 0, skip 1 (the skip is the opt-in shots test that needs `USA84_SHOTS`).

## Status vs R3

| R3 item | Status now | Evidence |
|---|---|---|
| **M1:** phone Routing grid role labels break mid-word; the grid is 25% taller | **Fixed.** <br>• All 10 labels are on **1 line** in every combo. Computed `white-space: nowrap; overflow-wrap: normal`. <br>• Label column: Boring 87px, Fun 102px. Grid height: Boring **561px**, Fun **473px** (R3: 701 and 569). <br>• No label overflows its cell: the longest, "art-director", ends at x=115 in a cell ending at x=123 (Boring) and at 128 in 136 (Fun). | `p-boring-light-grid-rest.png`, `p-boring-dark-grid-rest.png`, `p-fun-light-grid-rest.png`, `p-fun-dark-grid-scrolled.png` |
| Matrix row labels wrap sensibly | **OK.** <br>• `src/UsageDashboard.tsx:722` inserts `<wbr>` before each "/". The matrix-only rule (`src/styles.css:6745`) uses `overflow-wrap: break-word` instead of `anywhere`. <br>• "DeepSeek/OpenCode" breaks to "DeepSeek" / "/OpenCode" (2 lines, 90px column). Claude, Gemini and Unknown stay on 1 line. <br>• On desktop the same label stays on 1 line (row height 31px). | `p-boring-dark-mxall-rest.png`, `p-fun-light-mxall-rest.png`, `1080-matrix-all.png` |
| Phone 7d and all-time matrices fit | **OK.** <br>• Wrap is 318/318 (Boring) and 322/322 (Fun) for both windows, and no cell extends past the wrap's right edge. <br>• The Unknown column text ends at x=276 (7d) inside a wrap ending at x=354, and "336" shows whole on all time. | `p-boring-light-mx7d-rest.png`, `p-*-mxall-rest.png` |
| Sticky bg = surface, edge visible (Boring and Fun × light and dark) | **OK, unchanged from R3.** Computed equals painted equals surface in every table: <br>• Boring light: Providers 247,246,243; Routing 255,255,255. <br>• Boring dark: 18,18,24 and 22,22,29. <br>• Fun light: 214,194,208 and 220,203,215. <br>• Fun dark: 51,37,92 and 7,4,15. <br>Edge scans show the 1px line and soft shadow: <br>• Boring light: 255 → **218,214,206** → 217 → … → 246. <br>• Boring dark: 22 → **43,43,56** → 59 → 52 → 42. <br>• Fun light: 220 → **176,146,167** → 190. <br>• Fun dark: 7 → **84,66,138** → 46 → 35. | `p-boring-light-prov-scrolled.png`, `p-fun-dark-prov-rest.png`, `p-fun-dark-grid-scrolled.png` |
| No false fade on tables that fit; the fade remains on tables that overflow | **OK.** <br>• **Tables that fit:** both matrices show **0/0** (left/right) in all 4 combos (R3: 4–6 levels of noise). The r3 change to a solid fade cover over 22px removed that noise. <br>• **Tables that overflow:** <br>&nbsp;&nbsp;– Providers at rest: 0 / 47–49 (Boring). <br>&nbsp;&nbsp;– Routing grid at rest: 0 / 38–52. <br>&nbsp;&nbsp;– Scrolled 80px: 38–52 on both sides. <br>&nbsp;&nbsp;– Scrolled to the end: back to 0 on the right. <br>• Fun Providers shows a left reading of 16–17 at rest. It is the same in R3 (17–18): the dashboard's dither band behind the transparent wrap (R3 nit n1), not a fade. | run log `usa-86-uxr4/run-phone.log` |
| Desktop 1080p: Providers and Routing | **No regression.** <br>• Page `scrollWidth` is 1920. The only clipped elements are the `.usage-sr` screen-reader captions. <br>• Sticky cells are `position: static` with no `::after`, so the phone rules don't leak. <br>• Matrix headlines: 7d "236 · 44% · 64"; all time "1731 · 12% · 463", with "336" whole. <br>• Providers rows are identical to R3 apart from live spend (Claude $243 → $253 today). | `1080-providers.png`, `1080d-routing.png`, `1080-matrix-all.png` |
| Phone page width | **OK.** `document.scrollWidth` is 390 in all 4 combos. | — |

## Invariants (focused)

- **Counts agree:** OK. On phone and desktop, the matrix headline matches the outlined cells over the total, and "reviewer unknown" matches the Unknown column's sum.
- **Exactly one selected tab:** OK.
- **No sideways page scroll on phone:** OK.
- **Nothing that explains WHY is truncated:** OK. The grid role labels are whole on one line again.

## Findings

### Critical
None.

### Major
None.

### Minor
None.

### Nits
- **n1 (new) · The grid label e2e test has a 1px margin and misses 2-line breaks.**
  - **The test:** `test/usage-routing.test.mjs:264-267` asserts each grid label `th` height is less than `lineHeight × 1.8 + 16`. But a `th` is as tall as its row, and the row's height comes from the 2-line data cells (count over cost).
  - **Today's margin:** Boring measures 51 against a threshold of 52, and Fun 43 against 48.
  - **Re-injecting the R3 rule:** the test fails 6 of 10 labels, so it does catch the R3 regression. It still passes the 2-line breaks "revi/ew", "plan/ner" and "wor/ker", because those rows stay 51px tall.
  - **Fix (XS, optional follow-up):** count line tops instead of measuring height. Select the label's contents with a `Range` and assert `new Set(getClientRects().map(r => Math.round(r.top))).size === 1`.
- **R3 n1 · Psycho dither band, and R3 n2 · edge at rest:** unchanged. No action, as R3 said.

## Owner decisions
None needed.

## Screenshots (`docs/ux-usa86-r4/`)

All shots use the live snapshot from this branch's server. `p-<vibe>-<scheme>-…` are phone 390 shots; `fun` is the Psycho layout. The full set is in `~/.vibesquad/scratch/VibeSquad/usa-86-shots/ux-r4/`.
- **Phone Routing grid (M1 fixed):** `p-boring-light-grid-rest.png`, `p-boring-dark-grid-rest.png`, `p-fun-light-grid-rest.png`, `p-fun-dark-grid-scrolled.png`.
- **Phone matrix:**
  - `p-boring-light-mx7d-rest.png`;
  - `p-boring-dark-mxall-rest.png` and `p-fun-light-mxall-rest.png` ("DeepSeek / /OpenCode" wrap).
- **Phone Providers:** `p-boring-light-prov-scrolled.png` (sticky column, edge, both fades), `p-fun-dark-prov-rest.png`.
- **Desktop 1080:** `1080-providers.png`, `1080d-routing.png`, `1080-matrix-all.png`.
