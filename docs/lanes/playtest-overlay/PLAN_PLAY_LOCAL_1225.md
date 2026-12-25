# PLAN: Play Local & Live Remote Bridge (12-25)

Follow-up to `godot/play-local/` (Windows launcher for local Godot + remote VibeSquad on the forge).
No code in this doc. Everything starts from the owner's PC and connects outwards (its ports 22, 3389, 5985 are closed).

## What I checked
- `src-tauri/src/lib.rs:1-26`: Android-only `run()` + one config test; desktop lives in `src-tauri/src/main.rs`.
- `src-tauri/Cargo.toml`: no `tauri-plugin-shell`, `tauri-plugin-fs`, or `tauri-plugin-dialog`.
- `src-tauri/capabilities/default.json:1-11`: only `core:default`, `notification:default`, `deep-link:default` for `main`.
- `src-tauri/tauri.conf.json:10-25,53-59`: `main` loads the local axum loopback proxy (`http://127.0.0.1:<port>/`); auto-updater is configured via `tauri-plugin-updater`.
- `src-tauri/src/main.rs:3002-3113,3206-3217`: boot redirects through `/__desktop/boot?k=<key>` and sets the `HttpOnly; SameSite=Strict` `vs_desktop` cookie. `guard_local_request` blocks foreign `Host`/`Origin`/cross-site requests and requires that cookie.
- `src-tauri/src/main.rs:731-734`: remote CAs are already pinned under `config_dir()/trusted-cas/`.
- `cli/vs.mjs:789-792` (`vs version preview`): builds/serves web branches on forge `127.0.0.1` and registers playable versions at their SHA.
- `cli/remote.mjs:1-30` (`vs remote`): SSH-push only; cannot reach this PC.
- `docs/lanes/playtest-overlay/PLAN_V1_1_ROLE.md` & `server/auth.mjs:24-27`: `owner-playtest` device role (report/thread only, pinned HTTPS, never owner proof).
- `docs/lanes/playtest-overlay/BRIDGE_SPIKE.md:10-49,64-84`: `godot-mcp-runtime` (`McpBridge`) binds `127.0.0.1` only, uses 4-byte BE length + JSON, 32-hex session token is an accident guard only, `run_script` executes arbitrary GDScript, and attach edits tracked `project.godot`.

## (a) "Play on this PC" button in VibeSquad

### Current capability & trust boundary
- A random external web page **cannot** call `/__desktop/*` (`check_local_request` + `vs_desktop` cookie block it).
- However, when paired to a remote VS host, that host's frontend JS is proxied through `http://127.0.0.1:<port>` with the `vs_desktop` cookie (`main.rs:3091-3113`). **A remote VS page can call `/__desktop/*`.**
- Therefore, JS must never gain `tauri-plugin-shell` or pass a program path, command line, repo URL, or download URL.

### What must change
1. **Desktop app (`src-tauri/src/main.rs`)**: add `POST /__desktop/play-local` (and `GET /__desktop/play-local/status` + `POST /__desktop/play-local/stop`).
   - Accept only `{ gameId, branch }` (strict regexes matching `godot/play-local/play-local.ps1`; no path, args, URL, or shell flags).
   - Resolve `gameId` against a **local-only allowlist** (`games.json` shipped with the launcher / `%USERPROFILE%\.vibesquad\play-local.json`), never from the request body.
   - Load `play-local.ps1` **exclusively from the installed app's read-only resource directory** (shipped and updated with the desktop app) — **never** from the cloned game copy, repo checkout, or any writable path.
   - Spawn that installed `play-local.ps1` directly via `std::process::Command` with fixed argv (`-Game`, `-Branch`, `-ServerUrl`, `-NoPause`), no `cmd /c` shell, and track one child handle so Stop closes it cleanly.
   - Pre-fill `ServerUrl` from `cfg.server_host` when remote (the PC is already paired to it), while keeping `vs_playtest` pairing separate with the least-privilege `owner-playtest` role.
   - **Require a native confirmation on every launch showing the exact game, branch, and commit SHA** — **or** allow skipping the prompt only for branches on a locally stored **owner-pinned branch list** (never writable by the remote web page). New game clones and Godot downloads also require native confirmation so a compromised remote page cannot silently run unreviewed code, download binaries, or write to disk.
