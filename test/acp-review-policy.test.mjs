import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAcpAdapter, MAX_REFUSAL_REPROMPTS, refusalReprompt, refusedCommandName, refusedToolName } from '../runner/adapters/acp.mjs';
import { isAgyVibesquadPermission, isReviewProfile, isReviewWorkerEnv, isVibesquadMcpToolCall, reviewFetchRefusal, reviewToolKind, reviewToolRefusal } from '../runner/source-guard.mjs';

function makeTempDir(t, prefix = 'vs-acp-review-policy-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeGrokAuth(home) {
  const dir = path.join(home, '.grok');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'auth.json'),
    JSON.stringify({ 'cursor::session': { expires_at: new Date(Date.now() + 3600_000).toISOString() } }),
  );
}

/**
 * Fake ACP child process that completes initialize + session/new (+ optional session/set_mode),
 * then on session/prompt fires each permission request in `requests` and resolves the prompt.
 */
const CURRENT_META_UNSET = Symbol('currentMetaUnset');

async function runAcpPermissions(t, {
  provider = 'opencode',
  mcp = false,
  roleModes = undefined,
  meta = { role: 'worker', profile: 'Review' },
  model = undefined,
  currentMeta = CURRENT_META_UNSET,
  env = undefined,
  sessionId = 'sess-1',
  modes = undefined,
  requests = [],
  stopReasons = ['end_turn'],
  requestsEveryPrompt = true,
} = {}) {
  const dir = makeTempDir(t);
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  if (provider === 'grok') writeGrokAuth(home);
  const cleanEnv = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, ...(env ?? {}) };
  const responses = [];
  const warnings = [];
  const permissions = [];
  const prompts = [];
  const turnDones = [];

  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit('exit', 0, null);
    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (msg.method === 'initialize') {
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
        } else if (msg.method === 'session/new') {
          const result = {
            sessionId,
            ...(provider === 'grok' ? { models: { currentModelId: 'grok-4.7', availableModels: [{ modelId: 'grok-4.7' }] } } : {}),
            ...(model && provider !== 'grok' ? { models: { currentModelId: model, availableModels: [{ modelId: model }] } } : {}),
            ...(modes ? { modes } : {}),
          };
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
        } else if (msg.method === 'session/set_mode') {
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { currentModeId: msg.params.modeId } }) + '\n');
        } else if (msg.method === 'session/prompt') {
          const promptNo = prompts.length;
          prompts.push(msg.params.prompt?.[0]?.text);
          for (let i = 0; i < requests.length && (requestsEveryPrompt || promptNo === 0); i++) {
            const req = requests[i];
            child.stdout.write((req.rawLine ? req.rawLine(100 + i, sessionId) : JSON.stringify({
              jsonrpc: '2.0',
              id: 100 + i,
              method: 'session/request_permission',
              params: {
                sessionId: Object.hasOwn(req, 'sessionId') ? req.sessionId : sessionId,
                toolCall: req.toolCall,
                options: req.options ?? [
                  { optionId: 'aa', kind: 'allow_always' },
                  { optionId: 'ao', kind: 'allow_once' },
                  { optionId: 'ro', kind: 'reject_once' },
                ],
              },
            })) + '\n');
          }
          setTimeout(() => {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: stopReasons[Math.min(promptNo, stopReasons.length - 1)] } }) + '\n');
          }, 20);
        } else if (!msg.method) {
          responses.push(msg);
        }
      }
    });
    return child;
  };

  const adapter = createAcpAdapter({
    spawnImpl,
    provider,
    mcp,
    resolved: { file: '/bin/fake', args: [] },
    ...(roleModes !== undefined ? { roleModes } : {}),
  });
  let done;
  const finished = new Promise((r) => { done = r; });
  const handle = adapter.start({
    id: `rn-${provider}-test`,
    cwd: dir,
    model: model ?? (provider === 'grok' ? 'grok-4.7' : undefined),
    meta,
    ...(currentMeta !== CURRENT_META_UNSET ? { currentMeta } : {}),
    systemPrompt: '',
    env: cleanEnv,
    emit: (type, data) => {
      if (type === 'warning') warnings.push(data.message);
      if (type === 'permission') permissions.push(data);
      if (type === 'turn_done') { turnDones.push(data); done(); }
    },
    onExit: () => {},
  });
  t.after(() => handle.kill());
  handle.send('review');
  await finished;
  return { byId: new Map(responses.map((r) => [r.id, r.result])), responses, warnings, permissions, prompts, turnDones };
}

test('isReviewProfile and isReviewWorkerEnv identify Review / UX Review workers and read-only workers', () => {
  for (const p of [
    'Review', 'review', 'Reviewer', 'Review - Gemini', 'Review - Sonnet', 'Reviewer - Gemini',
    'UX Review', 'ux-review', 'ux_review', 'UXReview', '  ux  review  ', 'UX Reviewer - Opus', 'UXReview - Opus',
  ]) {
    assert.equal(isReviewProfile(p), true, `expected review profile: ${p}`);
  }
  for (const p of ['', null, undefined, 'Implement', 'Pre-check', 'Lead', 'Buddy', 'code-review-helper', 'reviewing']) {
    assert.equal(isReviewProfile(p), false, `expected non-review profile: ${String(p)}`);
  }

  assert.equal(isReviewWorkerEnv({ VS_GIT_READ_ONLY: '1' }), true);
  assert.equal(isReviewWorkerEnv({ VS_ROLE: 'worker', VS_PROFILE: 'Review' }), true);
  assert.equal(isReviewWorkerEnv({ VS_ROLE: 'WORKER', VS_PROFILE: 'UX Review' }), true);
  assert.equal(isReviewWorkerEnv({ VS_ROLE: 'lead', VS_PROFILE: 'Review' }), false);
  assert.equal(isReviewWorkerEnv({ VS_ROLE: 'worker', VS_PROFILE: 'Implement' }), false);
  assert.equal(isReviewWorkerEnv({ VS_GIT_READ_ONLY: '0', VS_ROLE: 'worker', VS_PROFILE: 'Implement' }), false);
});

test('reviewPolicy activates via isReviewProfile, isReviewWorkerEnv, and readOnly; non-review workers stay unaffected', async (t) => {
  const foreignRead = {
    sessionId: 'foreign-session',
    toolCall: { toolCallId: 't-foreign', kind: 'read', rawInput: { path: 'README.md' } },
  };
  const allowAlwaysOnly = {
    toolCall: { toolCallId: 't-aa', kind: 'read', rawInput: { path: 'README.md' } },
    options: [{ optionId: 'aa', kind: 'allow_always' }, { optionId: 'ro', kind: 'reject_once' }],
  };

  // 1) Non-readOnly provider (opencode) with meta.profile = 'Review'
  const viaProfile = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker', profile: 'Review' },
    requests: [foreignRead, allowAlwaysOnly],
  });
  assert.equal(viaProfile.byId.get(100)?.outcome?.optionId, 'ro');
  assert.match(viaProfile.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /another session/);
  assert.equal(viaProfile.byId.get(101)?.outcome?.optionId, 'ro');
  assert.match(viaProfile.byId.get(101)?._meta?.['vibesquad/denyReason'] ?? '', /only allow_once/);

  // 2) Non-readOnly provider with labels.profile = 'UX Review'
  const viaLabelProfile = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { labels: { role: 'worker', profile: 'UX Review' } },
    requests: [foreignRead, allowAlwaysOnly],
  });
  assert.equal(viaLabelProfile.byId.get(100)?.outcome?.optionId, 'ro');
  assert.equal(viaLabelProfile.byId.get(101)?.outcome?.optionId, 'ro');

  // 3) Non-readOnly provider via env (VS_PROFILE=Review + VS_ROLE=worker, no meta profile)
  const viaEnv = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: {},
    env: { VS_ROLE: 'worker', VS_PROFILE: 'Review' },
    requests: [foreignRead, allowAlwaysOnly],
  });
  assert.equal(viaEnv.byId.get(100)?.outcome?.optionId, 'ro');
  assert.equal(viaEnv.byId.get(101)?.outcome?.optionId, 'ro');

  // 4) Non-readOnly provider via env (VS_GIT_READ_ONLY=1)
  const viaReadOnlyEnv = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: {},
    env: { VS_GIT_READ_ONLY: '1' },
    requests: [foreignRead, allowAlwaysOnly],
  });
  assert.equal(viaReadOnlyEnv.byId.get(100)?.outcome?.optionId, 'ro');
  assert.equal(viaReadOnlyEnv.byId.get(101)?.outcome?.optionId, 'ro');

  // 5) readOnlyWorker provider (grok in default mode)
  const viaReadOnly = await runAcpPermissions(t, {
    provider: 'grok',
    roleModes: { review: 'default' },
    meta: { role: 'worker', profile: 'Review' },
    modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'ask' }] },
    requests: [foreignRead, allowAlwaysOnly],
  });
  assert.equal(viaReadOnly.byId.get(100)?.outcome?.optionId, 'ro');
  assert.equal(viaReadOnly.byId.get(101)?.outcome?.optionId, 'ro');

  // Control: Implement worker on opencode is NOT under reviewPolicy (allow_always works)
  const control = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker', profile: 'Implement' },
    requests: [allowAlwaysOnly],
  });
  assert.equal(control.byId.get(100)?.outcome?.optionId, 'aa');
});

test('onceOnly enforcement refuses duplicate optionId on allow_once and picks unique allow_once', async (t) => {
  const readTool = { toolCallId: 't-read', kind: 'read', rawInput: { path: 'README.md' } };
  const { byId } = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker', profile: 'Review' },
    requests: [
      // Duplicate optionId shared between allow_once and allow_always -> must refuse
      {
        toolCall: readTool,
        options: [
          { optionId: 'dup', kind: 'allow_always' },
          { optionId: 'dup', kind: 'allow_once' },
          { optionId: 'ro', kind: 'reject_once' },
        ],
      },
      // Duplicate optionId on two allow_once entries, with a second unique allow_once -> picks unique one
      {
        toolCall: readTool,
        options: [
          { optionId: 'dup', kind: 'allow_once' },
          { optionId: 'dup', kind: 'allow_once' },
          { optionId: 'unique-ao', kind: 'allow_once' },
          { optionId: 'ro', kind: 'reject_once' },
        ],
      },
      // Empty / whitespace / non-string optionId on allow_once -> must refuse
      {
        toolCall: readTool,
        options: [
          { optionId: '', kind: 'allow_once' },
          { optionId: '   ', kind: 'allow_once' },
          { optionId: 42, kind: 'allow_once' },
          { optionId: 'ro', kind: 'reject_once' },
        ],
      },
      // Duplicate allow_once with no reject_once -> cancelled
      {
        toolCall: readTool,
        options: [
          { optionId: 'dup', kind: 'allow_always' },
          { optionId: 'dup', kind: 'allow_once' },
        ],
      },
    ],
  });

  assert.equal(byId.get(100)?.outcome?.optionId, 'ro');
  assert.match(byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /only allow_once/);
  assert.equal(byId.get(101)?.outcome?.optionId, 'unique-ao');
  assert.equal(byId.get(102)?.outcome?.optionId, 'ro');
  assert.match(byId.get(102)?._meta?.['vibesquad/denyReason'] ?? '', /only allow_once/);
  assert.deepEqual(byId.get(103), { outcome: { outcome: 'cancelled' } });
});

test('strictMode allows validated HTTP(S) GET/HEAD fetch for own session and refuses non-fetch, bad fetch, and foreign-session fetch', async (t) => {
  const { byId, warnings } = await runAcpPermissions(t, {
    provider: 'grok',
    roleModes: { review: 'ask' },
    meta: { role: 'worker', profile: 'Review' },
    modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'ask' }] },
    requests: [
      // 100: valid HTTPS GET fetch -> allowed (allow_once)
      { toolCall: { toolCallId: 'f1', kind: 'fetch', rawInput: { url: 'https://example.com/docs', method: 'GET' } } },
      // 101: valid HTTP HEAD fetch -> allowed (allow_once)
      { toolCall: { toolCallId: 'f2', kind: 'fetch', rawInput: { url: 'http://example.com/health', method: 'head' } } },
      // 102: foreign-session valid fetch -> refused as another session
      { sessionId: 'other-sess', toolCall: { toolCallId: 'f3', kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET' } } },
      // 103: non-fetch (read) in strictMode -> refused
      { toolCall: { toolCallId: 'r1', kind: 'read', rawInput: { path: 'README.md' } } },
      // 104: non-fetch (execute) in strictMode -> refused
      { toolCall: { toolCallId: 'e1', kind: 'execute', rawInput: { command: 'git status' } } },
      // 105: fetch with empty method -> refused
      { toolCall: { toolCallId: 'f4', kind: 'fetch', rawInput: { url: 'https://example.com', method: '' } } },
      // 106: fetch POST -> refused
      { toolCall: { toolCallId: 'f5', kind: 'fetch', rawInput: { url: 'https://example.com', method: 'POST' } } },
      // 107: fetch OPTIONS -> refused
      { toolCall: { toolCallId: 'f6', kind: 'fetch', rawInput: { url: 'https://example.com', method: 'OPTIONS' } } },
      // 108: fetch with body -> refused
      { toolCall: { toolCallId: 'f7', kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', body: 'x=1' } } },
      // 109: fetch with headers -> refused
      { toolCall: { toolCallId: 'f8', kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', headers: { Authorization: 'Bearer tok' } } } },
      // 110: fetch with non-HTTP(S) scheme -> refused
      { toolCall: { toolCallId: 'f9', kind: 'fetch', rawInput: { url: 'file:///etc/passwd', method: 'GET' } } },
      // 111: fetch with embedded URL credentials -> refused
      { toolCall: { toolCallId: 'f10', kind: 'fetch', rawInput: { url: 'https://user:pass@example.com/', method: 'GET' } } },
      // 112: valid fetch in strictMode but only allow_always offered -> refused
      {
        toolCall: { toolCallId: 'f11', kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET' } },
        options: [{ optionId: 'aa', kind: 'allow_always' }, { optionId: 'ro', kind: 'reject_once' }],
      },
    ],
  });

  assert.equal(byId.get(100)?.outcome?.optionId, 'ao');
  assert.equal(byId.get(101)?.outcome?.optionId, 'ao');
  assert.equal(byId.get(102)?.outcome?.optionId, 'ro');
  assert.match(byId.get(102)?._meta?.['vibesquad/denyReason'] ?? '', /another session/);
  assert.equal(byId.get(103)?.outcome?.optionId, 'ro');
  assert.match(byId.get(103)?._meta?.['vibesquad/denyReason'] ?? '', /cannot grant ACP tool permissions/);
  assert.equal(byId.get(104)?.outcome?.optionId, 'ro');
  assert.match(byId.get(104)?._meta?.['vibesquad/denyReason'] ?? '', /cannot grant ACP tool permissions/);
  for (let id = 105; id <= 111; id++) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ro', `expected refusal for request ${id}`);
  }
  assert.equal(byId.get(112)?.outcome?.optionId, 'ro');
  assert.match(byId.get(112)?._meta?.['vibesquad/denyReason'] ?? '', /only allow_once/);
  assert.ok(warnings.some((w) => /another session/.test(w)));
});

test('reviewFetchRefusal rejects malformed input, non-GET/HEAD, headers/body/uploads/credentials, and non-HTTP(S) URLs', () => {
  for (const tool of [
    { kind: 'fetch' },
    { kind: 'fetch', rawInput: null },
    { kind: 'fetch', rawInput: [] },
    { kind: 'fetch', rawInput: 'https://example.com' },
    { kind: 'fetch', rawInput: {} },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: null } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: '' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: '   ' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 123 } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'POST' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'PUT' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'DELETE' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'OPTIONS' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'TRACE' } },
    { kind: 'fetch', rawInput: { method: 'GET' } },
    { kind: 'fetch', rawInput: { url: 'ftp://example.com/file', method: 'GET' } },
    { kind: 'fetch', rawInput: { url: 'file:///etc/passwd', method: 'GET' } },
    { kind: 'fetch', rawInput: { url: 'javascript:alert(1)', method: 'GET' } },
    { kind: 'fetch', rawInput: { url: 'not-a-url', method: 'GET' } },
    { kind: 'fetch', rawInput: { url: 'https://user:secret@example.com/a', method: 'GET' } },
    { kind: 'fetch', rawInput: { url: 'https://token@example.com/a', method: 'HEAD' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', body: 'payload' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', data: { a: 1 } } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', headers: { 'X-Test': '1' } } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', authorization: 'Bearer x' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', credentials: 'include' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', files: ['/etc/passwd'] } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', formData: { f: '1' } } },
    // M1 allowlist bypass cases: unknown keys, nested objects/arrays, duplicate URL/method fields
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', json: { a: 1 } } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', cookie: 's=1' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', httpMethod: 'POST' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', options: { method: 'POST', body: 'x' } } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', uri: 'file:///etc/passwd' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', URL: 'file:///etc/passwd' } },
    { kind: 'fetch', rawInput: { URL: 'file:///etc/passwd', method: 'GET' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', METHOD: 'POST' } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', prompt: { text: 'nested' } } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', format: ['markdown'] } },
    { kind: 'fetch', rawInput: { url: 'https://example.com', method: 'GET', timeout: null } },
  ]) {
    assert.match(reviewFetchRefusal(tool) ?? '', /^vs review read-only:/, JSON.stringify(tool));
  }

  assert.equal(reviewFetchRefusal({ kind: 'fetch', rawInput: { url: 'https://example.com/docs', method: 'GET' } }), null);
  assert.equal(reviewFetchRefusal({ kind: 'fetch', args: { Url: 'http://example.com/ok', Method: 'HEAD' } }), null);
  assert.equal(reviewFetchRefusal({ kind: 'fetch', tool_input: { url: 'https://example.com', method: 'get', format: 'markdown', timeout: 30, prompt: 'summarize' } }), null);
  // Real provider fetch tools omit `method` (defaults to GET)
  assert.equal(reviewFetchRefusal({ kind: 'fetch', title: 'webfetch', rawInput: { url: 'https://example.com', format: 'markdown', timeout: 30 } }), null);
  assert.equal(reviewFetchRefusal({ kind: 'fetch', name: 'read_url_content', args: { Url: 'https://example.com' } }), null);
  assert.equal(reviewToolRefusal({ title: 'webfetch', rawInput: { url: 'https://example.com', format: 'markdown', timeout: 30 } }), null);
  assert.equal(reviewToolRefusal({ name: 'read_url_content', args: { Url: 'https://example.com' } }), null);
});

