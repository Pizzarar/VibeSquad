import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep, win32 as win32Path } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { inflateRawSync } from "node:zlib";
import { findBuiltApk } from "./android-apk-paths.mjs";
import { hostPathHits, hostPathPrefixes, rustRemapChildEnv } from "./rust-path-remap.mjs";
import { resolveManagedScratchRoot } from "./scratch-paths.mjs";
import { resolveSecret } from "./secrets.mjs";

const KS_SECRET = { envVar: "VS_KS_PASS", target: "vibesquad/android-keystore", required: true };

const DEFAULT_ANDROID_HOME = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Android", "Sdk");

/** Standard Adoptium JDK / Android Studio JBR home, resolved only when JAVA_HOME isn't set. */
function resolveJavaHome(env = process.env) {
  if (env.JAVA_HOME) return env.JAVA_HOME;
  const pf = env["ProgramFiles"] || "C:\\Program Files";
  const candidates = [];
  const adoptium = join(pf, "Eclipse Adoptium");
  if (existsSync(adoptium)) {
    try {
      const jdks = readdirSync(adoptium).filter((d) => /^jdk-/.test(d)).sort().reverse();
      if (jdks[0]) candidates.push(join(adoptium, jdks[0]));
    } catch {}
  }
  candidates.push(join(pf, "Android", "Android Studio", "jbr"));
  return candidates.find((c) => existsSync(join(c, "bin"))) || "";
}

/**
 * Resolves the Android toolchain environment (SDK / NDK / JDK) and extends PATH so
 * `tauri android build` can find cargo, adb, and java.
 */
export function resolveAndroidEnv(env = process.env) {
  const ANDROID_HOME = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || DEFAULT_ANDROID_HOME;
  let NDK_HOME = env.NDK_HOME || env.ANDROID_NDK_HOME || "";
  if (!NDK_HOME) {
    const ndkDir = join(ANDROID_HOME, "ndk");
    if (existsSync(ndkDir)) {
      try {
        const versions = readdirSync(ndkDir).filter((d) => !d.startsWith(".")).sort();
        if (versions.length) NDK_HOME = join(ndkDir, versions[versions.length - 1]);
      } catch {}
    }
  }
  const JAVA_HOME = resolveJavaHome(env);
  const cargoBin = join(homedir(), ".cargo", "bin");
  const platformTools = join(ANDROID_HOME, "platform-tools");
  const javaBin = JAVA_HOME ? join(JAVA_HOME, "bin") : "";
  const PATH = [env.PATH, cargoBin, platformTools, javaBin].filter(Boolean).join(delimiter);
  return {
    ...env,
    ANDROID_HOME,
    ANDROID_SDK_ROOT: ANDROID_HOME,
    NDK_HOME,
    ANDROID_NDK_HOME: NDK_HOME,
    ...(JAVA_HOME ? { JAVA_HOME } : {}),
    PATH,
  };
}

const ANDROID_DEEP_LINK_FILTER = [
  "            <intent-filter>",
  '                <action android:name="android.intent.action.VIEW" />',
  '                <category android:name="android.intent.category.DEFAULT" />',
  '                <category android:name="android.intent.category.BROWSABLE" />',
  '                <data android:scheme="vibesquad" android:host="pair" />',
  "            </intent-filter>",
].join("\n");

/**
 * Registers the `vibesquad://pair` deep link in a generated AndroidManifest.xml.
 * Idempotent: returns false when the manifest already has the scheme or is missing.
 */
export function ensureAndroidDeepLinkIntentFilter(manifestPath) {
  if (!existsSync(manifestPath)) return false;
  const src = readFileSync(manifestPath, "utf8");
  if (src.includes('android:scheme="vibesquad"')) return false;
  const idx = src.indexOf("</activity>");
  if (idx === -1) return false;
  const out = src.slice(0, idx) + ANDROID_DEEP_LINK_FILTER + "\n" + src.slice(idx);
  writeFileSync(manifestPath, out, "utf8");
  return true;
}

/**
 * Declares the camera permission the QR scanner (getUserMedia) needs; the WebView's permission prompt is handled by
 * Tauri's own chrome client once the app holds it. Without it the scanner fails and manual entry is the fallback.
 * Idempotent: returns false when already declared or the manifest is missing.
 */
export function ensureAndroidCameraPermission(manifestPath) {
  if (!existsSync(manifestPath)) return false;
  const src = readFileSync(manifestPath, "utf8");
  if (src.includes("android.permission.CAMERA")) return false;
  const idx = src.indexOf("<application");
  if (idx === -1) return false;
  const decl = [
    '    <uses-permission android:name="android.permission.CAMERA" />',
    '    <uses-feature android:name="android.hardware.camera" android:required="false" />',
    '',
    '    ',
  ].join("\n");
  writeFileSync(manifestPath, src.slice(0, idx) + decl + src.slice(idx), "utf8");
  return true;
}

/**
 * Declares POST_NOTIFICATIONS (API 33+) for native push alerts (unit-and-native-push U3).
 * Idempotent: returns false when already declared or the manifest is missing.
 */
export function ensureAndroidNotificationPermission(manifestPath) {
  if (!existsSync(manifestPath)) return false;
  const src = readFileSync(manifestPath, "utf8");
  if (src.includes("android.permission.POST_NOTIFICATIONS")) return false;
  const idx = src.indexOf("<application");
  if (idx === -1) return false;
  const decl = '    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />\n\n    ';
  writeFileSync(manifestPath, src.slice(0, idx) + decl + src.slice(idx), "utf8");
  return true;
}

const ANDROID_PUSH_QUERIES = [
  "    <queries>",
  "        <intent>",
  '            <action android:name="org.unifiedpush.android.distributor.REGISTER" />',
  "        </intent>",
  "    </queries>",
].join("\n");

const ANDROID_ACTION_RECEIVER = [
  "        <receiver",
  '            android:name=".VsActionReceiver"',
  '            android:exported="false" />',
].join("\n");

const ANDROID_PUSH_RECEIVER = [
  "        <receiver",
  '            android:name=".VsPushReceiver"',
  '            android:exported="true">',
  "            <intent-filter>",
  '                <action android:name="org.unifiedpush.android.connector.MESSAGE" />',
  '                <action android:name="org.unifiedpush.android.connector.NEW_ENDPOINT" />',
  '                <action android:name="org.unifiedpush.android.connector.REGISTRATION_FAILED" />',
  '                <action android:name="org.unifiedpush.android.connector.UNREGISTERED" />',
  '                <action android:name="org.unifiedpush.android.connector.TEMP_UNAVAILABLE" />',
  "            </intent-filter>",
  "        </receiver>",
].join("\n");

/**
 * Registers the native push broadcast receivers (non-exported VsActionReceiver for Approve/Not now/Reply,
 * exported VsPushReceiver for UnifiedPush content-free pings) plus the Android 11+ <queries> intent for
 * UnifiedPush distributor discovery. Idempotent: returns false when unchanged or the manifest is missing.
 */
export function ensureAndroidPushReceivers(manifestPath) {
  if (!existsSync(manifestPath)) return false;
  const src = readFileSync(manifestPath, "utf8");
  let out = src;
  let changed = false;

  if (!out.includes("org.unifiedpush.android.distributor.REGISTER")) {
    const appIdx = out.indexOf("<application");
    if (appIdx !== -1) {
      out = out.slice(0, appIdx) + ANDROID_PUSH_QUERIES + "\n\n    " + out.slice(appIdx);
      changed = true;
    }
  }

  const additions = [];
  if (!out.includes('android:name=".VsActionReceiver"')) additions.push(ANDROID_ACTION_RECEIVER);
  if (!out.includes('android:name=".VsPushReceiver"')) additions.push(ANDROID_PUSH_RECEIVER);
  if (additions.length) {
    const endIdx = out.lastIndexOf("</application>");
    if (endIdx !== -1) {
      out = out.slice(0, endIdx) + additions.join("\n") + "\n" + out.slice(endIdx);
      changed = true;
    }
  }

  if (!changed) return false;
  writeFileSync(manifestPath, out, "utf8");
  return true;
}

/**
 * Removes edge-to-edge rendering from a generated MainActivity.kt so Android fits the
 * WebView inside the system status/navigation bars natively (no overlap with the clock/battery).
 * Idempotent: returns false when the file already lacks enableEdgeToEdge or is missing.
 */
export function ensureAndroidSystemBarFit(mainActivityPath) {
  if (!existsSync(mainActivityPath)) return false;
  const src = readFileSync(mainActivityPath, "utf8");
  if (!src.includes("enableEdgeToEdge")) return false;
  const out = src
    .replace(/[ \t]*import\s+androidx\.activity\.enableEdgeToEdge[^\r\n]*\r?\n/g, "")
    .replace(/[ \t]*enableEdgeToEdge\(\)[^\r\n]*\r?\n/g, "");
  if (out === src) return false;
  writeFileSync(mainActivityPath, out, "utf8");
  return true;
}

/** Source of the host-scoped CA pin (Kotlin) copied into the generated project. */
const TRUST_KOTLIN_SRC = resolve(import.meta.dirname, "..", "src-tauri", "android", "VsTrust.kt");
const PUSH_KOTLIN_DIR = resolve(import.meta.dirname, "..", "src-tauri", "android");
const PUSH_KOTLIN_FILES = ["VsPush.kt", "VsActionReceiver.kt"];

/**
 * Copies VsTrust.kt (host-scoped CA pin, PLAN_ANDROID_MESHNET.md A2) next to the generated MainActivity.kt. The hooks that
 * call it (RustWebViewClient.onReceivedSslError, RustWebView init) come from src-tauri/.cargo/config.toml [env] for wry.
 * Idempotent: rewrites only when the content differs; returns false when unchanged or the project dir is missing.
 */
export function ensureAndroidTrustKotlin(mainActivityDir, src = TRUST_KOTLIN_SRC, { webDebug = false } = {}) {
  if (!existsSync(mainActivityDir) || !existsSync(src)) return false;
  const dest = join(mainActivityDir, "VsTrust.kt");
  let text = readFileSync(src, "utf8");
  // Sideload/debug builds only: WebView remote debugging (chrome://inspect). Published builds keep the source's false.
  if (webDebug) text = text.replace("private const val WEB_DEBUG = false", "private const val WEB_DEBUG = true");
  if (existsSync(dest) && readFileSync(dest, "utf8") === text) return false;
  writeFileSync(dest, text, "utf8");
  return true;
}

