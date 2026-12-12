# UX review: usa-83 Overview providers strip + Providers tab + detail (@usa, R2)

Date: 2026-12-12. Branch `usa-83-overview-and-providers-ui`, tip `1732f786` (the R1 fix commit). Reviewer: UX Reviewer (worker).
Scope: a re-check of every R1 finding (`docs/UX_REVIEW_usa83_R1.md`, FAIL 0/1/8), plus a regression pass over the Overview strip, the Providers table and the provider detail. Normal/Boring mode.

**Verdict: PASS 0/0/5** (0 critical, 0 major, 5 minor, plus 3 nits). The major M1 is fixed. The detail now says which roles each provider filled over 7 days, for example Antigravity (Gemini): "pre-check 479 · review 112 · implement 110 · …". It no longer says "none live". The spend-per-day sparkline is in, and its 7 bars add up to the 7d figure for every live provider. Five of the eight R1 minors are fixed (m1, m2 UI half, m4, m5, m7). m3 and m6 are partly fixed. m8 is improved and drops to a nit. There are three new minors: focus is lost when the detail closes, table text bleeds through the phone tab bar's fade, and the sparkline can't be read without hovering. Overview still fits 1080p and 4K with no scroll. Codex shows "no limit data yet" everywhere. The provider list is still built from data.

## Method

- Real app (`index.html?demo`) on a Vite server started from this worktree, stopped after each run. Browser launched through the repo helper (`scripts/ui-overlap/env.mjs` `resolvePlaywright` + `findBrowser`). `/__vibesquad/providers/usage` was mocked; every other `/__vibesquad/**` call was stubbed `{}`.
  - **live**: a fresh `getUsage()` snapshot taken from **this branch's** server code (so `providers[].spendByDay` and `routing.roleProvider7d` are real). It has 4 providers: Claude ok, Codex ok, Antigravity (Gemini) capped, OpenCode capped.
  - **fixture**: `test/fixtures/usage-providers.json` (6 providers, every status, plus a custom provider). Used for status coverage only, never for count checks (see n5).
- Viewports: 1920x1080 light and dark, 3200x1800 light and dark, phone 390x844 (`isMobile`, touch) light, dark and fixture. Phone deep link `?usage=1&usageTab=providers&usageProvider=codex`.
- Keyboard: focus the first strip row, Enter, Tab, Escape, Escape again. Mouse: click the **Today** cell (not the name) of every table row, then click a selected row again to close it.

## Status vs R1

