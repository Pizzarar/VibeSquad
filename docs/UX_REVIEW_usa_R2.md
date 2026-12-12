# UX review: usa-82 tab shell (@usa, R2)

Date: 2026-12-12. Branch `unit-usa-82-tab-shell`, tip `bbecac06` (fix round r1). Reviewer: UX Reviewer (worker).
Scope: re-check of R1 (`docs/UX_REVIEW_usa_R1.md`, FAIL 0/3/8) against the lead-accepted fallback. On desktop, Usage is not URL-addressable, so tab clicks use `replaceState`: one Back leaves Usage, there are no dead presses, and a hard reload lands on the project page with the tab restored from localStorage on re-entry. Phone has real history.

**Verdict: FAIL 0/1/6** (0 critical, 1 major, 6 minor). All 3 R1 majors are fixed. One new major comes from the sticky-bar fix: switching tabs while scrolled lands mid-way down the new tab.

## Method

- Real app (`index.html?demo`, vite on :5233 from this worktree), Boring/Normal mode, usage API mocked with `~/.cache/usa3/export5.json`, other `/__vibesquad/**` stubbed `{}`. Scripts: `~/.cache/vs-test-tmp/usa-82-ux/r2{a..f}.mjs`.
- Viewports: 1920x1080 light and dark, 3200x1800 light and dark, phone 390x844 (`isMobile`) light and dark.
- Phone driven two ways: deep link `?usage=1`, and in-app (More → "Usage · quota & stats").
- App sequences touched by this unit's URL handling: Usage → reload → re-enter; Usage → sidebar project; Usage → Needs-you item → Back; Ctrl+J from a worker.

## Status vs R1

| R1 | Item | R2 status | Evidence |
|---|---|---|---|
| M1 | Desktop Back leaves Usage, dead Back presses | **Fixed (per fallback).** Entering Usage pushes one entry (`history.length` 2→3). Cost → Routing → Quality keep it at 3 (URL `?usageTab=…` replaced). One Back returns to the page before Usage (Decision Desk). Reload lands on the project page; re-entering restores Routing. Leaving Usage strips `?usageTab=` from the URL. | `r2a` d0–d3, `r2b` a–d; `1080-after-back.png`, `1080-reload.png` |
| M2 | Phone: limits below the fold, Perfection bar first | **Fixed.** Order: tabs (y=117), limit cards from y=180, 4 cards above the 844 fold; the Workflows & Perfection bar moved below the limits (y=1470). | `p-overview.png`, `pd-overview.png` |
| M3 | Tab bar scrolls away | **Fixed.** `position: sticky` on desktop and phone. With Cost or Lanes scrolled 2800px, the bar stays at the wrap top (y=48, opaque, z 5, hit-tests as the bar at 3 points). On phone it stays at y=61 under the header. | `1080-lanes-scrolled.png`, `1080d-lanes-scrolled.png`, `p-lanes-scrolled.png` |
| m1 | Focus ring invisible in dark | **Fixed.** The selected tab is no longer accent-filled. The 2px accent ring now sits on a neutral pill, visible in both themes. | `focus.png`, `focusd.png` |
| m2 | "Roles, Loops & Storms" on Cost | **Fixed.** Now reads "Roles · coord 35% / exec 65%". | `r2a` costHeaders |
| m3 | Related views split across tabs | **Open.** The Cost panels are unchanged (Efficiency, Savings, Profiles, Roles); the plan drilldown is still on Lanes. | `1080-cost.png` |
| m4 | Tabs look like filter chips | **Fixed.** Tabs now have a top radius, a baseline rule and a 2px accent underline on the selected tab. They read as navigation, not chips. | `1080-overview.png` |
| m5 | Limit cards wrap 5+1 at 4K | **Open.** | `4k-overview.png`, `4kd-overview.png` |
| m6 | Leftover collapses follow stale localStorage | **Fixed.** With `vs.usage.open.lanes=0` / `profiles=0` set, Lanes and Cost show no `<details>`. | `r2b` details; `1080-lanes-stale-ls.png` |
| m7 | Phone tab bar clips "Cost" with no cue | **Fixed.** A right-edge 28px mask fade shows while the bar can still scroll; it drops when scrolled to the end. | `p-tabbar.png`, `p-tabbar-end.png` |
| m8 | Squad filter takes two rows on desktop | **Open** (Owner decision 2). | `1080-overview.png` |

Phone history (in-app entry):
- Overview → Routing → Lanes → Cost gives `history.length` 3→6. Back steps Cost → Lanes → Routing → Overview → out.
- `← Back` and Esc from Routing both close straight to `/?demo`. A further Back does not re-enter Usage (`r2d`, `r2e`).
- A deep link or reload on `?usage=1&usageTab=cost` keeps the tab, and its tab taps replace instead of push, so there are no dead entries.

## Invariants (Usage screen)

| Check | Result |
|---|---|
| Exactly one selected tab | OK at every size and theme |
| Breadcrumb = screen | OK on Usage ("Escape From Idle › Usage & workflows"). After Back, the breadcrumb matches the page reached. After reload, it reads "Escape From Idle › Overview" on the project page, as the fallback allows. |
| URL = screen | **Minor gap (m5).** After a reload or Forward onto a former Usage entry, the project page URL still carries `?usageTab=routing`. |
| Nothing that explains WHY is truncated | OK |

## Findings

### Major

