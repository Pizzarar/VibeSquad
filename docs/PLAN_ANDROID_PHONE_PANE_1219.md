# PLAN · Android Phone Pane (`@and` / `android-app`) — idea-2868 + idea-2869

Date 2026-12-19. Status: PROPOSED, waiting on owner decision `ny-8f1ddc4bf3b31c440c45` (device host). Lead lean: **forge**.
Lane: `docs/lanes/android-app/SPEC.md`. Related: `docs/PLAN_ANDROID_MESHNET.md`, `docs/PLAN_ANDROID_END_STATE.md` (style source; neither is on this checkout of master, cited from the lane SPEC).

## Goal (owner, verbatim)
> "dude we can even intigrate the got dayum android studio and whatnot yeah? actaully test stuff on your 'phone' quickly too" → override: "id want teh real thing to play the app. thats what were all about."

A VS pane that shows a **REAL Android emulator, or the owner's real phone, streamed live with touch + keyboard input**. The owner picks a branch; its APK builds, installs and launches on the device within minutes. A phone-frame mock is **not** the target and must not be built as a stand-in.

## Decided (primitives checked 2026-12-19)
- **`vs --help` / `vs profiles`**: no device, adb, stream or emulator verb exists. Roles used: Implement (stakes picks model), Review (Tier A for security blocks), Pre-check (re-census at P1). Nothing to reuse; no new `vs` verb in this plan (a `vs phone` CLI is deferred, see Risks).
- **VS MCP tool list** (`spawn_worker`, `send`, `wait`, `watch`, `status`, ...): agents-only; no pane/device control. The flow in P5 is a server API the pane calls, not an MCP tool.
- **Existing skills**: only `run` (launch app to see a change) and `plugin-authoring` (mods; not a native pane). Neither streams a device. `run` stays the web-app path; this plan adds the device path beside it.
- **`src/panes.ts`**: `Pane = "left"|"right"`; tabs are string ids persisted under `vs.panes.v1`; mounting goes through `place()` (`src/panes.ts:104`); `MAX_MOUNTED = 8` (`:5`). `DrawerSlot` at `src/AgentPanes.tsx:215` renders one slot per mounted id. Plan: the phone pane is **one new tab id kind** (`phone:<deviceId>`) rendered by a new `PhonePane` component through the same `DrawerSlot`; no change to split/focus logic.
- **`server/branch-preview.mjs`**: **NOT on origin/master** (checked: only on branch `ts2-branch-preview`, `63a39fff`, plus `hub37-ts2-land`). It serves a branch web build from managed scratch on a 127.0.0.1 port (`startPreview`, `previewSlug`, `readPreview`, `stopPreview`). P5 **reuses its scratch + slug + state-dir + `checkRef` + `scrubbedEnv` conventions** (`server/preview-safe.mjs`, `managed-scratch.mjs`) but adds an Android build target; it must not fork a second ref-safety layer. **P5 is gated on Try/Ship P1 landing on master** (`docs/PLAN_ONE_CHAT_TRY_SHIP.md:17`, on `ts2-branch-preview`). P0–P4 and P6 do not depend on it.
- **Wireframe pane (@Dra idea-2866, `docs/PLAN_WIREFRAME_U1_1219.md`)**: plan file is **not present on master or on `wireframe-u1`** at write time (branch holds only older plans). Rule agreed here: both features use the **same side-pane placement** (right pane tab, `place(s, id, "right")`), one shared "artifact tab" kind registry in `src/panes.ts` (`kind` prefix → component), added by whichever lands first; the second block only registers its kind. This plan **does not build** a sandboxed HTML viewer, and Wireframe must not build device streaming. Lead @and to confirm the shared registry shape with @Dra before P4.
- **Stream choice**: **scrcpy** (Genymobile, Apache-2.0) as the device-side capture/encode and input-injection engine. It works for **both** an emulator and a real phone (USB or Android 11+ wireless-debug pairing) with one code path. Browser bridge: small **in-house** server (H.264 over authenticated WebSocket, decoded with WebCodecs `VideoDecoder`, input sent back as scrcpy control messages) borrowing protocol knowledge from **ws-scrcpy** (NetrisTV, MIT). Not vendoring ws-scrcpy wholesale (it ships its own HTTP server, no VS auth hook, dated deps). Alternative kept for the record: Android Emulator gRPC/WebRTC (Google, Apache-2.0): emulator-only, Linux+KVM-centric, no real-phone path. Rejected as primary.
- **Attribution lines** (add to `CREDITS.md` under "Community Accolades (v0.3)" in P3/P4):
  - "Implemented live Android device streaming with touch and keyboard control — Thanks to scrcpy by Genymobile"
  - "Implemented the browser decode and input bridge protocol for device streaming — Thanks to ws-scrcpy by NetrisTV"
  Also record both in commit bodies and release notes (house rule).

