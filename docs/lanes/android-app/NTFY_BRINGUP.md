# ntfy Bring-Up Runbook (`unit-and-native-push` / U2)

Owner/host bring-up steps for self-hosted `ntfy` over Meshnet (updated for Addenda A & B UnifiedPush endpoint flow).
**Nothing in this document has been executed yet** — native push stays off (`VS_NATIVE_PUSH` unset) until the owner brings up `ntfy` and installs a signed APK.

Limits: no public ports, no new cloud accounts, no secrets/tokens/endpoints in git or logs.

## Host Setup (Meshnet IP Only)

1. **Install `ntfy` on the host** — **not run yet**
   - Install the official `ntfy` binary/package from https://docs.ntfy.sh/install/ on the VibeSquad host.
   - Do not expose it on `0.0.0.0` or open any router/firewall port to the public internet.

2. **Bind `ntfy` to the host's Meshnet IP only + deny-all auth** — **not run yet**
   - Create `/etc/ntfy/server.yml` (or user-scoped config) with:
     ```yaml
     base-url: "https://<meshnet-ip-or-host>:8443"
     listen-http: "-"                    # Disable default :80 all-interfaces listener (or bind strictly to <meshnet-ip>:<port>)
     listen-https: "<meshnet-ip>:8443"   # Meshnet IP ONLY — never 0.0.0.0
     cert-file: "<path-to-vs-or-meshnet-cert.pem>"
     key-file: "<path-to-vs-or-meshnet-key.pem>"
     auth-file: "/var/lib/ntfy/user.db"
     auth-default-access: "deny-all"
     enable-login: false
     behind-proxy: false
     ```
   - Confirm with `ss -tlnp` (or OS equivalent) that `ntfy` listens **only** on the Meshnet interface IP, not `0.0.0.0`, `[::]`, or public LAN interfaces.

3. **Create server-only publish user & token (write-only on `up*`)** — **not run yet**
   - Create a dedicated VibeSquad server user with no admin privileges, allowed to publish only to UnifiedPush (`up*`) topics:
     ```sh
     ntfy user add --ignore-exists vs-publisher
     ntfy access vs-publisher "up*" write-only
     ntfy token add vs-publisher
     ```
   - `ntfy` ACLs match the topic path (`up*`); the `?up=1` UnifiedPush query parameter on endpoint URLs only flags UnifiedPush publish handling (disabling Firebase forwarding and enabling binary/base64 auto-detection per `docs.ntfy.sh`) and does not require separate ACL rules.
   - Keep this token **server-only**. Never copy it to phones, git, logs, or issue cards.

4. **Create `ntfy` app subscriber user & token (read-only on `up*`)** — **not run yet**
   - VibeSquad no longer mints per-device topics or read tokens. Instead, the `ntfy` Android app acts as the UnifiedPush distributor and creates `up*` topics on this server.
   - Create a read/subscribe user (or one per phone) scoped strictly to `up*` (default access remains `deny-all`):
     ```sh
     ntfy user add --ignore-exists vs-subscriber
     ntfy access vs-subscriber "up*" read-only
     ntfy token add vs-subscriber
     ```
   - Give this subscriber token only to the `ntfy` app on the owner's paired phone (never commit to git or log it).
   - When a paired device is unpaired/revoked, VibeSquad automatically deletes its stored UnifiedPush endpoint from `~/.vibesquad/push-native.json`. If using per-phone subscriber users, also delete the user in `ntfy`:
     ```sh
     ntfy user del "vs-subscriber-<short-label>"
     ```

5. **Configure VibeSquad env vars (or 0600 config file) and enable flag** — **not run yet**
   - Set in the VibeSquad server environment (never in tracked `.env` files):
     ```sh
     VS_NTFY_URL="https://<meshnet-ip-or-host>:8443"
     VS_NTFY_PUBLISH_TOKEN="<tk_server_publish_token>"
     VS_NATIVE_PUSH="1"
     ```
   - Alternative: store `ntfy.baseUrl` and `ntfy.publishToken` in `~/.vibesquad/push-native.json` (file mode `0600`). Environment variables take precedence over the file.
   - `VS_NTFY_URL` must be the bare origin (`https://<meshnet-ip-or-host>[:port]`, no path prefix — e.g. a sub-path like `/sub` is not supported because endpoints must sit at the root `/up…`). `http:` is accepted only for loopback local tests.
   - `ntfyBase` is matched on origin; use ASCII/punycode hostnames in UnifiedPush endpoints (raw non-ASCII IDN hosts are rejected by both server and app).
   - Unset `VS_NTFY_URL` or `VS_NTFY_PUBLISH_TOKEN` = zero publishes (safe no-op).
   - Unset `VS_NATIVE_PUSH` (or set to anything other than `1`) = routes return `404 {"error":"NATIVE_PUSH_OFF"}` and zero publishes occur.

## Phone & Watch Setup

6. **Install `ntfy` app on Android phone** — **not run yet**
   - Install the official `ntfy` app (UnifiedPush distributor) on the phone.
   - Configure the self-hosted server URL (`https://<meshnet-ip-or-host>:8443`) using the `vs-subscriber` token from step 4.
   - Trust the VibeSquad/Meshnet CA if using a private certificate.
   - When VibeSquad registers with UnifiedPush, the app sends its distributor endpoint to `POST /__vibesquad/push/native/endpoint` over paired TLS (and clears it via `DELETE /__vibesquad/push/native/endpoint` on unregister/forget).
   - Note: in instant-delivery mode over Meshnet, `ntfy` displays its own persistent notification, and delivery pauses if the Meshnet VPN is disconnected.

7. **Disable battery sleeping for `ntfy` and VibeSquad** — **not run yet**
   - Android Settings -> Battery -> Background usage limits -> **Never sleeping apps**: add both **`ntfy`** and **VibeSquad**.

8. **Enable Galaxy Watch 5 notification mirroring** — **not run yet**
   - Open **Galaxy Wearable** -> Notifications -> App notifications -> toggle **VibeSquad ON**.
   - Confirm no watch app is installed; Wear OS mirrors phone `NotificationCompat` alerts directly.

## Verification

9. **End-to-end smoke check (after release-signed APK exists)** — **not run yet**
   - Verify `GET /__vibesquad/push/native/config` returns `401` unpaired, `403` loopback/read-only/tester, and `200 { enabled: true, ntfyBase }` for a paired owner phone (with `Cache-Control: no-store`, no `topic` or `readToken`).
   - Verify `POST /__vibesquad/push/native/endpoint` accepts canonical `https://<ntfyBase-origin>/up<id>` and `https://<ntfyBase-origin>/up<id>?up=1` (topic matching `^/up[A-Za-z0-9_-]{1,126}$`, storing and publishing the canonical form including `?up=1` if present), and rejects wrong origin, `http:`, multi-segment paths, non-`up*` topics, queries other than `up=1`, userinfo, fragment, and non-canonical raw URLs (e.g. trailing `?`, uppercase scheme/host, explicit `:443`).
   - Verify `DELETE /__vibesquad/push/native/endpoint` (and `POST` `{ endpoint: null }`) clears the calling device's endpoint.
   - Trigger an agent `needs-you` / permission transition and confirm `ntfy` delivers only `{"v":1,"type":"ping"}` (no `cardId`, title, or body).
   - Confirm locking/waking phone + Galaxy Watch 5 mirroring, Approve auth prompt, Not now, Reply, and `setDismissalId` sync on hardware.
