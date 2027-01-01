import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Runner,
  OWNER_STOPPED_LABEL,
  bgWakeText,
  bgForcedText,
  bgWakeRelayText,
} from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { acquireWorktreeRunLock } from "../runner/lock.mjs";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "vs-stop-bgwake-"));
const TOKEN = "stop-bgwake-test-token";
const SHELL = [{ pid: 9123, name: "bash", cmd: "eval 'node --test test/runner-bg-wake.test.mjs'" }];
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await tick(10);
  }
};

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

function controllableBgAdapter({ autoFinishInitial = true } = {}) {
  const sends = [];
  const kills = [];
  const activeTurns = new Map();
  const turnStartedWaiters = new Map();
  let nextPid = 5000;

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
      const pid = nextPid++;
      emit("session", { sessionId: resume ?? `sess-${id}` });
      return {
        pid,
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
          activeTurns.get(id)?.cancel();
        },
        kill() {
          kills.push(id);
          activeTurns.get(id)?.cancel();
        },
      };
    },
  };

  return { adapter, sends, kills, activeTurns, waitForTurnStart };
}

async function bootEnv(t, { turnCaps, parkGraceMs = 15, parkHoldPollMs = 15, parkHoldMaxMs = 60_000, bgWakeRetryMs = 500, autoFinishInitial = true } = {}) {
  const ctl = controllableBgAdapter({ autoFinishInitial });
  const workByPid = new Map();
  const dir = tmp();
  const home = tmp();
  const runner = new Runner({
    dir,
    adapters: { claude: ctl.adapter },
    bgProbe: async (pid) => workByPid.get(pid) ?? [],
    parkGraceMs,
    parkHoldPollMs,
    parkHoldMaxMs,
    bgWakeRetryMs,
    ...(turnCaps ? { turnCaps } : {}),
  });
  const server = createServer(runner, { token: TOKEN });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  writeDiscovery(home, { port, token: TOKEN });

  const rc = new RunnerClient({ home, env: {} });
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "", hooks: false });

  t.after(() => {
    runner.shutdown();
    server.close();
    server.closeAllConnections?.();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  return { runner, server, port, dir, home, rc, backend, workByPid, ...ctl };
}

const types = (runner, id) => runner.timeline(id).map((e) => e.type);
const errors = (runner, id) => runner.timeline(id).filter((e) => e.type === "error");

test("idea-4781: durable owner Stop suppresses background completion wake, retains running work until exit, parks cleanly, and preserves normal bg-wake after owner resume", async (t) => {
  const env = await bootEnv(t);
  const { runner, backend, sends, activeTurns, waitForTurnStart, workByPid } = env;

  const lead = await backend.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  // Start a turn that leaves background work running when it ends.
  await backend.sendAgentPrompt(lead.id, "run-bg-work", { owner: true });
  await waitForTurnStart(lead.id);
  const pid1 = runner.live.get(lead.id).handle.pid;
  workByPid.set(pid1, SHELL);
  activeTurns.get(lead.id).finish();

  await until(() => types(runner, lead.id).includes("park-held"));
  assert.equal(runner.live.has(lead.id), true, "lead is held live while background work runs");

  // Owner presses Stop while background work is still running.
  await backend.cancelAgent(lead.id, { owner: true });
  assert.ok((await backend.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], "vs.owner-stopped must be stamped");

  // Running background work is NOT killed prematurely (retains results while running).
  await tick(45);
  assert.equal(runner.live.has(lead.id), true, "running background work must not be prematurely killed by Stop");
  assert.equal(runner.live.get(lead.id).heldWork, null, "stale pre-Stop heldWork must be cleared");

  // Background work exits -> lead parks cleanly with NO bg-wake and NO error.
  const sendsBeforeExit = sends.filter((s) => s.id === lead.id).length;
  workByPid.delete(pid1);
  await until(() => runner.status(lead.id).status === "parked");
  await tick(40);
  assert.equal(sends.filter((s) => s.id === lead.id).length, sendsBeforeExit, "stopped lead must not wake on background completion");
  assert.equal(types(runner, lead.id).includes("bg-wake"), false, "no bg-wake event logged for stopped lead");
  assert.deepEqual(errors(runner, lead.id), [], "suppressing bg-wake on Stop must not log an error");

  // Owner explicitly resumes lead -> starts NEW background work -> normal bg-wake works again!
  await backend.sendAgentPrompt(lead.id, "owner-resume-and-run-new-bg", { owner: true });
  await waitForTurnStart(lead.id);
  assert.equal((await backend.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "owner resume clears vs.owner-stopped");
  const pid2 = runner.live.get(lead.id).handle.pid;
  workByPid.set(pid2, SHELL);
  activeTurns.get(lead.id).finish();

  await until(() => types(runner, lead.id).filter((x) => x === "park-held").length === 2);
  workByPid.delete(pid2);
  await until(() => sends.some((s) => s.id === lead.id && s.text === bgWakeText(SHELL)));
  assert.equal(types(runner, lead.id).filter((x) => x === "bg-wake").length, 1, "post-resume background completion wakes normally once");
  activeTurns.get(lead.id)?.finish();
});

test("idea-4781: durable owner Stop suppresses forced-park wakes and invalidates delayed retry timers even across later resume", async (t) => {
  // Case A: Already owner-stopped when max hold expires -> park-forced logs, NO _forcedWake fires.
  {
    const env = await bootEnv(t, { parkGraceMs: 0, parkHoldPollMs: 15, parkHoldMaxMs: 50 });
    const { runner, backend, sends, activeTurns, waitForTurnStart, workByPid } = env;

    const lead = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });

    await backend.sendAgentPrompt(lead.id, "long-bg", { owner: true });
    await waitForTurnStart(lead.id);
    workByPid.set(runner.live.get(lead.id).handle.pid, SHELL);
    activeTurns.get(lead.id).finish();
    await until(() => types(runner, lead.id).includes("park-held"));

    await backend.cancelAgent(lead.id, { owner: true });
    const sendsBefore = sends.filter((s) => s.id === lead.id).length;

    await until(() => types(runner, lead.id).includes("park-forced"));
    await tick(60);
    assert.equal(sends.filter((s) => s.id === lead.id).length, sendsBefore, "stopped lead must not receive forced-park wake");
    assert.equal(types(runner, lead.id).includes("bg-wake"), false, "no bg-wake event on stopped forced-park");
    assert.deepEqual(errors(runner, lead.id), []);
  }

  // Case B: Delayed retrying _forcedWake (held on WORKTREE_CLEANUP_BUSY) is cancelled by Stop and NEVER fires even after later resume.
  {
    const env = await bootEnv(t, { parkGraceMs: 0, parkHoldPollMs: 15, parkHoldMaxMs: 50, bgWakeRetryMs: 1000 });
    const { runner, backend, sends, activeTurns, waitForTurnStart, workByPid } = env;

    let releaseLock = null;
    const origAppend = runner.store.append.bind(runner.store);
    runner.store.append = (id, type, data) => {
      const r = origAppend(id, type, data);
      if (type === "park-forced") {
        releaseLock ??= acquireWorktreeRunLock(runner.worktreeRunLockDir);
      }
      return r;
    };
    t.after(() => { releaseLock?.(); });

    const lead = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });

    await backend.sendAgentPrompt(lead.id, "long-bg-retry", { owner: true });
    await waitForTurnStart(lead.id);
    workByPid.set(runner.live.get(lead.id).handle.pid, SHELL);
    activeTurns.get(lead.id).finish();

    await until(() => types(runner, lead.id).includes("park-forced"));
    await until(() => runner._bgWakeTimers.has(lead.id));

    // Owner stops lead while retry timer is armed -> timer cleared & wakeGen bumped.
    await backend.cancelAgent(lead.id, { owner: true });
    assert.equal(runner._bgWakeTimers.has(lead.id), false, "owner Stop must clear pending _bgWakeTimers");

    // Release lock and clear Stop (simulating later resume) -> stale pre-Stop forced-park wake must NEVER fire!
    releaseLock?.();
    releaseLock = null;
    await backend.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: "" },
      ifLabels: { [OWNER_STOPPED_LABEL]: [(await backend.fetchAgent(lead.id)).agent.labels[OWNER_STOPPED_LABEL]] },
    });

    await tick(320);
    assert.equal(
      sends.some((s) => s.id === lead.id && s.text.includes("was stopped")),
      false,
      "stale retrying forced-park wake must never fire after Stop + later resume",
    );
  }
});

