# UX review: usa-83 Overview providers strip + Providers tab + detail (@usa, R1)

Date: 2026-12-12. Branch `usa-83-overview-and-providers-ui`, tip `45614641`. Reviewer: UX Reviewer (worker).
Scope: the Overview **Providers strip**, the **Providers** tab table, and the **provider detail** panel. Also covers `?usageProvider=` on reload and Back, keyboard and screen-reader use of the table and detail, and the phone layout. Spec: `PLAN_USAGE_TABS_AND_PROVIDERS.md` (Decided; usa-83 done-check).

**Verdict: FAIL 0/1/8** (0 critical, 1 major, 8 minor). Almost all of the unit works. Overview fits 1080p and 4K with no vertical scroll at today's provider count, in light and dark. Every provider gets a row with a status. Codex shows "no limit data yet", never 0%. A custom provider (fixture `qwen-local`) shows up with a "custom" tag. The detail opens on the same tab and sets `?usageProvider=`. Phone Back steps through provider picks. The one major: the detail is missing the spec's "roles it filled (7d)". It shows "Roles live now" instead, which reads "none live" for a provider that has done 14k runs.

## Method

- Real app (`index.html?demo`) on a Vite server started from this worktree (port 5234), stopped after each run. Boring/Normal mode. `/__vibesquad/providers/usage` was mocked with two data sets. All other `/__vibesquad/**` calls were stubbed `{}`.
  - **live**: a snapshot of today's real export taken from this branch's server code (4 providers: Claude ok, Codex ok, Antigravity (Gemini) capped, OpenCode capped).
  - **fixture**: `test/fixtures/usage-providers.json` (6 providers covering every status: capped, ok, custom, off, not installed). Its top-level `limits[]` and `providers[].limits[]` disagree with each other by construction, so the fixture shots are used for status coverage only, never for count checks.
- Viewports: 1920x1080 light and dark, 3200x1800 light and dark, phone 390x844 (`isMobile`, touch) light and dark.
- Keyboard: Tab walk from the tab bar, then Enter, ArrowDown and Escape. Screen reader: Playwright aria snapshots of the table and the detail region.
- History: desktop uses the accepted `replaceState` fallback (as for `usageTab`). Phone was tested both from an in-app entry (real history) and from a deep link.
- Scripts: `~/.cache/vs-test-tmp/usa-83-ux/p1.mjs`–`p5.mjs`.

## Status vs previous round

This is the first round for usa-83. Items carried over from the usa-82 tab-shell review (`docs/UX_REVIEW_usa_R3.md`):

| R3 item | Status now | Evidence |
|---|---|---|
| m1 Related views split across tabs | Open (not this unit) | — |
| m2 4K limit cards wrap 5+1 | Live data now has 4 cards, so they fit in one row. With the 6-limit fixture they still wrap 5+1. | `4k-overview.png`, `fx1080-overview.png` |
| m3 Squad filter takes two rows | **Worse, still not this unit.** It now takes 3 rows at 1080p with today's squads (about 110px). Overview still fits. | `1080-overview.png` |
| m5 Stale URL after desktop reload | Open. After a reload the app lands on Decisions with `?usageTab=providers&usageProvider=codex` still in the URL. Re-entering Usage restores Providers + Codex correctly. | `1080-reload.png` |
| m6 Dark sticky bar | Open (Art Direction) | — |

## Done-check (usa-83)

