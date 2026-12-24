import "./setup/hermetic.mjs";
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getLocalToken } from "../server/auth.mjs";
import { STAMP_FILE } from "../server/stale-runtime.mjs";
import { withFileLock } from "../server/file-lock.mjs";
import {
  clientCollisionSourceId,
  commitmentLedgerPath,
  formatAutoIntakeTitle,
  listCommitments,
  openCommitmentLedger,
  reconcileCommitments,
} from "../server/commitments.mjs";
import { buildContextChips } from "../server/context-chips.mjs";
import { projectAckCommitment } from "../server/commitment-ack.mjs";
import { normalizeCommitment, ONE_CHAT_STATE_LABEL } from "../src/oneChatAck.ts";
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
  assert.equal(ask.sourceMsgId, "c:msg-mixed-1");
  assert.equal(ask.origin, "owner-intake");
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
      ["feedback", "noted", ask.id, "c:msg-mixed-1", 1],
      ["bug", "noted", ask.id, "c:msg-mixed-1", 2],
      ["idea", "noted", ask.id, "c:msg-mixed-1", 3],
    ],
  );

  // Single-item message > 80 chars truncates title to <= 80 chars and can be reclassified via `set --kind`
  const longText = "Please fix the sidebar scroll jitter when resizing the window rapidly across multiple monitors in desktop mode";
  const res2 = await sendInput("rn-lead-mod", { text: longText, clientMsgId: "msg-long-2" });
  assert.equal(res2.status, 200);
  const ask2 = listCommitments(scope, { sourceMsgId: "c:msg-long-2" }, { rootDir: homeDir })[0];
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
  const [ask1] = listCommitments(scope, { sourceMsgId: "c:msg-s2-1" }, { rootDir: homeDir });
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
  const [steerAsk] = listCommitments(scope, { sourceMsgId: "c:msg-s2-2" }, { rootDir: homeDir });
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
  const afterRetry = listCommitments(scope, { sourceMsgId: "c:msg-restart-1" }, { rootDir: homeDir });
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
  assert.equal(receipt?.reply?.sourceMsgId, "c:msg-restart-1");

  // Simulate restart reconciliation with unsent draft + replayed last message
  const draft = { text: "unsent follow-up draft", attachments: [] };
  const rec = await reconcileCommitments(scope, {
    rootDir: homeDir,
    currentStampCommit: "aaaaaaa1111111",
    draft,
    replayedItems: [
      { kind: "ask", title: "Fix Reorder and hold Polish", sourceMsgId: "c:msg-restart-1", sourceIndex: 0 },
    ],
  });

  // Draft untouched, no duplicate ask, no double ack, holds held, building stays building
  assert.equal(rec.draftUntouched, true);
  assert.deepEqual(rec.draft, draft);
  assert.equal(rec.added.length, 0);
  assert.ok(rec.dedupedSourceMsgIds.includes("c:msg-restart-1"));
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

