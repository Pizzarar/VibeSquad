---
id: linux-host
group: advanced
level: 2
method: git
winget_id: n/a
verified: UNVERIFIED (derived from package.json, cli/vs.mjs, and README.md on 2026-12-01; not run on a fresh Linux host)
licence: free
size: large
---

# Advanced: Linux host (headless / systemd)

## When you want this
When you want to run VibeSquad on a Linux machine — such as an always-on home server, workstation, or headless box managed over SSH — directly from source. VibeSquad's agent runner is built in (no separate daemon to install), and the server serves the web UI on port `4180` by default.

## Install (Linux)

### Prerequisites
- **Node.js 22+** (`node --version` prints `v22` or higher)
- **git**
- **At least one supported agent CLI** (Claude Code, Gemini, Codex, or OpenCode) installed and signed in on this host

### Clone, build, and start
```sh
git clone https://github.com/Pizzarar/VibeSquad.git ~/tools/vibesquad
cd ~/tools/vibesquad
npm install
cp teams.example.json teams.json
npm run build
node cli/vs.mjs install-shim
npm start
```

- `teams.json` defines your squads and project folders. Edit it directly, or add squads later in the UI (**⚙ SETTINGS**, **Team** tab).
- `node cli/vs.mjs install-shim` writes the `vs` CLI shim into `~/.local/bin`. Make sure `~/.local/bin` is on your `PATH`.
- `npm start` starts the VibeSquad server and built-in runner on `http://127.0.0.1:4180` (`VIBESQUAD_PORT` overrides the port).

## macOS line
`macOS: use the same git/npm steps above (without systemd); see vibesquad-from-source.md` (UNVERIFIED: not tested on a Mac)

## Verify
From `~/tools/vibesquad` (or any shell once `~/.local/bin` is on `PATH`):
```sh
node --version
```
Expected: `v22` or higher.

```sh
node cli/vs.mjs --help
```
Expected: the `vs` usage text prints without an error.

With the server running:
```sh
curl -fsS http://127.0.0.1:4180/ >/dev/null && echo "OK"
```
Expected: `OK` (exit code 0).

Then **human check**: open `http://127.0.0.1:4180` in a browser on the host (or forward the port over SSH with `ssh -L 4180:127.0.0.1:4180 <user>@<host>`) and confirm the VibeSquad screen loads. The person says "done".

## First run (the human's steps)
Same as [core/vibesquad.md](../core/vibesquad.md) from the provider check onward: confirm your signed-in provider under **⚙ SETTINGS → Runner & Providers**, then add or configure your squad folders.

## Optional: systemd user service
To keep VibeSquad running in the background and start it on boot without an interactive login session, create `~/.config/systemd/user/vibesquad.service` (UNVERIFIED: not tested in a clean-room Linux install):

```ini
[Unit]
Description=VibeSquad Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/tools/vibesquad
ExecStart=/usr/bin/env npm start
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
```

Enable and start the service, and enable user lingering so it stays up after you log out:
```sh
systemctl --user daemon-reload
systemctl --user enable --now vibesquad
loginctl enable-linger
```

Check status and logs with:
```sh
systemctl --user status vibesquad
journalctl --user -u vibesquad -f
```

## Optional: remote access (LAN / meshnet / HTTPS)
VibeSquad binds to `127.0.0.1` (loopback only) by default. To reach a Linux host from your phone, laptop, or desktop app over HTTPS on a trusted LAN or meshnet:

- Enable remote access and pairing following [Settings — Remote Control](../../../Reference/Settings.md#remote-control) and [Settings — LAN access](../../../Reference/Settings.md#lan-access).
- On a headless host over SSH, run `vs pair` (as your own user, outside any agent shell) to mint a 6-digit pairing code, pairing URL, CA SHA-256 fingerprint, and terminal QR code. Manage paired devices with `vs devices list` and `vs devices revoke <id|--all>`.

## Gotchas
- **Service `PATH`:** `systemd --user` starts with a minimal `PATH`. If `node`, `npm`, or your AI provider CLIs are installed via `nvm`, `fnm`, or `~/.local/bin`, add an explicit `Environment=PATH=...` line to the `[Service]` block (or use absolute paths under `%h/...`).
- **Update flow:** after `git pull`, run `npm install` (if dependencies changed) and `npm run build` (which runs `server/sync-runtime.mjs` and reports whether a `frontend-reload`, `runner-restart`, or `server-restart` is needed). See [vibesquad-from-source.md](vibesquad-from-source.md) for `Live-Needs:` details.
- **Owner vs. agent shells:** the runner injects `VS_AGENT_ID` and `VS_AGENT_TOKEN` into agent shells. Run owner commands (`vs pair`, `vs devices`, `vs restart`) from your own shell with those variables unset.
- **Port conflict:** do not run two VibeSquad instances on the same `VIBESQUAD_PORT` (default `4180`).
- **Keep loopback by default:** only enable LAN or meshnet access on a network you trust, and never share pairing codes or real CA fingerprints.
