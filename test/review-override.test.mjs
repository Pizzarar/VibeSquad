import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, runAgentVerb } from "../cli/vs.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { reviewOverrideGrant } from "../server/route-override.mjs";

const home = process.env.VIBESQUAD_HOME;
const team = "vibesquad";
const lane = "feature";
const cwd = "/projects/VibeSquad/.worktrees/review-exception";
const file = join(home, "teams", team, "log.jsonl");
mkdirSync(join(home, "teams", team), { recursive: true });
writeFileSync(file, "");
writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [{ id: team, lanes: [{ id: team }, { id: lane }] }] }));
const profilesPath = process.env.VIBESQUAD_PROFILES_PATH = join(home, "profiles.json");
const profiles = { profiles: DEFAULT_PACK_PROFILES };
writeFileSync(profilesPath, JSON.stringify(profiles));
const refused = { code: "REVIEW_OVERRIDE_UNAUTHORIZED", status: 403 };
const reason = "Independent second pass";
const provider = "claude";
const model = "claude-sonnet-5-5";
const worker = { id: "rn-w", role: "worker", lane, team };
const hub = { id: "rn-h", role: "lead", lane: team, team, overlord: true };
const base = { title: "Rev", profile: "Review", prompt: "Check change" };
const audit = () => readFileSync(file, "utf8").split("\n").filter(Boolean).map(JSON.parse)
  .filter(row => row.type === "metric" && row.text.startsWith("review-override-"));

// Real MCP -> backend -> before hook. Fake only runner I/O, including its
// token-verified identity. No request body fields populate reviewCaller.
function rig(t, record = worker) {
  const handlers = new Map();
  let now = 0;
  const stop = createPlugin({
    startWatcher: false, log() {}, cappedProviders: {}, usageProviders: [],
    dispatchSlots: createDispatchSlots({ clock: () => now, ttlMs: 1 }),
  })({
    before: (name, fn) => (handlers.set(name, fn), () => {}),
    on: () => () => {},
  });
  t.after(() => stop());
  const caller = record ? { id: record.id, token: "test" } : null;
  const posts = [];
  const backend = new RunnerBackend({
    client: {
      requireRunning: async () => { now += 10; },
      verifyAgent: async credentials => { assert.deepEqual(credentials, caller); return record; },
      request: async (method, route, body) => {
        assert.equal(route, "/agents");
        posts.push(body);
        return { id: "rn-" + posts.length };
      },
    },
    hooks: { before: (name, payload) => handlers.get(name)(payload) },
  });
  backend.fetchAgent = async id => ({ agent: { id, ...posts.at(-1), labels: posts.at(-1).meta.labels } });
  backend.refreshLaneWhosHere = async () => {};
  const create = req => backend.createAgent({ ...req, caller });
  const ctx = createContext({
    env: {}, cwd, exp14: false,
    identity: { team, lane, ...(caller && { agentId: caller.id, token: caller.token }) },
    loadProfiles: async () => DEFAULT_PACK_PROFILES,
    withBackend: async (_, fn) => fn({ createAgent: create, verifyAgent: async () => record }),
    writeLog: async () => {},
  });
  const spawn = opts => callTool(ctx, "spawn_worker", { ...base, ...opts });
  return { ctx, posts, spawn, create };
}

test("no identity, wrong Squad, non-lead and fake authority fail closed", async () => {
  for (const caller of [null, { ...hub, team: "other" }, { ...worker, overlord: true }, { ...worker, role: "owner" }]) {
    assert.equal((await reviewOverrideGrant({ caller, team, reason })).cause, "missing-auth");
  }
});

test("Review, UX and legacy pins are refused and counted exactly once per attempt", async t => {
  const { spawn, create, posts } = rig(t);
  const attempts = [
    () => spawn({ provider }),
    () => create({ config: { cwd, profile: "Pre-check", provider, model }, labels: { team, lane, profile: "Review", "vs.profile-derived": "provider,model" } }),
    () => create({ config: { cwd, provider, model }, labels: { team, lane, profile: "Review", "vs.profile-derived": "provider,model", "profile-override": "1" } }),
    () => spawn({ model }),
    () => spawn({ model: "claude-opus-5-5" }),
    () => spawn({ profile: "UX Review", labels: { "vs.route-override": "provider=claude" } }),
    () => spawn({ profile: "Review - Sonnet", labels: { "vs.provider-pin": "1" } }),
    () => spawn({ model, overrideReason: reason, labels: { "vs.parent": "owner", overlord: "true" } }),
    ...[{ provider }, { model }, { provider: provider + "/" + model }].map(config =>
      () => create({ config: { cwd, ...config }, labels: { team, lane, profile: "Review" } })),
    ...[{ VS_ROUTE_OVERRIDE: "provider=claude" }, { VS_PROVIDER_PIN: "1" }, { VS_PROFILE_OVERRIDE: "1" }].map(env =>
      () => create({ config: { cwd }, env: { VS_PROFILE: "UX Review", VS_TEAM: team, ...env } })),
  ];
  const start = audit().length;
  for (const attempt of attempts) await assert.rejects(attempt, refused);
  assert.equal(posts.length, 0);
  const rows = audit().slice(start);
  assert.equal(rows.length, attempts.length);
  for (const row of rows) assert.match(row.text, /review-override=refused caller=rn-w cause=missing-(reason|auth)/);
});

