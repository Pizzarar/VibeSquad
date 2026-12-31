// Agent Client Protocol adapter (JSON-RPC 2.0 over stdio). Generic on purpose: every ACP agent differs only in
// command + args (ACP_PROVIDERS) and in how its model ids are spelled (pickModel).
import { modeConfirmed, replyMode } from '../acp-mode-confirm.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync, lstatSync, mkdirSync, openSync, fstatSync, readSync, closeSync, statSync, readFileSync, realpathSync } from 'node:fs';
import { killTree, spawnNoShell, spawnErrorMessage, resolveExecutable } from '../spawn.mjs';
import { REGION_BLOCKED_RE, redactStderr, formatStderrTail } from '../provider-errors.mjs';
export { redactStderr };
import { maskCommandSecrets } from '../mask-cmd.mjs';
import { lineReader } from './lines.mjs';
import { MCP_SERVER_NAME, mcpServerSpec, mcpServerPath } from './mcp.mjs';
import { estimateCostUsd } from './pricing.mjs';
import { migrateProviderModelId } from "../../server/model-ids.mjs";
import { leadLaunchGuard } from "../../server/lead-model-guard.mjs";
import { LEAD_AUTO_HANDOFF_DEFAULT } from '../../server/lead-thresholds.mjs';
import { MODEL_UNAVAILABLE_RE } from "../provider-errors.mjs";
import { budgetPool, poolAllowance } from '../../server/provider-budget.mjs';
import { readCappedProviders } from '../../server/provider-failover.mjs';
import { grokBuildModelId, isPlanBilledModel, localRouteOf, localRouteOpencodeConfig, providerUsesThinkingSuffixes, resolveModelRequest, splitThinkingSuffix, catalogFallbacks, GROK_SUB_PREFIX, PROVIDERS, customProviders, isCheapModelCap, registryRow } from '../../server/provider-registry.mjs';
import { grokLeadToolRefusal, isAgyVibesquadPermission, isReviewProfile, isReviewWorkerEnv, physical, REVIEW_COMMANDS, reviewFetchRefusal, reviewToolKind, reviewToolRefusal, SOURCE_DIRS, sourceToolRefusal, toolCommandText, workerToolRefusal, workerRecords } from '../source-guard.mjs';
import { vibesquadBoundaryRoots, writeGuardRefusal } from '../dir-guard.mjs';
import { mktempStateRefusal } from '../rule-gates.mjs';
import { applyReadOnlyGitShim, GIT_READ_ONLY_ENV, usesSourceGuard, isWorkerAgent, isLeadAgent, msysToWin, repoKind } from '../git-guard.mjs';
import { isRetiredRole } from '../../server/identity.mjs';
import { applyShellGate } from '../shell-gate.mjs';
import { agyGateArgs } from '../agy-hook.mjs';
import { CODEX_GATE_MARK_ENV, codexGateEnv, probeCodexHookTrust, verifyCodexHookTrust } from '../codex-hook.mjs';
import { codexWriterTempRoot, resolveManagedScratchRoot, resolveManagedWorktreeRoot, testTempRoot } from '../../server/scratch-paths.mjs';

const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v !== null && v !== '' ? Number(v) : undefined);

// PromptResponse.usage SUMS every model call of the turn's tool loop (real opencode turn: usage_update.used 268981 vs
// input 806154 = 3 calls x ~268k), so it is not the context size. opencode sends usage_update.used, which we use. agy
// never does, but writes exact per-call tokens on every PLANNER_RESPONSE line of its session transcript, so the agy meter
// is the LAST such line's input + cache_read + output (claude.mjs's contextTokens = the last call's prompt + reply).
export function agyTranscriptPath(sessionId, home = process.env.VS_AGY_HOME || os.homedir()) {
  return path.join(home, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
}
// Reads only the tail of the file (a line can hold big tool args, so the window grows up to 4 MB).
// With a byte offset, only consider planner responses appended since the start of the turn.
export function lastPlannerContext(file, since = 0) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const available = size - since;
    if (available <= 0) return undefined;
    for (let win = 64 * 1024; ; win *= 4) {
      const n = Math.min(available, win);
      const buf = Buffer.alloc(n);
      readSync(fd, buf, 0, n, size - n);
      const lines = buf.toString('utf8').split('\n');
      if (n < available) lines.shift(); // first line is cut mid-way
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"PLANNER_RESPONSE"')) continue;
        let m; try { m = JSON.parse(lines[i]); } catch { continue; }
        if (m.type !== 'PLANNER_RESPONSE' || !Number.isFinite(m.input_tokens)) continue;
        return m.input_tokens + (num(m.cache_read_tokens) ?? 0) + (num(m.output_tokens) ?? 0);
      }
      if (n >= available || win >= 4 * 1024 * 1024) return undefined;
    }
  } catch { return undefined; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
}

/** Byte size of a file, or undefined if it is missing/unreadable (K2b: the agy transcript's length before a /compact turn). */
export function fileSizeOf(file) {
  try { return statSync(file).size; } catch { return undefined; }
}
// K2b (Review-Sonnet m1): output tokens of the LAST PLANNER_RESPONSE written at or after byte `since` (the agy transcript's size
// when the /compact turn started), i.e. a model call of that turn: its summarizing call. Undefined if the turn wrote none (an older
// line is the pre-compact context, never a post-compact estimate). Reads at most the last 4 MB.
export function plannerOutputSince(file, since) {
  if (!Number.isFinite(since) || since < 0) return undefined;
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    if (size <= since) return undefined;
    const start = Math.max(since, size - 4 * 1024 * 1024);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > since) lines.shift(); // cut mid-way
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"PLANNER_RESPONSE"')) continue;
      let m; try { m = JSON.parse(lines[i]); } catch { continue; }
      if (m.type !== 'PLANNER_RESPONSE') continue;
      const out = num(m.output_tokens);
      return out > 0 ? out : undefined;
    }
    return undefined;
  } catch { return undefined; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
}

// ACP PromptResponse.usage (camelCase per spec; snake_case tolerated). Per the real opencode/agy payloads inputTokens
// EXCLUDES cache, so the returned inputTokens is the whole prompt size (fresh + cache read + cache write), like claude.mjs.
// thoughtTokens are billed as output: added unless totalTokens shows they are already inside outputTokens.
// Returns undefined when the agent reports none.
export function parseAcpUsage(u) {
  if (!u || typeof u !== 'object') return undefined;
  const input = num(u.inputTokens ?? u.input_tokens);
  const output = num(u.outputTokens ?? u.output_tokens);
  if (input === undefined && output === undefined) return undefined;
  const thought = num(u.thoughtTokens ?? u.thought_tokens) ?? 0;
  const total = num(u.totalTokens ?? u.total_tokens);
  const cachedReadTokens = num(u.cachedReadTokens ?? u.cached_read_tokens) ?? 0;
  const cachedWriteTokens = num(u.cachedWriteTokens ?? u.cached_write_tokens) ?? 0;
  const inT = input ?? 0;
  const outT = output ?? 0;
  const thoughtOutside = total === undefined || total - inT - outT >= thought;
  return { inputTokens: inT + cachedReadTokens + cachedWriteTokens, outputTokens: outT + (thoughtOutside ? thought : 0), cachedReadTokens, cachedWriteTokens };
}

// K2b (docs/lanes/perfection/K2B.md): in-place compaction. Both ACP CLIs advertise a `compact` slash command and run it when a
// prompt turn's whole text is `/compact` (a /compact merged behind a steer or the first-turn system text is plain text to them).
// opencode marks it: session_info_update _meta["opencode/compaction"] {status: started|completed, reason}. agy marks nothing: its
// /compact turn just ends (end_turn) after a real summarizing call, so the boundary is synthesized there, and only for a BARE
// `/compact` (a focus argument is unverified on agy: an unparsed "/compact <text>" would be an ordinary prompt and a false boundary).
const COMPACT_PROMPT_RE = /^\s*\/compact\b/i;
const BARE_COMPACT_RE = /^\s*\/compact\s*$/i;
const SYNTH_COMPACT_PROVIDERS = new Set(['antigravity-cli']);
const ACTIVE_WRITER_RE = /\bthread \S+ already has an active writer\b/i;
const RESUME_RETRY_DELAYS_MS = [150, 350, 750, 1750];
// Leave room for codex-acp's own app-server shutdown timers before forcing the process tree down.
const STDIO_SHUTDOWN_GRACE_MS = 10000;
export const compactMarker = (u) => u?._meta?.['opencode/compaction'] ?? null;

