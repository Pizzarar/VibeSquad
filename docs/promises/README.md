# Timeline promises

Timeline promises live in `<VIBESQUAD_HOME>/timeline-promises/<team>.json` (separate from proposal promises under `vs proposal promise`).

## Commands

Lead, Overlord, or owner shell only:

```sh
vs promise list [--team <team>] [--repo <dir>] [--json]
vs promise import <file.json> [--replace] [--team <team>] [--json]
vs promise part <promiseId>/<partId> [--features "<a>,<b>"] [--paths "<p>,<q>"] [--team <team>] [--json]
vs promise piece <promiseId>/<partId>/<pieceId> --done|--open [--team <team>] [--json]
vs promise piece-add <promiseId>/<partId> "<text>" [--team <team>] [--json]
```

- `vs promise part` links a part to canonical feature names (`features`) and relative repo path prefixes (`paths`). Pass `--features ""` or `--paths ""` to clear a field. Re-importing without `--replace` preserves existing links and piece evidence.
- `vs promise list` shows each part's links, `lastChange`, live working agents, and piece evidence.

## How live fields work

All live fields are computed at read time and never written to the store:

- **`working`**: Live running agents in the same team whose `labels.part` equals `<promiseId>/<partId>`. When an agent has no `labels.part`, its `labels.feature` is resolved via `resolveCanonicalFeature` (`server/feature-aliases.mjs`) against each part's `features` (no title guessing). An explicit `labels.part` always wins and never falls back to `labels.feature`.
- **`lastChange`**: `{ at, commit, title }` from the newest first-parent commit on local `origin/master` touching the part's `paths`. Cached by `origin/master` commit SHA with no network fetch; omitted when git fails or no commit matches.
- **`evidence`**: `{ kind: "merge"|"manual", commit?, at }` on a piece.
  - A merge commit on `origin/master` with trailer `Promise-Piece: <promiseId>/<partId>/<pieceId>` marks that piece done with `kind: "merge"` at read time (without mutating the store). Unknown ids are ignored.
  - Touching a part's `paths` without the trailer never ticks a piece.
  - A manual `vs promise piece ... --done|--open` records `kind: "manual"`. A later (or same-timestamp) manual `--open` beats an older merge, so the same merge does not re-tick it.
  - Existing ticks with no `evidence` stay without `evidence`.

## Spawning

`spawn_worker` accepts `labels.part: "<promiseId>/<partId>"`. If the id does not match a real part (or the promise store is missing/corrupt), the worker still spawns and the result includes a `warning` telling you to run `vs promise list --team <team>`.