test("only an independent decision timestamp in this Squad authorizes the CLI pin", async t => {
  const { spawn, ctx, posts } = rig(t);
  const decision = "2026-12-11T01:02:03.456Z";
  const other = "2026-12-11T01:02:03.457Z";
  const self = "2026-12-11T01:02:03.458Z";
  for (const [ts, type, agent] of [[other, "metric", hub.id], [self, "decision", worker.id], [decision, "decision", hub.id]]) {
    appendFileSync(file, JSON.stringify({ ts, type, agent, lane, text: "Authorize Review exception", refs: ["fake"] }) + "\n");
  }
  for (const ref of ["fake", other, self, "2026-12-11T01:02:03.459Z"]) {
    await assert.rejects(() => spawn({ provider, overrideReason: reason, overrideAuthRef: ref }), refused);
    assert.match(audit().at(-1).text, /review-override=refused .*cause=invalid-decision/);
  }
  await assert.rejects(() => spawn({ provider, overrideAuthRef: decision }), refused);
  await runAgentVerb("spawn", parseArgs(["--profile", "Review", "--title", "Review test", "--prompt", "check",
    "--provider", provider, "--model", model, "--override-reason", reason, "--override-auth-ref", decision]), ctx);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].meta.labels["vs.override-auth-ref"], decision);
  assert.equal(posts[0].meta.labels["vs.override-reason"], reason);
  assert.match(audit().at(-1).text, /review-override-authorized review-override=authorized caller=rn-w auth=decision/);
  assert.equal(audit().at(-1).reviewOverride.ref, decision);
});

for (const [auth, record] of [["owner", null], ["overlord", hub]]) {
  test(auth + " requires a reason and cannot bypass writer, Tier A or disabled provider gates", async t => {
    const { spawn, posts } = rig(t, record);
    await assert.rejects(() => spawn({ provider, overrideReason: "   " }), refused);
    assert.match(audit().at(-1).text, /review-override=refused .*cause=missing-reason/);
    await spawn({ provider, model, overrideReason: reason });
    const entry = audit().at(-1);
    assert.match(entry.text, /review-override-authorized review-override=authorized/);
    assert.deepEqual(entry.reviewOverride, { auth, caller: record?.id || "owner", reason, ref: "", cause: "", provider, model });
    assert.equal(posts[0].model, model);
    await assert.rejects(() => spawn({ provider, model, overrideReason: reason, labels: { writer: provider } }),
      { code: "REVIEW_WAITS_WRITER_FAMILY" });
    await assert.rejects(() => spawn({ model: "claude-opus-5-5", overrideReason: reason }), { code: "OPUS_REVIEW_TIERA_ONLY" });
    assert.equal(posts.length, 1);
    try {
      writeFileSync(profilesPath, JSON.stringify({ ...profiles, providers: { disabled: [provider] } }));
      // Legacy disabled lists hop before launch. Explicit off modes refuse.
      await spawn({ provider, overrideReason: reason });
      assert.notEqual(posts.at(-1).provider, provider);
      writeFileSync(profilesPath, JSON.stringify({ ...profiles, providers: { modes: { [provider]: "off" } } }));
      await assert.rejects(() => spawn({ provider, overrideReason: reason }), /disabled|off/i);
    } finally { writeFileSync(profilesPath, JSON.stringify(profiles)); }
    assert.equal(posts.length, 2);
  });
}

test("ordinary Review and non-review pins do not need grants or emit override events", async t => {
  const { spawn, posts } = rig(t);
  const start = audit().length;
  await spawn({});
  await spawn({ profile: "UX Review" });
  await spawn({ profile: "Review - Sonnet" });
  await spawn({ profile: "Pre-check", provider });
  assert.equal(posts.length, 4);
  assert.equal(audit().length, start);
});
