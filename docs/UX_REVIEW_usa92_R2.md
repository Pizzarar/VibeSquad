# UX review: usa-92 provider rows + fill/drain bars (@usa, R2)

Date: 2026-12-12. Branch `usa-92-provider-rows-bars`, tip `a8096ae7` (fix commit after a merge of origin/master), compared against a build of the R1 tip `b9111248`. Reviewer: UX Reviewer (worker). Previous round: `docs/UX_REVIEW_usa92_R1.md` (FAIL 0/1/6 + 2 nits).

**Verdict: PASS 0/0/4** (0 critical, 0 major, 4 minor, plus 3 nits).

**What's fixed:**
- **M1 (phone stack order) is fixed.** On a 390px phone every row now reads name → all bars, including sub-rows → spend. This holds in all 4 themes, for live and stress data. A new e2e test guards it.
- **m2:** phone bars are full width.
- **m3:** a drained bar is no longer the same as an unused one.
- **m4:** the capped Qwen and Llama sub-rows now have bars.
- **m5:** the sparkline is readable.
- **m6:** the credit readings lead with the balance.
- **n1:** stale bars are muted.
- **n2:** on phone, drain readings stay on one line.
- **1080 width:** the bars are 666–881px, up from 503–551px, and the empty band between the reading and spend is gone.
- **No overflow:** no row spills or clips, and the page never scrolls sideways (390/1920/3200).

**What's left:** four minor findings.
- **The new reading column has broken the equal bar length.** Each bar's track now ends wherever its own reading starts, up to 161px apart.
- **Coloured values are under 4.5:1 in Fun light.** The m3 tone colour takes the key values ("99% used", "exhausted", "capped") down to 3.73–3.88:1.
- **Fun readings wrap mid-duration at 1080.**
- **The credit bar and the cap bar point opposite ways.** "Exhausted" is a full red bar, while "capped" is an empty red bar, and they sit in the same row. This questions my own R1 leans.

## Method
- **Builds:** two fresh builds at 1:41 PM ET:
  - this worktree at `a8096ae7`;
  - a `git archive` of `b9111248` (R1) in scratch.
  - Both are served side by side.
- **Harness:** the R1 harness, copied to `~/.vibesquad/scratch/VibeSquad/usa-92-ux2/drive.mjs`. I added a `tones` mode, which measures the contrast of the coloured values, the stale and drained bar styles, and the drained track against the normal track.
- **Run settings:** `/__vibesquad/providers/usage` is mocked, transitions are off, the timezone is America/New_York, and `TMPDIR=~/.cache/vs-test-tmp/usa-92-ux2`.
- **Matrix:** Boring and Fun × light and dark × 390×844, 1920×1080 and 3200×1800.
  - `main`: `live` and `stress88` on both builds, 48 runs.
  - `thresh-a` and `thresh-b` (the boundary fixtures): new build only, at 390 and 1080, 16 runs.
  - `colors`: 12 runs on stress plus 8 on live.
  - `tones`: 8 runs.
  - `shots`: 32 runs.
- **Results:** 0 page errors and 0 FAIL lines. `docSW` equals the viewport width in every run.
- **Tests:** `node --test test/usage-provider-boxes.test.mjs test/usage-providers.test.mjs` gave tests 39, pass 37, fail 0, skipped 2. The two skips are the opt-in shot tests.
- **Scope:** same as R1. I did not drive the app-wide standard sequences (project A→B, Ctrl+J, Needs-you, `?agent=`, 10+ alerts). The fix diff touches only the Overview provider rows (`src/UsageDashboard.tsx`, `src/styles.css`, `src/usageHelpers.ts`). The master merge brings in terminal and kicker changes that are outside this surface.

## Status vs R1

