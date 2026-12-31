// idea-1395 B4 (tierA-security): `vs remote <host> --gui -- <program> [args...]` opens one window on the owner's desktop.
// G gate = ask first (docs/lanes/forge-host/PLAN_REMOTE_EXEC.md "G gate"). Order, fail-closed at every step:
//   1. cap check (8100), local wrapper check (scripts/remote/gui-wrapper.ps1 exists), `query user` (owner logged in,
//      session Active), and pre-stage wrapper only (no spec.json) on the host before any card: exit 1 / 78, nothing posted.
//   2. the VS server posts a yes/no card for this agent (server/remote-gui-approvals.mjs); poll up to --approve-wait
//      (default 15m). Only the owner's explicit "Yes" pick approves; no / dismiss / lean / timeout / error / signal
//      removes the staged folder and exits 77.
//   3. only then the per-host slot lock, with wait semantics (--wait, default 300 s): a 15-min human wait never holds it.
//   4. consume the approval (single use, bound to host + argv + timeout + screenshot), re-check `query user`.
//   5. write spec.json only after consume, re-upload wrapper + spec.json, verify their SHA-256 hashes on the host, then
//      `schtasks /create /it /rl LIMITED` + `/run`; wait for done.json (timeout + grace). The wrapper kills at --timeout.
//   6. ALWAYS (finally + signal handlers): kill tracked pids, `schtasks /end`, `schtasks /delete /f`, confirm with /query
//      (or remove the staged folder if launch was never reached).
//   7. --screenshot <s>: the wrapper saves a PNG at s seconds; it is copied back to forge and its path printed.
// --gui-dry-run: steps 1, 3, 5 (wrapper only, no spec.json, no /run) and 6, with no card (proves create + delete leaves nothing behind).
import { spawn as nodeSpawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestLockDir, legacyTestLockDir, testLockDir } from "./fifo-queue.mjs";
import {
  capTail,
  cleanSshEnv,
  encodePowerShell,
  EXIT_BUSY,
  EXIT_TIMEOUT,
  formatHolderLine,
  MAX_WIN_CMD_LEN,
  maskedCmdHead,
  maskOutputSecrets,
  remotePoolName,
  resolveHost,
  runSshOnce,
  sanitizeScratchAgent,
  stripStderrNoise,
  DEFAULT_MAX_BYTES,
} from "./remote.mjs";
import * as slotPool from "./slot-pool.mjs";

export const EXIT_GUI_NOT_APPROVED = 77;
export const EXIT_GUI_NO_SESSION = 78;
export const EXIT_GUI_CLEANUP = 79;
export const DEFAULT_APPROVE_WAIT_SEC = 15 * 60;
export const MAX_APPROVE_WAIT_SEC = 30 * 60; // the server's approval TTL: waiting longer cannot succeed
export const DEFAULT_GUI_LOCK_WAIT_SEC = 300;
export const GUI_WAIT_GRACE_SEC = 20;
export const GUI_STAGE_MARKER = ".vs-gui-stage";
export const GUI_STAGE_STALE_MIN = 60;
export const GUI_STAGE_DONE_GRACE_MIN = 5;
export const LAUNCH_SIGNAL_WAIT_MS = 15_000;
/**
 * Computes a past `/sd` date (`2000-01-01`, so the ONCE trigger only ever starts via explicit `/run`, never at 00:00)
 * in the Windows host's short-date order and separator, normalized to the 2+2+4 Gregorian digits `schtasks /sd` requires
 * (`M/d/yyyy` -> `MM/dd/yyyy`, `dd.MM.yy` -> `dd.MM.yyyy`, spaces/eras/trailing dots stripped, `InvariantCulture` calendar).
 */
export const GUI_START_DATE_PS = [
  "$p = [Globalization.CultureInfo]::CurrentCulture.DateTimeFormat.ShortDatePattern -replace \"'[^']*'\", ''",
  "$sep = if ($p -match '[./-]') { $Matches[0] } else { '/' }",
  "$tok = @([regex]::Matches($p, 'y+|M+|(?<!d)d{1,2}(?!d)') | ForEach-Object { switch -CaseSensitive ($_.Value[0]) { 'y' { 'yyyy' } 'M' { 'MM' } 'd' { 'dd' } } })",
  "$fmt = if (($tok | Select-Object -Unique).Count -eq 3 -and $tok.Count -eq 3) { $tok -join $sep } else { 'MM/dd/yyyy' }",
  "$sd = [datetime]::new(2000, 1, 1).ToString($fmt, [Globalization.CultureInfo]::InvariantCulture)",
].join("\n");
export const GUI_WRAPPER_PATH = fileURLToPath(new URL("../scripts/remote/gui-wrapper.ps1", import.meta.url));
const SSH_BASE_ARGS = Object.freeze(["-o", "BatchMode=yes", "-o", "ConnectTimeout=8"]);
const CLOSED = new Set(["denied", "expired", "cancelled", "voided", "consumed"]);

