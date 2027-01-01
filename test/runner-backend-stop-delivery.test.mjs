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
import { sendInboxCard, readInboxCards, writeInboxCards } from "../server/inbox.mjs";
import { classifyWakeSendError } from "../server/hooks/agent-duties.ts";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "vs-stop-deliv-"));
const TOKEN = "stop-delivery-test-token";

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
          { id: "bug-chaser", name: "Bug Chaser" },
          { id: "ui-bois", name: "UI Bois" },
        ],
      },
    ],
  }),
);
process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
test.after(() => rmSync(teamsDir, { recursive: true, force: true }));

function fakeAdapters() {
  const sends = [];
  const adapter = {
    canPark: true,
    start({ id, emit, resume }) {
      setImmediate(() => emit("session", { sessionId: resume ?? `sess-${id}` }));
      return {
        send(text, opts) {
          sends.push({ id, text });
          opts?.ownerReceipt?.settle(true);
          emit("status", { status: "running" });
          emit("output", { text: `echo:${text}` });
          emit("turn_done", {});
          emit("status", { status: "idle" });
        },
        cancel() {},
        kill() {},
      };
    },
  };
  return { claude: adapter, sends };
}

async function bootRealRunner(t) {
  const { claude, sends } = fakeAdapters();
  const dir = tmp();
  const home = tmp();
  const runner = new Runner({ dir, adapters: { claude } });
  const server = createServer(runner, { token: TOKEN });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  writeDiscovery(home, { port: server.address().port, token: TOKEN });
  const rc = new RunnerClient({ home, env: {} });
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "", hooks: false });
  t.after(() => {
    runner.shutdown();
    server.close();
    server.closeAllConnections?.();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  return { runner, backend, rc, sends, home };
}

test("H1 (rn-2e92247613af): direct serverPing to owner-stopped lead is refused (409 OWNER_STOPPED), never wakes, and preserves explicit owner resume", async (t) => {
  const { backend, sends } = await bootRealRunner(t);
  const lead = await backend.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });
  await backend.waitForFinish(lead.id, 3000);
  const sendsBeforeStop = sends.length;

  // Owner explicitly stops the lead -> stamps vs.owner-stopped durably.
  await backend.cancelAgent(lead.id, { owner: true });
  const stoppedSnap = (await backend.fetchAgent(lead.id)).agent;
  assert.ok(stoppedSnap.labels?.[OWNER_STOPPED_LABEL], "vs.owner-stopped stamped");

  // 1) Direct automated wake (e.g. agent-duties report flushWake / watch ping / compact-step / inbox)
  await assert.rejects(
    () => backend.sendAgentPrompt(lead.id, "New team log event: [done] worker finished", { serverPing: true }),
    (err) => {
      assert.equal(err?.code, "OWNER_STOPPED");
      assert.equal(err?.status, 409);
      assert.equal(classifyWakeSendError(err), "refused", "agent-duties must classify OWNER_STOPPED as refused, not ambiguous");
      return true;
    },
  );

  // 2) steerOnly automated wake is also refused
  await assert.rejects(
    () => backend.sendAgentPrompt(lead.id, "steer ping", { serverPing: true, steerOnly: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );

  // 3) Combined { owner: true, serverPing: true } is an automated serverPing, never an explicit owner resume
  await assert.rejects(
    () => backend.sendAgentPrompt(lead.id, "burn rate alert", { owner: true, serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );

  assert.equal(sends.length, sendsBeforeStop, "stopped lead must receive zero runner input turns");
  assert.ok((await backend.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], "vs.owner-stopped remains set");

  // 4) Explicit owner resume delivers and clears vs.owner-stopped via CAS
  const resumed = await backend.sendAgentPrompt(lead.id, "please resume now", { owner: true });
  assert.notEqual(resumed?.ok, false);
  await backend.waitForFinish(lead.id, 3000);
  assert.equal(sends.length, sendsBeforeStop + 1, "explicit owner send wakes lead");
  assert.equal((await backend.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL] ?? "", "", "explicit owner resume clears vs.owner-stopped");

  // 5) Subsequent automated serverPing delivers normally after explicit owner resume
  const afterResume = await backend.sendAgentPrompt(lead.id, "post-resume report", { serverPing: true });
  assert.notEqual(afterResume?.ok, false);
  await backend.waitForFinish(lead.id, 3000);
  assert.equal(sends.length, sendsBeforeStop + 2, "serverPing resumes after owner clears stop");
});

test("H1 (rn-2e92247613af): inbox delivery to owner-stopped lead fails closed without marking card delivered, and succeeds after owner resume", async (t) => {
  const { backend, sends } = await bootRealRunner(t);
  const lead = await backend.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ UI1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "ui-bois", role: "lead", ord: "1" },
    env: {},
  });
  await backend.waitForFinish(lead.id, 3000);
  await backend.cancelAgent(lead.id, { owner: true });
  const sendsBefore = sends.length;

  const baseHome = tmp();
  t.after(() => rmSync(baseHome, { recursive: true, force: true }));
  writeInboxCards([{
    id: "stop-card-1",
    teamId: "vibesquad",
    laneId: "ui-bois",
    text: "pending work item",
    createdAt: "2027-01-01T06:00:00.000Z",
  }], baseHome);

  await assert.rejects(
    () => sendInboxCard({ cardId: "stop-card-1", baseHome, agentClient: backend }, process.cwd()),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );
  assert.equal(sends.length, sendsBefore, "stopped lead not woken by inbox delivery");
  const cardsAfterFail = readInboxCards(baseHome);
  assert.equal(cardsAfterFail[0].deliveredAt, undefined, "pending card must NOT be falsely marked delivered");

  // Explicit owner resume clears stop -> card now delivers cleanly
  await backend.sendAgentPrompt(lead.id, "resume", { owner: true });
  await backend.waitForFinish(lead.id, 3000);
  const okRes = await sendInboxCard({ cardId: "stop-card-1", baseHome, agentClient: backend }, process.cwd());
  assert.equal(okRes.agentId, lead.id);
  const cardsAfterOk = readInboxCards(baseHome);
  assert.ok(cardsAfterOk[0].deliveredAt, "card marked delivered only after real delivery");
});

