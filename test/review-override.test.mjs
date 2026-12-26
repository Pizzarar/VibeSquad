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
import { UNASSIGNED_TEAM_ID } from "../server/identity.mjs";
import { formatReviewOverrideAuth, matchReviewOverrideAuth, parseReviewOverrideAuth, reviewOverrideAuthMatches, reviewOverrideGrant } from "../server/route-override.mjs";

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
function logDecision(agent, text = directive, ts = new Date(nextTs++).toISOString(), type = "decision", authority) {
  const reviewOverrideAuthority = authority !== undefined
    ? authority
    : (type === "decision" ? (String(agent).startsWith("rn-") ? "overlord" : "owner") : undefined);
  appendFileSync(file, JSON.stringify({
    ts, type, agent, lane: team, text, refs: ["fake"],
    ...(reviewOverrideAuthority ? { reviewOverrideAuthority } : {}),
  }) + "\n");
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
    // idea-3382: the owner's / Overlord's own grant authorizes an Opus pin at normal stakes; a blank reason still refuses.
    await assert.rejects(() => spawn({ model: "claude-opus-5-5", overrideReason: " " }), refused);
    await spawn({ model: "claude-opus-5-5", overrideReason: reason });
    assert.equal(posts.at(-1).model, "claude-opus-5-5");
    assert.equal(posts.length, 2);
    try {
      writeFileSync(profilesPath, JSON.stringify({ ...profiles, providers: { disabled: [provider] } }));
      // Legacy disabled lists hop before launch. Explicit off modes refuse.
      await spawn({ provider, overrideReason: reason });
      assert.notEqual(posts.at(-1).provider, provider);
      writeFileSync(profilesPath, JSON.stringify({ ...profiles, providers: { modes: { [provider]: "off" } } }));
      await assert.rejects(() => spawn({ provider, overrideReason: reason }), /disabled|off/i);
    } finally { writeFileSync(profilesPath, JSON.stringify(profiles)); }
    assert.equal(posts.length, 3);
  });
}

// idea-3382: an Opus/Fable Review pin below tierA runs only on the hook's own grant (spawn_worker -> runner -> hook path).
test("idea-3382: a caller-bound decision authorizes an Opus/Fable Review pin at normal stakes; missing, stale or foreign refs refuse", async t => {
  const { spawn, posts, setPaseo } = rig(t);
  setPaseo(roster(hubAgent, implementer));
  for (const opus of ["claude-opus-5-5", "claude-fable-5-2"]) {
    // No authority at all: the grant refuses before any Tier A rule is read.
    await assert.rejects(() => spawn({ model: opus, overrideReason: reason }), refused);
    for (const ref of [
      logDecision(hub.id, directive.replace(worker.id, "rn-other")),
      logDecision(hub.id, directive.replace(lane, "elsewhere")),
      logDecision(hub.id, directive, new Date(Date.now() - 15 * 60_000).toISOString()),
      logDecision(worker.id),
    ]) {
      await assert.rejects(() => spawn({ model: opus, overrideReason: reason, overrideAuthRef: ref }), refused);
    }
    // A forged reviewer stamp or route label from the caller grants nothing.
    await assert.rejects(() => spawn({ model: opus, overrideReason: reason, labels: { "vs.claude-cross": "reviewer=opus mode=cross branch=x" } }), refused);
    assert.equal(posts.length, 0);
  }
  const ref = logDecision(hub.id);
  await spawn({ model: "claude-opus-5-5", overrideReason: reason, overrideAuthRef: ref });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].model, "claude-opus-5-5");
  assert.match(audit().at(-1).text, /review-override=authorized .*auth=decision/);
});

// idea-3382: a standing window bound to another model never lets an Opus pin through below tierA.
test("idea-3382: a standing window grant covers only its own model for an Opus pin", async t => {
  const bkLane = "bk-3382";
  const teamsPath = join(home, "teams.json");
  const originalTeams = readFileSync(teamsPath);
  t.after(() => writeFileSync(teamsPath, originalTeams));
  writeFileSync(teamsPath, JSON.stringify({ teams: [{ id: team, lanes: [{ id: team }, { id: lane }, { id: bkLane }] }] }));
  const bk = { id: "rn-bk-3382", role: "lead", lane: bkLane, team };
  const { create, posts, setPaseo } = rig(t, bk);
  setPaseo(roster(hubAgent, { ...implementer, labels: { ...implementer.labels, lane: bkLane } }));
  const now = Date.now();
  const until = new Date(now + 4 * 60 * 60_000).toISOString();
  const sonnetWin = logDecision(hub.id, `review-override-auth lanes=bk-* until=${until} model=${model}`, new Date(now - 60_000).toISOString());
  const opusWin = logDecision(hub.id, `review-override-auth lanes=bk-* until=${until} model=claude-opus-5-5`, new Date(now - 30_000).toISOString());
  const pin = (ref) => create({
    config: { cwd, provider, model: "claude-opus-5-5" },
    labels: { team, lane: bkLane, profile: "Review", "vs.route-override": `provider=${provider} model=claude-opus-5-5`,
      "vs.override-reason": reason, "vs.override-auth-ref": ref },
  });
  await assert.rejects(() => pin(sonnetWin), refused);
  assert.equal(posts.length, 0);
  await pin(opusWin);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].model, "claude-opus-5-5");
});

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

// idea-2992: standing, lane-scoped, time-windowed review-override-auth records.
test("idea-2992: standing window parser and formatter enforce literal prefix* glob, ISO UTC and optional model", async () => {
  const mod = await import("../server/route-override.mjs");
  assert.equal(typeof mod.formatReviewOverrideWindowAuth, "function", "formatReviewOverrideWindowAuth exported");
  assert.equal(typeof mod.resolveOverrideUntil, "function", "resolveOverrideUntil exported");
  assert.equal(typeof mod.reviewOverrideLaneMatches, "function", "reviewOverrideLaneMatches exported");
  const until = "2026-12-20T12:00:00.000Z";
  for (const [text, expected] of [
    [`review-override-auth lanes=bk-* until=${until}`, { lanes: "bk-*", until, model: "", note: "" }],
    [`review-override-auth lanes=bk-* until=2026-12-20T12:00:00Z; bake-off`, { lanes: "bk-*", until: "2026-12-20T12:00:00Z", model: "", note: "bake-off" }],
    [`review-override-auth lanes=bk-* until=${until} model=gpt-6.2-sol; bake-off`, { lanes: "bk-*", until, model: "gpt-6.2-sol", note: "bake-off" }],
    [`review-override-auth model=gpt-6.2-sol until=${until} lanes=bk-* -- note`, { lanes: "bk-*", until, model: "gpt-6.2-sol", note: "note" }],
    [`review-override-auth lanes=bk-* until=${until} model=opencode/foo-1\nline2`, { lanes: "bk-*", until, model: "opencode/foo-1", note: "line2" }],
  ]) assert.deepEqual(parseReviewOverrideAuth(text), expected, text);

  // Malformed heads, bare-* globs, non-UTC timestamps, mixed forms refused.
  for (const text of [
    `review-override-auth lanes=* until=${until}`,
    `review-override-auth lanes=** until=${until}`,
    `review-override-auth lanes=bk-*-t1 until=${until}`,
    `review-override-auth lanes=bk-a-t1 until=${until}`,
    `review-override-auth lanes=-* until=${until}`,
    `review-override-auth lanes=bk-* until=2026-12-20T12:00:00+00:00`,
    `review-override-auth lanes=bk-* until=2026-02-30T12:00:00Z`,
    `review-override-auth lanes=bk-* until=not-a-date`,
    `review-override-auth lanes=bk-* until=${until} model=`,
    `review-override-auth lanes=bk-* until=${until} caller=rn-1`,
    `review-override-auth caller=rn-1 lane=bk-a-t1 until=${until}`,
    `review-override-auth caller=rn-1 lane=bk-a-t1 model=gpt-6.2-sol`,
    `review-override-auth lanes=bk-* lanes=bk-* until=${until}`,
    `review-override-auth lanes=bk-* -- until=${until}`,
  ]) assert.equal(parseReviewOverrideAuth(text), null, text);

  assert.equal(mod.reviewOverrideLaneMatches("bk-*", "bk-a-t1"), true);
  assert.equal(mod.reviewOverrideLaneMatches("bk-*", "bk-"), true);
  assert.equal(mod.reviewOverrideLaneMatches("bk-*", "bk"), false);
  assert.equal(mod.reviewOverrideLaneMatches("bk-*", "other"), false);
  assert.equal(mod.reviewOverrideLaneMatches("*", "bk-a-t1"), false);
  assert.equal(mod.reviewOverrideLaneMatches("bk-*", ""), false);

  assert.equal(
    mod.formatReviewOverrideWindowAuth({ lanes: "bk-*", until, model: "gpt-6.2-sol", note: "bake-off" }),
    `review-override-auth lanes=bk-* until=${until} model=gpt-6.2-sol; bake-off`,
  );
  assert.equal(
    mod.formatReviewOverrideWindowAuth({ lanes: "bk-*", until }),
    `review-override-auth lanes=bk-* until=${until}`,
  );
  for (const bad of [
    { lanes: "*", until },
    { lanes: "bk-a-t1", until },
    { lanes: "bk-*", until: "bad" },
    { lanes: "bk-*", until, model: "bad model" },
  ]) assert.throws(() => mod.formatReviewOverrideWindowAuth(bad));

  const t0 = Date.parse("2026-12-20T00:00:00.000Z");
  assert.equal(mod.resolveOverrideUntil("+4h", t0), "2026-12-20T04:00:00.000Z");
  assert.equal(mod.resolveOverrideUntil("+30m", t0), "2026-12-20T00:30:00.000Z");
  assert.equal(mod.resolveOverrideUntil("+12h", t0), "2026-12-20T12:00:00.000Z");
  assert.equal(mod.resolveOverrideUntil("2026-12-20T06:00:00Z", t0), "2026-12-20T06:00:00.000Z");
  for (const bad of ["+13h", "+721m", "+0h", "-1h", "2026-12-19T23:59:59Z", "2026-12-20T12:00:01Z", "2026-12-20T06:00:00+00:00", "soon"]) {
    assert.throws(() => mod.resolveOverrideUntil(bad, t0), /until|window/i, bad);
  }
});

test("idea-2992: standing window authorizes matching lane/model, logs caller+lane+ref, and enforces all security invariants", async t => {
  const bkLane = "bk-a-t1";
  const otherLane = "other-lane";
  const teamsPath = join(home, "teams.json");
  const originalTeams = readFileSync(teamsPath);
  t.after(() => writeFileSync(teamsPath, originalTeams));
  writeFileSync(teamsPath, JSON.stringify({
    teams: [{ id: team, lanes: [{ id: team }, { id: lane }, { id: bkLane }, { id: otherLane }] }],
  }));

  const bkWorker = { id: "rn-bk-lead", role: "lead", lane: bkLane, team };
  const otherWorker = { id: "rn-other-lead", role: "lead", lane: otherLane, team };
  const bkImpl = { ...implementer, id: "rn-bk-impl", labels: { ...implementer.labels, lane: bkLane } };
  const { spawn, posts, setPaseo } = rig(t, bkWorker);
  const { spawn: spawnOther, posts: postsOther, setPaseo: setPaseoOther } = rig(t, otherWorker);
  const peer = { id: "rn-bk-peer", labels: { team, lane: bkLane, role: "lead" } };
  const api = roster(hubAgent, peer, bkImpl, { ...bkWorker, labels: { team, lane: bkLane, role: "lead" } });
  setPaseo(api);
  setPaseoOther(api);

  const now = Date.now();
  const issued2hAgo = new Date(now - 2 * 60 * 60_000).toISOString();
  const until4hFromNow = new Date(now + 4 * 60 * 60_000).toISOString();
  const validWindow = `review-override-auth lanes=bk-* until=${until4hFromNow} model=${model}; bake-off`;
  const validAnyModel = `review-override-auth lanes=bk-* until=${until4hFromNow}; any model`;

  // 1. Valid standing window (>15 min old, still within 12h cap and before until) from hub authorizes matching lane + model.
  const refHub = logDecision(hub.id, validWindow, issued2hAgo);
  await spawn({ provider, model, overrideReason: reason, overrideAuthRef: refHub, labels: { lane: bkLane } });
  assert.equal(posts.length, 1);
  const row1 = audit().at(-1);
  assert.match(row1.text, new RegExp(`review-override-authorized review-override=authorized caller=${bkWorker.id} auth=decision-window ref=${refHub.replace(/\./g, "\\.")} lane=${bkLane}`));
  assert.equal(row1.lane, bkLane);
  assert.equal(row1.reviewOverride.caller, bkWorker.id);
  assert.equal(row1.reviewOverride.ref, refHub);

  // 2. Valid standing window without model= from owner authorizes provider-only pin.
  const refOwner = logDecision("owner", validAnyModel, new Date(now - 30 * 60_000).toISOString());
  await spawn({ provider, overrideReason: reason, overrideAuthRef: refOwner, labels: { lane: bkLane } });
  assert.equal(posts.length, 2);
  assert.match(audit().at(-1).text, /auth=decision-window/);

  // 3. Standing window still requires overrideReason.
  await assert.rejects(() => spawn({ provider, model, overrideAuthRef: refHub, labels: { lane: bkLane } }), refused);

  // 4. Expired window refused (now >= until).
  const refExpired = logDecision(hub.id, `review-override-auth lanes=bk-* until=${new Date(now - 1000).toISOString()} model=${model}`, new Date(now - 2 * 60 * 60_000 + 1).toISOString());
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refExpired, labels: { lane: bkLane } }), refused);

  // 5. Window > 12h cap refused (even if now < until and until - now < 12h).
  const issued10hAgo = new Date(now - 10 * 60 * 60_000).toISOString();
  const until3hFromNow = new Date(now + 3 * 60 * 60_000).toISOString(); // 13h total window
  const refOverCap = logDecision("owner", `review-override-auth lanes=bk-* until=${until3hFromNow} model=${model}`, issued10hAgo);
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refOverCap, labels: { lane: bkLane } }), refused);
  const refOverCapFresh = logDecision("owner", `review-override-auth lanes=bk-* until=${new Date(now + 13 * 60 * 60_000).toISOString()}`, new Date(now - 1001).toISOString());
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refOverCapFresh, labels: { lane: bkLane } }), refused);

  // 6. Non-authority issuer (lane lead, caller itself) refused.
  const refPeer = logDecision(peer.id, validWindow, new Date(now - 1002).toISOString());
  const refSelf = logDecision(bkWorker.id, validWindow, new Date(now - 1003).toISOString());
  for (const ref of [refPeer, refSelf]) {
    await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: ref, labels: { lane: bkLane } }), refused);
  }

  // 7. Lane outside glob refused.
  await assert.rejects(() => spawnOther({ provider, model, overrideReason: reason, overrideAuthRef: refHub, labels: { lane: otherLane } }), refused);
  assert.equal(postsOther.length, 0);

  // 8. Bare-* glob refused.
  const refBareStar = logDecision("owner", `review-override-auth lanes=* until=${until4hFromNow}`, new Date(now - 2000).toISOString());
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refBareStar, labels: { lane: bkLane } }), refused);

  // 9. Model mismatch refused (different model AND provider-only pin when model= is set).
  await assert.rejects(() => spawn({ provider, model: "claude-opus-5-5", overrideReason: reason, overrideAuthRef: refHub, labels: { lane: bkLane } }), refused);
  await assert.rejects(() => spawn({ provider, overrideReason: reason, overrideAuthRef: refHub, labels: { lane: bkLane } }), refused);

  // 10. Forged text in a non-decision log entry refused.
  for (const badType of ["metric", "done", "blocker", "handoff"]) {
    const refForged = logDecision("owner", validWindow, new Date(nextTs++).toISOString(), badType);
    await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refForged, labels: { lane: bkLane } }), refused);
  }

  // 11. Old caller-bound 15-min form still works and still expires at 15 min.
  const oldRef = logDecision(hub.id, `review-override-auth caller=${bkWorker.id} lane=${bkLane}`, new Date(now - 5 * 60_000).toISOString());
  await spawn({ provider, model, overrideReason: reason, overrideAuthRef: oldRef, labels: { lane: bkLane } });
  assert.equal(posts.length, 3);
  assert.match(audit().at(-1).text, /auth=decision ref=/);
  const oldExpired = logDecision(hub.id, `review-override-auth caller=${bkWorker.id} lane=${bkLane}`, new Date(now - 20 * 60_000).toISOString());
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: oldExpired, labels: { lane: bkLane } }), refused);
});

