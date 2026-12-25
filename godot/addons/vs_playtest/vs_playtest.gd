extends Node
## VSPlaytest autoload (registered by plugin.gd). Active only in the editor or in builds carrying the `vs_playtest`
## feature tag; otherwise it creates nothing and does no I/O (`enabled == false`).
## No class_name on purpose: the autoload singleton already owns the global name VSPlaytest.

signal report_sent(card_id: String)
signal reply_received(message: Dictionary)

const Settings := preload("res://addons/vs_playtest/settings.gd")
const Token := preload("res://addons/vs_playtest/token.gd")
const Payload := preload("res://addons/vs_playtest/payload.gd")
const Transport := preload("res://addons/vs_playtest/transport.gd")
const ReportClient := preload("res://addons/vs_playtest/report_client.gd")
const LogCapture := preload("res://addons/vs_playtest/log_capture.gd")
const Picker := preload("res://addons/vs_playtest/picker.gd")
const DockState := preload("res://addons/vs_playtest/state.gd")
const Dock := preload("res://addons/vs_playtest/dock.gd")
const Overlay := preload("res://addons/vs_playtest/overlay.gd")

const POLL_SEC := 3.0
const RECENT_ACTIONS_MAX := 10
const SCREENSHOT_PNG_MAX := 6 * 1024 * 1024 # server cap is 8 MB decoded; fall back to JPEG above this
const REVIEW_JUMP_TIMEOUT_SEC := 10.0
const REVIEW_JUMP_TIMEOUT_MSG := "That screen did not finish opening. Try again."


class _JumpRace extends RefCounted:
	signal done
	var finished := false
	var timed_out := false
	var value: Variant = null

	func complete(v: Variant) -> void:
		if finished or timed_out:
			return
		finished = true
		value = v
		done.emit()

	func expire() -> void:
		if finished or timed_out:
			return
		timed_out = true
		done.emit()

	static func run_view(adapter: VSPlaytestAdapter, view: String, race: _JumpRace) -> void:
		if race.timed_out or not is_instance_valid(adapter):
			return
		var result: Variant = await adapter.open_review_view(view)
		race.complete(result)

var enabled: bool = false
## Test seam: replace before add_child() to simulate feature tags.
var feature_probe: Callable = Callable()
## Test seam: Callable() -> Image (may be a coroutine); replaces the real viewport grab.
var grab_fn: Callable = Callable()
var ui_scale: float = 1.0
## Replace before add_child() for hermetic tests.
var dock_state_store := DockState.new()
## Test seam: shorten the real-time wait limit for _jump.
var review_jump_timeout_sec: float = REVIEW_JUMP_TIMEOUT_SEC
## Test seam: Callable(scene_path: String) -> Error; replaces SceneTree.change_scene_to_file.
var change_scene_fn: Callable = Callable()

var _adapter: VSPlaytestAdapter = null
var _transport: Node
var _client: RefCounted
var _logs: RefCounted
var _dock: Control
var _overlay: Control
var _layer: CanvasLayer
var _layer_overlay: CanvasLayer
var _timer: Timer
var _team_id := ""
var _team_generation := 0
var _dock_state: Dictionary = DockState.sanitize({})
var _role_pending := false
var _hotkey_dock: Key = KEY_F4
var _hotkey_bug: Key = KEY_F3
var _cursor := ""
var _seen: Dictionary = {}
var _first_poll_done := false
var _polling := false
var _review_version := ""
var _review_hash := ""
var _review_busy := false
var _pending_replies: Dictionary = {}
var _capturing := false
var _pairing := false
var _pending_code := "" # typed pairing code, held while the owner compares the CA fingerprint
var _pending_fp := ""
var _recent_actions: Array[Dictionary] = []
var _last_focused_node := ""


static func gate(has_editor: bool, has_tag: bool) -> bool:
	return has_editor or has_tag