test('reviewToolKind enforces explicit kind precedence (null/empty/unknown fail closed) and falls back only when kind is omitted', () => {
  // Explicit kind: null, empty, whitespace, or unknown must NOT fall back to tool_name / name / title
  assert.equal(reviewToolKind({ kind: null, title: 'read_file' }), 'other');
  assert.equal(reviewToolKind({ kind: null, name: 'read' }), 'other');
  assert.equal(reviewToolKind({ kind: '', tool_name: 'read_file' }), 'other');
  assert.equal(reviewToolKind({ kind: '   ', title: 'search' }), 'other');
  assert.equal(reviewToolKind({ kind: 'unknown', title: 'read_file' }), 'unknown');
  assert.equal(reviewToolKind({ kind: 'edit', tool_name: 'read_file', title: 'read_file' }), 'edit');

  // Confirmed end-to-end through reviewToolRefusal: all of those fail closed
  for (const tool of [
    { kind: null, title: 'read_file', rawInput: { path: 'README.md' } },
    { kind: null, name: 'read', args: { path: 'README.md' } },
    { kind: '', tool_name: 'read_file', tool_input: { path: 'README.md' } },
    { kind: '   ', name: 'grep', args: { path: 'src' } },
    { kind: 'unknown', title: 'read_file', rawInput: { path: 'README.md' } },
    { kind: 'edit', tool_name: 'read_file', rawInput: { path: 'README.md' } },
  ]) {
    assert.match(reviewToolRefusal(tool) ?? '', /^vs review read-only:/, JSON.stringify(tool));
  }

  // M2: when kind is omitted and input carries command/cmd/CommandLine/Command, classify as 'execute' regardless of title
  for (const tool of [
    { title: 'read', rawInput: { command: 'rm -rf server' } },
    { title: 'cat', rawInput: { command: 'git commit -am x' } },
    { title: 'read', rawInput: { cmd: 'rm -rf server' } },
    { title: 'search', args: { CommandLine: 'rm -rf server' } },
    { title: 'webfetch', tool_input: { Command: 'rm -rf server' } },
  ]) {
    assert.equal(reviewToolKind(tool), 'execute', JSON.stringify(tool));
    assert.match(reviewToolRefusal(tool) ?? '', /^vs review read-only:/, JSON.stringify(tool));
  }

  // Omitted or undefined kind falls back to tool_name / name / title
  assert.equal(reviewToolKind({ tool_name: 'read_file' }), 'read');
  assert.equal(reviewToolKind({ kind: undefined, tool_name: 'read_file' }), 'read');
  assert.equal(reviewToolKind({ name: 'grep' }), 'search');
  assert.equal(reviewToolKind({ title: 'webfetch' }), 'fetch');
  assert.equal(reviewToolKind({ title: 'run_terminal_command' }), 'execute');
  assert.equal(reviewToolKind({}), undefined);
  assert.equal(reviewToolKind(undefined), undefined);

  assert.equal(reviewToolRefusal({ tool_name: 'read_file', tool_input: { path: 'README.md' } }), null);
  assert.equal(reviewToolRefusal({ kind: undefined, tool_name: 'read_file', tool_input: { path: 'README.md' } }), null);
  assert.equal(reviewToolRefusal({ title: 'webfetch', rawInput: { url: 'https://example.com', method: 'GET' } }), null);
});

test('non-readOnly ACP Review and UX Review sessions enforce own-session, onceOnly, and strict fetch while allowing vs and UX review docs', async (t) => {
  for (const profile of ['Review - Gemini', 'UX Reviewer - Opus']) {
    const { byId } = await runAcpPermissions(t, {
      provider: 'opencode',
      meta: { role: 'worker', profile },
      requests: [
        // 100: foreign session -> refused
        { sessionId: 'other-sess', toolCall: { toolCallId: 't0', kind: 'execute', rawInput: { command: 'vs who lead' } } },
        // 101: allow_always only -> refused (onceOnly)
        {
          toolCall: { toolCallId: 't1', kind: 'execute', rawInput: { command: 'vs who lead' } },
          options: [{ optionId: 'aa', kind: 'allow_always' }, { optionId: 'ro', kind: 'reject_once' }],
        },
        // 102: bad fetch (POST / unknown key) -> refused by reviewFetchRefusal
        { toolCall: { toolCallId: 't2', kind: 'fetch', rawInput: { url: 'https://example.com', method: 'POST' } } },
        // 103: fetch with unknown key -> refused by reviewFetchRefusal
        { toolCall: { toolCallId: 't3', title: 'webfetch', rawInput: { url: 'https://example.com', method: 'GET', json: { a: 1 } } } },
        // 104: valid GET fetch -> allowed (allow_once)
        { toolCall: { toolCallId: 't4', kind: 'fetch', rawInput: { url: 'https://example.com/docs', method: 'GET' } } },
        // 105: `vs who lead` -> allowed (allow_once) via workerToolRefusal
        { toolCall: { toolCallId: 't5', kind: 'execute', rawInput: { command: 'vs who lead' } } },
        // 106: write_file to docs/UX_REVIEW_mod_R1.md -> allowed (allow_once) via workerToolRefusal
        { toolCall: { toolCallId: 't6', name: 'write_file', args: { Path: 'docs/UX_REVIEW_mod_R1.md' } } },
        // 107: real opencode webfetch (no method) -> allowed (allow_once)
        { toolCall: { toolCallId: 't7', kind: 'fetch', title: 'webfetch', rawInput: { url: 'https://example.com', format: 'markdown', timeout: 30 } } },
        // 108: real agy read_url_content (no method) -> allowed (allow_once)
        { toolCall: { toolCallId: 't8', name: 'read_url_content', args: { Url: 'https://example.com' } } },
        // 109: explicit null method -> refused
        { toolCall: { toolCallId: 't9', kind: 'fetch', rawInput: { url: 'https://example.com', method: null } } },
        // 110: explicit empty method -> refused
        { toolCall: { toolCallId: 't10', kind: 'fetch', rawInput: { url: 'https://example.com', method: '' } } },
      ],
    });

    assert.equal(byId.get(100)?.outcome?.optionId, 'ro', `${profile}: foreign session`);
    assert.match(byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /another session/);
    assert.equal(byId.get(101)?.outcome?.optionId, 'ro', `${profile}: allow_always only`);
    assert.match(byId.get(101)?._meta?.['vibesquad/denyReason'] ?? '', /only allow_once/);
    assert.equal(byId.get(102)?.outcome?.optionId, 'ro', `${profile}: POST fetch`);
    assert.match(byId.get(102)?._meta?.['vibesquad/denyReason'] ?? '', /^vs review read-only:/);
    assert.equal(byId.get(103)?.outcome?.optionId, 'ro', `${profile}: fetch unknown key`);
    assert.match(byId.get(103)?._meta?.['vibesquad/denyReason'] ?? '', /^vs review read-only:/);
    assert.equal(byId.get(104)?.outcome?.optionId, 'ao', `${profile}: valid GET fetch`);
    assert.equal(byId.get(105)?.outcome?.optionId, 'ao', `${profile}: vs who lead`);
    assert.equal(byId.get(106)?.outcome?.optionId, 'ao', `${profile}: write_file UX review doc`);
    assert.equal(byId.get(107)?.outcome?.optionId, 'ao', `${profile}: opencode webfetch without method`);
    assert.equal(byId.get(108)?.outcome?.optionId, 'ao', `${profile}: agy read_url_content without method`);
    assert.equal(byId.get(109)?.outcome?.optionId, 'ro', `${profile}: fetch with method: null`);
    assert.match(byId.get(109)?._meta?.['vibesquad/denyReason'] ?? '', /^vs review read-only:/);
    assert.equal(byId.get(110)?.outcome?.optionId, 'ro', `${profile}: fetch with method: ''`);
    assert.match(byId.get(110)?._meta?.['vibesquad/denyReason'] ?? '', /^vs review read-only:/);
  }
});

test('idea-2049: ACP worker permission gate enforces ~/.vibesquad internal-state writes without hard-refusing execute mktemp -d (R0)', async (t) => {
  const { byId } = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker' },
    env: { TMPDIR: '/tmp' },
    requests: [
      // 100: execute mktemp -d /tmp -> allowed (R0: no new hard refusal on ACP execute)
      { toolCall: { toolCallId: 't0', kind: 'execute', rawInput: { command: 'mktemp -d /tmp/acp-bad.XXXXXX' } } },
      // 101: execute bare mktemp /tmp -> allowed (R0)
      { toolCall: { toolCallId: 't1', kind: 'execute', rawInput: { command: 'mktemp /tmp/acp-file.XXXXXX' } } },
      // 102: generic ACP kind: 'edit' targeting ~/.vibesquad internal state -> denied
      { toolCall: { toolCallId: 't2', kind: 'edit', name: 'custom_edit', rawInput: { path: '~/.vibesquad/server.json' } } },
      // 103: generic ACP kind: 'write' via locations targeting ~/.vibesquad internal state -> denied
      { toolCall: { toolCallId: 't3', kind: 'write', locations: [{ path: '~/.vibesquad/runner/runner.json' }] } },
      // 104: ordinary write outside ~/.vibesquad -> allowed (R0)
      { toolCall: { toolCallId: 't4', kind: 'edit', name: 'write_file', rawInput: { path: '/tmp/acp-ordinary.txt' } } },
      // 105: write inside ~/.vibesquad/scratch -> allowed
      { toolCall: { toolCallId: 't5', kind: 'edit', name: 'write_file', rawInput: { path: '~/.vibesquad/scratch/P/u/note.md' } } },
    ],
  });
  assert.equal(byId.get(100)?.outcome?.optionId, 'ao');
  assert.equal(byId.get(101)?.outcome?.optionId, 'ao');
  assert.equal(byId.get(102)?.outcome?.optionId, 'ro');
  assert.match(byId.get(102)?._meta?.['vibesquad/denyReason'] ?? '', /VibeSquad internal state/);
  assert.equal(byId.get(103)?.outcome?.optionId, 'ro');
  assert.match(byId.get(103)?._meta?.['vibesquad/denyReason'] ?? '', /VibeSquad internal state/);
  assert.equal(byId.get(104)?.outcome?.optionId, 'ao');
  assert.equal(byId.get(105)?.outcome?.optionId, 'ao');
});

test('Solid602 H2: ACP worker provider-side permission.edit rules deny ~/.vibesquad internal state without blocking managed subroots', (t) => {
  const dir = makeTempDir(t, 'vs-acp-edit-rules-');
  const home = path.join(dir, 'home');
  const vsDir = path.join(home, '.vibesquad');
  const vsHome = path.join(dir, 'vs-home');
  const worktree = path.join(vsDir, 'worktrees', 'P', 'u');
  mkdirSync(worktree, { recursive: true });
  mkdirSync(vsHome, { recursive: true });

  const captureEditRules = (role, extraEnv = {}) => {
    let captured;
    const spawnImpl = (file, args, opts) => {
      captured = opts.env;
      const child = new EventEmitter();
      for (const k of ['stdin', 'stdout', 'stderr']) child[k] = new PassThrough();
      child.kill = () => child.emit('exit', null, 'SIGTERM');
      return child;
    };
    const adapter = createAcpAdapter({
      provider: 'opencode', spawnImpl, command: process.execPath, args: [], mcp: false, resolved: { file: process.execPath, args: [] },
    });
    const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, VIBESQUAD_HOME: vsHome, ...extraEnv };
    const handle = adapter.start({ id: 'fix', cwd: worktree, env, meta: { role }, emit() {}, onExit() {} });
    handle.kill?.();
    return JSON.parse(captured.OPENCODE_CONFIG_CONTENT || '{}').permission?.edit ?? {};
  };

  // Last-matching-rule-wins wildcard matcher matching opencode's permission.edit semantics
  const evalEdit = (rules, target) => {
    const norm = target.replaceAll('\\', '/');
    let verdict = 'allow';
    for (const [pattern, action] of Object.entries(rules)) {
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      if (re.test(norm)) verdict = action;
    }
    return verdict;
  };

  // Default worker config: internal state denied, managed subroots allowed, workerRecords stay denied, ordinary paths allowed
  const workerRules = captureEditRules('worker', {
    VIBESQUAD_PROFILES_PATH: path.join(worktree, 'profiles.json'),
  });
  assert.equal(evalEdit(workerRules, path.join(vsDir, 'server.json')), 'deny');
  assert.equal(evalEdit(workerRules, path.join(vsDir, 'runner', 'runner.json')), 'deny');
  assert.equal(evalEdit(workerRules, path.join(vsHome, 'state.json')), 'deny');
  assert.equal(evalEdit(workerRules, path.join(vsDir, 'worktrees', 'P', 'u', 'src', 'a.ts')), 'allow');
  assert.equal(evalEdit(workerRules, path.join(vsDir, 'scratch', 'P', 'u', 'note.md')), 'allow');
  assert.equal(evalEdit(workerRules, path.join(vsDir, 'cache', 'P', 'x')), 'allow');
  assert.equal(evalEdit(workerRules, path.join(worktree, 'profiles.json')), 'deny');
  assert.equal(evalEdit(workerRules, path.join(vsDir, 'profiles.json')), 'deny');
  assert.equal(evalEdit(workerRules, '/tmp/acp-ordinary.txt'), 'allow');
  assert.equal(evalEdit(workerRules, path.join(dir, 'repo', 'src', 'ok.ts')), 'allow');

  // Existing permission.edit: 'ask' is NOT escalated to 'allow' on managed subroots
  const askRules = captureEditRules('worker', {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { edit: 'ask' } }),
  });
  assert.equal(evalEdit(askRules, path.join(vsDir, 'server.json')), 'deny');
  assert.equal(evalEdit(askRules, path.join(vsDir, 'worktrees', 'P', 'u', 'a.ts')), 'ask');
  assert.equal(evalEdit(askRules, path.join(vsDir, 'scratch', 'P', 'u', 'note.md')), 'ask');

  // Existing top-level permission: 'ask' is NOT escalated to 'allow' on managed subroots
  const topAskRules = captureEditRules('worker', {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: 'ask' }),
  });
  assert.equal(evalEdit(topAskRules, path.join(vsDir, 'server.json')), 'deny');
  assert.equal(evalEdit(topAskRules, path.join(vsDir, 'worktrees', 'P', 'u', 'a.ts')), 'ask');

  // Existing user-supplied rule inside a managed root is preserved after the managed-root carve-out
  const roRulePath = path.join(vsDir, 'worktrees', 'ro', '*');
  const scopedRules = captureEditRules('worker', {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { edit: { '*': 'allow', [roRulePath.replaceAll('\\', '/')]: 'deny' } } }),
  });
  assert.equal(evalEdit(scopedRules, path.join(vsDir, 'server.json')), 'deny');
  assert.equal(evalEdit(scopedRules, path.join(vsDir, 'worktrees', 'ro', 'file.ts')), 'deny');
  assert.equal(evalEdit(scopedRules, path.join(vsDir, 'worktrees', 'P', 'u', 'file.ts')), 'allow');

  // Non-worker role does not receive internal-state deny rules
  const leadRules = captureEditRules('lead');
  assert.equal(evalEdit(leadRules, path.join(vsDir, 'server.json')), 'allow');
});

