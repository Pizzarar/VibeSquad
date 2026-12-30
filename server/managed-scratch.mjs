// idea-2040 block A (docs/PLAN_INBOX_1211A.md): managed scratch keyed by unit, swept after the unit's branch merges.
// Layout: `<scratch root>/<project>/<unit>` on forge (resolveManagedScratchRoot: a sibling of the worktree sanctuary) and
// `%USERPROFILE%\vs-scratch\<project>\<unit>` on a remote host (a configured `vs remote` host, see cli/remote.mjs loadHostMap). Every unit dir has a record
// on forge, `<root>/.registry/<host>/<project>/<unit>.json` { host, project, unit, branch, repoRoot, path, createdAt }, so the
// sweep can tell whether its branch merged. A project dir carries SCRATCH_MANAGED_MARKER (list only shows marked projects;
// the remote weekly prune skips them).
// Sweep invariants (Tier A, same as W1): dry run unless apply; apply only with a readable live-cwd set and under the sanctuary
// sweep lock (the caller holds it: sweepAllRepos / AUTOSWEEP_HEAVY.sweep / sweepRemoteScratch's caller). A unit dir is removed
// only when its branch resolves, is merged into the repo's default refs (mergedStatus), has a commit of its own (branch
// reflog), has no linked worktree left (W1 judged the unit done), is older than the fresh grace, holds no git checkout with
// uncommitted or unpushed work, has no `.vs-keep`, no live agent cwd inside, and no open process handle (Linux: /proc scan;
// Windows: the rename into `.trash` fails on an open handle; elsewhere unknown = kept). Anything unknown keeps the dir.
// Paths: the dir must sit exactly at `<root>/<project>/<unit>` with no symlink/junction in the chain (realpath == lexical
// path); a record or name with `..` is refused. Removal renames into `<root>/.trash` first, then deletes without following
// links (removeTreeNoFollow).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { MAX_WIN_CMD_LEN, SCRATCH_MANAGED_MARKER, buildPsWrapper, encodePowerShell, scratchNameOf } from "../cli/remote.mjs";
import {
  FRESH_GRACE_MS,
  acquireSweepLock,
  branchHasOwnCommit,
  cwdHoldsWorktree,
  defaultGit,
  detectDefaultBranch,
  listRepoWorktrees,
  liveAgentCwds,
  liveAgentIds,
  lockUnusedWorktree,
  mergedStatus,
  normPath,
  removeTreeNoFollow,
  resolveManagedScratchRoot,
  resolveManagedWorktreeRoot,
  stepGit,
  sweepBases,
  sweepIdleWorkerMs,
  sweepLiveAgentIds,
  worktreeDirt,
} from "./team-worktrees.mjs";
import { listRunnerAgentsSync } from "./backend/runner-backend.mjs";
import { runnerHome } from "./backend/runner-client.mjs";
import { reflogHasOwnCommit } from "./git-reflog.mjs";
import { vibesquadHome } from "./teams-file.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";

export { resolveManagedScratchRoot, SCRATCH_MANAGED_MARKER, scratchNameOf };

export const SCRATCH_REGISTRY_DIR = ".registry";
export const SCRATCH_TRASH_DIR = ".trash";
/** A unit dir holding this file is never swept ("pinned"). */
export const SCRATCH_KEEP_MARKER = ".vs-keep";
export function generatedRoot() {
  return join(vibesquadHome(), "generated");
}

/** The canonical render directory. Components use the same safe names as managed scratch. */
export function generatedUnitDir(project, lane, unit) {
  return join(generatedRoot(), scratchNameOf(project, "project"), scratchNameOf(lane, "lane"), scratchNameOf(unit));
}

export const LOCAL_HOST = "local";
/** Size walk caps (list + sweep): a 300 GB cargo target/ is reported as ">= N" instead of walked to the end. */
export const SCRATCH_SIZE_MAX_ENTRIES = 200_000;
export const SCRATCH_SIZE_MAX_MS = 5_000;
const SCRATCH_TTL_MS = 48 * 60 * 60_000;
/** Remote scripts: units per `vs remote` call, and the per-call timeout. */
export const REMOTE_SCRATCH_BATCH = 6;
export const REMOTE_SCRATCH_TIMEOUT_SEC = 300;
/** Dirt scan cap (forge and remote): more dirs than this under a unit dir keeps it ("scan-capped"). */
export const SCRATCH_DIRT_MAX_DIRS = 50_000;
// Build-output / dependency dirs: the dirt scan only checks for a `.git` directly inside one (a checkout there still
// counts) and never descends, so a big target/ or node_modules does not cut the scan off (scan-capped keeps forever).
// One list for the forge scan (scratchDirt) and the remote one (Get-VsDirt; matched case-insensitively there).
export const SCRATCH_DIRT_SHALLOW_DIRS = Object.freeze(["target", "node_modules", ".gradle", ".next", "dist", "build", "__pycache__", ".venv"]);
const SHALLOW = new Set(SCRATCH_DIRT_SHALLOW_DIRS);
const PROTECTED = new Set(["main", "master"]);
const HOST_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const hostKey = (host) => {
  const h = String(host ?? LOCAL_HOST).trim().toLowerCase();
  if (!HOST_RE.test(h)) throw new Error(`refused scratch host "${host}"`);
  return h;
};
const keyOf = (p) => normPath(p) ?? resolve(String(p));
const errCode = (e) => e?.code ?? "error";

// ── paths ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Real dir at `parent/name`, created when missing; throws EESCAPE when it is a symlink/junction or not a directory. */
function ensureRealDir(parent, name) {
  const p = join(parent, name);
  let st;
  try {
    st = lstatSync(p);
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    try {
      mkdirSync(p);
    } catch (e2) {
      if (e2?.code !== "EEXIST") throw e2;
    }
    st = lstatSync(p);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw Object.assign(new Error(`refused: ${p} is a link or not a directory`), { code: "EESCAPE" });
  return p;
}

/** The scratch root, created, as a real path. */
function realRoot(root) {
  mkdirSync(resolve(root), { recursive: true });
  return realpathSync.native(resolve(root));
}

/**
 * idea-2040: `p` as a managed unit dir, or throws (code EESCAPE): no `..` segment in the input, and its realpath must be
 * exactly `<real root>/<project>/<unit>` with no link in the chain (realpath == lexical path), neither segment hidden
 * (`.registry`, `.trash`). Missing path: code ENOENT. Returns { real, project, unit }.
 */
export function assertManagedScratchPath(p, root = resolveManagedScratchRoot()) {
  const raw = String(p ?? "");
  const escape = (why) => Object.assign(new Error(`refused scratch path ${raw}: ${why}`), { code: "EESCAPE" });
  if (!raw || raw.split(/[\\/]+/).includes("..")) throw escape("contains ..");
  let rootReal;
  try {
    rootReal = realpathSync.native(resolve(root));
  } catch {
    throw escape("scratch root unresolvable");
  }
  const lex = resolve(raw);
  let real;
  try {
    real = realpathSync.native(lex);
  } catch (e) {
    if (e?.code === "ENOENT") throw Object.assign(new Error(`scratch path missing: ${raw}`), { code: "ENOENT" });
    throw escape("unresolvable");
  }
  const rel = relative(rootReal, real);
  const segs = rel.split(sep);
  if (!rel || rel.startsWith("..") || segs.length !== 2 || segs.some((s) => !s || s.startsWith("."))) throw escape("not <root>/<project>/<unit>");
  // The lexical path must name the same place relative to the root (via the real root or the given root): a link anywhere
  // under the root makes the realpath differ from it.
  const lexRels = [relative(rootReal, lex), relative(resolve(root), lex)];
  if (!lexRels.includes(rel)) throw escape("a link in the path");
  for (const q of [join(rootReal, segs[0]), real]) {
    if (lstatSync(q).isSymbolicLink()) throw escape("a link in the path");
  }
  return { real, project: segs[0], unit: segs[1] };
}

// ── registry ─────────────────────────────────────────────────────────────────────────────────────────────────────────

function registryFile(root, host, project, unit) {
  return join(resolve(root), SCRATCH_REGISTRY_DIR, hostKey(host), scratchNameOf(project, "project"), `${scratchNameOf(unit, "unit")}.json`);
}

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { flag: "wx" });
  try {
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

/**
 * Record unit -> branch (idempotent). An existing record keeps its createdAt; a different branch for the same unit throws
 * (one unit, one branch). Returns the record.
 */
export function recordScratch(root, { host = LOCAL_HOST, project, unit, branch, repoRoot, path, agentId = null, now = Date.now(), onBranchChange = "throw" }) {
  const h = hostKey(host);
  const p = scratchNameOf(project, "project");
  const u = scratchNameOf(unit, "unit");
  const rootR = realRoot(root);
  // L3: a remote host (Windows) folds case, so `P/a` and `p/A` would be one dir there: refuse the second spelling.
  if (h !== LOCAL_HOST) {
    const clash = caseClash(join(rootR, SCRATCH_REGISTRY_DIR, h), p, u);
    if (clash) throw new Error(`scratch ${p}/${u} on ${h} differs only in case from the recorded ${clash}; use that name`);
  }
  const dir = ensureRealDir(ensureRealDir(ensureRealDir(rootR, SCRATCH_REGISTRY_DIR), h), p);
  const file = join(dir, `${u}.json`);
  let prev = null;
  try {
    prev = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  const b = String(branch ?? "").trim() || u;
  // idea-2040 fix H4: `vs remote --scratch` from a unit now on another branch moves the record to that branch
  // (onBranchChange "update"): the dir is then judged by the branch in use, never by the old, merged one. `vs scratch
  // create` keeps the strict default (throw).
  const changed = Boolean(prev?.branch && prev.branch !== b);
  if (changed && onBranchChange !== "update") throw new Error(`scratch ${p}/${u} on ${h} already records branch ${prev.branch} (asked ${b})`);
  const createdBy = prev?.createdBy ?? (agentId || null);
  const prevUsedBy = Array.isArray(prev?.usedBy) ? prev.usedBy.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean) : [];
  const extraId = typeof agentId === "string" && agentId.trim() && agentId.trim() !== createdBy ? agentId.trim() : null;
  const mergedUsedBy = extraId ? [...new Set(prevUsedBy.filter((x) => x !== extraId)), extraId] : [...new Set(prevUsedBy)];
  const usedBy = trimUsedBy(mergedUsedBy, { now });
  const rec = {
    host: h,
    project: p,
    unit: u,
    branch: b,
    repoRoot: prev?.repoRoot ?? (repoRoot ? resolve(repoRoot) : null),
    path: path ?? prev?.path ?? null,
    createdAt: prev?.createdAt ?? new Date(now).toISOString(),
    createdBy,
    ...(usedBy.length ? { usedBy } : {}),
    ...(changed ? { branchSince: new Date(now).toISOString(), previousBranches: [...new Set([...(Array.isArray(prev.previousBranches) ? prev.previousBranches : []), prev.branch])].slice(-10) } : prev?.branchSince ? { branchSince: prev.branchSince, previousBranches: prev.previousBranches ?? [] } : {}),
  };
  if (!prev || JSON.stringify(prev) !== JSON.stringify(rec)) writeJsonAtomic(file, rec);
  return rec;
}

/** L3: an existing `<project>` or `<project>/<unit>` under a host's registry dir equal to p / u ignoring case only. */
function caseClash(hostDir, p, u) {
  const names = (d, pick) => {
    try {
      return readdirSync(d, { withFileTypes: true }).filter(pick).map((x) => x.name);
    } catch {
      return [];
    }
  };
  for (const proj of names(hostDir, (x) => x.isDirectory())) {
    if (proj.toLowerCase() !== p.toLowerCase()) continue;
    if (proj !== p) return proj;
    for (const f of names(join(hostDir, proj), (x) => x.isFile() && x.name.endsWith(".json"))) {
      const unit = f.slice(0, -5);
      if (unit !== u && unit.toLowerCase() === u.toLowerCase()) return `${proj}/${unit}`;
    }
  }
  return null;
}

/** L3: keys (`host/project/unit`, lower case) held by more than one remote record once case is ignored. */
function remoteCaseCollisions(records) {
  const seen = new Map();
  for (const r of records) {
    if (r.host === LOCAL_HOST) continue;
    const k = `${r.host}/${r.project}/${r.unit}`.toLowerCase();
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  return new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k));
}