test("M1 (rn-05df51640d5b): answered terminal state closes plain-question asks, excludes from chips, refuses wrong kind/state, is idempotent, and survives reconcile", async (t) => {
  const { homeDir, sendInput, postCommitments, agentHeaders, runCli } = await startK6Server(t, {
    stampCommit: "aaaaaaa1111111",
  });
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: homeDir });

  // 1. One-line owner question -> auto-intake creates an `ask` in `noted`
  const qRes = await sendInput("rn-lead-mod", {
    text: "Where are the build logs stored?",
    clientMsgId: "msg-plain-q-1",
  });
  assert.equal(qRes.status, 200);
  const [ask] = listCommitments(scope, { sourceMsgId: "c:msg-plain-q-1" }, { rootDir: homeDir });
  assert.equal(ask.kind, "ask");
  assert.equal(ask.state, "noted");

  // Before answering, it appears in open commitments and context chips (which also carry the answered intake hint)
  const chipsBefore = buildContextChips({
    laneId: "mod",
    commitments: listCommitments(scope, {}, { rootDir: homeDir }),
  });
  assert.match(chipsBefore, /vs commitment answered <id>/);
  assert.match(chipsBefore, /vs commitment set <id> --kind/);
  assert.match(chipsBefore, /vs commitment split <id>/);
  assert.match(chipsBefore, new RegExp(ask.id));

  // Worker role cannot call answered (403)
  const workerResp = await postCommitments(
    { action: "answered", team: "vibesquad", lane: "mod", id: ask.id },
    agentHeaders("rn-worker-mod"),
  );
  assert.equal(workerResp.status, 403);

  // 2. Coordinator marks the ask answered via CLI with --note
  const ansRes = await runCli([
    "answered", ask.id, "--note", "Explained in chat: ~/.vibesquad/logs",
    "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(ansRes.data.ok, true);
  assert.equal(ansRes.data.alreadyAnswered, false);
  assert.equal(ansRes.data.commitment.state, "answered");
  assert.equal(ansRes.data.commitment.note, "Explained in chat: ~/.vibesquad/logs");
  const answeredUpdatedAt = ansRes.data.commitment.updatedAt;

  // Excluded from open commitments and context chips, still kept in ledger for audit
  assert.equal(listCommitments(scope, { open: true }, { rootDir: homeDir }).length, 0);
  assert.equal(listCommitments(scope, { open: false }, { rootDir: homeDir }).length, 1);
  assert.equal(ledger.get(ask.id)?.state, "answered");
  const chipsAfter = buildContextChips({
    laneId: "mod",
    commitments: listCommitments(scope, {}, { rootDir: homeDir }),
  });
  assert.doesNotMatch(chipsAfter, new RegExp(ask.id));
  assert.doesNotMatch(chipsAfter, /## Open commitments/);

  // Ack projection and UI normalization preserve `answered` instead of dropping or mislabeling as `noted`
  const projected = projectAckCommitment(ansRes.data.commitment);
  assert.equal(projected.state, "answered");
  assert.equal(projected.note, "Explained in chat: ~/.vibesquad/logs");
  const normalized = normalizeCommitment(projected);
  assert.equal(normalized?.state, "answered");
  assert.equal(ONE_CHAT_STATE_LABEL[normalized.state], "Answered");

  // 3. Idempotent repeat: answering an already answered ask is a no-op success
  const repeatRes = await runCli([
    "answered", ask.id, "--note", "Second call ignored",
    "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(repeatRes.data.ok, true);
  assert.equal(repeatRes.data.alreadyAnswered, true);
  assert.equal(repeatRes.data.commitment.state, "answered");
  assert.equal(repeatRes.data.commitment.updatedAt, answeredUpdatedAt);
  assert.equal(repeatRes.data.commitment.note, "Explained in chat: ~/.vibesquad/logs");

  // 4. Held from `noted` ask can also be answered
  const { commitment: heldAsk } = await ledger.add({
    kind: "ask",
    title: "Can we check port config later?",
    sourceMsgId: "msg-held-q-2",
    sourceIndex: 0,
  });
  await ledger.hold(heldAsk.id, { waitReason: "checking" });
  const heldAns = await runCli(["answered", heldAsk.id, "--team", "vibesquad", "--lane", "mod"]);
  assert.equal(heldAns.data.commitment.state, "answered");

  // 5. Refused (409 + clear reason, non-zero CLI error) for kind bug/work and for ready_to_try
  const { commitment: bugItem } = await ledger.add({
    kind: "bug",
    title: "Crash on startup",
    sourceMsgId: "msg-bug-1",
    sourceIndex: 0,
  });
  const { commitment: workItem } = await ledger.add({
    kind: "work",
    title: "Implement export",
    sourceMsgId: "msg-work-1",
    sourceIndex: 0,
  });
  const { commitment: readyAsk } = await ledger.add({
    kind: "ask",
    title: "Promoted ask built and ready",
    sourceMsgId: "msg-ready-ask-1",
    sourceIndex: 0,
  });
  await ledger.transition(readyAsk.id, "building", { sha: "aaaaaaa1111111" });
  await ledger.markReady(readyAsk.id, {
    buildRevision: 1,
    sha: "aaaaaaa1111111",
    currentStampCommit: "aaaaaaa1111111",
  });

  for (const [label, target, expectedPattern] of [
    ["bug kind", bugItem, /only ask commitments/i],
    ["work kind", workItem, /only ask commitments/i],
    ["ready_to_try state", readyAsk, /from state ready_to_try/i],
  ]) {
    const httpResp = await postCommitments({
      action: "answered",
      team: "vibesquad",
      lane: "mod",
      id: target.id,
    });
    assert.equal(httpResp.status, 409, `expected 409 for ${label}`);
    const body = await httpResp.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, "COMMITMENT_INVALID_TRANSITION");
    assert.match(body.error, expectedPattern);

    await assert.rejects(
      () => runCli(["answered", target.id, "--team", "vibesquad", "--lane", "mod"]),
      expectedPattern,
      `CLI should fail non-zero for ${label}`,
    );
  }

  // 6. Reconcile after restart keeps answered asks answered, dedupes replays, and excludes them from open
  const rec = await reconcileCommitments(scope, {
    rootDir: homeDir,
    currentStampCommit: "aaaaaaa1111111",
    replayedItems: [
      { kind: "ask", title: "Where are the build logs stored?", sourceMsgId: "c:msg-plain-q-1", sourceIndex: 0 },
    ],
  });
  assert.equal(rec.added.length, 0);
  assert.ok(rec.dedupedSourceMsgIds.includes("c:msg-plain-q-1"));
  assert.equal(ledger.get(ask.id)?.state, "answered");
  assert.equal(ledger.get(heldAsk.id)?.state, "answered");
  assert.ok(!rec.open.some((c) => c.id === ask.id || c.id === heldAsk.id));
});

test("Stu16: answered ask excluded on next message, and older unclassified asks drop out of chips while staying in ledger", async (t) => {
  const { homeDir, sendInput, runCli } = await startK6Server(t);
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: homeDir });

  // Part A: owner msg 1 -> ask -> answered; owner msg 2 -> chips list msg 2's ask only, not msg 1's.
  assert.equal((await sendInput("rn-lead-mod", { text: "What branch is deployed?", clientMsgId: "stu16-msg-1" })).status, 200);
  const [ask1] = listCommitments(scope, { sourceMsgId: "c:stu16-msg-1" }, { rootDir: homeDir });
  assert.equal(ask1.kind, "ask");
  await runCli(["answered", ask1.id, "--note", "master", "--team", "vibesquad", "--lane", "mod"]);

  assert.equal((await sendInput("rn-lead-mod", { text: "Is the preview server up?", clientMsgId: "stu16-msg-2" })).status, 200);
  const [ask2] = listCommitments(scope, { sourceMsgId: "c:stu16-msg-2" }, { rootDir: homeDir });
  assert.equal(ask2.kind, "ask");

  const chipsAfterMsg2 = buildContextChips({
    laneId: "mod",
    commitments: listCommitments(scope, {}, { rootDir: homeDir }),
  });
  assert.match(chipsAfterMsg2, new RegExp(ask2.id));
  assert.doesNotMatch(chipsAfterMsg2, new RegExp(ask1.id));

  // Part B: leave msg 2's ask UNCLASSIFIED; owner sends msg 3 -> msg 2's older unclassified ask drops out of chips
  // while remaining in the ledger, and classified kinds (bug/work/etc.) still list as today.
  const { commitment: bugItem } = await ledger.add({
    kind: "bug",
    title: "Keep showing classified bugs",
    sourceMsgId: "stu16-bug-0",
    sourceIndex: 0,
  });

  assert.equal((await sendInput("rn-lead-mod", { text: "What about the sidebar spacing?", clientMsgId: "stu16-msg-3" })).status, 200);
  const [ask3] = listCommitments(scope, { sourceMsgId: "c:stu16-msg-3" }, { rootDir: homeDir });
  assert.equal(ask3.kind, "ask");

  const chipsAfterMsg3 = buildContextChips({
    laneId: "mod",
    commitments: listCommitments(scope, {}, { rootDir: homeDir }),
  });
  assert.match(chipsAfterMsg3, new RegExp(ask3.id), "newest owner message ask should be listed");
  assert.match(chipsAfterMsg3, new RegExp(bugItem.id), "classified commitments still list as today");
  assert.doesNotMatch(chipsAfterMsg3, new RegExp(ask2.id), "older unclassified ask must drop out of chips");
  assert.doesNotMatch(chipsAfterMsg3, new RegExp(ask1.id), "answered ask must stay excluded");

  // Older unclassified ask stays in the ledger for audit
  assert.equal(ledger.get(ask2.id)?.state, "noted");
  assert.equal(ledger.get(ask2.id)?.kind, "ask");

  // Answering msg 3's ask does NOT resurrect msg 2's older unclassified ask in chips
  await runCli(["answered", ask3.id, "--team", "vibesquad", "--lane", "mod"]);
  const chipsAfterMsg3Answered = buildContextChips({
    laneId: "mod",
    commitments: listCommitments(scope, {}, { rootDir: homeDir }),
  });
  assert.match(chipsAfterMsg3Answered, new RegExp(bugItem.id));
  assert.doesNotMatch(chipsAfterMsg3Answered, new RegExp(ask3.id));
  assert.doesNotMatch(chipsAfterMsg3Answered, new RegExp(ask2.id));
  assert.doesNotMatch(chipsAfterMsg3Answered, new RegExp(ask1.id));
});