// H1: non-overlord caller cannot spoof labels.lane to match a standing window or caller-bound grant for another lane.
test("idea-2992 H1: override check and audit bind to the runner-assigned (verified) lane, not spoofed request lane", async t => {
  const bkLane = "bk-a-t1";
  const otherLane = "other-lane";
  const teamsPath = join(home, "teams.json");
  const originalTeams = readFileSync(teamsPath);
  t.after(() => writeFileSync(teamsPath, originalTeams));
  writeFileSync(teamsPath, JSON.stringify({
    teams: [{ id: team, lanes: [{ id: team }, { id: lane }, { id: bkLane }, { id: otherLane }] }],
  }));

  const otherCaller = { id: "rn-other-h1", role: "lead", lane: otherLane, team };
  const { create: createOther, posts: postsOther, setPaseo } = rig(t, otherCaller);
  setPaseo(roster(hubAgent, implementer));

  const now = Date.now();
  const until4h = new Date(now + 4 * 60 * 60_000).toISOString();
  const winRef = logDecision(hub.id, `review-override-auth lanes=bk-* until=${until4h} model=${model}; bake-off`, new Date(now - 60_000).toISOString());
  const callerRef = logDecision(hub.id, `review-override-auth caller=${otherCaller.id} lane=${bkLane}`, new Date(now - 60_000).toISOString());

  // Non-overlord on otherLane passes spoofed labels.lane = bkLane: runner would assign otherLane, so both forms must refuse
  // and the audit record must log the verified lane (otherLane), never the spoofed bkLane.
  await assert.rejects(
    () => createOther({
      config: { cwd, provider, model },
      labels: { team, lane: bkLane, profile: "Review", "vs.override-reason": reason, "vs.override-auth-ref": winRef },
    }),
    refused,
  );
  const winAudit = audit().at(-1);
  assert.equal(winAudit.lane, otherLane);
  assert.match(winAudit.text, new RegExp(`lane=${otherLane}\\b`));

  await assert.rejects(
    () => createOther({
      config: { cwd, provider, model },
      labels: { team, lane: bkLane, profile: "Review", "vs.override-reason": reason, "vs.override-auth-ref": callerRef },
    }),
    refused,
  );
  const callerAudit = audit().at(-1);
  assert.equal(callerAudit.lane, otherLane);
  assert.match(callerAudit.text, new RegExp(`lane=${otherLane}\\b`));
  assert.equal(postsOther.length, 0);
});

// H2: standing window model= must require an explicit model pin and verify the FINAL resolved launch model.
test("idea-2992 H2: standing window model= refuses when routing drops foreign model or hops to another model", async t => {
  const bkLane = "bk-a-t2";
  const teamsPath = join(home, "teams.json");
  const originalTeams = readFileSync(teamsPath);
  t.after(() => writeFileSync(teamsPath, originalTeams));
  writeFileSync(teamsPath, JSON.stringify({
    teams: [{ id: team, lanes: [{ id: team }, { id: lane }, { id: bkLane }] }],
  }));

  const bkCaller = { id: "rn-bk-h2", role: "lead", lane: bkLane, team };
  const claudeImpl = {
    id: "rn-claude-impl-h2", cwd, provider: "claude", model: "claude-sonnet-5-5", status: "idle",
    labels: { role: "worker", profile: "Implement", team, lane: bkLane },
  };
  const { spawn, posts, setPaseo } = rig(t, bkCaller);
  setPaseo(roster(hubAgent, claudeImpl));

  const now = Date.now();
  const until4h = new Date(now + 4 * 60 * 60_000).toISOString();
  const winRef = logDecision(hub.id, `review-override-auth lanes=bk-* until=${until4h} model=${model}; bake-off`, new Date(now - 60_000).toISOString());

  // 1. Foreign model (codex + claude-sonnet-5-5): spawn-route drops claude-sonnet-5-5 and picks codex's rung (gpt-6.2-sol).
  // Final launch model != claude-sonnet-5-5, so it must be refused.
  await assert.rejects(
    () => spawn({ provider: "codex", model, overrideReason: reason, overrideAuthRef: winRef, labels: { lane: bkLane } }),
    refused,
  );
  assert.match(audit().at(-1).text, /review-override=refused .*cause=invalid-decision/);
  assert.equal(posts.length, 0);

  // 2. Disabled provider hop: claude disabled -> hops to antigravity-cli/gemini-4-neon, mismatching grant model=.
  setPaseo(roster(hubAgent, implementer));
  try {
    writeFileSync(profilesPath, JSON.stringify({ ...profiles, providers: { disabled: [provider] } }));
    await assert.rejects(
      () => spawn({ provider, model, overrideReason: reason, overrideAuthRef: winRef, labels: { lane: bkLane } }),
      refused,
    );
    assert.match(audit().at(-1).text, /review-override=refused .*cause=invalid-decision/);
  } finally {
    writeFileSync(profilesPath, JSON.stringify(profiles));
  }
  assert.equal(posts.length, 0);

  // 3. Matching explicit pin whose final resolved launch model equals model= still succeeds.
  await spawn({ provider, model, overrideReason: reason, overrideAuthRef: winRef, labels: { lane: bkLane } });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].model, model);
  assert.match(audit().at(-1).text, /review-override=authorized .*auth=decision-window/);
});

// M1: redemption requires BOTH the write-time authority stamp on the log row AND the live issuer check.
test("idea-2992 M1: unstamped decision written before promotion to Overlord is refused even after promotion", async t => {
  const { spawn, posts, setPaseo } = rig(t);
  setPaseo(roster(hubAgent, implementer));
  const now = Date.now();
  const until4h = new Date(now + 4 * 60 * 60_000).toISOString();
  const winText = `review-override-auth lanes=feat* until=${until4h} model=${model}; promo-test`;

  // Write raw unstamped rows (simulating an ordinary lead who wrote the decision before becoming Overlord).
  const tsWin = new Date(nextTs++).toISOString();
  appendFileSync(file, JSON.stringify({ ts: tsWin, type: "decision", agent: hub.id, lane: team, text: winText, refs: [] }) + "\n");
  const tsCaller = new Date(nextTs++).toISOString();
  appendFileSync(file, JSON.stringify({ ts: tsCaller, type: "decision", agent: hub.id, lane: team, text: directive, refs: [] }) + "\n");
  const tsOwnerUnstamped = new Date(nextTs++).toISOString();
  appendFileSync(file, JSON.stringify({ ts: tsOwnerUnstamped, type: "decision", agent: "owner", lane: team, text: directive, refs: [] }) + "\n");
  // Wrong stamp kind (owner stamp on rn-* issuer, overlord stamp on owner issuer).
  const tsWrongKind1 = new Date(nextTs++).toISOString();
  appendFileSync(file, JSON.stringify({ ts: tsWrongKind1, type: "decision", agent: hub.id, lane: team, text: directive, refs: [], reviewOverrideAuthority: "owner" }) + "\n");
  const tsWrongKind2 = new Date(nextTs++).toISOString();
  appendFileSync(file, JSON.stringify({ ts: tsWrongKind2, type: "decision", agent: "owner", lane: team, text: directive, refs: [], reviewOverrideAuthority: "overlord" }) + "\n");

  for (const ref of [tsWin, tsCaller, tsOwnerUnstamped, tsWrongKind1, tsWrongKind2]) {
    await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: ref }), refused);
    assert.match(audit().at(-1).text, /review-override=refused .*cause=invalid-decision/);
  }
  assert.equal(posts.length, 0);
});

// M2: appendVsLogEntry must validate the full auth record before storage, refuse if its auth head exceeds 240 chars,
// and only ever truncate the trailing annotation (never dropping model= or other auth fields).
test("idea-2992 M2: log writer refuses overlong auth head and only truncates trailing note", async () => {
  const { appendVsLogEntry } = await import("../server/brainstorm.mjs");
  const until = "2026-12-20T12:00:00.000Z";
  // Auth head > 240 chars where slicing at 240 would cut off model=claude-sonnet-5-5 and leave a valid unrestricted window!
  const longPrefix = "bk-" + "a".repeat(185) + "*";
  const overlongHead = `review-override-auth lanes=${longPrefix} until=${until} model=${model}`;
  assert.ok(overlongHead.length > 240, `expected >240, got ${overlongHead.length}`);
  assert.throws(
    () => appendVsLogEntry({ teamId: team, laneId: team, agent: "owner", type: "decision", text: overlongHead, reviewOverrideAuthority: "owner" }),
    /review-override-auth|240|exceeds/i,
  );

  // Auth head <= 240 chars with an overlong `; note`: succeeds and preserves exact auth fields while truncating only the note.
  const longNote = "x".repeat(300);
  const withLongNote = `review-override-auth lanes=bk-* until=${until} model=${model}; ${longNote}`;
  const { entry } = appendVsLogEntry({ teamId: team, laneId: team, agent: "owner", type: "decision", text: withLongNote, reviewOverrideAuthority: "owner" });
  assert.ok(entry.text.length <= 240);
  const parsed = parseReviewOverrideAuth(entry.text);
  assert.equal(parsed?.lanes, "bk-*");
  assert.equal(parsed?.until, until);
  assert.equal(parsed?.model, model);
  assert.ok(parsed.note.length > 0 && parsed.note.length < longNote.length);
  assert.equal(entry.reviewOverrideAuthority, "owner");

  // Auth head near 240 chars (238 chars) with " -- note" that would split mid-separator: drops note cleanly, keeps intact auth head.
  const nearMaxHead = `review-override-auth lanes=bk-${"b".repeat(152)}* until=${until} model=${model}`;
  assert.equal(nearMaxHead.length, 238, `got ${nearMaxHead.length}`);
  const { entry: nearEntry } = appendVsLogEntry({
    teamId: team, laneId: team, agent: "owner", type: "decision",
    text: `${nearMaxHead} -- trailing note`, reviewOverrideAuthority: "owner",
  });
  assert.ok(nearEntry.text.length <= 240);
  assert.deepEqual(parseReviewOverrideAuth(nearEntry.text), { lanes: `bk-${"b".repeat(152)}*`, until, model, note: "" });
});

// M3: Tier A weakest-line floor applies to pinned spawns on non-shared pools too (not just automaticRung / shared pools).
test("idea-2992 M3: Tier A weakest-line floor refuses weakest-line pins on non-shared pools", async t => {
  const { sharedPoolAllows } = await import("../server/provider-registry.mjs");
  const haiku = "claude-haiku-5-5";
  assert.equal(sharedPoolAllows("claude", "top", "review", haiku), false);
  assert.equal(sharedPoolAllows("claude", "mid", "review", haiku), true);
  assert.equal(sharedPoolAllows("claude", "top", "review", model), true);

  const bkLane = "bk-a-m3";
  const teamsPath = join(home, "teams.json");
  const originalTeams = readFileSync(teamsPath);
  t.after(() => writeFileSync(teamsPath, originalTeams));
  writeFileSync(teamsPath, JSON.stringify({
    teams: [{ id: team, lanes: [{ id: team }, { id: lane }, { id: bkLane }] }],
  }));

  const bkCaller = { id: "rn-bk-m3", role: "lead", lane: bkLane, team };
  const { spawn, posts, setPaseo } = rig(t, bkCaller);
  setPaseo(roster(hubAgent, implementer));

  const now = Date.now();
  const until4h = new Date(now + 4 * 60 * 60_000).toISOString();
  const haikuWin = logDecision(hub.id, `review-override-auth lanes=bk-* until=${until4h} model=${haiku}; bake-off`, new Date(now - 60_000).toISOString());
  const sonnetWin = logDecision(hub.id, `review-override-auth lanes=bk-* until=${until4h} model=${model}; bake-off`, new Date(now - 60_000).toISOString());

  // 1. Tier A review pinned to weakest line (haiku) via standing window is refused.
  await assert.rejects(
    () => spawn({
      provider, model: haiku, stakes: "tierA-security", stakesReason: "auth override gate invariant",
      overrideReason: reason, overrideAuthRef: haikuWin, labels: { lane: bkLane },
    }),
    (err) => err?.code === "NO_ROUTE_AVAILABLE" || /inactive-or-role-tier/i.test(String(err?.message ?? "")),
  );
  assert.equal(posts.length, 0);

  // 2. Same weakest-line pin at normal stakes is allowed.
  await spawn({
    provider, model: haiku, stakes: "normal",
    overrideReason: reason, overrideAuthRef: haikuWin, labels: { lane: bkLane },
  });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].model, haiku);

  // 3. Tier A review pinned to a non-weakest review line (sonnet) is allowed.
  await spawn({
    provider, model, stakes: "tierA-security", stakesReason: "auth override gate invariant",
    overrideReason: reason, overrideAuthRef: sonnetWin, labels: { lane: bkLane },
  });
  assert.equal(posts.length, 2);
  assert.equal(posts[1].model, model);
});

