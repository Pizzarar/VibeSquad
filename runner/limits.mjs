// Provider limit windows (5h / weekly). Sources, verified against real CLI output (test/fixtures/limits):
//  - claude: a `rate_limit_event` line in the stream-json output, every turn. Parsed by the claude adapter.
//  - antigravity-cli (Gemini): NOT in the ACP stream. `agy -p /usage` prints the quota table (~9s, no model call),
//    so the runner polls it after turns (see createAgyUsagePoller).
//  - codex: token_count rate_limits events in local Codex session rollouts.
// Records land in <runner home>/limits.jsonl, append-only, one line each:
//   { at, provider, window: "5h"|"weekly"|"<n>m", usedPct (0-100), resetsAt (ISO), source: "provider"|"estimate", agentId }
import { appendFileSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { spawnNoShell, killTree } from './spawn.mjs';
import { redactSecrets } from './log.mjs';
import { CODEX_USAGE_STATE_FILE, GROK_USAGE_POLL_INTERVAL_MS, grokPlan, grokUsageState } from './usage-state-files.mjs';
import { isForbiddenRealHome, isForbiddenRealUserHome, underTestRunner } from '../server/test-guard.mjs';
import { GROK_SUB_POOL, OPENCODE_GO_POOL, PROVIDERS, providerOfRouteName } from '../server/provider-registry.mjs';

export const usageTableProviders = Object.entries(PROVIDERS).filter(([, provider]) => provider.usageTable);
const defaultUsageProvider = usageTableProviders.find(([, provider]) => provider.usageTable.default)?.[1];
const { directory: credentialDirectory, deepseekBalance, goUsage } =
  Object.values(PROVIDERS).find((provider) => provider.credentialStore?.deepseekBalance).credentialStore;

// Balance records are keyed by the credential integration ID.
const deepseekProvider = deepseekBalance.integrationId;

// Claude's unifiedWindows keys -> our window ids. Add 'five_hour' here is already mapped, so a plan with a 5h window just works.
const CLAUDE_WINDOWS = { five_hour: '5h', seven_day: 'weekly' };

const isUnsetReset = (v) => v == null || (typeof v === 'string' && v.trim() === '');

// Numeric input is epoch MILLISECONDS. Null means unset, undefined means malformed.
function normalizeResetsAt(v) {
  if (isUnsetReset(v)) return null;
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

// rate_limit_event -> [{ window, usedPct, resetsAt }]. utilization is a 0-1 fraction, resetsAt epoch seconds.
// Windows other than 5h/weekly (e.g. seven_day_opus) are ignored.
export function parseClaudeRateLimit(m) {
  const info = m?.rate_limit_info;
  if (!info) return [];
  const windows = info.unifiedWindows && Object.keys(info.unifiedWindows).length
    ? info.unifiedWindows
    : (info.rateLimitType && info.utilization !== undefined ? { [info.rateLimitType]: { utilization: info.utilization, resetsAt: info.resetsAt } } : {});
  const out = [];
  for (const [key, w] of Object.entries(windows)) {
    const window = CLAUDE_WINDOWS[key];
    if (!window || !Number.isFinite(w?.utilization) || w.utilization < 0 || w.utilization > 1) continue;
    const rawReset = w.resetsAt ?? info.resetsAt;
    const seconds = typeof rawReset === 'number' || typeof rawReset === 'string' ? Number(rawReset) : NaN;
    const resetsAt = isUnsetReset(rawReset) ? null : seconds > 1e9 ? normalizeResetsAt(seconds * 1000) : undefined;
    if (resetsAt === undefined) continue;
    out.push({ window, usedPct: round1(w.utilization * 100), resetsAt });
  }
  return out;
}

// `agy -p /usage` table. Remaining% -> usedPct. The Gemini pool is provider "antigravity-cli"; the Claude/GPT pool is a
// separate quota on the Google plan (not the Anthropic account), recorded under its own provider id.
const AGY_WINDOWS = { 'Five Hour Limit Remaining': '5h', 'Weekly Limit Remaining': 'weekly' };
export function parseAgyUsage(text, usageProvider = defaultUsageProvider) {
  const pools = usageProvider?.usageTable.pools ?? {};
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const [pool, label, pct, reset] = line.split('\t').map((s) => s.trim());
    const provider = Object.hasOwn(pools, pool) ? pools[pool] : null;
    const window = AGY_WINDOWS[label];
    const remaining = /^(\d+(?:\.\d+)?)%$/.exec(pct ?? '');
    if (!provider || !window || !remaining) continue;
    const remainingPct = Number(remaining[1]);
    if (remainingPct > 100) continue;
    const resetsAt = reset === '-' || reset?.toUpperCase() === 'N/A' ? null : normalizeResetsAt(reset);
    if (resetsAt === undefined) continue;
    out.push({ provider, window, usedPct: round1(100 - remainingPct), resetsAt });
  }
  return out;
}

const round1 = (n) => Math.round(n * 10) / 10;

// Append-only limits.jsonl. Skips a record identical (usedPct + resetsAt) to the last one written for its provider/window.
// A `limits-checked.json` sidecar next to it records the last *check* time per provider/window on every record() call
// (written or deduped): the jsonl only holds changed samples, so the newest `at` is the last change, not the last poll.
const CHECKED_FILE = 'limits-checked.json';
function checkedPath(file) { return path.join(path.dirname(file), CHECKED_FILE); }

// Cheap (called per poll): read the sidecar, set one key, write back atomically (tmp + rename). Bounded: one entry per provider/window.
function writeChecked(file, key, checkedAt) {
  const sidecar = checkedPath(file);
  let map = {};
  try { map = JSON.parse(readFileSync(sidecar, 'utf8')); } catch { map = {}; }
  if (typeof map !== 'object' || map === null || Array.isArray(map)) map = {};
  map[key] = checkedAt;
  mkdirSync(path.dirname(sidecar), { recursive: true });
  const tmp = `${sidecar}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(map));
  renameSync(tmp, sidecar);
}

export class LimitStore {
  constructor(file) { this.file = file; this.last = new Map(); }
  record({ provider, window, usedPct, resetsAt, source = 'provider', agentId = null }, now = Date.now()) {
    if (isForbiddenRealHome(this.file)) return null; // a test must never write the developer's real ~/.vibesquad
    const normResetsAt = normalizeResetsAt(resetsAt);
    // An invalid poll must not replace a reading or refresh its last successful check.
    if (normResetsAt === undefined || !Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) return null;
    const key = `${provider}|${window}`;
    const prev = this.last.get(key);
    const checkedAt = new Date(now).toISOString();
    // Record the check on every poll so the UI can show "sampled Xh ago" from the last *check*, not the last *change*.
    try { writeChecked(this.file, key, checkedAt); } catch { /* sidecar is best-effort */ }
    if (prev && prev.usedPct === usedPct && prev.resetsAt === normResetsAt && prev.source === source) return null;
    const rec = { at: checkedAt, provider, window, usedPct, resetsAt: normResetsAt, source, agentId };
    mkdirSync(path.dirname(this.file), { recursive: true });
    appendFileSync(this.file, JSON.stringify(rec) + '\n');
    this.last.set(key, rec);
    return rec;
  }
}

// Runs `agy -p /usage` and resolves to stdout. Refuses to spawn the real agy under a test runner (no spawnImpl injected).
// onChild gets the live child so the owner can kill it on shutdown; the timeout kills the whole tree (win32 leaks otherwise).
export function runAgyUsage({ usageProvider = defaultUsageProvider, spawnImpl, timeoutMs = 30_000, onChild, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    if (!spawnImpl && underTestRunner()) return reject(new Error('refusing to spawn the real agy under a test runner'));
    const { cli, usageTable } = usageProvider;
    let child;
    try {
      child = spawnNoShell(cli, usageTable.args, { env, ...(spawnImpl ? { resolved: { file: cli, args: [] } } : {}) }, spawnImpl);
    } catch (e) { return reject(e); }
    onChild?.(child);
    let out = '';
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); onChild?.(null); fn(v); };
    const timer = setTimeout(() => { killTree(child); finish(reject, new Error('agy /usage timed out')); }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (d) => { out += d; });
    child.stderr?.on('data', () => {}); // drain: an unread stderr pipe can stall the child
    child.on('error', (e) => finish(reject, e));
    child.on('exit', () => finish(resolve, out));
  });
}

// idea-701 spike: `agy -p /usage` under its own HOME/XDG dirs starts its own backend (own ports, own ~/.gemini/antigravity-cli state)
// and leaves live agy sessions alone (verified: live agy pids, listening ports and state-file hashes unchanged), so it needs no
// "no agy agent mid-turn" guard. Only the sign-in files are copied in (fresh each poll); the scratch home is removed afterwards.
// The token is copied byte-for-byte and discarded: safe while Google does not rotate refresh tokens (a rotation would stale the real file).
//
// idea-1217 / idea-1387 (Windows ACL): mode bits do nothing on win32; a new dir just inherits its parent's DACL. The default
// tmpBase there (%LOCALAPPDATA%\Temp) is NOT owner-only: on the Windows box (11-30) it carries <HOST>\CodexSandboxUsers:(OI)(CI)(M)
// and a sandbox SID with (M), so a Codex sandbox user could read the copied token. 1217 cut each mkdtemp root off with icacls
// AFTER mkdtemp, which left a window where the root carried the Temp DACL (a sandbox user could open a handle or plant an
// entry). 1387 closes it: the per-run root is made INSIDE a per-user parent (vs-agy-private-<SID>) that is created once with
// its owner-only DACL already set (one CreateDirectory(path, DirectorySecurity) call: no window, even the first time), and
// whose owner and DACL are checked on every poll (winPrivateParent). A root made in it inherits only the owner's ACE from
// birth. A parent someone else created (owner is not us), one whose DACL drifted, a link, or any failure of the check: no
// home, no token copy (same as the POSIX copy-failure path).
// POSIX (unchanged): mkdtemp is already 0700, the state dir is 0700 and the token 0600.
const WIN_SYSTEM32 = () => path.win32.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32');
// idea-1387: a local/domain account (S-1-5-...) or a Microsoft Entra ID account (S-1-12-1-...). Digits and dashes only, every
// sub-authority 1-10 digits (32-bit), at most 15 of them (SID_MAX_SUB_AUTHORITIES): the SID is spliced into icacls / PowerShell input.
const WIN_USER_SID_RE = /^S-1-(?:5(?:-[0-9]{1,10}){1,15}|12-1(?:-[0-9]{1,10}){1,14})$/;
export const isWinUserSid = (sid) => typeof sid === 'string' && WIN_USER_SID_RE.test(sid);
// `whoami /user /fo csv /nh` prints exactly one row: "domain\user","SID". Anything else is no SID (fail closed).
export function parseWhoamiUserSid(out) {
  const m = String(out ?? '').trim().match(/^"[^"\r\n]*","([^"\r\n]*)"$/);
  if (!m || !isWinUserSid(m[1])) throw new Error('whoami /user: no SID in output');
  return m[1];
}
export function winCurrentUserSid({ run = execFileSync } = {}) {
  return parseWhoamiUserSid(run(path.win32.join(WIN_SYSTEM32(), 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 }));
}
// The parent's security descriptor (Get-Acl .Sddl) must be exactly: owner = the current user, DACL protected (no inherited
// ACEs), one ACE granting that user full control inherited by every child. No SACL, no other ACE, nothing else.
export function winOwnerOnlySddlOk(sddl, sid) {
  if (!isWinUserSid(sid)) return false;
  const m = String(sddl ?? '').trim().match(/^O:(S-1-[0-9-]+)G:(?:S-1-[0-9-]+|[A-Z]{2})D:P(?:AR)?(?:AI)?\(A;OICI;FA;;;(S-1-[0-9-]+)\)$/);
  return !!m && m[1] === sid && m[2] === sid;
}
// Creates the parent (if missing) with the owner-only DACL in the same call, then prints its SDDL. Inputs come in by env, never
// spliced into the script. Windows PowerShell 5.1 (.NET Framework: the CreateDirectory(string, DirectorySecurity) overload).
const WIN_PRIVATE_PARENT_PS = [
  "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
  '$p = $env:VS_AGY_PRIVATE_DIR',
  '$sid = New-Object System.Security.Principal.SecurityIdentifier($env:VS_AGY_PRIVATE_SID)',
  'if (-not (Test-Path -LiteralPath $p)) {',
  '  $sec = New-Object System.Security.AccessControl.DirectorySecurity',
  '  $sec.SetOwner($sid)',
  '  $sec.SetAccessRuleProtection($true, $false)',
  "  $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))",
  '  [void][System.IO.Directory]::CreateDirectory($p, $sec)',
  '}',
  '$item = Get-Item -LiteralPath $p -Force',
  "if (-not $item.PSIsContainer) { throw 'not a directory' }",
  "if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'reparse point' }",
  '[Console]::Out.Write((Get-Acl -LiteralPath $p).Sddl)',
].join('\n');
// win32: the per-user owner-only parent under tmpBase (created once, verified every call). Throws unless it verifies.
export function winPrivateParent(tmpBase, { sid = winCurrentUserSid(), run = execFileSync } = {}) {
  if (!isWinUserSid(sid)) throw new Error('no valid user SID');
  const dir = path.join(tmpBase, `vs-agy-private-${sid}`);
  const ps = path.win32.join(WIN_SYSTEM32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const sddl = run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WIN_PRIVATE_PARENT_PS, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, VS_AGY_PRIVATE_DIR: dir, VS_AGY_PRIVATE_SID: sid },
  });
  if (!winOwnerOnlySddlOk(sddl, sid)) throw new Error(`${dir} is not owner-only`);
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} is not a plain directory`);
  return dir;
}
export function makeAgyIsolatedHome({ usageProvider = defaultUsageProvider, realHome = os.homedir(), tmpBase = os.tmpdir(), platform = process.platform, privateParent = winPrivateParent } = {}) {
  if (isForbiddenRealUserHome(realHome)) return null; // a test must never copy the developer's real sign-in into /tmp
  const { stateDirectory, signInFiles } = usageProvider.usageTable;
  const src = path.join(realHome, ...stateDirectory);
  if (!existsSync(path.join(src, signInFiles[0]))) return null; // not signed in: nothing to poll
  let root;
  try { root = mkdtempSync(path.join(platform === 'win32' ? privateParent(tmpBase) : tmpBase, 'vs-agy-usage-')); }
  catch { return null; } // win32: no verified owner-only parent, no scratch root
  const cleanup = () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } };
  const home = path.join(root, 'home');
  const dst = path.join(home, ...stateDirectory);
  try {
    if (readdirSync(root).length) throw new Error('scratch root is not empty');
    mkdirSync(home, { mode: 0o700 }); // not recursive: an entry planted under this name fails the call
    mkdirSync(dst, { recursive: true, mode: 0o700 });
    for (const f of signInFiles) {
      try { copyFileSync(path.join(src, f), path.join(dst, f)); chmodSync(path.join(dst, f), 0o600); }
      catch (e) { if (f === signInFiles[0]) throw e; /* settings/installation_id are optional */ }
    }
  } catch { cleanup(); return null; } // no half-built scratch home (and no token copy) is left behind
  return {
    home,
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_CACHE_HOME: path.join(home, '.cache') },
    cleanup,
  };
}