test("M1 (rn-b476abc6195f): coordinator-added bug after owner ask A keeps A in chips; next owner message B drops A and lists B", async (t) => {
  const { homeDir, sendInput, runCli } = await startK6Server(t);
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: homeDir });

  // Owner sends ask A (auto-intake sets origin: "owner-intake")
  assert.equal((await sendInput("rn-lead-mod", { text: "Check preview port health?", clientMsgId: "m1-ask-a" })).status, 200);
  const [askA] = listCommitments(scope, { sourceMsgId: "c:m1-ask-a" }, { rootDir: homeDir });
  assert.equal(askA.origin, "owner-intake");

  // Coordinator adds a bug with a strictly later createdAt (no owner-intake origin)
  const addBug = await runCli([
    "add", "--kind", "bug", "--title", "Coordinator-added bug", "--source-msg-id", "coord-bug-1",
    "--team", "vibesquad", "--lane", "mod",
  ]);
  assert.equal(addBug.data.ok, true);
  const bug = addBug.data.commitment;
  assert.equal(bug.origin, undefined);

  // Ask A must STILL be listed in context chips alongside the coordinator bug
  const chipsAfterCoordAdd = buildContextChips({
    laneId: "mod",
    commitments: listCommitments(scope, {}, { rootDir: homeDir }),
  });
  assert.match(chipsAfterCoordAdd, new RegExp(askA.id), "live unclassified ask A must not vanish after coordinator add");
  assert.match(chipsAfterCoordAdd, new RegExp(bug.id), "coordinator bug must be listed");

  // Wait 2ms to guarantee strictly later timestamp for next owner message B
  await new Promise((r) => setTimeout(r, 2));
  assert.equal((await sendInput("rn-lead-mod", { text: "What about the deploy log?", clientMsgId: "m1-ask-b" })).status, 200);
  const [askB] = listCommitments(scope, { sourceMsgId: "c:m1-ask-b" }, { rootDir: homeDir });
  assert.equal(askB.origin, "owner-intake");

  // Now ask A drops out of chips and ask B is listed
  const chipsAfterMsgB = buildContextChips({
    laneId: "mod",
    commitments: listCommitments(scope, {}, { rootDir: homeDir }),
  });
  assert.doesNotMatch(chipsAfterMsgB, new RegExp(askA.id), "older ask A must drop when owner sends message B");
  assert.match(chipsAfterMsgB, new RegExp(askB.id), "new owner ask B must be listed");
  assert.match(chipsAfterMsgB, new RegExp(bug.id), "coordinator bug must remain listed");

  // Ledger rejects invalid origin values, and legacy kind=ask rows without origin are treated as owner intakes on read (L2)
  await assert.rejects(
    () => ledger.add({ kind: "ask", title: "Invalid origin", sourceMsgId: "bad-orig", sourceIndex: 0, origin: "manual" }),
    /Invalid commitment origin/,
  );
  const legacyAsk = {
    id: "cmt_legacy_000001",
    kind: "ask",
    title: "Legacy ask without origin",
    state: "noted",
    revision: 1,
    sourceMsgId: "legacy-1",
    sourceIndex: 0,
    buildRevision: 0,
    createdAt: "2026-12-24T12:00:00.000Z",
    updatedAt: "2026-12-24T12:00:00.000Z",
  };
  const legacyChips = buildContextChips({
    laneId: "mod",
    commitments: [
      legacyAsk,
      {
        id: "cmt_legacy_000002",
        kind: "bug",
        title: "Coordinator bug without origin",
        state: "noted",
        revision: 1,
        sourceMsgId: "coord-bug-legacy",
        sourceIndex: 0,
        buildRevision: 0,
        createdAt: "2026-12-24T12:05:00.000Z",
        updatedAt: "2026-12-24T12:05:00.000Z",
      },
    ],
  });
  assert.match(legacyChips, /cmt_legacy_000001/, "legacy kind=ask with no origin must show in chips");
  assert.match(legacyChips, /cmt_legacy_000002/, "coordinator bug must also show in chips");

  const legacySupersededChips = buildContextChips({
    laneId: "mod",
    commitments: [
      legacyAsk,
      {
        id: "cmt_modern_000003",
        kind: "ask",
        title: "Newer stamped owner ask",
        state: "noted",
        revision: 1,
        sourceMsgId: "c:modern-1",
        sourceIndex: 0,
        buildRevision: 0,
        origin: "owner-intake",
        createdAt: "2026-12-24T12:10:00.000Z",
        updatedAt: "2026-12-24T12:10:00.000Z",
      },
    ],
  });
  assert.doesNotMatch(legacySupersededChips, /cmt_legacy_000001/, "older legacy ask must drop when a newer owner ask arrives");
  assert.match(legacySupersededChips, /cmt_modern_000003/, "newer stamped owner ask must show in chips");
});

