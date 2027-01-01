// Claude NATIVE adapter: one `claude` CLI child per agent in stream-json mode, stdin kept open
// for multi-turn. Chosen over @anthropic-ai/claude-agent-sdk because the SDK is not a
// dependency here and the CLI already gives exactly one child per agent.
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser, snapSafeTmpdir } from '../browser-env.mjs';
import { killTree, spawnNoShell, spawnErrorMessage, validateClaudeSpawnModel } from '../spawn.mjs';
import { lineReader } from './lines.mjs';
import { mcpServerSpec, mcpServerPath } from './mcp.mjs';
import { parseClaudeRateLimit } from '../limits.mjs';
import { maskCommandSecrets } from '../mask-cmd.mjs';
import { DEFAULT_REDACT_MAX_CHARS, formatStderrTail, redactStderr } from '../provider-errors.mjs';
import { isBillingDetail } from '../provider-limit.mjs';
import { readFileSync, readdirSync } from 'node:fs';

const SHELL_TOOLS = new Set(['bash', 'powershell', 'shell', 'run_command', 'execute']);
const executionLabel = (value) => typeof value === 'string' && value.trim()
  ? redactStderr(value.trim(), { maxChars: 64 })
  : undefined;

function maskToolInput(name, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  if (!SHELL_TOOLS.has(String(name ?? '').toLowerCase())) return input;
  const out = { ...input };
  if (typeof out.command === 'string') out.command = maskCommandSecrets(out.command);
  if (typeof out.cmd === 'string') out.cmd = maskCommandSecrets(out.cmd);
  if (typeof out.CommandLine === 'string') out.CommandLine = maskCommandSecrets(out.CommandLine);
  return out;
}

export const DEFAULT_PERMISSION_MODE = 'auto';
export const CLAUDE_PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto'];
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']; // claude --effort levels
export const canonicalClaudeEffort = (value) => {
  const e = String(value ?? '').trim().toLowerCase();
  return CLAUDE_EFFORTS.includes(e) ? e : null;
};
export const effectivePermissionMode = (meta = {}) => (isTextOnlyAgent(meta) ? 'dontAsk' : meta.permissionMode || DEFAULT_PERMISSION_MODE);
// @Dra M3b fix H1: label vs.tools=none = a text-only seat (mock riffs whose prompt embeds untrusted HTML). The CLI gets
// `--tools ""` (no built-in tools: init reports tools=[]), --strict-mcp-config with NO --mcp-config (no vibesquad MCP, no
// extras) and --permission-mode dontAsk; the runner gives it no VS_AGENT_TOKEN (runner.mjs agentEnv). Providers without such
// a mode refuse to start one (runner.mjs _start: adapter.textOnly).
export const TEXT_ONLY_LABEL = 'vs.tools';
export const isTextOnlyAgent = (meta = {}) => meta.labels?.[TEXT_ONLY_LABEL] === 'none';

