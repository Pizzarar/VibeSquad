import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { listRunnerAgentsSync } from "../server/backend/runner-backend.mjs";
import { createLocalScratch } from "../server/managed-scratch.mjs";
import { sweepOwnerProject } from "../server/owner-action-sweep.mjs";
import { acquireSweepLock } from "../server/team-worktrees.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { appendVsLogEntry } from "../server/brainstorm.mjs";
import { createReviewWaivers } from "../server/review-waiver.mjs";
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
const waiverTime = Date.parse("2026-12-18T13:00:00Z");
const waiverBook = createReviewWaivers({
  file: join(home, "fixture-waivers.json"),
  laneExists: (t, l) => t === team && l === lane,
  now: () => waiverTime,
  appendLog: (teamId, { lane: laneId, ...entry }) => appendVsLogEntry({ teamId, laneId, ...entry }, { homeDir: home }),
});
let waiverGrantCalls = 0;
const api = createVibesquadMiddleware(home, {
  backend: {
    listAgents: async () => [{ id: lead.id, labels: { team, lane, role: lead.role } }],
    sendAgentPrompt: async (...args) => { sent.push(args); },
    hookHost: async () => ({
      grantReviewWaiver(caller, input) {
        waiverGrantCalls++;
        return waiverBook.grant(caller, input);
      },
      listReviewWaivers: waiverBook.list,
      revokeReviewWaivers: waiverBook.revoke,
    }),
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

async function request(path, status, { headers = owner, body, method = body === undefined ? "GET" : "POST" } = {}) {
  const response = await fetch(base + path, {
    method,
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

test("retryable audit rows replay in append order when their timestamps tie", async () => {
  const preview = await makeCard("audit-tie", [{ id: "A", revision: 1 }]);
  const ts = new Date().toISOString();
  const audit = (status) => appendFileSync(teamLog, JSON.stringify({
    ts, agent: "you", lane, type: "metric", refs: [`decision:${preview.cardId}`],
    actionAudit: { status },
  }) + "\n");
  audit("started");
  audit("retryable");
  assert.equal((await request(previewPath(preview.cardId), 200)).preview.previewHash, preview.previewHash);
  audit("started");
  assert.equal((await request(previewPath(preview.cardId), 409)).code, "OWNER_ACTION_OUTCOME_UNKNOWN");
});

test("a known execution failure is reported and cannot be approved again", async () => {
  const preview = await makeCard("failed-execution", [{ id: "A", revision: 1 }]);
  const before = fixtureRuns;
  onFixtureRun = () => { throw new Error("fixture failure"); };
  try {
    assert.equal((await runAction(preview, 500)).code, "OWNER_ACTION_FAILED");
    assert.equal((await request(previewPath(preview.cardId), 409)).code, "OWNER_ACTION_FAILED");
    assert.equal((await runAction(preview, 409)).code, "OWNER_ACTION_FAILED");
    assert.equal(fixtureRuns, before + 1);
    assert.deepEqual(readAudit(preview.cardId).map((e) => e.actionAudit.status), ["started", "failed"]);
  } finally {
    onFixtureRun = undefined;
  }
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

function catchUpRepo(t, name) {
  const repo = join(home, name);
  const teamsPath = join(home, "teams.json");
  const prior = readFileSync(teamsPath);
  const register = (path) => writeFileSync(teamsPath, JSON.stringify({ teams: [{ id: team, paths: [path], lanes: [{ id: lane }] }] }));
  register(repo);
  t.after(() => writeFileSync(teamsPath, prior));
  const gitAt = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd, stdio: "pipe", encoding: "utf8",
  }).trim();
  const git = (...args) => gitAt(repo, ...args);
  gitAt(home, "init", "-q", "-b", "master", repo);
  writeFileSync(join(repo, "tracked"), "base");
  writeFileSync(join(repo, "wip"), "base");
  git("add", ".");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "remote");
  writeFileSync(join(repo, "tracked"), "upstream");
  writeFileSync(join(repo, "upstream-only"), "upstream");
  git("add", ".");
  git("commit", "-qm", "upstream");
  const target = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/master", target);
  git("checkout", "-q", "master");
  git("commit", "-qm", "local work", "--allow-empty");
  const post = async (repoPath = repo, status = 200) => request("/vs-log", status, {
    headers: agent,
    body: { type: "needs-you", kind: "action", text: "Catch up shared main", action: { verb: "catch-up-shared-main", args: { repoPath } } },
  });
  return { repo, target, git, register, post };
}

test("catch-up binds tip, WIP set, and target, and records a recoverable owner run", async (t) => {
  const { repo, target, git, post } = catchUpRepo(t, "catchup-stale");
  const { decisionId } = await post();
  const { preview } = await request(previewPath(decisionId), 200);
  const tip = git("rev-parse", "HEAD");
  assert.deepEqual(preview.targets, [{ path: repo, tip, targetSha: target, wip: [], recoveryRef: preview.targets[0].recoveryRef }]);
  assert.match(preview.targets[0].recoveryRef, /^recovery\/\d{4}-\d{2}-\d{2}T/);
  assert.equal(preview.blocked, null);
  await request(previewPath(decisionId), 403, { headers: agent });
  await request("/owner-actions/run", 403, { headers: { ...owner, ...agent }, body: approval(preview) });

  async function stale(prior) {
    const result = await runAction(prior, 409);
    assert.equal(result.code, "OWNER_ACTION_STALE");
    assert.notEqual(result.preview.previewHash, prior.previewHash);
    assert.deepEqual(readAudit(decisionId), []);
    assert.equal(git("branch", "--list", "recovery/*"), "");
    return result.preview;
  }

  git("commit", "-qm", "new local tip", "--allow-empty");
  const nextTip = git("rev-parse", "HEAD");
  const tipChanged = await stale(preview);
  assert.equal(tipChanged.targets[0].tip, nextTip);
  writeFileSync(join(repo, "wip"), "local unstaged");
  writeFileSync(join(repo, "untracked"), "local untracked");
  const wipChanged = await stale(tipChanged);
  assert.deepEqual(wipChanged.targets[0].wip, [{ status: " M", path: "wip" }, { status: "??", path: "untracked" }]);
  const nextTarget = git("rev-parse", `${target}^`);
  git("update-ref", "refs/remotes/origin/master", nextTarget);
  const targetChanged = await stale(wipChanged);
  assert.equal(targetChanged.targets[0].targetSha, nextTarget);
  git("update-ref", "refs/remotes/origin/master", target);
  const approved = await stale(targetChanged);
  const { result } = await runAction(approved, 200);
  assert.deepEqual(result, { path: repo, tip: target, recoveryRef: approved.targets[0].recoveryRef });
  assert.equal(git("rev-parse", "master"), target);
  assert.equal(git("rev-parse", result.recoveryRef), nextTip);
  assert.equal(readFileSync(join(repo, "tracked"), "utf8"), "upstream");
  assert.equal(readFileSync(join(repo, "wip"), "utf8"), "local unstaged");
  assert.equal(readFileSync(join(repo, "untracked"), "utf8"), "local untracked");
  const binding = { verb: "catch-up-shared-main", targets: approved.targets, hash: approved.previewHash };
  assert.deepEqual(readAudit(decisionId).map((row) => row.actionAudit), [
    { ...binding, status: "started" }, { ...binding, status: "completed", result },
  ]);
  await runAction(approved, 404);
  git("reset", "--keep", result.recoveryRef);
  assert.equal(git("rev-parse", "master"), nextTip);
  assert.equal(readFileSync(join(repo, "tracked"), "utf8"), "base");
  assert.equal(readFileSync(join(repo, "wip"), "utf8"), "local unstaged");
});

test("catch-up refuses dirty conflicts and a staged index and leaves the card retryable", async (t) => {
  const { repo, git, post } = catchUpRepo(t, "catchup-conflict");
  const { decisionId } = await post();
  const tip = git("rev-parse", "HEAD");
  for (const [file, stage, expected] of [
    ["tracked", false, /Git cannot update/],
    ["upstream-only", false, /Git cannot update/],
    ["wip", true, /staged changes/],
  ]) {
    writeFileSync(join(repo, file), "local change");
    if (stage) git("add", file);
    const { preview } = await request(previewPath(decisionId), 200);
    assert.match(preview.blocked, expected);
    const response = await runAction(preview, 200);
    assert.equal(response.retryReason, "catch-up-paused");
    assert.match(response.result.message, expected);
    assert.equal(git("rev-parse", "HEAD"), tip);
    assert.equal(git("branch", "--list", "recovery/*"), "");
    assert.equal(readFileSync(join(repo, file), "utf8"), "local change");
    if (stage) assert.equal(git("show", `:${file}`), "local change");
    if (file === "upstream-only") rmSync(join(repo, file));
    else git("restore", "--staged", "--worktree", file);
  }
  // Git's dry run must also protect a local ignored file that the target would replace.
  appendFileSync(join(repo, ".git", "info", "exclude"), "\n/upstream-only\n");
  writeFileSync(join(repo, "upstream-only"), "local ignored change");
  const { preview: ignored } = await request(previewPath(decisionId), 200);
  assert.match(ignored.blocked, /Git cannot update/);
  assert.equal((await runAction(ignored, 200)).retryReason, "catch-up-paused");
  assert.equal(readFileSync(join(repo, "upstream-only"), "utf8"), "local ignored change");
  rmSync(join(repo, "upstream-only"));
  assert.deepEqual(readAudit(decisionId).map((row) => row.actionAudit.status),
    Array.from({ length: 4 }, () => ["started", "retryable"]).flat());
  const { preview } = await request(previewPath(decisionId), 200);
  assert.equal(preview.blocked, null);
  await runAction(preview, 200);
});

test("catch-up requires the exact registered checkout on master", async (t) => {
  const { repo, git, register, post } = catchUpRepo(t, "catchup-guards");
  await post("relative/path", 400);
  const nested = join(repo, "nested");
  mkdirSync(nested);
  const linked = join(home, "linked-catchup");
  git("worktree", "add", "-qb", "linked-catchup", linked);
  const refusePreview = async (path) => {
    const { decisionId } = await post(path);
    assert.equal((await request(previewPath(decisionId), 409)).code, "OWNER_ACTION_CATCHUP_BLOCKED");
    assert.deepEqual(readAudit(decisionId), []);
  };
  await refusePreview(nested);
  await refusePreview(linked);
  register(linked);
  await refusePreview(linked);
  register(repo);
  const { decisionId } = await post();
  const { preview } = await request(previewPath(decisionId), 200);
  git("checkout", "-q", "remote");
  assert.equal((await runAction(preview, 409)).code, "OWNER_ACTION_CATCHUP_BLOCKED");
  assert.deepEqual(readAudit(decisionId), []);
  assert.equal(git("branch", "--list", "recovery/*"), "");
});

test("sweep approval binds one project's exact paths and keeps live paths and symlink escapes", async () => {
  const worktrees = join(home, "worktrees");
  const scratch = join(home, "scratch");
  process.env.VIBESQUAD_WORKTREES_DIR = worktrees;
  process.env.VIBESQUAD_SCRATCH_DIR = scratch;
  const repo = join(home, "project");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, stdio: "pipe" });
  git(home, "init", "-q", "-b", "main", repo);
  git(repo, "commit", "-q", "--allow-empty", "-m", "base");
  const makeUnit = (project, unit) => {
    const wt = join(worktrees, project, unit);
    mkdirSync(join(worktrees, project), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", unit, wt);
    writeFileSync(join(wt, unit), "merged once");
    git(wt, "add", unit);
    git(wt, "commit", "-qm", unit);
    git(repo, "merge", "-q", "--ff-only", unit);
    const dir = join(scratch, project, unit);
    createLocalScratch({ root: scratch, project, unit, branch: unit, repoRoot: repo, agentId: lead.id, now: Date.now() - 3 * 3600_000 });
    writeFileSync(join(dir, "artifact"), unit);
    return { wt, dir };
  };
  const live = makeUnit("Alpha", "live");
  const escaped = makeUnit("Alpha", "escape");
  const eligible = makeUnit("Alpha", "eligible");
  const other = makeUnit("Beta", "other");
  const trash = join(scratch, ".trash", "unapproved");
  mkdirSync(trash, { recursive: true });
  const writeAgent = (id, cwd) => {
    const events = [{ type: "created", provider: "claude", cwd }, { type: "status", status: "idle" }];
    writeFileSync(join(home, "runner", "agents", `${id}.jsonl`), events.map((event, seq) => JSON.stringify({ ...event, ts: Date.now(), seq })).join("\n") + "\n");
  };
  const body = (project) => ({
    type: "needs-you", text: "Review the project sweep", kind: "action",
    action: { verb: "sweep-apply", args: { project } },
  });
  await request("/vs-log", 400, { headers: agent, body: body("../Beta") });
  const { decisionId } = await request("/vs-log", 200, { headers: agent, body: body("Alpha") });
  const { preview: blind } = await request(previewPath(decisionId), 200);
  assert.deepEqual(blind.liveRoster, { status: "unavailable", excluded: 0 });
  assert.deepEqual(blind.targets, []);
  assert.equal((await runAction(blind, 409)).code, "OWNER_ACTION_NO_TARGETS");
  assert.deepEqual(readAudit(decisionId), []);

  writeAgent("rn-274000000001", home);
  const { preview } = await request(previewPath(decisionId), 200);
  assert.equal(preview.project, "Alpha");
  assert.deepEqual(preview.liveRoster, { status: "checked", excluded: 0 });
  assert.deepEqual(new Set(preview.targets.map((t) => t.path)), new Set([live.dir, live.wt, escaped.dir, escaped.wt, eligible.dir, eligible.wt]));
  assert.ok(preview.targets.every((t) => t.bytes > 0));
  assert.equal(preview.targets.find((t) => t.path === eligible.dir).owner, lead.id);
  await request("/owner-actions/run", 403, { headers: agent, body: approval(preview) });
  assert.deepEqual(readAudit(decisionId), []);

  const unmerged = join(worktrees, "Alpha", "unmerged");
  git(repo, "worktree", "add", "-qb", "unmerged", unmerged);
  writeFileSync(join(unmerged, "unmerged"), "still in progress");
  git(unmerged, "add", "unmerged");
  git(unmerged, "commit", "-qm", "unmerged");
  writeAgent("rn-274000000003", unmerged);
  const { preview: rosterChanged } = await request(previewPath(decisionId), 200);
  assert.equal(rosterChanged.liveRoster.excluded, 1);
  assert.equal(rosterChanged.previewHash, preview.previewHash);

  writeFileSync(join(eligible.dir, "artifact"), "x".repeat(8192));
  const { preview: sizeChanged } = await request(previewPath(decisionId), 200);
  assert.ok(sizeChanged.targets.find((t) => t.path === eligible.dir).bytes > preview.targets.find((t) => t.path === eligible.dir).bytes);
  assert.equal(sizeChanged.previewHash, preview.previewHash);

  const releaseSweep = acquireSweepLock(worktrees);
  assert.ok(releaseSweep);
  try {
    const skipped = await runAction(preview, 200);
    assert.equal(skipped.retryReason, "sweep-lock-busy");
    assert.deepEqual(skipped.result.outcomes, preview.targets.map(({ path }) => ({ path, action: "kept", reason: "sweep-lock-busy" })));
    assert.deepEqual(readAudit(decisionId).map((e) => [e.type, e.actionAudit.status]), [
      ["metric", "started"], ["metric", "retryable"],
    ]);
    const { items } = await request("/decisions", 200);
    const retryCard = items.find((item) => item.id === decisionId);
    assert.ok(retryCard);
    assert.equal(retryCard.actionStarted, undefined);
    assert.equal((await request(previewPath(decisionId), 200)).preview.previewHash, preview.previewHash);
  } finally {
    releaseSweep();
  }

  const noRoster = sweepOwnerProject({ project: "Alpha", approved: preview.targets, readRoster: () => [] });
  assert.deepEqual(noRoster.outcomes, preview.targets.map(({ path }) => ({ path, action: "kept", reason: "live-cwd-unknown" })));
  git(escaped.wt, "merge", "-q", "--ff-only", "main");
  git(escaped.wt, "commit", "-q", "--allow-empty", "-m", "New approved head needed");
  git(repo, "merge", "-q", "--ff-only", "escape");
  const { preview: headChanged } = await runAction(preview, 409);
  assert.deepEqual(headChanged.targets.map(({ path }) => path), preview.targets.map(({ path }) => path));
  assert.notEqual(headChanged.targets.find((t) => t.path === escaped.wt).head, preview.targets.find((t) => t.path === escaped.wt).head);
  assert.notEqual(headChanged.previewHash, preview.previewHash);

  const outside = join(home, "outside");
  renameSync(escaped.dir, outside);
  symlinkSync(outside, escaped.dir, "junction");
  writeAgent("rn-274000000002", live.wt);
  // Exercise the apply phase with changes that arrive after the route has checked the preview hash.
  const lateTargets = preview.targets.filter(({ path }) => [escaped.dir, live.wt, live.dir].includes(path));
  const late = sweepOwnerProject({ project: "Alpha", approved: lateTargets, readRoster: listRunnerAgentsSync });
  assert.deepEqual(late.outcomes.map(({ action, reason }) => [action, reason]), [
    ["kept", "target-changed"], ["kept", "live-cwd"], ["kept", "live-cwd"],
  ]);

  const stale = await runAction(preview, 409);
  assert.equal(stale.code, "OWNER_ACTION_STALE");
  assert.deepEqual(stale.preview.liveRoster, { status: "checked", excluded: 3 });
  assert.deepEqual(new Set(stale.preview.targets.map((t) => t.path)), new Set([eligible.dir, eligible.wt, escaped.wt]));
  assert.deepEqual(readAudit(decisionId).map((e) => e.actionAudit.status), ["started", "retryable"]);
  for (const path of [eligible.dir, eligible.wt, live.wt, live.dir, outside, other.wt, other.dir, trash]) assert.ok(existsSync(path), path);

  const result = await runAction(stale.preview, 200);
  assert.deepEqual(new Set(result.result.outcomes.filter((r) => r.action === "removed").map((r) => r.path)),
    new Set([eligible.dir, eligible.wt, escaped.wt]));
  for (const path of [eligible.dir, eligible.wt, escaped.wt]) assert.equal(existsSync(path), false, path);
  for (const path of [live.wt, live.dir, join(outside, "artifact"), escaped.dir, other.wt, other.dir, trash, unmerged]) assert.ok(existsSync(path), path);
  assert.deepEqual(readAudit(decisionId).map((e) => [e.type, e.actionAudit.status]), [
    ["metric", "started"], ["metric", "retryable"], ["metric", "started"], ["you", "completed"],
  ]);
  await runAction(stale.preview, 404);
});

const waiverPath = "/runner/review-waiver";
const waiverBody = (args) => ({
  type: "needs-you", text: "Waive reviewer independence", kind: "action",
  action: { verb: "review-waiver", args },
});

async function makeWaiverCard(args) {
  const { decisionId } = await request("/vs-log", 200, { headers: agent, body: waiverBody(args) });
  return (await request(previewPath(decisionId), 200)).preview;
}

test("a review-waiver card uses the owner API and records the grant and both run audit rows", async () => {
  const args = { team, lane, branch: "desk/oa4-review", reason: "Independent families capped" };
  const preview = await makeWaiverCard(args);
  const target = { ...args, scope: "branch", maxUses: 1, expiresInMs: 7 * 86_400_000 };
  assert.deepEqual(preview.targets, [target]);
  assert.equal(preview.reviewerGate, "Tier A reviewer independence");
  assert.equal(preview.expiresAfterMs, 7 * 86_400_000);
  assert.deepEqual(preview.existingGrants, []);
  const before = waiverGrantCalls;
  await request(waiverPath, 403, { headers: agent, body: args });
  await request(waiverPath, 403, { headers: agent });
  await request(previewPath(preview.cardId), 403, { headers: agent });
  await request("/owner-actions/run", 403, { headers: { ...agent, ...owner }, body: approval(preview) });
  assert.equal(waiverGrantCalls, before);

  const { result } = await runAction(preview, 200);
  assert.equal(result.grant.expires, waiverTime + preview.expiresAfterMs);
  const { grants } = await request(waiverPath, 200);
  const grant = grants.find(({ id }) => id === result.grant.id);
  assert.deepEqual(grant, {
    ...args, branches: [args.branch], target: `branch=${args.branch}`, issued: waiverTime,
    ...result.grant, status: "pending", scope: "branch", expiresInMs: preview.expiresAfterMs, maxUses: 1, usesLeft: 1,
  });
  const binding = { verb: "review-waiver", targets: [target], hash: preview.previewHash };
  assert.deepEqual(readAudit(preview.cardId).map((row) => [row.type, row.actionAudit]), [
    ["metric", { ...binding, status: "started" }],
    ["you", { ...binding, status: "completed", result }],
  ]);
  assert.equal(readLog().filter((row) => row.type === "decision" && row.agent === "owner" &&
    row.text === `review-waiver mode=waived owner=owner branch=${args.branch} reason=${args.reason}` &&
    row.refs[0] === grant.id).length, 1);

  const duplicate = await makeWaiverCard(args);
  assert.deepEqual(duplicate.existingGrants, [grant]);
  assert.equal((await runAction(duplicate, 409)).code, "OWNER_ACTION_WAIVER_EXISTS");
  assert.deepEqual(readAudit(duplicate.cardId), []);
  await request(waiverPath, 200, { method: "DELETE", body: { id: grant.id } });
  await runAction(preview, 404);
  assert.equal(waiverGrantCalls, before + 1);
});

test("pending, reserved and revoked promise grants invalidate approval of the same slot", async () => {
  const args = { team, lane, promiseRef: "proposal:oa4", branches: ["oa4/a", "oa4/b"], reason: "All independent families capped" };
  const preview = await makeWaiverCard(args);
  const directArgs = { ...args, branches: ["oa4/earlier"] };
  const grant = await request(waiverPath, 201, { body: directArgs });
  const before = waiverGrantCalls;
  const pending = await runAction(preview, 409);
  assert.equal(pending.code, "OWNER_ACTION_STALE");
  assert.notEqual(pending.preview.previewHash, preview.previewHash);
  assert.deepEqual(pending.preview.existingGrants.map(({ id, branches, status }) => ({ id, branches, status })), [
    { id: grant.id, branches: directArgs.branches, status: "pending" },
  ]);

  const active = waiverBook.active({ ...args, branch: directArgs.branches[0] });
  await waiverBook.reserve(active, { branch: directArgs.branches[0], base: "a", tip: "b", family: "codex", promiseRef: args.promiseRef });
  const reserved = await runAction(pending.preview, 409);
  assert.equal(reserved.code, "OWNER_ACTION_STALE");
  assert.equal(reserved.preview.existingGrants[0].status, "reserved");
  assert.equal((await runAction(reserved.preview, 409)).code, "OWNER_ACTION_WAIVER_EXISTS");
  await request(waiverPath, 403, { headers: agent, method: "DELETE", body: { id: grant.id } });
  assert.deepEqual(await request(waiverPath, 200, { method: "DELETE", body: { id: grant.id } }), { revoked: [grant.id] });
  const cleared = await runAction(reserved.preview, 409);
  assert.equal(cleared.code, "OWNER_ACTION_STALE");
  assert.deepEqual(cleared.preview.existingGrants, []);
  assert.deepEqual(readAudit(preview.cardId), []);
  assert.equal(waiverGrantCalls, before);

  const { result } = await runAction(cleared.preview, 200);
  const { grants } = await request(waiverPath, 200);
  assert.deepEqual(grants.find(({ id }) => id === result.grant.id).branches, args.branches);
});

test("review-waiver cards reject implicit standing scopes, mixed targets and invalid limits", async () => {
  const scope = { team, lane, reason: "Independent families capped" };
  for (const args of [scope, { ...scope, promiseRef: "proposal:oa4" },
    { ...scope, branch: "*" }, { ...scope, branch: "oa4", expires: waiverTime },
    { ...scope, scope: "lane", branch: "oa4" }, { ...scope, scope: "lane", maxUses: 11 },
    { ...scope, scope: "lane", expiresInMs: 3599999 }, { ...scope, scope: "lane", expiresInMs: 604800001 },
    { ...scope, scope: "promise", promiseRef: "proposal:oa4", branch: "oa4" },
    { ...scope, scope: "promise", promiseRef: "proposal:oa4", maxUses: 0 }, { ...scope, scope: "unknown" },
    { ...scope, branches: ["oa4"] }, { ...scope, promiseRef: "proposal:oa4", branches: [] }]) {
    await request("/vs-log", 400, { headers: agent, body: waiverBody(args) });
  }
});

test("Decide binds standing scope, deadline and use cap to preview, approval and owner GET", async () => {
  for (const target of [
    { scope: "lane", expiresInMs: 3_600_000, maxUses: 10 },
    { scope: "promise", promiseRef: "proposal:open" },
    { scope: "promise", promiseRef: "proposal:listed", branches: ["one", "two"], maxUses: 1 },
    { scope: "branch", branch: "one", maxUses: 2, expiresInMs: 7_200_000 },
  ]) {
    const args = { team, lane, reason: "Independent families capped", ...target };
    const expected = { expiresInMs: 604800000, maxUses: 3, ...args };
    const preview = await makeWaiverCard(args);
    assert.deepEqual(preview.targets, [expected]);
    assert.equal(preview.expiresAfterMs, expected.expiresInMs);
    assert.equal(preview.maxUses, expected.maxUses);
    const { result } = await runAction(preview, 200);
    const { grants } = await request(waiverPath, 200);
    const grant = grants.find(g => g.id === result.grant.id);
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(grant[key], value);
    assert.equal(grant.expires, waiverTime + expected.expiresInMs);
    assert.equal(grant.usesLeft, expected.maxUses);
    if (target.scope === "promise" && !target.branches) {
      assert.equal(grant.branches, undefined);
      const duplicate = await makeWaiverCard({ ...args, branches: ["formerly-open"] });
      assert.deepEqual(duplicate.existingGrants, [grant]);
      assert.equal((await runAction(duplicate, 409)).code, "OWNER_ACTION_WAIVER_EXISTS");
    }
    await request(waiverPath, 200, { method: "DELETE", body: { id: grant.id } });
  }
});

test("a waiver card cannot request a grant in a different Squad", async () => {
  const args = { team: "another", lane, scope: "lane", reason: "Capped" };
  const { decisionId } = await request("/vs-log", 200, { headers: agent, body: waiverBody(args) });
  const before = waiverGrantCalls;
  await request(previewPath(decisionId), 400);
  assert.equal(waiverGrantCalls, before);
});
