# PLAN V1.3 · Forge pre-flight of the owner done-check

Lane `@pto`. Buddy plan, 11-27, Crunch mode (auto).

## Owner words (verbatim)
- "Pick your lean and go" (Crunch ON: act end-to-end until the lane has a tryable build).

## Why
All build work is on origin and live (09207671 contains f12d93f0 idea-878 and 524e68a0 v1.2b P1; checked with
`git merge-base --is-ancestor`). The only Open item is the owner done-check. Agents can prove most of it on the forge
first, so the owner's run is a short smoke test instead of a debugging session.

## Decided
- Primitives checked: `vs task list --lane playtest-overlay` (6/6 done), lane inbox (0), godot/ sample project +
  export_presets.cfg + godot/tests, `godot-4.7.2` on the forge PATH. No new command, rule or feature: verification only.
- Runs against the **live forge server** over loopback https with the VS CA pinned (same path as the dock, just not the
  mesh). Any device it pairs is revoked at the end (evidence: device list before/after).
- The bridge leg (tree/screenshot/cheat via godot-mcp-runtime) needs the game running with a display; try it headless on
  the forge (`--headless` sample game + bridge attach). If headless can't do it, report SKIP with the reason, not PASS.
- Docs-only/verify unit: no merge unless a defect is found. A defect found = a fix block (Root cause) on its own branch,
  normal review + `vs verdict` gate.

## Blocks
| Block | Touches | Clashes with |
|---|---|---|
| V1 release export check (Root cause, verify) | godot/ sample project, export to /tmp only | none |
| V2 headless pair + report + reply round trip vs live (Root cause, verify) | live server devices.json (pair then revoke), bug lane inbox (one card, archived after), /tmp | @bug (one test card in their intake; label it `[pto preflight]` and archive) |
| V3 bridge tree/screenshot/cheat headless (Root cause, verify) | godot/ sample + vs_playtest_adapter, /tmp | none |

Order: V1 ‖ V2 ‖ V3.

## Done-check
- V1: Release-preset export of godot/ sample; list pck contents; 0 paths containing `vs_playtest` (incl. adapter dir).
- V2: headless run of the addon's transport with a minted **Playtest** code: pair OK, `/auth/status` role =
  owner-playtest, report → card id, card reply visible in GET /tester/thread within 5 s, then device revoked and card
  archived. Raw output pasted.
- V3: tree + screenshot path + one cheat result, or SKIP with the exact blocker.
- Report: per block PASS / FAIL / SKIP with evidence. Then Buddy hands the owner the shortened check (only legs not
  proven here).

## Lead
Pla2 rn-e6e0ce27f5dd. Claude is low: one worker for all three if that's cheaper.

## Out of scope
Tester mode, step verb, per-Squad scoping, idea-1143 play-test link (parked by owner 11-26).
