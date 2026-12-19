extends Node
## StoryDB autoload (registered by plugin.gd). Read-only lookups over the story.json that `vs story build` compiles
## from studio/. No class_name on purpose: the autoload singleton already owns the global name StoryDB.
## Default path: set the project setting `vs_story/story_path`, or call load_file().

const SETTING_PATH := "vs_story/story_path"
const DEFAULT_PATH := "res://story.json"
const SUPPORTED_SCHEMA := 1

signal loaded(ok: bool)

var quests: Dictionary = {}
var dialogues: Dictionary = {}
var entities: Dictionary = {}
var flags: Dictionary = {}
var last_error: String = ""
var is_loaded: bool = false


func _ready() -> void:
	var path: String = str(ProjectSettings.get_setting(SETTING_PATH, DEFAULT_PATH))
	if FileAccess.file_exists(path):
		load_file(path)
	else:
		_fail("story file not found: %s (run `vs story build`)" % path)


## Loads a compiled story file. Returns true on success; on failure keeps the prior data and sets last_error.
func load_file(path: String) -> bool:
	var f := FileAccess.open(path, FileAccess.READ)
	if f == null:
		return _fail("cannot open %s (error %d)" % [path, FileAccess.get_open_error()])
	return load_json(f.get_as_text())


func load_json(text: String) -> bool:
	var parsed: Variant = JSON.parse_string(text)
	if typeof(parsed) != TYPE_DICTIONARY:
		return _fail("story JSON is not an object")
	var data: Dictionary = parsed
	if int(data.get("schemaVersion", 0)) != SUPPORTED_SCHEMA:
		return _fail("unsupported schemaVersion %s" % str(data.get("schemaVersion")))
	# Validate every table before assigning any, so a bad file never leaves half-loaded state.
	for key in ["quests", "dialogues", "entities", "flags"]:
		if typeof(data.get(key, {})) != TYPE_DICTIONARY:
			return _fail("story JSON field '%s' is not an object" % key)
	quests = data.get("quests", {})
	dialogues = data.get("dialogues", {})
	entities = data.get("entities", {})
	flags = data.get("flags", {})
	last_error = ""
	is_loaded = true
	loaded.emit(true)
	return true


func has_quest(id: String) -> bool:
	return quests.has(id)


func get_quest(id: String) -> Dictionary:
	return quests.get(id, {})


func has_dialogue(id: String) -> bool:
	return dialogues.has(id)


func get_dialogue(id: String) -> Dictionary:
	return dialogues.get(id, {})


## Accepts "dlg.arrival" (uses the dialogue's `start`) or "dlg.arrival#node". Returns {} when missing.
func get_dialogue_node(ref: String) -> Dictionary:
	var parts := ref.split("#", true, 1)
	var dlg: Dictionary = get_dialogue(parts[0])
	if dlg.is_empty():
		return {}
	var node_id: String = parts[1] if parts.size() > 1 else str(dlg.get("start", ""))
	var nodes: Dictionary = dlg.get("nodes", {})
	return nodes.get(node_id, {})


func get_entity(id: String) -> Dictionary:
	return entities.get(id, {})


func entities_of_type(type: String) -> Array:
	var out: Array = []
	for id in entities:
		if entities[id].get("type", "") == type:
			out.append(entities[id])
	return out


func has_flag(id: String) -> bool:
	return flags.has(id)


## Flag definition ({type, default, ...}) or {} when unknown.
func get_flag(id: String) -> Dictionary:
	return flags.get(id, {})


func flag_default(id: String, fallback: Variant = null) -> Variant:
	return get_flag(id).get("default", fallback)


func _fail(msg: String) -> bool:
	last_error = msg
	push_warning("StoryDB: " + msg)
	loaded.emit(false)
	return false
