// SPAWN_LEAKS_1213 #5: inline/deterministic worker turn digesting (zero digest agent boots) + Art Director duet skip,
// plus idea-524 (laneLeadHasFinal dedupe), idea-218 L1 (executing digest profile helpers), and M1 (waitForFinish turn floor).
import "./helpers/clean-env.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, appendFileSync, rmSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'vs-dr-')); tmpDirs.push(d); return d; };
const VS_HOME = tmp();
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = tmp();
const CWD = path.join(tmp(), 'VibeSquad');
mkdirSync(CWD, { recursive: true });
writeFileSync(
  path.join(VS_HOME, 'teams.json'),
  // idea-524: the hub lane 'vibesquad' hosts the Overlord (a watch owner outside the worker's lane); lanes resolve by label.
  JSON.stringify({ teams: [{ id: 'vibesquad', name: 'VibeSquad', lanes: [{ id: 'vibesquad', hub: true, paths: ['VibeSquad'] }, { id: 'bug-chaser', paths: ['VibeSquad'] }], paths: ['VibeSquad'] }] }),
);

const { createRunnerHookHost } = await import('../server/backend/runner-hooks.mjs');
const { addWatch } = await import('../server/watch-sets.mjs');
const { DIGEST_PROVIDER, formatInlineDigest, INLINE_DIGEST_MAX } = await import('../server/hooks/agent-duties.ts');

const LOG = path.join(VS_HOME, 'teams', 'vibesquad', 'log.jsonl');
const teamLog = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, what) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
};

/**
 * A fake runner backend for driving agent-duties hooks (inline digesting + watch pings + waitForFinish tests).
 */
function runnerChainProvenance(labels = {}) {
  const raw = typeof labels?.respawnOf === 'string' ? labels.respawnOf.trim() : '';
  return {
    createdRespawnOf: raw || null,
    respawnOfMalformed: false,
    respawnOfMutated: false,
    createdRespawnedAs: false,
    respawnedAsMutated: false,
    targetStampSeen: false,
  };
}

function fakeRunner(turns, workerId, { extraAgents = [], workerTitle = 'Bug1 · thing', workerProfile = undefined, workerRole = undefined, workerModel = undefined, workerLabels = {}, workerFinal = 'PASS: built thing', workerStatus = 'idle', omitWorkerProvenance = false } = {}) {
  const agents = new Map();
  const timelines = new Map();
  const archived = [];
  const sends = [];
  const created = [];
  let seq = 0;
  let host = null;
  let n = 0;
  const push = (id, item) => {
    const s = ++seq;
    timelines.get(id).push({ item, seqStart: s, seqEnd: s, timestamp: new Date().toISOString() });
  };
  const playTurn = async (id) => {
    const kind = turns[n++] ?? 'verdict';
    await sleep(40);
    agents.get(id).status = 'running';
    await sleep(30);
    let outcome = { kind: 'completed' };
    if (kind === 'claude-eof') {
      push(id, { type: 'error', message: 'API Error: unexpected EOF' });
      outcome = { kind: 'failed', error: { message: 'API Error: unexpected EOF' } };
    } else if (kind === 'acp-eof') {
      push(id, { type: 'assistant_message', text: 'Reading the worker report...' });
      push(id, { type: 'error', message: 'stream error: unexpected EOF' });
      outcome = { kind: 'failed', error: { message: 'stream error: unexpected EOF' } };
    } else {
      mkdirSync(path.dirname(LOG), { recursive: true });
      appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), agent: id, lane: 'bug-chaser', type: 'done', text: `PASS: real verdict for ${workerId}`, refs: [workerId] }) + '\n');
      push(id, { type: 'assistant_message', text: 'Logged.' });
    }
    agents.get(id).status = 'idle';
    await sleep(60);
    await host.emit('agent.turn_ended', { agent: { ...agents.get(id) }, turnId: String(seq), outcome });
  };
  const backend = {
    async getAgent(id) {
      const a = agents.get(id);
      if (!a) throw new Error(`no agent ${id}`);
      return { ...a, labels: { ...a.labels } };
    },
    async fetchAgentTimeline(id, opts = {}) {
      const all = timelines.get(id) ?? [];
      return { entries: Number(opts.limit) > 0 ? all.slice(-Number(opts.limit)) : all.slice() };
    },
    async listAgents() {
      return [...agents.values()].map((a) => ({ ...a }));
    },
    async createAgent({ config, prompt, labels }) {
      const id = `rn-dig-${agents.size}`;
      created.push({ id, config, prompt, labels });
      agents.set(id, { id, title: config.title, cwd: config.cwd, provider: config.provider, modeId: config.modeId, status: 'idle', labels: { ...labels }, chainProvenance: runnerChainProvenance(labels), archivedAt: null, createdAt: new Date().toISOString() });
      timelines.set(id, []);
      push(id, { type: 'user_message', text: prompt });
      void playTurn(id);
      return { ...agents.get(id) };
    },
    async sendAgentPrompt(id, text) {
      const a = agents.get(id);
      if (!a || a.archivedAt) throw new Error(`agent ${id} is not running`);
      sends.push({ id, text });
      push(id, { type: 'user_message', text });
      if (a.labels?.digestFor) void playTurn(id);
      return { queued: false };
    },
    async archiveAgent(id) {
      archived.push(id);
      const a = agents.get(id);
      if (a) a.archivedAt = new Date().toISOString();
    },
    async updateAgent() {},
    async cancelAgent() {},
    async deleteHeartbeat() {},
  };
  const fullWorkerLabels = { team: 'vibesquad', lane: 'bug-chaser', role: 'worker', job: 'j', ...workerLabels };
  agents.set(workerId, {
    id: workerId,
    wakeVersion: 1, wakeOrigins: [],
    title: workerTitle,
    cwd: CWD,
    provider: 'claude',
    ...(workerModel !== undefined ? { model: workerModel } : {}),
    ...(workerProfile !== undefined ? { profile: workerProfile } : {}),
    ...(workerRole !== undefined ? { role: workerRole } : {}),
    status: workerStatus,
    labels: fullWorkerLabels,
    ...(!omitWorkerProvenance ? { chainProvenance: runnerChainProvenance(fullWorkerLabels) } : {}),
    archivedAt: null,
  });
  timelines.set(workerId, []);
  push(workerId, { type: 'user_message', text: 'build thing' });
  if (workerFinal !== null) push(workerId, { type: 'assistant_message', text: workerFinal });
  for (const a of extraAgents) {
    agents.set(a.id, { wakeVersion: 1, wakeOrigins: [], ...a, labels: { ...a.labels } });
    timelines.set(a.id, []);
  }
  return {
    backend, agents, archived, sends, created,
    workerTurn: (text) => {
      push(workerId, { type: 'user_message', text: 'fix round' });
      push(workerId, { type: 'assistant_message', text });
    },
    pushItem: (item) => push(workerId, item),
    setHost: (h) => (host = h),
    digestIds: () => [...agents.values()].filter((a) => a.labels.digestFor === workerId).map((a) => a.id),
  };
}

// --- Pure unit tests for formatInlineDigest ---

