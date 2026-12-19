# Storybook

Storybook is the story desk for a game. It shows the quests, dialogues, characters and flags of a project, checks them for mistakes, and sends the mistakes to an agent to fix. It is a domain pack: only Squads that opt in see it.

There are two desks under the one **Storybook** button:

- **EFI view:** the original narrative review desk built for the Escape-From-Idle project. It reads that project's existing files. Nothing about it changed.
- **Studio:** a desk for projects that keep their story in a `studio/` folder in the VibeSquad format. It is off until you turn it on.

## Turning Studio on

Open **Team settings**, find the Squad, and tick **Enable Storybook Studio**. That Squad's Storybook then opens Studio instead of the EFI view. Untick it to get the EFI view back. Other Squads are not affected.

## The `studio/` folder

The story lives in the game repo, one file per thing, so parallel agents do not fight over one big file:

```
studio/
  .gdignore                 Godot never imports or exports this folder
  studio.yaml               format version and the path to the Godot project
  entities/<type>/<slug>.yaml    characters, items, places  (npc/bob.yaml is npc.bob)
  narrative/quests/*.yaml
  narrative/dialogue/*.yaml
  narrative/flags/*.yaml    flag declarations
  findings/dismissed/*.yaml a dismissed finding with its reason
```

IDs look like `type.slug`, never change, and are unique across the project. The folder is the source of truth. The desk's index is a disposable cache and is never committed. Edits made on disk show up in the desk within about three seconds.

## The `vs story` commands

Every command accepts `--json`.

| Command | What it does |
|---|---|
| `vs story init [--starter generic\|rpg\|action\|empty]` | Create `studio/` with `.gdignore` |
| `vs story new <quest\|dialogue\|entity\|flag> <id>` | Scaffold one piece of content |
| `vs story lint [--rule NAR001]` | Check the story. Exits non-zero on errors |
| `vs story query <id>`, `refs <id>`, `find <text>` | Look up content and who refers to it |
| `vs story flags [<flag>]` | Where each flag is declared, read and set |
| `vs story path --to <id> [--from <id>] [--flags k=v,...]` | Shortest walk to a node, quest or outcome |
| `vs story build [--out <file.json>]` | Compile the story to one JSON file for Godot |

`vs story build` refuses to write while lint reports errors.

## The Studio desk

- **Outline and card.** Pick any quest, dialogue, character or flag in the outline and its card shows what it is, who uses it, and its findings. Finding badges jump to the node.
- **Findings.** The checks run on every change. Each finding says what is wrong and where. You can dismiss one with a reason, or **Send to lane** to drop a card in a lane's inbox with a deep link, so an agent fixes the file and the finding disappears on the next check.
- **Graph (desktop).** The quest web, with a drill-down into each dialogue tree. It is for reading, not editing: changes go through agents and files.
- **Path simulator and flag ledger (desktop).** Pick a start (the game start, or any node), set flags, and walk to a quest outcome. A locked choice names the flag that blocks it. Jump to steps shows each step of the shortest path, and it matches `vs story path`. The ledger lists every flag with its type, default, preset, current value, who sets it, who reads it and its findings. Clicking a row lights the graph.
- **Phone.** At phone width you get the outline, the card and the findings only. There is no graph and no simulator. A small bar jumps to the card or the findings.

The desk is read-only. Fixes happen through **Send to lane**, agents, and files.

## Godot loader

`godot/addons/vs_story/` is a Godot 4 addon with a `StoryDB` autoload. It loads the file made by `vs story build` so the game reads the same story the desk checks, which is the cheapest way to stop the two drifting apart. Enable the plugin in Godot, then use `StoryDB.get_quest`, `get_dialogue`, `get_dialogue_node("dlg.x#node")`, `get_entity`, `entities_of_type` and `get_flag`. A bad or unsupported file returns false, keeps the old data and sets `last_error`. The addon has not been run in Godot yet, and `godot/sample` is not wired to it.

## Credits

The graph uses React Flow (`@xyflow/react`) and Dagre (`@dagrejs/dagre`). See [CREDITS.md](../../CREDITS.md).