// Round 3 M1: write-time authority stamp must use the same live-winner Overlord check as redemption
// (excluding pending handoff successors and roster conflicts).
test("idea-2992 R3 M1: write-time Overlord stamp rejects pending handoff successor and roster conflict", async t => {
  const http = await import("node:http");
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");

  const pred = {
    id: "rn-hub-pred", title: "★ Hub1 · Overlord", status: "idle",
    labels: { team, lane: team, role: "lead", ord: "1" },
  };
  const succ = {
    id: "rn-hub-succ", title: "★ Hub2 · Overlord", status: "idle",
    labels: { team, lane: team, role: "lead", ord: "2", "vs.handoff-from": pred.id },
  };
  const tieA = {
    id: "rn-hub-tie-a", title: "★ Hub · A", status: "idle",
    labels: { team, lane: team, role: "lead" },
  };
  const tieB = {
    id: "rn-hub-tie-b", title: "★ Hub · B", status: "idle",
    labels: { team, lane: team, role: "lead" },
  };

  let rosterList = [pred, succ];
  const callerByToken = new Map([
    ["tok-pred", { id: pred.id, team, lane: team, role: "lead", overlord: true }],
    ["tok-succ", { id: succ.id, team, lane: team, role: "lead", overlord: true }],
    ["tok-tie-a", { id: tieA.id, team, lane: team, role: "lead", overlord: true }],
  ]);
  const backend = {
    verifyAgent: async (c) => (c?.token ? callerByToken.get(c.token) ?? null : null),
    listAgents: async () => rosterList,
  };
  const api = createVibesquadMiddleware(home, { backend });
  const srv = http.createServer((req, res) => api(req, res, () => { res.statusCode = 404; res.end("no"); }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }));
  const port = srv.address().port;

  const postLog = async (endpoint, id, token, text) => {
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vs-agent-id": id,
        "x-vs-agent-token": token,
      },
      body: JSON.stringify({ teamId: team, team, laneId: team, lane: team, type: "decision", text }),
    });
    assert.equal(res.status, 200, `${endpoint} failed: ${await res.clone().text()}`);
    const body = await res.json();
    return body.entry ?? body;
  };

  const until4h = new Date(Date.now() + 4 * 60 * 60_000).toISOString();
  const winText = `review-override-auth lanes=feat* until=${until4h} model=${model}; m1-test`;

  // 1. Pending handoff successor must NOT receive reviewOverrideAuthority stamp on /vs-log or /log.
  const succVsLog = await postLog("/__vibesquad/vs-log", succ.id, "tok-succ", winText);
  assert.equal(succVsLog.reviewOverrideAuthority, undefined);
  const succLog = await postLog("/__vibesquad/log", succ.id, "tok-succ", winText);
  assert.equal(succLog.reviewOverrideAuthority, undefined);

  // 2. Live predecessor (the unique settled winner during pending handoff) DOES receive the stamp.
  const predVsLog = await postLog("/__vibesquad/vs-log", pred.id, "tok-pred", winText);
  assert.equal(predVsLog.reviewOverrideAuthority, "overlord");

  // 3. Roster conflict (two tied hub leads): neither receives the stamp.
  rosterList = [tieA, tieB];
  const tieVsLog = await postLog("/__vibesquad/vs-log", tieA.id, "tok-tie-a", winText);
  assert.equal(tieVsLog.reviewOverrideAuthority, undefined);
  const tieLog = await postLog("/__vibesquad/log", tieA.id, "tok-tie-a", winText);
  assert.equal(tieLog.reviewOverrideAuthority, undefined);

  // 4. Even after pred retires and succ becomes sole live winner, succ's earlier unstamped decision is refused at redemption.
  const { spawn, posts, setPaseo } = rig(t);
  setPaseo(roster(succ, implementer));
  await assert.rejects(
    () => spawn({ provider, model, overrideReason: reason, overrideAuthRef: succVsLog.ts }),
    refused,
  );
  assert.equal(posts.length, 0);
});

// Round 3 L1: hook must ignore legacy `lead` label as a lane hint (matching runner-backend/runner).
test("idea-2992 R3 L1: hook ignores legacy lead label so override scope/audit matches runner lane", async t => {
  const bkLane = "bk-l1";
  const teamsPath = join(home, "teams.json");
  const originalTeams = readFileSync(teamsPath);
  t.after(() => writeFileSync(teamsPath, originalTeams));
  writeFileSync(teamsPath, JSON.stringify({
    teams: [{ id: team, lanes: [{ id: team, hub: true }, { id: lane }, { id: bkLane }] }],
  }));

  const overlordCaller = { id: "rn-hub-caller", role: "lead", lane: team, team, overlord: true };
  const { create, posts, setPaseo } = rig(t, overlordCaller);
  setPaseo(roster(hubAgent, implementer));

  // Legacy `lead` label is stripped by the runner (child lands on hub lane `team`, not `bk-l1`).
  // Hook must ignore `labels.lead` and bind audit/scope to `caller.lane` (`team`), not `bk-l1`.
  await create({
    config: { cwd, provider, model, title: "Review L1" },
    labels: { team, lead: bkLane, profile: "Review", "vs.override-reason": reason },
  });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].meta.lane, undefined);
  assert.match(audit().at(-1).text, new RegExp(`lane=${team}\\b`));
  assert.doesNotMatch(audit().at(-1).text, new RegExp(`lane=${bkLane}\\b`));

  // Real `lane` label (forwarded by runner-backend) is honored for Overlord.
  await create({
    config: { cwd, provider, model, title: "Review L1 real lane" },
    labels: { team, lane: bkLane, profile: "Review", "vs.override-reason": reason },
  });
  assert.equal(posts.length, 2);
  assert.equal(posts[1].meta.lane, bkLane);
  assert.match(audit().at(-1).text, new RegExp(`lane=${bkLane}\\b`));
});

// Round 3 M2: hook passes its checked team/lane scope to the runner, and the runner refuses
// POST /agents if the caller moved lanes/teams before dispatch.
test("idea-2992 R3 M2: runner refuses spawn when caller moves lanes between hook check and dispatch", async t => {
  const { spawnMetaForAgent } = await import("../runner/runner.mjs");
  const bkLane = "bk-m2";
  const teamsPath = join(home, "teams.json");
  const originalTeams = readFileSync(teamsPath);
  t.after(() => writeFileSync(teamsPath, originalTeams));
  writeFileSync(teamsPath, JSON.stringify({
    teams: [{ id: team, lanes: [{ id: team, hub: true }, { id: lane }, { id: bkLane }] }],
  }));

  const bkCaller = { id: "rn-bk-m2", role: "lead", lane: bkLane, team };
  const { spawn, posts, setPaseo } = rig(t, bkCaller);
  setPaseo(roster(hubAgent, implementer));

  const now = Date.now();
  const until4h = new Date(now + 4 * 60 * 60_000).toISOString();
  const winRef = logDecision(hub.id, `review-override-auth lanes=bk-* until=${until4h} model=${model}; m2-test`, new Date(now - 60_000).toISOString());

  await spawn({
    provider, model, overrideReason: reason, overrideAuthRef: winRef,
    labels: { lane: bkLane },
  });
  assert.equal(posts.length, 1);
  const postedMeta = posts[0].meta;
  // Hook must pass the checked team/lane scope to the runner.
  assert.equal(postedMeta.labels["vs.override-team"], team);
  assert.equal(postedMeta.labels["vs.override-lane"], bkLane);

  // Runner accepts when caller is still on the same team/lane.
  const sameScope = spawnMetaForAgent({ id: bkCaller.id, role: "lead", team, lane: bkLane, overlord: false }, postedMeta);
  assert.equal(sameScope.team, team);
  assert.equal(sameScope.lane, bkLane);

  // Runner refuses (403) if caller moved to another lane before dispatch.
  assert.throws(
    () => spawnMetaForAgent({ id: bkCaller.id, role: "lead", team, lane, overlord: false }, postedMeta),
    (err) => err?.status === 403 && /override scope mismatch/i.test(String(err?.message ?? "")),
  );

  // Runner refuses (403) if caller moved to another team before dispatch.
  assert.throws(
    () => spawnMetaForAgent({ id: bkCaller.id, role: "lead", team: "other-team", lane: bkLane, overlord: false }, postedMeta),
    (err) => err?.status === 403 && /override scope mismatch/i.test(String(err?.message ?? "")),
  );
});

// Round 3 H1: hook carries server-attested model + Tier A floor result on the spawn record;
// runner blocks pre-launch config model changes, refuses mismatched model at queued first launch,
// and kills/refuses if an adapter reports a mismatched model on session start.
test("idea-2992 R3 H1: runner enforces server-attested model at config, queued launch, and session start", async t => {
  const { Runner } = await import("../runner/runner.mjs");
  const bkLane = "bk-h1";
  const teamsPath = join(home, "teams.json");
  const originalTeams = readFileSync(teamsPath);
  t.after(() => writeFileSync(teamsPath, originalTeams));
  writeFileSync(teamsPath, JSON.stringify({
    teams: [{ id: team, lanes: [{ id: team, hub: true }, { id: lane }, { id: bkLane }] }],
  }));

  const bkCaller = { id: "rn-bk-h1", role: "lead", lane: bkLane, team };
  const { spawn, posts, setPaseo } = rig(t, bkCaller);
  setPaseo(roster(hubAgent, implementer));

  const now = Date.now();
  const until4h = new Date(now + 4 * 60 * 60_000).toISOString();
  const winRef = logDecision(hub.id, `review-override-auth lanes=bk-* until=${until4h} model=${model}; h1-test`, new Date(now - 60_000).toISOString());

  // 1. Hook stamps vs.attested-model and vs.attested-tier-a on the spawn record.
  await spawn({
    provider, model, stakes: "tierA-security", stakesReason: "h1 attestation test",
    overrideReason: reason, overrideAuthRef: winRef, labels: { lane: bkLane },
  });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].meta.labels["vs.attested-model"], model);
  assert.equal(posts[0].meta.labels["vs.attested-tier-a"], "pass");

  // 2. Queued Review agent: pre-launch setConfig({ model: different }) is refused (403);
  //    if meta.model was mutated anyway, queued first launch refuses without starting the adapter.
  const { mkdtempSync: mkTmp, rmSync: rmDir } = await import("node:fs");
  const { tmpdir: osTmp } = await import("node:os");
  const rDir = mkTmp(join(osTmp(), "vs-h1-runner-"));
  t.after(() => rmDir(rDir, { recursive: true, force: true }));
  const started = [];
  let releaseBlocker;
  const blockerDone = new Promise((r) => { releaseBlocker = r; });
  const adapter = {
    canPark: false,
    start({ id, model: m, emit, onExit }) {
      started.push({ id, model: m });
      let killed = false;
      return {
        pid: 9000 + started.length,
        send() {
          emit("status", { status: "running" });
          if (started.length === 1) {
            blockerDone.then(() => {
              if (!killed) { emit("status", { status: "idle" }); onExit({ code: 0 }); }
            });
          } else {
            emit("session", { sessionId: `sess-${id}`, model: m });
            emit("status", { status: "idle" });
            onExit({ code: 0 });
          }
        },
        cancel() {},
        kill() { killed = true; onExit({ code: 1, error: "killed" }); },
      };
    },
  };
  const runner = new Runner({
    dir: rDir,
    adapters: { claude: adapter },
    turnCaps: { claude: 1 },
    bgProbe: null,
  });
  t.after(() => runner.shutdown());

  // Occupy the single claude slot so the Review spawn queues.
  runner.create({ provider: "claude", model, cwd: rDir, prompt: "hold slot", meta: { team, lane: bkLane, role: "worker", labels: {} } });
  const revId = runner.create({
    provider: "claude", model, cwd: rDir, prompt: "review",
    meta: { team, lane: bkLane, role: "worker", profile: "Review", labels: { "vs.attested-model": model, "vs.attested-tier-a": "pass" } },
  });
  assert.equal(started.length, 1);

  // Pre-launch config model change to a different model must be refused (403).
  await assert.rejects(
    () => Promise.resolve().then(() => runner.setConfig(revId, { model: "claude-haiku-5-5" })),
    (err) => err?.status === 403 && /attested/i.test(String(err?.message ?? "")),
  );

  // Simulate a mutated model in meta before queued launch (e.g. out-of-band / replay), then free the slot.
  runner.store.append(revId, "meta", { patch: { model: "claude-haiku-5-5" } });
  releaseBlocker();
  await new Promise((r) => setTimeout(r, 80));
  // Adapter must NOT have started for the mismatched Review agent; log must record ATTESTED_MODEL_MISMATCH + exit.
  assert.equal(started.length, 1);
  const revEvents = runner.timeline(revId);
  assert.ok(revEvents.some((e) => e.type === "error" && e.code === "ATTESTED_MODEL_MISMATCH"));
  assert.ok(revEvents.some((e) => e.type === "exit"));

  // 3. Adapter session-start mismatch: adapter reports a different model in its `session` event -> runner kills it.
  let mismatchKilled = false;
  const mismatchAdapter = {
    canPark: false,
    start({ id, emit, onExit }) {
      setImmediate(() => {
        emit("session", { sessionId: `sess-${id}`, model: "claude-haiku-5-5" });
      });
      return {
        pid: 9999,
        send() {},
        cancel() {},
        kill() { mismatchKilled = true; onExit({ code: 1, error: "killed" }); },
      };
    },
  };
  const rDir2 = mkTmp(join(osTmp(), "vs-h1-runner2-"));
  t.after(() => rmDir(rDir2, { recursive: true, force: true }));
  const runner2 = new Runner({ dir: rDir2, adapters: { codex: mismatchAdapter }, bgProbe: null });
  t.after(() => runner2.shutdown());
  const acpRevId = runner2.create({
    provider: "codex", model: "gpt-6.2-sol", cwd: rDir2, prompt: "review",
    meta: { team, lane: bkLane, role: "worker", profile: "Review", labels: { "vs.attested-model": "gpt-6.2-sol", "vs.attested-tier-a": "pass" } },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(mismatchKilled, true);
  const acpEvents = runner2.timeline(acpRevId);
  assert.ok(acpEvents.some((e) => e.type === "error" && e.code === "ATTESTED_MODEL_MISMATCH"));
});