test('formatInlineDigest: normal non-reviewer worker messages (M2 heuristic & markdown heading skip)', () => {
  const impl = { labels: { profile: 'Implement' } };
  assert.equal(formatInlineDigest('PASS: built thing', impl), 'PASS: built thing');
  assert.equal(formatInlineDigest('FAIL: 2 tests red', impl), 'FAIL: 2 tests red');
  assert.equal(formatInlineDigest('Summary:\nPASS: 12/12 green', impl), 'PASS: 12/12 green');
  assert.equal(formatInlineDigest('Updated config.ts, 0 errors, 14 tests passing.', impl), 'PASS: Updated config.ts, 0 errors, 14 tests passing.');
  // M2: success reports mentioning "error handling" or "Previously-failing" / "0 failures" must never get FAIL:
  assert.equal(
    formatInlineDigest('Fixed the error handling in foo.ts; all 12 tests pass.', impl),
    'PASS: Fixed the error handling in foo.ts; all 12 tests pass.',
  );
  assert.equal(
    formatInlineDigest('Previously-failing test now passes; 0 failures.', impl),
    'PASS: Previously-failing test now passes; 0 failures.',
  );
  // M2: skip pure markdown headings (## Summary, # Report) to pick the first substantive line
  assert.equal(
    formatInlineDigest('## Summary\nFixed the error handling in foo.ts; all 12 tests pass.', impl),
    'PASS: Fixed the error handling in foo.ts; all 12 tests pass.',
  );
  assert.equal(
    formatInlineDigest('# Report\n## Summary\nPreviously-failing test now passes; 0 failures.', impl),
    'PASS: Previously-failing test now passes; 0 failures.',
  );
  // M2: explicit FAIL / BLOCKED start or explicit non-zero failure counts (1 failed / 3 failing / fail 2) -> FAIL:
  assert.equal(formatInlineDigest('BLOCKED: missing staging credentials', impl), 'FAIL: BLOCKED: missing staging credentials');
  assert.equal(formatInlineDigest('## Summary\nBLOCKED: waiting on schema migration', impl), 'FAIL: BLOCKED: waiting on schema migration');
  assert.equal(formatInlineDigest('Failed to compile server/hooks/agent-duties.ts', impl), 'FAIL: Failed to compile server/hooks/agent-duties.ts');
  assert.equal(formatInlineDigest('TypeError: cannot read property x\n1 failed, 11 passed.', impl), 'FAIL: TypeError: cannot read property x');
  assert.equal(formatInlineDigest('Mocha suite finished: 3 failing', impl), 'FAIL: Mocha suite finished: 3 failing');
  assert.equal(formatInlineDigest('node --test output:\nℹ pass 10\nℹ fail 2', impl), 'FAIL: node --test output:');
  assert.equal(formatInlineDigest('node --test output:\nℹ pass 12\nℹ fail 0', impl), 'PASS: node --test output:');
  assert.equal(formatInlineDigest('', impl), null);
  assert.equal(formatInlineDigest('   \n  ', impl), null);
  assert.equal(formatInlineDigest('still running tests...', impl), null);
  assert.equal(formatInlineDigest('working on it', impl), null);
  const longLine = 'PASS: ' + 'a'.repeat(300);
  const capped = formatInlineDigest(longLine, impl);
  assert.ok(capped && capped.length <= INLINE_DIGEST_MAX, `capped to <= ${INLINE_DIGEST_MAX} chars (got ${capped?.length})`);
});

test('idea-2812: explicit verdicts outrank failure counts from before the fix', () => {
  const impl = { profile: 'Implement' };
  const evidence = 'Now run the requested tests\nbefore the fix: fail 2\nAfter: all green.\n';
  const pass = 'PASS 0/0/0/0 c03a33d3';
  const fail = 'FAIL 0/1/0 c03a33d3';
  assert.equal(formatInlineDigest(evidence + pass, impl), pass);
  assert.equal(formatInlineDigest(evidence + pass, { profile: 'Review' }),
    pass + ' reviewer=Review — Now run the requested tests');
  assert.equal(formatInlineDigest(evidence + 'VERDICT: ' + pass, impl), 'VERDICT: ' + pass);
  assert.equal(formatInlineDigest(evidence + 'PASS: fixed both tests', impl), 'PASS: fixed both tests');
  assert.equal(formatInlineDigest(pass + '\n' + fail, impl), fail);
  assert.match(formatInlineDigest(pass + '\nPASS 0/0/0 deadbeef', impl), /^NO-VERDICT:/);
  assert.match(formatInlineDigest('BLOCKED: pending checks\n' + pass, impl), /^FAIL: BLOCKED/);
  assert.match(formatInlineDigest('NO-VERDICT: pending checks\n' + pass, impl), /^NO-VERDICT:/);
});

test('formatInlineDigest: reviewer verdicts preserved byte-for-byte with R2 reviewer= stamp, NO-VERDICT when missing', () => {
  const rev = { title: 'Review - Gemini', labels: { profile: 'Review - Gemini' } };
  assert.equal(formatInlineDigest('PASS 0/0/1 abc1234', rev), 'PASS 0/0/1 abc1234 reviewer=Review - Gemini');
  assert.equal(
    formatInlineDigest('Summary first\nPASS 0/0/1 abc1234\nLooks good', rev),
    'PASS 0/0/1 abc1234 reviewer=Review - Gemini — Summary first',
  );
  assert.equal(
    formatInlineDigest('FAIL 1/0/0 docs:docs/lanes/perfection/EXP3.md', rev),
    'FAIL 1/0/0 docs:docs/lanes/perfection/EXP3.md reviewer=Review - Gemini',
  );
  assert.equal(
    formatInlineDigest('FAIL 1/0/0 docs:docs/lanes/perfection/EXP3.md\nMissing cost table', rev),
    'FAIL 1/0/0 docs:docs/lanes/perfection/EXP3.md reviewer=Review - Gemini — Missing cost table',
  );
  // M1: R2 role-name reviewer stamp includes actual model (`reviewer=<profile> · <model>`), with live worker.model winning over vs.model
  const r2Rev = { title: 'Review', model: 'gemini-4-pro', labels: { profile: 'Review', 'vs.model': 'gemini-4-pro' } };
  assert.equal(
    formatInlineDigest('PASS 0/0/1 abc1234\nClean.', r2Rev),
    'PASS 0/0/1 abc1234 reviewer=Review · gemini-4-pro — Clean.',
  );
  const switchedRev = { title: 'Review', model: 'claude-opus-5-5', labels: { profile: 'Review', 'vs.model': 'gemini-4-pro' } };
  assert.equal(
    formatInlineDigest('PASS 0/0/0 abc1234', switchedRev),
    'PASS 0/0/0 abc1234 reviewer=Review · claude-opus-5-5',
  );
  const labelModelRev = { profile: 'Review', labels: { 'vs.model': 'gemini-4-pro' } };
  assert.equal(
    formatInlineDigest('PASS 0/0/0 abc1234', labelModelRev),
    'PASS 0/0/0 abc1234 reviewer=Review · gemini-4-pro',
  );
  // Title-only reviewer with no profile gets no reviewer= stamp; 200-char cap respected cleanly with stamp + long extra line
  assert.equal(formatInlineDigest('PASS 0/0/1 abc1234', { title: 'Review' }), 'PASS 0/0/1 abc1234');
  const longRev = formatInlineDigest('PASS 0/0/1 abc1234\n' + 'x'.repeat(250), r2Rev);
  assert.ok(longRev && longRev.length <= INLINE_DIGEST_MAX, `reviewer line capped to <= ${INLINE_DIGEST_MAX} (got ${longRev?.length})`);
  assert.match(longRev, /^PASS 0\/0\/1 abc1234 reviewer=Review · gemini-4-pro — x+…$/);
  const noV = formatInlineDigest('PASS looks fine to me', rev);
  assert.equal(noV, 'NO-VERDICT: PASS looks fine to me');
  assert.ok(!noV.startsWith('PASS'), 'reviewer without verdict line never logs PASS');
});

// --- Integration tests via createRunnerHookHost (zero agents.create calls) ---

for (const [scenario, cappedProviders] of [
  ['uncapped', []],
  ['cheap provider capped', [DIGEST_PROVIDER.split('/')[0]]],
]) {
  test(`(a) worker completion with ${scenario} quota logs an inline digest without creating an agent`, async () => {
    const workerId = `rn-w-inline-${scenario.replaceAll(' ', '-')}`;
    const f = fakeRunner([], workerId, { workerFinal: 'PASS: built thing' });
    const host = await createRunnerHookHost(f.backend, { deps: { cappedProviders, usageProviders: [] } });
    try {
      await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't1', outcome: { kind: 'completed' } });
      const entries = teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId));
      assert.equal(f.created.length, 0, 'zero digest agents created');
      assert.deepEqual(entries.map((e) => e.text), ['PASS: built thing']);
      assert.equal(entries[0].verdict, undefined, 'non-reviewer has no attested verdict');
    } finally {
      host.dispose();
    }
  });
}

