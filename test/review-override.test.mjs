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
import { formatReviewOverrideAuth, parseReviewOverrideAuth, reviewOverrideAuthMatches, reviewOverrideGrant } from "../server/route-override.mjs";

const home = process.env.VIBESQUAD_HOME;
const team = "vibesquad";
const lane = "feature";
const cwd = "/home/u/.vibesquad/worktrees/VibeSquad/review-exception";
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
  return { ctx, posts, spawn, create, setPaseo: stop.setPaseo };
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

const directive = `review-override-auth caller=${worker.id} lane=${lane}`;
const hubAgent = { id: hub.id, labels: { role: "lead", team, lane: team } };
// A recorded Codex writer lets the Claude pin exercise the override gates.
const implementer = {
  id: "rn-impl", cwd, provider: "codex", model: "gpt-6.2-sol", status: "idle",
  labels: { role: "worker", profile: "Implement", team, lane },
};
const roster = (...agents) => ({ agents: { list: async () => ({ entries: agents.map(agent => ({ agent })) }) } });
let nextTs = Date.now() - 60_000;
function logDecision(agent, text = directive, ts = new Date(nextTs++).toISOString(), type = "decision") {
  appendFileSync(file, JSON.stringify({ ts, type, agent, lane: team, text, refs: ["fake"] }) + "\n");
  return ts;
}

test("neither historical prose nor an explicit directive from a peer or retired issuer authorizes Review", async t => {
  const { spawn, posts, setPaseo } = rig(t);
  const peers = [
    { id: "rn-feature", labels: { team, lane, role: "lead" } },
    { id: "rn-buddy", labels: { team, lane: team, role: "brainstorm" } },
    { id: "rn-schedule", labels: { team, lane: team, role: "worker" } },
    { id: "rn-former", labels: { team, lane: team, role: "former-lead" } },
    { ...hubAgent, id: "rn-old", title: "(old) Hub" },
    { ...hubAgent, id: "rn-archived", archivedAt: new Date().toISOString() },
    { id: "rn-foreign", labels: { team: "foreign", lane: "foreign", role: "lead" } },
  ];
  setPaseo(roster(hubAgent, ...peers));
  for (const { id } of peers) {
    for (const ref of [logDecision(id, "Approved release"), logDecision(id)]) {
      await assert.rejects(() => spawn({ provider, overrideReason: reason, overrideAuthRef: ref }), refused);
      assert.match(audit().at(-1).text, /review-override=refused .*cause=invalid-decision/);
    }
  }
  assert.equal(posts.length, 0);
});

test("decision must be fresh, independent and explicitly scoped to this caller and lane", async t => {
  const { spawn, posts, setPaseo } = rig(t);
  setPaseo(roster(hubAgent));
  for (const ref of [
    "fake", new Date(nextTs++).toISOString(), logDecision(worker.id), logDecision("rn-unknown"),
    logDecision(hub.id, directive, undefined, "metric"), logDecision(hub.id, "Approved release"),
    logDecision("owner", "Example: " + directive), logDecision(hub.id, directive.replace(worker.id, "rn-other")),
    logDecision(hub.id, directive.replace(lane, "elsewhere")),
    logDecision(hub.id, directive, new Date(Date.now() - 15 * 60_000).toISOString()),
    logDecision("owner", directive, new Date(Date.now() + 60_000).toISOString()),
  ]) {
    await assert.rejects(() => spawn({ provider, overrideReason: reason, overrideAuthRef: ref }), refused);
    assert.match(audit().at(-1).text, /review-override=refused .*cause=invalid-decision/);
  }
  assert.equal(posts.length, 0);
});