/**
 * Copies VsPush.kt and VsActionReceiver.kt (unit-and-native-push U3) next to the generated MainActivity.kt.
 * Idempotent: rewrites only files whose content differs; returns true if anything was written.
 */
export function ensureAndroidPushKotlin(mainActivityDir, srcDir = PUSH_KOTLIN_DIR) {
  if (!existsSync(mainActivityDir) || !existsSync(srcDir)) return false;
  let changed = false;
  for (const name of PUSH_KOTLIN_FILES) {
    const src = join(srcDir, name);
    if (!existsSync(src)) continue;
    const dest = join(mainActivityDir, name);
    const text = readFileSync(src, "utf8");
    if (existsSync(dest) && readFileSync(dest, "utf8") === text) continue;
    writeFileSync(dest, text, "utf8");
    changed = true;
  }
  return changed;
}

/**
 * When `tauri android init` is invoked via `node .../tauri.js`, Tauri CLI 2.x writes `executable = "/.../node"` (or on
 * Windows `node.exe` / `node.cmd` / `node.bat`) and `args = listOf("tauri", "android", "android-studio-script")` into
 * the generated `BuildTask.kt`, which fails under Gradle with MODULE_NOT_FOUND (`src-tauri/tauri`). Replaces the bare
 * `"tauri"` arg with the resolved `tauri.js` path (Kotlin-escaped for backslashes, quotes, and `$`) when `executable`
 * is a node binary or shim on any platform. Idempotent: returns false when missing, not node, or already patched.
 * Throws an actionable error if `BuildTask.kt` exists but no longer matches the expected Tauri CLI template.
 */
export function ensureAndroidBuildTaskCli(buildTaskPath, tauriCliJs) {
  if (!existsSync(buildTaskPath) || !tauriCliJs) return false;
  const src = readFileSync(buildTaskPath, "utf8");
  const exeMatch = /val executable = """([^"]+)"""/.exec(src);
  if (!exeMatch) {
    throw new Error(
      `build-android: cannot patch ${buildTaskPath}: expected 'val executable = """..."""' in Tauri's generated BuildTask.kt. ` +
        "Update ensureAndroidBuildTaskCli in server/build-android.mjs for this Tauri CLI version.",
    );
  }
  if (!/(?:^|[\\/])node(?:\.(?:exe|cmd|bat))?$/i.test(exeMatch[1].trim())) return false;
  const cliArg = JSON.stringify(tauriCliJs).replace(/\$/g, "\\$");
  const patched = `val args = listOf(${cliArg}, "android", "android-studio-script")`;
  if (src.includes(patched)) return false;
  const needle = 'val args = listOf("tauri", "android", "android-studio-script")';
  if (!src.includes(needle)) {
    throw new Error(
      `build-android: cannot patch ${buildTaskPath}: Tauri's generated BuildTask.kt uses executable=${exeMatch[1]} ` +
        `but no longer matches expected ${needle}. Update ensureAndroidBuildTaskCli in server/build-android.mjs for this Tauri CLI version.`,
    );
  }
  writeFileSync(buildTaskPath, src.replace(needle, patched), "utf8");
  return true;
}

/**
 * Committed Android launcher icons generated from the Windows VS mark (`src-tauri/icons/icon.png`):
 * legacy/round mipmaps, the adaptive foreground (safe-zone padded) and its background colour.
 */
export const ANDROID_ICON_SOURCE_DIR = resolve(import.meta.dirname, "..", "src-tauri", "icons", "android");
const ANDROID_ICON_SUBDIRS = ["mipmap-mdpi", "mipmap-hdpi", "mipmap-xhdpi", "mipmap-xxhdpi", "mipmap-xxxhdpi", "mipmap-anydpi-v26", "values"];

/**
 * Copies the committed Android launcher icons into the generated Tauri project's `res/` tree.
 * `src-tauri/gen/` is gitignored and `tauri android init` seeds it with Tauri's default icon, so
 * without this sync the APK ships the wrong mark. Idempotent: rewrites only files whose bytes
 * differ; returns true when anything was written.
 */
export function ensureAndroidIcons(resDir, srcDir = ANDROID_ICON_SOURCE_DIR) {
  if (!existsSync(resDir) || !existsSync(srcDir)) return false;
  let changed = false;
  for (const sub of ANDROID_ICON_SUBDIRS) {
    const from = join(srcDir, sub);
    if (!existsSync(from)) continue;
    const to = join(resDir, sub);
    for (const name of readdirSync(from)) {
      const srcFile = join(from, name);
      if (!statSync(srcFile).isFile()) continue;
      const destFile = join(to, name);
      if (existsSync(destFile) && readFileSync(destFile).equals(readFileSync(srcFile))) continue;
      mkdirSync(to, { recursive: true });
      copyFileSync(srcFile, destFile);
      changed = true;
    }
  }
  return changed;
}

/**
 * Points `android:roundIcon` at the committed round mipmap so API 24-25 launchers use the round
 * VS mark (API 26+ uses the adaptive icon). Without the reference R8/aapt2 strips ic_launcher_round
 * from the APK as unused. Idempotent: returns false when already declared or the manifest is missing.
 */
export function ensureAndroidRoundIcon(manifestPath) {
  if (!existsSync(manifestPath)) return false;
  const src = readFileSync(manifestPath, "utf8");
  if (src.includes("android:roundIcon")) return false;
  const idx = src.indexOf("<application");
  if (idx === -1) return false;
  const end = src.indexOf(">", idx);
  if (end === -1) return false;
  writeFileSync(manifestPath, src.slice(0, end) + '\n        android:roundIcon="@mipmap/ic_launcher_round"' + src.slice(end), "utf8");
  return true;
}

/** Where `scripts/rotate-android-keystore.mjs` creates the release keystore (outside the repo). */
export const SIGNING_DIR = join(homedir(), ".vibesquad", "signing");
export const DEFAULT_KEYSTORE_PATH = join(SIGNING_DIR, "vibesquad-android.jks");
export const ANDROID_KEY_ALIAS = "vibesquad";
export { KS_SECRET };

/**
 * Cert pin: public data (a SHA-256 fingerprint), committed to the repo like the updater pubkey so
 * a pin change is a reviewed diff and can't be reset silently on one machine. Missing pin = build
 * FAILS unless `pinFirst` (--pin-first) is given, which writes it and asks you to commit it.
 * VS_ANDROID_CERT_PIN_FILE or `pinPath` overrides the location (tests).
 */
export const DEFAULT_PIN_PATH = resolve(import.meta.dirname, "..", "src-tauri", "android-cert.sha256");

/**
 * Resolves the release keystore + signing env. Never creates a keystore: a missing one is a
 * hard error pointing at the rotate script (the password comes from env/Credential Manager only).
 */
export function ensureAndroidKeystore({
  keystorePath = DEFAULT_KEYSTORE_PATH,
  alias = ANDROID_KEY_ALIAS,
  env = process.env,
  resolve: resolveKsSecret = resolveSecret,
} = {}) {
  if (!existsSync(keystorePath)) {
    throw new Error(`Android keystore not found at ${keystorePath}: run node scripts/rotate-android-keystore.mjs`);
  }
  const storePass = resolveKsSecret(KS_SECRET, { env });
  const secretEnv = { ...env, VS_KS_PASS: storePass };
  return { keystorePath, secretEnv, alias };
}

/**
 * Extracts the signer SHA-256 from `apksigner verify --print-certs` output, as lowercase hex.
 * Fails closed (null) unless there is exactly one signer digest and it is 64 hex chars.
 */
