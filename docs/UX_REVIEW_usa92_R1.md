# UX review: usa-92 provider rows + fill/drain bars (@usa, R1)

Date: 2026-12-12. Branch `usa-92-provider-rows-bars`, tip `b9111248`, compared against a build of the base `ad75bdeb`. Reviewer: UX Reviewer (worker). Spec: "Addendum 12-12 (Buddy): usa-92 (was usa-88)" in `docs/PLAN_USAGE_TABS_AND_PROVIDERS.md` (lines 90–115). There is no earlier usa-92 round. The baseline is the usa-89 R2 state (`docs/UX_REVIEW_usa89_R2.md`) plus the owner's complaint: "Lil too squshed … look at all the space below."

**Verdict: FAIL 0/1/6** (0 critical, 1 major, 6 minor, plus 2 nits).

**What works:**
- **The owner's complaint is answered on desktop.** At 1080 the bars are 4–5× longer:
  - Boring: 73–116px → **503px**;
  - Fun: 89–142px → **551px**;
  - 4K Fun: 105–158px → **586px**.
- Each provider now gets a full-width row, and the rows use the space below.
- **Every threshold colour is right** in all four themes.
- All text passes 4.5:1, and nothing overflows.

**What fails:**
- **Phone stack order (major).** The spend line sits between a provider's own bars and its sub-account bars.
- **Six minor issues:**
  - space slack in the reading column;
  - phone bars got 28% shorter;
  - a drained bar looks the same as an unused one;
  - the cap-only sub-rows have no bar;
  - the sparkline is hard to read;
  - the credit labels.

## Method
- **Builds:** two fresh builds at 1:19 PM ET:
  - this worktree at `b9111248`;
  - a `git archive` of `ad75bdeb` in scratch.
  - Both are served side by side.
- **Harness:** `~/.vibesquad/scratch/VibeSquad/usa-92-ux/drive.mjs`, adapted from the usa-91 harness. It has these modes:
  - `main`: measures each row's columns, bar x/width, fill width and colour, `data-tone`, label text, sub-row indent and contrast, sparkline size, spill and clipping;
  - `shots`: tall-viewport element shots, so nothing past the fold renders blank;
  - `colors`: text and bar contrast, plus how many rows are visible on first load;
  - `window`: full-window shots and the max-width chain.
- **Run settings:**
  - `/__vibesquad/providers/usage` is mocked and transitions are off;
  - the timezone is America/New_York;
  - `TMPDIR=~/.cache/vs-test-tmp/usa-92-ux`.
- **Matrix:** Boring and Fun × light and dark × 390×844, 1920×1080 and 3200×1800, for each fixture:
  - `live` and `stress88`: both builds, 48 runs;
  - `thresh-a` and `thresh-b`: new build only, 390 and 1080, 16 runs. I made these from `stress88` to sit on each colour boundary (the fill-tone table below);
  - `colors`: 12 runs;
  - `window`: 8 runs.
- **Results:** 0 page errors. `docSW` equals the viewport width in every run (390, 1920 and 3200), so there is no sideways scroll.
- **Tests:** `node --test test/usage-provider-boxes.test.mjs test/usage-providers.test.mjs` gave tests 38, pass 36, fail 0, skipped 2. The two skips are the opt-in shot tests, `USA83_SHOTS` and `USA92_SHOTS`.
- **Scope:** I did not drive the app-wide standard sequences (project A→B, Ctrl+J, Needs-you, `?agent=`, 10+ alerts). The diff only touches the Overview provider rows (`src/UsageDashboard.tsx`, `src/styles.css`, `src/boring.css`, `src/usageHelpers.ts`). I checked the invariants on those rows.

## Status vs base (`ad75bdeb`) and the brief

