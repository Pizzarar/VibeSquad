Status: plan only (owner 12-26 2:32 AM ET: phone = talk/approve/alerts; Galaxy Watch 5 option). No build until plan review passes. Covers unit-and-native-push + unit-and-watch-alerts.
# Native Android Push & Watch Alerts Plan v2 (`unit-and-native-push`)

Goal: closed-app phone alerts with **Approve / Not now / Open** buttons and **spoken/typed Reply** (`RemoteInput`), mirrored to a **Galaxy Watch 5** with **no watch app**.
Limits: no new accounts, no release, no spending, no signing keys. Native builds stay `--unsigned` (`server/build-android.mjs:397`) until the release key exists.

## Anchors
- `src/notifications.tsx:174,220` — APK (`isRemote()`) skips Web Push / `/sw.js`.
- `server/vibesquad-api.mjs:3668-3677`, `server/push.mjs:409` — `/__vibesquad/push/*` routes & `evaluateAgentTransition`.
- `server/decisions.mjs:2-3` — `GET /__vibesquad/decisions`, `POST /__vibesquad/decisions/answer` (owner-only, `tierA-security`).
- `server/vibesquad-api.mjs:3486-3487` — `/__vibesquad/proposals/apply`, `/authorize`.
- `src-tauri/android/VsTrust.kt:139-160` — pinned CA (`SharedPreferences("vs_trust")`) + WebView `vs_device` cookie (`CookieManager`).
- `server/build-android.mjs:121-139,356-365` — copies `VsTrust.kt` & patches `AndroidManifest.xml` in gitignored `src-tauri/gen/android/`.

## 1. Closed-App Alerts + Wear OS Bridging (No Watch App)

Wear OS mirrors standard phone `NotificationCompat` alerts to a paired Galaxy Watch 5 over Bluetooth/cloud sync.

**Mirrors for free (verified):**
- Title, `BigTextStyle` body, icon, high-importance vibration/sound.
- `NotificationCompat.Action` buttons (**Approve**, **Not now**, **Open**) via `.addAction(...)`.
- Voice dictation, Gboard, emoji, and canned choices via `RemoteInput` attached with `.addRemoteInput(...)`.
- Dismiss sync: acting or dismissing on the watch clears the phone notification.
- `setAuthenticationRequired(true)` (API 31+): enforces unlock on locked phone, or watch unlock if watch is locked/off-wrist.

**Needs code & one-time phone toggles:**
- **Never call `setLocalOnly(true)`** — local-only, ongoing, or `FLAG_NO_CLEAR` notifications never bridge.
- **Skip `WearableExtender.setBridgeTag` / `BridgingConfig`** until a real watch app exists (later unit).
- **Android (`VsPush.kt`, `VsActionReceiver.kt`)**:
  - `IMPORTANCE_HIGH` channel + `POST_NOTIFICATIONS` (API 33+).
  - `PendingIntent.getBroadcast` (`FLAG_IMMUTABLE` for Approve/Not now; `FLAG_MUTABLE` for Reply `RemoteInput`).
  - Read reply text with `RemoteInput.getResultsFromIntent(intent)`.
  - Update/cancel the notification after the server responds (or show "Open phone to retry").
- **Galaxy Wearable / Wear OS 4 phone settings**:
  - Galaxy Wearable -> Watch settings -> Notifications -> App notifications -> toggle **VibeSquad** ON.
  - Phone Settings -> Battery -> Background usage limits -> add VibeSquad (and `ntfy` if using UnifiedPush) to **Never sleeping apps**.

**Docs:**
- Wear OS notifications: https://developer.android.com/training/wearables/notifications
- Bridging (`setLocalOnly`, `BridgingConfig`): https://developer.android.com/training/wearables/notifications/bridger
- `RemoteInput`: https://developer.android.com/develop/ui/views/notifications/build-notification#reply-action
- Lock screen (`VISIBILITY_PRIVATE`, `setPublicVersion`): https://developer.android.com/develop/ui/views/notifications/build-notification#lockscreenNotification
- `setAuthenticationRequired`: https://developer.android.com/reference/androidx/core/app/NotificationCompat.Action.Builder#setAuthenticationRequired(boolean)
- Doze & FGS types: https://developer.android.com/training/monitoring-device-state/doze-standby , https://developer.android.com/develop/background-work/services/fgs/service-types
- UnifiedPush & ntfy: https://unifiedpush.org/developers/android/ , https://docs.ntfy.sh/subscribe/phone/

## 2. Security Model (`tierA-security`)
1. **Existing paired sign-in only**: `VsPush.kt` and `VsActionReceiver.kt` reuse `VsTrust.kt`'s pinned CA (`loadCa`) + WebView `vs_device` cookie over HTTPS to the paired PC. Never put credentials in a push.
2. **Content-free ping + fetch on receipt**:
   - Push payload is only `{"v":1,"type":"ping","cardId":"ny-..."}` — zero private text touches any push broker.
   - On receipt, `VsPush.kt` wakes and calls `GET /__vibesquad/push/card?id=<cardId>` over the paired TLS link to fetch title, body, and allowed actions, then posts the local notification.
   - If unreachable/offline, show generic *"VibeSquad needs you — Open to view"* with **Open** only.