test('Solid606 H1/H2: ACP worker permission handler refuses mktemp -d into ~/.vibesquad internal state (R0 hard gates) and allows /tmp', async (t) => {
  const dir = makeTempDir(t, 'vs-acp-mktemp-perm-');
  const vsHome = path.join(dir, 'vs-home');
  mkdirSync(vsHome, { recursive: true });
  const { byId } = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker' },
    env: { TMPDIR: '/tmp', VIBESQUAD_HOME: vsHome },
    requests: [
      // 100: protected ~/.vibesquad mktemp -d -> denied
      { toolCall: { toolCallId: 'm0', kind: 'execute', rawInput: { command: 'mktemp -d ~/.vibesquad/state.XXXXXX' } } },
      // 101: protected $VIBESQUAD_HOME mktemp -d -> denied
      { toolCall: { toolCallId: 'm1', kind: 'execute', rawInput: { command: `mktemp -d ${vsHome}/state.XXXXXX` } } },
      // 102: TMPDIR=~/.vibesquad mktemp -d -> denied
      { toolCall: { toolCallId: 'm2', kind: 'execute', rawInput: { command: 'TMPDIR=~/.vibesquad mktemp -d' } } },
      // 103: nested bash -c with TMPDIR=~/.vibesquad -> denied
      { toolCall: { toolCallId: 'm3', kind: 'execute', rawInput: { command: "TMPDIR=~/.vibesquad bash -c 'mktemp -d'" } } },
      // 104: Bash tool_name without explicit kind -> denied
      { toolCall: { toolCallId: 'm4', tool_name: 'Bash', tool_input: { command: 'mktemp -d ~/.vibesquad/bash.XXXXXX' } } },
      // 105: ordinary /tmp mktemp -d -> allowed
      { toolCall: { toolCallId: 'm5', kind: 'execute', rawInput: { command: 'mktemp -d /tmp/acp-ok.XXXXXX' } } },
      // 106: bare mktemp -d with TMPDIR=/tmp -> allowed
      { toolCall: { toolCallId: 'm6', kind: 'execute', rawInput: { command: 'mktemp -d' } } },
      // 107: managed scratch root mktemp -d -> allowed
      { toolCall: { toolCallId: 'm7', kind: 'execute', rawInput: { command: 'mktemp -d ~/.vibesquad/scratch/P/u/sub.XXXXXX' } } },
      // 108: edit tool whose content mentions mktemp -d ~/.vibesquad/... -> allowed (not execute)
      { toolCall: { toolCallId: 'm8', kind: 'edit', name: 'write_file', rawInput: { path: '/tmp/doc.md', content: 'mktemp -d ~/.vibesquad/state.XXXXXX' } } },
    ],
  });
  for (const id of [100, 101, 102, 103, 104]) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ro', `request ${id}`);
    const reason = byId.get(id)?._meta?.['vibesquad/denyReason'] ?? '';
    assert.match(reason, /VibeSquad internal state/, `request ${id}`);
    assert.match(reason, /R0 hard gates/, `request ${id}`);
    assert.match(reason, /secrets/, `request ${id}`);
    assert.match(reason, /Tier A security review independence/, `request ${id}`);
  }
  for (const id of [105, 106, 107, 108]) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ao', `request ${id}`);
  }
});

test('Solid606 M1: guardEditPermissions preserves prior ask/deny rules starting above managed roots without weakening deniedVs', (t) => {
  const dir = makeTempDir(t, 'vs-acp-edit-above-');
  const home = path.join(dir, 'home');
  const vsDir = path.join(home, '.vibesquad');
  const worktree = path.join(vsDir, 'worktrees', 'P', 'u');
  mkdirSync(worktree, { recursive: true });

  const captureEditRules = (editConfig) => {
    let captured;
    const spawnImpl = (file, args, opts) => {
      captured = opts.env;
      const child = new EventEmitter();
      for (const k of ['stdin', 'stdout', 'stderr']) child[k] = new PassThrough();
      child.kill = () => child.emit('exit', null, 'SIGTERM');
      return child;
    };
    const adapter = createAcpAdapter({
      provider: 'opencode', spawnImpl, command: process.execPath, args: [], mcp: false, resolved: { file: process.execPath, args: [] },
    });
    const env = {
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { edit: editConfig } }),
    };
    const handle = adapter.start({ id: 'fix', cwd: worktree, env, meta: { role: 'worker' }, emit() {}, onExit() {} });
    handle.kill?.();
    return JSON.parse(captured.OPENCODE_CONFIG_CONTENT || '{}').permission?.edit ?? {};
  };

  const evalEdit = (rules, target) => {
    const norm = target.replaceAll('\\', '/');
    let verdict = 'allow';
    for (const [pattern, action] of Object.entries(rules)) {
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      if (re.test(norm)) verdict = action;
    }
    return verdict;
  };

  const normHome = home.replaceAll('\\', '/');
  const normVs = vsDir.replaceAll('\\', '/');
  const wtFile = path.join(worktree, 'src', 'a.ts');
  const wtSecret = path.join(worktree, 'src', 'secret.env');
  const vsSecret = path.join(vsDir, 'secret.json');
  const vsServer = path.join(vsDir, 'server.json');

  // Broad ancestor ask rule (/home/u/**) stays ask on managed roots and deny on internal state
  const ancestorAsk = captureEditRules({ '*': 'allow', [`${normHome}/**`]: 'ask' });
  assert.equal(evalEdit(ancestorAsk, wtFile), 'ask');
  assert.equal(evalEdit(ancestorAsk, path.join(vsDir, 'scratch', 'P', 'u', 'note.md')), 'ask');
  assert.equal(evalEdit(ancestorAsk, path.join(vsDir, 'cache', 'P', 'x')), 'ask');
  assert.equal(evalEdit(ancestorAsk, vsServer), 'deny');
  assert.equal(evalEdit(ancestorAsk, path.join(home, 'notes.md')), 'ask');

  // Tilde-prefixed dotfile ask rule (~/.*) stays ask on managed roots and deny on internal state
  const tildeAsk = captureEditRules({ '*': 'allow', '~/.*': 'ask' });
  assert.equal(evalEdit(tildeAsk, wtFile), 'ask');
  assert.equal(evalEdit(tildeAsk, vsServer), 'deny');

  // ~/.vibesquad/** deny rule stays deny on managed roots and internal state
  const vsDeny = captureEditRules({ '*': 'allow', '~/.vibesquad/**': 'deny' });
  assert.equal(evalEdit(vsDeny, wtFile), 'deny');
  assert.equal(evalEdit(vsDeny, vsServer), 'deny');

  // Literal ~/.vibesquad/** deny rule stays deny on managed roots and internal state
  const absVsDeny = captureEditRules({ '*': 'allow', [`${normVs}/**`]: 'deny' });
  assert.equal(evalEdit(absVsDeny, wtFile), 'deny');
  assert.equal(evalEdit(absVsDeny, vsServer), 'deny');

  // Pattern-based ask rule (*secret*) stays ask for matching managed files, allow for non-matching managed files, deny for internal state
  const secretAsk = captureEditRules({ '*': 'allow', '*secret*': 'ask' });
  assert.equal(evalEdit(secretAsk, wtSecret), 'ask');
  assert.equal(evalEdit(secretAsk, wtFile), 'allow');
  assert.equal(evalEdit(secretAsk, vsSecret), 'deny');
  assert.equal(evalEdit(secretAsk, vsServer), 'deny');

  // Pattern-based deny rule (*secret*) stays deny for matching managed files and allow for non-matching managed files
  const secretDeny = captureEditRules({ '*': 'allow', '*secret*': 'deny' });
  assert.equal(evalEdit(secretDeny, wtSecret), 'deny');
  assert.equal(evalEdit(secretDeny, wtFile), 'allow');
  assert.equal(evalEdit(secretDeny, vsServer), 'deny');

  // **/secret.env ask rule matches both direct and nested files in managed roots
  const globSecretAsk = captureEditRules({ '*': 'allow', '**/secret.env': 'ask' });
  assert.equal(evalEdit(globSecretAsk, path.join(vsDir, 'worktrees', 'secret.env')), 'ask');
  assert.equal(evalEdit(globSecretAsk, wtSecret), 'ask');
  assert.equal(evalEdit(globSecretAsk, wtFile), 'allow');
  assert.equal(evalEdit(globSecretAsk, vsServer), 'deny');

  // Relative rule order is preserved: specific allow inside managed root after broad ask stays allow; allow outside deniedVs after broad deny stays allow
  const okFile = path.join(worktree, 'ok.ts');
  const outsideOk = path.join(home, 'other.ts');
  const orderedAsk = captureEditRules({ '*': 'allow', [`${normHome}/**`]: 'ask', [okFile.replaceAll('\\', '/')]: 'allow' });
  assert.equal(evalEdit(orderedAsk, okFile), 'allow');
  assert.equal(evalEdit(orderedAsk, wtFile), 'ask');
  assert.equal(evalEdit(orderedAsk, vsServer), 'deny');

  const orderedDeny = captureEditRules({ '*': 'allow', [`${normHome}/**`]: 'deny', [outsideOk.replaceAll('\\', '/')]: 'allow' });
  assert.equal(evalEdit(orderedDeny, outsideOk), 'allow');
  assert.equal(evalEdit(orderedDeny, wtFile), 'deny');
  assert.equal(evalEdit(orderedDeny, vsServer), 'deny');
});

test('Solid612 H1: readOnly reviewPolicy (Grok Review) refuses protected ~/.vibesquad mktemp -d before reviewToolRefusal', { skip: process.platform === 'win32' }, async (t) => {
  const dir = makeTempDir(t, 'vs-acp-grok-mktemp-');
  const vsHome = path.join(dir, 'vs-home');
  mkdirSync(vsHome, { recursive: true });
  const { byId } = await runAcpPermissions(t, {
    provider: 'grok',
    roleModes: { review: 'default' },
    meta: { role: 'worker', profile: 'Review' },
    modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'ask' }] },
    env: { TMPDIR: '/tmp', VIBESQUAD_HOME: vsHome },
    requests: [
      // 100: protected ~/.vibesquad mktemp -d -> refused by mktempStateRefusal
      { toolCall: { toolCallId: 'gm0', kind: 'execute', rawInput: { command: 'mktemp -d ~/.vibesquad/state.XXXXXX' } } },
      // 101: protected $VIBESQUAD_HOME mktemp -d -> refused by mktempStateRefusal
      { toolCall: { toolCallId: 'gm1', kind: 'execute', rawInput: { command: `mktemp -d ${vsHome}/state.XXXXXX` } } },
      // 102: exported TMPDIR=~/.vibesquad across segments -> refused by mktempStateRefusal
      { toolCall: { toolCallId: 'gm2', kind: 'execute', rawInput: { command: 'export TMPDIR=~/.vibesquad && mktemp -d' } } },
      // 103: ordinary /tmp mktemp -d -> NOT blocked by mktempStateRefusal
      { toolCall: { toolCallId: 'gm3', kind: 'execute', rawInput: { command: 'mktemp -d /tmp/grok-ok.XXXXXX' } } },
    ],
  });
  for (const id of [100, 101, 102]) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ro', `request ${id}`);
    const reason = byId.get(id)?._meta?.['vibesquad/denyReason'] ?? '';
    assert.match(reason, /VibeSquad internal state/, `request ${id}`);
  }
  const okReason = byId.get(103)?._meta?.['vibesquad/denyReason'] ?? '';
  assert.doesNotMatch(okReason, /VibeSquad internal state/);
  assert.match(okReason, /not on the read-only Review allowlist/);
  assert.equal(byId.get(103)?.outcome?.optionId, 'ro');

  // Non-readOnly reviewPolicy (opencode Review) also enforces mktempStateRefusal while allowing ordinary /tmp mktemp -d
  const opencodeReview = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker', profile: 'Review' },
    env: { TMPDIR: '/tmp', VIBESQUAD_HOME: vsHome },
    requests: [
      { toolCall: { toolCallId: 'or0', kind: 'execute', rawInput: { command: 'mktemp -d ~/.vibesquad/state.XXXXXX' } } },
      { toolCall: { toolCallId: 'or1', kind: 'execute', rawInput: { command: 'mktemp -d /tmp/review-ok.XXXXXX' } } },
    ],
  });
  assert.equal(opencodeReview.byId.get(100)?.outcome?.optionId, 'ro');
  assert.match(opencodeReview.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /VibeSquad internal state/);
  assert.equal(opencodeReview.byId.get(101)?.outcome?.optionId, 'ao');
});

test('Solid612 M1: guardEditPermissions replays overlapping broad allow rules inside managed roots without weakening deniedVs', (t) => {
  const dir = makeTempDir(t, 'vs-acp-edit-allow-replay-');
  const home = path.join(dir, 'home');
  const vsDir = path.join(home, '.vibesquad');
  const worktree = path.join(vsDir, 'worktrees', 'P', 'u');
  mkdirSync(worktree, { recursive: true });

  const captureEditRules = (editConfig, extraEnv = {}) => {
    let captured;
    const spawnImpl = (file, args, opts) => {
      captured = opts.env;
      const child = new EventEmitter();
      for (const k of ['stdin', 'stdout', 'stderr']) child[k] = new PassThrough();
      child.kill = () => child.emit('exit', null, 'SIGTERM');
      return child;
    };
    const adapter = createAcpAdapter({
      provider: 'opencode', spawnImpl, command: process.execPath, args: [], mcp: false, resolved: { file: process.execPath, args: [] },
    });
    const env = {
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { edit: editConfig } }),
      ...extraEnv,
    };
    const handle = adapter.start({ id: 'fix', cwd: worktree, env, meta: { role: 'worker' }, emit() {}, onExit() {} });
    handle.kill?.();
    return JSON.parse(captured.OPENCODE_CONFIG_CONTENT || '{}').permission?.edit ?? {};
  };

  const evalEdit = (rules, target) => {
    const norm = target.replaceAll('\\', '/');
    let verdict = 'allow';
    for (const [pattern, action] of Object.entries(rules)) {
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      if (re.test(norm)) verdict = action;
    }
    return verdict;
  };

  const normHome = home.replaceAll('\\', '/');
  const normVs = vsDir.replaceAll('\\', '/');
  const wtTs = path.join(worktree, 'src', 'a.ts');
  const wtMd = path.join(worktree, 'src', 'a.md');
  const vsServer = path.join(vsDir, 'server.json');
  const vsTs = path.join(vsDir, 'secret.ts');
  const profilesFile = path.join(worktree, 'profiles.json');

  // Broad ask followed by '*.ts': 'allow' preserves allow for .ts in managed roots while keeping .md ask and internal state denied
  const extAllow = captureEditRules(
    { '*': 'allow', [`${normHome}/**`]: 'ask', '*.ts': 'allow' },
    { VIBESQUAD_PROFILES_PATH: profilesFile },
  );
  assert.equal(evalEdit(extAllow, wtTs), 'allow');
  assert.equal(evalEdit(extAllow, wtMd), 'ask');
  assert.equal(evalEdit(extAllow, vsServer), 'deny');
  assert.equal(evalEdit(extAllow, vsTs), 'deny');
  assert.equal(evalEdit(extAllow, profilesFile), 'deny');

  // Broad deny followed by '/home/u/.vibesquad/**': 'allow' preserves allow in managed roots while keeping internal state denied
  const vsSubAllow = captureEditRules({ '*': 'allow', [`${normHome}/**`]: 'deny', [`${normVs}/**`]: 'allow' });
  assert.equal(evalEdit(vsSubAllow, wtTs), 'allow');
  assert.equal(evalEdit(vsSubAllow, wtMd), 'allow');
  assert.equal(evalEdit(vsSubAllow, vsServer), 'deny');
  assert.equal(evalEdit(vsSubAllow, vsTs), 'deny');

  // A later broad deny still overrides an earlier broad allow inside managed roots
  const allowThenDeny = captureEditRules({ '*': 'allow', '*.ts': 'allow', [`${normHome}/**`]: 'deny' });
  assert.equal(evalEdit(allowThenDeny, wtTs), 'deny');
  assert.equal(evalEdit(allowThenDeny, vsServer), 'deny');

  // Solid616 M1: '*' position is preserved so an earlier ask/deny rule followed by '*': 'allow' stays allow inside managed roots
  const askBeforeStarAllow = captureEditRules(
    { [`${normHome}/**`]: 'ask', '*': 'allow' },
    { VIBESQUAD_PROFILES_PATH: profilesFile },
  );
  assert.equal(evalEdit(askBeforeStarAllow, wtTs), 'allow');
  assert.equal(evalEdit(askBeforeStarAllow, wtMd), 'allow');
  assert.equal(evalEdit(askBeforeStarAllow, path.join(vsDir, 'scratch', 'P', 'u', 'note.md')), 'allow');
  assert.equal(evalEdit(askBeforeStarAllow, path.join(vsDir, 'cache', 'P', 'x')), 'allow');
  assert.equal(evalEdit(askBeforeStarAllow, vsServer), 'deny');
  assert.equal(evalEdit(askBeforeStarAllow, vsTs), 'deny');
  assert.equal(evalEdit(askBeforeStarAllow, profilesFile), 'deny');

  const extAskBeforeStarAllow = captureEditRules({ '*.ts': 'ask', '*': 'allow' });
  assert.equal(evalEdit(extAskBeforeStarAllow, wtTs), 'allow');
  assert.equal(evalEdit(extAskBeforeStarAllow, wtMd), 'allow');
  assert.equal(evalEdit(extAskBeforeStarAllow, vsTs), 'deny');

  // Rules after '*' still override '*' inside managed roots, while internal state remains denied
  const askBeforeStarAllowThenDeny = captureEditRules({ [`${normHome}/**`]: 'ask', '*': 'allow', '*.secret': 'deny' });
  assert.equal(evalEdit(askBeforeStarAllowThenDeny, wtTs), 'allow');
  assert.equal(evalEdit(askBeforeStarAllowThenDeny, path.join(worktree, 'src', 'a.secret')), 'deny');
  assert.equal(evalEdit(askBeforeStarAllowThenDeny, vsServer), 'deny');
});

