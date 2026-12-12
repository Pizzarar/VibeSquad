# UX review: usa-92 provider rows + fill/drain bars (@usa, R4)

Date: 2026-12-12, 2:42 PM ET. Branch `usa-92-provider-rows-bars`, tip `5d89513d`. Reviewer: UX Reviewer (worker). Previous round: `docs/UX_REVIEW_usa92_R3.md` (FAIL 0/2/1).

**Verdict: PASS 0/0/1** (0 critical, 0 major, 1 minor, plus 3 nits).

- R3 M1 (0px bars at narrow widths) is fixed.
- R3 M2 ("hits cap ~Sat" for a same-day cap) is fixed.
- The owner's 2:26 PM ET "drain" decision is in: credit bars drain.
- R3 m1's separator is back ("(stale)"), but the longer reading now wraps badly in Fun at 1024 and wider, including the default 1080 and 4K views. That is the one open minor (m1).

## Method
- **Harness:** the R3 harness, copied to `~/.vibesquad/scratch/VibeSquad/usa-92-ux4/drive.mjs`, with these changes:
  - a `VIBES` filter;
  - a `probe` mode: container width, the row grid, bar widths, and whether spend sits beside or below the bars;
  - a `boxes` mode that crops shots to a provider row.
- **Build:** a fresh build of `5d89513d`. `TMPDIR=~/.cache/vs-test-tmp/usa-92-ux4`.
- **Data:** `stress88`, `live`, and `eta` (rebuilt by `mketa.mjs` at run time).
- **Runs:**
  - `read` width sweep: 700, 800, 900, 1024, 1152, 1280 and 1920 in Boring and Fun light, with stress and eta data (28 runs).
  - The container-query boundary: 1160–1230 Boring and 900–960 Fun (17 runs).
  - `read` at 390, 1080 and 4K in all 4 themes, with live and stress data (24 runs).
  - `eta` at 1080 in all 4 themes.
  - `main` at 390 in all 4 themes.
  - `tones` at 390 and 1080 in all 4 themes.
  - 0 page errors.
- **Tests:** `node --test test/usage-provider-boxes.test.mjs test/usage-providers.test.mjs test/usage-helpers.test.mjs` gave tests 89, pass 87, fail 0, skipped 2. The two skips are the opt-in shot tests.

## Status vs R3

| R3 item | R4 status | Evidence |
|---|---|---|
| **M1** bars 0px and readings overrun spend below ~1150px | **Fixed.** The rows now stack by container width (`.usage-limits` ≤ 760px). Bars have a 96px floor in the row layout. See the sweep table below. | `t1024-boring-light-stacked.png`, `t1024-fun-light-row.png` |
| **M2** Gemini 5h "hits cap ~Sat" for a cap 1h 36m away | **Fixed.** In all 4 themes, the Overview reads "8% left · resets in 3h 5m / **hits cap in 1h 36m**". The Providers detail reads "… · burn 5%/h · **cap in 1h 36m**". The two now agree. Weekly windows are relative under 24h too: "hits cap in 15h 26m" (Claude, stress data). | `d-boring-dark-eta-gemini-5h.png`, `run-eta.log` |
| **m1** "resets 54m ago stale" with no separator | **Separator fixed, but the reading now wraps badly in Fun at ≥1024 (m1 below).** Boring and phone read "58% left · resets 1h 29m ago (stale)" on one line. | `d-fun-light-drain-and-stale.png` |
| R2 N4 / owner decision 2:26 PM ET: credit bar direction | **Done: drain.** DeepSeek credit is `data-mode="drain"`, tone red, fill 0px on a red track, with the red "exhausted" value (5.82–8.53:1). That matches the 0%-left 5h bar (Mistral) and the Qwen and Llama "capped" bars in the same OpenCode row: all four are empty red tracks. Kimi credit ($12.34, alert at $10) is a full teal bar. | `d-fun-light-drain-and-stale.png`, `p-*-opencode.png` |
| n-d value hue vs bar | Unchanged (not re-measured; no change in the diff). | — |

### M1 sweep (stress and eta data, light; light and dark share the geometry)

| Viewport | Boring: layout, smallest bar | Fun: layout, smallest bar | Reading past its row or into spend |
|---|---|---|---|
| 700 | stacked, 264px | stacked, 522px | none |
| 800 | stacked, 364px | stacked, 622px | none |
| 900 | stacked, 464px | stacked, 722px | none |
| 1024 | stacked, 588px | row, 183px | none |
| 1152 | stacked, 716px | row, 306px | none |
| 1280 | row, 112px | row, 426px | none |
| 1920 | row, 631px | row, 751px | none |
| Just above the switch (container 761–~790px: Boring 1165–1180, Fun 905–920) | row, **96px** (the floor) | row, **96px** | DeepSeek "balance −$0.06 · alerts paused" runs 6–28px past its row (nit n-f) |

- In the stacked layout, spend sits below the bars in every row.
- No run scrolls sideways.
- Every track in the section ends at the same x (`spreadR 0`) at every width.

## Findings

### Critical
None.

### Major
None.

### Minor

#### m1 · Fun: the stale reading breaks as "58% / left · / resets 1h 32m ago (stale)"
- **Job hurt:** 2, "can I trust this reading?" In the default Fun view at 1080 and 4K, Kimi's 5h reading takes 3 lines:
  - "58%" and "left" are split onto separate lines;
  - the second line ends in a bare "·", which R2 N3 had fixed and R3 confirmed.