2. **Web UI**: add a "Play on this PC" button on version/branch cards (alongside `vs version preview` badges). Detect desktop availability via existing `GET /__desktop/status` (same pattern as `src/notifications.tsx:60`). When unavailable (browser/phone), hide or explain it needs the Windows app.
3. **Reuse**: bundle `godot/play-local/` inside the installed desktop app as the single implementation of Godot discovery/checksum/clone/`override.cfg`/launch (never executing a script from the game copy or a writable folder); reuse `vs version list`/`preview` metadata for `{ gameId, branch, sha }`, existing `/__desktop/*` cookie auth, and existing `owner-playtest` pairing.

### New app release?
- **Yes.** `/__desktop/play-local` is compiled Rust in `src-tauri/src/main.rs`, so it requires a new Windows desktop release (via Release Desk, delivered through `tauri-plugin-updater`). No new Tauri plugin or `capabilities/default.json` permission is needed.

## (b) Agents on the forge seeing & driving the game live (outbound-only)

Off by default. The game's PC always dials out over TLS pinned to the forge's existing VS CA (`trusted-cas/` / `playtest-ca.crt`).

### Options compared

| Option | How it works | Who can connect | What agents can run | Visibility & kill switch | Effort / Risk |
|---|---|---|---|---|---|
| **1. Outbound SSH reverse tunnel** (`ssh -N -R`) | Launcher spawns `ssh -R` forwarding forge loopback to PC's `McpBridge` port | Anything on forge that can reach the forwarded port + read the session token | Full `godot-mcp-runtime`, incl. arbitrary `run_script` (code exec in game) | Console window only; no VS UI banner or per-call audit | Low build, high ops/security cost (needs SSH key on forge; bypasses VS auth/audit; `project.godot` mutation) |
| **2. Outbound WSS tunnel to `McpBridge`** | Local helper dials `wss://<forge>/__vibesquad/playtest/bridge` and relays framed JSON to `127.0.0.1:<bridgePort>` | Only Forge agents with a short-lived, owner-minted `bridge-session` lease (single `teamId`, TTL) | Full `godot-mcp-runtime`, incl. arbitrary `run_script` | Dock + desktop tray banner (`LIVE: <agent> · STOP`) + audit log + instant WSS close | Medium build; high blast radius whenever `run_script` is enabled |
| **3. Structured verbs over outbound WSS (`VSPlaytest`)** | `vs_playtest` (or tiny sidecar reusing `transport.gd` TLS pin) dials `wss://<forge>/__vibesquad/playtest/live` | Same owner-minted `bridge-session` lease; `owner-playtest` token alone cannot open it | **Allowlist only**: `screenshot`, `get_ui_elements`, `input`, `state`, `seed`, `cheats`, `cheat`, `pause` — **no `run_script`**, no file/shell access | Same dock + desktop tray banner, hotkey stop, TTL auto-expiry, per-action log | Medium build, lowest blast radius; less flexible than `run_script` (no ad-hoc node poking) |

### Security controls (required for Option 2 or 3)
- **Off by default**: requires explicit opt-in (`liveBridgeEnabled: false` default) plus a fresh owner click per session (never persistent auto-accept).
- **Separate lease, not `owner-playtest`**: pairing a device for bug reports (`owner-playtest`) must **never** authorize live control. Mint a one-session, single-team, short-TTL (e.g. 30 min) bridge token; revoke immediately on Stop or game exit.
- **No `run_script` by default**: arbitrary GDScript can read/write user files and spawn processes with the owner's Windows privileges.
- **Always visible & instant off**: persistent indicator in both the F4 dock (`LIVE · <agent> · STOP`) and Windows app header/tray, plus a global stop hotkey (`Ctrl+Shift+F4`) that drops the socket and clears the lease.

### Recommendation
- **Start with Option 3** (structured allowlisted verbs over outbound WSS using the existing pinned VS CA), coordinated with the `efi-playtest-refresh` work so `vs_playtest` stays the single game-side component.
- Add **Option 2** only later as an explicitly separate, loudly badged **"Dev Script Mode"** toggle (time-boxed per session, per-call audit log) if structured verbs plus `VSPlaytestAdapter` cheats prove too narrow.
- Skip **Option 1**: it adds SSH key management and bypasses VibeSquad's auth, visibility, and kill switch.

## Suggested sequence
1. Owner tries `godot/play-local/play-local.cmd` manually on the Windows PC first (validates Godot, git, `override.cfg`, and `owner-playtest` pairing).
2. Add `/__desktop/play-local` + "Play on this PC" button (small desktop release via Release Desk; security review on allowlist, installed-app script path, and per-launch branch+commit confirmation / owner-pinned branch list).
3. Design & build Option 3 outbound WSS live-control lease (Tier A security review before enabling).
4. Re-evaluate whether Option 2 ("Dev Script Mode") is even needed after Option 3 sees real use.
