import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { createSchedulesStore } from "../server/schedules.mjs";

const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});

const mkHome = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "vs-sch-onechat-"));
  tmpDirs.push(d);
  return d;
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const gate = () => {
  let release;
  const promise = new Promise((r) => { release = r; });
  return { promise, release };
};

function makeFixtureBackend(agentsById, { onFetch } = {}) {
  const calls = [];
  return {
    calls,
    async fetchAgent(id) {
      if (onFetch) await onFetch(id);
      const a = agentsById.get(id);
      return a ? { agent: a } : null;
    },
    async listAgents() {
      return [...agentsById.values()];
    },
    async createAgent(a) {
      calls.push(["create", a]);
      return { id: "rn-new1" };
    },
    async sendAgentPrompt(id, text, opts) {
      calls.push(["send", id, text, opts]);
      return { ok: true };
    },
  };
}

function makeAgents() {
  return new Map([
    [
      "rn-ui-lead",
      { id: "rn-ui-lead", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "ui", role: "lead" } },
    ],
    [
      "rn-ui-buddy",
      { id: "rn-ui-buddy", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "ui", role: "brainstorm" } },
    ],
    [
      "rn-hub-lead",
      { id: "rn-hub-lead", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "app", role: "lead" } },
    ],
    [
      "rn-spec-1",
      {
        id: "rn-spec-1",
        status: "idle",
        cwd: "/projects/app",
        labels: { team: "app", lane: "ui", role: "worker", specialistTeam: "stm_1_abcdef", specialistRole: "implementer" },
      },
    ],
    [
      "rn-art-lead",
      { id: "rn-art-lead", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "art", role: "lead" } },
    ],
  ]);
}

function makeTeams({ controller = "classic", artController, asleep = false, lanes } = {}) {
  const team = {
    id: "app",
    name: "App",
    controller,
    ...(asleep ? { folder: "Sleep" } : {}),
    lanes: lanes ?? [
      { id: "app", name: "App Hub", hub: true },
      { id: "ui", name: "UI" },
      { id: "art", name: "Art", ...(artController ? { controller: artController } : {}) },
    ],
  };
  return {
    teams: [team],
    folders: [{ name: "Sleep", asleep: true }],
  };
}

const every = { type: "every", everyMs: 60_000 };