// K4: runner agents load only the vibesquad MCP (--strict-mcp-config) and none of the synced user plugins
// (data/engineering/productivity/cowork connectors + skills, ~2.3k tokens/call), turned off via --settings enabledPlugins.
// The user setting source stays: ~/.claude/CLAUDE.md and user settings (global git/push rules) must reach every agent.
// VS hooks run on the runner lifecycle bus, not CLI settings. Never --bare (skips hooks) or --disable-slash-commands (/compact).
export const SYNCED_PLUGINS = ['engineering', 'productivity', 'cowork-plugin-management', 'data'];
export function pluginsOffSettings(home = os.homedir(), extra = {}) {
  const names = new Set(SYNCED_PLUGINS);
  try { // also any other synced plugin on this machine: <synced>/<account>/<name>.meta.json
    const root = path.join(home, '.claude', 'plugins', 'synced');
    for (const acct of readdirSync(root)) for (const f of readdirSync(path.join(root, acct))) if (f.endsWith('.meta.json')) names.add(f.slice(0, -'.meta.json'.length));
  } catch { /* no synced plugins */ }
  return JSON.stringify({ enabledPlugins: Object.fromEntries([...names].map((n) => [`${n}@synced`, false])), ...extra });
}
// Restart drain (ideas 198 + 186): a PreToolUse hook that refuses a NEW run_in_background Bash/PowerShell while the runner
// drains for a `vs restart` (runner/drain-hook.mjs reads <runner home>/drain.json). Bare `node` on PATH, forward slashes,
// quotes only around a path with whitespace: the command must parse the same in bash and cmd. Installed at EVERY spawn when the
// runner has a drain path (whether or not drain.json exists yet), so agents spawned before a drain still get it; with no drain
// it exits 0 before reading stdin (one node start per Bash/PowerShell call) and any error fails open.
export const DRAIN_HOOK_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'drain-hook.mjs');
// idea-767: role=worker agents also get --git-guard (runner/git-guard.mjs: no destructive git in a repo's main checkout);
// a worker on a runner without a drain path still gets the hook, with `-` for the drain file.
export function drainHookSettings(drainFile, script = DRAIN_HOOK_SCRIPT, { gitGuard = false, sourceGuard = false, suiteGuard = false } = {}) {
  const arg = (p) => { const s = path.resolve(p).replace(/\\/g, '/'); return /\s/.test(s) ? `"${s}"` : s; };
  const command = `node ${arg(script)}${suiteGuard ? ' --suite-guard' : ''} ${drainFile ? arg(drainFile) : '-'}${gitGuard ? ' --git-guard' : ''}${sourceGuard ? ' --source-guard' : ''}`;
  return { PreToolUse: [{ matcher: sourceGuard || gitGuard ? 'Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit' : 'Bash|PowerShell', hooks: [{ type: 'command', command, timeout: 10 }] }] };
}
// One definition (runner/git-guard.mjs), shared with runner.mjs agentEnv's PATH gate (idea-888); the hook stays as defense in depth.
export { isWorkerAgent } from '../git-guard.mjs';
import { isWorkerAgent, usesSourceGuard } from '../git-guard.mjs';
// Extras are opt-in: a profile with mcpExtras:["playwright"] (server/profiles.mjs; the backend stamps it as the vs.mcp label)
// or any agent labelled vs.mcp=playwright (comma list).
export const wantsExtra = (meta = {}, name) => String(meta.labels?.['vs.mcp'] ?? '').split(',').map((s) => s.trim().toLowerCase()).includes(name);
export const wantsPlaywright = (meta = {}) => wantsExtra(meta, 'playwright');
export const wantsGodotRuntime = (meta = {}) => wantsExtra(meta, 'godot-runtime');
// godot-runtime has NO safe default (the engine exe is per project, often on the dev PC behind an ssh stdio bridge: see
// docs/lanes/playtest-overlay/README.md). Only the owner's own ~/.claude.json mcpServers["godot-runtime"] is reused; absent -> null.
export function godotRuntimeSpec(home = os.homedir()) {
  try {
    const s = JSON.parse(readFileSync(path.join(home, '.claude.json'), 'utf8'))?.mcpServers?.['godot-runtime'];
    if (s?.command) return { command: s.command, args: s.args ?? [], env: s.env ?? {} };
  } catch { /* absent or unreadable */ }
  return null;
}
// Reuse the owner's own playwright server config (browser/headless flags) when present, else a headless default.
export function playwrightSpec(home = os.homedir(), { env = process.env, findExecutable = findBrowser } = {}) {
  try {
    const s = JSON.parse(readFileSync(path.join(home, '.claude.json'), 'utf8'))?.mcpServers?.playwright;
    if (s?.command || s?.url) return s;
  } catch { /* fall through to the default */ }

  const args = ['-y', '@playwright/mcp@latest', '--headless', '--isolated'];
  const exe = findExecutable({ env });
  if (exe) args.push('--executable-path', exe);
  // Use snap's shared common directory when it exists and fits Chromium's socket path. A hidden TMPDIR
  // falls back to /tmp only if common is unavailable or too long. Snap's private /tmp can leave profiles
  // behind. Keep spec generation side-effect free and let the isolated MCP session manage its own dirs.
  const tmpdir = env.TMPDIR || env.TMP || env.TEMP || '/tmp';
  const safeTmp = snapSafeTmpdir({ exe, tmpdir, home });
  return { command: 'npx', args, env: safeTmp && safeTmp !== tmpdir ? { TMPDIR: safeTmp } : {} };
}

// promptsDir: <runner home>/prompts (the Runner passes it); the tmpdir fallback only serves adapters built standalone.
// The CLI has no pre-input handshake (stream-json prints nothing, not even system/init, before its first user message), so
// "ready" for a prompt-less resume is: spawned and still alive after this settle window. A missing binary, a refused
// --resume or a crash at boot exits first and rejects it; a CLI that hangs while alive is not detectable without a prompt.
export const CLAUDE_READY_SETTLE_MS = 1000;
// Matches COMPACT_TIMEOUT_MS in server/compact-step.mjs (keep in sync; runner/ stays independent of server/).
// Bounds how long a /compact turn stays open waiting for compact_boundary after a leftover result or silent swallow.
export const CLAUDE_COMPACT_TIMEOUT_MS = 240_000;
// bug-3849b / bug-3849f: Claude CLI auto-compaction window for coordinators (leads & Buddies).
// ACP providers configure their own native thresholds at launch (idea-3865).
// Setting `--autocompact 250000` for both leads and Buddies keeps the CLI window clearly above VS's between-turn
// thresholds (lead flag 150k, Buddy restart cap 150k) and below the 300k lead hard cap, so normal turns still get
// VS's focused between-turn /compact first while long turns compact mid-turn as a backstop and carry on. On models
// with a smaller context window the CLI caps the setting at the model's maximum; under default `--autocompact auto`
// the CLI compacts near its own default window rather than guaranteeing compaction below VS's 300k hard cap on 1M
// models. Workers and text-only seats are untouched (null).
export const CLAUDE_LEAD_AUTOCOMPACT_TOKENS = 250_000;
export const CLAUDE_BUDDY_AUTOCOMPACT_TOKENS = 250_000;
export function claudeAutoCompactTokens(meta = {}) {
  if (isTextOnlyAgent(meta)) return null;
  const role = String(meta.role ?? meta.labels?.role ?? '').trim().toLowerCase();
  if (role === 'lead') return CLAUDE_LEAD_AUTOCOMPACT_TOKENS;
  if (role === 'brainstorm') return CLAUDE_BUDDY_AUTOCOMPACT_TOKENS;
  return null;
}
const COMPACT_CMD_RE = /^\s*\/compact(?=\s|$)/i;

