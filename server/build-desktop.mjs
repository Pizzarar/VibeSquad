import { BUILTIN_SKILLS_PATH, confinedSkillFiles } from "./vs-skills.mjs";
import { TRACKED_ENTRIES } from "./sync-runtime.mjs";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path, { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packagedStamp } from "./stale-runtime.mjs";
import { appendPathEntry, detachUpdaterKeyPassword, updaterKeyChildEnvs, withoutUpdaterKeyPassword } from "./secrets.mjs";
import { hostPathHits, hostPathPrefixes, rustRemapChildEnv } from "./rust-path-remap.mjs";

const rootDir = resolve(import.meta.dirname, "..");
const isMain = isMainModule();

if (isMain) {
  const require = createRequire(import.meta.url);
  const cargoBin = join(homedir(), ".cargo", "bin");
  // Before any child runs: take the updater key password out of process.env (release.mjs passes it in), so nothing
  // spawned here or in imported helpers (ensureTls -> openssl/icacls) inherits it by default.
  const inheritedEnv = detachUpdaterKeyPassword();
  // The snapshot is a plain object: on win32 its key is "Path", so appendPathEntry folds every case variant into one PATH.
  const baseEnv = appendPathEntry(inheritedEnv, cargoBin);
  // Every child (npm, git, taskkill) gets `env` explicitly, which never carries the password. Only `tauri build`
  // (tauriEnv) and `tauri signer sign` (signerEnv) below get it.
  const env = withoutUpdaterKeyPassword(baseEnv);

  const pinLocalCa = process.argv.includes("--pin-local-ca");
  const certsDir = join(rootDir, "src-tauri", "certs");
  mkdirSync(certsDir, { recursive: true });
  const destCa = join(certsDir, "vibesquad-ca.crt");
  if (pinLocalCa) {
    const { ensureTls, tlsDir } = await import("./auth.mjs");
    ensureTls();
    const srcCa = join(tlsDir(), "ca.crt");
    copyFileSync(srcCa, destCa);
    console.log(formatPinnedCaLog(srcCa, destCa));
  } else {
    writeFileSync(destCa, "");
    console.log("[build:desktop] 0/3 Using runtime ~/.vibesquad/tls/ca.crt (generic public installer build; pass --pin-local-ca to embed host CA)");
  }

  if (process.platform === "win32") {
    const cargoTargetDir = resolveCargoTargetDir(rootDir, baseEnv);
    const targetDirs = [...new Set([
      ...[rootDir, realpathSync(rootDir)].map((r) => join(r, "src-tauri", "target")),
      cargoTargetDir,
    ])];
    killTargetVibeSquadProcesses(targetDirs, { env });
  }

  console.log("[build:desktop] 1/4 Building web frontend (dist/)...");
  execFileSync(process.platform === "win32" ? "cmd.exe" : "npm", process.platform === "win32" ? ["/d", "/s", "/c", "npm.cmd run build"] : ["run", "build"], {
    cwd: rootDir,
    env,
    stdio: "inherit",
  });

  /** Same closure as collectNpm() in generate-licenses.mjs: production dependencies + transitive deps/optionalDependencies. */
  function productionClosure() {
    const root = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
    const find = (name, from) => {
      for (let dir = from; ; dir = dirname(dir)) {
        const candidate = join(dir, "node_modules", name);
        if (existsSync(join(candidate, "package.json"))) return candidate;
        if (dirname(dir) === dir) return null;
      }
    };
    const seen = new Map();
    const queue = Object.keys(root.dependencies ?? {}).map((name) => ({ name, from: rootDir, optional: false }));
    while (queue.length) {
      const { name, from, optional } = queue.shift();
      const dir = find(name, from);
      if (!dir) {
        if (optional) continue;
        throw new Error(`build-desktop: ${name} is not installed (run npm install)`);
      }
      if (seen.has(dir)) continue;
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      seen.set(dir, name);
      for (const dep of Object.keys(pkg.dependencies ?? {})) queue.push({ name: dep, from: dir, optional: false });
      for (const dep of Object.keys(pkg.optionalDependencies ?? {})) queue.push({ name: dep, from: dir, optional: true });
    }
    return [...seen.entries()].map(([dir, name]) => ({ dir, name }));
  }

  // Stage the self-contained runtime the installer ships: node.exe + npm, the built app, the server/CLI, and prod node_modules.
  console.log("[build:desktop] 2/4 Staging runtime (src-tauri/runtime/)...");
  const runtimeDir = join(rootDir, "src-tauri", "runtime");
  rmSync(runtimeDir, { recursive: true, force: true });
  mkdirSync(join(runtimeDir, "node_modules"), { recursive: true });
  copyFileSync(process.execPath, join(runtimeDir, process.platform === "win32" ? "node.exe" : "node"));
  const npmSrc = join(dirname(process.execPath), "node_modules", "npm");
  if (!existsSync(join(npmSrc, "bin", "npm-cli.js"))) throw new Error(`Node's bundled npm not found at ${displayBuildPath(npmSrc)}`);
  cpSync(npmSrc, join(runtimeDir, "node_modules", "npm"), { recursive: true });
  for (const entry of ["dist", "public", "server", "cli", "runner"]) cpSync(join(rootDir, entry), join(runtimeDir, entry), { recursive: true });
  stageBuiltinSkills(rootDir, runtimeDir, { env });
  stageRuntimeScripts(rootDir, runtimeDir);
  mkdirSync(join(runtimeDir, "docs", "profiles"), { recursive: true });
  copyFileSync(join(rootDir, "docs", "profiles", "DEFAULT_PACK.md"), join(runtimeDir, "docs", "profiles", "DEFAULT_PACK.md"));
  copyFileSync(join(rootDir, "package.json"), join(runtimeDir, "package.json"));
  copyFileSync(join(rootDir, "teams.example.json"), join(runtimeDir, "teams.example.json"));
  try {
    const gitOut = (...args) => execFileSync("git", ["-C", rootDir, ...args], { env, encoding: "utf8" }).trim();
    const stamp = packagedStamp({ commit: gitOut("rev-parse", "HEAD"), builtAt: new Date().toISOString() });
    writeFileSync(join(runtimeDir, "build-stamp.json"), JSON.stringify(stamp));
    console.log(`[build:desktop] stamped runtime with commit ${stamp.commit.slice(0, 7)}`);
  } catch {
    console.warn("[build:desktop] no git commit to stamp; stale-runtime guard disabled for this build");
  }
  const closure = productionClosure();
  for (const { dir, name } of closure) cpSync(dir, join(runtimeDir, "node_modules", ...name.split("/")), { recursive: true, dereference: true });
  console.log(`[build:desktop] staged runtime with ${closure.length} production packages`);

  const licenseFile = join(rootDir, "public", "THIRD-PARTY-LICENSES.txt");
  const defaultKeyPath = join(homedir(), ".tauri", "vibesquad-updater.key");
  const signingKeyPath = baseEnv.TAURI_SIGNING_PRIVATE_KEY_PATH || (existsSync(defaultKeyPath) ? defaultKeyPath : "");
  const hasSigningKey = Boolean(signingKeyPath && existsSync(signingKeyPath));
  // Same resolver as release.mjs; the value the desk passed (even "" = no password) wins, so no second store read.
  const { tauri: tauriKeyEnv, signer: signerEnv } = updaterKeyChildEnvs(baseEnv, { keyPath: hasSigningKey ? signingKeyPath : "" });
  if (hasSigningKey) {
    console.log(formatSigningKeyLog(signingKeyPath));
  }

  console.log("[build:desktop] 3/4 Building Tauri 2 NSIS installer...");
  const cfgAt = process.argv.indexOf("--config");
  const tauriConfigArgs = cfgAt > 0 && process.argv[cfgAt + 1] ? ["--config", process.argv[cfgAt + 1]] : [];
  const tauriCliJs = require.resolve("@tauri-apps/cli/tauri.js");
  // Privacy (audit rn-31b210f0dd49): remap host paths (home, CARGO_HOME, RUSTUP_HOME, repo) out of the Rust binary.
  // Only the `tauri build` child gets the remap: tauriEnv is tauriKeyEnv (updater-key handling unchanged) with only the
  // rustflags keys changed. The flags themselves name the username, so they are never logged.
  const remapPrefixes = hostPathPrefixes({ env: baseEnv, home: homedir(), repoRoots: [...new Set([rootDir, realpathSync(rootDir)])] });
  const remap = rustRemapChildEnv(tauriKeyEnv, remapPrefixes);
  const tauriEnv = remap.env;
  console.log(`[build:desktop] remapping ${remapPrefixes.length} host path prefixes (${[...new Set(remapPrefixes.map((p) => p.role))].join(", ")}) via ${remap.via}`);
  execFileSync(process.execPath, [tauriCliJs, "build", "--bundles", "nsis", ...tauriConfigArgs, ...(remap.cargoArgs.length ? ["--", ...remap.cargoArgs] : [])], {
    cwd: rootDir,
    env: tauriEnv,
    stdio: "inherit",
  });
  // Fail closed before the installer is copied to dist-desktop/: the built app binary must carry no host path.
  const { appExe, nsisDir } = desktopBuildPaths(rootDir, env);
  if (!existsSync(appExe)) throw new Error(`build-desktop: built app binary not found for the host-path scan (${displayBuildPath(appExe)})`);
  const leaks = hostPathHits(readFileSync(appExe), remapPrefixes);
  if (Object.keys(leaks).length) {
    throw new Error(
      `build-desktop: the built app binary still contains host paths (hits by prefix: ${JSON.stringify(leaks)}); ` +
        "either the --remap-path-prefix flags did not reach rustc (a target.*.rustflags cargo config wins over build.rustflags) " +
        "or a crate embeds a path remapping cannot rewrite (env!(\"CARGO_MANIFEST_DIR\") / OUT_DIR as a string).",
    );
  }
  console.log("[build:desktop] host-path scan of the app binary: 0 hits");

  if (!existsSync(nsisDir)) {
    throw new Error(`NSIS bundle directory not found: ${displayBuildPath(nsisDir)}`);
  }
  const pkgVersion = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")).version;
  const nsisFiles = readdirSync(nsisDir)
    .filter((f) => f.endsWith("-setup.exe") || (f.endsWith(".exe") && !f.endsWith(".sig")))
    .sort((a, b) => statSync(join(nsisDir, b)).mtimeMs - statSync(join(nsisDir, a)).mtimeMs);
  const setupExe = nsisFiles.find((f) => f.includes(`_${pkgVersion}_`)) || nsisFiles[0];
  if (!setupExe) {
    throw new Error(`No NSIS installer .exe found in ${displayBuildPath(nsisDir)}`);
  }

  const srcInstaller = join(nsisDir, setupExe);
  const distDesktopDir = join(rootDir, "dist-desktop");
  mkdirSync(distDesktopDir, { recursive: true });
  const destInstaller = join(distDesktopDir, "VibeSquad-setup.exe");
  copyFileSync(srcInstaller, destInstaller);
  const srcSig = `${srcInstaller}.sig`;
  const destSig = `${destInstaller}.sig`;
  if (existsSync(srcSig)) {
    copyFileSync(srcSig, destSig);
  } else if (signerEnv) {
    execFileSync(process.execPath, [tauriCliJs, "signer", "sign", "-f", signingKeyPath, destInstaller], {
      cwd: rootDir,
      env: signerEnv,
      stdio: "inherit",
    });
  }
  const sizeMb = (statSync(destInstaller).size / (1024 * 1024)).toFixed(2);
  if (existsSync(licenseFile)) copyFileSync(licenseFile, join(distDesktopDir, "THIRD-PARTY-LICENSES.txt"));
  console.log(formatCopiedInstallerLog(srcInstaller, destInstaller, sizeMb));
}