| R1 item | Status now | Evidence |
|---|---|---|
| **M1** Detail showed "Roles live now", not roles filled (7d) | **Fixed.** The row reads `Roles (7d)` from `routing.roleProvider7d`, sorted by runs, with an "N live" suffix when anything is live. Claude: `pre-check 1814 · implement 806 · review 580 · … · worker 1 · 7 live` (7 = table Live). Antigravity: `pre-check 479 · review 112 · implement 110 · …` with no live suffix. OpenCode: `none in 7d`, which matches its $0 7d spend. Codex: `implement 1`. Every `roleProvider7d.provider` value maps to a provider row (none unmatched). | `1080-detail-claude.png`, `1080d-detail-antigravity-cli.png`, `1080-detail-opencode.png`, `1080-detail-codex.png` |
| Owner decision 1: spend per day | **Built (the R1 alternative).** The server adds `providers[].spendByDay` (7 days, oldest first, zero days kept). The detail draws a 7-bar sparkline after the Spend text, with `role=img` and an aria-label that lists each day and the total. The sums match: Claude 7 bars = $3101 = 7d, and Antigravity 7 bars = $376 = 7d. Readability is a new minor (n3). | `1080-detail-claude.png`, log `spark` |
| m1 Only the name opened the detail | **Fixed.** A click on the Today cell opens the detail for every row, at 1080p and 4K, light and dark. Clicking the selected row again closes it. Rows have `cursor:pointer` and a hover background. The name button stops propagation, so there's no double toggle. | `1080-detail-*.png`, log `cellclick`, `reclick closes` |
| m2 Why a provider is capped was hidden | **UI half fixed.** `statusDetail` now shows under the status in the strip and in the table's Status cell ("weekly window at 100%", "cli cap"). **Server half still deferred**, as briefed: OpenCode still says "cli cap", and the DeepSeek "CAPPED −$0.06" card still has no matching strip row. That needs a queued @usa card if there isn't one yet. A redundancy nit is n4. | `1080-overview.png`, `1080-providers.png` |
| m3 A stale capped reading didn't say it was stale | **Partly fixed.** The detail's limit line now ends "· sampled 17h 11m ago". The strip and the table still read "capped · 100% · weekly" with no age, and the strip `title` is only `statusDetail`. Meanwhile the Antigravity limit card says **STALE**. Still open as a minor. | `1080-overview.png` (card vs strip), `1080d-detail-antigravity-cli.png` |
| m4 Strip activation dropped focus to `<body>` | **Fixed.** After Enter on a strip row, focus is on `H3 Antigravity (Gemini)` and the next Tab goes to `Close`. Same on phone (`H3 Claude`). | `1080-strip-enter.png`, log `strip enter`, `tab after` |
| m5 Escape didn't close the detail | **Fixed.** Escape closes it, drops `usageProvider` from the URL and leaves history unchanged (3→3). A second Escape with no detail open falls through to the global "up to Squads" handler, which is expected. New side effect: n1 (focus goes to `<body>`). | log `escape`, `escape2` |
| m6 Phone table hid spend behind an unmarked sideways scroll | **Partly fixed.** Live, 7d and First-try are hidden under 600px. The table is still 498px wide in a 350px box: "Nearest limit" is cut mid-word ("63% · wee") and Today and $/unit are off-screen. The right-edge fade hint is there. Still open as a minor. | `p-providers.png`, `pd-providers.png`, log `tw [498,350]` |
| m7 Phone: every provider swap added a Back step | **Fixed.** Strip tap → Claude pushes one entry (the tab change). Swaps to Antigravity and Codex, and Close, replace it (history stays at 4). Back goes Providers → Overview → out of Usage, one step per tab. | log `p … back1/back2`, `p-back1.png` |
| m8 Detail's limit column mostly empty | **Improved, now a nit.** At ≥1200px the grid is `minmax(260px,1fr) 2fr`, so the facts get two-thirds of the width. The panel is still about 270–290px tall with 1–2 lines on the left, because the 11 facts stack in one column. That's acceptable. | `1080-detail-claude.png` |
| R3 m5 (usa-82) Stale URL after desktop reload | Not re-tested (usa-82 shell, not this unit) | — |

## Regression checks (brief items)

| Check | Result | Evidence |
|---|---|---|
| Overview fits 1080p with no scroll | **PASS.** `scrollHeight == clientHeight` (1032/1032) at 1080p light and dark, and 1752/1752 at 4K. The live strip ends at y=810. The 6-provider fixture strip ends at y=1025 (R1: 913). The why lines added about 112px, which leaves about 55px to spare (see n4). | `1080-overview.png`, `1080d-overview.png`, `4k-overview.png`, `4kd-overview.png`, `fx1080-overview.png` |
| Codex never shows 0% | **PASS.** "no limit data yet" in the strip, the table and the detail (live and fixture, desktop and phone, and the phone deep link) | `1080-detail-codex.png`, `p-detail-codex.png`, `p-deeplink-codex.png` |
| Provider list is data-driven | **PASS.** 4 live rows and 6 fixture rows, including the custom `Qwen Local` (tagged "custom" in the table) and `DeepSeek off` / `OpenCode not installed`. `providerModels` no longer lets a custom provider whose family is a real provider id borrow that provider's models: Qwen Local shows "—". | `fx1080-providers.png`, `fx1080-detail-qwen-local.png`, `fx1080-detail-deepseek.png` |
| Counts agree | OK (live). Claude: strip, table and detail all show $195 today. Table Live 7 = detail "7 live". 7d $3101 = sparkline total. Antigravity: 100% weekly in the card, the strip, the table and the detail. | logs |
| Exactly one selected row; selected row = detail = URL | OK in every run (one `is-selected`, `aria-pressed` on one row, matching `?usageProvider=` and the h3) | logs |
| Phone deep link | OK. Codex detail on the Providers tab | `p-deeplink-codex.png` |
| Nothing that explains WHY is truncated | Mostly met. The why text wraps in the strip, table and detail. The exception is phone, where the Nearest-limit column is cut (m6). | `p-providers.png` |

