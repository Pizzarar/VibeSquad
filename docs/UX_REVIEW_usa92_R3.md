# UX review: usa-92 provider rows + fill/drain bars (@usa, R3)

Date: 2026-12-12. Branch `usa-92-provider-rows-bars`, tip `f1028ad4` (fix r2), compared against a build of the R2 tip `a8096ae7`. Reviewer: UX Reviewer (worker). Previous round: `docs/UX_REVIEW_usa92_R2.md` (PASS 0/0/4 + 3 nits).

**Verdict: FAIL 0/2/1** (0 critical, 2 major, 1 minor, plus 1 new nit). R2 N4 (credit vs cap bar direction) is still waiting on the owner and is not counted.

**What's fixed:**
- **R2 N1, bar lengths:** fixed at the sizes in the brief.
  - At 1080 and 4K, every bar track in the section now ends at the same x. The spread is 0px in all 24 desktop runs; at `a8096ae7` it was 101–161px.
  - The Llama cap reason now runs on one line under the bar, instead of 3–4 lines squeezed into the reading column.
- **R2 N2, toned value contrast:** fixed. Red and amber values measure 5.66–12.94:1 in all 4 themes. Fun light was 3.73 and 3.88.
- **R2 N3, reading wraps:** fixed at 1080 and 4K. No reading breaks mid-time, and no line starts or ends with "·". At `a8096ae7`, Fun had 3 such wraps.
- **Gemini ETA after the reset:** fixed where it could still happen. The Providers detail line no longer prints "cap in 5h 0m" under "resets in 3h 0m".
- **Phone stack:** no regression.
  - Spend comes last in 16 of 16 phone runs.
  - Bars are full width (312–326px).
  - The cap reason sits on its own line under the bar.
  - Nothing spills, and the page never scrolls sideways.

**What's left:**
- **M1:** between the phone breakpoint and about 1150px, every bar is drawn 0px wide, and readings run into the spend column. This is new from this fix, and it came from my own R2 suggestion.
- **M2:** the owner's string "8% left · resets in 3h · hits cap ~Sat" still renders for real data. The fix changed the test fixture that produced it, not the wording that misled.
- **m1:** the stale marker lost its "·": the reading is now "resets 54m ago stale".

## Method
- **Builds:** two fresh builds at 1:59 PM ET:
  - this worktree at `f1028ad4`;
  - a `git archive` of `a8096ae7` in scratch.
  - Both are served side by side.
- **Harness:** the R2 harness, copied to `~/.vibesquad/scratch/VibeSquad/usa-92-ux3/drive.mjs`, with three new modes:
  - `read` measures each reading line by line (from character rects), track left and right edges across the section, and overflow past each bar row and into spend;
  - `eta` reads every bar and the Providers detail line;
  - `hue` compares each value's colour with its bar's colour.
