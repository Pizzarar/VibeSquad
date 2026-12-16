# Storybook Studio format v1

Commit the `studio/` folder with the project. The folder defaults to the repo
root and can be set in Squad settings. YAML documents use `schemaVersion: 1`
and validate against the JSON Schema Draft 7 contracts here.

| Path inside `studio/` | Schema or convention |
| --- | --- |
| `.gdignore` | Required empty marker to keep the folder out of Godot imports and exports |
| `studio.yaml` | `studio.schema.json`. Set `godotRoot` relative to this folder and list enabled `packs`, such as `narrative`. |
| `schemas/entity-types/<type>.yaml` | `entity-type.schema.json`. The `schema` field holds a Draft 7 schema applied in addition to the base entity schema. |
| `entities/<type>/<slug>.yaml` | `entity.schema.json` plus the project schema for the entity's type, if present |
| `narrative/quests/<slug>.yaml` | `quest.schema.json` |
| `narrative/dialogue/<slug>.yaml` | `dialogue.schema.json` |
| `narrative/flags/<namespace>.yaml` | `flags.schema.json` |
| `findings/dismissed/<findingId>.yaml` | `dismissal.schema.json`. Use the finding's SHA-1 ID as the filename. |

Register `common.schema.json` alongside the file schemas to resolve their
shared references locally. The `starters/` directory contains the `generic`,
`rpg`, and `action` sets. Copy the YAML files from one set into the project's
`schemas/entity-types/` to customize it. An empty starter has no type schemas. Project entity-type
schemas support `type`, `properties`, `required`, `additionalProperties`, a
single `items` schema, scalar `enum` and `const`, minimum and maximum bounds,
and the `title`, `description`, and `default` annotations. There is a limit of
256 schema nodes and 128 values per `type`, `enum`, or `required` list. Keywords
such as `uniqueItems`, `pattern`, and `$ref` are unsupported in project schemas.
Field names inside `properties` are unrestricted by the keyword list.

Use one file per record, except flags, which share a file by namespace.
IDs use `<type>.<slug>`, such as `npc.ada`, `quest.light_beacon`, and
`dlg.workshop`. Keep IDs unique and stable when renaming the display name.
Keep deleted entities, quests, and dialogues as tombstones with `deleted: true`
and their original identifiers. An entity ID prefix must match its declared
`type`. The `faction` and `home` references must resolve to a faction and a
location respectively. Studio reads up to 174,762 directory entries (the 8 MiB
source budget divided by 48 bytes per minimal record) and accepts relative paths
up to 512 bytes. YAML input is limited to 256 KiB and 131,072 lexer tokens per
file, with totals of 8 MiB of source, 10 MiB of parsed data, and 4,194,304 lexer
tokens. Dismissal history has its own directory, source, parsed data, and token
budgets of the same sizes. The parser allows up to 32 levels on
its syntax stack and 2,048 keys per mapping, at most 256 bytes each. It reports
duplicate keys and does not expand YAML aliases. Bundled and project schema
validators stop at the first failure for each record.

The loader keeps up to 256 diagnostics within 256 KiB, including a notice
when it omits further diagnostics. The loader inventories and reads config,
entity-type schemas, and flag declarations before bulk story records. A project
schema that exceeds its limits produces a diagnostic for that schema. Reaching
a dismissal history limit produces a dismissal diagnostic and leaves reference
checks available. If a story source limit is reached or the
graph exceeds 160,000 declarations and edges combined or 48 MiB of graph
metadata, the index sets `truncated: true` and starts with a truncation
diagnostic. Parsed records remain available, and the loader omits the graph
and reference findings. Project schema validation may be incomplete. If
the disk cache would exceed 64 MiB, the loader replaces it with a stub
containing the cache limit diagnostic.

Derived caches and indexes live outside `studio/`. The in-memory index and
disk cache both report `schemaVersion: 2`. The disk cache stores document data
in `records`. Each declaration's `record` is a zero-based
record index, and its `location.pointer` locates the data within that record.
The `symbols` and `flags` maps point to zero-based declaration indexes.

Dialogue edges use a local node key or a qualified target like
`dlg.workshop#start`. A dialogue node needs text or at least one exit: a jump target, a nonempty
choice list, a quest start, or `end: true`.
Quest triggers require a qualified dialogue node ID. Quest and dialogue
conditions use `requires`, quest steps use `completeWhen`, and quest outcomes
can have their own `requires`. Flag maps accept bare keys when the flag name
is unique and `namespace.key` for explicit references.
Flag declarations support `bool`, `int`, and `string` defaults.

The Godot sample and test fixture carry the same story. The sample uses
`godotRoot: ../..` to reach `godot/project.godot`. The test fixture uses
`godotRoot: ..` for its standalone fixture root. The
[violation manifest](../../../test/fixtures/story/violations.yaml) identifies
the planted findings. NAR010 deliberately uses an unsupported version.
NAR012 uses a derived index, which has no Studio schema. The other planted
findings concern relationships between schema-valid records or nodes.
