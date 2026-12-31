extends VBoxContainer
## Review is a view of the current adapter. Only the autoload performs I/O or changes scenes.

signal selected(object_ref: String)
signal requested(action: String, encounter: Dictionary)

const ACTIONS := ["jump", "keep", "prefer", "protect", "flag"]
const LIBRARIES := ["lighttable", "soundboard", "storybook", "dial-room"]

var _scroll := ScrollContainer.new()
var _body := VBoxContainer.new()
var _list := ItemList.new()
var _build := Label.new()
var _library := ScrollContainer.new()
var _links := VBoxContainer.new()
var report_settings := VBoxContainer.new()
var intent_slot := VBoxContainer.new()
var _receipt := Label.new()
var _rows: Array[Dictionary] = []
var _marks := {}
var _index := -1
var _version := ""


func _init() -> void:
	name = "Review"
	# Scroll the review body when content overflows (e.g. 2x scale in a narrow viewport) while keeping Note/Apply pinned below.
	_scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	_scroll.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_scroll.size_flags_vertical = Control.SIZE_EXPAND_FILL
	add_child(_scroll)
	_body.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_body.size_flags_vertical = Control.SIZE_EXPAND_FILL
	_scroll.add_child(_body)
	_build.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_body.add_child(_build)
	_list.custom_minimum_size = Vector2(0, 96)
	_list.size_flags_vertical = Control.SIZE_EXPAND_FILL
	_list.add_theme_constant_override("v_separation", 8)
	_list.item_selected.connect(_select)
	_body.add_child(_list)
	var actions := HFlowContainer.new()
	_body.add_child(actions)
	for i in ACTIONS.size():
		var button := Button.new()
		button.text = "%s %s" % ["Enter" if i == 0 else str(i), ACTIONS[i].capitalize()]
		button.pressed.connect(_request.bind(ACTIONS[i]))
		actions.add_child(button)
	var report_label := Label.new()
	report_label.text = "Report and flag settings"
	report_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_body.add_child(report_settings)
	report_settings.add_child(report_label)
	_receipt.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_receipt.modulate = Color("8fd3c7")
	_body.add_child(_receipt)
	# Keep the list and its actions visible even when an encounter covers many library entries.
	_library.custom_minimum_size = Vector2(0, 96)
	_library.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	_library.size_flags_vertical = Control.SIZE_EXPAND_FILL
	_library.size_flags_stretch_ratio = 0.6
	_body.add_child(_library)
	_links.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_library.add_child(_links)
	intent_slot.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	add_child(intent_slot)


func focus_list() -> void:
	_list.grab_focus()


func reset() -> void:
	_marks.clear()
	_version = ""
	_receipt.text = ""


func populate(rows: Array[Dictionary], version: String, resume_ref: String) -> void:
	if version != _version:
		reset()
		_version = version
	_rows = rows
	_list.clear()
	_index = -1
	_build.text = "Build  " + version if version != "" else "No matching build yet. Register the running commit to judge it."
	var resume := 0
	for i in rows.size():
		_list.add_item(_title(i))
		_list.set_item_tooltip(i, _title(i))
		if _ref(i) == resume_ref:
			resume = i
	if rows.is_empty():
		_build.text = "This adapter has no review encounters."
	_select(resume)


func _ref(i: int) -> String:
	return "encounter:" + _rows[i]["id"]


func _covers(i: int) -> Array:
	var refs: Variant = _rows[i].get("covers")
	return refs if refs is Array else []


func _title(i: int) -> String:
	return "[%s]  %s  ·  %d" % [_marks.get(_ref(i), "Unjudged"), _rows[i]["label"], _covers(i).size()]


func _select(index: int) -> void:
	_library.scroll_vertical = 0
	for chip in _links.get_children():
		chip.free()
	if _rows.is_empty():
		return
	_index = clampi(index, 0, _rows.size() - 1)
	_list.select(_index)
	_list.ensure_current_is_visible()
	for ref: Variant in _covers(_index):
		if ref is String and ref.get_slice(":", 0) in LIBRARIES and not ref.get_slice(":", 1).strip_edges().is_empty():
			var chip := Label.new()
			chip.text = ref
			chip.add_theme_color_override("font_color", Color("8fd3c7"))
			chip.add_theme_stylebox_override("normal", get_theme_stylebox("normal", "Button"))
			chip.text_overrun_behavior = TextServer.OVERRUN_TRIM_ELLIPSIS
			chip.tooltip_text = ref
			_links.add_child(chip)
	selected.emit(_ref(_index))


func show_result(text: String, object_ref: String = "", mark: String = "") -> void:
	_receipt.text = text
	if mark.is_empty():
		return
	_marks[object_ref] = mark
	for i in _rows.size():
		if _ref(i) == object_ref:
			_list.set_item_text(i, _title(i))
			_list.set_item_tooltip(i, _title(i))


func _request(action: String) -> void:
	if _index >= 0:
		requested.emit(action, _rows[_index])


func handle_key(key: Key) -> bool:
	match key:
		KEY_UP, KEY_K:
			_select(_index - 1)
		KEY_DOWN, KEY_J:
			_select(_index + 1)
		KEY_ENTER, KEY_KP_ENTER, KEY_SPACE:
			_request("jump")
		KEY_1, KEY_2, KEY_3, KEY_4:
			_request(ACTIONS[key - KEY_1 + 1])
		_:
			return false
	return true
