import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { poolIds, roleRungs, rankSpill, spillCost } from "../server/headroom-spill.mjs";
import { createPlugin, ROUTE_LABEL } from "../server/hooks/agent-duties.ts";
import { usageFromLimits, QUOTA_READING_MAX_AGE_MS } from "../server/limits-read.mjs";
import { clearCustomProviders, DEFAULT_TIER_LADDER, isRegionGated, LOCAL_MODEL_ROUTES, modelRows, registerCustomProvider, ROUTE_POOLS, validateModelRegistry } from "../server/provider-registry.mjs";
import { poolQuota, resolveProfileWithFailover } from "../server/provider-failover.mjs";
import { loadTierLadder } from "../server/stakes-ladder.mjs";
import { ROLE_TABLE, resolveRoute } from "../server/role-route.mjs";
import { quotaSnapshot, roleSpawnProfile } from "../server/spawn-route.mjs";
import { formatReviewWaits } from "../server/review-writer.mjs";
import { resolveLeadProfile } from "../server/lead-handoff.mjs";
import { routingFixture } from "./fixtures/inspect-spawn.mjs";
import { OVERRIDE_REASON, PROVIDER_PIN_ENV, ROUTE_OVERRIDE_LABEL, routeOverrideLabel } from "../server/route-override.mjs";
import { priceFor } from "../runner/adapters/pricing.mjs";

const dir = mkdtempSync(join(tmpdir(), "headroom-"));
const vsHome = join(dir, "vs-home");
const previousHome = process.env.VIBESQUAD_HOME;
process.env.VIBESQUAD_HOME = vsHome;
after(() => {
  if (previousHome === undefined) delete process.env.VIBESQUAD_HOME;
  else process.env.VIBESQUAD_HOME = previousHome;
  rmSync(dir, { recursive: true, force: true });
});
const profilesPath = join(dir, "profiles.json");
const now = Date.parse("2026-12-14T03:00:00Z");
const afterReviewResets = Date.parse("2026-12-19T22:32:05.000Z");
const sample = (id, usedPct) => ({ id, usedPct });
const failure = pool => ({ pool, quota: { overQuota: true, reason: "failed" } });
const role = "implement";
const route = resolveRoute({ role });
const primary = route.provider;
const alternate = route.walk.at(-1);
const candidate = (pool, usedPct, hard = 95, model = pool) =>
  ({ pool, model, quota: { hard, usedPct, softThreshold: 70 } });
const choose = (rows, opts) => rankSpill([failure("source"), ...rows], opts).chosen;

test("healthy route matrix keeps each role's complete chain, first model, effort and tier", () => {
  const checkedAt = Date.now();
  const live = poolIds().map((id, index) => ({ ...sample(id, 50 - index), checkedAt }));
  for (const key of Object.keys(ROLE_TABLE)) {
    for (const stakes of ["mechanical", "normal", "tierA-security", "tierA-invariant"]) {
      const baseline = resolveRoute({ role: key, stakes });
      const hit = resolveRoute({ role: key, stakes, ...quotaSnapshot(live, [], { role: key, stakes }) });
      assert.deepEqual(hit, baseline, key + "/" + stakes);
      assert.equal(hit.provider, hit.walk[0]);
    }
  }
});

test("pressure and retry rank by minimum live margin, below soft first, stable price and chain ties", () => {
  const rows = [
    { provider: primary, window: "5h", usedPct: 5 },
    { provider: primary, window: "weekly", usedPct: 72 },
    { provider: primary, window: "5h", usedPct: 99, resetsAt: new Date(now - 1).toISOString() },
  ].map(r => ({ ...r, checkedAt: new Date(now).toISOString() }));
  const q = poolQuota(primary, usageFromLimits(rows, { now }));
  assert.equal(q.usedPct, 72);
  const first = { pool: primary, quota: q };
  assert.equal(rankSpill([first, candidate("less", 68), candidate("more", 42)]).chosen, "more");
  assert.equal(choose([candidate("narrow", 61, 85), candidate("wide", 62)]), "wide");
  assert.equal(choose([candidate("past", 71), candidate("below", 69, 85)]), "below");
  assert.equal(choose([candidate("past", 90), candidate("less", 80)]), "less");
  const lookup = id => ({ input: id === "costly" ? 2 : 1, output: 1 });
  assert.equal(choose(["costly", "first", "second"].map(p => candidate(p, 30)), { lookup }), "first");
  assert.equal(choose([candidate("unread"), candidate("known", 69)]), "known");
  const text = { ...candidate("text", 5), row: { modalities: ["text"] } };
  assert.equal(choose([text, candidate("image", 20)], { modality: "image" }), "image");
});

test("monthly allowance and weekday peak cost change a same-pool model pick using only row data", () => {
  const peakBands = [{ days: [1], startUtcHour: 1, endUtcHour: 4, multiplier: 2 }];
  const a = { ...candidate("acme", 40, 95, "a"), row: { id: "a", goMonthlyCap: 100, peakBands } };
  const b = { ...candidate("acme", 40, 95, "b"), row: { id: "b", goMonthlyCap: 60 } };
  const lookup = () => ({ input: 1, output: 2 });
  const pick = time => rankSpill([failure("down"), a, b], { now: time, lookup }).model;
  assert.equal(spillCost(a.row, now, lookup), 0.0202);
  assert.equal(pick(now), "b");
  assert.equal(pick(now + 3600000), "a");
  assert.equal(pick(now - 86400000), "a");
  const rows = modelRows();
  const peak = rows.filter(r => r.peakBands);
  assert.deepEqual(peak.map(r => r.goMonthlyCap).sort((a, b) => a - b), [15, 20, 100]);
  assert.equal(validateModelRegistry({ rows, priceFor }).length, 0);
  for (const bad of [{ goMonthlyCap: 0 }, { goMonthlyCap: Infinity }, ...[
    { days: [7] }, { days: [] }, { startUtcHour: -1 }, { endUtcHour: 25 }, { endUtcHour: 1 }, { multiplier: 0 },
  ].map(fields => ({ peakBands: [{ ...peakBands[0], ...fields }] }))]) {
    const errors = validateModelRegistry({ rows: [{ ...rows[0], ...bad }, ...rows.slice(1)], priceFor });
    assert.ok(errors.some(e => e.includes(Object.keys(bad)[0])));
  }
});