test("actual timer + restart + undo: suppresses non-hub legacy lead/Buddy reversibly, preserves project lead, specialist, classic override, manual owner action and pending one-off", async (t) => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const agents = makeAgents();
  const backend = makeFixtureBackend(agents);
  let cfg = makeTeams({ controller: "classic", artController: "classic" });

  // 1. Pre-switch (Classic): persist schedules for legacy lead (agent), legacy Buddy (self, one-off maxRuns=1),
  //    actual project lead, temporary specialist, and explicit classic override lane lead.
  const store1 = createSchedulesStore({ home, backend, now: () => clock.t, tickMs: 20, teamsConfig: () => cfg });
  const schLegacyLead = store1.create({
    name: "old-ui-lead-check",
    prompt: "private ui lead check",
    cadence: every,
    target: { type: "agent", agentId: "rn-ui-lead" },
  });
  const schLegacyBuddy = store1.create({
    name: "old-ui-buddy-oneoff",
    prompt: "private ui buddy pending one-off",
    cadence: every,
    maxRuns: 1,
    target: { type: "self", agentId: "rn-ui-buddy" },
  });
  const schHubLead = store1.create({
    name: "hub-lead-check",
    prompt: "project lead check",
    cadence: every,
    target: { type: "agent", agentId: "rn-hub-lead" },
  });
  const schSpecialist = store1.create({
    name: "specialist-check",
    prompt: "specialist check",
    cadence: every,
    target: { type: "agent", agentId: "rn-spec-1" },
  });
  const schClassicOverride = store1.create({
    name: "art-classic-check",
    prompt: "art classic check",
    cadence: every,
    target: { type: "agent", agentId: "rn-art-lead" },
  });

  // Record prior history on the legacy lead schedule before the switch so we can prove history is retained.
  await store1.runOnce(schLegacyLead.id);
  assert.equal(backend.calls.length, 1);
  assert.equal(backend.calls[0][1], "rn-ui-lead");
  backend.calls.length = 0;

  // 2. Switch project to One Chat (keeping art explicitly classic) and simulate a server restart + actual timer.
  cfg = makeTeams({ controller: "one-chat", artController: "classic" });
  clock.t += 300_000;
  const store2 = createSchedulesStore({ home, backend, now: () => clock.t, tickMs: 15, teamsConfig: () => cfg });
  t.after(() => store2.stop());
  store2.start(); // runs recover() and starts real setInterval timer

  // Advance clock so all active schedules become due on the real timer (do NOT call tick() manually).
  clock.t += 60_000;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const leadLogs = store2.logs(schLegacyLead.id);
    const buddyLogs = store2.logs(schLegacyBuddy.id);
    if (
      leadLogs.some((l) => l.skipped === "legacy-one-chat") &&
      buddyLogs.some((l) => l.skipped === "legacy-one-chat") &&
      backend.calls.length >= 3
    ) {
      break;
    }
    await wait(15);
  }
  store2.stop();

  // Actual project lead, temporary specialist, and explicit classic override all fired; legacy lead/Buddy did NOT.
  const sentTargets = backend.calls.map((c) => c[1]).sort();
  assert.deepEqual(sentTargets, ["rn-art-lead", "rn-hub-lead", "rn-spec-1"]);
  // Private prompts of legacy seats were NEVER forwarded to the hub lead or any other identity.
  for (const [, targetId, text] of backend.calls) {
    assert.doesNotMatch(text, /private ui/, `private legacy prompt leaked to ${targetId}`);
  }

  // Legacy schedules remain active, retain history and pending one-off runCount=0, and log the audit reason.
  const leadAfter = store2.get(schLegacyLead.id);
  assert.equal(leadAfter.status, "active");
  assert.equal(leadAfter.runCount, 0);
  assert.ok(Date.parse(leadAfter.nextRunAt) > clock.t);
  const leadLogs = store2.logs(schLegacyLead.id);
  assert.equal(leadLogs.length, 2, "pre-switch history entry + suppressed audit entry both retained");
  assert.equal(leadLogs[0].trigger, "manual");
  assert.equal(leadLogs[1].skipped, "legacy-one-chat");
  assert.equal(leadLogs[1].reason, "legacy-one-chat-non-hub-seat");
  assert.equal(leadLogs[1].team, "app");
  assert.equal(leadLogs[1].lane, "ui");
  assert.equal(leadLogs[1].role, "lead");

  const buddyAfter = store2.get(schLegacyBuddy.id);
  assert.equal(buddyAfter.status, "active", "pending one-off retained");
  assert.equal(buddyAfter.runCount, 0, "suppressed wake does not consume maxRuns");
  assert.equal(buddyAfter.maxRuns, 1);
  const buddyLogs = store2.logs(schLegacyBuddy.id);
  assert.equal(buddyLogs.length, 1);
  assert.equal(buddyLogs[0].skipped, "legacy-one-chat");
  assert.equal(buddyLogs[0].reason, "legacy-one-chat-non-hub-seat");
  assert.equal(buddyLogs[0].role, "brainstorm");

  // 3. Manual owner action (runOnce) on the legacy seat still goes through while One Chat is active.
  backend.calls.length = 0;
  const manual = await store2.runOnce(schLegacyLead.id);
  assert.equal(manual.result.agentId, "rn-ui-lead");
  assert.equal(backend.calls.length, 1);
  assert.deepEqual(backend.calls[0], ["send", "rn-ui-lead", "private ui lead check", { serverPing: true, skipRedirect: true }]);

  // 4. Undo / rollback to Classic: legacy lead and pending one-off Buddy resume automatically on next tick.
  backend.calls.length = 0;
  cfg = makeTeams({ controller: "classic" });
  clock.t += 60_000;
  await store2.tick();
  const afterUndoTargets = backend.calls.map((c) => c[1]).sort();
  assert.ok(afterUndoTargets.includes("rn-ui-lead"), "legacy lead resumes after rollback");
  assert.ok(afterUndoTargets.includes("rn-ui-buddy"), "pending one-off Buddy fires after rollback");
  assert.equal(store2.get(schLegacyLead.id).runCount, 1);
  assert.equal(store2.get(schLegacyBuddy.id).runCount, 1);
  assert.equal(store2.get(schLegacyBuddy.id).status, "completed");
});