function readScratchRecordFile(file, { host, project, unit }) {
  try {
    const rec = JSON.parse(readFileSync(file, "utf8"));
    const ok =
      rec &&
      // L1: the raw fields must be the file and dir names exactly (not just after cleaning)
      rec.host === host &&
      hostKey(rec.host) === host &&
      rec.project === project &&
      scratchNameOf(rec.project, "project") === project &&
      rec.unit === unit &&
      scratchNameOf(rec.unit, "unit") === unit &&
      typeof rec.branch === "string" &&
      rec.branch;
    if (!ok) throw new Error("record does not match its file name");
    return { ...rec, file };
  } catch (e) {
    return { host, project, unit, file, error: String(e?.message ?? e) };
  }
}

/** Every record under `<root>/.registry` (no link followed). A record that does not parse or validate has `error`. */
export function readScratchRecords(root = resolveManagedScratchRoot()) {
  const out = [];
  const reg = join(resolve(root), SCRATCH_REGISTRY_DIR);
  const dirs = (d) => {
    try {
      return readdirSync(d, { withFileTypes: true }).filter((x) => x.isDirectory() && !x.isSymbolicLink());
    } catch {
      return [];
    }
  };
  for (const h of dirs(reg)) {
    for (const p of dirs(join(reg, h.name))) {
      let files = [];
      try {
        files = readdirSync(join(reg, h.name, p.name), { withFileTypes: true }).filter((x) => x.isFile() && x.name.endsWith(".json"));
      } catch {}
      for (const f of files) {
        const file = join(reg, h.name, p.name, f.name);
        out.push(readScratchRecordFile(file, { host: h.name, project: p.name, unit: f.name.slice(0, -5) }));
      }
    }
  }
  return out;
}

function dropRecord(rec) {
  try {
    if (rec?.file) unlinkSync(rec.file);
  } catch {}
}

// ── create ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * `vs scratch create <unit>` on forge: makes `<root>/<project>/<unit>` (real dirs only, the project marked) and records
 * unit -> branch. Idempotent. Returns { host, project, unit, branch, path, created }.
 */
export function createLocalScratch({ root = resolveManagedScratchRoot(), project, unit, branch, repoRoot, agentId = null, now = Date.now() }) {
  const p = scratchNameOf(project, "project");
  const u = scratchNameOf(unit, "unit");
  const rootR = realRoot(root);
  const projDir = ensureRealDir(rootR, p);
  const mark = join(projDir, SCRATCH_MANAGED_MARKER);
  if (!existsSync(mark)) writeFileSync(mark, "idea-2040\n");
  const created = !existsSync(join(projDir, u));
  const dir = ensureRealDir(projDir, u);
  assertManagedScratchPath(dir, rootR);
  const rec = recordScratch(rootR, { host: LOCAL_HOST, project: p, unit: u, branch, repoRoot, path: dir, agentId, now });
  return { host: LOCAL_HOST, project: p, unit: u, branch: rec.branch, path: dir, created };
}

/**
 * Remove a local managed scratch unit dir (via .trash + removeTreeNoFollow) AND its registry record.
 * Validates the path with assertManagedScratchPath so links/escapes are refused. Tolerates an already-missing dir.
 */
export function removeLocalScratch({ root = resolveManagedScratchRoot(), path, project = null, unit = null }) {
  const rootR = realRoot(root);
  let info = null;
  let dirMissing = false;
  if (path) {
    try {
      info = assertManagedScratchPath(path, rootR);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
      dirMissing = true;
    }
  }
  const p = info?.project ?? (project ? scratchNameOf(project, "project") : null);
  const u = info?.unit ?? (unit ? scratchNameOf(unit, "unit") : null);
  let res = { action: dirMissing ? "gone" : "removed", reason: null };
  if (info?.real) {
    res = removeLocalUnit(info.real, rootR, info.project, info.unit);
  }
  if (res.action !== "kept" && p && u) {
    dropRecord({ file: registryFile(rootR, LOCAL_HOST, p, u) });
  }
  return res;
}

// idea-2040 fix H1 (rn-68f81b1970ea): the remote scripts run on Windows PowerShell 5.1, where names are case-insensitive
// ($d is $D) and a short function name can lose to a built-in alias (`Rp` is Remove-ItemProperty). Rules, enforced by the
// static guard in test/managed-scratch-ps.test.mjs: functions are `Verb-Vs<Noun>` (no built-in alias has a dash),
// variables are unique ignoring case and never automatic ones, no parameter alias newer than 5.1 (`-LP`), no pwsh 7
// operators. Paths use DirectorySeparatorChar, so the same scripts run under pwsh on Linux in the tests. The default runner
// sends them packed (packRemoteScript), so descriptive names still fit Windows' command-line limit.
const PS_HEAD = [
  "$ErrorActionPreference='Stop'",
  "$vsSep=[IO.Path]::DirectorySeparatorChar",
  "$vsRoot=[IO.Path]::GetFullPath((Join-Path $env:USERPROFILE 'vs-scratch')).TrimEnd($vsSep)",
  "function Test-VsLink([string]$LinkPath){([IO.File]::GetAttributes($LinkPath) -band [IO.FileAttributes]::ReparsePoint) -ne 0}",
];

/** PowerShell: make (idempotent) and mark `vs-scratch\<project>\<unit>`; prints `VS-SCRATCH PATH <full>` or `VS-SCRATCH ESCAPE`. */
export function buildRemoteScratchCreateScript(project, unit) {
  const p = scratchNameOf(project, "project");
  const u = scratchNameOf(unit, "unit");
  return [
    ...PS_HEAD,
    "if(-not(Test-Path -LiteralPath $vsRoot)){New-Item -ItemType Directory -Path $vsRoot|Out-Null}",
    `$vsProjDir=Join-Path $vsRoot '${p}'`,
    `$vsUnitDir=Join-Path $vsProjDir '${u}'`,
    "foreach($vsMakeDir in @($vsProjDir,$vsUnitDir)){if(Test-Path -LiteralPath $vsMakeDir){if(Test-VsLink $vsMakeDir){'VS-SCRATCH ESCAPE';exit 3}}else{New-Item -ItemType Directory -Path $vsMakeDir|Out-Null}}",
    `$vsMarker=Join-Path $vsProjDir '${SCRATCH_MANAGED_MARKER}'`,
    "if(-not(Test-Path -LiteralPath $vsMarker)){Set-Content -LiteralPath $vsMarker -Value 'idea-2040' -Encoding Ascii}",
    "'VS-SCRATCH PATH '+[IO.Path]::GetFullPath($vsUnitDir)",
  ].join("\n");
}

/**
 * Gzip + base64 a script behind a short decompress stub (Windows PowerShell 5.1 has GZipStream). The default runner sends
 * every scratch script this way; remoteScriptFits measures the packed form. `exit N` inside still ends the call with N.
 */
export function packRemoteScript(script) {
  const z = gzipSync(Buffer.from(String(script), "utf8"), { level: 9 }).toString("base64");
  // one expression, no variables: every stub char costs ~2.7 once -EncodedCommand'd (StreamReader reads UTF-8 by default)
  return `& ([scriptblock]::Create((New-Object IO.StreamReader(New-Object IO.Compression.GZipStream((New-Object IO.MemoryStream(,[Convert]::FromBase64String('${z}'))),([IO.Compression.CompressionMode]::Decompress)))).ReadToEnd()))`;
}

const VS_CLI = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));

/**
 * Default remote runner: `vs remote <host> --ps --timeout <s> -- <script>` as a child process (its own slot lock, retry and
 * output masking; never this process's signal handlers). Resolves { exitCode, stdout, stderr }.
 */
