import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner, OWNER_STOPPED_LABEL, OWNER_ACTION_SEQ_LABEL } from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "vs-stop-order-"));
const TOKEN = "stop-order-test-token";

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

/**
 * Deterministic controllable adapter: each turn stays open until explicitly finished
 * or cancelled (no timers/sleeps).
 */
function controllableAdapter({ autoFinishInitial = true } = {}) {
  const sends = [];
  const cancels = [];
  const activeTurns = new Map(); // id -> { text, finish(), cancel() }
  const turnStartedWaiters = new Map(); // id -> Array<() => void>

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

async function bootTwoBackends(t, { turnCaps, autoFinishInitial = true } = {}) {
  const ctl = controllableAdapter({ autoFinishInitial });
  const dir = tmp();
  const home = tmp();
  const runner = new Runner({
    dir,
    adapters: { claude: ctl.adapter },
    ...(turnCaps ? { turnCaps } : {}),
  });
  const server = createServer(runner, { token: TOKEN });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  writeDiscovery(home, { port, token: TOKEN });

  const rcA = new RunnerClient({ home, env: {} });
  const rcB = new RunnerClient({ home, env: {} });
  const backendA = new RunnerBackend({ client: rcA, buildPrefix: async () => "", hooks: false });
  const backendB = new RunnerBackend({ client: rcB, buildPrefix: async () => "", hooks: false });

  t.after(() => {
    runner.shutdown();
    server.close();
    server.closeAllConnections?.();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  return { runner, server, port, dir, home, rcA, rcB, backendA, backendB, ...ctl };
}

function wrapClientRequests(rc, interceptor) {
  const orig = rc.request.bind(rc);
  rc.request = async (method, route, body, opts) => interceptor(orig, method, route, body, opts);
}

test("M1 (rn-687aa7d81175): queued owner send behind running turn is dropped by newer Stop, never runs, preserves user record and unrelated jobs", async (t) => {
  const env = await bootTwoBackends(t);
  const { runner, backendA, backendB, sends, activeTurns, waitForTurnStart } = env;

  const lead = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });
  const other = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
    env: {},
  });

  // Start an active turn on lead and an unrelated active turn on other.
  await backendA.sendAgentPrompt(lead.id, "turn-1", { owner: true });
  await waitForTurnStart(lead.id);
  await backendA.sendAgentPrompt(other.id, "other-turn-1", { owner: true });
  await waitForTurnStart(other.id);

  // Queue an owner send behind lead's active turn AND an unrelated queued send on other.
  const queuedLeadRes = await backendA.sendAgentPrompt(lead.id, "queued-owner-should-not-run", { owner: true, queueAfterTurn: true });
  assert.equal(queuedLeadRes?.queued, true, "lead owner send must be queued behind running turn");
  const queuedOtherRes = await backendA.sendAgentPrompt(other.id, "other-queued-must-run", { owner: true, queueAfterTurn: true });
  assert.equal(queuedOtherRes?.queued, true, "other agent send must be queued");

  const sendsBeforeStop = sends.filter((s) => s.id === lead.id).length;

  // Owner presses Stop via a separate backend (backendB).
  await backendB.cancelAgent(lead.id, { owner: true });

  // Finish other's first turn; other's queued job must still run untouched.
  activeTurns.get(other.id).finish();
  await waitForTurnStart(other.id);
  assert.equal(activeTurns.get(other.id)?.text, "other-queued-must-run", "unrelated agent's queued job must still run");
  activeTurns.get(other.id).finish();

  // Lead must NEVER run the queued owner send.
  const leadSendsAfter = sends.filter((s) => s.id === lead.id);
  assert.equal(leadSendsAfter.length, sendsBeforeStop, "queued owner send must never execute after newer Stop");
  assert.equal(leadSendsAfter.some((s) => s.text === "queued-owner-should-not-run"), false);
  assert.equal(runner.queue.some((j) => j.id === lead.id), false, "lead queue must be drained of dropped owner send");

  // Durable Stop and sequence labels are stamped.
  const leadSnap = (await backendA.fetchAgent(lead.id)).agent;
  assert.ok(leadSnap.labels?.[OWNER_STOPPED_LABEL], "vs.owner-stopped must be stamped");
  assert.ok(Number(leadSnap.labels?.[OWNER_ACTION_SEQ_LABEL]) >= 1, "vs.owner-action-seq must be stamped");

  // User record is preserved (not deleted) and accurately recorded as undelivered.
  const events = runner.store.read(lead.id);
  const queuedInputRow = events.find((e) => e.type === "input" && e.text === "queued-owner-should-not-run");
  assert.ok(queuedInputRow, "user input record must not be deleted from log");
  const deliveryRow = events.find((e) => e.type === "owner-input-delivery" && e.input === queuedInputRow.seq);
  assert.equal(deliveryRow?.outcome, "undelivered", "cancelled queued owner input must settle as undelivered");
  const undelivered = runner.undeliveredOwnerInputs("vibesquad", "art");
  assert.ok(undelivered.some((u) => u.agentId === lead.id && u.seq === queuedInputRow.seq), "undelivered owner input must remain visible");
});