test('(b) reviewer with PASS 0/0/1 abc1234 -> exact verdict line + R2 reviewer= stamp + attested verdict, 0 agents.create calls', async () => {
  const workerId = 'rn-w-rev-pass';
  const f = fakeRunner([], workerId, {
    workerTitle: 'Review',
    workerModel: 'gemini-4-pro',
    workerLabels: { profile: 'Review', 'vs.model': 'gemini-4-pro', branch: 'unit-2770', 'vs.writer-family': 'claude' },
    workerFinal: 'PASS 0/0/1 abc1234\nMinor nit on docs.',
  });
  const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  f.setHost(host);
  try {
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't1', outcome: { kind: 'completed' } });
    const entries = teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId));
    assert.equal(f.created.length, 0, 'zero digest agents created');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].text, 'PASS 0/0/1 abc1234 reviewer=Review · gemini-4-pro — Minor nit on docs.');
    assert.deepEqual(entries[0].verdict, { reviewer: workerId, profile: 'Review', line: 'PASS 0/0/1 abc1234', branch: 'unit-2770', writer_family: 'claude', chain_scope: 'ordinary', findings: [] });
  } finally {
    host.dispose();
  }
});

test('idea-2804: a long review ending with both verdict formats logs one attested done entry', async () => {
  const workerId = 'rn-w-rev-tail';
  const line = 'PASS 0/2/2 cb9332d4';
  const f = fakeRunner([], workerId, {
    workerTitle: 'Review',
    workerModel: 'claude-opus-5-5',
    workerLabels: { profile: 'Review' },
    workerFinal: `Two follow-ups.\n\nM1 [ui] clipped.\nM2: untagged.\n\n${'Details. '.repeat(500)}\n\nVERDICT: PASS 0/0/2/2 cb9332d4\n${line}`,
  });
  const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  f.setHost(host);
  try {
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't1', outcome: { kind: 'completed' } });
    const entries = teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].text, `${line} reviewer=Review · claude-opus-5-5 — Two follow-ups.\nM1 [ui] clipped.\nM2: untagged.`);
    assert.deepEqual(entries[0].verdict, { reviewer: workerId, profile: 'Review', line, branch: null, writer_family: null, chain_scope: 'ordinary', findings: [{ severity: 'M', category: 'ui' }, { severity: 'M', category: 'other' }] });
  } finally {
    host.dispose();
  }
});

test('idea-2812: inline review keeps the bare compatibility verdict after mid-turn prose', () => {
  const reviewer = { profile: 'Review' };
  const report = 'Now run the requested tests\nPASS 0/0/0/0 c03a33d3\n';
  assert.equal(formatInlineDigest(report + 'PASS 0/0/0 c03a33d3', reviewer),
    'PASS 0/0/0 c03a33d3 reviewer=Review — Now run the requested tests');
  assert.match(formatInlineDigest(report + 'PASS 0/0/1 c03a33d3', reviewer), /^NO-VERDICT:/);
  assert.match(formatInlineDigest(report + 'FAIL 0/1/0 c03a33d3', reviewer), /^FAIL 0\/1\/0 c03a33d3/);
});

test('idea-2804: inline attestation does not lose an earlier FAIL across a long tool tail and a later PASS', async () => {
  const workerId = 'rn-w-rev-split';
  const line = 'FAIL 1/0/0 e5548595';
  const f = fakeRunner([], workerId, { workerLabels: { profile: 'Review' }, workerFinal: line });
  const fetch = f.backend.fetchAgentTimeline;
  f.backend.fetchAgentTimeline = async (id, opts) => {
    if (id !== workerId) return fetch(id, opts);
    const { entries } = await fetch(id);
    entries.push(...Array(400).fill({ item: { type: 'tool_call' } }),
      { item: { type: 'assistant_message', text: 'PASS 0/0/0 e5548595' } });
    return { entries: opts?.limit ? entries.slice(-opts.limit) : entries };
  };
  const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  f.setHost(host);
  try {
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't1', outcome: { kind: 'completed' } });
    const entries = teamLog().filter((e) => e.type === 'done' && e.agent === workerId);
    assert.equal(entries.length, 1);
    assert.ok(entries[0].text.startsWith(line));
    assert.equal(entries[0].verdict.line, line);
  } finally {
    host.dispose();
  }
});

test('(b2) L1: formatInlineDigest and attestedVerdict share the full worker descriptor (top-level profile/role never disagree)', async () => {
  // Top-level profile='Implement' overrides reviewer-shaped title for BOTH formatInlineDigest and attestedVerdict
  const implId = 'rn-w-l1-impl';
  const fImpl = fakeRunner([], implId, {
    workerTitle: 'Review - Gemini',
    workerProfile: 'Implement',
    workerFinal: 'Fixed the error handling in foo.ts; all 12 tests pass.',
  });
  const host1 = await createRunnerHookHost(fImpl.backend, { startWatcher: false, pollMs: 20 });
  fImpl.setHost(host1);
  try {
    await host1.emit('agent.turn_ended', { agent: await fImpl.backend.getAgent(implId), turnId: 't1', outcome: { kind: 'completed' } });
    const entries = teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(implId));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].text, 'PASS: Fixed the error handling in foo.ts; all 12 tests pass.');
    assert.equal(entries[0].verdict, undefined);
  } finally {
    host1.dispose();
  }

  // Top-level profile='Review' with non-reviewer title is detected as a reviewer by BOTH formatInlineDigest and attestedVerdict
  const revId = 'rn-w-l1-rev';
  const fRev = fakeRunner([], revId, {
    workerTitle: 'check unit',
    workerProfile: 'Review',
    workerModel: 'claude-opus-5-5',
    workerFinal: 'PASS 0/0/0 abc1234\nAll clean.',
  });
  const host2 = await createRunnerHookHost(fRev.backend, { startWatcher: false, pollMs: 20 });
  fRev.setHost(host2);
  try {
    await host2.emit('agent.turn_ended', { agent: await fRev.backend.getAgent(revId), turnId: 't1', outcome: { kind: 'completed' } });
    const entries = teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(revId));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].text, 'PASS 0/0/0 abc1234 reviewer=Review · claude-opus-5-5 — All clean.');
    assert.deepEqual(entries[0].verdict, { reviewer: revId, profile: 'Review', line: 'PASS 0/0/0 abc1234', branch: null, writer_family: null, chain_scope: 'ordinary', findings: [] });
  } finally {
    host2.dispose();
  }
});

test('(c) reviewer with FAIL 1/0/0 docs:docs/lanes/perfection/EXP3.md -> exact verdict line preserved, 0 agents.create calls', async () => {
  const workerId = 'rn-w-rev-docs';
  const f = fakeRunner([], workerId, {
    workerTitle: 'Review - Gemini',
    workerLabels: { profile: 'Review - Gemini' },
    workerFinal: 'FAIL 1/0/0 docs:docs/lanes/perfection/EXP3.md\nMissing baseline metric.',
  });
  const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  f.setHost(host);
  try {
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't1', outcome: { kind: 'completed' } });
    const entries = teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId));
    assert.equal(f.created.length, 0, 'zero digest agents created');
    assert.equal(entries.length, 1);
    assert.ok(entries[0].text.startsWith('FAIL 1/0/0 docs:docs/lanes/perfection/EXP3.md'), `got: ${entries[0].text}`);
    assert.deepEqual(entries[0].verdict, { reviewer: workerId, profile: 'Review - Gemini', line: 'FAIL 1/0/0 docs:docs/lanes/perfection/EXP3.md', branch: null, writer_family: null, chain_scope: 'ordinary', findings: [{ severity: 'H', category: 'other' }] });
  } finally {
    host.dispose();
  }
});

test('(d) reviewer with no verdict line -> NO-VERDICT: ..., never PASS, 0 agents.create calls', async () => {
  const workerId = 'rn-w-rev-noverdict';
  const f = fakeRunner([], workerId, {
    workerTitle: 'Review - Gemini',
    workerLabels: { profile: 'Review - Gemini' },
    workerFinal: 'PASS everything looks great',
  });
  const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  f.setHost(host);
  try {
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't1', outcome: { kind: 'completed' } });
    const entries = teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId));
    assert.equal(f.created.length, 0, 'zero digest agents created');
    assert.equal(entries.length, 1);
    assert.match(entries[0].text, /^NO-VERDICT: /);
    assert.ok(!entries[0].text.startsWith('PASS'));
    assert.equal(entries[0].verdict, undefined, 'no attested verdict when verdict line is missing');
  } finally {
    host.dispose();
  }
});