test("idea-4781: retired lead background completion relay checks actual target (suppressed when successor is owner-stopped, delivered when successor is active)", async (t) => {
  // Case A: Live successor is owner-stopped -> retired predecessor's background completion relay is suppressed!
  {
    const env = await bootEnv(t, { parkGraceMs: 10, parkHoldPollMs: 15 });
    const { runner, backend, sends, activeTurns, waitForTurnStart, workByPid } = env;

    const pred = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    const succ = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art2 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "2" },
      env: {},
    });

    // pred runs a turn leaving background work held.
    await backend.sendAgentPrompt(pred.id, "pred-bg-task", { owner: true });
    await waitForTurnStart(pred.id);
    const predPid = runner.live.get(pred.id).handle.pid;
    workByPid.set(predPid, SHELL);
    activeTurns.get(pred.id).finish();
    await until(() => types(runner, pred.id).includes("park-held"));

    // Retire pred -> succ, and owner-stop succ (the actual relay target).
    runner.updateMeta(pred.id, {
      title: "(old) ★ Art1 · lead",
      labels: { role: "former-lead", "handoff-successor": succ.id },
    });
    await backend.cancelAgent(succ.id, { owner: true });
    assert.ok((await backend.fetchAgent(succ.id)).agent.labels?.[OWNER_STOPPED_LABEL]);

    const succSendsBefore = sends.filter((s) => s.id === succ.id).length;

    // pred's background work finishes -> relay to stopped succ must be suppressed, pred parks cleanly.
    workByPid.delete(predPid);
    await until(() => runner.status(pred.id).status === "parked");
    await tick(40);

    assert.equal(sends.filter((s) => s.id === succ.id).length, succSendsBefore, "owner-stopped successor must not receive relayed bg-wake");
    assert.equal(types(runner, pred.id).includes("bg-wake"), false, "no bg-wake relay logged when actual target is owner-stopped");
    assert.deepEqual(errors(runner, pred.id), [], "suppressed relay must not log error");
  }

  // Case B: Live successor is NOT stopped -> retired predecessor's background completion relay still delivers normally!
  {
    const env = await bootEnv(t, { parkGraceMs: 10, parkHoldPollMs: 15 });
    const { runner, backend, sends, activeTurns, waitForTurnStart, workByPid } = env;

    const pred = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    const succ = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art2 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "2" },
      env: {},
    });

    await backend.sendAgentPrompt(pred.id, "pred-bg-task", { owner: true });
    await waitForTurnStart(pred.id);
    const predPid = runner.live.get(pred.id).handle.pid;
    workByPid.set(predPid, SHELL);
    activeTurns.get(pred.id).finish();
    await until(() => types(runner, pred.id).includes("park-held"));

    runner.updateMeta(pred.id, {
      title: "(old) ★ Art1 · lead",
      labels: { role: "former-lead", "handoff-successor": succ.id },
    });

    workByPid.delete(predPid);
    const expectedRelay = bgWakeRelayText(pred.id, SHELL, "(old) ★ Art1 · lead");
    await until(() => sends.some((s) => s.id === succ.id && s.text === expectedRelay));
    activeTurns.get(succ.id)?.finish();
  }
});