// idea-3124: Claude Code stream-json task-notification parser (fail-open: unparsable/ambiguous -> { malformed: true }).
// Provenance is mandatory: user lines only count when origin.kind === 'task-notification' (never from pasted text or tool_result).
const WAKE_TOOL_ID_RE = /^[\w-]{1,128}$/;
const TASK_NOTIFICATION_OPEN_TAG = '<task-notification>';
const TASK_NOTIFICATION_CLOSE_TAG = '</task-notification>';
const TASK_NOTIFICATION_TAG_RE = /^[a-z][a-z0-9-]*$/;
const TASK_NOTIFICATION_CHILD_TAGS = new Set([
  'task-id',
  'tool-use-id',
  'output-file',
  'status',
  'summary',
  'result',
  'worktree',
  'usage',
  'note',
]);

function skipWs(s, pos) {
  while (pos < s.length && /\s/.test(s[pos])) pos++;
  return pos;
}

function parseTaskNotificationBlock(body) {
  const ids = [];
  let pos = skipWs(body, 0);
  while (pos < body.length) {
    if (body[pos] !== '<') return null;
    const openEnd = body.indexOf('>', pos + 1);
    if (openEnd < 0) return null;
    const tag = body.slice(pos + 1, openEnd);
    if (!TASK_NOTIFICATION_TAG_RE.test(tag) || !TASK_NOTIFICATION_CHILD_TAGS.has(tag)) return null;
    const closeTag = `</${tag}>`;
    const closeIdx = body.indexOf(closeTag, openEnd + 1);
    if (closeIdx < 0) return null;
    if (tag === 'tool-use-id') {
      const id = body.slice(openEnd + 1, closeIdx).trim();
      if (!WAKE_TOOL_ID_RE.test(id)) return null;
      ids.push(id);
    }
    pos = skipWs(body, closeIdx + closeTag.length);
  }
  return ids.length > 0 ? ids : null;
}

export function parseClaudeTaskNotification(m) {
  if (!m || typeof m !== 'object') return null;
  if (m.type === 'system' && m.subtype === 'task_notification') {
    const id = typeof m.tool_use_id === 'string' ? m.tool_use_id.trim() : '';
    return WAKE_TOOL_ID_RE.test(id) ? { toolUseIds: [id], noticeCount: 1 } : { malformed: true };
  }
  if (m.type !== 'user') return null;
  if (!m.origin || typeof m.origin !== 'object' || m.origin.kind !== 'task-notification') return null;
  if (m.turnOrigin !== undefined && m.turnOrigin !== 'task_notification') return { malformed: true };
  if (m.promptSource !== undefined && m.promptSource !== 'system') return { malformed: true };

  const content = m.message?.content;
  let texts;
  if (typeof content === 'string') {
    texts = [content];
  } else if (Array.isArray(content) && content.length > 0) {
    texts = [];
    for (const b of content) {
      if (!b || typeof b !== 'object' || b.type !== 'text' || typeof b.text !== 'string') return { malformed: true };
      texts.push(b.text);
    }
  } else {
    return { malformed: true };
  }

  const toolUseIds = [];
  for (const text of texts) {
    let pos = skipWs(text, 0);
    while (pos < text.length) {
      if (!text.startsWith(TASK_NOTIFICATION_OPEN_TAG, pos)) return { malformed: true };
      const bodyStart = pos + TASK_NOTIFICATION_OPEN_TAG.length;
      const closeIdx = text.indexOf(TASK_NOTIFICATION_CLOSE_TAG, bodyStart);
      if (closeIdx < 0) return { malformed: true };
      const ids = parseTaskNotificationBlock(text.slice(bodyStart, closeIdx));
      if (!ids) return { malformed: true };
      toolUseIds.push(...ids);
      pos = skipWs(text, closeIdx + TASK_NOTIFICATION_CLOSE_TAG.length);
    }
  }
  return toolUseIds.length > 0 ? { toolUseIds, noticeCount: toolUseIds.length } : { malformed: true };
}

