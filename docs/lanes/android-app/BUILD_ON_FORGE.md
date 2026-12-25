# Building the Android APK on the Linux host

Reproducible steps to build an **unsigned** `arm64-v8a` release APK on Linux x86_64 without changing global shell profiles, without sudo, and without any release keystore or signing secret.

## Toolchain versions (verified 2026-12-25 at `8ceeeac52`)

| Component | Version / Source | Notes |
| --- | --- | --- |
| JDK | Temurin `17.0.21.1+2` | `$HOME/.vibesquad/tools/jdk-17.0.21.1+2` (minimum and default JDK for AGP `9.3.1`) |
| Rust | `rustc 1.101.0` (`4fe83d837`) | `CARGO_HOME=$HOME/.vibesquad/tools/rust/cargo`, `RUSTUP_HOME=$HOME/.vibesquad/tools/rust/rustup` |
| Rust targets | `aarch64-linux-android`, `x86_64-linux-android` | `aarch64` builds the release APK; `x86_64` is for emulator previews |
| Tauri CLI | `@tauri-apps/cli` `2.12.4` | Generates `compileSdk = 37`, `targetSdk = 37`, `minSdk = 24`, AGP `9.3.1`, Kotlin `2.2.10`, Gradle `9.6.1` |
| cmdline-tools | `17093898` | Pinned in `server/device-sdk-setup.mjs` (`PINS.cmdlineTools`), SHA-256 `c71a5ad028f8cd0ed744b0876beb0007f93d082a7ba3e215685bb2b6420da9d3` |
| `platform-tools` | `37.0.3` | Installed explicitly via `sdkmanager` |
| `platforms;android-37.0` | API 37.0, rev `2` | Required by generated `app/build.gradle.kts` (`compileSdk = 37`, `targetSdk = 37`) |
| `build-tools;37.0.0` | `37.0.0` | Matches API 37 |
| `ndk;28.2.13676358` | r28c | Default NDK for AGP `9.3.x` (16 KB page-size ready) |
| `platforms;android-36` | API 36, rev `2` | Auto-installed by Gradle during build under the accepted `android-sdk-license` (Tauri/plugin library modules) |
| `build-tools;36.0.0` | `36.0.0` | Auto-installed by Gradle during build under the accepted `android-sdk-license` |

## SDK location note

The SDK is intentionally kept at the durable managed cache root `$HOME/.vibesquad/cache/android-sdk` (not scratch; no automatic cleanup targets this folder on `master`, and `runner/dir-guard.mjs` refuses worker `mkdir` calls for `$HOME/.vibesquad/android-sdk`). Always set `ANDROID_HOME="$HOME/.vibesquad/cache/android-sdk"` explicitly when building.

`server/device-sdk-setup.mjs` still defaults to `$HOME/.vibesquad/android-sdk`, so it will not find this SDK unless `VS_DEVICE_SDK_ROOT="$HOME/.vibesquad/cache/android-sdk"` (or `ANDROID_SDK_ROOT` / `ANDROID_HOME`) is set.

## Licence files

Only `licenses/android-sdk-license` (41 bytes, hash `24333f8a63b6825ea9c5514f83c2829b004d1fee`) is written under `$ANDROID_HOME/licenses/`. Do **not** run `sdkmanager --licenses` with piped `y` or `server/device-sdk-setup.mjs install`, as both accept every licence indiscriminately.

Note: the `sdkmanager` wrapper in `cmdline-tools` `17093898` delegates to the new `android sdk` CLI and wrote `android-sdk-license` even when stdin received `n`. Verify `ls -la "$ANDROID_HOME/licenses"` after any install to confirm no other licence file was created.

## Exact build command (unsigned release APK)

Run from the worktree root (never from the shared main checkout):

```bash
set -e
export CARGO_HOME="$HOME/.vibesquad/tools/rust/cargo"
export RUSTUP_HOME="$HOME/.vibesquad/tools/rust/rustup"
export CARGO_BUILD_JOBS=8
export ANDROID_HOME="$HOME/.vibesquad/cache/android-sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export NDK_HOME="$ANDROID_HOME/ndk/28.2.13676358"
export JAVA_HOME="$HOME/.vibesquad/tools/jdk-17.0.21.1+2"
export GRADLE_USER_HOME="$HOME/.vibesquad/cache/gradle"
mkdir -p "$GRADLE_USER_HOME"
printf "org.gradle.workers.max=8\norg.gradle.parallel=false\n" > "$GRADLE_USER_HOME/gradle.properties"
export PATH="$CARGO_HOME/bin:$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH"

node server/build-android.mjs --unsigned
```

- Output is staged to `<worktree>/dist-desktop/VibeSquad.apk` plus `<worktree>/dist-desktop/VibeSquad.apk.sha256` (gitignored).
- Do **not** use `--sideload` or `--debug` for a release candidate: a debug-signed APK cannot be updated in place by the release-signed APK.
- Do **not** copy build output into the shared checkout's `dist-desktop/` or `$HOME/.vibesquad/dist/`.
- On non-Windows hosts, `server/build-android.mjs` patches the generated `BuildTask.kt` (`ensureAndroidBuildTaskCli`) so Gradle runs `node <path-to-tauri.js> android android-studio-script` instead of `node tauri ...` (which fails with `MODULE_NOT_FOUND` when `tauri android init` was run via `node .../tauri.js`). Windows behavior is unchanged.

## Verification commands

```bash
BT="$ANDROID_HOME/build-tools/37.0.0"
APK="dist-desktop/VibeSquad.apk"

sha256sum "$APK"
"$BT/aapt2" dump badging "$APK" | grep -E "^(package:|minSdkVersion:|targetSdkVersion:|native-code:|uses-permission:|application-label:)"
"$BT/aapt2" dump permissions "$APK"
"$JAVA_HOME/bin/java" -jar "$BT/lib/apksigner.jar" verify --verbose --print-certs "$APK"  # expect: DOES NOT VERIFY / Missing META-INF/MANIFEST.MF
```

To confirm `VsTrust` is present in `classes.dex` and `WEB_DEBUG` is `false`, inspect `src-tauri/gen/android/app/src/main/java/com/vibesquad/desktop/VsTrust.kt` and run `dexdump -d` / `strings` on `classes.dex` extracted from the APK into a managed scratch directory. Confirm `setWebContentsDebuggingEnabled` is absent from both `classes.dex` and `src-tauri/gen/android/app/build/outputs/mapping/universalRelease/mapping.txt`.

## Measured timings (2026-12-25)

| Step | Duration |
| --- | --- |
| Download `commandlinetools-linux-17093898_latest.zip` (165 MB) | 3.8 s |
| Install `platform-tools`, `platforms;android-37.0`, `build-tools;37.0.0`, `ndk;28.2.13676358` | 31.0 s |
| First `build-android.mjs --unsigned` (cold Gradle/plugin fetch + auto-install API 36, stopped at `BuildTask.kt`) | 3 m 20 s |
| Second `build-android.mjs --unsigned` (full Rust `aarch64` compile + R8 + APK packaging) | 1 m 34 s |

## Related unit tests

```bash
VS_TEST_TMPDIR="$HOME/.cache/vs-test-tmp" TMPDIR="$HOME/.cache/vs-test-tmp" \
  node --test test/build-android-preview.test.mjs test/android-signing.test.mjs \
  test/android-trust.test.mjs test/android-icons.test.mjs test/android-pair.test.mjs \
  test/android-apk-route.test.mjs test/device-sdk-setup.test.mjs
```
