# vs_playtest

A Godot 4 addon for the owner's playtesting. It docks a side chat to the game, and the Report button captures a bug report: screenshot, the node under the cursor, scene, state, seed, logs and build hash. The report goes to the VibeSquad Squad you pick. Replies show up in the dock.

It is owner-only and local-only. It talks to a VibeSquad server on the same machine, with the owner's local token (`~/.vibesquad/local-token`, or `$VIBESQUAD_HOME/local-token`).

## Install
1. Copy this folder to `res://addons/vs_playtest/` in your game.
2. Open Project Settings, Plugins, and enable `VS Playtest`. This registers the `VSPlaytest` autoload and the settings below.
3. Set `vs_playtest/team_id` to the Squad that should receive reports. It is required.
4. Optional: set `vs_playtest/server_url` (default `http://127.0.0.1:<VIBESQUAD_PORT>`, else port 4180).
5. Optional: set `vs_playtest/adapter_dir` (default `res://vs_playtest_adapter/`).
6. Optional: set `vs_playtest/hotkey_dock` (default `F4`) and `vs_playtest/hotkey_bug` (default `F3`).

The env var `VS_PLAYTEST_UI_SCALE` sets the dock scale. Without it the addon uses the screen DPI.

## Use
- `F4` opens and closes the dock. While it is open, it polls for replies every 3 seconds.
- `Tab` or `Shift+Tab` switches between Chat and Review. `Esc` closes the dock.
- `F3` starts a bug capture. Click the node you mean, write a note, and send. During capture, `Tab` switches Note/Apply. The capture composer and the Review tab share the mode and bucket settings for reports and flags. The bucket is Keep / Change / Next (default Change, remembered per team) and is sent as `telemetry.bucket`. In Chat, Send posts your reply to the Squad thread. If the `VS_BUILD_ID` environment variable is set, it is sent as `telemetry.buildId`.
- Reports retry with one `clientReportId`, so a retry never makes a second card.

### Hotkey defaults (changed in v1.2)
The defaults are `F4` (dock) and `F3` (bug capture). The old defaults clashed with Godot 4.7 editor shortcuts: `F8` is "Stop running project", and `F9` is "Suspend/Resume embedded game" (also "Toggle breakpoint"). Godot's editor run bar uses F5 (run), F6 (run scene), F7 (pause), F8 (stop), and the debugger uses F10-F12. F1 is help and F2 is rename. Plain `F3` only means "find next" inside the script editor, and plain `F4` is unused.
This changes only the default. A project that already saved `vs_playtest/hotkey_dock` or `vs_playtest/hotkey_bug` keeps its saved value, so set them to `F4` / `F3` by hand if you still have the old keys.

## Remote VS (owner device pairing)
For a VS server that is not on this machine, set `vs_playtest/server_url` to `https://<host>:<port>`, then pair:
1. In VibeSquad's Pair Device dialog, mint a **Playtest code** (6 digits). The dialog shows the CA SHA-256 fingerprint.
2. In the dock, type the code and press "Pair with VS". The addon fetches the CA from `/ca.crt` over plain http (nothing secret rides on it) and shows its SHA-256 fingerprint.
3. Confirm the fingerprint matches the one in the VS dialog.
4. The code is redeemed over https pinned to that CA. You are paired with the least-privilege `owner-playtest` role (reports, replies and local judgment creation).

Plain http is refused for remote hosts (only the `/ca.crt` bootstrap fetch uses it), and the device token is sent only over TLS pinned to the confirmed VS CA. "Unpair" deletes both files. If the dock shows "Full owner token: re-pair with a Playtest code", this device was paired with an old full-owner code: Unpair, then pair again with a Playtest code.

- `vs_playtest/device_token_path`: absolute path of the device token file. Default `$VIBESQUAD_HOME/playtest-device-token`, else `~/.vibesquad/playtest-device-token`.
- `vs_playtest/ca_cert_path`: absolute path of the pinned VS CA. Default `$VIBESQUAD_HOME/playtest-ca.crt`, else `~/.vibesquad/playtest-ca.crt`.
- Both must be absolute filesystem paths such as `<host-path>/playtest-device-token`. `res://`, `user://`, relative paths, paths inside the project folder and UNC network shares (`\\server\share`, `//server/share`) are refused (the token never enters the project or a share), and the addon then does not pair or send.

## Export gate
The dock and the bridge hooks run only in the editor, or in a build whose preset carries the feature tag `vs_playtest`. In any other build `VSPlaytest.enabled` is `false`, and the autoload does nothing and makes no network calls.

