import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner, OWNER_STOPPED_LABEL, OWNER_ACTION_SEQ_LABEL } from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { saveFold, loadFold } from "../runner/fold-index.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "vs-order-durable-"));
const TOKEN = "order-durable-test-token";

const teamsDir = tmp();
const teamsFile = path.join(teamsDir, "teams.json");
writeFileSync(
  teamsFile,
  JSON.stringify({
    teams: [
      {
        id: "vibesquad",
        name: "VibeSquad",
        lanes: [
          { id: "vibesquad", name: "VibeSquad", hub: true },
          { id: "art", name: "Art" },
          { id: "bug", name: "Bug" },
        ],
      },
    ],
  }),
);
process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
test.after(() => rmSync(teamsDir, { recursive: true, force: true }));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function controllableAdapter({ autoFinishInitial = true, lazyResume = false } = {}) {
  const sends = [];
  const cancels = [];
  const activeTurns = new Map();
  const turnStartedWaiters = new Map();

  const notifyTurnStarted = (id) => {
    const list = turnStartedWaiters.get(id);
    if (!list?.length) return;
    turnStartedWaiters.delete(id);
    for (const fn of list) fn();
  };

  const waitForTurnStart = (id) => {
    if (activeTurns.has(id)) return Promise.resolve();
    return new Promise((resolve) => {
      const list = turnStartedWaiters.get(id) ?? [];
      list.push(resolve);
      turnStartedWaiters.set(id, list);
    });
  };

  const adapter = {
    canPark: true,
    ...(lazyResume ? { lazyResume: true } : {}),
    start({ id, emit, resume }) {
      emit("session", { sessionId: resume ?? `sess-${id}` });
      return {
        send(text, opts) {
          sends.push({ id, text });
          opts?.ownerReceipt?.settle(true);
          emit("status", { status: "running" });
          if (autoFinishInitial && text === "init") {
            emit("output", { text: "init-ok" });
            emit("turn_done", {});
            emit("status", { status: "idle" });
            return;
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            if (activeTurns.get(id)?.finish === finish) activeTurns.delete(id);
            emit("output", { text: `done:${text}` });
            emit("turn_done", {});
            emit("status", { status: "idle" });
          };
          const cancel = () => {
            if (done) return;
            done = true;
            if (activeTurns.get(id)?.cancel === cancel) activeTurns.delete(id);
            emit("turn_done", { cancelled: true });
            emit("status", { status: "idle" });
          };
          activeTurns.set(id, { text, finish, cancel });
          notifyTurnStarted(id);
        },
        cancel() {
          cancels.push({ id });
          activeTurns.get(id)?.cancel();
        },
        kill() {
          activeTurns.get(id)?.cancel();
        },
      };
    },
  };
  return { adapter, sends, cancels, activeTurns, waitForTurnStart };
}

async function startRunnerServer({ dir, home, ctl, turnCaps }) {
  const runner = new Runner({
    dir,
    adapters: { claude: ctl.adapter },
    ...(turnCaps ? { turnCaps } : {}),
  });
  const server = createServer(runner, { token: TOKEN });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  writeDiscovery(home, { port, token: TOKEN });
  const close = async () => {
    runner.shutdown();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  };
  return { runner, server, port, close };
}

function makeClosedUnstopped(runner, id) {
  const entry = runner.live.get(id);
  if (entry) {
    entry.parked = true;
    clearTimeout(entry.parkTimer);
    runner.live.delete(id);
  }
  runner.store.append(id, "status", { status: "lost" });
}