/** Quotes one argument for a Windows command line (CommandLineToArgvW rules). */
export function quoteWinArg(a) {
  const s = String(a ?? "");
  if (s && !/[\s"]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** The spec the wrapper reads: program, quoted argument string, times. Nothing from the environment. */
export function buildGuiSpec({ argv, timeoutSec, screenshotSec = 0 }) {
  return { exe: String(argv[0]), args: argv.slice(1).map(quoteWinArg).join(" "), timeoutSec: Number(timeoutSec), screenshotSec: Number(screenshotSec || 0) };
}

/** The full Windows command line of the program (what the 8100 cap applies to). */
export const guiCmdLine = (argv) => argv.map(quoteWinArg).join(" ");

/** Metric line for --gui / --gui-dry: host, mode and outcome only — never exit, secs, the command or any arg. */
export function formatGuiMetricLine({ host, mode, outcome }) {
  return `remote: host=${host} mode=${mode} outcome=${outcome}`;
}

const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, "");
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;
const runDirExpr = (rel) => `$d = Join-Path $env:USERPROFILE ${psq(rel)}`;

// Runs a native exe with an exact argument string (Windows PowerShell 5.1 mangles embedded quotes in `& exe args`).
const INVOKE_NATIVE = [
  "function Invoke-Native([string]$exe, [string]$argLine) {",
  "  $psi = New-Object Diagnostics.ProcessStartInfo $exe, $argLine",
  "  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true",
  "  $pr = [Diagnostics.Process]::Start($psi)",
  "  $o = $pr.StandardOutput.ReadToEnd() + $pr.StandardError.ReadToEnd()",
  "  $pr.WaitForExit()",
  "  [pscustomobject]@{ code = $pr.ExitCode; out = $o }",
  "}",
].join("\n");

/** Remote PowerShell scripts, one per step. `rel` = vs-scratch\<agent>\gui-<id>, `task` = VS-remote-gui-<id>. */
export const guiScripts = {
  query: () => ["# vsgui:query", "Write-Output ('VSGUI_USER ' + $env:USERNAME)", "$q = & query.exe user 2>&1 | Out-String", "Write-Output $q"].join("\n"),
  setup: (rel, { staleMin = GUI_STAGE_STALE_MIN, doneGraceMin = GUI_STAGE_DONE_GRACE_MIN } = {}) => {
    const sMin = Math.max(1, Math.floor(Number(staleMin) || GUI_STAGE_STALE_MIN));
    const dMin = Math.max(1, Math.floor(Number(doneGraceMin) || GUI_STAGE_DONE_GRACE_MIN));
    return [
      "# vsgui:setup",
      "$ProgressPreference='SilentlyContinue'",
      runDirExpr(rel),
      "$df=[IO.Path]::GetFullPath($d);$rt=Split-Path -Parent (Split-Path -Parent $df);$rp=[IO.FileAttributes]::ReparsePoint",
      "function nr($p){while(($p=[IO.Path]::GetDirectoryName($p))){if([IO.File]::GetAttributes($p) -band $rp){throw 1};if($p -ieq $rt){break}}}",
      "try{",
      "if([IO.Directory]::Exists($rt) -and -not ([IO.File]::GetAttributes($rt) -band $rp)){",
      `$now=(Get-Date).ToUniversalTime();$sc=$now.AddMinutes(-${sMin});$dc=$now.AddMinutes(-${dMin})`,
      "foreach($ag in @(Get-ChildItem -LiteralPath $rt -Directory -Force -EA SilentlyContinue)){",
      "try{",
      "if(($ag.Attributes -band $rp) -or (Test-Path -LiteralPath (Join-Path $ag.FullName '.vs-keep'))){continue}",
      "foreach($x in @(Get-ChildItem -LiteralPath $ag.FullName -Directory -Force -EA SilentlyContinue)){",
      "try{",
      "$xf=$x.FullName;if($xf -ieq $df -or $x.Name -notmatch '^gui-[0-9a-f]{16}$' -or ($x.Attributes -band $rp)){continue}",
      `$mk=Join-Path $xf '${GUI_STAGE_MARKER}';if(-not [IO.File]::Exists($mk) -or (Test-Path -LiteralPath (Join-Path $xf '.vs-keep'))){continue}`,
      "$live=$false;$pf=Join-Path $xf 'pids.txt'",
      "if([IO.File]::Exists($pf)){",
      "foreach($l in (Get-Content -LiteralPath $pf -EA Stop)){",
      "$a=$l -split ',';if($a.Count -ne 2){continue}",
      "$id=0;$tk=0L;if(-not ([int]::TryParse($a[0].Trim(),[ref]$id) -and [long]::TryParse($a[1].Trim(),[ref]$tk))){continue}",
      "$q=Get-Process -Id $id -EA SilentlyContinue",
      "if($q){try{if($q.StartTime.ToUniversalTime().Ticks -eq $tk){$live=$true;break}}catch{$live=$true;break}}",
      "}}",
      "if($live){continue}",
      "$cut=if([IO.File]::Exists((Join-Path $xf 'done.json'))){$dc}else{$sc}",
      "$rec=$x.LastWriteTimeUtc -ge $cut",
      "$fs=[Collections.Generic.List[string]]::new();$ls=[Collections.Generic.List[string]]::new();$ds=[Collections.Generic.List[string]]::new();$qu=[Collections.Generic.Queue[string]]::new()",
      "$qu.Enqueue($xf)",
      "while($qu.Count -gt 0 -and -not $rec){",
      "$c=$qu.Dequeue();$ds.Add($c)",
      "foreach($f in [IO.Directory]::GetFiles($c)){",
      "if(-not ([IO.File]::GetAttributes($f) -band $rp) -and [IO.File]::GetLastWriteTimeUtc($f) -ge $cut){$rec=$true;break}",
      "if($f -ine $mk){$fs.Add($f)}}",
      "if($rec){break}",
      "foreach($s in [IO.Directory]::GetDirectories($c)){",
      "if([IO.File]::GetAttributes($s) -band $rp){$ls.Add($s)}",
      "else{if([IO.Directory]::GetLastWriteTimeUtc($s) -ge $cut){$rec=$true;break};$qu.Enqueue($s)}",
      "}}",
      "if($rec){continue}",
      "foreach($f in $fs){nr $f;Remove-Item -LiteralPath $f -Force -EA Stop}",
      "foreach($l in $ls){nr $l;[IO.Directory]::Delete($l,$false)}",
      "for($i=$ds.Count-1;$i -ge 1;$i--){nr $ds[$i];[IO.Directory]::Delete($ds[$i],$false)}",
      "nr $mk;Remove-Item -LiteralPath $mk -Force -EA Stop",
      "nr $xf;[IO.Directory]::Delete($xf,$false)",
      "}catch{}}",
      "}catch{}}",
      "}}catch{}",
      "New-Item -ItemType Directory -Force -Path $d|Out-Null",
      `Set-Content -LiteralPath (Join-Path $d '${GUI_STAGE_MARKER}') -Value 'vsgui' -Encoding Ascii`,
      "Write-Output 'VSGUI_DIR_OK'",
    ].join("\n");
  },
  unstage: (rel) =>
    [
      "# vsgui:unstage",
      "$ProgressPreference = 'SilentlyContinue'",
      runDirExpr(rel),
      "if (Test-Path -LiteralPath $d) { Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue }",
      "if (Test-Path -LiteralPath $d) { Write-Output 'VSGUI_STAGE_LEFT'; exit 31 } else { Write-Output 'VSGUI_STAGE_GONE' }",
    ].join("\n"),
  launch: (rel, task, { dryRun = false, wrapperSha256 = null, specSha256 = null } = {}) =>
    [
      "# vsgui:launch",
      INVOKE_NATIVE,
      runDirExpr(rel),
      "if (-not (Test-Path -LiteralPath (Join-Path $d 'gui-wrapper.ps1'))) { Write-Output 'VSGUI_NO_WRAPPER'; exit 21 }",
      ...(wrapperSha256
        ? [`if ((Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $d 'gui-wrapper.ps1')).Hash -ine '${safeName(wrapperSha256)}') { Write-Output 'VSGUI_HASH_MISMATCH wrapper'; exit 24 }`]
        : []),
      ...(specSha256
        ? [
            "if (-not (Test-Path -LiteralPath (Join-Path $d 'spec.json'))) { Write-Output 'VSGUI_NO_SPEC'; exit 24 }",
            `if ((Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $d 'spec.json')).Hash -ine '${safeName(specSha256)}') { Write-Output 'VSGUI_HASH_MISMATCH spec'; exit 24 }`,
          ]
        : []),
      GUI_START_DATE_PS,
      `$tr = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \\"' + $d + '\\gui-wrapper.ps1\\"'`,
      `$c = Invoke-Native 'schtasks.exe' ('/create /tn ${safeName(task)} /tr "' + $tr + '" /sc ONCE /sd ' + $sd + ' /st 00:00 /it /rl LIMITED /f')`,
      "Write-Output \"VSGUI_CREATE $($c.code)\"",
      "if ($c.code -ne 0) { Write-Output $c.out; exit 22 }",
      ...(dryRun
        ? [`$q = Invoke-Native 'schtasks.exe' '/query /tn ${safeName(task)} /fo csv /nh'`, "Write-Output \"VSGUI_QUERY $($q.code)\"", "Write-Output $q.out"]
        : [`$r = Invoke-Native 'schtasks.exe' '/run /tn ${safeName(task)}'`, "Write-Output \"VSGUI_RUN $($r.code)\"", "if ($r.code -ne 0) { Write-Output $r.out; exit 23 }"]),
    ].join("\n"),
  wait: (rel, waitSec, maxBytes = DEFAULT_MAX_BYTES) =>
    [
      "# vsgui:wait",
      runDirExpr(rel),
      "$done = Join-Path $d 'done.json'",
      `$t0 = Get-Date; $deadline = $t0.AddSeconds(${Math.ceil(Number(waitSec))})`,
      "while ((Get-Date) -lt $deadline -and -not (Test-Path -LiteralPath $done)) {",
      "  if (((Get-Date) - $t0).TotalSeconds -gt 20 -and -not (Test-Path -LiteralPath (Join-Path $d 'pids.txt'))) { Write-Output 'VSGUI_NOT_STARTED'; break }",
      "  Start-Sleep -Milliseconds 500",
      "}",
      `function Tail($f) { if (Test-Path -LiteralPath $f) { $b = [IO.File]::ReadAllBytes($f); $n = [Math]::Min($b.Length, ${Math.floor(maxBytes)}); [Text.Encoding]::UTF8.GetString($b, $b.Length - $n, $n) } else { '' } }`,
      "$o = [ordered]@{ done = $(if (Test-Path -LiteralPath $done) { Get-Content -LiteralPath $done -Raw } else { $null }); stdout = (Tail (Join-Path $d 'stdout.txt')); stderr = (Tail (Join-Path $d 'stderr.txt')) }",
      "Write-Output ('VSGUI_RESULT ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($o | ConvertTo-Json -Compress))))",
    ].join("\n"),
  cleanup: (rel, task) =>
    [
      "# vsgui:cleanup",
      INVOKE_NATIVE,
      runDirExpr(rel),
      `$null = Invoke-Native 'schtasks.exe' '/end /tn ${safeName(task)}'`,
      "$pf = Join-Path $d 'pids.txt'",
      "if (Test-Path -LiteralPath $pf) { foreach ($l in Get-Content -LiteralPath $pf) { $a = $l -split ','; if ($a.Count -ne 2) { continue }",
      "  $q = Get-Process -Id ([int]$a[0]) -ErrorAction SilentlyContinue",
      "  if ($q) { try { if ($q.StartTime.ToUniversalTime().Ticks -eq [long]$a[1]) { & taskkill.exe /T /F /PID $q.Id 2>&1 | Out-Null; Write-Output \"VSGUI_KILLED $($q.Id)\" } } catch {} } } }",
      `$null = Invoke-Native 'schtasks.exe' '/delete /tn ${safeName(task)} /f'`,
      `$q = Invoke-Native 'schtasks.exe' '/query /tn ${safeName(task)}'`,
      "if ($q.code -eq 0) { Write-Output 'VSGUI_TASK_LEFT'; exit 30 } else { Write-Output 'VSGUI_TASK_GONE' }",
    ].join("\n"),
};

export const encodedPs = (script) => `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(script)}`;

/**
 * Parses `query user` output: is `user` logged in with an Active session? Usernames are truncated to 20 chars by
 * query.exe; a leading ">" marks the caller's own session.
 */
export function parseQueryUser(text, user) {
  const want = String(user ?? "").trim().toLowerCase();
  const rows = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*>/, "").trim())
    .filter((l) => l && !/^USERNAME\b/i.test(l));
  const sessions = rows.map((l) => {
    const t = l.split(/\s+/);
    return { user: t[0].toLowerCase(), state: t.find((x) => /^(Active|Disc|Conn|Listen|Idle|Down|Init|ConnQ|Shadow|Reset)$/i.test(x)) ?? "" };
  });
  const mine = sessions.filter((s) => want && (s.user === want || (want.length > 20 && s.user === want.slice(0, 20))));
  return { active: mine.some((s) => /^active$/i.test(s.state)), sessions };
}

