# UX review: usa-91 provider boxes first (@usa, R1)

Date: 2026-12-12. Branch `usa-91-boxes-first`, tip `ad75bdeb`, base `59dc5c11`. Reviewer: UX Reviewer (worker). Previous round for this area: `docs/UX_REVIEW_usa89_R2.md` (PASS 0/0/1).

**Verdict: PASS 0/0/0** (0 critical, 0 major, 0 minor). There are 3 nits. All 3 are older than this unit and none is counted.

The change does what the owner approved:
- **Desktop and 4K:** the provider boxes now come first on the Overview tab, then the Perfection bezel, then the bug and perfection inbox CRT.
- **Phone:** the screen is pixel-identical to the base. The DOM order now matches what the eye sees, so keyboard and screen-reader order match too.
- **usa-89 m6** was held for the owner ("limits below the fold in Fun 1080"). This unit resolves it.

## Method
- **Builds:** two fresh builds at 12:53 PM ET, served side by side:
  - this branch at `ad75bdeb`;
  - the base, a `git archive` of `59dc5c11`, in scratch.
- **Harness:** `~/.vibesquad/scratch/VibeSquad/usa-91-ux/drive.mjs`. It is the usa-89 R2 harness with two new modes:
  - `order`: reads the order of the tab panel's children in the DOM and on screen, the gaps between them, and the space under the tab bar. It also switches through all six tabs, and does a scroll-then-switch round trip.
  - `junction`: centres the bezel and shoots from the bottom of the boxes to the top of the CRT.
- **Run settings:** `?demo` with `/__vibesquad/providers/usage` mocked (`live.json`), transitions off, timezone America/New_York, TMPDIR `~/.cache/vs-test-tmp/usa-91-ux`.
- **Matrix:** 3 sizes × 4 looks × 2 builds = 48 runs (24 `order`, 24 `junction`):
  - sizes: phone 390×844, 1920×1080, and 3200×1800 (the 4K at 120%);
  - looks: Boring and Fun, each in light and dark;
  - builds: base and new.
- **Tests:** `node --test test/usage-tabs.test.mjs` gave tests 13, pass 13, fail 0, skipped 0. Both new tests ran and passed: `ok 9` (usa-91 desktop DOM order) and `ok 10` (usa-91 phone DOM order).
- **Errors and overflow:** 0 page errors in all runs. No sideways scroll (`docSW` = 390, 1920 and 3200).

## Status vs the previous round (usa-89 R2)

| Item | Now | Evidence |
|---|---|---|
| m6 limits below the fold in Fun 1080 (held for owner) | **Resolved by this unit.** The boxes now start at y=561 (base: y=926) and end at y=820, so the whole row is above the 1080 fold. | `v-d-fun-light-base.png` vs `v-d-fun-light-new.png` |
| m1 Fun dark sub-account text 4.15:1 | Shipped in usa-90 (`59dc5c11`, the base of this unit). Not re-measured: this unit does not touch colours. | — |
| n3 Fun 1080 DeepSeek credit line wraps | Shipped in usa-90 (`59dc5c11`). Today it reads "balance -$0.06 · alerts paused", with the line broken only between the two phrases. | `v-d-fun-light-new.png` |
| n1 wrapped footer sits higher | Left as is, as in R2. | — |

## Brief checks

### 1. The boxes are first and look intentional there: **yes**

Order and position:
- **DOM order and screen order agree** in all 12 new-build runs: `usage-limits, angel-*, usage-review`.
- **Desktop and 4K, base:** the order was bezel, CRT, boxes.
- **Phone, base:** the screen already showed the boxes first, through the CSS `order:-1` rule. The DOM order was still bezel, CRT, boxes.

Gaps:
- **Under the tab bar:** 16px in every combo, the same as every other tab (the panel `gap` is 16px). Nothing is doubled: all three children have `margin-top: 0`.
- **Boxes to bezel:** 16px in all 12 combos.
- **Bezel to CRT:**
  - Boring: 16px.
  - Fun: 24px, because the angel strip has `margin-bottom: 8px`. The base had the same 24px between these two (see n1).

Position on screen:
- **First box top:**
  - Boring: y=281 at 1080 and 4K, y=180 on the phone.
  - Fun: y=561 at 1080 and 4K, y=191 on the phone.
- **Boring 1080:** boxes, bezel and CRT all fit above the fold (the CRT ends at y=769).
- **Fun 1080:** the CRT now starts at y=1064, below the fold. This is the trade-off the owner approved: the limits are the main goal, and the angel art stays visible from y=836.

Shots: `v-d-boring-light-new.png`, `v-d-fun-light-new.png`, `a-k-fun-light-new.png`, `a-k-boring-dark-new.png`.

### 2. The bezel and CRT still look right below the boxes: **yes**

- **Bezel:** the same size in both builds.
  - Boring bar: 56px tall at desktop, 72px on the phone.
  - Fun strip: 204px tall at 1080, 302px at 4K, 288px on the phone.
- **CRT:** the same height as in the base build at every size (desktop 114 Boring / 121 Fun, phone 198 / 213).
- **Width:** all three blocks share one left edge and one width in every combo, for example x=370 w=1488 in Boring 1080 and x=308 w=1569 in Fun 1080.
- **Junction shots:** the clouds, the bezel frame and the CRT scanline border all render cleanly. Nothing overlaps and nothing is clipped.

