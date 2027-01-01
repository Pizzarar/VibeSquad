import "./setup/hermetic.mjs";
import { PROVIDER_ALIASES } from "../runner/adapters/acp.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { verifiedReadOnlySpawnCaller, READ_ONLY_SPAWN_ERROR } from "../server/spawn-caller.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Runner, agentMay, spawnMetaForAgent } from "../runner/runner.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { RunnerBackend, spawnViaVsServer } from "../server/backend/runner-backend.mjs";
import { callTool } from "../server/mcp/tools.mjs";

const id = "rn-readonly";
const token = "fake-token";
const forged = { caller: { role: "lead" }, labels: { role: "worker", profile: "Implement" }, prompt: "test" };
const reason = /read.only.*(spawn|create)/i;

function fixture(profile, role = "worker", labels = {}) {
  const runner = Object.assign(Object.create(Runner.prototype), {
    tokensById: new Map([[id, token]]),
    status: () => ({ status: "running", meta: { profile, role, team: "sq", lane: "art", labels } }),
    hubLane: () => profile === "Overlord" ? "art" : "hub",
  });
  const calls = [];
  const verifyAgent = ({ id, token }) => runner.verifyAgent(id, token);
  const backend = { verifyAgent, createAgent(body) { calls.push(body); return { id: "fake" }; } };
  const middleware = createVibesquadMiddleware(process.cwd(), { backend });
  function post(path, body = forged, headers = { "x-vs-agent-id": id, "x-vs-agent-token": token }, raw) {
    const req = Object.assign(Readable.from([Buffer.from(raw ?? JSON.stringify(body))]), {
      method: "POST", url: "/__vibesquad/" + path, socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1", "content-type": "application/json", ...headers },
    });
    return new Promise((resolve, reject) => {
      const res = { setHeader() {}, end(data) { resolve(new Response(data, { status: res.statusCode })); } };
      Promise.resolve(middleware(req, res, reject)).catch(reject);
    });
  }
  const client = new RunnerBackend({
    client: { caller: { id, token }, env: { VIBESQUAD_PORT: "12345" } },
    spawnViaServer: (body, caller, opts) => spawnViaVsServer(body, caller, {
      ...opts, fetchImpl: (url, init) => post(new URL(url).pathname.slice("/__vibesquad/".length), JSON.parse(init.body), init.headers),
    }),
  });
  const tool = (name, args = forged) => callTool({
    identity: { agentId: id, token, role: "lead", profile: "Implement" },
    cwd: process.cwd(), exp14: false, verifyAgent, writeLog() {}, withBackend: (_opts, run) => run(backend),
  }, name, args);
  return { runner, backend, calls, post, client, tool };
}

for (const profile of ["Review", "UX Review", "Pre-check"]) {
  test(profile + " cannot create via HTTP, RunnerBackend or MCP", async () => {
    const { runner, calls, post, client, tool } = fixture(profile);
    const denied = e => e.status === 403 && reason.test(e.message);
    for (const path of ["runner/spawn", "brainstorm-restart", "lead-handoff", "lead-handoff/confirm", "handoff"]) {
      const res = await post(path);
      assert.equal(res.status, 403, path);
      assert.equal((await res.json()).error, READ_ONLY_SPAWN_ERROR);
    }
    await assert.rejects(client.createAgent({ labels: forged.labels, prompt: forged.prompt }), denied);
    for (const name of ["spawn_worker", "create_agent", "restart_buddy", "handoff_lead"]) {
      await assert.rejects(tool(name), denied);
    }
    assert.throws(() => spawnMetaForAgent(runner.verifyAgent(id, token), forged), denied);
    assert.equal(calls.length, 0);
  });
}

test("role, legacy names and protected route are independent read-only signals", () => {
  for (const args of [["Reviewer - Gemini"], ["UX Reviewer - Opus"], ["Check - Haiku"], ["Audit - DSF"],
    ["Scout - Flash"], ["audit_dsf"], ["Scout-Flash"], ["Fast"], ["pre_check"], [null, "review"], [null, "worker", { "vs.route": "tier=normal role=ux-review" }]]) {
    const { runner } = fixture(...args);
    assert.throws(() => spawnMetaForAgent(runner.verifyAgent(id, token)), reason, JSON.stringify(args));
  }
});