An `EditorExportPlugin` (`export_plugin.gd`) enforces this for every preset without the `vs_playtest` tag:
- **Script Export Mode = Text:** it drops `addons/vs_playtest/**`, your adapter dir (`vs_playtest/adapter_dir`) and the `VSPlaytest` autoload entry. Nothing to configure.
- **Compiled modes (binary tokens, compressed):** Godot's own script exporter takes the `.gd` files before the plugin sees them, so the plugin cannot drop them. You MUST put `addons/vs_playtest/*` and the adapter dir (for example `vs_playtest_adapter/*`) in the preset's Exclude filter. If you don't, the export logs an error and ships the addon.
- **McpBridge:** the `McpBridge` autoload (a godot-mcp-runtime attach session) is removed from every export automatically, with an error logged. Still detach (`stop_project`) before you export and before you commit.

Use a preset with the tag `vs_playtest` (custom features) for builds you playtest. Release presets must not carry it. `godot/export_presets.cfg` has examples: `Release` (Text), `Playtest` (tagged), `ReleaseCompiled` (compiled, with the exclude filter) and `ReleaseCompiledUnsafe` (compiled, no filter: logs the error).

## Game adapter
Keep your adapter script in the adapter dir, setting `vs_playtest/adapter_dir` (default `res://vs_playtest_adapter/`). It extends `VSPlaytestAdapter`, so release exports drop it with the addon. Never mention `VSPlaytestAdapter` or `VSPlaytest` types in scripts that always ship. Register with a guarded `load()`, only when the autoload exists and is enabled (pattern from `godot/sample/main.gd`):

```gdscript
const ADAPTER_PATH := "res://vs_playtest_adapter/my_adapter.gd"

func _ready() -> void:
	var vsp := get_node_or_null("/root/VSPlaytest")
	if vsp == null or not vsp.enabled:
		return
	vsp.register_adapter(load(ADAPTER_PATH).new())
```

## Adapter API
Autoload: `VSPlaytest` (only in the editor or `vs_playtest` builds; otherwise `VSPlaytest.enabled == false`).

- `VSPlaytest.register_adapter(adapter: VSPlaytestAdapter)`: the game calls this once from its own autoload.
- `class_name VSPlaytestAdapter extends RefCounted`. Every method is optional with a safe default:
  - `get_info() -> Dictionary` returns `{name, version}`, which goes into `telemetry.adapter`
  - `get_state() -> Dictionary`: JSON-safe, up to 64 KB (truncated with a marker), goes into `telemetry.state`
  - `get_seed() -> String`, goes into `telemetry.seed`
  - `get_build_hash() -> String`; the default is `ProjectSettings application/config/version`
  - `describe_node(node: Node) -> String`; the default is `node.get_path()`, goes into `telemetry.cursorNode`
  - `describe_node_at(node: Node, point: Vector2) -> String`; called instead of `describe_node` when a capture has a click point. `point` is the same root-viewport position passed to `Picker.pick` and sent as `telemetry.clickedPoint`. Defaults to `describe_node(node)`
  - `open_review_view(view: String) -> bool`; opens an in-shell review screen named by `reach.view` without changing the current scene (may be a coroutine). Should return within 10 seconds (real time, even when paused or `Engine.time_scale` is `0`), must not replace the current scene, and should change nothing when it returns `false`. Defaults to `false`
  - `get_cheats() -> Array[Dictionary]`, each `{id, label, args?: Array}`
  - `run_cheat(id: String, args: Array) -> Variant`
- Project settings: `vs_playtest/team_id` (required), `vs_playtest/server_url`, `vs_playtest/adapter_dir`, `vs_playtest/hotkey_dock` (default F4), `vs_playtest/hotkey_bug` (default F3), `vs_playtest/device_token_path`, `vs_playtest/ca_cert_path` (both below).
- Signals: `report_sent(card_id)`, `reply_received(message)`.
- Capture payload: `{teamId, text, screenshotBase64, screenshotMime, clientReportId, telemetry:{clickedPoint, viewport, cursorNode, scene, state, seed, adapter, buildHash, engine, platform, logLines(last 200 lines, each clipped to 300 chars)}}`.
- Agent helpers on the autoload, reached through the bridge: `VSPlaytest.state()`, `.seed()`, `.cheats()`, `.cheat(id, args)`. They are safe no-ops when disabled or without an adapter.
- Pairing (remote VS, B2b): `is_paired() -> bool` is true when a valid device token file and a pinned CA file are both stored; it is false when the addon is disabled (no I/O). `unpair() -> bool` deletes both files and returns true when neither is left; false when disabled or a delete failed. Both are safe no-ops when disabled.
- Other helpers: `has_adapter()`, `open_dock()`, `close_dock()`, `toggle_dock()`, `set_ui_scale(s)`.