Shots: `j-d-fun-dark-new.png`, `j-d-boring-dark-new.png`, `j-k-fun-light-new.png`, `j-p-boring-light-new.png`.

### 3. No layout jumps when switching tabs: **none**

- **Each tab:** going through Providers → Routing → Quality → Cost → Lanes → Overview, these all stay the same on every tab: tab bar top, panel top, first-child top, space under the tabs, panel x and panel width.
  - Boring desktop: t224 / p281 / u16 on every tab.
  - Fun desktop: t506 / p561 / u16.
  - Boring phone: t117 / p180 / u16.
  - Fun phone: t128 / p191 / u16.
- **Scroll round trip:** I scrolled down (400px on the phone, 186px in Fun 1080), then switched tabs and came back. Both builds behave the same way: the switch returns to scroll 0 with the tab bar back in its home position.

### 4. On the phone, the order matches desktop: **yes**

- **Order:** boxes, bezel, CRT on the phone, the same as desktop.
- **Pixels:** the base and new phone shots are pixel-identical in all 4 looks. PIL `ImageChops.difference(...).getbbox()` returns `None` for the `v-`, `a-` and `j-` shots, 12 out of 12.
- **The removed rule:** `.phone-usage-body .usage-tabpanel .usage-limits { order: -1 }` is gone (`src/styles.css:5935` in the base). It has no visible effect now, because the DOM order already does its job.

## Invariants
- **Counts agree:** yes. Box spend matches the base build in every combo, for example Claude "today $267 · 7d $3174 · live: 4 worker".
- **Exactly one selected tab:** yes. Overview is selected after every round trip.
- **Nothing that explains WHY is truncated:**
  - The box status chips and reasons ("DeepSeek credit exhausted", "hits cap ~Sun 06:07") are shown in full.
  - The CRT status line ("last reviewed … · next in …") is shown in full.
- **No block is listed twice:** yes. Each of the 3 blocks appears once.

## Findings

### Critical
None.

### Major
None.

### Minor
None caused by this unit.

### Nits (older than this unit, not counted)

- **n1 · Fun: the gaps on either side of the bezel differ, 16px and 24px.**
  - **Job hurt:** 2 (monitor), cosmetic only.
  - **Evidence:** `j-d-fun-dark-new.png`. The `order` log shows `usage-limits->angel-strip:16  angel-strip->usage-review:24`.
  - **Cause:** the angel strip has `margin-bottom: 8px` on top of the panel's 16px `gap`. The base had the same gaps.
  - **Fix:** drop the strip's bottom margin inside `.usage-tabpanel`, so both gaps are 16px. If the margin is there to give the cloud art room, give the same 8px to the top.
  - **Effort:** XS.
- **n2 · Boring: the Workflows & Perfection bar spreads four items across the full width.**
  - **Job hurt:** 5 (intervene: the Open Brainstorm and Open Lead buttons are hard to find as a pair).
  - **Evidence:** `j-d-boring-dark-new.png` and `v-d-boring-light-new.png`. At 1488px wide, the title sits at the left and the `@per` chip near x=880. "Open Brainstorm" ends about 360px before "Open Lead" starts. The bar now sits right under the boxes, so the loose spacing shows more than it did at the top.
  - **Cause:** `src/boring.css:109` sets `justify-content: space-between` on `.angel-boring-bar`.
  - **Fix:** group the title and chip on the left and the two buttons on the right, with `margin-left: auto` on the first button.
  - **Effort:** XS.
- **n3 · Fun 1080 and 4K: an empty fifth grid track to the right of the 4 boxes.**
  - **Evidence:** `v-d-fun-light-new.png`, `a-k-fun-light-new.png`.
  - **Cause:** `src/styles.css:3975` uses `repeat(auto-fill, minmax(300px, 1fr))`. Four boxes leave about 300px empty in a 1569px or 1646px panel. Boring 1080 has the same gap.
  - **Effect:** now that the boxes are the first thing on the tab, the empty slot is more visible.
  - **Fix:** `auto-fit` would stretch the 4 boxes to fill the row, but it would also make a single box very wide when a Squad filter leaves one provider. Weigh that before changing it.
  - **Effort:** XS to S.

## Owner decisions
None needed. The owner approved the order, and the one trade-off it brings is the expected one: in Fun at 1080, the CRT inbox is now below the fold.

## Shots (`docs/ux-usa91-r1/`)

| File | What it shows |
|---|---|
| `v-d-fun-light-base.png` | Base build, Fun light, 1080 landing view |
| `v-d-fun-light-new.png` | New build, Fun light, 1080 landing view |
| `v-d-boring-light-new.png` | Boring light 1080 landing view: boxes, bezel bar and CRT all above the fold |
| `a-k-fun-light-new.png` | 4K Fun light, tab bar into the boxes, 300px strip |
| `a-k-boring-dark-new.png` | 4K Boring dark, tab bar into the boxes, 300px strip |
| `j-d-fun-dark-new.png` | Junction at 1080, Fun dark: boxes → bezel → CRT |
| `j-d-boring-dark-new.png` | Junction at 1080, Boring dark |
| `j-k-fun-light-new.png` | Junction at 4K, Fun light |
| `v-p-fun-dark-new.png` | Phone landing view, Fun dark (pixel-identical to base) |
| `j-p-boring-light-new.png` | Phone junction, Boring light (pixel-identical to base) |