## Findings

### Minor

#### m3 (carried, partial) · Strip and table don't say a capped reading is stale
- **Job hurt:** Monitor. On the same screen, the Antigravity limit card says STALE (sampled 17h ago), while the strip row says "capped · 100% · weekly" as if it were current.
- **Evidence:** `1080-overview.png`.
- **Cause:** `src/UsageDashboard.tsx:578` (strip `title={r.statusDetail}`) and the table Status cell (`:608`) never check `limitIsStale` on `r.limits`. Only the detail does (`:173`).
- **Fix:** when the nearest limit `limitIsStale(checkedAt, now)`, append "· stale" (muted) to the limit text in the strip and table. The helpers are already imported.
- **Files:** `src/UsageDashboard.tsx` (or `providerLimitText` in `src/usageHelpers.ts`). **Effort:** XS.

#### m6 (carried, partial) · Phone Providers table still scrolls sideways; Today and $/unit are off-screen
- **Job hurt:** Monitor on phone. At 390px the table is 498px in a 350px box. "Nearest limit" is cut mid-word, and Today and $/unit need a sideways swipe.
- **Evidence:** `p-providers.png`, `pd-providers.png` (scrollWidth 498 / clientWidth 350).
- **Cause:** five columns remain under 600px (`src/styles.css` `.usage-prov-table .usage-prov-opt`), and the Status cell now carries the why line too.
- **Fix (recommended):** on phone, use the Overview strip rows (which already fit at 390px: `pd-strip.png`) as the provider picker on the Providers tab, and hide the table. The detail below repeats every number. Cheaper alternative: also hide `$/unit` and put the limit text under the status in one cell.
- **Files:** `src/UsageDashboard.tsx` (secProviders), `src/styles.css` phone block. **Effort:** S (strip reuse) / XS (more hiding).

#### n1 (new) · Closing the detail drops focus to `<body>`
- **Job hurt:** Keyboard and screen-reader review. After Escape or the Close button, the next Tab starts from the top of the page, and the reader gets no cue about where it is.
- **Evidence:** log `escape` → `active: BODY` (desktop). Phone `close` → `active: BODY`.
- **Cause:** `pickProvider(null)` (`src/UsageDashboard.tsx:488-499`) moves focus only when it opens a detail (`if (id && !sameTab)`). The Close button and the focused h3 unmount with the detail.
- **Fix:** when closing, focus the `.usage-prov-pick` button of the provider that was open (`[data-testid=usage-provider-row][data-provider=<id>] button`).
- **Effort:** XS.

#### n2 (new here, cause is usa-82) · Phone: table text shows through the sticky tab bar's right edge
- **Job hurt:** Readability on phone. When the Providers table scrolls under the sticky tab bar, the header text ("…est li…", "% · we") is drawn over the "Cost" tab.
- **Evidence:** `p-providers.png`, `p-detail.png` (top-right of the tab bar).
- **Cause:** `src/styles.css:6662`. The phone `mask-image` fade is on the sticky `.usage-tabs` container itself, so its `background: var(--panel)` also fades to transparent over the right 28px, and whatever scrolls beneath shows through. This came in with usa-82. It is newly visible because the Providers table is the first wide content to scroll under the bar.
- **Fix:** keep the bar's background opaque. Either mask an inner scroller (wrap the tab buttons), or replace the mask with an `::after` gradient from transparent to `var(--panel)`.
- **Effort:** XS.