test("L2 (rn-b476abc6195f): namespaced sourceMsgId, true-retry vs reused clientMsgId with distinct text, and K3 reconcile dedupe for namespaced + legacy", async (t) => {
  const { homeDir, sendInput } = await startK6Server(t, { stampCommit: "aaaaaaa1111111" });
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: homeDir });

  // 1. Message with clientMsgId gets c:<clientMsgId>
  assert.equal((await sendInput("rn-lead-mod", { text: "First distinct ask", clientMsgId: "reuse-id" })).status, 200);
  // 2. True retry: same clientMsgId AND same text -> returns existing, no duplicate
  assert.equal((await sendInput("rn-lead-mod", { text: "First distinct ask", clientMsgId: "reuse-id" })).status, 200);
  assert.equal(listCommitments(scope, {}, { rootDir: homeDir }).length, 1);
  const first = listCommitments(scope, {}, { rootDir: homeDir })[0];
  assert.equal(first.sourceMsgId, "c:reuse-id");

  // 3. Reused clientMsgId with DIFFERENT text -> must NOT drop; creates new ask keyed on c:#<hash32>
  assert.equal((await sendInput("rn-lead-mod", { text: "Second distinct ask with same clientMsgId", clientMsgId: "reuse-id" })).status, 200);
  const afterReuse = listCommitments(scope, {}, { rootDir: homeDir });
  assert.equal(afterReuse.length, 2, "distinct message reusing clientMsgId must create a new ask");
  const second = afterReuse.find((c) => c.id !== first.id);
  assert.match(second.sourceMsgId, /^c:#[0-9a-f]{32}$/);
  assert.equal(second.title, "Second distinct ask with same clientMsgId");
  assert.equal(second.origin, "owner-intake");

  // 4. Message without clientMsgId gets r:<gen>:<seq>
  assert.equal((await sendInput("rn-lead-mod", { text: "No client id ask" })).status, 200);
  const afterNoClient = listCommitments(scope, {}, { rootDir: homeDir });
  assert.equal(afterNoClient.length, 3);
  const third = afterNoClient.find((c) => c.id !== first.id && c.id !== second.id);
  assert.match(third.sourceMsgId, /^r:[a-f0-9-]+:\d+$/);

  // 5. Legacy unprefixed records in the ledger
  await ledger.add({
    kind: "ask",
    title: "Legacy client record",
    sourceMsgId: "legacy-client-1",
    sourceIndex: 0,
  });
  await ledger.add({
    kind: "ask",
    title: "Legacy reply record",
    sourceMsgId: "11111111-1111-1111-1111-111111111111:7",
    sourceIndex: 0,
  });

  // 6. K3 reconcile dedupes namespaced forms (c: and r:) and namespaced replays of legacy unprefixed rows,
  // while bare X lookups match ONLY legacy unprefixed X (not c:X or r:X).
  const bareThird = third.sourceMsgId.slice(2);
  const rec = await reconcileCommitments(scope, {
    rootDir: homeDir,
    currentStampCommit: "aaaaaaa1111111",
    replayedItems: [
      // Exact namespaced replays
      { kind: "ask", title: "Replay c:", sourceMsgId: "c:reuse-id", sourceIndex: 0 },
      { kind: "ask", title: "Replay c:#hash", sourceMsgId: second.sourceMsgId, sourceIndex: 0 },
      { kind: "ask", title: "Replay r:", sourceMsgId: third.sourceMsgId, sourceIndex: 0 },
      // Namespaced replays matching legacy unprefixed ledger rows
      { kind: "ask", title: "c: replay for legacy", sourceMsgId: "c:legacy-client-1", sourceIndex: 0 },
      { kind: "ask", title: "r: replay for legacy", sourceMsgId: "r:11111111-1111-1111-1111-111111111111:7", sourceIndex: 0 },
      // Exact bare replay matching legacy unprefixed row
      { kind: "ask", title: "Bare replay for legacy", sourceMsgId: "legacy-client-1", sourceIndex: 0 },
      // Cross-namespace id (r:reuse-id vs stored c:reuse-id) must NOT falsely collide
      { kind: "ask", title: "Distinct r: namespace", sourceMsgId: "r:reuse-id", sourceIndex: 0 },
      // Bare X must NOT match namespaced c:X or r:X (L1)
      { kind: "ask", title: "Bare replay does not match c:", sourceMsgId: "reuse-id", sourceIndex: 0 },
      { kind: "ask", title: "Bare replay does not match r:", sourceMsgId: bareThird, sourceIndex: 0 },
    ],
  });
  assert.deepEqual(
    rec.added.map((c) => c.sourceMsgId).sort(),
    ["r:reuse-id", "reuse-id", bareThird].sort(),
  );
  for (const id of [
    "c:reuse-id",
    second.sourceMsgId,
    third.sourceMsgId,
    "c:legacy-client-1",
    "r:11111111-1111-1111-1111-111111111111:7",
    "legacy-client-1",
  ]) {
    assert.ok(rec.dedupedSourceMsgIds.includes(id), `expected ${id} to be deduped`);
  }
});

