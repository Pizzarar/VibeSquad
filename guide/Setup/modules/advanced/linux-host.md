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
- **At least one supported agent provider** ready on this host. For example, install and sign in to Claude Code or Antigravity (for Gemini).

### Clone, build, and start
Run these commands from your home directory if you plan to use the systemd example below.
```sh
git clone https://github.com/Pizzarar/VibeSquad.git
cd VibeSquad
npm install
cp teams.example.json teams.json
npm run build
node cli/vs.mjs install-shim
npm start
```

- `teams.json` defines your Squads and project folders. Edit it directly, or use **Settings → Projects → Add a project**.
- `node cli/vs.mjs install-shim` installs the `vs` command in your user-local bin directory. If the shell cannot find it, add the directory printed by the installer to your `PATH`.
- `npm start` starts the VibeSquad server and built-in runner on `http://localhost:4180` (`VIBESQUAD_PORT` overrides the port).

## macOS line
`macOS: use the same git/npm steps above (without systemd); see vibesquad-from-source.md` (UNVERIFIED: not tested on a Mac)

## Verify
Run these checks from the cloned `VibeSquad` folder.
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
curl -fsS http://localhost:4180/ >/dev/null && echo "OK"
```
Expected: `OK` (exit code 0).

Then **human check**: open `http://localhost:4180` in a browser on the host (or forward the port over SSH with `ssh -L 4180:localhost:4180 <user>@<host>`) and confirm the VibeSquad screen loads. The person says "done".

## First run (the human's steps)
Same as [core/vibesquad.md](../core/vibesquad.md) from the provider check onward: check your provider under **Settings → Models & Providers**, then add or configure your Squad folders.

## Optional: systemd user service
To keep VibeSquad running in the background and start it on boot without an interactive login session, save `vibesquad.service` in your user systemd unit directory (UNVERIFIED: not tested in a clean-room Linux install):

```ini
[Unit]
Description=VibeSquad Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/VibeSquad
ExecStart=/usr/bin/env npm start
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
```

Replace `WorkingDirectory` with the full path to your checkout if you cloned elsewhere. Enable and start the service, then enable user lingering so it stays up after you log out.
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
VibeSquad listens only on the same machine by default. To reach a Linux host from your phone, laptop, or desktop app over HTTPS on a trusted LAN or meshnet:

- Enable remote access and pairing following [Settings — Remote Control](../../../Reference/Settings.md#remote-control) and [Settings — LAN access](../../../Reference/Settings.md#lan-access).
- On a headless host over SSH, run `vs pair` (as your own user, outside any agent shell) to create a pairing link and a terminal QR code. If direct pairing is unavailable, the command can offer a relay link. Manage paired devices with `vs devices list` and `vs devices revoke <id|--all>`.

## Gotchas
- **Service `PATH`:** `systemd --user` starts with a minimal `PATH`. If `node`, `npm`, or your AI provider CLIs are installed in a user-local bin directory or via `nvm` or `fnm`, add an explicit `Environment=PATH=...` line to the `[Service]` block (or set an absolute path for `ExecStart`).
- **Update flow:** after `git pull`, run `npm install` (if dependencies changed) and `npm run build` (which runs `server/sync-runtime.mjs` and reports whether a `frontend-reload`, `runner-restart`, or `server-restart` is needed). See [vibesquad-from-source.md](vibesquad-from-source.md) for `Live-Needs:` details.
- **Owner vs. agent shells:** the runner injects `VS_AGENT_ID` and `VS_AGENT_TOKEN` into agent shells. Run owner commands (`vs pair`, `vs devices`, `vs restart`) from your own shell with those variables unset.
- **Port conflict:** do not run two VibeSquad instances on the same `VIBESQUAD_PORT` (default `4180`).
- **Keep loopback by default:** only enable LAN or meshnet access on a network you trust, and never share pairing codes or real CA fingerprints.