test("M1 (rn-687aa7d81175): queued owner send on non-running target behind full turn cap is dropped by Stop without failing not-running", async (t) => {
  // Cap claude to 1 turn; occupy it with other + an owner turn so over-cap budget is exhausted, or queue via turnCaps: { claude: 1 } + overCapOwner exhausted.
  const env = await bootTwoBackends(t, { turnCaps: { claude: 1 } });
  const { runner, backendA, backendB, sends, activeTurns, waitForTurnStart } = env;

  const holder1 = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
    env: {},
  });
  const lead = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  // Occupy the single turn slot + owner over-cap slots so lead's owner send queues while lead itself is NOT running.
  await backendA.sendAgentPrompt(holder1.id, "hold-slot", { owner: false });
  await waitForTurnStart(holder1.id);
  // Saturate owner over-cap slots (default OWNER_OVER_CAP = 2) with two extra agents.
  const extras = [];
  for (let i = 0; i < 2; i++) {
    const a = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: `extra-${i}`, modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "worker" },
      env: {},
    });
    await backendA.sendAgentPrompt(a.id, `hold-owner-${i}`, { owner: true });
    await waitForTurnStart(a.id);
    extras.push(a);
  }

  // Now lead is idle (NOT running), and an owner send to lead queues waiting for a turn slot.
  const res = await backendA.sendAgentPrompt(lead.id, "queued-while-idle", { owner: true });
  assert.equal(res?.queued, true, "owner send must queue when family + over-cap slots are full");
  assert.equal(activeTurns.has(lead.id), false, "lead has no active running turn yet");

  // Owner presses Stop via backendB while lead is queued (not running).
  await backendB.cancelAgent(lead.id, { owner: true });

  // Release all held slots -> pump runs -> lead's queued owner send must NOT run!
  activeTurns.get(holder1.id).finish();
  for (const a of extras) activeTurns.get(a.id).finish();

  assert.equal(sends.some((s) => s.id === lead.id && s.text === "queued-while-idle"), false, "dropped queued owner send must not run when slots free up");
  assert.equal(runner.queue.some((j) => j.id === lead.id), false);
  const leadSnap = (await backendA.fetchAgent(lead.id)).agent;
  assert.ok(leadSnap.labels?.[OWNER_STOPPED_LABEL], "vs.owner-stopped stamped");
  assert.notEqual(leadSnap.status, "queued", "lead status must not remain stuck as queued");
});

