extends RefCounted
## Stores only the dock's resume fields. The optional directory is for hermetic tests.

const SCHEMA_VERSION := 1
const DRAFT_MAX := 4000
const REF_MAX := 512
const RECENT_MAX := 20
const FILE_MAX := 131072

var _base_dir: String


func _init(base_dir: String = "user://vs_playtest") -> void:
	var project_dir := ProjectSettings.globalize_path("res://").simplify_path().trim_suffix("/")
	var absolute := ProjectSettings.globalize_path(base_dir).simplify_path().trim_suffix("/")
	if absolute.is_absolute_path() and absolute != project_dir and not absolute.begins_with(project_dir + "/"):
		_base_dir = absolute


func _path(team_id: String) -> String:
	if _base_dir.is_empty() or team_id.is_empty() or team_id.length() > 128:
		return ""
	for i in team_id.length():
		var c := team_id.unicode_at(i)
		if not ((c >= 65 and c <= 90) or (c >= 97 and c <= 122) or (c >= 48 and c <= 57) or c == 95 or c == 45):
			return ""
	return _base_dir.path_join("state_%s.json" % team_id)


static func _text(value: Variant, limit: int) -> String:
	return value.left(limit) if value is String else ""


static func sanitize(source: Dictionary) -> Dictionary:
	var review: Variant = source.get("reviewPosition")
	var position := {}
	for key: String in ["versionId", "objectRef", "sessionRef"]:
		position[key] = _text(review.get(key), REF_MAX) if review is Dictionary else ""
	var ids: Array[String] = []
	var recent: Variant = source.get("recentEvidenceCardIds")
	if recent is Array:
		for i in range(recent.size() - 1, -1, -1):
			var id := _text(recent[i], REF_MAX)
			if not id.is_empty() and not ids.has(id):
				ids.push_front(id)
				if ids.size() == RECENT_MAX:
					break
	return {
		"schemaVersion": SCHEMA_VERSION,
		"mode": "note" if source.get("mode") == "note" else "apply",
		"bucket": source.get("bucket") if source.get("bucket") in ["keep", "change", "next"] else "change",
		"draft": _text(source.get("draft"), DRAFT_MAX),
		"threadAfter": _text(source.get("threadAfter"), REF_MAX),
		"reviewPosition": position,
		"recentEvidenceCardIds": ids,
	}


func load_state(team_id: String) -> Dictionary:
	var path := _path(team_id)
	if not path.is_empty():
		var file := FileAccess.open(path, FileAccess.READ)
		if file != null and file.get_length() <= FILE_MAX:
			var json := JSON.new()
			if json.parse(file.get_as_text()) == OK and json.data is Dictionary and json.data.get("schemaVersion") == SCHEMA_VERSION:
				return sanitize(json.data)
	return sanitize({})


func save_state(team_id: String, source: Dictionary) -> Error:
	var path := _path(team_id)
	if path.is_empty():
		return ERR_FILE_BAD_PATH
	var err := DirAccess.make_dir_recursive_absolute(_base_dir)
	if err != OK:
		return err
	var temp := "%s.%d.%d.tmp" % [path, OS.get_process_id(), Time.get_ticks_usec()]
	var file := FileAccess.open(temp, FileAccess.WRITE)
	if file == null:
		return FileAccess.get_open_error()
	if file.store_string(JSON.stringify(sanitize(source))):
		file.flush()
		err = file.get_error()
	else:
		err = ERR_FILE_CANT_WRITE
	file.close()
	if err == OK:
		err = DirAccess.rename_absolute(temp, path)
	if err != OK:
		DirAccess.remove_absolute(temp)
	return err
