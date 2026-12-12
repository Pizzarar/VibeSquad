# UX review: usa-89 provider box layout (@usa, R2)

Date: 2026-12-12. Branch `usa-89-box-layout`, tip `7f919ac7` (fix round f1). Reviewer: UX Reviewer (worker). Previous round: `docs/UX_REVIEW_usa89_R1.md` at `dc53bed1` (PASS 0/0/2). Fixer report: `rn-03c41ee71106`.

**Verdict: PASS 0/0/1** (0 critical, 0 major, 1 minor, plus 1 new nit). m6 (limits below the Perfection art in Fun 1080) is still held for the owner and is not counted.

**Fixed since R1 (measured at all 24 combos: Boring/Fun × light/dark × 390/1080/4K × live/stress):**
- **m1 (Boring dark rule):** the sub-account rule went from 1.29:1 to **3.91:1**. Fun dark also rose, from 2.27:1 to **3.31:1**. Light themes are unchanged (9.2 and 6.01).
- **m2 (Fun phone WEEKLY):** the smallest label-to-bar gap went from 1.8px to **11.4px** (Fun) and **15.9px** (Boring). No label overflows its column anywhere: the worst case is now 3.4px inside the column, where it was 6.2px outside.
- **n2 (bright sub labels in Boring dark):** the sub labels are now `134,133,145`, just below the provider's own labels in luminance (0.239 against 0.248). The pool no longer reads as the loudest part of the box.

**New in this round:**
- **m1 · Fun dark sub-account text is 4.15:1.** The same 65% mix that fixed n2 in Boring dark pulls the Fun dark sub heading and labels below 4.5:1.
- **n3 · Fun 1080: the DeepSeek credit line now wraps.** "balance -$0.06 · alerts paused" breaks after "alerts", because the bar column lost 5px.

## Method
- **Harness:** `~/.vibesquad/scratch/VibeSquad/usa-89-ux2/drive.mjs`. It is the R1 harness with one new `f2` mode, which takes the same measurements on both builds:
  - every bar's label-to-bar gap and how far the label runs past its column;
  - bar width and start x;
  - computed colours of the sub labels and the provider's own labels;
  - a pixel-sampled sub-account rule against the box (element screenshot, mid-height).
- **Builds:** two fresh builds at 12:15 PM ET, served side by side:
  - this branch at `7f919ac7`;
  - a baseline, a `git archive` of `2ea454db` (R1 tip, the same source as `dc53bed1`), in scratch.
- **Run settings:** as in R1. `/__vibesquad/providers/usage` is mocked, transitions are off, the timezone is America/New_York, and TMPDIR is `~/.cache/vs-test-tmp/usa-89-ux2`.
- **Data:** the R1 fixtures (`live.json`, `stress88.json`, `pink.json`, `squad.json`).
- **Runs:**
  - `f2`: 48 runs (both builds × 24 combos).
  - `main`: 28 runs on the new build (24 combos plus 4 Squad-filter runs), for the footer, bar-length and spill invariants and the Providers wording check.
  - `regress`: computed-style diff of every element in Overview, Providers and Routing, base against new, for all 12 size × vibe × theme combos.
  - `zoom`: close-ups at DPR 3 on the phone (Boring light and dark, Fun light and dark) and DPR 1.2 at 4K.
- **Tests:** `node --test` on usage-provider-boxes, usage-providers, usage-provider-rows, usage-routing and ui-u4b-skin gave tests 91, pass 87, fail 0, skipped 4 (the opt-in shot tests). The new "usa-89 f1 e2e" test **ran and passed** (`ok 71`); it did not skip.
- **Errors:** 0 page errors in all runs. No sideways scroll (`docSW` = 390, 1920 and 3200).

## Status vs R1