for (const [source, options] of [
  ['profile-label', { workerLabels: { profile: 'Art Director', job: 'sprite-sheet' } }],
  ['role-label', { workerLabels: { role: 'art-director' } }],
  ['profile', { workerProfile: 'Art Director' }],
  ['role', { workerRole: 'art-director' }],
]) {
  test(`(e) skips a worker identified as Art Director by its ${source}`, async () => {
    const dirId = `rn-w-art-dir-${source}`;
    const fDir = fakeRunner([], dirId, options);
    const host = await createRunnerHookHost(fDir.backend);
    try {
      await host.emit('agent.turn_ended', { agent: await fDir.backend.getAgent(dirId), turnId: 't1', outcome: { kind: 'completed' } });
      assert.equal(fDir.created.length, 0, 'zero digest agents created for Art Director');
      assert.equal(teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(dirId)).length, 0, 'zero [done] entries for Art Director');
    } finally {
      host.dispose();
    }
  });
}

test('idea-3643: a non-reviewer done digest fails closed on a blank final message instead of quoting earlier mid-turn text', async () => {
  const workerId = 'rn-w-blank-final';
  const f = fakeRunner([], workerId, { workerFinal: 'PASS: mid-turn claim that is not the final' });
  f.pushItem({ type: 'assistant_message', text: ' \n\t ' });
  const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  f.setHost(host);
  try {
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't1', outcome: { kind: 'completed' } });
    assert.deepEqual(teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId)), []);
  } finally {
    host.dispose();
  }
  // Null path: a non-blank final still digests.
  const g = fakeRunner([], 'rn-w-final-ok', { workerFinal: 'PASS: earlier' });
  g.pushItem({ type: 'assistant_message', text: 'PASS: the real final' });
  const host2 = await createRunnerHookHost(g.backend, { startWatcher: false, pollMs: 20 });
  g.setHost(host2);
  try {
    await host2.emit('agent.turn_ended', { agent: await g.backend.getAgent('rn-w-final-ok'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.deepEqual(teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes('rn-w-final-ok')).map((e) => e.text), ['PASS: the real final']);
  } finally {
    host2.dispose();
  }
});

test('(e) Art Painter still digests', async () => {
  const paintId = 'rn-w-art-painter';
  const fPaint = fakeRunner([], paintId, {
    workerTitle: 'Art Painter · sprites',
    workerLabels: { profile: 'Art Painter', job: 'sprite-sheet' },
    workerFinal: 'PASS: final sprite sheet exported',
  });
  const host2 = await createRunnerHookHost(fPaint.backend, { startWatcher: false, pollMs: 20 });
  fPaint.setHost(host2);
  try {
    await host2.emit('agent.turn_ended', { agent: await fPaint.backend.getAgent(paintId), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(fPaint.created.length, 0, 'zero digest agents created for Art Painter');
    const entries = teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(paintId));
    assert.deepEqual(entries.map((e) => e.text), ['PASS: final sprite sheet exported']);
  } finally {
    host2.dispose();
  }
});

test('(f) replay (persisted turnId), busy worker, and moved turnEpoch are skipped properly', async () => {
  const workerId = 'rn-w-guards';
  const f = fakeRunner([], workerId, { workerFinal: 'PASS: guard check' });
  const host1 = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  f.setHost(host1);
  try {
    // Busy worker: skipped
    f.agents.get(workerId).status = 'running';
    await host1.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't-busy', outcome: { kind: 'completed' } });
    assert.equal(teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId)).length, 0, 'busy worker skipped');

    // Now idle: logs once and persists turnId 't-persist'
    f.agents.get(workerId).status = 'idle';
    await host1.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't-persist', outcome: { kind: 'completed' } });
    assert.equal(teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId)).length, 1, 'idle worker logged once');

    // Duplicate same turnId in same host: skipped
    await host1.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't-persist', outcome: { kind: 'completed' } });
    assert.equal(teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId)).length, 1, 'duplicate turnId skipped');
  } finally {
    host1.dispose();
  }

  // Fresh host (simulating server restart): replayed turnId 't-persist' is skipped via digested-turns.json
  const host2 = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  f.setHost(host2);
  try {
    await host2.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't-persist', outcome: { kind: 'completed' } });
    assert.equal(teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId)).length, 1, 'replayed turnId after restart skipped');
    assert.equal(f.created.length, 0, 'zero digest agents created');
  } finally {
    host2.dispose();
  }
});

// idea-524: the lane lead (lead-1) and the Squad Overlord (ovl, hub lane), both live, for the watch-ping cases below.
const LEAD = { id: 'lead-1', title: 'Bug lead', cwd: CWD, provider: 'claude', status: 'idle', labels: { team: 'vibesquad', lane: 'bug-chaser', role: 'lead' }, archivedAt: null };
const OVERLORD = { id: 'ovl', title: 'Overlord', cwd: CWD, provider: 'claude', status: 'idle', labels: { team: 'vibesquad', lane: 'vibesquad', role: 'lead' }, archivedAt: null };

/**
 * idea-524: `owner`'s watch on the worker fires on its final through the REAL watch engine and wake path (the ping is sent to
 * the owner, which marks the final forwarded on delivery); then (optionally after a later turn with a different final) the
 * worker's turn_ended runs inline digesting. Returns { entries, created }.
 */
async function watchPingThenInlineDigest(workerId, owner, { laterFinal = '' } = {}) {
  const f = fakeRunner([], workerId, { extraAgents: [LEAD, OVERLORD] });
  const clock = { t: Date.now() };
  const { id: setId } = addWatch({ owner, team: 'vibesquad', lane: 'bug-chaser', items: [{ kind: 'agent', ref: workerId }] }, { home: VS_HOME, now: clock.t });
  const host = await createRunnerHookHost(f.backend, {
    startWatcher: false,
    deps: { retryBaseMs: 1200, debounceMs: 20, leadWakeCooldownMs: 40, watchSets: { home: VS_HOME, retryMs: 0, now: () => clock.t } },
    pollMs: 20,
  });
  f.setHost(host);
  try {
    const watch = host.dispose.watchSets;
    const ev = (status) => ({ kind: 'status', agentId: workerId, agent: { wakeVersion: 1, wakeOrigins: [], id: workerId, status, labels: { role: 'worker' } } });
    watch.onRunnerEvent({ kind: 'turn_started', agentId: workerId, agent: ev("running").agent });
    watch.onRunnerEvent(ev('running'));
    clock.t += 60_000;
    watch.onRunnerEvent(ev('idle'));
    watch.onRunnerEvent({ kind: 'turn_ended', agentId: workerId });
    clock.t += 20 * 60_000;
    await watch.tick();
    const ping = await until(() => f.sends.find((s) => s.id === owner && s.text.includes(`Watch ${setId}`)), 5000, 'watch ping delivered');
    assert.match(ping.text, /PASS: built thing/, 'the ping carried the worker final');
    if (laterFinal) f.workerTurn(laterFinal);
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: laterFinal ? 't2' : 't1', outcome: { kind: 'completed' } });
    await sleep(100);
    return {
      entries: teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId)),
      created: f.created,
    };
  } finally {
    host.dispose();
  }
}

test('idea-524: the lane lead\'s own watch ping already delivered the final -> inline digest logs no duplicate [done]', async () => {
  const { entries, created } = await watchPingThenInlineDigest('rn-w-dup', 'lead-1');
  assert.equal(created.length, 0, 'zero digest agents created');
  assert.equal(entries.length, 0, 'no duplicate [done] for a verdict the lead already received: ' + JSON.stringify(entries));
});

test('idea-524 H1: an Overlord\'s watch ping does not suppress the lane lead\'s inline [done] (recipient-scoped)', async () => {
  const { entries, created } = await watchPingThenInlineDigest('rn-w-ovl', 'ovl');
  assert.equal(created.length, 0, 'zero digest agents created');
  assert.equal(entries.length, 1, JSON.stringify(entries));
  assert.equal(entries[0].text, 'PASS: built thing');
});