// runAgyUsage in an isolated home. Under a test runner without spawnImpl it refuses BEFORE touching the real home.
export async function runAgyUsageIsolated({ usageProvider = defaultUsageProvider, spawnImpl, makeHome = makeAgyIsolatedHome, ...opts } = {}) {
  if (!spawnImpl && underTestRunner()) throw new Error('refusing to spawn the real agy under a test runner');
  const iso = makeHome({ usageProvider });
  if (!iso) throw new Error('agy not signed in: no antigravity-oauth-token to poll with');
  try { return await runAgyUsage({ ...opts, usageProvider, spawnImpl, env: iso.env }); } finally { iso.cleanup(); }
}

// R10 fu4 (adaptive agy poll): a 30 min gap let the Claude/GPT 5h row go 73% -> 100% (burn ~1 pt/min) before the 85%
// failover (server/provider-failover.mjs AGY_CLAUDE_FAILOVER_THRESHOLD) ever read it. The poller still only runs on agy
// turn_done, but its floor drops from AGY_POLL_SLOW_MS to AGY_POLL_FAST_MS while a pool is "hot":
//  - level: any 5h row (Gemini or Claude/GPT) at/over AGY_POLL_FAST_AT_PCT. 60 leaves 25 pts (~25 min at 1 pt/min) before 85,
//    and a 3 min floor means a reading lands every <=3 pts there, so 85 is seen by ~88 at the observed burn. Weekly rows are
//    left out of the level rule: one sits over 60% for days and would keep polling fast for no reason.
//  - burn: any row whose last two readings in the same window (same resetsAt) project to >= AGY_POLL_PROJECT_PCT (the
//    failover threshold) by the next slow poll. Catches a fast climb from below 60 (e.g. 30 -> 58 projects 86).
// Cost: `agy -p /usage` is ~9s in a scratch home with no model call; at most 20/h and only while hot and agy turns finish.
// Env overrides (ms / pct): VS_AGY_POLL_SLOW_MS, VS_AGY_POLL_FAST_MS, VS_AGY_POLL_FAST_AT_PCT.
export const AGY_POLL_SLOW_MS = 30 * 60_000;
export const AGY_POLL_FAST_MS = 3 * 60_000;
export const AGY_POLL_FAST_AT_PCT = 60;
export const AGY_POLL_PROJECT_PCT = 85; // = AGY_CLAUDE_FAILOVER_THRESHOLD (test/r10-fu4 keeps them equal)