test("idea-4781: admission, coalescing isolation, cancel purge, and queued dispatch enforce Stop for bg-wake while preserving authenticated direct sends and unrelated jobs", async (t) => {
  // 1) Admission check: origin:'bg-wake' and serverPing:true both rejected 409 OWNER_STOPPED; authenticated direct send preserved.
  {
    const env = await bootEnv(t);
    const { runner, backend, port, sends, activeTurns, waitForTurnStart } = env;

    const lead = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    const buddy = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "Buddy · art", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "brainstorm", ord: "1" },
      env: {},
    });

    await backend.cancelAgent(lead.id, { owner: true });

    assert.throws(
      () => runner.send(lead.id, bgWakeText(SHELL), { origin: "bg-wake" }),
      (err) => err?.code === "OWNER_STOPPED" && err?.status === 409 && err?.ownerStopped === true,
      "bg-wake must be refused at runner admission when target is owner-stopped",
    );
    assert.throws(
      () => runner.send(lead.id, "server ping wake", { serverPing: true }),
      (err) => err?.code === "OWNER_STOPPED" && err?.status === 409 && err?.ownerStopped === true,
      "existing serverPing guard must be preserved",
    );

    // Intentional authenticated direct send from buddy (same team/lane) is STILL allowed!
    const buddyToken = runner.tokensById.get(buddy.id);
    const res = await fetch(`http://127.0.0.1:${port}/agents/${encodeURIComponent(lead.id)}/input`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vs-agent-id": buddy.id,
        "x-vs-agent-token": buddyToken,
      },
      body: JSON.stringify({ text: "direct-buddy-message" }),
    });
    assert.equal(res.status, 202, "intentional authenticated direct send must still be admitted");
    await waitForTurnStart(lead.id);
    assert.equal(activeTurns.get(lead.id)?.text, "direct-buddy-message");
    assert.equal(sends.some((s) => s.id === lead.id && s.text === "direct-buddy-message"), true);
    activeTurns.get(lead.id).finish();
  }

  // 2) Coalescing isolation + cancel purge: queued bg-wake never coalesces with direct send (in either order);
  //    owner Stop drops only the bg-wake, keeping both the direct send on lead and unrelated work on other.
  {
    const env = await bootEnv(t, { turnCaps: { claude: 1 } });
    const { runner, backend, sends, activeTurns, waitForTurnStart } = env;

    const holder = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
      env: {},
    });
    const lead = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    const buddy = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "Buddy · art", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "brainstorm", ord: "1" },
      env: {},
    });
    const other = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "other-worker", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "worker", "vs.parent": holder.id },
      env: {},
    });

    // Occupy the single claude turn slot.
    await backend.sendAgentPrompt(holder.id, "occupy-slot", { owner: false });
    await waitForTurnStart(holder.id);

    // Queue: bg-wake -> direct send -> bg-wake on lead, plus unrelated job on other.
    runner.send(lead.id, bgWakeText(SHELL), { origin: "bg-wake" });
    runner.send(lead.id, "direct-send-must-survive", { senderId: buddy.id });
    runner.send(lead.id, bgForcedText(SHELL, 5000, "max"), { origin: "bg-wake" });
    runner.send(other.id, "unrelated-other-job", { senderId: holder.id });

    const leadJobsBefore = runner.queue.filter((j) => j.id === lead.id);
    assert.equal(leadJobsBefore.length, 3, "bg-wake must never coalesce with direct send in either order");
    assert.equal(leadJobsBefore[0].bgWake, true);
    assert.equal(leadJobsBefore[1].bgWake, undefined);
    assert.equal(leadJobsBefore[2].bgWake, true);

    // Owner stops lead -> purges BOTH bg-wake jobs, keeps direct send on lead AND unrelated job on other.
    await backend.cancelAgent(lead.id, { owner: true });

    const leadJobsAfter = runner.queue.filter((j) => j.id === lead.id);
    assert.equal(leadJobsAfter.length, 1, "only bg-wake jobs should be dropped; direct send preserved");
    assert.equal(leadJobsAfter[0].text, "direct-send-must-survive");
    assert.equal(runner.queue.some((j) => j.id === other.id && j.text === "unrelated-other-job"), true);

    // Free slot -> direct send on lead and unrelated job on other both execute; neither bg-wake executes!
    activeTurns.get(holder.id).finish();
    await waitForTurnStart(lead.id);
    assert.equal(activeTurns.get(lead.id)?.text, "direct-send-must-survive");
    activeTurns.get(lead.id).finish();

    await waitForTurnStart(other.id);
    assert.equal(activeTurns.get(other.id)?.text, "unrelated-other-job");
    activeTurns.get(other.id).finish();

    assert.equal(sends.some((s) => s.id === lead.id && s.text === bgWakeText(SHELL)), false);
    assert.equal(sends.some((s) => s.id === lead.id && s.text === bgForcedText(SHELL, 5000, "max")), false);
  }

  // 3) Dispatch-time enforcement (_deliverJob): queued relayed bg-wake is dropped when durable Stop lands before /cancel.
  {
    const env = await bootEnv(t, { turnCaps: { claude: 1 } });
    const { runner, backend, sends, activeTurns, waitForTurnStart } = env;

    const holder = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
      env: {},
    });
    const pred = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "former-lead", ord: "1" },
      env: {},
    });
    const succ = await backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art2 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "2" },
      env: {},
    });

    await backend.sendAgentPrompt(holder.id, "occupy-slot", { owner: false });
    await waitForTurnStart(holder.id);

    const relayText = bgWakeRelayText(pred.id, SHELL, "★ Art1 · lead");
    runner.send(succ.id, relayText, { origin: "bg-wake", backgroundFrom: pred.id });
    assert.equal(runner.queue.some((j) => j.id === succ.id && j.bgWake === true), true);

    // Stamp durable vs.owner-stopped directly WITHOUT calling cancel (simulating window before /cancel).
    const applied = await backend.updateLabelsIf(succ.id, {
      labels: { [OWNER_STOPPED_LABEL]: new Date().toISOString() },
      ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
    });
    assert.equal(applied?.applied, true);

    // Free slot -> _deliverJob drops the queued relayed bg-wake and restores status!
    activeTurns.get(holder.id).finish();
    assert.equal(sends.some((s) => s.id === succ.id && s.text === relayText), false, "queued relayed bg-wake must be dropped at dispatch when owner-stopped");
    assert.equal(runner.queue.some((j) => j.id === succ.id), false);
    assert.notEqual((await backend.fetchAgent(succ.id)).agent.status, "queued");
  }
});