| Check | Result | Evidence |
|---|---|---|
| Overview fits 1080p with no vertical scroll (today's count) | **PASS.** `scrollHeight == clientHeight` (1032) in light and dark. Strip bottom is at y=754, leaving about 280px spare. The 6-provider fixture (2 strip rows) also fits, with the strip bottom at y=913. 4K: 1752/1752. | `1080-overview.png`, `1080d-overview.png`, `4k-overview.png`, `4kd-overview.png`, `fx1080-overview.png` |
| One strip row per provider, with status | **PASS.** Rows are ordered nearest to cap first: Antigravity 100%, OpenCode capped, Claude 63%, Codex. All 5 statuses render (`ok`, `capped`, `off`, `not installed`; `stale` is covered by code, see m3). | `fx1080-overview.png` |
| Codex shows "no limit data yet", not 0% | **PASS** in the strip, the table and the detail | `1080-detail-codex.png` |
| Clicking a provider opens its detail on the same tab and sets `?usageProvider=` | **PASS for the name button and the strip row. FAIL for the row itself** (m1). | `kb-kbd-enter.png`, `1080-row-center-click.png` |
| A new custom provider appears with no code change | **PASS** (Qwen Local, tagged "custom") | `fx1080-detail-qwen-local.png` |
| Reload and Back with `?usageProvider=` | Desktop: the fallback works. Reload restores the provider on re-entry, and Back leaves Usage. Phone in-app: Back walks codex → antigravity → claude → Overview → app, one step per pick. Phone deep link and reload: Codex detail restored. Unknown id (`nope`): no detail, no crash. | p3/p4 logs, `p-inapp-back1.png`, `p-deeplink-codex.png` |

## Invariants

| Check | Result |
|---|---|
| Counts agree everywhere (live data) | OK. Claude: strip, table and limit card all show 63% weekly and $187 today. Table Live = 5 = detail "4 worker · 1 lead". Antigravity: 100% weekly in the card, strip, table and detail. |
| Exactly one selected row | OK. `is-selected` plus `aria-pressed=true` on one row only, matching `?usageProvider=` and the detail heading. |
| Breadcrumb = selected row = open detail | OK in every run |
| Nothing that explains WHY is truncated | **Not met.** The capped reason appears only in a hover `title` in the strip and not at all in the table (m2). |
| Screen reader | The table has real `columnheader`s and cells. The pick is a `button` with `aria-pressed` and `aria-controls`. The detail is `region "Claude detail"` with an h3 and a `dl` of term/definition pairs. Good. |

## Findings

### Major

#### M1 · The detail shows "Roles live now" instead of the spec's "roles it filled (7d)"
- **Job hurt:** Monitor parallel work, and the reason this tab exists (the owner's ask: compare providers to decide routing). A provider that is capped or idle right now always reads "none live". Example: Antigravity (Gemini) shows "Roles live now: none live" next to "Ready time … (14108 runs)" and "1339 reviews given". Nothing in the detail says which roles Gemini actually does.
- **Evidence:** `4k-detail-antigravity-cli.png`, `1080d-detail-opencode.png` (OpenCode: "none live", yet 146 reviews received and 379 deepseek-v4-pro runs).
- **Cause:** `src/UsageDashboard.tsx:180` renders `providerRolesText(r.agents.byRole)`, which is the live count only. The 7d data is already in the same payload: `routing.roleProvider7d[]` (`{role, provider, runs, costUsd, turns}`, from usa-81).
- **Fix:** add a "Roles (7d)" row: filter `data.routing.roleProvider7d` by `provider === r.id`, sort by runs, and render as `implement 120 · review 80 · …`. Keep "Live now" as a short suffix (`· 5 live`) or drop it, since the table already has a Live column. Spend per day is also in the spec list but has no per-provider day series in the payload. See Owner decision 1.
- **Files:** `src/UsageDashboard.tsx` (detail `dl`; pass `data.routing` into the detail), plus a test.
- **Effort:** S.

### Minor

#### m1 · Only the provider name opens the detail, not the row
- **Job hurt:** Monitor / review. The spec says "click row → detail". A click on the row's numbers (the Today or $/unit cells) does nothing, with no hover cue.
- **Evidence:** `1080-row-center-click.png`. A click in the row's centre leaves the hint "Pick a provider…" and the URL unchanged.
- **Cause:** `src/UsageDashboard.tsx:592-594`. The `onClick` is only on the `<button class="usage-prov-pick">` in the first cell. The `<tr>` has no handler and no `cursor:pointer` (`src/styles.css:6688`).
- **Fix:** add `onClick` to the `<tr>` that calls the same `pickProvider`, with `cursor:pointer` and a hover background. Keep the button as the keyboard/SR target, and stop propagation on the button to avoid a double toggle.
- **Effort:** XS.

#### m2 · Why a provider is capped is hidden or unclear (OpenCode "cli cap")
- **Job hurt:** Respond when something needs me. OpenCode reads `capped · no limit data yet` in the strip and the table. The reason is only a hover tooltip in the strip (`title="cli cap"`), is absent from the table, and reads "cli cap" in the detail. The actual cause appears to be the DeepSeek credit at −$0.06 (the detail's Credits row for OpenCode shows −$0.06). Meanwhile Overview shows a separate "DeepSeek CAPPED −$0.06" limit card with no matching DeepSeek strip row. The owner sees two unrelated "capped" items.
- **Evidence:** `1080-overview.png` (DeepSeek card vs strip), `1080d-detail-opencode.png`.
- **Cause:** UI: `src/UsageDashboard.tsx:570` puts `statusDetail` only in `title`, and the table (`:596-597`) never shows it. Server: `server/providers-catalog.mjs:4336` copies the capped-providers file's raw `reason` ("cli cap").
- **Fix:** show `statusDetail` as a muted line in the strip row and the table Status cell whenever status ≠ ok (wrap; don't truncate). When a capped provider has a capped credit attached, have the server say so (for example `DeepSeek credit −$0.06`). This needs an @usa server touch in `providers-catalog.mjs`.
- **Effort:** S.

#### m3 · A capped reading from a stale sample doesn't say it's stale
- **Job hurt:** Monitor. The Antigravity limit card says **STALE** (sampled 16h 58m ago). The strip, table and detail say "capped · 100% · weekly · resets in 8h 22m" with no age. Two surfaces on the same screen disagree about how much to trust the number.
- **Evidence:** `1080-overview.png` (card vs strip), `4k-detail-antigravity-cli.png`.
- **Cause:** `server/providers-catalog.mjs:4337-4338`: `full` (capped) wins over `stale`, so the stale flag is lost. The detail's limit `li` (`src/UsageDashboard.tsx:166-171`) doesn't render `checkedAt`.
- **Fix:** keep capped as the status, but add "· sampled 17h ago" to the detail limit line and the strip `title`. Alternatively, expose `stale: true` on the row and show a small "stale" marker next to the status.
- **Effort:** XS–S.

#### m4 · Activating a strip row drops keyboard focus to `<body>`
- **Job hurt:** Intervene / review via keyboard or screen reader. Enter on a strip row switches to Providers and opens the detail, but focus lands on `BODY`. The next Tab starts from the page top, and a screen reader gets no announcement.
- **Evidence:** p2 log `after strip click … "active":"BODY …"`.
- **Cause:** `pickProvider` (`src/UsageDashboard.tsx:481-492`) changes the tab without moving focus. The tab-key handler at `:521` does move focus, but this path doesn't.
- **Fix:** after a strip pick, `requestAnimationFrame(() => document.querySelector('#usage-provider-detail h3')?.focus())` (give the h3 `tabIndex={-1}`), or focus the selected row's button.
- **Effort:** XS.

#### m5 · Escape doesn't close the detail
- **Job hurt:** Keyboard. With focus in the table and the detail open, Escape leaves the detail open and instead changes the URL to `view=squads` (a global handler), adding a history entry.
- **Evidence:** p2 log `kb escape` (URL gained `view=squads`, history 3→4, detail still open).
- **Fix:** an Escape `onKeyDown` on the providers section that closes the detail (`pickProvider(null)`) and calls `stopPropagation` when a provider is selected.
- **Effort:** XS.

#### m6 · Phone table hides spend columns behind an unmarked sideways scroll
- **Job hurt:** Monitor on phone. At 390px the 8-column table is 568px wide inside a 350px scroller. Today, 7d, $/unit and First-try are off-screen, and only a clipped "Live" column hints that it scrolls.
- **Evidence:** `p-providers.png`, `p-pick0.png`. p5 log: `.usage-table-wrap` scrollWidth 568 / clientWidth 350.
- **Fix:** under the phone breakpoint, hide Live, 7d and First-try (the detail repeats them) so Provider · Status · Limit · Today fit. Or reuse the R3 edge-fade cue.
- **Files:** `src/styles.css` (phone block near `:6700`).
- **Effort:** XS.

#### m7 · Phone: every provider swap adds a Back step
- **Job hurt:** Phone navigation. Opening Claude, then Antigravity, then Codex, then Close takes 4 Backs to return to Overview, and Back from "closed" re-opens Codex.
- **Evidence:** p4 log (history 3→7), `p-inapp-back1.png`.
- **Fix:** push only on open-from-none and on tab change. Replace on provider→provider swaps and on Close. This matches common master-detail behaviour.
- **Effort:** XS (`navigateUsageTab` call site in `pickProvider`, `src/UsageDashboard.tsx:491`).

#### m8 · Detail layout at desktop leaves the limit column mostly empty
- **Job hurt:** Readability. At 1080p the detail's left half holds 1–2 limit lines, and all ten facts are stacked in the right half. The panel is about 290px tall where about 180px would do.
- **Evidence:** `kb-kbd-enter.png`, `1080d-detail-opencode.png`.
- **Cause:** `src/styles.css:6693`, `repeat(auto-fit, minmax(300px, 1fr))` gives two equal columns.
- **Fix:** `grid-template-columns: minmax(280px, 1fr) 2fr`, or put the facts `dl` in two columns at ≥1200px.
- **Effort:** XS.

## Spec questions

- The spec's Overview row lists "since-last-review KPIs". No UI renders `kpisSinceLast` anywhere in `src/` (it only feeds the review prompt). It isn't in any block's scope (80–84). Either drop it from the Overview description or queue a small block.

## Owner decisions

1. **Spend per day in the provider detail.** The spec lists it, but `byDay[]` has no per-provider split, so it needs a new server field.
   - **Recommendation:** defer it to the Cost tab work and ship "Roles (7d)" (M1) now from data already in the payload.
   - Alternative: add a `providers[].spendByDay` (last 7 days) in `providers-catalog.mjs` and draw a 7-bar sparkline in the detail.

## Screenshots (`docs/ux-usa83-r1/`)

Overview: `1080-overview.png`, `1080d-overview.png`, `4k-overview.png`, `4kd-overview.png`, `fx1080-overview.png`. Providers table: `1080-providers.png`, `1080d-providers.png`, `4k-providers.png`, `4kd-providers.png`, `fx1080-providers.png`. Detail: `kb-kbd-enter.png` (Claude), `1080-detail-codex.png`, `1080d-detail-opencode.png`, `4k-detail-antigravity-cli.png`, `fx1080-detail-qwen-local.png`, `fx1080-detail-deepseek.png`, `fx1080-detail-codex.png`. Row click: `1080-row-center-click.png`. Reload: `1080-reload.png`, `fx1080-reload.png`. Phone (p = light, pd = dark, pfx = fixture): `*-overview.png`, `*-strip.png`, `*-strip-tap.png`, `*-providers.png`, `*-pick0.png`, `*-pick3.png`, `*-deeplink-codex.png`, `p-inapp-after-close.png`, `p-inapp-back1.png`.
