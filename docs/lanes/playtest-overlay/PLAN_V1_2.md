# PLAN V1.2 · Thread isolation + hotkey defaults + R1u gap

Lane `@pto`. Buddy plan, 11-24. Follows PLAN_V1_1_ROLE (merged ea0aba82).

## Owner words (verbatim)
- 11-24 directive: "Keep @playtest-overlay alive and steer Pto2 onto queued inbox items (idea-506, idea-520, idea-534) or next lane goals. No needless parking."
- idea-506: "Before tester mode: E6a testers see their Squad's whole bug-intake thread, so they'd see [Owner playtest] dock lines (B1 c513758f). Decide owner/tester thread isolation."
- idea-520 (EFI @pqs): "hotkey_dock default F8 is Godot's editor 'Stop running project' shortcut. Please confirm F8 is safe when the game runs embedded in the editor, or change the default. EFI keeps F8 unless you say otherwise."
- idea-534: informational (EFI isolates VIBESQUAD_HOME in run_godot.sh). Already archived; no work.

## Decided
- **idea-506 is wider than filed.** GET /tester/thread (server/vibesquad-api.mjs:2407-2425) returns the raw timeline of
  `testerIntakeAgentFor` (vibesquad-api.mjs:2057) = `pickBugIntakeAgent` (server/inbox.mjs:856-861) = the Squad's **bug lane
  Buddy** (else its Lead). So a tester would read that Buddy's whole conversation: owner chat, lane work, other testers'
  lines, not just [Owner playtest] lines. Exposure today: none (forge devices.json has 0 paired devices, checked 11-23).
- Option (a) filter owner lines: rejected (replies stay visible; false isolation).
- Option (b) "separate intake agent per audience": rejected as stated; it would spawn extra agents per Squad and
  still mix testers with each other.
- **Chosen (b'): per-caller thread, no raw timeline for non-owners.** For a `bug-tester` caller, GET /tester/thread returns
  only (1) lines that caller posted (report delivery + thread POSTs) and (2) agent replies explicitly addressed to one
  of that caller's own cards. Raw agent timeline is never served to a tester. Owner callers (local owner, owner device,
  owner-playtest) keep today's behaviour (it's the owner's own Buddy).
- Reply addressing: the intake agent answers a card through an explicit primitive (card-scoped reply), not free chat.
  Lead must first check existing primitives (`vs inbox --help`, inbox card comments/notes in server/inbox.mjs, VS MCP
  tools) and reuse one if it exists; only add a `vs inbox reply <cardId> "<text>"` verb if nothing fits. Name what was
  checked in the R-block report. Delivery text for tester cards (inbox.mjs buildDeliveryText) tells the agent to reply
  that way.
- Gate: ships before the owner pairs the first bug-tester. Thread route is shared with @and's E6 tester work: their Buddy
  gets the plan path (FYI + objections), lead proceeds unless they object.
- **idea-520:** verify against Godot 4.7.2 source/editor (the forge has godot-4.7.2) which keys the editor captures while
  the game runs embedded (F5-F8 run bar, F9-F11 debugger). If F8 (or F9) is captured, change the addon default to a
  non-colliding key; settings `vs_playtest/hotkey_dock` / `hotkey_bug` stay overridable. Report the new defaults so
  Buddy relays to Hub → EFI @pqs (idea-498 adapter).
- R1u gap: task `pto-r1u-modal-test-gap` (modal's own role helper copies untested) + one browser look at the Pair
  dialog's Playtest option and PLAYTEST badge (screenshot, right-sized).
- Stakes: T = tierA-security. H, U = normal.

## Blocks
| Block | Touches | Clashes with |
|---|---|---|
| T thread isolation (Root cause) | server/vibesquad-api.mjs (handleTesterThread, tester report delivery), server/inbox.mjs (buildDeliveryText, card reply store if reused), maybe bin/vs reply verb, test/tester-*.mjs, test/owner-playtest-*.mjs | @and E6 tester code (same routes); @bug if they touch inbox.mjs |
| H hotkey defaults (Root cause) | godot/addons/vs_playtest/{vs_playtest.gd,settings.gd,dock.gd tooltips}, Godot tests, docs/lanes/playtest-overlay/README.md | none |
| U R1u test gap + visual check (Root cause) | src/PairDeviceModal.tsx helpers → shared module + test | @uip if in PairDeviceModal |

Order: all three in parallel (no file overlap). Merge T after Tier A PASS.

## Done-check
- T: tests prove a bug-tester GET /tester/thread returns only its own lines + replies to its own cards; never another
  tester's lines, owner lines, or untagged agent output; owner callers unchanged; tester A can't reply-read tester B's
  card. Tier A review 0H/0M. Full suite: 0 branch-only fails vs master (forge env fails are idea-670/671).
- H: Godot suite green; README lists new defaults and why; evidence (Godot source file:line) for which keys the editor
  grabs in embedded mode.
- U: test covers modal helpers; screenshot of Pair dialog with Playtest role + PLAYTEST badge.

## Lead
Pto2 rn-5ce57307438a. Merge to master + push origin in one step; mark tasks/ideas; ask hub for restart.

## Out of scope
Tester mode in the Godot addon (v2), step verb, per-Squad scoping of owner-playtest.