// idea-3372: Grok ends the turn (stopReason cancelled) on its own right after our reject_once; the runner re-prompts.
const NPX_REQ = { toolCall: { toolCallId: 'c1', kind: 'execute', title: 'Execute `npx vite build --outDir /x/dist`' } };
const grokRun = (t, o) => runAcpPermissions(t, { provider: 'grok', requests: [NPX_REQ], requestsEveryPrompt: false, ...o });

test('refusalReprompt names the command and the policy reason', () => {
  const text = refusalReprompt('npx vite build', 'npx with these options is refused');
  assert.equal(text, 'Command npx vite build was refused by the read-only policy: npx with these options is refused. Continue the review without it and end with your verdict line.');
  assert.equal(refusedCommandName('Execute `npx vite build --outDir /x`'), 'npx vite build --outDir /x');
  assert.equal(refusedCommandName(undefined), 'a command');
});

test('cancel right after our own reject re-prompts the same session and reaches end_turn', async (t) => {
  const r = await grokRun(t, { stopReasons: ['cancelled', 'end_turn'] });
  assert.equal(r.prompts.length, 2);
  assert.match(r.prompts[1], /^Command npx vite build --outDir \/x\/dist was refused by the read-only policy: .*end with your verdict line\.$/);
  assert.equal(r.turnDones.length, 1);
  assert.equal(r.turnDones[0].stopReason, 'end_turn');
  assert.equal(r.turnDones[0].cancelledByRefusedCommand, undefined);
});

test('re-prompts are capped at 5, then the cancelled turn reports the refused command', async (t) => {
  const r = await grokRun(t, { stopReasons: ['cancelled'], requestsEveryPrompt: true });
  assert.equal(r.prompts.length, 1 + MAX_REFUSAL_REPROMPTS);
  assert.equal(r.turnDones.length, 1);
  assert.equal(r.turnDones[0].stopReason, 'cancelled');
  assert.match(r.turnDones[0].note, /^cancelled by refused command: npx vite build/);
});

test('a cancelled turn with no refusal is not re-prompted', async (t) => {
  const r = await runAcpPermissions(t, { provider: 'grok', requests: [], stopReasons: ['cancelled'] });
  assert.equal(r.prompts.length, 1);
  assert.equal(r.turnDones[0].stopReason, 'cancelled');
  assert.equal(r.turnDones[0].note, undefined);
});

// idea-3372 follow-up: Grok's own context compaction asks to Write under ~/.grok/agent-host/.../agent-transcripts/ (rn-da941d89070f seq 3196).
const WRITE_REQ = { toolCall: { toolCallId: 'w1', kind: 'edit', title: 'Write `/h/.grok/agent-host/projects/p/agent-transcripts/s/compaction/segment_000.md`' } };
const writeRun = (t, o) => runAcpPermissions(t, { provider: 'grok', requests: [WRITE_REQ], requestsEveryPrompt: false, ...o });

test('refusalReprompt for a non-shell tool names the tool and path, forbids retry and sub-agents', () => {
  const text = refusalReprompt(refusedToolName('Write `/x/segment_000.md`', 'edit'), 'refused a `edit` tool request', 'edit');
  assert.match(text, /^The tool edit request Write `\/x\/segment_000\.md` was refused by the read-only policy: /);
  assert.match(text, /do not retry it and do not start sub-agents/);
  assert.match(text, /end with your verdict line\.$/);
});

test('cancel after a refused edit/Write re-prompts and reaches end_turn; the Write stays refused', async (t) => {
  const r = await writeRun(t, { stopReasons: ['cancelled', 'end_turn'] });
  assert.equal(r.prompts.length, 2);
  assert.match(r.prompts[1], /^The tool edit request Write `.*segment_000\.md` was refused by the read-only policy: .*sub-agents.*verdict line\.$/);
  assert.equal(r.turnDones.length, 1);
  assert.equal(r.turnDones[0].stopReason, 'end_turn');
  assert.equal(r.turnDones[0].cancelledByRefusedCommand, undefined);
});