test("M1/L1/L3 (rn-acac40c14870): stable collision key on retry, legacy variant match on add, and 409 on fallback hash conflict", async (t) => {
  const { homeDir, sendInput } = await startK6Server(t);
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: homeDir });

  // M1: A, B (same clientMsgId X), retry B, retry A -> exactly 2 asks
  assert.equal((await sendInput("rn-lead-mod", { text: "Ask A text", clientMsgId: "dup-x" })).status, 200);
  assert.equal((await sendInput("rn-lead-mod", { text: "Ask B text", clientMsgId: "dup-x" })).status, 200);
  assert.equal((await sendInput("rn-lead-mod", { text: "Ask B text", clientMsgId: "dup-x" })).status, 200);
  assert.equal((await sendInput("rn-lead-mod", { text: "Ask A text", clientMsgId: "dup-x" })).status, 200);

  const afterRetries = listCommitments(scope, {}, { rootDir: homeDir });
  assert.equal(afterRetries.length, 2, "A, B(same X), retry B, retry A must produce exactly 2 asks");
  const askA = afterRetries.find((c) => c.sourceMsgId === "c:dup-x");
  const askB = afterRetries.find((c) => c.sourceMsgId !== "c:dup-x");
  assert.ok(askA, "Ask A stored under c:dup-x");
  assert.equal(askA.title, "Ask A text");
  assert.ok(askB, "Ask B stored under collision id");
  assert.match(askB.sourceMsgId, /^c:#[0-9a-f]{32}$/);
  assert.equal(askB.title, "Ask B text");

  // L3: pilot intake rejects clientMsgId > 64 chars or containing '#' (falls back to r:<gen>:<seq>)
  const longId = "x".repeat(198);
  assert.equal((await sendInput("rn-lead-mod", { text: "Long A", clientMsgId: longId })).status, 200);
  assert.equal((await sendInput("rn-lead-mod", { text: "Hash id ask", clientMsgId: "bad#id" })).status, 200);
  const rejectedRows = listCommitments(scope, {}, { rootDir: homeDir }).filter((c) => c.title === "Long A" || c.title === "Hash id ask");
  assert.equal(rejectedRows.length, 2);
  for (const row of rejectedRows) {
    assert.match(row.sourceMsgId, /^r:[a-f0-9-]+:\d+$/, `invalid clientMsgId must fall back to r:, got ${row.sourceMsgId}`);
  }

  // L1: retry after upgrade with c:<legacyId> matches legacy unprefixed row
  const legacyAdded = await ledger.add({
    kind: "ask",
    title: "Legacy pre-upgrade ask",
    sourceMsgId: "legacy-upgrade-1",
    sourceIndex: 0,
  });
  assert.equal(legacyAdded.created, true);

  const retryAfterUpgrade = await ledger.add({
    kind: "ask",
    title: "Legacy pre-upgrade ask",
    sourceMsgId: "c:legacy-upgrade-1",
    fallbackSourceMsgId: clientCollisionSourceId("c:legacy-upgrade-1", "Legacy pre-upgrade ask"),
    sourceText: "Legacy pre-upgrade ask",
    sourceIndex: 0,
    origin: "owner-intake",
  });
  assert.equal(retryAfterUpgrade.created, false, "c:<id> retry must match legacy unprefixed row");
  assert.equal(retryAfterUpgrade.commitment.id, legacyAdded.commitment.id);

  // L3: existing fallback/collision id with mismatched sourceTextHash must throw 409, never return wrong row
  const baseRow = await ledger.add({
    kind: "ask",
    title: "Base text",
    sourceMsgId: "c:l3-base",
    sourceText: "Base text",
    sourceIndex: 0,
  });
  const l3FallbackId = clientCollisionSourceId("c:l3-base", "Collision text 1");
  const collisionRow = await ledger.add({
    kind: "ask",
    title: "Collision text 1",
    sourceMsgId: "c:l3-base",
    fallbackSourceMsgId: l3FallbackId,
    sourceText: "Collision text 1",
    sourceIndex: 0,
  });
  assert.equal(collisionRow.created, true);
  assert.notEqual(collisionRow.commitment.id, baseRow.commitment.id);

  // Same text against same fallback returns existing collision row
  const collisionRetry = await ledger.add({
    kind: "ask",
    title: "Collision text 1",
    sourceMsgId: "c:l3-base",
    fallbackSourceMsgId: l3FallbackId,
    sourceText: "Collision text 1",
    sourceIndex: 0,
  });
  assert.equal(collisionRetry.created, false);
  assert.equal(collisionRetry.commitment.id, collisionRow.commitment.id);

  // Different text colliding on the same fallback id MUST fail with 409
  await assert.rejects(
    () => ledger.add({
      kind: "ask",
      title: "Collision text 2",
      sourceMsgId: "c:l3-base",
      fallbackSourceMsgId: l3FallbackId,
      sourceText: "Collision text 2",
      sourceIndex: 0,
    }),
    (err) => err?.statusCode === 409 && /Conflicting text for existing fallbackSourceMsgId/.test(err.message),
  );
});