func _ready() -> void:
	var probe: Callable = feature_probe if feature_probe.is_valid() else Callable(OS, "has_feature")
	enabled = gate(bool(probe.call("editor")), bool(probe.call("vs_playtest")))
	if not enabled:
		set_process_input(false)
		return
	_team_id = Settings.get_str(Settings.TEAM_ID)
	_hotkey_dock = _key(Settings.get_str(Settings.HOTKEY_DOCK), KEY_F4)
	_hotkey_bug = _key(Settings.get_str(Settings.HOTKEY_BUG), KEY_F3)
	process_mode = Node.PROCESS_MODE_ALWAYS
	ui_scale = _detect_scale()

	_logs = LogCapture.new()
	_logs.install()
	_transport = Transport.new()
	_transport.server_url = Token.server_url(Settings.get_str(Settings.SERVER_URL))
	_transport.device_token_path = Settings.get_str(Settings.DEVICE_TOKEN_PATH)
	_transport.ca_cert_path = Settings.get_str(Settings.CA_CERT_PATH)
	_transport.sleep_fn = func(sec: float) -> void: await get_tree().create_timer(sec).timeout
	add_child(_transport)
	_client = ReportClient.new(_transport)
	_client.sleep_fn = func(sec: float) -> void: await get_tree().create_timer(sec).timeout

	_layer = CanvasLayer.new()
	_layer.layer = 100
	_layer.add_to_group(Picker.UI_GROUP)
	add_child(_layer)
	_dock = Dock.new()
	_dock.visible = false
	_layer.add_child(_dock)
	_dock.tabs.tab_changed.connect(_refresh_review)
	_dock.review.selected.connect(_select_review)
	_dock.review.requested.connect(_review_action)
	_dock.bug_pressed.connect(start_capture)
	_dock.close_pressed.connect(close_dock)
	_dock.reply_submitted.connect(_on_reply)
	_dock.pair_submitted.connect(_on_pair)
	_dock.unpair_pressed.connect(unpair)
	_dock.ca_confirmed.connect(_on_ca_confirmed)
	_layer_overlay = CanvasLayer.new()
	_layer_overlay.layer = 110
	_layer_overlay.add_to_group(Picker.UI_GROUP)
	add_child(_layer_overlay)
	_overlay = Overlay.new()
	_layer_overlay.add_child(_overlay)
	_dock.intent_changed.connect(_overlay.set_intent_display)
	_overlay.intent_selected.connect(_dock.set_intent)
	_dock.intent_changed.connect(_on_intent_changed)
	_dock.bucket_changed.connect(_overlay.set_bucket_display)
	_overlay.bucket_selected.connect(_dock.set_bucket)
	_dock.bucket_changed.connect(_on_bucket_changed)
	_dock.draft_changed.connect(_on_dock_draft_changed)
	_overlay.draft_changed.connect(_on_overlay_draft_changed)
	_load_dock_state()
	get_viewport().gui_focus_changed.connect(_remember_node)
	_timer = Timer.new()
	_timer.wait_time = POLL_SEC
	_timer.one_shot = false
	_timer.timeout.connect(_poll)
	add_child(_timer)
	get_tree().root.size_changed.connect(_relayout)
	set_ui_scale(ui_scale)
	_refresh_pairing()
	if _team_id == "":
		_dock.set_status("Set the project setting vs_playtest/team_id to the Squad that should get reports.")


# ---------------------------------------------------------------- public API

func register_adapter(adapter: VSPlaytestAdapter) -> void:
	_adapter = adapter
	if enabled and _dock != null:
		_refresh_review()


func has_adapter() -> bool:
	return _adapter != null


## Owner/agent helpers (reached through the bridge). Safe no-ops when disabled or without an adapter.
func state() -> Dictionary:
	return Payload.json_safe(_adapter.get_state()) if enabled and _adapter != null else {}


func seed() -> String:
	return _adapter.get_seed() if enabled and _adapter != null else ""


func cheats() -> Array:
	return _adapter.get_cheats() if enabled and _adapter != null else []


func encounters() -> Array[Dictionary]:
	return Payload.clean_encounters(_adapter.get_encounters()) if enabled and _adapter != null else []


func cheat(id: String, args: Array = []) -> Variant:
	return _adapter.run_cheat(id, args) if enabled and _adapter != null else null


## B2b: true when a valid owner device token file AND the pinned VibeSquad CA file are stored (used when server_url is
## not loopback; a token without a pin is never sent). false when disabled (no I/O).
func is_paired() -> bool:
	return enabled and _transport != null and _transport.is_paired()


## B2b: deletes the device token file and the pinned CA file (revoke the device in VibeSquad too). true when neither
## file is left. false when disabled (no I/O).
func unpair() -> bool:
	if not enabled or _transport == null:
		return false
	var gone: bool = _transport.unpair()
	_pending_code = ""
	_pending_fp = ""
	_reset_thread()
	_refresh_review()
	_save_dock_state()
	_refresh_pairing()
	_dock.set_status("Unpaired: the device token and pinned CA files were deleted. Also revoke this device in VibeSquad." if gone else "Could not delete the device token or pinned CA file.")
	return gone


