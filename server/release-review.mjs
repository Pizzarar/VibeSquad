import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { hostPathHits, hostPathPrefixes } from "./rust-path-remap.mjs";
import { withoutUpdaterKeyPassword } from "./secrets.mjs";

const rootDir = resolve(import.meta.dirname, "..");
export const REVIEW_SUMMARY = "review-summary.json";
const PACKET = "review-packet.md";
const PACKET_REF = "<scratch>/packet/" + PACKET;
const VERSION = /^\d+\.\d+\.\d+(?:-beta\.\d+)?$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SHA = /^[a-f0-9]{7,64}$/i;

export const buildNsisInstallArgs = (installDir) => ["/S", `/D=${installDir}`];
export const buildNsisUninstallArgs = () => ["/S"];

export function buildInteractiveTaskName(version, suffix) {
  const sanitize = (value) => value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  return `VibeSquad-ReleaseReview-${sanitize(version)}-${sanitize(suffix)}`;
}

export function buildSchtasksCreateArgs({ taskName, scriptPath }) {
  return ["/Create", "/TN", taskName, "/TR", `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`,
    "/SC", "ONCE", "/ST", "00:00", "/IT", "/F"];
}

export const buildSchtasksRunArgs = (taskName) => ["/Run", "/TN", taskName];
export const buildSchtasksDeleteArgs = (taskName) => ["/Delete", "/TN", taskName, "/F"];

export function hasInteractiveLogonSession(queryOutput, username) {
  const desktop = "(?:console|rdp-tcp#\\d+)";
  const sessionFirst = new RegExp(`^${desktop}\\s+(.+)$`, "i");
  const userFirst = new RegExp(`^(.+?)\\s+${desktop}$`, "i");
  for (const line of queryOutput.split(/\r?\n/)) {
    const row = line.replace(/^\s*>?\s*/, "").match(/^(.+?)\s+(\d+)\s+Active(?:\s|$)/i);
    if (!row || Number(row[2]) === 0) continue;
    // query user shows USERNAME first, qwinsta shows SESSIONNAME first.
    const accounts = [row[1].match(sessionFirst)?.[1], row[1].match(userFirst)?.[1]];
    if (accounts.some((account) => account && (!username || account.trim().toLowerCase() === username.toLowerCase()))) return true;
  }
  return false;
}

export function checkVersionMatch({ fileVersion, productVersion, releaseVersion }) {
  const ok = VERSION.test(releaseVersion) && productVersion === releaseVersion
    && typeof fileVersion === "string" && fileVersion.startsWith(releaseVersion.split("-")[0] + ".");
  return { ok, detail: ok ? "PE file and product versions match the release." : "PE file or product version differs from the release." };
}

function decode64(text) {
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text) throw new Error("Invalid base64.");
  return bytes;
}

export function verifyLatestJsonSignature({ latestJson, tauriConfPubkey, sigText, installerBuf, releaseVersion }) {
  const failed = (detail) => ({ ok: false, detail });
  if (!VERSION.test(latestJson?.version) || (releaseVersion !== undefined && latestJson.version !== releaseVersion)) {
    return failed("Updater manifest version differs from the release.");
  }
  if (!sigText || latestJson.platforms?.["windows-x86_64"]?.signature !== sigText) {
    return failed("Updater manifest signature differs from the installer signature file.");
  }
  try {
    // Tauri stores a base64 wrapper around the text minisign public key and signature.
    const [keyComment, keyLine, ...keyExtra] = decode64(tauriConfPubkey.trim()).toString("utf8").trimEnd().split(/\r?\n/);
    const [sigComment, sigLine, trusted, globalLine, ...sigExtra] = decode64(sigText).toString("utf8").trimEnd().split(/\r?\n/);
    const key = decode64(keyLine);
    const sig = decode64(sigLine);
    const globalSig = decode64(globalLine);
    const trustedPrefix = "trusted comment: ";
    const algorithm = sig.subarray(0, 2).toString();
    if (key.length !== 42 || key.subarray(0, 2).toString() !== "Ed" || sig.length !== 74
        || !["Ed", "ED"].includes(algorithm) || globalSig.length !== 64 || keyExtra.length || sigExtra.length
        || !keyComment.startsWith("untrusted comment: ") || !sigComment.startsWith("untrusted comment: ")
        || !trusted.startsWith(trustedPrefix) || !key.subarray(2, 10).equals(sig.subarray(2, 10))) {
      return failed("Invalid minisign key, signature format, or key ID.");
    }
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]);
    const publicKey = createPublicKey({ key: spki, format: "der", type: "spki" });
    const message = algorithm === "ED" ? createHash("blake2b512").update(installerBuf).digest() : installerBuf;
    const signature = sig.subarray(10);
    const comment = Buffer.concat([signature, Buffer.from(trusted.slice(trustedPrefix.length))]);
    if (verify(null, message, publicKey, signature) && verify(null, comment, publicKey, globalSig)) {
      return { ok: true, detail: "Minisign verifies the installer and trusted comment." };
    }
  } catch {
    return failed("Could not decode or verify the minisign signature.");
  }
  return failed("Minisign verification failed.");
}