| R1 item | R2 | Evidence |
|---|---|---|
| **m1** Boring dark rule 1.29:1 | **Fixed** at 390, 1080 and 4K. Rule `3.91:1` on every sub-account (Mistral, DeepSeek, Qwen, Llama, pool, Kimi). Fun dark 2.27 → `3.31:1`. Boring light 9.2 and Fun light 6.01 are unchanged. | `z-p-boring-dark-live-antigravity-cli.png`, `s-k-boring-dark-boxes.png` |
| **m2** Fun phone WEEKLY 1.8px from its bar | **Fixed** in every combo. Minimum gap is 11.4px in Fun and 15.9px in Boring, the same at all three sizes. The furthest a label reaches is 3.4px inside the column in Fun and 7.9px in Boring. In R1 a label ran 6.2px past the column (Fun phone), 1.7px (Boring phone) or 1.4px (Fun 1080). | `z-p-fun-light-live-antigravity-cli.png` |
| n1 wrapped footer sits higher | **Left as is, on purpose.** Footer bottoms still line up (Fun 1080 stress row `footTop 229/229/229/229/211`, `gapBelowFoot 13` ×5). I agree with the fixer: the only fix is to clip the "live:" list, which hides who is running. | `s-d-fun-dark-boxes.png` (Kimi) |
| **n2** Boring dark sub labels brighter than own | **Fixed.** Sub `134,133,145` (4.95:1, L 0.239) against own `155,114,232` (5.11:1, L 0.248). In Fun dark sub labels are `125,111,154`, well under own cyan (L 0.181 against 0.543), but see the new m1. Light themes unchanged. | `z-p-boring-dark-live-antigravity-cli.png` |
| m6 limits below the fold in Fun 1080 | **Held** for the owner. The boxes still start at y=821 in Fun 1080. | — |

## Brief checks

1. **m1, m2 and n2 are fixed in all of Boring and Fun × light and dark × 390, 1080 and 4K:** **yes.** All three hold in all 24 combos (table above). The 4 Squad-filter runs agree.
2. **Phone bars are shorter. Are they still readable?** **Yes.**
   - The label column grew from 45.6px to 55.2px on the phone (`calc(4.6 * 12px)`, with no phone override now). Bars lose 9.6px:
     - Boring 390: 188 → **178.4px**;
     - Fun 390: 195.6 → **186px**.
   - The shortest phone bar is Mistral's, next to the long "balance check failed": 144.2 → **134.6px** (Boring) and 142.8 → **133.2px** (Fun). The 26% weekly fill is still a clear 35px block (`z-p-fun-light-stress88-mistral.png`).
   - At about 5% shorter, the 1% and 13% fills still read at a glance.
   - Every bar in a box still has one length and one start x, sub-accounts included (28/28 `main` runs). Phone bars start at x=75 (Boring) and x=76 (Fun).
   - Desktop and 4K bars lose 4.8px (the column grows from 50.4 to 55.2px).
3. **No regressions against `2ea454db`:** **none, apart from n3.**
   - **Providers tab:** 0 differences in all 12 combos.
   - **Routing tab:** only "Nm ago" clock ticks.
   - **Overview, inside the boxes:** only the intended changes:
     - label, bar, fill, reset and ETA rects shift right by the 4.8px or 9.6px of column growth;
     - sub label and sub heading colours change, in dark themes only.
   - **One knock-on:** the OpenCode DeepSeek credit row in Fun 1080 grows from 33px to 48px, because its reset line now wraps (n3). The row's box height is unchanged (259, set by Antigravity), so footers still line up.
   - **Invariants:**
     - footers: equal `gapBelowFoot` in every row, in every run;
     - `spill []` for every box;
     - OpenCode wording on Providers: `BAD []` 24/24.

## Invariants
- **Counts agree:** yes. Spend in each box equals its Providers row, and status chips agree across box, row and detail.
- **Exactly one selected row:** yes.
- **Nothing that explains WHY is truncated:** yes.
  - The Llama cap reason wraps in full.
  - "balance check failed" wraps and is not clipped.
  - The n3 credit line wraps and is not clipped.
  - No `.usage-pbar-left` is clipped in any run.
- **One fact, one wording:** yes.

## Findings

### Critical
None.

### Major
None.

### Minor

#### m1 · Fun dark: the sub-account heading and labels drop to 4.15:1
- **Job hurt:** 2, monitoring at a glance. The heading names the pool ("3rd-party pool (Claude/GPT)", "DeepSeek credit", "kimi credit"). That is the one line that says why the extra bars exist, and in Fun dark it is now the dimmest text in the box, dimmer than its own "resets in" lines.
- **Evidence:**
  - The sub text is `125,111,154` on the box `20,12,38` = **4.15:1**, below 4.5:1 for 10–12px text. It was 8.41:1 at `2ea454db`.
  - The other themes are fine: Boring dark 4.95:1, Boring light 9.2:1, Fun light 6.01:1.
  - It is readable at DPR 3 (`z-p-fun-dark-live-antigravity-cli.png`) but faint at DPR 1 (`s-d-fun-dark-boxes.png`).