## The caller supplies the active project's team when changing projects at runtime.
func set_team_id(team_id: String) -> void:
	if _dock == null or team_id == _team_id:
		return
	_save_dock_state()
	_team_id = team_id
	_reset_thread()
	_overlay.cancel_composer()
	_load_dock_state()
	_refresh_review()
	_dock.set_status("")
	_refresh_pairing()
	if _dock.visible:
		_ensure_role()
		_poll()


func set_review_position(position: Dictionary) -> void:
	var clean: Dictionary = DockState.sanitize({"reviewPosition": position})["reviewPosition"]
	if clean != _dock_state["reviewPosition"]:
		_dock_state["reviewPosition"] = clean
		_save_dock_state()


func _build_hash() -> String:
	return _adapter.get_build_hash() if _adapter != null else str(ProjectSettings.get_setting("application/config/version", ""))


func _refresh_review(_tab: int = 0) -> void:
	if _dock.visible and _dock.tabs.current_tab == 1:
		if _review_hash != _build_hash():
			_review_version = ""
		_dock.review.populate(encounters(), _review_version, _dock_state["reviewPosition"]["objectRef"])


func _select_review(object_ref: String) -> void:
	var position: Dictionary = _dock_state["reviewPosition"]
	set_review_position({"objectRef": object_ref, "versionId": _review_version, "sessionRef": position["sessionRef"]})


func _review_action(action: String, encounter: Dictionary) -> void:
	if _review_busy or _capturing:
		return
	var generation := _team_generation
	if action == "jump":
		_review_busy = true
		var message := await _jump(encounter["reach"], generation)
		_review_busy = false
		if generation == _team_generation and is_instance_valid(_dock) and is_instance_valid(_dock.review):
			_dock.review.show_result(message)
		return
	if _team_id.is_empty():
		_dock.review.show_result("Set vs_playtest/team_id first.")
		return
	if _review_hash != _build_hash():
		_refresh_review()
		_poll()
	var version := _review_version
	var ref: String = "encounter:" + encounter["id"]
	if action != "flag" and version.is_empty():
		_dock.review.show_result("No matching version. Check the build hash.")
		return
	_review_busy = true
	_dock.review.show_result("Saving…")
	var result: Dictionary
	if action == "flag":
		var body := Payload.build(_team_id, "Flag %s · %s" % [ref, encounter["label"]], Payload.new_uuid(), {}, _telemetry("", null), _dock.intent)
		body["telemetry"]["reviewPosition"] = _dock_state["reviewPosition"].duplicate()
		body["telemetry"]["bucket"] = _dock.bucket
		if not version.is_empty():
			body["telemetry"]["versionId"] = version
		result = await _client.send_report(body)
	else:
		result = await _client.record_judgment(_team_id, ref, version, action)
	_review_busy = false
	if generation != _team_generation or (action != "flag" and version != _review_version):
		return
	var data: Dictionary = result.get("data", {})
	var judgment: Variant = data.get("judgment")
	var id: Variant = data.get("cardId") if action == "flag" else (judgment.get("judgmentId") if judgment is Dictionary else null)
	if not result.get("ok", false) or not id is String or id.is_empty():
		_dock.review.show_result("Save failed: " + str(result.get("error", "Missing receipt")))
		return
	_dock.review.show_result("Saved " + id, ref, action.capitalize() if version == _review_version else "")
	if action == "flag":
		_finish_send(_team_id, "", id)
		report_sent.emit(id)


func _await_race(tree: SceneTree, race: _JumpRace) -> void:
	if race.finished or race.timed_out or not is_instance_valid(tree):
		return
	var timer := tree.create_timer(maxf(review_jump_timeout_sec, 0.0), true, false, true)
	timer.timeout.connect(race.expire, CONNECT_ONE_SHOT)
	await race.done
	if is_instance_valid(timer) and timer.timeout.is_connected(race.expire):
		timer.timeout.disconnect(race.expire)


