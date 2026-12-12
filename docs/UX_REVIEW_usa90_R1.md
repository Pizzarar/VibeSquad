# UX review: usa-90 XS leftovers (@usa, R1)

Date: 2026-12-12. Branch `usa-90-xs-leftovers`, tip `59dc5c11`. Reviewer: UX Reviewer (worker). Previous round: `docs/UX_REVIEW_usa89_R2.md` at `7f919ac7` (PASS 0/0/1, with m1 and n3 left over).

**Verdict: PASS 0/0/0** (0 critical, 0 major, 0 minor, plus 3 nits). m6 (limits below the Perfection art in Fun 1080) is still held for the owner and is not counted.

- **(a) Fun dark sub-account text is fixed.** It went from 4.15:1 to **5.19:1** in all 6 Fun dark combos (390, 1080 and 4K × live and stress). The other themes are unchanged: Boring dark 4.95, Boring light 9.2 and Fun light 6.01.
- **(b) The credit line is fixed.**
  - "alerts paused" and "balance -$0.06" never split, at any of 13 widths (320–3200), in Boring or Fun.
  - In Fun 1080 the line now breaks as `balance -$0.06 ·` / `alerts paused`.
- **No regressions** against `84586399` (usa-89 merged). Box, bar and footer geometry are identical in all 24 combos, and chips are unchanged in the `regress` diff.

## Method
- **Harness:** `~/.vibesquad/scratch/VibeSquad/usa-90-ux/drive.mjs`. It is the usa-89 R2 harness (serve, mock and open, plus the `regress` computed-style diff) with these new modes:
  - `f3` measures each box: the effective colour of every text node inside `.usage-pbox-sub` (alpha and opacity blended onto the box background), and the provider's own text the same way. It also records the rendered lines of every `.usage-pbar-reset` (from per-character client rects), bar width and x, label gap, row and footer geometry, spill, clipping and chips. It pixel-samples the background behind each sub heading to confirm the box colour.
  - `sweep` covers 13 widths (320, 360, 390, 430, 768, 1024, 1280, 1366, 1440, 1600, 1920, 2560 and 3200) × Boring and Fun dark × 4 fixtures.
  - `prov` checks the same credit wording in the Providers detail.
  - `zoom` takes per-box close-ups: phone at DPR 3, 1080 at DPR 1.
- **Builds:** two fresh builds at 12:28 PM ET:
  - this branch at `59dc5c11`;
  - a baseline, a `git archive` of `84586399` (the usa-89 merge plus the R2 docs) in scratch.
  - Checked that the new dist has `muted) 75%` and the baseline has none.
- **Run settings:** `/__vibesquad/providers/usage` is mocked, transitions are off, the timezone is America/New_York, and TMPDIR is `~/.cache/vs-test-tmp/usa-90-ux`.
- **Data:** the R2 fixtures (`live.json`, `stress88.json`), plus two new ones, `cny.json` and `cnylive.json`, in which every exhausted credit is `-CNY 1234.56`.
- **Runs:**
  - `f3`: 48 runs (both builds × 3 sizes × Boring and Fun × light and dark × live and stress);
  - `sweep`: 104 runs;
  - `regress`: 12 combos × both builds × 3 tabs;
  - `prov`: 10 runs;
  - `zoom`: 16 runs.
- **Tests:** `node --test` on usage-provider-boxes, usage-providers, usage-provider-rows, usage-routing and ui-u4b-skin gave tests 91, pass 87, fail 0, skipped 4 (the opt-in shot tests). The extended "usa-89 f1 e2e" test, which now asserts sub text ≥ 4.5:1, **ran and passed** (`ok 71`).
- **Errors:** 0 page errors in all runs. No sideways scroll (`docSW` equals the viewport width in every run).

## Status vs usa-89 R2

