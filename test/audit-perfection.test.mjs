import "./setup/hermetic.mjs";
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fileFindings, staleUsageReviewFindings, transcriptFindings, newModelFindings, preferenceSummary, trustSummary, AUDIT_SOURCE, buildNeedsYouArgs } from '../scripts/audit-perfection.mjs';
import { COMMS_PROMPT_VERSION } from '../scripts/comms-labeler.mjs';
import { readInboxCards, addInboxCards } from '../server/inbox.mjs';
import { appendVsLogEntry } from '../server/brainstorm.mjs';
import { collectOpenDecisions } from '../server/decisions.mjs';
import { parseArgs } from '../cli/vs.mjs';

const tmpDirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-audit-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {} } });
const f = (key, extra = {}) => ({ key, text: `Panel ${key} opens expanded.`, evidence: `src/X.tsx:10 ${key}`, ...extra });

const auditCli = fileURLToPath(new URL('../scripts/audit-perfection.mjs', import.meta.url));

test('daily sections stay compact and render an empty home without transcripts or labels', () => {
  const home = tmp();
  const run = (...flags) => execFileSync(process.execPath, [auditCli, '--since', '2026-12-01', ...flags], {
    env: { ...process.env, VIBESQUAD_HOME: home }, encoding: 'utf8',
  });
  const lines = run().trimEnd().split('\n');
  const trust = lines.slice(-7, -1);
  const w1 = lines.slice(0, -7);
  assert.ok(w1.length <= 8);
  assert.equal(lines[0], 'W1 Scorecard (unit: plan (proxy), since 2026-12-01)');
  assert.equal(lines[1], 'Cohort 0 | Done PASS 0 (n/a) | Pushed 0 (n/a) | Unfinished 0');
  assert.match(lines.join('\n'), /Attributed 0\/0 .* Haiku-labeled 0\/0 \(n\/a\)/);
  assert.match(lines.join('\n'), /Clear Decide too few \(n=0\)/);
  assert.match(lines.join('\n'), /Open Desk questions: 0 open/);
  assert.match(w1.at(-1), /Actual \$: unset$/);
  assert.equal(trust[0], 'Trust (since 2026-12-01) | 0 inputs | Haiku-labelled 0, without Haiku 0');
  assert.match(trust[3], /Total n\/a \(n=0\)$/);
  assert.equal(lines.at(-1), 'Prefs: 0 candidates (0 events)');
  assert.deepEqual(JSON.parse(run('--json')), { w1, trust, prefs: lines.slice(-1) });
});

test('daily sections report unavailable data when transcript storage is unreadable as a directory', () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, 'runner'));
  fs.writeFileSync(path.join(home, 'runner', 'agents'), '');
  const output = execFileSync(process.execPath, [auditCli, '--since', '2026-12-01'], {
    env: { ...process.env, VIBESQUAD_HOME: home }, encoding: 'utf8',
  });
  assert.deepEqual(output.trimEnd().split('\n'), [
    'W1 Scorecard (unit: plan (proxy), since 2026-12-01)', 'W1 data unavailable',
    'Trust: unavailable (trust audit failed)',
    'Prefs: unavailable (preference audit failed)',
  ]);
});