| R1 item | R2 status | Evidence |
|---|---|---|
| **M1** phone: spend between the bars and the sub-accounts | **Fixed.** In each row, the spend top is at or below the bottom of the last bar or sub-row, in all 16 phone runs. At R1 this failed in 4 of 8 stress rows. Example: OpenCode's last sub ends at y691 and its spend starts at y701. | `p-boring-dark-stress88.png`, `p-fun-light-stress88.png` |
| **m1** desktop: slack in the reading column | **Fixed, but it caused N1.** The reading column is now `fit-content(26ch)` and the identity column is `minmax(200px,.8fr)` (295px, was 361px). The bars are 666–827px in Boring and 780–881px in Fun at 1080 (were 503 and 551). The gap from the reading to spend is a constant 32px. | `d-boring-dark-live.png` |
| **m2** phone bars −28% | **Fixed.** Phone bars are 316–326px in Boring and 312–322px in Fun (were 122–136px). Each bar sits on its own line under "label value". The tallest reading is 51px (was 86px). | `p-*.png` |
| **m3** drained bar = unused bar | **Fixed, but it caused N2.** A red drain bar now has a tinted track and a 1px red inset. Its value is red. The drained track measures 1.24–1.27:1 against a normal track and 1.43–2.09:1 against the box, and with the red value text it is easy to tell apart, Fun light included. | `d-fun-light-drain-vs-unused.png` |
| **m4** Qwen/Llama caps have no bar | **Fixed.** Each now has a "LIMIT" row with an empty red drain bar, "capped · plan cap" / "capped · daily request cap …", `aria-valuetext="capped"`, and no bars missing. The Llama reason now wraps in the reading column instead of the identity column (N1). | `d-fun-light-stress88.png` |
| **m5** sparkline | **Fixed.** It is 142×28 (was 94×22 on desktop and 94×16 on phone). Today's bar is amber, and there is a "peak $1623 (12-06)" caption. A zero-spend provider shows "no spend in 7d" instead of a stray baseline. Today's bar is still a 1.6px stub when it is small against the peak, but the caption carries the numbers. | `d-boring-dark-live.png` |
| **m6** credit labels | **Fixed.** Kimi reads "**$12.34 left** / alert at $10". DeepSeek reads "**exhausted** / balance -$0.06 · alerts paused", and "exhausted" appears only once. The duplicate OpenCode why-line is gone. The bar direction is still open (N4). | same |
| **n1** stale looks healthy | **Fixed, with a nit.** A stale bar gets `grayscale(1)` at 65% opacity. That grey is close to the "<30% left" gray tone (n-a). | `d-fun-light-drain-vs-unused.png` (last row) |
| **n2** phone drain reading breaks after "·" | **Fixed on phone.** No drain reading wraps at 390. **It came back at Fun 1080** (N3). | — |
| Fill/drain tones at the boundaries | **Pass, unchanged.** Fill: 0/1/69 teal, 70/89 amber, 90/92/100 red. Drain: 100/31/30 teal, 29/25/10 gray, 9 red. Same in all 4 themes, at 390 and 1080. | `run-thresh.log` |
| No overflow | **Pass.** `spill []` and `clip []` on every row, in all 48 main runs. | `run-main.log` |
| Fold, stress | **Unchanged.** Fun 1080 shows 2 of 8 rows on first load, Boring 1080 shows 4 of 8, and 4K shows 8 of 8. Live shows 4 of 4 everywhere. | `run-colors.log` |

## Findings

### Critical
None.

### Major
None.

### Minor

#### N1 · Desktop: every bar is now a different length (regression from R1)
- **Job hurt:** 2, scanning the bar column. Bars that mean the same thing end at different x. At R1 every bar was the same length, which was the usa-89 invariant that R1 m1 asked to keep.
- **Evidence:**
  - Bars still start at the same x, but their right edges spread across 101–161px:
    - Boring dark, stress 1080: 666–827px;
    - Fun light: 780–881px;
    - R1: 0px spread.
  - The spread happens inside a single row, too: Kimi 124px, OpenCode 120px, Antigravity 91px.
  - Two "100% left" bars, Antigravity's own 5h and the pool's 5h, end 7px apart. A 74%-used weekly bar sits 79px longer than the 0%-left 5h bar above it.
  - The readings are right-aligned, so their left edges are ragged too.
  - The Llama cap reason is squeezed into 3 lines (Boring) or 4 lines (Fun) at the end of a 780px empty bar.
  - Shots: `d-fun-light-stress88.png` and `d-boring-light-stress88-top.png`, against `d-fun-light-stress88-r1-top.png`.
- **Cause:**
  - `.usage-pbar` is its own grid per bar, with `grid-template-columns: minmax(48px, 7ch) minmax(0, 1fr) fit-content(26ch)` (`src/styles.css:5965`).
  - `fit-content` sizes the third track to each bar's own reading, so `1fr` changes per bar.