// idea-2947: the decision is a typed record; a trailing annotation after ";", " -- " or a newline is ignored.
test("typed record parser: annotations ignored, malformed heads refused", () => {
  const ok = { caller: "rn-1234", lane: "bug-chaser" };
  for (const [text, note] of [
    ["review-override-auth caller=rn-1234 lane=bug-chaser", ""],
    ["review-override-auth caller=rn-1234 lane=bug-chaser; for B delta", "for B delta"],
    ["review-override-auth caller=rn-1234 lane=bug-chaser;for B delta", "for B delta"],
    ["review-override-auth caller=rn-1234 lane=bug-chaser -- owner ok 2:10 PM ET", "owner ok 2:10 PM ET"],
    ["review-override-auth caller=rn-1234 lane=bug-chaser\nsecond line", "second line"],
    ["review-override-auth caller=rn-1234 lane=bug-chaser\r\nsecond line", "second line"],
    ["  review-override-auth  lane=bug-chaser caller=rn-1234 ; x", "x"],
  ]) assert.deepEqual(parseReviewOverrideAuth(text), { ...ok, note }, text);
  for (const text of [
    // caller/lane only inside the annotation
    "review-override-auth; caller=rn-1234 lane=bug-chaser",
    "review-override-auth caller=rn-1234 -- lane=bug-chaser",
    "review-override-auth lane=bug-chaser\ncaller=rn-1234",
    // duplicate or conflicting fields
    "review-override-auth caller=rn-1234 caller=rn-1234 lane=bug-chaser",
    "review-override-auth caller=rn-1234 lane=bug-chaser lane=other",
    "review-override-auth caller=rn-1234 caller=rn-9 lane=bug-chaser",
    // lookalike leading tokens and leading prose
    "review-override-authx caller=rn-1234 lane=bug-chaser",
    "Review-override-auth caller=rn-1234 lane=bug-chaser",
    "review-override-auth: caller=rn-1234 lane=bug-chaser",
    "review_override_auth caller=rn-1234 lane=bug-chaser",
    "review-override-аuth caller=rn-1234 lane=bug-chaser",
    "Example: review-override-auth caller=rn-1234 lane=bug-chaser",
    // unknown keys, extra prose without a separator, malformed values
    "review-override-auth caller=rn-1234 lane=bug-chaser scope=all",
    "review-override-auth caller=rn-1234 lane=bug-chaser for B delta",
    "review-override-auth caller=rn-1234 lane=bug-chaser, for B delta",
    "review-override-auth caller= lane=bug-chaser",
    "review-override-auth caller=rn-1234 lane=bug-chaser=x",
    "review-override-auth caller=\"rn-1234\" lane=bug-chaser",
    "review-override-auth caller=rn-1234",
    "review-override-auth",
    "",
  ]) assert.equal(parseReviewOverrideAuth(text), null, text);
  for (const bad of [undefined, null, 42, {}]) assert.equal(parseReviewOverrideAuth(bad), null);
  // Exact id equality, never a prefix match in either direction.
  const rec = "review-override-auth caller=rn-1234 lane=bug-chaser; note";
  assert.equal(reviewOverrideAuthMatches(rec, "rn-1234", "bug-chaser"), true);
  assert.equal(reviewOverrideAuthMatches(rec, "rn-12345", "bug-chaser"), false);
  assert.equal(reviewOverrideAuthMatches(rec, "rn-123", "bug-chaser"), false);
  assert.equal(reviewOverrideAuthMatches(rec, "rn-1234", "bug"), false);
  assert.equal(reviewOverrideAuthMatches(rec, "rn-1234", "bug-chaser-2"), false);
  assert.equal(reviewOverrideAuthMatches(rec, "rn-1234", ""), false);
  assert.equal(reviewOverrideAuthMatches(rec, "", "bug-chaser"), false);
  // The emitter round-trips and refuses ids the parser would refuse.
  assert.equal(formatReviewOverrideAuth({ ...ok, note: " for B delta " }), "review-override-auth caller=rn-1234 lane=bug-chaser; for B delta");
  assert.equal(formatReviewOverrideAuth(ok), "review-override-auth caller=rn-1234 lane=bug-chaser");
  assert.deepEqual(parseReviewOverrideAuth(formatReviewOverrideAuth({ ...ok, note: "a; b -- c" })), { ...ok, note: "a; b -- c" });
  for (const bad of [{ lane: "x" }, { caller: "rn-1", lane: "a b" }, { caller: "rn-1;x", lane: "y" }, { caller: "rn-1" }]) {
    assert.throws(() => formatReviewOverrideAuth(bad), /invalid (caller|lane) id/);
  }
});

test("an annotated record from the owner authorizes the pin", async t => {
  const { spawn, posts, setPaseo } = rig(t);
  setPaseo(roster(hubAgent, implementer));
  for (const sep of ["; ", " -- ", "\n"]) {
    const ref = logDecision("owner", directive + sep + "for B delta caller=rn-other lane=elsewhere");
    await spawn({ provider, overrideReason: reason, overrideAuthRef: ref });
    assert.match(audit().at(-1).text, /review-override-authorized review-override=authorized caller=rn-w auth=decision/);
    assert.equal(audit().at(-1).reviewOverride.ref, ref);
  }
  assert.equal(posts.length, 3);
});