test('idea-524: a later turn with a different final is not suppressed by the earlier forwarded final', async () => {
  const { entries, created } = await watchPingThenInlineDigest('rn-w-later', 'lead-1', { laterFinal: 'FAIL: second round broke' });
  assert.equal(created.length, 0, 'zero digest agents created');
  assert.equal(entries.length, 1, JSON.stringify(entries));
  assert.equal(entries[0].text, 'FAIL: second round broke');
});

test('idea-218 L1: a plan/read-only pick is swapped for an executing worker profile on its provider, or skipped when it has none', async () => {
  const { digestCanExecute, executingDigestProfileOn } = await import('../server/hooks/agent-duties.ts');
  assert.equal(digestCanExecute({ modeId: 'plan' }), false);
  assert.equal(digestCanExecute({ modeId: 'read-only' }), false);
  assert.equal(digestCanExecute({ modeId: 'build' }), true);
  assert.equal(digestCanExecute({ modeId: 'auto' }), true);
  assert.equal(executingDigestProfileOn('opencode', 'deepseek/deepseek-flash', []).name, 'Mechanical - DSF', 'same model preferred over Work Order - DSP');
  const planOnly = [{ name: 'Audit - CX', role: 'worker', provider: 'codex', model: 'gpt-x', modeId: 'read-only' }];
  assert.equal(executingDigestProfileOn('codex', 'gpt-x', planOnly), null, 'a provider with only read-only profiles has no digest substitute');
});

test('M1: a second waitForFinish after a resend does not return on the previous turn (floor past the reported turn)', async () => {
  const f = fakeRunner(['claude-eof', 'verdict'], 'rn-w-floor');
  const { runnerPaseoFacade } = await import('../server/backend/runner-hooks.mjs');
  f.setHost({ emit: async () => {} }); // no hooks: this drives the handle alone
  const facade = runnerPaseoFacade(f.backend, { splitProviderModel: (p, m) => ({ provider: p, model: m }) }, { pollMs: 20 });
  const h = await facade.agents.create({ config: { provider: 'claude' }, title: 't', prompt: 'p', labels: { digestFor: 'rn-w-floor' } });
  const first = await h.waitForFinish(5000);
  assert.equal(first.status, 'error');
  assert.match(first.error, /EOF/);
  await f.backend.sendAgentPrompt(h.id, 'retry');
  const second = await h.waitForFinish(5000);
  assert.equal(second.status, 'idle', 'turn 2 (the verdict turn), not turn 1 again');
  const tail = (await f.backend.fetchAgentTimeline(h.id)).entries.at(-1);
  assert.equal(tail.item.text, 'Logged.', 'returned only after turn 2 produced its reply');
  assert.deepEqual(f.archived, [], 'no autoArchive requested: the handle never archives');
});

// idea-3140 Q1: a worker turn that fails for good is relayed to its live lane lead (team-log `blocker` line + one wake) and stamped vs.err-relayed.
test('idea-3140 Q1: a failed worker turn (no retry) wakes the live lane lead and stamps vs.err-relayed; no lead = no relay, no stamp', async () => {
  const run = async (withLead) => {
    const workerId = withLead ? 'rn-w-fail-lead' : 'rn-w-fail-nolead';
    const lead = { id: `rn-lead-${withLead}`, title: 'Lead', cwd: CWD, provider: 'claude', status: 'idle', archivedAt: null, labels: { team: 'vibesquad', lane: 'bug-chaser', role: 'lead' } };
    const f = fakeRunner([], workerId, { workerFinal: null, extraAgents: withLead ? [lead] : [] });
    const stamped = [];
    f.backend.updateAgent = async (id, patch) => { stamped.push([id, patch?.labels ?? {}]); };
    const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
    f.setHost(host);
    try {
      await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't1', outcome: { kind: 'failed', error: { message: 'tool exploded: boom' } } });
      if (withLead) await until(() => f.sends.find((x) => x.id === lead.id && /worker turn failed/.test(x.text)), 3000, 'lead wake for the failed worker');
      else await sleep(400);
      return { sends: f.sends, stamped };
    } finally {
      host.dispose();
    }
  };
  const a = await run(true);
  assert.ok(a.sends.some((x) => /worker turn failed/.test(x.text) && /boom/.test(x.text)));
  assert.ok(a.stamped.some(([id, l]) => id === 'rn-w-fail-lead' && l['vs.err-relayed']), 'worker stamped');
  const b = await run(false);
  assert.equal(b.sends.some((x) => /worker turn failed/.test(x.text)), false);
  assert.equal(b.stamped.some(([, l]) => l['vs.err-relayed']), false, 'no stamp without a lead');
});

// idea-3140 Q1 (Desk203 H1/L3/L2): the team log is the durable delivery; the stamp follows a successful append.
const failRun = async (id, { message, labels = {}, role, breakLog = false, withLead = true, turnId = 't1', error = {} } = {}) => {
  const lead = { id: `rn-lead-${id}`, title: 'Lead', cwd: CWD, provider: 'claude', status: 'idle', archivedAt: null, labels: { team: 'vibesquad', lane: 'bug-chaser', role: 'lead' } };
  const f = fakeRunner([], id, { workerFinal: null, extraAgents: withLead ? [lead] : [], workerLabels: labels, ...(role ? { workerRole: role } : {}) });
  const stamped = [];
  f.backend.updateAgent = async (aid, patch) => { stamped.push([aid, patch?.labels ?? {}]); };
  const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  f.setHost(host);
  const aside = `${LOG}.aside`;
  if (breakLog) { if (existsSync(LOG)) renameSync(LOG, aside); mkdirSync(LOG, { recursive: true }); }
  try {
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(id), turnId, outcome: { kind: 'failed', error: { message, ...error } } });
    await sleep(500);
    return { sends: f.sends, stamped, lead };
  } finally {
    host.dispose();
    if (breakLog) { rmSync(LOG, { recursive: true, force: true }); if (existsSync(aside)) renameSync(aside, LOG); }
  }
};
const failEntries = (id) => teamLog().filter((e) => e.type === 'blocker' && (e.refs ?? []).includes(id) && /worker turn failed/.test(e.text));

test('idea-3140 Q1: relay writes a team-log entry (recoverable via vs log --since-me) before the stamp', async () => {
  const r = await failRun('rn-w-log-ok', { message: 'tool exploded: kaboom' });
  const e = failEntries('rn-w-log-ok');
  assert.equal(e.length, 1);
  assert.match(e[0].text, /kaboom/);
  assert.ok(r.stamped.some(([id, l]) => id === 'rn-w-log-ok' && l['vs.err-relayed']));
});

test('idea-3140 Q1: log append failure = no stamp (owner row stays)', async () => {
  const r = await failRun('rn-w-log-bad', { message: 'tool exploded: nope', breakLog: true });
  assert.equal(r.stamped.some(([, l]) => l['vs.err-relayed']), false);
  assert.equal(r.sends.some((x) => /worker turn failed/.test(x.text)), false, 'no wake without a durable entry');
});

// rn-34151678335c H1 / rn-611ac7156849 H1/M1/M2: a stamp belongs to one failed turn: its value is that turn's id (the owner side hides
// the error only while the agent's errorTurnId equals it). No clear write is needed, so none can fail open; no turn id = no stamp.
test('idea-3140 Q1: the relay stamps the failed turn id; a prior stamp is re-stamped with the new turn, never kept as-is', async () => {
  const stale = { 'vs.err-relayed': 't0' };
  const ok = await failRun('rn-w-restamp-ok', { message: 'tool exploded: third', labels: stale });
  const seq = ok.stamped.filter(([aid, l]) => aid === 'rn-w-restamp-ok' && 'vs.err-relayed' in l).map(([, l]) => l['vs.err-relayed']);
  assert.deepEqual(seq, ['t1'], 'one write: this failed turn');
  for (const [id, opts] of [['rn-w-restamp-bad', { breakLog: true }], ['rn-w-restamp-nolead', { withLead: false }]]) {
    const r = await failRun(id, { message: 'tool exploded: again', labels: stale, ...opts });
    assert.equal(r.stamped.some(([aid, l]) => aid === id && l['vs.err-relayed'] === 't1'), false, `${id}: unrelayed turn never stamped`);
  }
});