/**
 * Resolves Cargo's target directory, honoring `CARGO_TARGET_DIR` (case-insensitive on win32;
 * relative paths resolve from `src-tauri/` just as Cargo does when invoked by Tauri).
 */
export function resolveCargoTargetDir(rootDir, env = process.env, { platform = process.platform } = {}) {
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  const targetKey = win
    ? Object.keys(env).find((k) => k.toUpperCase() === "CARGO_TARGET_DIR") ?? null
    : Object.hasOwn(env, "CARGO_TARGET_DIR") ? "CARGO_TARGET_DIR" : null;
  const custom = targetKey ? String(env[targetKey] ?? "").trim() : "";
  if (!custom) return p.join(rootDir, "src-tauri", "target");
  return p.isAbsolute(custom) ? custom : p.resolve(rootDir, "src-tauri", custom);
}

/** Release output paths for `build-desktop.mjs`, honoring `CARGO_TARGET_DIR`. */
export function desktopBuildPaths(rootDir, env = process.env, { platform = process.platform } = {}) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const targetDir = resolveCargoTargetDir(rootDir, env, { platform });
  return {
    targetDir,
    appExe: p.join(targetDir, "release", platform === "win32" ? "VibeSquad.exe" : "VibeSquad"),
    nsisDir: p.join(targetDir, "release", "bundle", "nsis"),
  };
}