export function agyPollConfigFromEnv(env = process.env) {
  const num = (v, ok) => { const t = String(v ?? '').trim(); const n = Number(t); return t !== '' && ok(n) ? n : undefined; }; // ' ' is Number 0: never a floor/level
  const out = {};
  const slow = num(env.VS_AGY_POLL_SLOW_MS, (n) => Number.isInteger(n) && n >= 0);
  const fast = num(env.VS_AGY_POLL_FAST_MS, (n) => Number.isInteger(n) && n >= 0);
  const at = num(env.VS_AGY_POLL_FAST_AT_PCT, (n) => Number.isFinite(n) && n >= 0 && n <= 100);
  if (slow !== undefined) out.minIntervalMs = slow;
  if (fast !== undefined) out.fastIntervalMs = fast;
  if (at !== undefined) out.fastAtPct = at;
  return out;
}

// The floor before the next poll, from this poll's rows and the previous reading per provider/window (prev: Map key -> {usedPct, resetsAt, at}).
export function agyNextPollMs(rows, prev, { at, slowMs = AGY_POLL_SLOW_MS, fastMs = AGY_POLL_FAST_MS, fastAtPct = AGY_POLL_FAST_AT_PCT, projectPct = AGY_POLL_PROJECT_PCT } = {}) {
  if (fastMs >= slowMs) return slowMs;
  for (const r of rows ?? []) {
    const used = Number(r?.usedPct);
    if (!Number.isFinite(used)) continue;
    if (r.window === '5h' && used >= fastAtPct) return fastMs;
    const p = prev?.get(`${r.provider}|${r.window}`);
    if (!p || p.resetsAt !== r.resetsAt || !(at > p.at) || !(used > p.usedPct)) continue; // new window or no climb: no projection
    if (used + ((used - p.usedPct) / (at - p.at)) * slowMs >= projectPct) return fastMs;
  }
  return slowMs;
}