| Item | Status | Evidence |
|---|---|---|
| Owner: "too squshed, use the space below" | **Fixed on desktop.** One full-width row per provider. The bars are 503px (Boring 1080) and 551px (Fun 1080), up from 73–142px. In `live` all 4 rows still fit on first load in Fun 1080 (rows start at y=561 and the block is 513px tall). | `d-boring-dark-live-base.png` against `d-boring-dark-live-new.png` |
| Lead: at 1080 the bars stop around 500px, with an empty middle before spend | **Confirmed, minor (m1).** The reading column is a fixed 37% of the body (340px) and most readings use 150–250px of it. The 361px identity column holds only a name and a chip. | `d-boring-dark-live-new.png` |
| Lead: the Qwen/Llama sub-rows have text and no bar | **Confirmed, minor (m4).** | `d-fun-light-stress88-zero-and-caps.png` |
| Lead: OpenCode has no sparkline | **The sparkline is there but empty.** Zero spend draws only the 94px baseline, which reads as a stray divider (m5). | same |
| Fill/drain colours at the thresholds | **Pass** (table below). | `d-boring-light-thresh-a-new.png`, `-b-new.png` |
| Labels | **Mostly pass.** "N% used / resets in 5d / hits cap ~Sun" and "N% left · resets in 2h". The credit labels are the exception (m6). | — |
| Sub-row indent | **Pass.** A 2px inset rule, with text inset 12px on desktop and 10px on phone. Sub bars share the bar column on desktop (same x and length, 503px). On phone they are inset 10px. | — |
| Sub text ≥4.5:1 | **Pass.** Boring light 9.2, Boring dark 4.93, Fun light 6.01, Fun dark 5.17. Sub labels match these numbers. The pink cap text is 5.82–8.53. | `run-colors.log` |
| Phone stack name → bars → spend | **Fail (M1).** | `p-boring-dark-stress88-new.png` |
| No overflow | **Pass.** `spill []` and `clip []` on every row, in every run. | `run-main.log` |
| Sparkline readable | **Weak (m5).** | — |

**Fill and drain tones.** Spec: fill teal under 70, amber 70–89, red at 90+; drain teal, gray under 30% left, red under 10%. Same results in all 4 themes:

| Fixture value | Tone |
|---|---|
| fill 0, 1, 66, 69 | teal ✓ |
| fill 70, 74, 87, 89 | amber ✓ |
| fill 90, 92, 99, 100 | red ✓ |
| drain 100, 58, 31, 30 left | teal ✓ |
| drain 29, 25, 10 left | gray ✓ |
| drain 9 left | red ✓ |

- Fill against track is ≥3.25:1 everywhere. Fill against the box is ≥3.73:1.

## Findings

### Critical
None.

### Major

#### M1 · Phone: spend sits between the provider's bars and its sub-account bars
- **Job hurt:** 2, monitoring from the phone. The spec says each row stacks "name → bars → spend". On a 390px phone you read from the top:
  - **Antigravity:** its 5h/weekly bars, then `today $0.47 7d $377 ▂▁▁`, then the 3rd-party pool bars. The spend line cuts the provider in two, and the pool reads like it starts a new block.
  - **OpenCode:** spend comes before *any* bar. Its only bar is the DeepSeek credit sub-row.
  - **Also affected:** Mistral and Kimi, in stress. That is 4 of 8 stress rows and 2 of 4 live rows.
- **Evidence:** in `p-boring-dark-stress88-new.png` the spend line sits above the sub-row block in every row that has one. The same happens in all four themes.
- **Cause:**
  - `ProviderOverviewRow` renders identity, body, spend, then subs (`src/UsageDashboard.tsx:251-276`).
  - At ≤680px `.usage-pbox` becomes one column (`src/styles.css:6005`), so the DOM order is the stack order.
- **Fix:**
  - Inside the `@media (max-width: 680px)` block, add `.usage-pbox-spend { order: 1; }`. Subs keep `order: 0`, so spend moves to the end of the row.
  - Add an e2e test at 390: in every `usage-provider-box`, the `.usage-pbox-spend` top is greater than or equal to the bottom of the last `[data-testid="usage-pbar"]` and of the last `.usage-pbox-sub`.