test('trust deadline stops the audit process and its detached model subprocess', { timeout: 5000 }, async () => {
  const dir = tmp();
  const script = path.join(dir, 'stuck-trust.mjs');
  const pidFile = path.join(dir, 'trust.pid');
  fs.writeFileSync(script, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const model = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], {
      detached: process.platform !== 'win32', stdio: 'ignore',
    });
    writeFileSync(${JSON.stringify(pidFile)}, String(model.pid));
    for (;;) {}
  `);
  const started = Date.now();
  assert.deepEqual(await trustSummary({ script, timeoutMs: 1000 }), [
    'Trust: unavailable (timed out after 1s)',
  ]);
  assert.ok(Date.now() - started < 5000);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  let stat = null;
  if (process.platform === 'linux') {
    try { stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  if (stat !== null) {
    assert.match(stat, /^\d+ \(.+\) Z /);
  } else {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
});

test('preference deadline stops a never-resolving pass and its detached subprocess', { timeout: 5000 }, async () => {
  const home = tmp();
  const script = path.join(home, 'stuck-prefs.mjs');
  const pidFile = path.join(home, 'prefs.pid');
  fs.writeFileSync(script, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], {
      detached: process.platform !== 'win32', stdio: ['ignore', 'inherit', 'ignore'],
    });
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    await new Promise(() => {});
  `);
  assert.deepEqual(await preferenceSummary({ script, timeoutMs: 1000 }), [
    'Prefs: unavailable (timed out after 1s)',
  ]);
  // The subprocess inherits the pass's stdout, so the close event requires both to stop.
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('daily preference section shows candidates and flags unavailable Haiku', () => {
  const home = tmp();
  const agentId = 'prefs-run';
  const ts = Date.parse('2026-12-02');
  const events = [{ ts, type: 'created' }];
  const labels = ['reformat', 'reformat', 'clarify'].map((sub, i) => {
    const seq = i + 1;
    events.push(
      { ts: ts + 2 * seq, type: 'output', text: 'The worker will retry after backoff.' },
      { ts: ts + 2 * seq + 1, type: 'input', owner: true, seq, text: sub === 'reformat' ? 'tldr' : 'What does backoff mean?' },
    );
    return { agentId, seq, model: 'claude-haiku-5-5', promptVersion: COMMS_PROMPT_VERSION,
      label: { bucket: 'presentation', sub, confidence: 1 }, usage: { tokens: 10, usd: 0 } };
  });
  for (const [file, entries] of [[`runner/agents/${agentId}.jsonl`, events], ['trust/labels.jsonl', labels]]) {
    const target = path.join(home, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  }
  const output = execFileSync(process.execPath, [auditCli, '--since', '2026-12-02T00:00:00.004Z', '--json'], {
    env: { ...process.env, NODE_ENV: 'test', VIBESQUAD_HOME: home }, encoding: 'utf8',
  });
  const { w1, trust, prefs } = JSON.parse(output);
  assert.match(w1[0], /^W1 Scorecard/);
  assert.equal(trust.length, 6);
  assert.match(trust[0], /2 inputs \| Haiku-labelled 2, without Haiku 0$/);
  assert.match(trust[1], /Presentation failures 2 \(100\/100\) \| Perspective requests 0 \(0\/100\)/);
  assert.deepEqual(prefs, [
    'Prefs: 1 candidate (2 events) — Haiku unavailable',
    '  Make long replies easy to scan (2 events) — Lead with a short summary and put supporting details below it.',
  ]);
});

test('files with source audit:perfection, lane perfection, and a second run files nothing', () => {
  const baseHome = tmp();
  const a = fileFindings([f('ui-compact:a'), f('ui-compact:b')], { baseHome });
  assert.equal(a.filed.length, 2);
  const cards = readInboxCards(baseHome);
  assert.equal(cards.length, 2);
  for (const c of cards) { assert.equal(c.source, AUDIT_SOURCE); assert.equal(c.laneId, 'perfection'); assert.match(c.text, /Evidence: src\/X\.tsx:10/); }
  const b = fileFindings([f('ui-compact:a'), f('ui-compact:b')], { baseHome });
  assert.equal(b.filed.length, 0);
  assert.deepEqual(b.skipped, ['ui-compact:a', 'ui-compact:b']);
  assert.equal(readInboxCards(baseHome).length, 2);
});

test('dedupes within a batch, refiles once the old item is closed, dry-run writes nothing', () => {
  const baseHome = tmp();
  assert.equal(fileFindings([f('k'), f('k')], { baseHome, dryRun: true }).filed.length, 1);
  assert.equal(readInboxCards(baseHome).length, 0);
  assert.equal(fileFindings([f('k'), f('k')], { baseHome }).filed.length, 1);
  const file = path.join(baseHome, 'inbox.json');
  const cards = JSON.parse(fs.readFileSync(file, 'utf8'));
  cards[0].status = 'archived';
  cards[0].updatedAt = new Date(Date.now() - 15 * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(file, JSON.stringify(cards));
  assert.equal(fileFindings([f('k')], { baseHome }).filed.length, 1);
});

for (const status of ['archived', 'rejected']) {
  test(`a key on a ${status} card is not re-filed within 14 days, but is after`, () => {
    const baseHome = tmp();
    fileFindings([f('scriptable:abc')], { baseHome });
    const file = path.join(baseHome, 'inbox.json');
    const cards = JSON.parse(fs.readFileSync(file, 'utf8'));
    cards[0].status = status;
    cards[0].updatedAt = new Date().toISOString();
    fs.writeFileSync(file, JSON.stringify(cards));
    const r = fileFindings([f('scriptable:abc')], { baseHome });
    assert.equal(r.filed.length, 0);
    assert.deepEqual(r.skipped, ['scriptable:abc']);
    const later = Date.now() + 15 * 24 * 3600 * 1000;
    assert.equal(fileFindings([f('scriptable:abc')], { baseHome, now: later }).filed.length, 1);
  });
}

test('risky findings call needsYou only when filed; missing evidence throws', () => {
  const baseHome = tmp();
  const seen = [];
  fileFindings([f('r', { risky: true, gate: 'money' }), f('n')], { baseHome, needsYou: (t, finding) => seen.push({ t, finding }) });
  fileFindings([f('r', { risky: true, gate: 'money' })], { baseHome, needsYou: (t, finding) => seen.push({ t, finding }) });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].finding.gate, 'money');
  assert.throws(() => fileFindings([{ key: 'x', text: 't' }], { baseHome }), /evidence/);
});