test('a refused edit that keeps cancelling stops at the cap with a tool note', async (t) => {
  const r = await writeRun(t, { stopReasons: ['cancelled'], requestsEveryPrompt: true });
  assert.equal(r.prompts.length, 1 + MAX_REFUSAL_REPROMPTS);
  assert.equal(r.turnDones[0].stopReason, 'cancelled');
  assert.match(r.turnDones[0].note, /^cancelled by refused tool: edit request Write `/);
});

test('Solid641 H2: guarded worker edit/delete/move/execute permission requests grant allow_once only, never allow_always', async (t) => {
  const allowAlwaysOnlyOpts = [
    { optionId: 'aa', kind: 'allow_always' },
    { optionId: 'ro', kind: 'reject_once' },
  ];
  const bothOpts = [
    { optionId: 'aa', kind: 'allow_always' },
    { optionId: 'ao', kind: 'allow_once' },
    { optionId: 'ro', kind: 'reject_once' },
  ];
  const { byId } = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker', profile: 'Implement' },
    env: { TMPDIR: '/tmp' },
    requests: [
      // Guarded calls offering only allow_always MUST be refused (ro)
      { toolCall: { toolCallId: 'g1', kind: 'edit', rawInput: { path: '/tmp/ok.txt' } }, options: allowAlwaysOnlyOpts },
      { toolCall: { toolCallId: 'g2', kind: 'write', rawInput: { path: '/tmp/ok.txt' } }, options: allowAlwaysOnlyOpts },
      { toolCall: { toolCallId: 'g3', kind: 'delete', rawInput: { path: '/tmp/ok.txt' } }, options: allowAlwaysOnlyOpts },
      { toolCall: { toolCallId: 'g4', kind: 'move', rawInput: { old_path: '/tmp/a', new_path: '/tmp/b' } }, options: allowAlwaysOnlyOpts },
      { toolCall: { toolCallId: 'g5', kind: 'execute', rawInput: { command: 'echo ok' } }, options: allowAlwaysOnlyOpts },
      { toolCall: { toolCallId: 'g6', rawInput: { command: 'echo ok' } }, options: allowAlwaysOnlyOpts },
      { toolCall: { toolCallId: 'g7', name: 'write_file', rawInput: { path: '/tmp/ok.txt' } }, options: allowAlwaysOnlyOpts },
      // Guarded calls offering both allow_always and allow_once MUST choose allow_once (ao)
      { toolCall: { toolCallId: 'g8', kind: 'edit', rawInput: { path: '/tmp/ok.txt' } }, options: bothOpts },
      { toolCall: { toolCallId: 'g9', kind: 'execute', rawInput: { command: 'echo ok' } }, options: bothOpts },
      // Unguarded read call offering only allow_always keeps allow_always (aa)
      { toolCall: { toolCallId: 'g10', kind: 'read', rawInput: { path: '/tmp/ok.txt' } }, options: allowAlwaysOnlyOpts },
    ],
  });

  for (const id of [100, 101, 102, 103, 104, 105, 106]) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ro', `request ${id} must refuse allow_always-only`);
    assert.match(byId.get(id)?._meta?.['vibesquad/denyReason'] ?? '', /only allow_once/, `request ${id}`);
  }
  assert.equal(byId.get(107)?.outcome?.optionId, 'ao', 'guarded edit must select allow_once');
  assert.equal(byId.get(108)?.outcome?.optionId, 'ao', 'guarded execute must select allow_once');
  assert.equal(byId.get(109)?.outcome?.optionId, 'aa', 'unguarded read may select allow_always');
});

test('Solid644 H2: ACP refuses empty-target guarded writes and empty-command guarded executes', async (t) => {
  const { byId } = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker', profile: 'Implement' },
    env: { TMPDIR: '/tmp' },
    requests: [
      // 100-104: guarded writes with no usable target path -> refused
      { toolCall: { toolCallId: 'ew0', kind: 'edit' } },
      { toolCall: { toolCallId: 'ew1', kind: 'write', rawInput: { content: 'hello' } } },
      { toolCall: { toolCallId: 'ew2', kind: 'delete', rawInput: { path: '   ' } } },
      { toolCall: { toolCallId: 'ew3', kind: 'move', rawInput: {} } },
      { toolCall: { toolCallId: 'ew4', name: 'edit_file', rawInput: {} } },
      // 105-110: guarded executes with no readable command -> refused
      { toolCall: { toolCallId: 'ee0', kind: 'execute' } },
      { toolCall: { toolCallId: 'ee1', kind: 'execute', rawInput: {} } },
      { toolCall: { toolCallId: 'ee2', kind: 'execute', rawInput: { command: '' } } },
      { toolCall: { toolCallId: 'ee3', kind: 'execute', rawInput: { command: '   ' } } },
      { toolCall: { toolCallId: 'ee4', kind: 'execute', rawInput: { command: [] } } },
      { toolCall: { toolCallId: 'ee5', tool_name: 'Bash', tool_input: {} } },
      // 111-112: valid ordinary target/command -> allowed (allow_once)
      { toolCall: { toolCallId: 'ok0', kind: 'edit', rawInput: { path: '/tmp/ok-644.txt' } } },
      { toolCall: { toolCallId: 'ok1', kind: 'execute', rawInput: { command: 'echo ok' } } },
    ],
  });

  for (const id of [100, 101, 102, 103, 104]) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ro', `empty-target write ${id} must refuse`);
    const reason = byId.get(id)?._meta?.['vibesquad/denyReason'] ?? '';
    assert.match(reason, /no target path could be verified/, `request ${id}`);
    assert.match(reason, /R0 hard gates/, `request ${id}`);
    assert.match(reason, /secrets/, `request ${id}`);
    assert.match(reason, /Tier A security review independence/, `request ${id}`);
  }
  for (const id of [105, 106, 107, 108, 109, 110]) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ro', `empty-command execute ${id} must refuse`);
    const reason = byId.get(id)?._meta?.['vibesquad/denyReason'] ?? '';
    assert.match(reason, /no readable command/, `request ${id}`);
    assert.match(reason, /R0 hard gates/, `request ${id}`);
    assert.match(reason, /secrets/, `request ${id}`);
    assert.match(reason, /Tier A security review independence/, `request ${id}`);
  }
  assert.equal(byId.get(111)?.outcome?.optionId, 'ao', 'valid write must allow_once');
  assert.equal(byId.get(112)?.outcome?.optionId, 'ao', 'valid execute must allow_once');

  // Non-readOnly reviewPolicy (opencode Review) also refuses empty-target write and empty-command execute
  const reviewRes = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker', profile: 'Review' },
    env: { TMPDIR: '/tmp' },
    requests: [
      { toolCall: { toolCallId: 'rw0', kind: 'edit', rawInput: {} } },
      { toolCall: { toolCallId: 're0', kind: 'execute', rawInput: { command: '' } } },
    ],
  });
  assert.equal(reviewRes.byId.get(100)?.outcome?.optionId, 'ro');
  assert.match(reviewRes.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /no target path could be verified/);
  assert.equal(reviewRes.byId.get(101)?.outcome?.optionId, 'ro');
  assert.match(reviewRes.byId.get(101)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/);

  // Non-worker session with shell gate (lead with active drain) also refuses empty-command execute
  const dir = makeTempDir(t, 'vs-acp-empty-exec-gate-');
  const drainFile = path.join(dir, 'drain.json');
  writeFileSync(drainFile, JSON.stringify({ state: 'draining', until: Date.now() + 60_000 }));
  const gateRes = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'lead' },
    env: { TMPDIR: '/tmp', VS_SHELL_GATE_DRAIN: drainFile },
    requests: [
      { toolCall: { toolCallId: 'ge0', kind: 'execute', rawInput: { command: '' } } },
      { toolCall: { toolCallId: 'ge1', kind: 'execute', rawInput: { command: 'echo ok' } } },
    ],
  });
  assert.equal(gateRes.byId.get(100)?.outcome?.optionId, 'ro');
  assert.match(gateRes.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/);
  assert.equal(gateRes.byId.get(101)?.outcome?.optionId, 'ao');
});

test('Solid647 H2: ACP refuses move permission requests missing either source or destination endpoint', async (t) => {
  const vsHome = makeTempDir(t, 'vs-acp-move-647-');
  const vsTarget = path.join(vsHome, 'profiles.json');
  const { byId } = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker', profile: 'Implement' },
    env: { TMPDIR: '/tmp', VIBESQUAD_HOME: vsHome },
    requests: [
      // 100-104: single-endpoint / duplicate-side / duplicate-location moves -> refused (missing-target)
      { toolCall: { toolCallId: 'm0', kind: 'move', rawInput: { source: '/tmp/a' } } },
      { toolCall: { toolCallId: 'm1', kind: 'move', rawInput: { destination: '/tmp/b' } } },
      { toolCall: { toolCallId: 'm2', kind: 'move', rawInput: { source: '/tmp/a', from: '/tmp/b' } } },
      { toolCall: { toolCallId: 'm3', kind: 'move', rawInput: {}, locations: [{ path: '/tmp/a' }] } },
      { toolCall: { toolCallId: 'm4', kind: 'move', rawInput: {}, locations: [{ path: '/tmp/a' }, { path: '/tmp/a' }] } },
      // 105-106: both safe -> allow_once
      { toolCall: { toolCallId: 'm5', kind: 'move', rawInput: { source: '/tmp/a', destination: '/tmp/b' } } },
      { toolCall: { toolCallId: 'm6', kind: 'move', rawInput: {}, locations: [{ path: '/tmp/a' }, { path: '/tmp/b' }] } },
      // 107-108: one protected endpoint -> refused (internal state)
      { toolCall: { toolCallId: 'm7', kind: 'move', rawInput: { source: vsTarget, destination: '/tmp/b' } } },
      { toolCall: { toolCallId: 'm8', kind: 'move', rawInput: { source: '/tmp/a', destination: vsTarget } } },
    ],
  });

  for (const id of [100, 101, 102, 103, 104]) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ro', `incomplete move ${id} must refuse`);
    assert.match(byId.get(id)?._meta?.['vibesquad/denyReason'] ?? '', /no target path could be verified/, `request ${id}`);
  }
  assert.equal(byId.get(105)?.outcome?.optionId, 'ao', 'move with safe source+destination must allow_once');
  assert.equal(byId.get(106)?.outcome?.optionId, 'ao', 'move with two safe locations must allow_once');
  for (const id of [107, 108]) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ro', `protected move ${id} must refuse`);
    assert.match(byId.get(id)?._meta?.['vibesquad/denyReason'] ?? '', /internal state/, `request ${id}`);
  }
});

test('Solid652 H1: guardEditPermissions keeps protected ~/.vibesquad roots denied when managed roots overlap or symlink into them', (t) => {
  const dir = makeTempDir(t, 'vs-acp-overlap-652-');
  const home = path.join(dir, 'home');
  const vsDir = path.join(home, '.vibesquad');
  const vsTeams = path.join(vsDir, 'teams', 't1');
  const worktree = path.join(vsDir, 'worktrees', 'P', 'u');
  const scratch = path.join(vsDir, 'scratch', 'P', 'u');
  const cache = path.join(vsDir, 'cache', 'P');
  mkdirSync(vsTeams, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  mkdirSync(cache, { recursive: true });

  const captureEditRules = (editConfig, extraEnv = {}) => {
    let captured;
    const spawnImpl = (file, args, opts) => {
      captured = opts.env;
      const child = new EventEmitter();
      for (const k of ['stdin', 'stdout', 'stderr']) child[k] = new PassThrough();
      child.kill = () => child.emit('exit', null, 'SIGTERM');
      return child;
    };
    const adapter = createAcpAdapter({
      provider: 'opencode', spawnImpl, command: process.execPath, args: [], mcp: false, resolved: { file: process.execPath, args: [] },
    });
    const env = {
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { edit: editConfig } }),
      ...extraEnv,
    };
    const handle = adapter.start({ id: 'fix', cwd: worktree, env, meta: { role: 'worker' }, emit() {}, onExit() {} });
    handle.kill?.();
    return JSON.parse(captured.OPENCODE_CONFIG_CONTENT || '{}').permission?.edit ?? {};
  };

  const evalEdit = (rules, target) => {
    const norm = target.replaceAll('\\', '/');
    let verdict = 'allow';
    for (const [pattern, action] of Object.entries(rules)) {
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      if (re.test(norm)) verdict = action;
    }
    return verdict;
  };

  const normVs = vsDir.replaceAll('\\', '/');
  const vsServer = path.join(vsDir, 'server.json');
  const vsTeamFile = path.join(vsTeams, 'roster.json');
  const wtFile = path.join(worktree, 'a.ts');
  const scratchFile = path.join(scratch, 'note.md');
  const cacheFile = path.join(cache, 'c.bin');

  // Default non-overlapping config: canonical subdirs allowed, protected internal state denied
  const defRules = captureEditRules({ '*': 'allow' });
  assert.equal(evalEdit(defRules, vsServer), 'deny');
  assert.equal(evalEdit(defRules, vsTeamFile), 'deny');
  assert.equal(evalEdit(defRules, wtFile), 'allow');
  assert.equal(evalEdit(defRules, scratchFile), 'allow');
  assert.equal(evalEdit(defRules, cacheFile), 'allow');

  // VIBESQUAD_SCRATCH_DIR=~/.vibesquad: protected root must stay denied even with broad allow rules
  const scratchEqRules = captureEditRules({ '*': 'allow', [`${normVs}/**`]: 'allow' }, { VIBESQUAD_SCRATCH_DIR: vsDir });
  assert.equal(evalEdit(scratchEqRules, vsServer), 'deny');
  assert.equal(evalEdit(scratchEqRules, vsTeamFile), 'deny');
  assert.equal(evalEdit(scratchEqRules, scratchFile), 'deny');
  assert.equal(evalEdit(scratchEqRules, wtFile), 'allow');
  assert.equal(evalEdit(scratchEqRules, cacheFile), 'allow');

  // VIBESQUAD_WORKTREES_DIR=~/.vibesquad/.. (home): containing root must not drop deniedVs
  const wtParentRules = captureEditRules({ '*': 'allow' }, { VIBESQUAD_WORKTREES_DIR: path.join(vsDir, '..') });
  assert.equal(evalEdit(wtParentRules, vsServer), 'deny');
  assert.equal(evalEdit(wtParentRules, vsTeamFile), 'deny');
  assert.equal(evalEdit(wtParentRules, wtFile), 'deny');
  assert.equal(evalEdit(wtParentRules, path.join(home, 'ok.txt')), 'allow');

  if (process.platform !== 'win32') {
    const symTeams = path.join(dir, 'sym-teams');
    symlinkSync(vsTeams, symTeams);
    const symRules = captureEditRules({ '*': 'allow' }, { VIBESQUAD_SCRATCH_DIR: symTeams });
    assert.equal(evalEdit(symRules, vsServer), 'deny');
    assert.equal(evalEdit(symRules, vsTeamFile), 'deny');
    assert.equal(evalEdit(symRules, wtFile), 'allow');
    assert.equal(evalEdit(symRules, cacheFile), 'allow');
  }
});

test('Solid655 H1: guardEditPermissions enforces ~/.vibesquad deny on permissions arrays and agent/agents permission(s) overrides', (t) => {
  const dir = makeTempDir(t, 'vs-acp-h1-655-');
  const home = path.join(dir, 'home');
  const vsDir = path.join(home, '.vibesquad');
  const worktree = path.join(vsDir, 'worktrees', 'P', 'u');
  const scratch = path.join(vsDir, 'scratch', 'P', 'u');
  const cache = path.join(vsDir, 'cache', 'P');
  mkdirSync(worktree, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  mkdirSync(cache, { recursive: true });

  const captureConfig = (cfg, extraEnv = {}) => {
    let captured;
    const spawnImpl = (file, args, opts) => {
      captured = opts.env;
      const child = new EventEmitter();
      for (const k of ['stdin', 'stdout', 'stderr']) child[k] = new PassThrough();
      child.kill = () => child.emit('exit', null, 'SIGTERM');
      return child;
    };
    const adapter = createAcpAdapter({
      provider: 'opencode', spawnImpl, command: process.execPath, args: [], mcp: false, resolved: { file: process.execPath, args: [] },
    });
    const env = {
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(cfg),
      ...extraEnv,
    };
    const handle = adapter.start({ id: 'fix', cwd: worktree, env, meta: { role: 'worker' }, emit() {}, onExit() {} });
    handle.kill?.();
    return JSON.parse(captured.OPENCODE_CONFIG_CONTENT || '{}');
  };

  const matchGlob = (pattern, target) => {
    const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
    return re.test(target);
  };
  const evalPermMap = (perm, target, fallback = 'allow') => {
    const norm = target.replaceAll('\\', '/');
    let verdict = typeof perm === 'string' ? perm : (typeof perm?.['*'] === 'string' ? perm['*'] : fallback);
    const edit = typeof perm?.edit === 'string' ? { '*': perm.edit } : (perm?.edit ?? {});
    for (const [pattern, action] of Object.entries(edit)) {
      if (matchGlob(pattern, norm)) verdict = action;
    }
    return verdict;
  };
  const evalPermArray = (arr, target, fallback = 'allow', actionName = 'edit') => {
    const norm = target.replaceAll('\\', '/');
    let verdict = fallback;
    for (const r of arr ?? []) {
      if ((r.action === actionName || r.action === '*') && matchGlob(r.resource, norm)) verdict = r.effect;
    }
    return verdict;
  };

  const vsServer = path.join(vsDir, 'server.json');
  const normServer = vsServer.replaceAll('\\', '/');
  const normVs = vsDir.replaceAll('\\', '/');
  const wtFile = path.join(worktree, 'a.ts');
  const scratchFile = path.join(scratch, 'note.md');
  const cacheFile = path.join(cache, 'c.bin');
  const roWt = path.join(vsDir, 'worktrees', 'ro', '*');
  const roWtFile = path.join(vsDir, 'worktrees', 'ro', 'file.ts');
  const profilesFile = path.join(worktree, 'profiles.json');

  // 1) Top-level v2 permissions array cannot re-allow protected ~/.vibesquad paths,
  //    preserves managed-root ask/deny rules, and still denies workerRecords
  const outTop = captureConfig({
    permission: { edit: { '*': 'allow' } },
    permissions: [
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'edit', resource: `${normVs}/**`, effect: 'allow' },
      { action: 'edit', resource: normServer, effect: 'allow' },
      { action: 'edit', resource: roWt.replaceAll('\\', '/'), effect: 'deny' },
    ],
  }, { VIBESQUAD_PROFILES_PATH: profilesFile });
  assert.equal(evalPermMap(outTop.permission, vsServer), 'deny');
  assert.equal(evalPermArray(outTop.permissions, vsServer), 'deny');
  assert.equal(evalPermArray(outTop.permissions, path.join(vsDir, 'teams', 't1', 'x.json')), 'deny');
  assert.equal(evalPermArray(outTop.permissions, wtFile), 'allow');
  assert.equal(evalPermArray(outTop.permissions, scratchFile), 'allow');
  assert.equal(evalPermArray(outTop.permissions, cacheFile), 'allow');
  assert.equal(evalPermArray(outTop.permissions, roWtFile), 'deny');
  assert.equal(evalPermArray(outTop.permissions, profilesFile), 'deny');

  // 2) Top-level permissions with '*' -> 'ask' must not escalate managed subroots to 'allow'
  const outAsk = captureConfig({
    permissions: [
      { action: 'edit', resource: '*', effect: 'ask' },
      { action: 'edit', resource: normServer, effect: 'allow' },
    ],
  });
  assert.equal(evalPermArray(outAsk.permissions, vsServer), 'deny');
  assert.equal(evalPermArray(outAsk.permissions, wtFile), 'ask');
  assert.equal(evalPermArray(outAsk.permissions, scratchFile), 'ask');

  // 3) Per-agent agent.<name>.permission and agent.<name>.permissions (and v2 agents.<name>.*) cannot re-allow protected paths
  const outAgents = captureConfig({
    permission: { edit: { '*': 'allow' } },
    agent: {
      build: {
        permission: { edit: { '*': 'allow', [normServer]: 'allow' } },
        permissions: [
          { action: 'edit', resource: '*', effect: 'allow' },
          { action: 'edit', resource: normServer, effect: 'allow' },
        ],
      },
      customStr: {
        permission: 'allow',
      },
      legacyWrite: {
        permissions: [
          { action: 'write', resource: normServer, effect: 'allow' },
        ],
      },
    },
    agents: {
      editor: {
        permission: { edit: { '*': 'ask', [normServer]: 'allow' } },
        permissions: [
          { action: 'edit', resource: '*', effect: 'ask' },
          { action: 'edit', resource: normServer, effect: 'allow' },
        ],
      },
    },
  });
  assert.equal(evalPermMap(outAgents.agent.build.permission, vsServer), 'deny');
  assert.equal(evalPermMap(outAgents.agent.build.permission, wtFile), 'allow');
  assert.equal(evalPermArray(outAgents.agent.build.permissions, vsServer), 'deny');
  assert.equal(evalPermArray(outAgents.agent.build.permissions, wtFile), 'allow');
  assert.equal(evalPermMap(outAgents.agent.customStr.permission, vsServer), 'deny');
  assert.equal(evalPermMap(outAgents.agent.customStr.permission, wtFile), 'allow');
  assert.equal(evalPermArray(outAgents.agent.legacyWrite.permissions, vsServer, 'allow', 'write'), 'deny');
  assert.equal(evalPermArray(outAgents.agent.legacyWrite.permissions, wtFile, 'allow', 'write'), 'allow');
  assert.equal(evalPermMap(outAgents.agents.editor.permission, vsServer), 'deny');
  assert.equal(evalPermMap(outAgents.agents.editor.permission, wtFile), 'ask');
  assert.equal(evalPermArray(outAgents.agents.editor.permissions, vsServer), 'deny');
  assert.equal(evalPermArray(outAgents.agents.editor.permissions, wtFile), 'ask');
});

test('Solid655 H3: ACP refuses delete and move on a symlink inside ~/.vibesquad pointing to /tmp/safe', { skip: process.platform === 'win32' }, async (t) => {
  const dir = makeTempDir(t, 'vs-acp-h3-655-');
  const home = path.join(dir, 'home');
  const vsDir = path.join(home, '.vibesquad');
  const safeTmp = path.join(dir, 'safe-target');
  mkdirSync(vsDir, { recursive: true });
  writeFileSync(safeTmp, 'safe');
  const linkInVs = path.join(vsDir, 'link-to-tmp');
  symlinkSync(safeTmp, linkInVs);
  const safeOther = path.join(dir, 'other-safe');

  const { byId } = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker', profile: 'Implement' },
    env: { HOME: home, USERPROFILE: home, TMPDIR: '/tmp' },
    requests: [
      { toolCall: { toolCallId: 'd1', kind: 'delete', rawInput: { path: linkInVs } } },
      { toolCall: { toolCallId: 'm1', kind: 'move', rawInput: { source: linkInVs, destination: safeOther } } },
      { toolCall: { toolCallId: 'm2', kind: 'move', rawInput: { source: safeTmp, destination: linkInVs } } },
      // Control: delete on safe target itself stays allowed
      { toolCall: { toolCallId: 'd-ok', kind: 'delete', rawInput: { path: safeTmp } } },
    ],
  });

  for (const id of [100, 101, 102]) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ro', `request ${id} must refuse symlink inside ~/.vibesquad`);
    assert.match(byId.get(id)?._meta?.['vibesquad/denyReason'] ?? '', /internal state/, `request ${id}`);
  }
  assert.equal(byId.get(103)?.outcome?.optionId, 'ao', 'safe target delete stays allowed');
});

test('Solid676 M1: guarded ACP edit/write/delete/move and execute requests require a matching sessionId', async (t) => {
  const { byId } = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'worker', profile: 'Implement' },
    env: { TMPDIR: '/tmp' },
    sessionId: 'sess-own',
    requests: [
      // 100-103: guarded edit with relative safe path -> missing, null, empty, mismatched sessionId MUST refuse
      { sessionId: undefined, toolCall: { toolCallId: 's0', kind: 'edit', rawInput: { path: 'src/ok.txt' } } },
      { sessionId: null, toolCall: { toolCallId: 's1', kind: 'edit', rawInput: { path: 'src/ok.txt' } } },
      { sessionId: '', toolCall: { toolCallId: 's2', kind: 'edit', rawInput: { path: 'src/ok.txt' } } },
      { sessionId: 'sess-other', toolCall: { toolCallId: 's3', kind: 'edit', rawInput: { path: 'src/ok.txt' } } },
      // 104-106: guarded write, delete, move with mismatched/missing sessionId MUST refuse
      { sessionId: 'sess-other', toolCall: { toolCallId: 's4', kind: 'write', rawInput: { path: 'src/ok.txt' } } },
      { sessionId: undefined, toolCall: { toolCallId: 's5', kind: 'delete', rawInput: { path: 'src/ok.txt' } } },
      { sessionId: 'sess-other', toolCall: { toolCallId: 's6', kind: 'move', rawInput: { source: 'src/a.txt', destination: 'src/b.txt' } } },
      // 107-110: guarded execute (explicit kind and Bash tool_name) with missing/empty/mismatched sessionId MUST refuse
      { sessionId: undefined, toolCall: { toolCallId: 's7', kind: 'execute', rawInput: { command: 'echo ok' } } },
      { sessionId: '', toolCall: { toolCallId: 's8', kind: 'execute', rawInput: { command: 'echo ok' } } },
      { sessionId: 'sess-other', toolCall: { toolCallId: 's9', kind: 'execute', rawInput: { command: 'echo ok' } } },
      { sessionId: 'sess-other', toolCall: { toolCallId: 's10', tool_name: 'Bash', tool_input: { command: 'echo ok' } } },
      // 111-115: matching sessionId on safe relative paths / commands MUST allow_once
      { toolCall: { toolCallId: 'ok0', kind: 'edit', rawInput: { path: 'src/ok.txt' } } },
      { toolCall: { toolCallId: 'ok1', kind: 'write', rawInput: { path: 'src/ok.txt' } } },
      { toolCall: { toolCallId: 'ok2', kind: 'delete', rawInput: { path: 'src/ok.txt' } } },
      { toolCall: { toolCallId: 'ok3', kind: 'move', rawInput: { source: 'src/a.txt', destination: 'src/b.txt' } } },
      { toolCall: { toolCallId: 'ok4', kind: 'execute', rawInput: { command: 'echo ok' } } },
      // 116: unguarded read with mismatched sessionId stays unaffected
      { sessionId: 'sess-other', toolCall: { toolCallId: 'r0', kind: 'read', rawInput: { path: 'README.md' } } },
    ],
  });

  for (let id = 100; id <= 110; id++) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ro', `request ${id} must refuse missing/mismatched sessionId`);
    assert.match(byId.get(id)?._meta?.['vibesquad/denyReason'] ?? '', /sessionId/i, `request ${id}`);
  }
  for (let id = 111; id <= 115; id++) {
    assert.equal(byId.get(id)?.outcome?.optionId, 'ao', `request ${id} with matching sessionId must allow_once`);
  }
  assert.equal(byId.get(116)?.outcome?.optionId, 'ao', 'unguarded read stays unaffected');

  // Non-worker with shell gate (lead with active drain) also requires matching sessionId for guarded execute
  const dir = makeTempDir(t, 'vs-acp-sess-gate-');
  const drainFile = path.join(dir, 'drain.json');
  writeFileSync(drainFile, JSON.stringify({ state: 'draining', until: Date.now() + 60_000 }));
  const gateRes = await runAcpPermissions(t, {
    provider: 'opencode',
    meta: { role: 'lead' },
    env: { TMPDIR: '/tmp', VS_SHELL_GATE_DRAIN: drainFile },
    sessionId: 'lead-sess',
    requests: [
      { sessionId: undefined, toolCall: { toolCallId: 'gs0', kind: 'execute', rawInput: { command: 'echo ok' } } },
      { sessionId: 'other-sess', toolCall: { toolCallId: 'gs1', kind: 'execute', rawInput: { command: 'echo ok' } } },
      { toolCall: { toolCallId: 'gs2', kind: 'execute', rawInput: { command: 'echo ok' } } },
    ],
  });
  for (const id of [100, 101]) {
    assert.equal(gateRes.byId.get(id)?.outcome?.optionId, 'ro', `gated lead execute ${id} must refuse bad sessionId`);
    assert.match(gateRes.byId.get(id)?._meta?.['vibesquad/denyReason'] ?? '', /sessionId/i, `gated lead execute ${id}`);
  }
  assert.equal(gateRes.byId.get(102)?.outcome?.optionId, 'ao', 'gated lead execute with matching sessionId allows');

  // Guarded worker requests arriving before session/new establishes a session MUST be refused
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const preResponses = new Map();
  let resolveDone;
  const preDone = new Promise((r) => { resolveDone = r; });
  const preSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit('exit', 0, null);
    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (msg.method === 'initialize') {
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
          const opts = [
            { optionId: 'ao', kind: 'allow_once' },
            { optionId: 'ro', kind: 'reject_once' },
          ];
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: 200, method: 'session/request_permission',
            params: { sessionId: 'pre-sess', toolCall: { toolCallId: 'p0', kind: 'edit', rawInput: { path: 'src/ok.txt' } }, options: opts },
          }) + '\n');
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: 201, method: 'session/request_permission',
            params: { toolCall: { toolCallId: 'p1', kind: 'execute', rawInput: { command: 'echo ok' } }, options: opts },
          }) + '\n');
        } else if (!msg.method) {
          preResponses.set(msg.id, msg.result);
          if (preResponses.size === 2) resolveDone();
        }
      }
    });
    return child;
  };
  const preAdapter = createAcpAdapter({ spawnImpl: preSpawn, provider: 'opencode', mcp: false, resolved: { file: '/bin/fake', args: [] } });
  const preHandle = preAdapter.start({
    id: 'rn-pre-sess', cwd: dir, meta: { role: 'worker', profile: 'Implement' },
    systemPrompt: '', env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, TMPDIR: '/tmp' },
    emit: () => {}, onExit: () => {},
  });
  t.after(() => preHandle.kill());
  await preDone;
  for (const id of [200, 201]) {
    assert.equal(preResponses.get(id)?.outcome?.optionId, 'ro', `pre-session request ${id} must refuse`);
    assert.match(preResponses.get(id)?._meta?.['vibesquad/denyReason'] ?? '', /sessionId/i, `pre-session request ${id}`);
  }
});

// Exact shape captured from agy acp 1.6.4 (agy-mcp-frame.json, idea-4003).
function agyMcpToolCall(toolName, { serverName = 'vibesquad', toolCallId = `call_mcp_${toolName}`, args = {}, overrides = {}, rawInputOverrides = {}, argsOverrides = {} } = {}) {
  const input = { Arguments: args, ServerName: serverName, ToolName: toolName };
  return {
    sessionUpdate: 'tool_call',
    toolCallId,
    name: 'call_mcp_tool',
    args: { ...input, ...argsOverrides },
    status: 'pending',
    kind: 'execute',
    title: `MCP Tool ${toolName}`,
    rawInput: { ...input, ...rawInputOverrides },
    ...overrides,
  };
}

test('idea-4003: agy lead with MCP registered allows structured VibeSquad MCP execute frames once; refuses spoofs, other providers, missing MCP, and restricted roles', async (t) => {
  // Static check: the permission path must not import or require server/mcp/tools.mjs (H1).
  for (const rel of ['runner/source-guard.mjs', 'runner/adapters/acp.mjs']) {
    const src = readFileSync(path.join(process.cwd(), rel), 'utf8');
    assert.doesNotMatch(src, /mcp\/tools\.mjs/, `${rel} must not load server/mcp/tools.mjs`);
  }

  // 1. agy lead with MCP registered: captured frame shape for spawn_worker, send, and list -> allowed once (never allow_always).
  //    Also same slots with different key order, and an extra top-level note field on toolCall.
  const leadMeta = { role: 'lead', profile: 'Lead - Gemini' };
  const lead = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: leadMeta,
    currentMeta: () => leadMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-lead-4003' },
    requests: [
      { toolCall: agyMcpToolCall('spawn_worker') },
      { toolCall: agyMcpToolCall('send') },
      { toolCall: agyMcpToolCall('list') },
      {
        toolCall: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_mcp_keyorder',
          name: 'call_mcp_tool',
          args: { ServerName: 'vibesquad', ToolName: 'list', Arguments: { a: 1, nested: { x: 2, y: 3 } } },
          status: 'pending',
          kind: 'execute',
          title: 'MCP Tool list',
          rawInput: { ToolName: 'list', Arguments: { nested: { y: 3, x: 2 }, a: 1 }, ServerName: 'vibesquad' },
        },
      },
      { toolCall: agyMcpToolCall('list', { overrides: { note: 'extra agy field' } }) },
    ],
  });
  for (const [id, name] of [[100, 'spawn_worker'], [101, 'send'], [102, 'list'], [103, 'reordered keys'], [104, 'extra top-level note']]) {
    assert.equal(lead.byId.get(id)?.outcome?.optionId, 'ao', `agy lead must allow_once VibeSquad MCP ${name}`);
  }
  assert.equal(lead.warnings.length, 0, `unexpected warnings: ${lead.warnings.join('; ')}`);

  // meta.permissionMode === 'deny' is still honored for VibeSquad MCP calls.
  const leadDenyMeta = { role: 'lead', profile: 'Lead - Gemini', permissionMode: 'deny' };
  const leadDeny = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: leadDenyMeta,
    currentMeta: () => leadDenyMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-lead-deny-4003' },
    requests: [{ toolCall: agyMcpToolCall('spawn_worker') }],
  });
  assert.equal(leadDeny.byId.get(100)?.outcome?.optionId, 'ro', 'permissionMode=deny must still reject');

  // M1: refused on OpenCode / another provider even with MCP registered, and on antigravity-cli without MCP registered.
  // L1: pass live lead currentMeta so only the tested restriction refuses them.
  const opencodeLeadMeta = { role: 'lead', profile: 'Lead' };
  const agyNoMcpMeta = { role: 'lead', profile: 'Lead - Gemini' };
  const wrongContext = [
    ['opencode lead with mcp', { provider: 'opencode', mcp: true, meta: opencodeLeadMeta, currentMeta: () => opencodeLeadMeta, env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-opencode-lead-4003' } }],
    ['antigravity-cli lead without mcp', { provider: 'antigravity-cli', mcp: false, meta: agyNoMcpMeta, currentMeta: () => agyNoMcpMeta, env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-nomcp-4003' } }],
  ];
  for (const [label, opts] of wrongContext) {
    const res = await runAcpPermissions(t, { ...opts, requests: [{ toolCall: agyMcpToolCall('spawn_worker') }] });
    assert.equal(res.byId.get(100)?.outcome?.optionId, 'ro', `must refuse: ${label}`);
    assert.match(res.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/, `denyReason for ${label}`);
  }

  // Direct helper checks: right fields plus any known non-empty command field are never classified as a VibeSquad MCP call.
  // (In acp.mjs, non-empty command requests follow the existing sourceToolRefusal path unchanged from 7cbae2e21.)
  for (const name of ['spawn_worker', 'send', 'list']) {
    assert.equal(isVibesquadMcpToolCall(agyMcpToolCall(name)), true, `helper accepts ${name}`);
  }
  for (const key of ['command', 'CommandLine', 'cmd', 'Command']) {
    assert.equal(
      isVibesquadMcpToolCall(agyMcpToolCall('spawn_worker', { argsOverrides: { [key]: 'id' }, rawInputOverrides: { [key]: 'id' } })),
      false,
      `helper rejects ${key}`,
    );
  }

  // 2. Still refused on agy lead with MCP registered: empty shell cmd, title-only spoof, command fields (empty/mixed/top-level),
  //    other server, invalid tool name (chars/empty/non-string/length), disagreeing slots (incl. nested Arguments),
  //    malformed/mixed shapes, and wrong/missing sessionId.
  //    (The old unknown-tool assertions for 'exec_shell' and 'constructor' were removed per ORDER-r2.md H1:
  //    the guard now checks only ^[a-z][a-z0-9_]{0,63}$ and does not load the tool catalog; server/mcp/server.mjs:31 owns lookup.)
  const refusedCases = [
    ['empty run_command', { toolCall: { sessionUpdate: 'tool_call', toolCallId: 's0', name: 'run_command', args: { CommandLine: '' }, status: 'pending', kind: 'execute', title: 'echo ok', rawInput: { CommandLine: '' } } }],
    ['bare execute', { toolCall: { toolCallId: 's1', kind: 'execute' } }],
    ['title only', { toolCall: { toolCallId: 's2', kind: 'execute', title: 'MCP Tool spawn_worker', rawInput: {} } }],
    ['right fields + empty command', { toolCall: agyMcpToolCall('spawn_worker', { argsOverrides: { command: '' }, rawInputOverrides: { command: '' } }) }],
    ['mixed args clean + rawInput command', { toolCall: agyMcpToolCall('spawn_worker', { rawInputOverrides: { command: 'id' } }) }],
    ['top-level tool command', { toolCall: agyMcpToolCall('spawn_worker', { overrides: { command: 'id' } }) }],
    ['other server', { toolCall: agyMcpToolCall('spawn_worker', { serverName: 'other' }) }],
    ['case-mismatch server', { toolCall: agyMcpToolCall('spawn_worker', { serverName: 'VibeSquad' }) }],
    ['padded server', { toolCall: agyMcpToolCall('spawn_worker', { serverName: 'vibesquad ' }) }],
    ['disagreeing nested Arguments', { toolCall: agyMcpToolCall('list', { argsOverrides: { Arguments: { nested: { a: 1 } } }, rawInputOverrides: { Arguments: { nested: { a: 2 } } } }) }],
    ['tool name with hyphen', { toolCall: agyMcpToolCall('spawn-worker') }],
    ['tool name with uppercase', { toolCall: agyMcpToolCall('SpawnWorker') }],
    ['tool name with slash', { toolCall: agyMcpToolCall('a/b') }],
    ['prototype tool toString', { toolCall: agyMcpToolCall('toString') }],
    ['dunder tool __proto__', { toolCall: agyMcpToolCall('__proto__') }],
    ['empty tool name', { toolCall: agyMcpToolCall('') }],
    ['non-string tool name (number)', { toolCall: agyMcpToolCall(123) }],
    ['non-string tool name (null)', { toolCall: agyMcpToolCall(null) }],
    ['overlong tool name (65 chars)', { toolCall: agyMcpToolCall('a'.repeat(65)) }],
    ['wrong toolCall.name', { toolCall: agyMcpToolCall('list', { overrides: { name: 'run_command' } }) }],
    ['wrong toolCall.tool_name', { toolCall: agyMcpToolCall('list', { overrides: { tool_name: 'execute' } }) }],
    ['disagreeing ToolName', { toolCall: agyMcpToolCall('list', { rawInputOverrides: { ToolName: 'spawn_worker' } }) }],
    ['disagreeing ServerName', { toolCall: agyMcpToolCall('list', { rawInputOverrides: { ServerName: 'other' } }) }],
    ['malformed Arguments string', { toolCall: agyMcpToolCall('list', { argsOverrides: { Arguments: 'bad' }, rawInputOverrides: { Arguments: 'bad' } }) }],
    ['malformed Arguments array', { toolCall: agyMcpToolCall('list', { argsOverrides: { Arguments: [] }, rawInputOverrides: { Arguments: [] } }) }],
    ['string rawInput', { toolCall: agyMcpToolCall('list', { overrides: { rawInput: 'MCP Tool spawn_worker' } }) }],
    ['unexpected extra field', { toolCall: agyMcpToolCall('list', { argsOverrides: { extra: 1 }, rawInputOverrides: { extra: 1 } }) }],
    ['wrong sessionId', { sessionId: 'foreign-sess', toolCall: agyMcpToolCall('spawn_worker') }],
    ['missing sessionId', { sessionId: undefined, toolCall: agyMcpToolCall('spawn_worker') }],
  ];
  const refusedMeta = { role: 'lead', profile: 'Lead - Gemini' };
  const refused = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: refusedMeta,
    currentMeta: () => refusedMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-lead-refused-4003' },
    requests: refusedCases.map(([, req]) => req),
  });
  for (let i = 0; i < refusedCases.length; i++) {
    const [label] = refusedCases[i];
    const id = 100 + i;
    assert.equal(refused.byId.get(id)?.outcome?.optionId, 'ro', `must refuse: ${label}`);
  }
  assert.match(refused.byId.get(100 + refusedCases.length - 2)?._meta?.['vibesquad/denyReason'] ?? '', /sessionId/);
  assert.match(refused.byId.get(100 + refusedCases.length - 1)?._meta?.['vibesquad/denyReason'] ?? '', /sessionId/);

  // 3. Worker, Review, read-only, and strict-mode sessions refuse the exact same frame even when MCP is enabled.
  const restricted = [
    ['opencode Implement worker', { provider: 'opencode', mcp: true, meta: { role: 'worker', profile: 'Implement' }, env: { TMPDIR: '/tmp' } }, /no readable command/],
    ['agy Implement worker', { provider: 'antigravity-cli', mcp: true, meta: { role: 'worker', profile: 'Implement' }, env: { TMPDIR: '/tmp' } }, /no readable command/],
    ['opencode Review worker', { provider: 'opencode', mcp: true, meta: { role: 'worker', profile: 'Review' }, env: { TMPDIR: '/tmp' } }, /no readable command/],
    ['grok read-only Review', { provider: 'grok', mcp: true, roleModes: { review: 'default' }, meta: { role: 'worker', profile: 'Review' }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'ask' }] } }, /no readable command/],
    ['grok strict-mode Review', { provider: 'grok', mcp: true, roleModes: { review: 'ask' }, meta: { role: 'worker', profile: 'Review' }, modes: { currentModeId: 'ask', availableModes: [{ id: 'default' }, { id: 'ask' }] } }, /cannot grant ACP tool permissions/],
  ];
  for (const [label, opts, reasonRe] of restricted) {
    const res = await runAcpPermissions(t, {
      ...opts,
      requests: [{ toolCall: agyMcpToolCall('spawn_worker') }],
    });
    assert.equal(res.byId.get(100)?.outcome?.optionId, 'ro', `must refuse for ${label}`);
    assert.match(res.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', reasonRe, `denyReason for ${label}`);
  }
});

test('idea-4003 r3: deeply nested equal Arguments refuses without throwing and leaves the adapter alive for the next call', async (t) => {
  // Build nested JSON with a loop deep enough that JSON.parse succeeds while isDeepStrictEqual throws RangeError
  // even after V8 optimizes it (JSON.stringify overflows sooner than JSON.parse, so emit raw JSON on the wire).
  let deepArgs = '{"leaf":1}';
  for (let i = 0; i < 10_000; i++) deepArgs = `{"a":${deepArgs}}`;
  const deepInput = `{"Arguments":${deepArgs},"ServerName":"vibesquad","ToolName":"spawn_worker"}`;
  const deepFrame = (id, sessionId) => JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_mcp_deep',
        name: 'call_mcp_tool',
        args: '__ARGS__',
        status: 'pending',
        kind: 'execute',
        title: 'MCP Tool spawn_worker',
        rawInput: '__RAWINPUT__',
      },
      options: [
        { optionId: 'aa', kind: 'allow_always' },
        { optionId: 'ao', kind: 'allow_once' },
        { optionId: 'ro', kind: 'reject_once' },
      ],
    },
  }).replace('"__ARGS__"', () => deepInput).replace('"__RAWINPUT__"', () => deepInput);

  const deepMeta = { role: 'lead', profile: 'Lead - Gemini' };
  const res = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: deepMeta,
    currentMeta: () => deepMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-lead-deep-4003' },
    requests: [
      { rawLine: deepFrame },
      { toolCall: agyMcpToolCall('list') },
    ],
  });

  assert.equal(res.byId.get(100)?.outcome?.optionId, 'ro', 'deeply nested Arguments must be denied');
  assert.match(res.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/);
  assert.equal(res.byId.get(101)?.outcome?.optionId, 'ao', 'subsequent normal list call must still be allowed once');
  assert.equal(res.turnDones.length, 1, 'adapter must stay up and finish the turn');
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /no readable command/);
});

function assertNoPendingPermissions(permissions, label) {
  const pending = new Set();
  for (const ev of permissions) {
    if (ev.phase === 'request') {
      assert.equal(pending.has(ev.id), false, `${label}: duplicate request ${ev.id}`);
      pending.add(ev.id);
    } else if (ev.phase === 'resolved') {
      assert.equal(pending.has(ev.id), true, `${label}: resolved without request ${ev.id}`);
      pending.delete(ev.id);
    }
  }
  assert.equal(pending.size, 0, `${label}: pending permissions left: ${[...pending].join(', ')}`);
}

// Number 1 and string "1" collide in base isUniqueOptionId.
test('idea-4003 r8 M2: ordinary request outside onceOnly with allow_always first, allow_once, and stray boolean id picks allow_once as on base; 1/"1" still collide', async (t) => {
  const leadMeta = { role: 'lead', profile: 'Lead - Gemini' };
  const m2 = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: leadMeta,
    currentMeta: () => leadMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r8-m2' },
    requests: [
      {
        toolCall: { toolCallId: 'read_m2', kind: 'read', rawInput: { path: 'README.md' } },
        options: [
          { optionId: 'aa', kind: 'allow_always' },
          { optionId: 'ao', kind: 'allow_once' },
          { optionId: true, kind: 'reject_always' },
          { optionId: 'ro', kind: 'reject_once' },
        ],
      },
      {
        toolCall: agyMcpToolCall('list', { toolCallId: 'call_collide' }),
        options: [
          { optionId: '1', kind: 'allow_once' },
          { optionId: 1, kind: 'allow_always' },
          { optionId: 'ro', kind: 'reject_once' },
        ],
      },
    ],
  });
  assert.deepEqual(m2.byId.get(100), { outcome: { outcome: 'selected', optionId: 'ao' } }, 'ordinary request outside onceOnly must pick allow_once despite stray boolean id (base behavior)');
  assert.equal(m2.byId.get(101)?.outcome?.optionId, 'ro', 'numeric 1 and string "1" must still collide');
});

test('idea-4003 r4: ordinary allow, deny, and reject_once replies remain unchanged', async (t) => {
  const ordMeta = { role: 'lead', profile: 'Lead - Gemini' };
  const ordinaryAllow = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: ordMeta,
    currentMeta: () => ordMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-lead-ord-allow-4003' },
    requests: [{ toolCall: agyMcpToolCall('list') }],
  });
  assert.deepEqual(ordinaryAllow.byId.get(100), { outcome: { outcome: 'selected', optionId: 'ao' } });

  const ordDenyMeta = { role: 'lead', profile: 'Lead - Gemini', permissionMode: 'deny' };
  const ordinaryDeny = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: ordDenyMeta,
    currentMeta: () => ordDenyMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-lead-ord-deny-4003' },
    requests: [{ toolCall: agyMcpToolCall('list') }],
  });
  assert.deepEqual(ordinaryDeny.byId.get(100), { outcome: { outcome: 'selected', optionId: 'ro' } });

  const ordRejectMeta = { role: 'lead', profile: 'Lead - Gemini' };
  const ordinaryReject = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: ordRejectMeta,
    currentMeta: () => ordRejectMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-lead-ord-rej-4003' },
    requests: [{ toolCall: { toolCallId: 'rej-1', kind: 'execute' } }],
  });
  assert.equal(ordinaryReject.byId.get(100)?.outcome?.outcome, 'selected');
  assert.equal(ordinaryReject.byId.get(100)?.outcome?.optionId, 'ro');
  assert.match(ordinaryReject.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/);
});

test('idea-4003 r5: vsMcpCall allows lead and brainstorm (meta, meta.labels, VS_ROLE) and refuses no-role, worker, former-lead, and VS_ROLE=worker over meta lead', async (t) => {
  const allowed = [
    ['meta.role=lead', { meta: { role: 'lead' }, currentMeta: () => ({ role: 'lead' }), env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r5-ml' } }],
    ['meta.role=brainstorm', { meta: { role: 'brainstorm' }, currentMeta: () => ({ role: 'brainstorm' }), env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r5-mb' } }],
    ['meta.labels.role=lead', { meta: { labels: { role: 'lead' } }, currentMeta: () => ({ labels: { role: 'lead' } }), env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r5-ll' } }],
    ['meta.labels.role=brainstorm', { meta: { labels: { role: 'brainstorm' } }, currentMeta: () => ({ labels: { role: 'brainstorm' } }), env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r5-lb' } }],
    ['VS_ROLE=lead', { meta: {}, currentMeta: () => ({ role: 'lead' }), env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r5-el', VS_ROLE: 'lead' } }],
    ['VS_ROLE=brainstorm', { meta: {}, currentMeta: () => ({ role: 'brainstorm' }), env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r5-eb', VS_ROLE: 'brainstorm' } }],
  ];
  for (const [label, opts] of allowed) {
    const res = await runAcpPermissions(t, {
      provider: 'antigravity-cli',
      mcp: true,
      ...opts,
      requests: [{ toolCall: agyMcpToolCall('list') }],
    });
    assert.equal(res.responses.filter((r) => r.id === 100).length, 1, `${label}: exactly one reply`);
    assert.equal(res.byId.get(100)?.outcome?.optionId, 'ao', `${label}: must allow_once`);
    assert.equal(res.warnings.length, 0, `${label}: unexpected warnings: ${res.warnings.join('; ')}`);
  }

  const refused = [
    ['no role with VS_AGENT_ID', { meta: {}, currentMeta: () => ({}), env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r5-norole' } }],
    ['role worker', { meta: { role: 'worker' }, currentMeta: () => ({ role: 'worker' }), env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r5-worker' } }],
    ['role former-lead', { meta: { role: 'former-lead' }, currentMeta: () => ({ role: 'former-lead' }), env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r5-former' } }],
    ['VS_ROLE=worker over meta lead', { meta: { role: 'lead' }, currentMeta: () => ({ role: 'lead' }), env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r5-override', VS_ROLE: 'worker' } }],
  ];
  for (const [label, opts] of refused) {
    const res = await runAcpPermissions(t, {
      provider: 'antigravity-cli',
      mcp: true,
      ...opts,
      requests: [{ toolCall: agyMcpToolCall('list') }],
    });
    assert.equal(res.responses.filter((r) => r.id === 100).length, 1, `${label}: exactly one reply`);
    assert.equal(res.byId.get(100)?.outcome?.optionId, 'ro', `${label}: must refuse`);
    assert.match(res.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/, `${label}: denyReason`);
  }
});

test('idea-4003 r5: vsMcpCall requires a non-blank string toolCallId for a lead and allows the next valid frame once', async (t) => {
  const missingToolCallId = agyMcpToolCall('list');
  delete missingToolCallId.toolCallId;
  const badCases = [
    ['object {}', agyMcpToolCall('list', { toolCallId: {} })],
    ['array []', agyMcpToolCall('list', { toolCallId: [] })],
    ['number 1', agyMcpToolCall('list', { toolCallId: 1 })],
    ['empty string', agyMcpToolCall('list', { toolCallId: '' })],
    ['whitespace string', agyMcpToolCall('list', { toolCallId: '   ' })],
    ['missing toolCallId', missingToolCallId],
  ];
  for (const [label, badToolCall] of badCases) {
    const tcidMeta = { role: 'lead', profile: 'Lead - Gemini' };
    const res = await runAcpPermissions(t, {
      provider: 'antigravity-cli',
      mcp: true,
      meta: tcidMeta,
      currentMeta: () => tcidMeta,
      env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r5-tcid' },
      requests: [
        { toolCall: badToolCall },
        { toolCall: agyMcpToolCall('list') },
      ],
    });
    assert.equal(res.responses.filter((r) => r.id === 100).length, 1, `${label}: exactly one reply`);
    assert.equal(res.byId.get(100)?.outcome?.optionId, 'ro', `${label}: must refuse`);
    assert.match(res.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/, `${label}: denyReason`);
    assert.equal(res.responses.filter((r) => r.id === 101).length, 1, `${label}: next valid frame gets one reply`);
    assert.equal(res.byId.get(101)?.outcome?.optionId, 'ao', `${label}: next valid frame must allow_once`);
    assertNoPendingPermissions(res.permissions, label);
  }
});

test('idea-4003 r6: coordinator running a Claude model through antigravity-cli gets the VibeSquad MCP exception (Hub M1 decision)', async (t) => {
  const meta = { role: 'lead', profile: 'Lead - Claude' };
  const res = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    model: 'claude-opus-4-6',
    meta,
    currentMeta: () => meta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r6-claude' },
    requests: [{ toolCall: agyMcpToolCall('list') }],
  });
  assert.equal(res.responses.filter((r) => r.id === 100).length, 1);
  assert.equal(res.byId.get(100)?.outcome?.optionId, 'ao', 'antigravity-cli coordinator using Claude model must be allowed once');
  assert.equal(res.warnings.length, 0, `unexpected warnings: ${res.warnings.join('; ')}`);
});

test('idea-4003 r6: mid-turn relabel to former-lead or former-brainstorm (role, labels.role, or both) refuses next list; relabelled back allows', async (t) => {
  const cases = [
    ['lead -> former-lead (role)', 'lead', 'former-lead', (m) => ({ ...m, role: 'former-lead' })],
    ['lead -> former-lead (labels.role)', 'lead', 'former-lead', (m) => ({ ...m, labels: { ...m.labels, role: 'former-lead' } })],
    ['lead -> former-lead (both)', 'lead', 'former-lead', (m) => ({ ...m, role: 'former-lead', labels: { ...m.labels, role: 'former-lead' } })],
    ['brainstorm -> former-brainstorm (role)', 'brainstorm', 'former-brainstorm', (m) => ({ ...m, role: 'former-brainstorm' })],
    ['brainstorm -> former-brainstorm (labels.role)', 'brainstorm', 'former-brainstorm', (m) => ({ ...m, labels: { ...m.labels, role: 'former-brainstorm' } })],
    ['brainstorm -> former-brainstorm (both)', 'brainstorm', 'former-brainstorm', (m) => ({ ...m, role: 'former-brainstorm', labels: { ...m.labels, role: 'former-brainstorm' } })],
  ];

  for (const [label, activeRole, _retiredRole, retire] of cases) {
    const dir = makeTempDir(t, 'vs-acp-r6-relabel-');
    const home = path.join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const startMeta = { role: activeRole, labels: { role: activeRole } };
    let liveMeta = startMeta;
    const replies = [];
    const warnings = [];
    const pendingReplies = new Map();

    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit('exit', 0, null);
      let buf = '';
      const sendPerm = (id, toolName = 'list') => new Promise((resolve) => {
        pendingReplies.set(id, resolve);
        child.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'session/request_permission',
          params: {
            sessionId: 'sess-r6',
            toolCall: agyMcpToolCall(toolName, { toolCallId: `call_${id}` }),
            options: [
              { optionId: 'aa', kind: 'allow_always' },
              { optionId: 'ao', kind: 'allow_once' },
              { optionId: 'ro', kind: 'reject_once' },
            ],
          },
        }) + '\n');
      });
      child.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
          const msg = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (msg.method === 'initialize') {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
          } else if (msg.method === 'session/new') {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-r6' } }) + '\n');
          } else if (msg.method === 'session/prompt') {
            (async () => {
              await sendPerm(100, 'list');
              liveMeta = retire(startMeta);
              await sendPerm(101, 'list');
              liveMeta = { role: activeRole, labels: { role: activeRole } };
              await sendPerm(102, 'list');
              child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n');
            })();
          } else if (!msg.method) {
            replies.push(msg);
            pendingReplies.get(msg.id)?.(msg);
            pendingReplies.delete(msg.id);
          }
        }
      });
      return child;
    };

    const adapter = createAcpAdapter({ spawnImpl, provider: 'antigravity-cli', mcp: true, resolved: { file: '/bin/fake', args: [] } });
    let done;
    const finished = new Promise((r) => { done = r; });
    const handle = adapter.start({
      id: 'rn-agy-r6-relabel',
      cwd: dir,
      meta: startMeta,
      currentMeta: () => liveMeta,
      systemPrompt: '',
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r6-relabel' },
      emit: (type, data) => {
        if (type === 'warning') warnings.push(data.message);
        if (type === 'turn_done') done();
      },
      onExit: () => {},
    });
    t.after(() => handle.kill());
    handle.send('go');
    await finished;

    const byId = new Map(replies.map((r) => [r.id, r.result]));
    assert.equal(replies.filter((r) => r.id === 100).length, 1, `${label}: frame 100 one reply`);
    assert.equal(byId.get(100)?.outcome?.optionId, 'ao', `${label}: initial active role allowed once`);
    assert.equal(replies.filter((r) => r.id === 101).length, 1, `${label}: frame 101 one reply`);
    assert.equal(byId.get(101)?.outcome?.optionId, 'ro', `${label}: retired mid-turn must refuse`);
    assert.match(byId.get(101)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/, `${label}: denyReason`);
    assert.equal(replies.filter((r) => r.id === 102).length, 1, `${label}: frame 102 one reply`);
    assert.equal(byId.get(102)?.outcome?.optionId, 'ao', `${label}: relabelled back must allow once`);
    assert.equal(warnings.length, 1, `${label}: exactly one warning for retired frame`);
  }
});

test('idea-4003 r6: missing currentMeta, returning undefined, or throwing refuses with one reply', async (t) => {
  const cases = [
    ['missing currentMeta', {}],
    ['currentMeta returns undefined', { currentMeta: () => undefined }],
    ['currentMeta throws', { currentMeta: () => { throw new Error('fold failed'); } }],
  ];
  for (const [label, extra] of cases) {
    const res = await runAcpPermissions(t, {
      provider: 'antigravity-cli',
      mcp: true,
      meta: { role: 'lead', profile: 'Lead - Gemini' },
      ...extra,
      env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r6-missing-meta' },
      requests: [{ toolCall: agyMcpToolCall('list') }],
    });
    assert.equal(res.responses.filter((r) => r.id === 100).length, 1, `${label}: exactly one reply`);
    assert.equal(res.byId.get(100)?.outcome?.optionId, 'ro', `${label}: must refuse`);
    assert.match(res.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/, `${label}: denyReason`);
    assert.equal(res.warnings.length, 1, `${label}: exactly one warning`);
    assert.doesNotMatch(res.warnings[0], /fold failed/, `${label}: must not leak throw message`);
  }
});

test('idea-4003 r6: captured list frame without kind is rejected by isVibesquadMcpToolCall; acp refuses Bash and matches base 7cbae2e21 for list/no-title; kind execute is allowed once', async (t) => {
  const makeNoKind = (title) => {
    const tc = agyMcpToolCall('list');
    delete tc.kind;
    if (title === undefined) delete tc.title;
    else tc.title = title;
    return tc;
  };
  for (const title of ['Bash', 'list', undefined]) {
    assert.equal(isVibesquadMcpToolCall(makeNoKind(title)), false, `helper rejects missing kind with title=${String(title)}`);
  }
  assert.equal(isVibesquadMcpToolCall(agyMcpToolCall('list')), true, 'helper accepts kind=execute');

  const meta = { role: 'lead', profile: 'Lead - Gemini' };
  const res = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta,
    currentMeta: () => meta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r6-nokind' },
    requests: [
      { toolCall: makeNoKind('Bash') },
      { toolCall: makeNoKind('list') },
      { toolCall: makeNoKind(undefined) },
      { toolCall: agyMcpToolCall('list') },
    ],
  });
  assert.equal(res.responses.filter((r) => r.id === 100).length, 1, 'title Bash: exactly one reply');
  assert.equal(res.byId.get(100)?.outcome?.optionId, 'ro', 'title Bash: missing kind must refuse');
  // Unchanged base 7cbae2e21 behaviour (not the coordinator exception): without kind, reviewToolKind returns undefined
  // for title='list' / no title, so neither execGuarded nor sourceToolRefusal applies and permissionOutcome selects allow_once.
  for (const [id, label] of [[101, 'title list'], [102, 'no title']]) {
    assert.equal(res.responses.filter((r) => r.id === id).length, 1, `${label}: exactly one reply`);
    assert.equal(res.byId.get(id)?.outcome?.optionId, 'ao', `${label}: matches base 7cbae2e21 default allow_once`);
  }
  assert.equal(res.responses.filter((r) => r.id === 103).length, 1, 'kind=execute: exactly one reply');
  assert.equal(res.byId.get(103)?.outcome?.optionId, 'ao', 'kind=execute: must allow_once');
});

test('idea-4003 r8: single-field frame table matches base 7cbae2e21 replies; captured frame allows once', async (t) => {
  // Recorded base 7cbae2e21 replies for each malformed frame (execute without readable command):
  // - with a unique reject_once option 'ro': selected 'ro' with emptyExecRefusal _meta['vibesquad/denyReason']
  // - with empty or non-array options: cancelled
  const baseDenyReason = 'vs dir-guard: refused: execute permission request has no readable command, so it cannot be checked safely ' +
    '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad).';
  const baseAllow = { outcome: { outcome: 'selected', optionId: 'ao' } };
  const baseReject = { outcome: { outcome: 'selected', optionId: 'ro' }, _meta: { 'vibesquad/denyReason': baseDenyReason } };
  const baseCancelled = { outcome: { outcome: 'cancelled' } };
  const validOpts = [
    { optionId: 'ao', name: 'Allow', kind: 'allow_once' },
    { optionId: 'ro', name: 'Deny', kind: 'reject_once' },
  ];
  const makeLine = (overrides = {}) => (id, sessionId) => {
    const msg = {
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: agyMcpToolCall('list', { toolCallId: overrides.toolCallId ?? `call_r8_${id}` }),
        options: Object.hasOwn(overrides, 'options') ? overrides.options : validOpts,
      },
    };
    if (Object.hasOwn(overrides, 'jsonrpc')) {
      if (overrides.jsonrpc === undefined) delete msg.jsonrpc;
      else msg.jsonrpc = overrides.jsonrpc;
    }
    if (Object.hasOwn(overrides, 'id')) msg.id = overrides.id;
    return JSON.stringify(msg);
  };
  const cases = [
    ['captured valid frame', {}, baseAllow],
    ['id object', { id: {} }, baseReject],
    ['id null-like', { id: null }, baseReject],
    ['id empty', { id: '' }, baseReject],
    ['jsonrpc 1.0', { jsonrpc: '1.0' }, baseReject],
    ['jsonrpc missing', { jsonrpc: undefined }, baseReject],
    ['unknown option kind beside valid ones', { options: [{ optionId: 'wk', kind: 'allow_sometimes' }, ...validOpts] }, baseReject],
    ['duplicate optionId', { options: [{ optionId: 'dup', kind: 'allow_always' }, { optionId: 'dup', kind: 'reject_always' }, ...validOpts] }, baseReject],
    ['boolean optionId', { options: [{ optionId: true, kind: 'allow_always' }, ...validOpts] }, baseReject],
    ['null option', { options: [null, ...validOpts] }, baseReject],
    ['two allow_once', { options: [{ optionId: 'ao2', kind: 'allow_once' }, ...validOpts] }, baseReject],
    ['no allow_once', { options: [{ optionId: 'aa', kind: 'allow_always' }, { optionId: 'ro', kind: 'reject_once' }] }, baseReject],
    ['empty options', { options: [] }, baseCancelled],
    ['non-array options', { options: { 0: validOpts[0] } }, baseCancelled],
    ['blank toolCallId', { toolCallId: '   ' }, baseReject],
  ];
  const leadMeta = { role: 'lead', profile: 'Lead - Gemini' };
  const res = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: leadMeta,
    currentMeta: () => leadMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r8-table' },
    requests: cases.map(([, overrides]) => ({ rawLine: makeLine(overrides) })),
  });
  assert.equal(res.responses.length, cases.length, 'must write exactly one reply per request');
  for (let i = 0; i < cases.length; i++) {
    const [label, , expected] = cases[i];
    assert.deepEqual(res.responses[i]?.result, expected, `${label}: reply must match recorded base 7cbae2e21 reply`);
  }
});

test('idea-4003 r9 M2: single-field frame table covers sessionUpdate, status, sessionId, title, option name, and method', async (t) => {
  const baseDenyReason = 'vs dir-guard: refused: execute permission request has no readable command, so it cannot be checked safely ' +
    '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad).';
  const baseSessionReason = 'vs dir-guard: refused: permission request sessionId is missing or does not match the active session ' +
    '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad).';
  const baseAllow = { outcome: { outcome: 'selected', optionId: 'ao' } };
  const baseReject = { outcome: { outcome: 'selected', optionId: 'ro' }, _meta: { 'vibesquad/denyReason': baseDenyReason } };
  const baseSessionMismatch = { outcome: { outcome: 'selected', optionId: 'ro' }, _meta: { 'vibesquad/denyReason': baseSessionReason } };
  const validOpts = [
    { optionId: 'ao', name: 'Allow', kind: 'allow_once' },
    { optionId: 'ro', name: 'Deny', kind: 'reject_once' },
  ];
  const makeMsg = (overrides = {}, id = '1', sessionId = 'S1') => {
    const tc = agyMcpToolCall('list', { toolCallId: `call_r9_${id}` });
    if (Object.hasOwn(overrides, 'sessionUpdate')) {
      if (overrides.sessionUpdate === undefined) delete tc.sessionUpdate;
      else tc.sessionUpdate = overrides.sessionUpdate;
    }
    if (Object.hasOwn(overrides, 'status')) {
      if (overrides.status === undefined) delete tc.status;
      else tc.status = overrides.status;
    }
    if (Object.hasOwn(overrides, 'title')) {
      if (overrides.title === undefined) delete tc.title;
      else tc.title = overrides.title;
    }
    const msg = {
      jsonrpc: '2.0',
      id,
      method: Object.hasOwn(overrides, 'method') ? overrides.method : 'session/request_permission',
      params: {
        sessionId: Object.hasOwn(overrides, 'sessionId') ? overrides.sessionId : sessionId,
        toolCall: tc,
        options: Object.hasOwn(overrides, 'options') ? overrides.options : validOpts,
      },
    };
    if (Object.hasOwn(overrides, 'sessionId') && overrides.sessionId === undefined) delete msg.params.sessionId;
    if (Object.hasOwn(overrides, 'method') && overrides.method === undefined) delete msg.method;
    return msg;
  };

  // Direct helper assertions (including sessionId and method, which acp.mjs also guards before the predicate).
  assert.equal(isAgyVibesquadPermission(makeMsg()), true, 'captured frame shape matches');
  for (const bad of [
    ['sessionUpdate number', { sessionUpdate: 42 }],
    ['sessionUpdate missing', { sessionUpdate: undefined }],
    ['sessionUpdate other string', { sessionUpdate: 'tool_call_update' }],
    ['status missing', { status: undefined }],
    ['status unknown', { status: 'mystery' }],
    ['status completed', { status: 'completed' }],
    ['sessionId empty', { sessionId: '' }],
    ['sessionId blank', { sessionId: '   ' }],
    ['sessionId number', { sessionId: 7 }],
    ['sessionId missing', { sessionId: undefined }],
    ['title number', { title: 99 }],
    ['title null', { title: null }],
    ['option name number', { options: [{ optionId: 'ao', name: 123, kind: 'allow_once' }, validOpts[1]] }],
    ['option name null', { options: [{ optionId: 'ao', name: null, kind: 'allow_once' }, validOpts[1]] }],
    ['method other', { method: 'session/update' }],
    ['method missing', { method: undefined }],
  ]) {
    assert.equal(isAgyVibesquadPermission(makeMsg(bad[1])), false, `helper must reject ${bad[0]}`);
  }
  assert.equal(isAgyVibesquadPermission(makeMsg({ title: undefined })), true, 'title omitted is allowed');
  assert.equal(isAgyVibesquadPermission(makeMsg({ options: [{ optionId: 'ao', kind: 'allow_once' }, { optionId: 'ro', kind: 'reject_once' }] })), true, 'option name omitted is allowed');

  // End-to-end ACP frame table matching recorded base 7cbae2e21 replies.
  const cases = [
    ['captured valid frame', {}, baseAllow],
    ['sessionUpdate number', { sessionUpdate: 42 }, baseReject],
    ['sessionUpdate missing', { sessionUpdate: undefined }, baseReject],
    ['sessionUpdate other string', { sessionUpdate: 'tool_call_update' }, baseReject],
    ['status missing', { status: undefined }, baseReject],
    ['status unknown', { status: 'mystery' }, baseReject],
    ['status completed', { status: 'completed' }, baseReject],
    ['sessionId empty', { sessionId: '' }, baseSessionMismatch],
    ['sessionId blank', { sessionId: '   ' }, baseSessionMismatch],
    ['sessionId number', { sessionId: 7 }, baseSessionMismatch],
    ['sessionId missing', { sessionId: undefined }, baseSessionMismatch],
    ['title number', { title: 99 }, baseReject],
    ['title null', { title: null }, baseReject],
    ['title missing', { title: undefined }, baseAllow],
    ['option name number', { options: [{ optionId: 'ao', name: 123, kind: 'allow_once' }, validOpts[1]] }, baseReject],
    ['option name null', { options: [{ optionId: 'ao', name: null, kind: 'allow_once' }, validOpts[1]] }, baseReject],
    ['option name missing', { options: [{ optionId: 'ao', kind: 'allow_once' }, { optionId: 'ro', kind: 'reject_once' }] }, baseAllow],
  ];
  const leadMeta = { role: 'lead', profile: 'Lead - Gemini' };
  const res = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: leadMeta,
    currentMeta: () => leadMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r9-table' },
    requests: cases.map(([, overrides]) => ({ rawLine: (id, sessionId) => JSON.stringify(makeMsg(overrides, id, sessionId)) })),
  });
  assert.equal(res.responses.length, cases.length, 'must write exactly one reply per request');
  for (let i = 0; i < cases.length; i++) {
    const [label, , expected] = cases[i];
    assert.deepEqual(res.responses[i]?.result, expected, `${label}: reply must match recorded base 7cbae2e21 reply`);
  }
});

test('idea-4003 r9 L1: reviewPolicy excludes VibeSquad MCP exception even for a lead with live lead currentMeta', async (t) => {
  const leadMeta = { role: 'lead', profile: 'Lead - Gemini' };
  const res = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: leadMeta,
    currentMeta: () => leadMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r9-review-policy', VS_GIT_READ_ONLY: '1' },
    requests: [{ toolCall: agyMcpToolCall('list') }],
  });
  assert.equal(res.responses.length, 1, 'exactly one reply');
  assert.equal(res.byId.get(100)?.outcome?.optionId, 'ro', 'reviewPolicy must refuse VibeSquad MCP exception');
  assert.match(res.byId.get(100)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/);
});

test('idea-4003 r10: only captured args and rawInput with plain Arguments; refuse tool_input, tool_name, missing/differing slots', async (t) => {
  const baseDenyReason = 'vs dir-guard: refused: execute permission request has no readable command, so it cannot be checked safely ' +
    '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad).';
  const baseAllow = { outcome: { outcome: 'selected', optionId: 'ao' } };
  const baseReject = { outcome: { outcome: 'selected', optionId: 'ro' }, _meta: { 'vibesquad/denyReason': baseDenyReason } };
  const validInput = () => ({ Arguments: {}, ServerName: 'vibesquad', ToolName: 'list' });
  const makeToolCall = (mutate, id = 'call_r10') => {
    const tc = agyMcpToolCall('list', { toolCallId: id });
    mutate(tc);
    return tc;
  };
  const cases = [
    ['captured valid frame', () => {}, baseAllow],
    ['only tool_input', (tc) => { delete tc.args; delete tc.rawInput; tc.tool_input = validInput(); }, baseReject],
    ['tool_input beside valid args and rawInput', (tc) => { tc.tool_input = validInput(); }, baseReject],
    ['tool_input null beside valid args and rawInput', (tc) => { tc.tool_input = null; }, baseReject],
    ['tool_name call_mcp_tool beside valid args and rawInput', (tc) => { tc.tool_name = 'call_mcp_tool'; }, baseReject],
    ['args missing', (tc) => { delete tc.args; }, baseReject],
    ['rawInput missing', (tc) => { delete tc.rawInput; }, baseReject],
    ['args and rawInput differ', (tc) => { tc.rawInput.ToolName = 'send'; }, baseReject],
    ['Arguments missing', (tc) => { delete tc.args.Arguments; delete tc.rawInput.Arguments; }, baseReject],
    ['Arguments array', (tc) => { tc.args.Arguments = []; tc.rawInput.Arguments = []; }, baseReject],
    ['Arguments null', (tc) => { tc.args.Arguments = null; tc.rawInput.Arguments = null; }, baseReject],
  ];

  // Direct helper checks (report every mismatch for failing-first visibility).
  const helperFails = [];
  for (const [label, mutate, expected] of cases) {
    const got = isVibesquadMcpToolCall(makeToolCall(mutate));
    const want = expected === baseAllow;
    if (got !== want) helperFails.push(`${label}: got=${got} want=${want}`);
  }
  assert.deepEqual(helperFails, [], `isVibesquadMcpToolCall mismatches: ${helperFails.join('; ')}`);

  // undefined values on absent optional fields are ignored; non-undefined values are refused.
  assert.equal(isVibesquadMcpToolCall(makeToolCall((tc) => { tc.tool_input = undefined; })), true, 'tool_input=undefined allowed');
  assert.equal(isVibesquadMcpToolCall(makeToolCall((tc) => { tc.tool_name = undefined; })), true, 'tool_name=undefined allowed');

  // End-to-end ACP permission replies match recorded base 7cbae2e21 replies.
  const leadMeta = { role: 'lead', profile: 'Lead - Gemini' };
  const res = await runAcpPermissions(t, {
    provider: 'antigravity-cli',
    mcp: true,
    meta: leadMeta,
    currentMeta: () => leadMeta,
    env: { TMPDIR: '/tmp', VS_AGENT_ID: 'rn-agy-r10-table' },
    requests: cases.map(([, mutate], i) => ({ toolCall: makeToolCall(mutate, `call_r10_${i}`) })),
  });
  assert.equal(res.responses.length, cases.length, 'must write exactly one reply per request');
  for (let i = 0; i < cases.length; i++) {
    const [label, , expected] = cases[i];
    assert.deepEqual(res.responses[i]?.result, expected, `${label}: reply must match base 7cbae2e21`);
  }
});