| R2 item | usa-90 R1 | Evidence |
|---|---|---|
| **m1** Fun dark sub text 4.15:1 | **Fixed** at 390, 1080 and 4K, in live and stress. The sub heading and sub labels are `141,127,172` on `20,12,38` = **5.19:1** (was `125,111,154` = 4.15). This holds for all six sub kinds: pool, DeepSeek, Mistral, Qwen, Llama and Kimi. The sub text is still well under own cyan and dimmer than its own reset lines (8.41:1). The pixel-sampled background behind every sub heading is `20,12,38`, which confirms the measurement. | `d-fun-dark-boxes.png`, `p-fun-dark-boxes.png`, `z-p-fun-dark-live-antigravity-cli.png`, `z-p-fun-dark-live-opencode.png` |
| (other themes) | **Unchanged**, base = new: Boring dark `134,133,145` 4.95:1 (still under own `155,114,232` 5.11:1); Boring light 9.2:1; Fun light 6.01:1. The lowest sub text anywhere is 4.95:1 (Boring dark). | `d-boring-dark-boxes.png`, `d-boring-light-boxes.png`, `d-fun-light-boxes.png` |
| **n3** Fun 1080: "alerts / paused" | **Fixed.** Fun 1080 now renders `["balance -$0.06 ·", "alerts paused"]` (was `["balance -$0.06 · alerts", "paused"]`). The row is still 48px, so box heights and footers are unchanged. All other combos stay on one line. The sweep found 0 bad breaks in 104 runs: the line wraps at 320 Fun, 1440 Boring and 1600 Fun, and always between phrases. | `z-d-fun-light-live-opencode.png`, `d-fun-light-boxes.png` |
| n1 wrapped footer sits higher | Left as is, on purpose (unchanged). | — |
| m6 limits below the fold in Fun 1080 | **Held** for the owner. The boxes start at y=926 on both builds. R2 measured 821 on `7f919ac7`; the extra height came with master content merged in `dfdfe498`, not from usa-90. | — |