test("idea-4781: stale heldWork in post-exit grace window is cleared on Stop and never wakes even if Stop is cleared before timer fires", async (t) => {
  const env = await bootEnv(t, { parkGraceMs: 120, parkHoldPollMs: 15 });
  const { runner, backend, sends, activeTurns, waitForTurnStart, workByPid } = env;

  const lead = await backend.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });

  await backend.sendAgentPrompt(lead.id, "short-bg", { owner: true });
  await waitForTurnStart(lead.id);
  const pid = runner.live.get(lead.id).handle.pid;
  workByPid.set(pid, SHELL);
  activeTurns.get(lead.id).finish();

  await until(() => types(runner, lead.id).includes("park-held"));

  // Work exits -> heldSince becomes null, heldWork is still set during the 120ms post-exit grace window.
  workByPid.delete(pid);
  await until(() => runner.live.get(lead.id)?.heldSince === null && Boolean(runner.live.get(lead.id)?.heldWork));

  // Durable Stop lands during the grace window -> clears heldWork immediately.
  const stopStamp = new Date().toISOString();
  await backend.updateLabelsIf(lead.id, {
    labels: { [OWNER_STOPPED_LABEL]: stopStamp },
    ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
  });
  assert.equal(runner.live.get(lead.id)?.heldWork, null, "heldWork must be cleared immediately on Stop");
  assert.equal(runner._wakeOwed(runner.live.get(lead.id)), false, "stopped lead must not report wakeOwed after heldWork cleared");

  // Even if Stop is cleared before the grace timer fires, the stale pre-Stop wake never triggers!
  await backend.updateLabelsIf(lead.id, {
    labels: { [OWNER_STOPPED_LABEL]: "" },
    ifLabels: { [OWNER_STOPPED_LABEL]: [stopStamp] },
  });

  await until(() => runner.status(lead.id).status === "parked");
  assert.equal(sends.some((s) => s.id === lead.id && s.text === bgWakeText(SHELL)), false, "stale pre-Stop grace wake must not fire");
  assert.equal(types(runner, lead.id).includes("bg-wake"), false);
});
