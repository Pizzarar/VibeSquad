import "./setup/hermetic.mjs";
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
  function post(path, body = forged, headers = { "x-vs-agent-id": id, "x-vs-agent-token": token }) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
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
    for (const path of ["runner/spawn", "brainstorm-restart", "lead-handoff", "handoff"]) {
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

test("authorized roles keep spawn access and revoked tokens fail verification", async () => {
  for (const [profile, role] of [["Implement", "worker"], ["Planner", "worker"], ["Mechanical - DSF", "worker"], ["Overlord", "lead"], ["Lead", "lead"], ["Buddy", "brainstorm"]]) {
    const { runner, calls, post, client, tool } = fixture(profile, role);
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
  assert.equal(await status("Builder", "role=unknown"), 403);
  assert.equal(await status("Routed", "role=work-order"), 201);
});

test("Review can report to a live agent but cannot revive an auto-archived child", async () => {
  const { runner, backend, post } = fixture("Review");
  let running = false;
  const mutations = [];
  const client = new RunnerBackend({ client: {
    verifyAgent: backend.verifyAgent,
    request() {
      if (!running) throw new Error("agent is not running");
      return { ok: true };
    },
  } });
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
  const caller = runner.verifyAgent(id, token);
  const target = { id: "rn-child", meta: { team: "sq", role: "worker", labels: { "vs.parent": id } } };
  for (const action of ["input", "unarchive", "resume"]) {
    const res = await post("runner/agents/rn-child/" + action, { text: "report" });
    assert.equal(res.status, 403, action);
    assert.equal((await res.json()).error, READ_ONLY_SPAWN_ERROR);
    assert.equal(agentMay(caller, action, { ...target, archivedAt: 1 }), false);
  }
  for (const status of ["lost", "parked"]) assert.equal(agentMay(caller, "input", { ...target, status }), false);
  assert.deepEqual(mutations, []);
  running = true;
  assert.equal(agentMay(caller, "input", { ...target, status: "running" }), true);
  assert.equal((await post("runner/agents/rn-child/input", { text: "report" })).ok, true);
  running = false;
  // In an agent process the runner client supplies the caller even without opts.caller.
  client.rc.caller = { id, token };
  await assert.rejects(client.sendAgentPrompt("rn-child", "retry"), { status: 403 });
  let checks = 0;
  client.rc.verifyAgent = () => ++checks === 1 ? { id, role: "lead" } : null;
  await assert.rejects(client.sendAgentPrompt("rn-child", "revoked during lookup"), { status: 403 });
  assert.equal(checks, 2);
  assert.deepEqual(mutations, []);
  await client.sendAgentPrompt("rn-child", "owner follow-up", { caller: null });
  assert.deepEqual(mutations, ["unarchive", "update"]);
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
  await backend.createAgent({ config, labels });
  await backend.createAgent({ config, caller: null, labels: { ...labels, profile: "Review - Sonnet", respawnOf: "rn-old" } });
  assert.deepEqual(created.map(m => m.profile), ["Review", "Review - Sonnet"]);
  assert.equal(created[1].labels.respawnOf, "rn-old");
});

test("Painter input can wake only the matching Director and never authorizes spawn", () => {
  const { runner } = fixture("Art Painter", "worker", { job: "tiles" });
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
