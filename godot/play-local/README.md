# VibeSquad Play Local (Windows)

Double-click `play-local.cmd` to run a game locally in Godot on your Windows PC and connect its `vs_playtest` dock back to your VibeSquad server (for example, on the forge over Meshnet).

No admin rights required. Everything the launcher downloads stays inside this folder:
- `engines\<version>\` — portable Godot download (checked against the official SHA-512 before unpacking)
- `games\<id>\repo\` — separate git clone owned by this launcher (never touches any copy you already have)
- `local-settings.json` — your VibeSquad address, game repo addresses, and optional overrides (gitignored, asked once)

## First run
1. Make sure **Git for Windows** is installed and signed in to GitHub (Git Credential Manager or `gh auth login`).
2. Double-click `play-local.cmd`.
3. Paste your VibeSquad `https://<host>:<port>` address when asked once (from **Pair Device → Playtest** in VibeSquad), and paste the game's Git repository address when asked once (e.g. `https://github.com/your-name/your-game.git` or `git@github.com:your-name/your-game.git`). Both are saved to `local-settings.json` (for example `"gameRepos": { "my-game": "https://github.com/your-name/your-game.git" }`). An existing launcher clone under `games\<id>\repo\` keeps working automatically with no question and no re-clone: its `origin` address is saved to `local-settings.json`.
4. If the right Godot version isn't already installed, the launcher prints the exact official GitHub release URL and SHA-512 checksum and downloads it only after you press **Y**.
5. It clones the game into `games\efi\repo\`, imports assets on the first run, writes a local `override.cfg` (excluded via `.git/info/exclude`), and opens the game in a window.
6. Press **F4** in-game to pair with a 6-digit Playtest code from VibeSquad, and **F3** to report bugs.

## Options
Pass options to `play-local.cmd` (or `play-local.ps1`):
- `-Game <id>` — game entry from `games.json` (default: `efi`)
- `-Branch <name>` — git branch to play (default: `gameBranches.<id>` in `local-settings.json`, else `defaultBranch` in `games.json`)
- `-ServerUrl https://<host>:<port>` — override VibeSquad address for this run
- `-GodotPath C:\path\to\Godot.exe` — override Godot binary for this run

To add another game, add an entry under `"games"` in `games.json` with its `defaultBranch`, `godotVersion`, `godotDownloadUrl`, and official pinned `godotSha512`. Leave `repoUrl` empty in tracked `games.json` for private repositories (enter it once on first run or set `"gameRepos": { "my-game": "https://github.com/your-name/your-game.git" }` in `local-settings.json`).