test("annotated records still need a well-formed head, authority, freshness and the exact caller and lane", async t => {
  const { spawn, posts, setPaseo } = rig(t);
  const peer = { id: "rn-feature", labels: { team, lane, role: "lead" } };
  setPaseo(roster(hubAgent, peer, implementer));
  const note = "; for B delta";
  for (const ref of [
    logDecision("owner", `review-override-auth; caller=${worker.id} lane=${lane}`),
    logDecision("owner", `review-override-auth caller=${worker.id} -- lane=${lane}`),
    logDecision("owner", `review-override-auth caller=${worker.id} caller=${worker.id} lane=${lane}${note}`),
    logDecision("owner", `review-override-auth caller=${worker.id} lane=${lane} lane=elsewhere${note}`),
    logDecision("owner", `review-override-auth caller=${worker.id}x lane=${lane}${note}`),
    logDecision("owner", `review-override-auth caller=rn lane=${lane}${note}`),
    logDecision("owner", `review-override-auth caller=${worker.id} lane=${lane}-2${note}`),
    logDecision("owner", `review-override-authorize caller=${worker.id} lane=${lane}${note}`),
    logDecision("owner", `review-override-auth caller=${worker.id} lane=elsewhere${note}`),
    logDecision(peer.id, directive + note),
    logDecision(worker.id, directive + note),
    logDecision("owner", directive + note, new Date(Date.now() - 15 * 60_000).toISOString()),
    logDecision("owner", directive + note, undefined, "metric"),
  ]) {
    await assert.rejects(() => spawn({ provider, overrideReason: reason, overrideAuthRef: ref }), refused);
    assert.match(audit().at(-1).text, /review-override=refused .*cause=invalid-decision/);
  }
  assert.equal(posts.length, 0);
});

test("a hub authorization fails closed on roster failure, conflict or handoff", async t => {
  const { spawn, posts, setPaseo } = rig(t);
  const overrideAuthRef = logDecision(hub.id);
  const successor = { ...hubAgent, id: "rn-next" };
  const unavailable = { agents: { list: async () => { throw new Error("offline"); } } };
  for (const api of [null, unavailable, roster(hubAgent, successor), roster(successor)]) {
    setPaseo(api);
    await assert.rejects(() => spawn({ provider, overrideReason: reason, overrideAuthRef }), refused);
  }
  assert.equal(posts.length, 0);
});

test("a configured hub replaces the default team lane for decision authority", async t => {
  const teams = join(home, "teams.json");
  const original = readFileSync(teams);
  t.after(() => writeFileSync(teams, original));
  writeFileSync(teams, JSON.stringify({ teams: [{ id: team, lanes: [{ id: team }, { id: lane }, { id: "hq", hub: true }] }] }));
  const { spawn, posts, setPaseo } = rig(t);
  const hq = { id: "rn-hq", labels: { role: "lead", team, lane: "hq" } };
  setPaseo(roster(hubAgent, hq, implementer));
  await assert.rejects(() => spawn({ provider, overrideReason: reason, overrideAuthRef: logDecision(hub.id) }), refused);
  await spawn({ provider, overrideReason: reason, overrideAuthRef: logDecision(hq.id) });
  assert.equal(posts.length, 1);
  assert.match(audit().at(-1).text, /review-override=authorized .*auth=decision/);
});

for (const issuer of ["owner", "you", hub.id]) {
  test(`fresh scoped authorization from ${issuer} permits and audits the CLI pin`, async t => {
    const { spawn, ctx, posts, setPaseo } = rig(t);
    setPaseo(roster(hubAgent, implementer));
    const decision = logDecision(issuer);
    await assert.rejects(() => spawn({ provider, overrideAuthRef: decision }), refused);
    await runAgentVerb("spawn", parseArgs(["--profile", "Review", "--title", "Review test", "--prompt", "check",
      "--provider", provider, "--model", model, "--override-reason", reason, "--override-auth-ref", decision]), ctx);
    assert.equal(posts.length, 1);
    assert.match(posts[0].meta.labels["vs.route"], /review-writer=branch:codex/);
    assert.equal(posts[0].meta.labels["vs.override-auth-ref"], decision);
    assert.equal(posts[0].meta.labels["vs.override-reason"], reason);
    assert.match(audit().at(-1).text, /review-override-authorized review-override=authorized caller=rn-w auth=decision/);
    assert.equal(audit().at(-1).reviewOverride.ref, decision);
  });
}

for (const [auth, record] of [["owner", null], ["overlord", hub]]) {
  test(auth + " requires a reason and cannot bypass writer, Tier A or disabled provider gates", async t => {
    const { spawn, posts, setPaseo } = rig(t, record);
    setPaseo(roster(implementer));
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
  const { spawn, posts, setPaseo } = rig(t);
  setPaseo(roster(implementer));
  const start = audit().length;
  await spawn({});
  await spawn({ profile: "UX Review" });
  await spawn({ profile: "Review - Sonnet" });
  setPaseo(roster());
  await spawn({ profile: "Pre-check", provider });
  assert.equal(posts.length, 4);
  assert.equal(audit().length, start);
});
