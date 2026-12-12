# UX review: usa-88 provider box polish (@usa, R1)

Date: 2026-12-12. Branch `usa-88-provider-boxes-polish`, tip `0bf97b3a`. Reviewer: UX Reviewer (worker). Previous round: `docs/UX_REVIEW_usa87_R2.md` (PASS 0/0/2), whose items this unit fixes.

**Verdict: PASS 0/0/2** (0 critical, 0 major, 2 minor, plus 2 nits). m6 (limits below the Perfection art in Fun 1080) is still held for the owner and is not counted.

**Fixed since usa-87 R2:**
- **Light-theme fills (m1) are fixed.** Amber now paints at **3.25:1** against the track and pink at **3.31:1** (pixel-sampled). The 2px floor holds at 390, 1080 and 4K.
- **OpenCode wording (m2) is fixed.** The box, Providers row and detail all say "DeepSeek credit exhausted". The row and detail now list the Qwen/Llama caps.
- **Squad tag (n1) is fixed.** It appears once, as a caption above the boxes.
- **Pool bar length (n2) is fixed.** Every bar in a box is now the same length, sub-accounts included.

**CSS move out of U4b:** **no regression.** Across the Overview, Providers and Routing tabs, the only differences from usa-87 are this unit's intended changes. There is one side effect, below.

**New in this round:**
- **m1 · Footers no longer line up.** The spend footers in one row of boxes sit at different heights. In usa-87 they were pinned to the bottom of each box. The fixer flagged this; the shots show it.
- **m2 · Nesting is weaker.** A pool's windows now sit flush with the provider's own windows. The only cue is a faint 2px rule beside the sub-account heading.

## Method
- **Harness:** `~/.vibesquad/scratch/VibeSquad/usa-88-ux1/drive.mjs`, an extension of the usa-87 R2 harness.
- **Builds:** two fresh builds at 16:41 UTC (11:41 AM ET), served side by side:
  - this branch at `0bf97b3a`;
  - a baseline, a `git archive` of `6faa7ca5` (usa-87) in scratch.
- **Run settings:** `/__vibesquad/providers/usage` is mocked, transitions are off, and the timezone is America/New_York. TMPDIR is `~/.cache/vs-test-tmp/usa-88-ux1`.
- **Data:**
  - `live.json`: the R2 live snapshot.
  - `stress88.json`: the R2 stress fixture with fresh `checkedAt`, plus:
    - Kimi credit at **$12.34 left**;
    - Mistral credit with **balance check failed**;
    - OpenCode with Qwen "plan cap" and the long Llama reason.
  - `pink.json`: a capped DeepSeek credit with $3 left, so the pink fill has length, and a low Claude credit.
  - `squad.json`: live data with the Squad filter on.