test("two dispatchers share slots, release, TTL, failure stop and fresh reading recovery", async () => {
  const file = join(dir, "leases.json");
  let t = now;
  const ledger = () => createDispatchSlots({ file, ttlMs: 100, clock: () => t });
  const slots = ledger(), other = ledger();
  const stale = usageFromLimits([{ provider: "acme", usedPct: 2, window: "5h",
    at: new Date(t - QUOTA_READING_MAX_AGE_MS - 1).toISOString() }], { now });
  assert.deepEqual(stale, []);
  const q = poolQuota("acme", stale);
  const reserve = (s, key = role) => s.reserve("acme", key, q, key);
  const results = await Promise.allSettled([reserve(slots), reserve(other)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.find(r => r.status === "rejected").reason.code, "NO_ELIGIBLE_POOL");
  await reserve(other, "review");
  await other.reserve("unrelated", role, q, "another-pool");
  assert.equal(other.state("unrelated", role, false).blocked, "canary-in-flight");
  await other.finish("another-pool");
  await other.finish(role);
  await reserve(slots);
  t += 101;
  await reserve(other);
  await slots.finish(role, true);
  await assert.rejects(reserve(other), /canary-failed/);
  await other.reserve("acme", role, { usedPct: 94, hard: 95 }, "fresh");
  slots.refresh();
  const picks = [candidate("acme", 94), candidate("backup", 94.5)];
  assert.equal(choose(picks, { slots, role }), "backup");
  await slots.finish("fresh");
  assert.equal(choose(picks, { slots, role }), "acme");
});

test("wrong-shape dispatch ledgers refuse both ranking and admission", async () => {
  const file = join(dir, "invalid-leases.json");
  const slots = createDispatchSlots({ file });
  const refusal = {
    spawnRefused: true,
    code: "NO_ELIGIBLE_POOL",
    role: "dispatch",
    message: /Invalid dispatch ledger/,
  };
  for (const raw of [
    "{}", "null", '{"leases":[],"stopped":[],"notices":{}}',
    '{"leases":[null],"stopped":[],"notices":[]}',
    '{"leases":[],"stopped":[null],"notices":[]}',
    '{"leases":[],"stopped":[],"notices":[null]}',
  ]) {
    writeFileSync(file, raw);
    assert.throws(() => slots.refresh(), refusal);
    await assert.rejects(slots.reserve(primary, role, { usedPct: 0, hard: 95 }), refusal);
    assert.equal(readFileSync(file, "utf8"), raw);
  }
});

test("Acme shared meter ranks eligible models by peak-adjusted cost and excludes only the writer lineage", t => {
  const pool = "acme";
  const fit = role => ({ role, stakes: "mid", thinking: "medium" });
  const models = [
    { id: "general", family: "atlas", status: "active", bestRoles: [fit("*")], goMonthlyCap: 100 },
    { id: "judge", family: "orbit", status: "active", bestRoles: [fit("review")], goMonthlyCap: 200,
      peakBands: [{ days: [1], startUtcHour: 8, endUtcHour: 12, multiplier: 3 }] },
    { id: "builder", family: "forge", status: "active", bestRoles: [fit("implement")], goMonthlyCap: 300 },
  ];
  assert.ok(registerCustomProvider({ id: pool, family: "atlas", models }));
  t.after(clearCustomProviders);
  const file = join(dir, "acme-ladder.json");
  const ladder = loadTierLadder(file);
  const roles = Object.fromEntries(["review", "implement"].map(name => [name, { ...ROLE_TABLE[name], providers: [pool] }]));
  const lookup = () => ({ input: 1, output: 1 });
  const now = Date.parse("2026-12-14T08:00:00Z");
  const hit = (role, opts = {}) => roleSpawnProfile(role, { roles, ladder, now, lookup, ...opts });
  const implement = opts => resolveRoute({ role: "implement", ladder, now, lookup, ...opts }, { roles });
  assert.equal(implement().model, "builder");
  assert.equal(hit("implement").refusal.reason, "writer-family-unknown");
  assert.equal(hit("review", { now: now - 1 }).profile.model, "judge");
  assert.equal(hit("review").profile.model, "general");
  assert.equal(hit("review", { writerFamilies: ["atlas"] }).profile.model, "judge");
  const pinned = hit("review", { writerFamilies: ["atlas"], override: { provider: pool } });
  assert.equal(pinned.reviewWaits, undefined);
  assert.equal(pinned.profile.model, "judge");
  assert.equal(hit("review", { now: now - 1, writerFamilies: ["orbit"] }).profile.model, "general");
  assert.ok(hit("review", { writerFamilies: ["atlas", "orbit"] }).reviewWaits);
  assert.equal(hit("review", { caps: [pool] }).profile, null);
  const tied = () => ({ input: 0, output: 0 });
  assert.deepEqual(roleRungs(pool, "mid", "implement", ladder.acme.mid, { lookup: tied })
    .map(c => c.model), ["builder", "general"]);
  writeFileSync(file, JSON.stringify({ acme: { mid: { effort: "low" } } }));
  assert.equal(implement({ ladder: loadTierLadder(file) }).effort, "low");
  writeFileSync(file, JSON.stringify({ acme: { mid: { model: "general" } } }));
  assert.equal(implement({ ladder: loadTierLadder(file) }).model, "general");
});

test("registered acme ranks for writers, reviews independently, spills and obeys config disable", async () => {
  assert.ok(registerCustomProvider({ id: "acme", family: "forge", models: ["forge-one"] }));
  after(clearCustomProviders);
  const ladder = { ...DEFAULT_TIER_LADDER, acme: { mid: { model: "forge-one" } } };
  const roles = Object.fromEntries([role, "review"].map(key => [key, { ...ROLE_TABLE[key], providers: [primary, "acme", alternate] }]));
  const slots = createDispatchSlots();
  const hit = (usage, opts = {}, key = role) => roleSpawnProfile(key, {
    profilesPath, roles, ladder, slots, ...quotaSnapshot(usage, [], { role: key, profilesPath }), ...opts,
  });
  const live = [sample(primary, 99), sample("acme", 5), sample(alternate, 40)];
  const routeWriter = (usage, providers = roles[role].providers) => resolveRoute({
    role, ladder, slots, ...quotaSnapshot(usage, [], { role, profilesPath }),
  }, { roles: { ...roles, [role]: { ...roles[role], providers } } });
  const preferAcme = ["acme", primary, alternate];
  assert.equal(routeWriter(live).provider, "acme");
  assert.equal(hit(live, { override: { provider: "acme" } }).refusal.reason, "writer-family-unknown");
  assert.equal(hit(live, {}, "review").profile.provider, "acme");
  assert.notEqual(hit(live, { writerFamilies: ["forge"] }, "review").profile?.provider, "acme");
  assert.equal(routeWriter([sample("acme", 99)], preferAcme).provider, primary);
  assert.equal(routeWriter([], preferAcme).provider, "acme");
  await slots.reserve("acme", role, {}, "one");
  assert.notEqual(routeWriter([], preferAcme).provider, "acme");
  await slots.finish("one");
  const profiles = [{ name: "source", role, provider: primary, model: route.model }, { name: "target", role, provider: "acme", model: "forge-one" }];
  assert.equal(resolveProfileWithFailover("source", profiles, live).profile.provider, "acme");
  writeFileSync(profilesPath, JSON.stringify({ providers: { disabled: ["acme"] } }));
  const disabled = hit(live);
  assert.ok(!disabled.route.walk.includes("acme"));
  assert.equal(disabled.route.provider, alternate);
  assert.equal(disabled.route.spill.exclusions.acme, "disabled");
});

test("lead handoff uses the shared quota order and refuses an exhausted chain", () => {
  const old = { labels: { profile: "lead" } };
  const chain = ROLE_TABLE.lead.providers;
  const resolve = usageProviders => resolveLeadProfile(old, profilesPath, { usageProviders, cappedProviders: [] });
  assert.equal(resolve([sample(chain[0], 80), sample(chain[1], 10)]).spawnCfg.provider, chain[1]);
  assert.throws(() => resolve(chain.map(id => sample(id, 99))), { code: "NO_ELIGIBLE_POOL" });
});

test("two all-capped creates yield no dispatch and one owner notice", async () => {
  const team = "spill-tests";
  let create;
  const stop = createPlugin({ startWatcher: false, usageProviders: poolIds().map(id => sample(id, 100)) })({
    before(name, fn) { if (name === "agent.create") create = fn; return () => {}; },
    on() { return () => {}; },
  });
  try {
    const request = { config: { cwd: dir }, labels: { team, lane: team, profile: "Implement", role: "worker" } };
    for (let i = 0; i < 2; i++) await assert.rejects(create({ request }), { code: "NO_ELIGIBLE_POOL", spawnRefused: true });
    const lines = readFileSync(join(vsHome, "teams", team, "log.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(lines.filter(l => l.type === "needs-you").length, 0);
    assert.equal(lines.filter(l => l.type === "blocker").length, 1);
  } finally { stop(); }
});

test("spawn admission serializes unknown canaries and rolls back a failed runner create", async () => {
  let create;
  const stop = createPlugin({ startWatcher: false, usageProviders: [], cappedProviders: {} })({
    before(name, fn) { if (name === "agent.create") create = fn; return () => {}; },
    on() { return () => {}; },
  });
  const dispatch = async () => {
    let done;
    const request = { config: { cwd: dir }, labels: { role: "worker", profile: "Implement" } };
    await create({ request, onDispatch: callback => { done = callback; } });
    return done;
  };
  try {
    const results = await Promise.allSettled([dispatch(), dispatch()]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.match(results.find(r => r.status === "rejected").reason.message, /canary-in-flight/);
    await results.find(r => r.status === "fulfilled").value();
    await (await dispatch())();
  } finally { stop(); }
});

test("a direct pin keeps the last point at dispatch, including legacy Review pins", async t => {
  t.mock.method(Date, "now", () => afterReviewResets);
  const pick = { provider: "claude", model: "claude-sonnet-5-5" };
  const usage = sample(pick.provider, 98.9);
  let create;
  const stop = createPlugin({
    startWatcher: false, usageProviders: [usage], cappedProviders: {}, dispatchSlots: createDispatchSlots(),
  })({
    before(name, fn) { if (name === "agent.create") create = routingFixture(fn); return () => {}; },
    on() { return () => {}; },
  });
  t.after(stop);
  const dispatch = async (profile, onDispatch) => {
    const legacy = profile === "Review - Sonnet";
    const request = {
      config: { cwd: dir, ...pick },
      labels: { profile, role: "worker", ...(profile !== "Implement" && { writer: "gemini" }), ...(!legacy && { [ROUTE_OVERRIDE_LABEL]: routeOverrideLabel(pick) }) },
      env: legacy ? { [PROVIDER_PIN_ENV]: "1" } : {},
    };
    return (await create({ request, onDispatch })) ?? request;
  };
  for (const profile of ["Implement", "Review", "Review - Sonnet"]) {
    let release;
    const out = await dispatch(profile, fn => { release = fn; });
    assert.equal(out.config.provider, pick.provider);
    assert.equal(out.config.model, pick.model);
    assert.doesNotMatch(out.labels[ROUTE_LABEL], /explicit-capped|shadow=|failover/);
    await assert.rejects(dispatch(profile), /reserved/);
    await release();
  }
  usage.usedPct = 99;
  for (const profile of ["Review", "Review - Sonnet"]) {
    await assert.rejects(dispatch(profile), { code: "PINNED_REVIEW_CAPPED", message: /99% >= 99%/ });
  }
  assert.notEqual((await dispatch("Implement")).config.provider, pick.provider);
});

test("pin headroom preserves hard failures, shared pool caps and independent Tier A review", () => {
  const override = { provider: "codex", model: "gpt-6.3-astra" };
  const usage = sample("codex", 96);
  const review = (usageList, opts = {}) => roleSpawnProfile("Review", {
    ...quotaSnapshot(usageList, [], { role: "review", now: afterReviewResets }),
    override, stakes: "tierA-invariant", writerFamilies: ["claude"], ...opts,
  });
  assert.equal(review([usage]).profile.model, override.model);
  const providerOnly = { override: { provider: override.provider } };
  const top = review([usage], providerOnly);
  assert.equal(top.route.tier, "top");
  assert.deepEqual(top.profile, review([sample("codex", 10)], providerOnly).profile);
  assert.equal(review([usage], { writerFamilies: ["codex"] }).reviewWaits.kind, "pinned");
  for (const row of [{ status: "exhausted" }, { status: "error" }, { windows: [{ remainingPct: 1 }] }]) {
    assert.equal(review([usage, { id: "codex", ...row }]).override.refused, true);
  }
  const manual = quotaSnapshot([usage], [], { cappedProviders: { codex: true } });
  assert.equal(review([usage], manual).override.refused, true);
  for (const pool of Object.keys(ROUTE_POOLS)) {
    const hard = poolQuota(pool, []).hard;
    const q = poolQuota(pool, [sample(pool, hard)], { explicitPick: true });
    assert.equal(q.hard, hard, pool);
    assert.equal(q.overQuota, true, pool);
  }
});

test("Review spills past soft Claude while UX Review can still use its last four points", async () => {
  const slots = createDispatchSlots();
  const usage = [sample("claude", 91), sample("antigravity-cli", 95), sample("opencode-go", 10), sample("codex", 95)];
  const hit = (role, writer = "codex") => roleSpawnProfile(role, {
    ...quotaSnapshot(usage, [], { role, now: afterReviewResets }), slots, directClaude: true, writerFamilies: [writer],
  });
  const ux = hit("ux-review");
  assert.equal(ux.route.provider, "claude");
  assert.equal(ux.route.capped, false);
  assert.equal(ux.reviewWaits, undefined);
  const review = hit("review");
  assert.equal(review.route.provider, "opencode-go");
  assert.equal(review.reviewWaits, undefined);

  const quota = poolQuota("claude", usage);
  for (let i = 0; i < 4; i++) await slots.reserve("claude", "ux-review", quota, `ux-${i}`);
  await assert.rejects(slots.reserve("claude", "ux-review", quota), /reserved/);
  const mixed = hit("ux-review");
  assert.equal(mixed.route.capped, true);
  assert.equal(mixed.reviewWaits.kind, "capped");
  assert.deepEqual(mixed.reviewWaits.reservedOn, ["claude"]);
  assert.deepEqual(mixed.reviewWaits.waitingOn, ["antigravity-cli"]);
  const resets = { claude: "2099-12-31", "antigravity-cli": "2099-12-25" };
  const text = formatReviewWaits({ ...mixed.reviewWaits, resets });
  assert.match(text, /claude temporarily reserved .*headroom/);
  assert.match(text, /antigravity-cli capped until 2099-12-25/);
  assert.doesNotMatch(text, /claude capped|2099-12-31/);

  const only = hit("ux-review", "gemini").reviewWaits;
  assert.equal(only.kind, "capped");
  assert.deepEqual(only.waitingOn, ["codex"]);
  assert.deepEqual(only.reservedOn, ["claude"]);
  const retry = formatReviewWaits({ ...only, resets });
  assert.match(retry, /claude temporarily reserved .*headroom/);
  assert.match(retry, /codex capped/);
  await slots.finish("ux-0");
  assert.equal(hit("ux-review").reviewWaits, undefined);
});

test("a disabled alternative does not hide a temporary UX Review wait or override a hard cap", async () => {
  const profilesPath = join(dir, "ux-disabled.json");
  writeFileSync(profilesPath, JSON.stringify({ providers: { disabled: ["antigravity-cli"] } }));
  const slots = createDispatchSlots();
  await slots.reserve("claude", "ux-review", { usedPct: 94, hard: 95 }, "last-point");
  const hit = caps => roleSpawnProfile("ux-review", {
    ...quotaSnapshot([sample("claude", 94)], [], { profilesPath, role: "ux-review", now: afterReviewResets }),
    profilesPath, slots, caps, writerFamilies: ["codex"],
  }).reviewWaits;
  const waits = hit([]);
  assert.deepEqual(waits.disabledOn, ["antigravity-cli"]);
  assert.deepEqual(waits.reservedOn, ["claude"]);
  assert.deepEqual(waits.waitingOn, []);
  const text = formatReviewWaits(waits);
  assert.match(text, /retry .*when leases finish.*re-enable antigravity-cli/);
  assert.doesNotMatch(text, /waiting will not help|capped until/);
  const manual = hit(["claude"]);
  assert.deepEqual(manual.waitingOn, ["claude"]);
  assert.equal(manual.reservedOn, undefined);
  assert.deepEqual(manual.disabledOn, ["antigravity-cli"]);
});

test("UX Review waits for a running quota canary without a reset hint", async () => {
  const slots = createDispatchSlots();
  await slots.reserve("claude", "ux-review", {}, "probe");
  const profilesPath = join(dir, "ux-canary-disabled.json");
  writeFileSync(profilesPath, JSON.stringify({ providers: { disabled: ["codex"] } }));
  const { reviewWaits } = roleSpawnProfile("ux-review", { slots, directClaude: true, writerFamilies: ["gemini"], profilesPath });
  assert.deepEqual(reviewWaits.waitingOn, []);
  assert.deepEqual(reviewWaits.reservedReasons, { claude: "canary-in-flight" });
  assert.match(formatReviewWaits(reviewWaits), /claude temporarily reserved .*canary in flight.*retry .*canary finishes/);
});

test("one reserved point crosses soft, then release restores the healthy first choice", async () => {
  const slots = createDispatchSlots();
  const first = candidate("first", 69);
  const rows = [first, candidate("second", 15)];
  const pick = () => rankSpill(rows, { slots, role }).chosen;
  assert.equal(pick(), "first");
  await slots.reserve(first.pool, role, first.quota, "first-id");
  assert.equal(pick(), "second");
  await slots.finish("first-id");
  assert.equal(pick(), "first");
  assert.equal(poolQuota(primary, [sample(primary, 5), { id: primary, status: "error" }]).overQuota, true);
  await assert.rejects(slots.reserve("acme", role, { overQuota: true }), /capped/);
});


test("concurrent identical title and cwd use the lease of the actual create", async () => {
  let create;
  const slots = createDispatchSlots();
  const stop = createPlugin({
    startWatcher: false, dispatchSlots: slots, cappedProviders: {},
    usageProviders: poolIds().map(id => sample(id, 10)),
  })({
    before(name, fn) { if (name === "agent.create") create = fn; return () => {}; },
    on() { return () => {}; },
  });
  const dispatch = async () => {
    let settle, token;
    const request = { config: { cwd: dir, title: "Identical worker" }, labels: { role: "worker", profile: "Implement" } };
    await create({ request, onDispatch: (callback, id) => { settle = callback; token = id; } });
    return { settle, token };
  };
  try {
    const [a, b] = await Promise.all([dispatch(), dispatch()]);
    assert.notEqual(a.token, b.token);
    // The created event can arrive before either POST returns.
    await slots.bind(b.token, "runner-b");
    await b.settle("runner-b");
    await slots.finish("runner-b");
    await a.settle("runner-a");
    assert.equal(slots.state(primary, role, true).count, 1);
    await slots.finish("runner-a");
    assert.equal(slots.state(primary, role, true).count, 0);
  } finally { stop(); }
});

test("idea-2728: an aborted dispatch whose agent exists keeps its lease (reconciled by vs.dispatch-lease)", async () => {
  let create;
  const slots = createDispatchSlots();
  const live = [];
  const plugin = createPlugin({
    startWatcher: false, dispatchSlots: slots, cappedProviders: {},
    usageProviders: poolIds().map(id => sample(id, 10)),
  });
  const stop = plugin({
    before(name, fn) { if (name === "agent.create") create = fn; return () => {}; },
    on() { return () => {}; },
  });
  // Solid867 M2: the real facade's filter contract (runner-hooks.mjs agents.list): archived agents only with includeArchived.
  stop.setPaseo({ agents: { list: async (opts) => ({ entries: live.filter(a => opts?.filter?.includeArchived === true || !a.archivedAt).map(agent => ({ agent })) }) } });
  const dispatch = async () => {
    let settle, token;
    const request = { config: { cwd: dir, title: "Raced worker" }, labels: { role: "worker", profile: "Implement" } };
    await create({ request, onDispatch: (callback, id) => { settle = callback; token = id; } });
    return { settle, token };
  };
  try {
    // Race: the create POST failed client-side, but the runner made the agent (it carries the lease label).
    const a = await dispatch();
    assert.ok(a.token);
    live.push({ id: "runner-raced", labels: { "vs.dispatch-lease": a.token } });
    await a.settle();
    assert.equal(slots.state(primary, role, true).count, 1, "the raced agent still holds its slot");
    await slots.finish("runner-raced");
    assert.equal(slots.state(primary, role, true).count, 0);
    // A truly aborted dispatch (no labeled agent, or only an archived one) still releases.
    const b = await dispatch();
    live.push({ id: "runner-gone", archivedAt: "2026-12-27T00:00:00Z", labels: { "vs.dispatch-lease": b.token } });
    await b.settle();
    assert.equal(slots.state(primary, role, true).count, 0);
    // Solid859 M1/M2: an uncertain settlement (the runner took the POST, no reply) with an unreadable roster keeps the slot
    // counted, and the late agent.created bind takes the same lease over (never a second one).
    const c = await dispatch();
    stop.setPaseo({ agents: { list: async () => { throw new Error("roster unreadable"); } } });
    await c.settle(undefined, { uncertain: true });
    assert.equal(slots.state(primary, role, true).count, 1, "uncertain lease still counts");
    await slots.bind(c.token, "runner-late");
    assert.equal(slots.state(primary, role, true).count, 1);
    await slots.finish("runner-late");
    assert.equal(slots.state(primary, role, true).count, 0);
    // A missing (readable roster, no holder) but uncertain settlement also keeps it counted.
    stop.setPaseo({ agents: { list: async () => ({ entries: [] }) } });
    const d = await dispatch();
    await d.settle(undefined, { uncertain: true });
    assert.equal(slots.state(primary, role, true).count, 1);
    // Solid867 M2: an uncertain settlement whose holder is already archived is confirmed (it ran and ended): released, not held.
    // Passes only when the lookup asks the roster for archived agents.
    stop.setPaseo({ agents: { list: async (opts) => ({ entries: live.filter(a => opts?.filter?.includeArchived === true || !a.archivedAt).map(agent => ({ agent })) }) } });
    const e = await dispatch();
    live.push({ id: "runner-archived-holder", archivedAt: "2026-12-27T00:00:00Z", labels: { "vs.dispatch-lease": e.token } });
    await e.settle(undefined, { uncertain: true });
    assert.equal(slots.state(primary, role, true).count, 1, "only d's uncertain lease stays counted; e's archived holder released it");
  } finally { stop(); }
});

test("legacy automatic fallback excludes a top-only candidate on normal and mechanical work", () => {
  const opus = modelRows().find(row => row.spillLast);
  const source = { name: "Source", role, provider: primary, model: route.model };
  const top = { name: "Top fallback", role, provider: opus.pool, model: opus.id };
  const usage = [sample(primary, 100), sample(opus.pool, 1)];
  const normal = resolveProfileWithFailover(source, [source, top], usage, { stakes: "normal" });
  assert.equal(normal.refusal?.code, "NO_ELIGIBLE_POOL");
  assert.equal(normal.spill.exclusions[top.name], "inactive-or-role");
  const mechanical = resolveProfileWithFailover(source, [source, top], usage, { stakes: "mechanical" });
  assert.equal(mechanical.profile.model, DEFAULT_TIER_LADDER[opus.pool].cheap.model);
  assert.equal(resolveProfileWithFailover(source, [source, top], usage, { stakes: "tierA-invariant" }).profile.model, top.model);
});

test("a role pin to an unrestricted active model admits an image request", () => {
  const row = modelRows().find(row => row.status === "active" && !row.modalities);
  const override = { provider: row.pool, model: row.id };
  const hit = roleSpawnProfile(role, { override, modality: "image" });
  assert.equal(hit.profile?.model, row.id);
});

test("a local model prefix is pinned to the canonical model reserved for its lineage pool", async () => {
  const [model, { runner }] = Object.entries(LOCAL_MODEL_ROUTES)[0];
  const row = modelRows().find(row => row.id.startsWith(`${model}/`));
  assert.equal(ROUTE_POOLS[row.pool].modelPrefix, undefined);
  const slots = createDispatchSlots();
  let create;
  const stop = createPlugin({
    startWatcher: false, usageProviders: [sample(row.pool, 10)], dispatchSlots: slots, cappedProviders: {},
  })({
    before(name, fn) { if (name === "agent.create") create = fn; return () => {}; },
    on() { return () => {}; },
  });
  try {
    let settle;
    const request = { config: { cwd: dir, provider: runner, model, title: "Local caller model" }, labels: { role: "worker" } };
    const output = await create({ request, onDispatch: callback => { settle = callback; } });
    assert.equal(output?.config.model, row.id);
    await settle("local-caller");
    assert.equal(slots.state(row.pool, "worker", true).count, 1);
    await slots.finish("local-caller");
  } finally { stop(); }
});

test("a role pin to a text-only model refuses an image request", () => {
  const row = modelRows().find(row => row.status === "active" && row.modalities?.length === 1 && row.modalities.includes("text"));
  const override = { provider: row.pool, model: row.id };
  assert.equal(roleSpawnProfile(role, { stakes: "mechanical", override, modality: "text" }).profile.model, row.id);
  const hit = roleSpawnProfile(role, { stakes: "mechanical", override, modality: "image" });
  assert.equal(hit.profile, null);
  assert.equal(hit.refusal.code, "NO_ELIGIBLE_POOL");
  assert.deepEqual(hit.refusal.exclusions, { [row.pool]: "modality" });
});

test("an unread spill puts spill-last models last and excludes invalid measured margins", () => {
  const last = { pool: "last", row: { spillLast: true } };
  assert.equal(choose([last, { pool: "other" }]), "other");
  for (const [c, opts] of [
    [{ pool: "invalid", margin: NaN }, {}],
    [{ ...candidate("invalid", 50), margin: NaN }, {}],
    [candidate("invalid", 50, NaN), {}],
    [candidate("invalid", 50), { slots: { state: () => ({ count: NaN }) } }],
  ]) {
    const result = rankSpill([c], opts);
    assert.equal(result.pick, undefined);
    assert.equal(result.exclusions.invalid, "reserved");
  }
});

test("final admission rechecks shared-pool role fit after expanding a caller's abbreviated model", async t => {
  const row = modelRows().find(r => r.status === "active" && r.goMonthlyCap &&
    r.bestRoles.some(b => b.stakes === "mid") && !r.bestRoles.some(b => b.role === "review"));
  const model = row.id.slice(0, row.id.lastIndexOf("-"));
  let create;
  const stop = createPlugin({ startWatcher: false, usageProviders: [sample(row.pool, 10)], cappedProviders: {} })({
    before(name, fn) { if (name === "agent.create") create = fn; return () => {}; },
    on() { return () => {}; },
  });
  t.after(stop);
  const scalar = modelRows().find(r => r.id === "gemini-4-carbon");
  for (const role of ["lead", "brainstorm"]) for (const worker of [row, scalar]) {
    const request = {
      config: { cwd: dir, provider: worker.provider, model: worker.id, title: "Coordinator" },
      labels: { role, profile: "Implement", "profile-override": "1" },
    };
    await assert.rejects(create({ request }), {
      code: "NO_ELIGIBLE_POOL", spawnRefused: true, exclusions: { [worker.pool]: "inactive-or-role-tier" },
    });
  }
  for (const profile of ["Review", "UX Review", "Implement"]) {
    const reviewOverride = profile !== "Implement";
    const request = {
      config: { cwd: dir, provider: row.provider, model, title: "Caller model" },
      labels: {
        role: "worker", profile, "profile-override": "1",
        stakes: reviewOverride ? "normal" : "tierA-invariant",
        ...(reviewOverride && { writer: "claude", [OVERRIDE_REASON]: "Exercise pool admission for a Review model pin" }),
      },
    };
    const reviewCaller = reviewOverride ? async () => ({ kind: "owner" }) : undefined;
    await assert.rejects(create({ request, reviewCaller }), {
      code: "NO_ELIGIBLE_POOL", spawnRefused: true, exclusions: { [row.pool]: "inactive-or-role-tier" },
    });
  }
});

test("every caller model form uses the canonical model for final admission and modality", async t => {
  const [pool, { runner, modelPrefix }] = Object.entries(ROUTE_POOLS).find(([id, pool]) => pool.modelPrefix && modelRows().some(row => row.pool === id && isRegionGated(row)));
  const rows = modelRows().filter(row => row.pool === pool);
  const canonical = rows.find(row => !isRegionGated(row) && row.status === "active" && row.modalities?.length === 1 && row.modalities.includes("text"));
  const gated = rows.find(isRegionGated);
  const bare = modelPrefix.replace(/\/$/, "");
  const abbreviated = canonical.id.slice(0, canonical.id.lastIndexOf("-"));
  const forms = [
    ["pool prefix", bare, canonical.id],
    ["region-gated ID", gated.id, gated.id],
    ["abbreviated prefix", abbreviated, canonical.id],
    ["canonical ID", canonical.id, canonical.id],
  ];

  for (const profile of ["profileless", "profile-override"]) {
    const labels = profile === "profileless" ? { role: "worker" }
      : { role: "worker", profile: "Implement", stakes: "mechanical", "profile-override": "1" };
    for (const [form, model, expectedModel] of forms) {
      await t.test(`${profile} / ${form}`, async () => {
        const slots = createDispatchSlots();
        const usage = sample(pool, 100);
        let create;
        const stop = createPlugin({ startWatcher: false, usageProviders: [sample(runner, 10), usage], dispatchSlots: slots, cappedProviders: {} })({
          before(name, fn) { if (name === "agent.create") create = fn; return () => {}; },
          on() { return () => {}; },
        });
        const request = (modality, id = model) => ({
          config: { cwd: dir, provider: runner, model: id, title: "Caller model", modality },
          labels,
        });
        try {
          if (expectedModel === gated.id) {
            for (const modality of ["text", "image"]) {
              await assert.rejects(create({ request: request(modality) }), {
                code: "NO_ELIGIBLE_POOL", reason: "region-blocked", spawnRefused: true,
              });
            }
            return;
          }
          await assert.rejects(create({ request: request("text") }), error => {
            assert.equal(error.code, "NO_ELIGIBLE_POOL");
            assert.equal(error.spawnRefused, true);
            assert.deepEqual(Object.keys(error.exclusions), [pool]);
            return true;
          });

          usage.usedPct = 10;
          for (const id of [model, `${modelPrefix}unknown-model`]) {
            const ineligible = profile !== "profileless" && (id !== model || expectedModel !== canonical.id);
            await assert.rejects(create({ request: request("image", id) }), {
              code: "NO_ELIGIBLE_POOL", spawnRefused: true, exclusions: { [pool]: ineligible ? "inactive-or-role-tier" : "modality" },
            });
          }

          let settle;
          const textRequest = request("text");
          const output = await create({ request: textRequest, onDispatch: callback => { settle = callback; } });
          assert.equal((output ?? textRequest).config.model, expectedModel);
          assert.ok(settle);
          await settle("caller-model");
          const key = profile === "profileless" ? "worker" : role;
          assert.equal(slots.state(pool, key, true).count, 1);
          await slots.finish("caller-model");
          assert.equal(slots.state(pool, key, true).count, 0);
        } finally { stop(); }
      });
    }
  }
});

test("Review spills to each pool until its own reset for a Codex writer", () => {
  const usage = [sample("claude", 96), sample("antigravity-cli", 97), sample("agy-claude", 100), sample("opencode-go", 100)];
  const roles = { ...ROLE_TABLE, ...Object.fromEntries(["review", "ux-review"].map(key => [key, { ...ROLE_TABLE[key], providers: ["claude", "antigravity-cli"] }])) };
  const claudeReset = Date.parse("2026-12-17T07:00:00.000Z");
  for (const role of ["Review", "UX Review"]) {
    const pick = now => roleSpawnProfile(role, {
      roles, profilesPath, now, directClaude: true, writerFamilies: ["codex"],
      ...quotaSnapshot(usage, [], { profilesPath, role, now }),
    });
    assert.equal(pick(claudeReset - 1).route.spill.chosen, "claude");
    assert.equal(pick(claudeReset).route.spill.chosen, "antigravity-cli");
    assert.equal(pick(afterReviewResets).reviewWaits.kind, "capped");
  }
});

test("idea-3109 r2 M1: Implement with capped Codex tail, no measured quota, and Claude marked unread preserves base antigravity-cli selection", () => {
  const r = resolveRoute({ role: "implement", caps: ["codex"], unknown: ["claude"] });
  assert.equal(r.provider, "antigravity-cli");
});

test("idea-3071 L3: rankSpill under pressure prefers a mid-rung candidate with prefersMidRole ahead of compareRoleRank", () => {
  const plain = {
    pool: "pool-a",
    model: "model-plain",
    tier: "mid",
    requestedTier: "mid",
    quota: { usedPct: 30, hard: 95 },
    row: { id: "model-plain", roleScores: { implement: 90 } },
  };
  const preferred = {
    pool: "pool-b",
    model: "model-preferred",
    tier: "mid",
    requestedTier: "mid",
    quota: { usedPct: 30, hard: 95 },
    row: { id: "model-preferred", preferredFor: ["implement"], roleScores: { implement: 70 } },
  };
  // Under spill pressure (source failed), equal owner-chain rank & known headroom: prefersMidRole wins over higher roleScore.
  const hit = rankSpill([failure("source"), plain, preferred], { role: "implement", useOwnerChain: false });
  assert.equal(hit.chosen, "pool-b");
  assert.equal(hit.model, "model-preferred");
  // Outside mid tier (e.g. top), prefersMidRole does not apply and higher roleScore wins.
  const topHit = rankSpill(
    [failure("source"), { ...plain, tier: "top", requestedTier: "top" }, { ...preferred, tier: "top", requestedTier: "top" }],
    { role: "implement", useOwnerChain: false },
  );
  assert.equal(topHit.chosen, "pool-a");
});

test("rn-7c05806bd9fb M2: customOrder preserves next eligible explicit rung over higher headroom while default headroom policy and quota buckets stay intact", async () => {
  const unavailableGemini = failure("antigravity-cli");
  const codexLowerHeadroom = candidate("codex", 55, 95, "gpt-6.2-sol");
  const claudeHigherHeadroom = candidate("claude", 10, 95, "claude-opus-5-6");

  // Explicit customOrder: Gemini unavailable -> picks next eligible explicit rung (codex), not higher-headroom claude.
  assert.equal(
    rankSpill([unavailableGemini, codexLowerHeadroom, claudeHigherHeadroom], {
      role: "lead", useScores: false, useOwnerChain: false, customOrder: true,
    }).chosen,
    "codex",
  );
  // Even if called directly with default useScores/useOwnerChain, customOrder does not let owner-chain/scores override explicit order.
  assert.equal(
    rankSpill([unavailableGemini, codexLowerHeadroom, claudeHigherHeadroom], {
      role: "lead", customOrder: true,
    }).chosen,
    "codex",
  );

  // Default headroom policy (customOrder=false, unranked pools) still picks highest headroom.
  assert.equal(
    rankSpill([unavailableGemini, candidate("less-headroom", 55), candidate("more-headroom", 10)], {
      useScores: false, useOwnerChain: false,
    }).chosen,
    "more-headroom",
  );

  // customOrder still respects soft-cap quota buckets: soft codex yields to healthy claude.
  assert.equal(
    rankSpill([unavailableGemini, candidate("codex", 80, 95, "gpt-6.2-sol"), claudeHigherHeadroom], {
      role: "implement", useScores: false, useOwnerChain: false, customOrder: true,
    }).chosen,
    "claude",
  );
  // When both are in the same soft-cap bucket, customOrder still preserves explicit order (codex over claude).
  assert.equal(
    rankSpill([unavailableGemini, candidate("codex", 85, 95, "gpt-6.2-sol"), candidate("claude", 72, 95, "claude-opus-5-6")], {
      role: "implement", useScores: false, useOwnerChain: false, customOrder: true,
    }).chosen,
    "codex",
  );

  // customOrder still respects hard caps and dispatch-slot reservations.
  const slots = createDispatchSlots();
  await slots.reserve("codex", "implement", { usedPct: 94, hard: 95 }, "codex-last-point");
  assert.equal(
    rankSpill([unavailableGemini, candidate("codex", 94, 95, "gpt-6.2-sol"), claudeHigherHeadroom], {
      role: "implement", useScores: false, useOwnerChain: false, customOrder: true, slots,
    }).chosen,
    "claude",
  );
  await slots.finish("codex-last-point");
});
