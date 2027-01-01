import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner, OWNER_STOPPED_LABEL } from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";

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

function controllableAdapter({ autoFinishInitial = true, onSend } = {}) {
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
    start({ id, emit, resume }) {
      emit("session", { sessionId: resume ?? `sess-${id}` });
      return {
        send(text, opts) {
          if (onSend) {
            const override = onSend({ id, text, opts });
            if (override === false) return false;
          }
          sends.push({ id, text });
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

async function bootEnv(t, { dir = tmp(), home = tmp(), turnCaps, autoFinishInitial = true, onSend, cleanup = true } = {}) {
  const ctl = controllableAdapter({ autoFinishInitial, onSend });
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