func _jump(reach: Dictionary, generation: int) -> String:
	var command: Variant = reach.get("cheat", {})
	var run_seed: Variant = reach.get("seed", "")
	if not run_seed is String or not command is Dictionary or not command.get("args", []) is Array:
		return "Invalid encounter setup."
	if not command.is_empty() and (not command.get("id") is String or command["id"].is_empty()):
		return "Invalid encounter cheat."
	var has_scene: bool = reach.has("scene")
	var has_view: bool = reach.has("view")
	if has_scene == has_view:
		return "Invalid encounter setup."
	var tree := get_tree()
	if has_view:
		var view: Variant = reach.get("view")
		if not view is String or view.strip_edges().is_empty():
			return "Invalid encounter setup."
		var adapter := _adapter
		if adapter == null or not is_instance_valid(adapter):
			return "Encounter changed during jump."
		var start_scene: Node = tree.current_scene
		var start_scene_id: int = start_scene.get_instance_id() if is_instance_valid(start_scene) else 0
		var race := _JumpRace.new()
		_JumpRace.run_view(adapter, view, race)
		await _await_race(tree, race)
		if race.timed_out:
			return REVIEW_JUMP_TIMEOUT_MSG
		var opened_raw: Variant = race.value
		if generation != _team_generation or _adapter == null or not is_instance_valid(_adapter) or _adapter != adapter or not is_instance_valid(tree):
			return "Encounter changed during jump."
		var now_scene: Node = tree.current_scene
		var now_scene_id: int = now_scene.get_instance_id() if is_instance_valid(now_scene) else 0
		if now_scene_id != start_scene_id:
			return "Encounter changed during jump."
		if not (opened_raw is bool and opened_raw):
			return "This game could not open that screen."
		if run_seed != "" and not _adapter.apply_review_seed(run_seed):
			return "Could not apply encounter seed."
		if not command.is_empty():
			var result: Variant = cheat(command["id"], command.get("args", []))
			if result is Dictionary and result.has("error"):
				return "Cheat failed: " + str(result["error"])
		return "Encounter ready."
	var scene_raw: Variant = reach.get("scene")
	if not scene_raw is String or scene_raw.strip_edges().is_empty():
		return "Invalid encounter setup."
	var scene: String = scene_raw
	if not scene.begins_with("res://") or not ResourceLoader.exists(scene, "PackedScene"):
		return "Encounter scene unavailable."
	var race := _JumpRace.new()
	var on_changed := func() -> void: race.complete(true)
	tree.scene_changed.connect(on_changed, CONNECT_ONE_SHOT)
	var err: Error = change_scene_fn.call(scene) if change_scene_fn.is_valid() else tree.change_scene_to_file(scene)
	if err != OK:
		if is_instance_valid(tree) and tree.scene_changed.is_connected(on_changed):
			tree.scene_changed.disconnect(on_changed)
		return "Could not open encounter scene."
	await _await_race(tree, race)
	if is_instance_valid(tree) and tree.scene_changed.is_connected(on_changed):
		tree.scene_changed.disconnect(on_changed)
	if race.timed_out:
		return REVIEW_JUMP_TIMEOUT_MSG
	if generation != _team_generation or _adapter == null or not is_instance_valid(_adapter) or not is_instance_valid(tree) or not is_instance_valid(tree.current_scene) or tree.current_scene.scene_file_path != scene:
		return "Encounter changed during jump."
	if run_seed != "" and not _adapter.apply_review_seed(run_seed):
		return "Could not apply encounter seed."
	if not command.is_empty():
		var result: Variant = cheat(command["id"], command.get("args", []))
		if result is Dictionary and result.has("error"):
			return "Cheat failed: " + str(result["error"])
	return "Encounter ready."


func open_dock() -> void:
	if not enabled or _dock == null:
		return
	_load_dock_state()
	_ensure_role()
	_dock.visible = true
	_refresh_review()
	_relayout()
	_dock.focus_input()
	_timer.start()
	_poll()


func close_dock() -> void:
	if not enabled or _dock == null:
		return
	_save_dock_state()
	_dock.visible = false
	_timer.stop()


func toggle_dock() -> void:
	if _dock != null and _dock.visible:
		close_dock()
	else:
		open_dock()


func set_ui_scale(s: float) -> void:
	ui_scale = clampf(s, 0.75, 4.0)
	if _dock != null:
		_dock.apply_scale(ui_scale)
		_overlay.apply_scale(ui_scale)
		_relayout()


## Click-to-point capture -> note -> screenshot already taken -> report (retried with one clientReportId).
## Every exit path (cancel, error, success) goes through here, so `_capturing` always resets.
func start_capture() -> void:
	if not enabled or _capturing:
		return
	_ensure_role()
	_capturing = true
	await _capture_flow()
	_overlay.hide_all()
	_capturing = false


