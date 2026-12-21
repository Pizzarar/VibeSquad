// Block K4: One Chat queue wait-reason transport (idea-3077) + safe internal-only yield.
import "./helpers/clean-env.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner } from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-onechat-k4-")); dirs.push(d); return d; };

function controlledAdapter() {
  const started = [];
  const adapter = {
    canPark: true,
    start({ id, emit, onExit }) {
      const rec = { id, emit, onExit, sends: [], yields: 0, cancels: 0 };
      started.push(rec);
      return {
        steerable: () => true,
        send(text, opts) {
          rec.sends.push({ text, opts });
          emit("status", { status: "running" });
        },
        yield() { rec.yields += 1; },
        cancel() { rec.cancels += 1; },
        kill() {},
      };
    },
  };
  adapter.started = started;
  return adapter;
}

async function setupHarness({ turnCaps = { claude: 4, other: 4 }, maxLive = 6 } = {}) {
  const dir = tmp();
  const home = path.join(dir, ".vibesquad");
  const agentsDir = path.join(home, "agents");
  mkdirSync(agentsDir, { recursive: true });
  const adapter = controlledAdapter();
  const runner = new Runner({
    dir: agentsDir,
    adapters: { claude: adapter },
    turnCaps,
    maxLive,
  });
  const token = "k4-test-token";
  const srv = createServer(runner, { token });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  writeDiscovery(home, { port, token });
  const rc = new RunnerClient({ home, caller: null });
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "", hooks: false });

  const postInput = async (id, body, caller = { kind: "owner" }) => {
    let status = 0;
    let json = null;
    await handleRunnerApi(
      { url: `/__vibesquad/runner/agents/${id}/input`, method: "POST", headers: {} },
      {},
      {
        readBody: async () => body,
        sendJson: (_res, s, payload) => { status = s; json = payload; },
        backend,
        caller,
      },
    );
    return { status, body: json };
  };

  return {
    dir,
    home,
    adapter,
    runner,
    backend,
    postInput,
    close: async () => {
      await runner.shutdown?.();
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

test("K4 reason transport: immediate, active-turn note, interrupt, family-cap queue, slash/compact block, and restart drain", async (t) => {
  const h = await setupHarness({ turnCaps: { claude: 1, other: 1 }, maxLive: 4 });
  t.after(() => h.close());

  const { id: a1 } = await h.backend.createAgent({ config: { provider: "claude", cwd: h.dir }, labels: { team: "t1", lane: "l1", role: "worker" } });
  const { id: a2 } = await h.backend.createAgent({ config: { provider: "claude", cwd: h.dir }, labels: { team: "t1", lane: "l1", role: "worker" } });

  // 1. Immediate delivery to idle agent
  const r1 = await h.postInput(a1, { text: "start task" });
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.body, {
    ok: true,
    queued: false,
    waitReason: null,
    waitNext: "Delivered immediately as a new turn",
    steerEffect: "new",
    deliveryBlocked: false,
  });

  // 2. Active turn running -> note (steer)
  const r2 = await h.postInput(a1, { text: "follow-up note" });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.queued, false);
  assert.equal(r2.body.waitReason, "Active turn running");
  assert.equal(r2.body.waitNext, "Delivered as a note into the active turn");
  assert.equal(r2.body.steerEffect, "note");
  assert.equal(r2.body.deliveryBlocked, false);

  // 3. Active turn running -> interrupt
  const r3 = await h.postInput(a1, { text: "stop and pivot", activeTurnBehavior: "interrupt" });
  assert.equal(r3.status, 200);
  assert.equal(r3.body.queued, false);
  assert.equal(r3.body.waitReason, "Interrupting active turn");
  assert.equal(r3.body.steerEffect, "interrupt");
  assert.equal(r3.body.deliveryBlocked, false);

  // 4. Family turn cap queued (a1 is running, a2 is non-owner? Wait: owner has +OWNER_OVER_CAP, so fill owner over-cap or test worker/queued)
  // Fill turn cap + OWNER_OVER_CAP by creating more agents, or test exclusive slash/compact on a1:
  const rec1 = h.adapter.started.find((s) => s.id === a1);
  rec1.emit("status", { status: "idle" });

  // Start an exclusive /compact turn on a1
  const rCompact = await h.postInput(a1, { text: "/compact" });
  assert.equal(rCompact.status, 200);
  assert.equal(rCompact.body.queued, false);
  assert.equal(h.runner.live.get(a1).slashTurn, true);

  // 5. Input while exclusive slash/compact turn is in progress -> deliveryBlocked: true
  const rBlockedSlash = await h.postInput(a1, { text: "next task after compact" });
  assert.equal(rBlockedSlash.status, 200);
  assert.equal(rBlockedSlash.body.queued, true);
  assert.equal(rBlockedSlash.body.waitReason, "Exclusive slash/compact turn in progress");
  assert.match(rBlockedSlash.body.waitNext, /slash\/compact turn finishes/i);
  assert.equal(rBlockedSlash.body.steerEffect, "new");
  assert.equal(rBlockedSlash.body.deliveryBlocked, true);

  // Finish slash turn
  rec1.emit("status", { status: "idle" });
  assert.equal(h.runner.live.get(a1).slashTurn, false);

  // 6. Restart drain active: idle agent receives message immediately (not blocked), while restart gate queues new turns
  h.runner.setDrain({ ttlMs: 30_000, reason: "deploying update" });
  const rDrainIdle = await h.postInput(a2, { text: "hello during drain" });
  assert.equal(rDrainIdle.status, 200);
  assert.equal(rDrainIdle.body.queued, false);
  assert.equal(rDrainIdle.body.deliveryBlocked, false);
  assert.equal(rDrainIdle.body.waitReason, null);
  assert.equal(rDrainIdle.body.waitNext, "Delivered immediately as a new turn");
  const rec2 = h.adapter.started.find((s) => s.id === a2);
  assert.equal(rec2.sends.at(-1)?.text, "hello during drain");

  // 7. Restart gate active: note into active turn delivers immediately (deliveryBlocked: false), new turn queues (deliveryBlocked: true)
  // Finish the queued post-compact turn on a1 so a1 is idle
  rec1.emit("status", { status: "idle" });
  h.runner.setRestartGate(30_000);
  const rGateNote = await h.postInput(a2, { text: "note during gate" });
  assert.equal(rGateNote.status, 200);
  assert.equal(rGateNote.body.queued, false);
  assert.equal(rGateNote.body.steerEffect, "note");
  assert.equal(rGateNote.body.deliveryBlocked, false);
  assert.equal(rGateNote.body.waitNext, "Delivered as a note into the active turn");
  assert.equal(rec2.sends.at(-1)?.text, "note during gate");

  const rGateNew = await h.postInput(a1, { text: "new turn during gate" });
  assert.equal(rGateNew.status, 200);
  assert.equal(rGateNew.body.queued, true);
  assert.equal(rGateNew.body.deliveryBlocked, true);
  assert.match(rGateNew.body.waitReason, /Restart drain active: deploying update/);
  assert.match(rGateNew.body.waitNext, /after the restart completes/i);
  assert.equal(rec1.sends.some((s) => s.text === "new turn during gate"), false);

  h.runner.clearRestartGate();
  h.runner.clearDrain();
  rec1.emit("status", { status: "idle" });
  rec2.emit("status", { status: "idle" });
});

