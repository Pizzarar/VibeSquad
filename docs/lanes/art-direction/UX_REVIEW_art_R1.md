# UX review: @art U7 K3 (shell-v2 weird layer + Plain toggle)

Branch `art-u7-k3`, tip `db9fddfbc`. Worktree build (`scripts/ui-overlap/env.mjs` serveDist, `?demo`, `vs.shell=v2`, `app.vibe=boring`).
Screenshots: `docs/shots/ux-art-r1/`. Plan: `docs/PLAN_ART_U7_WEIRD_LAYER.md` (read after first pass, per UX reviewer method).

## Status

| Area | Previous round | This round |
|---|---|---|
| (none, first art-lane round) | n/a | see findings |

## Coverage

| Size | Dark/light | Weird ON | Plain | Surfaces |
|---|---|---|---|---|
| 1440x900 | both | yes | yes | Home, Cockpit (project open, Navigate menu open), Decide (Chat empty state) |
| 1280x720 | both (dark + light for Home/Cockpit; dark for Decide) | yes | yes | Home, Cockpit, Decide |
| 700x900 (<768) | both (light for Decide) | yes | yes | Home, Decide |

Not covered: 3200x1800 / 120% (not in the K3 gate list); needs-you "All clear" vignette (demo always has 19 items, so that state is unreachable without mock data); mascot, chrome, stamp, statbar (not mounted in TSX, see S-1).

## Invariants checked

- Plain toggle moves no control: bounding-box comparison of every visible button/link/input, weird vs plain, at all three sizes. Identical (109 / 108 / 87 controls, same coordinates).
- Plain toggle is last control in the non-cockpit header (x=1380 at 1440, 1220 at 1280, wraps to row 2 at 700; still last).
- Cockpit: toggle is first item in the Navigate menu (`details.shell-v2-cockpit-menu > div > *`).
- Plain hides the vignette without moving content: in Decide, the vignette box stays 160x120 at the same x/y; background is `none`; the "Open a lane to chat." text stays at the same position.
- No console `pageerror` in any capture.
- Layout does not scroll at any size (`scrollWidth/Height` equal the viewport).
- `[data-weird-slot]` census: 0 on Home, Cockpit, and Decide except the one vignette in the Decide chat.

## Findings

### Major

**M-1. The Plain toggle has no visible on/off state.** (`plain` toggle, header and Navigate menu)
- Job hurt: Intervene / plain-mode control. The owner cannot tell whether plain mode is active from the control.
- Evidence: `docs/shots/ux-art-r1/toggle-1440x900-dark-plain.png` and `toggle-1440x900-dark-weird.png` are byte-identical. Computed styles (1280x720 dark, 700x900 light) are identical in both modes: background, color, border. Only `aria-pressed` and `title` differ. `grep aria-pressed` finds no rule for `.shell-v2-plain-toggle`.
- Fix: add a pressed style (`.shell-v2-plain-toggle[aria-pressed="true"]`: filled `--w-violet` or accent underline, plus a visible word change such as "Plain on"). Keep contrast at or above 4.5:1 in both themes.
- Files: `src/shellV2Weird.css` or `src/boringShellV2.css` (rule), `src/ShellV2Weird.tsx:29-32` (label, optional).
- Effort: S.

**M-2. The weird layer is not visible on the surfaces the gate names, so "weird ON" cannot be evidenced.** (scope gap, not a defect in the mounted code)
- Job hurt: the K3 gate ("weird ON at 1440x900, 1280x720, <768px, dark+light") has only one visible weird element to judge: the door vignette in the Decide chat.
- Evidence: census of `[data-weird-slot]` is 0 on Home, Cockpit, and Decide. The only visible art is `vignette` in the Decide Chat empty state at 1280 and 1440 (`docs/shots/ux-art-r1/decide-1440x900-dark-weird.png`). At 700px the Decide view has no Chat panel, so no vignette (`decide-700x900-light-weird.png`).
- Cause: mascot, chrome, stamp, statbar slots are not mounted in TSX (`src/ShellV2Weird.tsx` exports `MascotBadge` only; `WEIRD_SLOTS` in `src/shellV2Logic.ts:17`). The CSS for them is shipped but has no DOM target.
- Owner decision (see below). Recommendation: mount the mascot badge and chrome strip in K3 or a K3b unit, then re-run this review. Until then, the K3 "weird ON" gate is vacuous except for the vignette.
- Effort: M (wiring), depends on the decision.

### Minor

**m-1. Plain is two clicks away in cockpit.** The toggle is the first item of the Navigate menu, which is closed by default (`BoringShellV2.tsx` cockpit `details`). It is labelled and reachable, but not discoverable from the cockpit at a glance. Fix option: keep it in the header as well (cockpit header has no room, so a one-line hint in the Navigate summary is cheaper). Effort: S. Owner call if the header slot should stay.

**m-2. The needs-you "All clear" vignette (mall) is unverified.** The demo always has 19 items, so `BoringInbox` never reaches the empty branch. The door vignette in Chat is calm and legible: 160x120, centred, no text overlap. Judged from the Chat instance only. Effort to verify: S (mock an empty needs-you feed).

**m-3. Reduced motion is not evidenced.** The only animated weird CSS (`shell-v2-pole`) sits on `[data-active]` chrome, which is not mounted (M-2). The reduced-motion rule is present (`src/shellV2Weird.css`, `@media (prefers-reduced-motion: reduce)`); no animation exists to measure. Re-check after M-2.

**m-4. Readability is not harmed.** Computed text/background pairs for the toggle: dark rgb(243,241,247) on rgb(29,29,38), light rgb(29,26,36) on rgb(240,238,234). Both are well above 4.5:1. Not measured on the vignette because it has no text over it.

**m-5. Not caused by K3, observed while reviewing (check on master before filing).**
- Home demo shows "Could not load playable results or project status. Retry" at all sizes (`docs/shots/ux-art-r1/1440x900-dark-weird.png`).
- Cockpit Navigate menu: the "Hold | Card | Lane cards" row sits left of the panel edge (x≈1167 at 1440, `cockpit-1440x900-dark-weird.png`). This is the `HoldControls placement="menu"` row.

## Owner decisions

1. **Mount the mascot badge and chrome strip now, or ship K3 with vignette-only weird?** Recommendation: mount in a K3b unit. The gate says "weird ON" and the owner can't see it otherwise. Reversible (CSS and slot wiring only).

## Verdict

**FAIL** (critical 0, major 2, minor 5 incl. 1 not-K3). M-1 is a one-rule fix; re-run after it. M-2 needs the owner decision above.

Gate check: K3 adds no gate, refusal, allowlist, wait, or date hold. Nothing to name against the hard gates.