func _capture_flow() -> void:
	var generation := _team_generation
	_overlay.set_intent_display(_dock.intent, _dock.intent_label(), _dock.intent_color())
	_overlay.set_bucket_display(_dock.bucket)
	_overlay.begin_pick()
	var pick: Array = await _overlay.pick_done
	if generation != _team_generation or not bool(pick[0]):
		return
	var point: Vector2 = pick[1]
	var has_point := point.x >= 0.0
	var where: Variant = point if has_point else null
	# Snapshot everything at click time: the game keeps running while the owner types the note.
	var node: Node = Picker.pick(get_tree(), point) if has_point else null
	_remember_node(node)
	var tel := Payload.clean_telemetry(_telemetry(_describe_node(node, where), where))
	# clean screenshot: hide our UI for two frames
	_overlay.visible = false
	_layer.hide()
	var img: Image = null
	if grab_fn.is_valid():
		img = await grab_fn.call()
	else:
		img = await _grab()
	_layer.show()
	if generation != _team_generation:
		return
	var shot := _encode(img, where)
	_overlay.begin_note(where, _dock_state["draft"])
	var note: Array = await _overlay.note_done
	if generation != _team_generation or not bool(note[0]):
		return
	var team_id := _team_id
	var draft: String = _dock_state["draft"]
	var body := Payload.build(team_id, str(note[1]), Payload.new_uuid(), shot, tel, _dock.intent)
	body["telemetry"]["bucket"] = _dock.bucket # read at send time: it can change while the note is typed
	var position: Dictionary = {}
	for key: String in _dock_state["reviewPosition"]:
		var ref: String = _dock_state["reviewPosition"][key]
		if not ref.is_empty():
			position[key] = ref
	if not position.is_empty():
		body["telemetry"]["reviewPosition"] = position
	_dock.set_status("Sending report…")
	var res: Dictionary = await _client.send_report(body)
	if bool(res.get("ok", false)):
		var data: Dictionary = res.get("data", {})
		var card_id: String = data.get("cardId") if data.get("cardId") is String else ""
		_finish_send(team_id, draft, card_id)
		if generation != _team_generation:
			return
		if data.get("reviewPosition") is Dictionary:
			set_review_position(data["reviewPosition"])
		if data.get("intent", body["intent"]) == "note":
			_dock.set_status("Note parked (%s)." % card_id)
		else:
			_dock.set_status("Report sent (%s)." % card_id)
			_dock.append_message({"role": "user", "text": "[report %s] %s" % [card_id, body["text"]]})
		report_sent.emit(card_id)
		if _dock.visible:
			_poll()
	elif generation == _team_generation:
		_dock.set_status("Report failed after %d tries: %s" % [int(res.get("attempts", 1)), str(res.get("error", "?"))])


# ---------------------------------------------------------------- internals

func _load_dock_state() -> void:
	_dock_state = dock_state_store.load_state(_team_id)
	_cursor = _dock_state["threadAfter"]
	_dock.set_intent(_dock_state["mode"])
	_dock.set_bucket(_dock_state["bucket"])
	_dock.set_draft(_dock_state["draft"])


func _save_dock_state() -> void:
	if _dock != null and not _team_id.is_empty():
		dock_state_store.save_state(_team_id, _dock_state)


func _on_bucket_changed(value: String) -> void:
	if _dock_state["bucket"] != value:
		_dock_state["bucket"] = value
		_save_dock_state()


func _on_intent_changed(_mode: String, _label: String, _color: Color) -> void:
	if _dock_state["mode"] != _dock.intent:
		_dock_state["mode"] = _dock.intent
		_save_dock_state()


func _on_dock_draft_changed(text: String) -> void:
	_dock_state["draft"] = text
	_save_dock_state()


func _on_overlay_draft_changed(text: String) -> void:
	_dock.set_draft(text)
	_on_dock_draft_changed(text)


func _finish_send(team_id: String, draft: String, card_id: String = "") -> void:
	var active := team_id == _team_id
	var state := _dock_state if active else dock_state_store.load_state(team_id)
	if not card_id.is_empty():
		state["recentEvidenceCardIds"].erase(card_id)
		state["recentEvidenceCardIds"].append(card_id)
	if state["draft"] == draft:
		state["draft"] = ""
		if active:
			_dock.set_draft("")
	state = DockState.sanitize(state)
	if active:
		_dock_state = state
	if not team_id.is_empty():
		dock_state_store.save_state(team_id, state)


func _exit_tree() -> void:
	if _logs != null:
		_logs.uninstall()


## The viewport image after our UI is hidden. A real renderer is required (the headless dummy renderer has no image).
func _grab() -> Image:
	await get_tree().process_frame
	await RenderingServer.frame_post_draw
	return get_tree().root.get_texture().get_image()


