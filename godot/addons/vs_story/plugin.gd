@tool
extends EditorPlugin
## Registers the StoryDB autoload.

const AUTOLOAD_NAME := "StoryDB"
const AUTOLOAD_PATH := "res://addons/vs_story/story_db.gd"


func _enable_plugin() -> void:
	add_autoload_singleton(AUTOLOAD_NAME, AUTOLOAD_PATH)
	ProjectSettings.save()


func _disable_plugin() -> void:
	remove_autoload_singleton(AUTOLOAD_NAME)