test("H1 (rn-f439358d9cea): two owner resumes on closed unstopped lead survive runner-only reboot and next Stop on same backend stamps Stop and cancels running turn", async (t) => {
  const dir = tmp();
  const home = tmp();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  // Boot runner #1 with lazyResume adapter (like Claude) so parked lead stays closed across resumes.
  const ctl1 = controllableAdapter({ lazyResume: true });
  const r1 = await startRunnerServer({ dir, home, ctl: ctl1 });
  let closedR1 = false;
  t.after(() => { if (!closedR1) r1.close(); });

  const rc = new RunnerClient({ home, env: {} });
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "", hooks: false });

  const lead = await backend.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  // Make lead closed (lost with saved session) AND unstopped (no vs.owner-stopped label).
  makeClosedUnstopped(r1.runner, lead.id);
  const closedSnap = (await backend.fetchAgent(lead.id)).agent;
  assert.equal(closedSnap.status, "closed", "lost lead should appear closed");
  assert.equal(closedSnap.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "lead must be unstopped");

  // Two owner resumes on the closed unstopped lead advance owner action order.
  await backend.refreshAgent(lead.id, { owner: true });
  makeClosedUnstopped(r1.runner, lead.id);
  assert.equal((await backend.fetchAgent(lead.id)).agent.status, "closed");
  await backend.refreshAgent(lead.id, { owner: true });

  const afterTwoResumes = (await backend.fetchAgent(lead.id)).agent;
  assert.equal(Number(afterTwoResumes.labels?.[OWNER_ACTION_SEQ_LABEL]), 2, "two resumes must durably persist owner action seq = 2");

  // Fold save/load round-trip preserves durable owner order fields.
  const folded = r1.runner._fold(lead.id);
  const reloaded = loadFold(JSON.parse(JSON.stringify(saveFold(folded))));
  assert.equal(reloaded.ownerOrderSeq, 2);
  assert.equal(reloaded.ownerResumeSeq, 2);
  assert.equal(reloaded.ownerStopSeq, 0);

  // Runner-only reboot: shut down runner #1 and start runner #2 on the SAME dir/home;
  // keep the SAME backend instance alive (with its cached _latestOwnerResumeSeq = 2).
  await r1.close();
  closedR1 = true;

  const ctl2 = controllableAdapter({ lazyResume: true });
  const r2 = await startRunnerServer({ dir, home, ctl: ctl2 });
  t.after(() => r2.close());

  // Rediscover runner #2 on the same backend (as SSE reconnect / roster seed does after runner-only reboot).
  await backend.fetchAgent(lead.id);

  // Start an active turn on the lead after runner-only reboot (e.g. a normal non-owner message or agent wake).
  await backend.sendAgentPrompt(lead.id, "active-work-after-reboot", { owner: false });
  await ctl2.waitForTurnStart(lead.id);

  // Owner presses Stop on the SAME backend (which still holds cached resume seq = 2).
  await backend.cancelAgent(lead.id, { owner: true });

  // Running turn MUST have been cancelled, and vs.owner-stopped MUST be durably stamped with monotonic seq >= 3.
  assert.equal(ctl2.cancels.filter((c) => c.id === lead.id).length, 1, "Stop must cancel the running turn after runner-only reboot");
  const afterStop = (await backend.fetchAgent(lead.id)).agent;
  assert.ok(afterStop.labels?.[OWNER_STOPPED_LABEL], "vs.owner-stopped must be durably stamped");
  assert.ok(Number(afterStop.labels?.[OWNER_ACTION_SEQ_LABEL]) >= 3, "Stop seq must advance monotonically past 2");

  // Automated wake after Stop must be rejected (409 OWNER_STOPPED).
  assert.throws(
    () => r2.runner.send(lead.id, "auto-ping-after-stop", { serverPing: true }),
    (err) => err?.status === 409 && err?.code === "OWNER_STOPPED",
  );
});