## The node description, "" for a null/freed node. Called at click time.
## When `point` is a Vector2, calls describe_node_at(node, point); otherwise calls describe_node(node).
func _describe_node(node: Object, point: Variant = null) -> String:
	if node == null or not is_instance_valid(node) or not (node is Node):
		return ""
	var n := node as Node
	if _adapter != null:
		if point is Vector2:
			return _adapter.describe_node_at(n, point as Vector2)
		return _adapter.describe_node(n)
	return str(n.get_path()) if n.is_inside_tree() else str(n.name)


func _telemetry(cursor_node: String, point: Variant) -> Dictionary:
	var vp := get_tree().root.get_visible_rect().size
	var scene := get_tree().current_scene
	var info: Dictionary = _adapter.get_info() if _adapter != null else {}
	var t := {
		"viewport": {"w": vp.x, "h": vp.y},
		"scene": scene.scene_file_path if scene != null and scene.scene_file_path != "" else (str(scene.name) if scene != null else ""),
		"state": _adapter.get_state() if _adapter != null else {},
		"seed": _adapter.get_seed() if _adapter != null else "",
		"adapter": info,
		"buildHash": _build_hash(),
		"buildId": OS.get_environment("VS_BUILD_ID").strip_edges(),
		"engine": Engine.get_version_info().get("string", ""),
		"platform": OS.get_name(),
		"logLines": _logs.last_lines(Payload.LOG_LINES_MAX),
		"recentActions": _recent_actions.duplicate(true),
	}
	if _last_focused_node != "":
		t["lastFocusedNode"] = _last_focused_node
	if point is Vector2:
		t["clickedPoint"] = {"x": (point as Vector2).x, "y": (point as Vector2).y}
	if cursor_node != "":
		t["cursorNode"] = cursor_node
	return t


## PNG (JPEG when PNG > 6 MB) of the viewport with a ring drawn at the clicked point.
func _encode(img: Image, point: Variant) -> Dictionary:
	if img == null or img.is_empty():
		return {}
	if point is Vector2:
		var k := Vector2(img.get_size()) / maxf(get_tree().root.get_visible_rect().size.x, 1.0)
		_mark(img, Payload.point_to_image(point as Vector2, get_tree().root.get_visible_rect().size, Vector2(img.get_size())), int(18 * ui_scale * k.x))
	var png := img.save_png_to_buffer()
	if png.size() > 0 and png.size() <= SCREENSHOT_PNG_MAX:
		return {"bytes": png, "mime": "image/png"}
	var jpg := img.save_jpg_to_buffer(0.85)
	return {"bytes": jpg, "mime": "image/jpeg"} if jpg.size() > 0 else {}


func _mark(img: Image, p: Vector2, r: int) -> void:
	var col := Color("ff3b6b")
	var w := maxi(2, r / 5)
	for dy in range(-r - w, r + w + 1):
		for dx in range(-r - w, r + w + 1):
			var d := sqrt(float(dx * dx + dy * dy))
			if d >= r - w and d <= r + w:
				var x := int(p.x) + dx
				var y := int(p.y) + dy
				if x >= 0 and y >= 0 and x < img.get_width() and y < img.get_height():
					img.set_pixel(x, y, col)


func _remember_node(node: Node) -> void:
	if node != null and not is_ancestor_of(node):
		_last_focused_node = str(node.get_path())


func _record_context(event: InputEvent) -> void:
	if _capturing:
		return
	if event is InputEventMouseButton and event.pressed and event.button_index == MOUSE_BUTTON_LEFT:
		if not _dock.visible or not _dock.get_global_rect().has_point(event.position):
			_remember_node(Picker.pick(get_tree(), event.position))
	var focus: Node = get_viewport().gui_get_focus_owner()
	while focus != null:
		if focus is LineEdit or focus is TextEdit:
			return
		focus = focus.get_parent()
	if not event.is_pressed() or event.is_echo():
		return
	var timestamp := int(Time.get_unix_time_from_system() * 1000)
	for action: StringName in InputMap.get_actions():
		if event.is_action_pressed(action):
			if _recent_actions.size() == RECENT_ACTIONS_MAX:
				_recent_actions.pop_front()
			_recent_actions.append({"action": str(action), "t": timestamp})