- **Fix:**
  - Use a fixed reading track, `minmax(0, 30ch)` rather than `fit-content(26ch)`. 30ch fits "100% left · resets in 1h 45m" in Fun's monospace (see N3). Every bar is then the same length, about 70px shorter than the longest bar today.
  - For a cap-only sub (`kind === "cap"`), let the reason wrap under the bar (`grid-column: 2 / -1; grid-row: 2`), so it gets about 900px instead of 187px.
  - Add back an e2e check: at 1080, every `[data-testid="usage-pbar"] .usage-bar` has the same `left` and `width` (±1px) within a theme.
- **Files:** `src/styles.css:5965` (and the cap rule near `:5988`), `test/usage-providers.test.mjs`. **Effort:** XS–S.

#### N2 · Fun light: the coloured values drop to 3.73–3.88:1 (regression from R1)
- **Job hurt:** 2. The values you most need to read are the ones that got harder to read:
  - "99% used", "87% used";
  - "exhausted", "capped", "0% left".
- **Evidence:**
  - From `run-tones.log`, for 12px bold text in Fun light:
    - red value: 3.88:1;
    - amber value: 3.73:1.
  - At R1 the same values were default text at 10.96:1.
  - The other themes pass:
    - Boring light: 5.69 / 5.47;
    - Boring dark: 5.92 / 8.2;
    - Fun dark: 6.22 / 8.61.
  - The "capped · plan cap" reading also uses two reds side by side: the value at 3.88 and the reason in `--pink-t` at 5.82.
  - This came from my R1 m3 fix, which said "the light red `#ba3737` is ≥4.5:1". That is true on white, but not on Fun light's tinted box (`rgb(224,209,220)`).
- **Cause:**
  - `.usage-pbar[data-tone=red|amber]:not([data-stale]) .usage-pbar-value { color: var(--usage-c) }` (`src/styles.css:5984-5985`) reuses the bar-fill colour as the text colour.
  - In light themes `--usage-c` is `#ba3737` / `#9a5a00` (`src/styles.css:5975-5976`).
- **Fix:**
  - Colour the value with the text-safe tokens the row already uses: `--pink-t` for red, as the cap reason does (5.82 in Fun light), and `--amber-t` for amber, as "hits cap ~Sun" does (5.66).
  - Or darken `--usage-c` for text only, under `:root[data-theme="light"]:not([data-vibe="boring"])`.
  - Add a contrast assertion (≥4.5) for `.usage-pbar-value` in all 4 themes to the existing colour test.
- **Files:** `src/styles.css:5975-5985`. **Effort:** XS.

#### N3 · Fun 1080: drain readings wrap mid-duration
- **Job hurt:** 2. When does the window reset?
- **Evidence:**
  - At 1920×1080 in Fun:
    - "100% left · resets in 1h / 45m" breaks inside the duration;
    - "58% left · resets 34m ago / · stale" starts its second line with "·".
  - Boring does not wrap, because its proportional font fits in 26ch. Monospace "100% left · resets in 1h 45m" is 28ch.
  - DeepSeek's "balance -$0.06 · / alerts paused" leaves a "·" at the end of the line, in both vibes.
  - This is R1 n2, which is fixed on phone and now shows up on desktop.
  - Shot: `d-fun-light-stress88.png` (Antigravity, Kimi rows).
- **Cause:**
  - The 26ch cap on the reading track (N1).
  - `NoBreak` (`src/UsageDashboard.tsx:207-208`) only keeps "balance X" and "alerts paused" together, not "resets in …".
  - `.usage-pbar-reading` sets `overflow-wrap: anywhere` (`src/styles.css:5988`).
- **Fix:**
  - The 30ch track from N1.
  - Add `resets (in )?\S+( \S+)?( ago)?` to the `NoBreak` pattern.
  - Attach the separator to the following span, so a line never starts or ends with "·".
- **Files:** `src/UsageDashboard.tsx:207-208, 238-242`, `src/styles.css:5965`. **Effort:** XS.

#### N4 · Credit and cap bars point opposite ways (this questions the spec and my R1 leans)
- **Job hurt:** 2 and 3. Can I use this key or model?
- **Evidence:** in OpenCode, the three sub-rows mean "you can't use this", yet they draw two opposite bars:
  - DeepSeek "exhausted" is a **full** red bar (credit is fill mode: % used of the $10 reference);
  - right under it, Qwen and Llama "capped" are **empty** red-tinted bars (drain mode, 0% left), and so is Mistral's 5h "0% left".
  - Kimi's "$12.34 left" draws an **empty** bar (0% used), while a "100% left" 5h draws a **full** one. So "left" wording sits on bars that grow in both directions.
  - Shot: `d-boring-dark-live.png`, OpenCode row.