export function parseSignerSha256(text) {
  const all = [...String(text || "").matchAll(/certificate SHA-256 digest:[ \t]*([^\r\n]*)/g)];
  if (all.length !== 1) return null;
  const hex = all[0][1].trim().replace(/:/g, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

/**
 * Compares the signer fingerprint to the committed pin. A mismatch or malformed pin throws; a
 * missing pin throws unless `pinFirst`, which writes it and tells the caller to commit it.
 */
export function checkCertPin(fingerprint, { pinPath = process.env.VS_ANDROID_CERT_PIN_FILE || DEFAULT_PIN_PATH, pinFirst = false, log = console.log } = {}) {
  if (!existsSync(pinPath)) {
    if (!pinFirst) {
      throw new Error(`No Android cert pin at ${pinPath}. First release: re-run with --pin-first to pin signer SHA-256 ${fingerprint}, then commit the file.`);
    }
    mkdirSync(dirname(pinPath), { recursive: true });
    writeFileSync(pinPath, fingerprint + "\n", "utf8");
    log(`[build:android] Pinned signer SHA-256 ${fingerprint}: commit ${pinPath}`);
    return { pinned: true, created: true };
  }
  const expected = readFileSync(pinPath, "utf8").trim().replace(/:/g, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error(`Android cert pin ${pinPath} is malformed (want one 64-hex SHA-256 line)`);
  if (expected !== fingerprint) {
    throw new Error(`Android signing cert mismatch: pinned ${expected} (${pinPath}) but the APK is signed by ${fingerprint}`);
  }
  log(`[build:android] Signer cert SHA-256 matches pin (${fingerprint}).`);
  return { pinned: true, created: false };
}

/** `apksigner verify --print-certs` (no keystore password in its env) + pin check. Returns the signer SHA-256. */
export function verifyApkCert({ javaExe, apksignerJar, apk, cwd, env = process.env, exec = execFileSync, pinPath, pinFirst, log = console.log }) {
  const { VS_KS_PASS: _omit, ...plainEnv } = env;
  const out = exec(javaExe, ["-jar", apksignerJar, "verify", "--print-certs", apk], { cwd, env: plainEnv, encoding: "utf8" });
  if (out) log(String(out).trimEnd());
  const certSha256 = parseSignerSha256(out);
  if (!certSha256) throw new Error("Could not read exactly one valid signer certificate SHA-256 from apksigner verify --print-certs output");
  checkCertPin(certSha256, { pinPath, pinFirst, log });
  return { certSha256 };
}

/** Signs with apksigner (password via env only), then verifies and pins. Returns the signer SHA-256. */
export function signAndVerifyApk({ javaExe, apksignerJar, keystorePath, alias, secretEnv, inputApk, outApk, cwd, exec = execFileSync, pinPath, pinFirst, log = console.log }) {
  exec(
    javaExe,
    ["-jar", apksignerJar, "sign", "--ks", keystorePath, "--ks-key-alias", alias, "--ks-pass", "env:VS_KS_PASS", "--key-pass", "env:VS_KS_PASS", "--out", outApk, inputApk],
    { cwd, env: secretEnv, stdio: "inherit" },
  );
  return verifyApkCert({ javaExe, apksignerJar, apk: outApk, cwd, env: secretEnv, exec, pinPath, pinFirst, log });
}

/** Standard Android debug keystore (created by Gradle / Android Studio, never by us). Sideload builds only. */
export const DEBUG_KEYSTORE_PATH = join(homedir(), ".android", "debug.keystore");
const DEBUG_KEY_ALIAS = "androiddebugkey";
const DEBUG_KEY_PASS = "android"; // public, documented Android debug-keystore password

/**
 * Signs a compact release APK with the standard Android debug keystore and verifies it (no release pin: never publishable).
 * A missing keystore is a hard error; we never create one.
 */
export function signSideloadApk({ javaExe, apksignerJar, inputApk, outApk, cwd, exec = execFileSync, keystorePath = DEBUG_KEYSTORE_PATH, log = console.log }) {
  if (!existsSync(keystorePath)) {
    throw new Error(`Android debug keystore not found at ${keystorePath}: run one Gradle debug build or open an Android project in Android Studio once to create it`);
  }
  exec(
    javaExe,
    ["-jar", apksignerJar, "sign", "--ks", keystorePath, "--ks-key-alias", DEBUG_KEY_ALIAS, "--ks-pass", "env:VS_DEBUG_KS_PASS", "--key-pass", "env:VS_DEBUG_KS_PASS", "--out", outApk, inputApk],
    { cwd, env: { ...process.env, VS_DEBUG_KS_PASS: DEBUG_KEY_PASS }, stdio: "inherit" },
  );
  const out = exec(javaExe, ["-jar", apksignerJar, "verify", "--print-certs", outApk], { cwd, encoding: "utf8" });
  if (out) log(String(out).trimEnd());
  const certSha256 = parseSignerSha256(out);
  if (!certSha256) throw new Error("Could not read exactly one valid signer certificate SHA-256 from apksigner verify --print-certs output");
  return { certSha256 };
}

function latestBuildTools(androidHome) {
  const buildToolsDir = join(androidHome, "build-tools");
  if (!existsSync(buildToolsDir)) return "";
  try {
    const versions = readdirSync(buildToolsDir).filter((d) => !d.startsWith(".")).sort();
    return versions[versions.length - 1] || "";
  } catch {
    return "";
  }
}

/** Writes `<apk>.sha256` (hex digest) so the served APK can be proven equal to the built one. */
export function writeApkSidecar(apkPath) {
  const hash = createHash("sha256").update(readFileSync(apkPath)).digest("hex");
  writeFileSync(`${apkPath}.sha256`, `${hash}\n`, "utf8");
  return hash;
}


/** `--target` values and the Rust triple each maps to. Release/sideload stay aarch64 only. */
export const ANDROID_TARGETS = Object.freeze({ aarch64: "aarch64-linux-android", x86_64: "x86_64-linux-android" });

/** Parses build-android argv. Pure; throws on combinations that could leak a preview into the release path. */
export function parseBuildArgs(argv = []) {
  const flag = (name) => argv.includes(name);
  const value = (name) => {
    const i = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
    if (i === -1) return undefined;
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
    return v;
  };
  const opts = {
    pinFirst: flag("--pin-first"),
    sideload: flag("--debug") || flag("--sideload"),
    unsigned: flag("--unsigned"),
    preview: flag("--preview"),
    target: value("--target"),
    out: value("--out"),
  };
  if (opts.target !== undefined && !["aarch64", "x86_64", "both"].includes(opts.target)) {
    throw new Error(`--target must be x86_64, aarch64 or both (got ${opts.target})`);
  }
  if (opts.preview) {
    if (opts.sideload) throw new Error("--preview cannot be combined with --debug/--sideload (preview never stages dist-desktop/VibeSquad.apk)");
    if (opts.unsigned) throw new Error("--preview cannot be combined with --unsigned (previews are debug-signed)");
    if (opts.pinFirst) throw new Error("--preview cannot be combined with --pin-first");
    if (!opts.out) throw new Error("--preview needs --out <dir> under the managed scratch root");
    opts.target = opts.target || "aarch64";
  } else {
    if (opts.out !== undefined) throw new Error("--out is only valid with --preview");
    if (opts.target !== undefined && opts.target !== "aarch64") throw new Error(`--target ${opts.target} requires --preview (release and sideload builds are aarch64 only)`);
  }
  return opts;
}

/** Nearest existing ancestor's realpath + the not-yet-existing tail. */
function realpathLoose(p) {
  let cur = resolve(p);
  const tail = [];
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...tail.reverse());
    } catch {
      const up = dirname(cur);
      if (up === cur) return resolve(p);
      tail.push(cur.slice(up.length).replace(/^[\\/]+/, ""));
      cur = up;
    }
  }
}

/**
 * A preview output dir must sit under `<managed scratch root>/<project>/<unit>/...`: never /tmp (or the OS temp dir),
 * never `..`, never a symlink that leaves the root. Returns the resolved absolute path.
 */
export function assertPreviewOutDir(out, { scratchRoot = resolveManagedScratchRoot(), osTmp = tmpdir() } = {}) {
  const raw = String(out ?? "");
  const bad = (why) => new Error(`refused --out ${raw}: ${why}`);
  if (!raw || !isAbsolute(raw)) throw bad("must be an absolute path");
  if (raw.split(/[\\/]+/).includes("..")) throw bad("contains ..");
  const abs = resolve(raw);
  for (const t of ["/tmp", "/var/tmp", osTmp]) {
    const rel = relative(resolve(t), abs);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      // Only refuse when the managed root is not itself inside that temp dir (test fixtures live under the OS temp).
      const rootRel = relative(resolve(t), resolve(scratchRoot));
      if (rootRel.startsWith("..") || isAbsolute(rootRel)) throw bad("temp directories are not allowed (use vs scratch create)");
    }
  }
  const root = realpathLoose(scratchRoot);
  const real = realpathLoose(abs);
  const rel = relative(root, real);
  const segs = rel.split(sep);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || segs.length < 2 || segs.some((s) => !s)) {
    throw bad(`must be inside <${root}>/<project>/<unit>`);
  }
  return abs;
}

/**
 * Pure build plan. `steps` are the commands buildAndroidApk runs for the Tauri build (release arg arrays are kept
 * literally identical to the pre-preview script); `outputs` are the files the plan may write.
 */
export function planBuild(argv = [], { rootDir = resolve(import.meta.dirname, ".."), tauriCliJs = "<tauri-cli>/tauri.js", scratchRoot, osTmp, nodeExe = process.execPath } = {}) {
  const opts = parseBuildArgs(argv);
  const conf = "src-tauri/tauri.android.conf.json";
  if (!opts.preview) {
    const mode = opts.sideload ? "sideload" : opts.unsigned ? "unsigned" : "release";
    return {
      mode,
      opts,
      steps: [{ id: "build:aarch64", cmd: nodeExe, args: [tauriCliJs, "android", "build", "--apk", "--target", "aarch64", "--ci", "--config", conf] }],
      outputs: [join(rootDir, "dist-desktop", "VibeSquad.apk"), join(rootDir, "dist-desktop", "VibeSquad.apk.sha256")],
    };
  }
  const outDir = assertPreviewOutDir(opts.out, { scratchRoot, osTmp });
  const abis = opts.target === "both" ? ["x86_64", "aarch64"] : [opts.target];
  return {
    mode: "preview",
    opts,
    steps: abis.map((abi) => ({ id: `build:${abi}`, abi, cmd: nodeExe, args: [tauriCliJs, "android", "build", "--apk", "--debug", "--target", abi, "--ci", "--config", conf] })),
    outputs: abis.map((abi) => join(outDir, `VibeSquad-preview-${abi}.apk`)),
    outDir,
  };
}

/** Windows symlink-failure recovery for a preview ABI: where the built .so goes and which Gradle task assembles it (debug flavor). */
export function previewFallback(abi, rootDir, { env = {}, platform = process.platform } = {}) {
  const f = {
    aarch64: { triple: ANDROID_TARGETS.aarch64, jni: "arm64-v8a", flavor: "Arm64" },
    x86_64: { triple: ANDROID_TARGETS.x86_64, jni: "x86_64", flavor: "X86_64" },
  }[abi];
  if (!f) throw new Error(`no preview fallback for ABI ${abi}`);
  const [builtSo] = builtSoCandidates(rootDir, f.triple, env, { profile: "debug", platform });
  return {
    builtSo,
    jniDir: join(rootDir, "src-tauri", "gen", "android", "app", "src", "main", "jniLibs", f.jni),
    task: `assemble${f.flavor}Debug -x rustBuild${f.flavor}Debug`,
  };
}

/** Newest debug APK under gradle's outputs/apk/<flavor>/debug (preview builds), or null. */
export function findDebugApk(rootDir) {
  const out = join(rootDir, "src-tauri", "gen", "android", "app", "build", "outputs", "apk");
  let flavors = [];
  try { flavors = readdirSync(out); } catch { return null; }
  let best = null;
  for (const f of ["universal", ...flavors.filter((x) => x !== "universal")]) {
    const dir = join(out, f, "debug");
    try {
      const apks = readdirSync(dir).filter((n) => n.endsWith(".apk") && !n.endsWith("-unsigned.apk"));
      for (const n of apks) {
        const m = statSync(join(dir, n)).mtimeMs;
        if (!best || m > best.m) best = { p: join(dir, n), m };
      }
    } catch {}
  }
  return best ? best.p : null;
}