func _input(event: InputEvent) -> void:
	if not enabled:
		return
	if event is InputEventKey and event.pressed and not event.echo and event.get_modifiers_mask() == 0:
		if event.keycode == _hotkey_dock:
			get_viewport().set_input_as_handled()
			toggle_dock()
			return
		if event.keycode == _hotkey_bug:
			get_viewport().set_input_as_handled()
			start_capture()
			return
		if event.keycode == KEY_TAB and _overlay.visible:
			get_viewport().set_input_as_handled()
			_dock.toggle_intent()
			return
	if _dock.visible and not _capturing and event is InputEventKey and event.pressed and not event.echo:
		if _dock.handle_key(event):
			get_viewport().set_input_as_handled()
			return
	_record_context(event)


func _key(name_: String, fallback: Key) -> Key:
	var k := OS.find_keycode_from_string(name_)
	return k if k != KEY_NONE else fallback


func _detect_scale() -> float:
	var env := OS.get_environment("VS_PLAYTEST_UI_SCALE")
	if env.is_valid_float() and float(env) > 0.0:
		return float(env)
	return clampf(float(DisplayServer.screen_get_dpi()) / 96.0, 1.0, 3.0)


func _relayout() -> void:
	if _dock != null:
		_dock.layout(get_tree().root.get_visible_rect().size)


func _on_reply(text: String) -> void:
	if _team_id == "":
		_dock.set_status("Set vs_playtest/team_id first.")
		return
	var team_id := _team_id
	var generation := _team_generation
	var draft: String = _dock_state["draft"]
	if _pending_replies.has(team_id):
		return
	_pending_replies[team_id] = true
	var res: Dictionary = await _client.post_reply(team_id, text)
	_pending_replies.erase(team_id)
	if bool(res.get("ok", false)):
		_finish_send(team_id, draft)
	if generation != _team_generation:
		return
	if not bool(res.get("ok", false)):
		_dock.set_status("Reply not delivered: %s" % str(res.get("error", "?")))
	else:
		_dock.append_message({"role": "user", "text": text})
		_dock.set_status("")
		_poll()


## Pair row state: hidden for a loopback server (local token), else Pair with VS / Unpair; a refused URL or path, or a
## device token without a pinned CA, says why.
func _refresh_pairing() -> void:
	_role_pending = false
	if _dock == null:
		return
	if _transport.auth_mode() == Token.MODE_LOCAL:
		_dock.set_pairing(Dock.PAIR_HIDDEN)
		return
	var refusal: String = _transport.device_refusal()
	if refusal != "":
		_dock.set_pairing(Dock.PAIR_HIDDEN)
		_dock.set_status(refusal)
		return
	for row: Array in [[_transport.resolved_device_token_path(), "device_token_path"], [_transport.resolved_ca_cert_path(), "ca_cert_path"]]:
		if String(row[0]) == "":
			_dock.set_pairing(Dock.PAIR_HIDDEN)
			_dock.set_status("vs_playtest/%s must be an absolute file path outside the project (not res:// or user://, not inside the project, not a network share)." % row[1])
			return
	var paired: bool = _transport.is_paired()
	_dock.set_pairing(Dock.PAIR_PAIRED if paired else Dock.PAIR_UNPAIRED)
	if paired:
		_role_pending = true  # deferred: no network call until the dock first opens or the first capture
		return
	if Token.read_device_token(_transport.resolved_device_token_path()) != "":
		_dock.set_status("No pinned VibeSquad CA, so the device token is not sent. Pair with VS again: it fetches the CA and asks you to confirm its fingerprint.")
	else:
		_dock.set_status("Not paired with VibeSquad. Mint a Playtest code in VibeSquad (Pair Device dialog), type the 6 digits and press Pair with VS; you then confirm the VS CA fingerprint.")


## Runs the deferred role check at most once per pairing state (re-armed by _refresh_pairing).
func _ensure_role() -> void:
	if _role_pending and _dock != null and _dock.pair_state == Dock.PAIR_PAIRED:
		_check_role()


## Asks the server which role this device token has; a full-owner token gets a one-line dock warning. Quiet on any
## failure (offline, old server): no warning is better than a wrong one.
func _check_role() -> void:
	_role_pending = false
	var role: String = await _transport.fetch_role()
	if _dock != null:
		_dock.set_owner_warning(role == Transport.ROLE_OWNER and _dock.pair_state == Dock.PAIR_PAIRED)


