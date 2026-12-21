# UX review @desk R3: Block C utility icons re-review (V2-4)

Date: 2026-12-21 · Commit `7d80eb47` on `desk-v2-block-c-icons` (base `0fb1596b`) · Previous: R2 (`docs/UX_REVIEW_desk_R2.md`, FAIL 0/1/2).

**Verdict: PASS 0/0/1** (critical/major/minor). R2 M1 and m1 are fixed. R2 m2 is only half fixed (see m1 below).

## Setup
Built dist from this worktree (stamp newer than `src/BoringContextPanel.tsx`), `?demo=1`, Normal mode, demo-aud worker chat with the Context panel open. 3200x1800 at DPR 1.2 and 1920x1080, dark and light. 0 page errors in all four runs. Driver: `~/.vibesquad/scratch/VibeSquad/ux-desk-r3/drive.mjs` (not committed). Shots: `docs/shots/ux-desk-r3/`.
**Not covered:** the two Copy rows did not render in the demo `⋯` menu (verified in the diff only, `BoringAgentHeader.tsx:341-346`); Ask-second-model and Park icons (not in demo).

## Status vs R2
| R2 finding | Now | Evidence |
|---|---|---|
| M1 tab icons push `▶` out of panel | **Fixed** | Tab strip scrollWidth 459 = clientWidth 459 in all four runs. Collapse right edge 1912 of 1920 and 3192 of 3200 (was 1926, cut). `BoringContextPanel.tsx:253-255` renders plain `{t}`. `shots/1920-dark-full.png` shows `▶` whole. |
| m1 uneven rows/tabs | **Fixed** | Menu rows Mark read, Flag, Search transcript, Reload, Close chat all start at the same x (1631 at 1920, 2911 at 3200). Tabs have no icons. `BoringAgentHeader.tsx:276,342,345`. `shots/1920-light-menu.png`. |
| m2 `image-rendering: pixelated` on icons | **Not effective** (minor) | Rule removed from `boring.css:3463-3469`, but computed value is still `pixelated`. |

## Checks
| Check | Result |
|---|---|
| 6 icons render, loaded, centred | Pass: dy 0 for composer and Interrupt icons; the Search chats icon is hidden at these widths (existing `display:none`, `boring.css:1631`) |
| Dark and light swap | Pass |
| `.boring-agent-menu > button` flex rule removed | Pass, rows look like the rest of the menu |
| Tab strip and collapse button | Pass |
| New gates, waits, refusals | None added |

## Findings
### Minor
- **m1. Icons still scale with nearest-neighbour.** `src/styles.css:143-146` sets `img, svg { image-rendering: pixelated; }` globally, and it is inherited or applied to `.utility-icon-img` (computed `pixelated`). Removing the class rule changed nothing. At the owner's DPR 1.2 the 2x PNG gets uneven stroke widths; readable, not blocking. Fix: add `image-rendering: auto` to `html[data-vibe="boring"] .utility-icon-img` (`boring.css:3463`). Effort: XS. Job hurt: none, polish.

## Owner decisions
None.

## Routing
m1 to @desk as an optional inbox card.