// Round 4 H1: missing session model fails closed for attested Tier A Review, accepted for non-attested.
test("idea-2992 R4 H1: missing session model is refused for attested Tier A Review and accepted for non-attested", async t => {
  const { Runner } = await import("../runner/runner.mjs");
  const { mkdtempSync: mkTmp, rmSync: rmDir } = await import("node:fs");
  const { tmpdir: osTmp } = await import("node:os");
  const rDir = mkTmp(join(osTmp(), "vs-r4-h1-"));

  const runs = new Map();
  const omitModelAdapter = {
    canPark: false,
    start({ id, emit, onExit }) {
      const rec = { killed: false, promptRan: false };
      runs.set(id, rec);
      let readyResolve;
      const ready = new Promise((r) => { readyResolve = r; });
      setImmediate(() => {
        emit("session", { sessionId: `sess-${id}` });
        readyResolve();
      });
      return {
        pid: 9100 + runs.size,
        send() {
          ready.then(() => {
            if (rec.killed) return;
            rec.promptRan = true;
            emit("status", { status: "running" });
            emit("status", { status: "idle" });
            onExit({ code: 0 });
          });
        },
        cancel() {},
        kill() { rec.killed = true; onExit({ code: 1, error: "killed" }); },
      };
    },
  };

  const runner = new Runner({ dir: rDir, adapters: { codex: omitModelAdapter }, bgProbe: null });
  t.after(() => { runner.shutdown(); rmDir(rDir, { recursive: true, force: true }); });

  // 1. Attested Tier A Review without a reported session model -> fail closed and kill before prompt runs.
  const tierAId = runner.create({
    provider: "codex", model: "gpt-6.2-sol", cwd: rDir, prompt: "tier-a review",
    meta: { team, lane, role: "worker", profile: "Review", labels: { "vs.attested-model": "gpt-6.2-sol", "vs.attested-tier-a": "pass" } },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(runs.get(tierAId)?.killed, true);
  assert.equal(runs.get(tierAId)?.promptRan, false);
  const tierAEvents = runner.timeline(tierAId);
  assert.ok(tierAEvents.some((e) => e.type === "error" && (e.code === "ATTESTED_MODEL_UNVERIFIED" || e.code === "ATTESTED_MODEL_MISMATCH")));

  // 2. Non-attested agent without a reported session model -> accepted and runs normally.
  const plainId = runner.create({
    provider: "codex", model: "gpt-6.2-sol", cwd: rDir, prompt: "plain work",
    meta: { team, lane, role: "worker", labels: {} },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(runs.get(plainId)?.killed, false);
  assert.equal(runs.get(plainId)?.promptRan, true);
  const plainEvents = runner.timeline(plainId);
  assert.ok(!plainEvents.some((e) => e.type === "error" && (e.code === "ATTESTED_MODEL_UNVERIFIED" || e.code === "ATTESTED_MODEL_MISMATCH")));
  assert.ok(plainEvents.some((e) => e.type === "session" && e.sessionId === `sess-${plainId}`));
});

// Round 4 M1: incompatible model change is refused (403) even after first launch, and resume keeps attested model.
test("idea-2992 R4 M1: incompatible model change is refused after first launch and resume keeps attested model", async t => {
  const { Runner } = await import("../runner/runner.mjs");
  const { mkdtempSync: mkTmp, rmSync: rmDir } = await import("node:fs");
  const { tmpdir: osTmp } = await import("node:os");
  const rDir = mkTmp(join(osTmp(), "vs-r4-m1-"));

  const starts = [];
  const parkableAdapter = {
    canPark: true,
    start({ id, model: m, resume, emit, onExit }) {
      starts.push({ id, model: m, resume: resume ?? null });
      let killed = false;
      return {
        pid: 9200 + starts.length,
        send() {
          if (killed) return;
          emit("status", { status: "running" });
          emit("session", { sessionId: resume || `sess-${id}`, model: m });
          emit("status", { status: "idle" });
        },
        cancel() {},
        kill() { killed = true; onExit({ code: 0 }); },
      };
    },
  };

  const runner = new Runner({ dir: rDir, adapters: { claude: parkableAdapter }, parkGraceMs: 60_000, bgProbe: null });
  t.after(() => { runner.shutdown(); rmDir(rDir, { recursive: true, force: true }); });

  // Ordinary Review (vs.attested-tier-a: "na") also carries vs.attested-model.
  const revId = runner.create({
    provider: "claude", model, cwd: rDir, prompt: "initial review",
    meta: { team, lane, role: "worker", profile: "Review", labels: { "vs.attested-model": model, "vs.attested-tier-a": "na" } },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(starts.length, 1);
  assert.equal(starts[0].model, model);

  // Refused (403) while live after first launch, before persisting.
  await assert.rejects(
    () => Promise.resolve().then(() => runner.setConfig(revId, { model: "claude-haiku-5-5" })),
    (err) => err?.status === 403 && /attested/i.test(String(err?.message ?? "")),
  );
  assert.ok(!runner.timeline(revId).some((e) => e.type === "meta" && e.patch?.model === "claude-haiku-5-5"));

  // Park and also verify refused (403) while parked.
  runner.park(revId);
  await assert.rejects(
    () => Promise.resolve().then(() => runner.setConfig(revId, { model: "claude-haiku-5-5" })),
    (err) => err?.status === 403 && /attested/i.test(String(err?.message ?? "")),
  );

  // Resume after the refused changes still launches with the attested model and is not killed.
  runner.send(revId, "follow-up check");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(starts.length, 2);
  assert.equal(starts[1].resume, `sess-${revId}`);
  assert.equal(starts[1].model, model);
  assert.ok(!runner.timeline(revId).some((e) => e.type === "error" && e.code === "ATTESTED_MODEL_MISMATCH"));
});

test("idea-3024: attestedModelMatches enforces exact base + effort for thinking-suffix, agy-claude, and codex bracket variants", async () => {
  const {
    attestedModelMatches,
    HOOK_ONLY_SPAWN_LABELS,
    PROTECTED_LABEL_KEYS,
    protectedMetaIn,
  } = await import("../runner/runner.mjs");

  // vs.attested-effort is a hook-only protected label (stripped on agent spawn, 403 on meta patch).
  assert.ok(PROTECTED_LABEL_KEYS.includes("vs.attested-effort"));
  assert.ok(HOOK_ONLY_SPAWN_LABELS.includes("vs.attested-effort"));
  assert.deepEqual(protectedMetaIn({ labels: { "vs.attested-effort": "low" } }), ["labels.vs.attested-effort"]);

  // 1. Antigravity (thinkingSuffixes): attested gemini-4-neon + routed high.
  for (const prov of ["antigravity-cli", "agy"]) {
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-high", prov, { attestedEffort: "high", session: true }), true, `${prov} -high passes`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-medium", prov, { attestedEffort: "high", session: true }), false, `${prov} -medium fails`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-low", prov, { attestedEffort: "high", session: true }), false, `${prov} -low fails`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-highx", prov, { attestedEffort: "high", session: true }), false, `${prov} -highx fails`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-x", prov, { attestedEffort: "high", session: true }), false, `${prov} -x fails`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neo", prov, { attestedEffort: "high", session: true }), false, `${prov} truncated base fails`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon", prov, { attestedEffort: "high", session: true }), false, `${prov} bare model under routed high fails`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon[high]", prov, { attestedEffort: "high", session: true }), false, `${prov} bracket syntax fails`);

    // Non-Tier-A cold-catalog / legacy model-only fallback accepts a single effort suffix on the same base, never a different base or double suffix.
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon", prov, { attestedEffort: null, session: true }), true, `${prov} bare model with unset effort passes`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-medium", prov, { attestedEffort: null, session: true }), true, `${prov} non-Tier-A -medium with unset effort passes`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-low", prov, { attestedEffort: null, session: true }), true, `${prov} non-Tier-A -low with unset effort passes`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-carbon-medium", prov, { attestedEffort: null, session: true }), false, `${prov} different base with unset effort fails`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-high-low", prov, { attestedEffort: null, session: true }), false, `${prov} double suffix with unset effort fails`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-highx", prov, { attestedEffort: null, session: true }), false, `${prov} non-effort suffix with unset effort fails`);
    // Tier A refuses unattested effort suffixes when attestedEffort is null.
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon", prov, { attestedEffort: null, session: true, tierA: true }), true, `${prov} Tier A bare model with unset effort passes`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-low", prov, { attestedEffort: null, session: true, tierA: true }), false, `${prov} Tier A -low with unset effort fails`);
    assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-medium", prov, { attestedEffort: null, session: true, tierA: true }), false, `${prov} Tier A -medium with unset effort fails`);
  }

  // 2. agy-claude effort-bound rows (claude-opus-5-5-high on antigravity-cli).
  assert.equal(attestedModelMatches("claude-opus-5-5-high", "claude-opus-5-5-high", "antigravity-cli", { attestedEffort: "high", session: true }), true);
  assert.equal(attestedModelMatches("claude-opus-5-5-high", "claude-opus-5-5-medium", "antigravity-cli", { attestedEffort: "high", session: true }), false);
  assert.equal(attestedModelMatches("claude-opus-5-5-high", "claude-opus-5-5-low", "antigravity-cli", { attestedEffort: "high", session: true }), false);
  assert.equal(attestedModelMatches("claude-opus-5-5-high", "claude-opus-5-5", "antigravity-cli", { attestedEffort: "high", session: true }), false);
  // Effort-bound row swapped to its advertised sibling for a different routed effort (resolveModelRequest).
  assert.equal(attestedModelMatches("claude-opus-5-5-high", "claude-opus-5-5-medium", "antigravity-cli", { attestedEffort: "medium", session: true }), true);
  assert.equal(attestedModelMatches("claude-opus-5-5-high", "claude-opus-5-5-high", "antigravity-cli", { attestedEffort: "medium", session: true }), false);
  assert.equal(attestedModelMatches("claude-opus-5-5-high", "claude-opus-5-5-low", "antigravity-cli", { attestedEffort: "medium", session: true }), false);
  // Effort-bound row with unset routed effort keeps its inline effort.
  assert.equal(attestedModelMatches("claude-opus-5-5-high", "claude-opus-5-5-high", "antigravity-cli", { attestedEffort: null, session: true }), true);
  assert.equal(attestedModelMatches("claude-opus-5-5-high", "claude-opus-5-5-low", "antigravity-cli", { attestedEffort: null, session: true }), false);
  assert.equal(attestedModelMatches("claude-opus-5-5-high", "claude-opus-5-5", "antigravity-cli", { attestedEffort: null, session: true }), false);

  // 3. Codex [effort] brackets (and bare configOption mode — H1 requires confirmed effort when model id is bare).
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra[high]", "codex", { attestedEffort: "high", session: true }), true);
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra", "codex", { attestedEffort: "high", session: true }), false);
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra", "codex", { attestedEffort: "high", actualEffort: "high", session: true }), true);
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra", "codex", { attestedEffort: "high", actualEffort: "medium", session: true }), false);
  // Native Claude CLI pins --effort via argv and system/init omits an effort field.
  assert.equal(attestedModelMatches("claude-opus-5-5", "claude-opus-5-5", "claude", { attestedEffort: "high", session: true }), true);
  assert.equal(attestedModelMatches("claude-opus-5-5", "claude-opus-5-5", "claude", { attestedEffort: "high", actualEffort: "medium", session: true }), false);
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra[low]", "codex", { attestedEffort: "high", session: true }), false);
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra[medium]", "codex", { attestedEffort: "high", session: true }), false);
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra-high", "codex", { attestedEffort: "high", session: true }), false);
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra[]", "codex", { attestedEffort: "high", session: true }), false);
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra[high]x", "codex", { attestedEffort: "high", session: true }), false);
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra[   ]", "codex", { attestedEffort: "high", session: true }), false);
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra", "codex", { attestedEffort: null, session: true }), true);
  // Non-Tier-A legacy model-only codex record accepts a single [effort] bracket on the same base, never a different base or double bracket.
  assert.equal(attestedModelMatches("gpt-6.2-sol", "gpt-6.2-sol[medium]", "codex", { attestedEffort: null, session: true }), true);
  assert.equal(attestedModelMatches("gpt-6.2-sol", "gpt-6.3-astra[medium]", "codex", { attestedEffort: null, session: true }), false);
  assert.equal(attestedModelMatches("gpt-6.2-sol", "gpt-6.2-sol[medium][low]", "codex", { attestedEffort: null, session: true }), false);
  // Tier A refuses unattested bracket effort when attestedEffort is null.
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra[low]", "codex", { attestedEffort: null, session: true, tierA: true }), false);
});