test("L3 (rn-b476abc6195f): split failing on an invalid child leaves parent unchanged and writes nothing", async (t) => {
  const { homeDir } = await startK6Server(t);
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: homeDir });

  const { commitment: parent } = await ledger.add({
    kind: "ask",
    title: "Parent ask before failed split",
    sourceMsgId: "c:split-fail-1",
    sourceIndex: 0,
    origin: "owner-intake",
  });

  const ledgerFile = commitmentLedgerPath(scope, { rootDir: homeDir });
  const bytesBefore = readFileSync(ledgerFile, "utf8");

  // 1. Pre-lock validation failure on second child (invalid kind)
  await assert.rejects(
    () => ledger.split(parent.id, [
      { kind: "bug", title: "Valid child 1" },
      { kind: "not-a-kind", title: "Invalid child 2" },
    ]),
    /Invalid commitment kind/,
  );
  assert.equal(readFileSync(ledgerFile, "utf8"), bytesBefore, "ledger bytes must be unchanged after invalid-kind split");
  assert.deepEqual(ledger.get(parent.id), parent);
  assert.equal(ledger.list().length, 1);

  // 2. Mid-mutation failure on second child (invalid sha after child 1 was pushed in memory)
  await assert.rejects(
    () => ledger.split(parent.id, [
      { kind: "bug", title: "Valid child 1" },
      { kind: "work", title: "Bad meta child 2", sha: "not-a-valid-sha!" },
    ]),
    /Invalid git sha/,
  );
  assert.equal(readFileSync(ledgerFile, "utf8"), bytesBefore, "ledger bytes must be unchanged after mid-mutation split failure");
  assert.deepEqual(ledger.get(parent.id), parent);
  assert.equal(ledger.list().length, 1);
});