- **Combos:**
  - 390x844 touch, 1920x1080 and 3200x1800 (the owner's 4K at 120%), each in Boring and Fun, light and dark, for live and stress data: 24 runs.
  - Squad filter: 4 runs.
  - Fun uses the real Fun layout: the Squads screen, then the Usage panel.
  - Close-ups: phone at DPR 3, and 4K at DPR 1.2, with fill and track colours pixel-sampled.
- **Regression diff:** for all 12 size × vibe × theme combos, I took the computed style of every element in the Overview, Providers and Routing panels on both builds and diffed them. The 20 properties include font family, size and weight, colours, background image, padding, margin, borders, white-space and rect.
- **Tests:** `node --test` on usage-provider-boxes, usage-providers, usage-provider-rows, usage-routing and ui-u4b-skin gave tests 89, pass 85, fail 0, skipped 4 (the opt-in shot tests).
- **Errors:** 0 page errors. No sideways scroll in any combo (`docSW` = 390, 1920 and 3200).

## Status vs usa-87 R2

| R2 item | R1 (usa-88) | Evidence |
|---|---|---|
| **m1** light amber fill 1.01:1 against track | **Fixed.** Light theme: amber is flat `#9a5a00`, painted `154,90,0`, **3.25:1**. Pink is `180,55,122`, **3.31:1**. Dark themes are unchanged (amber 8.57:1, pink 5.0:1). **2px floor:** the 1% left bar is `fillW 2` at 390, 1080 and 4K. A 0% bar has no fill, as before. | `z-p-boring-light-live-antigravity-cli.png`, `z-p-boring-light-pink-opencode.png` |
| **m2** OpenCode detail old wording, no sub-caps | **Fixed.** Detail header: "capped · DeepSeek credit exhausted". Credits: "DeepSeek credit: exhausted · balance -$0.06 · alerts paused". New **Sub-accounts** line: "Qwen · capped: plan cap" / "Llama · capped: daily request cap reached for meta-llama/llama-4-maverick, resets 00:00 UTC". The Providers row lists both caps in pink under the chip. "cli cap", "−" and "% used" appear nowhere in all 24 combos (`BAD []`). | `s-d-boring-light-oc-detail.png`, `s-d-fun-dark-providers.png` |
| n1 squad tag in every box | **Fixed.** One caption: "spend: squad Vibesquad (limit bars are global)". It appears in 4/4 squad combos, with 0 boxes carrying the tag in their footer. "none live" stays on one line at 1080. | `q-d-boring-dark-boxes.png` |
| n2 pool bars 22px shorter | **Fixed.** In all 28 runs, every bar in a box has one width and one start x, sub-accounts included. Live 1080 Boring: 117px, start 75px. Phone: 184px, start 69px. **Cost:** see m2. | `run-main.log` |
| n3 sparkline "total" wording | Unchanged (pre-existing, out of scope). | — |
| n4 demo sidebar "% used" | Unchanged (demo only). Queue to @bug. | — |
| m6 limits below the fold in Fun 1080 | **Held** for the owner. Boxes start at y=821 in Fun 1080 and y=1024 in Fun 4K. | — |

## Brief checks

1. **Light-theme amber and pink fills:** **visible.**
   - Light amber is 3.25:1 against the track and light pink 3.31:1. Both are flat colours (`background-image: none`). Measured at 390, 1080 and 4K, in Boring and Fun.
   - Fun light uses the same flat colours, because the rule keys on `:root[data-theme="light"]`.
2. **The 2px floor:** **holds.** Antigravity weekly at 1% left draws a 2px amber nub in every light and dark combo. It is clearly visible at DPR 3 (`z-p-boring-light-live-antigravity-cli.png`).
3. **OpenCode detail and row wording, with Qwen/Llama sub-caps:** **matches the box** (see the table above).
4. **Squad tag once per section:** **yes.** It is one muted caption above the boxes, on the Overview only.
5. **Credit text grows without spilling:** **yes.** No element extends past its box in any of the 28 runs (`spill []`).
   - "$12.34 left" fits on one line everywhere.
   - "balance check failed" fits on one line on the phone (column 120px). At 1080 Fun it wraps to 2 lines inside the 14ch column.
   - **Cost:** the shared value column takes width from that box's own window bars too (nit n2).
6. **Bars in a box are one length, sub-accounts included:** **yes** (see n2 in the table). **Is nesting still clear?** Mostly; see **m2**.
7. **Footer alignment across boxes in a row:** **lost** (m1).
8. **Regression from the CSS move (font, spacing, colours, Fun skin):** **none.**
   - **Providers tab:** 0 differences from usa-87 in all 12 combos.
   - **Routing tab:** the only differences are "51m ago → 52m ago" clock ticks between the two runs.
   - **Overview:** every difference sits inside the provider boxes and is one of this unit's own changes:
     - box, bars and sub-account blocks change from flex to grid;
     - the sub-account indent moves from the block to its heading;
     - light warn/hot fill becomes a flat colour;
     - `.usage-pbar-left` changes from `nowrap` to wrapping;
     - footer `margin-top` changes from auto to 0.
   - **Nothing else moved:** no font-family, font-size, colour or rect change on any element outside the boxes, so nothing below them shifts.

## Invariants
- **Counts agree:** yes.
  - Spend: box = Providers row.
  - Status chips: box = row = detail.
  - Order: worst first on both tabs.
- **Exactly one selected row:** yes. The OpenCode row is highlighted with its detail open.
- **Nothing that explains WHY is truncated:** yes.
  - The Llama reason wraps in full on the box, row and detail.
  - "balance check failed" wraps and is not clipped.
  - "Kimi K2 (custom provider with a long name)" wraps to 2 lines.
- **One fact, one wording:** yes, now including the OpenCode detail.

## Findings

### Critical
None.

### Major
None.

### Minor

#### m1 · Spend footers in one row of boxes sit at different heights (regression from usa-87)
- **Job hurt:** 2, monitoring at a glance. "today $X · 7d $Y" is the line the owner scans across providers. In usa-87 it formed one horizontal line along the bottom of each row. Now the eye has to hunt for it in each box.
- **Evidence:**
  - **1080 Boring light, live data:** footers sit 143, 249, 113 and 73px from the tops of four 286px-tall boxes. The empty space below them is 118, 12, 149 and 188px.
  - **The same box in usa-87:** footer `margin-top` was 89.6, 136.5 and 176.1px (auto), so every footer touched the bottom.
  - This happens at 1080 and 4K, in Boring and Fun. The phone is unaffected because it has one box per row.
  - Shots: `d-boring-light-boxes.png` against `r-d-boring-light-overview-base.png`, and `d-fun-light-boxes.png` against `r-d-fun-light-overview-base.png`.
- **Cause:** `.usage-pbox` is now a grid with `align-content: start` (`src/styles.css:5942`). `.usage-pbox-foot` uses `align-self: end` (`src/styles.css:5977`). That only aligns the footer within its own auto-sized row track, so the leftover height goes below the last row instead of above the footer. The old `margin-top: auto` worked only in the flex column.
- **Fix** (lean first):
  1. **(Lean)** Wrap the head, why, bars and sub-accounts in one body element that is itself `display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; align-content: start`. Then give the box `grid-template-rows: 1fr auto`. The footer pins to the bottom and the bars keep one length.
  2. Make the box a flex column again (with `.usage-pbox-foot { margin-top: auto }`), and put the bars and sub-accounts in one inner grid that owns the three columns, with the sub-accounts as its subgrids. This is the same result with the grid moved one level down.
  - **Test:** for boxes sharing a row at 1920, `box.bottom - foot.bottom` is equal (within 1px).
- **Files:** `src/UsageDashboard.tsx:226-249`, `src/styles.css:5942,5977`. **Effort:** S.

#### m2 · Sub-account windows now sit flush with the provider's own windows; the only nesting cue is a faint rule beside the heading
- **Job hurt:** 2. In Antigravity the owner reads two "5H" and two "WEEKLY" rows in one box. The pool's bars and labels start at exactly the same x as Gemini's own. The "3rd-party pool (Claude/GPT)" heading still separates them, but nothing marks where the pool block ends.
  - In usa-87 a 2px rule ran down the whole sub-account block, which was indented 24px.
  - Now the rule is only as tall as the heading line. In light themes it is `rgb(218,214,206)` on white, about 1.4:1.
  - This was the trade-off I flagged in R2 n2. One bar length was the right call, but the block lost its edge.
- **Evidence:**
  - `z-p-boring-light-live-antigravity-cli.png` (DPR 3): the pool's 5H/WEEKLY labels are at the same x as the provider's.
  - `s-d-fun-light-boxes.png`: Mistral's CREDIT row reads as a third window.
  - `sub nameIndent 24`; bars `barL` is equal for own and sub-account bars in every box.
- **Cause:** `.usage-pbox-sub` is now a subgrid with no margin, padding or border. The rule and indent moved onto `.usage-pbox-sub-name` only (`src/styles.css:5972-5974`).
- **Fix** (CSS only; the bar length stays shared):
  1. **(Lean)** Draw the rule down the whole block without moving any track: `.usage-pbox-sub { box-shadow: inset 2px 0 0 var(--line); }`, plus `.usage-pbox-sub .usage-pbar-win, .usage-pbox-sub-name { padding-left: var(--sp-2, 8px); }`. Drop the name's own margin and border.
     - "WEEKLY" at 10px still fits the 4.2em / 3.8em label column. Check at 390.
     - Use a darker rule colour in light themes (for example `var(--muted)` at 50%) so it reads at about 3:1.
  2. Mute the window labels inside sub-accounts (`color: var(--muted)`), so the provider's own 5H/WEEKLY stay cyan and the pool's read as secondary.
- **Files:** `src/styles.css:5972-5975`. **Effort:** XS.

### Nits
- **n1 · A failed credit check reads "balance check failed / no reset".**
  - "no reset" is true of any balance, but it tells the owner nothing next to a failure.
  - **Fix:** for `!ok`, set `resetText` to the last read, e.g. "checked 1m ago · retrying", or to the last good balance if one exists.
  - **File:** `src/usageHelpers.ts:1447` (`creditBar`). XS. Seen in `s-p-boring-dark-boxes.png`, where `stress88.json` gives the Mistral credit status `error`.
- **n2 · One long credit value shortens every bar in that box.**
  - The shared `fit-content(14ch)` value column widens to the "balance check failed" text, so Mistral's own 5H/WEEKLY bars are **86px**, against **139px** in the other boxes of the same Fun 1080 row. On the phone it is 140px against 184px.
  - Bars still compare correctly within a box, and nothing spills, so this is acceptable.
  - **Optional fix:** a shorter value, "check failed" (12ch), with the detail on the reset line. That keeps the column at its 9ch minimum in the common case.

## Owner decisions
1. **Overview order (usa-87 R1 m6, still held).** Should provider limits sit at the top of Overview, above the Perfection angel bezel and the bug inbox?
   - **Recommend: yes.** In Fun the boxes start at y=821 of 1080, and at y=1024 of 1800 at 4K.
   - **Alternative:** keep the order and shrink the bezel to a 60px strip on Overview.

m1 and m2 are layout/CSS calls for @usa, not owner decisions.

## Screenshots (`docs/ux-usa88-r1/`)
The full set is in `~/.vibesquad/scratch/VibeSquad/usa-88-shots/ux-r1/`: about 200 PNGs, with every combo on usa-88 plus `r-*-{overview,providers,routing}-{base,new}.png` pairs for the regression diff. The same folder has `run-main.log`, `run-zoom.log` and `regress.json`.
- **m1 (footers):**
  - `d-boring-light-boxes.png` (usa-88) against `r-d-boring-light-overview-base.png` (usa-87);
  - `d-fun-light-boxes.png` against `r-d-fun-light-overview-base.png`.
- **m2 (nesting):** `z-p-boring-light-live-antigravity-cli.png`, `s-d-fun-light-boxes.png`.
- **Light fills and 2px floor:** `z-p-boring-light-live-antigravity-cli.png` (amber, 1% nub), `z-p-boring-light-pink-opencode.png` (pink with length).
- **Credit growth:** `s-d-fun-light-boxes.png` ($12.34 left, balance check failed wrapping at 1080), `s-p-boring-dark-boxes.png` (phone).
- **OpenCode wording:** `s-d-boring-light-oc-detail.png`, `s-d-fun-dark-providers.png`.
- **Squad caption:** `q-d-boring-dark-boxes.png`.
- **4K Fun dark:** `k-fun-dark-boxes.png`.