test("idea-3024: runner session-start, queued launch, and setConfig enforce attested effort on agy and codex Reviews", async t => {
  const { Runner } = await import("../runner/runner.mjs");
  const { existsSync: fsExistsSync, mkdtempSync: mkTmp, rmSync: rmDir } = await import("node:fs");
  const { tmpdir: osTmp } = await import("node:os");
  const rDir = mkTmp(join(osTmp(), "vs-3024-runner-"));

  // 1. Hook stamps vs.attested-effort alongside vs.attested-model on a routed Tier A Review.
  const bkLane = "bk-3024-t1";
  const teamsPath = join(home, "teams.json");
  const origTeams = fsExistsSync(teamsPath) ? readFileSync(teamsPath, "utf8") : null;
  t.after(() => {
    if (origTeams === null) rmSync(teamsPath, { force: true });
    else writeFileSync(teamsPath, origTeams);
  });
  writeFileSync(teamsPath, JSON.stringify({
    teams: [{ id: team, lanes: [{ id: team, hub: true }, { id: lane }, { id: bkLane }] }],
  }));
  const bkCaller = { id: "rn-bk-3024", role: "lead", lane: bkLane, team };
  const { spawn, posts, setPaseo } = rig(t, bkCaller);
  setPaseo(roster(hubAgent, implementer));
  const now = Date.now();
  const until4h = new Date(now + 4 * 60 * 60_000).toISOString();
  const winRef = logDecision(hub.id, `review-override-auth lanes=bk-* until=${until4h} model=gemini-4-neon; 3024-test`, new Date(now - 60_000).toISOString());
  await spawn({
    provider: "antigravity-cli", model: "gemini-4-neon", thinkingOptionId: "high",
    stakes: "tierA-security", stakesReason: "idea-3024 attestation suffix test",
    overrideReason: reason, overrideAuthRef: winRef, labels: { lane: bkLane },
  });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].meta.labels["vs.attested-model"], "gemini-4-neon");
  assert.equal(posts[0].meta.labels["vs.attested-effort"], "high");
  assert.equal(posts[0].meta.labels["vs.attested-tier-a"], "pass");

  // 2. Session-start verification for Neon (-high passes; -low and bare model under routed high fail; bare under unset effort passes)
  //    and Codex ([high] passes; [low] fails).
  const outcomes = new Map();
  const reportedByAgent = new Map();
  const makeSessionAdapter = () => ({
    canPark: false,
    start({ id, model: m, emit, onExit }) {
      const rec = { killed: false, promptRan: false };
      outcomes.set(id, rec);
      let readyResolve;
      const ready = new Promise((r) => { readyResolve = r; });
      setImmediate(() => {
        emit("session", { sessionId: `sess-${id}`, model: reportedByAgent.get(id) ?? m });
        readyResolve();
      });
      return {
        pid: 9400 + outcomes.size,
        send() {
          ready.then(() => {
            if (rec.killed) return;
            rec.promptRan = true;
            emit("status", { status: "running" });
            emit("status", { status: "idle" });
            onExit({ code: 0 });
          });
        },
        cancel() {},
        kill() { rec.killed = true; onExit({ code: 1, error: "killed" }); },
      };
    },
  });

  const runner = new Runner({
    dir: rDir,
    adapters: { "antigravity-cli": makeSessionAdapter(), codex: makeSessionAdapter() },
    bgProbe: null,
  });
  t.after(() => { runner.shutdown(); rmDir(rDir, { recursive: true, force: true }); });

  const cases = [
    { name: "agy neon-high passes", provider: "antigravity-cli", model: "gemini-4-neon", effort: "high", reported: "gemini-4-neon-high", expectPass: true },
    { name: "agy neon-low fails", provider: "antigravity-cli", model: "gemini-4-neon", effort: "high", reported: "gemini-4-neon-low", expectPass: false },
    { name: "agy bare neon under high fails", provider: "antigravity-cli", model: "gemini-4-neon", effort: "high", reported: "gemini-4-neon", expectPass: false },
    { name: "agy bare neon under unset effort passes", provider: "antigravity-cli", model: "gemini-4-neon", effort: null, reported: "gemini-4-neon", expectPass: true },
    { name: "codex astra[high] passes", provider: "codex", model: "gpt-6.3-astra", effort: "high", reported: "gpt-6.3-astra[high]", expectPass: true },
    { name: "codex astra[low] fails", provider: "codex", model: "gpt-6.3-astra", effort: "high", reported: "gpt-6.3-astra[low]", expectPass: false },
  ];

  const ids = [];
  for (const c of cases) {
    const labels = {
      "vs.attested-model": c.model,
      ...(c.effort ? { "vs.attested-effort": c.effort } : {}),
      "vs.attested-tier-a": "pass",
    };
    const id = runner.create({
      provider: c.provider, model: c.model, cwd: rDir, prompt: c.name,
      meta: { team, lane: bkLane, role: "worker", profile: "Review", ...(c.effort ? { thinkingOptionId: c.effort } : {}), labels },
    });
    reportedByAgent.set(id, c.reported);
    ids.push({ ...c, id });
  }
  await new Promise((r) => setTimeout(r, 120));

  for (const c of ids) {
    const rec = outcomes.get(c.id);
    const events = runner.timeline(c.id);
    const hasMismatch = events.some((e) => e.type === "error" && e.code === "ATTESTED_MODEL_MISMATCH");
    assert.equal(rec?.killed, !c.expectPass, `${c.name}: killed`);
    assert.equal(rec?.promptRan, c.expectPass, `${c.name}: promptRan`);
    assert.equal(hasMismatch, !c.expectPass, `${c.name}: ATTESTED_MODEL_MISMATCH`);
  }

  // 3. Queued launch & setConfig block effort downgrades (403 on setConfig, ATTESTED_MODEL_MISMATCH on out-of-band meta mutation).
  const rDirQ = mkTmp(join(osTmp(), "vs-3024-queue-"));
  t.after(() => rmDir(rDirQ, { recursive: true, force: true }));
  const qStarts = [];
  let releaseQ;
  const qDone = new Promise((r) => { releaseQ = r; });
  const qAdapter = {
    canPark: false,
    start({ id, model: m, emit, onExit }) {
      qStarts.push({ id, model: m });
      let killed = false;
      return {
        pid: 9500 + qStarts.length,
        send() {
          emit("status", { status: "running" });
          qDone.then(() => { if (!killed) { emit("status", { status: "idle" }); onExit({ code: 0 }); } });
        },
        cancel() {},
        kill() { killed = true; onExit({ code: 1, error: "killed" }); },
      };
    },
  };
  const qRunner = new Runner({ dir: rDirQ, adapters: { "antigravity-cli": qAdapter }, turnCaps: { "antigravity-cli": 1 }, bgProbe: null });
  t.after(() => qRunner.shutdown());
  qRunner.create({ provider: "antigravity-cli", model: "gemini-4-neon", cwd: rDirQ, prompt: "hold", meta: { team, lane: bkLane, role: "worker", labels: {} } });
  const qRevId = qRunner.create({
    provider: "antigravity-cli", model: "gemini-4-neon", cwd: rDirQ, prompt: "queued neon review",
    meta: {
      team, lane: bkLane, role: "worker", profile: "Review", thinkingOptionId: "high",
      labels: { "vs.attested-model": "gemini-4-neon", "vs.attested-effort": "high", "vs.attested-tier-a": "pass" },
    },
  });
  await assert.rejects(
    () => Promise.resolve().then(() => qRunner.setConfig(qRevId, { thinkingOptionId: "low" })),
    (err) => err?.status === 403 && /attested/i.test(String(err?.message ?? "")),
  );
  await assert.rejects(
    () => Promise.resolve().then(() => qRunner.setConfig(qRevId, { model: "gemini-4-neon-low" })),
    (err) => err?.status === 403 && /attested/i.test(String(err?.message ?? "")),
  );
  // Out-of-band meta mutation lowering thinkingOptionId must fail closed at queued launch.
  qRunner.store.append(qRevId, "meta", { patch: { thinkingOptionId: "low" } });
  releaseQ();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(qStarts.length, 1);
  assert.ok(qRunner.timeline(qRevId).some((e) => e.type === "error" && e.code === "ATTESTED_MODEL_MISMATCH"));
});

