import "./setup/hermetic.mjs";
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getLocalToken } from "../server/auth.mjs";
import { STAMP_FILE } from "../server/stale-runtime.mjs";
import { withFileLock } from "../server/file-lock.mjs";
import {
  commitmentLedgerPath,
  formatAutoIntakeTitle,
  listCommitments,
  openCommitmentLedger,
  reconcileCommitments,
} from "../server/commitments.mjs";
import { readReplyReceipt } from "../server/owner-replies.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { commandCommitment, parseArgs } from "../cli/vs.mjs";
import { createContext } from "../server/mcp/tools.mjs";

function writePilotTeams(rootDir, { teamId = "vibesquad", laneId = "mod", classicLaneId = "classic" } = {}) {
  writeFileSync(
    join(rootDir, "teams.json"),
    JSON.stringify({
      teams: [
        {
          id: teamId,
          name: "VibeSquad",
          lanes: [
            { id: laneId, name: "Mod", controller: "one-chat" },
            { id: classicLaneId, name: "Classic", controller: "classic" },
          ],
        },
      ],
    }),
    "utf8",
  );
}

async function startK6Server(t, { stampCommit = "aaaaaaa1111111", getCurrentStampCommit } = {}) {
  const root = mkdtempSync(join(tmpdir(), "commitments-k6-"));
  const homeDir = join(root, "home");
  mkdirSync(homeDir, { recursive: true });
  writePilotTeams(root);

  const stampPath = join(root, STAMP_FILE);
  const setStampCommit = (commit) => {
    if (commit === null || commit === undefined) {
      rmSync(stampPath, { force: true });
    } else {
      writeFileSync(stampPath, JSON.stringify({ commit, builtAt: "2026-12-24T00:00:00.000Z" }), "utf8");
    }
  };
  if (stampCommit !== undefined) setStampCommit(stampCommit);

  const pilotLead = {
    id: "rn-lead-mod",
    status: "idle",
    labels: { team: "vibesquad", lane: "mod", role: "lead" },
  };
  const classicLead = {
    id: "rn-lead-classic",
    status: "idle",
    labels: { team: "vibesquad", lane: "classic", role: "lead" },
  };
  const modWorker = {
    id: "rn-worker-mod",
    status: "running",
    labels: { team: "vibesquad", lane: "mod", role: "worker" },
  };
  const agents = [pilotLead, classicLead, modWorker];
  const delivered = [];

  const backend = {
    live: { known: new Map(agents.map((a) => [a.id, a])) },
    listAgents: async () => agents,
    fetchAgent: async (id) => ({ agent: agents.find((a) => a.id === id) ?? null }),
    sendAgentPrompt: async (id, text, opts) => {
      delivered.push({ id, text, opts });
      return { ok: true, delivered: true, queued: false };
    },
  };

  const api = createVibesquadMiddleware(root, {
    homeDir,
    backend,
    ...(getCurrentStampCommit ? { getCurrentStampCommit } : {}),
    verifyAgent: async ({ id }) => {
      if (id === "rn-lead-mod") return { id, team: "vibesquad", lane: "mod", role: "lead" };
      if (id === "rn-worker-mod") return { id, team: "vibesquad", lane: "mod", role: "worker" };
      return null;
    },
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const port = server.address().port;
  const ownerHeaders = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  const agentHeaders = (id) => ({
    "x-vs-agent-id": id,
    "x-vs-agent-token": "verified",
    "content-type": "application/json",
  });

  const sendInput = (agentId, body, headers = ownerHeaders) =>
    fetch(`http://127.0.0.1:${port}/__vibesquad/runner/agents/${agentId}/input`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

  const postCommitments = (body, headers = ownerHeaders) =>
    fetch(`http://127.0.0.1:${port}/api/commitments`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

  const runCli = async (args, { json = true, expectCode = 0, envOverride = {} } = {}) => {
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
    assert.equal(code, expectCode, `expected exit ${expectCode}, got ${code}; output=${text}`);
    return { code, text, data: json ? JSON.parse(text) : null };
  };

  return {
    root,
    homeDir,
    port,
    delivered,
    ownerHeaders,
    agentHeaders,
    setStampCommit,
    sendInput,
    postCommitments,
    runCli,
  };
}

test("K6 Scenario 1: mixed owner message auto-creates ask commitment, then splits into feedback/bug/idea", async (t) => {
  const { homeDir, delivered, sendInput, runCli } = await startK6Server(t);
  const scope = { teamId: "vibesquad", laneId: "mod" };

  // Owner sends mixed message through One Chat /input
  const msgText = "Layout feels cramped / Reorder didn't work / Timeline beside Build";
  const res = await sendInput("rn-lead-mod", { text: msgText, clientMsgId: "msg-mixed-1" });
  assert.equal(res.status, 200);
  assert.equal(delivered.length, 1);

  // Auto-intake created exactly ONE "ask" commitment in starting state "noted"
  const afterIntake = listCommitments(scope, {}, { rootDir: homeDir });
  assert.equal(afterIntake.length, 1);
  const ask = afterIntake[0];
  assert.equal(ask.kind, "ask");
  assert.equal(ask.state, "noted");
  assert.equal(ask.title, msgText);
  assert.equal(ask.sourceMsgId, "msg-mixed-1");
  assert.equal(ask.sourceIndex, 0);

  // Coordinator splits the auto-created ask into 3 typed commitments via CLI
  const splitRes = await runCli([
    "split", ask.id,
    "Layout feels cramped", "--kind", "feedback",
    "Reorder didn't work", "--kind", "bug",
    "Timeline beside Build", "--kind", "idea",
    "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(splitRes.data.ok, true);
  assert.equal(splitRes.data.parent.id, ask.id);
  assert.equal(splitRes.data.parent.state, "superseded");
  assert.equal(splitRes.data.parent.supersededBy, splitRes.data.commitments[0].id);
  assert.equal(splitRes.data.commitments.length, 3);
  assert.deepEqual(
    splitRes.data.commitments.map((c) => [c.kind, c.state, c.parentId, c.sourceMsgId, c.sourceIndex]),
    [
      ["feedback", "noted", ask.id, "msg-mixed-1", 1],
      ["bug", "noted", ask.id, "msg-mixed-1", 2],
      ["idea", "noted", ask.id, "msg-mixed-1", 3],
    ],
  );

  // Single-item message > 80 chars truncates title to <= 80 chars and can be reclassified via `set --kind`
  const longText = "Please fix the sidebar scroll jitter when resizing the window rapidly across multiple monitors in desktop mode";
  const res2 = await sendInput("rn-lead-mod", { text: longText, clientMsgId: "msg-long-2" });
  assert.equal(res2.status, 200);
  const ask2 = listCommitments(scope, { sourceMsgId: "msg-long-2" }, { rootDir: homeDir })[0];
  assert.equal(ask2.kind, "ask");
  assert.equal(ask2.title, formatAutoIntakeTitle(longText));
  assert.ok(ask2.title.length <= 80);
  assert.ok(ask2.title.endsWith("…"));

  const reclass = await runCli([
    "set", ask2.id, "--kind", "bug", "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(reclass.data.commitment.kind, "bug");
  assert.equal(reclass.data.commitment.revision, 2);
});

test("K6 Scenario 2: mid-build 'drop Timeline, only fix Reorder' supersedes Timeline and blocks stale ready", async (t) => {
  const { homeDir, sendInput, runCli, setStampCommit } = await startK6Server(t, { stampCommit: "1111111aaaaaaa" });
  const scope = { teamId: "vibesquad", laneId: "mod" };

  // Initial owner message -> auto ask -> split into Reorder (bug) and Timeline (idea)
  assert.equal((await sendInput("rn-lead-mod", { text: "Fix Reorder and add Timeline beside Build", clientMsgId: "msg-s2-1" })).status, 200);
  const [ask1] = listCommitments(scope, { sourceMsgId: "msg-s2-1" }, { rootDir: homeDir });
  const split = await runCli([
    "split", ask1.id,
    "Fix Reorder", "--kind", "bug",
    "Timeline beside Build", "--kind", "idea",
    "--team", "vibesquad", "--lane", "mod",
  ]);
  const [reorder, timeline] = split.data.commitments;

  // Both start building at revision 1
  await runCli(["set", reorder.id, "--state", "building", "--sha", "1111111aaaaaaa", "--team", "vibesquad", "--lane", "mod"]);
  await runCli(["set", timeline.id, "--state", "building", "--sha", "2222222bbbbbbb", "--team", "vibesquad", "--lane", "mod"]);

  // Mid-build owner steer: "drop Timeline, only fix Reorder"
  assert.equal((await sendInput("rn-lead-mod", { text: "drop Timeline, only fix Reorder", clientMsgId: "msg-s2-2" })).status, 200);
  const [steerAsk] = listCommitments(scope, { sourceMsgId: "msg-s2-2" }, { rootDir: homeDir });
  assert.equal(steerAsk.kind, "ask");

  // Coordinator supersedes Timeline (and steer ask) with Reorder, and revises Reorder scope (revision -> 2)
  await runCli(["supersede", timeline.id, reorder.id, "--team", "vibesquad", "--lane", "mod"]);
  await runCli(["supersede", steerAsk.id, reorder.id, "--team", "vibesquad", "--lane", "mod"]);
  const revised = await runCli([
    "set", reorder.id, "--title", "Only fix Reorder", "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(revised.data.commitment.revision, 2);

  // Stale build finishing at buildRevision=1 must NOT mark Reorder ready_to_try (L1: exit 1 + reason)
  const stalePlain = await runCli([
    "set", reorder.id, "--state", "ready_to_try", "--build-revision", "1", "--sha", "1111111aaaaaaa",
    "--team", "vibesquad", "--lane", "mod",
  ], { json: false, expectCode: 1 });
  assert.match(stalePlain.text, /stale_revision/i);

  const ledgerAfterStale = openCommitmentLedger(scope, { rootDir: homeDir });
  assert.equal(ledgerAfterStale.get(reorder.id).state, "building");
  assert.equal(ledgerAfterStale.get(timeline.id).state, "superseded");

  // Fresh build at revision 2 with matching runtime stamp marks Reorder ready_to_try
  setStampCommit("3333333ccccccc");
  await runCli(["set", reorder.id, "--state", "building", "--sha", "3333333ccccccc", "--team", "vibesquad", "--lane", "mod"]);
  const freshReady = await runCli([
    "set", reorder.id, "--state", "ready_to_try", "--build-revision", "2", "--sha", "3333333ccccccc",
    "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(freshReady.data.ready, true);
  assert.equal(freshReady.data.commitment.state, "ready_to_try");
});

test("K6 Scenario 3: restart before ready dedupes ask, avoids double ack, keeps holds held, guards ready", async (t) => {
  const { homeDir, sendInput, runCli } = await startK6Server(t, { stampCommit: "aaaaaaa1111111" });
  const scope = { teamId: "vibesquad", laneId: "mod" };

  // Owner sends a message with clientMsgId; auto-intake creates 1 ask and W1 records receipt
  const r1 = await sendInput("rn-lead-mod", { text: "Fix Reorder and hold Polish", clientMsgId: "msg-restart-1" });
  assert.equal(r1.status, 200);

  // Retry of the exact same message (same clientMsgId) must NOT create a duplicate ask
  const r1Retry = await sendInput("rn-lead-mod", { text: "Fix Reorder and hold Polish", clientMsgId: "msg-restart-1" });
  assert.equal(r1Retry.status, 200);
  const afterRetry = listCommitments(scope, { sourceMsgId: "msg-restart-1" }, { rootDir: homeDir });
  assert.equal(afterRetry.length, 1);

  // Split into a building item (not finished yet) and a held item
  const split = await runCli([
    "split", afterRetry[0].id,
    "Fix Reorder", "--kind", "bug",
    "Polish animations", "--kind", "idea",
    "--team", "vibesquad", "--lane", "mod",
  ]);
  const [reorder, polish] = split.data.commitments;
  await runCli(["set", reorder.id, "--state", "building", "--sha", "aaaaaaa1111111", "--team", "vibesquad", "--lane", "mod"]);
  await runCli(["hold", polish.id, "--wait-reason", "waiting on owner", "--team", "vibesquad", "--lane", "mod"]);

  // Verify W1 receipt shares sourceMsgId with the ledger
  const receipt = readReplyReceipt({ ...scope, baseHome: homeDir });
  assert.equal(receipt?.reply?.sourceMsgId, "msg-restart-1");

  // Simulate restart reconciliation with unsent draft + replayed last message
  const draft = { text: "unsent follow-up draft", attachments: [] };
  const rec = await reconcileCommitments(scope, {
    rootDir: homeDir,
    currentStampCommit: "aaaaaaa1111111",
    draft,
    replayedItems: [
      { kind: "ask", title: "Fix Reorder and hold Polish", sourceMsgId: "msg-restart-1", sourceIndex: 0 },
    ],
  });

  // Draft untouched, no duplicate ask, no double ack, holds held, building stays building
  assert.equal(rec.draftUntouched, true);
  assert.deepEqual(rec.draft, draft);
  assert.equal(rec.added.length, 0);
  assert.ok(rec.dedupedSourceMsgIds.includes("msg-restart-1"));
  assert.equal(rec.unrecordedSourceMsgIds.length, 0);
  assert.equal(rec.held.length, 1);
  assert.equal(rec.held[0].id, polish.id);
  assert.equal(rec.ready.length, 0);

  const ledger = openCommitmentLedger(scope, { rootDir: homeDir });
  assert.equal(ledger.get(reorder.id).state, "building");
  assert.equal(ledger.get(polish.id).state, "held");
});

test("K6 exclusions and failure isolation: agent sends, slash commands, empty text, classic lanes skip; store failure still delivers", async (t) => {
  const { homeDir, delivered, sendInput, agentHeaders } = await startK6Server(t);
  const scope = { teamId: "vibesquad", laneId: "mod" };

  // 1. Agent-to-agent send to pilot lead creates nothing
  const agentRes = await sendInput("rn-lead-mod", { text: "Worker finished task" }, agentHeaders("rn-worker-mod"));
  assert.equal(agentRes.status, 200);
  assert.equal(listCommitments(scope, {}, { rootDir: homeDir }).length, 0);

  // 2. Slash command from owner creates nothing, still delivers
  const slashRes = await sendInput("rn-lead-mod", { text: "  /compact", clientMsgId: "msg-slash" });
  assert.equal(slashRes.status, 200);
  assert.equal(listCommitments(scope, {}, { rootDir: homeDir }).length, 0);

  // 3. Empty / whitespace-only text from owner creates nothing
  const emptyRes = await sendInput("rn-lead-mod", { text: "   \n\t  ", clientMsgId: "msg-empty" });
  assert.equal(emptyRes.status, 200);
  assert.equal(listCommitments(scope, {}, { rootDir: homeDir }).length, 0);

  // 4. Owner send to classic (non-One-Chat) lead or worker creates nothing
  assert.equal((await sendInput("rn-lead-classic", { text: "Classic lane chat", clientMsgId: "msg-classic" })).status, 200);
  assert.equal((await sendInput("rn-worker-mod", { text: "Direct worker ping", clientMsgId: "msg-worker" })).status, 200);
  assert.equal(listCommitments(scope, {}, { rootDir: homeDir }).length, 0);
  assert.equal(listCommitments({ teamId: "vibesquad", laneId: "classic" }, {}, { rootDir: homeDir }).length, 0);

  // 5. Store failure (corrupt ledger file) logs warning and still delivers the owner message
  const ledgerFile = commitmentLedgerPath(scope, { rootDir: homeDir });
  mkdirSync(join(homeDir, "commitments"), { recursive: true });
  writeFileSync(ledgerFile, "{not valid json", "utf8");

  const prevDelivered = delivered.length;
  const warned = [];
  const origWarn = console.warn;
  console.warn = (...args) => warned.push(args.join(" "));
  try {
    const res = await sendInput("rn-lead-mod", { text: "Deliver despite corrupt store", clientMsgId: "msg-corrupt" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
  } finally {
    console.warn = origWarn;
  }
  assert.equal(delivered.length, prevDelivered + 1);
  assert.ok(warned.some((line) => /auto-intake commitment failed/i.test(line)));
});

test("idea-3093 M1/M2/L1: stamp resolved inside lock, set rejects title/kind on ready_to_try/superseded, CLI exits non-zero on refusal", async (t) => {
  let currentStamp = "0000000aaaa000";
  let stampCalls = 0;
  const { homeDir, postCommitments, runCli } = await startK6Server(t, {
    getCurrentStampCommit: () => {
      stampCalls++;
      return currentStamp;
    },
  });
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: homeDir });

  const { commitment: c1 } = await ledger.add({
    kind: "bug",
    title: "Fix lock stamp",
    sourceMsgId: "msg-3093-1",
    sourceIndex: 0,
  });
  const { commitment: c2 } = await ledger.add({
    kind: "work",
    title: "Replacement item",
    sourceMsgId: "msg-3093-2",
    sourceIndex: 0,
  });
  await ledger.transition(c1.id, "building", { sha: "9999999aaaa999" });

  // M1 (vibesquad-api.mjs): hold the ledger lock, start markReady HTTP request, update stamp BEFORE releasing lock.
  // Because stamp resolution happens inside the locked mutation, it must see the updated stamp!
  const ledgerFile = commitmentLedgerPath(scope, { rootDir: homeDir });
  let releaseLock;
  const lockAcquired = new Promise((resolve) => {
    void withFileLock(ledgerFile, async () => {
      resolve();
      await new Promise((r) => { releaseLock = r; });
    }, { timeoutMs: 5000 });
  });
  await lockAcquired;

  const beforeCalls = stampCalls;
  const reqPromise = postCommitments({
    action: "set",
    team: "vibesquad",
    lane: "mod",
    id: c1.id,
    state: "ready_to_try",
    buildRevision: 1,
    sha: "9999999aaaa999",
  });
  // Give the HTTP request a moment to reach the file lock; stamp must NOT have been read yet
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(stampCalls, beforeCalls, "runtime stamp must not be resolved before acquiring ledger lock");
  currentStamp = "9999999aaaa999";
  releaseLock();

  const readyResp = await reqPromise;
  assert.equal(readyResp.status, 200);
  const readyJson = await readyResp.json();
  assert.equal(readyJson.ready, true);
  assert.equal(readyJson.commitment.state, "ready_to_try");

  // M1 (reconcileCommitments): stamp resolver runs inside mutateLedger lock
  let reconStamp = "bad00000000000";
  let reconCalls = 0;
  let releaseLock2;
  const lockAcquired2 = new Promise((resolve) => {
    void withFileLock(ledgerFile, async () => {
      resolve();
      await new Promise((r) => { releaseLock2 = r; });
    }, { timeoutMs: 5000 });
  });
  await lockAcquired2;

  const reconPromise = reconcileCommitments(scope, {
    rootDir: homeDir,
    getCurrentStampCommit: () => {
      reconCalls++;
      return reconStamp;
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(reconCalls, 0, "reconcileCommitments must resolve stamp inside the ledger lock");
  reconStamp = "9999999aaaa999";
  releaseLock2();

  const reconSummary = await reconPromise;
  assert.equal(reconCalls, 1);
  assert.equal(reconSummary.ready.length, 1);
  assert.equal(reconSummary.demoted.length, 0);

  // M2: reject title or kind edits combined with state=ready_to_try or state=superseded
  const badReadyTitle = await postCommitments({
    action: "set",
    team: "vibesquad",
    lane: "mod",
    id: c1.id,
    state: "ready_to_try",
    title: "Sneaky title change",
    buildRevision: 1,
  });
  assert.equal(badReadyTitle.status, 400);
  assert.equal((await badReadyTitle.json()).code, "COMMITMENT_INVALID");

  const badSupKind = await postCommitments({
    action: "set",
    team: "vibesquad",
    lane: "mod",
    id: c1.id,
    state: "superseded",
    supersededBy: c2.id,
    kind: "idea",
  });
  assert.equal(badSupKind.status, 400);
  assert.equal((await badSupKind.json()).code, "COMMITMENT_INVALID");
  // Record was untouched
  assert.equal(ledger.get(c1.id).state, "ready_to_try");
  assert.equal(ledger.get(c1.id).title, "Fix lock stamp");

  // L1: CLI returns exit code 1 + reason text on readiness refusal (both text and --json)
  await ledger.transition(c2.id, "building", { sha: "deadbee1234567" });
  const cliPlainRefusal = await runCli([
    "set", c2.id, "--state", "ready_to_try", "--build-revision", "1", "--sha", "deadbee1234567",
    "--team", "vibesquad", "--lane", "mod",
  ], { json: false, expectCode: 1 });
  assert.match(cliPlainRefusal.text, /stamp_mismatch/);

  const cliJsonRefusal = await runCli([
    "set", c2.id, "--state", "ready_to_try", "--build-revision", "1", "--sha", "deadbee1234567",
    "--team", "vibesquad", "--lane", "mod",
  ], { json: true, expectCode: 1 });
  assert.equal(cliJsonRefusal.data.ready, false);
  assert.equal(cliJsonRefusal.data.reason, "stamp_mismatch");
});
