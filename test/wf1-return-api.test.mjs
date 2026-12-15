import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";

const home = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-return-api-"));
process.env.VIBESQUAD_HOME = home;
process.env.VIBESQUAD_TEAMS_FILE = join(home, "teams.json");
for (const key of ["VS_AGENT_ID", "VS_AGENT_TOKEN", "PASEO_AGENT_ID", "VS_TEAM", "VS_LANE", "VS_ROLE", "VIBESQUAD_IGNORE_HOME_TEAMS"]) {
  delete process.env[key];
}
writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [
  { id: "game", name: "Game", paths: [], lanes: [] },
  { id: "other", name: "Other", paths: [], lanes: [] },
  { id: "cli", name: "CLI", paths: [basename(home)], lanes: [] },
] }));

const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { createPairCode, redeemPairCode, getLocalToken } = await import("../server/auth.mjs");
const owner = { "x-vibesquad-token": getLocalToken() };
const agent = id => ({ "x-vs-agent-id": id, "x-vs-agent-token": "token-" + id });
const verifyAgent = async ({ id, token }) => {
  if (token !== "token-" + id) return null;
  return { id, team: id === "other" ? "other" : "game", role: id === "other" ? "lead" : id };
};
const api = createVibesquadMiddleware(home, { verifyAgent });
const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
after(async () => {
  await new Promise(done => server.close(done));
  rmSync(home, { recursive: true, force: true });
});

async function device(scope) {
  const pair = await redeemPairCode({ rawCode: createPairCode(60000, null, scope) });
  assert.equal(pair.state, "paired");
  return { authorization: "Bearer " + pair.token };
}

async function request(headers, route, body, status = 200, method = body === undefined ? "GET" : "POST") {
  const url = "http://127.0.0.1:" + port + "/__vibesquad" + route;
  const response = await fetch(url, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, status, route + " " + JSON.stringify(data));
  if (status === 200) assert.equal(data.ok, true);
  return data;
}

const cli = resolve(import.meta.dirname, "../cli/vs.mjs");
async function vs(args, extra = {}) {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args, "--json"], {
    cwd: home, env: { ...process.env, VIBESQUAD_PORT: String(port), ...extra },
  });
  return JSON.parse(stdout);
}

const project = "game", versionId = "pv_build1", commit = "abc1234";
const objectRef = "scene:one", promiseRef = "promise:one", contextRef = "thread:one";
const capture = { project, kind: "capture", domain: "appearance", objectRef, promiseRef };
const dualBuildAuth = { experiential: true, highReversalCost: true, incrementalCostRatio: 0.2, authorizedBy: "owner" };
const dual = { ...capture, alternativeMode: "dual-build", dualBuildAuth };
const reject = { project, objectRef, versionId, kind: "reject", contextRef };
const ref = "plan:one";
const sessions = "/versions/session/";
const prune = { project, keepUnprotected: 0 };
const list = "/evidence?project=game";

test("restricted devices, guests and other Squads cannot use evidence or owner review routes", async () => {
  const tester = await device({ role: "bug-tester", allowedTeams: [project] });
  const playtest = await device({ role: "owner-playtest" });
  const lead = agent("lead");
  const writes = [
    ["/evidence", dual], ["/evidence", { ...capture, alternativeMode: "dual-build" }],
    ["/evidence", { ...capture, dualBuildAuth }], ["/evidence/prune", { ...prune, apply: true }],
    ["/evidence/evd_absent/protect", { project, ref }], ["/evidence/evd_absent/unprotect", { project, ref }],
    ...["position", "park", "resume"].map(action => [sessions + action, { project }]),
    ["/judgments", reject],
  ];
  for (const headers of [{}, tester, playtest, { ...lead, ...tester }, { ...lead, ...playtest }, agent("other")]) {
    for (const [route, body] of [[list], ["/evidence/evd_absent?project=game"], ["/evidence", capture],
      ["/evidence/prune", prune], ...writes]) await request(headers, route, body, 403);
  }
  for (const headers of [lead, agent("worker"), agent("brainstorm"), { ...owner, ...lead }]) {
    for (const [route, body] of writes) {
      const denied = await request(headers, route, body, 403);
      if (route !== "/judgments") assert.deepEqual(denied, { ok: false, error: "owner-only" });
    }
    for (const action of ["protect", "unprotect"]) {
      for (const ref of ["session:park", "evidence:evd_absent"]) {
        await request(headers, "/versions/" + versionId + "/" + action, { project, ref }, 403);
      }
    }
  }
});

