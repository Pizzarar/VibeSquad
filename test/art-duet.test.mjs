// Block B4: spawning one half of the Art Painter + Art Director duet starts the other, linked by id.
import './setup/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { callTool } from '../server/mcp/tools.mjs';
import { verifiedIdentity } from './helpers/agent-token.mjs';

const PROFILES = ['Art Painter - Opus', 'Art Director - Gemini', 'Art Painter', 'Art Director', 'Implement - Sonnet'].map((name, i) => ({
  id: `p${i}`, name, role: 'worker', provider: 'claude', model: 'm', modeId: 'auto', notes: 'n',
}));

function ctxWith(existing = []) {
  const calls = [];
  let n = 0;
  const backend = {
    createAgent: async (req) => { const id = `rn-${++n}`; calls.push(['create', id, req]); return { id, title: req.config.title }; },
    sendAgentPrompt: async (id, text) => { calls.push(['send', id, text]); },
    fetchAgents: async () => ({ entries: existing.map((a) => ({ agent: a })) }),
  };
  return {
    calls, ...verifiedIdentity({ agentId: 'rn-lead', team: 'efi', lane: 'own', role: 'lead' }), cwd: '/w',
    loadProfiles: async () => PROFILES,
    resolveProfile: async (name) => { const p = PROFILES.find((x) => x.name === name); return p ? { profile: p, spawn: { provider: p.provider, model: p.model, modeId: p.modeId } } : null; },
    withBackend: async (_t, fn) => fn(backend),
  };
}

test('Art Painter spawn also starts the Director, each prompt names the other', async () => {
  const ctx = ctxWith();
  const out = await callTool(ctx, 'spawn_worker', { title: 'neon', profile: 'Art Painter - Opus', prompt: 'draw it' });
  assert.equal(out.id, 'rn-1');
  assert.equal(out.partner, 'rn-2');
  const creates = ctx.calls.filter((c) => c[0] === 'create');
  assert.equal(creates.length, 2);
  assert.equal(creates[1][2].labels.profile, 'Art Director - Gemini');
  assert.equal(creates[1][2].labels.job, 'neon');
  assert.match(creates[1][2].initialPrompt, /Painter is agent rn-1/);
  assert.match(creates[1][2].initialPrompt, /draw it/);
  assert.ok(ctx.calls.some((c) => c[0] === 'send' && c[1] === 'rn-1' && /rn-2/.test(c[2])));
});

test('Art Director spawn starts the Painter; a live partner for the job is not duplicated', async () => {
  const ctx = ctxWith();
  const out = await callTool(ctx, 'spawn_worker', { title: 'neon', profile: 'Art Director - Gemini', prompt: 'judge' });
  assert.equal(out.partner, 'rn-2');
  assert.equal(ctx.calls.find((c) => c[0] === 'create' && c[1] === 'rn-2')[2].labels.profile, 'Art Painter - Opus');
  const live = ctxWith([{ id: 'rn-9', status: 'running', labels: { profile: 'Art Painter - Opus', job: 'neon', lane: 'own' } }]);
  const out2 = await callTool(live, 'spawn_worker', { title: 'neon', profile: 'Art Director - Gemini', prompt: 'judge' });
  assert.equal(out2.partner, 'rn-9');
  assert.equal(live.calls.filter((c) => c[0] === 'create').length, 1);
  assert.ok(live.calls.some((c) => c[0] === 'send' && c[1] === 'rn-1' && /Your Art Painter is agent rn-9/.test(c[2])));
  assert.ok(!live.calls.some((c) => c[0] === 'send' && c[1] === 'rn-9'));
});

test('non-art profiles spawn alone', async () => {
  const ctx = ctxWith();
  const out = await callTool(ctx, 'spawn_worker', { title: 'x', profile: 'Implement - Sonnet', prompt: 'go' });
  assert.deepEqual({ id: out.id, title: out.title }, { id: 'rn-1', title: 'x' }); // idea-440 adds an ab field
  assert.equal(ctx.calls.length, 1);
});