test("H1 (rn-f439358d9cea): concurrent owner resumes & stop preserve durable monotonic ordering across runner-only reboot", async (t) => {
  const dir = tmp();
  const home = tmp();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const ctl1 = controllableAdapter({ lazyResume: true });
  const r1 = await startRunnerServer({ dir, home, ctl: ctl1 });
  let closedR1 = false;
  t.after(() => { if (!closedR1) r1.close(); });

  const rcA = new RunnerClient({ home, env: {} });
  const rcB = new RunnerClient({ home, env: {} });
  const backendA = new RunnerBackend({ client: rcA, buildPrefix: async () => "", hooks: false });
  const backendB = new RunnerBackend({ client: rcB, buildPrefix: async () => "", hooks: false });

  const lead = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });
  makeClosedUnstopped(r1.runner, lead.id);
  assert.equal((await backendA.fetchAgent(lead.id)).agent.status, "closed");

  // Pause backendA's POST /resume in flight while backendB concurrently executes Stop.
  const resumeInFlight = deferred();
  const releaseResume = deferred();
  const origReqA = rcA.request.bind(rcA);
  rcA.request = async (method, route, body, opts) => {
    if (method === "POST" && route.endsWith("/resume")) {
      resumeInFlight.resolve();
      await releaseResume.promise;
    }
    return origReqA(method, route, body, opts);
  };

  const resumeA = backendA.refreshAgent(lead.id, { owner: true });
  await resumeInFlight.promise;

  // Concurrent Stop from backendB gets a higher seq (2 > 1) and persists vs.owner-stopped.
  await backendB.cancelAgent(lead.id, { owner: true });

  // Release backendA's stale resume (seq=1) -> runner rejects with 409; must NOT clear Stop or advance latestResumeSeq.
  releaseResume.resolve();
  await resumeA;

  const snapBeforeReboot = (await backendB.fetchAgent(lead.id)).agent;
  assert.ok(snapBeforeReboot.labels?.[OWNER_STOPPED_LABEL], "Stop must remain stamped");
  assert.equal(Number(snapBeforeReboot.labels?.[OWNER_ACTION_SEQ_LABEL]), 2);

  // Runner-only reboot: verify durable state survives and next Stop allocates seq=3.
  await r1.close();
  closedR1 = true;

  const ctl2 = controllableAdapter({ lazyResume: true });
  const r2 = await startRunnerServer({ dir, home, ctl: ctl2 });
  t.after(() => r2.close());

  const order = r2.runner._getOwnerOrder(lead.id);
  assert.equal(order.seq, 2);
  assert.equal(order.latestStopSeq, 2);
  assert.equal(order.latestResumeSeq, 0);

  const next = r2.runner.beginOwnerAction(lead.id, "stop");
  assert.equal(next.seq, 3);
});

test("H1 (rn-f439358d9cea): regressed runner owner-action sequence fails closed (no false success) while still cancelling running turn", async (t) => {
  const dir = tmp();
  const home = tmp();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const ctl = controllableAdapter({ lazyResume: true });
  const r1 = await startRunnerServer({ dir, home, ctl });
  t.after(() => r1.close());

  const rc = new RunnerClient({ home, env: {} });
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "", hooks: false });

  const lead = await backend.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  // Advance backend's observed owner resume sequence to 2 via two resumes on closed unstopped lead.
  makeClosedUnstopped(r1.runner, lead.id);
  await backend.refreshAgent(lead.id, { owner: true });
  makeClosedUnstopped(r1.runner, lead.id);
  await backend.refreshAgent(lead.id, { owner: true });

  // Start a running turn.
  await backend.sendAgentPrompt(lead.id, "turn-to-cancel", { owner: false });
  await ctl.waitForTurnStart(lead.id);

  // Simulate a stale/regressed runner returning seq=1 (< observed seq=2) on beginOwnerAction.
  rc.beginOwnerAction = async () => ({ seq: 1, latestStopSeq: 1, latestResumeSeq: 0 });

  await assert.rejects(
    () => backend.cancelAgent(lead.id, { owner: true }),
    (err) => err?.code === "OWNER_STOP_PERSIST_FAILED" && err?.status === 503 && err?.cancelled === true,
    "regressed runner sequence must fail closed (no false success) and report that cancel ran",
  );
  assert.equal(ctl.cancels.filter((c) => c.id === lead.id).length, 1, "running turn must still be cancelled");
});

test("M2 (rn-f439358d9cea): unreadable fold fails closed for automated wakes at admission (serverPing & bg-wake)", async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ctl = controllableAdapter();
  const runner = new Runner({ dir, adapters: { claude: ctl.adapter } });
  t.after(() => runner.shutdown());

  const leadId = runner.create({
    provider: "claude",
    model: "claude-haiku-5-5",
    cwd: process.cwd(),
    meta: { title: "★ Art1 · lead", role: "lead", team: "vibesquad", lane: "art" },
    initialPrompt: "init",
  });

  const sendsBefore = ctl.sends.filter((s) => s.id === leadId).length;
  const origFold = runner._fold.bind(runner);
  runner._fold = (id) => {
    if (id === leadId) throw Object.assign(new Error("EIO: simulated fold read error"), { code: "EIO" });
    return origFold(id);
  };

  // Both serverPing and bg-wake must fail closed with 503 OWNER_STOP_STATE_UNREADABLE.
  assert.throws(
    () => runner.send(leadId, "server-ping-while-unreadable", { serverPing: true }),
    (err) => err?.status === 503 && err?.code === "OWNER_STOP_STATE_UNREADABLE",
  );
  assert.throws(
    () => runner.send(leadId, "bg-wake-while-unreadable", { origin: "bg-wake" }),
    (err) => err?.status === 503 && err?.code === "OWNER_STOP_STATE_UNREADABLE",
  );

  assert.equal(ctl.sends.filter((s) => s.id === leadId).length, sendsBefore, "no automated wake may deliver on unreadable fold");
  assert.equal(runner.queue.some((j) => j.id === leadId), false, "unreadable automated wake must not be queued");
});