## Brief checks
1. **Sub text ≥ 4.5:1 in every theme:** **yes.** The lowest values are Boring light 8.53 (the pink "exhausted"), Boring dark 4.95, Fun light 5.65 (the "13% left" / "balance check failed" value text, the same colour as the provider's own) and Fun dark 5.19. Each is the same at 390, 1080 and 4K.
2. **The credit line does not break between "alerts" and "paused", nor inside "balance …":** **yes**, at every width from 320 to 3200 in Boring and Fun. That includes the CNY case `balance -CNY 1234.56`, which never split (see n2 for the theory gap).
3. **No regressions in box layout, bars and chips:**
   - **Geometry:** for every box in all 24 combos these match exactly, base against new:
     - the box rect, footer top and gap below the footer;
     - every bar's x, width, label gap and row height;
     - the line count of every left label.
   - **Status chips** (`.usage-prov-status`): covered by the `regress` diff below, with 0 changes to rect, colour, border or text in the 12 live combos.
   - **Rows:** box heights and `gapBelowFoot` are equal within every row.
   - **Spill and clipping:** spill is `[]` and clipped is `[]` everywhere.
   - **Smallest label-to-bar gaps:** 11.4px (Fun) and 15.9px (Boring), the same as R2.
   - **`regress` diff:**
     - Providers tab: 0 differences in all 12 combos.
     - Routing tab: only "Nm ago" clock ticks.
     - Overview: only the intended changes:
       - two new nowrap `<span>`s inside the credit `.usage-pbar-reset`;
       - in Fun dark only, the sub heading and sub label colour moves from `0.489,0.437,0.603` to `0.552,0.497,0.673`;
       - one Review-card clock tick.
     - 0 rect changes.

## Invariants
- **Counts agree:** yes, as in R2. Providers has 0 differences, and the Overview box text changes only by the two nowrap spans, so box spend still equals its Providers row.
- **Exactly one selected row:** yes (Providers, OpenCode selected).
- **Nothing that explains WHY is truncated:** yes.
  - The cap reasons and "balance check failed" wrap in full.
  - The credit line wraps and is not clipped.
  - No `.usage-pbar-left` is clipped.
- **One fact, one wording:** yes. The text is identical; only the line breaks differ (n1).

## Findings

### Critical
None.

### Major
None.

### Minor
None.

### Nits
- **n1 · The Providers detail still splits the same phrases on the phone.**
  - **Job hurt:** 2, monitoring, a minor case. The same credit fact reads "balance / -$0.06" or "alerts / paused" there.
  - **Evidence:** `[data-testid="usage-provider-credits"]` renders:
    - 320 Boring dark: `["DeepSeek credit: exhausted ·", "balance -$0.06 · alerts", "paused"]`;
    - 390 Fun dark: `["DeepSeek credit:", "exhausted · balance", "-$0.06 · alerts paused"]`.
    - It fits on one line at 1280 and above.
  - **Cause:** `src/UsageDashboard.tsx:198` builds a plain string, `creditSubs.map((s) => \`${s.label}: ${creditText(s.bars[0])}\`).join(" · ")`, without `NoBreak`.
  - **Fix:** render each credit through `<NoBreak text={…} />`, or make `NoBreak` the shared renderer for `creditText`. XS.
  - **Shots:** `v-390-fun-dark-provider-detail-credits.png`, `v-320-boring-dark-provider-detail-credits.png`.
- **n2 · The `NoBreak` regex only protects "balance" plus the next word.**
  - `/(balance \S+|alerts paused)/` (`src/UsageDashboard.tsx:212`) protects "balance -$0.06", but for non-USD it keeps only "balance -CNY" together. `formatCreditBalance` (`src/usageHelpers.ts:264`) writes `-CNY 1234.56`, so the amount could drop to the next line on its own.
  - It never happened in the 52-run CNY sweep, because the breaks between phrases always came first. DeepSeek and Kimi can bill in CNY, so it is cheap to harden.
  - **Fix:** `/(balance -?(?:[A-Z]{3} )?\S+|alerts paused)/`, or a non-breaking space in `formatCreditBalance`'s `${cur} `. XS.
- **n3 · No test guards (b).**
  - The commit extends the e2e test for the contrast (a), but nothing asserts that the credit reset keeps "alerts paused" or "balance …" on one line.
  - **Fix:** in Fun 1080 (the one width that wraps), assert that no rendered line of `.usage-pbar-reset` ends in "alerts" or "balance". The per-character line grouping in `f3` is a working recipe. XS.

Not a finding: in Fun 1080 the separator `·` now ends line 1 (`balance -$0.06 ·`). That is normal wrapping and reads fine (`z-d-fun-light-live-opencode.png`).

## Owner decisions
1. **Overview order (usa-87 R1 m6, still held).** Should provider limits sit at the top of Overview, above the Perfection angel bezel and the bug inbox?
   - **Recommend: yes.** In Fun 1080 the boxes now start at y=926 of 1080, so only their top strip is above the fold.
   - **Alternative:** keep the order and shrink the bezel to a 60px strip on Overview.

n1–n3 are copy and test calls for @usa, not owner decisions.

## Screenshots (`docs/ux-usa90-r1/`)
The full set is in `~/.vibesquad/scratch/VibeSquad/usa-90-shots/ux-r1/`: 132 files, with every combo, the `r-*-{overview,providers,routing}-{base,new}.png` pairs against `84586399`, and the stress-fixture box shots. The logs and facts are in `~/.vibesquad/scratch/VibeSquad/usa-90-ux/`: `run-f3-{base,new}.log`, `run-sweep.log`, `run-regress.log`, `facts-f3-{base,new}.json` and `regress.json`.
- **Desktop 1920×1080, all four themes:** `d-boring-light-boxes.png`, `d-boring-dark-boxes.png`, `d-fun-light-boxes.png`, `d-fun-dark-boxes.png`.
- **Phone 390, all four themes:** `p-boring-light-boxes.png`, `p-boring-dark-boxes.png`, `p-fun-light-boxes.png`, `p-fun-dark-boxes.png`.
- **4K 3200×1800, Boring dark:** `k-boring-dark-boxes.png`.
- **(a) fixed, Fun dark phone at DPR 3:** `z-p-fun-dark-live-antigravity-cli.png` (the pool) and `z-p-fun-dark-live-opencode.png` (DeepSeek credit, one-line credit reset).
- **(b) fixed, Fun 1080 credit wrap:** `z-d-fun-light-live-opencode.png`.
- **n1, Providers detail on the phone:** `v-390-fun-dark-provider-detail-credits.png`, `v-320-boring-dark-provider-detail-credits.png`.
