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
import { handleRunnerApi } from "../server/runner-api.mjs";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "vs-stop-confirm-"));
const TOKEN = "stop-confirm-delivery-token";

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

function controllableAdapter({ autoFinishInitial = true, onSend, deferOwnerReceipt = false } = {}) {
  const sends = [];
  const cancels = [];
  const activeTurns = new Map();
  const runs = new Map();
  const pendingReceipts = [];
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
    start({ id, emit, onExit, resume }) {
      runs.set(id, { emit, onExit });
      emit("session", { sessionId: resume ?? `sess-${id}` });
      return {
        send(text, opts) {
          if (onSend) {
            const override = onSend({ id, text, opts });
            if (override === false) return false;
          }
          sends.push({ id, text, ownerReceipt: opts?.ownerReceipt });
          if (opts?.ownerReceipt) {
            if (deferOwnerReceipt) pendingReceipts.push({ id, text, receipt: opts.ownerReceipt });
            else opts.ownerReceipt.settle(true);
          }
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
          activeTurns.set(id, { text, finish, cancel, ownerReceipt: opts?.ownerReceipt });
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
  return { adapter, sends, cancels, activeTurns, runs, pendingReceipts, waitForTurnStart };
}

async function bootEnv(t, { dir = tmp(), home = tmp(), turnCaps, autoFinishInitial = true, onSend, deferOwnerReceipt = false, cleanup = true } = {}) {
  const ctl = controllableAdapter({ autoFinishInitial, onSend, deferOwnerReceipt });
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

  const close = ({ keepResumable = false } = {}) => {
    runner.shutdown({ keepResumable });
    server.close();
    server.closeAllConnections?.();
  };
  t.after(() => {
    close();
    if (cleanup) {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  return { runner, server, port, dir, home, rcA, rcB, backendA, backendB, close, ...ctl };
}

function wrapClientRequests(rc, interceptor) {
  const orig = rc.request.bind(rc);
  rc.request = async (method, route, body, opts) => interceptor(orig, method, route, body, opts);
}

test("H1/M1 (rn-2f620f2cf8e9): sync adapter failure returns undelivered ack, preserves durable & in-flight Stop, and later successful resume works", async (t) => {
  // 1) Durable Stop stays effective when adapter.send throws synchronously at _admit (:2393)
  let failSend = false;
  let refuseSend = false;
  const env = await bootEnv(t, {
    onSend({ text }) {
      if (text !== "init" && failSend) throw new Error("adapter send exploded");
      if (text !== "init" && refuseSend) return false;
    },
  });
  const { backendA, backendB, rcB, activeTurns, waitForTurnStart } = env;

  const lead = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  // Stamp durable Stop.
  await backendB.cancelAgent(lead.id, { owner: true });
  const stopStamp = (await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL];
  assert.ok(stopStamp, "durable Stop must be stamped");

  // Adapter throws synchronously during owner send -> must NOT return a normal ack, must NOT confirm resume, must restore durable Stop.
  failSend = true;
  const failedAck = await backendA.sendAgentPrompt(lead.id, "failing-resume-throw", { owner: true });
  assert.equal(failedAck?.delivered, false, "adapter throw must return delivered: false");
  assert.equal(failedAck?.undelivered, true, "adapter throw must return undelivered: true");
  assert.equal(failedAck?.queued, false);
  assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stopStamp, "durable Stop must be preserved after adapter throw");

  // Automated wake must still be refused 409 OWNER_STOPPED.
  await assert.rejects(
    () => backendA.sendAgentPrompt(lead.id, "wake-after-failed-resume", { serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );

  // Adapter returns false (refusal) during owner send -> same protection.
  failSend = false;
  refuseSend = true;
  const refusedAck = await backendA.sendAgentPrompt(lead.id, "failing-resume-refuse", { owner: true });
  assert.equal(refusedAck?.delivered, false, "adapter refusal must return delivered: false");
  assert.equal(refusedAck?.undelivered, true, "adapter refusal must return undelivered: true");
  assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stopStamp, "durable Stop must be preserved after adapter refusal");

  // Subsequent successful owner resume clears Stop and runs the turn.
  refuseSend = false;
  const okAck = await backendA.sendAgentPrompt(lead.id, "working-resume", { owner: true });
  assert.equal(okAck?.ok, true);
  assert.notEqual(okAck?.delivered, false);
  assert.notEqual(okAck?.undelivered, true);
  await waitForTurnStart(lead.id);
  assert.equal(activeTurns.get(lead.id)?.text, "working-resume");
  assert.equal((await backendA.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "successful owner resume must clear Stop");

  // 2) In-flight Stop (seq=S) stays effective when later owner send (seq=S+1) fails synchronously in adapter.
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

  // Later owner send steers into running turn and fails synchronously in adapter.
  failSend = true;
  const steerFailAck = await backendA.sendAgentPrompt(lead.id, "failing-steer-resume", { owner: true });
  assert.equal(steerFailAck?.delivered, false, "sync steer adapter failure must return delivered: false");
  assert.equal(steerFailAck?.undelivered, true, "sync steer adapter failure must return undelivered: true");

  // Release in-flight Stop -> must NOT be superseded; must stamp Stop and cancel the running turn!
  releaseStopLabels.resolve();
  await inFlightStop;

  assert.equal(activeTurns.has(lead.id), false, "in-flight Stop must still cancel running turn after sync adapter failure");
  assert.ok((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], "in-flight Stop must still stamp durable Stop");
});

test("H1/M1 (rn-2f620f2cf8e9): queued (pending) owner send keeps durable & in-flight Stop effective until delivery, fails closed if pump delivery fails, and confirms on delivery", async (t) => {
  // Subcase A: Queued owner send keeps durable Stop effective while pending, then clears & confirms when delivered.
  {
    const env = await bootEnv(t, { turnCaps: { claude: 1 } });
    const { backendA, backendB, activeTurns, waitForTurnStart } = env;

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

    // Stamp durable Stop on lead.
    await backendB.cancelAgent(lead.id, { owner: true });
    const stopStamp = (await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL];
    assert.ok(stopStamp);

    // Saturate turn cap + owner over-cap slots so lead's owner send queues.
    await backendA.sendAgentPrompt(holder.id, "hold-base", { owner: false });
    await waitForTurnStart(holder.id);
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

    // Owner send queues while slots are full.
    const queuedRes = await backendA.sendAgentPrompt(lead.id, "queued-resume-ok", { owner: true });
    assert.equal(queuedRes?.queued, true, "owner send must queue under slot pressure");

    // While pending: durable Stop MUST stay effective and automated wakes MUST stay rejected!
    assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stopStamp, "durable Stop must remain set while owner send is pending");
    await assert.rejects(
      () => backendA.sendAgentPrompt(lead.id, "wake-while-pending", { serverPing: true }),
      (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
    );

    // Free slots -> pump delivers queued owner send -> Stop clears and turn runs!
    activeTurns.get(holder.id).finish();
    for (const a of extras) activeTurns.get(a.id).finish();
    await waitForTurnStart(lead.id);
    assert.equal(activeTurns.get(lead.id)?.text, "queued-resume-ok", "queued owner resume must deliver once a slot opens");
    assert.equal((await backendA.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "confirmed delivery must clear Stop");
    activeTurns.get(lead.id).finish();
  }

  // Subcase B: Queued owner send whose delivery FAILS in _pump() never clears durable Stop and never supersedes in-flight Stop.
  {
    let failLeadSend = false;
    const env = await bootEnv(t, {
      turnCaps: { claude: 1 },
      onSend({ id, text }) {
        if (text === "queued-resume-boom" && failLeadSend) throw new Error("pump adapter failure");
      },
    });
    const { backendA, backendB, rcB, activeTurns, waitForTurnStart } = env;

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

    // Saturate slots.
    await backendA.sendAgentPrompt(holder.id, "hold-base", { owner: false });
    await waitForTurnStart(holder.id);
    const extras = [];
    for (let i = 0; i < 2; i++) {
      const a = await backendA.createAgent({
        config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: `extra-b-${i}`, modeId: "default" },
        initialPrompt: "init",
        labels: { team: "vibesquad", lane: "bug", role: "worker" },
        env: {},
      });
      await backendA.sendAgentPrompt(a.id, `hold-owner-b-${i}`, { owner: true });
      await waitForTurnStart(a.id);
      extras.push(a);
    }

    // Suspend in-flight Stop (seq=1) before labels-if.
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

    // Queue later owner send (seq=2) while slots are full.
    const queuedRes = await backendA.sendAgentPrompt(lead.id, "queued-resume-boom", { owner: true });
    assert.equal(queuedRes?.queued, true);

    // Release in-flight Stop (seq=1) while seq=2 is still pending -> Stop MUST NOT be superseded!
    releaseStopLabels.resolve();
    await inFlightStop;
    const stopStamp = (await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL];
    assert.ok(stopStamp, "in-flight Stop must stamp durable Stop while later owner send is still pending");

    // Now make adapter fail when _pump() tries to deliver seq=2 -> durable Stop MUST stay set!
    failLeadSend = true;
    activeTurns.get(holder.id).finish();
    for (const a of extras) activeTurns.get(a.id).finish();

    assert.equal(activeTurns.has(lead.id), false);
    assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stopStamp, "failed pump delivery must preserve durable Stop");
    await assert.rejects(
      () => backendA.sendAgentPrompt(lead.id, "wake-after-pump-fail", { serverPing: true }),
      (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
    );
  }
});

test("rn-2f620f2cf8e9: boot replay (:3109) keeps pre-Stop automated wakes discarded across crash between marker and cancel, even after resume under slot pressure", async (t) => {
  const dir = tmp();
  const home = tmp();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  // Boot 1: queue serverPing + bg-wake under slot pressure, stamp durable Stop marker, then CRASH before cancel().
  const env1 = await bootEnv(t, { dir, home, turnCaps: { claude: 1 }, cleanup: false });
  const holder = await env1.backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
    env: {},
  });
  const lead = await env1.backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  await env1.backendA.sendAgentPrompt(holder.id, "occupy-slot-1", { owner: false });
  await env1.waitForTurnStart(holder.id);

  // Queue both a serverPing wake and an internal bg-wake on lead.
  const pingQueued = await env1.backendA.sendAgentPrompt(lead.id, "pre-stop-server-ping", { serverPing: true });
  assert.equal(pingQueued?.queued, true);
  const bgQueued = env1.runner.send(lead.id, "pre-stop-bg-wake", { origin: "bg-wake", yieldHolds: false });
  assert.equal(bgQueued?.queued, true);

  // Stamp durable vs.owner-stopped WITHOUT calling cancel() (crash between marker and cancel).
  const stamped = await env1.backendA.updateLabelsIf(lead.id, {
    labels: { [OWNER_STOPPED_LABEL]: new Date().toISOString() },
    ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
  });
  assert.equal(stamped?.applied, true);

  // Simulate crash!
  env1.close({ keepResumable: true });

  // Boot 2: fresh runner on same dir under slot pressure.
  const env2 = await bootEnv(t, { dir, home, turnCaps: { claude: 1 }, cleanup: false });
  const recovered = env2.runner.recoverQueued();
  assert.equal(recovered.includes(lead.id), false, "boot replay must discard pre-Stop automated wakes instead of re-enqueueing them");
  assert.equal(env2.runner.queue.some((j) => j.id === lead.id), false);

  // Occupy slot under pressure, then owner explicitly resumes lead (clears vs.owner-stopped).
  await env2.backendA.sendAgentPrompt(holder.id, "occupy-slot-2", { owner: false });
  await env2.waitForTurnStart(holder.id);
  const stopStamp = (await env2.backendA.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL];
  assert.ok(stopStamp);
  const cleared = await env2.backendA.updateLabelsIf(lead.id, {
    labels: { [OWNER_STOPPED_LABEL]: "" },
    ifLabels: { [OWNER_STOPPED_LABEL]: [stopStamp] },
  });
  assert.equal(cleared?.applied, true);

  // Free slot -> pre-Stop automated wakes must NEVER execute!
  env2.activeTurns.get(holder.id).finish();
  assert.equal(env2.sends.some((s) => s.id === lead.id && s.text.includes("pre-stop-")), false, "pre-Stop automated wakes must stay discarded after resume");

  // A NEW post-resume automated wake still works normally!
  await env2.backendA.sendAgentPrompt(lead.id, "post-resume-server-ping", { serverPing: true });
  await env2.waitForTurnStart(lead.id);
  assert.equal(env2.activeTurns.get(lead.id)?.text, "post-resume-server-ping");
  env2.activeTurns.get(lead.id).finish();
});

test("rn-2f620f2cf8e9: boot replay (:3109) discards pre-Stop automated wakes even if Stop was cleared before reboot, and discards ownTurn pre-Stop wakes", async (t) => {
  const dir = tmp();
  const home = tmp();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const env1 = await bootEnv(t, { dir, home, turnCaps: { claude: 1 }, cleanup: false });
  const holder = await env1.backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
    env: {},
  });
  const lead = await env1.backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });
  const lead2 = await env1.backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Hub1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" },
    env: {},
  });

  await env1.backendA.sendAgentPrompt(holder.id, "occupy-slot", { owner: false });
  await env1.waitForTurnStart(holder.id);
  const queued = await env1.backendA.sendAgentPrompt(lead.id, "pre-stop-queued-then-resumed", { serverPing: true });
  assert.equal(queued?.queued, true);

  // Stamp Stop marker, then clear it WITHOUT cancel() running, then crash!
  const stamp = new Date().toISOString();
  await env1.backendA.updateLabelsIf(lead.id, { labels: { [OWNER_STOPPED_LABEL]: stamp }, ifLabels: { [OWNER_STOPPED_LABEL]: [""] } });
  await env1.backendA.updateLabelsIf(lead.id, { labels: { [OWNER_STOPPED_LABEL]: "" }, ifLabels: { [OWNER_STOPPED_LABEL]: [stamp] } });

  // Also test ownTurn: true pre-Stop automated wake queued behind a running turn on lead2
  // (started via owner over-cap slot while holder still holds the base slot so lead's queued wake stays un-pumped).
  await env1.backendA.sendAgentPrompt(lead2.id, "running-turn", { owner: true });
  await env1.waitForTurnStart(lead2.id);
  const ownWake = env1.runner.send(lead2.id, "pre-stop-ownturn-wake", { serverPing: true, queueAfterTurn: true });
  assert.equal(ownWake?.queued, true);
  // Stamp Stop marker on lead2 WITHOUT cancel(), then crash!
  await env1.backendA.updateLabelsIf(lead2.id, { labels: { [OWNER_STOPPED_LABEL]: stamp }, ifLabels: { [OWNER_STOPPED_LABEL]: [""] } });
  env1.close({ keepResumable: true });

  // Boot 2: even though vs.owner-stopped is empty on lead, ownerStopEventSeq > wakeSeq so boot replay discards it!
  const env2 = await bootEnv(t, { dir, home, turnCaps: { claude: 1 }, cleanup: false });
  env2.runner.recoverQueued();
  assert.equal(env2.sends.some((s) => s.id === lead.id && s.text.includes("pre-stop-queued-then-resumed")), false);
  assert.equal(env2.runner.queue.some((j) => j.id === lead.id), false);

  // On lead2, clear Stop and send a post-resume owner message -> the pre-Stop ownTurn wake must NOT resurrect ahead of it!
  await env2.backendA.updateLabelsIf(lead2.id, { labels: { [OWNER_STOPPED_LABEL]: "" }, ifLabels: { [OWNER_STOPPED_LABEL]: [stamp] } });
  await env2.backendA.sendAgentPrompt(lead2.id, "post-resume-owner-msg", { owner: true });
  await env2.waitForTurnStart(lead2.id);
  assert.equal(env2.sends.some((s) => s.id === lead2.id && s.text.includes("pre-stop-ownturn-wake")), false, "pre-Stop ownTurn wake must stay discarded");
  env2.activeTurns.get(lead2.id).finish();
});

