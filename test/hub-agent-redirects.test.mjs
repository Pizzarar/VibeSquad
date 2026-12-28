// idea-3683 item 1: HTTP POST /__vibesquad/runner/agents/:id/input passes the verified agent id as senderId
// (never body.senderId), so same-Squad HTTP sends to a retired/archived lead redirect like MCP sends.
// Cross-Squad callers still get 403 from runner scope checks and never trigger an admin redirect.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { Runner } from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { createRunnerHookHost } from "../server/backend/runner-hooks.mjs";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "vs-hub-redir-"));

const parkableAdapter = () => ({
  canPark: true,
  start({ emit, resume }) {
    setImmediate(() => emit("session", { sessionId: resume ?? "sess-1" }));
    return {
      send(text) {
        emit("status", { status: "running" });
        emit("output", { text: `echo:${text}` });
        emit("turn_done", {});
        emit("status", { status: "idle" });
      },
      cancel() {},
      kill() {},
    };
  },
});

const invokeInput = async ({ id = "rn-old-lead", body, caller, backend }) => {
  const res = { statusCode: 0, body: null };
  await handleRunnerApi(
    { url: `/__vibesquad/runner/agents/${id}/input`, method: "POST" },
    res,
    {
      readBody: async () => body,
      sendJson: (r, code, payload) => { r.statusCode = code; r.body = payload; },
      backend,
      caller,
    },
  );
  return res;
};

test("handleRunnerApi passes verified agent id as senderId, ignores body.senderId, omits on owner/steerOnly, returns redirectedTo", async () => {
  const calls = [];
  const backend = {
    async sendAgentPrompt(id, text, opts) {
      calls.push({ id, text, opts });
      return opts.senderId === "rn-verified" ? { redirectedTo: "rn-live-lead" } : { ok: true, delivered: true };
    },
  };

  // Agent caller with spoofed body.senderId: must pass caller.id, never body.senderId, and return redirectedTo.
  const r1 = await invokeInput({
    body: { text: "status?", senderId: "rn-spoof" },
    caller: { kind: "agent", id: "rn-verified", token: "tok-1" },
    backend,
  });
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.body.redirectedTo, "rn-live-lead");
  assert.equal(calls[0].opts.senderId, "rn-verified");
  assert.equal(calls[0].opts.owner, false);
  assert.deepEqual(calls[0].opts.caller, { id: "rn-verified", token: "tok-1" });

  // Owner caller with spoofed body.senderId: must never attach senderId.
  const r2 = await invokeInput({
    body: { text: "hello", senderId: "rn-spoof" },
    caller: { kind: "owner" },
    backend,
  });
  assert.equal(r2.statusCode, 200);
  assert.equal(calls[1].opts.senderId, undefined);
  assert.equal(calls[1].opts.owner, true);
  assert.equal(calls[1].opts.caller, undefined);

  // Agent steerOnly send: must not attach senderId (steerOnly never redirects or wakes).
  const r3 = await invokeInput({
    body: { text: "nudge", steerOnly: true, senderId: "rn-spoof" },
    caller: { kind: "agent", id: "rn-verified", token: "tok-1" },
    backend,
  });
  assert.equal(r3.statusCode, 200);
  assert.equal(calls[2].opts.steerOnly, true);
  assert.equal(calls[2].opts.senderId, undefined);
});