- **Files:** `src/styles.css:6004-6011`, plus a test. **Effort:** XS.

### Minor

#### m1 · Desktop: a fixed 37% reading column leaves empty space, and the credit text still wraps
- **Job hurt:** 2. The bars could be longer, and the longest reading still wraps to 3 lines while there is empty space beside it.
- **Evidence:** at 1080 Boring:
  - The body is 921px: a 55px label, a **503px** bar, and a **340px** reading column.
  - Most readings ("100% left · resets in 2h 9m", "87% used / resets in 5d") take 150–250px of the 340.
  - Then comes a 32px gap and the 142px spend column, whose text is about 80px, right-aligned.
  - So there is about 150–250px of empty band between the reading and the spend in most rows.
  - The DeepSeek credit reading wraps to 3 lines inside its 340px.
  - The identity column is 361px and holds a name plus a chip.
- **Cause:**
  - `.usage-pbar { grid-template-columns: minmax(48px, 7ch) minmax(0, 1fr) minmax(0, 37%) }` (`src/styles.css:5965`);
  - `.usage-pbox { grid-template-columns: minmax(0, 1fr) minmax(0, 2.8fr) minmax(0, 142px) }` (`src/styles.css:5941`).
- **Fix** (lean first):
  - Give the reading a fixed track, for example `minmax(0, 26ch)`, about 210px at 12px. That keeps every bar the same length and start x, and gives the bar about 130px more.
  - Make the identity column `minmax(200px, 0.8fr)`.
  - Shorten the credit copy (m6), so the credit reading fits in 2 lines.
  - Keep the "equal bar length and start x per row" check from usa-89.
- **Files:** `src/styles.css:5941, 5965`. **Effort:** S.

#### m2 · Phone: bars got 28% shorter and the readings wrap
- **Job hurt:** 2 on the phone. The "squished" complaint now applies to the phone.
- **Evidence:**
  - Phone bars:
    - Boring: 134.6–178.4px → **121.6–127.9px**;
    - Fun: 133.2–186px → **130.2–136.5px**.
  - The reading column is 37% of 326px, about 120px, so:
    - "100% left · / resets in 2h 4m" breaks after the "·";
    - the credit reading runs to 5 lines (86px tall).
  - Seen in `p-fun-light-live-new.png` and `p-boring-dark-stress88-new.png`.
- **Fix:** at ≤680px, give each bar its own line:
  - `.usage-pbar { grid-template-columns: minmax(48px, 7ch) 1fr; }`
  - `.usage-pbar .usage-bar { grid-column: 1 / -1; grid-row: 2; }`
  - `.usage-pbar-reading { grid-column: 2; grid-row: 1; }`
  - This puts the label and value on one line and a full-width bar under them, about 300px, 2.4× today's.
- **Files:** `src/styles.css:6004-6011`. **Effort:** S.

#### m3 · A drained bar and an unused bar look the same
- **Job hurt:** 2. The worst state shows no colour on the bar.
- **Evidence:**
  - Mistral's 5h at **0% left** (capped) is an empty track.
  - Kimi's credit at **0% used** (healthy) is the same empty track.
  - The track against the box is only:
    - **1.15:1** in Fun light, where the bar nearly disappears and only its top hairline shows;
    - 1.34 in Boring dark;
    - 1.4 in Fun dark;
    - 1.68 in Boring light.
  - The "0% left" value text is default bold, not toned.
  - Shot: `d-fun-light-stress88-zero-and-caps.png` (the Mistral row).
- **Cause:**
  - the fill has `minWidth: meter.pct > 0 ? 2 : undefined` (`src/UsageDashboard.tsx:228`);
  - the track is neutral;
  - the tone only colours the fill.