test('audit-perfection external risky findings forward explicit hard gates and fail closed for uncertain risky asks while ordinary findings proceed', async () => {
  const baseHome = tmp();
  const captured = [];
  const findings = [
    f('ext-hard', { text: 'Trim paid overage budget?', risky: true, gate: 'tiera-security' }),
    f('ext-uncertain-missing', { text: 'Panel layout drift on wide screen.', risky: true }),
    f('ext-uncertain-none', { text: 'Tab label wording unclear.', risky: true, gate: 'none' }),
    f('ext-uncertain-flag', { text: 'Header spacing off.', risky: true, gate: '--bad' }),
    f('ext-ordinary', { text: 'Minor polish note.' }),
  ];
  const res = fileFindings(findings, {
    baseHome,
    needsYou: (text, finding) => captured.push({ text, finding, args: buildNeedsYouArgs(text, finding) }),
  });

  // All 5 findings file as inbox cards, including ordinary ones; only risky ones escalate to needs-you.
  assert.equal(res.filed.length, 5);
  assert.equal(readInboxCards(baseHome).length, 5);
  assert.equal(captured.length, 4);

  // Explicit genuine hard gate is canonicalized and forwarded.
  const hardArgs = parseArgs(captured[0].args);
  assert.equal(hardArgs.gate, 'tierA-security');

  // Uncertain risky findings do not invent a hard gate and use the fail-closed ambiguous-gate path.
  for (const item of captured.slice(1)) {
    const parsed = parseArgs(item.args);
    assert.equal(parsed.gate, 'uncertain');
    assert.doesNotMatch(parsed._[2], /\b(secrets|delete|money|tierA-security|irreversible|public-outward)\b/i);
  }

  // Feed each escalated risky CLI arg payload through appendVsLogEntry + collectOpenDecisions.
  for (const item of captured) {
    const parsed = parseArgs(item.args);
    const { entry } = appendVsLogEntry({
      teamId: 'sq',
      laneId: 'perfection',
      agent: 'rn-audit',
      type: 'needs-you',
      text: parsed._[2],
      gate: parsed.gate,
    }, { homeDir: baseHome });
    assert.equal(entry.type, 'needs-you');
    assert.equal(entry.chatFyi, undefined);
    if (item.finding.key === 'ext-hard') {
      assert.equal(entry.gate, 'tierA-security');
      assert.equal(entry.gateAmbiguous, undefined);
    } else {
      assert.equal(entry.gate, 'none');
      assert.equal(entry.gateAmbiguous, true);
    }
  }

  const open = await collectOpenDecisions({
    teams: [{ id: 'sq', name: 'Sq', lanes: [{ id: 'perfection', name: 'Perfection' }] }],
    agents: [],
    homeDir: baseHome,
  });
  assert.equal(open.length, 4);
  assert.equal(open.find((c) => c.rawText.includes('ext-hard'))?.gate, 'tierA-security');
  assert.equal(open.find((c) => c.rawText.includes('ext-uncertain-missing'))?.gate, 'none');
  assert.equal(open.find((c) => c.rawText.includes('ext-uncertain-none'))?.gate, 'none');
  assert.equal(open.find((c) => c.rawText.includes('ext-uncertain-flag'))?.gate, 'none');
});