- **Run settings:** `/__vibesquad/providers/usage` is mocked, transitions are off, the timezone is America/New_York, and `TMPDIR=~/.cache/vs-test-tmp/usa-92-ux3`.
- **Data:**
  - `live` and `stress88`;
  - the boundary fixtures `thresh-a` and `thresh-b`;
  - a new `eta` fixture (`mketa.mjs`), built from stress with times relative to the run:
    - Gemini 5h at 92% used, resetting in 3h 5m, capping in 1h 36m (the owner's case);
    - the pool's 5h capping *after* its reset;
    - weekly windows capping before their reset;
    - Kimi with an unknown reset.
- **Matrix:** Boring and Fun × light and dark.
  - `read`: live and stress at 390, 1920×1080 and 3200×1800 on both builds (48 runs). Boundary and eta fixtures on the new build (36 runs). 360, 700 and 1024 (24 runs). A width sweep of 700–1600 on both builds (72 runs).
  - `main` (geometry and phone order): 24 runs.
  - `tones`: 16 runs.
  - `eta`: 16 runs.
  - `shots`: 36 runs.
- **Results:** 0 page errors and 0 FAIL lines.
- **Tests:** `node --test test/usage-provider-boxes.test.mjs test/usage-providers.test.mjs test/usage-helpers.test.mjs` gave tests 86, pass 84, fail 0, skipped 2. The two skips are the opt-in shot tests.
- **Scope:** same as R1 and R2: the Overview provider rows plus the Providers detail limit line that this fix touched. I did not drive the app-wide standard sequences, because the fix diff touches only `src/UsageDashboard.tsx`, `src/styles.css` and `src/usageHelpers.ts`.

## Status vs R2

| R2 item | R3 status | Evidence |
|---|---|---|
| **N1** ragged bar ends; Llama reason squeezed | **Fixed at 1080 and 4K. A regression below about 1150px (M1).** The track right-edge spread is **0px** at 1080 and 4K in every theme, for live, stress and boundary data. It was 101–161px. Every track is 631px in Boring and 751px (1080) or 811px (4K) in Fun. The Llama reason is one line under the bar. | `d-fun-light-stress88.png` vs `d-fun-light-stress88-r2.png` |
| **N2** Fun light toned values 3.73–3.88:1 | **Fixed.** Red values measure 5.82–8.53:1 and amber values 5.66–12.94:1, for 12px bold, at 390 and 1080, in all 4 themes. The new e2e assertion covers this. The values no longer match their bar's hue (n-d). | `run-tones.log`, `d-boring-light-value-hues.png` |
| **N3** readings wrap mid-time; lines start or end with "·" | **Fixed at 390, 1080 and 4K.** None of the 96 read runs breaks inside "resets in 1h 45m" or "… ago", or puts "·" at a line edge. At `a8096ae7`, the 8 Fun desktop runs had 2–3 each. The longest reading is 3 lines (was 4). | `run-read-main.log` |
| **N4** credit vs cap bar direction | **Open, waiting on the owner (not counted).** Unchanged: DeepSeek "exhausted" is still a full red bar, and Qwen and Llama "capped" are still empty red bars. | `d-fun-light-stress88.png` (OpenCode) |
| Owner/Buddy: Gemini 5h "8% left · resets in 3h · hits cap ~Sat" | **Not fixed for the case the owner saw (M2).** The rule "no ETA when the reset comes first" now also covers the Providers detail line ("cap in 5h 0m" is gone). The Overview row had that rule already, at `a8096ae7` `usageHelpers.ts:1441`, and the server has applied it since 11-25. The owner's string came from a cap that really was *before* the reset, and it still renders. | `d-boring-dark-eta-gemini-5h.png` |
| n-a stale bar looks like the gray tone | Unchanged. | — |
| n-b spend wraps in some rows | Unchanged. Mistral and Kimi wrap at Fun 1080. | `d-fun-light-stress88.png` |
| n-c today's spark is a stub | Unchanged. | — |
| Phone stack (M1 of R1) | **Pass, no regression.** On every phone run, the spend top is at or below the last bar or sub-row (16/16). Bars are 312–326px. Cap reasons go on row 3 under the bar. `docSW` is 390 (and 360). | `p-fun-light-stress88.png`, `p-boring-dark-stress88.png` |
| Fill/drain tones at the boundaries | **Pass, unchanged.** The thresh-a and thresh-b runs show the same tone at each boundary as R2, with 0 reading issues. | `run-read-bound.log` |

## Findings

### Critical
None.

### Major

#### M1 · Narrow desktop windows: every bar is 0px wide, and readings run into spend (regression from R2)
- **Job hurt:** 1 and 2, "can I still use this provider?", for anyone not running a wide window. In Boring, that is any window under about 1150px, such as half of a 1920 or 2560 screen, or a laptop with the sidebar open. With no bars at all, the row is a list of numbers, and some of them overlap the spend column.
- **Evidence** (width sweep, stress data, light; dark is the same):

  | Viewport | Boring bars, `a8096ae7` → `f1028ad4` | Fun bars, `a8096ae7` → `f1028ad4` | Worst overrun into spend (new) |
  |---|---|---|---|
  | 700 | 0 → 0 (12/12 zero) | 0–1 → 0 | Boring −239px, Fun −114px |
  | 800 | 0 → 0 | **0–97 → 0** | Boring −237px, Fun −16px |
  | 900 | 0 → 0 | 92–193 → 64 | Boring −159px |
  | 1024 | **0–62 → 0** (12/12) | 211–312 → 183 | Boring −39px |
  | 1152 | **24–185 → 0** (12/12) | 334–435 → 306 | none |
  | 1280 | 147–308 → 112 | 455–556 → 426 | none |
  | 1366+ | ≥194 | ≥490 | none |

  - At 1024 Boring, "100% left · resets in 1h 21m" runs into "today $0.47", and the DeepSeek "balance −$0.06 · alerts paused" runs 59px past its row (`t1024-boring-light-r2-vs-r3.png`). At 700 Boring, fill readings break one letter per line ("7 / 4 / % / u / s / e / d", up to 20 lines).
  - **The part below 900px in Boring is pre-existing:** `a8096ae7` already had 0px bars and per-letter wraps there.
  - **The new part:** Boring 1024–1152 and Fun 800 lose their bars completely, and the `nowrap` drain readings now overflow, by up to 189px.
  - The brief's three sizes (390, 1080, 4K) all pass, which is why the new e2e check (1920 only) does not catch this.
- **Cause:**
  - The bar row is `minmax(48px, 7ch) minmax(0, 1fr) minmax(0, 30ch)` (`src/styles.css:5965`). The reading track grows to its 30ch maximum before the `1fr` bar gets any space. When the row is narrower than about 7ch + 30ch + gaps, the bar gets nothing. I suggested this track in R2 N1; I did not test it below 1080.
  - `.usage-pbar-drain-reading { white-space: nowrap; }` (`:5991`) then pushes the 5h reading past the row.
  - The phone stack switches on the viewport (`@media (max-width: 680px)`, `:6017`), not on the space the rows actually have. In Boring, the sidebar takes about 400px, so at 1024 the section is only 622px wide but still gets the 3-column desktop row.
- **Fix:**
  - Switch the provider rows to the phone stack by **container** width:
    - add `container-type: inline-size` on `[data-testid="usage-limits"]`;
    - move the `:6017` rules into `@container (max-width: 760px)`.
    - The stack is already tested and gives full-width bars.
  - Give the bar a floor, so the reading shrinks first: `minmax(48px, 7ch) minmax(96px, 1fr) minmax(0, 30ch)`.
  - Let `.usage-pbar-drain-reading` wrap again below that point. The `NoBreak` spans already keep "resets in 1h 21m" together.
  - Extend the usa-92 e2e test: at 1024×768 Boring, every `.usage-pbar .usage-bar` is ≥ 96px wide, and no reading's right edge passes `.usage-pbox-spend`'s left edge.
- **Files:** `src/styles.css:5965, 5991, 6017-6027`, `test/usage-providers.test.mjs` (the usa-92 row test). **Effort:** S.

#### M2 · Gemini 5h still says "hits cap ~Sat" when the cap is 1h 36m away (the owner's report, not fixed)
- **Job hurt:** 1, "when will Gemini cap?" The most urgent fact on the page (a 5h window capping within the hour) prints as a weekday. On a Saturday, "~Sat" reads like a week away, or like a cap after the reset. That misreading is exactly the bug the owner reported.
- **Evidence:**
  - **Where the owner's string came from:** the usa-92 shot fixture. `lim87` resets every window in 3h (`test/usage-providers.test.mjs:296`). Antigravity's 5h is 92% used (`:304`). The shot test set its `etaToCap` to now+1h. So the cap really was *before* the reset, and the "no ETA after reset" rule never applied.
  - **What the fix changed:**
    - It moved the fixture's ETA to now+4h (`:607`), so the committed captures no longer show the string.
    - It added `capEtaBeforeReset` (`src/usageHelpers.ts:247`). On Overview that does the same thing as the old `hits` check (`a8096ae7` `usageHelpers.ts:1441`).
    - The server has applied the same rule since 11-25 (`server/limits-read.mjs:69`).
  - **The owner's case with the `eta` fixture** (92% used, resets in 3h 5m, burn 5%/h), in all 4 themes on both builds:
    - Overview: "8% left · resets in 3h 5m / **hits cap ~Sat**".
    - Providers detail, same window: "8% left · resets in 3h 5m · burn 5%/h · **cap in 1h 36m**".
    - So the two places disagree about the same fact.
  - Shot: `d-boring-dark-eta-gemini-5h.png`. The top block is `a8096ae7` detail, the middle is `f1028ad4` detail ("cap in 5h 0m" is gone from the pool line), and the bottom is the Overview row.
- **Cause:** `capDay` is weekday-only (`src/usageHelpers.ts:1427`), and `limitBar` uses it for every window (`:1455`). Weekday precision suits a weekly window, not a 5h one.
- **Fix:**
  - When the ETA is under 24h away, print the relative time, as the reading's own "resets in …" and the detail line already do: "hits cap in 1h 36m". Keep "~Sun" for ETAs 24h or more away.
  - Put the `etaText` inside the drain reading's `NoBreak` pattern, so "in 1h 36m" never splits.
  - Add a box test: 5h at 92% used, reset +3h, ETA +1h36m gives `hits cap in 1h 36m`.
  - Re-shoot with the old +1h fixture case kept, so the capture shows the urgent state rather than hiding it.
- **Files:** `src/usageHelpers.ts:1427, 1455`, `test/usage-provider-boxes.test.mjs`, `test/usage-providers.test.mjs:607`. **Effort:** XS.

### Minor

#### m1 · Stale readings lost their separator: "resets 54m ago stale" (regression from R2)
- **Job hurt:** 2, "can I trust this reading?" "stale" is the only text that explains why the bar is grey (R2 n-a). Run on with no separator, "ago stale" reads as one phrase.
- **Evidence:** Kimi 5h, in all 8 phone and 1080 runs. At `a8096ae7` it read "58% left · resets 54m ago · stale"; it now reads "58% left · resets 54m ago stale". At Fun 1080, "stale" wraps to its own line, so only the phone and Boring runs show the run-on text. Screen readers get "ago stale" too. Shot: `p-fun-light-stress88.png`, column 3, top.
- **Cause:** `{resetText && " "}stale` (`src/UsageDashboard.tsx:245`). The R2 N3 fix dropped the "·" so that no line would start with one.
- **Fix:** don't bring back a bare "·", because that recreates R2 N3's line that starts with "·". Either option works:
  - write "resets 54m ago (stale)", joined to the time with a non-breaking space;
  - always put "stale" on its own line (`display: block`), as Fun 1080 already shows it.
- **Files:** `src/UsageDashboard.tsx:245`. **Effort:** XS.

### Nits
- **n-d · The value colour no longer matches its bar.**
  - The N2 fix uses `--pink-t` and `--amber-t` (`src/styles.css:5984-5985`):
    - red bars now carry plum text in light themes (`rgb(128,43,100)` against a `rgb(186,55,55)` bar) and pink text in dark themes;
    - amber values in Boring light are `rgb(70,42,46)`, almost the body text colour `rgb(29,26,36)` (`d-boring-light-value-hues.png`, "74% used" and "87% used").
  - The contrast is right, and the bar still carries the tone. Plum for red matches the "capped" chip, but in light themes the amber cue in the text is gone.
  - A possible fix: a text-only `--usage-c-t` per tone (light: red `#a12a2a`, amber `#7a4700`, both ≥ 5.5:1 on the Fun light box).
- R2 n-a, n-b and n-c carry over unchanged.

## Invariants
- **Counts agree:** spend, status and bars come from the same `ProviderBox` fields as at R2.
- **One fact, one wording:** **no** for cap ETAs. The same window reads "hits cap ~Sat" on Overview and "cap in 1h 36m" in the detail (M2).
- **Exactly one selected row:** n/a on Overview.
- **Nothing that explains WHY is truncated:** yes at 390, 1080 and 4K. Cap reasons are now one full-width line. Below about 1150px, readings overrun into spend (M1), and "stale" lost its separator (m1).
- **Same shape:** every bar in the section has the same left and right edge at 1080 and 4K (0px spread). Below about 1150px, every bar has the same 0px width (M1).

## Owner decisions
1. **Which way should a credit bar point?** Carried from R2, N4.
   - **Recommend: drain**, matching 5h and caps.
   - Alternative: keep fill, and change the reading back to "% used".
2. **How should a near cap ETA read?** This is M2's wording.
   - **Recommend: relative under 24h**, "hits cap in 1h 36m", matching "resets in …" on the same line.
   - Alternative: a clock time, "hits cap ~3:37 PM". It is shorter, but needs the ET zone and a conversion.
3. Carried from R1 and R2, still open:
   - amber weekly bar when on track to cap (recommend yes);
   - 4K width cap (recommend keep).

## Screenshots (`docs/ux-usa92-r3/`)

| File | What it shows |
|---|---|
| `d-fun-light-stress88.png` | 1080 Fun light, top rows: equal track ends, cap reasons under the bar, no mid-time wraps |
| `d-fun-light-stress88-r2.png` | the same at `a8096ae7`: ragged ends, squeezed Llama reason, "1h / 27m" wrap |
| `d-boring-light-value-hues.png` | Boring light reading column: plum red values, near-black amber values (n-d) |
| `k-fun-dark-stress88-top.png` | 3200×1800 Fun dark, top rows |
| `t1024-boring-light-r2-vs-r3.png` | 1024 Boring, `a8096ae7` (left) vs `f1028ad4` (right): bars gone, reading runs into "today $0.47" (M1) |
| `d-boring-dark-eta-gemini-5h.png` | Providers detail at `a8096ae7` / `f1028ad4` and the Overview row: "cap in 1h 36m" vs "hits cap ~Sat" (M2) |
| `p-fun-light-stress88.png`, `p-boring-dark-stress88.png` | 390 stress, split into 3 columns: spend last, full-width bars, cap reasons under the bar, "ago stale" (m1) |

The full set is in `~/.vibesquad/scratch/VibeSquad/usa-92-ux3/`:
- `shots/`;
- `run-read-main.log`, `run-read-bound.log`, `run-read-mid.log`, `run-read-mid-cmp.log`, `run-sweep.log`, `run-main.log`, `run-tones.log`, `run-hue.log`, `run-eta2.log`;
- `read-*.json`, `facts-*.json`, `mketa.mjs` and `eta.json`.