- **Fix:**
  - `.usage-pbar[data-mode="drain"][data-tone="red"] .usage-bar { background: color-mix(in srgb, var(--usage-c) 22%, var(--usage-box-bg)); }`
  - `.usage-pbar[data-tone="red"] .usage-pbar-value, .usage-pbar[data-tone="amber"] .usage-pbar-value { color: var(--usage-c); }` (check the result is ≥4.5:1; the light red `#ba3737` is).
  - Add a test that a 0%-left drain bar's track is not the neutral track colour.
- **Files:** `src/styles.css:5966-5979`. **Effort:** XS.

#### m4 · The cap-only sub-rows (Qwen, Llama) have no bar, and the reason is squeezed into the left column
- **Job hurt:** 2 and 3. Scanning down the bar column for red, you don't see these two caps. Meanwhile the Llama reason wraps to 2 lines in the 361px identity column, with about 1100px of empty bar and reading columns to its right.
- **Evidence:**
  - `d-fun-light-stress88-zero-and-caps.png` (OpenCode);
  - the measurements show `nbars 0` for `cap|opencode-qwen` and `cap|opencode-llama`.
- **Cause:** a `BoxSub` with `capReason` and no bars renders only `.usage-pbox-sub-name` (`src/UsageDashboard.tsx:271-274`).
- **Fix:** give a cap-only sub a bar-column entry:
  - **(Lean)** an empty red drain bar (0% left, with the m3 red track), using "capped" as the value and the reason ("plan cap", "daily request cap … resets 00:00 UTC") as the reading;
  - or a red "capped" pill in the bar column.
  - Keep the sub label on the left, without the reason.
- **Files:** `src/UsageDashboard.tsx:271-274` (or a synthetic bar in `src/usageHelpers.ts` where the subs are built), plus a test. **Effort:** S.

#### m5 · The sparkline is hard to read, and an empty one looks like a divider
- **Job hurt:** 2. Is spend going up?
- **Evidence:**
  - The sparkline is **94×22px** on desktop and 94×16 on phone, inside a 142px column. Overview has no caption.
  - With Claude's $1,623 day, the other six days are 0.9–2.4px stubs. Today ($267) is 2.4px high.
  - Every zero-spend provider draws only the 94px baseline:
    - OpenCode, Codex, Qwen Code and Aider;
    - Mistral and Kimi in stress.
  - On a phone that baseline sits beside "7d $0" and reads as a rule. This is the lead's "OpenCode has no sparkline".
- **Fix:**
  - When `max === 0`, render the helper's "no spend in 7d" caption instead (`src/usageHelpers.ts:1366` already builds it).
  - Use the full 142px column and 28px of height on desktop.
  - Show the Providers-tab caption ("total … · peak $1,623 (12-06)", `src/UsageDashboard.tsx:187`) under it on desktop.
  - Give today's bar the full colour and the other days a dimmer one, so "today" can be found.
- **Files:**
  - `src/UsageDashboard.tsx:262-269`;
  - `src/styles.css:6003, 6010, 6028`.
- **Effort:** XS–S.

#### m6 · Credit labels say "% used" of an alert reference (this questions the spec)
- **Job hurt:** 2. Can I keep running on this key?
- **Evidence:**
  - Kimi: "**0% used** · of $10 reference · $12.34 left". Nothing has been "0% used"; the fact is the $12.34.
  - DeepSeek: "**100% used** · of $10 reference · exhausted · balance -$0.06 · alerts paused". That says "out of money" three ways and wraps to 3 lines at 1080 and 5 on phone.
  - The spec gives credit the weekly "N% used" label. A prepaid balance has no cap, though, so the % is made up from the alert threshold.
- **Fix** (lean):
  - Keep the fill bar, with its meaning "how far down toward the alert floor".
  - Make the bold value the balance: "$12.34 left" / "−$0.06 · exhausted".
  - Make the second line "alert at $10" (+ " · alerts paused").
  - Keep the % only in `aria-valuetext`.