- **Cause:**
  - `overviewMeter` gives credit the weekly fill mode (`src/usageHelpers.ts:1397-1398`) and gives caps drain mode (`:1392`).
  - Both follow my R1 leans: m6 "keep the fill bar" and m4 "empty red drain bar". Together with the m6 relabel to "$X left", they conflict.
- **Fix** (lean): make credit a **drain** meter.
  - `pct = clamp(balance / reference × 100)`, using `drainBarTone`, so it matches its own "$X left" wording and the 5h and cap rows.
  - Kimi at $12.34 against $10 would show full teal. DeepSeek at −$0.06 would show empty with the red track, the same picture as "capped".
  - This needs a one-line spec change (credit uses the drain label and direction). See Owner decision 1.
- **Files:** `src/usageHelpers.ts:1391-1398`, the credit test in `test/usage-providers.test.mjs`. **Effort:** XS once decided.

### Nits
- **n-a · A stale bar looks like the gray "<30% left" tone.** `filter: grayscale(1); opacity: .65` (`src/styles.css:5986`) turns a 58%-left teal bar grey, the same hue as a 25%-left bar. The "· stale" text and the width tell them apart. A fix: keep the hue and use only `opacity: .45`, or add a dashed track.
- **n-b · Spend wraps to two lines in some rows only.** At Fun 1080, "today $3.20 / 7d $20.00" (Mistral, Kimi) wraps in the fixed 142px column, while "today $0.47 7d $377" fits. Drop the decimals at or above $10, or let the totals always stack.
- **n-c · Today's spark bar is a 1.6px stub** when today is small against a big peak (Antigravity $0.47 against $372). It is amber, so it can be found. The caption has only the peak, not today's value, but today's value is printed just above it.

## Invariants
- **Counts agree:** spend and status come from the same `ProviderBox` fields as at R1. The only text change is the OpenCode why-line, dropped because the DeepSeek sub-row already says "exhausted" (`src/UsageDashboard.tsx:254`). One fact, one wording: yes.
- **Exactly one selected row:** n/a on Overview.
- **Nothing that explains WHY is truncated:** yes. Every reason wraps in full, with `clip []` everywhere. The Llama reason is cramped (N1).
- **Same shape:** every row uses the same 3-column grid at desktop and one column at phone. Bar length is the exception (N1).

## Owner decisions
1. **Which way should a credit bar point?**
   - **Recommend: drain**, full = money left, empty + red = exhausted, matching 5h and caps (N4).
   - Alternative: keep fill (bar = "spent toward the alert floor"), and change the reading back to "% used", so the wording at least matches the bar.
2. **Carried over from R1, still open:**
   - **Should a weekly bar turn amber when it's on track to hit the cap?** Claude at 66% still shows an amber "near cap" chip and "hits cap ~Sun" over a teal bar. Recommend: yes.
   - **4K width cap:** the page stays capped at 1600/1680px. Recommend: keep the cap.

## Screenshots (`docs/ux-usa92-r2/`)

| File | What it shows |
|---|---|
| `d-boring-dark-live.png` | 1080 live, Boring dark: long bars, no empty middle, sparkline + peak caption; N1 ragged ends; N4 OpenCode |
| `d-fun-light-stress88.png` | every stress row, Fun light 1080: N1, N2 (coloured values), N3 (wraps), m4 cap bars, stale muting |
| `d-fun-light-stress88-r1-top.png` | the same at R1 (`b9111248`): equal bar lengths |
| `d-boring-light-stress88-top.png` | Boring light 1080, top rows |
| `d-fun-light-drain-vs-unused.png` | crop: drained 5h, cap bars, unused credit, stale 5h (m3, n1) |
| `k-fun-dark-stress88-top.png` | 3200×1800 Fun dark, top rows |
| `p-boring-dark-stress88.png`, `p-fun-light-stress88.png` | 390 stress, split into 3 columns: M1 fixed, full-width bars |

The full set is in `~/.vibesquad/scratch/VibeSquad/usa-92-ux2/`:
- `shots/`: new × 24 combos × live/stress, R1 × phone/1080 stress;
- `run-main.log`, `run-thresh.log`, `run-colors.log`, `run-tones.log`, `run-shots.log`;
- `facts-*.json` and `sum.mjs`.
