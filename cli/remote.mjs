// vs remote (idea-1395): execute one-shot commands on a configured remote Windows host over SSH.
// Block 1: core exec (host map, PS EncodedCommand + CLIXML/PQ-warning stripping, --sh raw mode,
//          tail-capped stdout/stderr, token masking, --timeout remote process tree kill, metric line).
// Block 2: per-host lock via cli/slot-pool.mjs pool `remote-<host>` (fail-fast exit 75, --wait <s>, --status).
// Block 3: SSH connect-only retry (2x with backoff) + --scratch dir with weekly 7-day prune.
// idea-2040 (PLAN_INBOX_1211A A): --scratch keyed by unit, %USERPROFILE%\vs-scratch\<project>\<unit>\ (--unit/--project, or
//          inferred from a managed worktree cwd by cli/vs.mjs). A unit project dir carries SCRATCH_MANAGED_MARKER: the weekly
//          prune never touches it; only the merged-unit sweep (server/managed-scratch.mjs) removes unit scratch.
import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactCmdSecrets } from "../runner/health-diag.mjs";
import { ensureTestLockDir, legacyTestLockDir, testLockDir } from "./fifo-queue.mjs";
import * as slotPool from "./slot-pool.mjs";
import { projectOfCwd } from "../server/build-caches.mjs";

export const REMOTE_USAGE =
  "usage: vs remote <host> [--ps|--sh] [--timeout <s>] [--wait <s>] [--scratch [--unit <u>] [--project <p>]] [--build-clone --ref <sha|branch> [--project <p>]] [--status] [--max-bytes <n>] [--json] -- <cmd>\n" +
  "       vs remote <host> --gui [--timeout <s>] [--approve-wait <dur>] [--screenshot <s>] [--wait <s>] [--gui-dry-run] -- <program> [args...]\n" +
  "       --gui secrets: keep secrets in an env var or file on the target (the launch card's hiding is best effort).";

// 0.4.1-beta.1 H1: no built-in hosts. Every remote host comes from <VIBESQUAD_HOME>/remote-hosts.json or VS_REMOTE_HOSTS,
// so a fresh install never resolves (or ssh-probes) a host it was not told about.
export const DEFAULT_HOSTS = Object.freeze({});

export const DEFAULT_TIMEOUT_SEC = 600;
export const DEFAULT_MAX_BYTES = 65_536;
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([500, 1500]);
// Windows cmd.exe limit is 8191 chars; leave ~91 chars of margin for sshd's `cmd.exe /c ` prefix.
export const MAX_WIN_CMD_LEN = 8100;
export const SCRATCH_PRUNE_MAX_ENTRIES = 10_000;
export const SCRATCH_PRUNE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const SCRATCH_PRUNE_TIMEOUT_MS = 60_000;
export const EXIT_BUSY = 75;
/** idea-2040: marker file in a unit-keyed scratch project dir (remote and local): the weekly prune skips it. */
export const SCRATCH_MANAGED_MARKER = ".vs-managed";
export const SCRATCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const EXIT_TIMEOUT = 124;

const CLIXML_DETECT_RE = /#<\s*CLIXML|<Objs\b[^>]*schemas\.microsoft\.com\/powershell/i;
const SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/;

// Anchored OpenSSH client connect-failure lines (only emitted before remote exec starts).
const SSH_CONNECT_ERROR_LINE_RES = [
  /^ssh: connect to host \S+ port \d+: (?:Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable)/i,
  /^ssh: Could not resolve hostname /i,
  /^(?:kex_exchange_identification|ssh_exchange_identification): .*(?:Connection reset|Connection closed|read: |banner)/i,
  /^Connection (?:reset|closed) by (?:peer|remote host|\S+ port \d+)/i,
  /^Banner exchange: Connection to \S+ port \d+: /i,
];

// Anchored OpenSSH client noise/diagnostic lines allowed alongside a connect-failure line.
const SSH_CLIENT_LINE_RES = [
  ...SSH_CONNECT_ERROR_LINE_RES,
  /^\*\* WARNING: connection is not using a post-quantum/i,
  /^\*\* This session may be vulnerable to "store now, decrypt later"/i,
  /^\*\* The server may need to be upgraded\./i,
  /^Warning: Permanently added /i,
  /^ssh: /i,
];

const HOST_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SSH_BASE_ARGS = Object.freeze(["-o", "BatchMode=yes", "-o", "ConnectTimeout=8"]);
const SAFE_SSH_ENV_KEYS = Object.freeze([
  "HOME",
  "USER",
  "LOGNAME",
  "PATH",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "SystemRoot",
  "WINDIR",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
]);

/** Minimal env for the ssh child: never forwards VS/provider tokens or arbitrary secrets. */
export function cleanSshEnv(env = process.env) {
  const out = {};
  for (const k of SAFE_SSH_ENV_KEYS) {
    if (env[k] !== undefined) out[k] = env[k];
  }
  return out;
}

/**
 * Loads the remote host map from `<VIBESQUAD_HOME>/remote-hosts.json` (if present), then the `VS_REMOTE_HOSTS` env var.
 * No config = an empty map (DEFAULT_HOSTS is empty since 0.4.1-beta.1 H1). A JSON object entry may carry
 * `diskAlarm: true` to opt that host into the server disk alarm's remote probe (server/disk-alarm.mjs).
 * Never prints resolved configs.
 */
export function loadHostMap({ env = process.env, configPath } = {}) {
  const map = Object.create(null);
  for (const [k, v] of Object.entries(DEFAULT_HOSTS)) {
    map[k.toLowerCase()] = { sshHost: v.sshHost, max: v.max, maxConfigured: false };
  }
  const cfgFile =
    configPath ??
    path.join(env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad"), "remote-hosts.json");

  if (cfgFile && existsSync(cfgFile)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(cfgFile, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("remote host config is not valid JSON");
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      applyHostEntries(map, parsed);
    }
  }

  const envRaw = String(env.VS_REMOTE_HOSTS ?? "").trim();
  if (envRaw) {
    if (envRaw.startsWith("{")) {
      let parsed;
      try {
        parsed = JSON.parse(envRaw);
      } catch {
        throw new Error("VS_REMOTE_HOSTS is not valid JSON");
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        applyHostEntries(map, parsed);
      }
    } else {
      for (const part of envRaw.split(",")) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const name = trimmed.slice(0, eq).trim().toLowerCase();
        const rhs = trimmed.slice(eq + 1).trim();
        const colon = rhs.lastIndexOf(":");
        let sshHost = rhs;
        let max;
        if (colon > 0 && /^\d+$/.test(rhs.slice(colon + 1))) {
          sshHost = rhs.slice(0, colon).trim();
          max = Number(rhs.slice(colon + 1));
        }
        if (HOST_NAME_RE.test(name) && sshHost) {
          if (!SSH_HOST_RE.test(sshHost)) {
            throw new Error(`invalid sshHost for remote host "${name}"`);
          }
          map[name] = {
            sshHost,
            max: Number.isInteger(max) && max >= 1 && max <= 64 ? max : (map[name]?.max ?? 1),
            maxConfigured: max !== undefined,
          };
        }
      }
    }
  }
  return map;
}