/** True when `argv1` refers to `metaUrl` even across symlinks, junctions, or relative paths. */
/**
 * Stage only confined (and when inside a git repo, git-tracked) regular `.md` skill recipes
 * from `docs/skills` into `destRuntimeDir/docs/skills`, never arbitrary `docs/` or ignored files.
 */
export function stageBuiltinSkills(srcRoot, destRuntimeDir, { env = process.env } = {}) {
  const skillsDest = join(destRuntimeDir, BUILTIN_SKILLS_PATH);
  mkdirSync(skillsDest, { recursive: true });
  let trackedSet = null;
  if (existsSync(join(srcRoot, ".git"))) {
    try {
      const out = execFileSync("git", ["-C", srcRoot, "ls-files", "-z", "--", BUILTIN_SKILLS_PATH], {
        env,
        encoding: "utf8",
        windowsHide: true,
      });
      trackedSet = new Set(out.split("\0").filter(Boolean));
    } catch {
      console.warn("[build:desktop] git ls-files failed for docs/skills; falling back to confined .md files");
      trackedSet = null;
    }
  }
  const files = confinedSkillFiles(srcRoot, join(srcRoot, BUILTIN_SKILLS_PATH))
    .filter((file) => !trackedSet || trackedSet.has(`${BUILTIN_SKILLS_PATH}/${file.name}`));
  for (const file of files) {
    copyFileSync(file.path, join(skillsDest, file.name));
  }
  return files.map((file) => file.name);
}