#### n3 (new) · The sparkline can't be read at a glance, and not at all on touch
- **Job hurt:** Monitor / compare providers. The bars are 70x22px. One big day (Claude 12-06 $1623) squashes the other six to 1–3px, so the bars look like a dashed baseline. There's no peak value or day label. The values live only in `title` (mouse hover) and `aria-label` (screen reader), so a phone user can't get them at all.
- **Evidence:** `1080-detail-claude.png`, `1080d-detail-antigravity-cli.png` (the dark bars are barely visible), `p-detail.png`.
- **Fix:** add a one-line caption next to it, e.g. `peak $1623 (12-06)`, and widen it to about 7×12px bars. Give non-zero days a 2px minimum so they read as "some spend" and stand apart from zero days. **Files:** `src/UsageDashboard.tsx:183-189`, `spendSparkline` in `src/usageHelpers.ts`, `.usage-prov-spark` in `src/styles.css`. **Effort:** XS.

### Nits

- **n4 · The why line repeats the limit, and strip rows are ragged.** For a window cap the strip reads "capped · 100% · weekly" and then "weekly window at 100%" on the next line. Capped rows are now 3 lines tall while ok rows are 1 (`1080-overview.png`). With the 6-provider fixture the strip's bottom moved from y=913 to y=1025 of 1080. **Fix:** skip the why line when it only restates the shown limit window, or render it inline after the limit text.
- **n5 · Fixture sparkline totals disagree with its 7d figures.** In `test/fixtures/usage-providers.json`, `spendByDay` sums to $14.00 for Claude and Antigravity, while their `spend7dUsd` is $80 and $9. Shots built from the fixture (including the USA83_SHOTS e2e mode) show "total $14.00" next to "$9.00 / 7d", which could mislead a later reviewer. **Fix:** make `spendByDay` sum to `spend7dUsd`.
- **m8 residual:** the detail's left column holds 1–2 lines above about 200px of empty space. Optional: put the facts `dl` in two columns at ≥1600px.

## Spec questions

- The R1 question about "since-last-review KPIs" on Overview is unchanged: nothing in `src/` renders `kpisSinceLast`. Drop it from the spec or queue a block.
- m2 server half ("cli cap" → a real reason such as "DeepSeek credit −$0.06", and the DeepSeek card with no matching row) was deferred in this round. It needs its own @usa inbox card so it isn't lost.

## Owner decisions

None new. Owner decision 1 from R1 (spend per day) was resolved by building the sparkline.

## Screenshots (`docs/ux-usa83-r2/`)

Overview: `1080-overview.png`, `1080d-overview.png`, `4k-overview.png`, `4kd-overview.png`, `fx1080-overview.png`. Providers table: `1080-providers.png`, `1080d-providers.png`, `4k-providers.png`, `4kd-providers.png`, `fx1080-providers.png`. Strip Enter (focus): `1080-strip-enter.png`, `1080d-strip-enter.png`. Detail (opened by a Today-cell click): `1080-detail-{antigravity-cli,claude,codex,opencode}.png`, `1080d-detail-{antigravity-cli,claude,codex,opencode}.png`, `4k-detail-{antigravity-cli,claude}.png`, `4kd-detail-antigravity-cli.png`, `fx1080-detail-{antigravity-cli,codex,deepseek,qwen-local}.png`. Phone (p = light, pd = dark, pfx = fixture): `*-overview.png`, `*-strip.png`, `*-strip-tap.png`, `*-detail.png`, `*-providers.png`, `*-detail-codex.png`, `p-back1.png`, `p-deeplink-codex.png`.