## Security (rule: **Nothing may expose VS publicly**)
- adb is full device control (install, shell, file pull). **No unauthenticated adb port, ever.** The adb server binds `127.0.0.1` only (`ADB_SERVER_SOCKET`/`adb -a` never used); `adbd` TCP on a phone is only reachable via wireless-debug pairing, never forwarded.
- The stream and control endpoints are VS routes behind **existing VS auth** (same cookie/token gate as other `/__vibesquad/*` routes), served on the VS server's own origin; the scrcpy socket and any bridge helper bind `127.0.0.1`, or the tailnet interface for a remote device host, never `0.0.0.0`. No Funnel, no public listener, no new port-forward. The E5 relay/Funnel stays OFF for phone endpoints (denylist the paths there).
- Same-origin WebSocket check (Origin must match), per-session short-lived stream token, one controller at a time, view-only for other viewers, input rate-limited. Device ids are server-minted opaque ids, never raw serials in URLs.
- Install/launch only from APKs the server built itself from a validated ref (`checkRef`), never from user-supplied URLs or uploaded APKs.
- Every block that opens a socket, adb or streaming endpoint, or crosses auth or the remote proxy is **tierA-security** (Review-Gemini/Sol per the Tier A ladder, plus `E5_THREAT_MODEL.md` addendum in P3).

## Blocks
Stakes: `mech` = mechanical, `normal`, `tierA` = tierA-security. `Device host` = whichever the owner picks; **only P0/P1 differ by host**, P2–P6 talk to `DeviceHost` (an interface: `adb(args)`, `spawnScrcpy()`, `pushFile()`, `endpoint()`), so switching hosts later is a config change (`VS_DEVICE_HOST=local|ssh:<alias>`).

### P0 · Owner setup (owner + @forge-host; no code)
- **If forge (lean)**: owner runs one command to add the user to group `kvm` (`/dev/kvm` is `root:kvm 660`; user is not in it), then logs the agent session out and in. Nothing else needs sudo.
- **If mediapp**: owner enables Windows Hypervisor Platform (WHPX; Hyper-V is already on), reboots, confirms `emulator -accel-check`. VS reaches it over ssh alias `mediapp`; the bridge listens on the tailnet interface only.
- Done: `id | grep kvm` (forge) or `emulator -accel-check` says "WHPX ... usable" (mediapp). Stakes `mech` (owner action; a needs-you card, no code).

### P1 · Device host + SDK (host-specific block)
- Touches: new `server/device-host.mjs` (interface + `local` impl + `ssh` impl), `server/device-sdk-setup.mjs` (idempotent installer), `docs/lanes/android-app/DEVICE_HOST.md`. No UI.
- **forge**: install JDK 17 (Temurin tarball) and Android cmdline-tools + platform-tools + `emulator` + one system image under `~/.vibesquad/android-sdk` (no sudo, no apt), pin versions + sha256, install `scrcpy` release binary (or build from source) under `~/.vibesquad/tools/scrcpy`. Create AVD `vs_pixel_x86_64` headless.
- **mediapp**: reuse Android Studio's SDK (`C:\Users\Fugma\AppData\Local\Android\Sdk`) and existing AVDs (`Pixel_10_Pro_XL`, `Pixel_10a`, x86_64); add only scrcpy under the user's profile.
- Test: `node --test server/device-host.test.mjs` with a fake adb; live smoke: `adb devices` then `emulator -avd vs_pixel_x86_64 -no-window -no-audio -gpu swiftshader_indirect` boots to `sys.boot_completed=1`, logged with boot seconds.
- Done: boot-to-home on the chosen host, `DeviceHost.adb(["shell","getprop","sys.boot_completed"])` returns `1`, all paths under `~/.vibesquad` (R19: scratch and tests in managed roots, never `/tmp`). Stakes `normal` (spawns processes, no socket exposed yet).