// Polls at most once per floor (minIntervalMs, or fastIntervalMs while a pool is hot: agyNextPollMs), one in flight
// (concurrent calls return [], or join the in-flight poll when force=true). poll.shutdown() kills an in-flight agy.
export function createAgyUsagePoller({ store, usageProvider = defaultUsageProvider, run = runAgyUsageIsolated, minIntervalMs = AGY_POLL_SLOW_MS, fastIntervalMs = AGY_POLL_FAST_MS, fastAtPct = AGY_POLL_FAST_AT_PCT, projectPct = AGY_POLL_PROJECT_PCT, now = Date.now, canRun = () => true } = {}) {
  let busy = false;
  let lastAt = 0;
  let floorMs = minIntervalMs;
  const readings = new Map(); // provider|window -> last parsed reading (not store.last: that only holds changed records)
  let current = null;
  let stopped = false;
  let inFlight = null;
  const poll = async function poll(agentId, { force = false } = {}) {
    if (stopped) return [];
    if (busy) return force && inFlight ? inFlight : [];
    if (!force && now() - lastAt < floorMs) return [];
    // idea-349 (canRun, off by default since idea-701: the default run is isolated): a spawned `agy` on the shared backend announces "subagents and background tasks stopped due to server restart"
    // to live agy sessions. Skip (without spending the interval) while any agy agent is mid-turn or holding background work.
    try { if (!canRun(agentId)) return []; } catch { return []; }
    busy = true;
    lastAt = now();
    inFlight = (async () => {
      try {
        const text = await run({ usageProvider, onChild: (c) => { current = c; } });
        if (stopped) return [];
        const rows = parseAgyUsage(text, usageProvider);
        const at = now();
        // Empty/unparseable output keeps the current floor (like a rejected run): no reading is not a cool reading.
        if (rows.length) floorMs = agyNextPollMs(rows, readings, { at, slowMs: minIntervalMs, fastMs: fastIntervalMs, fastAtPct, projectPct });
        for (const r of rows) readings.set(`${r.provider}|${r.window}`, { usedPct: r.usedPct, resetsAt: r.resetsAt, at });
        return rows.map((r) => store.record({ ...r, source: 'provider', agentId }, at)).filter(Boolean);
      } catch { return []; } finally { busy = false; current = null; inFlight = null; }
    })();
    return inFlight;
  };
  poll.floorMs = () => floorMs;
  poll.busy = () => busy;
  poll.shutdown = () => { stopped = true; if (current) killTree(current); current = null; };
  return poll;
}

// ---- Prepaid provider credits (usa-66, idea-963) --------------------------------------------------------------------
// Polls prepaid balance APIs (starting with DeepSeek) at most once per 30 min and persists latest readings to
// <runner home>/credits.json. Keys are read from existing provider config/env only (never stored or logged).

export const DEEPSEEK_BALANCE_URL = deepseekBalance.url;
export const CREDIT_POLL_INTERVAL_MS = 30 * 60_000;
const CREDIT_FETCH_TIMEOUT_MS = 15_000;

/**
 * Parse DeepSeek GET /user/balance response:
 *   { is_available: true, balance_infos: [{ currency: "USD", total_balance: "7.12", ... }] }
 * Prefers the USD entry when multiple currencies are returned, else the first entry with a finite total_balance.
 */
export function parseDeepSeekBalance(body) {
  let data = body;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { return null; }
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.balance_infos)) return null;
  const valid = [];
  for (const info of data.balance_infos) {
    if (!info || typeof info !== 'object') continue;
    const raw = info.total_balance;
    if (raw === null || raw === undefined || raw === '') continue;
    const balance = Number(raw);
    if (!Number.isFinite(balance)) continue;
    const currency = typeof info.currency === 'string' && info.currency.trim() ? info.currency.trim().toUpperCase() : 'USD';
    valid.push({ balance, currency });
  }
  if (!valid.length) return null;
  const chosen = valid.find((v) => v.currency === 'USD') ?? valid[0];
  return {
    balance: chosen.balance,
    currency: chosen.currency,
    isAvailable: typeof data.is_available === 'boolean' ? data.is_available : null,
  };
}

function extractKeyFromJsonValue(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
    if (parsed && typeof parsed === 'object') {
      const k = parsed.key ?? parsed.apiKey ?? parsed.api_key ?? parsed.token;
      if (typeof k === 'string' && k.trim()) return k.trim();
    }
    return null;
  } catch {
    return trimmed;
  }
}

/**
 * Locate the DeepSeek API key where opencode / env already keeps it (no new secret store):
 *  1. env.DEEPSEEK_API_KEY
 *  2. opencode SQLite credential table (~/.local/share/opencode/opencode.db, integration_id = 'deepseek')
 *  3. opencode legacy JSON auth/config files (auth.json / opencode.json)
 * Under a test runner, never reads the developer's real home (isForbiddenRealUserHome).
 */
export function findDeepSeekApiKey(opts = {}) {
  return findOpencodeCredential(deepseekProvider, { envVar: deepseekBalance.envVar, ...opts });
}

/** usa-93: the stored OpenCode Go auth (`opencode auth` integration `opencode-go`), same lookup order as findDeepSeekApiKey. */
export function findOpencodeGoAuth(opts = {}) {
  return findOpencodeCredential(goUsage.integrationId, { envVar: goUsage.envVar, ...opts });
}

/** A key opencode already stores for `integration` (env var first, then opencode.db, then legacy auth.json / opencode.json). */
export async function findOpencodeCredential(integration, { envVar, env = process.env, realHome = os.homedir(), sqliteImport } = {}) {
  const id = String(integration ?? '').trim().toLowerCase();
  if (!id) return null;
  const fromEnv = envVar && typeof env?.[envVar] === 'string' ? env[envVar].trim() : '';
  if (fromEnv) return fromEnv;
  if (!realHome || isForbiddenRealUserHome(realHome)) return null;

  const dataRoots = [
    env?.XDG_DATA_HOME ? path.join(env.XDG_DATA_HOME, credentialDirectory) : null,
    path.join(realHome, '.local', 'share', credentialDirectory),
    env?.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, credentialDirectory) : null,
  ].filter(Boolean);

  for (const root of [...new Set(dataRoots)]) {
    const dbPath = path.join(root, 'opencode.db');
    if (!existsSync(dbPath)) continue;
    let db;
    try {
      const mod = sqliteImport ? await sqliteImport() : await import('node:sqlite');
      const DatabaseSync = mod?.DatabaseSync;
      if (!DatabaseSync) continue;
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare("SELECT value FROM credential WHERE lower(integration_id) = ? AND (active = 1 OR active IS NULL) ORDER BY active DESC, time_updated DESC LIMIT 1")
        .get(id);
      const key = extractKeyFromJsonValue(row?.value);
      if (key) return key;
    } catch {
      // unreadable / locked / unsupported sqlite: fall through to JSON files
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  const configRoots = [
    ...dataRoots,
    env?.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, credentialDirectory) : null,
    path.join(realHome, '.config', credentialDirectory),
  ].filter(Boolean);

  for (const root of [...new Set(configRoots)]) {
    for (const file of ['auth.json', 'opencode.json']) {
      const p = path.join(root, file);
      if (!existsSync(p)) continue;
      try {
        const doc = JSON.parse(readFileSync(p, 'utf8'));
        const ds = doc?.[id] ?? doc?.provider?.[id]?.options ?? doc?.providers?.[id];
        if (typeof ds === 'string' && ds.trim()) return ds.trim();
        if (ds && typeof ds === 'object') {
          const k = ds.key ?? ds.apiKey ?? ds.api_key ?? ds.token;
          if (typeof k === 'string' && k.trim()) return k.trim();
        }
      } catch { /* ignore malformed/unreadable file */ }
    }
  }
  return null;
}