test("K4 reason transport: queued behind family cap sets deliveryBlocked: false and waitReason", async (t) => {
  // turnCaps: 0? No, OWNER_OVER_CAP is 2 by default, so 3rd owner turn queues.
  const h = await setupHarness({ turnCaps: { claude: 1, other: 1 }, maxLive: 6 });
  t.after(() => h.close());

  const ids = [];
  for (let i = 0; i < 4; i++) {
    const { id } = await h.backend.createAgent({ config: { provider: "claude", cwd: h.dir }, labels: { team: "t1", lane: "l1", role: "worker" } });
    ids.push(id);
  }

  // Start 3 active owner turns (cap=1 + OWNER_OVER_CAP=2)
  for (let i = 0; i < 3; i++) {
    const res = await h.postInput(ids[i], { text: `turn ${i}` });
    assert.equal(res.body.queued, false);
  }

  // 4th owner turn queues behind family cap
  const qRes = await h.postInput(ids[3], { text: "turn 3" });
  assert.equal(qRes.status, 200);
  assert.equal(qRes.body.queued, true);
  assert.equal(qRes.body.deliveryBlocked, false);
  assert.equal(qRes.body.steerEffect, "new");
  assert.match(qRes.body.waitReason, /turn slot|Queued behind/i);
  assert.match(qRes.body.waitNext, /slot opens/i);
});