test("M2 (rn-687aa7d81175): two separate RunnerBackend instances preserve newer Stop during concurrent resume CAS", async (t) => {
  // Case A: Backend A (UI) starts resume (seq=1), suspended before labels-if; Backend B (MCP) starts Stop (seq=2) and completes.
  {
    const env = await bootTwoBackends(t);
    const { backendA, backendB, rcA, sends } = env;

    const lead = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });

    // Lead starts already stopped (marker T0).
    await backendA.cancelAgent(lead.id, { owner: true });
    const t0 = (await backendA.fetchAgent(lead.id)).agent.labels[OWNER_STOPPED_LABEL];
    assert.ok(t0);

    const aLabelsReached = deferred();
    const releaseALabels = deferred();
    wrapClientRequests(rcA, async (orig, method, route, body, opts) => {
      if (method === "POST" && route.endsWith("/labels-if") && body?.labels?.[OWNER_STOPPED_LABEL] === "") {
        aLabelsReached.resolve();
        await releaseALabels.promise;
      }
      return orig(method, route, body, opts);
    });

    const sendsBefore = sends.length;
    const resumePromise = backendA.sendAgentPrompt(lead.id, "stale-resume-from-A", { owner: true });
    await aLabelsReached.promise;

    // Separate backend B issues a newer owner Stop while A is suspended before labels-if.
    await backendB.cancelAgent(lead.id, { owner: true });
    const t1 = (await backendB.fetchAgent(lead.id)).agent.labels[OWNER_STOPPED_LABEL];
    assert.ok(t1, "newer Stop from backend B must be durably recorded");

    // Release A: runner rejects A's stale labels-if as superseded -> A fails 409 OWNER_STOPPED and never sends /input.
    releaseALabels.resolve();
    await assert.rejects(
      () => resumePromise,
      (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
    );

    assert.equal(sends.length, sendsBefore, "superseded resume from A must deliver zero turns");
    assert.equal((await backendB.fetchAgent(lead.id)).agent.labels[OWNER_STOPPED_LABEL], t1, "newer Stop marker preserved");
  }

  // Case B (exact rn-687aa7d81175 M2 CAS race): Backend B reads T0 before Backend A's earlier resume (seq=1) clears T0 -> "",
  // then B's newer Stop (seq=2) hits CAS failure on T0, retries, sees "" cleared by earlier seq=1 < 2, and STILL stamps Stop!
  {
    const env = await bootTwoBackends(t);
    const { backendA, backendB, rcA, rcB, sends } = env;

    const lead = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });

    await backendA.cancelAgent(lead.id, { owner: true });
    const t0 = (await backendA.fetchAgent(lead.id)).agent.labels[OWNER_STOPPED_LABEL];
    assert.ok(t0);

    // Gate A right AFTER labels-if clears T0 (so A's /input hasn't arrived yet).
    const aCleared = deferred();
    const releaseAInput = deferred();
    wrapClientRequests(rcA, async (orig, method, route, body, opts) => {
      if (method === "POST" && route.endsWith("/input")) {
        aCleared.resolve();
        await releaseAInput.promise;
      }
      return orig(method, route, body, opts);
    });

    // Make B's FIRST GET /agents/:id return the stale T0 snapshot (simulating B reading T0 right before A's clear landed).
    let bStaleInjected = false;
    wrapClientRequests(rcB, async (orig, method, route, body, opts) => {
      const res = await orig(method, route, body, opts);
      if (!bStaleInjected && method === "GET" && route === `/agents/${encodeURIComponent(lead.id)}`) {
        bStaleInjected = true;
        return {
          ...res,
          meta: {
            ...(res.meta ?? {}),
            labels: { ...(res.meta?.labels ?? {}), [OWNER_STOPPED_LABEL]: t0 },
          },
        };
      }
      return res;
    });

    const sendsBefore = sends.length;
    const resumeA = backendA.sendAgentPrompt(lead.id, "earlier-resume-A", { owner: true });
    await aCleared.promise;

    // A cleared T0 -> "" (with seq = N). Now B starts newer Stop (seq = N+1), sees stale T0 on attempt 0,
    // fails CAS against runner's "", receives lastClear={seq: N, prev: T0}, retries on "", and STAMPS durable Stop!
    await backendB.cancelAgent(lead.id, { owner: true });
    const stoppedAfterB = (await backendB.fetchAgent(lead.id)).agent.labels[OWNER_STOPPED_LABEL];
    assert.ok(stoppedAfterB, "newer Stop from separate backend B must NOT be dropped on resume CAS race");

    // Now release A's delayed /input (with seq = N < N+1) -> runner rejects with 409 OWNER_STOPPED!
    releaseAInput.resolve();
    await assert.rejects(
      () => resumeA,
      (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
    );

    assert.equal(sends.length, sendsBefore, "delayed /input from A must be rejected by runner");
    assert.equal((await backendB.fetchAgent(lead.id)).agent.labels[OWNER_STOPPED_LABEL], stoppedAfterB);
  }
});