/**
 * Fetch DeepSeek prepaid balance. Refuses real network calls under a test runner when no fetchImpl is injected.
 * Never includes the API key in returned values or error messages.
 */
export async function fetchDeepSeekBalance({ key, fetchImpl, timeoutMs = CREDIT_FETCH_TIMEOUT_MS, url = DEEPSEEK_BALANCE_URL } = {}) {
  const apiKey = typeof key === 'string' ? key.trim() : '';
  if (!apiKey) return { provider: deepseekProvider, balance: null, currency: null, status: 'no-key' };
  if (!fetchImpl && underTestRunner()) throw new Error('refusing to fetch DeepSeek balance under a test runner');
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== 'function') return { provider: deepseekProvider, balance: null, currency: null, status: 'error' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await doFetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: ac.signal,
    });
    if (!res?.ok) return { provider: deepseekProvider, balance: null, currency: null, status: 'error' };
    const body = typeof res.json === 'function' ? await res.json() : JSON.parse(await res.text());
    const parsed = parseDeepSeekBalance(body);
    if (!parsed) return { provider: deepseekProvider, balance: null, currency: null, status: 'error' };
    return { provider: deepseekProvider, balance: parsed.balance, currency: parsed.currency, status: 'ok' };
  } catch {
    return { provider: deepseekProvider, balance: null, currency: null, status: 'error' };
  } finally {
    clearTimeout(timer);
  }
}

export const PREPAID_CREDIT_PROVIDERS = Object.freeze([
  Object.freeze({
    provider: deepseekProvider,
    resolveKey: findDeepSeekApiKey,
    fetchBalance: fetchDeepSeekBalance,
  }),
]);

/** Persist latest credit readings per provider to <runner home>/credits.json (atomic tmp + rename). */
export class CreditStore {
  constructor(file) { this.file = file; }

  read() {
    if (isForbiddenRealHome(this.file)) return [];
    let map = {};
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      map = parsed && typeof parsed.credits === 'object' && parsed.credits && !Array.isArray(parsed.credits) ? parsed.credits : {};
    } catch { return []; }
    return Object.values(map)
      .filter((r) => r && typeof r === 'object' && typeof r.provider === 'string' && r.provider)
      .map((r) => ({
        provider: r.provider,
        balance: typeof r.balance === 'number' && Number.isFinite(r.balance) ? r.balance : null,
        currency: typeof r.currency === 'string' && r.currency ? r.currency : null,
        checkedAt: typeof r.checkedAt === 'string' && r.checkedAt ? r.checkedAt : null,
        status: typeof r.status === 'string' && r.status ? r.status : 'error',
      }))
      .sort((a, b) => a.provider.localeCompare(b.provider));
  }

  record({ provider, balance = null, currency = null, checkedAt, status = 'error' }, now = Date.now()) {
    if (!provider || isForbiddenRealHome(this.file)) return null;
    let map = {};
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed.credits === 'object' && parsed.credits && !Array.isArray(parsed.credits)) map = parsed.credits;
    } catch { map = {}; }
    // Strict allowlist of fields so secrets can never be written to disk.
    const rec = {
      provider: String(provider),
      balance: typeof balance === 'number' && Number.isFinite(balance) ? balance : null,
      currency: typeof currency === 'string' && currency ? currency : null,
      checkedAt: typeof checkedAt === 'string' && checkedAt ? checkedAt : new Date(now).toISOString(),
      status: String(status || 'error'),
    };
    map[rec.provider] = rec;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ credits: map }, null, 2) + '\n');
    renameSync(tmp, this.file);
    return rec;
  }
}

/**
 * Polls prepaid provider credit balances at most once per minIntervalMs (default 30 min), one in flight.
 * Returns cached readings when throttled. Generic across PREPAID_CREDIT_PROVIDERS.
 */
export function createCreditPoller({
  store = null,
  providers = PREPAID_CREDIT_PROVIDERS,
  minIntervalMs = CREDIT_POLL_INTERVAL_MS,
  now = Date.now,
  fetchImpl,
  resolveKey,
  env = process.env,
  realHome = os.homedir(),
} = {}) {
  let busy = false;
  let lastAt = -Infinity;
  let stopped = false;
  let cached = [];

  const poll = async function poll({ force = false } = {}) {
    if (stopped) return [...cached];
    const t = now();
    if (busy || (!force && t - lastAt < minIntervalMs)) return [...cached];
    busy = true;
    lastAt = t;
    const out = [];
    try {
      for (const p of providers) {
        if (stopped) break;
        const checkedAt = new Date(now()).toISOString();
        let entry;
        try {
          const key = resolveKey ? await resolveKey(p.provider) : await p.resolveKey({ env, realHome });
          if (!key) {
            entry = { provider: p.provider, balance: null, currency: null, checkedAt, status: 'no-key' };
          } else {
            const res = await p.fetchBalance({ key, fetchImpl });
            entry = {
              provider: p.provider,
              balance: typeof res?.balance === 'number' && Number.isFinite(res.balance) ? res.balance : null,
              currency: typeof res?.currency === 'string' && res.currency ? res.currency : null,
              checkedAt,
              status: typeof res?.status === 'string' && res.status ? res.status : 'error',
            };
          }
        } catch {
          entry = { provider: p.provider, balance: null, currency: null, checkedAt, status: 'error' };
        }
        try { store?.record(entry, now()); } catch { /* best-effort */ }
        out.push(entry);
      }
      if (!stopped) cached = out;
      return [...cached];
    } finally {
      busy = false;
    }
  };
  poll.shutdown = () => { stopped = true; };
  poll.cached = () => [...cached];
  return poll;
}

// ---- OpenCode Go usage (usa-93) -------------------------------------------------------------------------------------
// GET https://opencode.ai/inference/go/v1/usage with Bearer = the stored opencode Go auth. Live shape (12-12, 200):
//   { usage: { rolling: { status: "ok"|"rate-limited", percent: <int used %>, resetsAt: ISO }, weekly: {...}, monthly: {...} } }
// `rolling` is the 5h window. Samples go to limits.jsonl as provider `opencode-go`, windows 5h / weekly / monthly through
// LimitStore (dedupe + limits-checked.json). The last poll's outcome (status, rate-limited windows) goes to
// <runner home>/opencode-go-usage.json so the UI can show the Go chip as capped and the "no limit data yet" fallback.
// The token is never logged, returned or written: every error path runs through redactSecrets.

export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
export const OPENCODE_GO_PROVIDER = OPENCODE_GO_POOL;
export const GO_USAGE_POLL_INTERVAL_MS = 30 * 60_000;
export const GO_USAGE_MAX_BACKOFF_MS = 6 * 3600_000;
export { GO_USAGE_STATE_FILE } from './usage-state-files.mjs';
const GO_FETCH_TIMEOUT_MS = 15_000;
const GO_WINDOW_KEYS = Object.freeze({
  rolling: '5h', '5h': '5h', five_hour: '5h', fiveHour: '5h',
  weekly: 'weekly', week: 'weekly', seven_day: 'weekly',
  monthly: 'monthly', month: 'monthly',
});
const GO_RATE_LIMITED_RE = /^rate[-_ ]?limited$/i;

