# PLAN · @art U7 · PC-98 mascots, weird chrome layer, 1-tap plain toggle (idea-2689)

Lane: @art (art-direction) · Lead: ★ Art2 rn-b01ed5db9688 · Buddy rn-c91c11b89f97
Source: docs/research/one-coordinator/ui/carbon-final-slate-1217.md "Art" + build list U7 (W4, dep U3).
Mounts on @desk U3 frame (docs/PLAN_DESK_SHELL_V2.md, prop-92cbea7a).
**Start gate:** CLEARED 12-22: shell-v2 + data-weird-slot slots are on origin/master (src/BoringShellV2.tsx, shellV2Workspace.tsx). K0-K3 may start; K3 branches off origin/master.

## Owner words (Carbon final, owner relayed 12-17)
- "Art CHANGE: keep >=4.5:1, dark/light, solid muted fills, one 40px PC-98 lead mascot + "+N"; add a late-90s weird chrome layer with a 1-tap plain toggle."
- "Read layer (sacred): chat, diffs, proposal terms, $/tokens, IDs, buttons. Solid surfaces, >=4.5:1 (>=7:1 IDs/caps)"
- "Weird layer (5 zones): mascot badges (24px art 2x integer-scaled, state overlays: melting hourglass blocked, CRT static stuck, third eye reviewing, Zs idle); window/track chrome (1px bevels, dithered titlebars [NEEDS_YOU.SYS], pixel barber-pole on active slots, static under reduced motion); stamps + odometers (PROMISED, HELD, CROSS-CHECKED); liminal empty-state vignettes; RPG stat bars in Cast drawer."
- "1-tap plain mode strips the weird layer without moving any control."
- Gates: "sanitized art" listed as too cautious.

## Decided (Buddy leans, flag to owner if wrong)
- Size clash resolved: slate says both "40px lead mascot" and "24px art 2x". Lean: **20px native, 2x = 40px** (integer scale, matches the 40px slot). Mascot sheet also exports 1x for phone.
- Mascot set = the 6 Cast roles (Coordinator/Riff, Implementer, UI Designer, Art/Spatial, Reviewer, Side Chores), faces derived from canon B13e busts (public/ui/busts/) so the cast reads as the same people. Card shows the unit's lead role mascot + "+N" crew count text (text is read layer).
- State overlays are separate 20px sprites layered over any mascot (4: hourglass-melt, crt-static, third-eye, zzz), not per-role variants (6x4 -> 6+4 sprites).
- Weird layer is pure decoration: aria-hidden, pointer-events none, absolutely positioned in reserved boxes, never carries text the read layer lacks. Plain mode = `html[data-plain="1"]` hides it; layout boxes keep size, so no control moves.
- Not Psycho mode: this is a Normal-mode opt-out layer; no Psycho code reused or revived (SPEC: Psycho retired).
- Surrealism flavour a (SPEC) satisfied by third eye / melting hourglass; calm, ≤1 animated element per zone, static under reduced motion.
- Checked primitives: P0 palettes art/palette/pc98-{dark,light}.gpl; busts.json/bug-icon.json chip contract (16/32px, dark/light, JSON index); `html[data-vibe][data-theme]` attrs (src/boring.css:6); `vs art gallery` (≤3 sprites/batch); generated root + manifest (D4c). No existing plain-mode attr or mascot badge component.
- Art-only merge gate (no verdict for art-only branches): K1/K2 art lands via K3's code unit (Review + UX + suite), same as MM1/GB1.

## U3 slots (from @desk, docs/PLAN_DESK_SHELL_V2.md "U3 weird-layer slots")
| Slot | Box | Art fit |
|---|---|---|
| mascot | 40x40 + 24px "+N" box | 20px native @2x; "+N" is read-layer text, not art |
| chrome | full width x 6px strip + 1px bevel ::before | 3px-tall dither tile @2x, repeat-x; barber-pole = same strip on active cards. Titlebar label ([NEEDS_YOU.SYS]) is read-layer text outside the slot |
| stamp | 72x20 abs | 1x native 72x20 with a 3x5 pixel font (CROSS-CHECKED 13 chars = 65px fits); 2x would only give 36x10 |
| vignette | 160x120 empty states | 80x60 native @2x |
| statbar | row x 8px, Cast drawer (@mod U5 mounts) | 4px tile @2x, repeat-x |
- Odometers: no slot, and numbers are read layer, so **no odometer digit art**; dropped from K2 (Buddy lean). Revisit only if owner asks.
- U3 owns `data-plain` (persisted `vs.plain`) + the hide rule; K3 owns the toggle UI and slot contents only. Plan's earlier `html[data-plain="1"]` line refers to U3's attribute.

## Blocks
| Block | Touches | Clashes with | Type |
|---|---|---|---|
| K0 Spec sheet: sizes, palette slots per zone, contrast pairs, state list | art/ui/shell-v2/SPEC.md | none | Root cause |
| K1 Mascots: 6 role + 4 overlay sprites, 20px, dark+light, 1x/2x, mascots.json | art/ui/shell-v2/mascots/**, public/ui/shell-v2/mascot-*.png, mascots.json | none (new dir) | Root cause |
| K2 Chrome kit: bevel/dither titlebar tiles, barber-pole (static+anim frames), 3 stamps (1x, 72x20), stat-bar tiles, 2 liminal vignettes, chrome.json | art/ui/shell-v2/chrome/**, public/ui/shell-v2/chrome-*.png | none (new dir) | Root cause |
| K3 Wiring + plain toggle: mascot badge component, weird-layer CSS on the 5 zones, toggle UI for U3 data-plain (1 tap), reduced-motion static | U3's shell-v2 files (TBD at U3 merge), src/boring.css (new section), new src/shellV2Weird.ts(x) | @desk U3/U4/U5/U6 (same shell files): rebase after U3, coordinate U5 drawer stat bars with @mod | Root cause |

## Order + done-checks
1. K0 → Director reads it, PASS.
2. K1 (Painter+Director duet, Aseprite over ssh on mediapp, batches ≤3: 4 batches) → Director PASS each; silhouettes distinct at 20/40px; every pixel in P0 palette; renders in ~/.vibesquad/generated/VibeSquad/art-direction/u7-*/ with manifest.
3. K2 (same duet) → Director PASS; tiles seamless at 1x/2x.
4. K3 after U3 merged (branch off origin/master incl. U3) → Implement; tests: plain toggle moves no control (bounding-box equality test across ≥10 controls), contrast test read layer ≥4.5:1 and IDs/caps ≥7:1 dark+light with weird layer ON, reduced-motion static; Code Review cross-family PASS; UX Review PASS 0/0 at 1440×900, 1280×720, <768px, dark+light, weird ON and plain; public-release test green; full suite; push ask to Hub.

## Open
- Owner: Apply prop-92cbea7a (start gate).
- Owner (optional): OK the 40px = 20px@2x lean and 6-role mascot set.
- U5 stat bars: K2 ships tiles; @mod's U5 drawer mounts them (send tiles path to @mod Buddy rn-995bfa47b5ba at K2 PASS).

## Out of scope
- Shell-v2 frame/layout (U3 @desk), casting logic (U5 @mod), phone tabs (U6).
- Any change to read-layer colours/fonts beyond the contrast tests.
- Redrawing canon busts.