### P2 · x86_64 + arm64 preview APK build
- Touches: `server/build-android.mjs` (add `--target x86_64|aarch64|both` and `--preview`; today `--target aarch64` at `:373` and `--sideload` staging at `:393` stay unchanged for release/sideload), `src-tauri/tauri.android.conf.json` only if ABI filters need it, `server/build-android.test.mjs`.
- Preview builds are **debug-signed, never staged to `dist-desktop/VibeSquad.apk`** (that path is the release/sideload artifact); output goes to the managed scratch of the unit. x86_64 first (matches both AVD sets); arm64 for the real phone (P6). Rust target `x86_64-linux-android` added via rustup under the home dir.
- Test: unit test for arg parsing + output path; live: `npm run build:android -- --target x86_64 --preview` produces an installable APK and `aapt dump badging` shows the x86_64 ABI. Done: both ABIs build from a clean scratch clone; release path byte-identical (sha256 of an existing sideload build command unchanged in a dry run). Stakes `normal`.

### P3 · Stream bridge, server side
- Touches: new `server/device-stream.mjs` (scrcpy child supervisor, H.264 NAL framing, control-message encode), `server/device-routes.mjs` (auth-gated `GET /__vibesquad/device/list`, `WS /__vibesquad/device/<id>/stream`), route registration in the VS server entry, relay denylist, `docs/lanes/android-app/PHONE_THREAT_MODEL.md`, `CREDITS.md`.
- Test: unit tests on framing and the auth gate (no cookie → 401, bad Origin → 403, second controller → view-only); integration: connect a test WS client to a booted P1 emulator and receive a decodable H.264 keyframe within 5 s; assert the listener is bound to loopback (`ss -ltn` shows only `127.0.0.1`/tailnet).
- Done: authenticated WS delivers video frames and accepts tap/swipe/key events that visibly change the emulator; every route is behind VS auth; threat model written. **tierA-security**.

### P4 · Pane UI with touch + keyboard
- Touches: new `src/PhonePane.tsx` (canvas + WebCodecs decoder, pointer→touch with multitouch pinch, hardware-keyboard capture, text-input field for IME, rotate/back/home/recents/power buttons, connect/disconnect/status), `src/phone-pane.css`, `src/AgentPanes.tsx` (route `phone:<id>` to `PhonePane` in `DrawerSlot`), `src/panes.ts` (tab-kind registration only, shared with Wireframe), plus the Normal-mode entry point (a "Phone" button in the Boring-mode project header, `src/Boring*.tsx`). Desktop + 390px mobile layouts.
- Test: `npm run typecheck`, component test for coordinate mapping, Playwright against the P3 bridge with a fake stream (real SKIP ≠ pass), and a manual tap/type check on the live emulator. Fallback copy when WebCodecs is missing.
- Done: owner can open the pane, see the live emulator, tap, swipe, type; latency number recorded. **tierA-security** for the WS client/auth handling in `PhonePane.tsx`; **UX Review** at end of the phase (Normal-mode files touched).

### P5 · Branch → build → install → launch (gated on Try/Ship P1 on master)
- Touches: new `server/device-deploy.mjs` (ref validation via `checkRef`, scratch clone, P2 build, `adb install -r`, `adb shell am start`, state under `<vibesquadHome>/device-deploys/<project>/<slug>.json` modeled on `branch-preview.mjs` state), route `POST /__vibesquad/device/<id>/deploy {ref}` in `device-routes.mjs`, branch picker + progress in `PhonePane.tsx`.
- Test: unit tests with fake builder/adb (bad ref rejected, concurrent deploy serialized, stale pin refreshed); live: pick a branch, measure click → app on screen. Done: **under 5 minutes cold, under 2 minutes warm** on the chosen host, progress visible, failures show the real gradle/adb error tail. **tierA-security** (build + install path executes branch code; same scrubbed-env/process-group rules as `preview-safe.mjs`).