test("idea-3024 H2: /meta refuses (403) incompatible thinkingOptionId/model on attested Review and resumed launches enforce attestation", async t => {
  const { Runner } = await import("../runner/runner.mjs");
  const { createServer } = await import("../runner/server.mjs");
  const { mkdtempSync: mkTmp, rmSync: rmDir } = await import("node:fs");
  const { tmpdir: osTmp } = await import("node:os");
  const rDir = mkTmp(join(osTmp(), "vs-3024-h2-"));
  const starts = [];
  const parkableAdapter = {
    canPark: true,
    start({ id, model: m, meta: mta, resume, emit, onExit }) {
      starts.push({ id, model: m, effort: mta?.thinkingOptionId ?? null, resume: resume ?? null });
      let killed = false;
      return {
        pid: 9600 + starts.length,
        send() {
          if (killed) return;
          emit("status", { status: "running" });
          emit("session", { sessionId: resume || `sess-${id}`, model: `${m}-${mta?.thinkingOptionId ?? "high"}` });
          emit("status", { status: "idle" });
        },
        cancel() {},
        kill() { killed = true; onExit({ code: 0 }); },
      };
    },
  };
  const runner = new Runner({ dir: rDir, adapters: { "antigravity-cli": parkableAdapter }, parkGraceMs: 60_000, bgProbe: null });
  const srv = createServer(runner, "tok-h2", { owner: "test" });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  t.after(() => { srv.close(); runner.shutdown(); rmDir(rDir, { recursive: true, force: true }); });

  const postMeta = (agentId, body) => fetch(`http://127.0.0.1:${port}/agents/${agentId}/meta`, {
    method: "POST",
    headers: { authorization: "Bearer tok-h2", "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  const revId = runner.create({
    provider: "antigravity-cli", model: "gemini-4-neon", cwd: rDir, prompt: "tier a review",
    meta: {
      team, lane, role: "worker", profile: "Review", thinkingOptionId: "high",
      labels: { "vs.attested-model": "gemini-4-neon", "vs.attested-effort": "high", "vs.attested-tier-a": "pass" },
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(starts.length, 1);

  // /meta refuses incompatible thinkingOptionId (downgrade or clear) and incompatible model with 403.
  const r1 = await postMeta(revId, { thinkingOptionId: "low" });
  assert.equal(r1.status, 403);
  const r2 = await postMeta(revId, { thinkingOptionId: null });
  assert.equal(r2.status, 403);
  const r3 = await postMeta(revId, { model: "gemini-4-neon-low" });
  assert.equal(r3.status, 403);
  // Benign meta write and compatible effort are still allowed.
  const rOk = await postMeta(revId, { name: "Review - renamed", thinkingOptionId: "high" });
  assert.equal(rOk.status, 202);

  // Park the agent, then tamper out-of-band in the log to lower thinkingOptionId.
  runner.park(revId);
  runner.store.append(revId, "meta", { patch: { thinkingOptionId: "low" } });

  // Resumed launch must enforce attested (model, effort) and refuse without starting a second process.
  runner.send(revId, "follow-up after park");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(starts.length, 1, "resumed launch blocked before adapter.start");
  assert.ok(runner.timeline(revId).some((e) => e.type === "error" && e.code === "ATTESTED_MODEL_MISMATCH" && /resumed launch/.test(e.message)));
});

test("idea-3024 M1: legacy attested Review without vs.attested-effort locks to spawn-time thinkingOptionId, or keeps 2992 model-only when unset", async t => {
  const { Runner } = await import("../runner/runner.mjs");
  const { mkdtempSync: mkTmp, rmSync: rmDir } = await import("node:fs");
  const { tmpdir: osTmp } = await import("node:os");
  const rDir = mkTmp(join(osTmp(), "vs-3024-m1-"));

  const starts = [];
  let nextReported = null;
  const parkableAdapter = {
    canPark: true,
    start({ id, model: m, resume, emit, onExit }) {
      const reported = nextReported ?? m;
      nextReported = null;
      starts.push({ id, model: m, resume: resume ?? null });
      let killed = false;
      return {
        pid: 9700 + starts.length,
        send() {
          if (killed) return;
          emit("status", { status: "running" });
          emit("session", { sessionId: resume || `sess-${id}`, model: reported });
          emit("status", { status: "idle" });
        },
        cancel() {},
        kill() { killed = true; onExit({ code: 0 }); },
      };
    },
  };
  const runner = new Runner({
    dir: rDir,
    adapters: { "antigravity-cli": parkableAdapter, claude: parkableAdapter },
    parkGraceMs: 60_000,
    bgProbe: null,
  });
  t.after(() => { runner.shutdown(); rmDir(rDir, { recursive: true, force: true }); });

  // 1. Legacy attested Review WITH spawn-time thinkingOptionId="high" (no vs.attested-effort label).
  nextReported = "gemini-4-neon-high";
  const legacyWithEffort = runner.create({
    provider: "antigravity-cli", model: "gemini-4-neon", cwd: rDir, prompt: "legacy review",
    meta: {
      team, lane, role: "worker", profile: "Review", thinkingOptionId: "high",
      labels: { "vs.attested-model": "gemini-4-neon", "vs.attested-tier-a": "pass" },
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(!runner.timeline(legacyWithEffort).some((e) => e.type === "error" && e.code === "ATTESTED_MODEL_MISMATCH"));

  // Both setConfig and updateMeta refuse downgrading effort (403) because spawn-time thinkingOptionId locks it.
  await assert.rejects(
    () => Promise.resolve().then(() => runner.setConfig(legacyWithEffort, { thinkingOptionId: "low" })),
    (err) => err?.status === 403 && /attested/i.test(String(err?.message ?? "")),
  );
  await assert.rejects(
    () => Promise.resolve().then(() => runner.updateMeta(legacyWithEffort, { thinkingOptionId: "low" })),
    (err) => err?.status === 403 && /attested/i.test(String(err?.message ?? "")),
  );

  // Tampering out-of-band after park is also refused on resume because created.meta.thinkingOptionId is immutable.
  runner.park(legacyWithEffort);
  runner.store.append(legacyWithEffort, "meta", { patch: { thinkingOptionId: "low" } });
  const startsBefore = starts.length;
  runner.send(legacyWithEffort, "resume after tamper");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(starts.length, startsBefore);
  assert.ok(runner.timeline(legacyWithEffort).some((e) => e.type === "error" && e.code === "ATTESTED_MODEL_MISMATCH"));

  // Session start with mismatched suffix (-low) is also refused for legacy Review with spawn-time high.
  nextReported = "gemini-4-neon-low";
  const legacyBadSession = runner.create({
    provider: "antigravity-cli", model: "gemini-4-neon", cwd: rDir, prompt: "legacy bad session",
    meta: {
      team, lane, role: "worker", profile: "Review", thinkingOptionId: "high",
      labels: { "vs.attested-model": "gemini-4-neon", "vs.attested-tier-a": "pass" },
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(runner.timeline(legacyBadSession).some((e) => e.type === "error" && e.code === "ATTESTED_MODEL_MISMATCH"));

  // 2. Legacy attested Review with NO vs.attested-effort and NO spawn-time thinkingOptionId keeps 2992 model-only behavior.
  nextReported = "claude-opus-5-5";
  const legacyModelOnly = runner.create({
    provider: "claude", model: "claude-opus-5-5", cwd: rDir, prompt: "legacy model-only",
    meta: {
      team, lane, role: "worker", profile: "Review",
      labels: { "vs.attested-model": "claude-opus-5-5", "vs.attested-tier-a": "pass" },
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(!runner.timeline(legacyModelOnly).some((e) => e.type === "error" && e.code === "ATTESTED_MODEL_MISMATCH"));
  await assert.rejects(
    () => Promise.resolve().then(() => runner.updateMeta(legacyModelOnly, { model: "claude-sonnet-5-5" })),
    (err) => err?.status === 403 && /attested/i.test(String(err?.message ?? "")),
  );
});

test("idea-3024 r3 H1: auto-routed normal Neon Review, legacy model-only codex, cold catalog, and Tier A unset effort", async t => {
  const { Runner } = await import("../runner/runner.mjs");
  const { modelProbeCache } = await import("../server/model-advertisements.mjs");
  const { existsSync: fsExistsSync, mkdtempSync: mkTmp, rmSync: rmDir } = await import("node:fs");
  const { tmpdir: osTmp } = await import("node:os");
  const rDir = mkTmp(join(osTmp(), "vs-3024-r3-h1-"));

  const bkLane = "bk-3024-r3-h1";
  const teamsPath = join(home, "teams.json");
  const origTeams = fsExistsSync(teamsPath) ? readFileSync(teamsPath, "utf8") : null;
  const origProfiles = readFileSync(profilesPath, "utf8");
  const origAgyCache = modelProbeCache.get("antigravity-cli");
  const origCodexCache = modelProbeCache.get("codex");
  t.after(() => {
    if (origTeams === null) rmSync(teamsPath, { force: true });
    else writeFileSync(teamsPath, origTeams);
    writeFileSync(profilesPath, origProfiles);
    if (origAgyCache === undefined) modelProbeCache.delete("antigravity-cli");
    else modelProbeCache.set("antigravity-cli", origAgyCache);
    if (origCodexCache === undefined) modelProbeCache.delete("codex");
    else modelProbeCache.set("codex", origCodexCache);
  });
  writeFileSync(teamsPath, JSON.stringify({
    teams: [{ id: team, lanes: [{ id: team, hub: true }, { id: lane }, { id: bkLane }] }],
  }));
  // Simulate legacy Review profiles with unset thinkingOptionId (matching gemini-4-neon's ["*", "mid", null] bestRoles,
  // and gpt-6.3-astra which has no review ladder effort for the cold-catalog Tier A refusal check).
  writeFileSync(profilesPath, JSON.stringify({
    profiles: DEFAULT_PACK_PROFILES.map((p) => {
      if (p.name === "Review - Gemini") return { ...p, thinkingOptionId: undefined };
      if (p.name === "Review - Sonnet") return { ...p, provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: undefined };
      return p;
    }),
  }));

  const bkCaller = { id: "rn-bk-3024-r3", role: "lead", lane: bkLane, team };
  const { spawn, create, posts, setPaseo } = rig(t, bkCaller);
  setPaseo(roster(hubAgent, implementer));
  const now = Date.now();
  const until4h = new Date(now + 4 * 60 * 60_000).toISOString();
  const neonWin = logDecision(hub.id, `review-override-auth lanes=bk-* until=${until4h} model=gemini-4-neon; 3024-r3-neon`, new Date(now - 60_000).toISOString());

  // 1. Normal Neon Review with unset routed effort + warm catalog advertising gemini-4-neon-medium:
  //    admission resolves effective default "medium", stamps vs.attested-effort AND sets launch thinkingOptionId="medium".
  modelProbeCache.set("antigravity-cli", {
    at: Date.now(),
    value: {
      at: Date.now(),
      models: [
        { id: "gemini-4-neon-low" },
        { id: "gemini-4-neon-medium" },
        { id: "gemini-4-neon-high" },
      ],
    },
  });
  await create({
    config: { cwd },
    labels: {
      team, lane: bkLane, profile: "Review - Gemini", stakes: "normal",
      "vs.override-reason": reason, "vs.override-auth-ref": neonWin,
    },
  });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].provider, "antigravity-cli");
  assert.equal(posts[0].model, "gemini-4-neon");
  assert.equal(posts[0].meta.thinkingOptionId, "medium");
  assert.equal(posts[0].meta.labels["vs.attested-model"], "gemini-4-neon");
  assert.equal(posts[0].meta.labels["vs.attested-effort"], "medium");
  assert.equal(posts[0].meta.labels["vs.attested-tier-a"], "na");

  // 2. Runner starts that auto-routed normal Neon Review when ACP reports gemini-4-neon-medium;
  //    also starts a cold-catalog normal Neon Review (no attested effort) and a legacy model-only codex record reporting gpt-6.2-sol[medium];
  //    and refuses a different base (gemini-4-carbon-medium).
  const outcomes = new Map();
  const reportedByAgent = new Map();
  const makeAdapter = () => ({
    canPark: false,
    start({ id, model: m, emit, onExit }) {
      const rec = { killed: false, promptRan: false };
      outcomes.set(id, rec);
      let readyResolve;
      const ready = new Promise((r) => { readyResolve = r; });
      setImmediate(() => {
        emit("session", { sessionId: `sess-${id}`, model: reportedByAgent.get(id) ?? m });
        readyResolve();
      });
      return {
        pid: 9800 + outcomes.size,
        send() {
          ready.then(() => {
            if (rec.killed) return;
            rec.promptRan = true;
            emit("status", { status: "running" });
            emit("status", { status: "idle" });
            onExit({ code: 0 });
          });
        },
        cancel() {},
        kill() { rec.killed = true; onExit({ code: 1, error: "killed" }); },
      };
    },
  });
  const runner = new Runner({
    dir: rDir,
    adapters: { "antigravity-cli": makeAdapter(), codex: makeAdapter() },
    bgProbe: null,
  });
  t.after(() => { runner.shutdown(); rmDir(rDir, { recursive: true, force: true }); });

  const normalWarmId = runner.create({
    provider: posts[0].provider, model: posts[0].model, cwd: rDir, prompt: "warm normal neon review",
    meta: posts[0].meta,
  });
  reportedByAgent.set(normalWarmId, "gemini-4-neon-medium");

  // Cold catalog normal Neon Review with unset routed effort: admission omits vs.attested-effort; runner accepts gemini-4-neon-medium, rejects gemini-4-carbon-medium.
  modelProbeCache.delete("antigravity-cli");
  await create({
    config: { cwd },
    labels: {
      team, lane: bkLane, profile: "Review - Gemini", stakes: "normal",
      "vs.override-reason": reason, "vs.override-auth-ref": neonWin,
    },
  });
  assert.equal(posts.length, 2);
  assert.equal(posts[1].meta.thinkingOptionId, undefined);
  assert.equal(posts[1].meta.labels["vs.attested-model"], "gemini-4-neon");
  assert.equal(posts[1].meta.labels["vs.attested-effort"], undefined);
  assert.equal(posts[1].meta.labels["vs.attested-tier-a"], "na");

  const normalColdOk = runner.create({
    provider: posts[1].provider, model: posts[1].model, cwd: rDir, prompt: "cold normal neon review ok",
    meta: posts[1].meta,
  });
  reportedByAgent.set(normalColdOk, "gemini-4-neon-medium");

  const normalColdWrongBase = runner.create({
    provider: posts[1].provider, model: posts[1].model, cwd: rDir, prompt: "cold normal neon wrong base",
    meta: posts[1].meta,
  });
  reportedByAgent.set(normalColdWrongBase, "gemini-4-carbon-medium");

  // Legacy model-only codex record reporting gpt-6.2-sol[medium]: accepted.
  const legacyCodexId = runner.create({
    provider: "codex", model: "gpt-6.2-sol", cwd: rDir, prompt: "legacy codex model-only",
    meta: {
      team, lane: bkLane, role: "worker", profile: "Review",
      labels: { "vs.attested-model": "gpt-6.2-sol", "vs.attested-tier-a": "na" },
    },
  });
  reportedByAgent.set(legacyCodexId, "gpt-6.2-sol[medium]");

  await new Promise((r) => setTimeout(r, 120));
  assert.equal(outcomes.get(normalWarmId)?.promptRan, true, "warm normal Neon Review starts");
  assert.equal(outcomes.get(normalWarmId)?.killed, false, "warm normal Neon Review not killed");
  assert.equal(outcomes.get(normalColdOk)?.promptRan, true, "cold normal Neon Review starts");
  assert.equal(outcomes.get(normalColdOk)?.killed, false, "cold normal Neon Review not killed");
  assert.equal(outcomes.get(normalColdWrongBase)?.killed, true, "cold normal Neon Review with wrong base refused");
  assert.equal(outcomes.get(normalColdWrongBase)?.promptRan, false, "cold normal Neon Review with wrong base did not run");
  assert.equal(outcomes.get(legacyCodexId)?.promptRan, true, "legacy codex model-only [medium] accepted");
  assert.equal(outcomes.get(legacyCodexId)?.killed, false, "legacy codex model-only [medium] not killed");

  // 3. Tier A Review with unset effort: resolves explicit attested effort when catalog advertises default, or is refused on cold catalog.
  const claudeImpl = { ...implementer, id: "rn-impl-claude", provider: "claude", model: "claude-sonnet-5-5" };
  setPaseo(roster(hubAgent, claudeImpl));
  const astraWin = logDecision(hub.id, `review-override-auth lanes=bk-* until=${until4h} model=gpt-6.3-astra; 3024-r3-tierA`, new Date(now - 58_000).toISOString());

  modelProbeCache.set("codex", {
    at: Date.now(),
    value: {
      at: Date.now(),
      models: [{ id: "gpt-6.3-astra[medium]" }, { id: "gpt-6.3-astra[high]" }],
    },
  });
  await spawn({
    provider: "codex", model: "gpt-6.3-astra",
    stakes: "tierA-security", stakesReason: "tierA unset effort with warm catalog",
    overrideReason: reason, overrideAuthRef: astraWin, labels: { lane: bkLane },
  });
  assert.equal(posts.length, 3);
  assert.ok(posts[2].meta.labels["vs.attested-effort"], "Tier A with warm catalog gets explicit vs.attested-effort");
  assert.equal(posts[2].meta.thinkingOptionId, posts[2].meta.labels["vs.attested-effort"]);
  assert.equal(posts[2].meta.labels["vs.attested-tier-a"], "pass");

  // Cold catalog + unset effort on Tier A Review still resolves an explicit attested effort (never leaves vs.attested-effort unset).
  modelProbeCache.delete("codex");
  await create({
    config: { cwd },
    labels: {
      team, lane: bkLane, profile: "Review - Sonnet", stakes: "tierA-security",
      "vs.stakes-reason": "tierA unset effort with cold catalog",
      "vs.override-reason": reason, "vs.override-auth-ref": astraWin,
    },
  });
  assert.equal(posts.length, 4);
  assert.ok(posts[3].meta.labels["vs.attested-effort"], "Tier A with unset effort always gets explicit vs.attested-effort");
  assert.equal(posts[3].meta.thinkingOptionId, posts[3].meta.labels["vs.attested-effort"]);
  assert.equal(posts[3].meta.labels["vs.attested-tier-a"], "pass");
});

test("idea-3024 r3 H2: native Claude effort canonicalizes once, persists canonical value, passes --effort, and refuses unsupported attested effort", async t => {
  const { Runner, attestedModelMatches, canonicalClaudeEffort } = await import("../runner/runner.mjs");
  const { createClaudeAdapter } = await import("../runner/adapters/claude.mjs");
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const { mkdtempSync: mkTmp, rmSync: rmDir } = await import("node:fs");
  const { tmpdir: osTmp } = await import("node:os");
  const rDir = mkTmp(join(osTmp(), "vs-3024-r3-h2-"));

  // 1. Single canonicalizer shared with adapter.
  assert.equal(canonicalClaudeEffort("High"), "high");
  assert.equal(canonicalClaudeEffort(" high "), "high");
  assert.equal(canonicalClaudeEffort("minimal"), null);
  assert.equal(canonicalClaudeEffort("bogus"), null);

  // Unsupported Claude effort is refused at launch and session verification.
  assert.equal(attestedModelMatches("claude-opus-5-5", "claude-opus-5-5", "claude", { attestedEffort: "minimal", actualEffort: "minimal" }), false);
  assert.equal(attestedModelMatches("claude-opus-5-5", "claude-opus-5-5", "claude", { attestedEffort: "minimal", session: true }), false);
  assert.equal(attestedModelMatches("claude-opus-5-5", "claude-opus-5-5", "claude", { attestedEffort: "high", actualEffort: "High" }), true);
  assert.equal(attestedModelMatches("claude-opus-5-5", "claude-opus-5-5", "claude", { attestedEffort: "high", actualEffort: null }), false);

  // 2. Real createClaudeAdapter with stubbed spawnImpl captures exact CLI argv.
  const spawnedArgs = [];
  const fakeSpawn = (cmd, args) => {
    spawnedArgs.push({ cmd, args: [...args] });
    const child = new EventEmitter();
    child.pid = 9900 + spawnedArgs.length;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.on("data", () => {
      child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: `sess-claude-${spawnedArgs.length}`, model: "claude-opus-5-5" }) + "\n");
      child.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "ok" }) + "\n");
    });
    child.kill = () => { child.emit("exit", 0, null); };
    return child;
  };
  const claudeAdapter = createClaudeAdapter({
    spawnImpl: fakeSpawn,
    mcp: false,
    promptsDir: join(rDir, "prompts"),
    readySettleMs: 10,
  });
  const runner = new Runner({
    dir: rDir,
    adapters: { claude: claudeAdapter },
    parkGraceMs: 60_000,
    bgProbe: null,
  });
  t.after(() => { runner.shutdown(); rmDir(rDir, { recursive: true, force: true }); });

  // Raw "High" on create -> persisted canonical "high", launch args carry --effort high.
  const id = runner.create({
    provider: "claude", model: "claude-opus-5-5", cwd: rDir, prompt: "first claude review",
    meta: {
      team, lane, role: "worker", profile: "Review", thinkingOptionId: "High",
      labels: { "vs.attested-model": "claude-opus-5-5", "vs.attested-effort": "high", "vs.attested-tier-a": "pass" },
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(runner.status(id).meta.thinkingOptionId, "high", "create persists canonical effort");
  assert.equal(spawnedArgs.length, 1);
  const idx1 = spawnedArgs[0].args.indexOf("--effort");
  assert.ok(idx1 !== -1 && spawnedArgs[0].args[idx1 + 1] === "high", "launch args carry --effort high");

  // updateMeta with raw " high" -> persisted canonical "high"; resume after park carries --effort high.
  runner.updateMeta(id, { thinkingOptionId: " high" });
  const metaEvents = runner.timeline(id).filter((e) => e.type === "meta");
  assert.equal(metaEvents.at(-1)?.patch?.thinkingOptionId, "high", "updateMeta persists canonical effort");
  assert.equal(runner.status(id).meta.thinkingOptionId, "high");

  runner.park(id);
  runner.send(id, "resumed claude review");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(spawnedArgs.length, 2);
  const idx2 = spawnedArgs[1].args.indexOf("--effort");
  assert.ok(idx2 !== -1 && spawnedArgs[1].args[idx2 + 1] === "high", "resumed launch args carry --effort high");

  // updateMeta with unsupported Claude effort ("minimal") is refused (403).
  await assert.rejects(
    () => Promise.resolve().then(() => runner.updateMeta(id, { thinkingOptionId: "minimal" })),
    (err) => err?.status === 403 && /attested/i.test(String(err?.message ?? "")),
  );

  // Attested Claude Review whose attested effort is unsupported by Claude CLI ("minimal") is refused before spawning.
  const spawnsBefore = spawnedArgs.length;
  const badId = runner.create({
    provider: "claude", model: "claude-opus-5-5", cwd: rDir, prompt: "unsupported effort review",
    meta: {
      team, lane, role: "worker", profile: "Review", thinkingOptionId: "minimal",
      labels: { "vs.attested-model": "claude-opus-5-5", "vs.attested-effort": "minimal", "vs.attested-tier-a": "pass" },
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(spawnedArgs.length, spawnsBefore, "unsupported Claude effort never spawns CLI");
  assert.ok(runner.timeline(badId).some((e) => e.type === "error" && e.code === "ATTESTED_MODEL_MISMATCH"));
});

test("idea-3116/3117: opencode-go Review routes kimi-k3.1-pro and minimax-m3 with effort 'default' while effort-bearing providers stay strict", async () => {
  const { resolveRoute } = await import("../server/role-route.mjs");
  const { attestedModelMatches } = await import("../runner/runner.mjs");
  const base = { role: "review", stakes: "normal", routingModes: {}, advertisedModels: {}, caps: ["claude", "agy-claude", "antigravity-cli", "codex"] };

  // Unpinned Review failover to opencode-go lands on kimi-k3.1-pro with effort "default" (not "medium").
  const kimiRoute = resolveRoute({ ...base, writers: ["gemini"] });
  assert.equal(kimiRoute.provider, "opencode-go");
  assert.equal(kimiRoute.model, "opencode-go/kimi-k3.1-pro");
  assert.equal(kimiRoute.effort, "default");

  // With kimi excluded as writer, failover lands on minimax-m3 with effort "default" (not "medium").
  const miniRoute = resolveRoute({ ...base, writers: ["kimi", "gemini"] });
  assert.equal(miniRoute.provider, "opencode-go");
  assert.equal(miniRoute.model, "opencode-go/minimax-m3");
  assert.equal(miniRoute.effort, "default");

  // Providers that DO support effort still route medium (normal) / high (tierA) and fail closed on mismatch.
  for (const prov of ["antigravity-cli", "codex", "claude"]) {
    const norm = resolveRoute({ role: "review", stakes: "normal", routingModes: {}, advertisedModels: {}, caps: [], explicit: { provider: prov } });
    const ta = resolveRoute({ role: "review", stakes: "tierA-security", routingModes: {}, advertisedModels: {}, caps: [], explicit: { provider: prov } });
    assert.equal(norm.effort, "medium", `${prov} normal review stays medium`);
    assert.equal(ta.effort, "high", `${prov} tierA review stays high`);
  }
  assert.equal(attestedModelMatches("opencode-go/kimi-k3.1-pro", "opencode-go/kimi-k3.1-pro", "opencode", { attestedEffort: "default", actualEffort: "default", session: true }), true);
  assert.equal(attestedModelMatches("opencode-go/kimi-k3.1-pro", "opencode-go/kimi-k3.1-pro", "opencode", { attestedEffort: "default", actualEffort: "low", session: true }), false);
  assert.equal(attestedModelMatches("opencode-go/kimi-k3.1-pro", "opencode-go/kimi-k3.1-pro", "opencode", { attestedEffort: "default", actualEffort: null, session: true }), false);
  assert.equal(attestedModelMatches("gemini-4-neon", "gemini-4-neon-medium", "antigravity-cli", { attestedEffort: "high", session: true, tierA: true }), false);
  assert.equal(attestedModelMatches("gpt-6.3-astra", "gpt-6.3-astra", "codex", { attestedEffort: "high", actualEffort: null, session: true, tierA: true }), false);
  assert.equal(attestedModelMatches("claude-opus-5-5", "claude-opus-5-5", "claude", { attestedEffort: "high", actualEffort: "medium", session: true, tierA: true }), false);
});

test("idea-3172: an owner grant:<id> ref never authorizes a Review provider/model pin and is not consumed by it", async t => {
  const { mintGrant, liveGrant } = await import("../server/review-override-grants.mjs");
  const { spawn, posts, setPaseo } = rig(t);
  setPaseo(roster(hubAgent, implementer));
  const { grant } = mintGrant({ team, lane, caller: worker.id, cardId: "ny-00000000000000000009" });
  await assert.rejects(() => spawn({ provider, overrideReason: reason, overrideAuthRef: `grant:${grant.id}` }), refused);
  assert.equal(posts.length, 0);
  assert.ok(liveGrant(`grant:${grant.id}`), "not consumed");
});

test("idea-3614 B4: lane @code/id canonicalization, cross-team fail-closed, removed/ambiguous fail-closed", async t => {
  const teamsPath = join(home, "teams.json");
  const originalTeams = readFileSync(teamsPath);
  t.after(() => writeFileSync(teamsPath, originalTeams));
  const bugLaneId = "bug-chaser";
  writeFileSync(teamsPath, JSON.stringify({
    teams: [
      {
        id: team,
        lanes: [
          { id: team },
          { id: lane },
          { id: bugLaneId, name: "Bug Chaser", code: "bug" },
          { id: "removed-lane", code: "oldb", state: "removed" },
          { id: "dup-a", code: "dup" },
          { id: "dup-b", code: "dup" },
        ],
      },
      {
        id: "other-team",
        lanes: [{ id: "other-team" }, { id: "other-only", code: "oth" }],
      },
    ],
  }));

  const bugCaller = { id: "rn-bug-b4", role: "worker", lane: bugLaneId, team };
  const bugCodeCaller = { id: "rn-bug-code-b4", role: "worker", lane: "@bug", team };
  const bugImpl = { ...implementer, id: "rn-bug-impl", labels: { ...implementer.labels, lane: bugLaneId } };
  const { spawn, posts, setPaseo } = rig(t, bugCaller);
  const { spawn: spawnCode, posts: postsCode, setPaseo: setPaseoCode } = rig(t, bugCodeCaller);
  const api = roster(hubAgent, bugImpl);
  setPaseo(api);
  setPaseoCode(api);

  // idea-3666: @code / bare code are canonicalized at issue time via formatReviewOverrideAuth(..., canonicalizeLane);
  // raw handles written directly to the log without canonicalization fail closed at redeem time.
  const canonAtIssue = (raw) => {
    const q = String(raw ?? "").trim().replace(/^@+/, "").toLowerCase();
    return q === "bug" || q === "bug-chaser" ? bugLaneId : "";
  };
  assert.deepEqual(parseReviewOverrideAuth("review-override-auth caller=rn-bug-b4 lane=@bug"), {
    caller: "rn-bug-b4", lane: "@bug", note: "",
  });
  assert.equal(parseReviewOverrideAuth("review-override-auth caller=@rn-bug-b4 lane=@bug"), null);
  assert.equal(
    formatReviewOverrideAuth({ caller: bugCaller.id, lane: "@bug", canonicalizeLane: canonAtIssue }),
    `review-override-auth caller=${bugCaller.id} lane=${bugLaneId}`,
  );
  assert.throws(() => formatReviewOverrideAuth({ caller: bugCaller.id, lane: "@bug" }), /invalid lane id/);

  // Issued via canonicalizeLane -> stores canonical lane id and authorizes caller.
  const refAtCode = logDecision(hub.id, formatReviewOverrideAuth({ caller: bugCaller.id, lane: "@bug", canonicalizeLane: canonAtIssue }));
  await spawn({ provider, model, overrideReason: reason, overrideAuthRef: refAtCode });
  assert.equal(posts.length, 1);

  // Bare code issued via canonicalizeLane -> stores canonical lane id and authorizes caller.
  const refBareCode = logDecision("owner", formatReviewOverrideAuth({ caller: bugCaller.id, lane: "bug", canonicalizeLane: canonAtIssue }));
  await spawn({ provider, model, overrideReason: reason, overrideAuthRef: refBareCode });
  assert.equal(posts.length, 2);

  // Raw uncanonicalized @code or bare code in the log fails closed (idea-3666).
  const refRawAtCode = logDecision(hub.id, `review-override-auth caller=${bugCaller.id} lane=@bug`);
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refRawAtCode }), refused);
  const refRawBareCode = logDecision("owner", `review-override-auth caller=${bugCaller.id} lane=bug`);
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refRawBareCode }), refused);

  // Canonical lane id in decision matches @code on caller.
  const refCanonForCode = logDecision(hub.id, `review-override-auth caller=${bugCodeCaller.id} lane=${bugLaneId}`);
  await spawnCode({ provider, model, overrideReason: reason, overrideAuthRef: refCanonForCode });
  assert.equal(postsCode.length, 1);

  // Standing window prefix glob matches @code caller via its canonical id.
  const now = Date.now();
  const refWindow = logDecision("owner", `review-override-auth lanes=bug-* until=${new Date(now + 2 * 60 * 60_000).toISOString()} model=${model}`, new Date(now - 60_000).toISOString());
  await spawnCode({ provider, model, overrideReason: reason, overrideAuthRef: refWindow });
  assert.equal(postsCode.length, 2);

  // Cross-team code, removed lane code, and ambiguous code all fail closed.
  const refCrossTeam = logDecision("owner", `review-override-auth caller=${bugCaller.id} lane=other-only`);
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refCrossTeam }), refused);
  const refCrossTeamCode = logDecision("owner", `review-override-auth caller=${bugCaller.id} lane=@oth`);
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refCrossTeamCode }), refused);
  const refRemoved = logDecision("owner", `review-override-auth caller=${bugCaller.id} lane=@oldb`);
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refRemoved }), refused);
  const refDup = logDecision("owner", `review-override-auth caller=${bugCaller.id} lane=@dup`);
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refDup }), refused);

  // H1/M1: matching unresolved handles (removed code, removed id, ambiguous code) fail closed
  // even when the caller's own assigned lane is that same unresolved handle.
  const unresolvedAt = Date.now();
  assert.equal(
    matchReviewOverrideAuth("review-override-auth caller=rn-u lane=@dup", {
      caller: "rn-u", lane: "@dup", issuedAt: unresolvedAt - 1000, now: unresolvedAt, canonicalizeLane: () => "",
    }),
    "",
  );
  assert.equal(
    matchReviewOverrideAuth("review-override-auth caller=rn-u lane=@dup", {
      caller: "rn-u", lane: "@dup", issuedAt: unresolvedAt - 1000, now: unresolvedAt,
    }),
    "",
  );
  assert.equal(
    matchReviewOverrideAuth("review-override-auth caller=rn-u lane=removed-lane", {
      caller: "rn-u", lane: "removed-lane", issuedAt: unresolvedAt - 1000, now: unresolvedAt, canonicalizeLane: () => "",
    }),
    "",
  );
  for (const [callerLane, recLane] of [
    ["@oldb", "@oldb"],
    ["@oldb", "removed-lane"],
    ["removed-lane", "removed-lane"],
    ["@dup", "@dup"],
  ]) {
    const uCaller = { id: `rn-u-${callerLane.replace(/[^a-z0-9]/gi, "")}-${recLane.replace(/[^a-z0-9]/gi, "")}`, role: "worker", lane: callerLane, team };
    const { spawn: spawnUnres, posts: postsUnres, setPaseo: setPaseoUnres } = rig(t, uCaller);
    setPaseoUnres(roster(hubAgent, { ...implementer, id: "rn-u-impl", labels: { ...implementer.labels, lane: callerLane } }));
    const uRef = logDecision("owner", `review-override-auth caller=${uCaller.id} lane=${recLane}`);
    await assert.rejects(
      () => spawnUnres({ provider, model, overrideReason: reason, overrideAuthRef: uRef }),
      (err) => {
        assert.equal(err.code, "REVIEW_OVERRIDE_UNAUTHORIZED");
        assert.equal(err.status, 403);
        assert.match(err.message, /not a live unique lane/);
        return true;
      },
    );
    assert.equal(postsUnres.length, 0);
  }

  // Canonicalization does not waive writer-family or allow non-Overlord issuer.
  const peer = { id: "rn-bug-lead", labels: { team, lane: bugLaneId, role: "lead" } };
  setPaseo(roster(hubAgent, peer, bugImpl));
  const refPeer = logDecision(peer.id, `review-override-auth caller=${bugCaller.id} lane=@bug`);
  await assert.rejects(() => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refPeer }), refused);
  await assert.rejects(
    () => spawn({ provider, model, overrideReason: reason, overrideAuthRef: refAtCode, labels: { writer: provider } }),
    { code: "REVIEW_WAITS_WRITER_FAMILY" },
  );
  assert.equal(posts.length, 2);
});

