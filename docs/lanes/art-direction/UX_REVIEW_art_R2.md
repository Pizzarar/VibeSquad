# UX review: @art U7 K3 re-review (shell-v2 Plain toggle + weird layer)

Branch `art-u7-k3`, tip `527a068fa`. Worktree build (`scripts/ui-overlap/env.mjs` `serveDist`, `?demo`, `localStorage vs.shell=v2`, `app.vibe=boring`). Playwright via `resolvePlaywright({ npx: true })` and `withBrowserSession`.
Screenshots: `docs/shots/ux-art-r2/` (`<surface>-<w>x<h>-<theme>-<weird|plain>.png`, `toggle-*.png` element crops, `toggle-sheet.png` side-by-side).
Previous round: `docs/UX_REVIEW_art_R1.md` (at `db9fddfbc`). Plan not read; this is the job-list pass plus the R1 checklist.

## Status vs previous round

| Area | R1 (db9fddfbc) | R2 (527a068fa) |
|---|---|---|
| M-1 Plain toggle has no on/off state | Major | **Resolved.** Pressed fill differs in all 12 header/menu crops (dark: pale pink fill; light: plum fill). `aria-pressed` flips, `title` changes. |
| M-2 weird layer not mounted (mascot/chrome/stamp/statbar) | Major, scope gap | Unchanged. Accepted out of scope per brief (idea-3487). Only the Decide-chat vignette is judged. |
| m-1 Plain is two clicks away in cockpit | Minor | Unchanged. Navigate → Plain. Now last item in the menu. |
| m-2 "All clear" needs-you vignette unverified | Minor | Unchanged. Demo always has 4+ items; empty branch not reached. |
| m-3 reduced motion not evidenced | Minor | Unchanged. No mounted animated element. |
| m-4 toggle readability | Minor | Measured this round: 13.0–15.3:1 in both states, both themes (WCAG ≥4.5 met). |
| m-5 pre-existing error copy on Home ("Could not load…") | Minor, not K3 | Still present on Home and Decide, see m-3 below. |
| Plain moves no control | pass | **Pass.** Control positions identical weird vs plain in all 24 surface×size×theme combos (labels and coordinates, live timers stripped). |
| No page scroll | pass | **Pass.** `scrollWidth/Height` = viewport at every size, both states, all surfaces. |

## Coverage

| Size | Dark / light | Weird ON | Plain | Surfaces run |
|---|---|---|---|---|
| 1440x900 | both | yes | yes | Home, Cockpit (Navigate menu open), Decide |
| 1280x720 | both | yes | yes | Home, Cockpit (Navigate menu open), Decide |
| 700x900 | both | yes | yes | Home, Decide. **Cockpit not reached** (see gap) |

Toggle clicked on every surface and back: flips state, no control moves, no `pageerror` in any run (0 console page errors across 36 runs).

Not run: 3200x1800 / 120% (not in the K3 gate list); standard sequences beyond the K3 gate (open A then B, Ctrl+J, deep-link `?agent=`, 10+ alerts); the mounted-invariant audit (exactly one selected row, agent listed ≤2×) was not re-audited this round.

Gap: at 700px the Promise-track row and Projects-list buttons did not open the cockpit in my drive (the view stayed on Home). The header toggle at 700 is last in its row (index 7 of 8) on Home, Cockpit and Decide. The Navigate-menu placement at 700 is therefore unverified.

## Checks

- **Toggle visibly differs (M-1).** `toggle-sheet.png`: every weird/plain pair differs. Computed: dark weird `rgb(29,29,38)` bg / `rgb(243,241,247)` text; dark plain `rgb(245,230,239)` / `rgb(26,16,32)`; light weird `rgb(240,238,234)` / `rgb(29,26,36)`; light plain `rgb(58,42,74)` / `rgb(255,255,255)`.
- **Still last in cockpit Navigate menu.** `details.shell-v2-cockpit-menu` children: toggle at index 4 of 5 at 1440 and 1280, both themes. `cockpit-1440x900-dark-weird.png`: Plain is the bottom row after Back to Classic.
- **No nav control shifts with plain.** Weird vs plain positions identical on Home, Cockpit and Decide at all sizes. Click-toggle produces the same control layout before and after.
- **Weird layer census.** `[data-weird-slot]` visible: 0 on Home and Cockpit; 1 (vignette, Decide chat) at 1440 and 1280 when weird is ON; 0 when plain; 0 at 700 (no chat panel). Plain hides it, box keeps size.
- **Invariant spot-check (Decide 1440 light).** The "4" count agrees in the top nav "Decide · 4", the rail "Decide 4", the toolbar "Decide 4", the Needs-you header "4", the Needs-you list (4 rows, "+2 more" in the right panel) and the rail badge. Live drift not checked.

## Findings

No critical or major findings open for the mounted UI.

### Minor

**m-1. Plain is still two clicks away in the cockpit (carried from R1 m-1).** Navigate → Plain. Plain is reachable and labelled, but only after opening a closed menu. Job: 5 Intervene. Fix: keep the header slot on wide cockpit or hint "Plain" in the Navigate summary. Files: `src/BoringShellV2.tsx` (cockpit `details`). Effort: S. Owner call if the header slot must stay.

**m-2. Pressed colours are hard-coded hex, not tokens.** `src/shellV2Weird.css:81-82` uses `#f5e6ef` / `#1a1020` and `#3a2a4a` / `#ffffff`. They meet contrast now (13.0–15.3:1) but will not follow future token changes. Fix: map to `--w-*` or `--text-*` tokens with the same values. Files: `src/shellV2Weird.css:81-82`. Effort: S.

**m-3. Error copy shows in the demo on Home and Decide (carried from R1 m-5, not K3).** Home: "Could not load playable results or project status. Retry". Decide: "Could not load preview hits. Retry" (Bugs hits) and "Could not read proposals for VibeSquad: the reply had no proposal list" (Decisions). These are existing data-path errors in `?demo`; they are not caused by the Plain toggle or the weird layer. Job: 3 Respond when something needs me. Verify on master before filing. Effort: unknown until traced; I did not read code for this.

**m-4. Navigate menu "Hold | Card | Lane cards" row is not styled as a menu item (carried from R1 m-5b).** At 1440 the row sits flush at the panel's left edge with no item box, while the neighbouring rows (Project overview, Revert One Chat, Back to Classic, Plain) have boxes. Job: 5 Intervene. Files: `HoldControls placement="menu"` in the cockpit menu. Effort: S. Observed, not traced to file:line this round.

**m-5. Chat header name wraps to three lines at 1440 ("VibeSquad / Lead · / VibeSquad").** `decide-1440x900-light-weird.png`, top of the Chat panel. Cosmetic; the agent name is hard to read as one identity. Effort: S. Observed, not traced.

**m-6. (Nit) Pressed Plain fill in dark is a pink, the same hue as the EXPOSED banner.** Reads as an alert at a glance. Judgement only; the owner may prefer it. Effort: S if changed.

## Owner decisions

None new. M-2 (mount mascot/chrome/stamp/statbar) stays with @desk idea-3487 as already ticketed.

## Verdict

**PASS** for K3 scope: critical 0, major 0 open on mounted UI. R1 M-1 is fixed. Plain moves no control and does not scroll the page at 1440, 1280 or 700 in either theme. Minor items m-1 to m-6 go to @art as inbox cards; m-3 is pre-existing and belongs to the owning lane for data errors.

Gate check: K3 adds no gate, refusal, allowlist, wait or date hold. Plain is a display toggle that writes one localStorage key. It guards none of the hard gates (secrets, master push, deletes, money, Tier A security review independence).