/** Case-insensitive env lookup on win32, exact elsewhere. Returns the matching key or null. */
function findEnvKey(env, name, win) {
  if (Object.hasOwn(env, name)) return name;
  if (!win) return null;
  const upper = name.toUpperCase();
  return Object.keys(env).find((k) => k.toUpperCase() === upper) ?? null;
}

/**
 * Linker args injected by cargo-mobile2 v0.22.5 (`src/android/target.rs:197-220`, `generate_cargo_config`) and
 * written into `CARGO_TARGET_<TRIPLE>_RUSTFLAGS` by tauri-cli v2.12.4 (`crates/tauri-cli/src/mobile/android/mod.rs:1127-1146`,
 * `configure_cargo`, called from `android/build.rs:192`).
 */
export const ANDROID_CARGO_MOBILE_LINK_ARGS = Object.freeze([
  "-Clink-arg=-landroid",
  "-Clink-arg=-llog",
  "-Clink-arg=-lOpenSLES",
]);

function hasRustcLinkArg(flags, flag) {
  const splitForm = flag.slice(2); // "link-arg=-l..."
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === flag) return true;
    if (flags[i] === "-C" && flags[i + 1] === splitForm) return true;
  }
  return false;
}

/**
 * Ensures `--remap-path-prefix` flags reach rustc for `targetTriple` during `tauri android build`.
 *
 * Why `CARGO_ENCODED_RUSTFLAGS`:
 *   - tauri-cli v2.12.4 `configure_cargo` (`crates/tauri-cli/src/mobile/android/mod.rs:1127-1146`, called from
 *     `android/build.rs:192`) unconditionally overwrites `CARGO_TARGET_<TRIPLE>_RUSTFLAGS` (`cargo-mobile2` v0.22.5
 *     `src/env.rs:57-59`) with `generate_cargo_config`'s link args (`src/android/target.rs:214-218`:
 *     `-Clink-arg=-landroid`, `-Clink-arg=-llog`, `-Clink-arg=-lOpenSLES`).
 *   - Cargo picks rustflags from one source (first match wins):
 *     CARGO_ENCODED_RUSTFLAGS > RUSTFLAGS > CARGO_TARGET_<TRIPLE>_RUSTFLAGS > target.<triple>.rustflags > build.rustflags.
 *     So neither `CARGO_TARGET_<TRIPLE>_RUSTFLAGS` (overwritten) nor `build.rustflags`/`target.<triple>.rustflags`
 *     (loses to `CARGO_TARGET_<TRIPLE>_RUSTFLAGS`, and `tauri android build` doesn't forward cargo `--config` args)
 *     can deliver the remap without leaking the username in argv.
 *   - Therefore, when `prefixes` is non-empty, this delivers flags via `CARGO_ENCODED_RUSTFLAGS`. Because that beats
 *     `CARGO_TARGET_<TRIPLE>_RUSTFLAGS`, on the path where neither `CARGO_ENCODED_RUSTFLAGS` nor `RUSTFLAGS` was
 *     already set, we prepend any missing `ANDROID_CARGO_MOBILE_LINK_ARGS` plus any existing
 *     `CARGO_TARGET_<TRIPLE>_RUSTFLAGS` flags first so cargo-mobile2's link args are preserved.
 * Returned `flags` contain the username and must never be logged.
 */
export function androidRustRemapChildEnv(env, prefixes, { targetTriple = ANDROID_TARGETS.aarch64, platform = process.platform } = {}) {
  if (!prefixes?.length) return rustRemapChildEnv(env, prefixes, { platform });
  const win = platform === "win32";
  const encodedKey = findEnvKey(env, "CARGO_ENCODED_RUSTFLAGS", win);
  const plainKey = findEnvKey(env, "RUSTFLAGS", win);
  if (encodedKey || plainKey) return rustRemapChildEnv(env, prefixes, { platform });
  const seeded = { ...env };
  const targetVar = `CARGO_TARGET_${String(targetTriple).toUpperCase().replace(/-/g, "_")}_RUSTFLAGS`;
  const targetKey = findEnvKey(seeded, targetVar, win);
  const targetFlags = targetKey ? String(seeded[targetKey] ?? "").split(/\s+/).filter(Boolean) : [];
  if (targetKey) {
    const upper = targetVar.toUpperCase();
    for (const k of Object.keys(seeded)) if (k === targetVar || (win && k.toUpperCase() === upper)) delete seeded[k];
  }
  const missingLinkArgs = ANDROID_CARGO_MOBILE_LINK_ARGS.filter((flag) => !hasRustcLinkArg(targetFlags, flag));
  const existing = [...missingLinkArgs, ...targetFlags];
  seeded.CARGO_ENCODED_RUSTFLAGS = existing.join("\x1f");
  return rustRemapChildEnv(seeded, prefixes, { platform });
}

/**
 * Minimal bounds-checked ELF32/ELF64 `DT_NEEDED` parser (reads `SHT_DYNAMIC` + linked `SHT_STRTAB`).
 * Returns `{ ok: true, needed: string[] }` or `{ ok: false, reason: string }` so callers can fail-soft when unreadable.
 */
export function parseElfNeeded(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (data.length < 52) return { ok: false, reason: "file too small for ELF header" };
  if (data[0] !== 0x7f || data[1] !== 0x45 || data[2] !== 0x4c || data[3] !== 0x46) {
    return { ok: false, reason: "missing ELF magic" };
  }
  const eiClass = data[4]; // 1 = ELF32, 2 = ELF64
  const eiData = data[5]; // 1 = LE, 2 = BE
  if (eiClass !== 1 && eiClass !== 2) return { ok: false, reason: `unsupported ELF class ${eiClass}` };
  if (eiData !== 1 && eiData !== 2) return { ok: false, reason: `unsupported ELF endianness ${eiData}` };
  const is64 = eiClass === 2;
  const le = eiData === 1;
  if (is64 && data.length < 64) return { ok: false, reason: "file too small for ELF64 header" };

  const u16 = (off) => (le ? data.readUInt16LE(off) : data.readUInt16BE(off));
  const u32 = (off) => (le ? data.readUInt32LE(off) : data.readUInt32BE(off));
  const u64 = (off) => (le ? data.readBigUInt64LE(off) : data.readBigUInt64BE(off));
  const toSafe = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 0 ? n : -1;
  };

  const shOff = is64 ? toSafe(u64(40)) : u32(32);
  const shEntSize = u16(is64 ? 58 : 46);
  const shNum = u16(is64 ? 60 : 48);
  const minShEnt = is64 ? 64 : 40;
  if (shOff <= 0 || shNum === 0) return { ok: false, reason: "no section headers" };
  if (shEntSize < minShEnt || shOff + shNum * shEntSize > data.length) {
    return { ok: false, reason: "section header table out of bounds" };
  }

  const readSh = (idx) => {
    const o = shOff + idx * shEntSize;
    return is64
      ? { type: u32(o + 4), offset: toSafe(u64(o + 24)), size: toSafe(u64(o + 32)), link: u32(o + 40), entSize: toSafe(u64(o + 56)) }
      : { type: u32(o + 4), offset: u32(o + 16), size: u32(o + 20), link: u32(o + 24), entSize: u32(o + 36) };
  };

  let dynSh = null;
  for (let i = 0; i < shNum; i++) {
    const sh = readSh(i);
    if (sh.type === 6) { // SHT_DYNAMIC
      dynSh = sh;
      break;
    }
  }
  if (!dynSh) return { ok: false, reason: "missing SHT_DYNAMIC section" };
  if (dynSh.offset < 0 || dynSh.size < 0 || dynSh.offset + dynSh.size > data.length) {
    return { ok: false, reason: "dynamic section out of bounds" };
  }
  if (dynSh.link >= shNum) return { ok: false, reason: "dynamic string table index out of bounds" };
  const strSh = readSh(dynSh.link);
  if (strSh.type !== 3) return { ok: false, reason: "dynamic sh_link is not SHT_STRTAB" };
  if (strSh.offset < 0 || strSh.size < 0 || strSh.offset + strSh.size > data.length) {
    return { ok: false, reason: "dynamic string table out of bounds" };
  }

  const minDynEnt = is64 ? 16 : 8;
  const dynEnt = dynSh.entSize === 0 ? minDynEnt : dynSh.entSize;
  if (dynEnt < minDynEnt) return { ok: false, reason: `invalid dynamic entry size ${dynEnt}` };

  const dynEnd = dynSh.offset + dynSh.size;
  const strEnd = strSh.offset + strSh.size;
  const needed = [];
  for (let off = dynSh.offset; off + dynEnt <= dynEnd; off += dynEnt) {
    const tag = is64 ? u64(off) : BigInt(u32(off));
    if (tag === 0n) break; // DT_NULL
    if (tag !== 1n) continue; // DT_NEEDED
    const val = is64 ? toSafe(u64(off + 8)) : u32(off + 4);
    if (val < 0 || strSh.offset + val >= strEnd) return { ok: false, reason: "DT_NEEDED offset out of bounds" };
    const start = strSh.offset + val;
    const nul = data.indexOf(0, start);
    if (nul === -1 || nul >= strEnd) return { ok: false, reason: "unterminated DT_NEEDED string" };
    needed.push(data.subarray(start, nul).toString("utf8"));
  }
  return { ok: true, needed };
}

/** Required Android system libraries expected in `libvibesquad_desktop_lib.so` `DT_NEEDED`. */
export const REQUIRED_ANDROID_NEEDED_LIBS = Object.freeze(["libandroid.so", "liblog.so"]);

/**
 * Verifies a built Android `.so` lists `required` libraries in its ELF `DT_NEEDED` entries.
 * Fails closed if the ELF parses and any required library is missing; fails soft to a warning if unreadable.
 */