/** Go usage body -> [{ window, usedPct, resetsAt, rateLimited }], or null when the shape is not the documented one. */
export function parseOpencodeGoUsage(body) {
  let data = body;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { return null; }
  }
  const meters = data && typeof data === 'object' && data.usage && typeof data.usage === 'object' && !Array.isArray(data.usage) ? data.usage : data;
  if (!meters || typeof meters !== 'object' || Array.isArray(meters)) return null;
  const out = [];
  for (const [k, m] of Object.entries(meters)) {
    const window = GO_WINDOW_KEYS[k];
    if (!window || !m || typeof m !== 'object') continue;
    const pct = typeof m.percent === 'number' ? m.percent : typeof m.percent === 'string' && m.percent.trim() ? Number(m.percent) : NaN;
    if (!Number.isFinite(pct) || pct < 0) continue;
    if (out.some((o) => o.window === window)) continue;
    const resetsAt = normalizeResetsAt(m.resetsAt);
    if (resetsAt === undefined) continue;
    out.push({ window, usedPct: round1(Math.min(100, pct)), resetsAt, rateLimited: GO_RATE_LIMITED_RE.test(String(m.status ?? '')) });
  }
  return out.length ? out : null;
}

/**
 * One Go usage call. Resolves (never throws) to { status, httpStatus, windows }:
 *   ok | rate-limited (any meter rate-limited) | no-key | not-found (404) | bad-shape | http-error | timeout | error.
 * Refuses a real network call under a test runner when no fetchImpl is injected. `warn` gets a redacted one-line reason.
 */
export async function fetchOpencodeGoUsage({ key, fetchImpl, timeoutMs = GO_FETCH_TIMEOUT_MS, url = OPENCODE_GO_USAGE_URL, warn = () => {} } = {}) {
  const token = typeof key === 'string' ? key.trim() : '';
  if (!token) return { status: 'no-key', httpStatus: null, windows: [] };
  const say = (msg) => { try { warn(redactSecrets(`opencode-go usage: ${msg}`, [token])); } catch { /* never let logging throw */ } };
  if (!fetchImpl && underTestRunner()) throw new Error('refusing to fetch OpenCode Go usage under a test runner');
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== 'function') { say('no fetch available'); return { status: 'error', httpStatus: null, windows: [] }; }
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
  timer.unref?.();
  try {
    const res = await doFetch(url, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: ac.signal });
    const httpStatus = Number.isFinite(res?.status) ? res.status : null;
    if (httpStatus === 404) { say('endpoint 404 (no limit data yet)'); return { status: 'not-found', httpStatus, windows: [] }; }
    if (!res?.ok) { say(`HTTP ${httpStatus ?? '?'}`); return { status: 'http-error', httpStatus, windows: [] }; }
    let body;
    try { body = typeof res.json === 'function' ? await res.json() : JSON.parse(await res.text()); } catch { body = null; }
    const windows = parseOpencodeGoUsage(body);
    if (!windows) { say('unexpected response shape (no limit data yet)'); return { status: 'bad-shape', httpStatus, windows: [] }; }
    return { status: windows.some((w) => w.rateLimited) ? 'rate-limited' : 'ok', httpStatus, windows };
  } catch (e) {
    if (timedOut) { say(`timed out after ${timeoutMs}ms`); return { status: 'timeout', httpStatus: null, windows: [] }; }
    say(`request failed: ${e?.message ?? e}`);
    return { status: 'error', httpStatus: null, windows: [] };
  } finally {
    clearTimeout(timer);
  }
}

/** Last Go poll outcome at <runner home>/opencode-go-usage.json (atomic, strict field allowlist: no token can land here). */
export class GoUsageStateStore {
  constructor(file) { this.file = file; }
  record({ status, httpStatus = null, checkedAt, rateLimited = [] }, now = Date.now()) {
    if (isForbiddenRealHome(this.file)) return null;
    const rec = {
      provider: OPENCODE_GO_PROVIDER,
      status: typeof status === 'string' && /^[a-z-]{1,24}$/.test(status) ? status : 'error',
      httpStatus: Number.isInteger(httpStatus) ? httpStatus : null,
      checkedAt: typeof checkedAt === 'string' && checkedAt ? checkedAt : new Date(now).toISOString(),
      rateLimited: (Array.isArray(rateLimited) ? rateLimited : [])
        .filter((w) => w && typeof w.window === 'string' && GO_WINDOW_KEYS[w.window])
        .map((w) => ({ window: GO_WINDOW_KEYS[w.window], resetsAt: normalizeResetsAt(w.resetsAt) ?? null })),
    };
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n');
    renameSync(tmp, this.file);
    return rec;
  }
  /** ms epoch of the last recorded poll (checkedAt), or null when never polled / unreadable. Reads only that one field. */
  lastCheckedMs() {
    if (isForbiddenRealHome(this.file)) return null;
    try {
      const t = Date.parse(JSON.parse(readFileSync(this.file, 'utf8'))?.checkedAt ?? '');
      return Number.isFinite(t) ? t : null;
    } catch { return null; }
  }
}

/**
 * Go usage poller: at most one call per minIntervalMs (30 min), one in flight, also when triggered by a Go run end.
 * Consecutive failures back off (interval x 2^n, capped at GO_USAGE_MAX_BACKOFF_MS); `no-key` is quiet (no warning).
 * ok / rate-limited samples go to limitStore as provider `opencode-go`; the outcome goes to stateStore.
 * r1: the throttle survives a restart: the first call waits until 30 min after the stateStore's last checkedAt (a crash loop
 * or deploy churn never polls once per boot). A checkedAt in the future counts as now, so a skewed clock holds at most 30 min.
 */
