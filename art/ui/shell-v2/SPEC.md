# U7 · shell-v2 weird layer · art spec sheet (K0)

Plan: docs/PLAN_ART_U7_WEIRD_LAYER.md (idea-2689). Work from this sheet for K1 (mascots) and K2 (chrome kit).
Slots come from @desk U3 (docs/PLAN_DESK_SHELL_V2.md "U3 weird-layer slots"). All art is **indexed to P0**:
`art/palette/pc98-dark.gpl` / `pc98-light.gpl` (slot map `art/palette/slots.md`). Same slot index in both modes,
so each sprite is painted once in dark, then re-exported with the light `.gpl` loaded (no repaint). No colour outside the 16 slots.

## 1. Rules (apply to every zone)
- **Weird layer = decoration only.** `aria-hidden`, `pointer-events:none`, absolutely positioned in reserved boxes. Never carries text the read layer lacks, never sits under text (chat, diffs, proposal terms, $/tokens, IDs, buttons).
- Read layer stays solid: text >= 4.5:1, IDs/caps >= 7:1 (slots.md: TEXT/BG 16.99 dark, 14.78 light; MUTED/PANEL 7.49 / 5.82). Art needs no contrast of its own but must not drop a neighbouring text pair: tiles stay in LINE/PANEL_HI/PANEL range (below), and are never placed behind a label.
- Surreal touch (SPEC flavour a): one oddity per sprite (eye, melt, extra limb); calm, **<= 1 animated element per zone**, all animation **static under `prefers-reduced-motion`** (frame 0 = the static frame). Max 4 frames, <= 4 fps.
- Exports: PNG RGBA, transparent outside the art, `image-rendering: pixelated`, integer scale only. `@2x` = nearest-neighbour 2x of the 1x file.
- Out of scope: odometer digit art (numbers are read layer); Psycho mode; redrawing canon busts.

## 2. Zone table
| Zone | Slot box (U3) | Native size | Shipped files (public/ui/shell-v2/) | Palette slots (dark / light same index) | Anim |
|---|---|---|---|---|---|
| mascot | 40x40 + 24px "+N" box | 20x20 | `mascot-<role>-{dark,light}.png` (20x20), `...@2x.png` (40x40) | INK 15 outline; role colours per sec 4; SKIN 14; MARBLE 04; highlights from PINK 09/TEAL 07/VIOLET 08/AMBER 11 | none (static) |
| mascot overlay | same 40x40, layered | 20x20 | `mascot-overlay-<state>-{dark,light}[@2x].png` | INK 15, AMBER 11, MARBLE 04, MINT 12, LINE 03 | CRT static 2 frames only (sec 5) |
| titlebar chrome | full width x 6px strip | tile 4x3 | `chrome-titlebar-{dark,light}.png` (4x3), `@2x` (8x6); repeat-x | rows: PANEL_HI 02 / LINE 03 dither (checker) on VIOLET 08 for needs-you title strips; PANEL 01 for neutral | none |
| bevel | 1px, `::before` | 1x1 hi + 1x1 lo | `chrome-bevel-{dark,light}.png` (2x1: hi,lo), `@2x` | hi MARBLE 04 (light: PANEL_HI 02 is not enough, use MARBLE), lo INK 15 (dark) / LINE 03 (light) | none |
| barber-pole | same 6px strip, active slots | tile 8x3 | `chrome-pole-{dark,light}.png` static (8x3, = frame 0), `chrome-pole-anim-{dark,light}.png` strip 32x3 (4 frames side by side), `@2x` both | diagonal stripes TEAL 07 / PANEL 01 (active) ; PINK 09 / PANEL 01 only on needs-you | 4 frames, 1 px shift/frame, 3 fps, CSS steps(4); static = frame 0 |
| stamp | 72x20 abs | **72x20 native, 1x only** (no @2x) | `stamp-promised-{dark,light}.png`, `stamp-held-...`, `stamp-cross-checked-...` | 1px INK/TEXT-ish border via LINE 03 + PINK 09 (HELD) / MINT 12 (PROMISED) / AMBER 11 (CROSS-CHECKED), fill transparent, 3x5 pixel font in the same accent; 1px skew-free, no rotation | none |
| vignette | 160x120 empty states | 80x60 | `vignette-<name>-{dark,light}.png` (80x60), `@2x` (160x120) | sky ramp 13>08>09>10>11 (Bayer 4x4), floor PANEL 01/02, INK 15 silhouettes; calm, centre-weighted | optional: 1 element, 2 frames, 1 fps |
| statbar | row x 8px (Cast drawer, @mod U5) | tile 4x4 | `statbar-{track,fill}-{dark,light}.png` (4x4 each), `@2x` (8x8), repeat-x | track PANEL_HI 02 + LINE 03 top row; fill TEAL 07 (+ MARBLE 04 highlight row); optional `statbar-fill-warm-*` PINK 09 | none |

Stamp 3x5 font: caps only, 1px gap, glyphs P R O M I S E D H L C K A (+ `-`). Widths: PROMISED 8 glyphs, HELD 4, CROSS-CHECKED 13 (13*3 + 12 gaps = 51px + 2 border/pad each side = fits 72 with room; centre it, 20px high = 5px glyph centred, 1px border). Ship the font as `art/ui/shell-v2/chrome/font-3x5.png` source.

