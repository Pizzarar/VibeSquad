# PLAN VSDirection (@pto slice, Steps 3–4) · contextual build review

Lane `@pto`. Buddy plan, 12-15. Card idea-2564 (Conference Room 90dc4a9d). Overlord rn-37fa55745cfc babysits.

## Owner words (verbatim, card idea-2564)
"Contextual review panes + keyboard access on a real running build; group related changes into encounters/workflows
(game encounters -> app workflows/fixtures); keep art (@lighttable), audio (@soundboard), narrative (@storybook), and
tuning (@dial-room) libraries beneath contextual review; separate verification evidence from shipped assets. Sync
@versioned-judgments; Overlord rn-37fa55745cfc babysitting."
Routing note (12-14 GO): "support local taste examples + preview broader application before committing."

## Shared contract (from @versioned-judgments, docs/PLAN_VERSIONED_JUDGMENTS_U1.md, Lead Ver1 rn-fa818520cc20)
- versionId `pv_<epochBase36>_<6hex>` (regex `/^pv_[a-z0-9_-]{6,32}$/`).
- Store `<VIBESQUAD_HOME>/playable-versions/<project>/versions.json` (PlayableVersion: versionId, project, commit,
  branch, label, kind, runnablePath, launchScript, protectedBy, lastPlayedAt, status, meta).
- Our hook: playtest reports + Keep/Prefer/Protect judgments carry/match versionId (or commit via get_build_hash()).
  U1 there does not change PLAYTEST_ROUTE_ALLOWLIST; any new route for us is our Tier A block.

## What exists (checked 12-15)
- Addon already sends `buildHash` (vs_playtest.gd:276 from adapter.gd:23 `get_build_hash()`); server whitelists it
  (vibesquad-api.mjs:2325 TESTER_TELEMETRY_KNOWN). No versionId yet.
- Dock (F4) + bug capture (F3), owner-playtest role with a 4-route allowlist; bridge (tree/screenshot/cheat).
- Primitives to check before adding any: `vs --help`, VS MCP tools, versioned-judgments U1 API, @lighttable /
  @storybook SPECs, Conference record 90dc4a9d (~/.vibesquad/conference-rooms.json) for the full Step 3–4 text.

## Decided (Buddy, lean)
- Build on the dock; no new app. "Review pane" = a dock tab in the running game, keyboard-first (F4 opens, Tab/arrows
  move, number keys = Keep / Prefer / Protect / Flag), so judgments are made in context on a real build.
- Encounter = a named group of related changes with its own way in: `VSPlaytestAdapter.get_encounters()` (optional,
  additive: id, label, how to reach it (scene/cheat/seed), fixtures, the changes it covers). Non-game projects: the
  same record names a workflow + fixture data + comparable outputs (screenshot/JSON), driven through the bridge.
- Libraries stay beneath review: a pane row links to the @lighttable/@soundboard/@storybook/@dial-room entry; we don't
  copy their assets or build their UIs.
- Evidence vs shipped: screenshots, telemetry and judgment evidence live under VIBESQUAD_HOME (per versionId), never
  under res:// or the repo; Release export gate already strips the addon (keep the 0 vs_playtest pck test, add 0
  evidence files).
- Taste examples + "preview broader application": owned by the library lanes (@lighttable, @soundboard, @storybook, @dial-room); this lane only shows the link (Overlord ACK 12-15).

## Blocks
| Block | Touches | Clashes with |
|---|---|---|
| U0 contract read + pane/encounter spec (Root cause, doc) | docs/lanes/playtest-overlay/SPEC_REVIEW_PANE.md | @versioned-judgments (judgment API), @lighttable/@storybook (link shape) |
| U1 versionId on reports (Root cause) | addon vs_playtest.gd report payload; server TESTER_TELEMETRY_KNOWN + card telemetry; match buildHash→versionId via versions.json read-only | @versioned-judgments store (read only), @and tester code (same route) |
| U2 encounters API (Root cause) | addon adapter.gd (get_encounters), sample adapter + tests, README API, relay to EFI @pqs | none |
| U3 review pane in dock (Root cause; Tier A if it adds a route) | dock.gd, keyboard handling, judgment POST via the versioned-judgments API (new allowlisted route only if needed) | @versioned-judgments API; PLAYTEST_ROUTE_ALLOWLIST |

Order: U0 → (U1 ‖ U2) → U3. U3 waits for the versioned-judgments judgment route to exist.

## Done-check
- U0: spec names the judgment API it calls and the link shape per library; Buddy + Ver1 lead agree (one line each).
- U1: report from the sample game carries versionId when buildHash matches a PlayableVersion; tests; no route change.
- U2: sample adapter returns 2 encounters; Godot suite green; API relayed to EFI via Hub.
- U3: on the dev PC sample, F4 → review tab → keyboard-only Keep on one encounter creates a judgment with versionId;
  screenshot; Tier A review if a route was added; Release pck still 0 vs_playtest and 0 evidence files.

## Open
- Per-project versions.json key for Godot projects (project id = repo name? EFI?).

## Lead
Pla2 rn-e6e0ce27f5dd. Coordinate with Overlord rn-37fa55745cfc and Ver1 rn-fa818520cc20.

## Out of scope
Library UIs, Promise Board Home, one-command entry (@desk/@boring-mode), tester mode.