export function defaultRunRemotePs(host, script, { timeoutSec = REMOTE_SCRATCH_TIMEOUT_SEC, env = process.env } = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [VS_CLI, "remote", host, "--ps", "--timeout", String(timeoutSec), "--", packRemoteScript(script)], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
      windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.once("error", (e) => done({ exitCode: 255, stdout: "", stderr: String(e?.message ?? e) }));
    child.once("close", (code) => done({ exitCode: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });
}

/** True when the script still fits Windows' command-line limit once packed, wrapped and encoded by `vs remote --ps`. */
export function remoteScriptFits(script) {
  const wrapped = buildPsWrapper(packRemoteScript(script), { pidFileName: "vs-remote-0000000000000000.pid", startMarker: "__VS_REMOTE_START_0000000000000000__" });
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(wrapped)}`.length <= MAX_WIN_CMD_LEN;
}

/** `vs scratch create <unit> --host <h>`: makes the remote dir through vs remote, then records it on forge. */
export async function createRemoteScratch({ root = resolveManagedScratchRoot(), host, project, unit, branch, repoRoot, agentId = null, now = Date.now(), runPs = defaultRunRemotePs }) {
  const h = hostKey(host);
  const p = scratchNameOf(project, "project");
  const u = scratchNameOf(unit, "unit");
  // L3: refuse a case-only clash before the remote dir exists (recordScratch would refuse it after)
  const clash = h === LOCAL_HOST || !existsSync(resolve(root)) ? null : caseClash(join(realRoot(root), SCRATCH_REGISTRY_DIR, h), p, u);
  if (clash) throw new Error(`scratch ${p}/${u} on ${h} differs only in case from the recorded ${clash}; use that name`);
  const res = await runPs(h, buildRemoteScratchCreateScript(p, u), { timeoutSec: 120 });
  const line = String(res?.stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith("VS-SCRATCH "));
  if (res?.exitCode !== 0 || !line?.startsWith("VS-SCRATCH PATH ")) {
    const why = line === "VS-SCRATCH ESCAPE" ? "a junction/link in the remote path" : res?.exitCode === 75 ? `${h} is busy (exit 75)` : `exit ${res?.exitCode}`;
    throw new Error(`vs scratch create on ${h} failed: ${why}${res?.stderr ? `: ${String(res.stderr).trim().split(/\r?\n/)[0]}` : ""}`);
  }
  const path = line.slice("VS-SCRATCH PATH ".length);
  const rec = recordScratch(root, { host: h, project: p, unit: u, branch, repoRoot, path, agentId, now });
  return { host: h, project: p, unit: u, branch: rec.branch, path, created: true };
}

/**
 * `vs remote --scratch` keyed by unit: an explicit unit (and project), else the managed worktree the cwd sits in
 * (`<worktree root>/<project>/<unit>/...`). Null when neither applies (the legacy agent-id dir).
 */
export function inferScratchKey({ cwd = process.cwd(), unit, project, worktreeRoot, mainCheckout = null } = {}) {
  if (unit) {
    let p = project;
    if (!p && mainCheckout) p = basename(mainCheckout);
    if (!p) {
      const k = inferScratchKey({ cwd, worktreeRoot });
      p = k?.project;
    }
    if (!p) return null;
    return { project: scratchNameOf(p, "project"), unit: scratchNameOf(unit, "unit") };
  }
  if (!worktreeRoot) return null;
  let rootR;
  let cwdR;
  try {
    rootR = realpathSync.native(resolve(worktreeRoot));
    cwdR = realpathSync.native(resolve(cwd));
  } catch {
    return null;
  }
  const rel = relative(rootR, cwdR);
  if (!rel || rel.startsWith("..")) return null;
  const [p, u] = rel.split(sep);
  if (!p || !u) return null;
  try {
    return { project: scratchNameOf(project ?? p, "project"), unit: scratchNameOf(u, "unit") };
  } catch {
    return null;
  }
}

/**
 * M1: the repo a scratch record names (the sweep reads its default branch). The cwd's repo only when its folder name is the
 * project; else the one sanctuary repo of that name (discoverSanctuaryRepos().repos); else null (the sweep keeps the dir:
 * repo-unknown). Never the VibeSquad checkout by default, and never a repo of another project.
 */
export function scratchRepoRootFor({ project, cwdRepoRoot = null, sanctuaryRepos = [] } = {}) {
  const nameOf = (p) => {
    try {
      return scratchNameOf(basename(resolve(String(p))), "project");
    } catch {
      return null;
    }
  };
  let want;
  try {
    want = scratchNameOf(project, "project");
  } catch {
    return null;
  }
  if (cwdRepoRoot && nameOf(cwdRepoRoot) === want) return resolve(cwdRepoRoot);
  const hits = new Map();
  for (const r of sanctuaryRepos ?? []) {
    if (r?.repoRoot && nameOf(r.repoRoot) === want) hits.set(keyOf(r.repoRoot), resolve(r.repoRoot));
  }
  return hits.size === 1 ? [...hits.values()][0] : null;
}

// ── size ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Bytes under `abs` (never following links), capped by entries and time: { bytes, capped }. */
export function scratchDirBytes(abs, { maxEntries = SCRATCH_SIZE_MAX_ENTRIES, maxMs = SCRATCH_SIZE_MAX_MS, clock = Date.now, withActivity = false } = {}) {
  const t0 = clock();
  let bytes = 0;
  let seen = 0;
  let newestActivityMs = -Infinity;
  let readable = true;
  const result = (capped) => ({ bytes, capped, ...(withActivity ? { newestActivityMs: readable && !capped ? newestActivityMs : null } : {}) });
  const stack = [abs];
  while (stack.length) {
    if (++seen > maxEntries || clock() - t0 > maxMs) return result(true);
    const p = stack.pop();
    let st;
    try {
      st = lstatSync(p);
    } catch {
      readable = false;
      continue;
    }
    if (withActivity) newestActivityMs = Math.max(newestActivityMs, st.mtimeMs, st.ctimeMs);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      try {
        for (const name of readdirSync(p)) stack.push(join(p, name));
      } catch {
        readable = false;
      }
    } else bytes += st.size;
  }
  return result(false);
}

export function formatBytes(n) {
  const v = Number(n) || 0;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let x = v;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  return i === 0 ? `${v} B` : `${x.toFixed(1)} ${units[i]}`;
}

// ── open handles, dirt ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Linux: pids whose cwd, root, exe or an open fd is `dir` or inside it (scans /proc). Null when /proc cannot be read
 * (unknown: the caller keeps the dir). Other users' processes that cannot be read are skipped.
 */
export function procHoldersOf(dir, { procRoot = "/proc" } = {}) {
  let pids;
  try {
    pids = readdirSync(procRoot).filter((n) => /^\d+$/.test(n));
  } catch {
    return null;
  }
  const d = String(dir).replace(/\/+$/, "");
  const hit = (t) => t === d || t.startsWith(d + "/");
  const out = [];
  for (const pid of pids) {
    const base = join(procRoot, pid);
    let held = false;
    for (const l of ["cwd", "root", "exe"]) {
      try {
        if (hit(readlinkSync(join(base, l)))) held = true;
      } catch {}
    }
    if (!held) {
      let fds = [];
      try {
        fds = readdirSync(join(base, "fd"));
      } catch {}
      for (const fd of fds) {
        try {
          if (hit(readlinkSync(join(base, "fd", fd)))) {
            held = true;
            break;
          }
        } catch {}
      }
    }
    if (held) out.push(Number(pid));
  }
  return out;
}

/** Default open-handle probe: Linux /proc scan; Windows [] (the rename into .trash fails on an open handle); else null. */
export function defaultHoldersOf(dir, { platform = process.platform, reportOnly = false } = {}) {
  if (platform === "linux") return procHoldersOf(dir);
  if (platform === "win32" && !reportOnly) return [];
  return null;
}

/**
 * Git checkouts anywhere in the unit dir (every level, links never followed; idea-2040 fix H2): any with uncommitted
 * (non build-output) changes, commits on no remote (branches and HEAD, so a detached HEAD counts) or a stash makes the
 * dir dirty. Fails closed: an unreadable dir, a git error, or more than `maxDirs` dirs (the scan was cut off) is dirty too.
 * Dirs named in SCRATCH_DIRT_SHALLOW_DIRS (below the unit dir) are only checked for a `.git` directly inside, not entered.
 * A bare or mirror repo (or any other git dir outside a checkout: HEAD, objects and refs, no .git) keeps the unit
 * outright ("bare-repo"): its refs have no remote-tracking side to compare with, so its commits may exist nowhere else.
 * Returns { dirty, reason } (reason dirty | unpushed | stashed | unreadable | scan-capped | bare-repo). Same rules as Get-VsDirt.
 */
/** A git dir's shape (bare/mirror clone, --separate-git-dir): HEAD, objects and refs all there (any type: when unsure, keep). */
const GIT_DIR_SHAPE = ["HEAD", "objects", "refs"];
function isBareGitDirEnts(ents) {
  const names = new Set(ents.map((e) => e.name));
  return GIT_DIR_SHAPE.every((n) => names.has(n));
}
/** isBareGitDirEnts by lstat (no listing), for build-output dirs that are never read; throws on errors other than missing. */
function isBareGitDirAt(dir) {
  return GIT_DIR_SHAPE.every((n) => {
    try {
      lstatSync(join(dir, n));
      return true;
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
      throw err;
    }
  });
}

export function scratchDirt(dir, { git = defaultGit, maxDirs = SCRATCH_DIRT_MAX_DIRS, review = false } = {}) {
  const repos = [];
  const stack = [dir];
  let scanned = 0;
  while (stack.length) {
    const d = stack.pop();
    if (++scanned > maxDirs) return { dirty: true, reason: "scan-capped" };
    let ents;
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return { dirty: true, reason: "unreadable" }; // L2: an unreadable subdir is not known to be clean
    }
    if (ents.some((e) => e.name === ".git")) repos.push(d);
    else if (isBareGitDirEnts(ents)) return { dirty: true, reason: "bare-repo" }; // review rn-7d380052aabd L2
    for (const e of ents) {
      if (!e.isDirectory() || e.isSymbolicLink() || e.name === ".git") continue;
      const sub = join(d, e.name);
      if (!SHALLOW.has(e.name)) {
        stack.push(sub);
        continue;
      }
      // a build-output dir: a `.git` directly inside is a checkout to judge (or the dir is itself a bare repo); nothing deeper is read
      try {
        lstatSync(join(sub, ".git"));
        repos.push(sub);
      } catch (err) {
        if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") return { dirty: true, reason: "unreadable" };
        let bare;
        try {
          bare = isBareGitDirAt(sub);
        } catch {
          return { dirty: true, reason: "unreadable" };
        }
        if (bare) return { dirty: true, reason: "bare-repo" };
      }
    }
  }
  const lp = ["-c", "core.longpaths=true"];
  for (const r of repos) {
    const dirt = worktreeDirt(r, { git });
    if (dirt.error) return { dirty: true, reason: "unreadable" };
    if (!dirt.clean) return { dirty: true, reason: "dirty" };
    let hasHead = false;
    try {
      hasHead = /^[0-9a-f]{40,64}$/i.test(String(git([...lp, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], r) ?? "").trim());
    } catch {} // unborn HEAD: only the branches are checked (there are none either)
    let ahead;
    let stash;
    try {
      ahead = String(git([...lp, "log", "--branches", ...(hasHead ? ["HEAD"] : []), "--not", "--remotes", "--max-count=1", "--format=%H"], r) ?? "").trim();
      stash = String(git([...lp, "for-each-ref", "--count=1", "--format=%(objectname)", "refs/stash"], r) ?? "").trim();
    } catch {
      return { dirty: true, reason: "unreadable" };
    }
    if (ahead) return { dirty: true, reason: "unpushed" };
    if (stash) return { dirty: true, reason: "stashed" };
    if (review) {
      // A pushed commit (or one subsequently reset away) is still review work.
      try {
        const log = git([...lp, "reflog", "show", "--all", "--format=%H%x09%gs"], r);
        if (!hasHead || !log?.trim()) return { dirty: true, reason: "unreadable" };
        if (reflogHasOwnCommit(log)) return { dirty: true, reason: "own-commit" };
      } catch {
        return { dirty: true, reason: "unreadable" };
      }
    }
  }
  return { dirty: false, reason: null };
}

// ── merged state ─────────────────────────────────────────────────────────────────────────────────────────────────────

function repoContext(cache, repoRoot, git, fetch = true) {
  const key = keyOf(repoRoot);
  if (cache.has(key)) return cache.get(key);
  let ctx;
  if (!repoRoot || !existsSync(repoRoot)) ctx = { error: "repo-unknown" };
  else {
    let def;
    try {
      def = detectDefaultBranch(repoRoot, { git, fetch });
    } catch {
      def = { name: null, refs: [] };
    }
    let worktrees = null;
    try {
      worktrees = listRepoWorktrees(repoRoot, { git });
    } catch {}
    ctx = { def, worktrees, treeCache: new Map() };
  }
  cache.set(key, ctx);
  return ctx;
}

function branchTip(repoRoot, branch, git) {
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    try {
      const sha = String(git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repoRoot) ?? "").trim();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha;
    } catch {}
  }
  return null;
}

/**
 * Forge-side merged judgement of a record: { merged: true | false | null, how, tip, reason }. null = unknown (kept): repo
 * gone, no default branch, the default branch itself, branch missing (deleted after merge counts as unknown: fail closed).
 */
export function scratchMergedState(rec, { git = defaultGit, cache = new Map(), fetch = true } = {}) {
  if (!rec?.repoRoot || !rec?.branch) return { merged: null, reason: "merged-unknown" };
  const ctx = repoContext(cache, rec.repoRoot, git, fetch);
  if (ctx.error) return { merged: null, reason: ctx.error };
  if (!ctx.def.refs.length) return { merged: null, reason: "no-default-branch" };
  if (PROTECTED.has(rec.branch.toLowerCase()) || rec.branch === ctx.def.name) return { merged: null, reason: "default-branch" };
  const tip = branchTip(rec.repoRoot, rec.branch, git);
  if (!tip) return { merged: null, reason: "branch-missing" };
  const m = mergedStatus(rec.repoRoot, tip, sweepBases(ctx.def), { git, treeCache: ctx.treeCache });
  return { merged: m.merged, how: m.how, tip, reason: m.merged ? null : "unmerged", ctx };
}

/** A missing commit tip is ambiguous. Require both exact refs to return Git's documented 'missing' status. */
function scratchBranchMissing(rec, { git, cache }) {
  const { repoRoot, branch } = rec;
  if (!repoRoot || !branch || PROTECTED.has(branch.toLowerCase())) return false;
  const ctx = repoContext(cache, repoRoot, git);
  if (ctx.error || !ctx.def.refs.length || branch === ctx.def.name) return false;
  try {
    const top = git(["rev-parse", "--show-toplevel"], repoRoot)?.trim();
    if (!top || keyOf(top) !== keyOf(repoRoot)) return false;
    const localRef = `refs/heads/${branch}`;
    git(["check-ref-format", localRef], repoRoot);
    for (const ref of [localRef, `refs/remotes/origin/${branch}`]) {
      try {
        git(["show-ref", "--exists", ref], repoRoot);
        return false;
      } catch (e) {
        if (e?.status !== 2 || e.signal) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

// idea-2791: older copies recorded the scratch name itself. A creator can
// change cwd, so neither the folder nor a stripped name proves deletion.
const REVIEW_SUFFIX = /-(?:review|ux\d*)(?:-(?:review|r\d+))*$/i;
export const isReviewScratch = unit => REVIEW_SUFFIX.test(unit);

function legacyReviewSources(rec, creatorCwds, worktreeRoot) {
  const candidates = new Set();
  const cwd = creatorCwds?.get(rec.createdBy);
  if (worktreeRoot && typeof cwd === "string" && isAbsolute(cwd)) {
    const rel = relative(join(worktreeRoot, rec.project), cwd);
    const unit = rel.split(sep)[0];
    if (!isAbsolute(rel) && unit && unit !== ".." && unit !== rec.unit) candidates.add(unit);
  }
  const stripped = rec.unit.replace(REVIEW_SUFFIX, "");
  if (stripped) candidates.add(stripped);
  return candidates;
}

function reviewState(rec, { git, cache, creatorCwds, worktreeRoot, fetch = true }) {
  const unknown = { reason: "review-unknown" };
  const { repoRoot, unit } = rec;
  if (!repoRoot || !rec.branch) return unknown;
  const ctx = repoContext(cache, repoRoot, git, fetch);
  if (!ctx.def?.refs.length) return unknown;
  try {
    if (keyOf(git(["rev-parse", "--show-toplevel"], repoRoot).trim()) !== keyOf(repoRoot)) return unknown;
    // Check both exact refs. A failed local lookup must not fall through to a
    // merged remote, or a missing source be inferred from an arbitrary error.
    const tips = (branch, inferred = false) => {
      try {
        git(["check-ref-format", "refs/heads/" + branch], repoRoot);
      } catch (e) {
        // A folder name need not be a valid ref. Only skip a confirmed invalid name.
        if (inferred && e.status === 1 && !e.signal) return [];
        throw e;
      }
      const found = [];
      for (const ref of ["refs/heads/" + branch, "refs/remotes/origin/" + branch]) {
        try {
          git(["show-ref", "--exists", ref], repoRoot);
        } catch (e) {
          if (e.status === 2 && !e.signal) continue;
          throw e;
        }
        found.push(git(["rev-parse", "--verify", ref + "^{commit}"], repoRoot).trim());
      }
      return [...new Set(found)];
    };
    // Only an explicitly recorded source can be recognized after deletion.
    const legacy = rec.branch === unit;
    const candidates = legacy ? legacyReviewSources(rec, creatorCwds, worktreeRoot) : [rec.branch];
    const merged = tip => mergedStatus(repoRoot, tip, sweepBases(ctx.def), { git, treeCache: ctx.treeCache }).merged;
    for (const source of candidates) {
      const upstream = tips(source, legacy);
      if (legacy && !upstream.length) continue;
      if (PROTECTED.has(source.toLowerCase()) || source === ctx.def.name) return unknown;
      const own = tips(unit);
      if (own.length && (branchHasOwnCommit(repoRoot, unit, { git }) !== false || !own.every(merged))) {
        return { source, reason: "review-branch-held" };
      }
      if (!upstream.every(merged)) return { source, reason: "review-source-unmerged" };
      return { source, done: true, reason: upstream.length ? "review-source-merged" : "review-source-missing" };
    }
    return { reason: "review-source-unknown" };
  } catch {
    return unknown;
  }
}

// ── sweep ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The record's age anchor: createdAt, or the later branchSince when the unit moved to another branch (fresh grace again). */
const createdAtMs = (rec) => {
  const ts = [rec?.createdAt, rec?.branchSince].map((x) => Date.parse(String(x ?? ""))).filter((t) => Number.isFinite(t));
  if (!Number.isFinite(Date.parse(String(rec?.createdAt ?? "")))) return NaN;
  return Math.max(...ts);
};

/** Marked projects can contain units created before their registry record was written. */
function* markedLocalUnits(root) {
  const dirs = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith("."));
    } catch {
      return [];
    }
  };
  for (const { name: project } of dirs(root)) {
    const path = join(root, project);
    try {
      if (scratchNameOf(project, "project") !== project || !lstatSync(join(path, SCRATCH_MANAGED_MARKER), { throwIfNoEntry: false })?.isFile()) continue;
    } catch {
      continue;
    }
    for (const { name: unit } of dirs(path)) yield { host: LOCAL_HOST, project, unit };
  }
}

/** The registry listing skips unreadable entries and links. Confirm absence without following those links. */
function scratchRegistryEntry(root, { project, unit }) {
  if (scratchNameOf(unit, "unit") !== unit) return null;
  let parent = root;
  for (const name of [SCRATCH_REGISTRY_DIR, LOCAL_HOST, project]) {
    parent = join(parent, name);
    const st = lstatSync(parent, { throwIfNoEntry: false });
    if (!st) return false;
    if (!st.isDirectory()) return null;
  }
  const entry = lstatSync(registryFile(root, LOCAL_HOST, project, unit), { throwIfNoEntry: false });
  if (!entry) return false;
  return entry.isFile() ? true : null;
}

/** Delete leftovers in `<root>/.trash` (each was renamed there only after passing every check). Apply only. */
function purgeTrash(rootR) {
  const trash = join(rootR, SCRATCH_TRASH_DIR);
  let st;
  try {
    st = lstatSync(trash);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return 0;
  const trashKey = normPath(trash);
  let n = 0;
  for (const name of readdirSync(trash)) {
    try {
      removeTreeNoFollow(join(trash, name), trashKey);
      n++;
    } catch {}
  }
  return n;
}

/** Rename into .trash (fails on an open handle on Windows), then delete without following links. */
function removeLocalUnit(real, rootR, project, unit, onBeat = null) {
  let trash;
  try {
    trash = ensureRealDir(rootR, SCRATCH_TRASH_DIR);
  } catch (e) {
    return { action: "kept", reason: `trash-unusable (${errCode(e)})` };
  }
  const dest = join(trash, `${project}--${unit}--${Date.now()}-${randomUUID().slice(0, 8)}`);
  try {
    renameSync(real, dest);
  } catch (e) {
    const c = errCode(e);
    return { action: "kept", reason: c === "EBUSY" || c === "EPERM" || c === "EACCES" ? "open-handle" : `rename-failed (${c})` };
  }
  try {
    removeTreeNoFollow(dest, normPath(trash), undefined, Infinity, onBeat);
  } catch (e) {
    return { action: "trashed", reason: `trash-partial (${errCode(e)})` };
  }
  return { action: "removed", reason: null };
}

function realGeneratedDir(dir) {
  try {
    const stat = lstatSync(dir);
    if (stat.isDirectory() && !stat.isSymbolicLink()) return realpathSync.native(dir);
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  return null;
}

// Descendants are built from the canonical root. Require the same path after resolving it to reject links in the chain.
function generatedDir(dir) {
  const real = realGeneratedDir(dir);
  return real !== null && relative(dir, real) === "";
}

function generatedEntries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    return [];
  }
}

function* generatedRecords(repos, scratchRecords) {
  const root = generatedRoot();
  if (isForbiddenRealHome(root)) return;
  const rootReal = realGeneratedDir(root);
  if (!rootReal || isForbiddenRealHome(rootReal)) return;
  for (const { project, repoRoot } of repos) {
    const proj = scratchNameOf(project, "project");
    const projectDir = join(rootReal, proj);
    if (!generatedDir(projectDir)) continue;
    const branchesByUnit = new Map();
    for (const rec of scratchRecords) {
      if (rec.error || rec.project !== proj || !rec.repoRoot || keyOf(rec.repoRoot) !== keyOf(repoRoot)) continue;
      if (!branchesByUnit.has(rec.unit)) branchesByUnit.set(rec.unit, new Set());
      branchesByUnit.get(rec.unit).add(rec.branch);
    }
    for (const lane of generatedEntries(projectDir)) {
      if (!lane.isDirectory() || lane.name.startsWith(".")) continue;
      const laneDir = join(projectDir, lane.name);
      if (!generatedDir(laneDir)) continue;
      for (const unit of generatedEntries(laneDir)) {
        if (!unit.isDirectory() || unit.name.startsWith(".")) continue;
        const branches = branchesByUnit.get(unit.name);
        if (branches?.size > 1) continue;
        const branch = branches ? branches.values().next().value : unit.name;
        yield { host: LOCAL_HOST, project, lane: lane.name, unit: unit.name, branch, repoRoot, path: join(laneDir, unit.name) };
      }
    }
  }
}

function pruneGeneratedUnit(dir, apply) {
  const manifestPath = join(dir, "manifest.json");
  const stat = lstatSync(manifestPath, { throwIfNoEntry: false });
  let manifest = null;
  if (stat) {
    if (!stat.isFile()) return { action: "kept", reason: "manifest-unreadable" };
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      return { action: "kept", reason: "manifest-unreadable" };
    }
    if (!Array.isArray(manifest?.entries)) return { action: "kept", reason: "manifest-unreadable" };
  }
  const protectedFiles = new Set(
    (manifest?.entries ?? []).filter((e) => e?.promotedTo || e?.canonPath || e?.pinned === true).map((e) => e.file),
  );
  const pruned = new Set();
  const pruneFile = (file, rel) => {
    if (protectedFiles.has(rel) || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
    if (apply) unlinkSync(file);
    pruned.add(rel);
  };
  try {
    pruneFile(join(dir, "gallery.png"), "gallery.png");
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory() || !/^r\d+$/.test(ent.name)) continue;
      const round = join(dir, ent.name);
      if (!generatedDir(round)) continue;
      for (const entFile of readdirSync(round, { withFileTypes: true })) {
        if (entFile.isFile()) pruneFile(join(round, entFile.name), `${ent.name}/${entFile.name}`);
      }
      if (apply && !readdirSync(round).length) rmdirSync(round);
    }
  } finally {
    if (apply && manifest) {
      const entries = manifest.entries.filter((e) => e && pruned.has(e.file) && e.pruned !== true);
      if (entries.length) {
        for (const e of entries) e.pruned = true;
        writeJsonAtomic(manifestPath, manifest);
      }
    }
  }
  if (!pruned.size) return { action: "kept", reason: "no-prunable-files" };
  return { action: apply ? "pruned" : "would-prune", reason: null, files: pruned.size };
}

const SCRATCH_USED_BY_MAX = 20;

/** Cap `usedBy` at `max` entries without dropping any live/revivable holder (idea-2463). Fails closed if the roster is unreadable. */
function trimUsedBy(ids, { now = Date.now(), max = SCRATCH_USED_BY_MAX } = {}) {
  if (ids.length <= max) return ids;
  let live = null;
  try {
    const home = runnerHome();
    if (!isForbiddenRealHome(home)) {
      live = new Set(liveAgentIds(listRunnerAgentsSync({ requireComplete: true }), { now }));
    }
  } catch {
    live = null;
  }
  if (!live) return ids;
  const keepLive = ids.filter((id) => live.has(id));
  if (keepLive.length >= max) return keepLive;
  const dead = ids.filter((id) => !live.has(id));
  const keepDead = new Set(dead.slice(-(max - keepLive.length)));
  return ids.filter((id) => live.has(id) || keepDead.has(id));
}

/** Agent IDs recorded as creator or subsequent users of a scratch unit (idea-2463). */
export function scratchHolderIds(rec) {
  const out = [];
  const add = (v) => {
    const s = typeof v === "string" ? v.trim() : "";
    if (s && !out.includes(s)) out.push(s);
  };
  add(rec?.createdBy);
  if (Array.isArray(rec?.usedBy)) {
    for (const u of rec.usedBy) add(u);
  }
  return out;
}

/**
 * idea-3793 M1: re-read a scratch record under the runner lock right before removal so a late holder claim
 * (createLocalScratch does not take the runner lock) or an unreadable/changed record keeps the folder.
 * Returns a keep reason string, or null when safe to remove.
 */
export function recheckScratchRecordForRemoval(
  rec,
  { knownHolderIds = scratchHolderIds(rec), readLiveIds = null, now = Date.now(), idleMs = sweepIdleWorkerMs() } = {},
) {
  if (!rec?.file) return null;
  const lockedRec = readScratchRecordFile(rec.file, rec);
  if (lockedRec.error) return "record-unreadable";
  if (lockedRec.branch !== rec.branch) return "record-changed";
  const added = scratchHolderIds(lockedRec).filter((id) => !knownHolderIds.includes(id));
  if (!added.length) return null;
  let idsNow = null;
  if (typeof readLiveIds === "function") {
    try {
      const raw = readLiveIds();
      idsNow = raw instanceof Set ? raw : Array.isArray(raw) ? new Set(raw) : null;
    } catch {
      idsNow = null;
    }
  } else {
    try {
      const home = runnerHome();
      if (!isForbiddenRealHome(home)) {
        idsNow = new Set(sweepLiveAgentIds(listRunnerAgentsSync({ requireComplete: true }), { now, idleMs }));
      }
    } catch {
      idsNow = null;
    }
  }
  if (!idsNow) return "live-creator-unknown";
  if (added.some((id) => idsNow.has(id))) return "live-creator";
  return null;
}

/**
 * Sweep managed scratch (idea-2040). The caller holds the sanctuary sweep lock on apply. Options:
 *   root            scratch root (resolveManagedScratchRoot()).
 *   apply           false (default): report only.
 *   creatorCwds     optional Map of agent id to cwd to resolve legacy review sources.
 *   liveCwds        live agents' cwds; required to apply (null keeps every dir: "live-cwd-unknown").
 *   liveAgentIds    live agent IDs for scratch holder checks (sweepLiveAgentIds(agents); cwd holds still use the full
 *                   liveAgentCwds set); omitted falls back to reading the complete runner roster lazily when a record names
 *                   a creator/user; null/unreadable fails closed ("live-creator-unknown").
 *   refreshLiveAgentIds optional () => ids | null, re-read right before each removal when a record names a creator/user.
 *   generatedRepos  repositories whose generated units are considered by the same merge filter.
 *   only            optional (record) => bool: the auto-sweep's merged-unit candidate filter.
 *   reportTtl       report local TTL candidates independently of `only`. Defaults to true on an unfiltered sweep.
 *   refreshLiveCwds optional () => cwds | null, re-read right before each removal (null/throw keeps it). The repo's
 *                   worktree list and the unit's sanctuary path are re-checked there too, with or without it.
 *   heartbeat       optional sweep-lock beat; false before a removal keeps it ("sweep-lock-lost").
 *   holdersOf       (realDir) => pids[] | null (defaultHoldersOf); a hit keeps ("open-handle"), null keeps ("open-handle-unknown").
 *   sizeOf          (realDir) => { bytes, capped } (scratchDirBytes).
 *   freshGraceMs    a record younger than this is kept ("fresh"), FRESH_GRACE_MS.
 *   dryRunGoneBranches  optional Set of branches whose worktree the same dry run would remove: a dry run reports their
 *                   scratch as it would be judged after that removal. Ignored on apply (the worktree must really be gone).
 *   dryRunGonePaths     exact paths instead of branch names for a scoped preview.
 *   purgeOldTrash      false for a scoped apply that authorizes only the selected paths.
 *   guardRemoval      scoped sweep wrapper (row, record, remove) => result. Its dry run probes open handles too.
 * Returns { root, apply, results, remote, trashPurged }: `results` judge forge dirs (and remote records that failed a
 * forge-side check); `remote` lists remote records that passed every forge-side check, for sweepRemoteScratch.
 */
export function sweepScratch({
  root = resolveManagedScratchRoot(),
  apply = false,
  liveCwds,
  liveAgentIds: liveIdsArg = undefined,
  creatorCwds = null,
  git = defaultGit,
  only = null,
  reportTtl = !only,
  refreshLiveCwds = null,
  refreshLiveAgentIds = null,
  heartbeat = null,
  holdersOf = defaultHoldersOf,
  sizeOf = (d) => scratchDirBytes(d),
  freshGraceMs = FRESH_GRACE_MS,
  now = Date.now(),
  dryRunGoneBranches = null,
  dryRunGonePaths = null,
  purgeOldTrash = true,
  guardRemoval = null,
  generatedRepos = [],
  worktreeRoot = resolveManagedWorktreeRoot(),
  idleMs = sweepIdleWorkerMs(),
} = {}) {
  const wtRootAbs = worktreeRoot ? resolve(worktreeRoot) : null;
  const assumeGone = !apply && dryRunGoneBranches instanceof Set ? dryRunGoneBranches : null;
  const rootAbs = resolve(root);
  if (isForbiddenRealHome(rootAbs)) return { root: rootAbs, apply, skipped: "test-real-home", results: [], remote: [], trashPurged: 0 };
  const rootR = existsSync(rootAbs) ? realpathSync.native(rootAbs) : null;
  const liveKnown = Array.isArray(liveCwds);
  const readLiveIdsFromRunner = () => {
    try {
      const home = runnerHome();
      if (isForbiddenRealHome(home)) return null;
      return new Set(sweepLiveAgentIds(listRunnerAgentsSync({ requireComplete: true }), { now, idleMs }));
    } catch {
      return null;
    }
  };
  let liveIdsLoaded = false;
  let liveIdsCache = null;
  const getLiveIds = () => {
    if (!liveIdsLoaded) {
      liveIdsLoaded = true;
      if (Array.isArray(liveIdsArg)) liveIdsCache = new Set(liveIdsArg);
      else if (liveIdsArg instanceof Set) liveIdsCache = liveIdsArg;
      else if (liveIdsArg !== undefined) liveIdsCache = null;
      else liveIdsCache = readLiveIdsFromRunner();
    }
    return liveIdsCache;
  };
  const cache = new Map();
  const results = [];
  const remote = [];
  const trashPurged = rootR && apply && liveKnown && purgeOldTrash ? purgeTrash(rootR) : 0;
  const records = rootR ? readScratchRecords(rootR) : [];
  const collisions = remoteCaseCollisions(records); // over every record, before `only` narrows them
  function* candidates() {
    for (const rec of records) yield { rec };
    if (generatedRepos.length) {
      for (const rec of generatedRecords(generatedRepos, records)) yield { rec, generated: true };
    }
    if (rootR && reportTtl) {
      const registered = new Set(records.filter((r) => r.host === LOCAL_HOST).map((r) => `${r.project}/${r.unit}`));
      for (const rec of markedLocalUnits(rootR)) {
        if (!registered.has(`${rec.project}/${rec.unit}`)) yield { rec, unregistered: true };
      }
    }
  }
  for (const { rec, generated, unregistered } of candidates()) {
    const selected = !unregistered && (!only || (!rec.error && only(rec)));
    const ttl = reportTtl && !generated && !rec.error && rec.host === LOCAL_HOST;
    if (!selected && !ttl) continue;
    if (heartbeat) heartbeat();
    const r = { host: rec.host, project: rec.project, unit: rec.unit, branch: rec.branch ?? null, path: rec.path ?? null };
    if (generated) r.lane = rec.lane;
    const keep = (reason) => Object.assign(r, { action: "kept", reason });
    judge();
    if (selected || r.action === "ttl-eligible") results.push(r);

    function holderReason(dir, reportOnly) {
      try {
        const holders = holdersOf(dir, { reportOnly });
        if (!Array.isArray(holders)) return "open-handle-unknown";
        if (!holders.length) return null;
        if (!reportOnly) r.holders = holders.slice(0, 5);
        return "open-handle";
      } catch {
        return "open-handle-unknown";
      }
    }

    function judgeTtl(real, unitWt, recordTime, review = null) {
      try {
        if (!Number.isFinite(freshGraceMs) || (rec.branchSince != null && !Number.isFinite(Date.parse(rec.branchSince)))) return;
        if (scratchRegistryEntry(rootR, rec) !== !unregistered) return;
        const stat = lstatSync(real);
        if (!stat.isDirectory() || now - Math.max(stat.mtimeMs, stat.ctimeMs) <= SCRATCH_TTL_MS) return;
        if (!review && !unregistered && !scratchBranchMissing(rec, { git, cache })) return;
        // A rename can preserve mtime, and a file edit can leave the parent unchanged. Check both timestamps
        // throughout the tree without following links. A partial walk cannot establish age.
        const { bytes, capped, newestActivityMs } = scratchDirBytes(real, { withActivity: true });
        const ageMs = now - Math.max(recordTime, newestActivityMs);
        if (!Number.isFinite(newestActivityMs) || !Number.isFinite(ageMs) || ageMs < freshGraceMs || ageMs <= SCRATCH_TTL_MS) return;
        if (!liveKnown || !liveCwds.every((cwd) => typeof cwd === "string" && isAbsolute(cwd))) return;
        const holders = scratchHolderIds(rec);
        if (holders.length) {
          const ids = getLiveIds();
          if (!ids || holders.some((id) => ids.has(id))) return;
        }
        if (unitWt && lstatSync(unitWt, { throwIfNoEntry: false })) return;
        if (!unregistered) {
          const { worktrees } = repoContext(cache, rec.repoRoot, git);
          if (!worktrees?.length) return;
          if (worktrees.some((w) => w.branch === rec.branch || (review && w.branch === review.source) || basename(w.path) === rec.unit)) return;
        }
        const dirt = scratchDirt(real, { git, review: !!review });
        if (dirt.dirty) {
          if (review) keep(dirt.reason);
          return;
        }
        if (holderReason(real, true)) return;
        const reason = review?.reason ?? (unregistered ? "unregistered" : "branch-missing");
        Object.assign(r, { action: "ttl-eligible", reason, ageMs, bytes, capped });
      } catch {
        // An incomplete probe cannot establish TTL eligibility.
      }
    }

    function judge() {
      if (rec.error) return keep("record-unreadable");
      const isLocal = rec.host === LOCAL_HOST;
      if (!isLocal && collisions.has(`${rec.host}/${rec.project}/${rec.unit}`.toLowerCase())) return keep("case-collision");
      let real = null;
      if (generated) {
        if (!generatedDir(rec.path)) return keep("escape");
        real = rec.path;
      } else if (isLocal) {
        const expect = join(rootR, rec.project, rec.unit);
        try {
          real = assertManagedScratchPath(expect, rootR).real;
        } catch (e) {
          if (e?.code === "ENOENT" && selected) {
            // The dir is gone (removed by hand): only the record is left. Dropped on apply.
            Object.assign(r, { action: "gone", reason: null });
            if (apply && liveKnown) dropRecord(rec);
            return;
          }
          return keep("escape");
        }
        r.path = real;
        if (selected) Object.assign(r, sizeOf(real));
      }
      const pinReason = () => {
        try {
          return lstatSync(join(real, SCRATCH_KEEP_MARKER), { throwIfNoEntry: false }) ? "pinned" : null;
        } catch {
          return "pin-unknown";
        }
      };
      const pin = real && !generated && pinReason();
      if (pin) return keep(pin);
      if (real && liveKnown && cwdHoldsWorktree(real, liveCwds)) return keep("live-cwd");
      // idea-2040 fix H4: the unit is live while a live agent's cwd is in its sanctuary worktree path, whatever branch
      // that worktree is on now (local and remote records alike).
      const unitWt = wtRootAbs ? join(wtRootAbs, rec.project, rec.unit) : null;
      if (liveKnown && unitWt && cwdHoldsWorktree(unitWt, liveCwds)) return keep("live-cwd");
      // idea-2463: a live/revivable agent that created or reused this scratch dir keeps it even when its cwd is elsewhere.
      const holderIds = !generated ? scratchHolderIds(rec) : [];
      if (holderIds.length) {
        const ids = getLiveIds();
        if (!ids) {
          if (apply || !isLocal) return keep("live-creator-unknown");
        } else if (holderIds.some((id) => ids.has(id))) {
          return keep("live-creator");
        }
      }
      const t = unregistered ? -Infinity : createdAtMs(rec);
      if (!generated) {
        if (!unregistered && !Number.isFinite(t)) return keep("record-unreadable");
        if (now - t < freshGraceMs) return keep("fresh");
      }
      if (isLocal && !generated && !unregistered && isReviewScratch(rec.unit)) {
        keep("review-ttl");
        if (!ttl) return;
        const state = reviewState(rec, { git, cache, creatorCwds, worktreeRoot: wtRootAbs });
        r.source = state.source;
        if (!state.done) return keep(state.reason);
        return judgeTtl(real, unitWt, t, state);
      }
      if (!selected) return judgeTtl(real, unitWt, t);
      const m = scratchMergedState(rec, { git, cache });
      Object.assign(r, { merged: m.merged, mergedBy: m.how ?? null });
      if (ttl && m.reason === "branch-missing") {
        // TTL augments the sweep report. A failed probe leaves the normal terminal outcome intact.
        keep(m.reason);
        return judgeTtl(real, unitWt, t);
      }
      if (m.merged !== true) return keep(m.reason ?? "unmerged");
      // A branch never committed on (created at the default tip) is "merged" by ancestry alone: not done.
      if (branchHasOwnCommit(rec.repoRoot, rec.branch, { git }) !== true) return keep("no-own-commit");
      // W1 keeps a unit's worktree until it is merged, clean and free of live/held cwds: while it stands, so does its scratch.
      const wts = m.ctx?.worktrees;
      if (!Array.isArray(wts)) return keep("worktrees-unknown");
      // H4: any worktree on the recorded branch, at the unit's sanctuary path or in a folder named for the unit keeps it,
      // whatever branch it is on; so does anything left at the sanctuary path that git does not list.
      const atUnit = (w) => w.branch === rec.branch || basename(String(w.path ?? "")) === rec.unit || (unitWt && keyOf(w.path) === keyOf(unitWt));
      const goneInPreview = (w) => !apply && (dryRunGonePaths?.has(w.path) || (w.branch && assumeGone?.has(w.branch)));
      if (wts.some((w) => atUnit(w) && !goneInPreview(w))) return keep("worktree-present");
      const dryGone = wts.some((w) => unitWt && keyOf(w.path) === keyOf(unitWt) && goneInPreview(w));
      if (unitWt && !dryGone && existsSync(unitWt)) return keep("worktree-present");
      if (!isLocal) {
        // Pinned/dirty/open-handle and the removal itself are judged on the host (sweepRemoteScratch).
        Object.assign(r, { action: "remote-check", reason: null });
        remote.push({ ...rec });
        return;
      }
      const latePin = pinReason();
      if (latePin) return keep(latePin);
      if (!generated) {
        const dirt = scratchDirt(real, { git });
        if (dirt.dirty) {
          Object.assign(r, { merged: false, mergedBy: null });
          return keep(dirt.reason);
        }
      }
      if (guardRemoval) r.head = m.tip;
      if (!apply) {
        if (generated) return Object.assign(r, pruneGeneratedUnit(real, false));
        if (guardRemoval) {
          const held = holderReason(real, false);
          if (held) return keep(held);
        }
        r.action = "would-remove";
        if (!liveKnown || (holderIds.length && !getLiveIds())) r.liveCheck = "unknown";
        return;
      }
      if (!liveKnown) return keep("live-cwd-unknown");
      if (heartbeat && !heartbeat()) return keep("sweep-lock-lost");
      if (refreshLiveCwds) {
        let fresh;
        try {
          fresh = refreshLiveCwds();
        } catch {
          fresh = null;
        }
        if (!Array.isArray(fresh)) return keep("live-cwd-unknown");
        if (cwdHoldsWorktree(real, fresh) || (unitWt && cwdHoldsWorktree(unitWt, fresh))) return keep("live-cwd");
      }
      // idea-3793 L1: re-read the scratch record right before removal so a holder added after the initial scan still protects the folder.
      let latestRec = rec;
      let latestHolderIds = holderIds;
      if (!generated && !unregistered && rec.file) {
        const freshRec = readScratchRecordFile(rec.file, rec);
        if (freshRec.error) return keep("record-unreadable");
        if (freshRec.branch !== rec.branch) return keep("record-changed");
        latestRec = freshRec;
        latestHolderIds = [...new Set([...holderIds, ...scratchHolderIds(freshRec)])];
      }
      if (latestHolderIds.length) {
        let freshIds = null;
        if (refreshLiveAgentIds) {
          try {
            const got = refreshLiveAgentIds();
            freshIds = Array.isArray(got) ? new Set(got) : got instanceof Set ? got : null;
          } catch {
            freshIds = null;
          }
        } else if (liveIdsArg !== undefined) {
          freshIds = getLiveIds();
        } else {
          freshIds = readLiveIdsFromRunner();
        }
        if (!freshIds) return keep("live-creator-unknown");
        if (latestHolderIds.some((id) => freshIds.has(id))) return keep("live-creator");
      }
      // Review rn-7d380052aabd L3: "worktree present" again right before removal, from a fresh worktree list (the one
      // above was read once per repo, before the worktree sweep and the other records): a unit re-created since keeps it.
      let wtsNow;
      try {
        wtsNow = listRepoWorktrees(rec.repoRoot, { git });
      } catch {
        wtsNow = null;
      }
      if (!Array.isArray(wtsNow)) return keep("worktrees-unknown");
      if (wtsNow.some(atUnit) || (unitWt && existsSync(unitWt))) return keep("worktree-present");
      const held = holderReason(real, false);
      if (held) return keep(held);
      if (generated) {
        try {
          if (!generatedDir(real)) return keep("escape");
          const finalPin = pinReason();
          if (finalPin) return keep(finalPin);
          return Object.assign(r, pruneGeneratedUnit(real, true));
        } catch (e) {
          return keep(`prune-failed (${errCode(e)})`);
        }
      }
      // Re-check the path right before the rename: a link swapped in since the first check refuses the removal.
      try {
        assertManagedScratchPath(real, rootR);
      } catch {
        return keep("escape");
      }
      const remove = (onBeat = null) => {
        const finalPin = pinReason();
        return finalPin ? { action: "kept", reason: finalPin } : removeLocalUnit(real, rootR, rec.project, rec.unit, onBeat);
      };
      // idea-3793 L2: when no outer guardRemoval holds the runner lock, take lockUnusedWorktree here so the delete step
      // always checks a fresh complete roster under the runner create/unarchive lock.
      const removeLocked = () => {
        const guard = lockUnusedWorktree(real, {
          alsoHold: unitWt ? [unitWt] : [],
          alsoHoldAgentIds: latestHolderIds,
          pick: (agents) => liveAgentCwds(agents, { now }),
          pickIds: (agents) => sweepLiveAgentIds(agents, { now, idleMs }),
        });
        if (guard.reason) {
          return guard.holdingAgentIds?.length
            ? { action: "kept", reason: guard.reason, holders: guard.holdingAgentIds }
            : { action: "kept", reason: guard.reason };
        }
        try {
          if (!unregistered && rec.file) {
            const recReason = recheckScratchRecordForRemoval(rec, {
              knownHolderIds: latestHolderIds,
              readLiveIds: readLiveIdsFromRunner,
            });
            if (recReason) return { action: "kept", reason: recReason };
          }
          return remove(() => guard.release.beat?.(false));
        } finally {
          guard.release();
        }
      };
      const res = guardRemoval ? guardRemoval(r, latestRec, remove) : removeLocked();
      Object.assign(r, res);
      if (res.action !== "kept") dropRecord(rec);
    }
  }
  return { root: rootR ?? rootAbs, apply, results, remote, trashPurged };
}

// The PowerShell size walk (list + sweep): `Measure-VsSize <dir>` returns @(bytes, capped); links are never entered.
const PS_MEASURE = `function Measure-VsSize([string]$Sd){$sc=0;$sb=[long]0;$sq=New-VsQ;$sq.Enqueue($Sd);while($sq.Count -gt 0){$sr=$sq.Dequeue();foreach($sf in [IO.Directory]::GetFiles($sr)){$sc++;$sb+=(New-Object IO.FileInfo $sf).Length;if($sc -gt ${SCRATCH_SIZE_MAX_ENTRIES}){return @($sb,$true)}};foreach($ss in [IO.Directory]::GetDirectories($sr)){if(-not(Test-VsLink $ss)){$sq.Enqueue($ss)}}};@($sb,$false)}`;

// The PowerShell dirt check, the same rules as scratchDirt on forge (H2/H3): every level of the unit dir (links never
// entered; more than SCRATCH_DIRT_MAX_DIRS dirs = 'scan-capped', kept), and in each git checkout found: uncommitted or
// untracked changes, commits on no remote (branches and HEAD, so a detached HEAD counts) and a stash. core.longpaths=true
// so a long untracked path does not read as clean. Returns the keep reason, or $null when clean. Dirs named in
// SCRATCH_DIRT_SHALLOW_DIRS (case-insensitive) are only checked for a `.git` directly inside (Test-VsRepoDirt), never entered.
// Test-VsRepoDirt runs on every dir it reaches: no .git returns $null, unless the dir is a git dir (bare/mirror clone:
// HEAD, objects and refs), which keeps the unit as 'bare-repo'.
const PS_DIRT = [
  "function Test-VsRepoDirt([string]$Rd){",
  "if(-not(Test-VsAt $Rd '.git')){if((Test-VsAt $Rd 'HEAD') -and (Test-VsAt $Rd 'objects') -and (Test-VsAt $Rd 'refs')){return 'bare-repo'};return}",
  "if(-not(Get-Command git -ErrorAction SilentlyContinue)){return 'unreadable'}",
  "$ga=@('-c','core.longpaths=true','-C',$Rd)",
  "$ro=& git @ga status --porcelain 2>$null;if($LASTEXITCODE -ne 0){return 'unreadable'};if($ro){return 'dirty'}",
  "$rr=@('--branches');$null=& git @ga rev-parse --verify --quiet HEAD 2>$null;if($LASTEXITCODE -eq 0){$rr+='HEAD'}",
  "$ro=& git @ga log @rr --not --remotes --max-count=1 '--format=%H' 2>$null;if($LASTEXITCODE -ne 0){return 'unreadable'};if($ro){return 'unpushed'}",
  "$ro=& git @ga for-each-ref --count=1 '--format=%(objectname)' refs/stash 2>$null;if($LASTEXITCODE -ne 0){return 'unreadable'};if($ro){return 'stashed'}",
  "}",
  "function Get-VsDirt([string]$Dd){",
  "$ErrorActionPreference='Continue'",
  `$dw=@(${SCRATCH_DIRT_SHALLOW_DIRS.map((n) => `'${n}'`).join(",")})`,
  "$dirtSeen=0;$dq=New-VsQ;$dq.Enqueue($Dd)",
  "while($dq.Count -gt 0){",
  "$dc=$dq.Dequeue();$dirtSeen++",
  `if($dirtSeen -gt ${SCRATCH_DIRT_MAX_DIRS}){return 'scan-capped'}`,
  "$dy=Test-VsRepoDirt $dc;if($dy){return $dy}",
  "try{$ds=[IO.Directory]::GetDirectories($dc)}catch{return 'unreadable'}",
  "foreach($db in $ds){",
  "$dm=[IO.Path]::GetFileName($db)",
  "if($dm -eq '.git' -or (Test-VsLink $db)){continue}",
  "if($dw -contains $dm){try{$null=[IO.Directory]::GetFileSystemEntries($db,'.git')}catch{return 'unreadable'};$dy=Test-VsRepoDirt $db;if($dy){return $dy};continue}",
  "$dq.Enqueue($db)",
  "}}}",
].join("\n");

/** `Format-VsError $_`: a row reason `remote-error: <message>` (whitespace folded, first 300 chars), so a failure shows why. */
const PS_FORMAT_ERROR = "function Format-VsError($Er){$et=(''+$Er.Exception.Message) -replace '\\s+',' ';if($et.Length -gt 300){$et=$et.Substring(0,300)};'remote-error: '+$et}";
const PS_ERROR_REASON = "(Format-VsError $_)";

/**
 * PowerShell for one host: per unit, check (escape, marked project, pinned, dirty/unpushed/stashed clone at any depth) and
 * size; with `apply`, rename into `.trash` (fails on an open handle) and delete without following links.
 */
export function buildRemoteScratchSweepScript(units, { apply = false } = {}) {
  const list = units.map((x) => `'${scratchNameOf(x.project, "project")}/${scratchNameOf(x.unit, "unit")}'`).join(",");
  // Write-VsRow reads $vsProject $vsUnit $vsBytes $vsCapped from the loop's scope (PowerShell dynamic scoping).
  return [
    ...PS_HEAD,
    "function Test-VsAt($Pa,$Pb){Test-Path -LiteralPath (Join-Path $Pa $Pb)}",
    "function New-VsQ{New-Object 'Collections.Generic.Queue[string]'}",
    `$vsApply=${apply ? "$true" : "$false"}`,
    `$vsUnits=@(${list})`,
    "function Write-VsRow([string]$Ra,$Re){'VS-SCRATCH '+(@{project=$vsProject;unit=$vsUnit;action=$Ra;reason=$Re;bytes=$vsBytes;capped=$vsCapped}|ConvertTo-Json -Compress)}",
    PS_FORMAT_ERROR,
    PS_MEASURE,
    PS_DIRT,
    "foreach($vp in $vsUnits){",
    "$vsProject,$vsUnit=$vp.Split('/');$vsBytes=0;$vsCapped=$false",
    "$pj=Join-Path $vsRoot $vsProject;$ud=Join-Path $pj $vsUnit",
    "try{",
    "if(-not(Test-Path -LiteralPath $ud)){Write-VsRow 'gone';continue}",
    "$vf=[IO.Path]::GetFullPath($ud)",
    "if((Test-VsLink $pj) -or (Test-VsLink $vf) -or -not $vf.StartsWith($vsRoot+$vsSep,[StringComparison]::OrdinalIgnoreCase)){Write-VsRow 'kept' 'escape';continue}",
    `if(-not(Test-VsAt $pj '${SCRATCH_MANAGED_MARKER}')){Write-VsRow 'kept' 'unmanaged';continue}`,
    "$vsBytes,$vsCapped=Measure-VsSize $vf",
    `if(Test-VsAt $vf '${SCRATCH_KEEP_MARKER}'){Write-VsRow 'kept' 'pinned';continue}`,
    "$vd=Get-VsDirt $vf;if($vd){Write-VsRow 'kept' $vd;continue}",
    "if(-not $vsApply){Write-VsRow 'would-remove';continue}",
    `$vt=Join-Path $vsRoot '${SCRATCH_TRASH_DIR}'`,
    "if(-not(Test-Path -LiteralPath $vt)){$null=[IO.Directory]::CreateDirectory($vt)}",
    "if(Test-VsLink $vt){Write-VsRow 'kept' 'trash-unusable';continue}",
    "$vx=Join-Path $vt ($vsProject+'--'+$vsUnit+'--'+[guid]::NewGuid().ToString('N').Substring(0,8))",
    "try{[IO.Directory]::Move($vf,$vx)}catch{Write-VsRow 'kept' 'open-handle';continue}",
    "try{$lq=New-VsQ;$lq.Enqueue($vx);while($lq.Count -gt 0){$lc=$lq.Dequeue();foreach($lf in [IO.Directory]::GetFiles($lc)){if(-not(Test-VsLink $lf)){[IO.File]::SetAttributes($lf,'Normal')}};foreach($lb in [IO.Directory]::GetDirectories($lc)){if(Test-VsLink $lb){[IO.Directory]::Delete($lb,$false)}else{$lq.Enqueue($lb)}}};[IO.Directory]::Delete($vx,$true);Write-VsRow 'removed'}catch{Write-VsRow 'trashed' 'trash-partial'}",
    `}catch{Write-VsRow 'kept' ${PS_ERROR_REASON}}}`,
  ].join("\n");
}

/** Parse `VS-SCRATCH {json}` lines into Map("<project>/<unit>" -> row). */
export function parseRemoteScratchLines(stdout) {
  const out = new Map();
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("VS-SCRATCH {")) continue;
    try {
      const o = JSON.parse(s.slice("VS-SCRATCH ".length));
      if (o && typeof o.project === "string" && typeof o.unit === "string") out.set(`${o.project}/${o.unit}`, o);
    } catch {}
  }
  return out;
}

function batches(units, make) {
  const out = [];
  let cur = [];
  for (const u of units) {
    const next = [...cur, u];
    if (cur.length && (next.length > REMOTE_SCRATCH_BATCH || !remoteScriptFits(make(next)))) {
      out.push(cur);
      cur = [u];
    } else cur = next;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * The remote half of a sweep (idea-2040): `candidates` are remote records that passed every forge-side check
 * (sweepScratch().remote). One `vs remote` call per batch per host; the host re-checks the path (no junction, inside
 * vs-scratch, marked project), pinned, dirty/unpushed clones and an open handle (the rename fails), then removes on apply.
 * A busy or unreachable host keeps every unit of the batch. The caller holds the sweep lock on apply. Async.
 */
export async function sweepRemoteScratch({ candidates = [], apply = false, runPs = defaultRunRemotePs, heartbeat = null } = {}) {
  const results = [];
  const byHost = new Map();
  for (const c of candidates) {
    if (!byHost.has(c.host)) byHost.set(c.host, []);
    byHost.get(c.host).push(c);
  }
  for (const [host, recs] of byHost) {
    for (const batch of batches(recs, (b) => buildRemoteScratchSweepScript(b, { apply }))) {
      const base = (rec) => ({ host, project: rec.project, unit: rec.unit, branch: rec.branch, path: rec.path ?? null, merged: true });
      if (apply && heartbeat && !heartbeat()) {
        for (const rec of batch) results.push({ ...base(rec), action: "kept", reason: "sweep-lock-lost" });
        continue;
      }
      const script = buildRemoteScratchSweepScript(batch, { apply });
      if (!remoteScriptFits(script)) {
        for (const rec of batch) results.push({ ...base(rec), action: "kept", reason: "remote-script-too-long" });
        continue;
      }
      let res;
      try {
        res = await runPs(host, script, { timeoutSec: REMOTE_SCRATCH_TIMEOUT_SEC });
      } catch {
        res = { exitCode: 255, stdout: "" };
      }
      const rows = parseRemoteScratchLines(res?.stdout);
      for (const rec of batch) {
        const row = rows.get(`${rec.project}/${rec.unit}`);
        if (!row) {
          results.push({ ...base(rec), action: "kept", reason: res?.exitCode === 75 ? "remote-busy" : "remote-unreachable" });
          continue;
        }
        const r = { ...base(rec), action: row.action, reason: row.reason ?? null, bytes: Number(row.bytes) || 0, capped: Boolean(row.capped) };
        if (!apply && (r.action === "removed" || r.action === "trashed")) Object.assign(r, { action: "kept", reason: "unexpected-remote-removal" });
        if (apply && (r.action === "removed" || r.action === "trashed" || r.action === "gone")) dropRecord(rec);
        results.push(r);
      }
    }
  }
  return { apply, results };
}

/**
 * Forge-side re-judgement of remote records named by `keys` ("<host>/<project>/<unit>"), report only: { results, remote }.
 * `liveCwds` (the roster's cwds) is required: a live cwd in the unit's sanctuary worktree keeps its remote dir (H4); null
 * keeps every key ("live-cwd-unknown"). Plain data in and out.
 */
export function judgeRemoteScratch({ root = resolveManagedScratchRoot(), keys = [], liveCwds = null, liveAgentIds: liveIdsArg = undefined, git = defaultGit, freshGraceMs = FRESH_GRACE_MS, now = Date.now(), heartbeat = null, worktreeRoot = resolveManagedWorktreeRoot() } = {}) {
  const want = new Set(keys);
  if (!Array.isArray(liveCwds)) {
    return {
      results: [...want].map((k) => {
        const [host, project, unit] = String(k).split("/");
        return { host, project, unit, action: "kept", reason: "live-cwd-unknown" };
      }),
      remote: [],
    };
  }
  const res = sweepScratch({ root, apply: false, liveCwds, liveAgentIds: liveIdsArg, git, freshGraceMs, now, heartbeat, worktreeRoot, only: (r) => r.host !== LOCAL_HOST && want.has(`${r.host}/${r.project}/${r.unit}`) });
  return { results: res.results, remote: res.remote };
}

/**
 * The remote phase after a forge sweep (`vs worktree sweep`, the auto-sweep): `candidates` = sweepScratch().remote.
 * Dry run: one report call per batch, no lock. Apply: takes the sanctuary sweep lock (busy = every candidate kept),
 * re-judges the candidates on forge under it (merged, own commit, no worktree, no live cwd in the unit's worktree path,
 * fresh), then removes on the host. Apply needs `liveCwds` (the roster's cwds): null keeps every candidate. Async.
 */
export async function sweepRemoteScratchPhase({
  candidates = [],
  apply = false,
  root = resolveManagedScratchRoot(),
  lockRoot = resolveManagedWorktreeRoot(),
  runPs = defaultRunRemotePs,
  git = defaultGit,
  acquire = (r) => acquireSweepLock(r),
  freshGraceMs = FRESH_GRACE_MS,
  now = Date.now(),
  judge = null,
  liveCwds = null,
  liveAgentIds: liveIdsArg = undefined,
  worktreeRoot = resolveManagedWorktreeRoot(),
} = {}) {
  const remote = (candidates ?? []).filter((c) => c && c.host !== LOCAL_HOST);
  if (!remote.length) return { apply, results: [] };
  if (!apply) return sweepRemoteScratch({ candidates: remote, apply: false, runPs });
  if (!Array.isArray(liveCwds)) {
    return { apply, results: remote.map((c) => ({ host: c.host, project: c.project, unit: c.unit, branch: c.branch ?? null, action: "kept", reason: "live-cwd-unknown" })) };
  }
  let release = null;
  try {
    release = acquire(lockRoot);
  } catch {}
  if (!release) {
    return { apply, busy: true, results: remote.map((c) => ({ host: c.host, project: c.project, unit: c.unit, branch: c.branch ?? null, action: "kept", reason: "sweep-busy" })) };
  }
  try {
    const keys = remote.map((c) => `${c.host}/${c.project}/${c.unit}`);
    // `judge(keys)` lets the server run the forge re-check in its worker thread; default in-process (judgeRemoteScratch).
    let again = null;
    try {
      again = judge ? await judge(keys, liveCwds, liveIdsArg) : judgeRemoteScratch({ root, keys, liveCwds, liveAgentIds: liveIdsArg, git, freshGraceMs, now, heartbeat: release.beat, worktreeRoot });
    } catch {}
    if (!Array.isArray(again?.results) || !Array.isArray(again?.remote)) {
      return { apply, results: remote.map((c) => ({ host: c.host, project: c.project, unit: c.unit, branch: c.branch ?? null, action: "kept", reason: "rejudge-failed" })) };
    }
    const kept = again.results.filter((r) => r.action !== "remote-check");
    const res = await sweepRemoteScratch({ candidates: again.remote, apply: true, runPs, heartbeat: release.beat });
    return { apply, results: [...kept, ...res.results] };
  } finally {
    release();
  }
}

// ── list ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

const SCRATCH_LIST_BUDGET_MS = 30_000;
const SCRATCH_LIST_ENTRY_GIT_MS = 5_000;

function scratchListBudget(git, clock, deadline) {
  const step = { deadline, timedOut: false };
  const boundedGit = stepGit(
    (args, cwd, opts) => git(args, cwd, { ...opts, hardTimeout: true, env: { ...opts.env, GIT_NO_LAZY_FETCH: "1" } }),
    step,
    clock,
  );
  return {
    git: boundedGit,
    get expired() { return step.timedOut || clock() >= deadline; },
    forEntry() {
      const entryDeadline = clock() + SCRATCH_LIST_ENTRY_GIT_MS;
      // The tighter deadline determines whether a timeout stops this entry or the whole list.
      return entryDeadline < deadline ? scratchListBudget(git, clock, entryDeadline) : this;
    },
  };
}

function setListMergedState(row, budget, rec, cache, lookup) {
  let state = { merged: null, mergedNote: "list-timeout" };
  if (!budget.expired) {
    const entry = budget.forEntry();
    const repoKey = rec.repoRoot ? keyOf(rec.repoRoot) : null;
    const hadContext = cache.has(repoKey);
    const result = lookup(entry.git);
    if (entry.expired || budget.expired) {
      // An interrupted lookup may have cached an incomplete default branch or worktree list.
      if (!hadContext) cache.delete(repoKey);
      if (!budget.expired) state = { merged: null, mergedBy: null, mergedNote: "git-timeout" };
    } else {
      state = result;
    }
  }
  Object.assign(row, state);
}

function listMergedState(rec, git, cache) {
  const m = scratchMergedState(rec, { git, cache, fetch: false });
  return { merged: m.merged, mergedBy: m.how ?? null, ...(m.merged === null ? { mergedNote: m.reason } : {}) };
}

/**
 * `vs scratch list` (forge): every record plus unregistered unit dirs of marked projects, with size (capped walk) and
 * merged state (true | false | null = unknown). Sorted biggest first.
 */
export function listLocalScratch({
  root = resolveManagedScratchRoot(), creatorCwds = null, worktreeRoot = resolveManagedWorktreeRoot(),
  git = defaultGit, sizeOf = scratchDirBytes, merged = true, clock = () => performance.now(),
  deadline = clock() + SCRATCH_LIST_BUDGET_MS,
} = {}) {
  const rootAbs = resolve(root);
  if (!existsSync(rootAbs)) return [];
  const rootR = realpathSync.native(rootAbs);
  const budget = scratchListBudget(git, clock, deadline);
  const size = (path) => budget.expired ? { capped: true } : sizeOf(path, {
    maxMs: Math.min(SCRATCH_SIZE_MAX_MS, deadline - clock()),
    clock,
  });
  const cache = new Map();
  const rows = [];
  const seen = new Set();
  for (const rec of readScratchRecords(rootR)) {
    if (rec.host !== LOCAL_HOST) continue;
    const row = { host: LOCAL_HOST, project: rec.project, unit: rec.unit, branch: rec.branch ?? null, registered: !rec.error, path: join(rootR, rec.project, rec.unit) };
    seen.add(`${rec.project}/${rec.unit}`);
    if (budget.expired) {
      row.capped = true;
    } else {
      try {
        row.path = assertManagedScratchPath(row.path, rootR).real;
        Object.assign(row, size(row.path));
      } catch (e) {
        row.state = e?.code === "ENOENT" ? "missing" : "escape";
      }
    }
    if (rec.error) row.state = "record-unreadable";
    else if (merged && isReviewScratch(rec.unit)) {
      setListMergedState(row, budget, rec, cache, (git) => {
        const state = reviewState(rec, { git, cache, creatorCwds, worktreeRoot, fetch: false });
        return { source: state.source, merged: null, mergedNote: state.reason };
      });
    } else if (merged) {
      setListMergedState(row, budget, rec, cache, (git) => listMergedState(rec, git, cache));
    }
    rows.push(row);
  }
  let projects = [];
  try {
    projects = readdirSync(rootR, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith("."));
  } catch {}
  for (const p of projects) {
    if (!existsSync(join(rootR, p.name, SCRATCH_MANAGED_MARKER))) continue;
    let units = [];
    try {
      units = readdirSync(join(rootR, p.name), { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith("."));
    } catch {}
    for (const u of units) {
      if (seen.has(`${p.name}/${u.name}`)) continue;
      const path = join(rootR, p.name, u.name);
      const row = { host: LOCAL_HOST, project: p.name, unit: u.name, branch: null, registered: false, path, merged: null, mergedNote: "unregistered" };
      if (u.isSymbolicLink()) row.state = "escape";
      else Object.assign(row, size(path));
      rows.push(row);
    }
  }
  return rows.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
}

/** PowerShell: list every unit dir of marked projects under vs-scratch with its capped size. */
export function buildRemoteScratchListScript() {
  return [
    ...PS_HEAD,
    "function Write-VsListRow([string]$RowProject,[string]$RowUnit,$RowReason,$RowBytes,$RowCapped){'VS-SCRATCH '+(@{project=$RowProject;unit=$RowUnit;action='listed';reason=$RowReason;bytes=$RowBytes;capped=$RowCapped}|ConvertTo-Json -Compress)}",
    PS_FORMAT_ERROR,
    PS_MEASURE,
    "if(-not(Test-Path -LiteralPath $vsRoot)){exit 0}",
    "foreach($vsProjDir in [IO.Directory]::GetDirectories($vsRoot)){",
    "$vsProject=[IO.Path]::GetFileName($vsProjDir)",
    `if($vsProject.StartsWith('.') -or -not(Test-Path -LiteralPath (Join-Path $vsProjDir '${SCRATCH_MANAGED_MARKER}'))){continue}`,
    "if(Test-VsLink $vsProjDir){Write-VsListRow $vsProject '-' 'escape' 0 $false;continue}",
    "foreach($vsUnitDir in [IO.Directory]::GetDirectories($vsProjDir)){",
    "$vsUnit=[IO.Path]::GetFileName($vsUnitDir)",
    "if($vsUnit.StartsWith('.')){continue}",
    "try{",
    "if(Test-VsLink $vsUnitDir){Write-VsListRow $vsProject $vsUnit 'escape' 0 $false;continue}",
    "$vsBytes,$vsCapped=Measure-VsSize $vsUnitDir",
    "Write-VsListRow $vsProject $vsUnit $null $vsBytes $vsCapped",
    `}catch{Write-VsListRow $vsProject $vsUnit ${PS_ERROR_REASON} 0 $false}`,
    "}",
    "}",
  ].join("\n");
}

/** `vs scratch list --host <h>`: the host's unit dirs joined with forge records (branch, merged state). Async. */
export async function listRemoteScratch({
  root = resolveManagedScratchRoot(), host, git = defaultGit, runPs = defaultRunRemotePs,
  merged = true, clock = () => performance.now(), deadline = clock() + SCRATCH_LIST_BUDGET_MS,
} = {}) {
  const h = hostKey(host);
  const budget = scratchListBudget(git, clock, deadline);
  const script = buildRemoteScratchListScript();
  const remainingMs = deadline - clock();
  const res = remainingMs <= 0 ? { exitCode: 124, stdout: "" } : await runPs(h, script, { timeoutSec: remainingMs / 1000 });
  const remoteTimedOut = res?.exitCode === 124;
  if (res?.exitCode !== 0 && !remoteTimedOut) throw new Error(`vs scratch list on ${h} failed: ${res?.exitCode === 75 ? "host busy (exit 75)" : `exit ${res?.exitCode}`}`);
  const rows = parseRemoteScratchLines(res.stdout);
  const recs = existsSync(resolve(root)) ? readScratchRecords(resolve(root)).filter((r) => r.host === h) : [];
  const cache = new Map();
  const out = [];
  const seen = new Set();
  for (const rec of recs) {
    const key = `${rec.project}/${rec.unit}`;
    seen.add(key);
    const row = rows.get(key);
    const o = { host: h, project: rec.project, unit: rec.unit, branch: rec.branch ?? null, registered: !rec.error, path: rec.path ?? null, bytes: Number(row?.bytes) || 0, capped: Boolean(row?.capped) };
    if (!row) o.state = remoteTimedOut ? "unchecked" : "missing";
    else if (row.reason) o.state = row.reason;
    if (!rec.error && merged) {
      if (remoteTimedOut) Object.assign(o, { merged: null, mergedNote: "list-timeout" });
      else setListMergedState(o, budget, rec, cache, (git) => listMergedState(rec, git, cache));
    }
    out.push(o);
  }
  for (const [key, row] of rows) {
    if (seen.has(key)) continue;
    out.push({ host: h, project: row.project, unit: row.unit, branch: null, registered: false, path: null, bytes: Number(row.bytes) || 0, capped: Boolean(row.capped), merged: null, mergedNote: "unregistered", ...(row.reason ? { state: row.reason } : {}) });
  }
  return out.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
}

/** Text table for `vs scratch list`: one line per unit dir, biggest first. */
export function formatScratchList(rows) {
  if (!rows.length) return "(no managed scratch)\n";
  const lines = rows.map((r) => {
    const size = r.capped && r.bytes === undefined ? "-" : `${r.capped ? ">=" : ""}${formatBytes(r.bytes ?? 0)}`;
    const merged = r.merged === true ? `merged(${r.mergedBy ?? "?"})` : r.merged === false ? "unmerged" : `unknown(${r.mergedNote ?? "?"})`;
    const extra = (r.source ? ` [review source ${r.source}, 48h report only]` : "") + (r.state ? ` [${r.state}]` : "");
    return `${size.padStart(12)}  ${r.host.padEnd(8)} ${`${r.project}/${r.unit}`.padEnd(40)} ${String(r.branch ?? "-").padEnd(32)} ${merged}${extra}`;
  });
  return lines.join("\n") + "\n";
}

/** Branch tip shas of records (for the auto-sweep's merged-parent candidate match). */
export function scratchCandidateFilter({ repoRoot, heads, names, git = defaultGit }) {
  const repoKey = keyOf(repoRoot);
  return (rec) => {
    if (!rec?.repoRoot || keyOf(rec.repoRoot) !== repoKey) return false;
    if (names.has(rec.branch)) return true;
    const tip = branchTip(rec.repoRoot, rec.branch, git);
    return Boolean(tip && heads.has(tip));
  };
}

export const _test = { ensureRealDir, registryFile };