test('stale usage-review items older than 3 days become findings', () => {
  const baseHome = tmp();
  addInboxCards({ ideas: ['Old review bullet about loops'], laneId: 'perfection', source: 'usage-review:opus', baseHome });
  addInboxCards({ ideas: ['Other lane review bullet'], laneId: 'bug-chaser', source: 'usage-review:opus', baseHome });
  addInboxCards({ ideas: ['Unrelated manual idea'], laneId: 'bug-chaser', source: 'ui', baseHome });
  const now = Date.now() + 4 * 24 * 3600 * 1000;
  const out = staleUsageReviewFindings({ baseHome, now });
  assert.equal(out.length, 1);
  assert.match(out[0].key, /^stale-usage-review:idea-/);
  assert.equal(staleUsageReviewFindings({ baseHome, now: Date.now() }).length, 0);
});

test('daily series: an open card of the same series is updated in place, not duplicated', () => {
  const baseHome = tmp();
  const day = (d, n) => ({ key: `rubber-stamps:${d}`, text: `${n} owner rubber-stamp replies.`, evidence: `bucket 1, ${n}` });
  fileFindings([day('2026-11-07', 17)], { baseHome });
  const r = fileFindings([day('2026-11-08', 9)], { baseHome });
  assert.equal(r.filed.length, 0);
  assert.equal(r.updated.length, 1);
  const cards = readInboxCards(baseHome);
  assert.equal(cards.length, 1);
  assert.match(cards[0].text, /9 owner rubber-stamp/);
  assert.match(cards[0].text, /audit-key: rubber-stamps:2026-11-08/);
  assert.equal(fileFindings([day('2026-11-08', 9)], { baseHome }).skipped.length, 1);
  assert.equal(readInboxCards(baseHome).length, 1);
});

test('series update refreshes the title too', () => {
  const baseHome = tmp();
  fileFindings([{ key: 'rubber-stamps:2026-11-07', text: '17 owner rubber-stamp replies.', evidence: 'b1' }], { baseHome });
  fileFindings([{ key: 'rubber-stamps:2026-11-08', text: '3 owner rubber-stamp replies.', evidence: 'b1' }], { baseHome });
  const [c] = readInboxCards(baseHome);
  assert.match(c.title, /^3 owner/);
});

test('early-handoffs only counts handoffs inside the window', () => {
  const dir = tmp();
  const ev = (o) => JSON.stringify(o) + '\n';
  const day = 24 * 3600 * 1000, now = Date.now();
  const lead = (id, ts, from) => ev({ type: 'created', ts, cwd: 'C:/x', meta: { role: 'lead', lane: 'a', team: 't', labels: from ? { 'vs.handoff-from': from } : {} } });
  const old = now - 10 * day;
  fs.writeFileSync(path.join(dir, 'p.jsonl'), lead('p', old - day) + ev({ type: 'usage', ts: old - day, contextTokens: 50000 }));
  fs.writeFileSync(path.join(dir, 's.jsonl'), lead('s', old, 'p'));
  const noRepo = tmp();
  const since = now - day;
  assert.equal(transcriptFindings({ dir, since, repo: noRepo, now }).some((f) => f.key.startsWith('early-handoffs')), false);
  assert.equal(transcriptFindings({ dir, since: old - 1, repo: noRepo, now }).some((f) => f.key.startsWith('early-handoffs')), true);
});