- **Cause:** `--usage-sub-text: color-mix(in srgb, var(--muted) 65%, var(--usage-box-bg))` (`src/styles.css:5975`) uses one mix for every dark theme. 65% is tuned to keep Boring dark's sub labels under its purple own labels, but Fun dark's muted is darker relative to its background, so the same mix lands under 4.5:1.
- **Fix** (lean first):
  1. **(Lean)** Add a Fun-dark-only mix of 75%: `html:not([data-vibe="boring"]):not([data-theme="light"]) .usage-pbox-sub { --usage-sub-text: color-mix(in srgb, var(--muted) 75%, var(--usage-box-bg)); }`. That gives `141,127,172`, **5.19:1**, still far below own cyan (L 0.238 against 0.543).
     - 70% would give 4.65:1, which passes but has no margin.
     - Boring dark must stay at 65%: 70% would make its sub labels brighter than its own labels again (L 0.272 against 0.248).
  2. Set the mix per vibe through a `--usage-sub-mix` token, if more vibes are coming.
  - **Test:** extend the "usa-89 f1 e2e" test so that in every combo the sub text against the box is at least 4.5:1. It already checks that sub labels are not brighter than own labels in dark.
- **Files:** `src/styles.css:5975`. **Effort:** XS.

### Nits
- **n3 · Fun 1080: "balance -$0.06 · alerts paused" now wraps between "alerts" and "paused".**
  - The bar column in the narrow Fun 1080 box (278px) lost 5px, so the OpenCode DeepSeek credit reset line goes from 220px to 215px and wraps to 2 lines (33 → 48px row).
  - Nothing is clipped, and the box height and footer line are unchanged. It splits a two-word state, though.
  - **Optional fix:** put a non-breaking space in "alerts paused", or make the " · alerts paused" segment `white-space: nowrap` so the whole state moves to line 2.
  - **Where:** the `usage-pbar-reset` span (`src/UsageDashboard.tsx:221`), which renders `bar.resetText`; or the CSS for `.usage-pbar[data-kind="credit"] .usage-pbar-reset`. XS.
  - **Shot:** `d-fun-light-boxes.png` (OpenCode).
- **n1 (from R1):** left as is, on purpose (see the status table).

## Owner decisions
1. **Overview order (usa-87 R1 m6, still held).** Should provider limits sit at the top of Overview, above the Perfection angel bezel and the bug inbox?
   - **Recommend: yes.** In Fun the boxes start at y=821 of 1080.
   - **Alternative:** keep the order and shrink the bezel to a 60px strip on Overview.

m1 and n3 are CSS and copy calls for @usa, not owner decisions.

## Screenshots (`docs/ux-usa89-r2/`)
The full set is in `~/.vibesquad/scratch/VibeSquad/usa-89-shots/ux-r2/`: 235 files, with every combo, the `r-*-{overview,providers,routing}-{base,new}.png` pairs against `2ea454db`, `run-f2.log`, `run-main.log`, `run-regress.log`, `run-zoom.log`, `facts-f2.json`, `facts-main.json` and `regress.json`.
- **m1 and n2 fixed, Boring dark phone:** `z-p-boring-dark-live-antigravity-cli.png`. The rule is visible, and the pool's labels are a step under Gemini's own.
- **Boring dark 4K, all sub-account kinds:** `s-k-boring-dark-boxes.png` (Mistral, DeepSeek, Qwen, Llama, pool, Kimi).
- **m2 fixed, Fun light phone:** `z-p-fun-light-live-antigravity-cli.png`. The pool's WEEKLY has a clear gap before its bar.
- **Shortest phone bar:** `z-p-fun-light-stress88-mistral.png` (133px).
- **New m1, Fun dark sub text:**
  - `z-p-fun-dark-live-antigravity-cli.png` (phone, DPR 3);
  - `s-d-fun-dark-boxes.png` (1080, DPR 1; it also shows the n1 Kimi footer).
- **n3, Fun 1080 credit line wrap:** `d-fun-light-boxes.png` (OpenCode).
