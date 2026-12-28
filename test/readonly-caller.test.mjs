import "./setup/hermetic.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { Runner, spawnMetaForAgent } from "../runner/runner.mjs";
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
    hubLane: () => "hub",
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
  const tool = name => callTool({
    identity: { agentId: id, token, role: "lead", profile: "Implement" },
    verifyAgent, writeLog() {}, withBackend: (_opts, run) => run(backend),
  }, name, forged);
  return { runner, calls, post, client, tool };
}

for (const profile of ["Review", "UX Review", "Pre-check"]) {
  test(profile + " cannot create via HTTP, RunnerBackend or MCP", async () => {
    const { runner, calls, post, client, tool } = fixture(profile);
    const denied = e => e.status === 403 && reason.test(e.message);
    for (const path of ["runner/spawn", "brainstorm-restart", "lead-handoff", "handoff"]) {
      const res = await post(path);
      assert.equal(res.status, 403, path);
      assert.match((await res.json()).error, reason);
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
    ["Scout - Flash"], ["Fast"], ["pre_check"], [null, "review"], [null, "worker", { "vs.route": "tier=normal role=ux-review" }]]) {
    const { runner } = fixture(...args);
    assert.throws(() => spawnMetaForAgent(runner.verifyAgent(id, token)), reason, JSON.stringify(args));
  }
});

test("authorized roles keep spawn access and revoked tokens fail verification", async () => {
  for (const [profile, role] of [["Implement", "worker"], ["Planner", "worker"], ["Lead", "lead"], ["Buddy", "brainstorm"]]) {
    const { runner, calls, post, client, tool } = fixture(profile, role);
    assert.equal((await post("runner/spawn")).status, 201);
    assert.equal(calls[0].caller.id, id);
    runner.tokensById.clear();
    assert.equal((await post("runner/spawn")).status, 403);
    await assert.rejects(client.createAgent({ labels: forged.labels, prompt: forged.prompt }), { status: 403 });
    await assert.rejects(tool("spawn_worker"), { status: 403 });
    assert.equal(calls.length, 1);
  }
});
