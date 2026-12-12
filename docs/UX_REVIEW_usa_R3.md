# UX review: usa-82 tab shell (@usa, R3)

Date: 2026-12-12. Branch `unit-usa-82-tab-shell`, tip `7b3e8d12` (fix round r2). Reviewer: UX Reviewer (worker).
Scope: re-check of R2 (`docs/UX_REVIEW_usa_R2.md`, FAIL 0/1/6). The main question is whether the R2 major (a tab switch while scrolled opens mid-page) is fixed at 1080p and on a 390px phone, in light and dark. The second is whether the fix adds a jump on initial load, restore or Back. The lead-accepted fallback still applies: desktop tabs use `replaceState`, and a reload restores the tab from localStorage.

**Verdict: PASS 0/0/6** (0 critical, 0 major, 6 minor). The R2 major is fixed at every size and in both themes. The fix adds no jumps. Of the minors the implementer left open, none is major. One new minor: the phone tab bar has no left-edge cue.

## Method

- Real app (`index.html?demo`, vite on :5233 from this worktree, stopped after each run). Boring/Normal mode, usage API mocked with `~/.cache/usa3/export5.json`, all other `/__vibesquad/**` stubbed `{}`. Scripts: `~/.cache/vs-test-tmp/usa-82-ux3/p1.mjs`, `p2.mjs`.
- Viewports: 1920x1080 light and dark, 3200x1800 light, phone 390x844 (`isMobile`, touch) light and dark.
- How jumps were checked: after each action, `scrollTop` of the scroll container (`.boring-dashboard-wrap` on desktop, `.phone-usage-body` on phone) was sampled every animation frame for 0.5–1.5 s. Only distinct values were kept, so a timeline of one value means no movement after the first frame.

## Status vs R2

| R2 | Item | R3 status | Evidence |
|---|---|---|---|
| M1 | Tab switch while scrolled opens mid-page | **Fixed.** See the table below. The new tab opens with its first panel title directly under the stuck bar. The Squad filter stays scrolled away. The scroll is instant: every timeline has a single value. | `ux-usa-r3/1080-lanes2400-to-cost.png`, `1080d-lanes2400-to-cost.png`, `4k-lanes2400-to-cost.png`, `p-lanes2500-to-cost.png`, `pd-lanes2500-to-cost.png` |
| m1 | Related views split across tabs | **Open**, minor. The Cost panels are unchanged; the plan drilldown is still on Lanes. | `1080-lanes2400-to-cost.png` |
| m2 | 4K limit cards wrap 5+1 | **Open**, minor. The 6 cards are still on 2 rows (5+1) at 4K, light and dark, and at 1080p. The grid is 1488px wide with 5 columns. | `ux-usa-r3/4k-overview.png`, `4kd-overview.png`, `1080-overview.png` (p3) |
| m3 | Squad filter takes two rows | **Open**. Waits on Owner decision 2. | `1080-entry-lanes.png` |
| m4 | Phone "← Back" vs system Back | **Fixed.** The button now reads "× Close" (`src/PhoneUsageView.tsx`). | `p-lanes2500-to-cost.png` |
| m5 | Stale `?usageTab=` after reload | **Open**, minor. After a reload on Usage (Cost), the project page URL is `?demo=&team=efi&usageTab=cost`. Re-entry restores Cost correctly, so only the URL is wrong. | p1 `after reload url` |
| m6 | Dark sticky bar reads as a black slab | **Open**, minor. Goes to Art Direction. | `1080d-lanes2400-to-cost.png` |

### M1 verification (scrollTop before → after; timeline = all values seen after the click)