test("M2 (rn-f439358d9cea): unreadable fold at dispatch fails closed for queued automated wake while preserving queued log work and unrelated jobs", async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ctl = controllableAdapter();
  const runner = new Runner({ dir, adapters: { claude: ctl.adapter }, turnCaps: { claude: 1 } });
  t.after(() => runner.shutdown());

  const holderId = runner.create({
    provider: "claude",
    model: "claude-haiku-5-5",
    cwd: process.cwd(),
    meta: { title: "★ Bug1 · lead", role: "lead", team: "vibesquad", lane: "bug" },
    initialPrompt: "init",
  });
  const leadId = runner.create({
    provider: "claude",
    model: "claude-haiku-5-5",
    cwd: process.cwd(),
    meta: { title: "★ Art1 · lead", role: "lead", team: "vibesquad", lane: "art" },
    initialPrompt: "init",
  });
  const otherId = runner.create({
    provider: "claude",
    model: "claude-haiku-5-5",
    cwd: process.cwd(),
    meta: { title: "other-worker", role: "worker", team: "vibesquad", lane: "bug" },
    initialPrompt: "init",
  });

  // Occupy the single turn slot with holderId.
  runner.send(holderId, "hold-slot", { owner: false });
  await ctl.waitForTurnStart(holderId);

  // Queue an automated wake for leadId (admitted cleanly before read error) and an unrelated job for otherId.
  const queuedWake = runner.send(leadId, "queued-server-ping", { serverPing: true });
  assert.equal(queuedWake.queued, true, "serverPing must queue behind full turn cap");
  const queuedOther = runner.send(otherId, "unrelated-work", { owner: false });
  assert.equal(queuedOther.queued, true);

  const leadSendsBefore = ctl.sends.filter((s) => s.id === leadId).length;

  // Inject fold read error on leadId ONLY right before freeing the slot.
  const origFold = runner._fold.bind(runner);
  let failLeadFold = true;
  runner._fold = (id) => {
    if (failLeadFold && id === leadId) throw Object.assign(new Error("EIO: transient read error"), { code: "EIO" });
    return origFold(id);
  };

  // Non-owner cancel on an unreadable agent must NOT falsely treat leadId as owner-stopped
  // and must preserve queued automated wakes.
  const cancelRes = runner.cancel(leadId, "cancel", {}, { dropQueuedOwner: true });
  assert.equal(cancelRes.droppedQueued, 0, "non-owner cancel on unreadable fold must not drop queued auto-wake");
  assert.equal(runner.queue.some((j) => j.id === leadId), true, "non-owner cancel on unreadable fold must preserve queued auto-wake");

  // Release holder slot -> pump attempts to dispatch leadId's queued serverPing, then otherId's job.
  ctl.activeTurns.get(holderId).finish();

  // Unrelated job MUST still run.
  await ctl.waitForTurnStart(otherId);
  assert.equal(ctl.activeTurns.get(otherId)?.text, "unrelated-work");
  ctl.activeTurns.get(otherId).finish();

  // Lead's queued automated wake MUST NOT have delivered (fail closed!).
  assert.equal(ctl.sends.filter((s) => s.id === leadId).length, leadSendsBefore, "queued automated wake must not deliver on unreadable fold");

  // Restore readability and verify the queued input in lead's log was preserved (not marked dropped/failed or exited).
  failLeadFold = false;
  const events = runner.store.read(leadId);
  const wakeInput = events.find((e) => e.type === "input" && e.text === "queued-server-ping");
  assert.ok(wakeInput, "queued input must still exist in log");
  const droppedOrFailed = events.filter((e) => e.type === "inputs-consumed" && (e.how === "dropped" || e.how === "failed"));
  assert.equal(droppedOrFailed.length, 0, "unreadable fold at dispatch must preserve queued log work without consuming it as dropped/failed");
  assert.equal(events.some((e) => e.type === "exit"), false, "unreadable fold must not mark agent exited");
});
