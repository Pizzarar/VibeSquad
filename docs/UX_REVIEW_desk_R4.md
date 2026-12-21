# UX review @desk R4: Block D + remaining Normal-mode icons (V2-4)

Date: 2026-12-21 · Commit `1f1dbce7` on `desk-v2-block-d-icons` (base `c64ad5a8`) · Previous: R3 (`docs/UX_REVIEW_desk_R3.md`, PASS 0/0/1).

**Verdict: PASS 0/0/2** (critical/major/minor). R3 m1 (`image-rendering`) is fixed.

## Setup
Fresh dist, `?demo=1`, Normal mode. Sizes: 3200x1800 at DPR 1.2, 1920x1080, and 700x900 (narrow). Dark and light each, so 6 runs. Views: Home, More menu (narrow), Projects list, Decide, demo-aud worker chat, Split on. Driver: `~/.vibesquad/scratch/VibeSquad/ux-desk-r4/drive.mjs` (not committed). Shots: `docs/shots/ux-desk-r4-d/`.
Tests run: `test/desk-block-d-icons.test.mjs` + `test/boring-mode.test.mjs`, 148/148 pass.
**Not covered live (not in demo data):** Timeline Copy, Park, Context compacted, file chip and sub-agent rows; the brainstorm feedback bar (thumb-up, warn); the "N gated" chip; "Back to split". Checked in the diff only.

## Status vs R3
| R3 finding | Now | Evidence |
|---|---|---|
| m1 icons scale with nearest-neighbour | **Fixed** | Computed `image-rendering` is `auto` on every visible `.utility-icon-img`, all 6 runs. `boring.css:3468`. |

## Checks
| Check | Result |
|---|---|
| Icons load, no broken images | Pass: every visible icon is 16x16 and loaded; 0 `/ui/` 4xx responses; 0 page errors in 6 runs |
| Dark/light swap | Pass: dark and light variants swap correctly in all views (`1920-light-agent.png`, `700-dark-more-open.png`) |
| Alignment | Pass: icon centre is within 1px of its parent centre everywhere (split +1, sub-agent +1 at 1920/700 only) |
| Station icons | They are `display:none` at 1920 and 3200 (labels show) and appear only under 52rem, as designed (`boring.css:1824,1918`). At 700 all 6 render with the More `⋯` icon, no clip, overlap or lost click. |
| Split toggle | Pass: 66x28 at 1920 and 3200, 20x28 icon-only at 700. Toggling on and off works and the pill stays aligned. |
| New project, Needs you | Pass: Home "New project" shows icon plus label; "Needs you" head shows its icon. |
| Legacy Timeline glyphs outside Normal | Pass by code: each swap is `boring ? <UtilityIcon/> : "📋"/"✂"/"📄"/"📥"/"◈"` (`Timeline.tsx:983,1094,1124,1127,1136,1162,1222`), where `boring` reads `data-vibe="boring"` (`Timeline.tsx:834`). Not exercised live. |
| Click/overlap regressions | None seen. Icons use `pointer-events:none`; button boxes are unchanged. |
| New gates, waits, refusals | None |

## Findings
### Minor
- **m1. `📋` still shows in Normal mode on the Plan / Tasks header.** `Timeline.tsx:1564` keeps the emoji (`<span className="emoji-glyph">📋 </span>`), beside Copy, which now uses the clipboard icon. Mixed icon language. The `plan` icon (Block C) already exists. Fix: swap to `<UtilityIcon kind="plan"/>` when boring. Effort: XS. Job hurt: none, polish.
- **m2. Wired station icons are invisible at the owner's widths.** At 3200 and 1920 the Home/Decide/Try/Conference/Search/Projects icons are hidden by design and never seen, so the work shows only on narrow windows. If the intent is to show them next to labels on desktop, that's a spec change. See Owner decisions.

### Not attributed to this branch
In `1920-dark-split-on.png`, the left pane's Plan / Tasks list overlaps its header ("Show user 2 options" text sits under "Plan / Tasks (0/3)"). Not an icon change; may be older. Not verified on master.

## Owner decisions
- Show station icons beside the labels on desktop widths? Recommendation: no. Keep labels only on desktop and icons when narrow (current).

## Routing
m1 to @desk as an optional inbox card.