test("same-Squad workers can register shared evidence, filter history and preview pruning", async () => {
  const headers = agent("worker");
  const { evidence } = await request(headers, "/evidence", { ...capture, createdBy: "owner",
    alternativeMode: "shared-parameterized", fidelity: "draft-sample", draftSampleCap: 2 });
  assert.equal(evidence.createdBy, "worker");
  const single = "/evidence/" + evidence.evidenceId + "?project=game";
  assert.deepEqual((await request(headers, single)).evidence, evidence);
  assert.deepEqual((await request(headers, list + "&protectedOnly=false&fidelity=draft-sample")).evidence, [evidence]);
  assert.deepEqual((await request(headers, list + "&protectedOnly=true")).evidence, []);
  for (const body of [prune, { ...prune, apply: false }]) {
    const preview = await request(headers, "/evidence/prune", body);
    assert.equal(preview.applied, false);
    assert.ok(preview.pruned.includes(evidence.evidenceId));
  }
  assert.equal((await request(headers, single)).evidence.status, "active");
});

test("owner dual build, protection, park, resume, rejection and pruning round-trip", async () => {
  await request(owner, "/versions", { project, commit, versionId });
  const { evidence } = await request(owner, "/evidence", { ...dual, versionId, contextRef });
  assert.equal(evidence.createdBy, "owner");
  assert.deepEqual(evidence.dualBuildAuth, dualBuildAuth);
  const { evidenceId } = evidence;
  const path = "/evidence/" + evidenceId;
  const protectedRecord = await request(owner, path + "/protect", { project, ref });
  assert.deepEqual(protectedRecord.evidence.protectedBy, [ref]);
  const filters = new URLSearchParams({ ...capture, versionId, status: "active", fidelity: "placeholder", protectedOnly: "true" });
  assert.deepEqual((await request(owner, "/evidence?" + filters)).evidence, [protectedRecord.evidence]);
  const reviewPosition = { objectRef, promiseRef, evidenceId, cursor: "frame 3", note: "dust" };
  const { session } = await request(owner, sessions + "position", { project, reviewPosition, contextRefs: [contextRef] });
  assert.deepEqual(session.reviewPosition, { ...reviewPosition, updatedAt: session.reviewPosition.updatedAt });
  const parked = await request(owner, sessions + "park", { project, extraVersionIds: [versionId] });
  assert.deepEqual(parked.session.parked.protectedVersionIds, [versionId]);
  const resumed = await request(owner, sessions + "resume", { project });
  assert.equal(resumed.session.parked.active, false);
  assert.deepEqual(resumed.session.reviewPosition, session.reviewPosition);
  assert.deepEqual(resumed.session.contextRefs, [contextRef]);
  const evidenceRefs = ["evidence:" + evidenceId];
  const { judgment } = await request(owner, "/judgments", { ...reject, evidenceRefs });
  assert.equal(judgment.kind, "reject");
  assert.deepEqual(judgment.evidenceRefs, evidenceRefs);
  assert.equal(judgment.contextRef, contextRef);
  assert.deepEqual((await request(owner, path + "/unprotect", { project, ref })).evidence.protectedBy, []);
  const applied = await request(owner, "/evidence/prune", { ...prune, apply: true });
  assert.ok(applied.applied && applied.pruned.includes(evidenceId));
  assert.equal((await request(owner, path + "/protect", { project, ref }, 409)).code, "EVIDENCE_NOT_ACTIVE");
});

test("validation, missing records and conflicts map to client errors", async () => {
  await request(owner, "/evidence/prune?project=game", undefined, 405);
  await request(owner, "/evidence/evd_absent", { project }, 405);
  await request(owner, "/evidence/evd_absent/unknown", { project }, 404);
  const record = { ...capture, evidenceId: "evd_unique" };
  await request(owner, "/evidence", record);
  for (const [path, body, code, status = 400] of [
    ["/evidence", record, "DUPLICATE_EVIDENCE_ID", 409],
    ["/evidence", { ...capture, domain: "motion" }, "EVIDENCE_DOMAIN_MISMATCH"],
    ["/evidence", { ...dual, dualBuildAuth: null }, "DUAL_BUILD_UNAUTHORIZED"],
    ["/evidence", { ...dual, dualBuildAuth: { ...dualBuildAuth, incrementalCostRatio: 1 } }, "DUAL_BUILD_COST_EXCEEDED"],
    ["/evidence", { ...capture, draftSampleCap: 0 }, "INVALID_DRAFT_SAMPLE_CAP"],
    ["/evidence/bad/protect", { project, ref }, "INVALID_EVIDENCE_ID"],
    ["/evidence/evd_absent/unprotect", { project, ref }, "EVIDENCE_NOT_FOUND", 404],
    ["/evidence/evd_absent?project=game", undefined, "EVIDENCE_NOT_FOUND", 404],
    [list + "&protectedOnly=yes", undefined, "INVALID_QUERY"],
    [list + "&kind=capture&kind=repro", undefined, "INVALID_QUERY"],
    ["/evidence/prune", { project, apply: "true" }, "INVALID_APPLY"],
    [sessions + "park", { project, contextRefs: ["bad"] }, "INVALID_CONTEXT_REFS"],
    [sessions + "position", { project, reviewPosition: { evidenceId: "bad" } }, "INVALID_REVIEW_POSITION"],
    ["/judgments", { ...reject, evidenceRefs: ["bad"] }, "INVALID_EVIDENCE_REFS"],
    ["/judgments", { ...reject, contextRef: "bad" }, "INVALID_CONTEXT_REF"],
  ]) assert.equal((await request(owner, path, body, status)).code, code);
});

