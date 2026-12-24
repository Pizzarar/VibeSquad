import "./helpers/clean-env.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';

// E2 step 2 (bug-1206e): resolve() reuses resolveAgentIdentity per agent object and recomputes only what changed: a changed
// agent object, a changed registry (TEAMS replaced), or a parent the parent-chain fallback looked up being changed/removed.

let registry;
globalThis.fetch = async () => ({ ok: true, json: async () => ({ revision: 'r', teams: registry }) });
const T = await import('../src/teams.ts');
const team = (lanes) => ({ id: 'sq', name: 'Squad', color: '#fff', paths: [], lanes: lanes.map((id) => ({ id, name: id })) });
const setRegistry = async (lanes) => {
  registry = [team(lanes)];
  await T.refreshTeams(); // false when the registry is already this one
  assert.deepEqual(T.TEAMS[0].lanes.map((l) => l.id), lanes);
};
const ag = (id, labels = {}, extra = {}) => ({ id, status: 'idle', labels, cwd: '', ...extra });
const laneOf = (members, id) => members.find((m) => m.agent.id === id)?.laneId;

test('unchanged agents hit the cache; a changed agent object is re-resolved', async () => {
  await setRegistry(['alpha', 'beta']);
  const a = ag('rn-a', { team: 'sq', lane: 'alpha' });
  const b = ag('rn-b', { team: 'sq', lane: 'beta' });
  const agents = new Map([[a.id, a], [b.id, b]]);
  T.resolve(agents);
  const s0 = { ...T.identityStats };
  const again = T.resolve(new Map(agents));
  assert.equal(T.identityStats.misses, s0.misses, 'no re-resolve for the same objects');
  assert.equal(T.identityStats.hits - s0.hits, 2);
  assert.equal(laneOf(again, 'rn-a'), 'alpha');
  const a2 = { ...a, labels: { team: 'sq', lane: 'beta' } };
  const s1 = { ...T.identityStats };
  const moved = T.resolve(new Map([[a2.id, a2], [b.id, b]]));
  assert.equal(T.identityStats.misses - s1.misses, 1, 'only the changed agent');
  assert.equal(laneOf(moved, 'rn-a'), 'beta');
});

test('a registry change (lane moved to another Squad) invalidates every cached identity', async () => {
  registry = [team(['alpha']), { ...team([]), id: 'sq2', name: 'Two' }];
  await T.refreshTeams();
  const a = ag('rn-a', { lane: 'alpha' });
  const agents = new Map([[a.id, a]]);
  assert.equal(T.resolve(agents)[0].team.id, 'sq');
  registry = [team([]), { ...team(['alpha']), id: 'sq2', name: 'Two' }];
  assert.equal(await T.refreshTeams(), true);
  const s = { ...T.identityStats };
  assert.equal(T.resolve(agents)[0].team.id, 'sq2', 'same agent object, new registry: re-resolved');
  assert.equal(T.identityStats.misses - s.misses, 1);
});

test('parent-chain identity follows a changed or removed parent', async () => {
  await setRegistry(['alpha', 'beta']);
  const p = ag('rn-p', { team: 'sq', lane: 'alpha', role: 'lead' });
  const c = ag('rn-c', { 'vs.parent': 'rn-p' });
  assert.equal(laneOf(T.resolve(new Map([[p.id, p], [c.id, c]])), 'rn-c'), 'alpha', 'child inherits the parent lane');
  const p2 = { ...p, labels: { ...p.labels, lane: 'beta' } };
  assert.equal(laneOf(T.resolve(new Map([[p2.id, p2], [c.id, c]])), 'rn-c'), 'beta', 'parent moved lane: child follows');
  const orphaned = T.resolve(new Map([[c.id, c]]));
  assert.notEqual(laneOf(orphaned, 'rn-c'), 'beta', 'parent removed: the child no longer resolves through it');
  const s = { ...T.identityStats };
  T.resolve(new Map([[c.id, c]]));
  assert.equal(T.identityStats.misses, s.misses, 'and that result is cached too');
});

test('step 3: a roster change elsewhere keeps the other Member objects, so a lane-scoped selector (useLaneMembers + sameList) sees no change', async () => {
  await setRegistry(['alpha', 'beta']);
  const a = ag('rn-a', { team: 'sq', lane: 'alpha' });
  const b = ag('rn-b', { team: 'sq', lane: 'beta' });
  const first = T.resolve(new Map([[a.id, a], [b.id, b]]));
  const b2 = { ...b, status: 'running' };
  const second = T.resolve(new Map([[a.id, a], [b2.id, b2]]));
  const lane = (ms, id) => ms.filter((m) => m.laneId === id);
  assert.equal(lane(second, 'alpha')[0], lane(first, 'alpha')[0], 'alpha lane list is element-identical');
  assert.notEqual(lane(second, 'beta')[0], lane(first, 'beta')[0]);
});

test('step 3: CommandPaletteHost builds no items while closed; WorkersTab reads one lane, not the roster', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/CommandPalette.tsx', import.meta.url), 'utf8');
  const memo = src.slice(src.indexOf('const items = useMemo<PaletteItem[]>'));
  assert.match(memo.slice(0, 400), /if \(!paletteOpen\) return \[\];/, 'closed palette short-circuits before building items');
  assert.match(memo, /\}, \[all, props\.members, props\.views, bindings, paletteOpen, q, storybookProbeRev, bound, cards, decisions, plans, plain\]\);/);
  const ctx = fs.readFileSync(new URL('../src/BoringContextPanel.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(ctx, /usePaseo|[^.]resolve\(/, 'no whole-roster subscription or re-resolve in the context panel');
  assert.match(ctx, /useLaneMembers\(laneId\)/);
});