test("idea-3614 B4: reviewOverrideGrant falls back team from caller before unassigned and still fails closed", async () => {
  const overlord = { kind: "agent", id: "rn-h", role: "lead", overlord: true, team };
  for (const emptyTeam of ["", undefined, "unassigned", UNASSIGNED_TEAM_ID]) {
    const g = await reviewOverrideGrant({ caller: overlord, team: emptyTeam, reason });
    assert.equal(g.auth, "overlord");
    assert.equal(g.cause, "");
  }
  const wrongTeam = await reviewOverrideGrant({ caller: overlord, team: "other-team", reason });
  assert.equal(wrongTeam.cause, "missing-auth");
  assert.match(wrongTeam.detail, /does not match target team other-team/);

  for (const emptyTeam of ["unassigned", UNASSIGNED_TEAM_ID]) {
    const noTeam = await reviewOverrideGrant({ caller: { kind: "agent", id: "rn-no-team", role: "lead", overlord: true, team: "" }, team: emptyTeam, reason });
    assert.equal(noTeam.cause, "missing-auth");
    assert.match(noTeam.detail, /has no Squad team/);

    const unassignedSelf = await reviewOverrideGrant({ caller: { kind: "agent", id: "rn-ua", role: "lead", overlord: true, team: emptyTeam }, team: emptyTeam, reason });
    assert.equal(unassignedSelf.cause, "missing-auth");
    assert.match(unassignedSelf.detail, /has no Squad team/);

    const invalidNoTeam = await reviewOverrideGrant({ caller: { kind: "agent", id: "rn-ua-ref", role: "worker", team: emptyTeam }, team: emptyTeam, reason, ref: "2026-12-24T00:00:00.000Z" });
    assert.equal(invalidNoTeam.cause, "invalid-decision");
    assert.match(invalidNoTeam.detail, /has no Squad team/);
  }
});

