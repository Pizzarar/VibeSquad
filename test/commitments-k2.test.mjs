import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getLocalToken } from "../server/auth.mjs";
import { STAMP_FILE } from "../server/stale-runtime.mjs";
import {
  COMMITMENT_ERROR_CODES,
  CommitmentError,
  commitmentLedgerPath,
  openCommitmentLedger,
} from "../server/commitments.mjs";
import { buildAck, projectAckCommitment } from "../server/commitment-ack.mjs";
import { CHIPS_MAX_CHARS, buildContextChips } from "../server/context-chips.mjs";
import { agentWriteAllowed, createVibesquadMiddleware, isGatedRead } from "../server/vibesquad-api.mjs";
import { KNOWN_VERBS, commandCommitment, parseArgs } from "../cli/vs.mjs";
import { createContext } from "../server/mcp/tools.mjs";

async function startTestApi(t, { verifyAgent, stampCommit, getCurrentStampCommit } = {}) {
  const root = mkdtempSync(join(tmpdir(), "commitments-api-"));
  const homeDir = join(root, "home");
  const stampPath = join(root, STAMP_FILE);
  const setStampCommit = (commit) => {
    if (commit === null || commit === undefined) {
      rmSync(stampPath, { force: true });
    } else {
      writeFileSync(stampPath, JSON.stringify({ commit, builtAt: "2026-12-21T00:00:00.000Z" }), "utf8");
    }
  };
  if (stampCommit !== undefined) setStampCommit(stampCommit);
  const api = createVibesquadMiddleware(root, {
    homeDir,
    ...(getCurrentStampCommit ? { getCurrentStampCommit } : {}),
    backend: { listAgents: async () => [] },
    verifyAgent: verifyAgent ?? (async ({ id }) => {
      if (id === "rn-lead-mod") return { id, team: "vibesquad", lane: "mod", role: "lead" };
      if (id === "rn-buddy-mod") return { id, team: "vibesquad", lane: "mod", role: "brainstorm" };
      if (id === "rn-worker-mod") return { id, team: "vibesquad", lane: "mod", role: "worker" };
      if (id === "rn-lead-otherlane") return { id, team: "vibesquad", lane: "desk", role: "lead" };
      if (id === "rn-lead-otherteam") return { id, team: "otherteam", lane: "mod", role: "lead" };
      if (id === "rn-overlord") return { id, team: "vibesquad", lane: "vibesquad", role: "lead", overlord: true };
      return null;
    }),
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/api/commitments`;
  const ownerHeaders = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  const agentHeaders = (id) => ({
    "x-vs-agent-id": id,
    "x-vs-agent-token": "verified",
    "content-type": "application/json",
  });
  return { root, homeDir, port, baseUrl, ownerHeaders, agentHeaders, setStampCommit };
}

test("buildAck projects locked contract fields, strips internals, sorts deterministically, and handles summary", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "commitments-ack-"));
  const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "mod" }, { rootDir });

  const { commitment: c0 } = await ledger.add({
    kind: "feedback",
    title: "Layout feels cramped",
    sourceMsgId: "msg-10",
    sourceIndex: 0,
    ref: "idea-101",
  });
  const { commitment: c1 } = await ledger.add({
    kind: "bug",
    title: "Reorder didn't save",
    sourceMsgId: "msg-10",
    sourceIndex: 1,
    workId: "wrk_1",
  });
  await ledger.transition(c1.id, "building", { sha: "abc1234567890" });
  const { commitment: c1Held } = await ledger.hold(c1.id, {
    waitReason: "waiting on owner repro",
    waitNext: "re-test after repro",
  });
  const { commitment: c2 } = await ledger.add({
    kind: "idea",
    title: "Timeline beside Build",
    sourceMsgId: "msg-10",
    sourceIndex: 2,
  });
  const { commitment: c2Sup } = await ledger.supersede(c2.id, c1.id);

  // Pass out-of-order with extra internal/unknown properties
  const ack = buildAck([
    { ...c2Sup, extraSecret: "nope" },
    { ...c1Held, extraSecret: "nope" },
    { ...c0, extraSecret: "nope" },
  ]);

  assert.equal(ack.summary, "Noted 3 items: 1 feedback, 1 bug, 1 idea");
  assert.equal(ack.commitments.length, 3);
  assert.deepEqual(ack.commitments.map((c) => c.sourceIndex), [0, 1, 2]);

  // Verify exact contract keys (no heldFrom, createdAt, updatedAt, extraSecret)
  assert.deepEqual(Object.keys(ack.commitments[0]).sort(), [
    "buildRevision", "id", "kind", "ref", "revision", "sourceIndex", "sourceMsgId", "state", "title",
  ]);
  assert.deepEqual(Object.keys(ack.commitments[1]).sort(), [
    "buildRevision", "id", "kind", "revision", "sha", "sourceIndex", "sourceMsgId", "state", "title", "waitNext", "waitReason", "workId",
  ]);
  assert.equal(ack.commitments[1].waitReason, "waiting on owner repro");
  assert.equal(ack.commitments[1].waitNext, "re-test after repro");
  assert.equal(ack.commitments[2].supersededBy, c1.id);
  assert.equal("heldFrom" in ack.commitments[1], false);
  assert.equal("createdAt" in ack.commitments[0], false);
  assert.equal("updatedAt" in ack.commitments[0], false);
  assert.equal("extraSecret" in ack.commitments[0], false);

  // preserveOrder option
  const preserved = buildAck([c2Sup, c0], { preserveOrder: true, summary: "Custom split" });
  assert.equal(preserved.summary, "Custom split");
  assert.deepEqual(preserved.commitments.map((c) => c.sourceIndex), [2, 0]);

  // Omit summary explicitly or on empty list
  const noSummary = buildAck([c0], { summary: false });
  assert.equal("summary" in noSummary, false);
  const emptyAck = buildAck([]);
  assert.deepEqual(emptyAck, { commitments: [] });

  // Single item default summary
  const singleAck = buildAck([c0]);
  assert.equal(singleAck.summary, "Noted 1 item (feedback): Layout feels cramped");

  // Input immutability
  singleAck.commitments[0].title = "mutated";
  assert.equal(c0.title, "Layout feels cramped");

  // Invalid inputs throw CommitmentError
  assert.throws(
    () => buildAck("not-an-array"),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID,
  );
  assert.throws(
    () => projectAckCommitment({ id: "bad", kind: "bug", title: "x", state: "noted", revision: 1, sourceMsgId: "m", sourceIndex: 0, buildRevision: 0 }),
    (err) => err instanceof CommitmentError && err.code === COMMITMENT_ERROR_CODES.INVALID,
  );
});

test("HTTP GET/POST /api/commitments supports full lifecycle, filters, and Tier A fail-closed security", async (t) => {
  const { root, homeDir, baseUrl, ownerHeaders, agentHeaders, setStampCommit } = await startTestApi(t);
  assert.equal(agentWriteAllowed("/api/commitments"), true);
  assert.equal(isGatedRead("/api/commitments"), true);

  const post = (body, headers = ownerHeaders) =>
    fetch(baseUrl, { method: "POST", headers, body: JSON.stringify(body) });
  const get = (qs, headers = ownerHeaders) =>
    fetch(`${baseUrl}?${qs}`, { method: "GET", headers });

  // H2: Unauthenticated loopback GET and POST -> 403 (fail closed)
  assert.equal((await get("team=vibesquad&lane=mod", {})).status, 403);
  assert.equal((await post({ action: "add", team: "vibesquad", lane: "mod", kind: "bug", title: "x", sourceMsgId: "m1", sourceIndex: 0 }, { "content-type": "application/json" })).status, 403);

  // Verified worker on own lane can GET (read-only), but POST -> 403 even before body validation
  assert.equal((await get("team=vibesquad&lane=mod", agentHeaders("rn-worker-mod"))).status, 200);
  assert.equal((await post({ action: "bogus" }, agentHeaders("rn-worker-mod"))).status, 403);
  assert.equal((await post({ action: "add", team: "vibesquad", lane: "mod", kind: "bug", title: "x", sourceMsgId: "m1", sourceIndex: 0 }, agentHeaders("rn-worker-mod"))).status, 403);

  // Other lane lead -> 403 on POST and GET
  assert.equal((await post({ action: "add", team: "vibesquad", lane: "mod", kind: "bug", title: "x", sourceMsgId: "m1", sourceIndex: 0 }, agentHeaders("rn-lead-otherlane"))).status, 403);
  assert.equal((await get("team=vibesquad&lane=mod", agentHeaders("rn-lead-otherlane"))).status, 403);

  // Other team lead -> 403 on POST and GET
  assert.equal((await post({ action: "add", team: "vibesquad", lane: "mod", kind: "bug", title: "x", sourceMsgId: "m1", sourceIndex: 0 }, agentHeaders("rn-lead-otherteam"))).status, 403);
  assert.equal((await get("team=vibesquad&lane=mod", agentHeaders("rn-lead-otherteam"))).status, 403);

  // Overlord cannot cross into another team
  assert.equal((await post({ action: "add", team: "otherteam", lane: "mod", kind: "bug", title: "x", sourceMsgId: "m1", sourceIndex: 0 }, agentHeaders("rn-overlord"))).status, 403);

  // Tier A: rootDir / baseHome in POST body or GET query must be completely ignored
  const injectedRoot = join(root, "injected-root");
  const injectedBase = join(root, "injected-base");
  const addLeadRes = await post({
    action: "add",
    kind: "bug",
    title: "Fix reorder",
    sourceMsgId: "msg-1",
    sourceIndex: 0,
    workId: "wrk_a",
    rootDir: injectedRoot,
    baseHome: injectedBase,
  }, agentHeaders("rn-lead-mod"));
  assert.equal(addLeadRes.status, 200);
  const added1 = await addLeadRes.json();
  assert.equal(added1.ok, true);
  assert.equal(added1.created, true);
  assert.equal(added1.commitment.title, "Fix reorder");
  assert.equal(existsSync(injectedRoot), false);
  assert.equal(existsSync(injectedBase), false);
  assert.equal(existsSync(commitmentLedgerPath({ teamId: "vibesquad", laneId: "mod" }, { rootDir: homeDir })), true);

  // Buddy (brainstorm) of same lane can add
  const addBuddyRes = await post({
    action: "add",
    kind: "idea",
    title: "Timeline beside Build",
    sourceMsgId: "msg-1",
    sourceIndex: 1,
  }, agentHeaders("rn-buddy-mod"));
  assert.equal(addBuddyRes.status, 200);
  const added2 = await addBuddyRes.json();
  assert.equal(added2.created, true);

  // Overlord of same team can write to any lane in its team
  const addOverlordRes = await post({
    action: "add",
    team: "vibesquad",
    lane: "mod",
    kind: "work",
    title: "Wire API",
    sourceMsgId: "msg-2",
    sourceIndex: 0,
    workId: "wrk_b",
  }, agentHeaders("rn-overlord"));
  assert.equal(addOverlordRes.status, 200);
  const added3 = await addOverlordRes.json();

  // Transition -> building -> revise -> stale markReady refused -> valid markReady -> adopt
  const toBuild = await (await post({
    action: "transition",
    id: added1.commitment.id,
    state: "building",
    sha: "deadbeef1234567",
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(toBuild.commitment.state, "building");

  const revised = await (await post({
    action: "revise",
    id: added1.commitment.id,
    title: "Only fix Reorder",
    expectedRevision: 1,
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(revised.commitment.revision, 2);
  assert.equal(revised.commitment.title, "Only fix Reorder");
  assert.equal(revised.commitment.sha, undefined);

  // H1: before a rebuild bumps buildRevision to 2, markReady with buildRevision=2 is refused as stale_build_revision
  setStampCommit("deadbeef1234567");
  const preRebuild = await (await post({
    action: "markReady",
    id: added1.commitment.id,
    buildRevision: 2,
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(preRebuild.ready, false);
  assert.equal(preRebuild.reason, "stale_build_revision");
  assert.equal(preRebuild.commitment.state, "building");

  // Restart build for revision 2 via building -> building transition with fresh sha
  const rebuilt = await (await post({
    action: "transition",
    id: added1.commitment.id,
    state: "building",
    sha: "deadbeef1234567",
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(rebuilt.commitment.buildRevision, 2);
  assert.equal(rebuilt.commitment.sha, "deadbeef1234567");

  // Rebuild starts for revision 2 (hold -> release to building) -> buildRevision becomes 2
  await (await post({
    action: "hold",
    id: added1.commitment.id,
  }, agentHeaders("rn-lead-mod"))).json();
  const rebuild = await (await post({
    action: "release",
    id: added1.commitment.id,
    state: "building",
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(rebuild.commitment.buildRevision, 2);

  // H1: spoofed currentStampCommit in POST body must be ignored when server has no build-stamp.json
  setStampCommit(null);
  const spoofNoStamp = await (await post({
    action: "markReady",
    id: added1.commitment.id,
    buildRevision: 2,
    currentStampCommit: "deadbeef1234567",
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(spoofNoStamp.ready, false);
  assert.equal(spoofNoStamp.reason, "stamp_mismatch");
  assert.equal(spoofNoStamp.commitment.state, "building");

  // H1: spoofed currentStampCommit in body must also fail when server stamp has a different commit (both markReady and set)
  setStampCommit("0000000aaaaaaa");
  const spoofWrongStamp = await (await post({
    action: "set",
    id: added1.commitment.id,
    state: "ready_to_try",
    buildRevision: 2,
    currentStampCommit: "deadbeef1234567",
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(spoofWrongStamp.ready, false);
  assert.equal(spoofWrongStamp.reason, "stamp_mismatch");
  assert.equal(spoofWrongStamp.commitment.state, "building");

  // Now server build-stamp matches; stale buildRevision still rejected, then valid markReady succeeds without body stamp
  setStampCommit("deadbeef1234567");
  const staleReady = await (await post({
    action: "markReady",
    id: added1.commitment.id,
    buildRevision: 1,
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(staleReady.ready, false);
  assert.equal(staleReady.reason, "stale_revision");

  const okReady = await (await post({
    action: "markReady",
    id: added1.commitment.id,
    buildRevision: 2,
    currentStampCommit: "9999999fffffff", // ignored: server build-stamp is authoritative
    previewRef: "preview/k2",
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(okReady.ready, true);
  assert.equal(okReady.commitment.state, "ready_to_try");

  // H1: release on a held ready_to_try commitment must verify the server runtime stamp
  await post({ action: "hold", id: added1.commitment.id }, agentHeaders("rn-lead-mod"));
  setStampCommit("9999999fffffff");
  const staleReleaseExplicit = await post({
    action: "release",
    id: added1.commitment.id,
    state: "ready_to_try",
  }, agentHeaders("rn-lead-mod"));
  assert.equal(staleReleaseExplicit.status, 409);

  // Implicit release with stale runtime stamp demotes back to building instead of restoring ready_to_try
  const staleReleaseImplicit = await (await post({
    action: "release",
    id: added1.commitment.id,
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(staleReleaseImplicit.commitment.state, "building");

  // Re-verify ready_to_try once server stamp matches again, and verify matching stamp restores ready_to_try on release
  setStampCommit("deadbeef1234567");
  const reReady = await (await post({
    action: "markReady",
    id: added1.commitment.id,
    buildRevision: 2,
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(reReady.ready, true);
  await post({ action: "hold", id: added1.commitment.id }, agentHeaders("rn-lead-mod"));
  const freshRelease = await (await post({
    action: "release",
    id: added1.commitment.id,
  }, agentHeaders("rn-lead-mod"))).json();
  assert.equal(freshRelease.commitment.state, "ready_to_try");

  // M1: combined HTTP `set` with invalid state transition must not commit partial title edit
  const badSet = await post({
    action: "set",
    team: "vibesquad",
    lane: "mod",
    id: added3.commitment.id,
    title: "Should Not Persist",
    state: "adopted",
    expectedRevision: 1,
  });
  assert.equal(badSet.status, 409);
  const afterBadSet = await (await get("team=vibesquad&lane=mod&workId=wrk_b")).json();
  assert.equal(afterBadSet.commitments[0].title, "Wire API");
  assert.equal(afterBadSet.commitments[0].revision, 1);
  assert.equal(afterBadSet.commitments[0].state, "noted");

  // Hold & release on added3 via owner
  const held = await (await post({
    action: "hold",
    team: "vibesquad",
    lane: "mod",
    id: added3.commitment.id,
    waitReason: "waiting on spec",
    waitNext: "resume after spec",
  })).json();
  assert.equal(held.commitment.state, "held");

  const released = await (await post({
    action: "release",
    team: "vibesquad",
    lane: "mod",
    id: added3.commitment.id,
    state: "claimed",
  })).json();
  assert.equal(released.commitment.state, "claimed");

  // Supersede added2 with added1
  const sup = await (await post({
    action: "supersede",
    team: "vibesquad",
    lane: "mod",
    id: added2.commitment.id,
    byId: added1.commitment.id,
  })).json();
  assert.equal(sup.commitment.state, "superseded");
  assert.equal(sup.commitment.supersededBy, added1.commitment.id);

  // GET filters: state, kind, sourceMsgId, workId, open, limit (and ignores injected rootDir/baseHome)
  const allRes = await (await get(`team=vibesquad&lane=mod&rootDir=${encodeURIComponent(injectedRoot)}&baseHome=${encodeURIComponent(injectedBase)}`)).json();
  assert.equal(allRes.commitments.length, 3);

  const openRes = await (await get("team=vibesquad&lane=mod&open=true")).json();
  assert.equal(openRes.commitments.length, 2);

  const closedRes = await (await get("team=vibesquad&lane=mod&open=false")).json();
  assert.equal(closedRes.commitments.length, 1);
  assert.equal(closedRes.commitments[0].id, added2.commitment.id);

  const byWork = await (await get("team=vibesquad&lane=mod&workId=wrk_b")).json();
  assert.equal(byWork.commitments.length, 1);
  assert.equal(byWork.commitments[0].id, added3.commitment.id);

  const byMsgLimit = await (await get("team=vibesquad&lane=mod&sourceMsgId=msg-1&limit=1")).json();
  assert.equal(byMsgLimit.commitments.length, 1);

  const byKindState = await (await get("team=vibesquad&lane=mod&kind=bug&state=ready_to_try")).json();
  assert.equal(byKindState.commitments.length, 1);
  assert.equal(byKindState.commitments[0].id, added1.commitment.id);

  // Unsupported method -> 405
  assert.equal((await fetch(baseUrl, { method: "DELETE", headers: ownerHeaders })).status, 405);
});

test("vs commitment CLI round trips add, list, set, hold, release, supersede and enforces worker refusal", async (t) => {
  const { port } = await startTestApi(t);
  assert.ok(KNOWN_VERBS.includes("commitment"));

  const runCli = async (args, { json = true, envOverride = {} } = {}) => {
    const argv = ["commitment", ...args, ...(json ? ["--json"] : [])];
    const flags = parseArgs(argv);
    flags._.shift();
    let text = "";
    const env = {
      VIBESQUAD_HOME: process.env.VIBESQUAD_HOME,
      VIBESQUAD_PORT: String(port),
      ...envOverride,
    };
    const code = await commandCommitment(flags, createContext({ env }), (s) => { text += s; });
    assert.equal(code, 0);
    return json ? JSON.parse(text) : text;
  };

  // Add two items via CLI
  const c1 = await runCli([
    "add", "Fix reorder", "--kind", "bug", "--source-msg-id", "cli-msg-1", "--source-index", "0",
    "--work-id", "wrk_cli", "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(c1.ok, true);
  assert.equal(c1.created, true);

  const c2 = await runCli([
    "add", "Timeline idea", "--kind", "idea", "--source-msg-id", "cli-msg-1", "--source-index", "1",
    "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(c2.created, true);

  // List (JSON + plain text)
  const listed = await runCli(["list", "--team", "vibesquad", "--lane", "mod", "--open"]);
  assert.equal(listed.commitments.length, 2);
  const plainList = await runCli(["list", "--team", "vibesquad", "--lane", "mod"], { json: false });
  assert.match(plainList, /Fix reorder/);
  assert.match(plainList, /Timeline idea/);

  // Set state -> building with sha
  const building = await runCli([
    "set", c1.commitment.id, "--state", "building", "--sha", "1234567abcdef",
    "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(building.commitment.state, "building");

  // Set title (revise)
  const revised = await runCli([
    "set", c1.commitment.id, "--title", "Fix reorder fast", "--expected-revision", "1",
    "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(revised.commitment.revision, 2);
  assert.equal(revised.commitment.title, "Fix reorder fast");

  // Hold & release
  const held = await runCli([
    "hold", c1.commitment.id, "--wait-reason", "owner testing", "--wait-next", "ship after ok",
    "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(held.commitment.state, "held");
  assert.equal(held.commitment.waitReason, "owner testing");

  const released = await runCli([
    "release", c1.commitment.id, "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(released.commitment.state, "building");

  // Supersede c2 with c1
  const sup = await runCli([
    "supersede", c2.commitment.id, c1.commitment.id, "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(sup.commitment.state, "superseded");
  assert.equal(sup.commitment.supersededBy, c1.commitment.id);

  // Worker agent calling CLI write is rejected by server with 403
  await assert.rejects(
    () => runCli(
      ["add", "Blocked worker write", "--kind", "work", "--source-msg-id", "cli-w", "--team", "vibesquad", "--lane", "mod"],
      { envOverride: { VS_AGENT_ID: "rn-worker-mod", VS_AGENT_TOKEN: "verified" } },
    ),
    /403|may not write commitments/i,
  );
});

test("One Chat context chips instruct classifying or splitting the auto-created ask commitment without confirm gate", () => {
  const chips = buildContextChips({ laneId: "mod" });
  assert.match(chips, /an `ask` commitment already exists per owner message/i);
  assert.match(chips, /vs commitment set <id> --kind feedback\|bug\|idea\|work/);
  assert.match(chips, /vs commitment split <id>/);
  assert.match(chips, /no confirm gate before `noted`/i);
  assert.ok(chips.length <= CHIPS_MAX_CHARS);
});
