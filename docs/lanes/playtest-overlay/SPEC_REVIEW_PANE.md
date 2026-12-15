# SPEC · Contextual Review Pane & Encounters (`@pto` VSDirection U0)

Lane `@pto`. Syncs with `@versioned-judgments` (`docs/PLAN_VERSIONED_JUDGMENTS_U1.md`, Ver1) and VSDirection Steps 3–4 (Conference Room `90dc4a9d`, `PLAN_VSDIRECTION_1215.md`).

---

## 1. Judgment API (U3)

### Status on `origin/master`
- **Does not exist yet.** Neither the Unit 1 version routes (`/__vibesquad/versions*`) nor the Unit 2 judgment route exist in `server/vibesquad-api.mjs`. U3 is blocked until `@versioned-judgments` Unit 2 ships the judgment endpoint.

### Contract (aligned with `@versioned-judgments` Unit 2)
- **Route:** `POST /__vibesquad/judgments`
- **IDs & refs:** server mints `jdg_<epochBase36>_<6hex>` (cross-lane ref `judgment:<jdg_...>`); versions use `pv_<epochBase36>_<6hex>` (`/^pv_[a-z0-9_-]{6,32}$/`).
- **Request body:**
  ```json
  {
    "teamId": "sample",
    "project": "sample",
    "versionId": "pv_m8k2x1_a1b2c3",
    "targetRef": "encounter:coin-hud-ten",
    "kind": "keep | prefer | protect | flag",
    "note": "optional short text",
    "evidenceRef": "optional card/media ref"
  }
  ```
- **Semantics:** `keep` = accept into working build; `prefer` = keep as comparison candidate (can still lose); `protect` = pin against silent regressions (adds `judgment:<jdg_...>` to `PlayableVersion.protectedBy`); `flag` = mark issue/follow-up (or open a playtest report; see §5).
- **Auth:** header bearer token (`ownerPlaytestPrincipal`: local owner or paired `owner-playtest` device; no cookies, no relay, never `bug-tester`). Server validates `teamId` via `ownerPlaytestTeamFor` and derives `project` server-side when omitted.

### `PLAYTEST_ROUTE_ALLOWLIST` impact (makes U3 Tier A)
- `PLAYTEST_ROUTE_ALLOWLIST` (`server/vibesquad-api.mjs:428-433`) is deny-by-default and currently permits only:
  `GET/HEAD /api/auth/status`, `GET/HEAD /__vibesquad/auth/status`, `POST /__vibesquad/tester/report`, `GET/POST /__vibesquad/tester/thread`.
- An `owner-playtest` device **cannot** reach `POST /__vibesquad/judgments` today (`403` before routing).
- **Single allowlist addition U3 needs:**
  `Object.freeze({ methods: Object.freeze(["POST"]), path: "/__vibesquad/judgments" })`
- Because this widens the `owner-playtest` auth boundary, **U3 is Tier A** (`tierA-auth` cross-family security review). `TESTER_ROUTE_ALLOWLIST` (`bug-tester`) is **not** changed.

---

## 2. U1 · `buildHash` → `versionId` Resolution

- **No route or allowlist change.** U1 rides on the existing `POST /__vibesquad/tester/report`.
- **Addon side:** `vs_playtest.gd:276` already sends `telemetry.buildHash` from `adapter.gd:23` (`get_build_hash()`, defaulting to `application/config/version`). U1 keeps `buildHash` and optionally passes `versionId` if the adapter/env supplies one.
- **Server lookup (read-only):** in `handleTesterReport` (`server/vibesquad-api.mjs:2634-2665`), after `sanitizeTesterTelemetry` (`server/vibesquad-api.mjs:2428-2472`), resolve `telemetry.buildHash` against `<VIBESQUAD_HOME>/playable-versions/<project>/versions.json` (read-only, via a helper in `server/playable-versions.mjs` or a direct read-only JSON reader if U1 ships before V1):
  - Match when `buildHash` is a 7–40 char lowercase hex string matching `v.commit` (exact or `v.commit.startsWith(hash)`).
  - If multiple `PlayableVersion` entries share a commit, pick the newest `status === "ready"` entry.
  - Missing file, unreadable JSON, or no match → leave `versionId` unset (never fail or block report filing).