### P6 · Real-phone pairing
- Touches: `server/device-pair.mjs` (wireless-debug `adb pair`/`adb connect` with a one-time code shown in the pane; USB hotplug detect), pairing card in `PhonePane.tsx`, `docs/lanes/android-app/RETEST_PHONE.md` (on-device checklist for Aub, arm64 APK from P2).
- Test: unit tests with fake `adb pair`; on-device checklist run by Aub (Android 11+ wireless debugging, then USB). Done: owner's phone appears in the device list, streams, accepts touch, and deploys the arm64 build; unpair removes the key. **tierA-security** (adb key/pairing handling; device host must be the machine on the phone's LAN, so a forge-hosted setup needs the tailnet or USB-over-network, see Risks).

## Parallel table
| Block | Touches | Clashes with |
|---|---|---|
| P0 | owner only | none |
| P1 | `server/device-host.mjs`, SDK installer, DEVICE_HOST.md | none (new files) |
| P2 | `server/build-android.mjs`, tauri android conf | any `@rel` / E-APK work in `build-android.mjs` (serialise; release path must stay identical) |
| P3 | `server/device-stream.mjs`, `device-routes.mjs`, server entry route table, relay denylist, CREDITS.md | server entry + relay edits from `@bug`/E5 lanes; CREDITS.md (docs-only conflict) |
| P4 | `src/PhonePane.tsx`, `AgentPanes.tsx`, `panes.ts`, Boring header | **Wireframe @Dra** (`panes.ts` kind registry, `AgentPanes.tsx`): land the registry once, then parallel; `@ade`/boring UI lanes touching `src/Boring*.tsx` |
| P5 | `server/device-deploy.mjs`, `device-routes.mjs`, `PhonePane.tsx` | Try/Ship (`branch-preview.mjs` must be on master first); P3/P4 files (serialise after P4) |
| P6 | `server/device-pair.mjs`, `PhonePane.tsx` | P4/P5 same component (serialise) |
Parallel lanes: P1 ∥ P2 (after P0); P3 after P1; P4 can start against a fake stream once P3's message format is fixed; P5 after P2+P3+P4+Try/Ship; P6 after P3.

## Risks and unknowns
- **ARM translation**: the Pixel AVDs are x86_64. The release APK is aarch64 only; x86_64 images with Android 11+ ARM translation (libndk) run arm apps slowly and incompletely, so P2's native x86_64 preview is the fix. Rust-for-Android x86_64 build time and tauri-android ABI support are unverified; first spike inside P2.
- **GPU on headless Linux (forge)**: no DISPLAY. `-gpu swiftshader_indirect` (CPU rendering, safe, slower, software Vulkan limited) vs `-gpu host` (needs a GL context; may need headless EGL on the RTX 2000 Ada). Start with swiftshader; measure frame rate; try `-gpu host` with EGL as a P1 follow-up. Mediapp has a real display stack and is likelier smooth once WHPX is on.
- **Latency target**: tap-to-pixel under ~150 ms on LAN/tailnet. scrcpy H.264 at 1280 max size, bitrate 4–8 Mbit, no audio. WebCodecs needs a secure context (HTTPS or localhost) — VS over the tailnet is already served with TLS in the pairing path; confirm before P4.
- **KVM group**: group change needs a fresh login; running VS server must be restarted under the new group (`vs` restart rule: `--needs build`, verify the build-stamp).
- **Real phone over forge**: forge is not on the phone's LAN; wireless adb needs a reachable route (tailnet on the phone) or a USB-connected host. If forge is chosen, P6 may need the tailnet app on the phone or a mediapp relay for the phone only.
- **ws-scrcpy staleness**: used as a protocol reference only; scrcpy server version must match the client protocol — pin both in P1.
- **Resource cost**: emulator ~4–6 GB RAM + 2–4 cores; cap one emulator at a time in v1.
- **Wireframe overlap**: see Decided; unresolved until @Dra's plan file exists.
- **Deferred**: `vs phone` CLI, audio, clipboard sync, multi-device, recording evidence into `vs evidence` (`playable`/`recording` kinds fit naturally later).

## Phase gate
After P4 and again after P6: UX Review (`docs/UX_REVIEW_PROCESS.md`) of every Normal-mode file touched (`src/Boring*.tsx`, `PhonePane.tsx`). Tier A review for P3, P4 (client auth), P5, P6. Never publish; builds hand to Release Desk. Keystore/signing stays with Aub + Release Desk (preview APKs are debug-signed only).
