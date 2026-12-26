Status: plan only (owner 12-26 2:32 AM ET: phone = talk/approve/alerts; Galaxy Watch 5 option). Reworked per Review And766 (`rn-1964ead7dcd4`). No build until review passes. Covers `unit-and-native-push` + `unit-and-watch-alerts`.
# Native Android Push & Watch Alerts Plan v2 (`unit-and-native-push`)

Goal: closed-app phone alerts (**Approve / Not now / Open** + spoken/typed **Reply** via `RemoteInput`), mirrored to a **Galaxy Watch 5** with **no watch app**.
Limits: no new accounts, release, spend, or signing keys. Builds stay `--unsigned` (`server/build-android.mjs:362`). On-device testing waits for the release key: the standing Overlord rule bars `--sideload`, debug-key, and emulator builds (**policy, not a technical limit**).

## Anchors
- `src/notifications.tsx:174,220` — APK (`isRemote()`) skips Web Push / `/sw.js`.
- `server/vibesquad-api.mjs:5009-5017` (push routes); `4776-4777` (proposals `/apply`, `/authorize`).
- `server/push.mjs:412` — `evaluateAgentTransition`.
- `server/decisions.mjs:2-3` — `GET /__vibesquad/decisions`, `POST /__vibesquad/decisions/answer` (owner-only, `tierA-security`).
- `src-tauri/android/VsTrust.kt:139-160` — pinned CA (`SharedPreferences("vs_trust")`) + `vs_device` cookie (`CookieManager`).
- `server/build-android.mjs:75,1042` (manifest patch); `:128-144` (copies `VsTrust.kt` into gitignored `src-tauri/gen/android/`); `:362` (`--unsigned`).
- `and726/NATIVE_PUSH_PLAN.md` (Firebase Spark notes) lives only in scratch, not in the repo.

## 1. Closed-App Alerts + Wear OS Bridging (No Watch App)

Wear OS mirrors standard phone `NotificationCompat` alerts to a paired Galaxy Watch 5.

**Documented to mirror (phone-built actions/`RemoteInput` on watch unverified on hardware):**
- Title, `BigTextStyle` body, icon, high-importance sound/vibration.
- `NotificationCompat.Action` buttons (**Approve**, **Not now**, **Open**) via `.addAction(...)`.
- Voice, Gboard, emoji, and canned choices via `RemoteInput` (`.addRemoteInput(...)`).
- Dismiss sync via `.setDismissalId(...)` (dismiss/act on watch clears phone).

**`setAuthenticationRequired` (UNVERIFIED on watch):**
- API 31+ auth runs where the `PendingIntent` fires — **on the phone**, so the **phone keyguard** applies. Galaxy Watch 5 behavior is **UNVERIFIED** (test on hardware).
- **Lean / trade-off:** `setAuthenticationRequired(true)` on **Approve only**; **Not now** and **Reply** stay `false` so they work from the watch with the phone locked. **Reply stays blocked on protected/unknown cards** (§2.4).

**Android code & phone toggles:**
- Never call `setLocalOnly(true)` (local-only, ongoing, or `FLAG_NO_CLEAR` alerts never bridge). Skip `WearableExtender.setBridgeTag` / `BridgingConfig` until a watch app exists.
- `VsPush.kt` / `VsActionReceiver.kt`:
  - `IMPORTANCE_HIGH` channel + `POST_NOTIFICATIONS` (API 33+).
  - `PendingIntent.getBroadcast` (`FLAG_IMMUTABLE` for Approve/Not now).
  - **Android 14 rule:** the `FLAG_MUTABLE` Reply `PendingIntent` MUST use an **explicit component** (`Intent(ctx, VsActionReceiver::class.java)`) and a **non-exported receiver** (`android:exported="false"`).
  - **Fallback:** if a `BroadcastReceiver` target fails on hardware, switch that action to a non-exported `Service` or `Activity` trampoline (test on Galaxy Watch 5).
  - Read reply text with `RemoteInput.getResultsFromIntent(intent)`; update/cancel after response (or show *"Open phone to retry"*).
  - **WebView-init check:** cold background receivers must check/init WebView before calling `CookieManager.getInstance()`, falling back to *"Open to view"* if unavailable.
- Phone settings: Galaxy Wearable -> Notifications -> **VibeSquad ON**; Battery -> **Never sleeping apps**: VibeSquad + `ntfy`.

**Docs:**
- Wear & bridging: https://developer.android.com/training/wearables/notifications , .../bridger
- `RemoteInput` & lock screen: https://developer.android.com/develop/ui/views/notifications/build-notification#reply-action , #lockscreenNotification
- `setAuthenticationRequired`: https://developer.android.com/reference/androidx/core/app/NotificationCompat.Action.Builder#setAuthenticationRequired(boolean)
- Doze & FGS: https://developer.android.com/training/monitoring-device-state/doze-standby , https://developer.android.com/develop/background-work/services/fgs/service-types
- UnifiedPush & ntfy: https://unifiedpush.org/developers/android/ , https://docs.ntfy.sh/subscribe/phone/

## 2. Security Model (`tierA-security`)
1. **Paired sign-in only:** reuse `VsTrust.kt`'s pinned CA (`loadCa`) + `vs_device` cookie (after the WebView-init check) over HTTPS. Never put credentials in a push.
2. **ntfy topic protection & content-free ping:**
   - **Random 128-bit topic per paired device** (CSPRNG; never derived from device/host ID).
   - `ntfy` runs with **`auth-default-access: deny-all`**, a **server-only publish token**, and a **per-device read token** sent once over paired TLS; **both tokens stored outside git**.
   - **Ping shape choice — no `cardId` ("fetch pending"):** send `{"v":1,"type":"ping"}` (chosen over carrying `cardId` so zero card IDs or correlations leak to the broker). A **forged ping can only trigger a rate-limited, authenticated fetch** (`GET /__vibesquad/push/pending`).
   - Offline/unreachable: post generic *"VibeSquad needs you — Open to view"* (**Open** only).