export function scanInstallDirPrivacy(installDir, {
  prefixes = hostPathPrefixes({ env: process.env, home: homedir(), repoRoots: [rootDir] }),
  timeout = Infinity,
} = {}) {
  const hitsByRole = {};
  let filesScanned = 0;
  const deadline = Date.now() + timeout;
  function walk(path) {
    if (Date.now() >= deadline) throw new Error();
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) walk(join(path, entry));
    } else if (stat.isFile()) {
      for (const [role, count] of Object.entries(hostPathHits(readFileSync(path), prefixes))) {
        hitsByRole[role] = (hitsByRole[role] ?? 0) + count;
      }
      filesScanned++;
    } else {
      throw new Error();
    }
  }
  let complete = false;
  try {
    if (prefixes.length) {
      walk(installDir);
      complete = Date.now() < deadline;
    }
  } catch {
    // Filesystem and scan errors can contain paths. Report only counts and failure.
  }
  const totalHits = Object.values(hitsByRole).reduce((sum, count) => sum + count, 0);
  return { ok: complete && filesScanned > 0 && totalHits === 0, totalHits, filesScanned, hitsByRole };
}

function reviewCheckStatus({ status, ok }) {
  if (status === "skip" || status === "pass") return status;
  return status === undefined && ok === true ? "pass" : "fail";
}

export function evaluateReviewChecks(checks) {
  const statuses = checks.map(reviewCheckStatus);
  const passed = statuses.filter((status) => status === "pass").length;
  const skipped = statuses.filter((status) => status === "skip").length;
  const failed = checks.length - passed - skipped;
  const summary = `${passed} passed, ${failed} failed` + (skipped ? `, ${skipped} skipped` : "");
  return { ok: failed === 0, passed, failed, skipped, summary };
}

export function renderReviewPacket({ project, version, channel, commit, checks, shots, packetRelPath = PACKET_REF }) {
  const { ok, summary } = evaluateReviewChecks(checks);
  const packetRef = packetRelPath === PACKET_REF || packetRelPath === "packet/" + PACKET ? packetRelPath : PACKET_REF;
  const recordMarkdown = `${ok ? "PASS" : "FAIL"} (${summary}). Packet: \`${packetRef}\`.`;
  const markdown = [
    `# ${ID.test(project) ? project : "Project"} ${VERSION.test(version) ? version : ""} packaged review`,
    "",
    `Channel: ${channel === "stable" ? "stable" : "beta"} · Commit: \`${SHA.test(commit) ? commit : "<redacted>"}\``,
    "",
    recordMarkdown,
    "",
    ...checks.map((check) => `- ${reviewCheckStatus(check).toUpperCase()} — ${check.name}: ${check.detail}`),
    "",
    "## Screenshots (SHA-256)",
    "",
    ...shots.filter(({ filename, sha256 }) => /^shot-0[1-3]-(launch|ready|about)\.png$/.test(filename) && /^[a-f0-9]{64}$/.test(sha256))
      .map(({ filename, sha256 }) => `- \`${filename}\` — \`${sha256}\``),
    "",
  ].join("\n");
  return { markdown, recordMarkdown };
}

export function formatOwnerGoCard({ version, channel, commit, packetRef, recordPath }) {
  if (channel !== "stable") return null;
  const body = `Approve stable VibeSquad ${version} at ${commit}? Review packet: ${packetRef}. Release record: ${recordPath}.`;
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const command = `vs log needs-you ${quote(body)} --decides ${quote("Whether to publish the frozen stable release")} --lean ${quote("Approve publication")} --alt ${quote("Hold publication")} --kind yesno`;
  return { command, body };
}