test('idea-3140 Q1: a failed turn with no turn id is not stamped (owner row stays)', async () => {
  const r = await failRun('rn-w-noturn', { message: 'tool exploded: anon', turnId: null });
  assert.equal(r.stamped.some(([, l]) => l['vs.err-relayed']), false);
  assert.equal(failEntries('rn-w-noturn').length, 0);
});

test('idea-3140 Q1 (rn-611ac7156849 H1): a quota failure relays nothing and writes no stamp (its new turn id leaves an old stamp inert)', async () => {
  const quotaExhausted = { provider: 'claude', pool: 'claude', family: 'claude', resetAt: null, taskBoundaryFallbackEligible: true };
  const r = await failRun('rn-w-quota', { message: 'usage limit reached', labels: { 'vs.err-relayed': 't0' }, error: { quotaExhausted } });
  assert.equal(failEntries('rn-w-quota').length, 0);
  assert.equal(r.stamped.some(([, l]) => 'vs.err-relayed' in l), false);
});

test('idea-3140 Q1: A4 transient retry does not relay or stamp', async () => {
  const r = await failRun('rn-w-retry', { message: 'read tcp: ECONNRESET' });
  assert.equal(failEntries('rn-w-retry').length, 0);
  assert.equal(r.stamped.some(([, l]) => l['vs.err-relayed']), false);
});

test('idea-3140 Q1: a failed lead turn takes no worker relay path', async () => {
  const r = await failRun('rn-lead-fail', { message: 'tool exploded: lead', labels: { role: 'lead' } });
  assert.equal(failEntries('rn-lead-fail').length, 0);
  assert.equal(r.stamped.some(([, l]) => l['vs.err-relayed']), false);
});

// idea-3394 (rn-5765264dcfec H1/M1/L1): production runs the log watcher. The relay line must not be a `done` (noteWorkerDone ->
// closeFinishedWorker archived the failed idle worker 3s later), and the lead gets ONE ping, also with its `vs watch` armed.
const watcherFailRun = async (id, { watchOwner = '' } = {}) => {
  const lead = { id: `rn-lead-${id}`, title: 'Lead', cwd: CWD, provider: 'claude', status: 'idle', archivedAt: null, labels: { team: 'vibesquad', lane: 'bug-chaser', role: 'lead' } };
  const f = fakeRunner([], id, { workerFinal: null, extraAgents: [lead] });
  const stamped = [];
  f.backend.updateAgent = async (aid, patch) => { stamped.push([aid, patch?.labels ?? {}]); };
  f.backend.subscribeEvents = () => () => {};
  const setId = watchOwner === 'lead' ? addWatch({ owner: lead.id, team: 'vibesquad', lane: 'bug-chaser', items: [{ kind: 'agent', ref: id }] }, { home: VS_HOME }).id : '';
  const host = await createRunnerHookHost(f.backend, {
    startWatcher: true,
    deps: { debounceMs: 20, leadWakeCooldownMs: 40, watchIntervalMs: 30, doneSweepIntervalMs: 0, ...(setId ? { watchSets: { home: VS_HOME, retryMs: 0 } } : { watchSets: false }) },
    pollMs: 20,
  });
  f.setHost(host);
  try {
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(id), turnId: 't1', outcome: { kind: 'failed', error: { message: 'tool exploded: watcher' } } });
    await until(() => f.sends.find((x) => x.id === lead.id && /worker turn failed/.test(x.text)), 4000, 'lead ping for the failed worker');
    await sleep(3600); // past WORKER_CLOSE_GRACE_MS (3s): a `done` line would have archived the worker by now
    return { f, stamped, lead, setId, pings: f.sends.filter((x) => x.id === lead.id && /worker turn failed/.test(x.text)) };
  } finally {
    host.dispose();
  }
};

test('idea-3394: watcher on -> failed worker stays unarchived, relay line is a blocker, lead pinged once', async () => {
  const id = 'rn-w-watch-on';
  const r = await watcherFailRun(id);
  assert.deepEqual(r.f.archived, [], 'failed worker stays visible to its lead');
  assert.equal(r.f.agents.get(id).archivedAt, null);
  assert.equal(teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(id)).length, 0, 'no done line for a failure');
  assert.equal(failEntries(id).length, 1, 'one durable blocker line');
  assert.equal(r.pings.length, 1, 'one ping, not log-watcher + queueWake: ' + JSON.stringify(r.pings));
  assert.equal(r.pings[0].text.match(/worker turn failed/g).length, 1, 'no duplicate folded into the ping: ' + r.pings[0].text);
  assert.doesNotMatch(r.pings[0].text, /\+\d+ more/);
  assert.ok(r.stamped.some(([aid, l]) => aid === id && l['vs.err-relayed']));
});

test('idea-3394: lead has a vs watch armed on the worker -> still one ping, worker not archived', async () => {
  const id = 'rn-w-watch-armed';
  const r = await watcherFailRun(id, { watchOwner: 'lead' });
  assert.deepEqual(r.f.archived, [], 'failed worker stays visible to its lead');
  assert.equal(r.pings.length, 1, 'one ping for the failure: ' + JSON.stringify(r.pings));
  assert.equal(r.pings[0].text.match(/worker turn failed/g).length, 1, 'no duplicate folded into the ping: ' + r.pings[0].text);
  assert.ok(r.stamped.some(([aid, l]) => aid === id && l['vs.err-relayed']));
});

test('idea-3401: the inline reviewer digest tags an untyped FAIL so a report-only watch reads FAIL, never NO VERDICT', async () => {
  const { untypedFailLine, reviewVerdict } = await import('../server/verdict.mjs');
  const { itemVerdict } = await import('../server/watch-sets.mjs');
  const real = readFileSync(new URL('./fixtures/review-final-rn-b7f53029fa4f.txt', import.meta.url), 'utf8');
  const rev = { profile: 'Review', labels: { role: 'worker', profile: 'Review' } };
  const item = (report) => ({ kind: 'agent', ref: 'rn-r', state: 'done', labels: { role: 'worker', profile: 'Review' }, report });
  const d = formatInlineDigest(real, rev);
  assert.match(d, /^NO-VERDICT: untyped FAIL \(no PASS\|FAIL H\/M\/L <target> line\): VERDICT: FAIL 4\/3\/0/);
  assert.ok(d.length <= INLINE_DIGEST_MAX);
  assert.equal(reviewVerdict(d), null, 'the merge gate still refuses the digest');
  assert.equal(untypedFailLine(d), 'VERDICT: FAIL 4/3/0');
  assert.equal(itemVerdict(item(d)), 'FAIL (untyped) VERDICT: FAIL 4/3/0');
  // The FAIL line below prose (not the first line) is still the one carried.
  const proseFirst = formatInlineDigest('Reviewed the range.\n\nVERDICT: FAIL 2/0/1\nH1 ...', rev);
  assert.equal(untypedFailLine(proseFirst), 'VERDICT: FAIL 2/0/1');
  // Null paths: no FAIL keeps the plain NO-VERDICT snippet; a typed FAIL keeps its line; never a PASS.
  assert.equal(formatInlineDigest('PASS looks fine to me', rev), 'NO-VERDICT: PASS looks fine to me');
  assert.equal(itemVerdict(item(formatInlineDigest('looked fine, nothing to flag', rev))), null);
  assert.match(formatInlineDigest('FAIL 0/1/0 c03a33d3', rev), /^FAIL 0\/1\/0 c03a33d3/);
});