const spawningAgents = [["Implement", "worker"], ["Planner", "worker"], ["Mechanical - DSF", "worker"], ["Overlord", "lead"], ["Lead", "lead"], ["Buddy", "brainstorm"]];

test("authorized roles keep spawn access and revoked tokens fail verification", async () => {
  for (const [profile, role] of spawningAgents) {
    const { runner, calls, post, client, tool } = fixture(profile, role);
    const verified = runner.verifyAgent(id, token);
    assert.equal(verified.overlord, profile === "Overlord");
    assert.equal(spawnMetaForAgent(verified, forged).role, "worker");
    assert.equal((await post("runner/spawn")).status, 201);
    assert.equal(calls[0].caller.id, id);
    for (const name of ["spawn_worker", "create_agent"]) {
      await tool(name, { provider: "claude", model: "m", title: "fake", prompt: "test" });
    }
    runner.tokensById.clear();
    assert.equal((await post("runner/spawn")).status, 403);
    await assert.rejects(client.createAgent({ labels: forged.labels, prompt: forged.prompt }), { status: 403 });
    await assert.rejects(tool("spawn_worker"), { status: 403 });
    assert.equal(calls.length, 3);
  }
});

test("stored profile roleKey applies even without a route stamp", async t => {
  const path = join(process.env.TMPDIR, "custom-role.json");
  const previous = process.env.VIBESQUAD_PROFILES_PATH;
  t.after(() => {
    if (previous == null) delete process.env.VIBESQUAD_PROFILES_PATH;
    else process.env.VIBESQUAD_PROFILES_PATH = previous;
  });
  process.env.VIBESQUAD_PROFILES_PATH = path;
  writeFileSync(path, JSON.stringify({ profiles: [
    { name: "Inspector", role: "worker", roleKey: "pre-check" },
    { name: "Reader", role: "worker", roleKey: "review" },
  ] }));
  for (const profile of ["Inspector", "Reader"]) {
    const { post, tool, calls } = fixture(profile);
    for (const path of ["brainstorm-restart", "lead-handoff", "handoff"]) {
      const res = await post(path, {});
      assert.equal(res.status, 403, path);
      assert.equal((await res.json()).error, READ_ONLY_SPAWN_ERROR);
    }
    assert.equal((await post("runner/spawn")).status, 403);
    await assert.rejects(tool("spawn_worker"), reason);
    assert.equal(calls.length, 0);
  }
});

test("digest failover cannot inherit the Mechanical worker's spawn permission", async () => {
  const { post, tool } = fixture("Mechanical - DSF", "worker", { digestFor: "rn-parent" });
  assert.equal((await post("runner/spawn")).status, 403);
  await assert.rejects(tool("spawn_worker"), reason);
});

test("punctuation and explicit read-only execution signals survive verification", () => {
  for (const meta of [{ profile: "Review/Gemini" }, { profile: "Review: Security" }, { profile: "UX.Review" },
    { modeId: "read-only" }, { modeId: "ask" }, { readOnlyWorker: true }]) {
    const { runner } = fixture("Implement");
    runner.status = () => ({ status: "running", meta: { role: "worker", profile: "Implement", ...meta } });
    assert.throws(() => spawnMetaForAgent(runner.verifyAgent(id, token)), reason);
  }
});

test("worker admission requires a known profile and an unambiguous, readable registry", async t => {
  for (const profile of [null, "Unknown"]) {
    assert.equal((await fixture(profile).post("runner/spawn")).status, 403);
  }
  const path = join(process.env.TMPDIR, "roles.json");
  const previous = process.env.VIBESQUAD_PROFILES_PATH;
  t.after(() => {
    if (previous == null) delete process.env.VIBESQUAD_PROFILES_PATH;
    else process.env.VIBESQUAD_PROFILES_PATH = previous;
  });
  process.env.VIBESQUAD_PROFILES_PATH = path;
  const status = async (profile, route) => (await fixture(profile, "worker", { "vs.route": route }).post("runner/spawn")).status;
  for (const bad of ["{", "null", '{"roles":[]}', '{"profiles":false}']) {
    writeFileSync(path, bad);
    assert.equal(await status("Implement"), 403);
  }
  process.env.VIBESQUAD_PROFILES_PATH = process.env.TMPDIR;
  assert.equal(await status("Implement"), 403);
  process.env.VIBESQUAD_PROFILES_PATH = path;
  writeFileSync(path, JSON.stringify({ schemaVersion: 2, profiles: [{ name: "Builder", roleKey: "implement" }],
    roles: { review: { name: "Implement" }, "pre-check": { name: "Observer" }, planner: { name: "Architect" } } }));
  assert.equal(await status("Implement"), 403);
  assert.equal(await status("Observer", "role=implement"), 403);
  assert.equal(await status("Architect"), 201);
  assert.equal(await status("Builder"), 201);
  assert.equal(await status("Builder", "stakes=normal tier=- role=- why=default"), 201);
  assert.equal(await status("Unknown", "role=-"), 403);
  assert.equal(await status("Observer", "role=-"), 403);
  assert.equal(await status("Builder", "role=unknown"), 403);
  assert.equal(await status("Routed", "role=work-order"), 201);
});

