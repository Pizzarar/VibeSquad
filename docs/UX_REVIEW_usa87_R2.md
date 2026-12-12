# UX review: usa-87 one box per provider (@usa, R2)

Date: 2026-12-12. Branch `usa-87-provider-boxes`, tip `499d7115` (fix round 1). Reviewer: UX Reviewer (worker). Previous round: `docs/UX_REVIEW_usa87_R1.md` (FAIL 0/1/6).

**Verdict: PASS 0/0/2** (0 critical, 0 major, 2 minor, plus 4 nits). m6 (limits below the Perfection art in Fun 1080) is held for an owner decision and is not counted.

**Fixed since R1:**
- **M1 is fixed.** The Overview box, the Providers table row and the detail panel now show the same status in the same order in all 18 combos. None of them says "% used".
- **m1–m5 are fixed.** Each of the 5 R1 minors is confirmed fixed below.

**New in this round:**
- **The light-theme bar fill (fixer's question).** The new amber fill has the same brightness as the lilac track: **1.01:1**. At 1% left the bar reads as empty, which is honest, but the amber cannot be seen.
- **OpenCode detail is out of date.** Its header still shows the old server line, and it says nothing about the Qwen and Llama caps.

## Method
- **Harness:** `~/.vibesquad/scratch/VibeSquad/usa-87-uxr2/drive2.mjs`, the R1 harness extended for this round.
  - It runs the real `dist/index.html?demo`, rebuilt fresh from `499d7115` at 16:26 UTC (11:26 AM ET) with `UI_OVERLAP_REBUILD=1`.
  - `/__vibesquad/providers/usage` is mocked. Transitions are off, and the timezone is America/New_York.
  - TMPDIR is `~/.cache/vs-test-tmp/usa-87-ux2`.
- **Data:**
  - **`live.json`:** a fresh `getUsageAsync()` from this branch's server, with 4 providers.
  - **`stress2.json`:** live data plus extra cases:
    - OpenCode `subCaps`: Qwen with "plan cap", and Llama with a long reason;
    - a custom "Mistral Vibe" that is **capped**, with 5h at 100% used and weekly at 74%;
    - Kimi stale with a long name, Qwen Code off, and Aider not installed.
  - **`squad.json`:** live data with the Squad filter set to `vibesquad`.
- **Combos** (each one checks box facts, the Providers tab, and the Antigravity detail):
  - Phone 390x844 touch: all 4 vibe × theme combos.
  - 1920x1080: all 4.
  - 3200x1800: all 4.
  - Stress: 1080 all 4, plus phone Boring light and Fun dark.
  - Squad filter: 1080 and 390, Boring dark and Fun light.
  - Fun is the real Fun layout (Squads screen, then the Usage panel).
- **Close-ups:** phone at DPR 3 and 4K at DPR 1.2 (the owner's 4K at 120%). I sampled pixels for the fill and track colours.
- **Tests:** `node --test` on `usage-provider-boxes`, `usage-providers`, `usage-provider-rows` and `usage-routing` gave tests 64, pass 60, fail 0, skipped 4 (the opt-in shot tests).
- **Errors:** 0 page errors and no sideways scroll in any combo (`docSW` 390, 1920 and 3200).

## Status vs R1

| R1 item | R2 | Evidence |
|---|---|---|
| **M1** Providers tab says ok / "99% · weekly" / "99% used" while the box says near cap / 1% left | **Fixed.** Row: `near cap · 1% left · weekly`. Detail: `near cap`, then "weekly 1% left", "5h 100% left", pool "13% left". Box order = row order = status in all 18 combos (`ORDER+STATUS MATCH`). No `% used` text anywhere on Overview or Providers. | `d-fun-dark-detail.png`, `s-d-boring-dark-providers.png` |
| **m1** fill should carry status | **Fixed, with a light-theme weakness (new m1).** Classes and sprites are right everywhere: `usage-ok` uses teal, `usage-warn` uses `meter-amber-*`, `usage-hot` uses `meter-pink-*`, and stale stays teal. In light themes amber is 1.01:1 against the track. | `z-p-boring-light-antigravity-cli.png` |
| **m2** pink means near cap on the bar, capped on the chip | **Fixed.** Antigravity 1% left and Claude 34% left (ETA) are amber. Only Mistral's 5h at 0% left and the DeepSeek credit are `usage-hot`. "not installed" and "no data" chips are muted. | `s-d-fun-light-boxes.png` |
| **m3** bars in one box have different lengths | **Fixed.** Within each group the widths are equal: 1080 Boring 119/119 (own) and 97/97 (pool), 390 phone 185/185 and 163/163. The WEEKLY gap is now 15–19px (was 5). | logs `run-desk.log`, `run-phone.log` |
| **m4** DeepSeek credit stated twice | **Fixed on the box.** The why-line reads "DeepSeek credit exhausted", and the sub-line reads "exhausted · balance -$0.06 · alerts paused". The amount appears once. **The Providers detail still shows the old line (new m2).** | `d-boring-light-boxes.png`, `o-boring-light-opencode-detail.png` |
| **m5** Codex "ok" with no data | **Fixed.** A muted `no data` chip, ranked after ok and stale and before off. The same chip shows in the Providers row. | `s-d-fun-light-boxes.png` |
| **m6** limits below the fold in Fun 1080 | **Held** (owner decision, unchanged). Boxes start at y=821 in Fun 1080; at 4K Fun they start at y=1024 of 1800. | `d-fun-light-boxes.png` |
| n3 sidebar "% used" | **Demo-only; not worth fixing here** (see Brief questions). | `l-fun-light-legend.png` |
| n4 Qwen/Llama | **Resolved by the fixer:** the line shows only when a cap or row exists. | `s-p-fun-dark-boxes.png` |

## Brief questions

1. **Is the 1% left Antigravity weekly bar in Boring light 390 legible?**
   - **As a quantity, yes.** The bar reads as empty: a 1.84px amber nub (1.17px at 1080 and 4K) on a 185px pale lilac track. It sits directly under a full teal 5H bar, and "1% left" (bold) plus the `near cap` chip both say the same thing.
   - **As a status colour, no.** In light themes the painted amber `rgb(247,191,92)` is **1.01:1** against the track `rgb(214,194,208)` (pixel-sampled from the DPR 3 shot), so only hue separates them. This also affects the 13%, 26% and 34% bars, where the fill length *is* the information. Dark themes are fine: amber is 8.57:1 against track `rgb(51,37,92)`.
   - **Verdict:** not a blocker, logged as **m1**.
   - **A note on capped bars:** at 0% left a capped bar has no fill, so its pink never paints. That is honest (empty = nothing left); the chip and pink "0% left" carry it.
2. **Squad tag on the spend line:** **works.** With the filter on, every box reads "today $X · squad Vibesquad" in Boring, Fun, 1080 and 390. With no filter there is no tag. See nit **n1** on placement.
3. **Qwen capped sub-line (stress fixture):** **works on the box.**
   - The lines read "Qwen · capped: plan cap" and "Llama · capped: daily request cap reached for meta-llama/llama-4-maverick, resets 00:00 UTC" (pink, 5.8–8.5:1 contrast).
   - Both are indented with the DeepSeek credit. The long reason wraps to 3 lines on the phone with nothing truncated.
   - **Not shown on the Providers row or detail:** see **m2**.
4. **Is the Fun sidebar "Provider signals" legend saying "% used" (`src/App.tsx:485`) worth fixing in this unit?** **No.**
   - The `% used` text renders only when `u.usedPct` is set.
   - Live, the sidebar data comes from `runnerUsageToQuota` (`src/antigravity.ts:332`), which never sets `usedPct`. It only sets `remainingLabel: "$cost · N turns"`.
   - So "Claude Code 62% used / Gemini 91% used" appears **only in `?demo`**, from `demoProviderUsage()` (`src/paseo.ts:343`). The owner never sees "% used" there on a real install.
   - **Fix it in a demo-data pass:** flip the demo pills to "% left" so `?demo` reviews stop showing it. That is XS and can go to @bug.
   - **Pre-existing aside, not this unit:** the live sidebar shows all-time "$cost · turns" per provider with no window label, next to boxes that show today and 7d. Worth a separate look.
5. **Regressions at 390, 1080 and 4K, Boring and Fun, light and dark:** **none found.**
   - No truncation or ellipsis in any box (`cut []`, `ell []` in every combo).
   - The lowest text contrast is 5.11:1 (Boring dark 10px window label, unchanged from R1).
   - The new "no data" chip is 6.0–10.1:1. The sub-cap text is 5.8–8.5:1.

## Invariants
- **Counts agree:** yes.
  - Spend: box = Providers row (today $0.47 / 7d $377, and $267 / $3174).
  - Status: box chip = row chip = detail chip, for every provider in all 18 combos.
  - Order: worst first on both tabs.
- **Exactly one selected tab or row:** yes. The Antigravity row is highlighted and its detail is open.
- **Nothing that explains WHY is truncated:** yes. The Llama reason wraps fully, and "Kimi K2 (custom provider with a long name)" wraps to 2 lines.
- **One fact, one wording:** **mostly.** The exception is the OpenCode detail header (m2).

## Findings

### Critical
None.

### Major
None.

### Minor

#### m1 · In light themes the amber bar fill has the same brightness as the track (1.01:1)
- **Job hurt:** 2, monitoring limits at a glance. The near-cap bars are the ones the owner most needs to read, and in light themes they are now the least legible bars on the screen.
  - Teal is 2.59:1 against the track, amber 1.01:1. The fill edge shows only through hue, which disappears for colour-blind viewers and on a dim panel.
  - Before f1 this bar was teal (2.59:1), so near-cap bars got harder to read.
- **Evidence:** `z-p-boring-light-antigravity-cli.png`. Painted colours:

  | Theme | Fill | Track | Contrast |
  |---|---|---|---|
  | Light | amber `247,191,92` | `214,194,208` | **1.01:1** |
  | Light | teal `26,134,138` | `214,194,208` | 2.59:1 |
  | Dark | amber `255,196,108` | `51,37,92` | 8.57:1 |
  | Dark | pink `255,104,168` | `51,37,92` | 5.0:1 |

  Same in Fun light (`d-fun-light-boxes.png`).
- **Cause:** `--u3-meter-amber: url(meter-amber-light.png)` (`src/styles.css:5642`) is a pale amber made for the dark meter well. On the light theme's lilac `.usage-bar` track (`--panel-alt`, `src/styles.css:3978`) it has nothing to stand against. The rule that applies it is new in f1 (`src/styles.css:6671`).
- **Fix** (any one, ranked; CSS only):
  1. **(Lean)** In light themes, drop the sprite for `usage-warn` and paint the flat colour the fill already computes, `rgb(138,87,0)` (the amber text colour, about 3.6:1 against the track):
     - `.usage-pbar.usage-warn .usage-bar-fill { background-image: none; }` under the light-theme selector.
     - Do the same for `usage-hot` if a capped bar ever has a fill.
  2. Give the light-theme track a 1px inset outline in the text colour, so any fill reads as a segment of a box.
  3. Ask @art for a darker light-theme amber sprite. That is the correct pixel-art fix but slower; the Art Director owns the sprite.
- **Also:** `min-width: 2px` on a non-zero fill, so 1% never rounds to an invisible sliver at 1080.
- **Files:** `src/styles.css`. **Effort:** XS.

#### m2 · OpenCode Providers detail still shows the old server line, and nothing about the Qwen/Llama caps
- **Job hurt:** 2. The owner clicks the OpenCode box name to find out why it is capped. The detail one click away words the same fact differently, and it drops the sub-caps the box just showed.
- **Evidence:** `o-boring-light-opencode-detail.png` (stress fixture; Fun dark is the same).
  - The detail header reads **"capped · cli cap · DeepSeek credit −$0.06"** (U+2212 minus, and the "cli cap" jargon R1 m4 removed).
  - Its Credits row reads **"-$0.06"** (hyphen).
  - In the same tab the table row above reads "capped · DeepSeek credit exhausted", and the box reads "DeepSeek credit exhausted".
  - "Qwen · capped: plan cap" and the Llama line appear on the box only. The Providers row and the detail never mention them.
- **Cause:**
  - The detail renders raw `r.statusDetail` (`src/UsageDashboard.tsx:158`). The row and the box use the rewritten why text (`providerWhyText`, `src/usageHelpers.ts:1348`, and the box's `why`).
  - `r.subCaps` is not rendered in `ProviderDetail`.
- **Fix:**
  - At `:158`, show the same why text the box uses.
  - Add a "Sub-accounts" line to the detail: "Qwen · capped: plan cap", "Llama · capped: …".
  - Use the box wording for the Credits row ("exhausted · balance -$0.06"), with one minus glyph.
  - **Test:** for the OpenCode stress fixture, the box, row and detail all contain "DeepSeek credit exhausted" and none contains "cli cap". The detail contains "Qwen · capped".
- **Files:** `src/UsageDashboard.tsx`, maybe `src/usageHelpers.ts`, tests. **Effort:** XS–S.

### Nits
- **n1 · The squad tag reads as if only "today" is filtered.**
  - "today $0.47 · squad Vibesquad   7d $377". The tag sits between today and 7d, and the 7d tooltip doesn't mention the filter, but 7d comes from the same squad-filtered rows.
  - It repeats in every box. At 1080 it pushes "none live" onto a second line in all 4 boxes (`q-d-boring-dark-boxes.png`).
  - **Fix:** say it once: a muted "spend: squad Vibesquad" line above the boxes, or one tag at the end of the footer covering both numbers. **Files:** `src/UsageDashboard.tsx:239`.
- **n2 · Pool bars are 22px shorter than the provider's own bars.** Antigravity: 119px own, 97px pool at 1080; 185px and 163px at 390. This comes from the 24px indent.
  - Bars compare correctly within each group, and the indent marks a different account, so it is acceptable.
  - Right-aligning the pool's bar start to the parent's would make all four bars one length.
- **n3 (pre-existing) · Two different "totals" on one Providers detail line.** "$0.47 today · $377 / 7d · $4774 in range ▁▁ total $377 · peak $372". The sparkline's "total" is the 7d sum, and "in range" is a different period.
  - **Fix:** rename the sparkline caption to "7d peak $372 (12-06)" and drop its "total" (`d-fun-dark-detail.png`).
- **n4 (demo) · The sidebar demo pills say "% used"** (question 4). Flip `demoProviderUsage()` to "% left". Queue to @bug.

## Owner decisions
1. **Overview order (R1 m6, still held).** Should provider limits sit at the top of Overview, above the Perfection angel bezel and the bug inbox?
   - **Recommend: yes.** In Fun at 1080 the boxes start at y=821, and the pool rows fall below the fold (`d-fun-light-boxes.png`).
   - **Alternative:** keep the order and shrink the bezel to a 60px strip on Overview.

The m1 colour fix is a UX/CSS call, not an owner decision. Option 3 (a new sprite) needs the Art Director, not the owner.

## Screenshots (`docs/ux-usa87-r2/`)
The full set (18 combos × Overview/boxes/Providers/detail, plus close-ups) is in `~/.vibesquad/scratch/VibeSquad/usa-87-shots/ux-r2/`.
- **M1 fixed:**
  - `d-fun-dark-detail.png` (real Fun 1080: row and detail both near cap / "1% left");
  - `s-d-boring-dark-providers.png` (stress Providers table, 8 rows in box order).
- **Overview:** `d-boring-light-boxes.png`, `d-fun-light-boxes.png`, `k-fun-dark-boxes.png`, `p-boring-light-boxes.png`.
- **Stress:**
  - `s-d-fun-light-boxes.png` (Mistral capped, OpenCode Qwen/Llama caps, no data, off, not installed);
  - `s-p-fun-dark-boxes.png` (390 phone).
- **m1:** `z-p-boring-light-antigravity-cli.png` (DPR 3, light, amber 1.01:1) against `z-p-boring-dark-antigravity-cli.png` (dark, 8.57:1).
- **m2:** `o-boring-light-opencode-detail.png`.
- **Squad tag (n1):** `q-d-boring-dark-boxes.png`.
- **Sidebar legend (question 4, n4):** `l-fun-light-legend.png` (demo data).