export function createOpencodeGoUsagePoller({
  limitStore = null,
  stateStore = null,
  minIntervalMs = GO_USAGE_POLL_INTERVAL_MS,
  maxBackoffMs = GO_USAGE_MAX_BACKOFF_MS,
  now = Date.now,
  fetchImpl,
  resolveKey,
  warn = (m) => console.warn(`[vibesquad] ${m}`),
  env = process.env,
  realHome = os.homedir(),
  url,
  timeoutMs,
} = {}) {
  let busy = false;
  let lastAt = -Infinity;
  try {
    const seen = stateStore?.lastCheckedMs?.();
    if (Number.isFinite(seen)) lastAt = Math.min(seen, now());
  } catch { /* never polled */ }
  let failures = 0;
  let stopped = false;
  let last = null;
  const gapMs = () => Math.min(maxBackoffMs, minIntervalMs * 2 ** failures);

  let inflight = null;
  const pollOnce = async ({ force = false } = {}) => {
    if (stopped || busy) return last;
    const t = now();
    // At most one call per minIntervalMs (x 2^failures backoff). The periodic tick (force) gets a small slack so timer
    // jitter does not skip a tick; a run-end trigger right before a tick still keeps the next call ~30 min away.
    const slack = force ? Math.min(60_000, minIntervalMs / 10) : 0;
    if (t - lastAt < gapMs() - slack) return last;
    busy = true;
    lastAt = t;
    let key = null;
    try {
      try { key = resolveKey ? await resolveKey() : await findOpencodeGoAuth({ env, realHome }); } catch { key = null; }
      const res = await fetchOpencodeGoUsage({ key, fetchImpl, warn, ...(url ? { url } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
      const checkedAt = new Date(now()).toISOString();
      if (res.status === 'ok' || res.status === 'rate-limited') {
        failures = 0;
        for (const w of res.windows) {
          try { limitStore?.record({ provider: OPENCODE_GO_PROVIDER, window: w.window, usedPct: w.usedPct, resetsAt: w.resetsAt, source: 'provider' }, now()); } catch { /* best-effort */ }
        }
      } else if (res.status !== 'no-key') failures += 1;
      const rec = { status: res.status, httpStatus: res.httpStatus, checkedAt, rateLimited: res.windows.filter((w) => w.rateLimited) };
      try { stateStore?.record(rec, now()); } catch { /* best-effort */ }
      last = rec;
      return last;
    } catch (e) {
      failures += 1;
      try { warn(redactSecrets(`opencode-go usage: ${e?.message ?? e}`, key ? [key] : [])); } catch { /* ignore */ }
      return last;
    } finally {
      busy = false;
    }
  };
  // A second caller while a call is in flight gets that call's result (never a second request).
  const poll = function poll(opts) {
    if (stopped) return Promise.resolve(last);
    if (!inflight) inflight = pollOnce(opts).finally(() => { inflight = null; });
    return inflight;
  };
  poll.shutdown = () => { stopped = true; };
  poll.last = () => last;
  poll.failures = () => failures;
  return poll;
}

// Grok Build owns login and refresh. Only run its usage command, never open the session file.
export { GROK_USAGE_STATE_FILE, GROK_USAGE_POLL_INTERVAL_MS } from './usage-state-files.mjs';

export function parseGrokUsage(json) {
  let body = json;
  if (typeof json === 'string') {
    try { body = JSON.parse(json); } catch { return null; }
  }
  if (!['ok', 'active', 'success'].includes(body?.status) || (body.partialFailure != null && body.partialFailure !== false)
      || !['weekly', 'monthly'].includes(body.period)
      || !Number.isFinite(body.usedPercent) || body.usedPercent < 0) return null;
  const resetsAt = normalizeResetsAt(body.resetsAt);
  if (body.resetsAt != null && !resetsAt) return null;
  const usedPct = Math.min(100, body.usedPercent);
  return [{ window: body.period, usedPct, resetsAt, rateLimited: usedPct >= 100 }];
}

const GROK_AUTH_ERROR = /\b(?:401|unauthorized|not[-_ ](?:logged|signed)[-_ ]in|login required|session expired|unauthenticated)\b/i;
const grokFailure = status => ({ status, windows: [] });

/** Bounded, shell-free subprocess. Neither stream nor process errors leave this function. */
export async function fetchGrokUsage({ env = process.env, spawnImpl, timeoutMs = 15_000 } = {}) {
  if (!spawnImpl && underTestRunner()) return grokFailure('no-binary');
  try {
    const childEnv = {};
    for (const key of ['PATH', 'Path', 'HOME', 'USERPROFILE', 'SystemRoot', 'LOCALAPPDATA', 'APPDATA', 'TMPDIR', 'TMP', 'TEMP', 'XDG_CONFIG_HOME']) {
      if (env[key]) childEnv[key] = env[key];
    }
    const command = PROVIDERS.grok.cli;
    const child = spawnNoShell(command, ['usage', '--json'], {
      env: childEnv, ...(spawnImpl && { resolved: { file: command, args: [] } }),
    }, spawnImpl);
    return await new Promise(resolve => {
      let done = false, bytes = 0, err = '';
      const chunks = [];
      const finish = (result, kill = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (kill) killTree(child);
        resolve(result);
      };
      const timer = setTimeout(() => finish(grokFailure('timeout'), true), timeoutMs);
      child.on('error', () => finish(grokFailure('no-binary')));
      child.stdin?.on('error', () => {}); // A CLI may exit before closing its input.
      child.stdin?.end();
      child.stdout.on('error', () => finish(grokFailure('bad-shape'), true));
      child.stderr?.on('error', () => finish(grokFailure('http-error'), true));
      child.stderr?.on('data', data => { if (err.length < 4096) err += data.toString().slice(0, 4096 - err.length); });
      child.stdout.on('data', data => {
        if (done) return;
        bytes += Buffer.byteLength(data);
        if (bytes > 64 * 1024) return finish(grokFailure('bad-shape'), true);
        chunks.push(Buffer.from(data));
      });
      child.on('close', code => {
        if (done) return;
        const out = Buffer.concat(chunks).toString();
        let body;
        try { body = JSON.parse(out); } catch { /* non-JSON failure */ }
        const authError = [err, body?.status, body?.error, body?.message, !body && out]
          .some(value => typeof value === 'string' && GROK_AUTH_ERROR.test(value));
        if (authError || body?.status === 401 || body?.httpStatus === 401) return finish(grokFailure('not-logged-in'));
        if (code !== 0 || body?.status === 'error' || (typeof body?.httpStatus === 'number' && body.httpStatus >= 400)) return finish(grokFailure('http-error'));
        const windows = parseGrokUsage(body);
        const plan = grokPlan(body?.plan);
        finish(windows ? { status: 'ok', windows, ...(plan && { plan }) } : grokFailure('bad-shape'));
      });
    });
  } catch { return grokFailure('no-binary'); }
}

export class GrokUsageStateStore {
  constructor(file) { this.file = file; }
  record(doc) {
    if (isForbiddenRealHome(this.file)) return null;
    const rec = { provider: GROK_SUB_POOL, ...grokUsageState(doc) };
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(rec) + '\n', { mode: 0o600 });
    renameSync(tmp, this.file);
    return rec;
  }
  lastCheckedMs() {
    if (isForbiddenRealHome(this.file)) return null;
    try { return Date.parse(JSON.parse(readFileSync(this.file, 'utf8')).checkedAt); } catch { return null; }
  }
}

// A run end bypasses the periodic throttle. If a sample is already underway, take one
// more after it finishes so the run's final usage is included.
export function createGrokUsagePoller({
  limitStore, stateStore, minIntervalMs = GROK_USAGE_POLL_INTERVAL_MS, now = Date.now, env, spawnImpl, timeoutMs,
} = {}) {
  const seen = stateStore?.lastCheckedMs?.();
  let lastAt = Number.isFinite(seen) ? Math.min(seen, now()) : -Infinity;
  let inflight, pending = false, stopped = false, last = null;
  async function sample() {
    do {
      pending = false;
      lastAt = now();
      const res = await fetchGrokUsage({ env, spawnImpl, timeoutMs });
      if (stopped) break;
      const at = now();
      const checkedAt = new Date(at).toISOString();
      const w = res.windows[0];
      let doc = { status: 'unknown', reason: res.status, checkedAt };
      if (w) {
        try {
          limitStore?.record({ provider: GROK_SUB_POOL, ...w, source: 'provider' }, at);
          doc = { status: 'ok', checkedAt, ...w, plan: res.plan };
        } catch { doc.reason = 'bad-shape'; }
      }
      last = grokUsageState(doc);
      try { stateStore?.record(last); } catch { /* unmatched samples fail closed in limits-read */ }
    } while (pending && !stopped);
    return last;
  }
  const poll = ({ force = false } = {}) => {
    if (stopped) return Promise.resolve(last);
    if (inflight) {
      if (force) pending = true;
      return inflight;
    }
    if (!force && now() - lastAt < minIntervalMs) return Promise.resolve(last);
    inflight = sample().finally(() => { inflight = null; });
    return inflight;
  };
  poll.shutdown = () => { stopped = true; };
  return poll;
}

// ---- Codex rollout usage (usa-101) ----------------------------------------------------------------------------------
const CODEX_USAGE_POLL_INTERVAL_MS = 30 * 60_000;
export const CODEX_LIMITS_PROVIDER = providerOfRouteName('openai');
// Codex's rollout protocol identifies the subscription bucket with this wire id.
const CODEX_SUBSCRIPTION_LIMIT_ID = /^codex$/;
const codexPlanType = (v) => typeof v === 'string' && /^[a-z0-9_-]{1,32}$/.test(v) ? v : null;

async function newestCodexRollouts(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true, recursive: true }); } catch { return []; }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    try { files.push({ file, mtimeMs: (await stat(file)).mtimeMs }); } catch { /* deleted during scan */ }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file));
}

