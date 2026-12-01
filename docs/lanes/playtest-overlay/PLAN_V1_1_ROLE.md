# PLAN V1.1 · Playtest device role (`owner-playtest`) + B2b lows

Lane `@pto` (playtest-overlay). Buddy plan, 11-23. Builds on PLAN_V1.md (B1b / B2b).

## Idea
The Godot addon (remote path, game on the dev PC → VS on the forge) currently pairs as a full **owner** device
(PLAN_V1 accepted risk). Give it its own least-privilege role that can only file playtest reports and read/write the
reply thread, then pair the addon with that role. Fold in the 4 B2b review lows (same addon files).

## Owner words (verbatim)
- Task `pto-owner-playtest-role`: "Least-privilege owner-playtest device role (report/thread only) replacing the full-owner token held by the Godot addon (PLAN_V1 accepted risk)".
- Freeze lifted 11-23 15:11Z (C2 PASS). Idle-nudge: "Pick the next and go (R13)".

## Why now
The owner done-check needs the dock paired to the forge anyway (remote https path). Shipping the role first means the
owner pairs once, with the right role, instead of pairing as owner and re-pairing later.

## Decided
- Primitives checked: `server/auth.mjs:23` DEVICE_ROLES (`owner`, `bug-tester`), `normalizePairScope` :37-51,
  `isOwnerDevice` :30 (unknown roles are not owner = fail closed); `server/vibesquad-api.mjs:366-378`
  TESTER_ROUTE_ALLOWLIST + deny-by-default gate; `ownerPlaytestPrincipal` :2657-2673 (header-token only, no cookie, no
  relay, no agent headers); `src/PairDeviceModal.tsx:14-17,236` role picker; `vs --help` (no pair-scope verb needed).
- **Not** reusing `bug-tester`: it also reaches runner/agents/input/inbox routes, needs allowedTeams, and files cards as
  tester source. The addon needs less (2 routes) and owner-source cards.
- New role **`owner-playtest`**, `allowedTeams: null` (any Squad of this install; it's the owner's own game).
  Never owner proof (`isOwnerDevice` stays false), never mints pair codes.
- New deny-by-default **PLAYTEST_ROUTE_ALLOWLIST**: GET/HEAD `/api/auth/status` + `/__vibesquad/auth/status`,
  POST `/__vibesquad/tester/report`, GET/POST `/__vibesquad/tester/thread`. Everything else 403 before routing.
- `ownerPlaytestPrincipal` accepts a header-token device with role `owner-playtest` → principal `device:<id>`
  (same dedupe key shape as B1b). Cookie-only, relay and agent-header callers stay refused, same as B1b.
- An `owner` device token still works on these routes (owner is owner); the addon just stops asking for one.
- Addon: pairing code carries the scope, so redeem code is unchanged. After pairing the addon reads `/auth/status`;
  if role is `owner` it shows a one-line dock warning "full owner token, re-pair with a Playtest code". Dock tooltip
  (dock.gd:89) says "Playtest pairing code".
- Pair UI: PairDeviceModal gets a third role "Playtest (Godot addon)"; device list badge `PLAYTEST`.
- Lows ride along as their own block (pto-b2b-r1.md): L1 refuse override paths inside project root/UNC; L2 CA
  double-read TOCTOU; L3 temp-write error check + unpredictable temp name; L4 README step order.
- Stakes: R1 = **tierA-security** (auth role + route gate). R2 normal.

## Blocks
| Block | Touches | Clashes with |
|---|---|---|
| R1 server role + gate (Root cause) | server/auth.mjs (DEVICE_ROLES, normalizePairScope, trustedDevice/caller kind), server/vibesquad-api.mjs (allowlist, gate, ownerPlaytestPrincipal, deviceFields), test/*auth*/tester*.mjs | @and E6 tester code (same files); check `vs log --since-me` before branching |
| R1u pair UI (Root cause) | src/PairDeviceModal.tsx, src/phonePairLogic.ts (role type), device list badge | @uip if they're in PairDeviceModal |
| R2 addon + lows (Root cause) | godot/addons/vs_playtest/{token.gd,transport.gd,dock.gd,vs_playtest.gd}, Godot headless tests, docs/lanes/playtest-overlay/README.md | none (lane-owned) |

Order: R1 → (R1u ‖ R2). R2 needs only the role string and `/auth/status` shape from R1.

## Done-check
- R1: node tests prove: owner-playtest header token → report 200 + thread GET/POST 200 on any team; same token →
  403 on `/__vibesquad/teams`, `/runner/spawn`, `/runner/agents`, `/inbox`, `/pair/start`, any non-GET; cookie-only → 403;
  relay → 403; with agent headers → 403; `normalizePairScope({role:"owner-playtest"})` → `{role, allowedTeams:null}`;
  owner-playtest can't mint a code. Full suite green (known flakes triaged). Tier A review 0 H / 0 M.
- R1u: mint a Playtest code in the modal; pending list + device list show PLAYTEST.
- R2: Godot headless suite green; new tests for the owner-role warning and each low; README pairing steps say
  "Playtest code" in the right order.
- Owner (after merge + forge restart): pair the F8 dock to the forge with a Playtest code, confirm CA fingerprint,
  then the PLAN_V1 done-check (F9 card, dock reply < 5 s, bridge tree/screenshot/cheat, Release pck 0 vs_playtest files).

## Open
- Per-Squad scoping for owner-playtest (allowedTeams) — not v1.1 unless the reviewer asks.

## Lead
New Playtest Overlay Lead (none live at 11-23). Merge to master + push origin and dev in the same step; ask the hub
for a forge restart after.

## Out of scope
Tester mode, step verb (v2), relay path, `vs pair` CLI role flag.
