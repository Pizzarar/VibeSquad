extends VSPlaytestAdapter
## Minimal adapter for the sample project: one piece of state, a seed, one cheat.

signal coins_changed(coins: int)

var coins: int = 0:
	set(value):
		if coins == value:
			return
		coins = value
		coins_changed.emit(coins)


func get_info() -> Dictionary:
	return {"name": "sample", "version": "0.1.0"}


func get_state() -> Dictionary:
	return {"coins": coins, "player": {"pos": Vector2(12, 34)}}


func get_build_hash() -> String:
	var commit := OS.get_environment("VS_PLAYTEST_BUILD_HASH")
	return commit if commit != "" else super.get_build_hash()


func get_seed() -> String:
	return "sample-seed-42"


func describe_node(node: Node) -> String:
	return "%s (%s)" % [node.name, node.get_class()]


func get_cheats() -> Array[Dictionary]:
	return [{"id": "add_coins", "label": "Add coins", "args": [10]}]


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
		{
			"id": "coin-view-five",
			"label": "Coin counter · in-shell view (+5)",
			"reach": {"view": "coins", "cheat": {"id": "add_coins", "args": [5]}, "seed": "sample-seed-42"},
			"fixtures": {"coins": 5},
			"covers": ["node:/root/Main/Coins"],
		},
	]


func open_review_view(view: String) -> bool:
	if view != "coins":
		return false
	coins = 0
	return true


func run_cheat(id: String, args: Array) -> Variant:
	if id == "add_coins":
		coins += int(args[0]) if args.size() > 0 else 10
		return {"coins": coins}
	return {"error": "unknown cheat"}