test("M2 (rn-687aa7d81175): delayed /input and delayed /cancel across transports enforce shared runner ordering", async (t) => {
  // 1) Delayed /input across transports (including with clientMsgId): rejected by runner with 409 OWNER_STOPPED.
  {
    const env = await bootTwoBackends(t);
    const { backendA, backendB, rcA, sends } = env;

    const lead = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });

    const inputGate = deferred();
    const releaseInput = deferred();
    wrapClientRequests(rcA, async (orig, method, route, body, opts) => {
      if (method === "POST" && route.endsWith("/input")) {
        inputGate.resolve();
        await releaseInput.promise;
      }
      return orig(method, route, body, opts);
    });

    const sendsBefore = sends.length;
    const sendA = backendA.sendAgentPrompt(lead.id, "delayed-input", { owner: true, clientMsgId: "msg-delay-1" });
    await inputGate.promise;

    await backendB.cancelAgent(lead.id, { owner: true });

    releaseInput.resolve();
    await assert.rejects(
      () => sendA,
      (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
    );
    assert.equal(sends.length, sendsBefore, "delayed /input must not execute after newer Stop");
  }

  // 2) Delayed /cancel across transports: never cancels a newer owner resume or drops its queued job.
  {
    const env = await bootTwoBackends(t);
    const { backendA, backendB, rcB, activeTurns, waitForTurnStart } = env;

    const lead = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });

    const cancelGate = deferred();
    const releaseCancel = deferred();
    wrapClientRequests(rcB, async (orig, method, route, body, opts) => {
      if (method === "POST" && route.endsWith("/cancel")) {
        cancelGate.resolve();
        await releaseCancel.promise;
      }
      return orig(method, route, body, opts);
    });

    // Backend B starts Stop (seq=1), stamps Stop, then its /cancel is delayed across transport.
    const stopB = backendB.cancelAgent(lead.id, { owner: true });
    await cancelGate.promise;

    // Backend A issues a NEWER owner resume (seq=2) and starts a running turn + queues a follow-up owner turn (seq=3).
    await backendA.sendAgentPrompt(lead.id, "newer-resume-turn", { owner: true });
    await waitForTurnStart(lead.id);
    const followUp = await backendA.sendAgentPrompt(lead.id, "newer-queued-turn", { owner: true, queueAfterTurn: true });
    assert.equal(followUp?.queued, true);

    // Release Backend B's delayed /cancel (seq=1) -> runner ignores it as superseded!
    releaseCancel.resolve();
    await stopB;

    assert.equal(activeTurns.get(lead.id)?.text, "newer-resume-turn", "delayed older /cancel must NOT kill newer resumed turn");
    const snap = (await backendA.fetchAgent(lead.id)).agent;
    assert.equal(snap.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "vs.owner-stopped must remain cleared by newer resume");

    // Finish newer-resume-turn -> newer-queued-turn must still run!
    activeTurns.get(lead.id).finish();
    await waitForTurnStart(lead.id);
    assert.equal(activeTurns.get(lead.id)?.text, "newer-queued-turn", "delayed older /cancel must NOT drop newer queued owner job");
    activeTurns.get(lead.id).finish();
  }
});