// Provider ids are the ones profiles use (server/profiles.mjs). Codex has no ACP mode of its own: codex-acp wraps it
// (Paseo drives `codex app-server` natively instead; we stay on ACP until it measurably fails). The @zed-industries/codex-acp
// package is deprecated (0.16.0 bundles codex 0.137.0, which cannot parse effort 'max'); its successor keeps the `codex-acp` bin.
export const CODEX_ACP_PACKAGE = '@agentclientprotocol/codex-acp';
const CODEX_COMPACT_MIN_VERSION = [2, 18, 0];
function parseSemverTuple(version) {
  const m = /^\s*v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function semverAtLeast(version, min) {
  const v = parseSemverTuple(version);
  if (!v) return false;
  for (let i = 0; i < 3; i++) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}
export function isCodexCompactAgentInfo(agentInfo) {
  return agentInfo?.name === CODEX_ACP_PACKAGE && semverAtLeast(agentInfo?.version, CODEX_COMPACT_MIN_VERSION);
}
export const ACP_PROVIDERS = {
  opencode: { command: 'opencode', args: ['acp'] },
  grok: { command: 'grok', args: ['agent', 'stdio'] },
  'antigravity-cli': { command: 'agy', args: ['acp'] },
  codex: { command: 'npx', args: ['-y', CODEX_ACP_PACKAGE], resolve: resolveNpx, launch: codexAcpLaunch, gracefulStdioShutdown: true, allowsUnlistedModel: true },
};

// npx is a .cmd shim that cannot be spawned without a shell; run npm's own npx-cli.js with the current node instead.
function resolveNpx() {
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  return existsSync(cli) ? { file: process.execPath, args: [cli] } : undefined;
}
// M1 (B5 r1): ONE resolution for launch and probe. The `codex-acp` bin wins when it resolves on PATH; else npx runs the package.
// via:'bin' | 'npx'; via:'npx' with resolved undefined means npx itself could not be found.
export function codexAcpLaunch({ resolveImpl = resolveExecutable } = {}) {
  try { return { via: 'bin', command: 'codex-acp', args: [], resolved: resolveImpl('codex-acp') }; } catch { /* fall through to npx */ }
  let resolved = resolveNpx();
  if (!resolved) { try { resolved = resolveImpl('npx'); } catch { /* none */ } }
  return { via: 'npx', command: 'npx', args: ['-y', CODEX_ACP_PACKAGE], resolved };
}

// Leave 30k of headroom before VS starts automatic lead handoff (and 80k before the default hard cap).
const ACP_AUTO_COMPACT_TOKENS = LEAD_AUTO_HANDOFF_DEFAULT - 30_000;
const CODEX_COMPACT_KEY = 'model_auto_compact_token_limit';
const CODEX_STARTUP_TIMEOUT_MS = 30_000;
const CODEX_POLICY_CONFIG_KEYS = new Set([
  'sandbox_mode', 'sandbox_workspace_write', 'approval_policy', 'approvals_reviewer',
  'default_permissions', 'permissions', 'profile', 'profiles',
]);
const SAFE_TEMP_UNIT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CODEX_WRITER_PROFILE_RE = /^(?:implement|planner)(?:\s|$)/;

function isCodexWriterProfile(profile) {
  const norm = String(profile ?? '').normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  return CODEX_WRITER_PROFILE_RE.test(norm);
}

function canonicalPathNoFollowTail(p) {
  let cur = path.resolve(p);
  const missing = [];
  for (;;) {
    let st;
    try {
      st = lstatSync(cur);
    } catch (e) {
      if (e?.code === 'ENOENT') {
        const parent = path.dirname(cur);
        if (parent === cur) return null;
        missing.push(path.basename(cur));
        cur = parent;
        continue;
      }
      return null;
    }
    let realExisting;
    try {
      realExisting = realpathSync.native(cur);
    } catch {
      return null;
    }
    const orderedMissing = missing.length ? [...missing].reverse() : [];
    const real = orderedMissing.length ? path.join(realExisting, ...orderedMissing) : realExisting;
    return {
      real,
      existingAncestor: realExisting,
      missing: orderedMissing,
      exists: orderedMissing.length === 0,
      isSymlink: orderedMissing.length === 0 && st.isSymbolicLink(),
      isDirectory: orderedMissing.length === 0 && st.isDirectory(),
    };
  }
}

function hasSymlinkSegment(rootDir, targetDir) {
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(targetDir);
  const rel = path.relative(rootAbs, targetAbs);
  if (!rel || rel === '.') return false;
  if (rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) return true;
  let cur = rootAbs;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (e) {
      if (e?.code === 'ENOENT') continue;
      return true;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return true;
  }
  return false;
}

function isSameOrWithin(candidate, dir) {
  const rel = path.relative(dir, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

const CODEX_WRITER_DIR_MODE = 0o700;

function statStrictRunnerDir(dirPath, expectedReal, expectedUid, { requireStrictMode = true, expectedDev = null, expectedIno = null } = {}) {
  let st;
  try {
    st = lstatSync(dirPath);
  } catch (e) {
    return { ok: false, reason: `could not lstat ${dirPath}: ${e?.code ?? e?.message ?? 'error'}` };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: `symlink detected at ${dirPath}` };
  if (!st.isDirectory()) return { ok: false, reason: `non-directory detected at ${dirPath}` };
  if (expectedUid !== null && st.uid !== expectedUid) {
    return { ok: false, reason: `owner mismatch at ${dirPath} (expected uid ${expectedUid}, got ${st.uid})` };
  }
  if (requireStrictMode && (st.mode & 0o777) !== CODEX_WRITER_DIR_MODE) {
    return { ok: false, reason: `unsafe mode ${(st.mode & 0o777).toString(8).padStart(4, '0')} at ${dirPath} (expected 0700)` };
  }
  if (expectedDev !== null && st.dev !== expectedDev) {
    return { ok: false, reason: `device changed at ${dirPath}` };
  }
  if (expectedIno !== null && st.ino !== expectedIno) {
    return { ok: false, reason: `inode changed at ${dirPath}` };
  }
  let actualReal;
  try {
    actualReal = realpathSync.native(dirPath);
  } catch (e) {
    return { ok: false, reason: `could not resolve realpath of ${dirPath}: ${e?.code ?? e?.message ?? 'error'}` };
  }
  if (actualReal !== expectedReal) {
    return { ok: false, reason: `canonical path mismatch at ${dirPath} (expected ${expectedReal}, got ${actualReal})` };
  }
  return { ok: true, stat: st, real: actualReal };
}

function ensureStrictRunnerDir(dirPath, expectedReal, expectedUid) {
  let st;
  try {
    st = lstatSync(dirPath);
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      return { ok: false, reason: `could not lstat ${dirPath}: ${e?.code ?? e?.message ?? 'error'}` };
    }
    try {
      mkdirSync(dirPath, { mode: CODEX_WRITER_DIR_MODE });
    } catch (e2) {
      if (e2?.code !== 'EEXIST') {
        return { ok: false, reason: `could not create ${dirPath}: ${e2?.code ?? e2?.message ?? 'error'}` };
      }
    }
    st = null;
  }
  if (st && (st.isSymbolicLink() || !st.isDirectory())) {
    return { ok: false, reason: `symlink or non-directory at ${dirPath}` };
  }
  return statStrictRunnerDir(dirPath, expectedReal, expectedUid, { requireStrictMode: true });
}

/**
 * Re-verify every component (home, runner-owned 0700 parent, 0700 agent leaf) of a provisioned Codex writer
 * temp grant via lstat + realpath + owner/mode/dev/ino and protected-root overlap checks.
 */
export function verifyCodexWriterTempGrant(grant) {
  if (!grant || typeof grant !== 'object') {
    return { ok: false, reason: 'missing Codex writer test-temp grant metadata' };
  }
  const {
    root, homeAbs, homeReal, homeDev, homeIno,
    parentDir, expectedParentReal, parentDev, parentIno,
    unitDir, expectedReal, unitDev, unitIno,
    expectedUid, overlapRoots = [],
  } = grant;
  if (!root || !homeAbs || !homeReal || !parentDir || !expectedParentReal || !unitDir || !expectedReal) {
    return { ok: false, reason: 'incomplete Codex writer test-temp grant metadata' };
  }
  const homeCheck = statStrictRunnerDir(homeAbs, homeReal, expectedUid, {
    requireStrictMode: false, expectedDev: homeDev, expectedIno: homeIno,
  });
  if (!homeCheck.ok) return homeCheck;
  const parentCheck = statStrictRunnerDir(parentDir, expectedParentReal, expectedUid, {
    requireStrictMode: true, expectedDev: parentDev, expectedIno: parentIno,
  });
  if (!parentCheck.ok) return parentCheck;
  const unitCheck = statStrictRunnerDir(unitDir, expectedReal, expectedUid, {
    requireStrictMode: true, expectedDev: unitDev, expectedIno: unitIno,
  });
  if (!unitCheck.ok) return unitCheck;
  let rootReal;
  try {
    rootReal = realpathSync.native(root);
  } catch (e) {
    return { ok: false, reason: `could not resolve granted root ${root}: ${e?.code ?? e?.message ?? 'error'}` };
  }
  if (rootReal !== expectedReal) {
    return { ok: false, reason: `granted root realpath mismatch (expected ${expectedReal}, got ${rootReal})` };
  }
  for (const p of new Set([parentDir, expectedParentReal, unitDir, expectedReal])) {
    if (overlapRoots.some((r) => isSameOrWithin(p, r) || isSameOrWithin(r, p))) {
      return { ok: false, reason: `granted path ${p} overlaps protected root` };
    }
  }
  return { ok: true, reason: null };
}

/**
 * idea-4120b: Resolve and safely provision the single extra writable root for a Codex Implement/Planner writer:
 * `$HOME/.vs-codex-tmp/<agentId>`, under a runner-owned 0700 parent that is NOT a worker-writable managed root,
 * derived strictly from runner-owned homeDir + agentId (never caller env/cwd/labels).
 * Fails closed on Windows or any unverified/symlinked/wrong-mode/wrong-owner/overlapping path (returns { root: null, reason, grant: null }).
 */
export function resolveCodexWriterTempGrant({
  agentId,
  platform = process.platform,
  homeDir = os.homedir(),
  vsHomes = [],
  protectedRoots = [],
  env = null,
  expectedUid = typeof process.getuid === 'function' ? process.getuid() : null,
  provision = true,
} = {}) {
  if (platform === 'win32') {
    return { root: null, reason: 'Codex writer test-temp grant disabled on Windows (fail closed)', grant: null };
  }
  if (expectedUid === null || !Number.isInteger(expectedUid)) {
    return { root: null, reason: 'Codex writer test-temp grant refused: runner uid unavailable', grant: null };
  }
  const unit = typeof agentId === 'string' ? agentId.trim() : '';
  if (!unit || !SAFE_TEMP_UNIT_RE.test(unit) || unit.includes('..')) {
    return { root: null, reason: 'Codex writer test-temp grant skipped: missing or invalid runner agent id', grant: null };
  }
  const rawHome = typeof homeDir === 'string' && homeDir.trim() ? homeDir.trim() : '';
  if (!rawHome || !path.isAbsolute(rawHome)) {
    return { root: null, reason: 'Codex writer test-temp grant skipped: runner home directory is not absolute', grant: null };
  }
  const homeAbs = path.resolve(rawHome);
  const homeInfo = canonicalPathNoFollowTail(homeAbs);
  if (!homeInfo || !homeInfo.exists || homeInfo.isSymlink || !homeInfo.isDirectory) {
    return { root: null, reason: 'Codex writer test-temp grant skipped: runner home directory could not be verified', grant: null };
  }
  const homeCheck = statStrictRunnerDir(homeAbs, homeInfo.real, expectedUid, { requireStrictMode: false });
  if (!homeCheck.ok) {
    return { root: null, reason: `Codex writer test-temp grant refused: runner home directory failed verification (${homeCheck.reason})`, grant: null };
  }
  const envSources = [process.env, env].filter((e) => e && typeof e === 'object');
  const rawOverlapRoots = new Set([
    path.join(homeAbs, '.vibesquad'),
    path.join(homeInfo.real, '.vibesquad'),
    testTempRoot(homeAbs),
    testTempRoot(homeInfo.real),
    ...(Array.isArray(vsHomes) ? vsHomes : []).filter((v) => typeof v === 'string' && v.trim()),
    ...(Array.isArray(protectedRoots) ? protectedRoots : []).filter((v) => typeof v === 'string' && v.trim()),
  ]);
  for (const e of envSources) {
    rawOverlapRoots.add(resolveManagedWorktreeRoot(e, homeAbs));
    rawOverlapRoots.add(resolveManagedScratchRoot(e, homeAbs));
    if (typeof e.VIBESQUAD_WORKTREES_DIR === 'string' && e.VIBESQUAD_WORKTREES_DIR.trim()) {
      rawOverlapRoots.add(e.VIBESQUAD_WORKTREES_DIR.trim());
    }
    if (typeof e.VIBESQUAD_SCRATCH_DIR === 'string' && e.VIBESQUAD_SCRATCH_DIR.trim()) {
      rawOverlapRoots.add(e.VIBESQUAD_SCRATCH_DIR.trim());
    }
  }
  const overlapRoots = [];
  for (const r of rawOverlapRoots) {
    const abs = path.resolve(r);
    const info = canonicalPathNoFollowTail(abs);
    if (!info) {
      return { root: null, reason: 'Codex writer test-temp grant refused: protected state/worktree/scratch root could not be verified', grant: null };
    }
    overlapRoots.push(abs, info.real);
  }
  const parentDir = path.resolve(codexWriterTempRoot(homeAbs));
  const expectedParentReal = path.join(homeInfo.real, '.vs-codex-tmp');
  const unitDir = path.join(parentDir, unit);
  const expectedReal = path.join(expectedParentReal, unit);
  if (hasSymlinkSegment(homeAbs, unitDir)) {
    return { root: null, reason: 'Codex writer test-temp grant refused: symlink or non-directory in test-temp path', grant: null };
  }
  const unitInfo = canonicalPathNoFollowTail(unitDir);
  if (!unitInfo || unitInfo.real !== expectedReal || (unitInfo.exists && (unitInfo.isSymlink || !unitInfo.isDirectory))) {
    return { root: null, reason: 'Codex writer test-temp grant refused: test-temp path failed canonical verification', grant: null };
  }
  for (const p of new Set([parentDir, expectedParentReal, unitDir, expectedReal])) {
    if (path.dirname(p) === p) {
      return { root: null, reason: 'Codex writer test-temp grant refused: test-temp path resolves to filesystem root', grant: null };
    }
    if (isSameOrWithin(homeAbs, p) || isSameOrWithin(homeInfo.real, p)) {
      return { root: null, reason: 'Codex writer test-temp grant refused: test-temp path encloses home directory', grant: null };
    }
    if (overlapRoots.some((vs) => isSameOrWithin(p, vs) || isSameOrWithin(vs, p))) {
      return { root: null, reason: 'Codex writer test-temp grant refused: test-temp path overlaps protected VibeSquad state/worktree/scratch root', grant: null };
    }
  }
  if (!provision) {
    for (const [dir, expReal] of [[parentDir, expectedParentReal], [unitDir, expectedReal]]) {
      try {
        lstatSync(dir);
      } catch (e) {
        if (e?.code === 'ENOENT') continue;
        return { root: null, reason: `Codex writer test-temp grant refused: could not inspect ${dir}`, grant: null };
      }
      const check = statStrictRunnerDir(dir, expReal, expectedUid, { requireStrictMode: true });
      if (!check.ok) {
        return { root: null, reason: `Codex writer test-temp grant refused: ${check.reason}`, grant: null };
      }
    }
    return { root: expectedReal, reason: null, grant: null };
  }
  const parentCheck = ensureStrictRunnerDir(parentDir, expectedParentReal, expectedUid);
  if (!parentCheck.ok) {
    return { root: null, reason: `Codex writer test-temp grant refused: ${parentCheck.reason}`, grant: null };
  }
  const unitCheck = ensureStrictRunnerDir(unitDir, expectedReal, expectedUid);
  if (!unitCheck.ok) {
    return { root: null, reason: `Codex writer test-temp grant refused: ${unitCheck.reason}`, grant: null };
  }
  const grant = {
    root: unitCheck.real,
    homeAbs,
    homeReal: homeInfo.real,
    homeDev: homeCheck.stat.dev,
    homeIno: homeCheck.stat.ino,
    parentDir,
    expectedParentReal,
    parentDev: parentCheck.stat.dev,
    parentIno: parentCheck.stat.ino,
    unitDir,
    expectedReal,
    unitDev: unitCheck.stat.dev,
    unitIno: unitCheck.stat.ino,
    expectedUid,
    overlapRoots,
  };
  return { root: unitCheck.real, reason: null, grant };
}

function pinCodexSandboxEnv(env, mode, { writableRoots = [] } = {}) {
  const base = env ?? process.env;
  let config;
  try { config = JSON.parse(base.CODEX_CONFIG || '{}'); } catch (cause) {
    throw new Error('Invalid CODEX_CONFIG while pinning the Codex sandbox', { cause });
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('CODEX_CONFIG must be an object to pin the Codex sandbox');
  }
  for (const key of Object.keys(config)) {
    const table = key.split('.')[0].trim().replace(/^["']|["']$/g, '');
    if (CODEX_POLICY_CONFIG_KEYS.has(table)) delete config[key];
  }
  const roots = mode === 'workspace-write' && Array.isArray(writableRoots)
    ? writableRoots.filter((r) => typeof r === 'string' && r.length > 0).slice(0, 1)
    : [];
  config.sandbox_mode = mode;
  config.approval_policy = 'on-request';
  config.approvals_reviewer = 'user';
  // Supply values explicitly so lower-precedence config cannot fill in writable roots or network access.
  config.sandbox_workspace_write = {
    writable_roots: roots, network_access: false, exclude_tmpdir_env_var: false, exclude_slash_tmp: false,
  };
  const pinned = { ...base };
  for (const key of Object.keys(pinned)) {
    if (['CODEX_ACP_EXTERNAL_SANDBOX', 'CODEX_CONFIG', 'INITIAL_AGENT_MODE', 'VS_TEST_TMPDIR'].includes(key.toUpperCase())) delete pinned[key];
  }
  if (mode === 'workspace-write' && roots.length === 1) pinned.VS_TEST_TMPDIR = roots[0];
  return { ...pinned, INITIAL_AGENT_MODE: mode, CODEX_CONFIG: JSON.stringify(config) };
}

function codexModeOptions(configOptions) {
  return Array.isArray(configOptions)
    ? configOptions.filter(o => o?.id === 'mode' || o?.category === 'mode')
    : [];
}
const AGY_COMPACT_ENV = 'AGY_CLI_AUTO_COMPACT_OVERRIDE';

function codexConfigMaySetCompactLimit(file, readConfig) {
  try {
    const text = readConfig(file, 'utf8');
    // A conservative check across TOML tables, including profiles. Match quoted and escaped keys too.
    const uncommented = text.replace(/^\s*#.*$/gm, '').replace(/\\(?:u00|U000000)([0-7][\da-f])/gi,
      (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    return uncommented.includes(CODEX_COMPACT_KEY);
  } catch (error) {
    // Preserve config precedence when we cannot inspect a config that may exist.
    return error.code !== 'ENOENT' && error.code !== 'ENOTDIR';
  }
}

function nativeAutoCompactEnv(provider, cwd, env, readCodexConfig) {
  const base = env ?? process.env;
  if (provider === 'antigravity-cli') {
    if (base[AGY_COMPACT_ENV] !== undefined) return env;
    return { ...base, [AGY_COMPACT_ENV]: String(ACP_AUTO_COMPACT_TOKENS) };
  }
  if (provider !== 'codex') return env;

  // Normal ACP launch reads CODEX_CONFIG and forwards it to Codex as thread config; it does not forward CLI -c flags.
  let config;
  try { config = JSON.parse(base.CODEX_CONFIG || '{}'); } catch { return env; }
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.hasOwn(config, CODEX_COMPACT_KEY)) return env;

  const launchDir = path.resolve(cwd || process.cwd());
  const home = base.HOME || base.USERPROFILE || os.homedir();
  const codexHome = path.resolve(launchDir, base.CODEX_HOME || path.join(home, '.codex'));
  if (codexConfigMaySetCompactLimit(path.join(codexHome, 'config.toml'), readCodexConfig)) return env;
  if (process.platform !== 'win32' && codexConfigMaySetCompactLimit('/etc/codex/config.toml', readCodexConfig)) return env;

  // A trusted ancestor can provide project config. Also inspect the physical path for symlinked workspaces.
  let physicalDir = launchDir;
  try { physicalDir = realpathSync(launchDir); } catch { /* use the launch path */ }
  for (let dir of new Set([launchDir, physicalDir])) {
    for (;;) {
      if (codexConfigMaySetCompactLimit(path.join(dir, '.codex', 'config.toml'), readCodexConfig)) return env;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return { ...base, CODEX_CONFIG: JSON.stringify({ ...config, [CODEX_COMPACT_KEY]: ACP_AUTO_COMPACT_TOKENS }) };
}
// An ACP error response as text: message plus its data (string or {message|details|error}) and, when that adds nothing, the stderr tail.
export function rpcErrorText(err, stderrTail = []) {
  const base = String(err?.message ?? 'error');
  const d = err?.data;
  const detail = typeof d === 'string' ? d : (d && (d.message ?? d.details ?? d.error)) ? String(d.message ?? d.details ?? d.error) : '';
  const parts = [base];
  if (detail && detail !== base) parts.push(detail);
  else if (!detail && stderrTail.length) {
    const tail = formatStderrTail(stderrTail);
    if (tail) parts.push(`stderr: ${tail}`);
  }
  return parts.join(': ');
}
// The one line (stderr event, session error, exit reason) for a profile model the session does not advertise. Names provider, requested id and
// the advertised ids (capped), so the log shows which id to fix.
// `effort` (medium-all r2 H1): set when the model is advertised only at another effort, so the line says which variant is missing.
export function modelUnavailableMessage(provider, model, ids, effort) {
  const shown = ids.slice(0, 30).join(', ');
  return `model unavailable: ${provider} does not offer "${model}"${effort ? ` at effort "${effort}"` : ''} (advertised ${ids.length}: ${shown}${ids.length > 30 ? ', ...' : ''})`;
}
export const PROVIDER_ALIASES = { agy: 'antigravity-cli', antigravity: 'antigravity-cli' };
export const acpProviderIds = () => Object.keys(ACP_PROVIDERS);

export { resolveModelRequest as pickModel };

const effortOption = (options) => options.find((o) => o.id === 'reasoning_effort' || o.category === 'thought_level');
const optionValues = (option) => (option?.options ?? []).flatMap((o) => o.options ?? [o]).map((o) => o.value);
const modelFamily = (id) => id?.replace(/\[[^[\]]+\]$/, '');

// A model-API failure relayed by the agent (not our bug, not the task's): worth a short provider cap so failover routes around it.
// idea-1410 TLS/cert transient tokens (bounded by existing 10m cap + one-time respawn, no retry loop; parity-tested with agent-duties.ts & antigravity.ts):
// - certificate has expired / CERT_HAS_EXPIRED / SSL certificate (has )?expired: OpenSSL/Node/Go expired edge/upstream cert errors
// - \bEPROTO\b / TLS handshake: exclude permanent cert/CA/version-mismatch errors (idea-1428: unknown CA/authority, cert verify failed, ERR_SSL_WRONG_VERSION_NUMBER)
// idea-4073: permanent cert/trust errors are excluded up front, so even `HTTP 502: ... cert verify failed` is not an upstream outage.
export const UPSTREAM_FAILURE_RE = /^(?![\s\S]*(?:unknown\s+(?:ca\b|authority)|cert(?:ificate)?\s+(?:verif(?:y|ication)\s+failed|verify|not\s+yet\s+valid|signed\s+by\s+unknown|is\s+not\s+(?:valid|trusted)|not\s+trusted|revoked|untrusted)|untrusted\s+cert(?:ificate)?|unable\s+to\s+verify\s+(?:the\s+)?(?:first|leaf)\s+certificate|unable\s+to\s+get\s+(?:local\s+)?issuer\s+certificate|self[- ]signed\s+certificate|ERR_SSL_WRONG_VERSION_NUMBER|wrong\s+version\s+number|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_ALTNAME_INVALID|UNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?|CERT_NOT_YET_VALID|CERT_REVOKED))[\s\S]*(?:internal (?:service )?(?:error|failure)|service unavailable|overloaded|rate.?limit|\b(?:429|500|502|503|504)\b|certificate has expired|CERT_HAS_EXPIRED|SSL certificate (?:has )?expired|\bEPROTO\b|TLS handshake)/i;

/**
 * B6: a model on a local route ("ollama/qwen3-coder:30b") runs through opencode's OpenAI-compatible provider, which opencode
 * only knows from config: pass it inline (OPENCODE_CONFIG_CONTENT, base URL from VS_OLLAMA_BASE_URL, registry
 * localRouteOpencodeConfig). Returns `env` unchanged when not opencode, not a local model, or the caller already set the
 * variable (an owner's own config wins). `env` undefined = the inherited process env, copied before adding the key.
 * r1 (rn-4ce9e688b6a3 L3): inline config outranks opencode.json, so the default base URL would override an owner's own
 * `provider.<route>` block. When the owner's opencode config files define that route (ownerConfigsLocalRoute) and
 * VS_OLLAMA_BASE_URL is unset, nothing is injected: their block is used as written. VS_OLLAMA_BASE_URL set = an explicit ask.
 */
export function localRouteEnv(isOpencode, model, env, { cwd = '', readText = readTextOrEmpty } = {}) {
  if (!isOpencode) return env;
  const base = env ?? process.env;
  if (String(base.OPENCODE_CONFIG_CONTENT ?? '').trim()) return env;
  const cfg = localRouteOpencodeConfig(model, base);
  if (!cfg) return env;
  const [route] = Object.keys(cfg.provider);
  const explicitUrl = String(base[localRouteOf(model)?.baseUrlEnv ?? ''] ?? '').trim();
  if (!explicitUrl && ownerConfigsLocalRoute(route, base, cwd, readText)) return env;
  return { ...base, OPENCODE_CONFIG_CONTENT: JSON.stringify(cfg) };
}

function readTextOrEmpty(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Whether one of opencode's own config files names a `"<route>":` key (a provider block of its own): OPENCODE_CONFIG,
 * the global config dir (XDG_CONFIG_HOME or HOME/.config of `env`, never the real home when `env` has neither), and
 * opencode.json / opencode.jsonc from `cwd` up to its git root. A text test (the files may be JSONC).
 */
export function ownerConfigsLocalRoute(route, env = {}, cwd = '', readText = readTextOrEmpty) {
  const files = [];
  if (String(env.OPENCODE_CONFIG ?? '').trim()) files.push(String(env.OPENCODE_CONFIG).trim());
  const xdg = String(env.XDG_CONFIG_HOME ?? '').trim() || (String(env.HOME ?? '').trim() ? path.join(String(env.HOME).trim(), '.config') : '');
  if (xdg) for (const f of ['opencode.json', 'opencode.jsonc', 'config.json']) files.push(path.join(xdg, 'opencode', f));
  let dir = cwd ? path.resolve(cwd) : '';
  for (let i = 0; dir && i < 32; i++) {
    files.push(path.join(dir, 'opencode.json'), path.join(dir, 'opencode.jsonc'));
    if (existsSync(path.join(dir, '.git'))) break;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const esc = route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const key = new RegExp(`"${esc}"\\s*:`);
  return files.some((f) => key.test(readText(f)));
}

// Given a normalized glob pattern (* = any chars, ? = any single char) and a directory prefix ending in '/',
// return the simplest glob pattern(s) matching `<prefix><rest>` whenever `pattern` matches `<prefix><rest>`.
function scopeGlobToPrefix(pattern, prefix) {
  if (pattern.startsWith(prefix)) return [pattern];
  let states = new Set([0]);
  const expand = (s) => {
    const out = new Set(s);
    for (let changed = true; changed; ) {
      changed = false;
      for (const i of [...out]) {
        if (pattern[i] === '*' && !out.has(i + 1)) { out.add(i + 1); changed = true; }
      }
    }
    return out;
  };
  for (const ch of prefix) {
    states = expand(states);
    const next = new Set();
    for (const i of states) {
      if (pattern[i] === '*') next.add(i);
      else if (pattern[i] === '?' || pattern[i] === ch) next.add(i + 1);
    }
    states = next;
    if (!states.size) return [];
  }
  states = expand(states);
  const tails = new Set();
  for (const i of states) {
    const tail = pattern.slice(i);
    if (tail) tails.add(tail.replace(/^\*+/, '*'));
  }
  if (tails.has('*')) return [`${prefix}*`];
  return [...tails].map((t) => `${prefix}${t}`);
}

const EDIT_LIKE_ACTIONS = ['write', 'patch', 'multiedit'];

function toRuleMap(value) {
  if (typeof value === 'string') return { '*': value };
  if (value && typeof value === 'object' && !Array.isArray(value)) return { ...value };
  return {};
}

function replayScopedRule(pattern, action, { allowedSubroots, homes, normPrefix, onRule }) {
  if (pattern === '*') {
    for (const m of allowedSubroots) onRule(path.join(m, '*'), action);
    return;
  }
  const normPattern = pattern.replaceAll('\\', '/');
  if (allowedSubroots.some((m) => normPattern.startsWith(normPrefix(m)))) {
    onRule(normPattern, action);
    return;
  }
  // Scope prior rules (allow, ask, deny) that start above a managed root onto each managed root
  // in their original relative order so neither ask/deny nor overlapping allow exceptions are dropped
  // without weakening deniedVs/* from deny.
  const variants = normPattern.startsWith('~/')
    ? homes.map((h) => `${h}/${normPattern.slice(2)}`)
    : [normPattern];
  for (const variant of variants) {
    for (const m of allowedSubroots) {
      for (const scoped of scopeGlobToPrefix(variant, normPrefix(m))) {
        onRule(scoped, action);
      }
    }
  }
}

function applyPermissionMapGuard(existingPermission, { worker, deniedVs, allowedSubroots, homes, normPrefix, targets, fallbackAction = 'allow' }) {
  const permission = toRuleMap(existingPermission);
  const edit = toRuleMap(permission.edit);
  const setRule = (target, action) => {
    const pattern = target.replaceAll('\\', '/');
    delete edit[pattern]; // last matching rule wins
    edit[pattern] = action;
  };
  const baseAction = typeof edit['*'] === 'string'
    ? edit['*']
    : typeof permission['*'] === 'string'
      ? permission['*']
      : fallbackAction;
  if (worker) {
    const hasStar = Object.hasOwn(edit, '*');
    const priorRules = Object.entries(edit);
    for (const vs of deniedVs) setRule(path.join(vs, '*'), 'deny');
    if (!hasStar) {
      for (const m of allowedSubroots) setRule(path.join(m, '*'), baseAction);
    }
    if (deniedVs.length && allowedSubroots.length) {
      for (const [pattern, action] of priorRules) {
        replayScopedRule(pattern, action, {
          allowedSubroots,
          homes,
          normPrefix,
          onRule: setRule,
        });
      }
    } else if (hasStar) {
      for (const m of allowedSubroots) setRule(path.join(m, '*'), baseAction);
    }
  }
  for (const target of targets) setRule(target, 'deny');
  return { permission: { ...permission, edit }, baseAction };
}

function lastEditStarEffect(arr, fallback) {
  if (!Array.isArray(arr)) return fallback;
  let effect = fallback;
  for (const r of arr) {
    if (r && typeof r === 'object' && (r.action === 'edit' || r.action === '*') && r.resource === '*' && typeof r.effect === 'string') {
      effect = r.effect;
    }
  }
  return effect;
}

function applyPermissionsArrayGuard(existingPermissions, { worker, deniedVs, allowedSubroots, homes, normPrefix, targets, fallbackAction = 'allow' }) {
  const arr = Array.isArray(existingPermissions) ? existingPermissions : [];
  const out = [...arr];
  const pushRule = (action, resource, effect) => {
    out.push({ action, resource: resource.replaceAll('\\', '/'), effect });
  };
  const editActions = ['edit', ...EDIT_LIKE_ACTIONS.filter((a) => arr.some((r) => r?.action === a))];
  const hasStar = arr.some((r) => r && typeof r === 'object' && (r.action === 'edit' || r.action === '*') && r.resource === '*' && typeof r.effect === 'string');
  const baseAction = lastEditStarEffect(arr, fallbackAction);
  if (worker) {
    for (const act of editActions) {
      for (const vs of deniedVs) pushRule(act, path.join(vs, '*'), 'deny');
      if (!hasStar) {
        for (const m of allowedSubroots) pushRule(act, path.join(m, '*'), baseAction);
      }
    }
    if (deniedVs.length && allowedSubroots.length) {
      for (const r of arr) {
        if (!r || typeof r !== 'object' || typeof r.resource !== 'string' || typeof r.effect !== 'string') continue;
        if (r.action !== 'edit' && r.action !== '*' && !editActions.includes(r.action)) continue;
        const ruleAction = r.action === '*' ? 'edit' : r.action;
        replayScopedRule(r.resource, r.effect, {
          allowedSubroots,
          homes,
          normPrefix,
          onRule: (resource, effect) => pushRule(ruleAction, resource, effect),
        });
      }
    } else if (hasStar) {
      for (const act of editActions) {
        for (const m of allowedSubroots) pushRule(act, path.join(m, '*'), baseAction);
      }
    }
  }
  for (const act of editActions) {
    for (const target of targets) pushRule(act, target, 'deny');
  }
  return { permissions: out, baseAction };
}

// Native edits can run without a shell or ACP permission request. Add
// role-specific deny patterns to the provider's existing inline rules.
function guardEditPermissions(env, key, cwd, worker) {
  // A symlink to a subdirectory can hide the .git ancestor from a lexical walk.
  const dirPath = path.resolve(msysToWin(cwd));
  const roots = new Set([dirPath, physical(dirPath)].map(dir => repoKind(dir))
    .filter(repo => repo.kind === 'main').map(repo => repo.root));
  if (!roots.size && !worker) return;
  roots.add(''); // edit requests can also carry repo-relative paths
  let config;
  try { config = JSON.parse(env[key] || '{}'); } catch { return; }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return;
  const { deniedVs, allowedSubroots } = worker ? vibesquadBoundaryRoots(env) : { deniedVs: [], allowedSubroots: [] };
  const normPrefix = (p) => p.replaceAll('\\', '/').replace(/\/+$/, '') + '/';
  const homeRaw = env.HOME || env.USERPROFILE || os.homedir();
  const homes = worker
    ? [...new Set([path.resolve(homeRaw), physical(path.resolve(homeRaw))].map((h) => h.replaceAll('\\', '/').replace(/\/+$/, '')))]
    : [];
  const { files, dirs } = worker ? workerRecords(env) : { files: [], dirs: [] };
  const targets = worker ? [...files, ...dirs.map(d => path.join(d, '*'))]
    : [...roots].flatMap(root => SOURCE_DIRS.map(dir => path.join(root, dir, '*')));
  const guardCtx = { worker, deniedVs, allowedSubroots, homes, normPrefix, targets };

  const topMap = applyPermissionMapGuard(config.permission, guardCtx);
  const next = { ...config, permission: topMap.permission };
  let topFallback = topMap.baseAction;
  if (Array.isArray(config.permissions)) {
    const topArr = applyPermissionsArrayGuard(config.permissions, { ...guardCtx, fallbackAction: topFallback });
    next.permissions = topArr.permissions;
    topFallback = topArr.baseAction;
  }
  for (const agentsKey of ['agent', 'agents']) {
    const group = config[agentsKey];
    if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
    const nextGroup = { ...group };
    let changed = false;
    for (const [agentName, agentCfg] of Object.entries(group)) {
      if (!agentCfg || typeof agentCfg !== 'object' || Array.isArray(agentCfg)) continue;
      const hasPerm = Object.hasOwn(agentCfg, 'permission') && agentCfg.permission !== undefined;
      const hasPerms = Array.isArray(agentCfg.permissions);
      if (!hasPerm && !hasPerms) continue;
      changed = true;
      const nextAgent = { ...agentCfg };
      let agentFallback = topFallback;
      if (hasPerm) {
        const res = applyPermissionMapGuard(agentCfg.permission, { ...guardCtx, fallbackAction: agentFallback });
        nextAgent.permission = res.permission;
        agentFallback = res.baseAction;
      }
      if (hasPerms) {
        nextAgent.permissions = applyPermissionsArrayGuard(agentCfg.permissions, { ...guardCtx, fallbackAction: agentFallback }).permissions;
      }
      nextGroup[agentName] = nextAgent;
    }
    if (changed) next[agentsKey] = nextGroup;
  }
  env[key] = JSON.stringify(next);
}

// Keep login parsing runner-local. Never return credentials or surface file/JSON
// errors (including possible snippets). Check again on each turn after rotation.
export function requireGrokLogin(env) {
  const home = env.HOME || env.USERPROFILE;
  const file = PROVIDERS.grok.credentialStore.grokUsage.authFile;
  try {
    if (home) {
      const auth = path.join(home, file.slice(2));
      const stat = statSync(auth);
      if (stat.isFile() && stat.size <= 1024 * 1024) {
        const expiry = JSON.parse(readFileSync(auth, 'utf8'))?.['cursor::session']?.expires_at;
        if (typeof expiry === 'string' && Date.parse(expiry) > Date.now()) return;
      }
    }
  } catch { /* Missing, unreadable or malformed means unavailable. */ }
  throw new Error('Grok subscription login unavailable or expired');
}

// The runner filters its private copy and direct ACP launches must do the same.
// Env keys are case-insensitive on Windows, including mixed-case inherited duplicates.
export function stripProviderEnv(provider, env) {
  const keys = PROVIDERS[provider]?.stripEnv;
  if (keys) for (const key of Object.keys(env)) if (keys.includes(key.toUpperCase())) delete env[key];
}

// roleModes: a readOnlyWorker's per-role modes (default PROVIDERS[id].roleModes); tests pin a readOnlyModes role with it.
// allowExplicitLead: test override for PROVIDERS[id].allowExplicitLead (default null -> read from registry).
// platform: tests pin win32, where a readOnlyWorker always runs its strict readOnlyModes mode (no git shim there).
export function createAcpAdapter({ spawnImpl, provider = 'opencode', name, command, args, mcp = true, mcpPath = mcpServerPath(), resolved, drainFile = null, roleModes = null, allowExplicitLead = null, platform = process.platform, homeDir = null, readCodexConfig = readFileSync, codexStartupTimeoutMs = CODEX_STARTUP_TIMEOUT_MS } = {}) {
  const id = PROVIDER_ALIASES[provider] ?? provider;
  const def = ACP_PROVIDERS[id];
  const providerReadOnly = Boolean(PROVIDERS[id]?.readOnlyWorker);
  const explicitLeadAllowed = Boolean(allowExplicitLead ?? PROVIDERS[id]?.allowExplicitLead);
  const grok = def === ACP_PROVIDERS.grok;
  const agy = def === ACP_PROVIDERS['antigravity-cli'];
  const codex = def === ACP_PROVIDERS.codex;
  const { commandHook, editPermissionConfig, acpResumeConfigEnv } = PROVIDERS[id] ?? customProviders().get(id) ?? {};
  if (!def && !command) throw new Error(`no ACP definition for provider "${provider}"`);
  const launch = !command && !args && !resolved ? def?.launch?.() : undefined;
  command ??= launch?.command ?? def.command;
  args ??= launch?.args ?? def.args;
  name ??= provider;
  resolved ??= launch ? launch.resolved : def?.resolve?.();
  return {
    name,
    allowsUnlistedModel: def?.allowsUnlistedModel,
    canPark: true, // sessions persist agent-side: resumed with session/resume or session/load, else a new session primed from our log
    start({ id: agentId, cwd, model, meta = {}, systemPrompt, env, emit, onExit, resume, history, currentMeta, budgetHome, afterCompact, resendRules, resendPrimer }) {
      if (resume) model = migrateProviderModelId(id, model);
      // idea-2976: explicit-pin Lead evaluation on a readOnlyWorker provider (e.g. grok) runs as a normal R17-guarded Lead
      // with VS MCP and stripped provider env keys, while workers and other roles keep the strict readOnlyWorker gate.
      const lead = !isWorkerAgent(meta, env)
        && String(meta.role ?? meta.labels?.role ?? '').trim().toLowerCase() === 'lead'
        && !isReviewProfile(meta.profile ?? meta.labels?.profile);
      if (grok && lead && explicitLeadAllowed && !model) {
        model = PROVIDERS.grok.models.find(row => row.status === 'active')?.routeId;
        if (!model) throw new Error('Grok Lead requires an active Grok subscription model');
      }
      const isExplicitLead = explicitLeadAllowed
        && (!grok || registryRow(`${GROK_SUB_PREFIX}${grokBuildModelId(model)}`)?.status === 'active')
        && lead;
      const readOnly = providerReadOnly && !isExplicitLead;
      // strictMode: a readOnlyModes mode (grok ask) is confirmed before any prompt and denies every ACP permission
      // except a validated HTTP(S) GET/HEAD `fetch` for its own session.
      // Other readOnlyWorker modes (grok default for Review/Pre-check, idea-2839) keep the shell; reviewToolRefusal and
      // the read-only git shim (applyReadOnlyGitShim) deny file and git writes.
      let strictMode = false;
      if (readOnly) {
        const profile = String(meta.profile ?? meta.labels?.profile ?? '').trim().toLowerCase();
        const modes = roleModes ?? PROVIDERS[id].roleModes;
        if (!isWorkerAgent(meta) || !Object.hasOwn(modes, profile)) {
          throw new Error(`${id} requires a Review or Pre-check worker`);
        }
        const strictModes = PROVIDERS[id].readOnlyModes ?? [];
        // win32 (1219C-G review M2): applyGitShim is a no-op there, so the VS_GIT_READ_ONLY layer is absent. Until a
        // Windows shim exists a readOnlyWorker keeps the strict path (first readOnlyModes mode: no shell permission).
        if (platform === 'win32' && !strictModes.length) throw new Error(`${id} has no strict read-only mode for Windows`);
        const winStrict = platform === 'win32' && !strictModes.includes(modes[profile]);
        meta = { ...meta, acpMode: winStrict ? strictModes[0] : modes[profile] };
        strictMode = strictModes.includes(meta.acpMode);
        // GIT_OPTIONAL_LOCKS=0: git status / describe never refresh (rewrite) the index for a read-only worker.
        env = { ...(env ?? process.env), VS_ROLE: 'worker', [GIT_READ_ONLY_ENV]: '1', GIT_OPTIONAL_LOCKS: '0' };
        // 1219C-G grok r3 H1: read-only by construction. The generated shim first on PATH fixes the flag and the check's node
        // itself, so the worker's `env -u VS_GIT_READ_ONLY git ...` still runs the helper-off plan. Throws (no start) if it
        // cannot be written. win32 runs the strict mode above instead.
        if (platform !== 'win32') applyReadOnlyGitShim(env, { platform });
        stripProviderEnv(id, env);
      } else if (isExplicitLead) {
        meta = { ...meta, acpMode: meta.acpMode ?? PROVIDERS[id]?.modes?.[0]?.[0] ?? 'default' };
        env = { ...(env ?? process.env) };
        stripProviderEnv(id, env);
      }
      if (grok) {
        const requested = grokBuildModelId(model);
        if (model && !requested) throw new Error('Grok Build requires a Grok model id');
        model = requested;
        requireGrokLogin(env);
      }
      env = localRouteEnv(def === ACP_PROVIDERS.opencode, model, env, { cwd });
      // acp-mid-turn-drain-gate: the $SHELL gate judges each command the agent hands its shell (drain veto for every role when the
      // runner has a drain file, R6 for workers). Only on a runner-built env (agentEnv copy); `env` undefined = the inherited env.
      const sourceGuard = usesSourceGuard(meta, env);
      const worker = isWorkerAgent(meta, env);
      const leadAgent = isLeadAgent(meta, env);
      const role = meta.role ?? meta.labels?.role;
      if ((worker || sourceGuard) && !env?.VS_ROLE && role) env = { ...(env ?? process.env), VS_ROLE: role };
      const reviewPolicy = Boolean(readOnly) || isReviewWorkerEnv(env) || (worker && isReviewProfile(meta.profile ?? meta.labels?.profile));
      const codexReview = reviewPolicy || isReviewProfile(meta.profile ?? meta.labels?.profile);
      const codexMode = id === 'codex' && (worker || isWorkerAgent(meta, {}) || codexReview)
        ? (codexReview || meta.acpMode === 'read-only' ? 'read-only' : 'workspace-write')
        : null;
      let codexTempGrant = null;
      if (codexMode) {
        let writableRoots = [];
        if (codexMode === 'workspace-write') {
          const profile = meta.profile ?? meta.labels?.profile;
          if (isCodexWriterProfile(profile)) {
            const grantResult = resolveCodexWriterTempGrant({
              agentId,
              platform,
              homeDir: homeDir ?? os.homedir(),
              vsHomes: [process.env.VIBESQUAD_HOME, env?.VIBESQUAD_HOME].filter(Boolean),
              env,
            });
            if (grantResult.root && grantResult.grant) {
              writableRoots = [grantResult.root];
              codexTempGrant = grantResult.grant;
            } else if (grantResult.reason) emit?.('warning', { message: grantResult.reason });
          }
        }
        env = pinCodexSandboxEnv(env, codexMode, { writableRoots });
      }
      const gate = commandHook !== 'permission' && Boolean(env) && (Boolean(drainFile) || worker || sourceGuard);
      if (env) env = applyShellGate(env === process.env ? { ...env } : env, { gate, drainFile });
      if (env && editPermissionConfig && (sourceGuard || worker)) guardEditPermissions(env, editPermissionConfig, cwd, worker);
      // acp-shell-gate-codex: codex runs a literal `/bin/bash -lc` and ignores $SHELL, so the same checks reach it through its native
      // PreToolUse hook instead, injected via codex-acp's CODEX_CONFIG (runner/codex-hook.mjs; guarded roles also lose TTY exec sessions).
      if (env && commandHook === 'config') {
        env = codexGateEnv(env, { gate, worker, warn: (message) => emit('warning', { message }) });
      }
      // Codex ACP forwards CODEX_CONFIG to thread/resume for both ACP restore methods.
      // Setting the model after the RPC returns is too late for the thread's resume-time model selection.
      const pinOnResume = Boolean(resume && model && acpResumeConfigEnv);
      if (pinOnResume) {
        const baseEnv = env ?? process.env;
        const config = JSON.parse(baseEnv[acpResumeConfigEnv] || '{}');
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
          throw new Error(`${acpResumeConfigEnv} must be a JSON object to resume with a pinned model`);
        }
        const family = modelFamily(model);
        const effort = family === model ? meta.thinkingOptionId : model.slice(family.length + 1, -1);
        config.model = family;
        if (effort) config.model_reasoning_effort = effort;
        env = { ...baseEnv, [acpResumeConfigEnv]: JSON.stringify(config) };
      }
      env = nativeAutoCompactEnv(id, cwd, env, readCodexConfig);
      // acp-shell-gate-agy-verify: agy types run_command into a PTY terminal, never `$SHELL -c`, so the same checks reach it through
      // its native PreToolUse hook instead: `--add-dir runner/agy-gate` loads that dir's .agents/hooks.json (runner/agy-hook.mjs).
      const spawnArgs = commandHook === 'add-dir' ? agyGateArgs(args, { gate }) : args;
      if (codexTempGrant) {
        const preSpawnCheck = verifyCodexWriterTempGrant(codexTempGrant);
        if (!preSpawnCheck.ok) {
          throw new Error(`Codex writer test-temp grant failed pre-spawn verification: ${preSpawnCheck.reason}`);
        }
      }
      const child = spawnNoShell(command, spawnArgs, { cwd, ...(resolved ? { resolved } : {}), ...(env ? { env } : {}) }, spawnImpl);
      let nextId = 1;
      const pending = new Map();
      const lifetime = new AbortController();
      let shutdownTimer;
      const stderrTail = []; // last agent stderr lines: codex-acp reports the real failure there and answers the RPC with a bare "Internal error"
      child.stdin.on('error', () => {}); // EPIPE from a write racing child exit: the 'exit' handler already reports it
      const write = (o) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
      const request = (method, params, timeoutMs) => new Promise((resolve, reject) => {
        lifetime.signal.throwIfAborted();
        const id = nextId++;
        const timer = timeoutMs && setTimeout(() => {
          pending.delete(id);
          reject(Object.assign(new Error(`${method} timed out`), { code: 'ACP_RPC_TIMEOUT' }));
        }, timeoutMs);
        pending.set(id, {
          method,
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        write({ id, method, params });
      });
      const sessionMcpServers = mcp && !readOnly ? [acpMcpServer(mcpServerSpec({ env, path: mcpPath }), env)] : [];
      let sessionId = null;
      let sessionReady = false;
      let codexPolicyError;
      let codexModeReported = false;
      let codexModePinned = false;
      const earlyCodexViolations = codexMode ? new Map() : null;
      const startupRequest = (method, params) => request(method, params, codexMode ? codexStartupTimeoutMs : undefined);
      const codexModeError = (actual) => new Error(`${name} left required Codex sandbox mode "${codexMode}" (reported "${actual ?? 'none'}")`);
      const stopForCodexPolicy = (error) => {
        stopped = true;
        codexPolicyError = error;
        lastError = error.message;
        endRequests(error);
        emit('error', { message: error.message });
        killTree(child);
      };
      const bindSession = (id) => {
        if (codexMode && (typeof id !== 'string' || !id)) throw new Error(`${name} did not identify the Codex session`);
        bindSessionId(id);
        const violation = earlyCodexViolations?.get(id);
        earlyCodexViolations?.clear();
        if (violation) throw violation;
      };
      const handshakeRulesPending = resume
        ? (typeof resendRules === 'boolean' ? resendRules : (typeof afterCompact === 'boolean' ? afterCompact : undefined))
        : undefined;
      let rulesDecided = false;
      let primerPending = false;
      let reportedMode;
      let wakeModeCheck;
      let promptInFlight = false;
      let promptOwnerReceipt;
      let imageCapable = false;
      let sessionReprompts = 0; // refusal re-prompts used by this session (cap MAX_REFUSAL_REPROMPTS)
      let turnRefusal = null; // idea-3372: the last command our own policy refused (reject_once) in the running prompt turn
      let cancelling = false; // cancel() sent: the aborted prompt's rejection and a following exit are ours, never an upstream failure
      let stopped = false; // set by kill(): pump() must not start another turn after the child is being torn down
      const queue = [];
      let initialSystem = systemPrompt || '';
      // idea-2913: a refused shell request comes back to the model as the provider's own "user rejected" text, so the
      // read-only worker learns up front that a rejection is the allowlist, not a person, and keeps reviewing.
      if (readOnly && !strictMode) initialSystem = `${initialSystem ? `${initialSystem}\n\n` : ''}${READ_ONLY_DENY_NOTE}`;
      let pendingSystem = initialSystem;
      let replaying = false; // session/load replays the old transcript as session/update; our log already has it
      let activeModel = model;
      let configOptions = [];
      let availableModelIds = [];
      let lastOfferedEfforts = [];
      let configuring = false;
      const effortChanges = [];

      const effortVariants = (family) => availableModelIds.filter((id) => modelFamily(id) === family && id !== family);

      function offeredEfforts() {
        const option = effortOption(configOptions);
        const family = modelFamily(activeModel);
        const levels = option ? optionValues(option) : effortVariants(family).map((id) => id.slice(family.length + 1, -1));
        return [...new Set(levels.filter((level) => typeof level === 'string' && level.trim()))];
      }

      function publishEffortUpdate() {
        if (!sessionReady || configuring || stopped) return;
        const efforts = offeredEfforts();
        if (efforts.length === lastOfferedEfforts.length && efforts.every((level, i) => level === lastOfferedEfforts[i])) return;
        lastOfferedEfforts = efforts;
        // A partial session event updates the offer without triggering session-start attestation again.
        emit('session', { efforts });
      }

      function effortRequest(effort, targetModel = activeModel) {
        const family = modelFamily(targetModel);
        const option = effortOption(configOptions);
        const configLevels = family === modelFamily(activeModel) ? optionValues(option) : [];
        const variants = effortVariants(family);
        const modelId = `${family}[${effort}]`;
        if (configLevels.includes(effort)) {
          return ['session/set_config_option', { sessionId, configId: option.id, value: effort }];
        }
        if (variants.includes(modelId)) return ['session/set_model', { sessionId, modelId }];
        const levels = [...new Set([...configLevels, ...variants.map((id) => id.slice(family.length + 1, -1))])];
        if (!levels.length) throw new Error(`${name}: thinking level is not supported by this session`);
        throw new Error(`${name}: reasoning effort "${effort}" is not offered (one of ${levels.join(', ')})`);
      }
      let ctxNow = 0; // latest usage_update.used (context size)
      let ctxPrev = resume ? null : 0; // context size at the end of the previous turn; null = unknown (resumed session restored an unseen history)
      let reportedCost; // agent-reported cumulative session cost (usage_update.cost), if any
      let costTotal = 0; // cumulative session cost, same convention as claude's total_cost_usd (the fold diffs it)
      let costKnown = false;
      let meterId, allowance, estimatedInput, estimatedOutput, promptEstimate;
      function cancel() {
        for (const q of queue.splice(0)) {
          if (q.steerOnly) emit('steer_dropped', steerDrop('cancelled', q));
          q.ownerReceipt?.settle(false);
        }
        if (promptInFlight) cancelling = true;
        interruptMeter();
        if (sessionId && !stopped) write({ method: 'session/cancel', params: { sessionId } });
      }

      // USD updates are session totals. Without them, each usage_update
      // reports the context of one model call, not the whole tool loop.
      function checkRunningCost(update, outputChars = 0) {
        if (!meterId) return;
        if (reportedCost === undefined) {
          if (Number.isFinite(update?.used) && update.used > 0) estimatedInput += update.used;
          estimatedOutput += outputChars / 4;
        }
        const { baseline, remaining } = allowance;
        const estimate = reportedCost === undefined
          ? estimateCostUsd(activeModel, { inputTokens: estimatedInput || promptEstimate, outputTokens: Math.ceil(estimatedOutput) })
          : reportedCost >= baseline ? reportedCost - baseline : reportedCost;
        if (estimate >= remaining) {
          cancel();
          emit('error', { reason: 'xai-budget-exhausted', message: 'xai-budget-exhausted: cancelled turn at estimated USD ' +
            estimate + ' (remaining USD ' + remaining + '). Verify the final charge before reconciling.' });
        }
      }
      // Teardown can detach the runner's event sink before the rejected RPC
      // reaches pump(). Record the interruption synchronously, at most once.
      function interruptMeter() {
        if (!meterId) return;
        const interrupted = { meterId };
        meterId = undefined;
        if (reportedCost !== undefined) interrupted.costUsd = reportedCost;
        emit('meter_interrupted', interrupted);
      }
      let modelUnavailable = null; // model selection failed: fail over this spawn without capping the provider
      let leadGuardModel = null; // idea-3109 r17 H1: { effort } when the Lead guard replaced the catalog pick
      let lastError = null; // latest session/prompt (or handshake) failure: the agent often exits right after it, so the exit must carry it
      let compacting = false; // a /compact prompt is in flight: its usage_update is the summarizer call's prompt, not the new context
      let compactSeen = false; // the agent's own compaction-completed marker arrived during that prompt (opencode, codex)
      let compactStarted = false; // a compaction-started marker arrived and has not yet completed
      let compactReArmed = false; // a compaction already emitted/re-armed rules; ignore a late/repeated completed marker without a new start
      let compactHeld = null; // the usage_update held back during that prompt: applied if the prompt did not compact after all
      let codexAgentSupportsCompact = false; // initialize agentInfo proves @agentclientprotocol/codex-acp >= 2.18.0
      let codexHasCompactCommand = false; // available_commands_update for this session includes { name: "compact" }
      let lastCompactSupported = false; // latest compactSupported published on session events (codex only)
      const pendingCodexCommandsBySession = new Map(); // M1: sessionId -> hasCompact buffered before sessionId is bound
      function bindSessionId(sid) {
        sessionId = sid;
        if (codex && sid && pendingCodexCommandsBySession.has(sid)) {
          codexHasCompactCommand = pendingCodexCommandsBySession.get(sid);
        }
        pendingCodexCommandsBySession.clear();
      }
      let activeCompactionId = null; // correlated compactionId currently in_progress (codex)
      const MAX_COMPLETED_COMPACTION_IDS = 128; // M3: bounded per-session replay retention
      const completedCompactionIds = new Set(); // bounded FIFO of `${sessionId}:${compactionId}`
      function rememberCompletedCompaction(sid, cid) {
        if (!sid || !cid) return;
        const key = `${sid}:${cid}`;
        completedCompactionIds.delete(key);
        completedCompactionIds.add(key);
        while (completedCompactionIds.size > MAX_COMPLETED_COMPACTION_IDS) {
          completedCompactionIds.delete(completedCompactionIds.values().next().value);
        }
      }
      function hasCompletedCompaction(sid, cid) {
        return Boolean(sid && cid && completedCompactionIds.has(`${sid}:${cid}`));
      }
      let compactPostUsageSeen = false; // real post-compaction usage_update observed after compaction_update(completed)
      let compactFailedInTurn = false; // compaction_update(failed|cancelled) observed in the running turn
      function publishCompactSupport() {
        if (!codex || !sessionReady || stopped) return;
        const next = Boolean(codexAgentSupportsCompact && codexHasCompactCommand);
        if (next === lastCompactSupported) return;
        lastCompactSupported = next;
        emit('session', { compactSupported: next, ...(sessionId ? { compactSessionId: sessionId } : {}) });
      }
      const synthCompact = SYNTH_COMPACT_PROVIDERS.has(PROVIDER_ALIASES[provider] ?? provider);
      // idea-3850: after a synthesized /compact (same process or resumed across a park), agy can emit a cached pre-compaction
      // usage_update at the start of the next turn (~100-260ms after session/prompt) before the model produces any output.
      // Hold back the first pre-output usage_update. A later update or a fresh transcript reading can replace it.
      let postCompact = Boolean(synthCompact && afterCompact);
      let turnHasModelOutput = false;
      let postCompactHeld = null;

      lineReader(child.stdout, (line) => {
        let m;
        try { m = JSON.parse(line); } catch { emit('raw', { line }); return; }
        if (m.id !== undefined && m.id !== null && !m.method) {
          const p = pending.get(m.id);
          pending.delete(m.id);
          if (p && m.error) {
            const error = new Error(rpcErrorText(m.error, stderrTail));
            // Match this response only. Stderr can still contain an error from an earlier attempt.
            error.activeWriter = m.error.data?.reason === 'thread_active_writer' || ACTIVE_WRITER_RE.test(rpcErrorText(m.error));
            p.reject(error);
          } else if (p) {
            if (codexModePinned && !stopped && (p.method === 'session/set_config_option' || p.method === 'session/set_model')) {
              const widened = codexModeOptions(m.result?.configOptions).find(o => o.currentValue !== codexMode);
              if (widened) {
                const error = codexModeError(widened.currentValue);
                p.reject(error);
                stopForCodexPolicy(error);
                return;
              }
            }
            p.resolve(m.result);
          }
        } else if (m.method === 'session/update') {
          const u = m.params?.update ?? {};
          // Policy updates can arrive during load replay or in the same stdout batch as an RPC reply.
          if (codexMode && !stopped) {
            const updateSession = m.params?.sessionId;
            const reported = u.sessionUpdate === 'current_mode_update' ? [u.currentModeId]
              : u.sessionUpdate === 'config_option_update' ? codexModeOptions(u.configOptions).map(o => o.currentValue)
              : [];
            for (const actual of reported) {
              if (!sessionId) {
                if (actual !== codexMode) earlyCodexViolations.set(updateSession, codexModeError(actual));
              } else if (updateSession === sessionId) {
                if (actual !== codexMode) {
                  stopForCodexPolicy(codexModeError(actual));
                  return;
                }
                codexModeReported = true;
              }
            }
          }
          // M3: during session/load replay, suppress replayed transcript and foreign updates,
          // but preserve current-session available_commands_update offers for the session being loaded.
          if (replaying) {
            if (codex && u.sessionUpdate === 'available_commands_update' && Array.isArray(u.availableCommands)) {
              const updSid = typeof m.params?.sessionId === 'string' && m.params.sessionId ? m.params.sessionId : null;
              const expectedSid = sessionId || resume;
              if (updSid && expectedSid && updSid === expectedSid) {
                const hasCompact = u.availableCommands.some((c) => c?.name === 'compact');
                if (!sessionId) {
                  if (pendingCodexCommandsBySession.size >= 8 && !pendingCodexCommandsBySession.has(updSid)) {
                    pendingCodexCommandsBySession.delete(pendingCodexCommandsBySession.keys().next().value);
                  }
                  pendingCodexCommandsBySession.set(updSid, hasCompact);
                } else {
                  pendingCodexCommandsBySession.delete(updSid);
                  codexHasCompactCommand = hasCompact;
                  publishCompactSupport();
                }
              }
            }
            return;
          }
          switch (u.sessionUpdate) {
            case 'current_mode_update':
              if (!strictMode || !sessionId || m.params.sessionId !== sessionId) break;
              reportedMode = u.currentModeId;
              wakeModeCheck?.();
              if (sessionReady && !stopped && reportedMode !== meta.acpMode) {
                stopped = true;
                emit('error', { message: `${name} left required mode ${meta.acpMode}` });
                killTree(child);
              }
              break;
            case 'config_option_update':
              if (sessionId && m.params.sessionId !== sessionId) break;
              if (Array.isArray(u.configOptions)) {
                configOptions = u.configOptions;
                publishEffortUpdate();
              }
              break;
            case 'available_commands_update': {
              if (!codex || !Array.isArray(u.availableCommands)) break;
              const updSid = typeof m.params?.sessionId === 'string' && m.params.sessionId ? m.params.sessionId : null;
              if (!updSid) break;
              const hasCompact = u.availableCommands.some((c) => c?.name === 'compact');
              if (!sessionId) {
                // M1: same-chunk setup response + command offer or reversed ordering before sessionId is bound.
                if (pendingCodexCommandsBySession.size >= 8 && !pendingCodexCommandsBySession.has(updSid)) {
                  pendingCodexCommandsBySession.delete(pendingCodexCommandsBySession.keys().next().value);
                }
                pendingCodexCommandsBySession.set(updSid, hasCompact);
                break;
              }
              if (updSid !== sessionId) break;
              // M1: latest same-session offer wins (including withdrawal); invalidate any cached offer.
              pendingCodexCommandsBySession.delete(updSid);
              codexHasCompactCommand = hasCompact;
              publishCompactSupport();
              break;
            }
            case 'compaction_update': {
              if (!codex || !sessionId || m.params?.sessionId !== sessionId) break;
              const cid = typeof u.compactionId === 'string' && u.compactionId.trim() ? u.compactionId.trim() : null;
              if (!cid || hasCompletedCompaction(sessionId, cid)) break;
              const trigger = compacting ? 'manual' : 'auto';
              if (u.status === 'in_progress') {
                if (!promptInFlight || cancelling || stopped || activeCompactionId !== null) break;
                activeCompactionId = cid;
                compactStarted = true;
                compactReArmed = false;
                if (!compacting) compactSeen = false;
                compactHeld = null;
                emit('compacting', { active: true, trigger, sessionId });
              } else if (u.status === 'completed') {
                if (!promptInFlight || activeCompactionId === null || cid !== activeCompactionId || compactSeen) break;
                rememberCompletedCompaction(sessionId, cid);
                activeCompactionId = null;
                compactStarted = false;
                compactHeld = null;
                if (cancelling || stopped) {
                  emit('compacting', { active: false, result: 'cancelled', trigger, sessionId });
                  break;
                }
                compactSeen = true;
                compactReArmed = true;
                compactPostUsageSeen = false;
                if (initialSystem && !pendingSystem) pendingSystem = initialSystem;
                emit('compacting', { active: false, trigger, sessionId });
                emit('compacted', { before: ctxNow || undefined, trigger, unmeasured: true, sessionId });
              } else if (u.status === 'failed' || u.status === 'cancelled') {
                if (activeCompactionId === null || cid !== activeCompactionId) break;
                rememberCompletedCompaction(sessionId, cid);
                activeCompactionId = null;
                compactStarted = false;
                compactHeld = null;
                compactFailedInTurn = true;
                // Never log raw provider error text (u.error): emit bounded status enum only.
                emit('compacting', { active: false, result: u.status, trigger, sessionId });
              }
              break;
            }
            case 'user_message_chunk':
              if (sessionId && m.params.sessionId === sessionId) promptOwnerReceipt?.settle(true);
              break;
            case 'agent_message_chunk':
            case 'agent_thought_chunk':
              if (codex && (!sessionId || m.params?.sessionId !== sessionId)) break;
              if (!codex && sessionId && m.params?.sessionId !== undefined && m.params.sessionId !== sessionId) break;
              if (sessionId && m.params.sessionId === sessionId) promptOwnerReceipt?.settle(true);
              if (u.content?.type === 'text') {
                if (promptInFlight && !compacting) {
                  turnHasModelOutput = true;
                  postCompactHeld = null; // any usage_update before model output was pre-call (stale)
                }
                emit(u.sessionUpdate === 'agent_message_chunk' ? 'output' : 'thought', { text: u.content.text, ...(codex && sessionId ? { sessionId } : {}) });
                if (meterId) checkRunningCost(null, u.content.text?.length);
              }
              break;
            case 'tool_call': {
              if (codex && (!sessionId || m.params?.sessionId !== sessionId)) break;
              if (!codex && sessionId && m.params?.sessionId !== undefined && m.params.sessionId !== sessionId) break;
              // A tool call for this prompt proves the provider started work before its final RPC response.
              if (sessionId && m.params.sessionId === sessionId) promptOwnerReceipt?.settle(true);
              if (promptInFlight && !compacting) {
                turnHasModelOutput = true;
                postCompactHeld = null; // the tool call alone cannot confirm the held usage_update
              }
              const rawCmd = u.kind === 'execute' ? (u.rawInput?.command ?? u.rawInput?.CommandLine ?? u.rawInput?.cmd ?? (typeof u.rawInput === 'string' ? u.rawInput : null)) : null;
              const command = typeof rawCmd === 'string' && rawCmd.trim() ? maskCommandSecrets(rawCmd).slice(0, 512) : undefined;
              const name = u.kind === 'execute' && typeof u.title === 'string' ? maskCommandSecrets(u.title) : u.title;
              emit('tool', { phase: 'call', id: u.toolCallId, name, kind: u.kind, ...(command ? { command } : {}) });
              break;
            }
            case 'usage_update': {
              const codexInCompact = codex && (activeCompactionId !== null || compacting);
              if (codex && ((codexInCompact && (!sessionId || m.params?.sessionId !== sessionId)) || (m.params?.sessionId !== undefined && (!sessionId || m.params.sessionId !== sessionId)))) break;
              if (!codex && sessionId && m.params?.sessionId !== undefined && m.params.sessionId !== sessionId) break;
              // K2b: during a /compact turn the reading is the summarizer call (agy: above the pre-compact size), never the new context.
              // M2: for Codex, also hold/discard summarizer usage while an auto-compaction is in_progress (activeCompactionId !== null).
              // Once manual compaction_update(completed) has been observed (compactSeen === true), a subsequent usage_update
              // for this session is the real post-compaction context reading.
              let heldUsage = false;
              const holdCodexSummarizer = codex && (activeCompactionId !== null || (compacting && !compactSeen));
              if (Number.isFinite(u.used) && (holdCodexSummarizer || (!codex && compacting))) { compactHeld = u; heldUsage = true; }
              else if (Number.isFinite(u.used) && postCompact && !turnHasModelOutput) {
                if (postCompactHeld) {
                  // Second usage_update in the same post-compact turn (stale pre-call reading followed by real LLM-call reading
                  // before a direct tool_call): this reading is real.
                  postCompactHeld = null;
                  postCompact = false;
                  ctxNow = u.used;
                  emit('usage', { contextTokens: u.used, contextMax: u.size });
                } else {
                  postCompactHeld = u;
                  heldUsage = true;
                }
              } else if (Number.isFinite(u.used)) {
                if (postCompact && !compacting) {
                  postCompact = false;
                  postCompactHeld = null;
                }
                if (codex && compacting && compactSeen) {
                  if (u.used > 0) {
                    compactPostUsageSeen = true;
                    ctxNow = u.used;
                    emit('usage', { contextTokens: u.used, contextMax: u.size, sessionId });
                  }
                } else {
                  ctxNow = u.used;
                  emit('usage', { contextTokens: u.used, contextMax: u.size, ...(codex && sessionId ? { sessionId } : {}) });
                }
              }
              // some agents report a cumulative session cost here; it beats our price-table estimate
              if (Number.isFinite(u.cost?.amount) && u.cost.amount >= 0 && (u.cost.currency ?? 'USD') === 'USD') reportedCost = u.cost.amount;
              if (meterId && !heldUsage) checkRunningCost(u);
              break;
            }
            case 'tool_call_update':
              if (codex && (!sessionId || m.params?.sessionId !== sessionId)) break;
              if (!codex && sessionId && m.params?.sessionId !== undefined && m.params.sessionId !== sessionId) break;
              emit('tool', { phase: 'update', id: u.toolCallId, status: u.status });
              break;
            case 'session_info_update': {
              // H3: Codex runtime compaction uses correlated current-session compaction_update exclusively, never generic session_info markers.
              if (codex) break;
              if (sessionId && m.params?.sessionId !== undefined && m.params.sessionId !== sessionId) break;
              const c = compactMarker(u);
              if (c?.status === 'started') {
                compactStarted = true;
                compactReArmed = false;
              } else if (c?.status === 'completed' && !compactSeen) {
                if (!compactStarted && !compacting && (c.reason === 'manual' || compactReArmed)) {
                  // Re-arm only for a repeated auto compaction (no start marker), never for a stale manual marker.
                  if (compactReArmed && c.reason !== 'manual' && initialSystem && !pendingSystem) pendingSystem = initialSystem;
                  break;
                }
                compactSeen = true;
                compactStarted = false;
                compactReArmed = true;
                if (initialSystem && !pendingSystem) pendingSystem = initialSystem;
                emit('compacted', { before: ctxNow || undefined, trigger: c.reason ?? (compacting ? 'manual' : 'auto') });
              }
              break;
            }
            default: break;
          }
        } else if (m.method && m.id !== undefined) {
          // Agent -> client request. The spike grants no permissions and no fs/terminal capabilities.
          let result = null;
          if (m.method === 'session/request_permission') {
            // Logged as request + resolved so pendingPermissions (derived from the log) is accurate for any future non-auto policy.
            const permId = String(m.params?.toolCall?.toolCallId ?? m.id);
            const rawTitle = m.params?.toolCall?.title;
            const toolName = typeof rawTitle === 'string' ? maskCommandSecrets(rawTitle) : rawTitle;
            emit('permission', { phase: 'request', id: permId, toolName });
            if (codexMode) {
              const denied = permissionOutcome(m.params, 'deny', { why: 'Codex sandbox policy denies ACP permission requests' });
              write({ id: m.id, result: denied });
              emit('permission', { phase: 'resolved', id: permId, outcome: denied.outcome.outcome === 'selected' ? 'rejected' : 'cancelled' });
              return;
            }
            // A strict read-only mode denies every request except a validated HTTP(S) GET/HEAD fetch for its own session.
            // Every ACP session under the Review policy, and every explicit Grok Lead session, answers only requests for
            // its own session and grants at most allow_once (never allow_always). Any call subject to a per-request
            // target guard (edit/delete/move or execute under worker/reviewPolicy/sourceGuard/shell-gate/commandHook)
            // also requires a matching sessionId and is capped at allow_once so a foreign session cannot resolve relative
            // paths against the wrong cwd and a cached allow_always cannot bypass the guard on later calls.
            const sessionBound = reviewPolicy || isExplicitLead;
            const toolKind = reviewToolKind(m.params?.toolCall);
            const editGuarded = Boolean(worker || reviewPolicy || sourceGuard) && ['edit', 'delete', 'move'].includes(toolKind);
            const execGuarded = Boolean(worker || reviewPolicy || sourceGuard || commandHook === 'permission' || gate) && toolKind === 'execute';
            const onceOnly = sessionBound || editGuarded || execGuarded;
            const sessionMismatch = !sessionId || m.params?.sessionId !== sessionId;
            const execCmd = toolKind === 'execute' ? toolCommandText(m.params?.toolCall) : null;
            const vsMcpCall = agy && sessionMcpServers.some((s) => s?.name === MCP_SERVER_NAME)
              && toolKind === 'execute' && !execCmd && leadAgent && !reviewPolicy && !readOnly && !strictMode
              && isAgyVibesquadPermission(m)
              && (() => {
                try {
                  const cur = typeof currentMeta === 'function' ? currentMeta() : undefined;
                  return isLeadAgent(cur, {}) && !isRetiredRole(cur?.role) && !isRetiredRole(cur?.labels?.role);
                } catch { return false; }
              })();
            const emptyExecRefusal = execGuarded && !execCmd && !vsMcpCall
              ? 'vs dir-guard: refused: execute permission request has no readable command, so it cannot be checked safely ' +
                '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad).'
              : null;
            const execMktempRefusal = () => (toolKind === 'execute'
              ? (emptyExecRefusal ?? mktempStateRefusal(execCmd ?? '', {
                cwd,
                env,
                powershell: /^powershell$/i.test(String(m.params?.toolCall?.tool_name ?? m.params?.toolCall?.name ?? m.params?.toolCall?.kind ?? '').trim()),
              }))
              : null);
            const why = isExplicitLead && !sessionReady
              ? 'Grok Lead refused a permission request before the session was ready'
              : sessionBound && sessionMismatch
              ? `${isExplicitLead ? 'Grok Lead' : 'Read-only worker'} refused a permission request for another session`
              : (editGuarded || execGuarded) && sessionMismatch
              ? 'vs dir-guard: refused: permission request sessionId is missing or does not match the active session ' +
                '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad).'
              : strictMode ? (m.params?.toolCall?.kind === 'fetch' ? reviewToolRefusal(m.params?.toolCall, cwd, env) : 'Read-only worker cannot grant ACP tool permissions')
              : readOnly ? (execMktempRefusal() ?? reviewToolRefusal(m.params?.toolCall, cwd, env))
              : reviewPolicy && toolKind === 'fetch' ? reviewFetchRefusal(m.params?.toolCall)
              : grok && isExplicitLead ? grokLeadToolRefusal(m.params?.toolCall, cwd, env)
              : worker || reviewPolicy ? (workerToolRefusal(m.params?.toolCall, cwd, env)
                ?? writeGuardRefusal(m.params?.toolCall, { cwd, env })
                ?? execMktempRefusal())
              : sourceGuard ? (emptyExecRefusal ?? sourceToolRefusal(m.params?.toolCall, cwd, env))
              : emptyExecRefusal;
            if (why) emit('warning', { message: why });
            result = permissionOutcome(m.params, why ? 'deny' : meta.permissionMode, { onceOnly, why });
            const rejected = result.outcome?.outcome === 'selected' && m.params.options?.find?.((o) => o?.optionId === result.outcome.optionId)?.kind === 'reject_once';
            emit('permission', { phase: 'resolved', id: permId, outcome: rejected ? 'rejected' : result.outcome?.outcome });
            if (rejected && why && reviewPolicy) {
              const kind = toolKind ?? 'other';
              turnRefusal = { cmd: kind === 'execute' ? refusedCommandName(toolName) : refusedToolName(toolName, kind), why: String(why), kind };
            }
          }
          write({ id: m.id, result });
        }
      });
      lineReader(child.stderr, (line) => { stderrTail.push(line); if (stderrTail.length > 5) stderrTail.shift(); emit('stderr', { line }); });
      const endRequests = (error) => {
        interruptMeter();
        clearTimeout(shutdownTimer);
        lifetime.abort(error);
        wakeModeCheck?.();
        for (const p of pending.values()) p.reject(error);
        pending.clear();
        for (const change of effortChanges.splice(0)) change.reject(error);
      };
      child.on('error', (err) => {
        endRequests(err);
        onExit({ code: null, error: spawnErrorMessage(command, err, { cwd }) });
      });
      child.on('exit', (code, signal) => {
        endRequests(new Error('process exited'));
        // idea-442: opencode answers a prompt with "Internal error: Internal service failure" (upstream model API) and exits 1 with
        // empty stderr. Say why on the exit so the status is loud and the server can cap the provider briefly.
        // modelUnavailable: our own killTree of a session that could not start ends with code null, so it counts without a non-zero code.
        if (!sessionReady && !modelUnavailable) {
          modelUnavailable = [lastError, ...stderrTail].find(message => MODEL_UNAVAILABLE_RE.test(message ?? ''));
          if (modelUnavailable) lastError = modelUnavailable;
        }
        const why = !stopped && !cancelling && lastError && ((code !== 0 && code !== null) || modelUnavailable);
        // Keep `error` and `failureFlags` unchanged when there was no RPC error so stderr text can never alter fault classification.
        const stderr = !stopped && !cancelling && !why && stderrTail.length && ((code !== 0 && code !== null) || Boolean(signal))
          ? formatStderrTail(stderrTail)
          : '';
        // A model-unavailable start is this spawn's problem, not the provider's: `modelUnavailable` (never `upstream`) makes the backend fail this one spawn over without a provider cap.
        const failureFlags = REGION_BLOCKED_RE.test(lastError ?? '')
          ? { regionBlocked: true, upstream: false }
          : modelUnavailable ? { modelUnavailable: true } : { upstream: UPSTREAM_FAILURE_RE.test(lastError) };
        const failure = codexPolicyError?.message ?? (why ? `${name} exited (code ${code}) after: ${lastError}` : null);
        onExit({ code, signal, ...(failure ? { error: failure, ...failureFlags } : {}), ...(stderr ? { stderr } : {}) });
      });

      const ready = (async () => {
        const init = await startupRequest('initialize', { protocolVersion: 1, clientCapabilities: codex ? { session: { compaction: {} } } : {} });
        codexAgentSupportsCompact = codex && isCodexCompactAgentInfo(init?.agentInfo);
        if (commandHook === 'config' && gate && process.platform !== 'win32' && env?.[CODEX_GATE_MARK_ENV]) {
          // The bridge queries its own app-server, using the same cwd and startup hook overrides. This RPC is read-only.
          let listing = await request('_codex/hooks/list', { cwd }, 5000).then((result) => result ?? {}).catch((error) => {
            lifetime.signal.throwIfAborted();
            emit('warning', { message: `Codex PreToolUse gate trust could not be verified: ${error.message}` });
            return undefined;
          });
          if (listing?.hooks?.length === 0) {
            // The thread-level pin is not visible to the sessionless RPC when the project disables hooks.
            const spawnCli = (cliArgs, probeCwd, probeEnv) => spawnNoShell(command, [...spawnArgs, ...cliArgs], {
              cwd: probeCwd, env: probeEnv, ...(resolved ? { resolved } : {}),
            }, spawnImpl);
            try {
              listing = await probeCodexHookTrust(env, spawnCli, lifetime.signal);
            } catch (error) {
              throw new Error(`Codex PreToolUse gate trust could not be verified by the isolated probe: ${error.message}`);
            }
          }
          if (listing !== undefined) verifyCodexHookTrust(env, listing);
        }
        imageCapable = !!init?.agentCapabilities?.promptCapabilities?.image;
        const sessionParams = { cwd, mcpServers: sessionMcpServers };
        const caps = init?.agentCapabilities ?? {};
        let s = null;
        if (resume) {
          // session/resume restores without replaying history, so prefer it; session/load replays (swallowed above).
          const via = caps.sessionCapabilities?.resume ? 'session/resume' : caps.loadSession ? 'session/load' : null;
          let reason = via ? null : 'agent advertises neither session/resume nor session/load';
          if (via) {
            replaying = via === 'session/load';
            try {
              const params = { sessionId: resume, ...sessionParams };
              for (let attempt = 0; ; attempt++) {
                try {
                  s = (await startupRequest(via, params)) ?? {};
                  break;
                } catch (e) {
                  lifetime.signal.throwIfAborted();
                  if (codexMode && e.code === 'ACP_RPC_TIMEOUT') throw e;
                  if (!e.activeWriter || attempt === RESUME_RETRY_DELAYS_MS.length) {
                    const attempts = attempt ? ` after ${attempt + 1} attempts` : '';
                    reason = `${via} failed${attempts}: ${e.message}`;
                    break;
                  }
                  // Park frees the runner slot while the previous process is still shutting down.
                  await delay(RESUME_RETRY_DELAYS_MS[attempt], undefined, { signal: lifetime.signal });
                }
              }
            } finally {
              replaying = false;
            }
            if (s) bindSession(resume);
          }
          const keepRules = typeof resendRules === 'boolean' ? resendRules : Boolean(afterCompact);
          const wantPrimer = !s || resendPrimer === true;
          if (!s) {
            postCompact = false; // the fallback starts a fresh session, which has no cached pre-compaction usage
            primerPending = true;
            emit('resume_fallback', { sessionId: resume, reason });
          } else if (!keepRules) {
            pendingSystem = ''; // the restored session already has its system prompt unless compaction dropped it
          }
          if (wantPrimer) {
            const primer = (await history?.()) ?? ''; // async: the runner reads the log in yielding slices (idea-307)
            if (primer) {
              pendingSystem = `${pendingSystem ? `${pendingSystem}\n\n` : ''}${primer}`;
              primerPending = true;
            } else {
              primerPending = false;
            }
          }
          rulesDecided = true;
        }
        if (!s) { s = await startupRequest('session/new', sessionParams); bindSession(s?.sessionId); }
        if (codexMode) {
          // Reapply even if the mode label already matches. On restore it can reflect the ACP client selection
          // while the underlying thread still has saved settings.
          const [option] = codexModeOptions(s.configOptions);
          codexModeReported = false;
          const state = option
            ? await startupRequest('session/set_config_option', { sessionId, configId: option.id, value: codexMode })
            : await startupRequest('session/set_mode', { sessionId, modeId: codexMode });
          lifetime.signal.throwIfAborted();
          const currentModes = codexModeOptions(state?.configOptions).map(o => o.currentValue);
          const reply = replyMode(state);
          if (reply !== undefined) currentModes.push(reply);
          if ((!currentModes.length && (option || !codexModeReported))
              || currentModes.some(mode => mode !== codexMode)
              || (state?.sessionId != null && state.sessionId !== sessionId)) {
            throw new Error(`${name} did not confirm required Codex sandbox mode "${codexMode}"`);
          }
          codexModePinned = true;
          if (codexTempGrant) {
            const postPinCheck = verifyCodexWriterTempGrant(codexTempGrant);
            if (!postPinCheck.ok) {
              throw new Error(`Codex writer test-temp grant failed post-handshake verification: ${postPinCheck.reason}`);
            }
          }
          if (Array.isArray(state?.configOptions)) s = { ...s, configOptions: state.configOptions };
        }
        // Model lists come either as `models` (opencode, agy: session/set_model) or as a `model` configOption
        // (codex-acp: session/set_config_option).
        const opt = (s.configOptions ?? []).find((o) => o.id === 'model' || o.category === 'model');
        const viaConfig = !s.models && !!opt;
        let current = s.models?.currentModelId ?? opt?.currentValue;
        configOptions = s.configOptions ?? [];
        const advertised = s.models?.availableModels ?? (opt?.options ?? []).map((o) => ({ modelId: o.value }));
        let offeredIds = advertised.map(m => m.modelId ?? m.id).filter(Boolean);
        if (grok) {
          offeredIds = offeredIds.filter(id => grokBuildModelId(id) === id);
          model ||= current;
          if (!model || !offeredIds.includes(model)) throw new Error('Grok Build requires an advertised Grok model id');
        }
        availableModelIds = s.models ? offeredIds : [];
        if (model) {
          const candidates = pinOnResume
            ? advertised.filter((m) => modelFamily(m?.modelId ?? m?.id) === modelFamily(model))
            : advertised;
          let id = resolveModelRequest(model, candidates, meta.thinkingOptionId, PROVIDER_ALIASES[provider] ?? provider);
          if (id && meta.thinkingOptionId && !viaConfig && id.startsWith(`${model}[`) && id !== `${model}[${meta.thinkingOptionId}]`) {
            const lv = advertised.map((m) => m?.modelId ?? m?.id).filter((i) => i?.startsWith(`${model}[`)).map((i) => i.slice(model.length + 1, -1));
            emit('stderr', { line: `reasoning effort "${meta.thinkingOptionId}" not offered for ${model} (${lv.join(', ')}); using ${id}` });
          }
          if (!pinOnResume && !id) {
            const fallbacks = catalogFallbacks(PROVIDER_ALIASES[provider] ?? provider, model);
            if (fallbacks.length) {
              const caps = isCheapModelCap(model) ? readCappedProviders({ useDiskCaps: true }) : {};
              id = fallbacks.find(fallback => offeredIds.includes(fallback) && !caps[fallback]);
            }
            if (id) emit('stderr', { line: `model "${model}" not in ${provider}'s catalog; using ${id}` });
          }
          // idea-3109 r17 H1: the model ACP actually sets obeys the Lead guard (server/lead-model-guard.mjs, the runner's own
          // _start re-check): a catalog fallback (Helium gone -> Hydrogen) on a Lead with no recorded owner pin lands on the
          // default chain's Gemini rung instead. The session event reports it (leadGuard) so the runner records the real model.
          const leadFix = id ? leadLaunchGuard({ meta, model: id }) : null;
          if (leadFix) {
            const fixed = resolveModelRequest(leadFix.model, advertised, leadFix.effort, PROVIDER_ALIASES[provider] ?? provider);
            if (!fixed) {
              modelUnavailable = modelUnavailableMessage(provider, leadFix.model, offeredIds, leadFix.effort);
              emit('stderr', { line: modelUnavailable });
              throw new Error(modelUnavailable);
            }
            emit('stderr', { line: `Lead model rule: ${id} needs an owner pin; using ${fixed}` });
            id = fixed;
            leadGuardModel = { effort: leadFix.effort };
          }
          if (!id && !advertised.length) {
            if (viaConfig || s.models || current === model) id = model;
            else if (pinOnResume && sessionId === resume && !current) {
              // A successful restore can omit model metadata. The startup config already pinned the model.
              current = model;
              id = model;
            }
          }
          if (!id) {
            const ids = advertised.map((m) => m?.modelId ?? m?.id).filter(Boolean);
            // Advertised only at another effort: name the routed effort instead of launching that variant.
            const otherEffort = meta.thinkingOptionId && resolveModelRequest(model, candidates) ? meta.thinkingOptionId : undefined;
            modelUnavailable = modelUnavailableMessage(provider, model, ids, otherEffort);
            emit('stderr', { line: modelUnavailable });
            throw new Error(modelUnavailable);
          }
          if (id !== current) {
            try {
              if (viaConfig) {
                const r = await startupRequest('session/set_config_option', { sessionId, configId: opt.id, value: id });
                if (Array.isArray(r?.configOptions)) {
                  configOptions = r.configOptions;
                  const reported = configOptions.find(o => o.id === opt.id)?.currentValue;
                  if (reported !== undefined && reported !== id) throw new Error(`agent reported model ${reported}`);
                }
              } else {
                const r = await startupRequest('session/set_model', { sessionId, modelId: id });
                if (Array.isArray(r?.configOptions)) configOptions = r.configOptions;
              }
              current = id;
            } catch (e) {
              if (codexMode) lifetime.signal.throwIfAborted();
              modelUnavailable = `set model ${id} failed: ${e.message}`;
              emit('stderr', { line: modelUnavailable });
              throw new Error(modelUnavailable, { cause: e });
            }
          }
        }
        // astra-a0: codex-acp (@agentclientprotocol/codex-acp 2.14.1, dist/index.js REASONING_EFFORT_CONFIG_ID) advertises effort as a select configOption
        // { id: 'reasoning_effort', category: 'thought_level' } whose values are the model's own levels; the spawn's thinkingOptionId is set through it
        // (session/set_config_option), after the model so the list is the chosen model's. A level the model does not offer is named, never silently swapped.
        // idea-3024 H1: for an attested Tier A Review (or when vs.attested-effort is set), fail closed like strictMode — throw if reasoning_effort is absent,
        // the level is not offered, set_config_option fails, or the effective currentValue is not confirmed before any prompt.
        const attestedEffort = String(meta?.labels?.['vs.attested-effort'] ?? '').trim().toLowerCase();
        const attestedTierA = String(meta?.labels?.['vs.attested-tier-a'] ?? '').trim().toLowerCase() === 'pass';
        const strictEffort = Boolean(attestedEffort) || attestedTierA;
        const effort = meta.thinkingOptionId || attestedEffort || undefined;
        const eopt = effortOption(configOptions);
        const canonicalProvider = PROVIDER_ALIASES[provider] ?? provider;
        const modelCarriesEffort = Boolean(current) && (
          current !== modelFamily(current) ||
          (providerUsesThinkingSuffixes(canonicalProvider) && splitThinkingSuffix(current).effort !== null)
        );
        let confirmedEffort;
        if (effort && (viaConfig || eopt || strictEffort) && !modelCarriesEffort) {
          const levels = optionValues(eopt);
          if (!eopt) {
            const msg = `reasoning effort "${effort}" not settable: ${name} advertises no reasoning_effort option`;
            if (strictEffort) throw new Error(msg);
            emit('stderr', { line: msg });
          } else if (Array.isArray(eopt.options) && !levels.includes(effort)) {
            const msg = `reasoning effort "${effort}" not offered for ${current ?? 'this model'} (${levels.join(', ') || 'none'}); using ${eopt.currentValue ?? 'its default'}`;
            if (strictEffort) throw new Error(msg);
            emit('stderr', { line: msg });
          } else if (effort !== eopt.currentValue) {
            try {
              const response = await startupRequest('session/set_config_option', { sessionId, configId: eopt.id, value: effort });
              if (Array.isArray(response?.configOptions)) configOptions = response.configOptions;
              const effective = effortOption(configOptions)?.currentValue;
              if (strictEffort && effective !== effort) {
                throw new Error(`${name} did not confirm required reasoning effort "${effort}" (got "${effective ?? 'none'}")`);
              }
              if (effective === effort) confirmedEffort = effective;
            } catch (e) {
              if (strictEffort || (codexMode && e.code === 'ACP_RPC_TIMEOUT')) throw e;
              emit('stderr', { line: `set reasoning effort ${effort} failed: ${e.message}` });
            }
          } else {
            confirmedEffort = eopt.currentValue;
          }
        }
        // The profile mode is this provider's own ACP mode (meta.acpMode); apply it only if the agent advertises it.
        const modes = (s.modes?.availableModes ?? []).map((m) => m.id);
        let mode = reportedMode ?? s.modes?.currentModeId;
        // Never send a prompt in the default mode when a mandatory mode is absent or rejected.
        if (strictMode && !modes.includes(meta.acpMode)) throw new Error(`${name} does not offer required mode ${meta.acpMode}`);
        if (!codexMode && meta.acpMode && s.modes && !modes.includes(meta.acpMode)) emit('stderr', { line: `mode "${meta.acpMode}" not offered by ${name}; using ${mode ?? 'its default'}` });
        if (codexMode) mode = codexMode;
        else if (meta.acpMode && modes.includes(meta.acpMode) && meta.acpMode !== mode) {
          try {
            reportedMode = undefined;
            const state = await request('session/set_mode', { sessionId, modeId: meta.acpMode });
            if (strictMode) {
              // Require positive confirmation. current_mode_update can arrive
              // on either side of an empty RPC acknowledgement.
              const current = replyMode(state);
              if (!current && !reportedMode) {
                await new Promise(resolve => {
                  const timer = setTimeout(resolve, 1000);
                  wakeModeCheck = () => { clearTimeout(timer); resolve(); };
                });
                wakeModeCheck = undefined;
              }
              lifetime.signal.throwIfAborted();
              if (!modeConfirmed({ mode: meta.acpMode, reported: reportedMode, state, sessionId })) {
                throw new Error(`${name} did not confirm required mode ${meta.acpMode}`);
              }
            }
            mode = meta.acpMode;
          } catch (e) {
            if (strictMode) throw e;
            emit('stderr', { line: `set_mode ${meta.acpMode} failed: ${e.message}` });
          }
        }
        // modes/models the agent really offers, so the UI lists only those and a live change to anything else is refused up front
        activeModel = current ?? model;
        if (grok && isExplicitLead && registryRow(`${GROK_SUB_PREFIX}${grokBuildModelId(activeModel)}`)?.status !== 'active') {
          throw new Error('Grok Lead requires an active Grok subscription model');
        }
        if (codexMode) lifetime.signal.throwIfAborted();
        if (codexTempGrant) {
          const postHandshakeCheck = verifyCodexWriterTempGrant(codexTempGrant);
          if (!postHandshakeCheck.ok) {
            throw new Error(`Codex writer test-temp grant failed post-handshake verification: ${postHandshakeCheck.reason}`);
          }
        }
        sessionReady = true;
        lastOfferedEfforts = offeredEfforts();
        lastCompactSupported = codex ? Boolean(codexAgentSupportsCompact && codexHasCompactCommand) : false;
        emit('session', { sessionId, model: current ?? (budgetPool(provider, activeModel) ? activeModel : undefined), ...(confirmedEffort ? { effort: confirmedEffort } : {}), ...(leadGuardModel ? { leadGuard: leadGuardModel } : {}), mode, modes: readOnly || codexMode ? [mode] : modes, models: offeredIds, efforts: lastOfferedEfforts, ...(codex ? { compactSupported: lastCompactSupported } : {}) });
      })();
      let failed = null;
      ready.catch((e) => {
        if (lifetime.signal.aborted) return; // kill or process exit already owns teardown
        // A session that never came up is dead: surface it and end the process so the agent reads as exited, not "starting".
        failed = e;
        lastError = e.message;
        if (codexMode) {
          stopForCodexPolicy(e);
          return;
        }
        emit('error', { message: e.message });
        killTree(child);
      });

      let running = false;
      // The drop names the runner's input event (inputSeq) so the fresh-session recap can skip it (idea-214).
      const steerDrop = (reason, q) => ({ reason, chars: q.text.length, ...(Number.isInteger(q.inputSeq) ? { input: q.inputSeq } : {}) });
      // A steer-only prompt (idea-169) never runs as a session/prompt of its own: ACP cannot inject into a running prompt,
      // so leading steer-only items ride along with the next real prompt, and ones left with no real prompt behind them
      // are dropped when the turn ends (running them would start a new turn).
      const dropOrphanSteers = () => {
        if (!queue.length || queue.some((q) => !q.steerOnly)) return;
        for (const q of queue.splice(0)) emit('steer_dropped', steerDrop('turn-ended', q));
      };
      // True while a send would join work already under way (a prompt in flight or a real one queued).
      const steerable = () => !failed && !stopped && (promptInFlight || queue.some((q) => !q.steerOnly));
      async function pump() {
        if (!sessionReady || promptInFlight || configuring || stopped) return;
        if (effortChanges.length) {
          configuring = true;
          while (effortChanges.length) {
            const { effort, resolve, reject } = effortChanges.shift();
            try {
              const [method, params] = effortRequest(effort);
              const response = await request(method, params);
              if (Array.isArray(response?.configOptions)) configOptions = response.configOptions;
              if (params.modelId) activeModel = params.modelId;
              resolve();
            } catch (error) { reject(error); }
          }
          configuring = false;
          if (stopped) return;
          publishEffortUpdate();
        }
        // Retirement can happen while a prompt waits for the handshake or an earlier RPC.
        while (queue[0]?.ownerReceipt && !queue[0].ownerReceipt.pending()) queue.shift();
        dropOrphanSteers();
        if (!queue.length) {
          if (running) {
            running = false;
            emit('status', { status: 'idle' });
          }
          return;
        }
        promptInFlight = true;
        cancelling = false;
        const steers = [];
        while (queue[0]?.steerOnly) steers.push(queue.shift());
        const real = queue.shift();
        const next = steers.length ? { text: [...steers.map((q) => q.text), real.text].join('\n\n'), images: [...steers.flatMap((q) => q.images ?? []), ...(real.images ?? [])] } : real;
        const compactPrompt = COMPACT_PROMPT_RE.test(next.text);
        let text = next.text;
        const sentSystem = !compactPrompt && pendingSystem ? pendingSystem : '';
        const sentPrimer = Boolean(sentSystem && primerPending);
        if (sentSystem) text = `${sentSystem}\n\n${text}`; // ACP has no system slot: lead the first turn (and first turn after compaction) with it
        if (!running) {
          running = true;
          // A fresh turn after an idle gap: a prior turn's failure must not be read as this turn's cause. A queued
          // prompt pumped with running already true keeps lastError (the immediately-preceding failure is the cause).
          lastError = null;
          emit('status', { status: 'running' });
        }
        // ACP image content blocks need the agent's promptCapabilities.image; without it say so instead of dropping silently.
        const images = next.images ?? [];
        if (images.length && !imageCapable) {
          text += `\n\n[${images.length} image attachment(s) omitted: this agent does not accept image input]`;
          emit('stderr', { line: 'agent does not advertise promptCapabilities.image; images dropped' });
        }
        const prompt = [{ type: 'text', text }, ...(imageCapable ? images.map((i) => ({ type: 'image', data: i.data, mimeType: i.mimeType })) : [])];
        compacting = compactPrompt;
        compactSeen = false;
        compactHeld = null;
        compactPostUsageSeen = false;
        compactFailedInTurn = false;
        turnHasModelOutput = false;
        postCompactHeld = null;
        const transcript = synthCompact && sessionId ? agyTranscriptPath(sessionId) : undefined;
        const transcriptStart = transcript && (compactPrompt || postCompact) ? fileSizeOf(transcript) : undefined;
        try {
          // Only here is the actual selection known and every queued turn
          // serialized behind the preceding turn_done, including on resume.
          if (grok) requireGrokLogin(env);
          const pool = budgetPool(provider, activeModel);
          if (pool) {
            allowance = await poolAllowance(pool, budgetHome, activeModel, { id: agentId, sessionId });
            const { warning } = allowance;
            estimatedInput = estimatedOutput = 0;
            promptEstimate = (ctxPrev ?? 0) + Math.ceil(text.length / 4);
            if (stopped || cancelling) throw new Error('prompt cancelled during budget check');
            if (warning) emit('stderr', { line: warning });
            // A previous cumulative total is not evidence of a zero-cost turn.
            reportedCost = undefined;
            costKnown = false;
            lifetime.signal.throwIfAborted();
          }
          if (real.ownerReceipt && !real.ownerReceipt.pending()) {
            // The prompt settled during budget admission. Keep its steers for the next real prompt.
            queue.unshift(...steers);
            compacting = false;
            return;
          }
          if (pool) {
            // An unmatched start survives even a hard runner restart. Only
            // write it after admission, immediately before the billable RPC.
            meterId = randomUUID();
            emit('meter_start', { meterId });
          }
          if (sentSystem) { pendingSystem = ''; primerPending = false; }
          const ctxStart = ctxPrev;
          turnRefusal = null;
          promptOwnerReceipt = real.ownerReceipt;
          let r = await request('session/prompt', { sessionId, prompt });
          real.ownerReceipt?.settle(Boolean(r && r.stopReason !== 'cancelled'));
          promptOwnerReceipt = undefined;
          // idea-3372: Grok 2.0.21 ends the whole turn (stopReason cancelled) right after a reject_once, on its own, so the Review
          // parked with NO VERDICT. When that cancel follows our own refusal (not a cancel()/kill), re-prompt the same session with
          // the reason, at most MAX_REFUSAL_REPROMPTS times. No reject in the turn: no re-prompt.
          while (r?.stopReason === 'cancelled' && turnRefusal && !cancelling && !stopped && sessionReprompts < MAX_REFUSAL_REPROMPTS) {
            const text2 = refusalReprompt(turnRefusal.cmd, turnRefusal.why, turnRefusal.kind);
            sessionReprompts++;
            emit('warning', { message: `idea-3372: turn cancelled after refused ${turnRefusal.kind && turnRefusal.kind !== "execute" ? "tool" : "command"} ${turnRefusal.cmd}; re-prompting (${sessionReprompts}/${MAX_REFUSAL_REPROMPTS})` });
            turnRefusal = null;
            r = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: text2 }] });
          }
          const cancelledByRefusal = r?.stopReason === 'cancelled' && !cancelling && !stopped && turnRefusal ? turnRefusal.cmd : null;
          const wasManualCompact = compacting;
          compacting = false;
          if (codex && activeCompactionId !== null) {
            rememberCompletedCompaction(sessionId, activeCompactionId);
            activeCompactionId = null;
            compactStarted = false;
            compactHeld = null;
            compactFailedInTurn = true;
            emit('compacting', { active: false, result: (cancelling || stopped || r?.stopReason === 'cancelled') ? 'cancelled' : 'failed', trigger: wasManualCompact ? 'manual' : 'auto', ...(sessionId ? { sessionId } : {}) });
          }
          if (pool && (cancelling || stopped || r?.stopReason === 'cancelled')) {
            interruptMeter();
            return;
          }
          // Real per-turn tokens from PromptResponse.usage; else estimate from context-size growth (marked estimated).
          let tok = parseAcpUsage(r?.usage);
          const compacted = compactPrompt && (compactSeen || (synthCompact && r?.stopReason === 'end_turn' && BARE_COMPACT_RE.test(text)));
          let usage = null;
          if (compacted) {
            if (codex) {
              // Codex requires real correlated compaction_update(completed) and credible post-compaction usage_update.
              // Never manufacture an estimate from summarizer PromptResponse.usage: if no post-compact usage_update
              // arrived, emit no usage so the meter keeps its pre-compact value and compact-step fails closed (unmeasured).
              if (initialSystem && !pendingSystem) pendingSystem = initialSystem;
              compactReArmed = true;
              compactStarted = false;
              ctxPrev = compactPostUsageSeen ? ctxNow : null;
            } else {
              // K2b: no reading of the new context exists until the next real turn, so the meter shows the summary (this turn's
              // output) as an estimate now: the stale pre-compact figure would read as still over the cap and hand off right after
              // a good compaction. The next turn's usage_update / transcript reading replaces it; its delta baseline is unknown.
              // No PromptResponse.usage (Review-Sonnet m1): the summarizing call's output from the agy transcript lines this turn wrote.
              // Neither: no usage is emitted (the meter keeps its pre-compact value, compact-step reports still-over: fails safe) and
              // the boundary says `unmeasured`, so the live okRate check can count it apart from a compaction that did not shrink.
              let after = tok?.outputTokens > 0 ? tok.outputTokens : undefined;
              let afterSource = after !== undefined ? 'usage' : undefined;
              if (after === undefined && transcriptStart !== undefined) {
                after = plannerOutputSince(transcript, transcriptStart);
                if (after !== undefined) afterSource = 'transcript';
              }
              if (!compactSeen) emit('compacted', { before: ctxNow || undefined, after, trigger: 'manual', synthesized: true, ...(afterSource ? { afterSource } : { unmeasured: true }) });
              if (initialSystem && !pendingSystem) pendingSystem = initialSystem;
              compactReArmed = true;
              compactStarted = false;
              ctxNow = 0;
              ctxPrev = null;
              if (after !== undefined) {
                usage = { contextTokens: after, estimated: true, compacted: true };
                if (synthCompact) postCompact = true;
              }
            }
          } else {
            const turnCancelled = cancelling || stopped || r?.stopReason === 'cancelled';
            postCompactHeld = null;
            if (compactPrompt) compactStarted = false;
            else if (!compactSeen && !compactStarted) compactReArmed = false;
            if (codex && compactPrompt) {
              // Failed, cancelled, or non-compacted Codex /compact: discard any held summarizer usage and never emit
              // summarizer PromptResponse.usage as the session context meter.
              compactHeld = null;
            } else {
              if (compactHeld) { ctxNow = compactHeld.used; emit('usage', { contextTokens: compactHeld.used, contextMax: compactHeld.size }); } // an ordinary turn after all
              let estimated = false;
              if (!tok && ctxNow > 0 && ctxStart !== null) {
                const promptTokens = Math.ceil(text.length / 4);
                const grew = ctxNow - ctxStart;
                tok = { inputTokens: ctxStart + promptTokens, outputTokens: Math.max(0, grew - promptTokens), cachedReadTokens: 0 };
                estimated = true;
              }
              ctxPrev = postCompact && ctxNow === 0 ? null : ctxNow;
              // agy: exact last-call context from its transcript. Fallback (provider not agy, or no transcript file yet): the
              // turn's summed input+output, an UPPER BOUND that overstates by the number of model calls in the loop.
              // After a compact, read even without totals and skip older lines so an empty turn keeps the compact estimate.
              const readTranscript = postCompact ? !turnCancelled : Boolean(tok);
              const ctxAgy = ctxNow === 0 && transcript && readTranscript ? lastPlannerContext(transcript, postCompact ? (transcriptStart ?? 0) : 0) : undefined;
              const turnTokens = tok ? tok.inputTokens + tok.outputTokens : undefined;
              // contextTokens stays on the event (agy sends no usage_update) so the context meter keeps working
              if (ctxAgy !== undefined || (turnTokens !== undefined && (!postCompact || (!turnCancelled && turnTokens > 0)))) {
                if (postCompact && !turnCancelled) postCompact = false;
                usage = { contextTokens: ctxNow > 0 ? ctxNow : (ctxAgy ?? turnTokens), ...(estimated ? { estimated: true } : {}) };
              }
            }
          }
          let turnCost = null;
          // A compacted turn with no measure at all emits no usage: the meter keeps its pre-compact value (compact-step: still-over).
          // `compacted: true` marks the estimate: the server's crossing tracker never re-arms on it (compact-crossing isCompactEstimate).
          if (usage) emit('usage', { contextTokens: usage.contextTokens, ...(tok ? { inputTokens: tok.inputTokens, outputTokens: tok.outputTokens, ...(tok.cachedReadTokens ? { cachedReadTokens: tok.cachedReadTokens } : {}), ...(tok.cachedWriteTokens ? { cachedWriteTokens: tok.cachedWriteTokens } : {}) } : {}), ...(usage.estimated ? { estimated: true } : {}), ...(usage.compacted ? { compacted: true } : {}) });
          // Plan usage draws on a subscription allowance, even when a list price exists.
          if (tok && !isPlanBilledModel(activeModel, provider)) turnCost = estimateCostUsd(activeModel, tok);
          const done = { stopReason: r?.stopReason, ...(codex && compacted && sessionId ? { sessionId } : {}) };
          // M3: capture real PromptResponse.usage input/output counts separately from context-window usage_update samples
          // so Codex compaction spend is recorded on the exact attempt without polluting or faking contextTokens.
          if (codex && compacted && tok) {
            done.promptUsage = {
              inputTokens: tok.inputTokens,
              outputTokens: tok.outputTokens,
              ...(tok.cachedReadTokens ? { cachedReadTokens: tok.cachedReadTokens } : {}),
              ...(tok.cachedWriteTokens ? { cachedWriteTokens: tok.cachedWriteTokens } : {}),
            };
          }
          if (cancelledByRefusal) {
            done.cancelledByRefusedCommand = cancelledByRefusal;
            done.note = `cancelled by refused ${turnRefusal?.kind && turnRefusal.kind !== 'execute' ? 'tool' : 'command'}: ${cancelledByRefusal}`;
            emit('warning', { message: done.note });
          }
          if (reportedCost !== undefined) { costTotal = reportedCost; costKnown = true; }
          else if (turnCost !== null) { costTotal += turnCost; costKnown = true; done.costEstimated = true; } // price-table figure, not provider-billed
          if (costKnown) done.costUsd = costTotal;
          lastError = null;
          if (meterId) done.meterId = meterId;
          meterId = undefined;
          emit('turn_done', done);
        } catch (e) {
          interruptMeter();
          const wasManualCompact = compacting;
          compacting = false;
          compactStarted = false;
          compactHeld = null;
          compactPostUsageSeen = false;
          if (codex && activeCompactionId !== null) {
            rememberCompletedCompaction(sessionId, activeCompactionId);
            activeCompactionId = null;
            emit('compacting', { active: false, result: (cancelling || stopped) ? 'cancelled' : 'failed', trigger: wasManualCompact ? 'manual' : 'auto', ...(sessionId ? { sessionId } : {}) });
          }
          postCompactHeld = null;
          if (sentSystem && !pendingSystem) { pendingSystem = sentSystem; if (sentPrimer) primerPending = true; }
          if (!cancelling && !stopped) lastError = e.message;
          emit('error', { message: e.message, ...(e.reason ? { reason: e.reason } : {}) });
          // Close the failed Codex prompt before pumping queued work. Otherwise its error is
          // carried into the next prompt and reported against that prompt's idle boundary.
          if (provider === 'codex' && running && !cancelling && !stopped && !lifetime.signal.aborted) {
            running = false;
            emit('status', { status: 'idle' });
          }
        } finally {
          promptOwnerReceipt = undefined;
          if (real.ownerReceipt?.pending()) real.ownerReceipt.settle(false);
          promptInFlight = false;
          if (!stopped) {
            pump();
          } else if (running) {
            running = false;
            emit('status', { status: 'idle' });
          }
        }
      }
      return {
        interruptMeter, // flush any partial cost before shutdown detaches the event sink
        pid: child.pid, // the runner probes this tree for background work before an after-turn park
        ready, // the session handshake: a prompt-less resume reads `starting` until it resolves
        steerable,
        get configPending() { return configuring || effortChanges.length > 0; },
        get rulesPending() { return (sessionReady || rulesDecided) ? Boolean(pendingSystem) : handshakeRulesPending; },
        get primerPending() { return (sessionReady || rulesDecided) ? primerPending : ((primerPending || (Boolean(resume) && resendPrimer === true)) ? true : undefined); },
        validateEffort(effort, targetModel) {
          if (!sessionReady || stopped || lifetime.signal.aborted) throw new Error(`${name}: no live session ready to change thinking level`);
          // A restart refreshes model-specific config options after selecting the target model.
          if (targetModel !== undefined && modelFamily(targetModel) !== modelFamily(activeModel) && effortOption(configOptions)) return;
          effortRequest(effort, targetModel);
        },
        setEffort(effort) {
          return new Promise((resolve, reject) => {
            effortChanges.push({ effort, resolve, reject });
            pump();
          });
        },
        // opts.steerOnly (idea-169): joins the running turn or is dropped (returns false now, or a steer_dropped event later);
        // it never starts a session/prompt of its own.
        send(text, { images = [], steerOnly = false, inputSeq, ownerReceipt } = {}) {
          if (failed) throw new Error(`agent session failed to start: ${failed.message}`);
          if (steerOnly && !steerable()) return false;
          queue.push({ text, images, ownerReceipt, ...(steerOnly ? { steerOnly: true, inputSeq } : {}) });
          ready.then(pump, () => {});
          return true;
        },
        // Cancel ends the current turn AND drops prompts queued behind it (a cancelled lane must not resume on stale asks).
        // Differs from the claude adapter, whose cancel only interrupts the current turn and lets later prompts run.
        cancel,
        kill() {
          if (lifetime.signal.aborted) return;
          stopped = true;
          interruptMeter();
          lifetime.abort(new Error('process stopped'));
          if (def?.gracefulStdioShutdown && sessionReady && !promptInFlight) {
            // codex-acp handles EOF by shutting down app-server, which releases the thread writer.
            shutdownTimer = setTimeout(() => killTree(child), STDIO_SHUTDOWN_GRACE_MS);
            shutdownTimer.unref();
            child.stdin.end();
          } else killTree(child);
        },
      };
    },
  };
}

// ACP wants env as a [{name, value}] list. The per-agent token (X1a) goes in as a literal: this frame lives in memory and
// on the child's stdin only (stdin frames are never logged; only unparseable stdout lines emit `raw`, redacted by the runner).
export function acpMcpServer(spec, env = {}) {
  const list = Object.entries(spec.env).map(([name, value]) => ({ name, value }));
  if (env?.VS_AGENT_TOKEN) list.push({ name: 'VS_AGENT_TOKEN', value: String(env.VS_AGENT_TOKEN) });
  return { name: spec.name, command: spec.command, args: spec.args, env: list };
}

// idea-2913: first-turn note for a read-only worker that keeps its shell (Grok Review/Pre-check default mode). The runner
// answers each refused request with reject_once, which Grok reports to the model as "The user rejected this action; stop
// and ask": this says the rejection is the allowlist, so the reviewer continues instead of ending its turn.
// idea-3372: re-prompt after Grok cancels the turn on our own refusal.
export const MAX_REFUSAL_REPROMPTS = 5;
export const refusedCommandName = (title) => String(title ?? '').replace(/^Execute\s+`?/, '').replace(/`$/, '').slice(0, 200) || 'a command';
// Any refused tool request (edit/write, sub-agent, other) is named with its kind and title (path included), never as a command.
export const refusedToolName = (title, kind) => `${kind} request ${String(title ?? '').slice(0, 200) || '(untitled)'}`;
export const refusalReprompt = (cmd, why, kind = 'execute') => (kind === 'execute'
  ? `Command ${cmd} was refused by the read-only policy: ${why}. Continue the review without it and end with your verdict line.`
  : `The tool ${cmd} was refused by the read-only policy: ${why}. Continue the review without it: do not retry it and do not start sub-agents; keep reading and searching directly, and end with your verdict line.`);
export const READ_ONLY_DENY_NOTE = `[VibeSquad read-only worker] The runner, not a person, answers your tool permission requests. `
  + `File edits, writes inside a checkout, git writes and any shell command off the read-only allowlist (${REVIEW_COMMANDS.join(', ')}; `
  + `no exec wrappers but xargs; no vs, unset, export or env) are rejected. A rejected call did not run: do not stop or ask about it; `
  + `carry on with allowlisted commands and finish your report with its verdict.`;

// Restart drain (Runner.setDrain / setRequestDrain) and R6 mid-turn: Claude Code's --settings PreToolUse hook
// (adapters/claude.mjs drainHookSettings + runner/drain-hook.mjs) refuses before a tool runs. ACP only sends
// session/request_permission when the provider asks. Grok bypasses $SHELL and auto-runs reads, so denying every
// request cannot enforce a mid-turn drain there. For shell-aware providers start() points $SHELL at the shell gate
// (runner/shell-gate.mjs applyShellGate, acp-mid-turn-drain-gate): each command the agent hands `$SHELL -c` is judged once, at
// depth 0, by the hook's own checks (a self-backgrounding command during a drain; a worker's long sleep / poll loop). agy and codex
// ignore $SHELL and get the same checks from their native PreToolUse hooks (runner/agy-hook.mjs, runner/codex-hook.mjs). A
// provider-native async run (no `&` in the text) and other providers that ignore $SHELL stay turn-end only: Runner._drainRefusesHold
// stops background shells started after the drain began and tells the agent why on its next input
// (docs/lanes/model-agnostic-ops/SPEC.md, Workarounds).
// Auto-approve unless the lane explicitly asks to deny (meta.permissionMode === 'deny'); a profile's own mode
// (e.g. "default") never denies, it is the provider's ACP mode.
// onceOnly (session-bound roles or per-request guarded edit/execute calls): only allow_once. allow_always would let
// the provider run later calls of that kind without asking, past these checks; a request with no allow_once option is refused like a deny.
// idea-2913: a deny picks the request's reject_once option. ACP "cancelled" means the prompt turn was cancelled, so Grok
// ended the whole Review turn (stopReason cancelled, NO-VERDICT) on one off-allowlist command; reject_once refuses only
// this call and the turn goes on. reject_always is never picked (Grok saves it as a project rule); a request with no
// reject_once option is still cancelled. `why` rides in _meta (ACP's extension slot); the model-readable reason is the
// first-turn READ_ONLY_DENY_NOTE, since Grok shows the model its own fixed reject text.
// idea-2916 L2: the picked reject_once must name that option alone: a non-empty string optionId no other option carries (an
// id shared with an allow option could be read as the allow). Only `kind` counts, never the option's name; no such option:
// cancelled.
const isUniqueOptionId = (options, o) => typeof o?.optionId === 'string' && o.optionId.trim() !== ''
  && options.filter((x) => x != null && x.optionId != null && String(x.optionId) === o.optionId).length === 1;
function permissionOutcome(params, mode, { onceOnly = false, why } = {}) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const refuse = (reason = why) => {
    const reject = options.find((o) => o?.kind === 'reject_once' && isUniqueOptionId(options, o));
    if (!reject) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: reject.optionId }, ...(reason ? { _meta: { 'vibesquad/denyReason': String(reason) } } : {}) };
  };
  if (mode === 'deny') return refuse();
  const opt = options.find((o) => o?.kind === 'allow_once' && isUniqueOptionId(options, o))
    ?? (onceOnly ? null : options.find((o) => String(o?.kind).startsWith('allow')));
  if (opt) return { outcome: { outcome: 'selected', optionId: opt.optionId } };
  return onceOnly ? refuse('Permission policy grants only allow_once, and this request offered none') : { outcome: { outcome: 'cancelled' } };
}