test('vs inbox add --source tags the card', () => {
  const home = tmp();
  const vs = path.resolve(import.meta.dirname, '..', 'cli', 'vs.mjs');
  execFileSync(process.execPath, [vs, 'inbox', 'add', 'Check the sidebar density', '--lane', 'perfection', '--source', 'audit:perfection'], { env: { ...process.env, VIBESQUAD_HOME: home }, stdio: 'pipe' });
  const [c] = readInboxCards(home);
  assert.equal(c.source, 'audit:perfection');
  assert.equal(c.laneId, 'perfection');
});

test('newModelFindings flags a new catalog model once, ignores ladder models and effort variants, and dedupes across runs', async () => {
  const baseHome = tmp();
  const ladder = {
    claude: {
      top: { model: 'claude-opus-5-5', effort: 'high' },
      mid: { model: 'claude-sonnet-5-5', effort: 'medium' },
    },
    'antigravity-cli': {
      top: { model: 'gemini-4-neon', effort: 'high' },
      cheap: { model: 'gemini-3.8-flash' },
    },
  };
  const catalog = {
    claude: {
      provider: 'claude',
      models: [
        { id: 'claude-opus-5-5', source: 'built-in' },
        { id: 'claude-sonnet-5-5-high', source: 'built-in' },
      ],
    },
    'antigravity-cli': {
      provider: 'antigravity-cli',
      models: [
        { id: 'gemini-4-neon-low', source: 'cli probe' },
        { id: 'gemini-4-neon-high', source: 'cli probe' },
        { id: 'gemini-4-argon-high', source: 'cli probe' },
        { id: 'gemini-3.8-flash', source: 'cli probe' },
        { id: 'gemini-4-carbon-low', source: 'cli probe' },
        { id: 'gemini-4-carbon-high', source: 'cli probe' },
      ],
    },
  };

  const findings = await newModelFindings({ catalog, ladder });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].key, 'new-model:antigravity-cli/gemini-4-carbon');
  assert.equal(findings[0].text, 'antigravity-cli/gemini-4-carbon seen in catalog, not on ladder: trial it as an arm?');
  assert.match(findings[0].evidence, /providers-catalog antigravity-cli/);

  const first = fileFindings(findings, { baseHome });
  assert.equal(first.filed.length, 1);
  const cards = readInboxCards(baseHome);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].laneId, 'perfection');
  assert.equal(cards[0].source, AUDIT_SOURCE);
  assert.match(cards[0].text, /antigravity-cli\/gemini-4-carbon seen in catalog, not on ladder: trial it as an arm\?/);

  const second = fileFindings(await newModelFindings({ catalog, ladder }), { baseHome });
  assert.equal(second.filed.length, 0);
  assert.deepEqual(second.skipped, ['new-model:antigravity-cli/gemini-4-carbon']);
  assert.equal(readInboxCards(baseHome).length, 1);
});

test('newModelFindings respects stored ladder overrides in baseHome', async () => {
  const baseHome = tmp();
  fs.writeFileSync(
    path.join(baseHome, 'stakes-ladder.json'),
    JSON.stringify({ 'antigravity-cli': { mid: { model: 'gemini-4-carbon' } } }),
  );
  const catalog = {
    'antigravity-cli': {
      provider: 'antigravity-cli',
      models: [
        { id: 'gemini-4-neon-high', source: 'cli probe' },
        { id: 'gemini-4-carbon-medium', source: 'cli probe' },
      ],
    },
  };
  const findings = await newModelFindings({ baseHome, catalog });
  assert.deepEqual(findings, []);
});

test('newModelFindings returns no findings and does not throw when catalog read fails', async () => {
  const ladder = { claude: { top: { model: 'claude-opus-5-5' } } };
  const warnings = [];
  const asyncFail = await newModelFindings({
    readCatalog: async () => { throw new Error('provider offline'); },
    ladder,
    warn: (m) => warnings.push(m),
  });
  assert.deepEqual(asyncFail, []);

  const syncFail = await newModelFindings({
    readCatalog: () => { throw new Error('ENOENT'); },
    ladder,
    warn: (m) => warnings.push(m),
  });
  assert.deepEqual(syncFail, []);
  assert.equal(warnings.length, 2);
});