test("rn-2f620f2cf8e9: dispatch (:3979) discards pre-Stop automated wakes under slot pressure even after owner resume clears Stop before slot frees", async (t) => {
  const env = await bootEnv(t, { turnCaps: { claude: 1 } });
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

  // Occupy the single turn slot.
  await backendA.sendAgentPrompt(holder.id, "occupy-slot", { owner: false });
  await waitForTurnStart(holder.id);

  // Queue both serverPing and bg-wake before Stop.
  const q1 = await backendA.sendAgentPrompt(lead.id, "pre-stop-dispatch-ping", { serverPing: true });
  assert.equal(q1?.queued, true);
  const q2 = runner.send(lead.id, "pre-stop-dispatch-bg", { origin: "bg-wake", yieldHolds: false });
  assert.equal(q2?.queued, true);

  // Stamp Stop marker WITHOUT calling cancel() (window between marker and cancel), then owner resumes BEFORE slot frees!
  const stamp = new Date().toISOString();
  await backendA.updateLabelsIf(lead.id, { labels: { [OWNER_STOPPED_LABEL]: stamp }, ifLabels: { [OWNER_STOPPED_LABEL]: [""] } });
  await backendA.updateLabelsIf(lead.id, { labels: { [OWNER_STOPPED_LABEL]: "" }, ifLabels: { [OWNER_STOPPED_LABEL]: [stamp] } });

  // Free slot -> _pump() invokes _deliverJob (:3979) -> pre-Stop wakes MUST be discarded even though Stop is now cleared!
  activeTurns.get(holder.id).finish();
  assert.equal(sends.some((s) => s.id === lead.id && s.text.includes("pre-stop-dispatch-")), false, "pre-Stop wakes must be discarded at dispatch even after resume");
  assert.equal(runner.queue.some((j) => j.id === lead.id), false);

  // Post-resume automated wake succeeds normally!
  await backendA.sendAgentPrompt(lead.id, "post-resume-dispatch-ping", { serverPing: true });
  await waitForTurnStart(lead.id);
  assert.equal(activeTurns.get(lead.id)?.text, "post-resume-dispatch-ping");
  activeTurns.get(lead.id).finish();
});