async function until(deadline, probe) {
  while (Date.now() < deadline) {
    const value = await probe();
    if (value && Date.now() < deadline) return value;
    await delay(Math.min(250, Math.max(0, deadline - Date.now())));
  }
  throw new Error("Review operation timed out.");
}

const REGISTRY = ["VibeSquad", "com.vibesquad.desktop"].map(
  (key) => `HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${key}`,
);
const psQuote = (s) => "'" + s.replaceAll("'", "''") + "'";
const anyRegistryEntry = REGISTRY.map((key) => `(Test-Path -LiteralPath ${psQuote(key)})`).join(" -or ");
const loginKey = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const screenshotCode = String.raw`
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
public static class ReviewWindow {
  [StructLayout(LayoutKind.Sequential)]
  struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
  public static void Save(IntPtr hwnd, string path) {
    Rect rect;
    if (!GetWindowRect(hwnd, out rect)) throw new Exception("Window bounds unavailable.");
    using (var bitmap = new Bitmap(rect.Right - rect.Left, rect.Bottom - rect.Top))
    using (var graphics = Graphics.FromImage(bitmap)) {
      IntPtr dc = graphics.GetHdc();
      try {
        if (!PrintWindow(hwnd, dc, 2)) throw new Exception("Window capture failed.");
      } finally { graphics.ReleaseHdc(dc); }
      bitmap.Save(path, ImageFormat.Png);
    }
  }
}
`;

const launchShot = "shot-01-launch.png";
const readyShot = "shot-02-ready.png";
const noInteractiveSession = () => ({ status: "skip", detail: "skipped: no interactive session" });
const guiPassed = () => ({ ok: true, detail: "Two app-window PNGs captured and server.pid identified the live installed node.exe." });

function shotDigest(packetDir, filename) {
  return { filename, sha256: createHash("sha256").update(readFileSync(join(packetDir, filename))).digest("hex") };
}

function interactiveGuiScript({ exe, guiConfig, packetDir, resultPath, nodes, deadline }) {
  return `
$ErrorActionPreference = 'Stop'
$resultPath = ${psQuote(resultPath)}
$deadline = [DateTimeOffset]::FromUnixTimeMilliseconds(${deadline})
$nodes = @(${nodes.map(psQuote).join(",")})
$pidFile = ${psQuote(join(guiConfig, "server.pid"))}

function Find-ReviewServer {
  if (Test-Path -LiteralPath $pidFile) {
    $serverId = [IO.File]::ReadAllText($pidFile).Trim()
    if ($serverId -match '^[1-9][0-9]{0,9}$') {
      $process = Get-Process -Id $serverId -ErrorAction SilentlyContinue
      if ($process -and $nodes -contains $process.Path) { $process }
    }
  }
}

function Stop-ReviewTree($process) {
  if ($process -and -not $process.HasExited) {
    & taskkill.exe /PID $process.Id /T /F *> $null
    if (-not $process.WaitForExit(3000)) { throw 'Review process did not exit.' }
  }
}

function Wait-ReviewValue($probe) {
  while ([DateTimeOffset]::UtcNow -lt $deadline) {
    $app.Refresh()
    if ($app.HasExited) { throw 'Review app exited.' }
    $value = & $probe
    if ($value) { return $value }
    Start-Sleep -Milliseconds 250
  }
  throw 'Review capture timed out.'
}

if ([IO.File]::Exists($resultPath)) { exit }
$ok = $false
try {
  if ([DateTimeOffset]::UtcNow -ge $deadline) { throw 'Review capture timed out.' }
  Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
${screenshotCode}
'@
  $env:VIBESQUAD_HEADLESS_PROXY = '0'
  $env:VIBESQUAD_DESKTOP_CONFIG_DIR = ${psQuote(guiConfig)}
  $env:VIBESQUAD_HOME = ${psQuote(join(guiConfig, "home"))}
  $env:VIBESQUAD_HOST_LABEL = 'Packaged review'
  $env:VIBESQUAD_TEST_NO_EXEC_INSTALL = '1'
  $env:VIBESQUAD_DESKTOP_PORT = '0'
  $env:VIBESQUAD_UPDATE_BASE_URL = 'http://127.0.0.1:0'
  $app = Start-Process -FilePath ${psQuote(exe)} -PassThru
  $window = Wait-ReviewValue { $app.MainWindowHandle.ToInt64() }
  [ReviewWindow]::Save([IntPtr]::new($window), ${psQuote(join(packetDir, launchShot))})
  $server = Wait-ReviewValue { Find-ReviewServer }
  $window = Wait-ReviewValue { $app.MainWindowHandle.ToInt64() }
  [ReviewWindow]::Save([IntPtr]::new($window), ${psQuote(join(packetDir, readyShot))})
  $ok = $true
} catch {
  $ok = $false
} finally {
  try { if (-not $server) { $server = Find-ReviewServer } } catch { $ok = $false }
  try { Stop-ReviewTree $app } catch { $ok = $false }
  try {
    if (-not $server) { $server = Find-ReviewServer }
    Stop-ReviewTree $server
  } catch { $ok = $false }
  [IO.File]::WriteAllText("$resultPath.tmp", (ConvertTo-Json -Compress -InputObject @{ ok = $ok }))
  [IO.File]::Move("$resultPath.tmp", $resultPath)
}
`;
}