test('idea-3585: reviewer done digest quotes the final assistant message, never mid-turn narration', async () => {
  const { lastTurnAssistantText, reviewTurnText } = await import('../server/verdict.mjs');
  const rev = { profile: 'Review', model: 'gemini-4-pro', labels: { role: 'worker', profile: 'Review', 'vs.model': 'gemini-4-pro' } };
  const passLine = 'PASS 0/0/4 823839cd8..cef871aa2';
  const tlPass = {
    entries: [
      { item: { type: 'user_message', text: 'Review 823839cd8..cef871aa2' } },
      { item: { type: 'assistant_message', text: 'Checking the round-1 fixes...' } },
      { item: { type: 'tool_call', name: 'run_command' } },
      { item: { type: 'assistant_message', text: 'Release files are display-only. Now check the tests.' } },
      { item: { type: 'tool_call', name: 'read_file' } },
      { item: { type: 'assistant_message', text: `${passLine}\nAll findings resolved.` }, turnEnd: true },
    ],
  };
  const fullPass = reviewTurnText(tlPass);
  const finalPass = lastTurnAssistantText(tlPass);
  assert.equal(finalPass, `${passLine}\nAll findings resolved.`);
  assert.equal(
    formatInlineDigest(fullPass, rev, { finalMessage: finalPass }),
    `${passLine} reviewer=Review · gemini-4-pro — All findings resolved.`,
  );
  // Final message with only the verdict line quotes no mid-turn text at all.
  assert.equal(
    formatInlineDigest(fullPass, rev, { finalMessage: passLine }),
    `${passLine} reviewer=Review · gemini-4-pro`,
  );
  // No verdict in the turn: quotes the final message, never the mid-turn line.
  const tlNoV = {
    entries: [
      { item: { type: 'user_message', text: 'Review 823839cd8..cef871aa2' } },
      { item: { type: 'assistant_message', text: 'Checking the round-1 fixes...' } },
      { item: { type: 'tool_call', name: 'run_command' } },
      { item: { type: 'assistant_message', text: 'Looks fine overall, nothing major.' }, turnEnd: true },
    ],
  };
  assert.equal(
    formatInlineDigest(reviewTurnText(tlNoV), rev, { finalMessage: lastTurnAssistantText(tlNoV) }),
    'NO-VERDICT: Looks fine overall, nothing major.',
  );
  // No final message: fails closed as NO-VERDICT, never PASS.
  assert.equal(formatInlineDigest('Checking the round-1 fixes...', rev, { finalMessage: '' }), 'NO-VERDICT: no final message');
  assert.equal(lastTurnAssistantText({ entries: [{ item: { type: 'assistant_message', text: 'old turn' }, turnEnd: true }, { item: { type: 'user_message', text: 'new turn' } }] }), '');
  // L1: a blank final assistant message in the turn returns "" (NO-VERDICT) and never falls back to earlier text.
  const tlBlankFinal = {
    entries: [
      { item: { type: 'user_message', text: 'Review 823839cd8..cef871aa2' } },
      { item: { type: 'assistant_message', text: 'Checking the round-1 fixes...' } },
      { item: { type: 'tool_call', name: 'run_command' } },
      { item: { type: 'assistant_message', text: '   \n  ' }, turnEnd: true },
    ],
  };
  assert.equal(lastTurnAssistantText(tlBlankFinal), '');
  assert.equal(formatInlineDigest(reviewTurnText(tlBlankFinal), rev, { finalMessage: lastTurnAssistantText(tlBlankFinal) }), 'NO-VERDICT: no final message');
  const tlEmptyFinal = {
    entries: [
      { item: { type: 'user_message', text: 'Review 823839cd8..cef871aa2' } },
      { item: { type: 'assistant_message', text: `${passLine}\nLooks fine.` } },
      { item: { type: 'tool_call', name: 'read_file' } },
      { item: { type: 'assistant_message', text: '' }, turnEnd: true },
    ],
  };
  assert.equal(lastTurnAssistantText(tlEmptyFinal), '');
  assert.match(formatInlineDigest(reviewTurnText(tlEmptyFinal), rev, { finalMessage: lastTurnAssistantText(tlEmptyFinal) }), /^PASS 0\/0\/4 823839cd8\.\.cef871aa2 reviewer=Review · gemini-4-pro$/);
  // Security invariant: an earlier mid-turn FAIL still beats a final PASS.
  const failLine = 'FAIL 1/0/0 823839cd8..cef871aa2';
  const tlFail = {
    entries: [
      { item: { type: 'user_message', text: 'Review 823839cd8..cef871aa2' } },
      { item: { type: 'assistant_message', text: `${failLine}\nH1: regression` } },
      { item: { type: 'tool_call', name: 'run_command' } },
      { item: { type: 'assistant_message', text: `${passLine}\nLooks fine.` }, turnEnd: true },
    ],
  };
  assert.match(formatInlineDigest(reviewTurnText(tlFail), rev, { finalMessage: lastTurnAssistantText(tlFail) }), /^FAIL 1\/0\/0 823839cd8\.\.cef871aa2/);

  // Integration through createRunnerHookHost (agent.turn_ended -> team log done entry).
  const workerId = 'rn-w-3585-midturn';
  const f = fakeRunner([], workerId, { workerLabels: { profile: 'Review', 'vs.model': 'gemini-4-pro' }, workerModel: 'gemini-4-pro', workerFinal: '' });
  const fetch = f.backend.fetchAgentTimeline;
  f.backend.fetchAgentTimeline = async (id, opts) => {
    if (id !== workerId) return fetch(id, opts);
    return { entries: opts?.limit ? tlPass.entries.slice(-opts.limit) : tlPass.entries };
  };
  const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  f.setHost(host);
  try {
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't1', outcome: { kind: 'completed' } });
    const entries = teamLog().filter((e) => e.type === 'done' && e.agent === workerId);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].text, `${passLine} reviewer=Review · gemini-4-pro — All findings resolved.`);
    assert.equal(entries[0].verdict.line, passLine);
  } finally {
    host.dispose();
  }
});

test('idea-3584: only bare unadorned typed FAIL H/M/L <sha-or-range> body audit rows are ignored; wrapped/prefixed/suffixed/final FAILs still fail', () => {
  const impl = { profile: 'Implement', labels: { role: 'worker', profile: 'Implement' } };
  const passWithAuditRows = [
    'PASS: committed fix abc1234',
    '',
    'Audit rows verified:',
    'FAIL 1/0/0 deadbeef',
    'FAIL 0/2/1 cafebabe',
    'FAIL 0/1/0/2 deadbeef',
    'FAIL 1/0/0 deadbeef..cafebabe',
    '',
    'All 42 tests green.',
  ].join('\n');
  assert.equal(formatInlineDigest(passWithAuditRows, impl), 'PASS: committed fix abc1234');
  // Heading before PASS head still skips interior bare typed audit rows.
  assert.equal(formatInlineDigest(`## Report\n${passWithAuditRows}`, impl), 'PASS: committed fix abc1234');
  // No explicit PASS prefix + bare FAIL 1/0/0 audit row in body does not trigger the test-count heuristic.
  const committedBodyFail = [
    'Committed fix abc1234',
    'FAIL 1/0/0 deadbeef',
    'All 42 tests green.',
  ].join('\n');
  assert.equal(formatInlineDigest(committedBodyFail, impl), 'PASS: Committed fix abc1234');
  // Wrapped, prefixed, or suffixed interior FAIL rows MUST stay FAIL (fail-closed).
  assert.equal(formatInlineDigest('PASS: tried fix\n**FAIL 1/0/0 deadbeef**\nAll 42 tests green.', impl), 'FAIL: **FAIL 1/0/0 deadbeef**');
  assert.equal(formatInlineDigest('PASS: tried fix\nVERDICT: FAIL 1/0/0 deadbeef\nAll 42 tests green.', impl), 'VERDICT: FAIL 1/0/0 deadbeef');
  assert.equal(formatInlineDigest('PASS: tried fix\n**VERDICT:** FAIL 1/0/0 deadbeef\nAll 42 tests green.', impl), '**VERDICT:** FAIL 1/0/0 deadbeef');
  assert.equal(formatInlineDigest('PASS: tried fix\nFAIL 1/0/0 deadbeef — 2 tests still red\nAll 42 tests green.', impl), 'FAIL 1/0/0 deadbeef — 2 tests still red');
  assert.equal(formatInlineDigest('PASS: tried fix\nFAIL 1/0/0 deadbeef (historical audit row)\nAll 42 tests green.', impl), 'FAIL 1/0/0 deadbeef (historical audit row)');
  // M1: a body `FAIL: 2 tests red` with a prose last line stays FAIL.
  assert.equal(formatInlineDigest('PASS: tried fix\nFAIL: 2 tests red\nDone.', impl), 'FAIL: 2 tests red');
  // M1: a body `FAIL 1/0/0` (no target) followed by other FAIL prose stays FAIL.
  assert.equal(formatInlineDigest('PASS: tried fix\nFAIL 1/0/0\nFAIL: 2 tests red\nDone.', impl), 'FAIL: 2 tests red');
  assert.equal(formatInlineDigest('PASS: tried fix\nFAIL 1/0/0\nother failure prose\nDone.', impl), 'FAIL 1/0/0');
  // Typed audit row followed by a FAIL prose line or same-line FAIL prose still fails closed.
  assert.equal(formatInlineDigest('PASS: tried fix\nFAIL 1/0/0 deadbeef\nFAIL: 2 tests red\nDone.', impl), 'FAIL: 2 tests red');
  assert.equal(formatInlineDigest('PASS: tried fix\nFAIL 1/0/0 deadbeef — FAIL: still red\nDone.', impl), 'FAIL 1/0/0 deadbeef — FAIL: still red');
  assert.equal(formatInlineDigest('PASS: tried fix\nFAIL crit=1 major=0 minor=0 (fixture)\nDone.', impl), 'FAIL crit=1 major=0 minor=0 (fixture)');
  // Real FAIL at head or tail (including FAIL 0/0/0 <sha>) still yields FAIL.
  assert.equal(formatInlineDigest('FAIL 1/0/0 abc1234\nH1: broken guard\nDone.', impl), 'FAIL 1/0/0 abc1234');
  assert.equal(formatInlineDigest('FAIL: 2 tests red\nDetails\nDone.', impl), 'FAIL: 2 tests red');
  assert.equal(formatInlineDigest('PASS: tried fix\nNotes\nFAIL 1/0/0 abc1234', impl), 'FAIL 1/0/0 abc1234');
  assert.equal(formatInlineDigest('FAIL 0/0/0 deadbeef', impl), 'FAIL 0/0/0 deadbeef');
  assert.equal(formatInlineDigest('PASS: tried fix\nNotes\nFAIL 0/0/0 deadbeef', impl), 'FAIL 0/0/0 deadbeef');
});

