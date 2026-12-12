# UX review: usa-84 Routing tab + usa-83 R2 leftovers (@usa, R1)

Date: 2026-12-12. Branch `usa-84-routing-tab-ui`, tip `0f8d2009`. Reviewer: UX Reviewer (worker).
Scope: the Usage dashboard **Routing** tab (role × provider grid, failover & cap log, writer × reviewer family matrix, spawn storms, ready time), plus a re-check of the usa-83 R2 leftovers (`docs/UX_REVIEW_usa83_R2.md`). Normal/Boring mode.

**Verdict: FAIL 0/2/6** (0 critical, 2 major, 6 minor, plus 4 nits).
The grid reads well. The empty states explain themselves, including the older-runtime case. The self-review highlight works and isn't shown by colour alone. The four usa-83 leftovers the commit claims (n1, m3, n3, n4) are fixed on desktop.
The blocker is the failover log:
- With real data its header says "200 recorded", while the Providers detail on the next tab says Antigravity had **2467** failovers out in 7 days.
- The newest 200 cover only the last ~17 hours.
- The 18 "all capped" events, the ones that matter most, sit outside those 200. The log never shows them.

The second major was already there before this unit, but the plan puts it on this tab. The spawn-storm list shows its 5 *oldest* storms (11-06) under an amber "48" badge, and none of the 48 are from the last 7 days.

## Method

- Real app (`dist/index.html?demo`, built from this worktree by the repo helper `scripts/ui-overlap/env.mjs` `ensureDist`) served from a local static server. Browser launched through `resolvePlaywright` + `findBrowser`. `/__vibesquad/providers/usage` was mocked. Every other `/__vibesquad/**` call was stubbed `{}`.
  - **live**: a fresh `getUsageAsync()` snapshot taken from **this branch's** server code. It has 4 providers (Claude ok, Codex ok, Antigravity (Gemini) capped, OpenCode capped), 18 role × provider rows, 200 failovers and a 4 × 2 review matrix.
  - **fixture**: `test/fixtures/usage-providers.json`, through the worker's USA84_SHOTS run. It covers every failover kind (failover / soft / all-capped), the custom provider, and the empty variant. Used for coverage, not counts.
