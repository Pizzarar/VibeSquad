import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { getLocalToken } from "../server/auth.mjs";
import { appendVsLogEntry } from "../server/brainstorm.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

const home = process.env.VIBESQUAD_HOME;
const team = "alpha";
const lane = "desk";
writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [
  { id: team, paths: [], lanes: [{ id: lane }] },
] }));

const lead = { id: "rn-lead", team, lane, role: "lead" };
const fixtureTargets = new Map();
const sent = [];
let fixtureRuns = 0;
let onFixtureRun;
const api = createVibesquadMiddleware(home, {
  backend: {
    listAgents: async () => [{ id: lead.id, labels: { team, lane, role: lead.role } }],
    sendAgentPrompt: async (...args) => { sent.push(args); },
  },
  verifyAgent: async ({ id, token }) => id === lead.id && token === "good" ? lead : null,
  ownerActionFixtureTargets: fixtureTargets,
  ownerActionFixtureRun: (targets) => {
    fixtureRuns++;
    onFixtureRun?.();
    return { processed: targets.map(({ id }) => id) };
  },
});
const server = http.createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise((resolve) => server.close(resolve)));
const port = server.address().port;
const base = `http://127.0.0.1:${port}/__vibesquad`;
const owner = { "x-vibesquad-token": getLocalToken() };
const agent = { "x-vs-agent-id": lead.id, "x-vs-agent-token": "good" };
const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));

async function request(path, status, { headers = owner, body } = {}) {
  const response = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await response.json();
  assert.ok([status].flat().includes(response.status), `HTTP ${response.status}: ${JSON.stringify(json)}`);
  return json;
}