function applyHostEntries(map, obj) {
  for (const [rawKey, val] of Object.entries(obj)) {
    const key = String(rawKey).trim().toLowerCase();
    if (!HOST_NAME_RE.test(key)) continue;
    if (typeof val === "string" && val.trim()) {
      const sshHost = val.trim();
      if (!SSH_HOST_RE.test(sshHost)) {
        throw new Error(`invalid sshHost for remote host "${key}"`);
      }
      map[key] = { sshHost, max: map[key]?.max ?? 1, maxConfigured: false };
    } else if (val && typeof val === "object") {
      const sshHost = String(val.sshHost ?? val.ssh ?? val.alias ?? "").trim();
      if (!sshHost) continue;
      if (!SSH_HOST_RE.test(sshHost)) {
        throw new Error(`invalid sshHost for remote host "${key}"`);
      }
      const hasMax = val.max !== undefined && val.max !== null && val.max !== "";
      const maxNum = hasMax ? Number(val.max) : (map[key]?.max ?? 1);
      if (hasMax && (!Number.isInteger(maxNum) || maxNum < 1 || maxNum > 64)) {
        throw new Error(`invalid max for remote host "${key}" (must be 1-64)`);
      }
      map[key] = { sshHost, max: maxNum, maxConfigured: hasMax, ...(val.diskAlarm === true ? { diskAlarm: true } : {}) };
    }
  }
}

export function resolveHost(host, opts = {}) {
  const key = String(host ?? "").trim().toLowerCase();
  if (!key || !HOST_NAME_RE.test(key)) {
    throw new Error(`invalid remote host "${host}"`);
  }
  const map = loadHostMap(opts);
  const entry = Object.hasOwn(map, key) ? map[key] : undefined;
  if (!entry) {
    const known = Object.keys(map).sort().join(", ") || "(none)";
    throw new Error(`unknown remote host "${host}" (configured: ${known})`);
  }
  return { name: key, ...entry };
}

/**
 * Parses `vs remote` argv (everything after "remote").
 * Stops option parsing at "--" or the first non-option after <host>.
 */
export function parseRemoteArgs(argv) {
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    return { help: true };
  }
  const out = {
    help: false,
    host: undefined,
    mode: "ps",
    modeExplicit: false,
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    waitSec: 0,
    maxBytes: DEFAULT_MAX_BYTES,
    scratch: false,
    scratchUnit: undefined,
    scratchProject: undefined,
    buildRef: undefined,
    status: false,
    gui: false,
    guiDryRun: false,
    approveWaitSec: undefined,
    screenshotSec: 0,
    json: false,
    cmd: "",
  };

  let i = 0;
  let seenDashDash = false;
  let psFlag = false;
  let shFlag = false;

  const parseOption = (a) => {
    if (!a.startsWith("--")) {
      throw new Error(`unknown option "${a}" for vs remote (put the command after --). ${REMOTE_USAGE}`);
    }
    const eq = a.indexOf("=");
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    const hasInlineVal = eq >= 0;
    const takeVal = () => {
      const v = hasInlineVal ? a.slice(eq + 1) : argv[++i];
      if (v === undefined) throw new Error(`--${key} needs a value`);
      return v;
    };

    if (key === "ps" && !hasInlineVal) {
      psFlag = true;
      out.mode = "ps";
      out.modeExplicit = true;
    } else if (key === "sh" && !hasInlineVal) {
      shFlag = true;
      out.mode = "sh";
      out.modeExplicit = true;
    } else if (key === "scratch" && !hasInlineVal) {
      out.scratch = true;
    } else if (key === "unit") {
      out.scratchUnit = scratchNameOf(takeVal(), "unit");
    } else if (key === "project") {
      out.scratchProject = scratchNameOf(takeVal(), "project");
    } else if (key === "build-clone" && !hasInlineVal) {
      out.buildClone = true;
    } else if (key === "ref") {
      out.buildRef = buildRefOf(takeVal());
    } else if (key === "status" && !hasInlineVal) {
      out.status = true;
    } else if (key === "gui" && !hasInlineVal) {
      out.gui = true;
    } else if (key === "gui-dry-run" && !hasInlineVal) {
      out.gui = true;
      out.guiDryRun = true;
    } else if (key === "approve-wait") {
      const raw = takeVal();
      const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h)?\s*$/i.exec(String(raw));
      const n = m ? Number(m[1]) * { s: 1, m: 60, h: 3600 }[(m[2] || "s").toLowerCase()] : NaN;
      if (!(n > 0)) throw new Error(`--approve-wait must be a duration like 90s or 15m (got "${raw}")`);
      out.approveWaitSec = n;
    } else if (key === "screenshot") {
      const raw = takeVal();
      const n = Number(raw);
      if (!String(raw).trim() || !Number.isFinite(n) || n <= 0) throw new Error(`--screenshot must be seconds > 0 (got "${raw}")`);
      out.screenshotSec = n;
    } else if (key === "json" && !hasInlineVal) {
      out.json = true;
    } else if (key === "timeout") {
      const raw = takeVal();
      const n = Number(raw);
      if (!String(raw).trim() || !Number.isFinite(n) || n <= 0) {
        throw new Error(`--timeout must be seconds > 0 (got "${raw}")`);
      }
      out.timeoutSec = n;
    } else if (key === "wait") {
      const raw = takeVal();
      const n = Number(raw);
      if (!String(raw).trim() || !Number.isFinite(n) || n < 0) {
        throw new Error(`--wait must be seconds >= 0 (got "${raw}")`);
      }
      out.waitSec = n;
    } else if (key === "max-bytes") {
      const raw = takeVal();
      const n = Number(raw);
      if (!String(raw).trim() || !Number.isInteger(n) || n < 256) {
        throw new Error(`--max-bytes must be an integer >= 256 (got "${raw}")`);
      }
      out.maxBytes = n;
    } else {
      throw new Error(`unknown option "--${key}" for vs remote (put the command after --). ${REMOTE_USAGE}`);
    }
  };

  let optionError;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      seenDashDash = true;
      i++;
      break;
    }
    if (a === "-h" || a === "--help") {
      if (optionError) break;
      return { help: true };
    }
    if (!a.startsWith("-")) {
      if (!out.host) {
        out.host = a;
        continue;
      }
      // First positional after <host> starts the command if "--" was omitted.
      break;
    }
    try {
      parseOption(a);
    } catch (error) {
      // Keep the first diagnostic, but finish identifying GUI flags in the option list.
      optionError ??= error;
      if (argv[i] === "--") break;
    }
  }

  const invalidRequest = (error) => {
    if (out.gui) error.remoteGuiMode = out.guiDryRun ? "gui-dry" : "gui";
    return error;
  };
  if (optionError) throw invalidRequest(optionError);

  if (psFlag && shFlag) {
    throw invalidRequest(new Error("cannot combine --ps and --sh"));
  }
  if (!out.host) {
    throw invalidRequest(new Error(`missing <host>. ${REMOTE_USAGE}`));
  }
  const rest = argv.slice(i);
  if (out.buildClone && (out.scratch || out.gui)) throw invalidRequest(new Error(`--build-clone cannot be combined with --scratch or --gui. ${REMOTE_USAGE}`));
  if (out.scratchUnit && !out.scratch) throw invalidRequest(new Error(`--unit and --project need --scratch. ${REMOTE_USAGE}`));
  if (out.scratchProject && !out.scratch && !out.buildClone) throw invalidRequest(new Error(`--unit and --project need --scratch. ${REMOTE_USAGE}`));
  if (out.buildClone && !out.status && !out.buildRef) throw invalidRequest(new Error(`--build-clone needs --ref <sha|branch>. ${REMOTE_USAGE}`));
  if (out.buildRef && !out.buildClone) throw invalidRequest(new Error(`--ref needs --build-clone. ${REMOTE_USAGE}`));
  if (out.gui) {
    if (out.status) throw invalidRequest(new Error(`--gui cannot be combined with --status. ${REMOTE_USAGE}`));
    if (out.modeExplicit || out.scratch) throw invalidRequest(new Error(`--gui runs a program in the owner's session; --ps, --sh and --scratch do not apply. ${REMOTE_USAGE}`));
    if (rest.length === 0) throw invalidRequest(new Error(`missing <program> after --. ${REMOTE_USAGE}`));
    out.argv = rest;
    out.cmd = rest.join(" ");
    return out;
  }
  if (out.approveWaitSec !== undefined || out.screenshotSec) throw new Error(`--approve-wait and --screenshot need --gui. ${REMOTE_USAGE}`);
  if (out.status) {
    if (rest.length > 0 || seenDashDash) {
      throw new Error(`--status does not take a command. ${REMOTE_USAGE}`);
    }
    return out;
  }
  if (rest.length === 0) {
    throw new Error(`missing <cmd> after --. ${REMOTE_USAGE}`);
  }
  out.cmd = rest.join(" ");
  return out;
}