- **Files:** `src/UsageDashboard.tsx:231-238`, `src/usageHelpers.ts` (`overviewMeter`). **Effort:** XS.

### Nits
- **n1 · A stale reading looks as healthy as a fresh one.** Kimi's "58% left · resets 18m ago · stale" draws a full-confidence teal drain. `data-stale` is set (`src/UsageDashboard.tsx:224`), but no CSS uses it, in this build or in the base. A fix: `.usage-pbar[data-stale="true"] .usage-bar-fill { opacity: .45 }`. **This is pre-existing.**
- **n2 · Phone: the drain reading breaks after "·"** ("100% left · / resets in 2h 4m"). The m2 fix removes it. Otherwise, keep " · resets in 2h 4m" together with `white-space: nowrap`.

## Invariants
- **Counts agree:** not re-measured this round. The spend and status values come from the same `ProviderBox` fields as at the base, and this diff does not change them.
- **Exactly one selected row:** n/a on Overview.
- **Nothing that explains WHY is truncated:** yes. The Llama reason, "balance check failed" and the credit line all wrap in full, with `clip []` everywhere. They wrap in narrow columns, though (m1, m4).
- **One fact, one wording:** mostly. The exception is the DeepSeek credit, which says exhausted three ways (m6).
- **Fold:**
  - **First load, Fun 1080:**
    - `live`: all 4 rows are visible;
    - `stress`: 2 of 8 are visible;
    - capped and near-cap rows sort first, so the rows below the fold are the ok and no-data ones.
  - **Boring 1080:** 4 of 8 visible in stress.
  - **4K:** 8 of 8 visible.

## Owner decisions
1. **Should a weekly bar turn amber when it's on track to hit the cap before the reset?**
   - Today Claude at 66–69% used shows the amber "near cap" chip, an amber border and "hits cap ~Sun", but a **teal** bar. The spec uses fixed % thresholds; the base tinted the fill amber when an ETA was set.
   - **Recommend: yes**, amber while `etaText` is set, so the bar agrees with the chip.
   - Alternative: keep pure thresholds; the amber ETA line explains it.
2. **4K width.**
   - The whole Usage page is capped (`.boring-dashboard-wrap` max 1600px, Fun `.squads-home` max 1680px). At 3200×1800 the rows are the same 1488/1646px as at 1080, with about 1000px empty on each side (`k-boring-dark-window.png`). This was true before usa-92 and holds across the app.
   - **Recommend: keep the cap.** A 500–600px bar already reads well, and wider rows push spend far from the name.
   - Alternative: raise the cap for the Usage page only, to about 2200px.

## Screenshots (`docs/ux-usa92-r1/`)

| File | What it shows |
|---|---|
| `d-boring-dark-live-base.png`, `d-boring-dark-live-new.png` | 1080, before and after |
| `d-fun-light-stress88-new.png` | every stress row, Fun light 1080 |
| `d-fun-light-stress88-zero-and-caps.png` | m3 (Mistral 0% left), m4 (Qwen/Llama) and m5 (empty sparklines) |
| `d-boring-light-thresh-a-new.png`, `d-boring-light-thresh-b-new.png` | threshold boundaries |
| `p-boring-dark-stress88-new.png` | 390 stress, split into two halves side by side: M1, m2 |
| `p-fun-light-live-new.png` | 390 live, Fun light |
| `k-boring-dark-window.png` | the full 3200×1800 window, downscaled to 1600×900 |

The full set is in `~/.vibesquad/scratch/VibeSquad/usa-92-ux/`:
- `shots/`: base and new × 24 combos × live/stress, the threshold sets and the window shots;
- `run-main.log`, `run-thresh-a.log`, `run-thresh-b.log`, `run-colors.log`, `run-window.log`;
- `facts-live_stress88-base_new.json`;
- the fixtures `thresh-a.json` / `thresh-b.json` (from `mkthresh.mjs`).
