# UX review: usa-89 provider box layout (@usa, R1)

Date: 2026-12-12. Branch `usa-89-box-layout`, tip `dc53bed1`. Reviewer: UX Reviewer (worker). Previous round: `docs/UX_REVIEW_usa88_R1.md` (PASS 0/0/2), whose m1 and m2 this unit fixes.

**Verdict: PASS 0/0/2** (0 critical, 0 major, 2 minor, plus 2 new nits). m6 (limits below the Perfection art in Fun 1080) is still held for the owner and is not counted.

**Fixed since usa-88 R1:**
- **Footers (m1) are fixed.** In all 28 runs, every box in a row has the same gap below its footer: 12px in Boring, 13px in Fun. That covers 390, 1080 and 4K, Boring and Fun, light and dark, plus live, stress and Squad data. The "today / 7d" line is one horizontal line again.
- **Nesting (m2) is fixed in light themes and in Fun dark.** The 2px rule now runs down the whole sub-account block, from the heading to the last reset line. The block's labels sit 8px in from the provider's own labels.
  - The rule reads at **9.2:1** in Boring light, **6.0:1** in Fun light and **2.27:1** in Fun dark.
  - **Boring dark is the exception: 1.29:1** (new m1).

**Still true:**
- Every bar in a box has one length and one start x, sub-accounts included (28/28 runs).
- No element spills out of its box.
- No regression on the Providers or Routing tabs.

**New in this round:**
- **m1 · In Boring dark the sub-account rule is barely visible.** It is 1.29:1, because only the light theme got the darker rule colour.
- **m2 · On the Fun phone, the pool's "WEEKLY" label nearly touches its bar.** The new fixed label column plus the 8px sub-account inset leaves 1.8px of clearance.

## Method
- **Harness:** `~/.vibesquad/scratch/VibeSquad/usa-89-ux1/drive.mjs`, the usa-88 R1 harness extended with:
  - label-text extents;
  - sub-block rule, height and last-row gap;
  - a pixel-sampled rule contrast (`rule` mode).
- **Builds:** two fresh builds at 12:00 PM ET, served side by side:
  - this branch at `dc53bed1`;
  - a baseline, a `git archive` of `3f6ac328` (usa-88, on origin), in scratch.
- **Run settings:** `/__vibesquad/providers/usage` is mocked, transitions are off, and the timezone is America/New_York. TMPDIR is `~/.cache/vs-test-tmp/usa-89-ux1`.
- **Data:** the same fixtures as usa-88 R1:
  - `live.json`: Antigravity with its 3rd-party pool, and OpenCode with the DeepSeek credit sub-account;
  - `stress88.json`: OpenCode with Qwen and the long Llama cap, plus Mistral and Kimi credit sub-accounts;
  - `pink.json`;
  - `squad.json`.