test("L1 (rn-b476abc6195f): oneChat.css defines ask kind pill and answered state pill for dark and light themes", () => {
  const css = readFileSync(new URL("../src/oneChat.css", import.meta.url), "utf8");
  assert.match(css, /html\[data-vibe="boring"\]\s+\.one-chat-kind-ask\s*\{/);
  assert.match(css, /html\[data-vibe="boring"\]\[data-theme="light"\]\s+\.one-chat-kind-ask\s*\{/);
  assert.match(css, /html\[data-vibe="boring"\]\s+\.one-chat-state-answered\s*\{/);
  assert.match(css, /html\[data-vibe="boring"\]\[data-theme="light"\]\s+\.one-chat-state-answered\s*\{/);
});

test("idea-3641 M2: API/CLI add refuses kind=ask; legacy origin-less ask listed; live owner ask never hidden", async (t) => {
  const { postCommitments, agentHeaders, runCli } = await startK6Server(t);

  // Coordinator HTTP add --kind ask refused with 400
  const coordRes = await postCommitments(
    { action: "add", team: "vibesquad", lane: "mod", kind: "ask", title: "Spoofed ask", sourceMsgId: "spoof-1", sourceIndex: 0 },
    agentHeaders("rn-lead-mod"),
  );
  assert.equal(coordRes.status, 400);
  const coordJson = await coordRes.json();
  assert.equal(coordJson.ok, false);
  assert.equal(coordJson.code, "COMMITMENT_INVALID");
  assert.match(coordJson.error, /ask/i);

  // Owner HTTP add --kind ask also refused with 400
  const ownerRes = await postCommitments({
    action: "add", team: "vibesquad", lane: "mod", kind: "ask", title: "Owner manual ask", sourceMsgId: "spoof-2", sourceIndex: 0,
  });
  assert.equal(ownerRes.status, 400);

  // CLI add --kind ask refused
  await assert.rejects(
    () => runCli(["add", "Spoofed CLI ask", "--kind", "ask", "--source-msg-id", "spoof-cli", "--team", "vibesquad", "--lane", "mod"]),
    /cannot use --kind ask/i,
  );

  // CLI help no longer lists `ask` in `vs commitment add --kind`
  const vsSrc = readFileSync(new URL("../cli/vs.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(vsSrc, /vs commitment add "<title>" --kind <ask\|/);

  // Legacy origin-less ask (no stamped rows in ledger) is still listed
  const legacyOnly = buildContextChips({
    laneId: "mod",
    commitments: [
      {
        id: "cmt_legacy_000001",
        kind: "ask",
        title: "Legacy pre-stamp ask",
        state: "noted",
        revision: 1,
        sourceMsgId: "legacy-only-1",
        sourceIndex: 0,
        buildRevision: 0,
        createdAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:00:00.000Z",
      },
    ],
  });
  assert.match(legacyOnly, /cmt_legacy_000001/);

  // Live owner ask is NEVER hidden by a later origin-less kind=ask row
  const liveNotHidden = buildContextChips({
    laneId: "mod",
    commitments: [
      {
        id: "cmt_legacy_000001",
        kind: "ask",
        title: "Old legacy ask",
        state: "noted",
        revision: 1,
        sourceMsgId: "legacy-old",
        sourceIndex: 0,
        buildRevision: 0,
        createdAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:00:00.000Z",
      },
      {
        id: "cmt_live_000002",
        kind: "ask",
        title: "Live stamped owner ask",
        state: "noted",
        revision: 1,
        sourceMsgId: "c:live-1",
        sourceIndex: 0,
        buildRevision: 0,
        origin: "owner-intake",
        createdAt: "2026-12-24T12:00:00.000Z",
        updatedAt: "2026-12-24T12:00:00.000Z",
      },
      {
        id: "cmt_spoof_000003",
        kind: "ask",
        title: "Post-stamping origin-less ask",
        state: "noted",
        revision: 1,
        sourceMsgId: "manual-ask",
        sourceIndex: 0,
        buildRevision: 0,
        createdAt: "2026-12-24T12:05:00.000Z",
        updatedAt: "2026-12-24T12:05:00.000Z",
      },
    ],
  });
  assert.match(liveNotHidden, /cmt_live_000002/, "live owner ask must remain visible");
  assert.doesNotMatch(liveNotHidden, /cmt_spoof_000003/, "post-stamping origin-less ask must not take over chips");
  assert.doesNotMatch(liveNotHidden, /cmt_legacy_000001/, "older legacy ask must remain hidden");
});

test("idea-3641 M1/L1/L2/L3: long prefix-sharing collision ids -> 2 asks, bare X lookup strictness, and collision receipt replay", async (t) => {
  const { homeDir, sendInput } = await startK6Server(t, { stampCommit: "aaaaaaa1111111" });
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: homeDir });

  // M1: two 198-char ids sharing 185+ chars produce distinct collision keys and 2 asks
  const prefix = "a".repeat(185);
  const longId1 = `c:${prefix}${"1".repeat(11)}`;
  const longId2 = `c:${prefix}${"2".repeat(11)}`;
  assert.equal(longId1.length, 198);
  assert.equal(longId2.length, 198);
  const coll1 = clientCollisionSourceId(longId1, "Same collision payload");
  const coll2 = clientCollisionSourceId(longId2, "Same collision payload");
  assert.notEqual(coll1, coll2, "distinct long ids sharing 185-char prefix must not collapse");
  assert.ok(coll1.length <= 200 && coll2.length <= 200);
  assert.match(coll1, /^c:#[0-9a-f]{24,}$/);
  assert.match(coll2, /^c:#[0-9a-f]{24,}$/);

  // Seed initial rows at longId1 and longId2 so both collide onto their fallback keys
  await ledger.add({ kind: "ask", title: "Base 1", sourceMsgId: longId1, sourceText: "Base 1", sourceIndex: 0, origin: "owner-intake" });
  await ledger.add({ kind: "ask", title: "Base 2", sourceMsgId: longId2, sourceText: "Base 2", sourceIndex: 0, origin: "owner-intake" });
  const c1 = await ledger.add({
    kind: "ask", title: "Same collision payload", sourceMsgId: longId1, fallbackSourceMsgId: coll1,
    sourceText: "Same collision payload", sourceIndex: 0, origin: "owner-intake",
  });
  const c2 = await ledger.add({
    kind: "ask", title: "Same collision payload", sourceMsgId: longId2, fallbackSourceMsgId: coll2,
    sourceText: "Same collision payload", sourceIndex: 0, origin: "owner-intake",
  });
  assert.equal(c1.created, true);
  assert.equal(c2.created, true);
  assert.notEqual(c1.commitment.id, c2.commitment.id);
  const collisionAsks = listCommitments(scope, {}, { rootDir: homeDir }).filter((c) => c.title === "Same collision payload");
  assert.equal(collisionAsks.length, 2, "two 198-char ids sharing 185 chars must produce 2 asks");

  // L1: bare X lookup in addCommitment matches ONLY legacy unprefixed X, not c:X or r:X
  await ledger.add({ kind: "work", title: "Client X", sourceMsgId: "c:bare-test", sourceText: "Client X", sourceIndex: 0 });
  await ledger.add({ kind: "work", title: "Reply X", sourceMsgId: "r:bare-test", sourceText: "Reply X", sourceIndex: 0 });
  const bareAdd = await ledger.add({ kind: "work", title: "Bare X", sourceMsgId: "bare-test", sourceText: "Bare X", sourceIndex: 0 });
  assert.equal(bareAdd.created, true, "bare X must not collide with c:X or r:X");
  assert.equal(bareAdd.commitment.sourceMsgId, "bare-test");

  // L2: A gone, B under collision id, replay receipt -> no duplicate
  const l2Scope = { teamId: "vibesquad", laneId: "mod" };
  assert.equal((await sendInput("rn-lead-mod", { text: "L2 Ask A", clientMsgId: "l2-dup" })).status, 200);
  assert.equal((await sendInput("rn-lead-mod", { text: "L2 Ask B", clientMsgId: "l2-dup" })).status, 200);

  const receiptAfterB = readReplyReceipt({ ...l2Scope, baseHome: homeDir });
  const askB = listCommitments(l2Scope, {}, { rootDir: homeDir }).find((c) => c.title === "L2 Ask B");
  assert.ok(askB, "Ask B must exist");
  assert.match(askB.sourceMsgId, /^c:#[0-9a-f]{32}$/);
  assert.equal(receiptAfterB?.reply?.sourceMsgId, askB.sourceMsgId, "receipt must carry the collision sourceMsgId used for B");

  // Remove A from the ledger so only B (under collision id) remains
  const ledgerFile = commitmentLedgerPath(l2Scope, { rootDir: homeDir });
  const doc = JSON.parse(readFileSync(ledgerFile, "utf8"));
  doc.commitments = doc.commitments.filter((c) => c.title !== "L2 Ask A");
  writeFileSync(ledgerFile, JSON.stringify(doc, null, 2) + "\n", "utf8");

  // Replay using receipt's sourceMsgId AND using raw c:l2-dup (e.g. if crash occurred before receipt stamp)
  const rec = await reconcileCommitments(l2Scope, {
    rootDir: homeDir,
    currentStampCommit: "aaaaaaa1111111",
    replayedItems: [
      { kind: "ask", title: "L2 Ask B", sourceMsgId: receiptAfterB.reply.sourceMsgId, sourceIndex: 0 },
      { kind: "ask", title: "L2 Ask B", sourceMsgId: "c:l2-dup", sourceIndex: 0 },
    ],
  });
  assert.equal(rec.added.length, 0, "replaying B must never add a duplicate when A is gone");
  assert.equal(rec.unrecordedSourceMsgIds.length, 0, "receipt for B must be recognized as recorded");
  const bCount = listCommitments(l2Scope, {}, { rootDir: homeDir }).filter((c) => c.title === "L2 Ask B").length;
  assert.equal(bCount, 1);
});

test("idea-3644: split refuses kind=ask in ledger, API, and CLI; parent stays unchanged and listed in chips", async (t) => {
  const { homeDir, sendInput, postCommitments, agentHeaders, runCli } = await startK6Server(t);
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const ledger = openCommitmentLedger(scope, { rootDir: homeDir });

  // Owner sends an ask via intake
  assert.equal((await sendInput("rn-lead-mod", { text: "Split refusal owner ask", clientMsgId: "split-ask-1" })).status, 200);
  const initial = listCommitments(scope, {}, { rootDir: homeDir });
  assert.equal(initial.length, 1);
  const parent = initial[0];
  assert.equal(parent.kind, "ask");

  const ledgerFile = commitmentLedgerPath(scope, { rootDir: homeDir });
  const bytesBefore = readFileSync(ledgerFile, "utf8");

  // 1. Ledger splitCommitment refuses single or mixed kind=ask children with COMMITMENT_INVALID
  await assert.rejects(
    () => ledger.split(parent.id, [{ kind: "ask", title: "Child ask" }]),
    (err) => err?.code === "COMMITMENT_INVALID" && err?.statusCode === 400 && /ask/i.test(err.message),
  );
  await assert.rejects(
    () => ledger.split(parent.id, [
      { kind: "bug", title: "Valid bug child" },
      { kind: "ask", title: "Disallowed ask child" },
    ]),
    (err) => err?.code === "COMMITMENT_INVALID" && err?.statusCode === 400 && /ask/i.test(err.message),
  );

  // 2. API split action refuses kind=ask for coordinator and owner with 400 COMMITMENT_INVALID
  const coordRes = await postCommitments(
    {
      action: "split",
      team: "vibesquad",
      lane: "mod",
      id: parent.id,
      children: [{ kind: "ask", title: "API child ask" }],
    },
    agentHeaders("rn-lead-mod"),
  );
  assert.equal(coordRes.status, 400);
  const coordJson = await coordRes.json();
  assert.equal(coordJson.ok, false);
  assert.equal(coordJson.code, "COMMITMENT_INVALID");
  assert.match(coordJson.error, /ask/i);

  const ownerRes = await postCommitments({
    action: "split",
    team: "vibesquad",
    lane: "mod",
    id: parent.id,
    children: [
      { kind: "work", title: "Valid work child" },
      { kind: "ask", title: "Owner API child ask" },
    ],
  });
  assert.equal(ownerRes.status, 400);
  const ownerJson = await ownerRes.json();
  assert.equal(ownerJson.ok, false);
  assert.equal(ownerJson.code, "COMMITMENT_INVALID");
  assert.match(ownerJson.error, /ask/i);

  // 3. CLI `vs commitment split ... --kind ask` refuses with a clear reason
  await assert.rejects(
    () => runCli(["split", parent.id, "CLI child ask", "--kind", "ask", "--team", "vibesquad", "--lane", "mod"]),
    /cannot use --kind ask/i,
  );
  await assert.rejects(
    () => runCli([
      "split", parent.id,
      "Valid bug", "--kind", "bug",
      "Bad ask", "--kind", "ask",
      "--team", "vibesquad", "--lane", "mod",
    ]),
    /cannot use --kind ask/i,
  );

  // 4. CLI help for `vs commitment split` lists non-ask kinds only
  const vsSrc = readFileSync(new URL("../cli/vs.mjs", import.meta.url), "utf8");
  assert.match(vsSrc, /vs commitment split <id> "<title>" --kind <feedback\|bug\|idea\|work>/);
  assert.doesNotMatch(vsSrc, /vs commitment split [^\n]*\bask\b/);

  // 5. Nothing written, parent unchanged, and parent still listed in chips
  assert.equal(readFileSync(ledgerFile, "utf8"), bytesBefore, "ledger bytes must be unchanged after refused ask split");
  assert.deepEqual(ledger.get(parent.id), parent);
  const after = listCommitments(scope, {}, { rootDir: homeDir });
  assert.equal(after.length, 1);

  const chips = buildContextChips({ laneId: "mod", commitments: after });
  assert.match(chips, new RegExp(parent.id), "parent ask must remain listed in context chips");
});