test("K4 safe internal-only yield: yields cleanly for notes, never bypasses slash/compact or restart drain, and is ignored over HTTP", async (t) => {
  const h = await setupHarness({ turnCaps: { claude: 4, other: 4 }, maxLive: 4 });
  t.after(() => h.close());

  const { id } = await h.backend.createAgent({ config: { provider: "claude", cwd: h.dir }, labels: { team: "t1", lane: "l1", role: "worker" } });
  await h.postInput(id, { text: "working on something" });
  const rec = h.adapter.started.find((s) => s.id === id);

  // HTTP caller cannot trigger internalYield even if passed in body
  await h.postInput(id, { text: "http note", internalYield: true, safeYield: true });
  assert.equal(rec.yields, 0, "HTTP body cannot trigger internal-only yield");

  // Internal safeYield succeeds on normal active turn
  const y1 = h.runner.safeYield(id);
  assert.deepEqual(y1, { yielded: true, deliveryBlocked: false });
  assert.equal(rec.yields, 1);

  // Internal send with internalYield: true yields and delivers note
  const s1 = h.runner.send(id, "internal note", { internalYield: true, includeDeliveryMeta: true });
  assert.equal(rec.yields, 2);
  assert.equal(s1.steerEffect, "note");
  assert.equal(s1.deliveryBlocked, false);

  // Critical tool open -> refuses safeYield
  h.runner.live.get(id).criticalTools.set("call-1", { cmd: "git merge" });
  const yCrit = h.runner.safeYield(id);
  assert.deepEqual(yCrit, { yielded: false, reason: "critical-tool", deliveryBlocked: false });
  assert.equal(rec.yields, 2);
  h.runner.live.get(id).criticalTools.clear();

  // Restart drain active -> refuses safeYield (genuine block) and internalYield interrupt does not cancel,
  // while the note itself delivers immediately into the active turn (queued: false, deliveryBlocked: false)
  h.runner.setDrain({ ttlMs: 30_000, reason: "restart" });
  const yDrain = h.runner.safeYield(id);
  assert.deepEqual(yDrain, { yielded: false, reason: "restart-drain", deliveryBlocked: true });
  const sDrain = h.runner.send(id, "try bypass drain", { internalYield: true, activeTurnBehavior: "interrupt", includeDeliveryMeta: true });
  assert.equal(rec.cancels, 0, "internalYield must not cancel during restart drain");
  assert.equal(sDrain.queued, false);
  assert.equal(sDrain.deliveryBlocked, false);
  assert.equal(sDrain.steerEffect, "note");
  h.runner.clearDrain();

  // Finish turn and start exclusive /compact -> refuses safeYield and internalYield interrupt does not cancel
  rec.emit("status", { status: "idle" });
  await h.postInput(id, { text: "/compact" });
  assert.equal(h.runner.live.get(id).slashTurn, true);

  const ySlash = h.runner.safeYield(id);
  assert.deepEqual(ySlash, { yielded: false, reason: "slash-turn", deliveryBlocked: true });
  assert.equal(rec.yields, 2);

  const sSlash = h.runner.send(id, "try bypass slash", { internalYield: true, activeTurnBehavior: "interrupt", includeDeliveryMeta: true });
  assert.equal(rec.cancels, 0, "internalYield must not cancel exclusive slash/compact turn");
  assert.equal(sSlash.queued, true);
  assert.equal(sSlash.deliveryBlocked, true);
  assert.equal(sSlash.waitReason, "Exclusive slash/compact turn in progress");
});