test('a failed partner spawn still returns the primary id with partnerError', async () => {
  const ctx = ctxWith();
  const realWith = ctx.withBackend;
  let creates = 0;
  ctx.withBackend = async (t, fn) => realWith(t, (b) => fn({ ...b, createAgent: async (req) => { if (++creates === 2) throw new Error('boom'); return b.createAgent(req); } }));
  const out = await callTool(ctx, 'spawn_worker', { title: 'neon', profile: 'Art Painter - Opus', prompt: 'draw it' });
  assert.equal(out.id, 'rn-1');
  assert.equal(out.partner, undefined);
  assert.equal(out.partnerError, 'boom');
});

test('Art partner does not inherit the caller provider/model/thinking (M2)', async () => {
  const ctx = ctxWith();
  await callTool(ctx, 'spawn_worker', { title: 'neon', profile: 'Art Painter - Opus', prompt: 'draw it', provider: 'claude', model: 'claude-opus-5-5', thinkingOptionId: 'high', modeId: 'x' });
  const [painter, director] = ctx.calls.filter((c) => c[0] === 'create').map((c) => c[2].config);
  assert.equal(painter.model, 'claude-opus-5-5');
  assert.equal(painter.thinkingOptionId, 'high');
  assert.equal(director.model, 'm');
  assert.equal(director.thinkingOptionId, undefined);
  assert.equal(director.modeId, 'auto');
});

test('continuation Art Painter (cont. N) reuses an existing live Art Director without spawning a duplicate', async () => {
  const existingDir = { id: 'rn-dir-7', status: 'idle', labels: { profile: 'Art Director', job: 'portrait pass', lane: 'OWN' } };
  const deadPainter = { id: 'rn-p-1', status: 'closed', labels: { profile: 'Art Painter', job: 'portrait pass', lane: 'own' } };
  const ctx = ctxWith([deadPainter, existingDir]);
  const out = await callTool(ctx, 'spawn_worker', {
    title: 'Continue portrait',
    profile: 'Art Painter',
    prompt: 'continue round 3',
    labels: { job: 'portrait pass (cont. 2)' },
  });
  assert.equal(out.id, 'rn-1');
  assert.equal(out.partner, 'rn-dir-7');
  const creates = ctx.calls.filter((c) => c[0] === 'create');
  assert.equal(creates.length, 1, 'no new Art Director spawned');
  assert.equal(creates[0][2].labels.profile, 'Art Painter');
  assert.ok(ctx.calls.some((c) => c[0] === 'send' && c[1] === 'rn-1' && c[2] === 'Your Art Director is agent rn-dir-7. Send it each gallery PNG via `send`.'));
  assert.ok(ctx.calls.some((c) => c[0] === 'send' && c[1] === 'rn-dir-7' && c[2] === 'Your Art Painter continued as agent rn-1; it will send you gallery PNGs.'));
});

test('explicit partnerId reuses a live Art Director; a closed/archived Director spawns a fresh one', async () => {
  const liveByExplicit = ctxWith([
    { id: 'rn-dir-job', status: 'idle', labels: { profile: 'Art Director - Gemini', job: 'renamed continuation', lane: 'own' } },
    { id: 'rn-dir-explicit', status: 'idle', labels: { profile: 'Art Director - Gemini', job: 'older-job', lane: 'own' } },
  ]);
  const out = await callTool(liveByExplicit, 'spawn_worker', {
    title: 'renamed continuation',
    profile: 'Art Painter - Opus',
    prompt: 'continue',
    partnerId: 'rn-dir-explicit',
  });
  assert.equal(out.partner, 'rn-dir-explicit');
  assert.equal(liveByExplicit.calls.filter((c) => c[0] === 'create').length, 1);
  assert.ok(liveByExplicit.calls.some((c) => c[0] === 'send' && c[1] === 'rn-1' && /rn-dir-explicit/.test(c[2])));
  assert.ok(liveByExplicit.calls.some((c) => c[0] === 'send' && c[1] === 'rn-dir-explicit' && /continued as agent rn-1/.test(c[2])));

  const deadDir = ctxWith([
    { id: 'rn-dir-closed', status: 'exited', labels: { profile: 'Art Director - Gemini', job: 'raid aim', lane: 'own' } },
    { id: 'rn-dir-arch', status: 'idle', archivedAt: '2026-12-12T00:00:00Z', labels: { profile: 'Art Director - Gemini', job: 'raid aim', lane: 'own' } },
  ]);
  const out2 = await callTool(deadDir, 'spawn_worker', { title: 'raid aim (cont. 2)', profile: 'Art Painter - Opus', prompt: 'continue' });
  assert.equal(out2.id, 'rn-1');
  assert.equal(out2.partner, 'rn-2');
  assert.equal(deadDir.calls.filter((c) => c[0] === 'create').length, 2);
});