test("H1 (rn-3264ca14e9ed): durable Stop and sequence stay intact across pending async owner send, async undelivered, and process exit, then clear on confirmed delivery", async (t) => {
  const env = await bootEnv(t, { deferOwnerReceipt: true });
  const { runner, backendA, backendB, activeTurns, runs, pendingReceipts } = env;

  const lead = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  // Stamp durable Stop.
  await backendB.cancelAgent(lead.id, { owner: true });
  const stopSnap = (await backendB.fetchAgent(lead.id)).agent;
  const stopStamp = stopSnap.labels?.[OWNER_STOPPED_LABEL];
  const stopSeq = Number(stopSnap.labels?.[OWNER_ACTION_SEQ_LABEL]);
  assert.ok(stopStamp, "durable Stop must be stamped");
  assert.ok(stopSeq >= 1, "durable Stop sequence must be stamped");

  // 1) Ordered owner send dispatched to runner with unconfirmed async ownerReceipt.
  const resume1 = runner.beginOwnerAction(lead.id, "resume");
  assert.equal(resume1.seq, stopSeq + 1);
  runner.send(lead.id, "async-fail-resume", { owner: true, ownerActionSeq: resume1.seq });
  assert.equal(pendingReceipts.length, 1);
  const receipt1 = pendingReceipts[0].receipt;
  assert.equal(receipt1.pending(), true);

  // While pending (before ownerReceipt.settle): durable Stop & sequence MUST stay intact and automated wakes MUST stay refused.
  const whilePending = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(whilePending.labels?.[OWNER_STOPPED_LABEL], stopStamp, "durable Stop must stay set while ownerReceipt is pending");
  assert.equal(Number(whilePending.labels?.[OWNER_ACTION_SEQ_LABEL]), stopSeq, "durable sequence must not advance while ownerReceipt is pending");
  assert.throws(
    () => runner.send(lead.id, "wake-while-async-pending", { serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );
  assert.throws(
    () => runner.send(lead.id, "bg-wake-while-async-pending", { origin: "bg-wake", yieldHolds: false }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );

  // Async delivery fails (ownerReceipt.settle(false)) -> Stop & sequence stay intact, input is recorded undelivered.
  receipt1.settle(false);
  activeTurns.get(lead.id)?.finish();
  const afterAsyncFail = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(afterAsyncFail.labels?.[OWNER_STOPPED_LABEL], stopStamp, "async undelivered must preserve durable Stop");
  assert.equal(Number(afterAsyncFail.labels?.[OWNER_ACTION_SEQ_LABEL]), stopSeq, "async undelivered must preserve Stop sequence");
  assert.ok(
    runner.undeliveredOwnerInputs("vibesquad", "art").some((u) => u.agentId === lead.id && u.text === "async-fail-resume"),
    "async failed owner input must be recorded undelivered",
  );
  // Late spurious settle(true) after settle(false) must be ignored.
  receipt1.settle(true);
  assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stopStamp, "late settle(true) after settle(false) must not clear Stop");

  // 2) Intentional resume confirmed via ownerReceipt.settle(true) clears durable Stop, advances sequence, and allows wakes.
  const resume2 = runner.beginOwnerAction(lead.id, "resume");
  runner.send(lead.id, "confirmed-intentional-resume", { owner: true, ownerActionSeq: resume2.seq });
  assert.equal(pendingReceipts.length, 2);
  const receipt2 = pendingReceipts[1].receipt;
  assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stopStamp, "Stop still set until receipt2 settles true");
  receipt2.settle(true);

  const afterConfirm = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(afterConfirm.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "confirmed actual delivery must clear durable Stop");
  assert.equal(Number(afterConfirm.labels?.[OWNER_ACTION_SEQ_LABEL]), resume2.seq, "confirmed actual delivery must advance durable sequence");
  activeTurns.get(lead.id)?.finish();

  // Subsequent automated wake now succeeds cleanly.
  const wakeAck = await backendA.sendAgentPrompt(lead.id, "post-confirm-wake", { serverPing: true });
  assert.notEqual(wakeAck?.ok, false);
  activeTurns.get(lead.id)?.finish();

  // 3) Re-stop lead, then process exits (e.g. provider limit before acceptance) while ownerReceipt is pending -> Stop & sequence stay intact.
  await backendB.cancelAgent(lead.id, { owner: true });
  const stop2Snap = (await backendB.fetchAgent(lead.id)).agent;
  const stop2Stamp = stop2Snap.labels?.[OWNER_STOPPED_LABEL];
  const stop2Seq = Number(stop2Snap.labels?.[OWNER_ACTION_SEQ_LABEL]);
  assert.ok(stop2Stamp);
  assert.ok(stop2Seq > resume2.seq);

  const resume3 = runner.beginOwnerAction(lead.id, "resume");
  runner.send(lead.id, "async-exit-before-confirm", { owner: true, ownerActionSeq: resume3.seq });
  assert.equal(pendingReceipts.length, 3);
  const receipt3 = pendingReceipts[2].receipt;
  assert.equal(receipt3.pending(), true);
  runs.get(lead.id).onExit({ code: 1, error: "You've hit your limit" });
  const afterExit = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(afterExit.labels?.[OWNER_STOPPED_LABEL], stop2Stamp, "process exit before confirmation must preserve durable Stop");
  assert.equal(Number(afterExit.labels?.[OWNER_ACTION_SEQ_LABEL]), stop2Seq, "process exit before confirmation must preserve Stop sequence");
  assert.ok(
    runner.undeliveredOwnerInputs("vibesquad", "art").some((u) => u.agentId === lead.id && u.text === "async-exit-before-confirm"),
    "unconfirmed input on exit must be recorded undelivered",
  );
  assert.throws(
    () => runner.send(lead.id, "wake-after-exit-fail", { serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );
  // Late spurious settle(true) after _failOwnerInputs on exit must not clear Stop.
  receipt3.settle(true);
  assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stop2Stamp);
});

test("H1 (rn-3264ca14e9ed): restart while async owner send is unconfirmed preserves durable Stop and sequence, then allows intentional resume", async (t) => {
  const dir = tmp();
  const home = tmp();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  // Boot 1: stamp Stop, dispatch ordered owner send without confirming ownerReceipt, then crash/restart.
  const env1 = await bootEnv(t, { dir, home, deferOwnerReceipt: true, cleanup: false });
  const lead = await env1.backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  await env1.backendB.cancelAgent(lead.id, { owner: true });
  const stopSnap = (await env1.backendB.fetchAgent(lead.id)).agent;
  const stopStamp = stopSnap.labels?.[OWNER_STOPPED_LABEL];
  const stopSeq = Number(stopSnap.labels?.[OWNER_ACTION_SEQ_LABEL]);
  assert.ok(stopStamp);
  assert.ok(stopSeq >= 1);

  const pendingOrder = env1.runner.beginOwnerAction(lead.id, "resume");
  env1.runner.send(lead.id, "unconfirmed-before-restart", { owner: true, ownerActionSeq: pendingOrder.seq });
  assert.equal(env1.pendingReceipts.length, 1);
  assert.equal(env1.pendingReceipts[0].receipt.pending(), true);

  // Crash / restart before ownerReceipt settles.
  env1.close({ keepResumable: true });

  // Boot 2: fresh runner recovers -> unconfirmed input settles undelivered, durable Stop & sequence stay intact.
  const env2 = await bootEnv(t, { dir, home, deferOwnerReceipt: true, cleanup: false });
  env2.runner.recoverQueued();

  const afterBoot = (await env2.backendB.fetchAgent(lead.id)).agent;
  assert.equal(afterBoot.labels?.[OWNER_STOPPED_LABEL], stopStamp, "durable Stop must survive restart during unconfirmed async delivery");
  assert.equal(Number(afterBoot.labels?.[OWNER_ACTION_SEQ_LABEL]), stopSeq, "durable Stop sequence must survive restart during unconfirmed async delivery");
  assert.ok(
    env2.runner.undeliveredOwnerInputs("vibesquad", "art").some((u) => u.agentId === lead.id && u.text === "unconfirmed-before-restart"),
    "unconfirmed input must be recovered as undelivered after restart",
  );
  assert.throws(
    () => env2.runner.send(lead.id, "wake-after-restart", { serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );

  // Intentional resume after restart clears Stop once confirmed.
  const postBootResume = env2.runner.beginOwnerAction(lead.id, "resume");
  assert.ok(postBootResume.seq > stopSeq);
  env2.runner.send(lead.id, "resume-after-restart", { owner: true, ownerActionSeq: postBootResume.seq });
  assert.equal(env2.pendingReceipts.length, 1);
  env2.pendingReceipts[0].receipt.settle(true);
  const resumedSnap = (await env2.backendB.fetchAgent(lead.id)).agent;
  assert.equal(resumedSnap.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "confirmed resume after restart must clear Stop");
  assert.equal(Number(resumedSnap.labels?.[OWNER_ACTION_SEQ_LABEL]), postBootResume.seq);
  env2.activeTurns.get(lead.id)?.finish();
});

test("H1 (rn-3264ca14e9ed): later Stop wins over late ownerReceipt.settle(true), and overlapping success ordering stays monotonic", async (t) => {
  const env = await bootEnv(t, { deferOwnerReceipt: true });
  const { runner, backendA, backendB, activeTurns, pendingReceipts } = env;

  const lead = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  // Subcase 1: Later Stop arrives while earlier owner send is pending -> late settle(true) MUST NOT clear later Stop or regress sequence.
  await backendB.cancelAgent(lead.id, { owner: true });
  const stop1Snap = (await backendB.fetchAgent(lead.id)).agent;
  const stop1Seq = Number(stop1Snap.labels?.[OWNER_ACTION_SEQ_LABEL]);

  const staleResume = runner.beginOwnerAction(lead.id, "resume");
  runner.send(lead.id, "stale-pending-resume", { owner: true, ownerActionSeq: staleResume.seq });
  const staleReceipt = pendingReceipts.at(-1).receipt;
  assert.equal(staleReceipt.pending(), true);

  // Later Stop arrives while staleResume is still pending.
  const laterStop = runner.beginOwnerAction(lead.id, "stop");
  assert.ok(laterStop.seq > staleResume.seq);
  const laterStamp = "2027-01-01T10:15:00.000Z";
  const stamped = runner.updateLabelsIf(lead.id, {
    labels: { [OWNER_STOPPED_LABEL]: laterStamp },
    ifLabels: { [OWNER_STOPPED_LABEL]: [stop1Snap.labels[OWNER_STOPPED_LABEL]] },
    ownerAction: { kind: "stop", seq: laterStop.seq },
  });
  assert.equal(stamped.applied, true);
  runner.cancel(lead.id, "cancel", {}, { owner: true, ownerActionSeq: laterStop.seq });

  // Late confirmation of staleResume arrives AFTER later Stop -> MUST NOT clear later Stop or regress seq!
  staleReceipt.settle(true);
  const afterLateConfirm = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(afterLateConfirm.labels?.[OWNER_STOPPED_LABEL], laterStamp, "late settle(true) must never clear a later Stop");
  assert.equal(Number(afterLateConfirm.labels?.[OWNER_ACTION_SEQ_LABEL]), laterStop.seq, "late settle(true) must never regress sequence");
  assert.throws(
    () => runner.send(lead.id, "wake-after-later-stop", { serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );

  // Subcase 2: Out-of-order confirmations & failures: newer resume confirms first (clears Stop, sets seq=R2);
  // older pending resume then fails or confirms late without restoring Stop or regressing sequence.
  const r1 = runner.beginOwnerAction(lead.id, "resume");
  const r2 = runner.beginOwnerAction(lead.id, "resume");
  runner.send(lead.id, "overlap-resume-1", { owner: true, ownerActionSeq: r1.seq });
  const r1Receipt = pendingReceipts.at(-1).receipt;
  runner.send(lead.id, "overlap-resume-2", { owner: true, ownerActionSeq: r2.seq });
  const r2Receipt = pendingReceipts.at(-1).receipt;

  // Still stopped while both are pending.
  assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], laterStamp);

  // Newer r2 confirms first.
  r2Receipt.settle(true);
  let snap = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(snap.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "confirmed newer resume clears Stop");
  assert.equal(Number(snap.labels?.[OWNER_ACTION_SEQ_LABEL]), r2.seq);

  // Older r1 fails asynchronously -> must NOT restore Stop or regress sequence.
  r1Receipt.settle(false);
  snap = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(snap.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "older async failure must not restore Stop after newer confirmed resume");
  assert.equal(Number(snap.labels?.[OWNER_ACTION_SEQ_LABEL]), r2.seq);
  activeTurns.get(lead.id)?.finish();

  // Subcase 3: Earlier in-flight Stop (seq=S) vs later pending resume (seq=R): Stop stamps while R is pending,
  // then R confirms -> clears Stop and advances sequence; and late older R_old settle(true) never regresses seq.
  const sInFlight = runner.beginOwnerAction(lead.id, "stop");
  const rOlder = runner.beginOwnerAction(lead.id, "resume");
  const rNewer = runner.beginOwnerAction(lead.id, "resume");

  runner.send(lead.id, "ordered-r-older", { owner: true, ownerActionSeq: rOlder.seq });
  const rOlderReceipt = pendingReceipts.at(-1).receipt;
  runner.send(lead.id, "ordered-r-newer", { owner: true, ownerActionSeq: rNewer.seq });
  const rNewerReceipt = pendingReceipts.at(-1).receipt;

  // Earlier Stop lands while rOlder and rNewer are still unconfirmed -> NOT superseded yet!
  const sStamp = "2027-01-01T10:16:00.000Z";
  const sApplied = runner.updateLabelsIf(lead.id, {
    labels: { [OWNER_STOPPED_LABEL]: sStamp },
    ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
    ownerAction: { kind: "stop", seq: sInFlight.seq },
  });
  assert.equal(sApplied.applied, true, "earlier Stop must not be superseded by unconfirmed pending resume");
  assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], sStamp);

  // Newer resume confirms -> clears earlier Stop and advances durable seq to rNewer.seq.
  rNewerReceipt.settle(true);
  snap = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(snap.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "confirmed later resume clears earlier Stop");
  assert.equal(Number(snap.labels?.[OWNER_ACTION_SEQ_LABEL]), rNewer.seq);

  // Older resume confirms late -> sequence stays monotonic at rNewer.seq!
  rOlderReceipt.settle(true);
  snap = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(snap.labels?.[OWNER_STOPPED_LABEL] ?? "", "");
  assert.equal(Number(snap.labels?.[OWNER_ACTION_SEQ_LABEL]), rNewer.seq, "late older confirmation must not regress sequence");
  activeTurns.get(lead.id)?.finish();
});

async function ownerComposerPost(backend, id, action, body = {}) {
  const out = { status: null, body: null };
  await handleRunnerApi(
    { url: `/__vibesquad/runner/agents/${encodeURIComponent(id)}/${action}`, method: "POST", headers: {} },
    {},
    {
      readBody: async () => body,
      sendJson: (_res, status, payload) => {
        out.status = status;
        out.body = payload;
      },
      backend,
      caller: { kind: "owner" },
    },
  );
  return out;
}

test("H1 (rn-04785d96ee6a): real owner composer through backend+runner keeps durable Stop and resume seq across unqueued pending, delayed failure, and confirmed success", async (t) => {
  const env = await bootEnv(t, { deferOwnerReceipt: true });
  const { runner, backendA, backendB, rcA, activeTurns, pendingReceipts } = env;

  const lead = await backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  // Track any premature labels-if Stop clear from backendA during composer send.
  const prematureClearCalls = [];
  wrapClientRequests(rcA, async (orig, method, route, body, opts) => {
    if (method === "POST" && route.endsWith("/labels-if") && body?.labels?.[OWNER_STOPPED_LABEL] === "") {
      prematureClearCalls.push({ route, body });
    }
    return orig(method, route, body, opts);
  });

  // Owner presses Stop via real composer cancel route.
  const stopRes = await ownerComposerPost(backendB, lead.id, "cancel", {});
  assert.equal(stopRes.status, 200);
  const stopSnap = (await backendB.fetchAgent(lead.id)).agent;
  const stopStamp = stopSnap.labels?.[OWNER_STOPPED_LABEL];
  const stopSeq = Number(stopSnap.labels?.[OWNER_ACTION_SEQ_LABEL]);
  assert.ok(stopStamp, "durable Stop must be stamped");
  assert.ok(stopSeq >= 1, "durable Stop sequence must be stamped");

  // 1) Owner sends via real composer (unqueued acceptance, deferred ownerReceipt).
  const sendRes1 = await ownerComposerPost(backendA, lead.id, "input", { text: "composer-delayed-fail" });
  assert.equal(sendRes1.status, 200);
  assert.equal(sendRes1.body?.ok, true);
  assert.equal(prematureClearCalls.length, 0, "composer send must never pre-clear durable Stop via labels-if");
  assert.equal(pendingReceipts.length, 1);
  const receipt1 = pendingReceipts[0].receipt;
  assert.equal(receipt1.pending(), true);

  // While pending (unqueued acceptance, before confirmation): durable Stop, seq, backend resume order, and automated wake guards stay intact!
  const whilePending = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(whilePending.labels?.[OWNER_STOPPED_LABEL], stopStamp, "durable Stop must stay set on unqueued acceptance before confirmation");
  assert.equal(Number(whilePending.labels?.[OWNER_ACTION_SEQ_LABEL]), stopSeq, "durable sequence must not advance before confirmation");
  assert.equal(backendA._hasLaterOwnerResume(lead.id, stopSeq), false, "backend must not advance resume seq before confirmation");
  await assert.rejects(
    () => backendA.sendAgentPrompt(lead.id, "server-ping-while-composer-pending", { serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );
  assert.throws(
    () => runner.send(lead.id, "bg-wake-while-composer-pending", { origin: "bg-wake", yieldHolds: false }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );

  // Delayed failure -> Stop, sequence, and automated wake guards stay intact; input recorded undelivered.
  receipt1.settle(false);
  activeTurns.get(lead.id)?.finish();
  const afterFail = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(afterFail.labels?.[OWNER_STOPPED_LABEL], stopStamp, "delayed failure must preserve durable Stop");
  assert.equal(Number(afterFail.labels?.[OWNER_ACTION_SEQ_LABEL]), stopSeq, "delayed failure must preserve Stop sequence");
  assert.equal(backendA._hasLaterOwnerResume(lead.id, stopSeq), false, "delayed failure must not advance backend resume seq");
  assert.ok(
    runner.undeliveredOwnerInputs("vibesquad", "art").some((u) => u.agentId === lead.id && u.text === "composer-delayed-fail"),
    "delayed composer failure must be recorded undelivered",
  );
  await assert.rejects(
    () => backendA.sendAgentPrompt(lead.id, "server-ping-after-composer-fail", { serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );

  // 2) Confirmed composer send clears durable Stop, advances sequence, and re-enables automated wakes.
  const sendRes2 = await ownerComposerPost(backendA, lead.id, "input", { text: "composer-confirmed-ok" });
  assert.equal(sendRes2.status, 200);
  assert.equal(prematureClearCalls.length, 0);
  const receipt2 = pendingReceipts[1].receipt;
  assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stopStamp, "still stopped until receipt2 confirms");
  receipt2.settle(true);

  const afterConfirm = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(afterConfirm.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "confirmed composer delivery must clear durable Stop");
  assert.ok(Number(afterConfirm.labels?.[OWNER_ACTION_SEQ_LABEL]) > stopSeq, "confirmed composer delivery must advance durable sequence");
  activeTurns.get(lead.id)?.finish();

  const wakeAck = await backendA.sendAgentPrompt(lead.id, "post-confirm-server-ping", { serverPing: true });
  assert.notEqual(wakeAck?.ok, false);
  activeTurns.get(lead.id)?.finish();
});

test("H1 (rn-04785d96ee6a): real owner composer queued path keeps durable Stop and resume seq intact across queueing, slot release, delayed failure, and confirmed delivery", async (t) => {
  const env = await bootEnv(t, { turnCaps: { claude: 1 }, deferOwnerReceipt: true });
  const { runner, backendA, backendB, rcA, activeTurns, pendingReceipts, waitForTurnStart } = env;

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

  const prematureClearCalls = [];
  wrapClientRequests(rcA, async (orig, method, route, body, opts) => {
    if (method === "POST" && route.endsWith("/labels-if") && body?.labels?.[OWNER_STOPPED_LABEL] === "") {
      prematureClearCalls.push({ route, body });
    }
    return orig(method, route, body, opts);
  });

  // Stamp durable Stop on lead.
  await backendB.cancelAgent(lead.id, { owner: true });
  const stopSnap = (await backendB.fetchAgent(lead.id)).agent;
  const stopStamp = stopSnap.labels?.[OWNER_STOPPED_LABEL];
  const stopSeq = Number(stopSnap.labels?.[OWNER_ACTION_SEQ_LABEL]);
  assert.ok(stopStamp);

  // Saturate turn cap + owner over-cap slots so composer send queues.
  await backendA.sendAgentPrompt(holder.id, "hold-base", { owner: false });
  await waitForTurnStart(holder.id);
  const extras = [];
  for (let i = 0; i < 2; i++) {
    const a = await backendA.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: `extra-q-${i}`, modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "worker" },
      env: {},
    });
    await backendA.sendAgentPrompt(a.id, `hold-owner-q-${i}`, { owner: true });
    await waitForTurnStart(a.id);
    extras.push(a);
  }

  // Send via real composer -> queued!
  const qRes = await ownerComposerPost(backendA, lead.id, "input", { text: "composer-queued-fail" });
  assert.equal(qRes.status, 200);
  assert.equal(qRes.body?.queued, true, "composer send must queue under slot pressure");
  assert.equal(prematureClearCalls.length, 0, "queued composer send must never call labels-if to clear Stop");

  // While queued: durable Stop, seq, backend resume order, and automated wake guards stay intact.
  const whileQueued = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(whileQueued.labels?.[OWNER_STOPPED_LABEL], stopStamp);
  assert.equal(Number(whileQueued.labels?.[OWNER_ACTION_SEQ_LABEL]), stopSeq);
  assert.equal(backendA._hasLaterOwnerResume(lead.id, stopSeq), false);
  await assert.rejects(
    () => backendA.sendAgentPrompt(lead.id, "ping-while-composer-queued", { serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );

  // Free slots -> pumped to adapter, receipt still pending -> Stop STILL intact until receipt settles!
  activeTurns.get(holder.id).finish();
  for (const a of extras) activeTurns.get(a.id).finish();
  await waitForTurnStart(lead.id);
  const failReceipt = pendingReceipts.find((r) => r.id === lead.id && r.text === "composer-queued-fail")?.receipt;
  assert.ok(failReceipt && failReceipt.pending(), "pumped composer send must await ownerReceipt confirmation");
  assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stopStamp, "Stop stays set until pumped receipt confirms");
  assert.equal(Number((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_ACTION_SEQ_LABEL]), stopSeq);

  // Delayed failure after pump -> Stop, seq, and automated wake guards stay intact.
  failReceipt.settle(false);
  activeTurns.get(lead.id)?.finish();
  assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stopStamp, "queued delayed failure must preserve Stop");
  assert.equal(Number((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_ACTION_SEQ_LABEL]), stopSeq, "queued delayed failure must preserve seq");
  assert.equal(backendA._hasLaterOwnerResume(lead.id, stopSeq), false);
  await assert.rejects(
    () => backendA.sendAgentPrompt(lead.id, "ping-after-queued-delayed-fail", { serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );

  // Direct backend.sendAgentPrompt owner path (unqueued pending -> confirmed) also never pre-clears and confirms only on receipt.
  const directRes = await backendA.sendAgentPrompt(lead.id, "direct-backend-confirmed", { owner: true });
  assert.equal(directRes?.ownerDeliveryConfirmed, false, "unconfirmed direct owner send must report ownerDeliveryConfirmed: false");
  assert.equal(prematureClearCalls.length, 0, "direct owner send must never pre-clear durable Stop via labels-if");
  assert.equal(backendA._hasLaterOwnerResume(lead.id, stopSeq), false, "unconfirmed direct owner send must not advance backend resume seq");
  assert.equal((await backendB.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stopStamp);

  const okReceipt = pendingReceipts.find((r) => r.id === lead.id && r.text === "direct-backend-confirmed")?.receipt;
  assert.ok(okReceipt && okReceipt.pending());
  okReceipt.settle(true);
  const afterConfirm = (await backendB.fetchAgent(lead.id)).agent;
  assert.equal(afterConfirm.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "confirmed direct owner send clears Stop");
  assert.ok(Number(afterConfirm.labels?.[OWNER_ACTION_SEQ_LABEL]) > stopSeq);
  activeTurns.get(lead.id)?.finish();
});

test("H1 (rn-04785d96ee6a): real owner composer restart while pending and newer Stop while pending preserve durable Stop and automated wake guards", async (t) => {
  const dir = tmp();
  const home = tmp();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  // 1) Restart while composer send is pending (unconfirmed).
  const env1 = await bootEnv(t, { dir, home, deferOwnerReceipt: true, cleanup: false });
  const lead = await env1.backendA.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  await ownerComposerPost(env1.backendB, lead.id, "cancel", {});
  const stopSnap = (await env1.backendB.fetchAgent(lead.id)).agent;
  const stopStamp = stopSnap.labels?.[OWNER_STOPPED_LABEL];
  const stopSeq = Number(stopSnap.labels?.[OWNER_ACTION_SEQ_LABEL]);
  assert.ok(stopStamp);

  const pendingSend = await ownerComposerPost(env1.backendA, lead.id, "input", { text: "composer-pending-before-restart" });
  assert.equal(pendingSend.status, 200);
  assert.equal(env1.pendingReceipts.length, 1);
  assert.equal(env1.pendingReceipts[0].receipt.pending(), true);

  // Crash/restart runner before receipt settles.
  env1.close({ keepResumable: true });

  const env2 = await bootEnv(t, { dir, home, deferOwnerReceipt: true, cleanup: false });
  env2.runner.recoverQueued();

  const afterRestart = (await env2.backendB.fetchAgent(lead.id)).agent;
  assert.equal(afterRestart.labels?.[OWNER_STOPPED_LABEL], stopStamp, "durable Stop must survive restart during pending composer send");
  assert.equal(Number(afterRestart.labels?.[OWNER_ACTION_SEQ_LABEL]), stopSeq, "durable sequence must survive restart during pending composer send");
  assert.ok(
    env2.runner.undeliveredOwnerInputs("vibesquad", "art").some((u) => u.agentId === lead.id && u.text === "composer-pending-before-restart"),
    "unconfirmed composer input must recover as undelivered after restart",
  );
  await assert.rejects(
    () => env2.backendA.sendAgentPrompt(lead.id, "ping-after-composer-restart", { serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );
  assert.throws(
    () => env2.runner.send(lead.id, "bg-wake-after-composer-restart", { origin: "bg-wake", yieldHolds: false }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );

  // 2) Newer Stop arrives while composer send is pending -> late settle(true) must NOT clear newer Stop or regress seq.
  const staleSend = await ownerComposerPost(env2.backendA, lead.id, "input", { text: "composer-superseded-by-newer-stop" });
  assert.equal(staleSend.status, 200);
  const staleReceipt = env2.pendingReceipts.at(-1).receipt;
  assert.equal(staleReceipt.pending(), true);

  const newerStopRes = await ownerComposerPost(env2.backendB, lead.id, "cancel", {});
  assert.equal(newerStopRes.status, 200);
  const newerStopSnap = (await env2.backendB.fetchAgent(lead.id)).agent;
  const newerStopStamp = newerStopSnap.labels?.[OWNER_STOPPED_LABEL];
  const newerStopSeq = Number(newerStopSnap.labels?.[OWNER_ACTION_SEQ_LABEL]);
  assert.ok(newerStopStamp);
  assert.ok(newerStopSeq > stopSeq);

  // Late confirmation of stale composer send arrives AFTER newer Stop -> must be ignored!
  staleReceipt.settle(true);
  const afterLateSettle = (await env2.backendB.fetchAgent(lead.id)).agent;
  assert.equal(afterLateSettle.labels?.[OWNER_STOPPED_LABEL], newerStopStamp, "late receipt settle(true) must never clear newer Stop");
  assert.equal(Number(afterLateSettle.labels?.[OWNER_ACTION_SEQ_LABEL]), newerStopSeq, "late receipt settle(true) must never regress sequence");
  await assert.rejects(
    () => env2.backendA.sendAgentPrompt(lead.id, "ping-after-newer-stop", { serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );
});