3. **One exact card, once (nonce & idempotency):**
   - `GET /__vibesquad/push/pending` (rate-limited) returns open items: `{ cardId, revision, nonce, title, body, allowQuickApprove, allowReply }`.
   - Server keeps **one live nonce per `(cardId, deviceId)`** (no mint-per-GET) and binds **`deviceId + cardId + revision + action`** (atomic lock on first `POST`, preventing cross-action replay).
   - `POST /__vibesquad/push/act` takes `{ cardId, revision, nonce, action: "approve"|"not_now"|"reply", text? }`.
   - **Idempotent retry:** same `nonce + action` after a lost response returns the **first result**. Mismatched `action`/`deviceId`/`revision`, expired (~30m), or answered/changed cards return `409 Conflict`.
   - Server verifies owner auth and dispatches via `decisions/answer` or permission/proposal approve.
4. **Fail-closed quick actions (server classifies, never APK):**
   - The **server** classifies every card; the APK only renders what it allows.
   - `allowQuickApprove: true` only for an **explicit server-side allowlist** of card kinds.
   - **Unknown kinds** and **protected cards** (secrets, master push, deletes, money) get **Open only** (`allowQuickApprove: false`, `allowReply: false`); server returns **`403`** on quick actions. **Reply is blocked on protected cards too.**
5. **Lock-screen & watch privacy:**
   - `VISIBILITY_PRIVATE` + `setPublicVersion` (*"VibeSquad · Needs you"* on locked phone).
   - **Watch shows full title and body**, so keep bodies **short** and **redacted for sensitive cards** (no secrets, diffs, or transcripts).
   - `setAuthenticationRequired(true)` on **Approve only** (phone keyguard; watch UNVERIFIED).

## 3. (a) Blockers, (b) Transport, (c) Smallest First Version

### (a) Blockers today
1. APK has no native push receiver/action handler (`src/notifications.tsx:174,220`).
2. Server has no native push transport, `/__vibesquad/push/pending`, or `/__vibesquad/push/act`.
3. Transport previously assumed Firebase/FCM (owner account step).
4. No release signing key yet; on-device testing waits because the Overlord policy bars `--sideload`, debug-key, and emulator builds (policy, not technical).

### (b) Transport tradeoffs

| Transport | New Account? | Doze / Battery | Sleeping Apps | Off-LAN | Extra App / Ops | Effort |
|---|---|---|---|---|---|---|
| **UnifiedPush + self-hosted `ntfy` (Meshnet)** | **No** | Good (WS + UP wake) | Add `ntfy` + VS to *Never sleeping* | Only while Meshnet VPN is up | `ntfy` app (**persistent notif** in instant mode) + **server to run** | Med |
| **FCM data-only ping** | **Yes** (Firebase Spark, $0) | Best (GMS wake) | Best (GMS exempt) | Any Wi-Fi/cell | No | Med (OAuth2 JWT) |
| **In-app FGS + socket** | **No** | Fair-poor (**`remoteMessaging` FGS = API 34 / Android 14**) | High kill risk | Meshnet / E5 relay | No (**permanent VS notif**) | Med-high |

### (c) Smallest first version
- **Recommend: UnifiedPush + self-hosted `ntfy` over Meshnet**, behind a tiny `PushTransport` interface so **FCM plugs in later with no card/action/watch changes**.
- **Plain caveats:** **no delivery** if Meshnet VPN is down or the OS kills `ntfy`; **`ntfy` shows its own persistent notification** in instant mode; **self-hosting adds a server to run**.
- **Owner step (after release key):** install `ntfy` pointed at the Meshnet URL with the per-device read token, set `ntfy` + VibeSquad to **Never sleeping**, enable VibeSquad in Galaxy Wearable. *(Off-Meshnet cellular later: add FCM; see scratch-only `and726/NATIVE_PUSH_PLAN.md`.)*

## 4. Rough Units & Parallel Table

| Block | Touches | Clashes | Stakes |
|---|---|---|---|
| **U1: Pending/act API, allowlist, nonce** (`unit-and-push-act-api`) | `server/push-actions.mjs` (new), `server/vibesquad-api.mjs`, `server/decisions.mjs`, tests | U2 (`vibesquad-api.mjs`) | `tierA-security` |
| **U2: Native push + `ntfy` auth** (`unit-and-push-transport`) | `server/push.mjs`, `server/push-native.mjs` (new), `server/vibesquad-api.mjs` | U1 (`vibesquad-api.mjs`) | `standard` |
| **U3: Android receiver, `setDismissalId`, fallback, Wear** (`unit-and-push-apk`) | `src-tauri/android/VsPush.kt`, `VsActionReceiver.kt`, `VsTrust.kt`, `server/build-android.mjs`, `src/notifications.tsx` | None | `tierA-security` |
| **U4: Unsigned build & verify** (`unit-and-push-verify`) | `server/build-android.mjs --unsigned`, server + Kotlin tests | After U1-U3 | `standard` |
| **Later: Watch app / tile** (`unit-and-watch-app`) | Wear OS module + `BridgingConfig` | None | `standard` |

Parallelism: U1-U3 run in parallel once `/push/pending` + `/push/act` shapes freeze (U2 merges route switch after U1). U4 is `--unsigned` only (no key, sideload, emulator, or release).
