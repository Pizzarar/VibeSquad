# ntfy Bring-Up Runbook (`unit-and-native-push` / U2)

Owner/host bring-up steps for self-hosted `ntfy` over Meshnet.
**Nothing in this document has been executed yet** — native push stays off (`VS_NATIVE_PUSH` unset) until the owner brings up `ntfy` and installs a signed APK.

Limits: no public ports, no new cloud accounts, no secrets/tokens/topics in git or logs.

## Host Setup (Meshnet IP Only)

1. **Install `ntfy` on the host** — **not run yet**
   - Install the official `ntfy` binary/package from https://docs.ntfy.sh/install/ on the VibeSquad host.
   - Do not expose it on `0.0.0.0` or open any router/firewall port to the public internet.

2. **Bind `ntfy` to the host's Meshnet IP only + deny-all auth** — **not run yet**
   - Create `/etc/ntfy/server.yml` (or user-scoped config) with:
     ```yaml
     base-url: "https://<meshnet-ip-or-host>:8443"
     listen-https: "<meshnet-ip>:8443"   # Meshnet IP ONLY — never 0.0.0.0
     cert-file: "<path-to-vs-or-meshnet-cert.pem>"
     key-file: "<path-to-vs-or-meshnet-key.pem>"
     auth-file: "/var/lib/ntfy/user.db"
     auth-default-access: "deny-all"
     enable-login: false
     behind-proxy: false
     ```
   - Confirm with `ss -tlnp` (or OS equivalent) that `ntfy` listens **only** on the Meshnet interface IP, not `0.0.0.0` or public LAN interfaces.

3. **Create server-only publish user & token (write-only)** — **not run yet**
   - Create a dedicated VibeSquad server user with no admin privileges:
     ```sh
     ntfy user add --ignore-exists vs-publisher
     ntfy access vs-publisher "*" write-only
     ntfy token add vs-publisher
     ```
   - Keep this token **server-only**. Never copy it to phones, git, logs, or issue cards.

4. **Provision per-device read users & tokens (read-only per random topic)** — **not run yet**
   - When a paired device calls `GET /__vibesquad/push/native/config` (with `VS_NATIVE_PUSH=1`), VibeSquad mints a random 128-bit CSPRNG `topic` and 256-bit `readToken` in `~/.vibesquad/push-native.json` (mode `0600`, outside git).
   - For each paired device, create a matching read-only `ntfy` user scoped strictly to that single topic (never `*`):
     ```sh
     ntfy user add --ignore-exists "vs-dev-<short-label>"
     ntfy access "vs-dev-<short-label>" "<topic-from-push-native.json>" read-only
     ntfy token add "vs-dev-<short-label>"
     ```
   - Update `devices.<deviceId>.readToken` in `~/.vibesquad/push-native.json` (keep mode `0600`) to match the `ntfy`-issued `tk_...` token if using `ntfy`'s token auth database, and re-fetch config on the phone over paired TLS.
   - When a device is unpaired/revoked, VibeSquad deletes its entry from `~/.vibesquad/push-native.json`; also revoke the corresponding `ntfy` user/token:
     ```sh
     ntfy user del "vs-dev-<short-label>"
     ```

5. **Configure VibeSquad env vars (or 0600 config file) and enable flag** — **not run yet**
   - Set in the VibeSquad server environment (never in tracked `.env` files):
     ```sh
     VS_NTFY_URL="https://<meshnet-ip-or-host>:8443"
     VS_NTFY_PUBLISH_TOKEN="<tk_server_publish_token>"
     VS_NATIVE_PUSH="1"
     ```
   - Alternative: store `ntfy.baseUrl` and `ntfy.publishToken` in `~/.vibesquad/push-native.json` (file mode `0600`). Environment variables take precedence over the file.
   - Unset `VS_NTFY_URL` or `VS_NTFY_PUBLISH_TOKEN` = zero publishes (safe no-op).
   - Unset `VS_NATIVE_PUSH` (or set to anything other than `1`) = route returns `404 {"error":"NATIVE_PUSH_OFF"}` and zero publishes occur.

## Phone & Watch Setup

6. **Install `ntfy` app on Android phone** — **not run yet**
   - Install the official `ntfy` app (UnifiedPush provider) on the phone.
   - Add the self-hosted server URL (`https://<meshnet-ip-or-host>:8443`) using the device's per-device `readToken` (sent once over paired TLS by `GET /__vibesquad/push/native/config`).
   - Trust the VibeSquad/Meshnet CA if using a private certificate.
   - Note: in instant-delivery mode over Meshnet, `ntfy` displays its own persistent notification, and delivery pauses if the Meshnet VPN is disconnected.

7. **Disable battery sleeping for `ntfy` and VibeSquad** — **not run yet**
   - Android Settings -> Battery -> Background usage limits -> **Never sleeping apps**: add both **`ntfy`** and **VibeSquad**.

8. **Enable Galaxy Watch 5 notification mirroring** — **not run yet**
   - Open **Galaxy Wearable** -> Notifications -> App notifications -> toggle **VibeSquad ON**.
   - Confirm no watch app is installed; Wear OS mirrors phone `NotificationCompat` alerts directly.

## Verification

9. **End-to-end smoke check (after release-signed APK exists)** — **not run yet**
   - Verify `GET /__vibesquad/push/native/config` returns `401` unpaired, `403` loopback/read-only, and `200 { enabled: true, topicUrl, readToken }` for a paired owner phone (with `Cache-Control: no-store`).
   - Trigger an agent `needs-you` / permission transition and confirm `ntfy` delivers only `{"v":1,"type":"ping"}` (no `cardId`, title, or body).
   - Confirm locking/waking phone + Galaxy Watch 5 mirroring, Approve auth prompt, Not now, Reply, and `setDismissalId` sync on hardware.