test("H1 (rn-2e92247613af): redirected final target (postOrRevive) and lookup-unavailable both fail closed with refused HTTP status", async (t) => {
  const { runner, backend, sends } = await bootRealRunner(t);
  const archivedLead = await backend.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · old", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "bug-chaser", role: "lead", ord: "1" },
    env: {},
  });
  const liveLead = await backend.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug2 · live", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "bug-chaser", role: "lead", ord: "2" },
    env: {},
  });
  await backend.waitForFinish(archivedLead.id, 3000);
  await backend.waitForFinish(liveLead.id, 3000);
  await new Promise((r) => setTimeout(r, 20));
  runner.park(archivedLead.id);
  await backend.updateAgent(archivedLead.id, { labels: { "vs.auto-archived": "1" } }, { caller: null });
  await backend.archiveAgent(archivedLead.id);
  await backend.cancelAgent(liveLead.id, { owner: true });
  const sendsBefore = sends.length;

  // Redirected serverPing hits liveLead (owner-stopped) -> throws 409 OWNER_STOPPED with redirectedTo
  await assert.rejects(
    () => backend.sendAgentPrompt(archivedLead.id, "redirected report", { serverPing: true }),
    (err) => {
      assert.equal(err?.code, "OWNER_STOPPED");
      assert.equal(err?.status, 409);
      assert.equal(err?.redirectedTo, liveLead.id);
      assert.equal(classifyWakeSendError(err), "refused");
      return true;
    },
  );
  assert.equal(sends.length, sendsBefore, "neither archivedLead nor stopped liveLead receives input");
  assert.ok((await backend.fetchAgent(archivedLead.id)).agent.archivedAt, "archivedLead stays archived");

  // Target lookup unavailable on direct serverPing fails closed with 503 TARGET_LOOKUP_UNAVAILABLE (refused)
  const posted = [];
  const unavailableBackend = new RunnerBackend({
    client: {
      async request(method, reqPath) {
        if (method === "GET" && reqPath.startsWith("/agents/")) {
          throw Object.assign(new Error("runner temporarily unavailable"), { status: 503 });
        }
        if (method === "POST" && reqPath.endsWith("/input")) {
          posted.push(reqPath);
          return { ok: true };
        }
        return {};
      },
    },
  });
  await assert.rejects(
    () => unavailableBackend.sendAgentPrompt("rn-any-lead", "report", { serverPing: true }),
    (err) => {
      assert.equal(err?.code, "TARGET_LOOKUP_UNAVAILABLE");
      assert.equal(err?.status, 503);
      assert.equal(classifyWakeSendError(err), "refused");
      return true;
    },
  );
  assert.deepEqual(posted, [], "must not post input when target lookup fails");
});