const action = (group) => ({ verb: "fixture", args: { group } });
const logBody = (group) => ({ type: "needs-you", text: `Review fixture ${group}`, kind: "action", action: action(group) });
const previewPath = (id) => `/owner-actions/preview?cardId=${id}`;
const approval = ({ cardId, verb, previewHash }) => ({ cardId, verb, previewHash });
const teamLog = join(home, "teams", team, "log.jsonl");
const readLog = () => readFileSync(teamLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const readAudit = (cardId) => readLog().filter((row) => row.actionAudit && row.refs.includes(`decision:${cardId}`));
const readRefusals = (cardId) => readLog().filter((row) => row.actionRefusal?.cardId === cardId);
const runAction = (preview, status) => request("/owner-actions/run", status, { body: approval(preview) });

async function makeCard(group, targets) {
  fixtureTargets.set(group, targets);
  const { entry, decisionId } = await request("/vs-log", 200, { headers: agent, body: logBody(group) });
  assert.deepEqual(entry.action, action(group));
  const { preview } = await request(previewPath(decisionId), 200);
  return preview;
}

test("verified agents are refused even with the owner token and their metrics are rate-limited", async () => {
  const preview = await makeCard("denied", [{ id: "A", revision: 1 }]);
  for (const headers of [agent, { ...owner, ...agent }]) {
    await request(previewPath(preview.cardId), 403, { headers });
    await request("/owner-actions/run", 403, { headers, body: approval(preview) });
  }
  await request("/owner-actions/run", 403, {
    headers: { ...agent, "x-vs-agent-token": "wrong" }, body: approval(preview),
  });
  const expected = { cardId: preview.cardId, code: "OWNER_ACTION_FORBIDDEN", caller: lead.id };
  const refusals = readRefusals(preview.cardId);
  assert.ok(refusals.every((row) => row.type === "metric"));
  assert.deepEqual(refusals.map((row) => row.actionRefusal), [
    { ...expected, verb: null }, { ...expected, verb: "fixture" },
    { ...expected, verb: null }, { ...expected, verb: "fixture" },
  ]);
  for (let i = 0; i < 12; i++) {
    await request("/owner-actions/run", 403, { headers: agent, body: approval(preview) });
  }
  assert.equal(readRefusals(preview.cardId).length, 10);
  assert.deepEqual(readAudit(preview.cardId), []);
});

test("CLI stores typed args; the owner previews and runs the exact targets and closes the card with an audit row", async () => {
  const targets = [{ id: "A", revision: 1 }, { id: "B", revision: 2 }];
  fixtureTargets.set("cli", targets);
  const { stdout } = await promisify(execFile)(process.execPath, [
    cli, "log", "needs-you", "Approve fixture run",
    "--team", team, "--lane", lane, "--kind", "action", "--verb", "fixture", "--args", '{"group":"cli"}',
  ], { cwd: home, env: { ...process.env, VIBESQUAD_PORT: String(port) } });
  const row = JSON.parse(stdout);
  assert.equal(row.kind, "action");
  assert.deepEqual(row.action, action("cli"));
  assert.match(row.decisionId, /^ny-/);
  const { items } = await request("/decisions", 200);
  assert.deepEqual(items.find((item) => item.id === row.decisionId)?.action, row.action);

  const { preview } = await request(previewPath(row.decisionId), 200);
  assert.deepEqual(preview.targets, targets);
  assert.match(preview.previewHash, /^[a-f0-9]{64}$/);
  const body = approval(preview);
  const rejected = await request("/decisions/answer", 200, { body: { answers: [{ id: row.decisionId, choice: "reply", text: "Go" }] } });
  assert.equal(rejected.results[0].status, "rejected");
  const run = await request("/owner-actions/run", 200, { body });
  assert.deepEqual(run.result, { processed: ["A", "B"] });
  await request("/owner-actions/run", 404, { body });
  const audits = readAudit(row.decisionId);
  const binding = { verb: "fixture", targets, hash: preview.previewHash };
  assert.deepEqual(audits.map(({ actionAudit }) => actionAudit), [
    { ...binding, status: "started" }, { ...binding, status: "completed", result: run.result },
  ]);
});

test("a changed target revision or set requires a fresh approval and leaves no run audit", async () => {
  const preview = await makeCard("stale", [{ id: "A", revision: 1 }]);
  const revised = [{ id: "A", revision: 2 }];
  fixtureTargets.set("stale", revised);
  const { code, preview: fresh } = await request("/owner-actions/run", 409, { body: approval(preview) });
  assert.equal(code, "OWNER_ACTION_STALE");
  assert.deepEqual(fresh.targets, revised);
  assert.notEqual(fresh.previewHash, preview.previewHash);
  const replacement = [{ id: "B", revision: 2 }];
  fixtureTargets.set("stale", replacement);
  const staleAgain = await request("/owner-actions/run", 409, { body: approval(fresh) });
  assert.deepEqual(staleAgain.preview.targets, replacement);
  for (let i = 0; i < 12; i++) await runAction(preview, 409);
  assert.deepEqual(readAudit(preview.cardId), []);
  const refusals = readRefusals(preview.cardId);
  assert.equal(refusals.length, 10);
  for (const row of refusals) {
    assert.equal(row.type, "metric");
    assert.deepEqual(row.actionRefusal, { verb: "fixture", cardId: preview.cardId, code: "OWNER_ACTION_STALE", caller: "owner" });
  }
  const { result } = await request("/owner-actions/run", 200, { body: approval(staleAgain.preview) });
  assert.deepEqual(result, { processed: ["B"] });
});

test("concurrent approvals execute once", async () => {
  const preview = await makeCard("concurrent", [{ id: "A", revision: 1 }]);
  const before = fixtureRuns;
  const run = () => request("/owner-actions/run", [200, 404, 409], { body: approval(preview) });
  const results = await Promise.all([run(), run()]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(fixtureRuns, before + 1);
  assert.deepEqual(readAudit(preview.cardId).map((row) => row.actionAudit.status), ["started", "completed"]);
});

test("a read-only team log refuses both approval attempts before the verb runs", {
  skip: process.getuid?.() === 0 && "chmod cannot prevent root from appending",
}, async () => {
  const preview = await makeCard("read-only-audit", [{ id: "A", revision: 1 }]);
  const before = fixtureRuns;
  chmodSync(teamLog, 0o444);
  try {
    for (let i = 0; i < 2; i++) {
      const run = await runAction(preview, 500);
      assert.equal(run.ok, false);
      assert.match(run.error, /action did not run/i);
    }
    assert.equal(fixtureRuns, before);
    assert.deepEqual(readAudit(preview.cardId), []);
  } finally {
    chmodSync(teamLog, 0o644);
  }
  assert.equal((await runAction(preview, 200)).ok, true);
  assert.equal(fixtureRuns, before + 1);
});

test("a started audit without a result blocks preview and run", async () => {
  const preview = await makeCard("interrupted-audit", [{ id: "A", revision: 1 }]);
  appendVsLogEntry({
    teamId: team, laneId: lane, type: "metric", text: "Owner action fixture started",
    refs: [`decision:${preview.cardId}`],
    actionAudit: { verb: preview.verb, targets: preview.targets, hash: preview.previewHash, status: "started" },
  }, { homeDir: home });
  const before = fixtureRuns;
  const blockedPreview = await request(previewPath(preview.cardId), 409);
  assert.equal(blockedPreview.code, "OWNER_ACTION_OUTCOME_UNKNOWN");
  assert.match(blockedPreview.error, /outcome unknown/i);
  assert.deepEqual(await runAction(preview, 409), blockedPreview);
  assert.equal(fixtureRuns, before);
  const { results } = await request("/decisions/answer", 200, { body: { answers: [{ id: preview.cardId, choice: "dismiss" }] } });
  assert.equal(results[0].status, "dismissed");
  await request(previewPath(preview.cardId), 404);
});

test("a result audit append failure returns success with a warning and leaves the run blocked", async () => {
  const preview = await makeCard("missing-result-audit", [{ id: "A", revision: 1 }]);
  const before = fixtureRuns;
  const movedLog = `${teamLog}.saved`;
  onFixtureRun = () => {
    assert.deepEqual(readAudit(preview.cardId).map((row) => row.actionAudit.status), ["started"]);
    renameSync(teamLog, movedLog);
    mkdirSync(teamLog);
  };
  try {
    const response = await runAction(preview, 200);
    assert.equal(response.ok, true);
    assert.deepEqual(response.result, { processed: ["A"] });
    assert.match(response.auditWarning, /could not record.*result/i);
  } finally {
    onFixtureRun = undefined;
    if (existsSync(movedLog)) {
      rmdirSync(teamLog);
      renameSync(movedLog, teamLog);
    }
  }
  assert.equal((await runAction(preview, 409)).code, "OWNER_ACTION_OUTCOME_UNKNOWN");
  assert.equal(fixtureRuns, before + 1);
  assert.deepEqual(readAudit(preview.cardId).map((row) => row.actionAudit.status), ["started"]);
});

test("dismiss and not close action cards silently while lean, alt and reply are refused", async () => {
  const before = fixtureRuns;
  for (const choice of ["dismiss", "not"]) {
    const preview = await makeCard(`decline-${choice}`, [{ id: "A", revision: 1 }]);
    const answer = (choice) => request("/decisions/answer", 200, {
      body: { answers: [{ id: preview.cardId, choice, text: "Owner reply" }] },
    });
    for (const refused of ["lean", "alt:0", "reply"]) {
      const { results } = await answer(refused);
      assert.equal(results[0].status, "rejected");
      assert.equal(results[0].error, "use the owner action route");
    }
    const { ok, results } = await answer(choice);
    assert.equal(ok, true);
    assert.equal(results[0].status, "dismissed");
    assert.equal(results[0].choice, choice);
    assert.equal(results[0].logged, true);
    assert.equal(results[0].target, undefined);
    assert.ok(readLog().some((row) => row.type === "you" && row.refs.includes(`decision:${preview.cardId}`)));
    await runAction(preview, 404);
    assert.deepEqual(readAudit(preview.cardId), []);
  }
  assert.deepEqual(sent, []);
  assert.equal(fixtureRuns, before);
});

test("unknown verbs and extra action fields are refused; free text never builds a preview", async () => {
  const body = logBody("no-command");
  const text = "terminal text supplied by an agent";
  const preview = await makeCard("known", [{ id: "known", revision: 1 }]);
  const run = await request("/owner-actions/run", 400, { body: { ...approval(preview), verb: "toString" } });
  assert.equal(run.code, "OWNER_ACTION_UNKNOWN_VERB");
  await request("/owner-actions/run", 400, { body: { ...approval(preview), command: text } });
  for (const bad of [
    { ...body, action: { verb: "unknown", args: {} } },
    { ...body, action: { ...body.action, command: text } },
    { ...body, action: { verb: "fixture", args: { group: "known", command: text } } },
    { ...body, action: { verb: "fixture", args: { group: "contains spaces" } } },
    { ...body, action: undefined },
    { ...body, kind: "yesno" },
  ]) {
    await request("/vs-log", 400, { headers: agent, body: bad });
  }
  const posted = await request("/vs-log", 200, {
    headers: agent,
    body: { ...logBody("known"), text, command: text, targets: [text], actionAudit: { result: text }, actionRefusal: { caller: text } },
  });
  assert.deepEqual(posted.entry.action, action("known"));
  assert.equal(posted.entry.actionAudit, undefined);
  assert.equal(posted.entry.actionRefusal, undefined);
  const postedPreview = await request(previewPath(posted.decisionId), 200);
  assert.deepEqual(postedPreview.preview.targets, preview.targets);
  assert.equal(JSON.stringify(postedPreview).includes(text), false);
  const plain = await request("/vs-log", 200, { headers: agent, body: { type: "needs-you", text } });
  await request(previewPath(plain.decisionId), 404);
});