- Viewports: 1920x1080 light and dark, 3200x1800 light and dark (the owner's 4K at 120%), phone 390x844 (`isMobile`, touch) light and dark. Phone opened with the deep link `?usage=1&usageTab=routing`.
- Sequences:
  - Sidebar "Usage & workflows", then Overview, Providers, Routing.
  - On Providers: open Antigravity, then Close. Open Claude, then Escape. Record focus after each.
  - On Routing: keyboard Enter on "Show 180 older", then collapse.
  - Hover title on a grid cell. Reload while on `usageTab=routing`.
  - On phone, scroll the grid and the matrix sideways.
- The app-wide sequences (project A → B, Ctrl+J, Needs-you item, `?agent=`, workers, 10+ alerts) were not re-driven. This unit only touches the Usage screen, and the sidebar in every shot is unchanged.

## Status vs previous round (usa-83 R2, PASS 0/0/5)

| R2 item | Status now | Evidence |
|---|---|---|
| **n1** Closing the detail dropped focus to `<body>` | **Fixed.** Close puts focus on the `Antigravity (Gemini)` row button, and the next Tab goes to `OpenCode`. Escape puts focus on the `Claude` row button and drops `usageProvider` from the URL. Same in light and dark. | log `after Close`, `after Esc` |
| **m3** Strip and table didn't say a capped reading is stale | **Fixed on desktop.** The strip and the table both read `100% · weekly · sampled 17h 35m ago`. Claude's fresh reading has no age. On phone the new age text is what gets cut, see m5. | `1080-overview.png`, `1080-providers.png` |
| **n3** Sparkline unreadable without hover | **Fixed.** The caption `total $376 · peak $372 (12-06)` shows without hover. Claude: `total $3111 · peak $1623 (12-06)`, which matches the 7d figure. A small redundancy is a nit. | `1080-detail-antigravity-cli.png`, `1080d-detail-claude.png` |
| **n4** Why line repeated the limit | **Fixed.** The Antigravity strip row no longer repeats "weekly window at 100%". OpenCode keeps "cli cap", the only reason it has. | `1080-overview.png` |
| **n5** Fixture `spendByDay` totals disagreed with 7d | **Fixed** (unit test asserts it). | `test/usage-routing.test.mjs` |
| **m6** Phone Providers table scrolls sideways | **Still open, slightly worse.** The table is now 532px in a 350px box (R2: 498). The cut falls on the new stale age: "100% · weekly · sampled", then off-screen. | `p-providers.png`, carried as **m5** |
| **n2** Phone tab bar fade lets content show through | **Still open** (not claimed). The mask is still on the sticky `.usage-tabs` box (`src/styles.css:6662`), and grid header text shows through after "Cos". | `p-tabbar-over-grid.png`, carried as **m6** |
| Overview fits 1080p and 4K with no scroll | **PASS** (scroller 1080/1080) | `1080-overview.png`, `1080d-overview.png` |

## Brief checks

| Check | Result | Evidence |
|---|---|---|
| Grid readability | **Good.** Runs are bold on top, with "$cost · N turns" muted below. "–" means no runs. Busiest provider first, then an "All" column. The hover title repeats the cell in words ("Antigravity (Gemini) · implement: 110 runs · $194 · 138 turns"). The one weakness is width: at 1080p, 3 provider columns spread over 1456px (nit). | `1080d-routing.png`, `4k-routing.png` |
| Log readability | **Poor with real data** (M1, m3). The rows are 20 identical "Antigravity (Gemini) → Claude · failover" lines, each on a fully tinted background. | `1080d-log.png`, `p-log.png` |
| Matrix readability | **Mixed** (m1, m2). Raw family ids (`gemini`, `dsp`, `unknown`) sit next to the label `Claude`. Columns are in a different order from rows, so the two self-review cells cross instead of forming a diagonal. No time window is shown. | `1080d-matrix.png` |
| Empty states explain themselves | **PASS.** Each section has its own reason: "No agent runs started in the last 7 days…", "No failovers or cap fallbacks recorded. Every spawn got its first-choice provider.", "No reviewed merged units in this range…". An older server gets "This server did not send … Restart VibeSquad" (e2e asserts it). There's no empty grid shell. Nit: "in this range" refers to a range the tab doesn't show. | `fx1080-empty-routing.png`, `fxpd-empty-routing.png` |
| Phone 390: no page scroll sideways | **PASS.** `documentElement.scrollWidth` 390 = viewport. The grid (478 in 318), the matrix (399 in 318) and Ready Time (840 in 318) scroll inside their own boxes. | log `p` |
| Phone 390: nothing cut mid-word | **Partly.** Inside the scroll boxes the right edge cuts "Antigravity (Gem" and "$84.44 · 476 t". A fade marks that edge, so that is the intended hint. But the matrix scrolls even though it has only 2 columns, and it loses its row labels once scrolled (m4). The Providers table cuts the stale age (m5). | `p-routing.png`, `p-matrix-right.png`, `p-providers.png` |
| Phone 390: fade hint visible | **Yes** on the grid and the matrix: a dark edge in light mode and a shadow in dark. On the tab bar the fade is there, but it also lets text through (m6). | `p-routing.png`, `pd-matrix.png` |
| "Gemini" label on the antigravity column | **Not confusing with real data.** The server labels `antigravity-cli` "Antigravity (Gemini)". The grid header, the log ("Antigravity (Gemini) → Claude"), the Overview strip, the Providers table and the detail all use that label. The worker's shots say plain "Gemini" only because the **fixture** labels it that way (nit). The real naming problem is in the matrix, which uses the *family* `gemini` (lowercase) next to the provider label `Claude` (m1). | `1080d-routing.png` vs `fx1080d-routing.png` |
| Self-review highlight | **Works.** In dark mode the cell gets an amber 2px outline plus the word "self-review" in amber, so it isn't colour-only. Light mode uses a tinted fill and a dark outline. Only same-family cells with units are flagged (`data-self`). The header shows "13% self-review" (218 / 1730), which is correct. The weak points are that the cells don't sit on a diagonal (m1) and that on phone the Claude self-review cell is half under the fade (m4). | `1080d-matrix.png`, `p-matrix-right.png` |

## Invariants

- **Counts agree everywhere they're shown: broken (M1).**
  - Routing log header: "200 recorded".
  - Providers detail: Antigravity "Failovers (7d) 5 in · 2467 out · 18 all-capped", Claude "2473 in · 5 out".
  - The grid (7d) and the detail Roles (7d) agree: Antigravity implement 110, review 112, pre-check 479 in both.
- **Exactly one selected row:** OK. One `aria-selected` tab, and on Providers one `is-selected` row that matches `?usageProvider=`.
- **Breadcrumb = view:** OK ("VibeSquad › Usage & workflows", Routing tab underlined, `usageTab=routing` in the URL).
- **Nothing that explains WHY is truncated: broken.** The all-capped and soft events (the "why") are cut off by the 200-row server limit (M1). On phone the stale age is cut (m5).

## Findings

### Major

#### M1 · The failover log says "200 recorded" when there were 2472 in 7 days, and it hides every all-capped event
- **Job hurt:** Monitor ("is routing healthy, and how much is being forced off a provider?"). The owner reads 200 failovers on Routing and 2467 on Providers. The 200 rows cover only the last ~17 hours (oldest row "17h 14m ago"), and all 200 are the same move. The 18 "all capped" spawns, the "cap" half of the "Failover & cap log", are older than the newest 200, so they never appear. The log offers no way to reach them.
- **Evidence:**
  - `1080d-log.png`: header "Failover & cap log · 200 recorded", 20 identical rows.
  - `1080-log-expanded-end.png`: after "Show 180 older", the oldest row is "17h 14m ago".
  - `1080-detail-antigravity-cli.png`: "Failovers (7d) 5 in · 2467 out · 18 all-capped".
  - Snapshot: `routing.failovers` has 200 rows, all `why=failover`, all `antigravity-cli → claude`.
- **Cause:**
  - `server/providers-catalog.mjs:4227` keeps the newest `ROUTING_FAILOVER_LIMIT = 200` (`:4197`), by design per the plan.
  - `src/UsageDashboard.tsx:635` then sets `foTotal = routing.failovers.length`, and `:670` prints it as "N recorded", a total.
  - Nothing in the payload carries the full 7d count by move or kind, except `providers[].failovers`.
- **Fix:**
  1. Header: say what the list is and give the real total, e.g. "Failover & cap log · newest 200 of 2472 (7d) · 18 all capped". Σ `providers[].failovers.out` gives 2472 and Σ `allCapped` gives 18. Use those, or a new `routing.failoverCounts`.
  2. Add a one-line summary above the rows, grouped by move and kind (7d): "Antigravity (Gemini) → Claude 2467 · Claude → Antigravity (Gemini) 5 · ran capped 18". This answers the monitoring question without scrolling.
  3. Server: always include the all-capped and soft rows (e.g. the newest 200 *per kind*, or all-capped uncapped), so the cap events are never pushed out by plain failovers.
- **Files:** `server/providers-catalog.mjs` (`buildRoutingHealth`), `src/UsageDashboard.tsx:635-694`, `src/usageHelpers.ts` (`failoverLogRows`). **Effort:** S.

#### M2 (pre-existing, now on this tab) · Spawn storms shows the 5 oldest storms under an alarm badge; none are recent
- **Job hurt:** Monitor / Respond. The amber "SPAWN STORMS 48" badge reads as a live problem. The 5 rows shown ("ade · brainstorm · 3 spawns in 1m", …) are from **2026-11-06**, the oldest in the list. All 48 storms ended by 11-23, and none fall in the last 7 days, the window the grid directly above uses. No row shows a date (the date is only in a `title` as ISO text). "2333 fan-out" isn't explained. A reader can't tell this is history.
- **Evidence:** `1080d-matrix.png` (bottom), `1080-storms.png`, `pd-matrix.png`. Snapshot: `spawnStorms` has 48 entries, first `lastAt` 2026-11-06, last 2026-11-23, 0 within 7d.
- **Cause:** `src/UsageDashboard.tsx:554` keeps the server order (oldest first), and `:953` shows `storms.slice(0, 5)` with the time only in `title`. The block isn't from this diff: usa-82 already put `secLoops` on Routing. The plan's Routing row lists "spawn storms + fan-out", so it is part of the area under review.
- **Fix:** sort newest first. Show "N in 7d" in the badge (amber only when > 0) and "48 all-time" muted. Put a relative time on each row ("19d ago"). Explain fan-out in one line, or link it. **Files:** `src/UsageDashboard.tsx:554, 944-960`, `stormText` in `src/usageHelpers.ts`. **Effort:** XS–S.

### Minor

#### m1 · Matrix mixes family ids with provider labels, and the self-review cells don't sit on a diagonal
- **Job hurt:** Review output (is cross-family review happening?). The rows read `Claude`, `gemini`, `dsp`, `unknown`, and the columns read `gemini`, `Claude`. `dsp` is OpenCode/DeepSeek, which the reader has to know. Rows are sorted by writer volume and columns by reviewer volume, so the two self-review cells sit at (Claude, col 2) and (gemini, col 1). They cross instead of forming a diagonal, which is the usual way to read a matrix like this.
- **Evidence:** `1080d-matrix.png`.
- **Cause:** `src/UsageDashboard.tsx:704-706` runs family ids through `providerLabel`, which only knows provider ids. `claude` happens to match a provider and `gemini`/`dsp`/`unknown` don't. `reviewMatrixModel` (`src/usageHelpers.ts:1442-1448`) sorts writers and reviewers separately.
- **Fix:** add a family label map ("Claude", "Gemini", "DeepSeek (OpenCode)", "Unknown writer"). Use one shared order for both axes, so same-family cells form the diagonal.
- **Effort:** XS.

#### m2 · Matrix has no time window, next to a 7d grid; "unknown" writers aren't explained
- **Job hurt:** Review output / Monitor. "1730 reviewed units · 13% self-review" covers all merged history (or a `since/until` the tab never shows). The grid above says "last 7 days". The owner can't tell whether 13% is now or then. The "unknown" row (117 units) isn't explained.
- **Evidence:** `1080d-matrix.png`. Server: `server/providers-catalog.mjs:4230-4241` (since/until only when a range is passed).
- **Fix:** add the window to the header ("all time" / "12-05 → 12-12"). Ideally add a 7d/30d/all toggle, or at least a 7d self-review % beside the all-time one. Give "unknown" a hover line: "merged before implementer provider was recorded".
- **Effort:** XS (label) / S (toggle).

#### m3 · Log rows are a wall: identical rows, all fully tinted, columns far apart
- **Job hurt:** Monitor. With real traffic the log is 20 copies of the same line. Every row has a solid tinted background (`--panel-alt`: purple in dark, mauve in light), so the whole list looks highlighted or alerting. At 1080p the four columns spread over 1456px (time at x≈395, move at x≈1030, pill at x≈1800). On phone each row takes 3 lines, so 20 rows are 1762px tall and push the matrix down to y≈2600.
- **Evidence:** `1080d-log.png`, `4k-routing.png`, `p-log.png`.
- **Cause:** `src/styles.css:6724` (`.usage-fo-row` background, `1fr / 1.4fr` columns).
- **Fix:** collapse runs of the same role / lane / move into one row ("pre-check @usage · Antigravity (Gemini) → Claude · ×9 in 40m"). Use a plain row background with a divider, and keep tint for all-capped only. Cap the log's width (about 900px) or keep the move next to the role. Fixing M1's summary line makes this much less painful.
- **Effort:** S.

#### m4 · Phone: the matrix scrolls sideways for 2 columns and loses its row labels when scrolled
- **Job hurt:** Review output on phone. The corner header "Written by ↓ / reviewed by →" is `nowrap`, so a 2-column matrix is 399px in a 318px box. The Claude column (with the 175 self-review cell) starts under the fade. Scrolled right, the writer names are gone, so the numbers have no row. The grid has the same problem (role names scroll away).
- **Evidence:** `pd-matrix.png`, `p-matrix-right.png`, `p-routing-gridright.png`.
- **Cause:** `src/styles.css:6716` (`white-space: nowrap` on every routing th/td). The row header isn't sticky.
- **Fix:** under 600px, let the corner header and the column headers wrap ("Written by ↓" / "reviewed by →"). Make `th[scope=row]` `position: sticky; left: 0` with a panel background on both tables.
- **Effort:** XS.

#### m5 (carried R2 m6, worse) · Phone Providers table cuts the new stale age
- **Job hurt:** Monitor on phone. The m3 fix put "· sampled 17h 35m ago" into Nearest limit. On phone the cell now reads "100% · weekly · sampled" and the rest is off-screen, so the stale warning itself is cut. The table is 532px in a 350px box (R2: 498).
- **Evidence:** `p-providers.png`.
- **Fix:** the R2 recommendation still stands: on phone, reuse the Overview strip rows (they wrap and fit) as the picker and hide the table. Cheaper: let the Nearest-limit cell wrap under 600px.
- **Files:** `src/UsageDashboard.tsx` (secProviders), `src/styles.css:6709` block. **Effort:** XS–S.

#### m6 (carried R2 n2) · Phone: content still shows through the tab bar's right edge
- **Job hurt:** Readability on phone. When the grid scrolls under the sticky tab bar, its header text shows through the 28px fade after "Cos".
- **Evidence:** `p-tabbar-over-grid.png` (top-right).
- **Cause/Fix:** unchanged from R2. `src/styles.css:6662` masks the sticky container, background included. Mask an inner scroller instead, or use an `::after` gradient to `var(--panel)`. **Effort:** XS.

### Nits

- **Fixture label drift.** `test/fixtures/usage-providers.json` labels `antigravity-cli` "Gemini", and so does the client fallback `PROVIDER_LABEL` (`src/usageHelpers.ts:32`). The live server sends "Antigravity (Gemini)". Fixture-based shots (including USA84_SHOTS) therefore show a different column name from the real app. Set both to "Antigravity (Gemini)".
- **Detail spend repeats itself.** "$0 today · $376 / 7d · $4773 in range" is followed by the caption "total $376 · peak $372 (12-06)". Drop "total" from the caption, or the "/ 7d" figure.
- **Grid width at 1080p and 4K.** 3–4 provider columns stretched over about 1460px put the numbers a long way from the role label. Capping the table's width (or adding a light per-row heat tint to show where each role mostly goes) would make it scan faster. Optional.
- **Empty-state wording.** The matrix empty state says "in this range", but the tab shows no range (see m2).

## Spec questions

- The plan says `failovers[]` is the "newest 200" (`usa-81`). That works for an event list, but the tab also needs **counts** (7d, by move and kind) to answer "how much is falling over?". Either add `routing.failoverCounts` to the usa-81 contract, or have the UI sum `providers[].failovers` (M1).
- The plan puts "spawn storms + fan-out" on Routing but doesn't say over what window. Everything else on the tab is 7d. Recommend 7d, with all-time as a muted secondary figure (M2).
- The writer × reviewer matrix has no window in the spec. Recommend the same 7d default, with all-time as an option (m2).

## Owner decisions

None needed. Every finding above is a lane-level fix. (Whether to *act* on the routing numbers is out of scope per the plan: "@per / @mod decide".)

## Screenshots (`docs/ux-usa84-r1/`)

Live snapshot (this branch's server):
- Routing: `1080-routing.png`, `1080d-routing.png`, `4k-routing.png`, `4kd-routing.png`.
- Log: `1080-log.png`, `1080d-log.png`, `1080-log-expanded-end.png`.
- Matrix and storms: `1080-matrix.png`, `1080d-matrix.png`, `1080-storms.png`.
- usa-83 leftovers: `1080-overview.png`, `1080d-overview.png`, `1080-providers.png`, `1080-detail-antigravity-cli.png`, `1080d-detail-claude.png`.
- Phone (p = light, pd = dark): `p-routing.png`, `pd-routing.png`, `p-routing-gridright.png`, `p-log.png`, `pd-matrix.png`, `p-matrix-right.png`, `p-tabbar-over-grid.png`, `p-providers.png`, `p-overview.png`.

Fixture (from the worker's USA84_SHOTS run): `fx1080d-routing.png` (all three failover kinds, "Gemini" label), `fx1080-empty-routing.png`, `fxpd-empty-routing.png`.