function revivalFixture(profile, role, labels) {
  const base = fixture(profile, role, labels);
  const { backend } = base;
  let running = false;
  const mutations = [];
  const deliveries = [];
  const client = new RunnerBackend({
    rulesRenderer: async () => "",
    client: {
      verifyAgent: backend.verifyAgent,
      request(method, path, body, options) {
        assert.equal(method, "POST");
        assert.equal(path, "/agents/rn-child/input");
        if (!running) throw new Error("agent is not running");
        deliveries.push({ text: body.text, sender: options.caller?.id });
        return { ok: true };
      },
    },
  });
  Object.assign(client, {
    hookHost: async () => null,
    fetchAgent: async () => ({ agent: { archivedAt: 1, labels: { role: "worker", "vs.auto-archived": "1" } } }),
    listAgents: async () => [],
    unarchiveAgent() { mutations.push("unarchive"); running = true; },
    updateAgent: async () => mutations.push("update"),
    refreshAgent() { mutations.push("resume"); },
  });
  for (const method of ["fetchAgent", "sendAgentPrompt", "unarchiveAgent", "refreshAgent"]) {
    backend[method] = client[method].bind(client);
  }
  const target = { id: "rn-child", meta: { team: "sq", lane: "art", role: "worker", labels: { "vs.parent": id } } };
  return { ...base, client, mutations, deliveries, target, setRunning(value) { running = value; } };
}

for (const [profile, role] of spawningAgents) {
  test(profile + " can revive an auto-archived child and use direct unarchive and resume", async () => {
    const { runner, post, mutations, deliveries, target } = revivalFixture(profile, role);
    const caller = runner.verifyAgent(id, token);
    for (const action of ["input", "unarchive", "resume"]) {
      const state = action === "resume" ? { status: "lost" } : { archivedAt: 1 };
      assert.equal(agentMay(caller, action, { ...target, ...state }), true, action);
      const response = await post("runner/agents/rn-child/" + action, { text: "follow up" });
      assert.equal(response.ok, true, action + " " + response.status);
    }
    assert.deepEqual(mutations, ["unarchive", "update", "unarchive", "resume"]);
    assert.deepEqual(deliveries, [{ text: "follow up", sender: id }]);
  });
}

test("owner and internal sends revive archived workers without agent credentials", async () => {
  const { backend, mutations, deliveries } = revivalFixture("Review");
  const status = await handleRunnerApi({ method: "POST", url: "/__vibesquad/runner/agents/rn-child/input" }, {}, {
    caller: { kind: "owner" }, backend, readBody: async () => ({ text: "follow up" }), sendJson: (_, code) => code,
  });
  assert.equal(status, 200);
  assert.deepEqual(mutations, ["unarchive", "update"]);
  assert.deepEqual(deliveries, [{ text: "follow up", sender: undefined }]);
  for (const options of [{}, { caller: null }]) {
    const internal = revivalFixture("Review");
    await internal.client.sendAgentPrompt("rn-child", "internal follow-up", options);
    assert.deepEqual(internal.mutations, ["unarchive", "update"]);
    assert.deepEqual(internal.deliveries, [{ text: "internal follow-up", sender: undefined }]);
  }
});