test("project-only One Chat (lanes: []) suppresses stale non-hub lead/Buddy while preserving project lead", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const agents = makeAgents();
  const backend = makeFixtureBackend(agents);
  const cfg = makeTeams({ controller: "one-chat", lanes: [] });
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

  const oldLead = store.create({ prompt: "old ui lead", cadence: every, target: { type: "agent", agentId: "rn-ui-lead" } });
  const oldBuddy = store.create({ prompt: "old ui buddy", cadence: every, target: { type: "self", agentId: "rn-ui-buddy" } });
  const projLead = store.create({ prompt: "proj lead", cadence: every, target: { type: "agent", agentId: "rn-hub-lead" } });

  clock.t += 60_000;
  await store.tick();

  assert.deepEqual(backend.calls.map((c) => c[1]), ["rn-hub-lead"]);
  assert.equal(store.get(projLead.id).runCount, 1);
  assert.equal(store.get(oldLead.id).runCount, 0);
  assert.equal(store.get(oldBuddy.id).runCount, 0);
  assert.equal(store.logs(oldLead.id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(oldBuddy.id)[0].skipped, "legacy-one-chat");
});

test("existing holds (asleep Squad) still block project lead, specialist, classic override, and legacy seats", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const agents = makeAgents();
  const backend = makeFixtureBackend(agents);
  const cfg = makeTeams({ controller: "one-chat", artController: "classic", asleep: true });
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

  const hub = store.create({ prompt: "hub", cadence: every, target: { type: "agent", agentId: "rn-hub-lead" } });
  const spec = store.create({ prompt: "spec", cadence: every, target: { type: "agent", agentId: "rn-spec-1" } });
  const art = store.create({ prompt: "art", cadence: every, target: { type: "agent", agentId: "rn-art-lead" } });

  clock.t += 60_000;
  await store.tick();
  assert.deepEqual(backend.calls, []);
  for (const s of [hub, spec, art]) {
    assert.equal(store.logs(s.id)[0].skipped, "asleep");
    assert.equal(store.get(s.id).status, "active");
    assert.equal(store.get(s.id).runCount, 0);
  }
});

test("expired schedule under One Chat completes cleanly and does not fire even after undo", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const agents = makeAgents();
  const backend = makeFixtureBackend(agents);
  let cfg = makeTeams({ controller: "one-chat" });
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

  const exp = store.create({
    prompt: "expires soon",
    cadence: every,
    expiresAt: new Date(clock.t + 90_000).toISOString(),
    target: { type: "agent", agentId: "rn-ui-lead" },
  });

  // First due tick at +60s: suppressed, still active.
  clock.t += 60_000;
  await store.tick();
  assert.equal(backend.calls.length, 0);
  assert.equal(store.get(exp.id).status, "active");
  assert.equal(store.logs(exp.id)[0].skipped, "legacy-one-chat");

  // Past expiresAt (+120s): completes without firing.
  clock.t += 60_000;
  await store.tick();
  assert.equal(backend.calls.length, 0);
  assert.equal(store.get(exp.id).status, "completed");
  assert.equal(store.get(exp.id).nextRunAt, null);

  // Undo to Classic: completed schedule stays completed and never fires.
  cfg = makeTeams({ controller: "classic" });
  clock.t += 60_000;
  await store.tick();
  assert.equal(backend.calls.length, 0);
  assert.equal(store.get(exp.id).status, "completed");
});