**M1 · Switching tabs while scrolled keeps the scroll offset, so the new tab opens mid-page with no heading.**
- Job hurt: 2 (monitor). The sticky bar (R1 M3) makes "scroll, then tap another tab" the normal path, and that path now lands inside an unlabeled table.
- Evidence (`r2d`):
  - Phone: on Lanes, scrolled to 2500, tap Cost. Cost opens at scrollTop 2500 of 6171, in the middle of the profile table, with no panel title and no column headers (`docs/ux-usa-r2/p-lanes-to-cost-scroll.png`).
  - Desktop: Lanes at 2400 → Cost stays at 2400/4189 (`1080-lanes-to-cost-scroll.png`), and Cost at 2400 → Quality stays at 2400/3440.
  - Only switches to a short tab look reset, because the browser clamps the offset (Lanes → Routing: 0/1032). That is why R1 recorded "scroll resets"; in R1, Playwright's tap also scrolled the non-sticky bar into view.
- Cause: `pickTab` (`src/UsageDashboard.tsx:410-415`) changes the tab and the URL but never touches the scroll container (`.boring-dashboard-wrap` on desktop, `.phone-usage-body` on phone).
- Fix: in `pickTab`, after `setTab`, find the closest scroll container of `tabsRef.current`. If its `scrollTop` is past the tab bar's resting offset, set `scrollTop` to that offset, so the new tab starts directly under the stuck bar and the Squad filter stays scrolled away. Use `behavior: "auto"`, not smooth. Add a behavior test: scroll Lanes, click Cost, and assert the first panel's top is at or below the bar's bottom.
- Files: `src/UsageDashboard.tsx`. Effort: XS.

### Minor

**m1 · Related views split across tabs** (R1 m3, open). Unchanged; same regrouping proposal as R1. `src/UsageDashboard.tsx`. S.

**m2 · 4K limit cards wrap 5+1** (R1 m5, open). `4k-overview.png`: a lone Claude 5H card sits on row 2 inside the 1600px cap, and the 1080p layout is the same. `src/styles.css:3975` `minmax(220px,1fr)` → 180px, or group per provider in usa-83. XS.

**m3 · Squad filter takes two rows above the tabs** (R1 m8, open). 23 chips at 1080p and at 4K. See Owner decision 2.

**m4 · Phone "← Back" closes all of Usage, while system Back steps one tab.**
- From Routing (entered via Overview → Quality → Routing):
  - The in-view `← Back` button goes straight to the cockpit (`r2e` closebtn).
  - The Android or browser Back walks Routing → Quality → Overview → out (`r2d` ph back1-4).
- Two controls both called Back do different things on the same screen.
- Fix: label the button "Close" or "✕ Done" (`src/PhoneUsageView.tsx:31`). Alternatively, make it call `history.back()` while `usageDepth > 0`. XS.

**m5 · Stale `?usageTab=` on the project page after reload or Forward.**
- `r2b` b: reload on Usage → project page "Escape From Idle › Overview" at `?team=efi&usageTab=routing`.
- `r2a` d4: Back then Forward lands on the project page at `?usageTab=cost`.
- The unmount cleanup (`src/UsageDashboard.tsx:407`) only runs when the dashboard unmounts. A page restored from the URL never mounted it, so nothing strips the key.
- Harmless today: re-entry restores the tab correctly. But the URL claims a tab the page doesn't show, and a copied link misleads.
- Fix: strip `usageTab` in BoringAde's URL-derived landing when the mode isn't usage, or have `serializeUrlState` drop it outside usage. XS.

**m6 · The dark sticky tab bar reads as an opaque black slab over the Hypnospace gradient.**
- `4kd-overview.png`, `1080d-overview.png`: the bar paints `--panel` rgb(22,22,29) edge to edge, across the 1600px content width, while the panels below show the purple wash.
- It is most visible at 4K dark, when the page is not scrolled.
- Fix: match the panel surface (translucent plus `backdrop-filter`), or paint it only while stuck. Art Direction call. `src/styles.css:6946`, `src/boring.css:2561-2562`. XS.

### Observed, not counted

- Usage tables' column headers (`.usage-table th`) are not sticky. On Lanes scrolled 1500px, the Lane/Tokens/Cost headers are 1215px above view (`r2f`, `1080-lanes-scrolled.png`, `p-lanes-to-cost-scroll.png`). This predates the unit. If made sticky, they need `top` = tab-bar height so they sit under the bar.

## What works

- The fallback history model behaves as accepted on desktop, with no dead presses. On phone, real per-tab history unwinds cleanly on close (`go(-(depth+1))`) for both `← Back` and Esc.
- The sticky bar holds in both themes and at both desktop sizes and on phone. The tablist ARIA, keyboard and contrast from R1 still hold.
- Phone Overview now leads with limit windows, the lane's main goal.
- `?usageTab=` no longer collides with the project page's `?tab=` (the project tabs Workers/Changes/Plan/… were unaffected when leaving Usage).

## Owner decisions

1. **Desktop Overview: limit windows above the Bug and perfection inbox?** Still open from R1. Phone now puts limits first; desktop still shows the inbox (115px when empty) and the Perfection bar above the limits (`1080-overview.png`). **Recommend:** limits first on desktop too, for consistency with phone. Alt: keep the current desktop order.
2. **Squad filter form** (R1 decision 2). **Recommend:** a single-row control (dropdown or one scrolling chip row, as on phone). Alt: keep the two wrapping rows.
3. **Desktop Usage URL-addressable** (R1 decision 3; the lead accepted the `replaceState` fallback for this unit). New evidence for a follow-up: opening a Needs-you item from Usage and pressing Back lands on the VibeSquad project page, not Usage, because Usage is not a routed screen (`r2b` f–h). **Recommend:** queue the routed version (`?view=usage` plus `?usageTab=`) as a follow-up unit after usa-83. Alt: keep the fallback.

## Inbox cards (for @usa)

- M1 scroll offset on tab switch (XS, blocks PASS).
- m1 regroup tabs, m2 4K grid, m4 phone Back label, m5 stale `?usageTab=`.
- m3 waits on Owner decision 2.
- m6 goes to Art Direction.
