import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware, isGatedRead, agentWriteAllowed } from "../server/vibesquad-api.mjs";
import { authorizeProposalBuild, upsertProposal } from "../server/proposals.mjs";
import { commandScheduler, parseArgs, KNOWN_VERBS } from "../cli/vs.mjs";
import { blockAllFetch, makeNo4180Fetch } from "./fixtures/no-4180-fetch.mjs";

test("owner-only scheduler HTTP and CLI round trips over loopback", async t => {
  const root = mkdtempSync(join(tmpdir(), "scheduler-api-"));
  const api = createVibesquadMiddleware(root, {
    homeDir: root, backend: { listAgents: async () => [] },
    verifyAgent: async ({ id, token }) => {
      if (token !== "verified") throw Object.assign(new Error("bad token"), { status: 403 });
      return { id, team: "site", lane: "art", role: id === "rn-worker" ? "worker" : "lead" };
    },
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
  const badAgent = { "x-vs-agent-id": "rn-test", "x-vs-agent-token": "wrong" };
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
    const rAgent = await fetch(base + route, { headers: agent, method: "GET" });
    const expectStatus = ["/status", "/slots", "/work"].includes(route) ? 200 : 403;
    assert.equal(rAgent.status, expectStatus, "GET agent" + route);
    await rAgent.text();
    if (expectStatus === 200) {
      const rBad = await fetch(base + route, { headers: badAgent, method: "GET" });
      assert.equal(rBad.status, 403, "GET badAgent" + route);
      await rBad.text();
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
  assert.equal((await fetch(base + "/work/" + workId, { headers: agent, method: "GET" })).status, 200);
  assert.equal((await fetch(base + "/work/" + workId, { headers: badAgent, method: "GET" })).status, 403);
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

test("scheduler agent reads are Squad-scoped except Overlord and owner", async t => {
  const root = mkdtempSync(join(tmpdir(), "scheduler-scope-"));
  const siteDir = join(root, "site-repo");
  const otherDir = join(root, "other-repo");
  mkdirSync(siteDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(join(root, "teams.json"), JSON.stringify({
    teams: [
      { id: "site", name: "Site", paths: [siteDir], lanes: [{ id: "art", name: "Art" }] },
      { id: "other", name: "Other", paths: [otherDir], lanes: [{ id: "ops", name: "Ops" }] },
    ],
  }));
  const promiseTerms = { kind: "explore", curiosity: "Check scope?", experiment: "Verify", spendingLimit: { maxUnits: 1 } };
  const ownerActor = { kind: "owner", id: "owner" };
  upsertProposal("site", "art", { id: "p-site", title: "Site Promise", promise: promiseTerms }, ownerActor, root, siteDir);
  authorizeProposalBuild("site", "art", { proposalId: "p-site", revision: 1 }, ownerActor, root, siteDir);
  upsertProposal("other", "ops", { id: "p-other", title: "Other Promise", promise: promiseTerms }, ownerActor, root, otherDir);
  authorizeProposalBuild("other", "ops", { proposalId: "p-other", revision: 1 }, ownerActor, root, otherDir);

  const agents = {
    "rn-site-worker": { token: "tok-site", rec: { id: "rn-site-worker", team: "site", lane: "art", role: "worker" } },
    "rn-site-lead": { token: "tok-lead", rec: { id: "rn-site-lead", team: "site", lane: "art", role: "lead" } },
    "rn-overlord": { token: "tok-ov", rec: { id: "rn-overlord", team: "vibesquad", lane: "vibesquad", role: "lead", overlord: true } },
    "rn-no-team": { token: "tok-none", rec: { id: "rn-no-team", team: "", lane: "art", role: "worker" } },
  };
  const api = createVibesquadMiddleware(root, {
    homeDir: root,
    backend: { listAgents: async () => [] },
    verifyAgent: async ({ id, token }) => {
      const hit = agents[id];
      if (!hit || hit.token !== token) throw Object.assign(new Error("bad token"), { status: 403 });
      return hit.rec;
    },
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const guardedFetch = makeNo4180Fetch(port);
  const base = "http://127.0.0.1:" + port + "/__vibesquad/scheduler";
  const ownerHeaders = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  const hdrs = id => ({ "x-vs-agent-id": id, "x-vs-agent-token": agents[id].token });
  const post = (route, input) => fetch(base + route, { headers: ownerHeaders, method: "POST", body: JSON.stringify(input) });

  const siteWorkId = (await (await post("/work", { project: "site", lane: "art", state: "active", kind: "explore", idempotencyKey: "s1" })).json()).work.workId;
  const otherWorkId = (await (await post("/work", { project: "other", lane: "ops", state: "active", kind: "explore", idempotencyKey: "o1" })).json()).work.workId;
  assert.equal((await post("/allocate", { idempotencyKey: "alloc-1" })).status, 200);
  assert.equal((await post("/posture", { project: "other", posture: "push" })).status, 200);

  // Non-Overlord agents (worker + lane lead) see only their own Squad and get 403 on another Squad.
  for (const id of ["rn-site-worker", "rn-site-lead"]) {
    const h = hdrs(id);
    const statusRes = await fetch(base + "/status", { headers: h });
    assert.equal(statusRes.status, 200);
    const st = await statusRes.json();
    assert.deepEqual(Object.keys(st.projects), ["site"]);
    assert.deepEqual(st.work.map(w => w.workId), [siteWorkId]);
    assert.deepEqual(st.promises.map(p => p.project), ["site"]);

    const slotsRes = await fetch(base + "/slots", { headers: h });
    assert.equal(slotsRes.status, 200);
    const sl = await slotsRes.json();
    assert.deepEqual(sl.slots.map(w => w.workId), [siteWorkId]);
    assert.deepEqual(Object.keys(sl.projects), ["site"]);

    const workRes = await fetch(base + "/work", { headers: h });
    assert.equal(workRes.status, 200);
    assert.deepEqual((await workRes.json()).work.map(w => w.workId), [siteWorkId]);

    assert.equal((await fetch(base + "/status?project=site", { headers: h })).status, 200);
    assert.equal((await fetch(base + "/slots?project=site", { headers: h })).status, 200);
    assert.equal((await fetch(base + "/work?project=site", { headers: h })).status, 200);
    assert.equal((await fetch(base + "/work/" + siteWorkId, { headers: h })).status, 200);

    for (const forbiddenRoute of [
      "/status?project=other",
      "/slots?project=other",
      "/work?project=other",
      "/work/" + otherWorkId,
    ]) {
      const r = await fetch(base + forbiddenRoute, { headers: h });
      assert.equal(r.status, 403, `${id} GET ${forbiddenRoute}`);
      await r.text();
    }
  }

  // CLI aligns with server scoping for non-Overlord agents.
  const runAgentCli = async (id, ...args) => {
    const flags = parseArgs(["scheduler", ...args, "--json"]);
    flags._.shift();
    let text = "";
    const env = { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_PORT: port, VS_AGENT_ID: id, VS_AGENT_TOKEN: agents[id].token };
    assert.equal(await commandScheduler(flags, { env, fetch: guardedFetch }, s => { text += s; }), 0);
    return JSON.parse(text);
  };
  assert.deepEqual((await runAgentCli("rn-site-worker", "status")).work.map(w => w.workId), [siteWorkId]);
  assert.deepEqual((await runAgentCli("rn-site-worker", "slots")).slots.map(w => w.workId), [siteWorkId]);
  assert.deepEqual((await runAgentCli("rn-site-worker", "work", "list")).work.map(w => w.workId), [siteWorkId]);
  for (const args of [["status", "other"], ["slots", "--project", "other"], ["work", "list", "--project", "other"], ["work", "show", otherWorkId]]) {
    await assert.rejects(runAgentCli("rn-site-worker", ...args), /403/);
  }

  // Missing caller Squad fails closed (403).
  for (const route of ["/status", "/slots", "/work", "/work/" + siteWorkId]) {
    const r = await fetch(base + route, { headers: hdrs("rn-no-team") });
    assert.equal(r.status, 403, `rn-no-team GET ${route}`);
    await r.text();
  }

  // Overlord agent and owner see all Squads and can query any Squad.
  for (const [label, h] of [["overlord", hdrs("rn-overlord")], ["owner", ownerHeaders]]) {
    const st = await (await fetch(base + "/status", { headers: h })).json();
    assert.ok(st.projects.site && st.projects.other, `${label} status sees both projects`);
    assert.deepEqual(new Set(st.work.map(w => w.workId)), new Set([siteWorkId, otherWorkId]));
    assert.deepEqual(new Set(st.promises.map(p => p.project)), new Set(["site", "other"]));

    const sl = await (await fetch(base + "/slots", { headers: h })).json();
    assert.deepEqual(new Set(sl.slots.map(w => w.workId)), new Set([siteWorkId, otherWorkId]));

    const wk = await (await fetch(base + "/work", { headers: h })).json();
    assert.deepEqual(new Set(wk.work.map(w => w.workId)), new Set([siteWorkId, otherWorkId]));

    assert.equal((await fetch(base + "/status?project=other", { headers: h })).status, 200);
    assert.equal((await fetch(base + "/slots?project=other", { headers: h })).status, 200);
    assert.equal((await fetch(base + "/work?project=other", { headers: h })).status, 200);
    assert.equal((await fetch(base + "/work/" + otherWorkId, { headers: h })).status, 200);
  }
});

test("round 13b / round 17 M1: GET /scheduler/status forwards verdictsRev only when requested and answers same-rev without map", async t => {
  const root = mkdtempSync(join(tmpdir(), "scheduler-verdicts-"));
  const cfg = { teams: [{ id: "site", lanes: [{ id: "art" }], folder: "Studio" }], folders: [{ name: "Studio", asleep: false }] };
  writeFileSync(join(root, "teams.json"), JSON.stringify(cfg));
  mkdirSync(join(root, "teams", "site"), { recursive: true });
  const tip = "1111aaaa2222bbbb3333cccc4444dddd5555eeee";
  const t1 = Date.parse("2026-12-27T10:00:00.000Z");
  const t2 = Date.parse("2026-12-27T10:05:00.000Z");
  writeFileSync(join(root, "teams", "site", "log.jsonl"), [
    { ts: new Date(t1).toISOString(), type: "done", verdict: { reviewer: "rv-old", line: `PASS 0/0/0 ${tip}` } },
    { ts: new Date(t2).toISOString(), type: "done", verdict: { reviewer: "rv-new", line: `FAIL 1/0/0 ${tip}` } },
  ].map(e => JSON.stringify(e)).join("\n") + "\n");

  const api = createVibesquadMiddleware(root, {
    homeDir: root, backend: { listAgents: async () => [] },
    verifyAgent: async () => { throw Object.assign(new Error("no"), { status: 403 }); },
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/__vibesquad/scheduler/status`;
  const headers = { "x-vibesquad-token": getLocalToken() };

  const none = await (await fetch(`${base}?project=site`, { headers })).json();
  assert.equal(none.reviewVerdicts, undefined);
  assert.equal(none.reviewVerdictsRev, undefined);

  const empty = await (await fetch(`${base}?project=site&verdictsRev=`, { headers })).json();
  assert.equal(typeof empty.reviewVerdictsRev, "string");
  assert.deepEqual(Object.keys(empty.reviewVerdicts).sort(), ["rv-new", "rv-old"]);

  const same = await (await fetch(`${base}?project=site&verdictsRev=${empty.reviewVerdictsRev}`, { headers })).json();
  assert.equal(same.reviewVerdictsRev, empty.reviewVerdictsRev);
  assert.equal(same.reviewVerdicts, undefined);

  const stale = await (await fetch(`${base}?project=site&verdictsRev=unknown-rev`, { headers })).json();
  assert.equal(stale.reviewVerdictsRev, empty.reviewVerdictsRev);
  assert.deepEqual(Object.keys(stale.reviewVerdicts).sort(), ["rv-new", "rv-old"]);
});
