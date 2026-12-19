# vs_story

`StoryDB` autoload for the story that Storybook Studio compiles.

1. In the project root run `vs story build` (writes `<studio godotRoot>/story.json`, or pass `--out <file.json>`). The build refuses to write while `vs story lint` reports errors, and its output is deterministic.
2. Copy this folder to `res://addons/vs_story/` and enable the plugin (Project Settings → Plugins). That registers the `StoryDB` autoload.
3. `StoryDB` reads `res://story.json` at startup (override with the project setting `vs_story/story_path`, or call `StoryDB.load_file(path)`).

API: `get_quest(id)`, `get_dialogue(id)`, `get_dialogue_node("dlg.x#node")`, `get_entity(id)`, `entities_of_type(type)`, `get_flag(id)`, `flag_default(id)`, plus `has_*` and `last_error`.

Godot generates the `.gd.uid` files on first open; they are not committed here.