3. **One exact card, once**:
   - `GET /__vibesquad/push/card` returns `{ cardId, revision, nonce, title, body, allowQuickApprove }`.
   - `POST /__vibesquad/push/act` takes `{ cardId, revision, nonce, action: "approve"|"not_now"|"reply", text? }`.
   - Server checks owner device auth, validates single-use `nonce` (TTL ~30m) and open `cardId` at exact `revision`, consumes `nonce`, and dispatches via `decisions/answer` or permission/proposal approve. Changed, expired, or answered cards return `409 Conflict`.
4. **Protected boundaries stay phone-only**:
   - Cards touching **secrets, master push, deletes, or money** get `allowQuickApprove: false`.
   - APK renders **Open** only; `POST /__vibesquad/push/act` also hard-refuses (`403`) server-side.
5. **Lock-screen & watch privacy**:
   - Set `VISIBILITY_PRIVATE` + `setPublicVersion(...)` showing only *"VibeSquad · Needs you"* on locked screens.
   - Set `setAuthenticationRequired(true)` (API 31+) on **Approve**, **Not now**, and **Reply**: phone requires biometric/PIN unlock; watch works on unlocked wrist and prompts watch PIN if locked.

## 3. Answers: (a) Blockers, (b) Transport, (c) Smallest First Version

### (a) What blocks `unit-and-native-push` today?
1. APK has no native push receiver or action broadcast handler (`src/notifications.tsx:174,220` skips Web Push).
2. Server has no native push transport or single-use card-action routes (`/__vibesquad/push/card`, `/act`).
3. Transport choice was tied to Firebase/FCM (owner account step).
4. Release signing key does not exist yet: code and `--unsigned` APK can be built/tested in CI, but on-device phone/watch testing waits on signing.

### (b) Transport Tradeoffs (Account vs No Account)

| Transport | New Account? | Doze / Battery | Samsung Sleeping Apps | Off-LAN | Extra App | Effort |
|---|---|---|---|---|---|---|
| **UnifiedPush + self-hosted `ntfy` (Linux box over Meshnet)** | **No** | Good (low-med; ntfy WS + UP wake) | Add `ntfy` + VS to *Never sleeping* | Anywhere Meshnet/Tailscale is up | Yes (`ntfy` app) | Med (`unifiedpush` connector + `ntfy`) |
| **FCM data-only ping** | **Yes** (owner Firebase Spark, $0) | Best (GMS high-priority wake) | Best (GMS exempt) | Any Wi-Fi/cellular | No | Med (`VsPush.kt` + OAuth2 JWT) |
| **In-app Foreground Service + socket** | **No** | Fair–poor (open socket; Android 15 needs `remoteMessaging` FGS) | High kill/throttle risk unless Unrestricted | Meshnet or E5 relay | No (**permanent status-bar notif**) | Med–high |

### (c) Smallest First Version
- **Recommend: UnifiedPush + self-hosted `ntfy` over Meshnet**, behind a tiny `PushTransport` interface so **FCM can plug in later with zero card/action/watch changes**.
- **Why**: avoids a new Google/Firebase account, keeps all traffic on owner hardware, no permanent VibeSquad notification, and delivers closed-app alerts + Wear OS actions.
- **Plain owner step (when ready to test on device)**: install free `ntfy` app pointed at this box's Meshnet `ntfy` URL, set `ntfy` + VibeSquad to **Never sleeping**, and enable VibeSquad in Galaxy Wearable notifications. *(If off-Meshnet cellular push is needed later, add FCM via the 5-min Firebase Spark step in `and726/NATIVE_PUSH_PLAN.md`.)*

## 4. Rough Units & Parallel Table

| Block | Touches | Clashes With | Stakes |
|---|---|---|---|
| **U1: Card-action & nonce API** (`unit-and-push-act-api`) | `server/push-actions.mjs` (new), `server/vibesquad-api.mjs`, `server/decisions.mjs`, tests | U2 (`vibesquad-api.mjs` route switch) | `tierA-security` |
| **U2: Native push transport + `ntfy`** (`unit-and-push-transport`) | `server/push.mjs`, `server/push-native.mjs` (new), `server/vibesquad-api.mjs` | U1 (`vibesquad-api.mjs` route switch) | `standard` |
| **U3: Android receiver, actions, RemoteInput, Wear** (`unit-and-push-apk`) | `src-tauri/android/VsPush.kt`, `VsActionReceiver.kt`, `VsTrust.kt`, `server/build-android.mjs`, `src/notifications.tsx` | None | `tierA-security` |
| **U4: Unsigned build & contract verification** (`unit-and-push-verify`) | `server/build-android.mjs --unsigned`, server + Kotlin tests | After U1+U2+U3 | `standard` |
| **Later unit: Watch app / tile** (`unit-and-watch-app`) | New Wear OS module + `BridgingConfig` | None | `standard` |

Parallelism: U1, U2, and U3 run in parallel once `/push/card` + `/push/act` JSON shapes are frozen (U2 merges route switch after U1). U4 runs `--unsigned` only (no key, no sideload, no release).
