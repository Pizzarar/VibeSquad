# Shared `node_modules` wipe repro (`idea-3753`, 12-25)

Incident: on 2026-12-25 at 11:16:55 AM ET the shared `/home/brimblebean/projects/VibeSquad/node_modules` emptied for ~1 minute, then `server/deps-sync.mjs` (`ensureMainNodeModules`) refilled it at 11:17:59 AM ET. About 440 worktrees and `~/.vibesquad/runtime/node_modules` symlink to that folder.

## Environment
- Node: `v22.23.5`
- npm: `10.9.9`
- pnpm: `12.26.0`
- yarn: not installed on this host
- Repro root (throwaway fixtures only, never touching the live folder or `~/.vibesquad/runtime`): `/home/brimblebean/.vibesquad/scratch/VibeSquad/bug-3753-npm-ci-repro`

Each fixture creates `main/node_modules` with `MARKER.txt` and `fake-existing/package.json`, a `wt` with `package.json` (`local-dep: file:../local-pkg`) plus a matching `package-lock.json`, and `wt/node_modules -> main/node_modules`. Fixtures were rebuilt before each command. `main/node_modules` and the `wt/node_modules` symlink were sampled every 1 ms during `npm ci`.

## Results (per command)

| Command | Cwd | Exit | `main/node_modules` wiped/changed? | Link survived? | Notes |
|---|---|---|---|---|---|
| `npm ci --ignore-scripts --no-audit --no-fund` | `wt` | 0 | **YES — emptied (`[]`)** | No (replaced with real dir) | Emptied target *through* the symlink before replacing link (see trace below). `stderr`: `npm warn reify Removing non-directory .../wt/node_modules`. |
| `npm ci --prefix wt --ignore-scripts --no-audit --no-fund` | parent | 0 | **YES — emptied (`[]`)** | No (replaced with real dir) | Same wipe via `--prefix`. |
| `npm --prefix wt ci --ignore-scripts --no-audit --no-fund` | parent | 0 | **YES — emptied (`[]`)** | No (replaced with real dir) | Same wipe with `--prefix` before subcommand. |
| `npm ci --prefix=wt --ignore-scripts --no-audit --no-fund` | parent | 0 | **YES — emptied (`[]`)** | No (replaced with real dir) | Same wipe with `--prefix=`. |
| `npm ci --ignore-scripts --no-audit --no-fund` | `wt/sub` | 0 | **YES — emptied (`[]`)** | No (replaced with real dir) | Walks up to project root `wt` and wipes `main/node_modules`. |
| `npm ci --ignore-scripts --no-audit --no-fund --offline` (lockfile mismatch) | `wt` | 1 | No | Yes | Failed before reify emptied the directory. |
| `npm ci --dry-run --ignore-scripts --no-audit --no-fund` | `wt` | 0 | Changed (added `.package-lock.json` only; `MARKER.txt` and `fake-existing` kept) | Yes | Surprising side effect in npm 10.9.9: `--dry-run` still wrote `.package-lock.json` into the symlink target. |
| `npm install --ignore-scripts --no-audit --no-fund` | `wt` | 0 | No | No (replaced with real dir) | `npm warn reify Removing non-directory .../wt/node_modules`. |
| `npm install --force --ignore-scripts --no-audit --no-fund --offline` | `wt` | 0 | **YES — replaced (`MARKER.txt` and `fake-existing` deleted, replaced with `.package-lock.json` + `local-dep`)** | **Yes** | Mutated and deleted entries directly inside `main/node_modules` while keeping the symlink intact. |
| `npm install file:../local-pkg-2 --ignore-scripts --no-audit --no-fund` | `wt` | 0 | No | No (replaced with real dir) | `npm warn reify Removing non-directory .../wt/node_modules`. |
| `npm uninstall local-dep --ignore-scripts --no-audit --no-fund` | `wt` | 0 | No | No (removed; missing) | `npm warn reify Removing non-directory .../wt/node_modules`. |
| `npm prune --ignore-scripts --no-audit --no-fund` | `wt` | 0 | No | No (replaced with real dir) | `npm warn reify Removing non-directory .../wt/node_modules`. |
| `npm dedupe --ignore-scripts --no-audit --no-fund` | `wt` | 0 | No | No (replaced with real dir) | `npm warn reify Removing non-directory .../wt/node_modules`. |
| `npm update --ignore-scripts --no-audit --no-fund` | `wt` | 0 | No | No (replaced with real dir) | `npm warn reify Removing non-directory .../wt/node_modules`. |
| `npm install --dry-run --ignore-scripts --no-audit --no-fund` | `wt` | 0 | Changed (added `.package-lock.json` only; `MARKER.txt` and `fake-existing` kept) | Yes | Same npm 10.9.9 `--dry-run` side effect as `npm ci --dry-run`. |
| `pnpm install --ignore-scripts --offline` | `wt` | 0 | **YES — mutated (added `.modules.yaml`, `.pnpm`, `.pnpm-workspace-state-v1.json`, `local-dep`)** | **Yes** | Wrote pnpm metadata and packages directly into `main/node_modules`. |
| Control: `npm ci` with real `wt/node_modules` | `wt` | 0 | No (`main` untouched) | n/a (real dir) | Safe once the symlink is unlinked and replaced with a real directory. |

### 1 ms sampling trace during `npm ci`

```
symlink | main=["MARKER.txt","fake-existing"]
symlink | main=["fake-existing"]
symlink | main=[]
missing | main=[]
real-dir | main=[]
```

`npm ci` deletes the entries inside `main/node_modules` through the symlink **before** unlinking `wt/node_modules` and creating a real directory in `wt`. `main/node_modules` is left permanently empty (until something like `server/deps-sync.mjs` refills it). This directly reproduces the 11:16:55 AM ET incident.

By contrast, `server/deps-sync.mjs` (`merge` / `replaceEntry`) runs `npm ci` only in a disposable staging dir outside the repo and replaces each entry individually via temp-dir + `renameSync`, never emptying `node_modules`.

## N3 — Should `~/.vibesquad/runtime/node_modules` have its own copy?

**Yes (follow-up unit, no code change on this branch).** Today `server/runtime-dir.mjs:24` (`linkNodeModules`, called from `server/sync-runtime.mjs:657`) symlinks `~/.vibesquad/runtime/node_modules` straight to `/home/brimblebean/projects/VibeSquad/node_modules`, and `server/sync-runtime.mjs:1296` does the same for `--tip` build worktrees. Even with the N2 PATH shims in place, the shared folder can still be emptied or mutated by unshimmed callers (owner shell, scripts using `/usr/bin/npm`, `corepack`, or `node .../npm-cli.js`), Windows agents (where the POSIX shims are a no-op), `npm ci --dry-run` / `npm install --dry-run` (which wrote `.package-lock.json` in N1), or lockfile drift across worktrees (`server/sync-runtime.mjs:1300` already warns that another worktree can sync a different lock after releasing the dependency lock). The cost of giving the live runtime its own real `node_modules` is small: the folder is **147 MB** (232 GB free on `/`), and `server/deps-sync.mjs` (`ensureMainNodeModules`) already supports lockfile-stamped (`.vs-lock-sha256`), staged `npm ci` + atomic per-entry swap, so unchanged restarts skip the install entirely and only lockfile bumps pay the staged install/sync time. Giving `~/.vibesquad/runtime/node_modules` its own copy isolates the live server from all ~440 worktrees and any accidental install in main.