/** Encodes a PowerShell script as UTF-16LE base64 for `powershell -EncodedCommand`. */
export function encodePowerShell(script) {
  return Buffer.from(String(script ?? ""), "utf16le").toString("base64");
}

/** Sanitizes an agent id into a safe single directory name under %USERPROFILE%\vs-scratch\. */
export function sanitizeScratchAgent(agentId) {
  const cleaned = String(agentId ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64);
  if (!cleaned) return "owner";
  return cleaned;
}

/**
 * idea-2040: a project or unit name as one safe directory name (`feature/x` -> `feature-x`), or throws. Refuses anything with
 * a `..` (an escape attempt, never slugged into something else), empty, or not starting with a letter/digit after cleaning.
 */
export function scratchNameOf(value, kind = "unit") {
  const raw = String(value ?? "").trim();
  if (!raw || raw.includes("..")) throw new Error(`refused scratch ${kind} "${raw}": empty or contains ".."`);
  const s = raw
    .replace(/[\\/]+$/, "")
    .replace(/\.git$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (!SCRATCH_NAME_RE.test(s)) throw new Error(`refused scratch ${kind} "${raw}": not a safe directory name`);
  return s;
}

/** The PowerShell lines that make, mark and enter the scratch dir: agent-keyed (legacy) or unit-keyed (`scratchKey`). */
function psScratchLines(agentId, scratchKey) {
  if (!scratchKey) {
    return [`$__vsScratchDir = Join-Path (Join-Path $env:USERPROFILE 'vs-scratch') '${sanitizeScratchAgent(agentId)}'`, "New-Item -ItemType Directory -Force -Path $__vsScratchDir | Out-Null"];
  }
  const p = scratchNameOf(scratchKey.project, "project");
  const u = scratchNameOf(scratchKey.unit, "unit");
  return [
    `$__vsScratchProj = Join-Path (Join-Path $env:USERPROFILE 'vs-scratch') '${p}'`,
    "New-Item -ItemType Directory -Force -Path $__vsScratchProj | Out-Null",
    `$__vsScratchMark = Join-Path $__vsScratchProj '${SCRATCH_MANAGED_MARKER}'`,
    "if (-not (Test-Path -LiteralPath $__vsScratchMark)) { Set-Content -LiteralPath $__vsScratchMark -Value 'idea-2040' -Encoding Ascii }",
    `$__vsScratchDir = Join-Path $__vsScratchProj '${u}'`,
    "New-Item -ItemType Directory -Force -Path $__vsScratchDir | Out-Null",
  ];
}

/** idea-2040 C: a sha or branch name safe to put in a remote command line, or throws. */
export function buildRefOf(value) {
  const ref = String(value ?? "").trim().replace(/^origin\//, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref) || ref.includes("..")) throw new Error(`refused --ref "${ref}": not a sha or branch name`);
  return ref;
}

/**
 * What to check out: a branch as the just-fetched remote one (the clone's local branches go stale). A hex ref may be a sha
 * or a branch named like one, so it also gets `commit`: the fallback for when the fetch left no such remote branch.
 */
function buildCheckoutTarget(ref) {
  const safe = buildRefOf(ref);
  return { branch: `refs/remotes/origin/${safe}`, commit: /^[0-9a-f]{7,40}$/i.test(safe) ? safe : null };
}

/**
 * idea-2040 C: the one clone per project on a remote host, with its cargo target next to it
 * (%USERPROFILE%\\vs-cache\\<project>\\{clone,cargo-target}). The target is only shared together with the clone (cargo's
 * mtime freshness is unsafe across two checkouts). Nothing here locks the clone itself: runRemote refuses --build-clone
 * unless the host's slot pool is 1, so the slot held for the whole call is what keeps two units out of it, and the wrapper
 * fetches and checks out `--ref` in that same call, before the command. The pnpm store stays the host's single default one.
 */
function psBuildCloneLines(project) {
  const p = scratchNameOf(project, "project");
  return [
    `$__vsCache = Join-Path (Join-Path $env:USERPROFILE 'vs-cache') '${p}'`,
    "$env:VS_BUILD_CLONE = Join-Path $__vsCache 'clone'",
    "$env:CARGO_TARGET_DIR = Join-Path $__vsCache 'cargo-target'",
  ];
}

/** The checkout of `--ref`, run before the user command; any failure exits without running it. */
function psBuildCheckoutLines(ref) {
  const git = (args) => [`$global:LASTEXITCODE = 1`, `git ${args}`, "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }"];
  const { branch, commit } = buildCheckoutTarget(ref);
  const pick = commit
    ? ["$global:LASTEXITCODE = 1", `git rev-parse --verify --quiet '${branch}' | Out-Null`, `$__vsRef = if ($LASTEXITCODE -eq 0) { '${branch}' } else { '${commit}' }`]
    : [];
  return [
    "if (-not (Test-Path -LiteralPath (Join-Path $env:VS_BUILD_CLONE '.git'))) { [Console]::Error.WriteLine(\"vs remote: no git clone at $env:VS_BUILD_CLONE; clone it there once with a plain vs remote call\"); exit 2 }",
    "Set-Location -LiteralPath $env:VS_BUILD_CLONE",
    ...git("fetch --quiet --prune origin"),
    ...pick,
    ...git(`checkout --quiet --force --detach ${commit ? "$__vsRef" : `'${branch}'`}`),
  ];
}

/** Generates a unique per-invocation start marker emitted by the remote wrapper before running user code. */
export function makeStartMarker() {
  return `__VS_REMOTE_START_${randomBytes(8).toString("hex")}__`;
}

function sanitizeMarker(marker) {
  return String(marker ?? "").replace(/[^A-Za-z0-9._-]/g, "");
}

/** Returns true if `stderr` contains the standalone start marker line (proving the remote wrapper started). */
export function hasStartMarker(stderr, marker) {
  const safe = sanitizeMarker(marker);
  if (!safe) return false;
  const escaped = safe.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^[ \\t]*${escaped}[ \\t]*\\r?$`, "m").test(String(stderr ?? ""));
}

/** Strips the standalone start marker line from `stderr` before displaying it to the caller. */
export function stripStartMarker(stderr, marker) {
  const s = String(stderr ?? "");
  const safe = sanitizeMarker(marker);
  if (!safe || !s) return s;
  const escaped = safe.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return s.replace(new RegExp(`^[ \\t]*${escaped}[ \\t]*(?:\\r?\\n|$)`, "gm"), "");
}

/**
 * Wraps a PowerShell command so it records $PID in %TEMP%\<pidFileName> and cleans it up on exit.
 * When `startMarker` is set, writes it to stderr before running user code so retry classification can
 * distinguish an outer SSH connect failure from a started command exiting 255.
 * When `scratch` is true, creates, touches, and cds into %USERPROFILE%\vs-scratch\<agentId>\, or with `scratchKey`
 * ({ project, unit }, idea-2040) into %USERPROFILE%\vs-scratch\<project>\<unit>\ (the project dir gets the managed marker).
 * Weekly pruning runs in a separate best-effort SSH invocation (`buildScratchPrunePsCommand`) so
 * the per-call wrapper stays compact.
 * `exit N` inside `try` still executes `finally` and propagates exit code N.
 */
export function buildPsWrapper(cmd, { pidFileName, scratch = false, agentId = null, startMarker = null, scratchKey = null, buildProject = null, buildRef = null } = {}) {
  const safePidFile = String(pidFileName || `vs-remote-${randomBytes(8).toString("hex")}.pid`).replace(/[^A-Za-z0-9._-]/g, "");
  const safeMarker = sanitizeMarker(startMarker);
  const lines = [
    "$ProgressPreference = 'SilentlyContinue'",
    ...(safeMarker ? [`[Console]::Error.WriteLine('${safeMarker}')`] : []),
    `$__vsPidFile = Join-Path $env:TEMP '${safePidFile}'`,
    "Set-Content -LiteralPath $__vsPidFile -Value $PID -Encoding Ascii -NoNewline",
  ];
  if (scratch) {
    lines.push(
      ...psScratchLines(agentId, scratchKey),
      "try { (Get-Item -LiteralPath $__vsScratchDir).LastWriteTimeUtc = (Get-Date).ToUniversalTime() } catch {}",
      "Set-Location -LiteralPath $__vsScratchDir",
    );
  }
  if (buildProject) lines.push(...psBuildCloneLines(buildProject));
  lines.push(
    "try {",
    ...(buildProject ? psBuildCheckoutLines(buildRef) : []),
    String(cmd ?? ""),
    "} finally {",
    "  Remove-Item -LiteralPath $__vsPidFile -Force -ErrorAction SilentlyContinue",
    "}",
  );
  return lines.join("\n");
}

/**
 * Builds the standalone PowerShell script for weekly scratch pruning.
 * Checks remote `.last-prune`, skips the active agent's dir and any dir with a file/subdir
 * modified within 7 days (bounded BFS walk, never following reparse points), unlinks nested
 * reparse points only after confirming staleness, then removes stale dirs via `cmd.exe /c rd /s /q`.
 */
export function buildScratchPrunePsScript({ pidFileName, agentId = null } = {}) {
  const safePidFile = String(pidFileName || `vs-remote-prune-${randomBytes(8).toString("hex")}.pid`).replace(/[^A-Za-z0-9._-]/g, "");
  const safeAgent = sanitizeScratchAgent(agentId);
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    `$__vsPidFile = Join-Path $env:TEMP '${safePidFile}'`,
    "Set-Content -LiteralPath $__vsPidFile -Value $PID -Encoding Ascii -NoNewline",
    "try {",
    "  $__vsScratchRoot = [System.IO.Path]::GetFullPath((Join-Path $env:USERPROFILE 'vs-scratch')).TrimEnd('\\')",
    "  if (-not (Test-Path -LiteralPath $__vsScratchRoot)) { exit 0 }",
    `  $__vsScratchDir = Join-Path $__vsScratchRoot '${safeAgent}'`,
    "  $__vsStamp = Join-Path $__vsScratchRoot '.last-prune'",
    "  $__vsCutoff = (Get-Date).ToUniversalTime().AddDays(-7)",
    "  $__vsDue = (-not (Test-Path -LiteralPath $__vsStamp)) -or ((Get-Item -LiteralPath $__vsStamp).LastWriteTimeUtc -lt $__vsCutoff)",
    "  if ($__vsDue) {",
    "    Set-Content -LiteralPath $__vsStamp -Value ((Get-Date).ToUniversalTime().ToString('o')) -Encoding Ascii -NoNewline",
    "    $__vsPrefix = $__vsScratchRoot + '\\'",
    "    foreach ($__vsD in (Get-ChildItem -LiteralPath $__vsScratchRoot -Directory -ErrorAction SilentlyContinue)) {",
    "      if ($__vsD.FullName -eq $__vsScratchDir -or $__vsD.LastWriteTimeUtc -ge $__vsCutoff) { continue }",
    "      $__vsFull = [System.IO.Path]::GetFullPath($__vsD.FullName)",
    "      if (-not $__vsFull.StartsWith($__vsPrefix, [System.StringComparison]::OrdinalIgnoreCase)) { continue }",
    // idea-2040: a unit-keyed project dir is swept only by the merged-unit sweep, never by age.
    `      if (Test-Path -LiteralPath (Join-Path $__vsFull '${SCRATCH_MANAGED_MARKER}')) { continue }`,
    "      if (($__vsD.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {",
    "        [System.IO.Directory]::Delete($__vsFull, $false)",
    "        continue",
    "      }",
    "      try {",
    "        $__vsRecent = $false",
    "        $__vsSeen = 0",
    "        $__vsLinks = New-Object System.Collections.Generic.List[string]",
    "        $__vsQ = New-Object System.Collections.Generic.Queue[string]",
    "        $__vsQ.Enqueue($__vsFull)",
    "        while ($__vsQ.Count -gt 0 -and -not $__vsRecent) {",
    "          $__vsCur = $__vsQ.Dequeue()",
    "          foreach ($__vsF in ([System.IO.Directory]::GetFiles($__vsCur))) {",
    `            $__vsSeen++; if ($__vsSeen -gt ${SCRATCH_PRUNE_MAX_ENTRIES} -or [System.IO.File]::GetLastWriteTimeUtc($__vsF) -ge $__vsCutoff) { $__vsRecent = $true; break }`,
    "          }",
    "          if ($__vsRecent) { break }",
    "          foreach ($__vsSub in ([System.IO.Directory]::GetDirectories($__vsCur))) {",
    `            $__vsSeen++; if ($__vsSeen -gt ${SCRATCH_PRUNE_MAX_ENTRIES} -or [System.IO.Directory]::GetLastWriteTimeUtc($__vsSub) -ge $__vsCutoff) { $__vsRecent = $true; break }`,
    "            if (([System.IO.File]::GetAttributes($__vsSub) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { $__vsLinks.Add($__vsSub) }",
    "            else { $__vsQ.Enqueue($__vsSub) }",
    "          }",
    "        }",
    "        if ($__vsRecent) { continue }",
    "        foreach ($__vsL in $__vsLinks) { [System.IO.Directory]::Delete($__vsL, $false) }",
    "        & cmd.exe /c rd /s /q \"$__vsFull\" 2>$null | Out-Null",
    "      } catch {}",
    "    }",
    "  }",
    "} catch {} finally {",
    "  Remove-Item -LiteralPath $__vsPidFile -Force -ErrorAction SilentlyContinue",
    "}",
  ].join("\n");
}

/** Encodes the standalone weekly scratch-prune script as a `powershell -EncodedCommand` invocation. */
export function buildScratchPrunePsCommand(opts = {}) {
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(buildScratchPrunePsScript(opts))}`;
}

/** Local forge-side stamp path for gating weekly scratch prune per remote host. */
export function scratchPruneStampPath(hostName, { env = process.env, pruneStateDir, lockDir } = {}) {
  const slug = String(hostName ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-") || "default";
  const baseDir =
    pruneStateDir ??
    lockDir ??
    path.join(env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad"), "state");
  return path.join(baseDir, `remote-prune-${slug}.stamp`);
}

/** Returns true if the local per-host scratch prune stamp is missing, unreadable, or >= intervalMs old. */
export function isScratchPruneDue(stampPath, nowMs = Date.now(), intervalMs = SCRATCH_PRUNE_INTERVAL_MS) {
  try {
    if (!existsSync(stampPath)) return true;
    const raw = readFileSync(stampPath, "utf8").trim();
    const ts = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
    if (!Number.isFinite(ts)) return true;
    return nowMs - ts >= intervalMs;
  } catch {
    return true;
  }
}

function recordScratchPruneStamp(stampPath, nowMs = Date.now()) {
  try {
    mkdirSync(path.dirname(stampPath), { recursive: true });
    writeFileSync(stampPath, new Date(nowMs).toISOString() + "\n", "utf8");
  } catch {
    // Best-effort local stamp write.
  }
}

/** The cmd.exe form of the checkout. `if errorlevel` is read when it runs; `%errorlevel%` would be expanded too early. */
function shBuildCheckout(ref) {
  const { branch, commit } = buildCheckoutTarget(ref);
  const checkout = (target) => `git checkout --quiet --force --detach ${target}`;
  if (!commit) return checkout(branch);
  return `(git rev-parse --verify --quiet ${branch} >nul & if errorlevel 1 (${checkout(commit)}) else (${checkout(branch)}))`;
}

/** Builds the raw shell command for --sh mode (adding start marker and optional mkdir/cd when --scratch is set). */
export function buildShCommand(cmd, { scratch = false, agentId = null, startMarker = null, scratchKey = null, buildProject = null, buildRef = null } = {}) {
  const raw = String(cmd ?? "");
  const safeMarker = sanitizeMarker(startMarker);
  let body = raw;
  if (buildProject) {
    const cache = `%USERPROFILE%\\vs-cache\\${scratchNameOf(buildProject, "project")}`;
    const clone = `${cache}\\clone`;
    // The .git check comes before any git command: without it git would find a parent folder's repo and force-checkout that.
    const needsClone = `(if not exist "${clone}\\.git" (echo vs remote: no git clone at "${clone}"; clone it there once with a plain vs remote call 1>&2 & exit 2))`;
    body = `${needsClone} & set "VS_BUILD_CLONE=${clone}" & set "CARGO_TARGET_DIR=${cache}\\cargo-target" & cd /d "${clone}" && git fetch --quiet --prune origin && ${shBuildCheckout(buildRef)} || exit 1 & ${raw}`;
  } else if (scratch && scratchKey) {
    const proj = `%USERPROFILE%\\vs-scratch\\${scratchNameOf(scratchKey.project, "project")}`;
    const dir = `${proj}\\${scratchNameOf(scratchKey.unit, "unit")}`;
    const mark = `${proj}\\${SCRATCH_MANAGED_MARKER}`;
    body = `(if not exist "${dir}" mkdir "${dir}") & (if not exist "${mark}" (echo idea-2040)>"${mark}") & cd /d "${dir}" && ${raw}`;
  } else if (scratch) {
    const safeAgent = sanitizeScratchAgent(agentId);
    const dir = `%USERPROFILE%\\vs-scratch\\${safeAgent}`;
    body = `(if not exist "${dir}" mkdir "${dir}") & cd /d "${dir}" && ${raw}`;
  }
  if (!safeMarker) return body;
  return `(echo ${safeMarker})>&2 & ${body}`;
}

/**
 * Classifies whether a failed SSH call failed during connect BEFORE the remote command started.
 * Requires exit 255, not timed out, startMarker (if provided) absent from stderr, empty stdout,
 * no PowerShell CLIXML, every non-empty stderr line to be an anchored OpenSSH client line, and
 * at least one anchored connect-failure line.
 */
export function isRetryableSshConnectError({ exitCode, stdout = "", stderr = "", timedOut = false, startMarker = null } = {}) {
  if (timedOut || exitCode !== 255) return false;
  if (startMarker && hasStartMarker(stderr, startMarker)) return false;
  if (String(stdout).length > 0) return false;
  const errText = String(stderr);
  if (CLIXML_DETECT_RE.test(errText)) return false;
  const lines = errText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  let hasConnectError = false;
  for (const line of lines) {
    if (!SSH_CLIENT_LINE_RES.some((re) => re.test(line))) return false;
    if (SSH_CONNECT_ERROR_LINE_RES.some((re) => re.test(line))) hasConnectError = true;
  }
  return hasConnectError;
}

/** Builds a PowerShell -EncodedCommand one-liner that retries reading %TEMP%\<pidFileName> (~2s) and kills its process tree. */
export function buildKillPidPsCommand(pidFileName) {
  const safePidFile = String(pidFileName).replace(/[^A-Za-z0-9._-]/g, "");
  const script = [
    `$f = Join-Path $env:TEMP '${safePidFile}'`,
    "for ($i = 0; $i -lt 20; $i++) {",
    "  if (Test-Path -LiteralPath $f) {",
    "    $p = (Get-Content -LiteralPath $f -Raw -ErrorAction SilentlyContinue)",
    "    if ($p -and $p.Trim() -match '^\\d+$') {",
    "      & taskkill.exe /T /F /PID $p.Trim() 2>$null | Out-Null",
    "      Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue",
    "      break",
    "    }",
    "  }",
    "  Start-Sleep -Milliseconds 100",
    "}",
  ].join("\n");
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(script)}`;
}

function decodeClixmlText(raw) {
  return String(raw ?? "")
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractClixmlMessages(objsBlock) {
  const parts = [];
  const re = /<S\s+S="(?:Error|Warning)">([\s\S]*?)<\/S>/gi;
  let m;
  while ((m = re.exec(objsBlock)) !== null) {
    const decoded = decodeClixmlText(m[1]);
    if (decoded) parts.push(decoded);
  }
  return parts.join("");
}

/**
 * Strips Windows PowerShell CLIXML boilerplate/progress noise and OpenSSH post-quantum
 * key exchange warnings from stderr, while preserving decoded Error/Warning lines.
 */
export function stripStderrNoise(text) {
  let s = String(text ?? "");
  if (!s) return "";
  // Strip #< CLIXML followed by <Objs ...>...</Objs>, keeping any decoded Error/Warning strings
  s = s.replace(/#<\s*CLIXML\r?\n?(<Objs\b[\s\S]*?<\/Objs>)\r?\n?/gi, (_m, block) => extractClixmlMessages(block));
  // Strip any standalone PowerShell CLIXML <Objs ...>...</Objs> or bare #< CLIXML marker
  s = s.replace(/(<Objs\b[^>]*schemas\.microsoft\.com\/powershell[^>]*>[\s\S]*?<\/Objs>)\r?\n?/gi, (_m, block) =>
    extractClixmlMessages(block),
  );
  s = s.replace(/^#<\s*CLIXML\r?\n?/gm, "");
  // Strip OpenSSH post-quantum warning banner lines
  s = s.replace(/^\*\* WARNING: connection is not using a post-quantum[^\r\n]*(?:\r?\n|$)/gm, "");
  s = s.replace(/^\*\* This session may be vulnerable to "store now, decrypt later"[^\r\n]*(?:\r?\n|$)/gm, "");
  s = s.replace(/^\*\* The server may need to be upgraded\.[^\r\n]*(?:\r?\n|$)/gm, "");
  return s;
}

const TOKEN_PATTERNS = [
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g,
  /\b(Bearer\s+)([^\s"';|&]+)/gi,
  /\b(Basic\s+)[A-Za-z0-9+/=]{12,}/gi,
  /(^|[\s"'(=,;])(--[\w-]*(?:token|key|secret|password))(\s*=\s*|\s+)("[^"]*"|'[^']*'|[^\s"';|&]+)/gi,
  /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY)\s*=\s*)("[^"]*"|'[^']*'|[^\s"';|&]+)/gi,
];

/** Redacts command lines (reuses redactCmdSecrets + token patterns) for logs/status. */
export function maskSecrets(text) {
  let s = redactCmdSecrets(String(text ?? ""));
  if (!s) return "";
  s = s.replace(TOKEN_PATTERNS[0], "[REDACTED]");
  s = s.replace(TOKEN_PATTERNS[2], "$1[REDACTED]");
  s = s.replace(TOKEN_PATTERNS[4], "$1[REDACTED]");
  return s;
}

/** Redacts secret/token patterns from stdout/stderr without clobbering benign KEY=VAL output lines. */
export function maskOutputSecrets(text) {
  let s = String(text ?? "");
  if (!s) return "";
  s = s.replace(TOKEN_PATTERNS[0], "[REDACTED]");
  s = s.replace(TOKEN_PATTERNS[1], "$1[REDACTED]");
  s = s.replace(TOKEN_PATTERNS[2], "$1[REDACTED]");
  s = s.replace(TOKEN_PATTERNS[3], "$1$2$3[REDACTED]");
  s = s.replace(TOKEN_PATTERNS[4], "$1[REDACTED]");
  return s;
}

/**
 * Caps text to `maxBytes` UTF-8 bytes, keeping the tail. If truncated, prepends a short note.
 */
export function capTail(text, maxBytes = DEFAULT_MAX_BYTES, label = "output") {
  const s = String(text ?? "");
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return { text: s, truncated: false, totalBytes: buf.length };
  // Slice last `maxBytes` bytes; drop any leading UTF-8 continuation bytes (0x80..0xBF) so we never split a char.
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  const tail = buf.subarray(start).toString("utf8");
  const note = `[vs remote: ${label} truncated; showing last ${buf.length - start} of ${buf.length} bytes]\n`;
  return { text: note + tail, truncated: true, totalBytes: buf.length };
}

/** Single-line masked command preview (max 80 chars). */
export function maskedCmdHead(cmd, maxChars = 80) {
  const single = maskSecrets(String(cmd ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim());
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

/** Formats the one-line metric summary for `vs log metric`. */
export function formatMetricLine({ host, agentId, mode, exitCode, secs, cmd }) {
  const who = agentId || "owner";
  const secStr = Number.isFinite(secs) ? secs.toFixed(2) : "0.00";
  const head = maskedCmdHead(cmd, 80).replace(/"/g, "'");
  return `remote: host=${host} agent=${who} mode=${mode} exit=${exitCode} secs=${secStr} cmd="${head}"`;
}

function agentIdOf(env = process.env) {
  return String(env.VS_AGENT_ID || env.PASEO_AGENT_ID || "").trim() || null;
}

/** Derives the slot-pool name for a remote host (`remote-<host>`). */
export function remotePoolName(hostName) {
  const slug = String(hostName ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return slotPool.validatePool(`remote-${slug}`.slice(0, 32));
}

export function formatAgeMs(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return `${min}m${String(remSec).padStart(2, "0")}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h${String(remMin).padStart(2, "0")}m`;
}

export function formatHolderLine(h, nowMs = Date.now()) {
  const who = h.agentId ? `agent ${h.agentId} (pid ${h.pid})` : `pid ${h.pid}`;
  const age = h.startedAt ? formatAgeMs(nowMs - h.startedAt) : "?";
  const cmdPart = h.cmd ? ` cmd="${h.cmd}"` : "";
  return `${who}, age ${age}${cmdPart}`;
}

/** Inspects `remote-<host>` slot pool status without modifying locks. */
export function getRemoteStatus(hostCfg, { env = process.env, lockDir, now = () => Date.now() } = {}) {
  const pool = remotePoolName(hostCfg.name);
  const max = slotPool.poolMax(pool, { flag: hostCfg.maxConfigured ? hostCfg.max : undefined, env });
  const dir = lockDir ?? testLockDir(env);
  const st = slotPool.poolStatus(pool, { dir, legacyDir: lockDir ? null : legacyTestLockDir(env), max });
  const nowMs = now();
  const holders = st.holders
    .filter((h) => h.fresh)
    .map((h) => ({
      index: h.index,
      pid: h.pid,
      agentId: h.agentId,
      cmd: h.cmd,
      startedAt: h.startedAt,
      ageMs: h.startedAt ? Math.max(0, nowMs - h.startedAt) : null,
    }));
  return {
    host: hostCfg.name,
    pool,
    max,
    state: holders.length > 0 ? "busy" : "idle",
    busy: holders.length,
    holders,
    waiting: st.waiting,
  };
}

/** Fires a one-shot SSH helper to kill the remote PS PID tree recorded in %TEMP%\<pidFileName>. */
function killRemotePidTree({ sshHost, pidFileName, spawnFn = nodeSpawn, env = process.env, maxWaitMs = 5000 }) {
  return new Promise((resolve) => {
    const killCmd = buildKillPidPsCommand(pidFileName);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    try {
      const killer = spawnFn("ssh", [...SSH_BASE_ARGS, "--", sshHost, killCmd], {
        stdio: "ignore",
        env: cleanSshEnv(env),
      });
      const fallback = setTimeout(finish, maxWaitMs);
      fallback.unref?.();
      killer.once("close", () => {
        clearTimeout(fallback);
        finish();
      });
      killer.once("exit", () => {
        clearTimeout(fallback);
        finish();
      });
      killer.once("error", () => {
        clearTimeout(fallback);
        finish();
      });
    } catch {
      finish();
    }
  });
}

/** Spawns a single SSH command, collects stdout/stderr, and handles timeout + remote PID tree kill. */
export function runSshOnce({
  sshHost,
  remoteCmd,
  timeoutMs,
  pidFileName,
  mode,
  spawnFn = nodeSpawn,
  env = process.env,
  onChild,
}) {
  return new Promise((resolve) => {
    const sshArgs = [...SSH_BASE_ARGS, "--", sshHost, remoteCmd];
    const child = spawnFn("ssh", sshArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      env: cleanSshEnv(env),
    });
    onChild?.(child);

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      onChild?.(null);
      resolve(result);
    };

    child.stdout?.on("data", (chunk) => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr?.on("data", (chunk) => stderrChunks.push(Buffer.from(chunk)));

    let killTimer = null;
    let hardKillTimer = null;
    if (timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true;
        let localCleaned = false;
        const cleanupLocal = () => {
          if (localCleaned) return;
          localCleaned = true;
          try { child.kill("SIGTERM"); } catch {}
          hardKillTimer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch {}
          }, 2000);
          hardKillTimer.unref?.();
        };

        if (mode === "ps" && pidFileName) {
          killRemotePidTree({ sshHost, pidFileName, spawnFn, env, maxWaitMs: 5000 }).then(cleanupLocal);
        } else {
          cleanupLocal();
        }
      }, timeoutMs);
    }

    child.once("error", (err) => {
      if (killTimer) clearTimeout(killTimer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      finish({
        exitCode: 255,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8") + (err?.message ? `${err.message}\n` : ""),
        timedOut,
      });
    });

    child.once("close", (code, signal) => {
      if (killTimer) clearTimeout(killTimer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      const exitCode = timedOut
        ? EXIT_TIMEOUT
        : (code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
      finish({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      });
    });
  });
}

/**
 * Executes a `vs remote` invocation.
 * Returns the process exit code.
 */
export async function runRemote(
  opts,
  {
    spawnFn = nodeSpawn,
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    configPath,
    lockDir,
    pruneStateDir,
    pruneIntervalMs = SCRATCH_PRUNE_INTERVAL_MS,
    pruneTimeoutMs = SCRATCH_PRUNE_TIMEOUT_MS,
    pollMs,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    logMetric,
    now = () => Date.now(),
    guiDeps = {},
  } = {},
) {
  if (opts.help) {
    stdout.write(REMOTE_USAGE + "\n");
    return 0;
  }
  if (opts.gui) {
    // idea-1395 B4: owner-approved GUI launch (cli/remote-gui.mjs). Loaded lazily: it imports this module.
    const { runRemoteGui } = await import("./remote-gui.mjs");
    return runRemoteGui(opts, { spawnFn, env, stdout, stderr, configPath, lockDir, pollMs, logMetric, now, ...guiDeps });
  }

  const hostCfg = resolveHost(opts.host, { env, configPath });

  if (opts.status) {
    const st = getRemoteStatus(hostCfg, { env, lockDir, now });
    if (opts.json) {
      stdout.write(JSON.stringify(st, null, 2) + "\n");
      return 0;
    }
    if (st.holders.length === 0) {
      stdout.write(`${hostCfg.name}: idle (0/${st.max})\n`);
      return 0;
    }
    const nowMs = now();
    stdout.write(`${hostCfg.name}: busy (${st.busy}/${st.max}${st.waiting.length ? `, ${st.waiting.length} waiting` : ""})\n`);
    for (const h of st.holders) {
      stdout.write(`  slot ${h.index}: ${formatHolderLine(h, nowMs)}\n`);
    }
    return 0;
  }

  const agentId = agentIdOf(env);
  const mode = opts.mode || "ps";
  const maxBytes = opts.maxBytes ?? (Number(env.VS_REMOTE_MAX_BYTES) || DEFAULT_MAX_BYTES);
  const cmdHead = maskedCmdHead(opts.cmd, 80);

  const buildProject = opts.buildClone ? (opts.scratchProject ?? projectOfCwd(process.cwd())) : null;
  if (opts.buildClone && !buildProject) {
    stderr.write("vs remote: --build-clone needs --project <p> outside a git repo\n");
    return 2;
  }

  // idea-2040 C: the clone is shared by every unit, and only the one-slot host lock keeps two calls out of it.
  if (opts.buildClone) {
    const pool = remotePoolName(hostCfg.name);
    const slots = slotPool.poolMax(pool, { flag: hostCfg.maxConfigured ? hostCfg.max : undefined, env });
    if (slots > 1) {
      stderr.write(
        `vs remote: --build-clone refused: ${hostCfg.name} has ${slots} slots, so two units could check out and build in the one clone at once. ` +
          `Set its max to 1 (host config or VS_SLOT_MAX_${pool.toUpperCase().replace(/-/g, "_")}) or use --scratch.\n`,
      );
      return 2;
    }
  }

  // Build remote command early and enforce Windows cmd.exe length limit (with margin for sshd's `cmd.exe /c `).
  const pidFileName = mode === "ps" ? `vs-remote-${randomBytes(8).toString("hex")}.pid` : null;
  const startMarker = makeStartMarker();
  const remoteCmd =
    mode === "ps"
      ? `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(buildPsWrapper(opts.cmd, { pidFileName, scratch: Boolean(opts.scratch), agentId, startMarker, scratchKey: opts.scratchKey ?? null, buildProject, buildRef: opts.buildRef }))}`
      : buildShCommand(opts.cmd, { scratch: Boolean(opts.scratch), agentId, startMarker, scratchKey: opts.scratchKey ?? null, buildProject, buildRef: opts.buildRef });

  if (remoteCmd.length > MAX_WIN_CMD_LEN) {
    const kind = mode === "ps" ? "encoded PowerShell command" : "remote command";
    stderr.write(
      `vs remote: ${kind} is ${remoteCmd.length} chars (exceeds Windows ${MAX_WIN_CMD_LEN}-char limit); shorten the command or run a script file\n`,
    );
    return 1;
  }

  // Block 2: per-host lock via cli/slot-pool.mjs (`remote-<host>`).
  const pool = remotePoolName(hostCfg.name);
  const max = slotPool.poolMax(pool, { flag: hostCfg.maxConfigured ? hostCfg.max : undefined, env });
  const paths = slotPool.poolPaths(pool, ensureTestLockDir(lockDir ?? testLockDir(env)), { legacyDir: lockDir ? null : legacyTestLockDir(env) });
  const waitSec = Math.max(0, Number(opts.waitSec) || 0);

  let slot = null;
  let activeChild = null;
  let activePidFile = null;
  let aborted = false;
  let leaveQueue = () => {};
  const onExit = () => {
    if (!slot) leaveQueue();
    else slotPool.releasePoolSlot(slot);
  };
  const sigs = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  const sigHandlers = sigs.map((sig) => [
    sig,
    () => {
      if (aborted) return;
      aborted = true;
      const exitCode = sig === "SIGINT" ? 130 : 143;
      const finishSig = () => {
        if (activeChild) {
          try { activeChild.kill("SIGTERM"); } catch {}
        }
        if (slot) slotPool.releasePoolSlot(slot);
        else leaveQueue();
        process.exit(exitCode);
      };
      if (slot && activePidFile) {
        killRemotePidTree({ sshHost: hostCfg.sshHost, pidFileName: activePidFile, spawnFn, env, maxWaitMs: 3000 }).then(finishSig);
      } else {
        finishSig();
      }
    },
  ]);
  for (const [s, h] of sigHandlers) process.on(s, h);
  process.on("exit", onExit);

  try {
    if (waitSec > 0) {
      slot = await slotPool.waitForPoolSlot(paths, {
        max,
        agentId,
        cmd: cmdHead,
        timeoutMs: Math.round(waitSec * 1000),
        ...(pollMs ? { pollMs } : {}),
        onJoin: (t) => { leaveQueue = t.leave; },
        onWait: ({ ahead, busy, max: m, holders }) => {
          const who = holders.map((h) => formatHolderLine(h, now())).join("; ");
          stderr.write(`vs remote: waiting for ${hostCfg.name} (${ahead} ahead; ${busy}/${m} busy${who ? `: ${who}` : ""})\n`);
        },
      });
    } else {
      slot = slotPool.tryAcquirePoolSlot(paths, {
        max,
        agentId,
        cmd: cmdHead,
        staleMs: slotPool.HOLD_STALE_MS,
      });
    }

    if (!slot) {
      const holders = slotPool.poolHolders(paths, { now: now() }).filter((h) => h.fresh);
      const detail = holders.length ? holders.map((h) => formatHolderLine(h, now())).join("; ") : "unknown holder";
      stderr.write(
        waitSec > 0
          ? `vs remote: ${hostCfg.name} still busy after ${waitSec}s (${detail}; exit ${EXIT_BUSY})\n`
          : `vs remote: ${hostCfg.name} is busy (${detail}; use --wait <s> to queue; exit ${EXIT_BUSY})\n`,
      );
      return EXIT_BUSY;
    }

    const beat = setInterval(() => {
      if (!slotPool.beatPoolSlot(slot)) clearInterval(beat);
    }, slotPool.HOLD_BEAT_MS);
    beat.unref?.();

    let startedMs;
    let res;
    try {
      // Weekly scratch prune runs inside the same slot lock, before the user command, best-effort
      // and outside the user's --timeout budget, gated forge-side by a per-host weekly stamp.
      if (opts.scratch && mode === "ps" && !aborted) {
        const stampPath = scratchPruneStampPath(hostCfg.name, { env, pruneStateDir, lockDir });
        if (isScratchPruneDue(stampPath, now(), pruneIntervalMs)) {
          const prunePidFile = `vs-remote-prune-${randomBytes(8).toString("hex")}.pid`;
          activePidFile = prunePidFile;
          try {
            const pruneRes = await runSshOnce({
              sshHost: hostCfg.sshHost,
              remoteCmd: buildScratchPrunePsCommand({ pidFileName: prunePidFile, agentId }),
              timeoutMs: pruneTimeoutMs,
              pidFileName: prunePidFile,
              mode: "ps",
              spawnFn,
              env,
              onChild: (c) => { activeChild = c; },
            });
            if (pruneRes.exitCode === 0 && !pruneRes.timedOut) {
              recordScratchPruneStamp(stampPath, now());
            }
          } catch {
            // Best-effort prune: never fail or block the user command.
          } finally {
            activePidFile = null;
          }
        }
      }

      startedMs = now();
      const totalTimeoutMs = Math.round((opts.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000);
      const deadlineMs = startedMs + totalTimeoutMs;

      const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
      activePidFile = mode === "ps" ? pidFileName : null;
      for (let attempt = 0; ; attempt++) {
        const remainingMs = deadlineMs - now();
        if (remainingMs <= 0) {
          res = { exitCode: EXIT_TIMEOUT, stdout: "", stderr: res?.stderr ?? "", timedOut: true };
          break;
        }
        res = await runSshOnce({
          sshHost: hostCfg.sshHost,
          remoteCmd,
          timeoutMs: remainingMs,
          pidFileName,
          mode,
          spawnFn,
          env,
          onChild: (c) => { activeChild = c; },
        });
        if (aborted || attempt >= delays.length || !isRetryableSshConnectError({ ...res, startMarker })) break;
        const leftAfterAttempt = deadlineMs - now();
        if (leftAfterAttempt <= 0) {
          res = { ...res, exitCode: EXIT_TIMEOUT, timedOut: true };
          break;
        }
        const waitMs = Math.min(Math.max(0, Number(delays[attempt]) || 0), leftAfterAttempt);
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      }
    } finally {
      activePidFile = null;
      clearInterval(beat);
    }

    const secs = Math.max(0, (now() - startedMs) / 1000);
    const cleanOut = capTail(maskOutputSecrets(res.stdout), maxBytes, "stdout").text;
    const strippedErr = stripStderrNoise(stripStartMarker(res.stderr, startMarker));
    const cleanErr = capTail(maskOutputSecrets(strippedErr), maxBytes, "stderr").text;

    if (cleanOut) stdout.write(cleanOut);
    if (cleanErr) stderr.write(cleanErr);
    if (res.timedOut) {
      stderr.write(`vs remote: timed out after ${opts.timeoutSec}s on ${hostCfg.name} (exit ${EXIT_TIMEOUT})\n`);
    }

    const metricText = formatMetricLine({
      host: hostCfg.name,
      agentId,
      mode,
      exitCode: res.exitCode,
      secs,
      cmd: opts.cmd,
    });
    if (typeof logMetric === "function") {
      try {
        await logMetric(metricText);
      } catch {
        // Best-effort metric logging.
      }
    }

    return res.exitCode;
  } finally {
    for (const [s, h] of sigHandlers) process.off(s, h);
    if (slot) slotPool.releasePoolSlot(slot);
    process.off("exit", onExit);
  }
}