## 3. Index shapes (hand-built like public/ui/station-icons*/keys.json and busts.json; version 1)
`public/ui/shell-v2/mascots.json`
```
{ "version":1, "native":20, "scales":[1,2], "palettes":{"dark":"art/palette/pc98-dark.gpl","light":"art/palette/pc98-light.gpl"},
  "roles":[{"id":"coordinator","label":"Coordinator","bust":"riffbot","dark":{"file":"mascot-coordinator-dark.png","file2x":"mascot-coordinator-dark@2x.png"},"light":{...}}],
  "overlays":[{"id":"blocked","motif":"hourglass-melt","frames":1,"dark":{...},"light":{...}}] }
```
`public/ui/shell-v2/chrome.json`
```
{ "version":1,
  "titlebar":{"tile":[4,3],"dark":{"file":"chrome-titlebar-dark.png","file2x":"..."},"light":{...}},
  "bevel":{...}, "pole":{"tile":[8,3],"frames":4,"fps":3,"static":{dark,light},"anim":{dark,light}},
  "stamps":[{"id":"promised","size":[72,20],"dark":{"file":"stamp-promised-dark.png"},"light":{...}}],
  "vignettes":[{"id":"...","size":[80,60],"dark":{file,file2x},"light":{...}}],
  "statbar":{"tile":[4,4],"track":{dark,light},"fill":{dark,light}} }
```
Each `{dark,light}` leaf is `{ "file", "file2x"? }` (stamps: `file` only). Sources: `art/ui/shell-v2/{mascots,chrome}/*.aseprite` + `build.lua`; `manifest.mjs` writes both JSONs.

## 4. Mascot roles (6) and silhouette notes
Faces/costume derive from canon busts (`public/ui/busts/`, 64x64) reduced to 20x20 (head + shoulders, 1px INK outline). Each role must read apart at 20px AND 40px by outline alone (test: all-INK silhouette sheet).
| Role id | Bust source | Silhouette hook (what survives at 20px) |
|---|---|---|
| coordinator | riffbot | square TV head + two antenna dots; wide suit shoulders |
| implementer | worker | boxy robot head, flat beret brim sticking out to the right, wrench at lower right |
| ui-designer | buddy | round head ringed by headphone band + two ear-muff blobs; smooth rounded shoulders |
| art-spatial | lead | tall dark hair tuft, brick phone raised at right; pointed V lapels |
| reviewer | bugs | two eye stalks rising above the head (widest top), beetle dome body, side legs |
| side-chores | mech | **rework vs implementer** (busts are near-twins): no beret, flat-top head, bucket/broom in place of the wrench, wider squat body |
Surreal oddity per role (pick one): coordinator screen shows an eye; implementer 3rd tiny arm; ui-designer floating ear-muff; art-spatial melting phone; reviewer eyes on stalks (native); side-chores bucket with an eye. Keep to 1-2 px of detail.

## 5. State overlays (4, layered on any mascot, same 20x20 box, anchored top-right quadrant, never covering the face)
| State id | Motif | Look (<= 8x8 px of ink) | Frames |
|---|---|---|---|
| blocked | hourglass-melt | AMBER 11 hourglass, INK 15 frame, bottom bulb drooping/melting | 1 |
| stuck | crt-static | 8x8 MARBLE 04 + LINE 03 noise square, INK frame | 2 (noise swap, 1 fps); static = frame 0 |
| reviewing | third-eye | MARBLE eye with TEAL 07 iris on forehead, INK lid | 1 |
| idle | zzz | 3 stacked `z` (3/4/5px), MUTED 06 | 1 |
6 + 4 sprites, not 6x4 variants. Overlay must still leave the role silhouette readable (outline test with overlay on).

## 6. Batches (Painter, Aseprite on mediapp over ssh; <= 3 sprites per batch via `vs art gallery`)
Renders go to `~/.vibesquad/generated/VibeSquad/art-direction/u7-<kind>/r<N>/`, manifest append-only; canon to `art/ui/shell-v2/` + `public/ui/shell-v2/`. Unpromoted renders deleted on unit close (SPEC self-cleanup).
| Batch | Sprites (each dark+light, 1x+2x) | Director check |
|---|---|---|
| K1a | coordinator, implementer, ui-designer | silhouettes distinct; matches busts |
| K1b | art-spatial, reviewer, side-chores | side-chores != implementer |
| K1c | overlays blocked, stuck(2f), reviewing | readable over a mascot at 20/40 |
| K1d | overlay idle + mascots.json + manifest | all 10 in one contact sheet, both modes |
| K2a | titlebar tile, bevel pair, barber-pole (static + 4f strip) | seamless repeat-x at 1x/2x |
| K2b | stamps PROMISED, HELD, CROSS-CHECKED | legible at 1x, inside 72x20 |
| K2c | statbar track+fill tiles, vignette 1 | tile seamless; vignette calm |
| K2d | vignette 2 + chrome.json + manifest | contact sheet both modes |
Done for K1/K2: every pixel in the 16 P0 slots (script check), light = same indices as dark, indices JSON validates, Director PASS 4K@120% dark+light. Art-only branches merge via K3's code unit.
