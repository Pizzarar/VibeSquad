# PLAN V1.5 · Dev-PC pre-flight (Meshnet pair path + bridge)

Lane `@pto`. Buddy plan, 12-01, Crunch mode (auto).

## Owner words (verbatim)
- "Pick your lean and go" (Crunch ON, 12-01).

## Why
The build is tryable and every lane task is done (idea-1218 merged b5a64ce5). The only Open item is the owner's short
check on the dev PC: (1) F4 pair, (2) F3 card + reply, (3) bridge tree/screenshot/cheat. The forge proved the protocol
on loopback-mesh; nobody has run it **from the dev PC over Meshnet**, and nobody has run the **bridge** at all. Agents
can reach the dev PC (`ssh <dev PC alias>`; Godot shim on its PATH, checked 12-01). Pre-run both so
the owner's check is only the visual dock look.

## Decided
- Primitives checked: lane tasks (all done), lane inbox (0), `ssh <dev PC alias>` reachable with BatchMode, Godot `.cmd` shim
  on the dev PC PATH, README:57 bridge command (`godot-mcp-runtime@4.0.1` over SSH), PLAN_V1_3 V2 scripts (reuse them).
  No new command, rule or feature: verification only.
- D1 runs the addon **headless on the dev PC** against `https://<forge mesh host>:4180` (the real Meshnet path):
  Playtest code, pair, report, reply < 5 s, then revoke the device + archive the card. Same cleanup rules as V1.3.
- D2 runs the sample game **with a window** on the dev PC so the screenshot is real. Over plain SSH, Windows processes
  get no desktop, so launch it in the logged-in session (for example `schtasks /create /it … /run`), then attach the
  bridge per README:57 and do tree + screenshot + one cheat. Close the game and delete the scheduled task afterwards.
  If no one is logged in or the interactive launch is refused: SKIP with the exact error. Don't touch the owner's other
  windows, files or Godot projects; use a scratch copy of `godot/` under the dev PC's temp or cache dir, and remove it.
- Docs hygiene: no Windows user names, hostnames or IPs in repo docs or commits (use `<dev PC>`, `<forge mesh host>`).
- Fix only with a plan: a defect found here comes back to the Buddy as a block (Root cause), normal gates.

## Blocks
| Block | Touches | Clashes with |
|---|---|---|
| D1 Meshnet pair/report/reply from the dev PC (Root cause, verify) | dev PC scratch dir; live forge devices + bug intake (one card, archived) | @bug (one test card, tagged `[pto preflight]`) |
| D2 bridge tree/screenshot/cheat on the dev PC (Root cause, verify) | dev PC scratch dir + one scheduled task (deleted after); npx cache | owner's desktop session (a game window opens for a minute) |

Order: D1 ‖ D2.

## Done-check
- D1: raw output: pair ok, `/auth/status` role owner-playtest, report delivered, reply under 5 s, devices before/after,
  card archived.
- D2: tree JSON, screenshot file (right-sized, viewed by the lead), cheat before/after state; game closed, task
  deleted, scratch removed. Or SKIP with the exact blocker.
- Then the Buddy hands the owner what's left (expected: just looking at the F4 dock and F3 overlay with their own eyes).

## Lead
Pla2 rn-e6e0ce27f5dd. One worker for both is fine.

## Out of scope
Tester mode, step verb, per-Squad scoping, installing anything permanent on the dev PC.
