# Storybook V3 done-check (owner PC) — TEMPLATE, not yet run

Source: PR22 done-check 1-9 (`docs/lanes/storybook/PLAN_V1.md` lines 242-252). Run on the owner's PC with `godot/sample`.
Fill each row with PASS/FAIL and paste raw output. Do not mark PASS from screenshots alone for rows 2, 5, 9.

Build under test: `vs --version` / build stamp: ______  Date (ET): ______  Tip sha: ______

| # | Check | Command / action | Expected | Result | Raw output / evidence |
|---|-------|------------------|----------|--------|-----------------------|
| 1 | init + `.gdignore` | In a scratch copy: `vs story init --starter rpg`; then do a Godot release export | `studio/` created with `.gdignore`; export contains zero `studio/` files | | |
| 2 | lint planted violations | `vs story lint` in `godot/sample` (`--json` too) | Exactly the planted findings (12 NAR findings on the fixture/sample, none missing, none extra); exit non-zero | | |
| 3 | Quest web + drill | Storybook tab, Studio squad: open quest web, open a dialogue tree, click a node; click a finding badge | Correct card; badge deep-links to its node | | |
| 4 | Live edit | Edit a fixture file on disk | Graph and findings update within 3 s, no reload | | |
| 5 | Path simulator | Simulator: pick start, walk to a quest outcome; try the locked choice; `vs story path --to quest.light_beacon#lit` | Locked choice names `beacon.has_oil`; CLI path equals the UI path | | |
| 6 | Send to lane | "Send to lane" on a finding; agent fixes the file | Inbox card with working deep link; finding disappears; `vs story lint` passes | | |
| 7 | Worker uses `vs story new` | Ask a worker in a Storybook Squad: "add a side quest for Bob" | Uses `vs story new`; result lints clean | | |
| 8 | Phone | Android or PWA at <=600px (and a 390px browser shot) | Outline, card and findings load; no graph, no simulator | | |
| 9 | Suites | `npm test -- --queue` (foreground); public-release hygiene tests | Server, CLI, UI suites pass; hygiene passes with new fixtures | | |

## EFI desk unchanged

Run `vs storybook check efi` and compare with `docs/lanes/storybook/BASELINE_V3.txt` (baseline: `total=436`, counts #3=19 #5=2 #7=4 #8=120 #11=5 #14=6 #15=232 #16=14 #17=27 #18=2 #19=5; only `sha=` may move).

| Item | Baseline | Now | Same? |
|------|----------|-----|-------|
| total | 436 | | |
| per-check counts | see above | | |

## Phone evidence (390px)

Attach: outline, card, findings shots (owner device or `~/.vibesquad/scratch/VibeSquad/sto10-b9/`). Result: ______

## B10 — Godot StoryDB loader (`godot/addons/vs_story`)

The `.gd` files were never parsed (no Godot binary on the build machines). On the owner's Godot 4.x:

1. Open a project with the addon, enable the `vs_story` plugin: no parse errors; `StoryDB` autoload registered.
2. Load a compiled `story.json` (`vs story build`): `StoryDB.get_quest`, `get_dialogue_node("dlg.x#node")`, `get_flag`, `entities_of_type` return data; a malformed table returns false and sets `last_error`.

`godot/sample` is NOT wired: its `studio/` holds planted lint errors (so `vs story build` refuses it) and the CLI assumes `studio/` at the git root. **Owner decision 2026-12-19: sample wiring is CUT.** Record B10 as addon-only: parse and load `godot/addons/vs_story` on your Godot (steps 1-2 above) against any hand-built or `vs story build` `story.json`. A clean root `studio/` project is a small follow-up, not part of V3 sign-off.

B10 result / decision: ______

## Sign-off

All rows PASS (B10 PASS or explicitly cut), EFI unchanged, phone evidence attached: ______ (owner / ET time)
