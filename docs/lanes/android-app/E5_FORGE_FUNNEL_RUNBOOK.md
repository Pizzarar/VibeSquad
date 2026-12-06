# E5 Forge Funnel runbook (owner steps)

Goal: reach VibeSquad from a work PC browser (no VPN, no Meshnet) through a relay on Forge, exposed with Tailscale Funnel. Everything that matters stays end-to-end encrypted; the relay only forwards opaque frames. Background: `E5_THREAT_MODEL.md` §12, plan `docs/PLAN_E5_RELAY_FINISH_1460.md`.

**Agents never run these steps.** You run them on Forge. Placeholders: `<repo>` = your VibeSquad checkout, `<forge>.ts.net` = the Funnel name Tailscale gives Forge, `<hostId>` = the id from step 4.

## 0. Gate: do not turn on Funnel early
Do steps 1-6 (everything local to Forge, nothing public) at any time. **Do not do step 7 (Funnel) until** the relay server (`unit-and-e5-relay-server`) and the browser client (`unit-and-e5-client-ui`) are merged to `master`, and the Tier A security review of both has passed. Funnel is what makes the relay reachable from the whole internet; before that review there is no reason to.

Pull the merged code first: `cd <repo> && git pull`.

## 1. Install and start tailscaled
```
curl -fsSL https://tailscale.com/install.sh | sh
sudo systemctl enable --now tailscaled
```
(Skip the first line if `tailscale version` already works.) Expect `tailscaled` active: `systemctl is-active tailscaled` prints `active`.

Undo: `sudo systemctl disable --now tailscaled`.

## 2. Join the tailnet without touching NordVPN Meshnet
```
sudo tailscale up --accept-dns=false --accept-routes=false
```
`--accept-dns=false` stops Tailscale replacing your DNS; `--accept-routes=false` stops it installing other nodes' routes. Together they leave Meshnet's NordLynx routing and DNS alone. Open the login URL it prints in a browser and sign in.

Check Meshnet still works (do this before and after, compare):
```
ip route                      # the NordLynx / meshnet routes are still there
ping -c 3 <a-meshnet-peer-name-or-ip>
curl -sS -m 5 -o /dev/null -w "%{http_code}\n" https://<a-meshnet-peer-name>:<port>/   # if that peer serves something
tailscale status              # Forge is listed and online
```
Expect: replies from the Meshnet peer exactly as before. If Meshnet breaks, undo with `sudo tailscale down` and tell the lane lead.

Undo: `sudo tailscale down` (stops), `sudo tailscale logout` (leaves the tailnet).

## 3. Build the static browser client
```
cd <repo>
npm ci
npx vite build --mode remote
ls dist-remote/index.html dist-remote/sri-manifest.json
grep -c 'integrity="sha384-' dist-remote/index.html
```
Expect both files to exist and the grep count to be at least 2 (script + stylesheet). Rebuild this after every `git pull` that changes `src/`.

## 4. Get the host id
```
cd <repo>
vs host-key show --json
```
Copy the `"hostId"` value (a long base64url string) — that is `<hostId>`. If it prints `"hostId":null`, no host key exists yet: run `vs host-key rotate --keep-devices` once to create one (no devices are revoked because none depend on it yet), then show again. The private key never leaves `~/.vibesquad`; only the id is given to the relay.

## 5. Run the relay as a systemd user service (loopback only)
Create `~/.config/systemd/user/vs-relay.service` (replace `<repo>` and `<hostId>`; use the real absolute path to node from `command -v node`):
```
[Unit]
Description=VibeSquad zero-knowledge relay (E5)
After=network-online.target

[Service]
WorkingDirectory=<repo>
Environment=VS_RELAY_HOST=127.0.0.1
Environment=VS_RELAY_PORT=4185
Environment=VS_RELAY_ALLOWED_HOST_ID=<hostId>
Environment=VS_RELAY_STATIC_DIR=<repo>/dist-remote
Environment=VS_RELAY_TRUST_PROXY=1
ExecStart=/usr/bin/node server/relay-server.mjs
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```
Notes: the relay refuses to start on anything but loopback (`127.0.0.1`, `::1`, `localhost`), so do not try `0.0.0.0`. `VS_RELAY_ALLOWED_HOST_ID` makes it serve only your host; if you leave it empty it relays for any host id, which you do not want on a public name. `VS_RELAY_TRUST_PROXY=1` (default) makes it read the visitor address Funnel puts in `X-Forwarded-For`.