async function readCodexRollout(file) {
  let handle;
  let sample = null;
  try {
    handle = await open(file, 'r');
    for await (const line of handle.readLines()) {
      if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) continue;
      try {
        const event = JSON.parse(line);
        const rateLimits = event?.payload?.rate_limits;
        const at = Date.parse(event?.timestamp);
        if (event?.type === 'event_msg' && event.payload.type === 'token_count'
          && typeof rateLimits?.limit_id === 'string' && CODEX_SUBSCRIPTION_LIMIT_ID.test(rateLimits.limit_id)
          && Number.isFinite(at)) {
          sample = { at, rateLimits };
        }
      } catch { /* malformed or partially written JSONL line */ }
    }
  } catch { /* unreadable or rotated rollout */ }
  finally { await handle?.close().catch(() => {}); }
  return sample;
}

/** Read the latest Codex sample from locally modified rollouts, including resumed sessions. No writes. */
export async function readCodexRolloutUsage({ env = process.env, realHome = os.homedir(), now = Date.now() } = {}) {
  const codexHome = env.CODEX_HOME || path.join(realHome, '.codex');
  if (path.resolve(codexHome) === path.resolve(os.homedir(), '.codex') && isForbiddenRealUserHome(realHome)) return null;
  for (const { file, mtimeMs } of await newestCodexRollouts(path.join(codexHome, 'sessions'))) {
    const sample = await readCodexRollout(file);
    if (!sample) continue;
    // A fresh write to a resumed rollout may contain a much older quota event.
    const age = now - Math.min(sample.at, mtimeMs);
    const windows = new Map();
    for (const slot of [sample.rateLimits.primary, sample.rateLimits.secondary]) {
      const minutes = slot?.window_minutes;
      const usedPct = slot?.used_percent;
      if (!Number.isSafeInteger(minutes) || minutes <= 0 || age > minutes * 60_000) continue;
      if (!Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) continue;
      const window = minutes === 300 ? '5h' : minutes === 10080 ? 'weekly' : `${minutes}m`;
      const rawReset = slot.resets_at;
      const resetsAt = rawReset == null ? null : Number.isFinite(rawReset) ? normalizeResetsAt(rawReset * 1000) : undefined;
      if (resetsAt === undefined) continue;
      if (!windows.has(window)) windows.set(window, { window, usedPct, resetsAt });
    }
    if (windows.size) return { plan_type: codexPlanType(sample.rateLimits.plan_type), windows: [...windows.values()] };
  }
  return null;
}

/** Periodic checks share a persisted throttle. A completed turn can bring in fresh quota immediately. */
export function createCodexUsagePoller({ limitStore, env, realHome, now = Date.now, watch = false } = {}) {
  const file = path.join(path.dirname(limitStore.file), CODEX_USAGE_STATE_FILE);
  const canPersist = !isForbiddenRealHome(file);
  let lastAt = -Infinity;
  let planType = null;
  if (canPersist) {
    try {
      const state = JSON.parse(readFileSync(file, 'utf8'));
      const checkedAt = Date.parse(state?.checkedAt);
      if (Number.isFinite(checkedAt)) lastAt = Math.min(checkedAt, now());
      planType = codexPlanType(state?.plan_type);
    } catch { /* no previous check */ }
  }

  let stopped = false;
  let timer;
  let inflight;
  let turnEnded = false;
  const schedule = () => {
    if (!watch || stopped) return;
    clearTimeout(timer);
    timer = setTimeout(poll, Math.max(0, lastAt + CODEX_USAGE_POLL_INTERVAL_MS - now()));
    timer.unref?.();
  };
  const check = async () => {
    do {
      turnEnded = false;
      const at = now();
      lastAt = at;
      const sample = await readCodexRolloutUsage({ env, realHome, now: at }).catch(() => null);
      if (stopped) return;
      for (const window of sample?.windows ?? []) {
        try { limitStore.record({ provider: CODEX_LIMITS_PROVIDER, ...window, source: 'provider' }, at); } catch { /* best effort */ }
      }
      if (sample) planType = sample.plan_type;
      if (canPersist) {
        try {
          mkdirSync(path.dirname(file), { recursive: true });
          const tmp = `${file}.${process.pid}.tmp`;
          writeFileSync(tmp, JSON.stringify({ plan_type: planType, checkedAt: new Date(at).toISOString() }) + '\n');
          renameSync(tmp, file);
        } catch { /* best effort */ }
      }
    } while (turnEnded);
  };
  function poll() {
    if (stopped) return;
    if (inflight) return inflight;
    if (!turnEnded && now() - lastAt < CODEX_USAGE_POLL_INTERVAL_MS) {
      schedule();
      return;
    }
    inflight = check().finally(() => {
      inflight = null;
      schedule();
    });
    return inflight;
  }
  poll.onTurnEnd = () => {
    turnEnded = true;
    return poll();
  };
  poll.shutdown = () => {
    stopped = true;
    clearTimeout(timer);
  };
  if (watch) void poll();
  return poll;
}