test('newModelFindings skips cross-provider models and orchestrator wrappers while keeping same-family models', async () => {
  const ladder = {
    claude: { top: { model: 'claude-opus-5-5' }, mid: { model: 'claude-sonnet-5-5' } },
    'antigravity-cli': { top: { model: 'gemini-4-neon' }, cheap: { model: 'gemini-3.8-flash' } },
  };
  const catalog = {
    claude: {
      provider: 'claude',
      models: [
        { id: 'claude-opus-5-5', source: 'built-in' },
        { id: 'claude-sonnet-5-5', source: 'built-in' },
        { id: 'claude-haiku-5-5', source: 'built-in' },
        // The retired Fable id is reported under its replacement.
        { id: 'claude-fable-5-1', source: 'built-in' },
      ],
    },
    'antigravity-cli': {
      provider: 'antigravity-cli',
      models: [
        { id: 'gemini-4-neon-high', source: 'cli probe' },
        { id: 'gemini-4-carbon-medium', source: 'cli probe' },
        // The retired Flash rung migrates to Helium, whose registered fallback is Hydrogen.
        { id: 'gemini-4-hydrogen-high', source: 'cli probe' },
        { id: 'gemini-pro-orchestrator', source: 'cli probe' },
        { id: 'gemini-pro-orchestrator-neon', source: 'cli probe' },
        { id: 'gemini-pro-orchestrator-argon', source: 'cli probe' },
        { id: 'claude-opus-5-5-low', source: 'cli probe' },
        { id: 'claude-sonnet-5-5-low', source: 'cli probe' },
        { id: 'gpt-oss-120b-medium', source: 'cli probe' },
      ],
    },
  };
  const findings = await newModelFindings({ catalog, ladder });
  assert.deepEqual(
    findings.map((x) => x.key),
    [
      'new-model:claude/claude-haiku-5-5',
      'new-model:claude/claude-fable-5-2',
      'new-model:antigravity-cli/gemini-4-carbon',
    ],
  );
});

for (const status of ['archived', 'rejected']) {
  test(`a ${status} new-model: key never re-files even past the 14-day judged window`, () => {
    const baseHome = tmp();
    const finding = {
      key: 'new-model:antigravity-cli/gemini-4-hydrogen',
      text: 'antigravity-cli/gemini-4-hydrogen seen in catalog, not on ladder: trial it as an arm?',
      evidence: 'providers-catalog antigravity-cli (gemini-4-hydrogen, cli probe) not on stakes-ladder',
    };
    assert.equal(fileFindings([finding], { baseHome }).filed.length, 1);
    const file = path.join(baseHome, 'inbox.json');
    const cards = JSON.parse(fs.readFileSync(file, 'utf8'));
    cards[0].status = status;
    cards[0].updatedAt = new Date().toISOString();
    fs.writeFileSync(file, JSON.stringify(cards));
    const wayLater = Date.now() + 90 * 24 * 3600 * 1000;
    const r = fileFindings([finding], { baseHome, now: wayLater });
    assert.equal(r.filed.length, 0);
    assert.deepEqual(r.skipped, ['new-model:antigravity-cli/gemini-4-hydrogen']);
  });
}

test('newModelFindings logs a warning when live probe fails and falls back to static catalog', async () => {
  const warnings = [];
  const ladder = { 'antigravity-cli': { top: { model: 'gemini-4-neon' } } };
  const findings = await newModelFindings({
    ladder,
    probeLists: async () => ({
      'antigravity-cli': { models: [], source: 'static', at: null, error: 'timed out after 15000ms' },
    }),
    loadCatalog: () => ({ 'antigravity-cli': { provider: 'antigravity-cli', models: [] } }),
    warn: (m) => warnings.push(m),
  });
  assert.deepEqual(findings, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /antigravity-cli/);
  assert.match(warnings[0], /static/);
  assert.match(warnings[0], /timed out/);
});

test('newModelFindings reports a gpt-* model from the openai alias under codex', async () => {
  const ladder = { openai: { top: { model: 'gpt-5-top' } } };
  const catalog = { openai: { provider: 'openai', models: [{ id: 'gpt-5-top' }, { id: 'gpt-6-new' }] } };
  const findings = await newModelFindings({ catalog, ladder });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].key, 'new-model:codex/gpt-6-new');
});