Start it:
```
systemctl --user daemon-reload
systemctl --user enable --now vs-relay
journalctl --user -u vs-relay -n 20 --no-pager
```
Expect a line like `[relay] listening on http://127.0.0.1:4185 (allowlist on, trustProxy on)`. The log never contains payloads or tokens.

**Verify before any Funnel step:**
```
curl -I http://127.0.0.1:4185/
```
Expect `HTTP/1.1 200`, and in the headers: `Content-Security-Policy: default-src 'self'; connect-src 'self' wss:; ...`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`. A `503 ... not built` means step 3 was skipped. Also confirm it is not listening publicly: `ss -ltnp | grep 4185` must show `127.0.0.1:4185`, not `0.0.0.0` or `*`.

Undo: `systemctl --user disable --now vs-relay`.

## 6. Point VibeSquad at the relay (settings only, still not public)
You can do this now or right after step 7; the host just keeps retrying until the relay answers. Edit `~/.vibesquad/settings.json` by hand (it is never settable over HTTP) and add, keeping the other keys:
```
"relay": { "endpoint": "wss://<forge>.ts.net/ws" }
```
The endpoint must be exactly `wss://<forge>.ts.net/ws`: the browser pairing link (`https://<forge>.ts.net/pair#...`) is only built for that exact shape. Then restart the VibeSquad server (your usual way, e.g. `vs restart`). The Host pill should show the relay once connected.

Undo: remove the `"relay"` key and restart; the relay is off by default.