test("races while resolving target: controller switch, delete, pause, and expiry mid-resolve", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const agents = makeAgents();
  let cfg = makeTeams({ controller: "classic" });
  const gates = new Map();
  const backend = makeFixtureBackend(agents, {
    async onFetch(id) {
      const g = gates.get(id);
      if (g) await g.promise;
    },
  });
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

  // 1) Project flips Classic -> One Chat while fetchAgent("rn-ui-lead") is in flight: must suppress!
  const sSwitch = store.create({ prompt: "switch race", cadence: every, target: { type: "agent", agentId: "rn-ui-lead" } });
  const g1 = gate();
  gates.set("rn-ui-lead", g1);
  clock.t += 60_000;
  const tick1 = store.tick();
  await wait(10);
  cfg = makeTeams({ controller: "one-chat" });
  g1.release();
  await tick1;
  gates.delete("rn-ui-lead");
  assert.equal(backend.calls.length, 0, "flip to one-chat while resolving must suppress");
  assert.equal(store.logs(sSwitch.id)[0].skipped, "legacy-one-chat");
  store.delete(sSwitch.id);

  // 2) Schedule deleted while fetchAgent is in flight: no send, no orphan log file.
  cfg = makeTeams({ controller: "classic" });
  const sDel = store.create({ prompt: "delete race", cadence: every, target: { type: "agent", agentId: "rn-hub-lead" } });
  const g2 = gate();
  gates.set("rn-hub-lead", g2);
  clock.t += 60_000;
  const tick2 = store.tick();
  await wait(10);
  store.delete(sDel.id);
  g2.release();
  await tick2;
  gates.delete("rn-hub-lead");
  assert.equal(backend.calls.length, 0, "deleted schedule must not send");
  assert.equal(fs.existsSync(path.join(home, "schedule-logs", `${sDel.id}.jsonl`)), false, "no orphan log file");

  // 3) Schedule paused while fetchAgent is in flight: no send, stays paused with nextRunAt=null.
  const sPause = store.create({ prompt: "pause race", cadence: every, target: { type: "agent", agentId: "rn-hub-lead" } });
  const g3 = gate();
  gates.set("rn-hub-lead", g3);
  clock.t += 60_000;
  const tick3 = store.tick();
  await wait(10);
  store.pause(sPause.id);
  g3.release();
  await tick3;
  gates.delete("rn-hub-lead");
  assert.equal(backend.calls.length, 0, "paused schedule must not send");
  assert.equal(store.get(sPause.id).status, "paused");
  assert.equal(store.get(sPause.id).nextRunAt, null);
  store.delete(sPause.id);

  // 4) Schedule expires while fetchAgent is in flight: completes without sending.
  const sExp = store.create({
    prompt: "expire race",
    cadence: every,
    expiresAt: new Date(clock.t + 65_000).toISOString(),
    target: { type: "agent", agentId: "rn-hub-lead" },
  });
  const g4 = gate();
  gates.set("rn-hub-lead", g4);
  clock.t += 60_000;
  const tick4 = store.tick();
  await wait(10);
  clock.t += 10_000; // crosses expiresAt while fetchAgent is still unresolved
  g4.release();
  await tick4;
  gates.delete("rn-hub-lead");
  assert.equal(backend.calls.length, 0, "schedule expiring mid-resolve must not send");
  assert.equal(store.get(sExp.id).status, "completed");
  assert.equal(store.get(sExp.id).nextRunAt, null);
});

test("no forwarding private prompts to other identities through RunnerBackend revive-redirect", async () => {
  const home = mkHome();
  const teamsFile = path.join(home, "teams.json");
  const cfg = makeTeams({ controller: "classic" });
  fs.writeFileSync(teamsFile, JSON.stringify(cfg), "utf8");
  const prevTeams = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  try {
    const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
    const sentTo = [];
    const oldArchivedLead = {
      id: "rn-old-lead",
      status: "closed",
      archivedAt: Date.UTC(2026, 4, 1),
      cwd: "/projects/app",
      labels: { team: "app", lane: "art", role: "lead", "vs.auto-archived": "1" },
    };
    const liveWinnerLead = {
      id: "rn-live-lead",
      status: "idle",
      cwd: "/projects/app",
      labels: { team: "app", lane: "art", role: "lead" },
    };
    const byId = new Map([
      [oldArchivedLead.id, oldArchivedLead],
      [liveWinnerLead.id, liveWinnerLead],
    ]);

    const fakeClient = {
      async requireRunning() {},
      async startOwned() {},
      async request(method, reqPath, body) {
        if (method === "GET" && (reqPath === "/agents" || reqPath.startsWith("/agents?"))) {
          return { agents: [...byId.values()].map((a) => ({ ...a, meta: { labels: a.labels } })) };
        }
        if (method === "GET" && reqPath.startsWith("/agents/")) {
          const id = decodeURIComponent(reqPath.slice("/agents/".length).split("?")[0]);
          const a = byId.get(id);
          return a ? { ...a, meta: { labels: a.labels } } : null;
        }
        if (method === "POST" && reqPath.endsWith("/input")) {
          const id = decodeURIComponent(reqPath.slice("/agents/".length, -"/input".length));
          sentTo.push({ id, text: body?.text });
          if (id === oldArchivedLead.id) {
            throw Object.assign(new Error("agent is not running"), { status: 409 });
          }
          return { ok: true };
        }
        return {};
      },
    };

    const backend = new RunnerBackend({ client: fakeClient });
    const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
    const sch = store.create({
      prompt: "secret private prompt for old lead only",
      cadence: every,
      target: { type: "agent", agentId: oldArchivedLead.id },
    });

    // Even when Classic allows firing (or owner triggers manually), skipRedirect: true ensures RunnerBackend
    // refuses with LEAD_ALREADY_LIVE instead of forwarding the private prompt to rn-live-lead.
    clock.t += 60_000;
    await store.tick();

    assert.deepEqual(
      sentTo.filter((x) => x.id === liveWinnerLead.id),
      [],
      "private scheduled prompt must NEVER be forwarded to another identity",
    );
    const logs = store.logs(sch.id);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].ok, false);
    assert.match(logs[0].error, /already the live lead/);
  } finally {
    if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = prevTeams;
  }
});