- **Project key lean for Godot projects:** use `team.id.toLowerCase()` (already validated by `TEAM_ID_OK` at `server/vibesquad-api.mjs:375` and configured via `vs_playtest/team_id` in `godot/addons/vs_playtest/settings.gd:5`, e.g. `sample`, `efi`). Optional `team.projectSlug` in `teams.json` overrides it if a Squad slug ever differs from its `playable-versions` key.
- **Card telemetry placement:**
  - Add `"versionId"` to `TESTER_TELEMETRY_KNOWN` (`server/vibesquad-api.mjs:2402`).
  - Validate against `/^pv_[a-z0-9_-]{6,32}$/`; store at `card.telemetry.versionId`.
  - Render `- Version: <versionId>` in `testerReportMarkdown` (`server/vibesquad-api.mjs:2475-2489`) right after `- Build: <buildHash>`.

---

## 3. U2 · `get_encounters()` Record Shape

Additive optional method on `VSPlaytestAdapter` (`godot/addons/vs_playtest/adapter.gd`), defaulting to `[] as Array[Dictionary]`:

```gdscript
func get_encounters() -> Array[Dictionary]:
    return []
```

### Schema
| Field | Type | Required | Purpose |
|---|---|---|---|
| `id` | `String` | yes | Stable slug (`[a-z0-9_-]+`), used in `targetRef` (`encounter:<id>`) |
| `label` | `String` | yes | Short human title shown in the Review pane |
| `reach` | `Dictionary` | yes | How to jump there: `{ scene: String, cheat?: { id: String, args?: Array }, seed?: String }` |
| `fixtures` | `Dictionary` | no | Initial state/fixture values applied on mount (JSON-safe) |
| `covers` | `Array[String]` | no | Changed objects/library refs this encounter exercises |

### Sample game example (`godot/vs_playtest_adapter/sample_adapter.gd`)
```gdscript
func get_encounters() -> Array[Dictionary]:
    return [
        {
            "id": "coin-hud-zero",
            "label": "Coin counter · initial state",
            "reach": {"scene": "res://sample/main.tscn", "seed": "sample-seed-42"},
            "fixtures": {"coins": 0},
            "covers": ["node:/root/Main/Coins", "lighttable:hud-coin-label"],
        },
        {
            "id": "coin-hud-ten",
            "label": "Coin counter · +10 coins",
            "reach": {"scene": "res://sample/main.tscn", "cheat": {"id": "add_coins", "args": [10]}, "seed": "sample-seed-42"},
            "fixtures": {"coins": 10},
            "covers": ["node:/root/Main/Coins", "dial-room:coin-reward-step"],
        },
    ]
```

### Non-game workflow variant
Same top-level record (`id`, `label`, `reach`, `fixtures`, `covers[]`), driven through the bridge instead of Godot scenes:
- `reach`: `{ route: String, command?: String, seed?: String }` (app URL/view + setup action).
- `fixtures`: input file / DB snapshot / JSON payload ref.
- Optional `outputs`: `{ screenshot?: String, json?: String }` for comparable before/after artifacts.

---

## 4. U3 · Review Pane UX (`dock.gd`)

- **Surface:** a `Review` tab inside `VSPlaytestDock` (`godot/addons/vs_playtest/dock.gd`, alongside `Chat`); no new app.
- **Keyboard map** (active only while dock is open and `Review` tab is focused; ordinary gameplay keys are never intercepted when the dock is closed):
  - `F4` — toggle dock (`vs_playtest.gd:321`).
  - `Tab` / `Shift+Tab` — switch between `Chat` and `Review` tabs.
  - `Up` / `Down` (or `J` / `K` when no `LineEdit` has focus) — select encounter row.
  - `Enter` / `Space` — mount/jump to the selected encounter (`reach.scene` + `reach.cheat` + `reach.seed`).
  - `1` = **Keep**, `2` = **Prefer**, `3` = **Protect**, `4` = **Flag** — submit judgment for the selected encounter + active `versionId` (shows inline status receipt `Saved jdg_...`).
  - `Esc` — close dock and return focus to game.
- **Row layout** (within `BASE_WIDTH = 460 * ui_scale`):
  - Line 1: `[status chip]` (`Unjudged | Keep | Prefer | Protect | Flag`) + encounter `label` + `covers` count.
  - Line 2 (focused row): key hints `[Enter] Jump  [1] Keep  [2] Prefer  [3] Protect  [4] Flag` + clickable library link chips parsed from `covers[]`.
- **Library link shape per lane** (link only — no asset copying, no embedded library UIs; note `docs/lanes/{lighttable,soundboard,storybook,dial-room}/SPEC.md` do not exist yet, so this is the proposed cross-lane ref convention):
  - Ref in `covers[]`: `<lane>:<entryId>` where `<lane>` is `lighttable` | `soundboard` | `storybook` | `dial-room`.
  - Deep link opened in Studio: `<server_url>/#/<lane>?project=<teamId>&ref=<entryId>`.