Example adapter:

```gdscript
class_name MyAdapter
extends VSPlaytestAdapter

func get_info() -> Dictionary:
	return {"name": "my-game", "version": "1.0"}

func get_state() -> Dictionary:
	return {"hp": 42}

func get_cheats() -> Array[Dictionary]:
	return [{"id": "god_mode", "label": "God mode", "args": [true]}]

func run_cheat(id: String, args: Array) -> Variant:
	return "ok" if id == "god_mode" else null
```

Register it with the guarded `load()` shown under Game adapter.

Optional click-point override (for Controls that draw multiple things in one node):

```gdscript
func describe_node_at(node: Node, point: Vector2) -> String:
	if node is Control and node.has_method("item_at_local"):
		var local_pt: Vector2 = node.get_global_transform_with_canvas().affine_inverse() * point
		var item: String = str(node.call("item_at_local", local_pt))
		if not item.is_empty():
			return "%s (%s)" % [node.name, item]
	return describe_node(node)
```

Optional in-shell review view override (keeps a permanent shell mounted instead of reloading a scene):

```gdscript
func open_review_view(view: String) -> bool:
	var tree := Engine.get_main_loop() as SceneTree
	var shell := tree.current_scene if tree != null else null
	if shell == null or not shell.has_method("open_section"):
		return false
	await shell.open_section(view) # may be synchronous or a coroutine
	return true
```

## Encounters API

Override `get_encounters() -> Array[Dictionary]` to describe repeatable review checkpoints. It defaults to `[]`. In Godot, each record includes a stable `id` matching `^[a-z0-9_-]+$`, a human-readable `label`, and `reach` with either `scene` or `view` (exactly one; both or neither is invalid), plus optional `cheat` (`id` and optional `args` array) and `seed`. Add optional `fixtures` for initial state and `covers` for the list of object or library refs exercised. `VSPlaytest.encounters()` filters invalid headers and returns JSON-safe records.

Non-game workflows use the same record shape through the bridge. Give `reach` a `route` and optional setup `command` and `seed`. Use `fixtures` for input file, database snapshot, or JSON payload refs. Optional `outputs` can hold `screenshot` and `json` artifact refs for comparison.

### Review a running build

Open **F4 → Review**. Use **↑/↓** or **K/J** to select an encounter. **Enter** or **Space** prepares it:
- For `reach.scene`, the addon loads its `res://` scene afresh and waits for `scene_changed`.
- For `reach.view`, the addon keeps the current scene mounted and awaits `open_review_view(view: String) -> bool`. Returning `false` shows `"This game could not open that screen."` `open_review_view` should return within 10 seconds, must not replace the current scene, and should change nothing when it returns `false`.
- Both waits have a 10-second real-time limit that keeps running when the tree is paused or `Engine.time_scale` is `0`. On timeout, Review unlocks, shows `"That screen did not finish opening. Try again."`, and ignores any late finish (no seed is applied, no cheat runs, and the Review message and lock are not overwritten).

Once ready, the addon calls `apply_review_seed(value: String) -> bool` for a supplied seed, then runs the optional cheat. The default seed hook checks `get_seed()`. Override it to set a mutable seed and return true on success. The pane shows library refs from `covers` as text only.

- **1 Keep**, **2 Prefer** and **3 Protect** submit `POST /__vibesquad/judgments` with `{teamId, objectRef: "encounter:<id>", versionId, kind}`. The dock shows `Saved jdg_…` on success. Row marks show the latest action in this running session.
- **4 Flag** sends a text report with encounter context through `POST /__vibesquad/tester/report` using the current Note/Apply mode. Use F3 for a screenshot.
- The owner thread poll sends `buildHash` from `get_build_hash()`. Use a 7–40 digit lowercase hex commit prefix. The sample accepts `VS_PLAYTEST_BUILD_HASH`. The server matches the newest ready version for the Squad using the report lookup. Without a match, jumping and flagging remain available.
- The dock saves `reviewPosition` with `versionId`, `objectRef` and `sessionRef` per team. A saved position restores selection. Only the current build lookup authorizes the dock to use a version. Evidence stays under `VIBESQUAD_HOME` on the server.

## For agents
How an agent inspects and drives the running game (attach recipe, `run_script` snippets, rules): `docs/lanes/playtest-overlay/README.md` in the VibeSquad repo.