test("Review can report to a live agent but cannot revive an auto-archived child", async () => {
  const { runner, post, client, mutations, target, setRunning } = revivalFixture("Review");
  const caller = runner.verifyAgent(id, token);
  for (const action of ["input", "unarchive", "resume"]) {
    const res = await post("runner/agents/rn-child/" + action, { text: "report" });
    assert.equal(res.status, 403, action);
    assert.equal((await res.json()).error, READ_ONLY_SPAWN_ERROR);
    assert.equal(agentMay(caller, action, { ...target, archivedAt: 1 }), false);
  }
  for (const status of ["lost", "parked"]) assert.equal(agentMay(caller, "input", { ...target, status }), false);
  assert.deepEqual(mutations, []);
  setRunning(true);
  assert.equal(agentMay(caller, "input", { ...target, status: "running" }), true);
  assert.equal((await post("runner/agents/rn-child/input", { text: "report" })).ok, true);
  setRunning(false);
  // In an agent process the runner client supplies the caller even without opts.caller.
  client.rc.caller = { id, token };
  await assert.rejects(client.sendAgentPrompt("rn-child", "retry"), { status: 403 });
  let checks = 0;
  client.rc.verifyAgent = () => ++checks === 1 ? { id, role: "lead" } : null;
  await assert.rejects(client.sendAgentPrompt("rn-child", "revoked during lookup"), { status: 403 });
  assert.equal(checks, 2);
  assert.deepEqual(mutations, []);
});

test("owner and server can start Review and its failover replacement", async () => {
  const { backend: ownerBackend, calls } = fixture("Review");
  const labels = { role: "worker", profile: "Review" };
  const status = await handleRunnerApi({ method: "POST", url: "/__vibesquad/runner/spawn" }, {}, {
    caller: { kind: "owner" }, backend: ownerBackend, readBody: async () => ({ labels }), sendJson: (_, code) => code,
  });
  assert.equal(status, 201);
  assert.equal(calls[0].caller, undefined);
  const created = [];
  const backend = new RunnerBackend({
    hooks: false, buildPrefix: async () => "", whosHere: async () => {}, lanes: () => new Set(),
    client: {
      requireRunning: async () => {},
      async request(method, path, body, opts) {
        if (method === "POST" && path === "/agents") {
          assert.ok(opts?.caller == null);
          created.push(body.meta);
          return { id: "rn-new" };
        }
        assert.equal(path, "/agents/rn-new");
        return { id: "rn-new", status: "idle", provider: "claude", cwd: ".", meta: created.at(-1) };
      },
    },
  });
  const config = { provider: "claude", cwd: "." };
  await backend.createAgent({ config, labels: { ...labels, respawnOf: "rn-untrusted" } });
  await backend.createAgent({ config, caller: null, trustedRespawnOf: "rn-old", labels: { ...labels, profile: "Review - Sonnet" } });
  assert.deepEqual(created.map(m => m.profile), ["Review", "Review - Sonnet"]);
  assert.equal(created[0].labels.respawnOf, undefined);
  assert.equal(created[1].labels.respawnOf, "rn-old");
});

for (const painter of ["Art Painter", "ART-painter"]) test(painter + " input can wake only the matching Director and never authorizes spawn", () => {
  const { runner } = fixture(painter, "worker", { job: "tiles" });
  const caller = runner.verifyAgent(id, token);
  const target = { role: "worker", lane: "art", team: "sq", profile: "Art Director", labels: { job: "tiles" } };
  const wake = meta => agentMay(caller, "input", { id: "rn-other", status: "parked", meta });
  assert.throws(() => spawnMetaForAgent(caller), reason);
  assert.equal(wake(target), true);
  for (const change of [{ lane: "other" }, { profile: "Implement" }, { labels: { job: "other" } }]) {
    assert.equal(wake({ ...target, ...change }), false);
  }
});

test("agent attribution is required even when the role or profile looks authorized", () => {
  for (const caller of [{ role: "lead" }, { role: "worker", profile: "Planner" }, { id, profile: "Implement" }]) {
    assert.equal(verifiedReadOnlySpawnCaller(caller), true);
  }
  for (const caller of [null, undefined, { kind: "owner" }]) assert.equal(verifiedReadOnlySpawnCaller(caller), false);
});

test("read-only provider restricts workers but keeps its explicit Lead exception", () => {
  for (const role of ["worker", "brainstorm", "lead"]) {
    const { runner } = fixture("Implement", role);
    const status = runner.status;
    runner.status = () => ({ ...status(), provider: "grok" });
    assert.equal(verifiedReadOnlySpawnCaller(runner.verifyAgent(id, token)), role !== "lead");
  }
});