export function checkAndroidSoNeeded({
  soPath,
  buf,
  required = REQUIRED_ANDROID_NEEDED_LIBS,
  label = "libvibesquad_desktop_lib.so",
  log = console.log,
  warn = console.warn,
} = {}) {
  let bytes = buf;
  if (!bytes) {
    if (!soPath || !existsSync(soPath)) {
      const warning = `${label} not found`;
      warn(`[build:android] NEEDED guard skipped (${warning})`);
      return { checked: false, needed: null, warning };
    }
    try {
      bytes = readFileSync(soPath);
    } catch (err) {
      const warning = `could not read ${label}: ${err.message}`;
      warn(`[build:android] NEEDED guard skipped (${warning})`);
      return { checked: false, needed: null, warning };
    }
  }
  const parsed = parseElfNeeded(bytes);
  if (!parsed.ok) {
    warn(`[build:android] NEEDED guard skipped (cannot parse ELF for ${label}: ${parsed.reason})`);
    return { checked: false, needed: null, warning: parsed.reason };
  }
  const missing = required.filter((lib) => !parsed.needed.includes(lib));
  if (missing.length) {
    throw new Error(
      `build-android: built ${label} is missing required DT_NEEDED libraries: ${missing.join(", ")} ` +
        `(found: ${parsed.needed.join(", ") || "none"})`,
    );
  }
  log(`[build:android] NEEDED guard: OK (${parsed.needed.join(", ")})`);
  return { checked: true, needed: parsed.needed };
}

/**
 * Runs `checkAndroidSoNeeded` against the built disk `.so` (preferred) or the matching `.so` inside `apkPath`.
 */
export function assertAndroidSoNeeded({
  rootDir,
  targetTriple = ANDROID_TARGETS.aarch64,
  env = process.env,
  profile = "release",
  platform = process.platform,
  apkPath,
  required = REQUIRED_ANDROID_NEEDED_LIBS,
  log = console.log,
  warn = console.warn,
} = {}) {
  const diskSo = builtSoCandidates(rootDir, targetTriple, env, { profile, platform }).find((p) => existsSync(p));
  if (diskSo) {
    return checkAndroidSoNeeded({ soPath: diskSo, required, label: "libvibesquad_desktop_lib.so", log, warn });
  }
  if (apkPath && existsSync(apkPath)) {
    const soEntries = readZipSoEntries(readFileSync(apkPath));
    const main = soEntries.find((e) => /(?:^|\/)libvibesquad_desktop_lib\.so$/i.test(e.name)) || soEntries[0];
    if (main) {
      return checkAndroidSoNeeded({ buf: main.data, required, label: main.name, log, warn });
    }
  }
  warn("[build:android] NEEDED guard skipped (no built .so found)");
  return { checked: false, needed: null, warning: "no built .so found" };
}

/**
 * Adds `-Dorg.gradle.daemon=false` to `GRADLE_OPTS` (case-insensitive key on win32) while preserving any existing
 * options and replacing any prior `-Dorg.gradle.daemon=...` setting, so Gradle never leaves a daemon behind.
 */
export function withNoGradleDaemon(env = {}, { platform = process.platform } = {}) {
  const win = platform === "win32";
  const out = { ...env };
  const key = findEnvKey(out, "GRADLE_OPTS", win);
  const existing = key ? String(out[key] ?? "").trim() : "";
  if (key && key !== "GRADLE_OPTS") delete out[key];
  const tokens = existing ? existing.split(/\s+/).filter((t) => t && !/^-Dorg\.gradle\.daemon=/i.test(t)) : [];
  tokens.push("-Dorg.gradle.daemon=false");
  out.GRADLE_OPTS = tokens.join(" ");
  return out;
}

/**
 * Extracts entries from an APK (ZIP) buffer using Node's built-in zlib.
 * Fails closed on malformed, encrypted, ZIP64, or unsupported-compression archives.
 */
export function readZipEntries(buf, { filter = () => true } = {}) {
  const zip = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (zip.length < 22) throw new Error("build-android: APK is not a valid zip (too small to inspect entries)");
  const minOffset = Math.max(0, zip.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = zip.length - 22; i >= minOffset; i--) {
    if (zip.readUInt32LE(i) !== 0x06054b50) continue;
    const commentLen = zip.readUInt16LE(i + 20);
    if (i + 22 + commentLen === zip.length) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error("build-android: APK is not a valid zip (missing end-of-central-directory)");
  const cdCount = zip.readUInt16LE(eocd + 10);
  const cdSize = zip.readUInt32LE(eocd + 12);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  if (cdCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("build-android: APK uses ZIP64, cannot inspect entries safely");
  }
  if (cdOffset + cdSize > eocd) throw new Error("build-android: APK central directory is out of bounds");
  const entries = [];
  let pos = cdOffset;
  for (let i = 0; i < cdCount; i++) {
    if (pos + 46 > eocd || zip.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("build-android: APK central directory entry is malformed");
    }
    const flags = zip.readUInt16LE(pos + 8);
    const method = zip.readUInt16LE(pos + 10);
    const compSize = zip.readUInt32LE(pos + 20);
    const uncompSize = zip.readUInt32LE(pos + 24);
    const nameLen = zip.readUInt16LE(pos + 28);
    const extraLen = zip.readUInt16LE(pos + 30);
    const commentLen = zip.readUInt16LE(pos + 32);
    const localOffset = zip.readUInt32LE(pos + 42);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > eocd) throw new Error("build-android: APK central directory entry exceeds bounds");
    const name = zip.subarray(pos + 46, pos + 46 + nameLen).toString("utf8").replace(/\\/g, "/");
    pos = nextPos;
    if (!filter(name)) continue;
    if (flags & 0x0001) throw new Error("build-android: APK zip entry is encrypted");
    if (localOffset + 30 > cdOffset || zip.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error("build-android: APK local file header is malformed");
    }
    const localNameLen = zip.readUInt16LE(localOffset + 26);
    const localExtraLen = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > cdOffset) throw new Error("build-android: APK zip entry exceeds bounds");
    const comp = zip.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = comp;
    } else if (method === 8) {
      try {
        data = inflateRawSync(comp);
      } catch {
        throw new Error("build-android: APK zip entry could not be inflated");
      }
    } else {
      throw new Error(`build-android: APK zip entry uses unsupported compression method ${method}`);
    }
    if (data.length !== uncompSize) throw new Error("build-android: APK zip entry size mismatch");
    entries.push({ name, data });
  }
  return entries;
}

/**
 * Extracts all `lib/**\/*.so` entries from an APK (ZIP) buffer using Node's built-in zlib.
 * Fails closed on malformed, encrypted, ZIP64, or unsupported-compression archives.
 */
export function readZipSoEntries(buf) {
  return readZipEntries(buf, { filter: (name) => /^lib\/.+\.so$/i.test(name) });
}

function listSoFilesRecursive(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) out.push(...listSoFilesRecursive(full));
    else if (st.isFile() && entry.toLowerCase().endsWith(".so")) out.push(full);
  }
  return out;
}

function builtSoCandidates(rootDir, targetTriple, env = process.env, { profile = "release", platform = process.platform } = {}) {
  const candidates = [join(rootDir, "src-tauri", "target", targetTriple, profile, "libvibesquad_desktop_lib.so")];
  const win = platform === "win32";
  const targetDirKey = findEnvKey(env, "CARGO_TARGET_DIR", win);
  const customTarget = targetDirKey ? String(env[targetDirKey] ?? "").trim() : "";
  if (customTarget) {
    const resolved = isAbsolute(customTarget) || (win && win32Path.isAbsolute(customTarget))
      ? customTarget
      : resolve(rootDir, "src-tauri", customTarget);
    candidates.unshift(join(resolved, targetTriple, profile, "libvibesquad_desktop_lib.so"));
  }
  return [...new Set(candidates)];
}

/**
 * Fail-closed privacy scan of the built `.so` files (Cargo target output + every `jniLibs/**\/*.so`, incl. the
 * Windows symlink-fallback copy), every `lib/**\/*.so` entry inside the built APK zip, and the raw APK bytes.
 * Throws with hit counts by prefix role only — never prints paths or usernames.
 */
export function scanAndroidHostPaths({
  rootDir,
  apkPath,
  prefixes,
  env = process.env,
  targetTriple = ANDROID_TARGETS.aarch64,
  profile = "release",
  platform = process.platform,
  log = console.log,
} = {}) {
  if (!prefixes?.length) {
    throw new Error("build-android: cannot run host-path scan with no host path prefixes");
  }
  const seenFiles = new Set();
  const hits = {};
  let scannedSoCount = 0;
  const record = (buf) => {
    for (const [role, count] of Object.entries(hostPathHits(buf, prefixes))) {
      hits[role] = (hits[role] ?? 0) + count;
    }
  };
  const scanFile = (filePath) => {
    if (!existsSync(filePath)) return;
    let key = filePath;
    try { key = realpathSync(filePath); } catch {}
    if (seenFiles.has(key)) return;
    seenFiles.add(key);
    record(readFileSync(filePath));
    scannedSoCount++;
  };
  for (const candidate of builtSoCandidates(rootDir, targetTriple, env, { profile, platform })) {
    scanFile(candidate);
  }
  const jniLibsDir = join(rootDir, "src-tauri", "gen", "android", "app", "src", "main", "jniLibs");
  for (const soFile of listSoFilesRecursive(jniLibsDir)) {
    scanFile(soFile);
  }
  const apkBuf = readFileSync(apkPath);
  const apkEntries = readZipEntries(apkBuf);
  let apkSoCount = 0;
  for (const entry of apkEntries) {
    if (/^lib\/.+\.so$/i.test(entry.name)) {
      apkSoCount++;
      scannedSoCount++;
    }
    record(entry.data);
  }
  record(apkBuf);
  if (scannedSoCount === 0) {
    throw new Error("build-android: no .so native libraries found for the host-path scan (refusing to sign/stage unscanned APK)");
  }
  if (Object.keys(hits).length) {
    throw new Error(
      `build-android: built Android artifacts still contain host paths (hits by prefix: ${JSON.stringify(hits)}); ` +
        "either the --remap-path-prefix flags did not reach rustc (check whether tauri android build / Gradle forwarded CARGO_ENCODED_RUSTFLAGS, or a target.*.rustflags config overrode it) " +
        "or a crate embeds a path remapping cannot rewrite (env!(\"CARGO_MANIFEST_DIR\") / OUT_DIR as a string).",
    );
  }
  log(`[build:android] host-path scan: 0 hits (${scannedSoCount} .so, ${apkEntries.length} apk entries + apk bytes)`);
  return { scannedSoCount, apkSoCount, entryCount: apkEntries.length, hits: {} };
}