test("Authorization & safe failure on ambiguity: agents cannot forge owner ordering and transport failures surface explicitly", async (t) => {
  const env = await bootTwoBackends(t);
  const { runner, backendA, backendB, rcB, port } = env;

  const lead = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });
  const worker = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "worker", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "worker", "vs.parent": lead.id },
    env: {},
  });

  const leadToken = runner.tokensById.get(lead.id);
  assert.ok(leadToken, "lead agent token minted");

  const agentPost = async (route, body, { withServerBearer = false } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(withServerBearer ? { authorization: `Bearer ${TOKEN}` } : {}),
        "x-vs-agent-id": lead.id,
        "x-vs-agent-token": leadToken,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };

  // Agent callers are 403 on owner-action, ownerActionSeq on input/cancel/resume, and meta patch of vs.owner-action-seq.
  assert.equal((await agentPost(`/agents/${lead.id}/owner-action`, { kind: "stop" })).status, 403);
  assert.equal((await agentPost(`/agents/${worker.id}/input`, { text: "hi", ownerActionSeq: 1 })).status, 403);
  assert.equal((await agentPost(`/agents/${worker.id}/cancel`, { owner: true, ownerActionSeq: 1 })).status, 403);
  assert.equal((await agentPost(`/agents/${worker.id}/resume`, { ownerActionSeq: 1 }, { withServerBearer: true })).status, 403);
  assert.equal((await agentPost(`/agents/${worker.id}/meta`, { labels: { [OWNER_ACTION_SEQ_LABEL]: "99" } })).status, 403);

  // Safe failure on ambiguity: if /owner-action returns 503 across retries during owner Stop, cancelAgent throws OWNER_STOP_PERSIST_FAILED.
  wrapClientRequests(rcB, async (orig, method, route, body, opts) => {
    if (method === "POST" && route.endsWith("/owner-action")) {
      throw Object.assign(new Error("runner ordering unavailable"), { status: 503 });
    }
    return orig(method, route, body, opts);
  });
  backendB.ownerStopPreCancelAttempts = 1;
  backendB.ownerStopPostCancelAttempts = 1;
  backendB.ownerStopRetryDelayMs = 0;

  await assert.rejects(
    () => backendB.cancelAgent(lead.id, { owner: true }),
    (err) => err?.code === "OWNER_STOP_PERSIST_FAILED" && err?.status === 503,
  );

  // Safe failure on ambiguity: if corrective /cancel inside deliverWithStopGuard fails with 503,
  // sendAgentPrompt surfaces 503 OWNER_STOP_CANCEL_FAILED instead of swallowing the error.
  const inputEntered = deferred();
  const releaseInput = deferred();
  let failCorrectiveCancel = false;
  wrapClientRequests(env.rcA, async (orig, method, route, body, opts) => {
    if (method === "POST" && route.endsWith("/input")) {
      const res = await orig(method, route, body, opts);
      inputEntered.resolve();
      await releaseInput.promise;
      return res;
    }
    if (failCorrectiveCancel && method === "POST" && route.endsWith("/cancel")) {
      throw Object.assign(new Error("runner cancel unavailable"), { status: 503 });
    }
    return orig(method, route, body, opts);
  });
  const sendPromise = backendA.sendAgentPrompt(lead.id, "in-flight-corrective", { owner: true });
  await inputEntered.promise;
  // Same backend notes a newer Stop while /input response is returning; corrective /cancel fails with 503.
  failCorrectiveCancel = true;
  backendA._noteOwnerStopAction(lead.id);
  releaseInput.resolve();
  await assert.rejects(
    () => sendPromise,
    (err) => err?.code === "OWNER_STOP_CANCEL_FAILED" && err?.status === 503 && err?.supersededByStop === true,
  );
});

test("Durable Stop monotonicity survives runner restart", async (t) => {
  const dir = tmp();
  const home = tmp();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  // Boot runner #1, create lead, resume & stop so vs.owner-action-seq >= 2 is persisted durably.
  const ctl1 = controllableAdapter();
  const runner1 = new Runner({ dir, adapters: { claude: ctl1.adapter } });
  const server1 = createServer(runner1, { token: TOKEN });
  await new Promise((r) => server1.listen(0, "127.0.0.1", r));
  writeDiscovery(home, { port: server1.address().port, token: TOKEN });
  const rc1 = new RunnerClient({ home, env: {} });
  const b1 = new RunnerBackend({ client: rc1, buildPrefix: async () => "", hooks: false });

  const lead = await b1.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });
  await b1.sendAgentPrompt(lead.id, "work", { owner: true });
  await ctl1.waitForTurnStart(lead.id);
  await b1.cancelAgent(lead.id, { owner: true });
  const persistedSeq = Number((await b1.fetchAgent(lead.id)).agent.labels[OWNER_ACTION_SEQ_LABEL]);
  assert.ok(persistedSeq >= 2, `expected persisted seq >= 2, got ${persistedSeq}`);

  runner1.shutdown();
  server1.close();
  server1.closeAllConnections?.();

  // Boot runner #2 on the same log dir -> stale /input with ownerActionSeq < persistedSeq is still rejected!
  const ctl2 = controllableAdapter();
  const runner2 = new Runner({ dir, adapters: { claude: ctl2.adapter } });
  const server2 = createServer(runner2, { token: TOKEN });
  await new Promise((r) => server2.listen(0, "127.0.0.1", r));
  t.after(() => {
    runner2.shutdown();
    server2.close();
    server2.closeAllConnections?.();
  });
  writeDiscovery(home, { port: server2.address().port, token: TOKEN });
  const rc2 = new RunnerClient({ home, env: {} });

  await assert.rejects(
    () => rc2.request("POST", `/agents/${encodeURIComponent(lead.id)}/input`, {
      text: "stale-pre-restart-input",
      owner: true,
      ownerActionSeq: persistedSeq - 1,
    }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );
  assert.equal(ctl2.sends.length, 0, "stale input after runner restart must not execute");
});