test("restricted lead cannot confirm takeover before body parsing", async () => {
  const { post } = fixture("Lead", "lead", { modeId: "plan" });
  const response = await post("lead-handoff/confirm", undefined, undefined, "{");
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, READ_ONLY_SPAWN_ERROR);
});

test("provider alias inherits read-only worker policy", t => {
  PROVIDER_ALIASES.testReadonly = "grok";
  t.after(() => { delete PROVIDER_ALIASES.testReadonly; });
  const { runner } = fixture("Implement");
  const status = runner.status;
  runner.status = () => ({ ...status(), provider: "testReadonly" });
  assert.equal(verifiedReadOnlySpawnCaller(runner.verifyAgent(id, token)), true);
});

test("direct spawnRoute and label restrictions independently override coordinator access", () => {
  const lead = { id, role: "lead" };
  assert.equal(verifiedReadOnlySpawnCaller({ ...lead, spawnRoute: "role=review" }), true);
  assert.equal(verifiedReadOnlySpawnCaller({ ...lead, spawnRoute: "role=lead", labels: { "vs.route": "role=review" } }), true);
  assert.equal(verifiedReadOnlySpawnCaller({ ...lead, spawnRoute: "role=lead" }), false);
});

test("worker admission checks every supplied route carrier", () => {
  const worker = { id, role: "worker", profile: "Implement", spawnRoute: "role=implement" };
  for (const route of ["role=custom-auditor", "malformed", false]) {
    assert.equal(verifiedReadOnlySpawnCaller({ ...worker, labels: { "vs.route": route } }), true);
  }
  assert.equal(verifiedReadOnlySpawnCaller({ ...worker, labels: { "vs.route": "role=planner" } }), false);
});

import { agentWakeFields, withWakeOrigins, wakeFields } from "../server/wake-origin.mjs";

test("admin send, spawn, unarchive and resume check agent authority after async and durable boundaries", async () => {
  const requests = [];
  const backend = new RunnerBackend({ rulesRenderer: async () => "", client: { request: async (_, path) => { requests.push(path); return {}; } } });
  for (const actor of [null, { id }, { id, role: "worker", profile: "Review" }, { id, role: "lead", modeId: "ask" }]) {
    const origin = agentWakeFields(actor);
    const stored = await withWakeOrigins(origin, async () => {
      await Promise.resolve();
      for (const op of [() => backend.createAgent(), () => backend.sendAgentPrompt(id, "wake"),
        () => backend.archiveAgent(id), () => backend.cancelAgent(id), () => backend.stopBackground(id), () => backend.unarchiveAgent(id), () => backend.refreshAgent(id)]) await assert.rejects(op, { status: 403 });
      return JSON.parse(JSON.stringify(wakeFields()));
    });
    await assert.rejects(backend.sendAgentPrompt(id, "wake", { serverPing: true, ...stored }), { status: 403 });
  }
  assert.deepEqual(requests, []);
  for (const actor of [{ id, role: "lead" }, { id, role: "brainstorm" }, { id, role: "lead", overlord: true }, null]) {
    await withWakeOrigins(actor ? agentWakeFields(actor) : {}, () => backend.sendAgentPrompt(id, "wake", { serverPing: true }));
  }
  await backend.sendAgentPrompt(id, "owner", { owner: true });
  assert.deepEqual(requests, [
    ...Array(4).fill([`/agents/${id}`, `/agents/${id}`, `/agents/${id}/input`]).flat(),
    `/agents/${id}`,
    `/agents/${id}`,
    `/agents/${id}/input`,
  ]);
});

test("stored origins guard trusted respawn, forced unarchive and admin sends inside redirect hooks", async () => {
  const denied = agentWakeFields({ id, role: "worker", profile: "Review" });
  const requests = [];
  const backend = new RunnerBackend({ client: { request: async (_, path) => { requests.push(path); return {}; } } });
  backend.hookHost = async () => ({
    async before() {
      await backend.sendAgentPrompt("rn-next", "redirect", { caller: null });
      return { redirected: true, targetAgentId: "rn-next" };
    },
  });
  backend.selfAgentCaller = () => ({ id, token });
  await assert.rejects(backend.sendAgentPrompt("rn-old", "wake", { senderId: id, ...denied }), { status: 403 });
  await assert.rejects(backend.createAgent({ trustedRespawnOf: "rn-old", ...denied }), { status: 403 });
  await assert.rejects(backend.unarchiveAgent("rn-old", { force: true, ...denied }), { status: 403 });
  assert.deepEqual(requests, []);
});

