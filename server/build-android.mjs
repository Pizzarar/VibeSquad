import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findBuiltApk } from "./android-apk-paths.mjs";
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
 * When `tauri android init` is invoked via `node .../tauri.js`, Tauri CLI 2.x writes `executable = "/.../node"` and
 * `args = listOf("tauri", "android", "android-studio-script")` into the generated `BuildTask.kt`, which fails under Gradle
 * with MODULE_NOT_FOUND (`src-tauri/tauri`). Replaces the bare `"tauri"` arg with the resolved `tauri.js` path when
 * `executable` is a node binary. Idempotent: returns false when missing, not node, or already patched.
 */
export function ensureAndroidBuildTaskCli(buildTaskPath, tauriCliJs) {
  if (!existsSync(buildTaskPath) || !tauriCliJs) return false;
  const src = readFileSync(buildTaskPath, "utf8");
  const exeMatch = /val executable = """([^"]+)"""/.exec(src);
  if (!exeMatch || !/(?:^|[\\/])node(?:\.exe)?$/i.test(exeMatch[1])) return false;
  const needle = 'val args = listOf("tauri", "android", "android-studio-script")';
  if (!src.includes(needle)) return false;
  const cliArg = JSON.stringify(tauriCliJs).replace(/\$/g, "\\$");
  writeFileSync(buildTaskPath, src.replace(needle, `val args = listOf(${cliArg}, "android", "android-studio-script")`), "utf8");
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
export function previewFallback(abi, rootDir) {
  const f = {
    aarch64: { triple: ANDROID_TARGETS.aarch64, jni: "arm64-v8a", flavor: "Arm64" },
    x86_64: { triple: ANDROID_TARGETS.x86_64, jni: "x86_64", flavor: "X86_64" },
  }[abi];
  if (!f) throw new Error(`no preview fallback for ABI ${abi}`);
  return {
    builtSo: join(rootDir, "src-tauri", "target", f.triple, "debug", "libvibesquad_desktop_lib.so"),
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

/**
 * Builds the Android APK: remote frontend → `tauri android init` (if needed) → deep-link intent-filter
 * → `tauri android build --apk` → sign (if unsigned) → copy to `dist-desktop/VibeSquad.apk`.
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
  debugKeystorePath = DEBUG_KEYSTORE_PATH,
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
  const run = (cmd, args, opts = {}) => exec(cmd, args, { cwd: rootDir, env: androidEnv, stdio: "inherit", ...opts });
  const runNode = (args, opts = {}) => exec(process.execPath, args, { cwd: rootDir, env: androidEnv, stdio: "inherit", ...opts });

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
  const activityDir = join(rootDir, "src-tauri", "gen", "android", "app", "src", "main", "java", "com", "vibesquad", "desktop");
  ensureAndroidSystemBarFit(join(activityDir, "MainActivity.kt"));
  ensureAndroidTrustKotlin(activityDir, undefined, { webDebug: sideload || plan.mode === "preview" });
  const buildTask = join(genAndroidDir, "buildSrc", "src", "main", "java", "com", "vibesquad", "desktop", "kotlin", "BuildTask.kt");
  if (platform !== "win32") ensureAndroidBuildTaskCli(buildTask, tauriCliJs);

  if (plan.mode === "preview") {
    // Preview: debug-signed by Gradle, one APK per ABI copied to the caller's scratch dir. Never touches dist-desktop/.
    assertPreviewOutDir(plan.outDir, { scratchRoot }); // re-check the realpath right before writing (TOCTOU vs plan time)
    mkdirSync(plan.outDir, { recursive: true });
    const apkRoot = join(genAndroidDir, "app", "build", "outputs", "apk");
    const apks = [];
    plan.steps.forEach((step, i) => {
      console.log(`[build:android] preview ${i + 1}/${plan.steps.length} Building debug APK (${step.abi})...`);
      for (const f of existsSync(apkRoot) ? readdirSync(apkRoot) : []) rmSync(join(apkRoot, f, "debug"), { recursive: true, force: true });
      try {
        runNode(step.args.slice(0));
      } catch (err) {
        const fb = previewFallback(step.abi, rootDir);
        if (platform !== "win32" || !existsSync(fb.builtSo)) throw err;
        console.log(`[build:android] Windows symlink fallback: copying libvibesquad_desktop_lib.so into jniLibs and running Gradle (debug, ${step.abi})...`);
        mkdirSync(fb.jniDir, { recursive: true });
        copyFileSync(fb.builtSo, join(fb.jniDir, "libvibesquad_desktop_lib.so"));
        run("cmd.exe", ["/d", "/s", "/c", `.\\gradlew.bat ${fb.task}`], { cwd: genAndroidDir });
      }
      const built = findDebugApk(rootDir);
      if (!built) throw new Error(`No built debug APK found under ${apkRoot} for ${step.abi}`);
      const dest = plan.outputs[i];
      assertPreviewOutDir(plan.outDir, { scratchRoot });
      copyFileSync(built, dest);
      apks.push(dest);
    });
    console.log(`[build:android] Preview APK(s): ${apks.join(", ")}`);
    return { apkPaths: apks, outDir: plan.outDir, preview: true };
  }

  // Step 4: build the release APK.
  console.log(`[build:android] 3/6 Building release APK (tauri android build --apk)...`);
  const builtSo = join(rootDir, "src-tauri", "target", "aarch64-linux-android", "release", "libvibesquad_desktop_lib.so");
  try {
    runNode(plan.steps[0].args);
  } catch (err) {
    if (process.platform !== "win32" || !existsSync(builtSo)) throw err;
    console.log(`[build:android] Windows symlink fallback: copying libvibesquad_desktop_lib.so into jniLibs/arm64-v8a and running Gradle (release)...`);
    const jniDir = join(genAndroidDir, "app", "src", "main", "jniLibs", "arm64-v8a");
    mkdirSync(jniDir, { recursive: true });
    copyFileSync(builtSo, join(jniDir, "libvibesquad_desktop_lib.so"));
    const task = "assembleArm64Release -x rustBuildArm64Release";
    run("cmd.exe", ["/d", "/s", "/c", `.\\gradlew.bat ${task}`], { cwd: genAndroidDir });
  }

  // Step 5: locate the built APK (prefer universal, then aarch64).
  console.log("[build:android] 4/6 Locating built APK...");
  const apkOutDir = join(rootDir, "src-tauri", "gen", "android", "app", "build", "outputs", "apk");
  const apk = findBuiltApk(rootDir);
  if (!apk) throw new Error(`No built APK found under ${apkOutDir}`);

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
  const o = parseBuildArgs(process.argv.slice(2));
  buildAndroidApk({ pinFirst: o.pinFirst, sideload: o.sideload, unsigned: o.unsigned, preview: o.preview, target: o.target, outDir: o.out });
}
