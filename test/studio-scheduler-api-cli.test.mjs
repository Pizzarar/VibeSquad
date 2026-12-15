import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware, isGatedRead, agentWriteAllowed } from "../server/vibesquad-api.mjs";
import { commandScheduler, parseArgs, KNOWN_VERBS } from "../cli/vs.mjs";

test("owner-only scheduler HTTP and CLI round trips over loopback", async t => {
  const root = mkdtempSync(join(tmpdir(), "scheduler-api-"));
  const api = createVibesquadMiddleware(root, {
    homeDir: root, backend: { listAgents: async () => [] },
    verifyAgent: async ({ id }) => ({ id, team: "site", lane: "art", role: "lead" }),
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const path = "/__vibesquad/scheduler";
  const base = "http://127.0.0.1:" + port + path;
  const owner = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  const agent = { ...owner, "x-vs-agent-id": "rn-test", "x-vs-agent-token": "verified" };
  for (const route of ["", "/status", "/work", "/work/w/checkpoint", "/hold", "/resume", "/posture", "/unhold"]) {
    assert.equal(isGatedRead(path + route), true);
    assert.equal(agentWriteAllowed(path + route), false);
    for (const headers of [{}, agent]) for (const method of ["GET", "POST"]) {
      const r = await fetch(base + route, { headers, method });
      assert.equal(r.status, 403, method + route);
      await r.text();
    }
  }
  const post = (route, input) => fetch(base + route, { headers: owner, method: "POST", body: JSON.stringify(input) });
  assert.equal((await post("/posture", { project: "site", posture: "bad" })).status, 400);
  const create = { project: "site", lane: "art", state: "active", kind: "explore", idempotencyKey: "api-create" };
  const r = await post("/work", create);
  assert.equal(r.status, 200);
  const created = await r.json();
  const { work: { workId } } = created;
  assert.deepEqual(await (await post("/work", create)).json(), created);
  const conflict = await post("/work", { ...create, kind: "deliver" });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, "IDEMPOTENCY_CONFLICT");
  assert.ok(KNOWN_VERBS.includes("scheduler"));
  await assert.rejects(commandScheduler({ _: ["status"] }, { env: { VS_AGENT_ID: "rn-test" } }), /owner verb/);
  const cli = async (...args) => {
    const flags = parseArgs(["scheduler", ...args, "--json"]);
    flags._.shift();
    let text = "";
    const env = { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_PORT: port };
    assert.equal(await commandScheduler(flags, { env }, s => { text += s; }), 0);
    return JSON.parse(text);
  };
  assert.equal((await cli("status")).projects.site.posture, "maintain");
  assert.equal((await cli("work", "list", "--project", "site")).work.length, 1);
  const checkpoint = ["work", "checkpoint", workId, "--next-action", "build", "--summary", "ready", "--idempotency-key", "cp"];
  assert.equal((await cli(...checkpoint)).work.checkpoints[0].summary, "ready");
  assert.equal((await cli(...checkpoint)).work.checkpoints.length, 1);
  assert.equal((await cli("hold", "site", "--reason", "pause")).project.held, true);
  assert.equal((await cli("unhold", "site")).project.held, false);
  assert.equal((await cli("posture", "site", "park")).project.posture, "park");
  assert.equal((await cli("resume", "site", "push")).project.posture, "push");
  assert.equal((await cli("work", "show", workId)).work.nextAction, "build");
});
