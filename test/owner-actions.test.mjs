import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

const home = process.env.VIBESQUAD_HOME;
const team = "alpha";
const lane = "desk";
writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [
  { id: team, paths: [], lanes: [{ id: lane }] },
] }));

const lead = { id: "rn-lead", team, lane, role: "lead" };
const fixtureTargets = new Map();
const api = createVibesquadMiddleware(home, {
  backend: { listAgents: async () => [{ id: lead.id, labels: { team, lane, role: lead.role } }] },
  verifyAgent: async ({ id, token }) => id === lead.id && token === "good" ? lead : null,
  ownerActionFixtureTargets: fixtureTargets,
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
const readAudit = () => readFileSync(join(home, "teams", team, "log.jsonl"), "utf8")
  .trim().split("\n").map((line) => JSON.parse(line)).filter((row) => row.actionAudit);

async function makeCard(group, targets) {
  fixtureTargets.set(group, targets);
  const { entry, decisionId } = await request("/vs-log", 200, { headers: agent, body: logBody(group) });
  assert.deepEqual(entry.action, action(group));
  const { preview } = await request(previewPath(decisionId), 200);
  return preview;
}

test("verified agent credentials cannot preview or run, even with the local owner token", async () => {
  const preview = await makeCard("denied", [{ id: "A", revision: 1 }]);
  for (const headers of [agent, { ...owner, ...agent }]) {
    await request(previewPath(preview.cardId), 403, { headers });
    await request("/owner-actions/run", 403, { headers, body: approval(preview) });
  }
  assert.deepEqual(readAudit(), []);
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
  const [audit, ...extra] = readAudit();
  assert.deepEqual(extra, []);
  assert.deepEqual(audit.refs, [`decision:${row.decisionId}`]);
  assert.deepEqual(audit.actionAudit, { verb: "fixture", targets, hash: preview.previewHash, result: run.result });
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
  assert.equal(readAudit().some((row) => row.refs.includes(`decision:${preview.cardId}`)), false);
  const { result } = await request("/owner-actions/run", 200, { body: approval(staleAgain.preview) });
  assert.deepEqual(result, { processed: ["B"] });
});

test("concurrent approvals execute once", async () => {
  const preview = await makeCard("concurrent", [{ id: "A", revision: 1 }]);
  const run = () => request("/owner-actions/run", [200, 404, 409], { body: approval(preview) });
  const results = await Promise.all([run(), run()]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(readAudit().filter((row) => row.refs.includes(`decision:${preview.cardId}`)).length, 1);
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
    body: { ...logBody("known"), text, command: text, targets: [text], actionAudit: { result: text } },
  });
  assert.deepEqual(posted.entry.action, action("known"));
  assert.equal(posted.entry.actionAudit, undefined);
  const postedPreview = await request(previewPath(posted.decisionId), 200);
  assert.deepEqual(postedPreview.preview.targets, preview.targets);
  assert.equal(JSON.stringify(postedPreview).includes(text), false);
  const plain = await request("/vs-log", 200, { headers: agent, body: { type: "needs-you", text } });
  await request(previewPath(plain.decisionId), 404);
});