test("K4 reason transport works for pilot-lane owner chat via handleRunnerApi", async (t) => {
  const prevRoot = process.env.VIBESQUAD_ROOT;
  const prevHome = process.env.VIBESQUAD_HOME;
  const h = await setupHarness({ turnCaps: { claude: 4, other: 4 }, maxLive: 4 });
  t.after(async () => {
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = prevRoot;
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    await h.close();
  });

  writeFileSync(path.join(h.dir, "teams.json"), JSON.stringify({
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", name: "VibeSquad", controller: "one-chat" }], paths: ["VibeSquad"] }],
  }));
  process.env.VIBESQUAD_ROOT = h.dir;
  process.env.VIBESQUAD_HOME = h.home;

  const { id: leadId } = await h.backend.createAgent({
    config: { provider: "claude", cwd: h.dir },
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead" },
  });

  const r1 = await h.postInput(leadId, { text: "hello pilot" });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.queued, false);
  assert.equal(r1.body.steerEffect, "new");
  assert.equal(r1.body.deliveryBlocked, false);
  assert.equal(r1.body.waitReason, null);

  const r2 = await h.postInput(leadId, { text: "steer pilot" });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.steerEffect, "note");
  assert.equal(r2.body.waitReason, "Active turn running");
  assert.equal(r2.body.deliveryBlocked, false);
});

test("K4 M1 regression: safeYield returns yielded: false when adapter lacks a yield hook", async (t) => {
  const dir = tmp();
  const agentsDir = path.join(dir, "agents");
  mkdirSync(agentsDir, { recursive: true });
  const noYieldAdapter = {
    canPark: false,
    start({ emit }) {
      return {
        steerable: () => true,
        send() { emit("status", { status: "running" }); },
        cancel() {},
        kill() {},
      };
    },
  };
  const runner = new Runner({ dir: agentsDir, adapters: { claude: noYieldAdapter }, turnCaps: { claude: 4, other: 4 }, maxLive: 4 });
  t.after(() => runner.shutdown?.());

  const id = runner.create({ provider: "claude", cwd: dir, prompt: "working" });
  const y = runner.safeYield(id);
  assert.deepEqual(y, { yielded: false, reason: "no-yield-hook", deliveryBlocked: false });
});

test("K4 H1 regression: restartGate alone blocks new turns (deliveryBlocked: true) but delivers active-turn notes immediately (deliveryBlocked: false)", async (t) => {
  const h = await setupHarness({ turnCaps: { claude: 4, other: 4 }, maxLive: 4 });
  t.after(() => h.close());

  const { id: activeId } = await h.backend.createAgent({ config: { provider: "claude", cwd: h.dir }, labels: { team: "t1", lane: "l1", role: "worker" } });
  const { id: idleId } = await h.backend.createAgent({ config: { provider: "claude", cwd: h.dir }, labels: { team: "t1", lane: "l1", role: "worker" } });

  await h.postInput(activeId, { text: "initial turn" });
  const recActive = h.adapter.started.find((s) => s.id === activeId);

  h.runner.setRestartGate(30_000);
  const noteRes = await h.postInput(activeId, { text: "note during restart gate" });
  assert.equal(noteRes.status, 200);
  assert.equal(noteRes.body.queued, false);
  assert.equal(noteRes.body.deliveryBlocked, false);
  assert.equal(noteRes.body.steerEffect, "note");
  assert.equal(recActive.sends.at(-1)?.text, "note during restart gate");

  const blockedRes = await h.postInput(idleId, { text: "new turn during restart gate" });
  assert.equal(blockedRes.status, 200);
  assert.equal(blockedRes.body.queued, true);
  assert.equal(blockedRes.body.deliveryBlocked, true);
  assert.equal(blockedRes.body.waitReason, "Restart gate active");
  assert.match(blockedRes.body.waitNext, /after the restart completes/i);
  const recIdle = h.adapter.started.find((s) => s.id === idleId);
  assert.equal(recIdle?.sends.length ?? 0, 0);

  h.runner.clearRestartGate();
});
