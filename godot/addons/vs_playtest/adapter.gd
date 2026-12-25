class_name VSPlaytestAdapter
extends RefCounted
## Base class for a game's playtest adapter. Every method is optional: override only what you have.
## Register with: VSPlaytest.register_adapter(MyAdapter.new())


## {name, version}; goes into telemetry.adapter.
func get_info() -> Dictionary:
	return {"name": "", "version": ""}


## JSON-safe game state for bug reports. Anything over 64 KB is truncated with a marker by the addon.
func get_state() -> Dictionary:
	return {}


## The RNG seed / run id needed to reproduce this session.
func get_seed() -> String:
	return ""


## Called after the encounter scene mounts, before its cheat. Override for a mutable run seed.
func apply_review_seed(value: String) -> bool:
	return get_seed() == value


## Defaults to the project's application/config/version.
func get_build_hash() -> String:
	return String(ProjectSettings.get_setting("application/config/version", ""))


## Describes the node under the cursor; goes into telemetry.cursorNode.
func describe_node(node: Node) -> String:
	if node == null:
		return ""
	return str(node.get_path()) if node.is_inside_tree() else str(node.name)


## Describes the node under the cursor at `point`; goes into telemetry.cursorNode when a click point is present.
## `point` is the same root-viewport position passed to Picker.pick and sent as telemetry.clickedPoint.
## Convert it to a Control's local space with:
##   var local_pt: Vector2 = control.get_global_transform_with_canvas().affine_inverse() * point
## Defaults to describe_node(node) so existing adapters keep working unchanged.
func describe_node_at(node: Node, _point: Vector2) -> String:
	return describe_node(node)


## Opens an in-shell review view named by an encounter's `reach.view` without changing the current scene.
## May be a coroutine (await inside). Return true once the view is ready, or false if unavailable.
## Default returns false.
func open_review_view(_view: String) -> bool:
	return false


## Dev cheats, each {id: String, label: String, args?: Array}.
func get_cheats() -> Array[Dictionary]:
	return []


## Review encounters. Each has an id (stable slug matching ^[a-z0-9_-]+$), a label,
## and reach with either scene: String or view: String (exactly one; both or neither is invalid),
## plus optional cheat: {id: String, args?: Array} and seed: String.
## A scene reach reloads that res:// scene; a view reach calls open_review_view(view) without changing the scene.
## Optional fields are fixtures (JSON-safe Dictionary) and covers (Array of String refs).
## Return an Array of Dictionaries. The addon validates the result at runtime.
func get_encounters() -> Variant:
	return []


## Runs the cheat `id`; the return value is handed to the caller (a bridge agent).
func run_cheat(_id: String, _args: Array) -> Variant:
	return null