export function windowsReview({ env, installer, latestJson, version, scratch, installDir, config, guiConfig, packetDir, appDeadline },
  { execFile = execFileSync } = {}) {
  const exe = join(installDir, "VibeSquad.exe");
  const nodes = [join(installDir, "runtime", "node.exe"), join(installDir, "resources", "runtime", "node.exe")];
  const children = new Set();
  let installAttempted = false;
  let scheduledGuiAttempted = false;
  let gui;
  const budget = (deadline, max) => {
    const ms = Math.min(max, deadline - Date.now());
    if (ms <= 0) throw new Error("Review operation timed out.");
    return ms;
  };
  const run = (file, args, timeout, options = {}) => execFile(file, args, {
    env, timeout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...options,
  });
  const ps = (script, timeout) => run("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from("$ErrorActionPreference = 'Stop'; " + script, "utf16le").toString("base64"),
  ], timeout).trim();
  function launch(args, dir, vars) {
    const child = spawn(exe, args, {
      env: {
        ...env,
        VIBESQUAD_HEADLESS_PROXY: "0",
        VIBESQUAD_DESKTOP_CONFIG_DIR: dir,
        VIBESQUAD_HOME: join(dir, "home"),
        VIBESQUAD_HOST_LABEL: "Packaged review",
        VIBESQUAD_TEST_NO_EXEC_INSTALL: "1",
        ...vars,
      },
      stdio: "ignore",
      windowsHide: args.length > 0,
    });
    child.on("error", () => {});
    children.add(child);
    return child;
  }
  const freePort = () => new Promise((done, reject) => {
    const probe = createServer();
    probe.once("error", reject).listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close((err) => err ? reject(err) : done(port));
    });
  });
  function seedConfig(dir, config = {}) {
    mkdirSync(dir);
    writeFileSync(join(dir, "desktop-config.json"), JSON.stringify({ start_at_login: false, ...config }));
  }
  function kill(child, deadline) {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      // A nonzero taskkill can mean that the process exited between the two probes.
      try {
        run("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], budget(deadline, 5000));
      } catch {
        ps(`if (Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue) { exit 1 }`, budget(deadline, 5000));
      }
    }
    children.delete(child);
  }
  function serverPid(path, deadline) {
    const file = join(path, "server.pid");
    if (!existsSync(file)) return null;
    const pid = readFileSync(file, "utf8").trim();
    if (!/^[1-9]\d{0,9}$/.test(pid)) return null;
    return ps(`$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p -and @(${nodes.map(psQuote).join(",")}) -contains $p.Path) { 'yes' }`,
      budget(deadline, 4000)) === "yes" ? Number(pid) : null;
  }
  function windowHandle(deadline) {
    if (!gui?.pid) throw new Error();
    return ps(`$p = Get-Process -Id ${gui.pid}; if ($p.MainWindowHandle -ne 0) { $p.MainWindowHandle.ToInt64() }`,
      budget(deadline, 4000));
  }

  return {
    install() {
      // The installer hooks stop running app processes, and silent uninstall deletes the profile's app data.
      const appData = ["APPDATA", "LOCALAPPDATA"].map((key) => env[key]);
      if (appData.some((dir) => !dir || !isAbsolute(dir))) throw new Error();
      const existingData = [
        join(appData[0], "VibeSquad"), join(appData[0], "com.vibesquad.desktop"),
        join(appData[1], "com.vibesquad.desktop"),
      ].some(existsSync);
      if (existingData || ps(`
        $login = Get-ItemProperty -LiteralPath ${psQuote(loginKey)} -Name VibeSquad -ErrorAction SilentlyContinue
        if ($login -or ${anyRegistryEntry} -or (Get-Process VibeSquad -ErrorAction SilentlyContinue)) { 'busy' }
      `, budget(appDeadline, 4000))) {
        return { ok: false, detail: "Use an isolated Windows profile with no existing VibeSquad install, app data, or running app." };
      }
      installAttempted = true;
      run(installer, buildNsisInstallArgs(installDir), budget(appDeadline, 90000), { windowsVerbatimArguments: true, argv0: `"${installer}"` });
      return { ok: existsSync(exe), detail: "Checked for VibeSquad.exe in the scratch install directory." };
    },
    version() {
      const info = JSON.parse(ps(`(Get-Item -LiteralPath ${psQuote(exe)}).VersionInfo | Select-Object FileMajorPart,FileMinorPart,FileBuildPart,FilePrivatePart,ProductVersion | ConvertTo-Json`,
        budget(appDeadline, 10000)));
      // Tauri uses the semver string in FileVersion and the four numeric components in VS_FIXEDFILEINFO.
      const fileVersion = [info.FileMajorPart, info.FileMinorPart, info.FileBuildPart, info.FilePrivatePart].join(".");
      return checkVersionMatch({ fileVersion, productVersion: info.ProductVersion, releaseVersion: version });
    },
    async updater() {
      const deadline = Math.min(appDeadline, Date.now() + 30000);
      const manifest = createServer((req, res) => {
        if (["/beta/latest.json", "/stable/latest.json"].includes(req.url)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(latestJson));
        } else {
          res.writeHead(404).end();
        }
      });
      let child;
      try {
        await new Promise((done, reject) => manifest.once("error", reject).listen(0, "127.0.0.1", done));
        const port = await freePort();
        seedConfig(config);
        child = launch(["--headless-proxy"], config, {
          VIBESQUAD_DESKTOP_PORT: String(port),
          VIBESQUAD_UPDATE_BASE_URL: `http://127.0.0.1:${manifest.address().port}`,
        });
        const status = await until(Math.min(deadline, Date.now() + 15000), async () => {
          if (child.exitCode !== null || !child.pid) throw new Error();
          try {
            const response = await fetch(`http://127.0.0.1:${port}/__desktop/updater/status`, {
              signal: AbortSignal.timeout(budget(deadline, 1000)),
            });
            return response.status === 200 && await response.json();
          } catch {
            return null;
          }
        });
        return { ok: status.currentVersion === version, detail: "Checked the installed updater status and current version." };
      } finally {
        manifest.close();
        manifest.closeAllConnections();
        kill(child, deadline);
      }
    },
    detectInteractiveSession() {
      const session = ps(`
        if (([System.Diagnostics.Process]::GetCurrentProcess().SessionId -gt 0) -and [Environment]::UserInteractive) {
          'interactive'
        } else {
          'headless'
        }
      `, budget(appDeadline, 4000));
      if (session === "interactive") return true;
      if (session === "headless") return false;
      throw new Error("Could not determine Windows session interactivity.");
    },
    async gui(shots) {
      const deadline = Math.min(appDeadline, Date.now() + 30000);
      const serverPort = await freePort();
      seedConfig(guiConfig, { server_mode: "local", server_host: `127.0.0.1:${serverPort}` });
      gui = launch([], guiConfig, {
        VIBESQUAD_DESKTOP_PORT: "0",
        VIBESQUAD_UPDATE_BASE_URL: "http://127.0.0.1:0",
      });
      const capture = (filename, hwnd) => {
        const output = join(packetDir, filename);
        ps(`Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'\n${screenshotCode}\n'@\n[ReviewWindow]::Save([IntPtr]::new([long]${hwnd}), ${psQuote(output)})`,
          budget(appDeadline, 15000));
        shots.push(shotDigest(packetDir, filename));
      };
      const hwnd = await until(deadline, () => windowHandle(deadline));
      capture(launchShot, hwnd);
      await until(deadline, () => serverPid(guiConfig, deadline));
      capture(readyShot, windowHandle(appDeadline));
      return guiPassed();
    },
    async guiViaScheduledTask(shots) {
      const username = ps("[Environment]::UserName", budget(appDeadline, 4000));
      if (!username) throw new Error("Could not identify the current Windows account.");
      const sessions = run("qwinsta.exe", [], budget(appDeadline, 4000));
      if (!hasInteractiveLogonSession(sessions, username)) return noInteractiveSession();

      const serverPort = await freePort();
      seedConfig(guiConfig, { server_mode: "local", server_host: `127.0.0.1:${serverPort}` });
      const taskName = buildInteractiveTaskName(version, randomUUID());
      const scriptPath = join(scratch, "gui-task.ps1");
      const resultPath = join(scratch, "gui-task-result.json");
      const deadline = Math.min(appDeadline, Date.now() + 45000);
      // Windows PowerShell reads a script with a UTF-8 BOM as Unicode, including any paths it contains.
      writeFileSync(scriptPath, "\uFEFF" + interactiveGuiScript({
        exe, guiConfig, packetDir, resultPath, nodes, deadline: deadline - 10000,
      }), { flag: "wx" });
      let created = false;
      let completed = false;
      let detail = "Scheduled GUI capture failed or timed out.";
      let captured;
      scheduledGuiAttempted = true;
      try {
        run("schtasks.exe", buildSchtasksCreateArgs({ taskName, scriptPath }), budget(deadline, 8000));
        created = true;
        run("schtasks.exe", buildSchtasksRunArgs(taskName), budget(deadline, 8000));
        await until(deadline, () => existsSync(resultPath));
        const result = JSON.parse(readFileSync(resultPath, "utf8"));
        completed = true;
        if (result?.ok === true) captured = [launchShot, readyShot].map((name) => shotDigest(packetDir, name));
      } catch {
        // Command errors can contain account names and scratch paths.
      } finally {
        if (created && !completed) {
          try { run("schtasks.exe", ["/End", "/TN", taskName], 5000); } catch { /* The task may already have exited. */ }
        }
        try {
          run("schtasks.exe", buildSchtasksDeleteArgs(taskName), 5000);
        } catch {
          captured = undefined;
          detail = "Could not confirm removal of the scheduled GUI task.";
        }
      }
      if (!captured) return { ok: false, detail };
      shots.push(...captured);
      return guiPassed();
    },
    async cleanup() {
      const deadline = Date.now() + 60000;
      let stopped = true;
      for (const child of children) {
        try { kill(child, deadline); } catch { stopped = false; }
      }
      if (!installAttempted) return { ok: stopped, detail: "No installation was attempted." };
      if (scheduledGuiAttempted) {
        // Task Scheduler can stop the script before its finally block. Scope recovery to this install.
        try {
          const pids = ps(`Get-Process VibeSquad -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ${psQuote(exe)} } | Select-Object -ExpandProperty Id`,
            budget(deadline, 4000));
          for (const pid of pids.split(/\s+/).filter(Boolean)) {
            run("taskkill.exe", ["/PID", pid, "/T", "/F"], budget(deadline, 5000));
          }
        } catch {
          stopped = false;
        }
      }
      for (const dir of [config, guiConfig]) {
        try {
          const pid = serverPid(dir, deadline);
          if (pid) run("taskkill.exe", ["/PID", String(pid), "/T", "/F"], budget(deadline, 5000));
        } catch {
          stopped = false;
        }
      }
      const uninstaller = join(installDir, "uninstall.exe");
      if (existsSync(uninstaller)) run(uninstaller, buildNsisUninstallArgs(), budget(deadline, 35000));
      // NSIS can hand off to a temporary uninstaller process before removing the target.
      await until(deadline, () => !existsSync(installDir) && ps(`if (-not (${anyRegistryEntry})) { 'gone' }`, budget(deadline, 4000)) === "gone");
      return { ok: stopped, detail: "Checked the installation directory and both uninstall registry keys were removed." };
    },
  };
}