const lineVal = (out, tag) => {
  const m = new RegExp(`^${tag}[ \\t]+(.*?)\\s*$`, "m").exec(String(out ?? ""));
  return m ? m[1] : null;
};

/** Decodes the wait step's VSGUI_RESULT line: { done, stdout, stderr } (done parsed from done.json, or null). */
export function parseGuiResult(out) {
  const b64 = lineVal(out, "VSGUI_RESULT");
  if (!b64) return null;
  try {
    const o = JSON.parse(Buffer.from(b64, "base64").toString("utf8").replace(/^﻿/, ""));
    const doneRaw = typeof o.done === "string" ? o.done.replace(/^﻿/, "").trim() : "";
    return { done: doneRaw ? JSON.parse(doneRaw) : null, stdout: String(o.stdout ?? ""), stderr: String(o.stderr ?? "") };
  } catch {
    return null;
  }
}

function runScp(args, { spawnFn, env, timeoutMs = 60_000 }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn("scp", ["-q", ...SSH_BASE_ARGS, "--", ...args], { stdio: ["ignore", "ignore", "pipe"], env: cleanSshEnv(env) });
    } catch (e) {
      resolve({ exitCode: 255, stderr: String(e?.message ?? e) });
      return;
    }
    const err = [];
    const t = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
    }, timeoutMs);
    t.unref?.();
    child.stderr?.on("data", (c) => err.push(Buffer.from(c)));
    child.once("error", (e) => {
      clearTimeout(t);
      resolve({ exitCode: 255, stderr: String(e?.message ?? e) });
    });
    child.once("close", (code) => {
      clearTimeout(t);
      resolve({ exitCode: code ?? 1, stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

function defaultRegisterSignals(handler) {
  const sigs = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  const hs = sigs.map((s) => [s, () => handler(s)]);
  for (const [s, h] of hs) process.on(s, h);
  return () => {
    for (const [s, h] of hs) process.off(s, h);
  };
}

const vsHome = (env) => env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad");
const formatScpStderr = (raw) => {
  const detail = capTail(maskOutputSecrets(stripStderrNoise(String(raw ?? ""))), 1000).text.trim();
  return detail ? `: ${detail}` : "";
};

/**
 * Runs one `vs remote <host> --gui` call. Returns the exit code. deps.guiApi.post(action, body) talks to
 * /__vibesquad/remote-gui/<action> as this agent (throws on non-2xx with `.status`).
 */
export async function runRemoteGui(
  opts,
  {
    spawnFn = nodeSpawn,
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    configPath,
    lockDir,
    pollMs,
    logMetric,
    now = () => Date.now(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    guiApi,
    approvePollMs = 5000,
    launchWaitMs = LAUNCH_SIGNAL_WAIT_MS,
    wrapperPath = GUI_WRAPPER_PATH,
    registerSignals = defaultRegisterSignals,
    exitFn = (code) => process.exit(code),
  } = {},
) {
  const dryRun = Boolean(opts.guiDryRun);
  const mode = dryRun ? "gui-dry" : "gui";
  let metricHost = "unknown";
  let metricPromise = Promise.resolve();
  let metricOutcome;
  const emitMetric = (outcome) => {
    if (metricOutcome && (metricOutcome === "interrupted" || outcome !== "interrupted")) return metricPromise;
    // A write already sent to the append-only log can still succeed. Record a late interruption after it.
    metricOutcome = outcome;
    const line = formatGuiMetricLine({ host: metricHost, mode, outcome });
    metricPromise = metricPromise.then(async () => {
      if (typeof logMetric !== "function") return;
      try {
        await logMetric(line);
      } catch {
        // best-effort telemetry
      }
    });
    return metricPromise;
  };
  const argv = Array.isArray(opts.argv) ? opts.argv.map(String) : [];
  if (!argv.length || !argv[0].trim()) {
    stderr.write("vs remote --gui: missing <program> after --\n");
    await emitMetric("invalid-request");
    return 1;
  }
  let hostCfg;
  try {
    hostCfg = resolveHost(opts.host, { env, configPath });
  } catch (e) {
    await emitMetric("invalid-request");
    throw e;
  }
  metricHost = hostCfg.name;
  const agentId = String(env.VS_AGENT_ID || env.PASEO_AGENT_ID || "").trim() || null;
  const timeoutSec = Number(opts.timeoutSec);
  const screenshotSec = Number(opts.screenshotSec || 0);
  const approveWaitSec = Math.min(MAX_APPROVE_WAIT_SEC, Number(opts.approveWaitSec) || DEFAULT_APPROVE_WAIT_SEC);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const cmdLine = guiCmdLine(argv);
  const say = (s) => stderr.write(`vs remote --gui: ${s}\n`);

  if (screenshotSec > timeoutSec) {
    say(`--screenshot ${screenshotSec} is after --timeout ${timeoutSec}`);
    await emitMetric("invalid-request");
    return 1;
  }
  // The 8100 cap (Windows cmd.exe line limit, as for headless calls): the program line and every remote step.
  if (cmdLine.length > MAX_WIN_CMD_LEN) {
    say(`program command line is ${cmdLine.length} chars (exceeds the ${MAX_WIN_CMD_LEN}-char limit); nothing was posted or run`);
    await emitMetric("invalid-request");
    return 1;
  }
  if (!dryRun && !agentId) {
    say("needs an agent identity (VS_AGENT_ID + VS_AGENT_TOKEN): the owner's approval card is attributed to the calling agent");
    await emitMetric("invalid-request");
    return 1;
  }
  if (!dryRun && !guiApi) {
    say("no VS server client for the approval card");
    await emitMetric("invalid-request");
    return 1;
  }

  const sshPs = (script, timeoutMs) => runSshOnce({ sshHost: hostCfg.sshHost, remoteCmd: encodedPs(script), timeoutMs, mode: "sh", spawnFn, env });
  const checkSession = async () => {
    const r = await sshPs(guiScripts.query(), 30_000);
    const out = String(r.stdout ?? "");
    const user = lineVal(out, "VSGUI_USER");
    if (r.exitCode !== 0 || !user) return { ok: false, why: `could not run query user on ${hostCfg.name} (ssh exit ${r.exitCode})` };
    const q = parseQueryUser(out.replace(/^VSGUI_USER.*$/m, ""), user);
    return q.active ? { ok: true } : { ok: false, why: `owner not logged in on ${hostCfg.name} (no Active session for ${user}); the window would have nowhere to open` };
  };

  const state = { rid: null, consumed: false, slot: null, leaveQueue: () => {}, staged: false, launched: false, taskMaybeCreated: false, aborted: false, outcome: "failed" };
  const localId = randomBytes(8).toString("hex");
  let runId = localId;
  const scratchAgent = sanitizeScratchAgent(agentId);
  const stageRel = `vs-scratch\\${scratchAgent}\\gui-${localId}`;
  const remoteDir = `${hostCfg.sshHost}:${stageRel.replace(/\\/g, "/")}/`;
  const task = () => `VS-remote-gui-${runId}`;

  const hashFile = (filePath) => {
    const st = statSync(filePath);
    if (!st.isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTFILE" });
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
  };

  const cancelCard = async () => {
    if (!state.rid || state.consumed || !guiApi) return;
    const rid = state.rid;
    state.rid = null;
    try { await guiApi.post("cancel", { id: rid }); } catch {}
  };
  const releaseSlot = () => {
    if (state.slot) slotPool.releasePoolSlot(state.slot);
    else state.leaveQueue();
    state.slot = null;
    state.leaveQueue = () => {};
  };
  /**
   * Removes the pre-staged remote folder when a run exits before launch succeeds (denial, timeout, error, hash mismatch,
   * or signal). Awaits any in-flight setup/scp call first so it cannot race with folder creation, and memoizes so
   * `finally` and the signal handler await the same in-flight ssh call.
   */
  let stageOpPromise = null;
  const trackStageOp = (p) => {
    stageOpPromise = p;
    return p.finally(() => {
      if (stageOpPromise === p) stageOpPromise = null;
    });
  };
  let launchOpPromise = null;
  let launchWaitTimedOut = false;
  const trackLaunchOp = (p) => {
    const tracked = p.then((res) => {
      const lout = String(res?.stdout ?? "");
      if (dryRun ? lineVal(lout, "VSGUI_CREATE") === "0" : lineVal(lout, "VSGUI_RUN") === "0") {
        state.launched = true;
      }
      return res;
    });
    launchOpPromise = tracked;
    return tracked.finally(() => {
      if (launchOpPromise === tracked) launchOpPromise = null;
    });
  };
  const waitForLaunchOp = async () => {
    const p = launchOpPromise;
    if (!p) return;
    let timer;
    const outcome = await Promise.race([
      p.then(() => "settled", () => "settled"),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("timeout"), launchWaitMs);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    if (outcome === "timeout" && !launchWaitTimedOut) {
      launchWaitTimedOut = true;
      const waitLabel = launchWaitMs >= 1000 ? `${Math.round(launchWaitMs / 1000)}s` : `${launchWaitMs}ms`;
      say(
        `WARNING: launch did not settle within ${waitLabel} on ${hostCfg.name}; left staged folder %USERPROFILE%\\${stageRel} in place and the task may still be created — clean up with: vs remote ${hostCfg.name} -- 'schtasks /delete /tn ${task()} /f'`,
      );
    }
  };
  let unstagePromise = null;
  const removeStagedDir = () => {
    if (!state.staged || state.launched || launchWaitTimedOut) return Promise.resolve(true);
    unstagePromise ??= (async () => {
      if (stageOpPromise) {
        try { await stageOpPromise; } catch {}
      }
      await waitForLaunchOp();
      if (state.launched || launchWaitTimedOut) return true;
      try {
        const r = await sshPs(guiScripts.unstage(stageRel), 30_000);
        if (/^VSGUI_STAGE_GONE\s*$/m.test(String(r.stdout ?? ""))) return true;
      } catch {}
      say(`WARNING: could not remove staged folder %USERPROFILE%\\${stageRel} on ${hostCfg.name}; remove it manually`);
      return false;
    })();
    return unstagePromise;
  };
  /**
   * ALWAYS-run task removal: up to 3 tries until /query confirms the task is gone. Resolves true when confirmed.
   * Memoized: the `finally` path and the signal handler await the SAME in-flight promise, so a signal that lands
   * mid-cleanup never exits before `schtasks /delete` has finished.
   */
  let cleanupPromise = null;
  const cleanupTask = () => {
    if (!state.taskMaybeCreated) return Promise.resolve(true);
    cleanupPromise ??= (async () => {
      await waitForLaunchOp();
      for (let i = 0; i < 3; i++) {
        const r = await sshPs(guiScripts.cleanup(stageRel, task()), 60_000);
        if (/^VSGUI_TASK_GONE\s*$/m.test(String(r.stdout ?? ""))) return true;
        if (i < 2) await sleep(1500);
      }
      say(`WARNING: could not confirm ${task()} was deleted on ${hostCfg.name}; remove it with: vs remote ${hostCfg.name} -- 'schtasks /delete /tn ${task()} /f'`);
      return false;
    })();
    return cleanupPromise;
  };

  const disposeSignals = registerSignals((sig) => {
    if (state.aborted) return;
    state.aborted = true;
    state.outcome = "interrupted";
    const metricDone = emitMetric("interrupted");
    const code = sig === "SIGINT" ? 130 : 143;
    (async () => {
      try {
        await cancelCard();
        await cleanupTask();
        await removeStagedDir();
      } finally {
        try {
          releaseSlot();
        } catch {
          say("WARNING: could not release the local GUI slot");
        }
        await metricDone;
        exitFn(code);
      }
    })();
  });

  let cleanupOk = true;
  const body = async () => {
    // 0. every remote step under the cap (fixed-size scripts; checked with the real ids before anything runs).
    const dummyHash = "0".repeat(64);
    for (const s of [
      guiScripts.query(),
      guiScripts.setup(stageRel),
      guiScripts.unstage(stageRel),
      guiScripts.launch(stageRel, task(), { dryRun, wrapperSha256: dummyHash, specSha256: dryRun ? null : dummyHash }),
      guiScripts.wait(stageRel, timeoutSec + GUI_WAIT_GRACE_SEC, maxBytes),
      guiScripts.cleanup(stageRel, task()),
    ]) {
      const len = encodedPs(s).length;
      if (len > MAX_WIN_CMD_LEN) {
        state.outcome = "preflight-failed";
        say(`a remote step is ${len} chars (exceeds the ${MAX_WIN_CMD_LEN}-char limit); nothing was posted or run`);
        return 1;
      }
    }

    // 1a. verify the local wrapper exists before any ssh call or approval card.
    let wrapperHash;
    try {
      wrapperHash = hashFile(wrapperPath);
    } catch (e) {
      state.outcome = "preflight-failed";
      say(`local wrapper missing or unreadable (${wrapperPath}: ${e?.code ?? e?.message ?? e}); nothing was posted or run`);
      return 1;
    }

    // 1b. the owner must be at the desktop before staging or posting a card.
    let sess = await checkSession();
    if (!sess.ok) {
      state.outcome = "session-unavailable";
      say(`${sess.why} (exit ${EXIT_GUI_NO_SESSION})`);
      return EXIT_GUI_NO_SESSION;
    }

    // 1c. pre-stage wrapper ONLY (never spec.json) before asking for approval so a broken copy never spends a card.
    state.staged = true;
    const setup = await trackStageOp(sshPs(guiScripts.setup(stageRel), 30_000));
    const setupOut = String(setup.stdout ?? "");
    if (!/^VSGUI_DIR_OK\s*$/m.test(setupOut)) {
      state.outcome = "preflight-failed";
      say(`could not create the run folder on ${hostCfg.name} (ssh exit ${setup.exitCode})`);
      return 1;
    }
    if (state.aborted) return 130;
    const preStage = await trackStageOp(runScp([wrapperPath, remoteDir], { spawnFn, env }));
    if (preStage.exitCode !== 0) {
      state.outcome = "preflight-failed";
      say(`could not copy the wrapper to ${hostCfg.name} (scp exit ${preStage.exitCode})${formatScpStderr(preStage.stderr)}`);
      return 1;
    }
    if (state.aborted) return 130;

    // 2. the card (never in a dry run).
    if (!dryRun) {
      const body = { host: hostCfg.name, argv, timeoutSec, screenshotSec };
      let req;
      try {
        req = await guiApi.post("request", body);
      } catch (e) {
        state.outcome = "refused";
        say(`could not post the approval card (${e?.message ?? e}); not approved (exit ${EXIT_GUI_NOT_APPROVED})`);
        return EXIT_GUI_NOT_APPROVED;
      }
      state.rid = String(req?.rid ?? "");
      runId = state.rid.replace(/^gui-/, "") || localId;
      say(`asked the owner on the Decision Desk (card ${req?.id ?? "?"}); waiting up to ${Math.round(approveWaitSec)}s for "Yes: launch it once now"`);
      const deadline = now() + approveWaitSec * 1000;
      let status = "pending";
      while (status === "pending" && !state.aborted) {
        if (now() >= deadline) break;
        await sleep(Math.max(1, Math.min(approvePollMs, deadline - now())));
        try {
          status = String((await guiApi.post("poll", { id: state.rid }))?.status ?? "pending");
        } catch (e) {
          if (e?.status === 403 || e?.status === 404) status = "unknown";
          // else: transient (server restarting); keep waiting until the deadline
        }
        if (CLOSED.has(status)) break;
      }
      if (state.aborted) return 130;
      if (status !== "approved") {
        state.outcome = "refused";
        await cancelCard();
        say(`not approved (${status === "pending" ? `no answer within ${Math.round(approveWaitSec)}s` : status}); nothing was run (exit ${EXIT_GUI_NOT_APPROVED})`);
        return EXIT_GUI_NOT_APPROVED;
      }
    }

    // 3. the per-host slot, with wait semantics (approval first: a human wait never holds the host).
    const pool = remotePoolName(hostCfg.name);
    const max = slotPool.poolMax(pool, { flag: hostCfg.maxConfigured ? hostCfg.max : undefined, env });
    const paths = slotPool.poolPaths(pool, ensureTestLockDir(lockDir ?? testLockDir(env)), { legacyDir: lockDir ? null : legacyTestLockDir(env) });
    const waitSec = Number(opts.waitSec) > 0 ? Number(opts.waitSec) : DEFAULT_GUI_LOCK_WAIT_SEC;
    state.slot = await slotPool.waitForPoolSlot(paths, {
      max,
      agentId,
      cmd: maskedCmdHead(`gui ${cmdLine}`, 80),
      timeoutMs: Math.round(waitSec * 1000),
      ...(pollMs ? { pollMs } : {}),
      onJoin: (t) => { state.leaveQueue = t.leave; },
      onWait: ({ ahead, busy, max: m, holders }) => {
        const who = holders.map((h) => formatHolderLine(h, now())).join("; ");
        say(`waiting for ${hostCfg.name} (${ahead} ahead; ${busy}/${m} busy${who ? `: ${who}` : ""})`);
      },
    });
    if (!state.slot) {
      state.outcome = "busy";
      await cancelCard();
      say(`${hostCfg.name} still busy after ${waitSec}s; the approval was cancelled (exit ${EXIT_BUSY})`);
      return EXIT_BUSY;
    }
    const beat = setInterval(() => {
      if (state.slot && !slotPool.beatPoolSlot(state.slot)) clearInterval(beat);
    }, slotPool.HOLD_BEAT_MS);
    beat.unref?.();

    try {
      // 4. single-use consume, bound to exactly this run; then the session again (the owner may have left meanwhile).
      if (!dryRun) {
        try {
          await guiApi.post("consume", { id: state.rid, host: hostCfg.name, argv, timeoutSec, screenshotSec });
          state.consumed = true;
        } catch (e) {
          state.outcome = "refused";
          say(`approval could not be used (${e?.message ?? e}); nothing was run (exit ${EXIT_GUI_NOT_APPROVED})`);
          return EXIT_GUI_NOT_APPROVED;
        }
      }
      if (state.aborted) return 130;
      sess = await checkSession();
      if (!sess.ok) {
        state.outcome = "session-unavailable";
        say(`${sess.why} (exit ${EXIT_GUI_NO_SESSION})`);
        return EXIT_GUI_NO_SESSION;
      }

      // 5. close the staging gap: write spec.json only after consume, re-upload wrapper + spec.json, and verify hashes at launch.
      const localDir = path.join(vsHome(env), "scratch", "remote-gui", scratchAgent, `gui-${runId}`);
      mkdirSync(localDir, { recursive: true });
      let specHash = null;
      if (!dryRun) {
        const specText = JSON.stringify(buildGuiSpec({ argv, timeoutSec, screenshotSec }));
        const specPath = path.join(localDir, "spec.json");
        writeFileSync(specPath, specText, { mode: 0o600 });
        specHash = createHash("sha256").update(specText).digest("hex");
        try {
          wrapperHash = hashFile(wrapperPath);
        } catch (e) {
          state.outcome = "preflight-failed";
          say(`local wrapper missing or unreadable (${wrapperPath}: ${e?.code ?? e?.message ?? e}); nothing was run`);
          return 1;
        }
        const up = await trackStageOp(runScp([wrapperPath, specPath, remoteDir], { spawnFn, env }));
        if (up.exitCode !== 0) {
          state.outcome = "preflight-failed";
          say(`could not copy the wrapper and spec to ${hostCfg.name} (scp exit ${up.exitCode})${formatScpStderr(up.stderr)}`);
          return 1;
        }
      }
      if (state.aborted) return 130;
      state.taskMaybeCreated = true;
      const launch = await trackLaunchOp(sshPs(guiScripts.launch(stageRel, task(), { dryRun, wrapperSha256: wrapperHash, specSha256: specHash }), 60_000));
      if (state.aborted) return 130;
      const lout = String(launch.stdout ?? "");
      if (/^VSGUI_HASH_MISMATCH\b/m.test(lout)) {
        state.outcome = "integrity-failed";
        say(`staged file hash mismatch on ${hostCfg.name} before launch (refusing to run): ${capTail(maskOutputSecrets(lout), 500).text.trim()}`);
        return 1;
      }
      if (lineVal(lout, "VSGUI_CREATE") !== "0") {
        say(`schtasks /create failed on ${hostCfg.name} (ssh exit ${launch.exitCode}): ${capTail(maskOutputSecrets(lout), 2000).text.trim()}`);
        return 1;
      }
      if (dryRun) {
        state.launched = true;
        const q = lineVal(lout, "VSGUI_QUERY");
        state.outcome = q === "0" ? "ok" : "failed";
        stdout.write(`dry run: created ${task()} (/it /rl LIMITED), schtasks /query exit ${q}; not run\n`);
        stdout.write(capTail(lout.replace(/^VSGUI_\w+.*$/gm, "").trim(), 2000).text + "\n");
        return q === "0" ? 0 : 1;
      }
      if (lineVal(lout, "VSGUI_RUN") !== "0") {
        say(`schtasks /run failed on ${hostCfg.name}: ${capTail(maskOutputSecrets(lout), 2000).text.trim()}`);
        return 1;
      }
      state.launched = true;
      stderr.write(`vs remote --gui: launched on ${hostCfg.name} for ${timeoutSec}s (task ${task()})\n`);
      const waited = await sshPs(guiScripts.wait(stageRel, timeoutSec + GUI_WAIT_GRACE_SEC, maxBytes), (timeoutSec + GUI_WAIT_GRACE_SEC + 30) * 1000);
      const result = parseGuiResult(waited.stdout);
      let code;
      if (!result || !result.done) {
        const why = /^VSGUI_NOT_STARTED\s*$/m.test(String(waited.stdout ?? "")) ? "the task never started (owner logged out or locked?)" : `no result from the wrapper (ssh exit ${waited.exitCode})`;
        say(why);
        code = 1;
      } else {
        const d = result.done;
        const out = capTail(maskOutputSecrets(result.stdout), maxBytes, "stdout").text;
        const err = capTail(maskOutputSecrets(stripStderrNoise(result.stderr)), maxBytes, "stderr").text;
        if (out) stdout.write(out.endsWith("\n") ? out : `${out}\n`);
        if (err) stderr.write(err.endsWith("\n") ? err : `${err}\n`);
        if (d.error) say(`wrapper error: ${maskOutputSecrets(String(d.error)).slice(0, 300)}`);
        if (d.timedOut) say(`closed after the ${timeoutSec}s timeout (${d.killed ?? 0} process(es) killed; exit ${EXIT_TIMEOUT})`);
        code = d.error ? 1 : d.timedOut ? EXIT_TIMEOUT : Number.isInteger(d.exitCode) ? d.exitCode : 1;
        state.outcome = d.error ? "failed" : d.timedOut ? "timeout" : code === 0 ? "ok" : "failed";
        // 7. the screenshot comes back to forge.
        if (screenshotSec > 0) {
          if (d.shot) {
            const png = path.join(localDir, "shot.png");
            const down = await runScp([`${remoteDir}shot.png`, png], { spawnFn, env });
            if (down.exitCode === 0) stdout.write(`screenshot: ${png}\n`);
            else say(`could not copy the screenshot back (scp exit ${down.exitCode})${formatScpStderr(down.stderr)}`);
          } else {
            say(`no screenshot (${maskOutputSecrets(String(d.shotError ?? "not taken")).slice(0, 200)})`);
          }
        }
      }
      return code;
    } finally {
      clearInterval(beat);
      // 6. ALWAYS delete the task (finally path; the signal handler runs the same cleanup).
      cleanupOk = await cleanupTask();
    }
  };

  let code = 1;
  let unstageOk = true;
  let threw = false;
  try {
    code = await body();
  } catch (e) {
    threw = true;
    throw e;
  } finally {
    try {
      await cancelCard();
      unstageOk = await removeStagedDir();
      releaseSlot();
      if (!cleanupOk || !unstageOk) {
        if (!threw) code = EXIT_GUI_CLEANUP;
        if (!state.aborted && state.outcome === "ok") state.outcome = "cleanup-failed";
      }
    } catch (error) {
      if (!state.aborted && state.outcome === "ok") state.outcome = "cleanup-failed";
      throw error;
    } finally {
      try {
        await emitMetric(state.aborted ? "interrupted" : state.outcome);
        await metricPromise; // A signal may have queued an interrupted metric during the first write.
      } finally {
        disposeSignals();
      }
    }
  }
  return code;
}