test("H1 (rn-2e92247613af): preserves denial rules (403 cross-Squad caller, 400 compactGuard) without disclosing vs.owner-stopped", async () => {
  const posted = [];
  const byId = new Map([
    ["rn-stopped-lead", {
      id: "rn-stopped-lead",
      status: "idle",
      labels: { team: "alpha", lane: "art", role: "lead", [OWNER_STOPPED_LABEL]: "2027-01-01T06:00:00.000Z" },
    }],
  ]);
  const backend = new RunnerBackend({
    client: {
      async request(method, reqPath, _body, opts) {
        if (method === "GET" && reqPath === "/verify-agent") {
          if (opts?.caller?.id === "rn-cross-worker") {
            return { id: "rn-cross-worker", team: "beta", lane: "art", role: "worker", status: "running" };
          }
          if (opts?.caller?.id === "rn-same-worker") {
            return { id: "rn-same-worker", team: "alpha", lane: "art", role: "worker", status: "running" };
          }
          throw Object.assign(new Error("invalid token"), { status: 403 });
        }
        if (method === "GET" && reqPath.startsWith("/agents/")) {
          const id = decodeURIComponent(reqPath.slice("/agents/".length).split("?")[0]);
          const a = byId.get(id);
          return a ? { ...a, meta: { labels: a.labels } } : null;
        }
        if (method === "POST" && reqPath.endsWith("/input")) {
          posted.push(reqPath);
          return { ok: true };
        }
        return {};
      },
    },
  });

  // 1) Cross-Squad agent caller with serverPing: true gets 403 (never leaks OWNER_STOPPED)
  await assert.rejects(
    () => backend.sendAgentPrompt("rn-stopped-lead", "probe", {
      serverPing: true,
      caller: { id: "rn-cross-worker", token: "tok" },
    }),
    (err) => err?.status === 403 && err?.code !== "OWNER_STOPPED",
  );

  // 2) Same-Squad authorized caller with serverPing: true gets 409 OWNER_STOPPED
  await assert.rejects(
    () => backend.sendAgentPrompt("rn-stopped-lead", "auto wake", {
      serverPing: true,
      caller: { id: "rn-same-worker", token: "tok" },
    }),
    (err) => err?.status === 409 && err?.code === "OWNER_STOPPED",
  );

  // 3) Invalid compactGuard still rejects 400 before target lookup
  await assert.rejects(
    () => backend.sendAgentPrompt("rn-stopped-lead", "/compact", {
      serverPing: true,
      steerOnly: true,
      compactGuard: { requireIdle: true },
    }),
    (err) => err?.status === 400,
  );

  assert.deepEqual(posted, [], "zero input posts across all denied calls");
});