- **Evidence:** the `read` runs flag `kimi/own/5h dot-edge:"58% ⏎ left · ⏎ resets 1h 30m ago (stale)"`:
  - in Fun light and dark at 1080 and 3200×1800 (4 of 4);
  - in Fun at 1024, 1152, 1280 and 1920×900;
  - in Boring only at the 1165px boundary.
  - Boring at 1080 and 4K, and every phone run, read correctly on one line.
  - Shot: `d-fun-light-drain-and-stale.png`, Kimi row.
- **Cause:** `UsageDashboard.tsx:243-244` joins everything with non-breaking spaces: "left ·", "resets 1h 32m ago" and "(stale)".
  - That makes "left · resets 1h 32m ago (stale)" one unbreakable run of about 33 characters.
  - The reading track is capped at `30ch` (`styles.css:5966`).
  - In Fun's monospace font, the run doesn't fit. The only real break is "58%|left", and `overflow-wrap: anywhere` (`:5989`) then forces a second break after "· ".
  - My R3 suggestion ("join it to the time with a non-breaking space") caused this.
- **Fix:**
  - Join "(stale)" with a normal space, so the reading breaks as "58% left · resets 1h 32m ago / (stale)".
  - Keep "(stale)" whole: a nowrap span, or add it as its own alternative in the `NoBreak` regex (`:208`).
  - Add a `read`-style assertion to the usa-92 e2e test, Fun at 1920: no reading line starts or ends with "·".
- **Files:** `src/UsageDashboard.tsx:208, 244`, `test/usage-providers.test.mjs`. **Effort:** XS.

### Nits
- **n-f · Just above the stack breakpoint, the DeepSeek notice overruns its row.**
  - At container widths of about 761–790px (Boring 1165–1180, Fun 905–920), bars sit at the 96px floor.
  - The nowrap "balance −$0.06 · alerts paused" then runs 6–28px past its row into the spend column. At Fun 905 it ends 9px past the spend column's left edge.
  - It doesn't collide with anything, because spend is at the top of the row (`w905-fun-light-deepseek-notice.png`).
  - Fix: raise the `@container` breakpoint to about 800px (`styles.css:6016`), or let "· alerts paused" break before the "·".
- **n-g · A credit bar is full whenever the balance is at or above the alert.**
  - Kimi has $12.34 with the alert at $10, and the bar is full, the same as a large balance would show.
  - The bar only starts to drain once the balance is below the alert (`usageHelpers.ts:1466`). That matches the owner's "full = money left", but the bar can't show a balance getting close to the alert.
  - This is a spec question, not a bug. See owner decision 1.
- **n-h · "hits cap in 24h 0m":** a weekly ETA just under 24h keeps the "0m" that "resets in 3h" drops. Cosmetic.
- An unreproduced flake: 1 of 28 sweep runs (Fun 700, eta data) measured the row layout with 0px bars. 6 reruns and 12 probes at the same size all stacked correctly. I'm not counting it.
- R2 n-a, n-b and n-c and R3 n-d carry over unchanged.

## Regression checks (390, 1080, 4K; Boring/Fun × light/dark)
- **Bar ends aligned:** `spreadR 0` at 1080 and 4K in all 4 themes, for live and stress data.
- **Toned values:** red is 5.82–8.53:1 and amber 5.66–12.94:1, including the red "exhausted" credit value. All are ≥ 4.5:1 (`run-tones.log`).
- **Phone:** spend comes last (`order[ok]` 4/4). Bars are 312–326px. `docSW` is 390.
- **Sideways scroll:** none. `docSW` equals the viewport width in every `read` run, from 390 to 3200.

## Invariants
- **One fact, one wording:** yes. Overview and detail now agree on cap ETAs.
- **Nothing that explains WHY is truncated:** yes. Cap reasons and credit notices are complete in every run. m1 is a bad wrap, not a truncation.
- **Same shape:** every bar has the same right edge at every width. Stacked rows share one shape.

## Owner decisions
1. **What should a full credit bar mean?** (n-g)
   - **Recommend:** keep the alert threshold as "empty", and scale "full" to the last top-up (or 2× the alert). Then $12.34 against a $10 alert reads as nearly drained.
   - Alternative: keep it as it is (full at or above the alert). It's simpler, but it only moves once you're already under the alert.
2. Carried from R1–R3, still open:
   - amber weekly bar when on track to cap (recommend yes);
   - 4K width cap (recommend keep).

## Screenshots (`docs/ux-usa92-r4/`)

| File | What it shows |
|---|---|
| `t1024-boring-light-stacked.png` | 1024 Boring: OpenCode stacked, with full-width empty red bars and spend last (M1 fixed) |
| `t1024-fun-light-row.png` | 1024 Fun: the row layout with 183px bars |
| `w905-fun-light-deepseek-notice.png` | 905 Fun, just above the switch: 96px bars, and the "alerts paused" notice past its row (n-f) |
| `d-fun-light-drain-and-stale.png` | 1080 Fun light: OpenCode's DeepSeek credit drained (empty, red, "exhausted") next to Mistral 0% 5h and the capped bars; Kimi's "58% / left · / …(stale)" wrap (m1) |
| `d-boring-dark-eta-gemini-5h.png` | 1080 Boring dark, eta fixture: Gemini 5h "hits cap in 1h 36m" (M2 fixed) |
| `k-fun-dark-gemini.png` | 3200×1800 Fun dark: the Gemini row |
| `p-boring-light-opencode.png`, `p-fun-dark-opencode.png` | 390: the OpenCode stack, spend last |

Logs are in `~/.vibesquad/scratch/VibeSquad/usa-92-ux4/`: `run-sweep.log`, `run-bound.log`, `run-band.log`, `run-read-main.log`, `run-eta.log`, `run-main-d.log`, `run-main-p.log`, `run-tones.log` and `read-*.json`.