- **Combos:**
  - 390x844 touch, 1920x1080 and 3200x1800 (the owner's 4K at 120%), each in Boring and Fun, light and dark, for live and stress data: 24 runs.
  - Squad filter: 4 runs.
  - Fun uses the real Fun layout: the Squads screen, then the Usage panel.
  - Close-ups: phone at DPR 3 and 4K at DPR 1.2.
- **Regression diff:** for all 12 size × vibe × theme combos, I took the computed style of every element in the Overview, Providers and Routing panels on both builds and diffed them (20 properties plus rect and text).
- **Tests:** `node --test` on usage-provider-boxes, usage-providers, usage-provider-rows, usage-routing and ui-u4b-skin gave tests 90, pass 86, fail 0, skipped 4 (the opt-in shot tests). The new "usa-89 e2e: spend footers … same offset from the box bottom" test **ran and passed**; it did not skip.
- **Errors:** 0 page errors. No sideways scroll (`docSW` = 390, 1920 and 3200).

## Status vs usa-88 R1

| R1 item | R1 (usa-89) | Evidence |
|---|---|---|
| **m1** footers at different heights | **Fixed.** Gap below the footer: **12/12/12/12** (Boring 1080 and 4K live), **13/13/13/13** (Fun 1080 and 4K), and 12/12/12/12/12 plus 12/12/12 on the two stress rows. In usa-88 it was 118/12/149/188. Box heights in a row stay equal (286 in Boring, 259 in Fun). | `d-boring-light-boxes.png` against `r-d-boring-light-overview-base.png` (usa-88) |
| **m2** weak nesting cue | **Fixed, except Boring dark.** In every sub-account the rule runs the whole block: `lastBarGap 0`, block height 105px for the Antigravity pool in Boring and 90px in Fun. Sub labels and headings start 8px right of the provider's own labels (own `textL 12`, sub `textL 20`). Sub labels use the muted colour. Rule contrast: Boring light 9.2, Fun light 6.0, Fun dark 2.27, **Boring dark 1.29** (m1 below). | `z-p-boring-light-stress88-opencode.png`, `s-d-fun-light-boxes.png`, `z-p-boring-dark-live-antigravity-cli.png` |
| n1 failed credit says "no reset" | Unchanged (out of scope). | `s-d-boring-dark-boxes.png` (Mistral) |
| n2 long credit value shortens that box's bars | Unchanged (out of scope, accepted). | `s-d-fun-light-boxes.png` (Mistral) |
| m6 limits below the fold in Fun 1080 | **Held** for the owner. Boxes start at y=821 in Fun 1080 and y=1024 in Fun 4K, the same as before. | — |

## Brief checks

1. **Footers line up at the box bottom across a row:** **yes**, in every multi-box row (see the table).
   - When one footer wraps to two lines (Kimi in the stress fixture: "today $1.23 7d $12.50 / live: 1 reviewer · 1 worker"), its bottom still lines up. Its divider and "today" sit 18px higher than the neighbours' (nit n1).
2. **Sub-account blocks clearly read as nested:**
   - **Antigravity pool:** yes. The rule runs from "3rd-party pool (Claude/GPT)" down to "resets in 5d". Its 5H and WEEKLY labels sit 8px in and are muted, so they no longer read as a second copy of Gemini's own 5H and WEEKLY.
   - **OpenCode:** yes. The DeepSeek credit, Qwen and Llama blocks each carry their own full-height rule (`z-p-boring-light-stress88-opencode.png`).
   - **Mistral and Kimi credit:** yes.
   - **Exception:** in Boring dark the rule nearly disappears at DPR 1. There, the cue is mostly the indent and the heading (m1).
3. **Bars in one box are still the same length:** **yes.** In all 28 runs each box has one `barW` and one `barL`, sub-accounts included. Bars start at 70px from the box edge at 1080 Boring, 71px at 1080 Fun, and 66px or 67px on the phone.
4. **No regressions on the Providers and Routing tabs:** **none.**
   - **Providers:** 0 differences from usa-88 in all 12 combos. The OpenCode detail wording still passes (`BAD []` 24/24).
   - **Routing:** the only differences are "Nm ago" clock ticks between the two runs.
   - **Overview, outside the boxes:** only clock-tick text, plus one inbox-tabs margin that follows from that text's width.
   - **Overview, inside the boxes:** only this unit's intended changes:
     - the new `.usage-pbox-body` wrapper;
     - the sub label colour and 8px padding;
     - bar and footer rects.
5. **The label column's fixed basis** (`calc(4.2 * 12px)` = 50.4px, or 45.6px on the phone): it stays the same width at every size and vibe, which keeps bar starts consistent across boxes.
   - **Cost:** the Fun font (Silkscreen) plus the 8px sub-account inset is wider than the phone column (m2).

## Invariants
- **Counts agree:** yes. Spend in the box equals the Providers row. Status chips agree across box, row and detail.
- **Exactly one selected row:** yes. The OpenCode row is highlighted with its detail open.
- **Nothing that explains WHY is truncated:** yes.
  - The Llama cap reason wraps in full.
  - "balance check failed" wraps and is not clipped.
  - The long Kimi name wraps to 2 lines.
- **One fact, one wording:** yes.

## Findings

### Critical
None.

### Major
None.

### Minor

#### m1 · Boring dark: the sub-account rule is 1.29:1, so the block edge nearly disappears
- **Job hurt:** 2, monitoring at a glance. This is the theme where the pool's own labels are also the brightest text in the box (n2). Without a visible edge, the pool's 5H and WEEKLY rows read as more Gemini rows, held apart only by an 8px indent.
- **Evidence:**
  - Pixel-sampled rule `43,43,56` on box `22,22,29` = **1.29:1**.
  - The other themes: Boring light `74,69,88` on white = 9.2:1; Fun light 6.0:1; Fun dark `84,66,138` on `20,12,38` = 2.27:1.
  - At 1080 DPR 1 the rule is hard to find: `s-d-boring-dark-boxes.png`, the Antigravity pool and "mistral credit". At DPR 3 it is visible but faint: `z-p-boring-dark-live-antigravity-cli.png`.
- **Cause:** the rule colour is `--line` (`src/styles.css:5976`). Only light themes swap it to `--muted` (`src/styles.css:5977`). Boring dark's `--line` is a near-background hairline token.
- **Fix** (lean first):
  1. **(Lean)** Give dark themes a mid rule: `:root:not([data-theme="light"]) .usage-pbox-sub { --usage-rule: color-mix(in srgb, var(--muted) 55%, var(--navy)); }`. That is `117,116,127`, **3.9:1** in Boring dark, and it lifts Fun dark too.
  2. Use `--muted` in all themes. This is simpler, but the rule may then be brighter than the dark text around it.
  - **Test:** extend the usa-89 e2e to pixel-sample or compute the rule against `--navy`, requiring at least 3:1 in all four vibe × theme combos.
- **Files:** `src/styles.css:5976-5977`. **Effort:** XS.

#### m2 · Fun phone: the pool's "WEEKLY" overflows the label column and sits 1.8px from its bar
- **Job hurt:** 2. On the phone in Fun, the label and bar run together at a glance ("WEEKLY▬▬").
- **Evidence:**
  - Fun 390: sub-account "WEEKLY" text ends at x=64.8, the column ends at 58.6, and the bar starts at 67. The text overflows by 6.2px with **1.8px** clearance, against the normal 8px column gap.
  - Boring 390: 1.7px overflow, 6.3px clearance.
  - Fun 1080: 1.4px overflow, 6.6px clearance.
  - The provider's own labels and "CREDIT" fit everywhere.
  - Shot: `z-p-fun-light-live-antigravity-cli.png` (pool WEEKLY row).
- **Cause:** the fixed label column (`src/styles.css:5944`, and `:6008` on the phone, `calc(3.8 * 12px)` = 45.6px) does not budget for the 8px sub-account inset (`src/styles.css:5978`). Silkscreen 10px "WEEKLY" is about 44px wide, so 44 + 8 = 52px > 45.6px. In usa-88 the column was `4.2em`/`3.8em` of the box font, and the sub labels had no inset.
- **Fix** (lean first):
  1. **(Lean)** Add the inset to the column: `calc(4.2 * 12px + var(--sp-2, 8px))`, and `calc(3.8 * 12px + var(--sp-2, 8px))` on the phone. Bars start 8px later in every box, but stay consistent across boxes.
  2. Indent sub labels by 4px instead of 8px. That is weaker nesting, but needs no column change.
  - **Test:** for every `.usage-pbar-win`, the text's right edge is at or left of the column's right edge, at 390 and 1920, in Boring and Fun.
- **Files:** `src/styles.css:5944,5978,6008`. **Effort:** XS.

### Nits
- **n1 · A footer that wraps puts its divider and "today" higher than its neighbours.**
  - Kimi's two-line footer has `footTop` 207 against 225 for the rest of the Fun 1080 stress row, and 231 against 253 in Boring.
  - The bottoms line up, which is what the unit promised. The "today $X" scan line still steps up 18px in that box.
  - Only seen with a long "live:" list.
  - **Optional fix:** clip the "live:" span to one line (`white-space: nowrap; overflow: hidden; text-overflow: ellipsis`, full text in `title`), or move "live:" to the head.
  - **File:** `src/styles.css:5982`. XS.
- **n2 · In Boring dark the "muted" sub labels are brighter than the provider's own labels.**
  - Own labels are `--cyan-t` = `155,114,232` (purple). Sub labels are `--muted` = `195,192,207` (light grey). The intent was "secondary", but the pool's 5H and WEEKLY are the most prominent labels in the box.
  - Other themes are fine: in Fun dark, own is cyan 79,214,207 and sub is lavender. In the light themes they are similar in darkness but differ in hue.
  - **Fix:** in dark themes, mix muted toward the background, e.g. `color-mix(in srgb, var(--muted) 65%, var(--navy))`. In Boring dark that is `134,132,145`: 4.9:1 against the box and just below the own label's luminance (0.236 against 0.248). 70% would still be brighter than the own label. Or keep the own-label hue at reduced opacity.
  - **File:** `src/styles.css:5980`. XS.

## Owner decisions
1. **Overview order (usa-87 R1 m6, still held).** Should provider limits sit at the top of Overview, above the Perfection angel bezel and the bug inbox?
   - **Recommend: yes.** In Fun the boxes start at y=821 of 1080, and at y=1024 of 1800 at 4K.
   - **Alternative:** keep the order and shrink the bezel to a 60px strip on Overview.

m1, m2, n1 and n2 are CSS calls for @usa, not owner decisions.

## Screenshots (`docs/ux-usa89-r1/`)
The full set is in `~/.vibesquad/scratch/VibeSquad/usa-89-shots/ux-r1/`: 218 PNGs, with every combo on usa-89 plus `r-*-{overview,providers,routing}-{base,new}.png` pairs against usa-88. The same folder has `run-main.log`, `run-zoom.log`, `run-regress.log`, `regress.json` and `facts-main.json`.
- **Footers fixed (old m1):** `d-boring-light-boxes.png` (usa-89) against `r-d-boring-light-overview-base.png` (usa-88).
- **Nesting and footers, stress Fun light:** `s-d-fun-light-boxes.png`. It shows Mistral credit, the OpenCode DeepSeek, Qwen and Llama blocks, the Antigravity pool and Kimi credit.
- **OpenCode sub-accounts on the phone, Boring light:** `z-p-boring-light-stress88-opencode.png`.
- **m1 (Boring dark rule) and n2 (bright sub labels):**
  - `z-p-boring-dark-live-antigravity-cli.png`;
  - `s-d-boring-dark-boxes.png`, which also shows the n1 Kimi footer.
- **m2 (Fun phone WEEKLY):** `z-p-fun-light-live-antigravity-cli.png`.
- **4K Fun dark:** `k-fun-dark-boxes.png`.