/**
 * Parses standalone `--scan-only <path.apk|.so>` CLI args (with optional `--home <dir>` and `--platform <win32|linux|darwin>`).
 * Returns null when `--scan-only` is not present.
 */
export function parseScanOnlyArgs(argv = []) {
  const hasFlag = (name) => argv.some((a) => a === name || a.startsWith(`${name}=`));
  if (!hasFlag("--scan-only")) return null;
  const conflict = ["--preview", "--debug", "--sideload", "--unsigned", "--pin-first", "--target", "--out"].find(hasFlag);
  if (conflict) throw new Error(`--scan-only cannot be combined with ${conflict}`);
  const readVal = (name) => {
    const i = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
    if (i === -1) return undefined;
    if (argv[i].startsWith(`${name}=`)) {
      const v = argv[i].slice(name.length + 1);
      if (!v) throw new Error(`${name} needs a value`);
      return v;
    }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
    return v;
  };
  const scanOnly = readVal("--scan-only");
  const home = readVal("--home");
  const platform = readVal("--platform");
  if (platform !== undefined && !["win32", "linux", "darwin"].includes(platform)) {
    throw new Error(`--platform must be win32, linux, or darwin (got ${platform})`);
  }
  return { scanOnly, ...(home !== undefined ? { home } : {}), ...(platform !== undefined ? { platform } : {}) };
}

/**
 * Standalone fail-closed privacy scan for a single `.apk` or `.so` file.
 * Scans UTF-8 + UTF-16LE (both alignments), case-insensitive, both slash styles via `hostPathHits`.
 * For `.apk`, scans every extracted zip entry (requiring at least one `lib/**\/*.so`) plus the raw APK bytes.
 * Never prints host paths, usernames, or flags — only hit counts by prefix role.
 */
export function scanArtifactFile(filePath, {
  prefixes,
  env = process.env,
  home = homedir(),
  repoRoots,
  platform = process.platform,
  rootDir = resolve(import.meta.dirname, ".."),
  log = console.log,
} = {}) {
  if (!filePath || !existsSync(filePath)) {
    throw new Error("build-android: --scan-only target file not found");
  }
  const lower = String(filePath).toLowerCase();
  const isApk = lower.endsWith(".apk");
  const isSo = lower.endsWith(".so");
  if (!isApk && !isSo) {
    throw new Error("build-android: --scan-only expects a .apk or .so file");
  }
  const resolvedRoots = repoRoots ?? (platform === process.platform ? [rootDir, (() => { try { return realpathSync(rootDir); } catch { return rootDir; } })()] : []);
  const effectiveEnv = platform === process.platform ? env : {};
  const scanPrefixes = prefixes ?? hostPathPrefixes({ env: effectiveEnv, home, repoRoots: [...new Set(resolvedRoots)], platform });
  if (!scanPrefixes.length) {
    throw new Error("build-android: cannot run --scan-only with no host path prefixes");
  }
  const hits = {};
  const record = (buf) => {
    for (const [role, count] of Object.entries(hostPathHits(buf, scanPrefixes))) {
      hits[role] = (hits[role] ?? 0) + count;
    }
  };
  const buf = readFileSync(filePath);
  let scannedSoCount = 0;
  let entryCount = 0;
  if (isApk) {
    const entries = readZipEntries(buf);
    entryCount = entries.length;
    for (const entry of entries) {
      if (/^lib\/.+\.so$/i.test(entry.name)) scannedSoCount++;
      record(entry.data);
    }
    record(buf);
    if (scannedSoCount === 0) {
      throw new Error("build-android: no lib/**/*.so entries found in APK (refusing to pass unscanned APK)");
    }
  } else {
    record(buf);
    scannedSoCount = 1;
  }
  if (Object.keys(hits).length) {
    throw new Error(`build-android: host paths found in artifact (hits by prefix: ${JSON.stringify(hits)})`);
  }
  log(`[build:android] scan-only: 0 hits (${isApk ? `${scannedSoCount} .so, ${entryCount} apk entries + apk bytes` : "1 .so"})`);
  return { kind: isApk ? "apk" : "so", scannedSoCount, entryCount, hits: {} };
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const BUILD_PATH_SEP = String.raw`(?:\\+|\\?\/)`;
const BUILD_PATH_VERBATIM = String.raw`(?:(?:\\+|\\?\/){2}\?(?:\\+|\\?\/))?`;
const BUILD_PATH_END = String.raw`(?=$|[\s"'\`\\\/\x1f=,;:\)\]\}>])`;

/**
 * Redacts build-host home and remap source paths from child stdout/stderr/error text so failures (such as tauri-cli
 * dumping `CARGO_ENCODED_RUSTFLAGS` when `gradlew.bat` fails) never leak build-host paths into logs or stderr.
 * Matches longest prefix first in a single pass, case-insensitively, across raw `\`, escaped `\\`/`\\\\`, forward `/`,
 * and `\\?\` / `\\\\?\\` / `//?/` verbatim forms. Never touches the env sent to the compiler.
 */
export function redactBuildOutput(text, prefixes = []) {
  if (text === null || text === undefined) return "";
  const str = Buffer.isBuffer(text) ? text.toString("utf8") : String(text);
  if (!str || !prefixes?.length) return str;
  const seen = new Set();
  const entries = [];
  for (const p of prefixes) {
    const raw = String(p?.from ?? "").replace(/^(?:\\\\\?\\|\/\/\?\/)/, "");
    if (!raw) continue;
    const key = raw.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    entries.push({ from: raw.replace(/[\\/]+$/, ""), to: String(p?.to ?? "<host-path>") });
  }
  if (!entries.length) return str;
  entries.sort((a, b) => b.from.length - a.from.length);
  const active = [];
  for (const { from, to } of entries) {
    const segs = from.split(/[\\/]+/).filter(Boolean).map(escapeRegex);
    if (!segs.length) continue;
    const isDrive = /^[A-Za-z]:$/.test(segs[0]);
    if (isDrive && segs.length < 2) continue; // never redact a bare drive letter
    const pattern = isDrive
      ? `(?<![A-Za-z0-9])${BUILD_PATH_VERBATIM}${segs[0]}${BUILD_PATH_SEP}${segs.slice(1).join(BUILD_PATH_SEP)}${BUILD_PATH_END}`
      : `${BUILD_PATH_SEP}${segs.join(BUILD_PATH_SEP)}${BUILD_PATH_END}`;
    active.push({ pattern, to });
  }
  if (!active.length) return str;
  const re = new RegExp(active.map((e) => `(${e.pattern})`).join("|"), "gi");
  return str.replace(re, (...args) => {
    for (let i = 0; i < active.length; i++) {
      if (args[i + 1] !== undefined) return active[i].to;
    }
    return args[0];
  });
}

const defaultStdoutWrite = (chunk) => process.stdout.write(chunk);
const defaultStderrWrite = (chunk) => process.stderr.write(chunk);

function redactBuildError(err, prefixes) {
  if (!err || typeof err !== "object") return err;
  const out = new Error(redactBuildOutput(err.message ?? String(err), prefixes));
  out.name = err.name || "Error";
  if (err.code !== undefined) out.code = err.code;
  if (err.errno !== undefined) out.errno = err.errno;
  if (err.syscall !== undefined) out.syscall = err.syscall;
  if (err.path !== undefined) out.path = typeof err.path === "string" ? redactBuildOutput(err.path, prefixes) : err.path;
  if (err.status !== undefined) out.status = err.status;
  if (err.signal !== undefined) out.signal = err.signal;
  if (err.pid !== undefined) out.pid = err.pid;
  if (err.stdout !== undefined && err.stdout !== null) out.stdout = redactBuildOutput(err.stdout, prefixes);
  if (err.stderr !== undefined && err.stderr !== null) out.stderr = redactBuildOutput(err.stderr, prefixes);
  if (Array.isArray(err.output)) {
    out.output = err.output.map((chunk) => (chunk === null || chunk === undefined ? chunk : redactBuildOutput(chunk, prefixes)));
  }
  if (typeof err.stack === "string") out.stack = redactBuildOutput(err.stack, prefixes);
  return out;
}

/**
 * Creates a line-buffered streaming redactor. Complete lines (terminated by `\n`, `\r\n`, or `\r` followed by more data)
 * are redacted and forwarded to `write` immediately; the trailing partial line is held until the next chunk or `flush()`
 * so build-host paths cannot leak by splitting across stream chunks. Uses `StringDecoder` to preserve split UTF-8 bytes.
 */
export function createLineRedactor(prefixes = [], write = () => {}) {
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let flushed = false;
  const emitLines = () => {
    let out = "";
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      const ch = buf.charCodeAt(i);
      if (ch === 10 /* \n */) {
        out += redactBuildOutput(buf.slice(start, i + 1), prefixes);
        start = i + 1;
      } else if (ch === 13 /* \r */) {
        if (i + 1 >= buf.length) break; // wait to distinguish bare \r from \r\n split across chunks
        if (buf.charCodeAt(i + 1) === 10) {
          out += redactBuildOutput(buf.slice(start, i + 2), prefixes);
          i += 1;
          start = i + 1;
        } else {
          out += redactBuildOutput(buf.slice(start, i + 1), prefixes);
          start = i + 1;
        }
      }
    }
    if (start > 0) buf = buf.slice(start);
    if (out) write(out);
  };
  return {
    push(chunk) {
      if (chunk === null || chunk === undefined) return;
      flushed = false;
      const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      if (!text) return;
      buf += text;
      emitLines();
    },
    flush() {
      if (flushed) return;
      flushed = true;
      buf += decoder.end();
      emitLines();
      if (buf) {
        const tail = buf;
        buf = "";
        write(redactBuildOutput(tail, prefixes));
      }
    },
  };
}