test("idea-3614 B4 H1: canonicalOverrideLane refuses id/alias, name, and code collisions in both directions", async t => {
  const teamsPath = join(home, "teams.json");
  const originalTeams = readFileSync(teamsPath);
  t.after(() => writeFileSync(teamsPath, originalTeams));

  // Registry shape from test/studio-scheduler-promises.test.mjs:168 plus name and code collisions.
  const collisionLanes = [
    { id: team },
    { id: "design", aliases: ["art"] },
    { id: "art" },
    { id: "studio-a", name: "Studio" },
    { id: "studio-b", name: "Studio" },
    { id: "named-owner", name: "beta" },
    { id: "beta" },
    { id: "code-owner", code: "gam" },
    { id: "gam" },
    { id: "dup-code-a", code: "dcod" },
    { id: "dup-code-b", code: "dcod" },
    { id: "removed-alias", aliases: ["clean"], state: "removed" },
    { id: "clean" },
  ];
  const runCollisionCase = async (lanes, callerLane, recLane, shouldAllow, label) => {
    writeFileSync(teamsPath, JSON.stringify({ teams: [{ id: team, lanes }] }));
    const cId = `rn-col-${Math.random().toString(36).slice(2, 8)}`;
    const cCaller = { id: cId, role: "worker", lane: callerLane, team };
    const { spawn: spawnC, posts: postsC, setPaseo: setPaseoC } = rig(t, cCaller);
    setPaseoC(roster(hubAgent, { ...implementer, id: `${cId}-impl`, labels: { ...implementer.labels, lane: callerLane } }));
    const cRef = logDecision(hub.id, `review-override-auth caller=${cId} lane=${recLane}`);
    if (shouldAllow) {
      await spawnC({ provider, model, overrideReason: reason, overrideAuthRef: cRef });
      assert.equal(postsC.length, 1, label);
    } else {
      await assert.rejects(
        () => spawnC({ provider, model, overrideReason: reason, overrideAuthRef: cRef }),
        refused,
        label,
      );
      assert.equal(postsC.length, 0, label);
    }
  };

  // Both directions of {id:"design", aliases:["art"]} then {id:"art"} (and reversed order).
  for (const lanes of [
    collisionLanes,
    [{ id: team }, { id: "art" }, { id: "design", aliases: ["art"] }],
  ]) {
    await runCollisionCase(lanes, "art", "design", false, "caller=art decision=design refused");
    await runCollisionCase(lanes, "design", "art", false, "caller=design decision=art refused");
    await runCollisionCase(lanes, "art", "art", true, "caller=art decision=art allowed (exact lane id wins over alias)");
    await runCollisionCase(lanes, "design", "design", true, "caller=design decision=design allowed (unambiguous)");
  }

  // Case-insensitive alias vs id collision.
  const caseLanes = [{ id: team }, { id: "design", aliases: ["Art"] }, { id: "art" }];
  await runCollisionCase(caseLanes, "art", "design", false, "case-insensitive caller=art decision=design refused");
  await runCollisionCase(caseLanes, "design", "Art", false, "case-insensitive caller=design decision=Art refused");

  // Name collisions: two lanes sharing a name, and a lane name equaling another lane's id.
  await runCollisionCase(collisionLanes, "studio-a", "Studio", false, "duplicate name decision refused");
  await runCollisionCase(collisionLanes, "Studio", "studio-a", false, "duplicate name caller refused");
  await runCollisionCase(collisionLanes, "beta", "named-owner", false, "caller=beta decision=named-owner refused");
  await runCollisionCase(collisionLanes, "named-owner", "beta", false, "caller=named-owner decision=beta refused");

  // Explicit stored code collisions: code=id and duplicate stored codes.
  await runCollisionCase(collisionLanes, "gam", "code-owner", false, "caller=gam decision=code-owner refused");
  await runCollisionCase(collisionLanes, "code-owner", "@gam", false, "caller=code-owner decision=@gam refused");
  await runCollisionCase(collisionLanes, "dup-code-a", "@dcod", false, "duplicate stored code decision refused");
  await runCollisionCase(collisionLanes, "@dcod", "dup-code-a", false, "duplicate stored code caller refused");

  // Generated code collision: `delta` gets generated code "Del", colliding with lane id `del`.
  const genCodeLanes = [{ id: team }, { id: "delta" }, { id: "del" }];
  await runCollisionCase(genCodeLanes, "del", "delta", false, "generated code vs id: caller=del decision=delta refused");
  await runCollisionCase(genCodeLanes, "delta", "@del", false, "generated code vs id: caller=delta decision=@del refused");
  await runCollisionCase(genCodeLanes, "delta", "delta", true, "generated code collision does not block unambiguous delta");

  // Removed lane holding an alias does not collide with a live lane of the same id.
  await runCollisionCase(collisionLanes, "clean", "clean", true, "removed alias does not block live id");

  // Live desk vs desk-redesign layout: exact id `desk` wins over desk-redesign's stored code `Desk`.
  const deskLanes = [
    { id: team },
    { id: "desk", name: "Desk", code: "Des" },
    { id: "desk-redesign", name: "Desk Redesign", code: "Desk" },
  ];
  await runCollisionCase(deskLanes, "desk", "desk", true, "desk caller + desk decision allowed");
  await runCollisionCase(deskLanes, "desk-redesign", "desk", false, "desk-redesign caller + desk decision refused");
  await runCollisionCase(deskLanes, "desk", "desk-redesign", false, "desk caller + desk-redesign decision refused");
  await runCollisionCase(deskLanes, "desk", "Desk", false, "desk caller + non-canonical Desk decision refused (idea-3666)");
  await runCollisionCase(deskLanes, "Desk", "desk", true, "Desk caller + canonical desk decision allowed (case-insensitive caller id -> desk)");
  await runCollisionCase(deskLanes, "desk-redesign", "Desk", false, "desk-redesign caller + Desk decision refused");
  await runCollisionCase(deskLanes, "Desk", "desk-redesign", false, "Desk caller + desk-redesign decision refused");
  await runCollisionCase(deskLanes, "desk-redesign", "desk-redesign", true, "desk-redesign caller + desk-redesign decision allowed");

  // Duplicate live ids differing only in case fail closed.
  const dupIdCaseLanes = [{ id: team }, { id: "DupCase" }, { id: "dupcase" }];
  await runCollisionCase(dupIdCaseLanes, "dupcase", "dupcase", false, "case-colliding duplicate ids refused (lowercase)");
  await runCollisionCase(dupIdCaseLanes, "DupCase", "dupcase", false, "case-colliding duplicate ids refused (mixed vs lower)");
  await runCollisionCase(dupIdCaseLanes, "DupCase", "DupCase", false, "case-colliding duplicate ids refused (mixed)");
});

test("idea-3614 B4: specific refusal text (expected caller/lane, hub lead unverifiable, expired) and pin-only hints", async t => {
  const { VS_TOOLS } = await import("../server/mcp/tools.mjs");
  const { spawn, setPaseo } = rig(t);
  setPaseo(roster(hubAgent, implementer));

  // Scope mismatch names expected caller=<id> lane=<id>.
  const wrongRef = logDecision("owner", `review-override-auth caller=rn-other lane=elsewhere`);
  await assert.rejects(
    () => spawn({ provider, model, overrideReason: reason, overrideAuthRef: wrongRef }),
    (err) => {
      assert.equal(err.code, "REVIEW_OVERRIDE_UNAUTHORIZED");
      assert.match(err.message, /expected caller=rn-w lane=feature/);
      assert.match(err.message, /provider\/model pin only/);
      return true;
    },
  );
  assert.match(audit().at(-1).text, /cause=invalid-decision .*detail="expected caller\\u003drn-w lane\\u003dfeature/);
  assert.match(audit().at(-1).reviewOverride.detail, /expected caller=rn-w lane=feature \(got rn-other\/elsewhere\)/);

  // Expired caller-bound decision names expired.
  const expiredRef = logDecision("owner", directive, new Date(Date.now() - 20 * 60_000).toISOString());
  await assert.rejects(
    () => spawn({ provider, model, overrideReason: reason, overrideAuthRef: expiredRef }),
    (err) => {
      assert.equal(err.code, "REVIEW_OVERRIDE_UNAUTHORIZED");
      assert.match(err.message, /expired/);
      return true;
    },
  );
  assert.match(audit().at(-1).text, /cause=invalid-decision .*expired/);

  // L1: malformed overrideAuthRef (non-ISO and ISO-shaped invalid date) is not echoed in the refusal message or audit row.
  for (const badRef of ["secret-injected-ref-token", "2026-02-30T12:00:00.000Z"]) {
    await assert.rejects(
      () => spawn({ provider, model, overrideReason: reason, overrideAuthRef: badRef }),
      (err) => {
        assert.equal(err.code, "REVIEW_OVERRIDE_UNAUTHORIZED");
        assert.match(err.message, /invalid overrideAuthRef timestamp \(expected ISO UTC/);
        assert.ok(!err.message.includes(badRef), `refusal must not echo ${badRef}`);
        return true;
      },
    );
    assert.ok(!audit().at(-1).text.includes(badRef), `audit text must not echo ${badRef}`);
    assert.ok(!audit().at(-1).reviewOverride.detail.includes(badRef), `audit detail must not echo ${badRef}`);
  }

  // Unavailable/conflicting hub roster names hub lead unverifiable.
  const hubRef = logDecision(hub.id, directive);
  setPaseo({ agents: { list: async () => { throw new Error("roster down"); } } });
  await assert.rejects(
    () => spawn({ provider, model, overrideReason: reason, overrideAuthRef: hubRef }),
    (err) => {
      assert.equal(err.code, "REVIEW_OVERRIDE_UNAUTHORIZED");
      assert.match(err.message, /hub lead unverifiable/);
      return true;
    },
  );
  assert.match(audit().at(-1).text, /cause=invalid-decision .*hub lead unverifiable/);

  // MCP tool description and CLI help both clarify provider/model pin only and pair verdict form.
  assert.match(VS_TOOLS.spawn_worker.description, /provider\/model pin only/);
  const vsSource = readFileSync(join(process.cwd(), "cli", "vs.mjs"), "utf8");
  assert.match(vsSource, /overrideAuthRef authorizes a provider\/model pin only/);
  assert.match(vsSource, /vs verdict <id1> <id2> --branch <b> --cwd <w>/);
});

test("idea-3666: override records canonicalize lane at issue and never rebind on registry change at redeem", async t => {
  const teamsPath = join(home, "teams.json");
  const originalTeams = readFileSync(teamsPath);
  t.after(() => writeFileSync(teamsPath, originalTeams));

  // Registry at issue time: @bug -> bug-chaser.
  const teamsAtIssue = [
    {
      id: team,
      lanes: [
        { id: team },
        { id: "bug-chaser", name: "Bug Chaser", code: "bug" },
        { id: "bug-v2", name: "Bug V2" },
      ],
    },
  ];
  writeFileSync(teamsPath, JSON.stringify({ teams: teamsAtIssue }));

  const now = Date.now();
  // 1. Pre-existing / raw handle record (lane=@bug or lane=bug) must fail closed at redeem time,
  //    even if a registry change moves code "bug" to bug-v2 within 15 minutes.
  const canonAfterChange = (raw) => {
    const q = String(raw ?? "").trim().replace(/^@+/, "").toLowerCase();
    if (q === "bug" || q === "bug-v2") return "bug-v2";
    if (q === "bug-chaser") return "bug-chaser";
    return "";
  };
  assert.equal(
    matchReviewOverrideAuth("review-override-auth caller=rn-3666 lane=@bug", {
      caller: "rn-3666", lane: "bug-v2", issuedAt: now - 1000, now, canonicalizeLane: canonAfterChange,
    }),
    "",
    "raw @bug handle must not rebind to bug-v2 after registry change",
  );
  assert.equal(
    matchReviewOverrideAuth("review-override-auth caller=rn-3666 lane=bug", {
      caller: "rn-3666", lane: "bug-v2", issuedAt: now - 1000, now, canonicalizeLane: canonAfterChange,
    }),
    "",
    "raw bare code handle must not rebind to bug-v2 after registry change",
  );
  assert.equal(
    matchReviewOverrideAuth("review-override-auth caller=rn-3666 lane=@bug", {
      caller: "rn-3666", lane: "bug-chaser", issuedAt: now - 1000, now, canonicalizeLane: (v) => (v === "@bug" || v === "bug-chaser" ? "bug-chaser" : ""),
    }),
    "",
    "legacy record storing raw @bug handle fails closed",
  );

  // 2. Issuing with canonicalizeLane stores the canonical lane id, so a later registry change
  //    cannot shift the binding to bug-v2 while bug-chaser still redeems.
  const issued = formatReviewOverrideAuth({
    caller: "rn-3666",
    lane: "@bug",
    canonicalizeLane: (v) => (v === "@bug" || v === "bug-chaser" ? "bug-chaser" : ""),
  });
  assert.equal(issued, "review-override-auth caller=rn-3666 lane=bug-chaser");
  assert.equal(
    matchReviewOverrideAuth(issued, { caller: "rn-3666", lane: "bug-v2", issuedAt: now - 1000, now, canonicalizeLane: canonAfterChange }),
    "",
  );
  assert.equal(
    matchReviewOverrideAuth(issued, { caller: "rn-3666", lane: "bug-chaser", issuedAt: now - 1000, now, canonicalizeLane: canonAfterChange }),
    "caller",
  );
  // Issuing with raw @code without canonicalizeLane is refused.
  assert.throws(() => formatReviewOverrideAuth({ caller: "rn-3666", lane: "@bug" }), /invalid lane id/);
});