test("CLI registers, filters, protects, parks, resumes, rejects and prunes", async () => {
  const cli = args => vs([...args, "--project", "cli"]);
  await cli(["version", "register", "--commit", commit, "--id", versionId]);
  const fields = ["--kind", "capture", "--domain", "appearance", "--object", objectRef, "--promise", promiseRef,
    "--version", versionId, "--fidelity", "draft-sample"];
  const { evidence } = await cli(["evidence", "register", ...fields, "--draft-cap", "2", "--art-budget", "art1",
    "--summary", "sky sample", "--uri", "sky.png", "--context", contextRef, "--alternative-mode", "dual-build",
    "--dual-experiential", "--dual-high-reversal", "--dual-cost-ratio", "0.5", "--dual-override-reason", "critical"]);
  const id = evidence.evidenceId;
  assert.equal(evidence.summary, "sky sample");
  assert.equal(evidence.uri, "sky.png");
  assert.equal(evidence.artBudgetId, "art1");
  assert.equal(evidence.contextRef, contextRef);
  assert.equal(evidence.draftSampleCap, 2);
  assert.deepEqual(evidence.dualBuildAuth, { ...dualBuildAuth, incrementalCostRatio: 0.5, overrideReason: "critical" });
  const protectedRecord = await cli(["evidence", "protect", id, ref]);
  assert.deepEqual((await cli(["evidence", "list", ...fields, "--status", "active", "--protected"])).evidence, [protectedRecord.evidence]);
  const { session } = await cli(["version", "position", "--object", objectRef, "--promise", promiseRef,
    "--evidence", id, "--cursor", "frame 3", "--note", "sky", "--context", contextRef + ",thread:two"]);
  assert.equal(session.reviewPosition.evidenceId, id);
  assert.deepEqual(session.contextRefs, [contextRef, "thread:two"]);
  const parked = await cli(["version", "park", "--extra-versions", versionId]);
  assert.deepEqual(parked.session.parked.protectedVersionIds, [versionId]);
  assert.deepEqual((await cli(["version", "resume"])).session.reviewPosition, session.reviewPosition);
  const { judgment } = await cli(["judgment", "record", "--kind", "reject", "--object", objectRef, "--version", versionId,
    "--evidence", id + ",evidence:evd_second", "--context", contextRef]);
  assert.equal(judgment.kind, "reject");
  assert.deepEqual(judgment.evidenceRefs, ["evidence:" + id, "evidence:evd_second"]);
  assert.equal(judgment.contextRef, contextRef);
  const preview = ["evidence", "prune", "--keep", "0"];
  assert.deepEqual((await cli(preview)).keptProtected, [id]);
  await cli(["evidence", "unprotect", id, ref]);
  assert.deepEqual((await cli([...preview, "--apply"])).pruned, [id]);
});

test("CLI preserves agent identity and requires a value for evidence summaries", async () => {
  const agentEnv = { VS_AGENT_ID: "worker", VS_AGENT_TOKEN: "token-worker" };
  const args = ["evidence", "register", "--project", project, "--kind", "capture", "--domain", "motion", "--allow-domain-mismatch"];
  const { evidence } = await vs(args, agentEnv);
  assert.equal(evidence.createdBy, "worker");
  assert.equal(evidence.domainMismatch.expected, "recording");
  await assert.rejects(vs([...args, "--summary"], agentEnv), /--summary needs a value/);
  await assert.rejects(vs([...args, "--alternative-mode", "dual-build", "--dual-experiential",
    "--dual-high-reversal", "--dual-cost-ratio", "0.2"], agentEnv), /403/);
});