test('no-verdict-label: quoted/historical prose failure counts never trigger FAIL:, contradictory PASS uses its own tag', async () => {
  const { CONTRADICTORY_PASS_TAG, reportsFailure } = await import('../server/verdict.mjs');
  const { itemVerdict, verdictBlock } = await import('../server/watch-sets.mjs');
  const ux = { id: 'rn-7590ee9e58b8', title: 'UX Review', labels: { role: 'worker', profile: 'UX Review' } };
  const impl = { id: 'rn-b1', title: 'Implement', labels: { role: 'worker', profile: 'Implement' } };
  const rev = { id: 'rn-r1', title: 'Review', labels: { role: 'worker', profile: 'Review' } };

  const b66Like = [
    'Verdict for be3972f0e: PASS. I found no critical or major issues.',
    '| Send error did not say the text was kept | Partly fixed | The bottom bar says "Not sent: 1 failed (kept open below)". |',
    'Verdict: PASS (be3972f0e): no critical or major findings open; 6 minor findings carded.',
  ].join('\n');
  const uxDigest = formatInlineDigest(b66Like, ux);
  assert.ok(uxDigest && !uxDigest.startsWith('FAIL:'), `got: ${uxDigest}`);
  assert.equal(reportsFailure(uxDigest), false);
  const uxItem = { kind: 'agent', ref: ux.id, state: 'done', labels: ux.labels, report: uxDigest, final: b66Like };
  assert.equal(itemVerdict(uxItem), null);
  assert.match(verdictBlock({ items: [uxItem] }), /agent rn-7590ee9e58b8: NO VERDICT/);

  // Historical failure count in a builder progress report does not produce FAIL:.
  for (const msg of [
    'Updated banner copy (was showing "Not sent: 1 failed").',
    'Finished step 1. Previously 2 failing tests in old fixture.',
    'Progress: 1 failed before the fix, all green now.',
    'Before the fix: fail 2. Verified after patch.',
    'Before the fix: fail 2',
    'Progress: 1 failed before the fixes, all green now.',
    'Before the fixes: fail 2. Verified after patch.',
    '2 tests failed prior to the fixes; 0 failures now.',
  ]) {
    const d = formatInlineDigest(msg, impl);
    assert.ok(d && !d.startsWith('FAIL:'), `${msg} -> ${d}`);
  }
  // Actual failure / blocked / unquoted test-runner failure counts still produce FAIL:.
  for (const msg of [
    'FAIL: 2 tests red',
    'BLOCKED: missing fixture',
    'Failed to compile server/foo.ts',
    'TypeError: boom\n1 failed, 11 passed.',
    'Mocha suite finished: 3 failing',
  ]) {
    const d = formatInlineDigest(msg, impl);
    assert.ok(d && d.startsWith('FAIL:'), `${msg} -> ${d}`);
  }

  // Contradictory PASS in reviewer inlineDigestText uses CONTRADICTORY_PASS_TAG (matching digestVerdictText).
  const contra = formatInlineDigest('PASS 0/3/3/0 abc1234', rev);
  assert.ok(contra && contra.startsWith(`NO-VERDICT: ${CONTRADICTORY_PASS_TAG}`), `got: ${contra}`);
  assert.equal(reportsFailure(contra), true);
});

test('no-verdict-label M1: broad history prefixes/suffixes and wholesale quote stripping still report FAIL:', () => {
  const impl = { id: 'rn-b1', title: 'Implement', labels: { role: 'worker', profile: 'Implement' } };
  for (const msg of [
    'The result was 3 failed, 10 passed',
    'We had 2 failures I could not fix',
    '2 failed before timeout',
    '2 tests failed before the merge',
    'npm test output "3 failed"',
    'npm test output "Not sent: 1 failed; 2 tests failed"',
    'The bottom bar says "3 failed"',
    'Not sent: 1 failed',
  ]) {
    const d = formatInlineDigest(msg, impl);
    assert.ok(d && d.startsWith('FAIL:'), `${msg} -> ${d}`);
  }
});

test('Hub1395 M1 negative control: reviewer without chainProvenance fails closed (UNVERIFIED PASS unattested, FAIL preserved)', async () => {
  const passId = 'rn-rev-m1-noprov-pass';
  const fPass = fakeRunner([], passId, {
    workerTitle: 'Bug1 · review',
    workerModel: 'gemini-4-pro',
    workerLabels: { profile: 'Review', 'vs.model': 'gemini-4-pro' },
    workerFinal: 'PASS 0/0/1 abc1234\nMinor nit on docs.',
    omitWorkerProvenance: true,
  });
  const hostPass = await createRunnerHookHost(fPass.backend, { startWatcher: false, pollMs: 20 });
  try {
    await hostPass.emit('agent.turn_ended', { agent: await fPass.backend.getAgent(passId), turnId: '1', outcome: { kind: 'completed' } });
    const done = teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(passId));
    assert.equal(done.length, 1);
    assert.equal(done[0].text, 'UNVERIFIED (unverified reviewer chain - incomplete): PASS 0/0/1 abc1234');
    assert.equal(done[0].verdict, undefined, 'unverified reviewer PASS must remain unattested');
  } finally {
    hostPass.dispose();
  }

  const failId = 'rn-rev-m1-noprov-fail';
  const fFail = fakeRunner([], failId, {
    workerTitle: 'Bug1 · review',
    workerModel: 'gemini-4-pro',
    workerLabels: { profile: 'Review', 'vs.model': 'gemini-4-pro' },
    workerFinal: 'FAIL 1/0/0 abc1234\nH1: broken invariant.',
    omitWorkerProvenance: true,
  });
  const hostFail = await createRunnerHookHost(fFail.backend, { startWatcher: false, pollMs: 20 });
  try {
    await hostFail.emit('agent.turn_ended', { agent: await fFail.backend.getAgent(failId), turnId: '1', outcome: { kind: 'completed' } });
    const done = teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(failId));
    assert.equal(done.length, 1);
    assert.match(done[0].text, /^UNVERIFIED \(unverified reviewer chain - incomplete\): FAIL 1\/0\/0 abc1234/);
    assert.equal(done[0].verdict?.line, 'FAIL 1/0/0 abc1234', 'unverified reviewer FAIL must stay attested as negative evidence');
  } finally {
    hostFail.dispose();
  }
});