export function createClaudeAdapter({ spawnImpl, command = 'claude', mcp = true, mcpPath = mcpServerPath(), promptsDir = path.join(os.tmpdir(), 'vibesquad-runner-prompts'), readySettleMs = CLAUDE_READY_SETTLE_MS, compactTimeoutMs = CLAUDE_COMPACT_TIMEOUT_MS, drainFile = null, home = os.homedir() } = {}) {
  const promptFile = (id) => path.join(promptsDir, `${String(id ?? 'agent').replace(/[^\w.-]/g, '_')}.md`);
  const mcpFile = (id) => path.join(promptsDir, `${String(id ?? 'agent').replace(/[^\w.-]/g, '_')}.mcp.json`);
  return {
    name: 'claude',
    textOnly: true, // supports vs.tools=none (see isTextOnlyAgent)
    canPark: true, // the CLI keeps its transcript on disk, so a killed idle agent can be resumed with --resume <sessionId>
    // A prompt-less resume starts nothing (idea-122): with no pre-input handshake there is nothing a bare process could verify,
    // and the next send's --resume restores the session anyway. The runner marks the agent parked instead.
    lazyResume: true,
    cleanup(id) { for (const f of [promptFile(id), mcpFile(id)]) { try { rmSync(f, { force: true }); } catch { /* best effort */ } } }, // on archive; start rewrites them
    start({ id, model, cwd, meta = {}, systemPrompt, env, emit, onExit, resume }) {
      validateClaudeSpawnModel(model, env);
      const spawnWarnings = [];
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages', '--include-partial-messages'];
      if (resume) args.push('--resume', String(resume));
      if (model) args.push('--model', model);
      args.push('--permission-mode', effectivePermissionMode(meta));
      const textOnly = isTextOnlyAgent(meta);
      // @Dra M3b fix2 H1: --no-session-persistence keeps the seat's owner-only transcript out of ~/.claude/projects (a seat is
      // one turn then archived, so nothing ever resumes it).
      if (textOnly) args.push('--tools', '', '--strict-mcp-config', '--no-session-persistence');
      const claudeEffort = canonicalClaudeEffort(meta.thinkingOptionId);
      if (claudeEffort) args.push('--effort', claudeEffort);
      const autoCompact = claudeAutoCompactTokens(meta);
      if (autoCompact) args.push('--autocompact', String(autoCompact));
      const gitGuard = isWorkerAgent(meta, env);
      const sourceGuard = usesSourceGuard(meta, env);
      if (sourceGuard && !env?.VS_ROLE && (meta.role || meta.labels?.role)) env = { ...(env ?? process.env), VS_ROLE: meta.role ?? meta.labels.role };
      args.push('--settings', pluginsOffSettings(os.homedir(), textOnly ? {} : { hooks: drainHookSettings(drainFile, DRAIN_HOOK_SCRIPT, { gitGuard, sourceGuard, suiteGuard: true }) }));
      if (mcp && !textOnly) {
        const spec = mcpServerSpec({ env, path: mcpPath });
        // Via a file too: server args/env grow without bound toward the same 32,767-char cap.
        const file = mcpFile(id);
        mkdirSync(path.dirname(file), { recursive: true });
        const extra = wantsPlaywright(meta);
        // The per-agent token (X1a) never lands on disk: the file carries the literal `${VS_AGENT_TOKEN}`, which the CLI
        // expands from its own process env (set by the runner's spawn env) when it starts the sidecar.
        const serverEnv = { ...spec.env, ...(env?.VS_AGENT_TOKEN ? { VS_AGENT_TOKEN: '${VS_AGENT_TOKEN}' } : {}) };
        const servers = { [spec.name]: { command: spec.command, args: spec.args, env: serverEnv } };
        if (extra) servers.playwright = playwrightSpec(home, { env });
        let godot = false;
        if (wantsGodotRuntime(meta)) {
          const g = godotRuntimeSpec(home);
          if (g) { servers['godot-runtime'] = g; godot = true; }
          else spawnWarnings.push('godot-runtime MCP extra requested but ~/.claude.json has no mcpServers["godot-runtime"] entry; not adding it (see docs/lanes/playtest-overlay/README.md)');
        }
        writeFileSync(file, JSON.stringify({ mcpServers: servers }), 'utf8');
        args.push('--strict-mcp-config', '--mcp-config', file);
        args.push('--allowedTools', `mcp__${spec.name}`, ...(extra ? ['mcp__playwright'] : []), ...(godot ? ['mcp__godot-runtime'] : []));
      }
      // The prompt goes via a file, never argv: a long role prompt blows the Windows 32,767-char command-line cap (spawn ENAMETOOLONG).
      // Rewritten on every start/resume so a parked agent restarts with the same prompt.
      if (systemPrompt) {
        const file = promptFile(id);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, String(systemPrompt), 'utf8'); // UTF-8, no BOM
        args.push('--append-system-prompt-file', file);
      }
      let child;
      try { child = spawnNoShell(command, args, { cwd, ...(spawnImpl ? { resolved: { file: command, args: [] } } : {}), ...(env ? { env } : {}) }, spawnImpl); } catch (err) { this.cleanup(id); throw err; } // don't leak the files written above
      for (const line of spawnWarnings) emit('stderr', { line: `warning: ${line}` });
      const ownerReceipts = new Map(); // input UUID -> receipt and its place relative to the observed turn
      let ownerTurnStarted = false;
      let ownerFollowupExplicit = false;
      const settleOwnerReceipt = (uuid, receipt, accepted) => {
        ownerReceipts.delete(uuid);
        receipt.settle(accepted);
      };
      const startOwnerTurn = () => {
        for (const [uuid, entry] of ownerReceipts) {
          // After a turn starts, only an attributed replay can associate a late steer with another model request in that turn.
          if (!entry.followup || (entry.replayed && !entry.explicit)) settleOwnerReceipt(uuid, entry.receipt, true);
        }
        ownerTurnStarted = true;
      };
      const finishOwnerTurn = success => {
        for (const [uuid, entry] of ownerReceipts) {
          if (entry.followup && (success || entry.explicit)) entry.followup = false;
          else settleOwnerReceipt(uuid, entry.receipt, success && entry.replayed);
        }
        ownerTurnStarted = false;
        ownerFollowupExplicit = false;
      };
      const failOwnerReceipts = () => {
        for (const [uuid, entry] of ownerReceipts) settleOwnerReceipt(uuid, entry.receipt, false);
      };
      let pending = 0; // open turns written to stdin whose `result` has not arrived yet
      let interrupted = false; // an interrupt was issued: the next send opens its own turn (it does not merge)
      let stopped = false; // set by kill(): a result that lands after we were stopped must not log a follow-up turn
      let compact = null; // null | { sawBoundary: boolean, timer: Timeout } while an explicit /compact awaits its boundary + result
      let autoCompacting = false; // true while Claude CLI reports system/status status="compacting" mid-turn
      let sessionModel = null;
      let ctxMax = null; // { model: string, canonicalModel?: string, max: number } — window reported by result.modelUsage for the serving model
      let lastTokens = null; // { contextTokens, inputTokens, outputTokens, model?, contextMax? } — re-emitted with windowOnly: true on result window update
      const nonEmptyModel = (m) => (typeof m === 'string' && m.trim() ? m.trim() : null);
      const normModel = (m) => { const s = nonEmptyModel(m); return s ? s.toLowerCase() : null; };
      const ctxKeyNorm = (ctx) => normModel(ctx?.canonicalModel) ?? normModel(ctx?.model);
      const ctxMaxMatches = (m) => {
        const target = normModel(m);
        if (!ctxMax || !target) return false;
        return normModel(ctxMax.model) === target || Boolean(ctxMax.canonicalModel && normModel(ctxMax.canonicalModel) === target);
      };
      const servingModel = () => nonEmptyModel(sessionModel) ?? nonEmptyModel(model);
      const ctxMaxFields = (overrideModel) => {
        const m = nonEmptyModel(overrideModel) ?? servingModel() ?? ctxMax?.model ?? null;
        const max = m && ctxMaxMatches(m) ? ctxMax.max : undefined;
        return {
          ...(m ? { model: m } : {}),
          ...(max !== undefined ? { contextMax: max } : {}),
        };
      };
      const extractModelContextWindow = (modelUsage, preferred) => {
        if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) return null;
        const keys = Object.keys(modelUsage);
        if (!keys.length) return null;
        const want = nonEmptyModel(preferred);
        const wantNorm = normModel(want);
        let matchedKey = null;
        let entry = null;
        if (want && Object.hasOwn(modelUsage, want)) {
          matchedKey = want;
          entry = modelUsage[want];
        } else if (wantNorm) {
          for (const k of keys) {
            if (normModel(k) === wantNorm) { matchedKey = k; entry = modelUsage[k]; break; }
          }
          if (!entry) {
            for (const k of keys) {
              const v = modelUsage[k];
              if (v && typeof v === 'object' && normModel(v.canonicalModel) === wantNorm) {
                matchedKey = k;
                entry = v;
                break;
              }
            }
          }
        } else if (keys.length === 1) {
          // Only when no serving model is known yet (e.g. native Claude with no explicit --model and no system/init model).
          matchedKey = keys[0];
          entry = modelUsage[matchedKey];
        }
        const cw = Number(entry?.contextWindow);
        if (!matchedKey || !(Number.isFinite(cw) && cw > 0)) return null;
        const canonical = nonEmptyModel(entry?.canonicalModel);
        const resolvedModel = want && canonical && normModel(canonical) === wantNorm ? canonical : matchedKey;
        return { model: resolvedModel, ...(canonical ? { canonicalModel: canonical } : {}), max: cw };
      };
      const stderrTail = []; // last stderr lines for error_during_execution and unexpected exit diagnostics (redacted + bounded)
      let executionContext = {};
      let failedExecution;
      const clearCompact = () => {
        if (!compact) return;
        clearTimeout(compact.timer);
        compact = null;
      };
      const startCompactHold = () => {
        clearCompact();
        const state = { sawBoundary: false, timer: null };
        state.timer = setTimeout(() => {
          if (compact !== state || stopped) return;
          compact = null;
          finishOwnerTurn(false);
          pending = Math.max(0, pending - 1);
          interrupted = false;
          emit('turn_done', { stopReason: 'compact_timeout' });
          emit('status', { status: 'idle' });
          if (pending > 0 && !stopped) emit('status', { status: 'running' });
        }, compactTimeoutMs);
        state.timer.unref?.();
        compact = state;
      };
      child.stdin.on('error', () => {}); // EPIPE from a write racing child exit: the 'exit' handler already reports it
      const stdin = (o) => child.stdin.write(JSON.stringify(o) + '\n');
      lineReader(child.stdout, (line) => {
        let m;
        try { m = JSON.parse(line); } catch { emit('raw', { line }); return; }
        if (m.type === 'stream_event') {
          if (!stopped && m.event?.type === 'message_start' && m.parent_tool_use_id == null && m.event.message?.model !== '<synthetic>') {
            startOwnerTurn();
          }
          return; // the complete assistant message remains the output and usage event
        }
        const echoed = m.type === 'user' ? ownerReceipts.get(m.uuid) : undefined;
        if (echoed) {
          // A replay can precede execution (including a cap before the first model request).
          if (m.isReplay === true) echoed.replayed = true;
          else settleOwnerReceipt(m.uuid, echoed.receipt, true);
          return;
        }
        // Echoes are acknowledgements, not autonomous background turns.
        if (m.type === 'user' && m.isReplay === true) return;
        if (m.type === 'control_request' && m.request?.subtype === 'can_use_tool') {
          executionContext.lastEvent = 'permission_request';
        }
        // idea-112: a turn the CLI opens on its own (a run_in_background task finished while idle: the CLI feeds its
        // completion notice back as a new turn) has no send() behind it. Without a 'running' the runner keeps it idle (a
        // park could cut it) and the server sees idle -> idle, so the turn's final reaches nobody. Any turn message while no
        // turn is open opens one; its `result` closes it like a prompted turn. Only assistant/user lines count: they exist
        // only inside a turn, while a system/init (sent first in a turn) could also come from a bare start and never close.
        if (pending === 0 && !stopped && (m.type === 'assistant' || m.type === 'user')) {
          pending = 1;
          lastTokens = null;
          emit('status', { status: 'running' });
        }
        if (m.type === 'system' && m.subtype === 'init') {
          const nextModel = nonEmptyModel(m.model);
          if (nextModel) {
            if (ctxMax && !ctxMaxMatches(nextModel)) ctxMax = null;
            if (lastTokens && (!sessionModel || normModel(nextModel) !== normModel(sessionModel))) lastTokens = null;
            sessionModel = nextModel;
          }
          emit('session', { sessionId: m.session_id, model: m.model });
        }
        else if (m.type === 'system' && m.subtype === 'status') {
          if (m.status === 'compacting') {
            autoCompacting = true;
            emit('compacting', { active: true });
          } else if (m.status === null && (autoCompacting || m.compact_result || m.compact_error)) {
            autoCompacting = false;
            // Probe (claude 2.1.345): real success status frame carries compact_result: "success". No real failure
            // frame was captured; treat any compact_result other than "success" (or any compact_error) as failed.
            const rawResult = typeof m.compact_result === 'string' && m.compact_result ? m.compact_result : undefined;
            const rawError = typeof m.compact_error === 'string' && m.compact_error ? m.compact_error : undefined;
            const result = rawResult ? (rawResult === 'success' ? 'success' : 'failed') : (rawError ? 'failed' : undefined);
            const error = rawError ?? (result === 'failed' && rawResult !== 'failed' ? rawResult : undefined);
            emit('compacting', {
              active: false,
              trigger: compact ? "manual" : "auto",
              ...(result ? { result } : {}),
              ...(error ? { error } : {}),
            });
          }
        }
        else if (m.type === 'system' && m.subtype === 'compact_boundary') {
          // K0 probe 11-08: a `/compact <focus>` user turn emits this with compact_metadata {trigger, pre_tokens, post_tokens, ...}.
          // No assistant usage follows until the next real turn, so post_tokens is the "after" and also resets the context meter now.
          if (compact) compact.sawBoundary = true;
          autoCompacting = false;
          const c = m.compact_metadata ?? {};
          const num = (v) => (Number.isFinite(v) ? v : undefined);
          emit('compacted', { before: num(c.pre_tokens), after: num(c.post_tokens), trigger: c.trigger, durationMs: num(c.duration_ms) });
          if (Number.isFinite(c.post_tokens)) {
            const maxFields = ctxMaxFields();
            lastTokens = { contextTokens: c.post_tokens, inputTokens: c.post_tokens, outputTokens: 0, model: maxFields.model, contextMax: maxFields.contextMax };
            emit('usage', { contextTokens: c.post_tokens, ...maxFields, inputTokens: c.post_tokens, outputTokens: 0 });
          }
        }
        else if (m.type === 'system' && m.subtype === 'task_notification') {
          emit('wake', parseClaudeTaskNotification(m));
        }
        else if (m.type === 'rate_limit_event') {
          for (const w of parseClaudeRateLimit(m)) emit('limit', { provider: 'claude', ...w, source: 'provider' });
        } else if (m.type === 'assistant') {
          executionContext.lastMessage = 'assistant';
          const stopReason = executionLabel(m.message?.stop_reason);
          if (stopReason) executionContext.stopReason = stopReason;
          if (!stopped && !ownerTurnStarted && !m.error && !m.is_error && !m.isSynthetic &&
            m.parent_tool_use_id == null && m.message?.model !== '<synthetic>') startOwnerTurn();
          const u = m.message?.usage;
          if (u) {
            // Context size = everything the last call read (fresh + cached input); outputs add on top for the next call.
            const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
            const contextTokens = input + (u.output_tokens ?? 0);
            const msgModel = nonEmptyModel(m.message?.model);
            const maxFields = ctxMaxFields(msgModel);
            lastTokens = { contextTokens, inputTokens: input, outputTokens: u.output_tokens ?? 0, model: maxFields.model, contextMax: maxFields.contextMax };
            // usa-31: inputTokens stays the sum; the split lets usage price cache reads/writes at their own tier rates.
            emit('usage', {
              contextTokens, ...maxFields, inputTokens: input, outputTokens: u.output_tokens ?? 0,
              freshInputTokens: u.input_tokens ?? 0, cacheReadTokens: u.cache_read_input_tokens ?? 0, cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
            });
          }
          for (const b of m.message?.content ?? []) {
            if (b.type === 'text' && typeof b.text === 'string') emit('output', { text: b.text, ...(typeof m.message?.id === 'string' && m.message.id ? { messageId: m.message.id } : {}) });
            else if (b.type === 'tool_use') {
              executionContext.lastEvent = 'tool_use';
              emit('tool', { phase: 'call', id: b.id, name: b.name, input: maskToolInput(b.name, b.input) });
            }
          }
        } else if (m.type === 'user') {
          executionContext.lastMessage = 'user';
          if (Array.isArray(m.message?.content)) {
            for (const b of m.message.content) {
              if (b?.type === 'tool_result') {
                executionContext.lastMessage = 'user/tool_result';
                executionContext.lastEvent = b.is_error ? 'tool_result_error' : 'tool_result';
                emit('tool', { phase: 'result', id: b.tool_use_id, isError: !!b.is_error });
              }
            }
          }
          const wake = parseClaudeTaskNotification(m);
          if (wake) emit('wake', wake);
        } else if (m.type === 'result') {
          const isError = m.is_error || String(m.subtype ?? '').startsWith('error');
          failedExecution = undefined;
          if (m.subtype === 'error_during_execution') {
            const stopReason = executionLabel(m.stop_reason);
            const resultType = executionLabel(m.result_type);
            if (stopReason) executionContext.stopReason = stopReason;
            if (resultType) executionContext.resultType = resultType;
            if (Array.isArray(m.permission_denials) && m.permission_denials.length) {
              executionContext.lastEvent = 'permission_denied';
            }
            failedExecution = executionContext;
          }
          executionContext = {};
          const resultCtxMax = extractModelContextWindow(m.modelUsage, lastTokens?.model ?? servingModel());
          if (resultCtxMax) {
            if (!ctxMax || ctxMax.max !== resultCtxMax.max || ctxKeyNorm(ctxMax) !== ctxKeyNorm(resultCtxMax) || normModel(ctxMax.model) !== normModel(resultCtxMax.model)) {
              ctxMax = resultCtxMax;
            }
            // Re-emit the latest token breakdown when the result reports a model/window not already emitted on it; windowOnly skips double-counting.
            if (lastTokens !== null && (lastTokens.contextMax !== resultCtxMax.max || normModel(lastTokens.model) !== normModel(resultCtxMax.model))) {
              const emitted = {
                contextTokens: lastTokens.contextTokens,
                model: resultCtxMax.model,
                contextMax: resultCtxMax.max,
                inputTokens: lastTokens.inputTokens,
                outputTokens: lastTokens.outputTokens,
                windowOnly: true,
              };
              emit('usage', emitted);
            }
          }
          // Scope lastTokens strictly to the turn whose result just landed.
          lastTokens = null;
          // A message steered into a prior turn can run as its own turn after /compact is sent, emitting a
          // non-error `result` before the CLI compacts (rn-84a14479329b, rn-138a276b6966). Keep /compact's turn
          // open (pending=1, status=running, slashTurn=true) until compact_boundary + its result, an explicit
          // error result, cancel, exit, or compactTimeoutMs. Emit turn_done without idle so compactSpendFromLog
          // and compactSummaryFromLog reset their baselines without arming the runner's 3s park timer.
          if (compact && !compact.sawBoundary && !isError && !interrupted && pending === 1) {
            emit('turn_done', { stopReason: m.stop_reason ?? m.subtype, costUsd: m.total_cost_usd });
            return;
          }
          if (compact && (pending === 1 || interrupted)) clearCompact();
          if (autoCompacting) {
            autoCompacting = false;
            emit('compacting', { active: false });
          }
          pending = Math.max(0, pending - 1);
          finishOwnerTurn(!isError && m.stop_reason !== 'cancelled' && !interrupted);
          interrupted = false; // an interrupt flag lasts only until the turn it interrupts produces its result
          // A failed turn must read as an error (push "Agent Error", UI status), not a normal completion.
          if (isError) {
            const subtype = m.subtype ? String(m.subtype) : '';
            const isTaskSubtype = /^error_/i.test(subtype);
            const rawResult = typeof m.result === 'string' ? m.result : '';
            const resultText = rawResult.trim();
            const rawErrors = Array.isArray(m.errors)
              ? m.errors.filter((x) => typeof x === 'string')
              : [];
            const rawErrStr = typeof m.error === 'string' && m.error.trim() ? m.error.trim() : '';
            const errorList = rawErrors.length
              ? formatStderrTail(rawErrors.slice(-10), 600)
              : '';
            const errStr = rawErrStr
              ? redactStderr(rawErrStr, { keep: 'tail', maxChars: 600 })
              : '';
            const extraDetail = errorList || errStr;
            const checkDetail = isTaskSubtype || !resultText;
            const rawDetail = rawErrors.some((x) => x.trim()) ? rawErrors : rawErrStr;
            const detailBilling = checkDetail && rawDetail ? isBillingDetail(rawDetail) : false;
            const detail = resultText || extraDetail;
            const stderr = formatStderrTail(stderrTail);
            let message;
            if (resultText) message = resultText;
            else if (isTaskSubtype) {
              if (extraDetail) message = `${subtype}: ${extraDetail}`;
              else {
                const notes = [];
                if (typeof m.stop_reason === 'string' && m.stop_reason.trim() && m.stop_reason.trim() !== subtype) {
                  notes.push(`stop_reason=${redactStderr(m.stop_reason.trim(), { keep: 'head', maxChars: 64 })}`);
                }
                if (stderr) notes.push(`stderr: ${stderr}`);
                message = notes.length ? `${subtype} (${notes.join('; ')})` : subtype;
              }
            } else {
              // Preserve non-error_* message text (raw result or subtype or 'turn failed') so providerFaultOf / providerLimitKind match unchanged.
              message = rawResult || subtype || 'turn failed';
            }
            emit('error', {
              message,
              ...(subtype ? { subtype } : {}),
              ...(checkDetail && extraDetail ? { detail: extraDetail } : {}),
              ...(detailBilling ? { detailBilling: true } : {}),
              ...((failedExecution || !detail) && stderr ? { stderr } : {}),
              ...(failedExecution ? { claudeExecution: failedExecution } : {}),
            }); // subtype: server providerFaultOf tells a task failure from a provider one
          }
          emit('turn_done', { stopReason: m.stop_reason ?? m.subtype, costUsd: m.total_cost_usd });
          emit('status', { status: 'idle' });
          if (pending > 0 && !stopped) emit('status', { status: 'running' }); // a follow-up turn (steer/interrupt) now runs
        }
      });
      lineReader(child.stderr, (line) => {
        stderrTail.push(redactStderr(line, { keep: 'tail', maxChars: DEFAULT_REDACT_MAX_CHARS }));
        if (stderrTail.length > 5) stderrTail.shift();
        emit('stderr', { line });
      });
      child.on('error', (err) => { autoCompacting = false; clearCompact(); failOwnerReceipts(); onExit({ code: null, error: spawnErrorMessage(command, err, { cwd }) }); });
      child.on('exit', (code, signal) => {
        autoCompacting = false;
        clearCompact();
        failOwnerReceipts();
        // Keep `error` unset so stderr text can never alter providerFaultOf / providerLimitKind classification.
        const abnormalExit = signal || (code !== 0 && code !== null);
        const stderr = failedExecution || (!stopped && abnormalExit) ? formatStderrTail(stderrTail) : '';
        // The CLI can emit a user/tool_result frame after the failed result, even before a clean exit.
        onExit({
          code, signal, ...(stderr ? { stderr } : {}),
          ...(failedExecution ? { claudeExecution: { ...failedExecution, ...executionContext } } : {}),
        });
      });
      let settled = false;
      const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { settled = true; resolve(); }, readySettleMs);
        timer.unref?.();
        const early = (why) => { if (settled) return; settled = true; clearTimeout(timer); reject(new Error(why)); };
        child.once('exit', (code, signal) => early(`claude exited before it was ready (code ${code ?? signal ?? '?'})`));
        child.once('error', (err) => early(String(err?.message ?? err)));
      });
      ready.catch(() => {}); // only a prompt-less resume waits on it
      return {
        pid: child.pid, // the runner probes this tree for background work before an after-turn park
        ready, // a prompt-less resume reads `starting` until this settles (see CLAUDE_READY_SETTLE_MS)
        // True while a send would merge into an open turn (none after an interrupt: that turn is ending).
        steerable() { return pending > 0 && !interrupted && !stopped; },
        // opts.steerOnly (idea-169): merge into the open turn or do nothing (returns false); never opens a turn of its own.
        send(text, { images = [], steerOnly = false, ownerReceipt } = {}) {
          if (ownerReceipt && !ownerReceipt.pending()) return false;
          if (steerOnly && !(pending > 0 && !interrupted && !stopped)) return false;
          if (failedExecution) {
            failedExecution = undefined;
            executionContext = {};
          }
          // A send into an open, non-interrupted turn merges into it (the CLI emits ONE result for the merged turn), so
          // it must not open another slot. Only a fresh turn (none open) or one after an interrupt/cancel opens its own.
          if (interrupted) ownerFollowupExplicit = true;
          const followup = ownerTurnStarted || ownerFollowupExplicit;
          if (interrupted || pending === 0) {
            pending++;
            interrupted = false;
            lastTokens = null;
          }
          if (typeof text === 'string' && COMPACT_CMD_RE.test(text)) startCompactHold();
          emit('status', { status: 'running' });
          // stream-json accepts Anthropic content blocks: images go as base64 sources ahead of the text.
          const content = images.length
            ? [...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mimeType, data: i.data } })), { type: 'text', text }]
            : text;
          const uuid = ownerReceipt ? randomUUID() : undefined;
          if (uuid) ownerReceipts.set(uuid, { receipt: ownerReceipt, followup, explicit: ownerFollowupExplicit, replayed: false });
          stdin({ type: 'user', uuid, message: { role: 'user', content } });
          return true;
        },
        // Interrupts the current turn only; prompts already written to stdin still run (the ACP adapter drops its queue).
        cancel() {
          if (pending > 0) {
            interrupted = true;
            executionContext.lastEvent = 'interrupt_requested';
            stdin({ type: 'control_request', request_id: `int-${Date.now()}`, request: { subtype: 'interrupt' } });
          }
        },
        kill() { stopped = true; autoCompacting = false; clearCompact(); failOwnerReceipts(); killTree(child); },
      };
    },
  };
}