function makeExecError(cmd, args, { status = null, signal = null, pid, error = null }, redactPrefixes = []) {
  const message = error
    ? redactBuildOutput(error.message ?? String(error), redactPrefixes)
    : `Command failed: ${redactBuildOutput([cmd, ...args].join(" "), redactPrefixes)}`;
  const err = new Error(message);
  err.status = status ?? null;
  err.signal = signal ?? null;
  if (pid !== undefined) err.pid = pid;
  if (error) {
    if (error.code !== undefined) err.code = error.code;
    if (error.errno !== undefined) err.errno = error.errno;
    if (error.syscall !== undefined) err.syscall = error.syscall;
    if (error.path !== undefined) err.path = typeof error.path === "string" ? redactBuildOutput(error.path, redactPrefixes) : error.path;
  }
  err.stdout = null;
  err.stderr = null;
  err.output = [null, null, null];
  return err;
}

/**
 * Spawns a build subprocess with piped stdout/stderr, streaming each line live through `createLineRedactor` to
 * `stdoutWrite`/`stderrWrite` with no buffer cap while keeping `env` untouched for the compiler. Rejects with an
 * Error matching `execFileSync(..., { stdio: "inherit" })` semantics (`status`, `signal`, `pid`, redacted message).
 */
export function runRedactedCommand(cmd, args, {
  redactPrefixes = [],
  stdoutWrite = defaultStdoutWrite,
  stderrWrite = defaultStderrWrite,
  ...spawnOpts
} = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, { ...spawnOpts, stdio: ["inherit", "pipe", "pipe"] });
    const outRedactor = createLineRedactor(redactPrefixes, stdoutWrite);
    const errRedactor = createLineRedactor(redactPrefixes, stderrWrite);
    let settled = false;
    let spawnErr = null;
    const finish = (status, signal) => {
      if (settled) return;
      settled = true;
      outRedactor.flush();
      errRedactor.flush();
      if (spawnErr || status !== 0 || signal) {
        rejectPromise(makeExecError(cmd, args, { status, signal, pid: child.pid ?? 0, error: spawnErr }, redactPrefixes));
      } else {
        resolvePromise(null);
      }
    };
    child.stdout?.on("data", (chunk) => outRedactor.push(chunk));
    child.stderr?.on("data", (chunk) => errRedactor.push(chunk));
    child.stdout?.on("end", () => outRedactor.flush());
    child.stderr?.on("end", () => errRedactor.flush());
    child.on("error", (err) => {
      spawnErr = err;
      if (!child.pid) finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

function replayRedactedStreamFile(streamPath, stdoutWrite, stderrWrite) {
  if (!existsSync(streamPath)) return;
  const fd = openSync(streamPath, "r");
  const decoder = new StringDecoder("utf8");
  const buf = Buffer.allocUnsafe(64 * 1024);
  let pending = "";
  const emitRecord = (line) => {
    if (!line) return;
    const rec = JSON.parse(line);
    if (rec.s === "err") stderrWrite(rec.d);
    else stdoutWrite(rec.d);
  };
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      pending += decoder.write(buf.subarray(0, n));
      let nl;
      while ((nl = pending.indexOf("\n")) !== -1) {
        emitRecord(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
    }
    pending += decoder.end();
    if (pending.trim()) emitRecord(pending);
  } finally {
    closeSync(fd);
  }
}

/**
 * Synchronous bridge for `buildAndroidApk` (kept sync to preserve its exported contract across callers/tests).
 * Runs `runRedactedCommand` in a Node helper process that inherits stdio directly when `stdoutWrite`/`stderrWrite`
 * are defaults (live interleaved output, zero `maxBuffer` cap, unchanged child `env`, Win32-safe without extra fds).
 */
export function runRedactedCommandSync(cmd, args, {
  redactPrefixes = [],
  stdoutWrite = defaultStdoutWrite,
  stderrWrite = defaultStderrWrite,
  cwd,
  env,
  ...spawnOpts
} = {}) {
  const inherit = stdoutWrite === defaultStdoutWrite && stderrWrite === defaultStderrWrite;
  const tmpDir = mkdtempSync(join(tmpdir(), "vs-redact-"));
  const cfgPath = join(tmpDir, "cfg.json");
  const metaPath = join(tmpDir, "meta.json");
  const streamPath = inherit ? null : join(tmpDir, "stream.jsonl");
  writeFileSync(cfgPath, JSON.stringify({ cmd, args, cwd, redactPrefixes, metaPath, streamPath }), "utf8");
  try {
    const res = spawnSync(
      process.execPath,
      [import.meta.filename, "--__vs-redact-exec", cfgPath],
      { ...spawnOpts, cwd, env, stdio: ["inherit", "inherit", "inherit"] },
    );
    if (streamPath) replayRedactedStreamFile(streamPath, stdoutWrite, stderrWrite);
    if (existsSync(metaPath)) {
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      if (meta.error || meta.status !== 0 || meta.signal) {
        throw makeExecError(cmd, args, meta, redactPrefixes);
      }
      return null;
    }
    if (res.error || res.status !== 0 || res.signal) {
      throw makeExecError(cmd, args, { status: res.status, signal: res.signal, pid: res.pid ?? 0, error: res.error }, redactPrefixes);
    }
    return null;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Builds the Android APK: remote frontend → `tauri android init` (if needed) → deep-link intent-filter
 * → `tauri android build --apk` → host-path scan → sign (if unsigned) → copy to `dist-desktop/VibeSquad.apk`.
 */
export function buildAndroidApk({
  rootDir = resolve(import.meta.dirname, ".."),
  env = process.env,
  exec = execFileSync,
  pinFirst = false,
  debug = false,
  sideload = false,
  unsigned = false,
  preview = false,
  target = undefined,
  outDir = undefined,
  scratchRoot = undefined,
  platform = process.platform,
  home = homedir(),
  debugKeystorePath = DEBUG_KEYSTORE_PATH,
  stdoutWrite = defaultStdoutWrite,
  stderrWrite = defaultStderrWrite,
} = {}) {
  // --debug is an alias of --sideload: a compact (stripped arm64) release build signed with the Android debug keystore.
  sideload = sideload || debug;
  if (sideload && unsigned) throw new Error("--debug/--sideload and --unsigned cannot be combined");
  const require = createRequire(import.meta.url);
  const tauriCliJs = require.resolve("@tauri-apps/cli/tauri.js");
  // Plan first: validates preview flags/--out before any build work. Release/sideload plans carry the same args as always.
  const plan = planBuild(
    [...(pinFirst ? ["--pin-first"] : []), ...(sideload ? ["--sideload"] : []), ...(unsigned ? ["--unsigned"] : []), ...(preview ? ["--preview"] : []), ...(target ? ["--target", target] : []), ...(outDir ? ["--out", outDir] : [])],
    { rootDir, tauriCliJs, scratchRoot },
  );
  const androidEnv = resolveAndroidEnv(env);
  const gradleEnv = withNoGradleDaemon(androidEnv, { platform });
  const repoRoots = [rootDir];
  try { repoRoots.push(realpathSync(rootDir)); } catch {}
  const remapPrefixes = hostPathPrefixes({ env: androidEnv, home, repoRoots: [...new Set(repoRoots)], platform });
  const extraHomes = [...new Set([androidEnv.USERPROFILE, androidEnv.HOME].filter((h) => h && h !== home))];
  const redactPrefixes = extraHomes.length
    ? [...remapPrefixes, ...extraHomes.flatMap((h) => hostPathPrefixes({ env: {}, home: h, repoRoots: [], platform }))]
    : remapPrefixes;
  const remapRoles = [...new Set(remapPrefixes.map((p) => p.role))].join(", ");
  const run = (cmd, args, opts = {}) => {
    const callOpts = { cwd: rootDir, env: androidEnv, ...opts };
    if (exec === execFileSync) {
      return runRedactedCommandSync(cmd, args, { ...callOpts, redactPrefixes, stdoutWrite, stderrWrite });
    }
    try {
      return exec(cmd, args, { ...callOpts, stdio: "inherit" });
    } catch (err) {
      const redacted = redactBuildError(err, redactPrefixes);
      if (redacted.stderr) stderrWrite(redacted.stderr);
      throw redacted;
    }
  };
  const runNode = (args, opts = {}) => run(process.execPath, args, opts);

  // Step 1: lean remote frontend bundle (VITE_VS_REMOTE=1).
  console.log("[build:android] 1/6 Building remote frontend (npm run build:remote)...");
  run(process.platform === "win32" ? "cmd.exe" : "npm", process.platform === "win32" ? ["/d", "/s", "/c", "npm.cmd run build:remote"] : ["run", "build:remote"]);

  // Step 2: initialize the Android project if it doesn't exist yet.
  const genAndroidDir = join(rootDir, "src-tauri", "gen", "android");
  if (!existsSync(genAndroidDir)) {
    console.log("[build:android] 2/6 Initializing Android project (tauri android init)...");
    runNode([tauriCliJs, "android", "init", "--ci", "--config", "src-tauri/tauri.android.conf.json"]);
  } else {
    console.log("[build:android] 2/6 Android project already initialized.");
  }

  // Step 3: sync the VS launcher icons, register the vibesquad://pair deep link and fit the WebView inside the system bars.
  const manifest = join(rootDir, "src-tauri", "gen", "android", "app", "src", "main", "AndroidManifest.xml");
  ensureAndroidIcons(join(rootDir, "src-tauri", "gen", "android", "app", "src", "main", "res"));
  ensureAndroidDeepLinkIntentFilter(manifest);
  ensureAndroidRoundIcon(manifest);
  ensureAndroidCameraPermission(manifest);
  ensureAndroidNotificationPermission(manifest);
  ensureAndroidPushReceivers(manifest);
  const activityDir = join(rootDir, "src-tauri", "gen", "android", "app", "src", "main", "java", "com", "vibesquad", "desktop");
  ensureAndroidSystemBarFit(join(activityDir, "MainActivity.kt"));
  ensureAndroidTrustKotlin(activityDir, undefined, { webDebug: sideload || plan.mode === "preview" });
  ensureAndroidPushKotlin(activityDir);
  const buildTask = join(genAndroidDir, "buildSrc", "src", "main", "java", "com", "vibesquad", "desktop", "kotlin", "BuildTask.kt");
  ensureAndroidBuildTaskCli(buildTask, tauriCliJs);

  if (plan.mode === "preview") {
    // Preview: debug-signed by Gradle, one APK per ABI copied to the caller's scratch dir. Never touches dist-desktop/.
    assertPreviewOutDir(plan.outDir, { scratchRoot }); // re-check the realpath right before writing (TOCTOU vs plan time)
    mkdirSync(plan.outDir, { recursive: true });
    const apkRoot = join(genAndroidDir, "app", "build", "outputs", "apk");
    const apks = [];
    plan.steps.forEach((step, i) => {
      console.log(`[build:android] preview ${i + 1}/${plan.steps.length} Building debug APK (${step.abi})...`);
      for (const f of existsSync(apkRoot) ? readdirSync(apkRoot) : []) rmSync(join(apkRoot, f, "debug"), { recursive: true, force: true });
      const remap = androidRustRemapChildEnv(gradleEnv, remapPrefixes, { targetTriple: ANDROID_TARGETS[step.abi], platform });
      console.log(`[build:android] remapping ${remapPrefixes.length} host path prefixes (${remapRoles}) via ${remap.via}`);
      try {
        runNode([...step.args, ...remap.cargoArgs], { env: remap.env });
      } catch (err) {
        const fb = previewFallback(step.abi, rootDir, { env: androidEnv, platform });
        const builtSo = builtSoCandidates(rootDir, ANDROID_TARGETS[step.abi], androidEnv, { profile: "debug", platform }).find((p) => existsSync(p));
        if (platform !== "win32" || !builtSo) throw err;
        console.log(`[build:android] Windows symlink fallback: copying libvibesquad_desktop_lib.so into jniLibs and running Gradle (debug, ${step.abi})...`);
        mkdirSync(fb.jniDir, { recursive: true });
        copyFileSync(builtSo, join(fb.jniDir, "libvibesquad_desktop_lib.so"));
        run("cmd.exe", ["/d", "/s", "/c", `.\\gradlew.bat --no-daemon ${fb.task}`], { cwd: genAndroidDir, env: gradleEnv });
      }
      const built = findDebugApk(rootDir);
      if (!built) throw new Error(`No built debug APK found under ${apkRoot} for ${step.abi}`);
      const stepTargetTriple = ANDROID_TARGETS[step.abi];
      scanAndroidHostPaths({ rootDir, apkPath: built, prefixes: remapPrefixes, env: androidEnv, targetTriple: stepTargetTriple, profile: "debug", platform });
      assertAndroidSoNeeded({ rootDir, targetTriple: stepTargetTriple, env: androidEnv, profile: "debug", platform, apkPath: built });
      const dest = plan.outputs[i];
      assertPreviewOutDir(plan.outDir, { scratchRoot });
      copyFileSync(built, dest);
      apks.push(dest);
    });
    console.log(`[build:android] Preview APK(s): ${apks.join(", ")}`);
    return { apkPaths: apks, outDir: plan.outDir, preview: true };
  }

  // Step 4: build the release APK.
  // Privacy (SPEC.md / Rel22 audit): remap host paths out of the Rust .so via CARGO_ENCODED_RUSTFLAGS on this child only.
  // The flags themselves contain the username, so only count/roles/via are logged.
  console.log(`[build:android] 3/6 Building release APK (tauri android build --apk)...`);
  const targetTriple = ANDROID_TARGETS.aarch64;
  const remap = androidRustRemapChildEnv(gradleEnv, remapPrefixes, { targetTriple, platform });
  console.log(`[build:android] remapping ${remapPrefixes.length} host path prefixes (${remapRoles}) via ${remap.via}`);
  try {
    runNode([...plan.steps[0].args, ...remap.cargoArgs], { env: remap.env });
  } catch (err) {
    const builtSo = builtSoCandidates(rootDir, targetTriple, androidEnv, { platform }).find((p) => existsSync(p));
    if (platform !== "win32" || !builtSo) throw err;
    console.log(`[build:android] Windows symlink fallback: copying libvibesquad_desktop_lib.so into jniLibs/arm64-v8a and running Gradle (release)...`);
    const jniDir = join(genAndroidDir, "app", "src", "main", "jniLibs", "arm64-v8a");
    mkdirSync(jniDir, { recursive: true });
    copyFileSync(builtSo, join(jniDir, "libvibesquad_desktop_lib.so"));
    const task = "assembleArm64Release -x rustBuildArm64Release";
    run("cmd.exe", ["/d", "/s", "/c", `.\\gradlew.bat --no-daemon ${task}`], { cwd: genAndroidDir, env: gradleEnv });
  }

  // Step 5: locate the built APK (prefer universal, then aarch64) and fail closed on any host path leak before signing/staging.
  console.log("[build:android] 4/6 Locating built APK...");
  const apkOutDir = join(rootDir, "src-tauri", "gen", "android", "app", "build", "outputs", "apk");
  const apk = findBuiltApk(rootDir);
  if (!apk) throw new Error(`No built APK found under ${apkOutDir}`);
  scanAndroidHostPaths({ rootDir, apkPath: apk, prefixes: remapPrefixes, env: androidEnv, targetTriple, platform });
  assertAndroidSoNeeded({ rootDir, targetTriple, env: androidEnv, profile: "release", platform, apkPath: apk });

  // Step 6: sign (if unsigned) and stage into dist-desktop/VibeSquad.apk.
  const distDesktopDir = join(rootDir, "dist-desktop");
  mkdirSync(distDesktopDir, { recursive: true });
  const destApk = join(distDesktopDir, "VibeSquad.apk");
  rmSync(`${destApk}.sha256`, { force: true }); // never leave a stale hash beside a missing/failed APK
  const latest = latestBuildTools(androidEnv.ANDROID_HOME);
  if (!latest) throw new Error(`Android build-tools not found under ${join(androidEnv.ANDROID_HOME, "build-tools")}`);
  const javaExe = androidEnv.JAVA_HOME
    ? join(androidEnv.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java")
    : "java";
  const apksignerJar = join(androidEnv.ANDROID_HOME, "build-tools", latest, "lib", "apksigner.jar");
  let certSha256;
  try {
    if (sideload || unsigned) {
      // Sideload test builds: compact release signed with the Android debug keystore (--sideload/--debug) or raw unsigned (--unsigned). No release pin/keystore; never publishable.
      console.log(`[build:android] 5/6 ${sideload ? "Sideload build (Android debug keystore)" : "Unsigned build"}: skipping release signing and cert pin.`);
      // A stale release marker must never let release.mjs publish this test APK.
      rmSync(join(distDesktopDir, "android-build.json"), { force: true });
      if (sideload) {
        ({ certSha256 } = signSideloadApk({ javaExe, apksignerJar, inputApk: apk, outApk: destApk, cwd: rootDir, exec, keystorePath: debugKeystorePath }));
      } else {
        copyFileSync(apk, destApk);
      }
    } else if (apk.endsWith("-unsigned.apk")) {
      console.log("[build:android] 5/6 Signing APK...");
      const { keystorePath, secretEnv, alias } = ensureAndroidKeystore({ env: androidEnv });
      ({ certSha256 } = signAndVerifyApk({ javaExe, apksignerJar, keystorePath, alias, secretEnv, inputApk: apk, outApk: destApk, cwd: rootDir, exec, pinFirst }));
    } else {
      // Already signed (e.g. by Gradle): still must verify and match the pin before it ships.
      console.log("[build:android] 5/6 Verifying pre-signed APK...");
      copyFileSync(apk, destApk);
      ({ certSha256 } = verifyApkCert({ javaExe, apksignerJar, apk: destApk, cwd: rootDir, env: androidEnv, exec, pinFirst }));
    }
  } catch (err) {
    // A failed sign/verify must not leave an unverified APK staged where sync-runtime or the route could pick it up.
    rmSync(destApk, { force: true });
    rmSync(`${destApk}.sha256`, { force: true });
    throw err;
  }
  writeApkSidecar(destApk);
  console.log(`[build:android] 6/6 Staged ${destApk}`);
  return { apkPath: destApk, certSha256 };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isMain) {
  if (process.argv[2] === "--__vs-redact-exec" && process.argv[3]) {
    const cfgPath = process.argv[3];
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    try { unlinkSync(cfgPath); } catch {}
    const streamFd = cfg.streamPath ? openSync(cfg.streamPath, "a") : null;
    const writeCaptured = (s) => (chunk) => {
      writeSync(streamFd, JSON.stringify({ s, d: chunk }) + "\n");
    };
    const stdoutWrite = streamFd !== null ? writeCaptured("out") : defaultStdoutWrite;
    const stderrWrite = streamFd !== null ? writeCaptured("err") : defaultStderrWrite;
    runRedactedCommand(cfg.cmd, cfg.args, { cwd: cfg.cwd, redactPrefixes: cfg.redactPrefixes, stdoutWrite, stderrWrite })
      .then(
        () => ({ pid: 0, status: 0, signal: null, error: null }),
        (err) => ({
          pid: err.pid ?? 0,
          status: err.status ?? null,
          signal: err.signal ?? null,
          error: err.code !== undefined
            ? { message: err.message, code: err.code, errno: err.errno, syscall: err.syscall, path: err.path }
            : null,
        }),
      )
      .then((meta) => {
        if (streamFd !== null) closeSync(streamFd);
        writeFileSync(cfg.metaPath, JSON.stringify(meta), "utf8");
      })
      .catch((err) => {
        if (streamFd !== null) { try { closeSync(streamFd); } catch {} }
        console.error(err?.message ?? String(err));
        process.exit(1);
      });
  } else {
    const scanOnly = parseScanOnlyArgs(process.argv.slice(2));
    if (scanOnly) {
      try {
        scanArtifactFile(scanOnly.scanOnly, { home: scanOnly.home, platform: scanOnly.platform });
      } catch (err) {
        console.error(err.message);
        process.exit(1);
      }
    } else {
      const o = parseBuildArgs(process.argv.slice(2));
      buildAndroidApk({ pinFirst: o.pinFirst, sideload: o.sideload, unsigned: o.unsigned, preview: o.preview, target: o.target, outDir: o.out });
    }
  }
}