- **Evidence vs shipped assets:** screenshots, telemetry, and judgment evidence live under `<VIBESQUAD_HOME>/playable-versions/<project>/evidence/<versionId>/` (and inbox media under `VIBESQUAD_HOME`), **never** under `res://`, `user://`, or the game repo. `export_plugin.gd` already strips `addons/vs_playtest/` and `vs_playtest/adapter_dir`; release export tests keep `0` `vs_playtest` entries and verify `0` evidence files in the `.pck`.

---

## 5. Open Questions

1. **Owner — Project key lean:** Confirm `team.id.toLowerCase()` (e.g. `efi`, `sample`) as the `<project>` key for Godot `versions.json`, with optional `team.projectSlug` override.
2. **Owner — Taste examples / "preview broader application":** Confirm library lanes (`@lighttable`, `@soundboard`, `@storybook`, `@dial-room`) own these; `@pto` only renders the deep link.
3. **Ver1 (`@versioned-judgments`) — Unit 2 judgment route:** Confirm `POST /__vibesquad/judgments` path/body and whether `Flag` (`4`) is a 4th judgment `kind` or a shortcut to `POST /__vibesquad/tester/report`.
4. **Ver1 — Read-only commit lookup:** Confirm `server/playable-versions.mjs` will export a read-only `resolveVersionIdByCommit(project, buildHash)` helper for U1 (and whether `buildHash` prefix length minimum is 7 hex chars).
5. **Library lanes — Deep-link URL:** Confirm `#/<lane>?project=<teamId>&ref=<entryId>` once `lighttable`/`soundboard`/`storybook`/`dial-room` SPECs are written.

---

## 6. Workflow #1 Slice (`PLAN_IMPROVEMENTS_W1_1215.md`, idea-2575)

Priority gate: Workflow #1 (Unattended Building & Effortless Return) ships end-to-end before U3 (Review tab) resumes. U0 (`9c4672b9`), U1 (`b144126c`), and U2 (`d360187c`) are already on `origin/master`. No new route is added to `PLAYTEST_ROUTE_ALLOWLIST` in W1–W3.

### 6.1 Note vs Apply (`intent` field, W1)
- **Report field:** `intent: "note" | "apply"` (default `"apply"` for v1 backward compatibility) on `POST /__vibesquad/tester/report`.
- **Server behavior:**
  - `intent: "note"` parks the card in inbox with `intent: "note"` and **skips `deliverTesterCard`** (`deliveredAt` unset, zero agent turns spent). Appends a note line to the tester thread so the dock displays it.
  - `intent: "apply"` keeps the existing delivery path (`deliverTesterCard` → bug-intake).
  - Promoting a note to Apply later uses the existing `POST /__vibesquad/tester/thread` with `cardId` (no new route).
- **Dock UI:** Two-state toggle next to the composer with distinct color + label (`"NOTE · inert"` / `"APPLY · sends to agent"`), switchable via `Tab`. The F3 click-to-point hint also reflects the active mode so the owner never files blind.
- **Open sync (`@desk`):** Confirm whether the Desk "Try" surface shows inert `intent: "note"` cards or only `intent: "apply"` cards.

### 6.2 Rich Feedback Context (`versionId` + `recentActions`, W2)
- **Build + Version:** `buildHash` + server-resolved `versionId` (already landed in U1 `b144126c`).
- **Scene:** existing `scene` telemetry field.
- **Recent interaction:** addon ring buffer `recentActions` (last 10 `InputMap` **action names** + timestamps, plus last focused/clicked node path). Never captures raw keystrokes or `LineEdit`/`TextEdit` text.
- **Server sanitization & markdown:** `intent` and `recentActions` added to `TESTER_TELEMETRY_KNOWN` with strict caps (max 10 actions) and rendered in `testerReportMarkdown`.

### 6.3 Per-Team Dock State Persistence (Park/Resume + Project Switch, W3)
- **Local store:** `user://vs_playtest/state_<teamId>.json` (per team id), storing mode (`note`/`apply`), unsent draft, thread `after` cursor, review position (`versionId` + `objectRef`), and recent evidence card ids.
- **Privacy / export:** Never stores auth tokens or screenshot/image bytes. Lives in `user://`, never `res://` or exported `.pck`.
- **Lifecycle:** Restored on dock open and swapped on `team_id` change (`A -> B -> A`).
- **Server sync (`@versioned-judgments` Unit 2b):** Reads/forwards server-side review position & evidence refs (`session:park` / `evidence:<id>`) when present; degrades cleanly to local state otherwise.
