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
import { blockAllFetch, makeNo4180Fetch } from "./fixtures/no-4180-fetch.mjs";

test("owner-only scheduler HTTP and CLI round trips over loopback", async t => {
  const root = mkdtempSync(join(tmpdir(), "scheduler-api-"));
  const api = createVibesquadMiddleware(root, {
    homeDir: root, backend: { listAgents: async () => [] },
    verifyAgent: async ({ id }) => ({ id, team: "site", lane: "art", role: id === "rn-worker" ? "worker" : "lead" }),
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const guardedFetch = makeNo4180Fetch(port);
  const path = "/__vibesquad/scheduler";
  const base = "http://127.0.0.1:" + port + path;
  const owner = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  const agent = { ...owner, "x-vs-agent-id": "rn-test", "x-vs-agent-token": "verified" };
  const worker = { "x-vs-agent-id": "rn-worker", "x-vs-agent-token": "verified" };
  for (const route of ["", "/status", "/work", "/work/w/checkpoint", "/hold", "/resume", "/posture", "/unhold",
    "/slots", "/allocate", "/caps", "/work/w/block", "/work/w/unblock", "/work/w/evidence-ready",
    "/work/w/spend", "/work/w/reaction"]) {
    assert.equal(isGatedRead(path + route), true);
    assert.equal(agentWriteAllowed(path + route), false);
    for (const headers of [{}, agent]) {
      const r = await fetch(base + route, { headers, method: "POST" });
      assert.equal(r.status, 403, "POST" + route);
      await r.text();
    }
    const rAnon = await fetch(base + route, { headers: {}, method: "GET" });
    assert.equal(rAnon.status, 403, "GET anon" + route);
    await rAnon.text();
    if (!["/status", "/slots", "/work"].includes(route)) {
      const rAgent = await fetch(base + route, { headers: agent, method: "GET" });
      assert.equal(rAgent.status, 403, "GET agent" + route);
      await rAgent.text();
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
  // Read-only scheduler actions work for verified workers over HTTP and CLI (idea-2978, idea-3170).
  const workerCli = async (...args) => {
    const flags = parseArgs(["scheduler", ...args, "--json"]);
    flags._.shift();
    let text = "";
    const env = { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_PORT: port, VS_AGENT_ID: "rn-worker", VS_AGENT_TOKEN: "verified" };
    assert.equal(await commandScheduler(flags, { env, fetch: guardedFetch }, s => { text += s; }), 0);
    return JSON.parse(text);
  };
  assert.equal((await workerCli("status")).projects.site.posture, "maintain");
  assert.equal((await workerCli("slots")).slots.length, 1);
  assert.equal((await workerCli("work", "list", "--project", "site")).work.length, 1);
  assert.equal((await workerCli("work", "show", workId)).work.workId, workId);
  assert.equal((await fetch(base + "/work/" + workId, { headers: worker, method: "POST" })).status, 403);
  await assert.rejects(
    commandScheduler({ _: ["status"] }, { env: { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_PORT: port, VS_AGENT_ID: "rn-worker" }, fetch: guardedFetch }),
    /403|VS_AGENT_TOKEN/,
  );
  const cli = async (...args) => {
    const flags = parseArgs(["scheduler", ...args, "--json"]);
    flags._.shift();
    let text = "";
    const env = { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_PORT: port };
    assert.equal(await commandScheduler(flags, { env, fetch: guardedFetch }, s => { text += s; }), 0);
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
  for (const args of [["allocate"], ["caps"], ["hold", "site"], ["unhold", "site"], ["posture", "site", "park"],
    ["resume", "site", "push"], ["wave", "status", "site"], ["unknown-action"],
    ["status", "site", "extra"], ["slots", "extra"], ["work", "list", "extra"], ["work", "show", "bad-id"],
    ["work", "dispatch", workId], ["work", "reset-dispatch", workId],
    ["work", "block", workId], ["work", "unblock", workId], ["work", "checkpoint", workId],
    ["work", "evidence-ready", workId], ["work", "reaction", workId], ["work", "spend", workId]]) {
    await assert.rejects(commandScheduler({ _: args }, { env: { VS_AGENT_ID: "rn-test" }, fetch: blockAllFetch }), /owner verb/);
  }
  assert.equal((await cli("caps", "--spend-cap-usd", "5", "--idempotency-key", "budget")).config.spendCapUsd, 5);
  assert.equal((await cli("allocate")).slots[0].workId, workId);
  assert.equal((await cli("work", "block", workId, "--reason", "wait", "--next-action", "retry")).work.state, "blocked");
  assert.equal((await cli("slots")).slots.length, 0);
  assert.equal((await cli("work", "unblock", workId)).work.state, "active");
  assert.equal((await cli("work", "spend", workId, "--usd", "2")).work.spend.usd, 2);
  const stop = ["work", "evidence-ready", workId, "--summary", "done", "--evidence-refs", "evidence:evd_abcdef", "--idempotency-key", "stop"];
  const evidence = await cli(...stop);
  assert.deepEqual(evidence.work.exploreOutcome.evidenceRefs, ["evidence:evd_abcdef"]);
  assert.deepEqual(await cli(...stop), evidence);
  const reaction = await cli("work", "reaction", workId, "--reaction", "accept");
  assert.equal(reaction.work.ownerReaction.reaction, "accept");
  assert.deepEqual(reaction.work.exploreOutcome, evidence.work.exploreOutcome);
  const invalid = await post("/work", { ...create, idempotencyKey: "unknown", promiseRef: "proposal:unknown" });
  assert.equal(invalid.status, 409);
  assert.equal((await invalid.json()).code, "PROMISE_NOT_AUTHORIZED");
});