test("H1 (rn-0cb7ae916d6a): delayed automated wake that passed backend check before Stop is rejected at runner admission (409 OWNER_STOPPED)", async (t) => {
  const env = await bootTwoBackends(t);
  const { backendA, backendB, rcA, sends } = env;

  const lead = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  // Gate Backend A's /input AFTER Backend A's assertNotOwnerStopped check has already passed (lead is not stopped yet).
  const wakeInputReached = deferred();
  const releaseWakeInput = deferred();
  wrapClientRequests(rcA, async (orig, method, route, body, opts) => {
    if (method === "POST" && route.endsWith("/input") && body?.serverPing === true) {
      wakeInputReached.resolve();
      await releaseWakeInput.promise;
    }
    return orig(method, route, body, opts);
  });

  const sendsBefore = sends.length;
  const delayedWake = backendA.sendAgentPrompt(lead.id, "automated wake: worker finished", { serverPing: true });
  await wakeInputReached.promise;

  // Owner Stop succeeds via Backend B before the delayed wake reaches runner admission.
  await backendB.cancelAgent(lead.id, { owner: true });
  const stopStamp = (await backendB.fetchAgent(lead.id)).agent.labels[OWNER_STOPPED_LABEL];
  assert.ok(stopStamp, "vs.owner-stopped must be stamped");

  // Release delayed wake -> runner admission enforces durable vs.owner-stopped and rejects 409 OWNER_STOPPED.
  releaseWakeInput.resolve();
  await assert.rejects(
    () => delayedWake,
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );
  assert.equal(sends.length, sendsBefore, "delayed automated wake must not start a turn after Stop");

  // Direct steerOnly automated wake to runner is also rejected at runner admission.
  await assert.rejects(
    () => env.rcB.request("POST", `/agents/${encodeURIComponent(lead.id)}/input`, { text: "steer-wake", serverPing: true, steerOnly: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );
  assert.equal(sends.length, sendsBefore);
});

test("H1 (rn-0cb7ae916d6a): queued automated wake cannot start after Stop (enforced on both cancel and queued dispatch)", async (t) => {
  // 1) Queued serverPing wake behind full turn cap is purged by owner Stop and never runs when slots free up.
  {
    const env = await bootTwoBackends(t, { turnCaps: { claude: 1 } });
    const { runner, backendA, backendB, sends, activeTurns, waitForTurnStart } = env;

    const holder = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
      env: {},
    });
    const lead = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });

    await backendA.sendAgentPrompt(holder.id, "occupy-slot", { owner: false });
    await waitForTurnStart(holder.id);

    const queuedWake = await backendA.sendAgentPrompt(lead.id, "queued-auto-wake", { serverPing: true });
    assert.equal(queuedWake?.queued, true, "automated wake must be queued behind full turn cap");

    await backendB.cancelAgent(lead.id, { owner: true });

    // Free slot -> pump runs -> queued automated wake must NOT start!
    activeTurns.get(holder.id).finish();
    assert.equal(sends.some((s) => s.id === lead.id && s.text === "queued-auto-wake"), false, "queued automated wake must not run after Stop");
    assert.equal(runner.queue.some((j) => j.id === lead.id), false);
    assert.ok((await backendA.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL]);
  }

  // 2) Dispatch-time enforcement (_deliverJob): even if durable vs.owner-stopped lands before /cancel runs,
  //    freeing the slot and pumping the queue drops the queued serverPing wake instead of delivering it.
  {
    const env = await bootTwoBackends(t, { turnCaps: { claude: 1 } });
    const { runner, backendA, sends, activeTurns, waitForTurnStart } = env;

    const holder = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
      env: {},
    });
    const lead = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });

    await backendA.sendAgentPrompt(holder.id, "occupy-slot", { owner: false });
    await waitForTurnStart(holder.id);

    const queuedWake = await backendA.sendAgentPrompt(lead.id, "queued-dispatch-wake", { serverPing: true });
    assert.equal(queuedWake?.queued, true);

    // Stamp durable vs.owner-stopped WITHOUT calling /cancel yet (simulating window between labels-if and /cancel).
    const applied = await backendA.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: new Date().toISOString() },
      ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
    });
    assert.equal(applied?.applied, true);

    // Free slot -> _pump() dequeues and calls _deliverJob -> durable Stop guard drops wake without starting turn!
    activeTurns.get(holder.id).finish();
    assert.equal(sends.some((s) => s.id === lead.id && s.text === "queued-dispatch-wake"), false, "queued dispatch must refuse automated wake when durable Stop is set");
    assert.equal(runner.queue.some((j) => j.id === lead.id), false);
    assert.notEqual((await backendA.fetchAgent(lead.id)).agent.status, "queued");
  }
});