test("HTTP agent send to archived old lead redirects for same-Squad caller and 403s without redirecting for foreign-Squad caller", async () => {
  const dir = tmp();
  const home = tmp();
  const runner = new Runner({ dir, adapters: { claude: parkableAdapter() } });
  const server = createServer(runner, { token: "t" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  writeDiscovery(home, { port: server.address().port, token: "t" });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), buildPrefix: async () => "", hooks: false });

  const hookCalls = [];
  const mk = (team, lane, role, title, extraLabels = {}) =>
    backend.createAgent({
      config: { provider: "claude", model: "m", cwd: process.cwd(), title },
      initialPrompt: "x",
      labels: { team, lane, role, ...(role === "worker" ? { profile: "Implement" } : {}), ...extraLabels },
      env: {},
    });

  try {
    const sender = await mk("vibesquad", "feat", "worker", "Sender");
    const foreign = await mk("other", "feat", "worker", "Foreign");
    const oldLead = await mk("vibesquad", "feat", "lead", "(old) Old Lead", { role: "former-lead" });
    const liveLead = await mk("vibesquad", "feat", "lead", "★ Live Lead");
    for (const a of [sender, foreign, oldLead, liveLead]) {
      await backend.waitForFinish(a.id, 2000);
      await new Promise((r) => setTimeout(r, 20));
    }
    runner.park(oldLead.id);
    await backend.archiveAgent(oldLead.id);

    backend.hookHost = async () => ({
      async before(event, payload) {
        hookCalls.push({ event, payload });
        if (event === "send_agent_prompt" && payload.agentId === oldLead.id) {
          await backend.sendAgentPrompt(liveLead.id, payload.prompt, { senderId: payload.senderAgentId, skipRedirect: true });
          return { redirected: true, targetAgentId: liveLead.id };
        }
        return undefined;
      },
    });

    // Foreign-Squad HTTP send must be rejected with 403 and never run the redirect hook or touch liveLead.
    const foreignRes = await invokeInput({
      id: oldLead.id,
      body: { text: "intrude", senderId: sender.id },
      caller: { kind: "agent", id: foreign.id, token: runner.tokensById.get(foreign.id) },
      backend,
    });
    assert.equal(foreignRes.statusCode, 403);
    assert.equal(hookCalls.length, 0, "foreign caller must never trigger redirect hook");

    // Same-Squad HTTP send redirects to liveLead and reports redirectedTo.
    const sameRes = await invokeInput({
      id: oldLead.id,
      body: { text: "follow-up", senderId: foreign.id },
      caller: { kind: "agent", id: sender.id, token: runner.tokensById.get(sender.id) },
      backend,
    });
    assert.equal(sameRes.statusCode, 200);
    assert.equal(sameRes.body.redirectedTo, liveLead.id);
    assert.equal(hookCalls.length, 1);
    assert.equal(hookCalls[0].payload.senderAgentId, sender.id, "must pass verified caller id, never body.senderId");
    const liveTexts = (await backend.getAgentTimeline(liveLead.id))
      .filter((e) => e.item?.type === "assistant_message")
      .map((e) => e.item.text);
    assert.ok(liveTexts.includes("echo:follow-up"));
    assert.ok(!liveTexts.includes("echo:intrude"));
  } finally {
    runner.shutdown();
    server.close();
    server.closeAllConnections?.();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

// Helper: build a real Runner + RunnerBackend + real createRunnerHookHost (real handleSendAgentPrompt)
// with an isolated VIBESQUAD_HOME and teams.json.
async function withRealRedirectStack(teamsConfig, fn) {
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevTeams = process.env.VIBESQUAD_TEAMS_FILE;
  const dir = tmp();
  const home = tmp();
  const vsHome = tmp();
  const teamsFile = path.join(vsHome, "teams.json");
  mkdirSync(vsHome, { recursive: true });
  writeFileSync(teamsFile, JSON.stringify(teamsConfig));
  process.env.VIBESQUAD_HOME = vsHome;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;

  const runner = new Runner({ dir, adapters: { claude: parkableAdapter() } });
  const server = createServer(runner, { token: "t" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  writeDiscovery(home, { port: server.address().port, token: "t" });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), buildPrefix: async () => "", hooks: false });
  const host = await createRunnerHookHost(backend, { startWatcher: false });

  // Fixture creation runs with hooks detached so spawn canary/routing rules don't interfere;
  // then attach the REAL createRunnerHookHost before sending prompts.
  const mk = (team, lane, role, title, extraLabels = {}) =>
    backend.createAgent({
      config: { provider: "claude", model: "m", cwd: dir, title },
      initialPrompt: "x",
      labels: { team, lane, role, ...(role === "worker" ? { profile: "Implement" } : {}), ...extraLabels },
      env: {},
    });
  const waitAndPark = async (a) => {
    await backend.waitForFinish(a.id, 2000);
    await new Promise((r) => setTimeout(r, 20));
    runner.park(a.id);
  };
  const attachRealHooks = () => {
    backend.hookHost = async () => host;
  };
  const outputsOf = async (id) =>
    (await backend.getAgentTimeline(id))
      .filter((e) => e.item?.type === "assistant_message")
      .map((e) => e.item.text);

  try {
    await fn({ backend, host, runner, mk, waitAndPark, attachRealHooks, outputsOf, dir, vsHome });
  } finally {
    host.dispose?.();
    runner.shutdown();
    server.close();
    server.closeAllConnections?.();
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = prevTeams;
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(vsHome, { recursive: true, force: true });
  }
}

test("L1: real handleSendAgentPrompt redirects same-Squad HTTP agent send to live lead", async () => {
  await withRealRedirectStack(
    { teams: [{ id: "alpha", name: "Alpha", lanes: [{ id: "hub", hub: true }, { id: "feat" }] }] },
    async ({ backend, runner, mk, waitAndPark, attachRealHooks, outputsOf }) => {
      const worker = await mk("alpha", "feat", "worker", "Worker");
      const oldLead = await mk("alpha", "feat", "former-lead", "(old) Old Lead");
      const liveLead = await mk("alpha", "feat", "lead", "★ Live Lead");
      for (const a of [worker, oldLead, liveLead]) await waitAndPark(a);
      await backend.archiveAgent(oldLead.id);
      attachRealHooks();

      const res = await invokeInput({
        id: oldLead.id,
        body: { text: "same-squad-ping" },
        caller: { kind: "agent", id: worker.id, token: runner.tokensById.get(worker.id) },
        backend,
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.redirectedTo, liveLead.id);
      assert.ok((await outputsOf(liveLead.id)).includes("echo:same-squad-ping"), "live lead received redirected message");
      assert.ok(!(await outputsOf(oldLead.id)).includes("echo:same-squad-ping"), "archived lead received nothing");
    },
  );
});

test("L1/H1: real handleSendAgentPrompt refuses cross-Squad successor via lookupLane fallthrough with nothing delivered", async () => {
  // Squad alpha does NOT have lane "shared-lane"; Squad beta DOES.
  // lookupLane("shared-lane", teams, "alpha") falls through to beta!
  // So oldLead labeled team=alpha, lane=shared-lane passes the initial agentMay check,
  // while deriveTeamForSpawn resolves it to beta/shared-lane and picks beta's live lead.
  await withRealRedirectStack(
    {
      teams: [
        { id: "alpha", name: "Alpha", lanes: [{ id: "hub", hub: true }, { id: "home" }] },
        { id: "beta", name: "Beta", lanes: [{ id: "hub", hub: true }, { id: "shared-lane" }] },
      ],
    },
    async ({ backend, runner, mk, waitAndPark, attachRealHooks, outputsOf }) => {
      const workerA = await mk("alpha", "home", "worker", "Worker A");
      const oldLeadA = await mk("alpha", "shared-lane", "former-lead", "(old) Mislabelled Alpha Lead");
      const liveLeadB = await mk("beta", "shared-lane", "lead", "★ Beta Live Lead");
      for (const a of [workerA, oldLeadA, liveLeadB]) await waitAndPark(a);
      await backend.archiveAgent(oldLeadA.id);
      attachRealHooks();

      const res = await invokeInput({
        id: oldLeadA.id,
        body: { text: "cross-squad-leak" },
        caller: { kind: "agent", id: workerA.id, token: runner.tokensById.get(workerA.id) },
        backend,
      });
      assert.equal(res.statusCode, 403, "cross-Squad redirect successor must be refused with 403");
      assert.ok(!(await outputsOf(liveLeadB.id)).includes("echo:cross-squad-leak"), "Squad B lead must NOT receive message");
      assert.ok(!(await outputsOf(oldLeadA.id)).includes("echo:cross-squad-leak"), "old lead must NOT receive message");
      const workerTexts = await outputsOf(workerA.id);
      assert.ok(!workerTexts.some((t) => /redirected to/i.test(t)), "refused redirect must not send redirect notice");
    },
  );
});

test("L1/H1: real handleSendAgentPrompt refuses cross-Squad autoWinner redirect with nothing delivered", async () => {
  await withRealRedirectStack(
    {
      teams: [
        { id: "alpha", name: "Alpha", lanes: [{ id: "hub", hub: true }, { id: "home" }] },
        { id: "beta", name: "Beta", lanes: [{ id: "hub", hub: true }, { id: "shared-auto" }] },
      ],
    },
    async ({ backend, runner, mk, waitAndPark, attachRealHooks, outputsOf }) => {
      const workerA = await mk("alpha", "home", "worker", "Worker A");
      const oldLeadA = await mk("alpha", "shared-auto", "lead", "Old Lead A", { ord: "1", "vs.auto-archived": "1" });
      const winLeadB = await mk("beta", "shared-auto", "lead", "★ Win Lead B", { ord: "2", "vs.auto-archived": "1" });
      for (const a of [workerA, oldLeadA, winLeadB]) await waitAndPark(a);
      await backend.archiveAgent(oldLeadA.id);
      await backend.archiveAgent(winLeadB.id);
      attachRealHooks();

      const res = await invokeInput({
        id: oldLeadA.id,
        body: { text: "cross-squad-auto" },
        caller: { kind: "agent", id: workerA.id, token: runner.tokensById.get(workerA.id) },
        backend,
      });
      assert.equal(res.statusCode, 403, "cross-Squad autoWinner redirect must be refused with 403");
      assert.ok((await backend.fetchAgent(winLeadB.id)).agent.archivedAt, "Squad B autoWinner must stay archived");
      assert.ok(!(await outputsOf(winLeadB.id)).includes("echo:cross-squad-auto"), "Squad B autoWinner must NOT receive message");
      assert.ok(!(await outputsOf(oldLeadA.id)).includes("echo:cross-squad-auto"), "old lead must NOT receive message");
    },
  );
});

test("L1/H1: real handleSendAgentPrompt refuses redirect when successor moves to another Squad between check and delivery", async () => {
  await withRealRedirectStack(
    {
      teams: [
        { id: "alpha", name: "Alpha", lanes: [{ id: "hub", hub: true }, { id: "feat" }] },
        { id: "beta", name: "Beta", lanes: [{ id: "hub", hub: true }, { id: "feat" }] },
      ],
    },
    async ({ backend, runner, mk, waitAndPark, attachRealHooks, outputsOf }) => {
      const workerA = await mk("alpha", "feat", "worker", "Worker A");
      const oldLeadA = await mk("alpha", "feat", "former-lead", "(old) Old Alpha Lead");
      const successor = await mk("alpha", "feat", "lead", "★ Successor");
      for (const a of [workerA, oldLeadA, successor]) await waitAndPark(a);
      await backend.archiveAgent(oldLeadA.id);
      attachRealHooks();

      // Flip successor to Squad beta right when sendAgentPrompt is about to deliver to it (after hook's snap() check).
      const origSend = backend.sendAgentPrompt.bind(backend);
      let flipped = false;
      backend.sendAgentPrompt = async (id, text, opts) => {
        if (!flipped && id === successor.id && opts?.skipRedirect) {
          flipped = true;
          await runner.updateMeta(successor.id, { team: "beta", labels: { team: "beta" } });
        }
        return origSend(id, text, opts);
      };

      const res = await invokeInput({
        id: oldLeadA.id,
        body: { text: "toctou-payload" },
        caller: { kind: "agent", id: workerA.id, token: runner.tokensById.get(workerA.id) },
        backend,
      });
      assert.equal(flipped, true, "test hook must have flipped successor team between check and delivery");
      assert.equal(res.statusCode, 403, "runner must refuse delivery when successor moved to another Squad");
      assert.ok(!(await outputsOf(successor.id)).includes("echo:toctou-payload"), "moved successor must NOT receive message");
      assert.ok(!(await outputsOf(oldLeadA.id)).includes("echo:toctou-payload"), "old lead must NOT receive message");
    },
  );
});

test("M1 (idea-3694): agent.turn_started redirect enforces redirectGuard atomically on runner admin input route", async () => {
  await withRealRedirectStack(
    {
      teams: [
        { id: "alpha", name: "Alpha", lanes: [{ id: "hub", hub: true }, { id: "feat" }] },
        { id: "beta", name: "Beta", lanes: [{ id: "hub", hub: true }, { id: "feat" }] },
      ],
    },
    async ({ backend, host, runner, mk, waitAndPark, attachRealHooks, outputsOf }) => {
      const workerA = await mk("alpha", "feat", "worker", "Worker A");
      const workerB = await mk("alpha", "feat", "worker", "Worker B");
      const workerC = await mk("alpha", "feat", "worker", "Worker C");
      const oldLeadA = await mk("alpha", "feat", "former-lead", "(old) Old Alpha Lead");
      const successor = await mk("alpha", "feat", "lead", "★ Successor");
      for (const a of [workerA, workerB, workerC, oldLeadA, successor]) await waitAndPark(a);
      await backend.archiveAgent(oldLeadA.id);
      attachRealHooks();

      const waitForRedirect = async (ms = 250) => new Promise((r) => setTimeout(r, ms));
      const appendTurnInput = (fromId, text, msgId) => {
        runner.store.append(oldLeadA.id, "input", { text, senderId: fromId, messageId: msgId });
      };
      const origSend = backend.sendAgentPrompt.bind(backend);
      let mode = "normal";
      let hookSeen = null;
      let hookErr = null;
      backend.sendAgentPrompt = async (id, text, opts) => {
        if (id === successor.id && opts?.skipRedirect) {
          hookSeen = { opts };
          if (mode === "move-target") {
            await runner.updateMeta(successor.id, { team: "beta", labels: { team: "beta" } });
          } else if (mode === "archive-sender") {
            runner.archive(workerB.id);
          }
          try {
            return await origSend(id, text, opts);
          } catch (err) {
            hookErr = err;
            throw err;
          }
        }
        return origSend(id, text, opts);
      };

      // Preserve the parked state on refresh so the hook checks wake rights before delivery.
      const fetchAgent = backend.fetchAgent.bind(backend);
      backend.fetchAgent = async (...args) => {
        const result = await fetchAgent(...args);
        if (result.agent?.id === successor.id && runner.status(successor.id).status === "parked") {
          return { ...result, agent: { ...result.agent, status: "parked" } };
        }
        return result;
      };
      // 1. Normal turn_started redirect succeeds with redirectGuard attached and no caller token.
      appendTurnInput(workerA.id, "turn-normal", "m-norm");
      await host.emit("agent.turn_started", { agent: { id: oldLeadA.id } });
      await waitForRedirect();
      assert.equal(hookSeen?.opts?.caller, undefined, "turn_started sends with no caller token");
      assert.deepEqual(hookSeen?.opts?.redirectGuard, { senderId: workerA.id, expectedTeam: "alpha" });
      assert.equal(hookErr, null);
      assert.ok((await outputsOf(successor.id)).some((t) => t.includes("turn-normal")), "normal redirect delivered");

      // 2. Archive sender between hook check and runner delivery -> runner refuses with 403.
      hookSeen = null;
      hookErr = null;
      mode = "archive-sender";
      appendTurnInput(workerB.id, "turn-archived-sender", "m-arch");
      await host.emit("agent.turn_started", { agent: { id: oldLeadA.id } });
      await waitForRedirect();
      assert.ok(hookSeen?.opts?.redirectGuard?.senderId === workerB.id);
      assert.equal(hookErr?.status, 403, "runner must reject archived sender at delivery time");
      assert.ok(!(await outputsOf(successor.id)).some((t) => t.includes("turn-archived-sender")), "archived sender payload must not deliver");

      // 3. Move successor to Squad beta between hook check and runner delivery -> runner refuses with 403.
      hookSeen = null;
      hookErr = null;
      mode = "move-target";
      appendTurnInput(workerC.id, "turn-moved-target", "m-move");
      await host.emit("agent.turn_started", { agent: { id: oldLeadA.id } });
      await waitForRedirect();
      assert.deepEqual(hookSeen?.opts?.redirectGuard, { senderId: workerC.id, expectedTeam: "alpha" });
      assert.equal(hookErr?.status, 403, "runner must reject moved successor at delivery time");
      assert.ok(!(await outputsOf(successor.id)).some((t) => t.includes("turn-moved-target")), "moved successor payload must not deliver");

      // 4. Direct admin input route validation: malformed redirectGuard, mismatched senderId, and pilotDelivery combo.
      await assert.rejects(
        () => backend.rc.request("POST", `/agents/${successor.id}/input`, { text: "bad1", senderId: workerA.id, redirectGuard: { senderId: workerC.id, expectedTeam: "beta" } }),
        (e) => e?.status === 403,
      );
      await assert.rejects(
        () => backend.rc.request("POST", `/agents/${successor.id}/input`, { text: "bad2", senderId: workerA.id, redirectGuard: { senderId: workerA.id } }),
        (e) => e?.status === 403,
      );
      await assert.rejects(
        () => backend.rc.request("POST", `/agents/${successor.id}/input`, { text: "bad3", senderId: workerA.id, redirectGuard: { senderId: workerA.id, expectedTeam: "beta" }, pilotDelivery: { cardId: "c1" } }),
        (e) => e?.status === 400,
      );
    },
  );
});