test("paired Painter HTTP revival checks the target and all contributing callers", async () => {
  for (const [job, mixed, expected] of [["tiles", false, 200], ["other", false, 403], ["tiles", true, 403]]) {
    const { client, post, deliveries } = revivalFixture("Art Painter", "worker", { job: "tiles" });
    client.fetchAgent = async () => ({ agent: { archivedAt: 1, labels: {
      role: "worker", team: "sq", lane: "art", profile: "Art Director", job, "vs.auto-archived": "1",
    } } });
    const request = client.rc.request;
    client.rc.request = (method, path, ...args) => {
      if (method === "GET" && path === "/agents/rn-child") {
        return client.fetchAgent().then(({ agent }) => ({ id: "rn-child", meta: { labels: agent.labels } }));
      }
      if (path.endsWith("/unarchive")) { client.unarchiveAgentForTest(); return {}; }
      return request(method, path, ...args);
    };
    client.unarchiveAgentForTest = client.unarchiveAgent;
    delete client.unarchiveAgent;
    client.refreshLaneWhosHere = async () => {};
    const res = await withWakeOrigins(mixed ? agentWakeFields(null) : {}, () => post("runner/agents/rn-child/input", { text: "gallery" }));
    assert.equal(res.status, expected, await res.text());
    assert.equal(deliveries.length, expected === 403 ? 0 : 1);
  }
});

test("missing origins on versioned lifecycle records fail closed", async () => {
  const { mayWake } = await import("../server/wake-origin.mjs");
  assert.equal(mayWake({ wakeVersion: 1 }), false);
  assert.equal(mayWake({}), true);
});

test("a queued turn retains its origin when the consumption marker was missed", async () => {
  const { reduceTurn } = await import("../server/backend/runner-backend.mjs");
  const { mayWake } = await import("../server/wake-origin.mjs");
  const t = { status: "running" };
  reduceTurn(t, { type: "input", seq: 1, ownTurn: true, ...agentWakeFields(null) });
  assert.equal(mayWake(reduceTurn(t, { type: "status", status: "idle" })), true);
  assert.equal(mayWake(reduceTurn(t, { type: "status", status: "running" })), false);
  assert.equal(mayWake(reduceTurn(t, { type: "status", status: "idle" })), false);
});

test("admin creation forwards stored origins to the runner", async () => {
  const origin = agentWakeFields({ id, role: "lead", profile: "Lead" });
  let sent;
  const backend = new RunnerBackend({
    client: {
      async requireRunning() {},
      async request(method, path, body, options) {
        if (method === "POST" && path === "/agents") sent = options;
        return { id: "rn-created", provider: "claude", cwd: ".", status: "idle", meta: {} };
      },
    },
    buildPrefix: async () => "", whosHere: async () => {}, lanes: () => new Set(),
    hooks: { before: async () => {} },
  });
  await backend.createAgent({ config: { provider: "claude", cwd: "." }, ...origin });
  assert.deepEqual(sent.wakeOrigins, origin.wakeOrigins);
});

test("runner hook sends and trusted respawns retain explicit stored origins", async () => {
  const { runnerPaseoFacade } = await import("../server/backend/runner-hooks.mjs");
  const backend = new RunnerBackend({ client: {
    async requireRunning() { assert.fail("unexpected runner start"); },
    async request() { assert.fail("unexpected runner request"); },
  } });
  const { agents } = runnerPaseoFacade(backend, { splitProviderModel: () => ({ provider: "claude" }) });
  for (const stored of [agentWakeFields(null), { wakeVersion: 1 }]) {
    await assert.rejects(agents.ref(id).send("redirect", { senderId: "rn-old", ...stored }), { status: 403 });
    await assert.rejects(agents.create({ trustedRespawnOf: id, ...stored }), { status: 403 });
  }
});

for (const route of ["disabled", "modes", "chain", "budget"]) {
  test(`r9 restricted Overlord cannot write providers/${route} before body parsing`, async () => {
    const { post } = fixture("Overlord", "lead", { modeId: "plan" });
    const response = await post("providers/" + route, undefined, undefined, "{");
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, READ_ONLY_SPAWN_ERROR);
  });
}