export async function runPackagedReview(opts, { makeRunner = windowsReview } = {}) {
  if (makeRunner === windowsReview && process.platform !== "win32") {
    throw new Error("Packaged review requires a Windows build host.");
  }
  const { installer, latestJson: latestJsonPath, version, channel, commit, project, scratch } = opts;
  if (!scratch || !isAbsolute(scratch) || !VERSION.test(version) || !SHA.test(commit) || !ID.test(project)
      || !["stable", "beta"].includes(channel) || !installer || !latestJsonPath) {
    throw new Error("Review requires installer, latest-json, release version, channel, commit, project, and an absolute managed scratch directory.");
  }
  const env = withoutUpdaterKeyPassword(opts.env ?? process.env);
  const root = opts.root ?? rootDir;
  const installDir = join(scratch, "install");
  const config = join(scratch, "config");
  const guiConfig = join(scratch, "config-gui");
  const packetDir = join(scratch, "packet");
  if ([installDir, config, guiConfig].some(existsSync)) throw new Error("Use a fresh managed review scratch directory.");
  mkdirSync(packetDir); // Existing packet or missing scratch fails before install.
  const appDeadline = Date.now() + 235000;
  const checks = [];
  const shots = [];
  let runner;
  async function check(name, action) {
    try {
      checks.push({ name, ...await action() });
    } catch {
      checks.push({ name, ok: false, detail: "Operation failed or timed out." });
    }
    return reviewCheckStatus(checks.at(-1)) === "pass";
  }
  try {
    let latestJson;
    const signed = await check("Updater signature", () => {
      latestJson = JSON.parse(readFileSync(latestJsonPath, "utf8"));
      return verifyLatestJsonSignature({
        latestJson,
        tauriConfPubkey: JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8")).plugins?.updater?.pubkey,
        sigText: readFileSync(installer + ".sig", "utf8").trim(),
        installerBuf: readFileSync(installer),
        releaseVersion: version,
      });
    });
    if (signed) {
      runner = makeRunner({ ...opts, env, latestJson, installDir, config, guiConfig, packetDir, appDeadline });
      if (await check("Silent install", () => runner.install())) {
        await check("Windows version metadata", () => runner.version());
        await check("Headless updater", () => runner.updater());
        await check("GUI and packaged server", async () => {
          if (await runner.detectInteractiveSession?.() === false) {
            return runner.guiViaScheduledTask ? runner.guiViaScheduledTask(shots) : noInteractiveSession();
          }
          return runner.gui(shots);
        });
        await check("Installed payload privacy", () => {
          const scan = scanInstallDirPrivacy(installDir, {
            prefixes: hostPathPrefixes({ env, home: homedir(), repoRoots: [root], platform: "win32" }),
            timeout: Math.min(30000, appDeadline - Date.now()),
          });
          const roles = Object.entries(scan.hitsByRole).map(([role, count]) => `${role}=${count}`).join(", ");
          return { ok: scan.ok, detail: `${scan.filesScanned} files scanned, ${scan.totalHits} hits${roles ? ` (${roles})` : ""}.` };
        });
      }
    }
  } finally {
    if (runner) await check("Uninstall and cleanup", () => runner.cleanup());
  }
  const result = evaluateReviewChecks(checks);
  const { markdown, recordMarkdown } = renderReviewPacket({ project, version, channel, commit, checks, shots });
  const ownerGoCard = result.ok ? formatOwnerGoCard({
    channel, version, commit, packetRef: PACKET_REF, recordPath: `docs/releases/${project.toLowerCase()}-${version}.md`,
  }) : null;
  const summary = { ...result, recordMarkdown, ownerGoCard };
  writeFileSync(join(packetDir, PACKET), markdown);
  writeFileSync(join(packetDir, REVIEW_SUMMARY), JSON.stringify(summary, null, 2) + "\n");
  return summary;
}

async function main() {
  if (process.platform !== "win32") {
    console.error("Packaged review requires a Windows build host.");
    return 2;
  }
  const flags = { "--installer": "installer", "--latest-json": "latestJson", "--version": "version", "--channel": "channel",
    "--commit": "commit", "--project": "project", "--scratch": "scratch" };
  const opts = {};
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 2) {
    const key = Object.hasOwn(flags, args[i]) && flags[args[i]];
    if (!key || !args[i + 1] || args[i + 1].startsWith("--") || Object.hasOwn(opts, key)) {
      console.error("Invalid packaged review arguments.");
      return 2;
    }
    opts[key] = args[i + 1];
  }
  try {
    const result = await runPackagedReview(opts);
    console.log(`Packaged review: ${result.summary}. Packet: ${PACKET_REF}.`);
    return result.ok ? 0 : 1;
  } catch {
    console.error("Packaged review could not complete. Check the arguments, signed artifacts, and fresh managed scratch directory.");
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