test("M1 (rn-0cb7ae916d6a): failed owner send cannot supersede in-flight Stop, while successful later owner resume does", async (t) => {
  // 1) Failed owner send (cross-backend /input 503) MUST NOT supersede in-flight Stop.
  {
    const env = await bootTwoBackends(t);
    const { backendA, backendB, rcA, rcB, activeTurns, waitForTurnStart } = env;

    const lead = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    await backendA.sendAgentPrompt(lead.id, "active-turn", { owner: true });
    await waitForTurnStart(lead.id);

    // Suspend Backend B's Stop before labels-if.
    const stopLabelsGate = deferred();
    const releaseStopLabels = deferred();
    wrapClientRequests(rcB, async (orig, method, route, body, opts) => {
      if (method === "POST" && route.endsWith("/labels-if")) {
        stopLabelsGate.resolve();
        await releaseStopLabels.promise;
      }
      return orig(method, route, body, opts);
    });

    // Make Backend A's later owner send fail at /input with 503.
    wrapClientRequests(rcA, async (orig, method, route, body, opts) => {
      if (method === "POST" && route.endsWith("/input")) {
        throw Object.assign(new Error("transient input failure"), { status: 503 });
      }
      return orig(method, route, body, opts);
    });

    const inFlightStop = backendB.cancelAgent(lead.id, { owner: true });
    await stopLabelsGate.promise;

    // Later owner send starts (allocates seq > stopSeq) and FAILS.
    await assert.rejects(
      () => backendA.sendAgentPrompt(lead.id, "failing-resume", { owner: true }),
      /transient input failure/,
    );

    // Release in-flight Stop -> must NOT be superseded; must stamp durable Stop and cancel active-turn!
    releaseStopLabels.resolve();
    await inFlightStop;

    assert.equal(activeTurns.has(lead.id), false, "in-flight Stop must still cancel running turn after failed owner send");
    const snap = (await backendB.fetchAgent(lead.id)).agent;
    assert.ok(snap.labels?.[OWNER_STOPPED_LABEL], "in-flight Stop must still write durable vs.owner-stopped after failed owner send");
  }

  // 2) Successful later owner resume DOES supersede in-flight Stop and preserves the resumed turn + clears stale Stop.
  {
    const env = await bootTwoBackends(t);
    const { backendA, backendB, rcA, rcB, activeTurns, waitForTurnStart } = env;

    const lead = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });

    // Suspend Backend B's Stop before labels-if, then let Backend A's later resume succeed first.
    const stopLabelsGate = deferred();
    const releaseStopLabels = deferred();
    wrapClientRequests(rcB, async (orig, method, route, body, opts) => {
      if (method === "POST" && route.endsWith("/labels-if")) {
        stopLabelsGate.resolve();
        await releaseStopLabels.promise;
      }
      return orig(method, route, body, opts);
    });

    const inFlightStop = backendB.cancelAgent(lead.id, { owner: true });
    await stopLabelsGate.promise;

    const resumeRes = await backendA.sendAgentPrompt(lead.id, "successful-later-resume", { owner: true });
    assert.equal(resumeRes?.ok, true);
    await waitForTurnStart(lead.id);

    releaseStopLabels.resolve();
    await inFlightStop;

    assert.equal(activeTurns.get(lead.id)?.text, "successful-later-resume", "successful later owner resume must remain running");
    assert.equal((await backendA.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "in-flight earlier Stop must not stamp marker over successful later resume");
    activeTurns.get(lead.id).finish();

    // 3) Subcase: in-flight Stop (seq=N) stamps marker BEFORE later owner resume (seq=N+1) delivers /input ->
    //    runner clears the stale earlier Stop marker atomically on delivery confirmation.
    const inputGate = deferred();
    const releaseInput = deferred();
    wrapClientRequests(rcA, async (orig, method, route, body, opts) => {
      if (method === "POST" && route.endsWith("/input")) {
        inputGate.resolve();
        await releaseInput.promise;
      }
      return orig(method, route, body, opts);
    });

    const stop2 = backendB.cancelAgent(lead.id, { owner: true });
    // Let stop2 finish stamping Stop and cancelling (after we allocate resume2 while stop2 is in flight).
    await stop2;
    // Actually simulate exact overlap: allocate Stop (seq=S), allocate Resume (seq=S+1) before Stop stamps,
    // let Stop stamp + cancel, then release Resume's /input -> Resume succeeds and clears stale Stop marker!
    const stop3Gate = deferred();
    const releaseStop3 = deferred();
    const rcC = new RunnerClient({ home: env.home, env: {} });
    const backendC = new RunnerBackend({ client: rcC, buildPrefix: async () => "", hooks: false });
    wrapClientRequests(rcC, async (orig, method, route, body, opts) => {
      if (method === "POST" && route.endsWith("/labels-if")) {
        stop3Gate.resolve();
        await releaseStop3.promise;
      }
      return orig(method, route, body, opts);
    });
    // Clear Stop first so lead starts unstopped.
    await backendA.updateLabelsIf(lead.id, { labels: { [OWNER_STOPPED_LABEL]: "" }, ifLabels: { [OWNER_STOPPED_LABEL]: [(await backendA.fetchAgent(lead.id)).agent.labels[OWNER_STOPPED_LABEL]] } });

    const input3Gate = deferred();
    const releaseInput3 = deferred();
    const rcD = new RunnerClient({ home: env.home, env: {} });
    const backendD = new RunnerBackend({ client: rcD, buildPrefix: async () => "", hooks: false });
    wrapClientRequests(rcD, async (orig, method, route, body, opts) => {
      if (method === "POST" && route.endsWith("/input")) {
        input3Gate.resolve();
        await releaseInput3.promise;
      }
      return orig(method, route, body, opts);
    });

    const stop3 = backendC.cancelAgent(lead.id, { owner: true });
    await stop3Gate.promise;

    const resume3 = backendD.sendAgentPrompt(lead.id, "resume-clears-stale-stop", { owner: true });
    await input3Gate.promise;

    // Now Stop 3 stamps vs.owner-stopped BEFORE resume3's /input arrives!
    releaseStop3.resolve();
    await stop3;
    assert.ok((await backendC.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], "Stop 3 stamped marker while resume3 was unconfirmed");

    // Now resume3's /input (seq > stop3) arrives and succeeds -> runner atomically clears Stop 3's stale marker!
    releaseInput3.resolve();
    const r3 = await resume3;
    assert.equal(r3?.ok, true);
    await waitForTurnStart(lead.id);
    assert.equal(activeTurns.get(lead.id)?.text, "resume-clears-stale-stop");
    assert.equal((await backendD.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "confirmed later resume must clear stale Stop marker");
    activeTurns.get(lead.id).finish();
  }
});