## Step 1: owner typed a code. Fetch the VS CA (plain-http bootstrap, no token) and show its fingerprint to confirm.
func _on_pair(code: String) -> void:
	if _pairing:
		return
	if Transport.normalize_code(code) == "":
		_dock.set_status("Enter the 6-digit pairing code from VibeSquad.")
		return
	_pairing = true
	_dock.set_pair_busy(true)
	_dock.set_status("Fetching the VibeSquad CA…")
	var res: Dictionary = await _transport.fetch_ca()
	_pairing = false
	_dock.set_pair_busy(false)
	if not bool(res.get("ok", false)):
		_refresh_pairing()
		_dock.set_status(str(res.get("error", "could not fetch the VibeSquad CA")))
		return
	_pending_code = code
	_pending_fp = str(res["fingerprint"].get("full", ""))
	_dock.set_status("")
	_dock.show_ca_fingerprint(res["fingerprint"])


## Step 2: owner compared fingerprints. Matches -> pin the CA and redeem the code over https; Cancel -> drop both.
func _on_ca_confirmed(matches: bool) -> void:
	if _pairing:
		return
	var code := _pending_code
	var fp := _pending_fp
	_pending_code = ""
	_pending_fp = ""
	if not matches or code == "" or fp == "":
		_transport.cancel_ca()
		_refresh_pairing()
		if not matches:
			_dock.set_status("Pairing cancelled: the CA was not trusted. If the fingerprints differ, check vs_playtest/server_url (something else may be answering).")
		return
	_pairing = true
	_dock.set_pair_busy(true)
	_dock.set_status("Pairing over https… (if the code came from a phone, approve this device there)")
	var res: Dictionary = await _transport.pair(code, fp)
	_pairing = false
	_dock.set_pair_busy(false)
	if bool(res.get("ok", false)):
		_reset_thread()
		_refresh_review()
		_save_dock_state()
		_refresh_pairing()
		if _dock.visible:
			_ensure_role()  # a new pairing made in the open dock gets its role check now
		_dock.set_status("Paired with VibeSquad (CA pinned).")
		_poll()
	else:
		_transport.cancel_ca()
		_refresh_pairing()
		_dock.set_status(str(res.get("error", "pairing failed")))


## The thread is per principal (local owner vs this device), so a new pairing starts it over.
func _reset_thread() -> void:
	_team_generation += 1
	_review_version = ""
	_review_hash = ""
	_dock.review.reset()
	_cursor = ""
	_dock_state["threadAfter"] = ""
	_seen = {}
	_first_poll_done = false
	if _dock != null:
		_dock.clear_messages()


func _poll() -> void:
	if _polling or _pairing or _team_id == "" or not _dock.visible:
		return
	if _transport.auth_mode() == Token.MODE_DEVICE and not _transport.is_paired():
		return # the dock already says how to pair; don't overwrite it every 3 s
	_polling = true
	var generation := _team_generation
	var build_hash := _build_hash()
	var res: Dictionary = await _client.fetch_thread(_team_id, _cursor, 50, build_hash)
	_polling = false
	if generation != _team_generation:
		_poll()
		return
	if not bool(res.get("ok", false)):
		_dock.set_status("Can't reach VibeSquad: %s" % str(res.get("error", "?")))
		return
	var data: Dictionary = res.get("data", {})
	if data.get("agent") == null:
		_dock.set_status("No live intake agent for this Squad yet; reports are parked in the inbox.")
	elif _dock.visible:
		_dock.set_status("")
	var fresh: Array = []
	for m: Variant in data.get("messages", []):
		if m is Dictionary and not _seen.has(str((m as Dictionary).get("id", ""))):
			_seen[str((m as Dictionary).get("id", ""))] = true
			fresh.append(m)
	var cur: Variant = data.get("cursor")
	if cur is String and not cur.is_empty() and cur != _cursor:
		_cursor = cur
		_dock_state["threadAfter"] = cur
		_save_dock_state()
	if data.get("reviewPosition") is Dictionary:
		set_review_position(data["reviewPosition"])
	if build_hash == _build_hash():
		var version: String = data.get("versionId") if data.get("versionId") is String else ""
		if _review_version != version or _review_hash != build_hash:
			_review_hash = build_hash
			_review_version = version
			_refresh_review()
	for m: Dictionary in fresh:
		# our own replies/reports were already echoed locally; show only the Squad's lines (and the owner's from elsewhere on first load)
		if str(m.get("role", "")) == "assistant" or m.get("kind") == "note" or not _first_poll_done:
			var shown: Dictionary = m.duplicate()
			shown["text"] = Payload.strip_owner_prefix(str(m.get("text", "")))
			_dock.append_message(shown)
		if str(m.get("role", "")) == "assistant" and _first_poll_done:
			reply_received.emit(m)
	_first_poll_done = true