/**
 * Stage the runtime `scripts/` entries listed in TRACKED_ENTRIES (e.g. `scripts/remote/gui-wrapper.ps1`,
 * `scripts/restart-runtime.mjs`, usage-export scorecard helpers) into `destRuntimeDir`.
 */
export function stageRuntimeScripts(srcRoot, destRuntimeDir, entries = TRACKED_ENTRIES) {
  const staged = [];
  for (const entry of entries) {
    if (!entry.startsWith("scripts/")) continue;
    const src = join(srcRoot, entry);
    const dst = join(destRuntimeDir, entry);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    staged.push(entry);
  }
  return staged;
}

export function isMainModule(argv1 = process.argv[1], metaUrl = import.meta.url, { platform = process.platform } = {}) {
  if (!argv1) return false;
  const canon = (p) => {
    let resolved;
    try {
      resolved = realpathSync(p);
    } catch {
      resolved = resolve(p);
    }
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return canon(argv1) === canon(fileURLToPath(metaUrl));
}

/** Format a path for build logs: repo-relative (forward slashes) when inside root, otherwise basename only (never an absolute host path). */
export function displayBuildPath(filePath, root = rootDir, { platform = process.platform } = {}) {
  if (!filePath) return "";
  const p = platform === "win32" ? path.win32 : path.posix;
  const rel = p.relative(root, filePath);
  if (rel && rel !== "." && rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel)) {
    return rel.replace(/\\/g, "/");
  }
  return p.basename(filePath);
}

