// idea-3683 item 1: HTTP POST /__vibesquad/runner/agents/:id/input passes the verified agent id as senderId
// (never body.senderId), so same-Squad HTTP sends to a retired/archived lead redirect like MCP sends.
// Cross-Squad callers still get 403 from runner scope checks and never trigger an admin redirect.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { Runner } from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";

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
      labels: { team, lane, role, ...extraLabels },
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