## 7. Turn on Funnel (only after the gate in step 0)
1. In the Tailscale admin console (https://login.tailscale.com/admin): enable **HTTPS certificates** (DNS page) if asked, and allow **Funnel** for Forge (Access controls: the `funnel` node attribute; the console's "Enable Funnel" prompt does this).
2. On Forge:
```
sudo tailscale funnel --bg 4185
tailscale funnel status
```
Expect `https://<forge>.ts.net` listed with "Funnel on" proxying to `http://127.0.0.1:4185`. (Funnel only offers ports 443, 8443, 10000; the default 443 is what you want.)
3. From any network (a phone on mobile data is fine): `curl -I https://<forge>.ts.net/` returns the same headers as step 5.

**Check that Funnel sends `X-Forwarded-For`.** The relay limits each visitor address (default 8 concurrent connections and 30 new WebSocket upgrades per minute per address). Plain HTTP requests (`GET /`, `GET /pair`) are neither logged to `journalctl` nor counted toward the 30/min limit — only `/ws` WebSocket upgrades are. If Funnel did not pass the visitor address, every visitor would look like `127.0.0.1` and share one limit. Test from one outside network by running 31 `/ws` upgrade requests within a minute:
```
for i in $(seq 1 31); do
  curl --http1.1 -s -m 1 -o /dev/null -w "%{http_code}\n" \
    -H "Connection: Upgrade" -H "Upgrade: websocket" \
    -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: $(openssl rand -base64 16)" \
    "https://<forge>.ts.net/ws?hostId=<hostId>&role=client"
done
```
Expect `101` on the first 30 and `429` on the 31st, and a matching `[relay] ws-rejected status=429 reason=ip-rate` line in `journalctl --user -u vs-relay -n 20 --no-pager`. Immediately run one upgrade request (or open a pairing link in a browser) from a second network (for example, a phone on mobile data): it should still succeed (`101` / browser connects) instead of getting `429`. If the second network is refused with `429` too, Funnel is not sending `X-Forwarded-For`. In that case: stop (step "Off" below), and tell the lane lead — do not raise the limits. The relay still works, but one noisy visitor can lock out everyone.

**Turn Funnel off** (any time, takes effect immediately):
```
sudo tailscale funnel --https=443 off
```
or remove everything: `sudo tailscale funnel reset` (and `sudo tailscale serve reset` if you also used Serve). `tailscale funnel status` should then say no serve config. The relay keeps listening on loopback only.

## 8. End-to-end smoke test
1. On the phone (VibeSquad app, already paired on LAN/Meshnet): open `⋯` → Pair a device, mint a code. Copy the relay link (the `https://<forge>.ts.net/pair#hostId=...&code=...` one, not the APK `vibesquad://` one).
2. Send that link to the work PC (note: it contains a one-time code; it expires and burns on use) and open it in the work PC browser. The address bar fragment is stripped right after the page loads (expected).
3. The browser shows it is waiting for approval. On the phone, approve the pending device.
4. The browser should show your live squads. Open a chat, send a message, watch it stream.
5. Revoke: on the phone (or `vs devices revoke <id>` on Forge) revoke the work PC device. Within about a second the browser must drop back to the pairing screen and any further action must fail. If it keeps working, revoke again and report it as a bug: it is a security failure.

## 9. Troubleshooting
| Symptom | Cause / fix |
|---|---|
| Journal: `[relay] host-auth-failed role=host` (WS close `1008` `host proof failed`), or the Host pill never connects | The relay challenges the host to prove it owns the key for `<hostId>`. Confirm `VS_RELAY_ALLOWED_HOST_ID` in `vs-relay.service` matches `vs host-key show --json` and that VibeSquad is running with the relay endpoint set. After editing `vs-relay.service`, run `systemctl --user daemon-reload && systemctl --user restart vs-relay`. |
| `403` on `/ws` — journal: `[relay] ws-rejected role=host status=403 reason=host-not-allowed` (or `role=client`) | Allowlist mismatch: rejected before the challenge because the `hostId` from the host or link differs from `VS_RELAY_ALLOWED_HOST_ID` (usually after rotating the host key). Update `VS_RELAY_ALLOWED_HOST_ID` in `vs-relay.service`, run `systemctl --user daemon-reload && systemctl --user restart vs-relay`, and mint fresh pairing links if the key changed. |
| WebSocket closes `1009` | A message exceeded the ~1.4 MiB wire cap (records are 1 MiB) or the per-message WebSocket fragment cap (over-fragmented frames). Uploads above 1 MiB are not supported yet; send a smaller file, or check for a client/proxy splitting messages into too many fragments. |
| `429` on `/ws` — journal: `[relay] ws-rejected status=429 reason=ip-rate` or `[relay] ws-rejected role=client status=429 reason=ip-concurrent` | Per-address `/ws` upgrade limit hit (8 concurrent, 30 per minute). Wait a minute. If everyone hits it at once, see the `X-Forwarded-For` check in step 7. |
| `404` for an image, font or `.js` | The relay serves only `/`, `/pair`, `/assets/*`, `fonts/`, `office/`, `ui/` and top-level image/icon/`manifest.webmanifest` files, never `sw.js`. Rebuild (step 3) so `dist-remote/` matches the code, then restart the relay. |
| `503 Relay client is not built` | `dist-remote/index.html` missing: step 3, and check `VS_RELAY_STATIC_DIR`. |
| Relay won't start: "binds loopback only" | `VS_RELAY_HOST` is not a loopback address. Remove it. |
| Rotated the host key (`vs host-key rotate`) | The id changes. Every paired device is revoked unless you used `--keep-devices`, old links stop working, and the relay refuses the new key. Update `VS_RELAY_ALLOWED_HOST_ID` to the new `<hostId>`, `systemctl --user daemon-reload && systemctl --user restart vs-relay`, then mint fresh pairing links. |
| Meshnet stopped working after step 2 | `sudo tailscale down`, compare `ip route` with your notes, tell the lane lead. Do not re-run with `--accept-dns` or `--accept-routes`. |