export function formatPinnedCaLog(srcCa, destCa, root = rootDir, opts) {
  return `[build:desktop] 0/3 Synced pinned Root CA ${displayBuildPath(srcCa, root, opts)} -> ${displayBuildPath(destCa, root, opts)}`;
}

export function formatSigningKeyLog(signingKeyPath, root = rootDir, opts) {
  return `[build:desktop] Using Tauri updater signing key ${displayBuildPath(signingKeyPath, root, opts)}`;
}

export function formatCopiedInstallerLog(srcInstaller, destInstaller, sizeMb, root = rootDir, opts) {
  return `[build:desktop] 4/4 Copied ${displayBuildPath(srcInstaller, root, opts)} -> ${displayBuildPath(destInstaller, root, opts)} (${sizeMb} MB)`;
}

function normalizeWinPath(p) {
  if (typeof p !== "string" || !p.trim()) return "";
  const stripped = p.trim().replace(/^\\\\\?\\/, "");
  return path.win32.normalize(stripped).toLowerCase();
}

/**
 * Filter CIM/process records to VibeSquad.exe PIDs whose executable path lives strictly under one of `targetDirs`
 * (this checkout's src-tauri/target). Never selects installed copies outside the checkout or processes with no path.
 */
export function selectTargetVibeSquadPids(processes, targetDirs) {
  const dirs = Array.isArray(targetDirs) ? targetDirs : [targetDirs];
  const prefixes = [];
  for (const dir of dirs) {
    const norm = normalizeWinPath(dir);
    if (!norm) continue;
    const root = path.win32.parse(norm).root;
    const trimmed = norm.replace(/\\+$/, "");
    if (!trimmed || trimmed === root.replace(/\\+$/, "")) continue; // never match a bare drive root
    prefixes.push(`${trimmed}\\`);
  }
  if (!prefixes.length || !processes) return [];
  const rows = Array.isArray(processes) ? processes : [processes];
  const pids = new Set();
  for (const row of rows) {
    const pid = Number(row?.ProcessId ?? row?.pid);
    const exe = normalizeWinPath(row?.ExecutablePath ?? row?.executablePath);
    if (!Number.isInteger(pid) || pid <= 0 || !exe) continue;
    if (prefixes.some((prefix) => exe.startsWith(prefix))) pids.add(pid);
  }
  return [...pids];
}

const LIST_VIBESQUAD_PS =
  "@(Get-CimInstance Win32_Process -Filter \"Name='VibeSquad.exe'\" -ErrorAction SilentlyContinue | Select-Object ProcessId, ExecutablePath) | ConvertTo-Json -Compress";

/** Read-only query: list VibeSquad.exe PIDs whose ExecutablePath is under `targetDirs`. Best-effort, non-fatal. */
export function listTargetVibeSquadPids(targetDirs, { env = process.env, run, platform = process.platform } = {}) {
  if (platform !== "win32") return [];
  try {
    const args = ["-NoProfile", "-NonInteractive", "-Command", LIST_VIBESQUAD_PS];
    const raw = String(
      (run
        ? run("powershell.exe", args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 15000 })
        : execFileSync("powershell.exe", args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 15000 })) ?? "",
    ).trim();
    if (!raw || raw === "null") return [];
    const parsed = JSON.parse(raw);
    return selectTargetVibeSquadPids(parsed, targetDirs);
  } catch {
    return [];
  }
}

/** Kill only VibeSquad.exe processes running from this checkout's src-tauri/target dir. Best-effort, non-fatal. */
export function killTargetVibeSquadProcesses(targetDirs, { env = process.env, run, platform = process.platform } = {}) {
  if (platform !== "win32") return [];
  const pids = listTargetVibeSquadPids(targetDirs, { env, run, platform });
  if (!pids.length) return [];
  try {
    const args = ["/F", ...pids.flatMap((pid) => ["/PID", String(pid)])];
    if (run) run("taskkill", args, { env, stdio: "ignore", windowsHide: true, timeout: 15000 });
    else execFileSync("taskkill", args, { env, stdio: "ignore", windowsHide: true, timeout: 15000 });
  } catch {}
  return pids;
}