test('distinct jobs reuse their own Directors across continuation suffixes', async () => {
  const directors = [
    { id: 'rn-dir-portrait', status: 'idle', labels: { profile: 'Art Director', job: 'portrait pass', lane: 'own' } },
    { id: 'rn-dir-lighting', status: 'idle', labels: { profile: 'Art Director', job: 'lighting pass (CONT 3)', lane: 'own' } },
  ];

  for (const [job, directorId] of [
    ['portrait pass (cont. 2)', 'rn-dir-portrait'],
    ['lighting pass (cont. 2)', 'rn-dir-lighting'],
  ]) {
    const ctx = ctxWith(directors);
    const out = await callTool(ctx, 'spawn_worker', {
      title: 'Continue painting',
      profile: 'Art Painter',
      prompt: 'continue',
      labels: { job },
    });
    assert.equal(out.partner, directorId, job);
    assert.equal(ctx.calls.filter((c) => c[0] === 'create').length, 1);
  }
});

test('an explicit Painter id falls back to the matching live Director', async () => {
  const ctx = ctxWith([
    { id: 'rn-painter', status: 'idle', labels: { profile: 'Art Painter', job: 'portrait pass', lane: 'own' } },
    { id: 'rn-director', status: 'idle', labels: { profile: 'Art Director', job: 'portrait pass', lane: 'own' } },
  ]);
  const out = await callTool(ctx, 'spawn_worker', {
    title: 'Continue portrait',
    profile: 'Art Painter',
    prompt: 'continue',
    labels: { job: 'portrait pass (cont. 2)' },
    partnerId: 'rn-painter',
  });
  assert.equal(out.partner, 'rn-director');
  assert.equal(ctx.calls.filter((c) => c[0] === 'create').length, 1);
});

test('Painter duet refuses four supplied sprites before creating either agent', async () => {
  for (const profile of ['Art Painter', 'Art Painter - Opus', 'Art Director']) {
    const ctx = ctxWith();
    const args = { title: 'batch', profile, prompt: 'repaint', sprites: ['a.png', 'b.png', 'c.png', 'd.png'] };
    await assert.rejects(callTool(ctx, 'spawn_worker', args), /at most 3 sprites per spawn.*batches of ≤3/);
    assert.deepEqual(ctx.calls, []);
  }
});

test('Painter duet passes three structured targets to the Painter', async () => {
  const ctx = ctxWith();
  const out = await callTool(ctx, 'spawn_worker', {
    title: 'batch', profile: 'Art Director', prompt: 'repaint', sprites: ['a.png', 'b.png', 'c face.png'],
  });
  const created = ctx.calls.find(([verb, id]) => verb === 'create' && id === out.partner);
  assert.equal(created[2].labels.profile, 'Art Painter');
  assert.match(created[2].initialPrompt, /Sprites in this batch:\n- a\.png\n- b\.png\n- c face\.png/);
});

test('Painter duet counts distinct PNG targets in briefs without a sprites array', async () => {
  const ctx = ctxWith();
  const args = { title: 'batch', profile: 'Art Painter', prompt: 'Repaint a.png, b.png, `c face.png`, and [d](d.PNG).' };
  await assert.rejects(callTool(ctx, 'spawn_worker', args), /at most 3 sprites/);
  assert.deepEqual(ctx.calls, []);
  const result = await callTool(ctx, 'spawn_worker', { ...args, prompt: 'Repaint a.png, b.png, and `c face.png`. Start with a.png.' });
  assert.equal(result.id, 'rn-1');
  assert.equal(result.partner, 'rn-2');
});