| View | Switch | Before | After | Timeline | Bar |
|---|---|---|---|---|---|
| 1080 light/dark, 4K | Lanes → Cost | 2400 | 156 | [156] | stuck at y=48–89 |
| 1080 light/dark, 4K | Cost → Quality | 2400 | 156 | [156] | stuck |
| 1080 light/dark, 4K | Quality → Lanes | 1500 | 156 | [156] | stuck |
| 1080 light/dark, 4K | Lanes → Routing (short tab) | 2400 | 0 | [0] | at rest, y=188 |
| 1080 light/dark, 4K | Keyboard ArrowLeft, Lanes@2000 → Cost | 2000 | 156 | n/a | stuck |
| 1080 light/dark, 4K | Overview@0 → Cost (not scrolled) | 0 | 0 | [0] | at rest, so no jump |
| Phone light/dark | Lanes → Cost | 2500 | 72 | [72] | stuck at y=61–108 |
| Phone light/dark | Cost → Quality | 2500 | 72 | [72] | stuck |
| Phone light/dark | Overview@40 → Routing (scrolled less than the bar's rest offset) | 40 | 40 | [40] | partly scrolled, left alone (correct) |

The fix only moves the scroll *up*, and only when the user is past the bar's resting offset (`src/UsageDashboard.tsx:417-432`, `useLayoutEffect` on `[tab]`, skipped on first paint).

### No new jumps (load / restore / Back)

| Path | Result |
|---|---|
| Desktop first entry, saved tab = Lanes (1080, 1080d, 4K) | `[0]`: opens at top, no movement |
| Desktop reload on Usage (Cost, scrolled 1500) → re-enter | `[0]`, Cost restored at top |
| Phone deep link `?usage=1&usageTab=cost` (light/dark) | `[0]` |
| Phone reload on Cost scrolled to 1800 | `[0]`, opens at top |
| Phone in-app: Lanes@2500 → Cost, scroll Cost to 3000 → Back | lands on Lanes at `[72]` (top of Lanes under the bar). One frame, no flicker. |
| Phone in-app: Back again | leaves Usage to `/?demo`. Forward re-enters Lanes at `[0]`. |
| Phone deep-link session: Back | leaves the page (deep-link taps replace, as designed in R2) |
| Desktop: Usage → Back | page before Usage (Decision Desk), per the fallback |
| `takePendingUsageScroll` (mount-only, `:364`) | not affected: the new effect skips the first paint |

## Invariants (Usage screen)

| Check | Result |
|---|---|
| Exactly one selected tab | OK in every run |
| Breadcrumb = screen | OK: "VibeSquad › Usage & workflows" on re-entry. Ctrl+J from Usage opens the worker, and the breadcrumb follows ("VibeSquad › Desk › Worker"). |
| URL = screen | m5 gap, still open |
| Nothing that explains WHY is truncated | OK. The panel title "Efficiency & Clean-Run Floor · 1st-try PASS 50% · clean 43% ($2.01/unit)" wraps in full on phone. |

## Findings

### Critical / Major

None open.

### Minor

**m1 · Related views split across tabs** (R2 m1, open). Unchanged. This is information-architecture polish, not a blocker: each tab is reachable in one click from the sticky bar. `src/UsageDashboard.tsx`. Effort S.

**m2 · 4K limit cards wrap 5+1** (R2 m2, open). R2 named the wrong rule. `src/styles.css:3975` already has `minmax(180px,1fr)`, but in Boring mode it is overridden by `src/boring.css:224-226` (`minmax(240px, 1fr)`): 1488px / (240+12) gives 5 columns for 6 cards. Fix: set `.usage-limits` to `minmax(200px,1fr)` in that boring rule, or group the cards per provider in usa-83. Effort XS.

**m3 · Squad filter takes two rows above the tabs** (R2 m3, open). Waits on Owner decision 2.

**m5 · Stale `?usageTab=` on the project page after reload or Forward** (R2 m5, open).
- Not major: the tab the user sees is always right, and re-entry restores it.
- Only a copied URL misleads.
- Fix as in R2: drop `usageTab` in `serializeUrlState` outside the usage view. Effort XS.

**m6 · Dark sticky bar as an opaque slab** (R2 m6, open). Goes to Art Direction. `src/styles.css:6946`, `src/boring.css:2561`. Effort XS.

**m7 (new) · The phone tab bar has no left-edge cue once scrolled.**
- Job hurt: 2 (monitor), discoverability only.
- After the user picks Cost or Lanes, the bar auto-scrolls to the end. "Overview" is then hidden off the left edge with no fade (`p-lanes2500-to-cost.png`, `pd-lanes2500-to-cost.png`: the row starts at "Providers").
- The R1 m7 fix added a right-edge fade only: `src/styles.css:6948` sets `.usage-tabs.is-end { mask-image: none }`, and `measureTabs` (`src/UsageDashboard.tsx:433-436`) tracks only the end.
- Fix: also track `scrollLeft > 2` (`is-start`), and use a two-sided mask while both edges can scroll. Effort XS.

### Observed, not counted

- Returning to a tab, by phone Back or by clicking it again, opens it at its top, not where the user left it. Example: Lanes@2500 → Cost → Back gives Lanes at 72 (`p-back-after-scrolled-switch.png` is from the deep-link session; the in-app numbers are in the table above). This is consistent and has no jump, so it is acceptable for this unit. A per-tab scroll memory (Map tab → scrollTop, restore it on popstate) would be the nicer follow-up if the owner often hops between Lanes rows and Cost.
- Usage → Ctrl+J → Back lands on "VibeSquad › Overview", not Usage. This is the known fallback limit (Owner decision 3), not a regression.
- The column headers of `.usage-table` are still not sticky (R2 note). This predates the unit.

## What works

- Tab switch from deep in a long tab lands on the new tab's title, directly under the stuck bar. It does this in both themes, at 1080p, at 4K and on phone, with an instant scroll and no smooth-scroll animation to sit through.
- The fix is conservative: it never scrolls down. It leaves a partly-scrolled page alone and skips first paint and restore, so load, reload, deep link and Back are all jump-free.
- The phone "× Close" label removes the two-Backs ambiguity.

## Owner decisions

Carried from R2, unchanged. Nothing new needs a decision.

1. **Desktop Overview: limits above the Bug and perfection inbox?** Recommend: limits first, as on phone. Alt: keep the current order.
2. **Squad filter form.** Recommend: a single-row control. Alt: keep the two wrapping rows.
3. **Desktop Usage URL-addressable** (`?view=usage`). Recommend: a follow-up unit after usa-83. Alt: keep the fallback.

## Inbox cards (for @usa)

- m1 regroup tabs (S), m2 4K grid (XS), m5 stale `?usageTab=` (XS), m7 phone left-edge fade (XS). None block the merge.
- m3 waits on Owner decision 2. m6 goes to Art Direction.
- Optional: per-tab scroll memory (observed note).
