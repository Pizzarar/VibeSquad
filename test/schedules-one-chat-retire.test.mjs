import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { RunnerHttpError } from "../server/backend/runner-client.mjs";
import { createSchedulesStore } from "../server/schedules.mjs";
import { closeSpecialistTeam, dispatchSpecialistTeam } from "../server/specialist-teams.mjs";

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

test("Classic successor routing preserved (same-scope) while One Chat, self-heartbeat, and out-of-scope redirects stay blocked through RunnerBackend", async () => {
  const home = mkHome();
  const teamsFile = path.join(home, "teams.json");
  let cfg = makeTeams({ controller: "classic" });
  fs.writeFileSync(teamsFile, JSON.stringify(cfg), "utf8");
  const prevTeams = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  try {
    const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
    const sentTo = [];
    const oldArchivedArtLead = {
      id: "rn-old-art-lead",
      status: "closed",
      archivedAt: Date.UTC(2026, 4, 1),
      cwd: "/projects/app",
      labels: { team: "app", lane: "art", role: "lead", "vs.auto-archived": "1" },
    };
    const liveArtLead = {
      id: "rn-live-art-lead",
      status: "idle",
      cwd: "/projects/app",
      labels: { team: "app", lane: "art", role: "lead" },
    };
    const oldArchivedUiLead = {
      id: "rn-old-ui-lead",
      status: "closed",
      archivedAt: Date.UTC(2026, 4, 1),
      cwd: "/projects/app",
      labels: { team: "app", lane: "ui", role: "lead", "vs.auto-archived": "1" },
    };
    const liveUiLead = {
      id: "rn-live-ui-lead",
      status: "idle",
      cwd: "/projects/app",
      labels: { team: "app", lane: "ui", role: "lead" },
    };
    const byId = new Map([
      [oldArchivedArtLead.id, oldArchivedArtLead],
      [liveArtLead.id, liveArtLead],
      [oldArchivedUiLead.id, oldArchivedUiLead],
      [liveUiLead.id, liveUiLead],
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
          sentTo.push({ id, text: body?.displayText ?? body?.text });
          if (id === oldArchivedArtLead.id || id === oldArchivedUiLead.id) {
            throw Object.assign(new Error("agent is not running"), { status: 409 });
          }
          return { ok: true };
        }
        return {};
      },
    };

    const backend = new RunnerBackend({ client: fakeClient });
    const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

    // 1) Classic project: agent-type schedule aimed at handed-off Classic lead routes to live same-scope successor
    //    without recording repeated lastError.
    const schClassicAgent = store.create({
      prompt: "classic art handoff prompt",
      cadence: every,
      target: { type: "agent", agentId: oldArchivedArtLead.id },
    });
    const schClassicSelf = store.create({
      prompt: "classic art self heartbeat",
      cadence: every,
      target: { type: "self", agentId: oldArchivedArtLead.id },
    });

    clock.t += 60_000;
    await store.tick();

    assert.deepEqual(
      sentTo.filter((x) => x.id === liveArtLead.id),
      [{ id: liveArtLead.id, text: "classic art handoff prompt" }],
      "Classic agent-type schedule routes to live same-scope successor; self heartbeat does not redirect",
    );
    const classicAgentLog = store.logs(schClassicAgent.id).at(-1);
    assert.equal(classicAgentLog.ok, true);
    assert.equal(classicAgentLog.agentId, liveArtLead.id);
    assert.equal(classicAgentLog.redirectedFrom, oldArchivedArtLead.id);
    assert.equal(store.get(schClassicAgent.id).lastError, undefined);

    // Self-heartbeat was pruned or refused without redirecting to liveArtLead.
    assert.equal(
      sentTo.filter((x) => x.text === "classic art self heartbeat" && x.id === liveArtLead.id).length,
      0,
      "self heartbeat must never redirect to another agent",
    );
    try { store.delete(schClassicSelf.id); } catch {}

    // 2) Mixed project: app switches to One Chat with art kept Classic.
    //    - Classic lane override (art) still routes to liveArtLead.
    //    - One Chat lane (ui) suppresses automatic wakes AND blocks redirect on manual runOnce.
    sentTo.length = 0;
    cfg = makeTeams({ controller: "one-chat", artController: "classic" });
    fs.writeFileSync(teamsFile, JSON.stringify(cfg), "utf8");
    const schOneChatUi = store.create({
      prompt: "secret private ui prompt",
      cadence: every,
      target: { type: "agent", agentId: oldArchivedUiLead.id },
    });

    clock.t += 60_000;
    await store.tick();
    assert.deepEqual(
      sentTo.filter((x) => x.id === liveArtLead.id),
      [{ id: liveArtLead.id, text: "classic art handoff prompt" }],
      "Classic lane override inside One Chat project preserves successor routing",
    );
    assert.deepEqual(
      sentTo.filter((x) => x.id === liveUiLead.id),
      [],
      "One Chat retired lane does not wake or redirect on automatic tick",
    );
    assert.equal(store.logs(schOneChatUi.id).at(-1).skipped, "legacy-one-chat");

    // Manual runOnce on One Chat legacy seat must still pass skipRedirect: true (no forwarding to liveUiLead).
    sentTo.length = 0;
    await store.runOnce(schOneChatUi.id);
    assert.deepEqual(
      sentTo.filter((x) => x.id === liveUiLead.id),
      [],
      "manual runOnce on One Chat legacy seat must NEVER forward private prompt to another identity",
    );
    assert.match(store.logs(schOneChatUi.id).at(-1).error, /already the live lead/);

    // 3) Full One Chat (no art Classic override) suppresses art; rollback to Classic restores successor routing.
    sentTo.length = 0;
    cfg = makeTeams({ controller: "one-chat" });
    fs.writeFileSync(teamsFile, JSON.stringify(cfg), "utf8");
    clock.t += 60_000;
    await store.tick();
    assert.equal(sentTo.filter((x) => x.id === liveArtLead.id).length, 0);
    assert.equal(store.logs(schClassicAgent.id).at(-1).skipped, "legacy-one-chat");

    // Rollback to Classic -> successor routing resumes cleanly.
    sentTo.length = 0;
    cfg = makeTeams({ controller: "classic" });
    fs.writeFileSync(teamsFile, JSON.stringify(cfg), "utf8");
    clock.t += 60_000;
    await store.tick();
    assert.deepEqual(
      sentTo.filter((x) => x.id === liveArtLead.id),
      [{ id: liveArtLead.id, text: "classic art handoff prompt" }],
      "rollback to Classic restores same-scope successor routing",
    );
    assert.equal(store.get(schClassicAgent.id).lastError, undefined);
  } finally {
    if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = prevTeams;
  }
});

test("hub roles under One Chat: suppresses hub Buddy/brainstorm, former roles, archived hub lead, and project-only/no-lane while preserving live project lead, valid specialists, digest, new-agent, manual action, pending one-off and rollback", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const agents = new Map([
    ["rn-hub-lead", { id: "rn-hub-lead", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "app", role: "lead" } }],
    ["rn-hub-lead-resumable", { id: "rn-hub-lead-resumable", status: "closed", resumable: true, cwd: "/projects/app", labels: { team: "app", lane: "app", role: "lead" } }],
    ["rn-hub-lead-archived", { id: "rn-hub-lead-archived", status: "closed", archivedAt: Date.UTC(2026, 4, 1), cwd: "/projects/app", labels: { team: "app", lane: "app", role: "lead" } }],
    ["rn-hub-buddy", { id: "rn-hub-buddy", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "app", role: "brainstorm" } }],
    ["rn-hub-buddy-alias", { id: "rn-hub-buddy-alias", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "app", role: "buddy" } }],
    ["rn-hub-former-lead", { id: "rn-hub-former-lead", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "app", role: "former-lead" } }],
    ["rn-hub-former-buddy", { id: "rn-hub-former-buddy", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "app", role: "former-brainstorm" } }],
    ["rn-hub-old-lead", { id: "rn-hub-old-lead", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "app", role: "old-lead" } }],
    ["rn-hub-stray-spec", { id: "rn-hub-stray-spec", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "app", role: "brainstorm", specialistTeam: "stm_1_abcdef" } }],
    ["rn-nolane-buddy", { id: "rn-nolane-buddy", status: "idle", cwd: "/projects/app", labels: { team: "app", role: "brainstorm" } }],
    ["rn-nolane-former", { id: "rn-nolane-former", status: "idle", cwd: "/projects/app", labels: { team: "app", role: "former-lead" } }],
    ["rn-nolane-lead", { id: "rn-nolane-lead", status: "idle", cwd: "/projects/app", labels: { team: "app", role: "lead" } }],
    ["rn-hub-spec", { id: "rn-hub-spec", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "app", role: "worker", specialistTeam: "stm_1_abcdef", specialistRole: "reviewer" } }],
    ["rn-hub-digest", { id: "rn-hub-digest", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "app", role: "digest", digestFor: "rn-hub-lead" } }],
  ]);
  const backend = makeFixtureBackend(agents);
  let cfg = makeTeams({ controller: "one-chat" });
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

  const sHubLead = store.create({ prompt: "hub lead", cadence: every, target: { type: "agent", agentId: "rn-hub-lead" } });
  const sHubResumable = store.create({ prompt: "hub resumable", cadence: every, target: { type: "agent", agentId: "rn-hub-lead-resumable" } });
  const sHubArchived = store.create({ prompt: "private archived hub lead", cadence: every, target: { type: "agent", agentId: "rn-hub-lead-archived" } });
  const sHubBuddy = store.create({ prompt: "private hub buddy", cadence: every, maxRuns: 1, target: { type: "self", agentId: "rn-hub-buddy" } });
  const sHubBuddyAlias = store.create({ prompt: "private hub buddy alias", cadence: every, target: { type: "agent", agentId: "rn-hub-buddy-alias" } });
  const sHubFormerLead = store.create({ prompt: "private former lead", cadence: every, target: { type: "agent", agentId: "rn-hub-former-lead" } });
  const sHubFormerBuddy = store.create({ prompt: "private former buddy", cadence: every, target: { type: "agent", agentId: "rn-hub-former-buddy" } });
  const sHubOldLead = store.create({ prompt: "private old lead", cadence: every, target: { type: "agent", agentId: "rn-hub-old-lead" } });
  const sHubStraySpec = store.create({ prompt: "private stray spec", cadence: every, target: { type: "agent", agentId: "rn-hub-stray-spec" } });
  const sNoLaneBuddy = store.create({ prompt: "private nolane buddy", cadence: every, target: { type: "self", agentId: "rn-nolane-buddy" } });
  const sNoLaneFormer = store.create({ prompt: "private nolane former", cadence: every, target: { type: "agent", agentId: "rn-nolane-former" } });
  const sNoLaneLead = store.create({ prompt: "nolane lead", cadence: every, target: { type: "agent", agentId: "rn-nolane-lead" } });
  const sHubSpec = store.create({ prompt: "hub spec", cadence: every, target: { type: "agent", agentId: "rn-hub-spec" } });
  const sHubDigest = store.create({ prompt: "hub digest", cadence: every, target: { type: "agent", agentId: "rn-hub-digest" } });
  const sNewAgent = store.create({ prompt: "new job", cadence: every, target: { type: "new-agent", config: { provider: "claude", cwd: "/projects/app" } } });

  clock.t += 60_000;
  await store.tick();

  const sentIds = backend.calls.filter((c) => c[0] === "send").map((c) => c[1]).sort();
  assert.deepEqual(sentIds, ["rn-hub-digest", "rn-hub-lead", "rn-hub-lead-resumable", "rn-hub-spec", "rn-nolane-lead"]);
  assert.equal(backend.calls.filter((c) => c[0] === "create").length, 1, "new-agent job preserved");
  for (const call of backend.calls) {
    const text = call[0] === "send" ? call[2] : call[1]?.initialPrompt ?? "";
    assert.doesNotMatch(text, /^private /);
  }

  for (const sup of [sHubArchived, sHubBuddy, sHubBuddyAlias, sHubFormerLead, sHubFormerBuddy, sHubOldLead, sHubStraySpec, sNoLaneBuddy, sNoLaneFormer]) {
    assert.equal(store.get(sup.id).runCount, 0, `${sup.id} suppressed without consuming runCount`);
    assert.equal(store.get(sup.id).status, "active");
    assert.equal(store.logs(sup.id)[0].skipped, "legacy-one-chat");
    assert.equal(store.logs(sup.id)[0].reason, "legacy-one-chat-hub-seat");
  }
  assert.equal(store.get(sHubBuddy.id).maxRuns, 1, "pending one-off preserved");

  // Project-only One Chat (lanes: []): hub Buddy & former roles with lane===team.id or no lane are also suppressed.
  backend.calls.length = 0;
  cfg = makeTeams({ controller: "one-chat", lanes: [] });
  clock.t += 60_000;
  await store.tick();
  const projOnlySent = backend.calls.filter((c) => c[0] === "send").map((c) => c[1]).sort();
  assert.deepEqual(projOnlySent, ["rn-hub-digest", "rn-hub-lead", "rn-hub-lead-resumable", "rn-hub-spec", "rn-nolane-lead"]);

  // Manual owner action on suppressed hub Buddy still goes through.
  backend.calls.length = 0;
  await store.runOnce(sHubBuddy.id);
  assert.deepEqual(backend.calls, [["send", "rn-hub-buddy", "private hub buddy", { serverPing: true, skipRedirect: true }]]);

  // Rollback to Classic: pending one-off hub Buddy resumes and completes.
  backend.calls.length = 0;
  cfg = makeTeams({ controller: "classic" });
  clock.t += 60_000;
  await store.tick();
  const afterRollback = backend.calls.filter((c) => c[0] === "send").map((c) => c[1]);
  assert.ok(afterRollback.includes("rn-hub-buddy"), "hub Buddy pending one-off resumes after rollback");
  assert.equal(store.get(sHubBuddy.id).runCount, 1);
  assert.equal(store.get(sHubBuddy.id).status, "completed");
});

test("two projects sharing lane IDs: isolates One Chat vs Classic by team, cwd fallback, ambiguity guard, and teamMismatch", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = {
    teams: [
      {
        id: "alpha",
        name: "Alpha",
        controller: "one-chat",
        paths: ["/projects/alpha"],
        lanes: [
          { id: "alpha", name: "Alpha Hub", hub: true },
          { id: "ui", name: "UI" },
          { id: "only-alpha", name: "Only Alpha" },
        ],
      },
      {
        id: "beta",
        name: "Beta",
        controller: "classic",
        paths: ["/projects/beta"],
        lanes: [
          { id: "beta", name: "Beta Hub", hub: true },
          { id: "ui", name: "UI" },
        ],
      },
    ],
    folders: [{ name: "Sleep", asleep: true }],
  };
  const agents = new Map([
    ["rn-alpha-ui", { id: "rn-alpha-ui", status: "idle", cwd: "/projects/alpha", labels: { team: "alpha", lane: "ui", role: "lead" } }],
    ["rn-beta-ui", { id: "rn-beta-ui", status: "idle", cwd: "/projects/beta", labels: { team: "beta", lane: "ui", role: "lead" } }],
    // Missing labels.team: cwd disambiguates shared lane "ui" to beta (Classic) vs alpha (One Chat).
    ["rn-beta-ui-cwd", { id: "rn-beta-ui-cwd", status: "idle", cwd: "/projects/beta", labels: { lane: "ui", role: "lead" } }],
    ["rn-alpha-ui-cwd", { id: "rn-alpha-ui-cwd", status: "idle", cwd: "/projects/alpha", labels: { lane: "ui", role: "lead" } }],
    // Missing labels.team AND unmatched cwd: shared lane "ui" is ambiguous across projects -> fail closed (do not suppress).
    ["rn-ambig-ui", { id: "rn-ambig-ui", status: "idle", cwd: "/other/place", labels: { lane: "ui", role: "lead" } }],
    // Explicit team="beta" with a lane name that only exists in alpha: must NOT cross-attribute to alpha.
    ["rn-beta-mismatch", { id: "rn-beta-mismatch", status: "idle", cwd: "/projects/beta", labels: { team: "beta", lane: "only-alpha", role: "lead" } }],
  ]);
  const backend = makeFixtureBackend(agents);
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

  const sAlpha = store.create({ prompt: "alpha ui", cadence: every, target: { type: "agent", agentId: "rn-alpha-ui" } });
  const sBeta = store.create({ prompt: "beta ui", cadence: every, target: { type: "agent", agentId: "rn-beta-ui" } });
  const sBetaCwd = store.create({ prompt: "beta ui cwd", cadence: every, target: { type: "agent", agentId: "rn-beta-ui-cwd" } });
  const sAlphaCwd = store.create({ prompt: "alpha ui cwd", cadence: every, target: { type: "agent", agentId: "rn-alpha-ui-cwd" } });
  const sAmbig = store.create({ prompt: "ambig ui", cadence: every, target: { type: "agent", agentId: "rn-ambig-ui" } });
  const sMismatch = store.create({ prompt: "beta mismatch", cadence: every, target: { type: "agent", agentId: "rn-beta-mismatch" } });

  clock.t += 60_000;
  await store.tick();

  const sentIds = backend.calls.map((c) => c[1]).sort();
  assert.deepEqual(sentIds, ["rn-ambig-ui", "rn-beta-mismatch", "rn-beta-ui", "rn-beta-ui-cwd"]);
  assert.equal(store.logs(sAlpha.id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(sAlphaCwd.id)[0].skipped, "legacy-one-chat");
  assert.equal(store.get(sBeta.id).runCount, 1);
  assert.equal(store.get(sBetaCwd.id).runCount, 1);
  assert.equal(store.get(sAmbig.id).runCount, 1);
  assert.equal(store.get(sMismatch.id).runCount, 1);
});

test("both mixed override directions: One Chat project with Classic lane/hub override (including alias) AND Classic project with One Chat lane/hub override", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = {
    teams: [
      {
        // Direction A: project One Chat, explicit Classic overrides on hub and feature lane "art" (with alias).
        id: "proj-a",
        name: "Proj A",
        controller: "one-chat",
        lanes: [
          { id: "proj-a", name: "Proj A Hub", hub: true, controller: "classic" },
          { id: "ui", name: "UI" },
          { id: "billing", name: "Billing", controller: "one-chat" },
          { id: "art", name: "Art", aliases: ["artwork"], controller: "classic" },
        ],
      },
      {
        // Direction B: project Classic, explicit One Chat overrides on hub and feature lane "ui".
        id: "proj-b",
        name: "Proj B",
        controller: "classic",
        lanes: [
          { id: "proj-b", name: "Proj B Hub", hub: true, controller: "one-chat" },
          { id: "ui", name: "UI", controller: "one-chat" },
          { id: "art", name: "Art" },
        ],
      },
    ],
    folders: [{ name: "Sleep", asleep: true }],
  };
  const agents = new Map([
    // Direction A (project-wide One Chat: non-hub persistent seats stay retired even with explicit lane controller="one-chat")
    ["rn-a-hub-buddy", { id: "rn-a-hub-buddy", status: "idle", labels: { team: "proj-a", lane: "proj-a", role: "brainstorm" } }],
    ["rn-a-ui-lead", { id: "rn-a-ui-lead", status: "idle", labels: { team: "proj-a", lane: "ui", role: "lead" } }],
    ["rn-a-billing-lead", { id: "rn-a-billing-lead", status: "idle", labels: { team: "proj-a", lane: "billing", role: "lead" } }],
    ["rn-a-art-alias", { id: "rn-a-art-alias", status: "idle", labels: { team: "proj-a", lane: "artwork", role: "lead" } }],
    // Direction B (Classic project with explicit lane-only One Chat: live feature lead fires, retired/Buddy/former suppressed)
    ["rn-b-hub-lead", { id: "rn-b-hub-lead", status: "idle", labels: { team: "proj-b", lane: "proj-b", role: "lead" } }],
    ["rn-b-hub-buddy", { id: "rn-b-hub-buddy", status: "idle", labels: { team: "proj-b", lane: "proj-b", role: "brainstorm" } }],
    ["rn-b-hub-former", { id: "rn-b-hub-former", status: "idle", labels: { team: "proj-b", lane: "proj-b", role: "former-lead" } }],
    ["rn-b-ui-lead", { id: "rn-b-ui-lead", status: "idle", labels: { team: "proj-b", lane: "ui", role: "lead" } }],
    ["rn-b-ui-buddy", { id: "rn-b-ui-buddy", status: "idle", labels: { team: "proj-b", lane: "ui", role: "brainstorm" } }],
    ["rn-b-ui-former", { id: "rn-b-ui-former", status: "idle", labels: { team: "proj-b", lane: "ui", role: "former-lead" } }],
    ["rn-b-ui-archived", { id: "rn-b-ui-archived", status: "closed", archivedAt: clock.t - 1000, labels: { team: "proj-b", lane: "ui", role: "lead" } }],
    ["rn-b-ui-stray-spec", { id: "rn-b-ui-stray-spec", status: "idle", labels: { team: "proj-b", lane: "ui", role: "lead", specialistTeam: "stm_2_999999" } }],
    ["rn-b-ui-spec", { id: "rn-b-ui-spec", status: "idle", labels: { team: "proj-b", lane: "ui", role: "worker", specialistTeam: "stm_2_123456", specialistRole: "implementer" } }],
    ["rn-b-art-lead", { id: "rn-b-art-lead", status: "idle", labels: { team: "proj-b", lane: "art", role: "lead" } }],
    ["rn-b-art-buddy", { id: "rn-b-art-buddy", status: "idle", labels: { team: "proj-b", lane: "art", role: "brainstorm" } }],
  ]);
  const backend = makeFixtureBackend(agents);
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

  const ids = {};
  for (const agentId of agents.keys()) {
    ids[agentId] = store.create({ prompt: `ping ${agentId}`, cadence: every, target: { type: "agent", agentId } });
  }

  clock.t += 60_000;
  await store.tick();

  const sentIds = backend.calls.map((c) => c[1]).sort();
  assert.deepEqual(sentIds, [
    "rn-a-art-alias",
    "rn-a-hub-buddy",
    "rn-b-art-buddy",
    "rn-b-art-lead",
    "rn-b-hub-lead",
    "rn-b-ui-lead",
    "rn-b-ui-spec",
  ]);
  const optsByAgent = new Map(backend.calls.map((c) => [c[1], c[3]]));
  assert.deepEqual(optsByAgent.get("rn-b-ui-lead"), { serverPing: true, skipRedirect: true }, "lane-only One Chat lead does not use Classic redirect");
  assert.deepEqual(optsByAgent.get("rn-b-art-lead"), { serverPing: true }, "Classic sibling lane keeps Classic redirect");
  assert.equal(store.logs(ids["rn-a-ui-lead"].id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(ids["rn-a-billing-lead"].id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(ids["rn-b-hub-buddy"].id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(ids["rn-b-hub-former"].id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(ids["rn-b-ui-buddy"].id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(ids["rn-b-ui-former"].id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(ids["rn-b-ui-archived"].id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(ids["rn-b-ui-stray-spec"].id)[0].skipped, "legacy-one-chat");
});

test("fallback identity: cwd-only lane path, cwd-only team root, parent chain, and listAgents meta.labels fallback", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = {
    teams: [
      {
        id: "app",
        name: "App",
        controller: "one-chat",
        paths: ["/projects/app"],
        lanes: [
          { id: "app", name: "App Hub", hub: true },
          { id: "ui", name: "UI", paths: ["/projects/app/ui"] },
        ],
      },
    ],
    folders: [{ name: "Sleep", asleep: true }],
  };
  const agents = new Map([
    // Cwd-only matching lane path (no team/lane labels)
    ["rn-cwd-lane-lead", { id: "rn-cwd-lane-lead", status: "idle", cwd: "/projects/app/ui", labels: { role: "lead" } }],
    // Cwd-only matching team root on multi-lane One Chat project (no team/lane labels)
    ["rn-cwd-root-buddy", { id: "rn-cwd-root-buddy", status: "idle", cwd: "/projects/app", labels: { role: "brainstorm" } }],
    // Parent-chain fallback (no team/lane/cwd on child)
    ["rn-parent-ui", { id: "rn-parent-ui", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "ui", role: "worker" } }],
    ["rn-child-buddy", { id: "rn-child-buddy", status: "idle", labels: { role: "brainstorm", "vs.parent": "rn-parent-ui" } }],
    // Hub lead via meta.labels (listAgents-only backend)
    ["rn-meta-hub-lead", { id: "rn-meta-hub-lead", status: "idle", meta: { labels: { team: "app", lane: "app", role: "lead" } } }],
    ["rn-meta-hub-buddy", { id: "rn-meta-hub-buddy", status: "idle", meta: { labels: { team: "app", lane: "app", role: "brainstorm" } } }],
  ]);

  const calls = [];
  const listOnlyBackend = {
    calls,
    async listAgents() {
      return [...agents.values()];
    },
    async createAgent(a) {
      calls.push(["create", a]);
      return { id: "rn-new" };
    },
    async sendAgentPrompt(id, text, opts) {
      calls.push(["send", id, text, opts]);
      return { ok: true };
    },
  };

  const store = createSchedulesStore({ home, backend: listOnlyBackend, now: () => clock.t, teamsConfig: () => cfg });
  const sCwdLane = store.create({ prompt: "cwd lane", cadence: every, target: { type: "agent", agentId: "rn-cwd-lane-lead" } });
  const sCwdRoot = store.create({ prompt: "cwd root", cadence: every, target: { type: "self", agentId: "rn-cwd-root-buddy" } });
  const sChild = store.create({ prompt: "child buddy", cadence: every, target: { type: "agent", agentId: "rn-child-buddy" } });
  const sMetaLead = store.create({ prompt: "meta hub lead", cadence: every, target: { type: "agent", agentId: "rn-meta-hub-lead" } });
  const sMetaBuddy = store.create({ prompt: "meta hub buddy", cadence: every, target: { type: "agent", agentId: "rn-meta-hub-buddy" } });

  clock.t += 60_000;
  await store.tick();

  assert.deepEqual(calls.map((c) => c[1]), ["rn-meta-hub-lead"]);
  for (const sup of [sCwdLane, sCwdRoot, sChild, sMetaBuddy]) {
    assert.equal(store.get(sup.id).runCount, 0);
    assert.equal(store.logs(sup.id)[0].skipped, "legacy-one-chat");
  }
});

test("faulted registry (case-colliding team or lane IDs) fails closed to Classic and resumes One Chat once fixed", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const agents = new Map([
    ["rn-ui-lead", { id: "rn-ui-lead", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "ui", role: "lead" } }],
    ["rn-hub-buddy", { id: "rn-hub-buddy", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "app", role: "brainstorm" } }],
  ]);
  const backend = makeFixtureBackend(agents);

  // 1) Case-colliding team IDs: "app" and "APP"
  let cfg = {
    teams: [
      { id: "app", name: "App", controller: "one-chat", lanes: [{ id: "app", hub: true }, { id: "ui" }] },
      { id: "APP", name: "App Dup", controller: "one-chat", lanes: [] },
    ],
    folders: [{ name: "Sleep", asleep: true }],
  };
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
  const sLead = store.create({ prompt: "ui lead", cadence: every, target: { type: "agent", agentId: "rn-ui-lead" } });
  const sHubBuddy = store.create({ prompt: "hub buddy", cadence: every, target: { type: "self", agentId: "rn-hub-buddy" } });

  clock.t += 60_000;
  await store.tick();
  assert.deepEqual(backend.calls.map((c) => c[1]).sort(), ["rn-hub-buddy", "rn-ui-lead"], "team collision fails closed to Classic");

  // 2) Case-colliding lane IDs within a team: "ui" and "UI"
  backend.calls.length = 0;
  cfg = {
    teams: [
      { id: "app", name: "App", controller: "one-chat", lanes: [{ id: "app", hub: true }, { id: "ui" }, { id: "UI" }] },
    ],
    folders: [{ name: "Sleep", asleep: true }],
  };
  clock.t += 60_000;
  await store.tick();
  assert.deepEqual(backend.calls.map((c) => c[1]).sort(), ["rn-hub-buddy", "rn-ui-lead"], "lane collision fails closed to Classic");

  // 3) Fix collision: One Chat suppression takes effect immediately on next tick.
  backend.calls.length = 0;
  cfg = makeTeams({ controller: "one-chat" });
  clock.t += 60_000;
  await store.tick();
  assert.deepEqual(backend.calls, []);
  assert.equal(store.logs(sLead.id).at(-1).skipped, "legacy-one-chat");
  assert.equal(store.logs(sHubBuddy.id).at(-1).skipped, "legacy-one-chat");
});

test("demonstrably live temporary specialists in One Chat (zero lane setup) receive scheduled delivery while retired lanes, stray labels, and closed teams stay suppressed", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  // Project-only One Chat for alpha (lanes: [] — no manual lane setup) and multi-lane One Chat for beta.
  const cfg = {
    teams: [
      { id: "alpha", name: "Alpha", controller: "one-chat", lanes: [] },
      {
        id: "beta",
        name: "Beta",
        controller: "one-chat",
        lanes: [
          { id: "beta", name: "Beta Hub", hub: true },
          { id: "ui", name: "UI" },
        ],
      },
    ],
    folders: [{ name: "Sleep", asleep: true }],
  };

  // Open a real temporary specialist team in alpha (project-only scope, no laneId needed).
  const opened = await dispatchSpecialistTeam(
    { teamId: "alpha" },
    {
      name: "perf-audit-team",
      members: [
        { role: "lead", profile: "Implement", title: "Specialist Lead", agentId: "rn-alpha-spec-lead" },
        { role: "implementer", profile: "Implement", title: "Specialist Worker", agentId: "rn-alpha-spec-worker" },
        { role: "lead", profile: "Implement", title: "Archived Specialist Lead", agentId: "rn-alpha-spec-archived" },
      ],
    },
    { homeDir: home, now: () => clock.t },
  );
  const teamId = opened.team.id;

  const agents = new Map([
    // Demonstrably live temporary specialists in open team (no lane setup required).
    ["rn-alpha-spec-lead", { id: "rn-alpha-spec-lead", status: "idle", labels: { team: "alpha", role: "lead", specialistTeam: teamId, specialistRole: "lead" } }],
    ["rn-alpha-spec-worker", { id: "rn-alpha-spec-worker", status: "idle", labels: { team: "alpha", role: "worker", specialistTeam: teamId, specialistRole: "implementer" } }],
    // Archived specialist member (even while team record is open) must be suppressed.
    ["rn-alpha-spec-archived", { id: "rn-alpha-spec-archived", status: "closed", archivedAt: clock.t - 1000, labels: { team: "alpha", role: "lead", specialistTeam: teamId } }],
    // Stray specialistTeam label on a legacy non-hub lead (not a member of the open team) must stay suppressed.
    ["rn-alpha-stray-ui-lead", { id: "rn-alpha-stray-ui-lead", status: "idle", labels: { team: "alpha", lane: "ui", role: "lead", specialistTeam: teamId } }],
    // Retired persistent non-hub lead in beta must stay suppressed (never revived).
    ["rn-beta-ui-lead", { id: "rn-beta-ui-lead", status: "idle", labels: { team: "beta", lane: "ui", role: "lead" } }],
    // Cross-project spoofed label pointing at alpha's open team must stay suppressed.
    ["rn-beta-spoof-lead", { id: "rn-beta-spoof-lead", status: "idle", labels: { team: "beta", lane: "ui", role: "lead", specialistTeam: teamId } }],
  ]);

  const backend = makeFixtureBackend(agents);
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
  const ids = {};
  for (const agentId of agents.keys()) {
    ids[agentId] = store.create({ prompt: `check ${agentId}`, cadence: every, target: { type: "agent", agentId } });
  }

  // Tick 1: open specialist team -> only the two live members fire.
  clock.t += 60_000;
  await store.tick();
  assert.deepEqual(
    backend.calls.map((c) => c[1]).sort(),
    ["rn-alpha-spec-lead", "rn-alpha-spec-worker"],
    "only demonstrably live temporary specialists fire",
  );
  for (const supId of ["rn-alpha-spec-archived", "rn-alpha-stray-ui-lead", "rn-beta-ui-lead", "rn-beta-spoof-lead"]) {
    assert.equal(store.logs(ids[supId].id).at(-1).skipped, "legacy-one-chat", `${supId} must be suppressed`);
  }

  // Close the specialist team -> rn-alpha-spec-lead is immediately suppressed on the next tick.
  await closeSpecialistTeam({ teamId: "alpha" }, teamId, { outcome: "completed", summary: "done" }, { homeDir: home, now: () => clock.t });
  backend.calls.length = 0;
  clock.t += 60_000;
  await store.tick();
  assert.equal(
    backend.calls.some((c) => c[1] === "rn-alpha-spec-lead"),
    false,
    "closed specialist team lead must be suppressed",
  );
  assert.equal(store.logs(ids["rn-alpha-spec-lead"].id).at(-1).skipped, "legacy-one-chat");
});

test("bounded skip noise (idea-4698 L1): consecutive identical legacy-one-chat skips coalesce and preserve pre-switch history", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const agents = makeAgents();
  const backend = makeFixtureBackend(agents);
  let cfg = makeTeams({ controller: "classic" });
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

  const sch = store.create({ prompt: "ui lead check", cadence: every, target: { type: "agent", agentId: "rn-ui-lead" } });
  // Record pre-switch run history.
  await store.runOnce(sch.id);
  assert.equal(store.logs(sch.id).length, 1);

  // Switch to One Chat and run 25 consecutive due ticks.
  cfg = makeTeams({ controller: "one-chat" });
  for (let i = 0; i < 25; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }

  const logs = store.logs(sch.id);
  assert.equal(logs.length, 2, "25 consecutive skips coalesce into 1 audit entry, preserving pre-switch history");
  assert.equal(logs[0].trigger, "manual");
  assert.equal(logs[1].skipped, "legacy-one-chat");
  assert.equal(logs[1].skipCount, 25);
  assert.ok(logs[1].lastSkippedAt);

  // Rollback to Classic -> runs cleanly, then switching back starts a new skip episode.
  cfg = makeTeams({ controller: "classic" });
  clock.t += 60_000;
  await store.tick();
  assert.equal(store.logs(sch.id).length, 3);
  assert.equal(store.logs(sch.id)[2].ok, true);
  assert.equal(store.logs(sch.id)[2].skipped, undefined);

  cfg = makeTeams({ controller: "one-chat" });
  clock.t += 60_000;
  await store.tick();
  assert.equal(store.logs(sch.id).length, 4);
  assert.equal(store.logs(sch.id)[3].skipped, "legacy-one-chat");
});

test("lane vs project holds (idea-4698 L2): held lane blocks only that lane while project hold blocks all lanes without leaking to other projects", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = {
    teams: [
      {
        id: "app",
        name: "App",
        controller: "one-chat",
        lanes: [
          { id: "app", name: "App Hub", hub: true },
          { id: "ui", name: "UI" },
          { id: "art", name: "Art", controller: "classic" },
        ],
      },
      {
        id: "beta",
        name: "Beta",
        controller: "classic",
        lanes: [{ id: "beta", name: "Beta Hub", hub: true }],
      },
    ],
    folders: [{ name: "Sleep", asleep: true }],
  };
  const agents = new Map([
    ["rn-app-hub", { id: "rn-app-hub", status: "idle", labels: { team: "app", lane: "app", role: "lead" } }],
    ["rn-app-ui-spec", { id: "rn-app-ui-spec", status: "idle", labels: { team: "app", lane: "ui", role: "worker", specialistTeam: "stm_1_111111" } }],
    ["rn-app-art-lead", { id: "rn-app-art-lead", status: "idle", labels: { team: "app", lane: "art", role: "lead" } }],
    ["rn-beta-hub", { id: "rn-beta-hub", status: "idle", labels: { team: "beta", lane: "beta", role: "lead" } }],
  ]);

  const schedulerDir = path.join(home, "studio-scheduler");
  const schedulerFile = path.join(schedulerDir, "state.json");
  let writeSeq = 0;
  const writeSchedulerState = (state) => {
    fs.mkdirSync(schedulerDir, { recursive: true });
    const tmp = `${schedulerFile}.${++writeSeq}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...state }), "utf8");
    fs.renameSync(tmp, schedulerFile);
  };

  // 1) Lane-scoped hold on app/ui only (art has active work, app project itself is NOT held).
  writeSchedulerState({
    projects: { app: { posture: "push" }, beta: { posture: "push" } },
    work: {
      "w-ui": { workId: "w-ui", project: "app", lane: "ui", state: "held" },
      "w-art": { workId: "w-art", project: "app", lane: "art", state: "active" },
    },
  });

  const backend = makeFixtureBackend(agents);
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
  const sHub = store.create({ prompt: "hub", cadence: every, target: { type: "agent", agentId: "rn-app-hub" } });
  const sUiSpec = store.create({ prompt: "ui spec", cadence: every, target: { type: "agent", agentId: "rn-app-ui-spec" } });
  const sArt = store.create({ prompt: "art", cadence: every, target: { type: "agent", agentId: "rn-app-art-lead" } });
  const sBeta = store.create({ prompt: "beta", cadence: every, target: { type: "agent", agentId: "rn-beta-hub" } });

  clock.t += 60_000;
  await store.tick();

  assert.deepEqual(
    backend.calls.map((c) => c[1]).sort(),
    ["rn-app-art-lead", "rn-app-hub", "rn-beta-hub"],
    "lane hold on app/ui blocks only app/ui, not app/art, app/hub, or beta",
  );
  assert.equal(store.logs(sUiSpec.id).at(-1).skipped, "asleep");

  // 2) Project-level hold on app blocks every lane of app (hub, ui, classic art) without affecting beta.
  backend.calls.length = 0;
  writeSchedulerState({
    projects: { app: { posture: "park" }, beta: { posture: "push" } },
    work: {
      "w-ui": { workId: "w-ui", project: "app", lane: "ui", state: "held" },
      "w-art": { workId: "w-art", project: "app", lane: "art", state: "active" },
    },
  });

  clock.t += 60_000;
  await store.tick();

  assert.deepEqual(
    backend.calls.map((c) => c[1]),
    ["rn-beta-hub"],
    "project hold blocks all app lanes (hub, ui, classic art) while beta continues",
  );
  assert.equal(store.logs(sHub.id).at(-1).skipped, "asleep");
  assert.equal(store.logs(sArt.id).at(-1).skipped, "asleep");
  assert.equal(store.logs(sBeta.id).at(-1).ok, true);
});

test("Classic successor scope guard: rejects redirect for faulted registry, ambiguous shared lane, team/lane mismatch, and unlabelled multi-lane agent", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  let cfg = {
    teams: [
      {
        id: "alpha",
        name: "Alpha",
        controller: "classic",
        lanes: [
          { id: "alpha", name: "Alpha Hub", hub: true },
          { id: "ui", name: "UI" },
          { id: "only-alpha", name: "Only Alpha" },
        ],
      },
      {
        id: "beta",
        name: "Beta",
        controller: "classic",
        lanes: [
          { id: "beta", name: "Beta Hub", hub: true },
          { id: "ui", name: "UI" },
        ],
      },
      {
        id: "solo",
        name: "Solo",
        controller: "classic",
        lanes: [],
      },
    ],
    folders: [{ name: "Sleep", asleep: true }],
  };
  const agents = new Map([
    ["rn-valid-classic", { id: "rn-valid-classic", status: "idle", labels: { team: "alpha", lane: "ui", role: "lead" } }],
    ["rn-solo-classic", { id: "rn-solo-classic", status: "idle", labels: { team: "solo", role: "lead" } }],
    ["rn-ambig-lane", { id: "rn-ambig-lane", status: "idle", labels: { lane: "ui", role: "lead" } }],
    ["rn-mismatch", { id: "rn-mismatch", status: "idle", labels: { team: "beta", lane: "only-alpha", role: "lead" } }],
    ["rn-unlabelled-multi", { id: "rn-unlabelled-multi", status: "idle", labels: { team: "alpha", role: "lead" } }],
    ["rn-former-classic", { id: "rn-former-classic", status: "idle", labels: { team: "alpha", lane: "ui", role: "former-lead" } }],
  ]);
  const backend = makeFixtureBackend(agents);
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

  const idsByAgent = new Map();
  for (const agentId of agents.keys()) {
    idsByAgent.set(agentId, store.create({ prompt: `ping ${agentId}`, cadence: every, target: { type: "agent", agentId } }));
  }

  clock.t += 60_000;
  await store.tick();

  const optsByAgent = new Map(backend.calls.map((c) => [c[1], c[3]]));
  assert.deepEqual(optsByAgent.get("rn-valid-classic"), { serverPing: true }, "validated Classic lane allows redirect");
  assert.deepEqual(optsByAgent.get("rn-solo-classic"), { serverPing: true }, "validated project-only Classic allows redirect");
  assert.deepEqual(optsByAgent.get("rn-ambig-lane"), { serverPing: true, skipRedirect: true }, "ambiguous lane blocks redirect");
  assert.deepEqual(optsByAgent.get("rn-mismatch"), { serverPing: true, skipRedirect: true }, "team/lane mismatch blocks redirect");
  assert.deepEqual(optsByAgent.get("rn-unlabelled-multi"), { serverPing: true, skipRedirect: true }, "unlabelled multi-lane agent blocks redirect");
  // L1: former-lead with no unambiguous successor is never sent to or redirected; logs visible skip reason.
  assert.equal(optsByAgent.has("rn-former-classic"), false, "former-lead without successor must not be sent to or redirected");
  assert.equal(store.logs(idsByAgent.get("rn-former-classic").id).at(-1).skipped, "former-lead-no-successor");

  // Faulted registry (case-colliding team IDs) fails closed and blocks redirect even for rn-valid-classic.
  backend.calls.length = 0;
  cfg = {
    teams: [
      { id: "alpha", name: "Alpha", controller: "classic", lanes: [{ id: "ui" }] },
      { id: "ALPHA", name: "Alpha Dup", controller: "classic", lanes: [] },
    ],
    folders: [],
  };
  clock.t += 60_000;
  await store.tick();
  const faultedOpts = new Map(backend.calls.map((c) => [c[1], c[3]]));
  assert.deepEqual(faultedOpts.get("rn-valid-classic"), { serverPing: true, skipRedirect: true }, "faulted registry fails closed on redirect");
});

test("explicit lane-only One Chat in Classic project vs project-wide One Chat: preserves lane feature lead + live specialists, suppresses Buddy/retired/closed, upgrades to project-wide retirement without resurrecting seats, and rolls back cleanly", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  let cfg = {
    teams: [
      {
        id: "vs",
        name: "VS",
        controller: "classic",
        lanes: [
          { id: "vs", name: "VS Hub", hub: true },
          { id: "feature-wave", name: "Feature Wave", controller: "one-chat" },
          { id: "art", name: "Art" },
        ],
      },
    ],
    folders: [{ name: "Sleep", asleep: true }],
  };

  const opened = await dispatchSpecialistTeam(
    { teamId: "vs", laneId: "feature-wave" },
    {
      name: "fw-spec-team",
      members: [{ role: "lead", profile: "Implement", title: "FW Spec Lead", agentId: "rn-fw-spec-lead" }],
    },
    { homeDir: home, now: () => clock.t },
  );
  const specTeamId = opened.team.id;

  const agents = new Map([
    ["rn-hub-lead", { id: "rn-hub-lead", status: "idle", labels: { team: "vs", lane: "vs", role: "lead" } }],
    ["rn-fw-lead", { id: "rn-fw-lead", status: "idle", labels: { team: "vs", lane: "feature-wave", role: "lead" } }],
    ["rn-fw-buddy", { id: "rn-fw-buddy", status: "idle", labels: { team: "vs", lane: "feature-wave", role: "brainstorm" } }],
    ["rn-fw-spec-lead", { id: "rn-fw-spec-lead", status: "idle", labels: { team: "vs", lane: "feature-wave", role: "lead", specialistTeam: specTeamId, specialistRole: "lead" } }],
    ["rn-art-lead", { id: "rn-art-lead", status: "idle", labels: { team: "vs", lane: "art", role: "lead" } }],
  ]);

  const backend = makeFixtureBackend(agents);
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

  const sHub = store.create({ prompt: "hub", cadence: every, target: { type: "agent", agentId: "rn-hub-lead" } });
  const sFwLead = store.create({ prompt: "fw lead", cadence: every, target: { type: "agent", agentId: "rn-fw-lead" } });
  const sFwSelf = store.create({ prompt: "fw self beat", cadence: every, target: { type: "self", agentId: "rn-fw-lead" } });
  const sFwBuddy = store.create({ prompt: "fw buddy", cadence: every, maxRuns: 1, target: { type: "agent", agentId: "rn-fw-buddy" } });
  const sFwSpec = store.create({ prompt: "fw spec", cadence: every, target: { type: "agent", agentId: "rn-fw-spec-lead" } });
  const sArt = store.create({ prompt: "art", cadence: every, target: { type: "agent", agentId: "rn-art-lead" } });

  // 1) Classic project with explicit lane-only One Chat on feature-wave:
  //    feature-wave live lead (agent + self) and live specialist fire with skipRedirect:true;
  //    feature-wave Buddy is suppressed; Classic art and hub leads preserve Classic redirect.
  clock.t += 60_000;
  await store.tick();
  assert.deepEqual(
    backend.calls.map((c) => `${c[1]}:${c[2]}`).sort(),
    ["rn-art-lead:art", "rn-fw-lead:fw lead", "rn-fw-lead:fw self beat", "rn-fw-spec-lead:fw spec", "rn-hub-lead:hub"],
  );
  const opts1 = new Map(backend.calls.map((c) => [`${c[1]}:${c[2]}`, c[3]]));
  assert.deepEqual(opts1.get("rn-fw-lead:fw lead"), { serverPing: true, skipRedirect: true });
  assert.deepEqual(opts1.get("rn-fw-lead:fw self beat"), { serverPing: true, skipRedirect: true });
  assert.deepEqual(opts1.get("rn-fw-spec-lead:fw spec"), { serverPing: true, skipRedirect: true });
  assert.deepEqual(opts1.get("rn-art-lead:art"), { serverPing: true });
  assert.equal(store.logs(sFwBuddy.id).at(-1).skipped, "legacy-one-chat");
  assert.equal(store.get(sFwBuddy.id).runCount, 0);

  // 2) Upgrade project to project-wide One Chat: non-hub feature-wave lead is now retired (no legacy seat resurrection),
  //    while hub lead and demonstrably live temporary specialist still fire.
  backend.calls.length = 0;
  cfg = {
    ...cfg,
    teams: [{ ...cfg.teams[0], controller: "one-chat" }],
  };
  clock.t += 60_000;
  await store.tick();
  assert.deepEqual(backend.calls.map((c) => c[1]).sort(), ["rn-fw-spec-lead", "rn-hub-lead"]);
  assert.equal(store.logs(sFwLead.id).at(-1).skipped, "legacy-one-chat");
  assert.equal(store.logs(sFwSelf.id).at(-1).skipped, "legacy-one-chat");
  assert.equal(store.logs(sArt.id).at(-1).skipped, "legacy-one-chat");

  // 3) Close specialist team: specialist lead is immediately suppressed under project-wide One Chat.
  await closeSpecialistTeam({ teamId: "vs", laneId: "feature-wave" }, specTeamId, { outcome: "completed", summary: "done" }, { homeDir: home, now: () => clock.t });
  backend.calls.length = 0;
  clock.t += 60_000;
  await store.tick();
  assert.deepEqual(backend.calls.map((c) => c[1]), ["rn-hub-lead"]);
  assert.equal(store.logs(sFwSpec.id).at(-1).skipped, "legacy-one-chat");

  // 4) Rollback to Classic (removing lane One Chat override too): pending one-off Buddy resumes and completes,
  //    and Classic successor redirect is restored on art and feature-wave leads.
  backend.calls.length = 0;
  cfg = {
    ...cfg,
    teams: [
      {
        id: "vs",
        name: "VS",
        controller: "classic",
        lanes: [
          { id: "vs", name: "VS Hub", hub: true },
          { id: "feature-wave", name: "Feature Wave" },
          { id: "art", name: "Art" },
        ],
      },
    ],
  };
  clock.t += 60_000;
  await store.tick();
  assert.ok(backend.calls.some((c) => c[1] === "rn-fw-buddy"), "pending one-off Buddy resumes after rollback");
  assert.equal(store.get(sFwBuddy.id).status, "completed");
  const opts4 = new Map(backend.calls.map((c) => [`${c[1]}:${c[2]}`, c[3]]));
  assert.deepEqual(opts4.get("rn-fw-lead:fw lead"), { serverPing: true }, "Classic redirect restored on feature-wave after rollback");
  assert.deepEqual(opts4.get("rn-art-lead:art"), { serverPing: true }, "Classic redirect restored on art after rollback");
  assert.equal(store.get(sHub.id).status, "active");
});

test("R1: Classic former-lead follows handoff-successor chain to live same-scope lead (incl. RunnerBackend), keeps One Chat suppressed", async () => {
  const home = mkHome();
  const teamsFile = path.join(home, "teams.json");
  let cfg = makeTeams({ controller: "classic" });
  fs.writeFileSync(teamsFile, JSON.stringify(cfg), "utf8");
  const prevTeams = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  try {
    const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
    const sentTo = [];
    const oldFormer = {
      id: "rn-old-former",
      status: "closed",
      archivedAt: Date.UTC(2026, 4, 1),
      cwd: "/projects/app",
      labels: {
        team: "app",
        lane: "art",
        role: "former-lead",
        "handoff-successor": "rn-live-art",
        "vs.auto-archived": "1",
      },
    };
    const liveArt = {
      id: "rn-live-art",
      status: "idle",
      cwd: "/projects/app",
      labels: { team: "app", lane: "art", role: "lead" },
    };
    const chainA = {
      id: "rn-chain-a",
      status: "closed",
      archivedAt: Date.UTC(2026, 4, 1),
      cwd: "/projects/app",
      labels: { team: "app", lane: "ui", role: "former-lead", "handoff-successor": "rn-chain-b" },
    };
    const chainB = {
      id: "rn-chain-b",
      status: "closed",
      archivedAt: Date.UTC(2026, 4, 2),
      cwd: "/projects/app",
      labels: { team: "app", lane: "ui", role: "former-lead", "handoff-successor": "rn-chain-c" },
    };
    const chainC = {
      id: "rn-chain-c",
      status: "idle",
      cwd: "/projects/app",
      labels: { team: "app", lane: "ui", role: "lead" },
    };
    const hubFormer = {
      id: "rn-hub-former",
      status: "closed",
      archivedAt: Date.UTC(2026, 4, 1),
      cwd: "/projects/app",
      labels: { team: "app", lane: "app", role: "former-lead", "handoff-successor": "rn-hub-live" },
    };
    const hubLive = {
      id: "rn-hub-live",
      status: "idle",
      cwd: "/projects/app",
      labels: { team: "app", lane: "app", role: "lead" },
    };
    const byId = new Map([oldFormer, liveArt, chainA, chainB, chainC, hubFormer, hubLive].map((a) => [a.id, a]));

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
          const a = byId.get(id);
          if (!a || a.status === "closed" || a.archivedAt) {
            throw Object.assign(new Error("agent is not running"), { status: 409 });
          }
          sentTo.push({ id, text: body?.displayText ?? body?.text });
          return { ok: true };
        }
        return {};
      },
    };

    const backend = new RunnerBackend({ client: fakeClient });
    const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

    const sArt = store.create({ prompt: "art check", cadence: every, target: { type: "agent", agentId: oldFormer.id } });
    const sChain = store.create({ prompt: "ui chain check", cadence: every, target: { type: "agent", agentId: chainA.id } });
    const sHub = store.create({ prompt: "hub check", cadence: every, target: { type: "agent", agentId: hubFormer.id } });

    // Reproducer: tick 3x -> delivered to rn-live-art (and chainC / hubLive) every time.
    for (let i = 0; i < 3; i += 1) {
      clock.t += 60_000;
      await store.tick();
    }
    assert.equal(sentTo.filter((x) => x.id === liveArt.id && x.text === "art check").length, 3);
    assert.equal(sentTo.filter((x) => x.id === chainC.id && x.text === "ui chain check").length, 3);
    assert.equal(sentTo.filter((x) => x.id === hubLive.id && x.text === "hub check").length, 3);
    assert.equal(store.get(sArt.id).status, "active");
    assert.equal(store.get(sArt.id).lastError, undefined);
    const artLog = store.logs(sArt.id).at(-1);
    assert.equal(artLog.ok, true);
    assert.equal(artLog.agentId, liveArt.id);
    assert.equal(artLog.redirectedFrom, oldFormer.id);

    // One Chat suppresses automatic wakes (hub keeps legacy-one-chat-hub-seat) and blocks manual redirect.
    sentTo.length = 0;
    cfg = makeTeams({ controller: "one-chat" });
    fs.writeFileSync(teamsFile, JSON.stringify(cfg), "utf8");
    clock.t += 60_000;
    await store.tick();
    assert.deepEqual(sentTo, []);
    assert.equal(store.logs(sArt.id).at(-1).skipped, "legacy-one-chat");
    assert.equal(store.logs(sHub.id).at(-1).skipped, "legacy-one-chat");
    assert.equal(store.logs(sHub.id).at(-1).reason, "legacy-one-chat-hub-seat");

    const manual = await store.runOnce(sArt.id);
    assert.match(manual.result.error, /not running/i);
    assert.deepEqual(sentTo, []);
    assert.equal(store.get(sArt.id).status, "active", "manual runOnce must not auto-pause");
    assert.equal(store.get(sChain.id).status, "active");
  } finally {
    if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = prevTeams;
  }
});

test("R1+R2: rejects cross-lane, cross-team, non-lead, specialist, dead, cyclic, and over-cap successors; pauses after 3 dead-target ticks", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = {
    teams: [
      {
        id: "app",
        name: "App",
        controller: "classic",
        lanes: [
          { id: "app", name: "App Hub", hub: true },
          { id: "art", name: "Art" },
          { id: "ui", name: "UI" },
        ],
      },
      {
        id: "other",
        name: "Other",
        controller: "classic",
        lanes: [{ id: "art", name: "Art" }],
      },
    ],
    folders: [],
  };

  const mkFormer = (id, succ, lane = "art") => ({
    id,
    status: "closed",
    archivedAt: Date.UTC(2026, 4, 1),
    labels: { team: "app", lane, role: "former-lead", ...(succ ? { "handoff-successor": succ } : {}), "vs.auto-archived": "1" },
  });

  const agents = new Map([
    ["rn-live-ui", { id: "rn-live-ui", status: "idle", labels: { team: "app", lane: "ui", role: "lead" } }],
    ["rn-live-other-team", { id: "rn-live-other-team", status: "idle", labels: { team: "other", lane: "art", role: "lead" } }],
    ["rn-worker", { id: "rn-worker", status: "idle", labels: { team: "app", lane: "art", role: "worker" } }],
    ["rn-buddy", { id: "rn-buddy", status: "idle", labels: { team: "app", lane: "art", role: "brainstorm" } }],
    ["rn-spec-lead", { id: "rn-spec-lead", status: "idle", labels: { team: "app", lane: "art", role: "lead", specialistTeam: "stm_1", specialistRole: "lead" } }],
    ["rn-dead-lead", { id: "rn-dead-lead", status: "closed", archivedAt: Date.UTC(2026, 4, 2), labels: { team: "app", lane: "art", role: "lead" } }],
    ["rn-f-cross-lane", mkFormer("rn-f-cross-lane", "rn-live-ui")],
    ["rn-f-cross-team", mkFormer("rn-f-cross-team", "rn-live-other-team")],
    ["rn-f-worker", mkFormer("rn-f-worker", "rn-worker")],
    ["rn-f-buddy", mkFormer("rn-f-buddy", "rn-buddy")],
    ["rn-f-spec", mkFormer("rn-f-spec", "rn-spec-lead")],
    ["rn-f-dead-succ", mkFormer("rn-f-dead-succ", "rn-dead-lead")],
    ["rn-f-no-succ", mkFormer("rn-f-no-succ", null)],
    ["rn-cyc-a", mkFormer("rn-cyc-a", "rn-cyc-b")],
    ["rn-cyc-b", mkFormer("rn-cyc-b", "rn-cyc-a")],
  ]);
  // 9-hop chain (> MAX_SUCCESSOR_HOPS=8) ending at a live lead.
  for (let i = 0; i < 9; i += 1) {
    agents.set(`rn-hop-${i}`, mkFormer(`rn-hop-${i}`, i === 8 ? "rn-hop-live" : `rn-hop-${i + 1}`));
  }
  agents.set("rn-hop-live", { id: "rn-hop-live", status: "idle", labels: { team: "app", lane: "art", role: "lead" } });

  const calls = [];
  const backend = {
    async fetchAgent(id) {
      const a = agents.get(id);
      return a ? { agent: a } : null;
    },
    async listAgents() {
      return [...agents.values()];
    },
    async sendAgentPrompt(id, text, opts) {
      calls.push({ id, text, opts });
      const a = agents.get(id);
      if (!a || a.status === "closed" || a.archivedAt) throw new Error("agent is not running");
      return { ok: true };
    },
  };

  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
  const ids = [
    "rn-f-cross-lane",
    "rn-f-cross-team",
    "rn-f-worker",
    "rn-f-buddy",
    "rn-f-spec",
    "rn-f-dead-succ",
    "rn-f-no-succ",
    "rn-cyc-a",
    "rn-hop-0",
  ];
  const schedules = ids.map((agentId) => store.create({ prompt: `p ${agentId}`, cadence: every, target: { type: "agent", agentId } }));

  // First 2 ticks fail but remain active.
  clock.t += 60_000;
  await store.tick();
  clock.t += 60_000;
  await store.tick();
  for (const s of schedules) {
    assert.equal(store.get(s.id).status, "active", `${s.target.agentId} should still be active after 2 failures`);
    assert.equal(store.get(s.id).consecutiveDeadTargetFailures, 2);
  }

  // 3rd tick pauses all invalid targets with pausedReason and exactly one pause log entry.
  clock.t += 60_000;
  await store.tick();
  for (const s of schedules) {
    const cur = store.get(s.id);
    assert.equal(cur.status, "paused", `${s.target.agentId} should pause after 3 dead-target failures`);
    assert.equal(cur.nextRunAt, null);
    assert.match(String(cur.pausedReason), /3 consecutive dead-target failures/i);
    const pauseLogs = store.logs(s.id).filter((l) => l.paused === true);
    assert.equal(pauseLogs.length, 1);
    assert.equal(pauseLogs[0].reason, "dead-target");
    assert.equal(pauseLogs[0].consecutiveFailures, 3);
  }
  assert.equal(
    calls.filter((c) => ["rn-live-ui", "rn-live-other-team", "rn-worker", "rn-buddy", "rn-spec-lead", "rn-hop-live"].includes(c.id)).length,
    0,
    "invalid successors must never receive a delivery",
  );

  // 4th tick does not call backend for paused schedules.
  const callCount = calls.length;
  clock.t += 60_000;
  assert.deepEqual(await store.tick(), []);
  assert.equal(calls.length, callCount);

  // Resume clears pausedReason and consecutive failure counter.
  const resumed = store.resume(schedules[0].id);
  assert.equal(resumed.status, "active");
  assert.equal(resumed.pausedReason, undefined);
  assert.equal(resumed.consecutiveDeadTargetFailures, undefined);
});

test("R2: success resets dead-target failure counter and manual runOnce does not auto-pause", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  let failMode = true;
  const backend = {
    async fetchAgent(id) {
      return { agent: { id, status: failMode ? "closed" : "idle", labels: { team: "app", lane: "art", role: "worker" } } };
    },
    async listAgents() { return []; },
    async sendAgentPrompt() {
      if (failMode) throw new Error("agent is not running");
      return { ok: true };
    },
  };
  const cfg = makeTeams({ controller: "classic" });
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
  const s = store.create({ prompt: "ping", cadence: every, target: { type: "agent", agentId: "rn-flaky" } });

  // Manual runOnce 4x reports error without auto-pausing.
  for (let i = 0; i < 4; i += 1) {
    const r = await store.runOnce(s.id);
    assert.match(r.result.error, /not running/i);
    assert.equal(store.get(s.id).status, "active");
  }

  // 2 scheduled failures, then 1 success resets counter.
  clock.t += 60_000;
  await store.tick();
  clock.t += 60_000;
  await store.tick();
  assert.equal(store.get(s.id).consecutiveDeadTargetFailures, 2);

  failMode = false;
  clock.t += 60_000;
  await store.tick();
  assert.equal(store.get(s.id).status, "active");
  assert.equal(store.get(s.id).consecutiveDeadTargetFailures, undefined);
  assert.equal(store.get(s.id).lastError, undefined);

  // 2 more failures stay active; 3rd consecutive failure pauses.
  failMode = true;
  clock.t += 60_000;
  await store.tick();
  clock.t += 60_000;
  await store.tick();
  assert.equal(store.get(s.id).status, "active");
  assert.equal(store.get(s.id).consecutiveDeadTargetFailures, 2);

  clock.t += 60_000;
  await store.tick();
  assert.equal(store.get(s.id).status, "paused");
  assert.match(String(store.get(s.id).pausedReason), /3 consecutive dead-target failures/i);
});

test("addendum: ambiguous lane (two live leads), missing/mismatched labels, worker/buddy/retired starts, and unavailable roster fail closed to R2 with visible pausedReason", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = {
    teams: [
      {
        id: "app",
        name: "App",
        controller: "classic",
        lanes: [
          { id: "app", name: "App Hub", hub: true },
          { id: "art", name: "Art" },
          { id: "ui", name: "UI" },
        ],
      },
    ],
    folders: [],
  };

  const agents = new Map([
    // Two live leads in app/art -> ambiguous!
    ["rn-art-lead-1", { id: "rn-art-lead-1", status: "idle", labels: { team: "app", lane: "art", role: "lead" } }],
    ["rn-art-lead-2", { id: "rn-art-lead-2", status: "idle", labels: { team: "app", lane: "art", role: "lead" } }],
    ["rn-former-ambig", {
      id: "rn-former-ambig",
      status: "closed",
      archivedAt: Date.UTC(2026, 4, 1),
      labels: { team: "app", lane: "art", role: "former-lead", "handoff-successor": "rn-art-lead-1", "vs.auto-archived": "1" },
    }],
    // Unique live lead in app/ui for negative checks below.
    ["rn-ui-lead", { id: "rn-ui-lead", status: "idle", labels: { team: "app", lane: "ui", role: "lead" } }],
    // Missing lane / missing team / lane-lead disagreement.
    ["rn-no-lane", {
      id: "rn-no-lane",
      status: "closed",
      cwd: "/projects/app",
      labels: { team: "app", role: "former-lead", "handoff-successor": "rn-ui-lead" },
    }],
    ["rn-no-team", {
      id: "rn-no-team",
      status: "closed",
      cwd: "/projects/app",
      labels: { lane: "ui", role: "former-lead", "handoff-successor": "rn-ui-lead" },
    }],
    ["rn-lane-lead-mismatch", {
      id: "rn-lane-lead-mismatch",
      status: "closed",
      labels: { team: "app", lane: "ui", lead: "art", role: "former-lead", "handoff-successor": "rn-ui-lead" },
    }],
    // Non-former-lead starting roles must never use the former-lead redirect path.
    ["rn-former-buddy", {
      id: "rn-former-buddy",
      status: "closed",
      labels: { team: "app", lane: "ui", role: "former-brainstorm", "handoff-successor": "rn-ui-lead" },
    }],
    ["rn-dead-worker", {
      id: "rn-dead-worker",
      status: "closed",
      labels: { team: "app", lane: "ui", role: "worker", "handoff-successor": "rn-ui-lead" },
    }],
    ["rn-retired-ambig", {
      id: "rn-retired-ambig",
      status: "closed",
      labels: { team: "app", lane: "ui", role: "retired", "handoff-successor": "rn-ui-lead" },
    }],
    // Valid former-lead in app/ui, used below when listAgents throws.
    ["rn-former-ui-ok", {
      id: "rn-former-ui-ok",
      status: "closed",
      labels: { team: "app", lane: "ui", role: "former-lead", "handoff-successor": "rn-ui-lead" },
    }],
  ]);

  const calls = [];
  let failListAgents = false;
  const backend = {
    async fetchAgent(id) {
      const a = agents.get(id);
      return a ? { agent: a } : null;
    },
    async listAgents() {
      if (failListAgents) throw new Error("roster unavailable");
      return [...agents.values()];
    },
    async sendAgentPrompt(id, text, opts) {
      calls.push({ id, text, opts });
      const a = agents.get(id);
      if (!a || a.status === "closed" || a.archivedAt) throw new Error("agent is not running");
      return { ok: true };
    },
  };

  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
  const targetIds = [
    "rn-former-ambig",
    "rn-no-lane",
    "rn-no-team",
    "rn-lane-lead-mismatch",
    "rn-former-buddy",
    "rn-dead-worker",
    "rn-retired-ambig",
  ];
  const schedules = targetIds.map((agentId) => store.create({ prompt: `p ${agentId}`, cadence: every, target: { type: "agent", agentId } }));

  for (let i = 0; i < 3; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }

  // Zero deliveries to either live lead in app/art or the live lead in app/ui.
  assert.equal(
    calls.filter((c) => ["rn-art-lead-1", "rn-art-lead-2", "rn-ui-lead"].includes(c.id)).length,
    0,
    "ambiguous, missing-label, mismatched, and non-former-lead targets must never redirect",
  );

  // Every schedule shows paused + pausedReason in both get() and list(), plus one pause log entry.
  const listed = new Map(store.list().map((row) => [row.id, row]));
  for (const s of schedules) {
    const g = store.get(s.id);
    const l = listed.get(s.id);
    assert.equal(g.status, "paused", `${s.target.agentId} should be paused in get()`);
    assert.equal(l.status, "paused", `${s.target.agentId} should be paused in list()`);
    assert.match(String(g.pausedReason), /3 consecutive dead-target failures/i);
    assert.equal(l.pausedReason, g.pausedReason);
    assert.equal(store.logs(s.id).filter((e) => e.paused === true).length, 1);
  }

  // Unavailable roster (listAgents throws) fails closed on routing (no redirect, no send to former-lead)
  // and keeps the schedule active (H1: failed roster reads must never count as a confirmed dead target).
  calls.length = 0;
  failListAgents = true;
  const sNoRoster = store.create({ prompt: "p no roster", cadence: every, target: { type: "agent", agentId: "rn-former-ui-ok" } });
  for (let i = 0; i < 3; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }
  assert.equal(calls.length, 0, "must neither redirect nor send to former-lead when roster lookup fails");
  assert.equal(store.get(sNoRoster.id).status, "active", "failed roster read must not pause schedule");
  assert.equal(store.get(sNoRoster.id).consecutiveDeadTargetFailures, undefined);
  assert.equal(store.logs(sNoRoster.id).at(-1).skipped, "former-lead-roster-unavailable");
  assert.equal(store.logs(sNoRoster.id).filter((e) => e.paused === true).length, 0);
});

test("H1 regression: runner-down and transient lookup errors never pause live self heartbeat or agent schedules", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = makeTeams({ controller: "classic" });
  const liveLead = {
    id: "rn-live-lead",
    status: "idle",
    cwd: "/projects/app",
    labels: { team: "app", lane: "art", role: "lead" },
  };
  let mode = "runner-down";
  const delivered = [];
  const backend = {
    async fetchAgent(id) {
      if (mode === "runner-down") throw new RunnerHttpError(0, "runner is not running");
      return id === liveLead.id ? { agent: liveLead } : null;
    },
    async listAgents() {
      if (mode === "runner-down") throw new RunnerHttpError(0, "runner is not running");
      return [liveLead];
    },
    async sendAgentPrompt(id, text) {
      if (mode === "runner-down" || mode === "send-runner-down") throw new RunnerHttpError(0, "runner is not running");
      if (mode === "cannot-revive-transient") {
        throw new Error(`cannot revive ${id}: could not check for a successor`, {
          cause: new RunnerHttpError(0, "runner is not running"),
        });
      }
      if (mode === "transport-error") {
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:43123"), { code: "ECONNREFUSED" });
      }
      delivered.push({ id, text });
      return { ok: true };
    },
  };

  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
  const sSelf = store.create({ prompt: "self heartbeat", cadence: every, target: { type: "self", agentId: liveLead.id } });
  const sAgent = store.create({ prompt: "agent ping", cadence: every, target: { type: "agent", agentId: liveLead.id } });

  // 4 ticks (> 3 bound) with runner down during lookup: M4 skips before sendAgentPrompt, stays active.
  for (let i = 0; i < 4; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }
  assert.equal(store.get(sSelf.id).status, "active", "self heartbeat stays active through runner outage");
  assert.equal(store.get(sAgent.id).status, "active", "agent schedule stays active through runner outage");
  assert.equal(store.get(sSelf.id).consecutiveDeadTargetFailures, undefined);
  assert.equal(store.get(sAgent.id).consecutiveDeadTargetFailures, undefined);
  assert.equal(store.logs(sSelf.id).at(-1).skipped, "target-lookup-unavailable");
  assert.equal(store.logs(sAgent.id).at(-1).skipped, "target-lookup-unavailable");

  // 4 ticks (> 3 bound) with lookup succeeding and sendAgentPrompt throwing runner-down (status 0): stays active with lastError.
  mode = "send-runner-down";
  for (let i = 0; i < 4; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }
  assert.equal(store.get(sSelf.id).status, "active", "self heartbeat stays active through send runner-down");
  assert.equal(store.get(sAgent.id).status, "active", "agent schedule stays active through send runner-down");
  assert.equal(store.get(sSelf.id).consecutiveDeadTargetFailures, undefined);
  assert.equal(store.get(sAgent.id).consecutiveDeadTargetFailures, undefined);
  assert.match(String(store.get(sSelf.id).lastError), /runner is not running/i);
  assert.match(String(store.get(sAgent.id).lastError), /runner is not running/i);

  // Also survive 3 ticks of "cannot revive X: could not check for a successor" wrapping a transient cause.
  mode = "cannot-revive-transient";
  for (let i = 0; i < 3; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }
  assert.equal(store.get(sSelf.id).status, "active");
  assert.equal(store.get(sAgent.id).status, "active");
  assert.equal(store.get(sSelf.id).consecutiveDeadTargetFailures, undefined);
  assert.equal(store.get(sAgent.id).consecutiveDeadTargetFailures, undefined);

  // And survive transport errors (ECONNREFUSED).
  mode = "transport-error";
  for (let i = 0; i < 3; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }
  assert.equal(store.get(sSelf.id).status, "active");
  assert.equal(store.get(sAgent.id).status, "active");

  // Runner back up for 2 ticks: both schedules deliver on every tick and never pause.
  mode = "up";
  for (let i = 0; i < 2; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }
  assert.equal(delivered.filter((d) => d.text === "self heartbeat").length, 2);
  assert.equal(delivered.filter((d) => d.text === "agent ping").length, 2);
  assert.equal(store.get(sSelf.id).status, "active");
  assert.equal(store.get(sAgent.id).status, "active");
  assert.equal(store.get(sSelf.id).lastError, undefined);
  assert.equal(store.get(sAgent.id).lastError, undefined);
  assert.equal(store.logs(sSelf.id).filter((e) => e.paused === true).length, 0);
  assert.equal(store.logs(sAgent.id).filter((e) => e.paused === true).length, 0);
});

test("L1 regression: auto-archived former-lead/old-lead with ambiguous or missing successor is never sent to or revived", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = makeTeams({ controller: "classic" });

  const autoArchivedFormer = {
    id: "rn-former-auto-ambig",
    status: "closed",
    archivedAt: Date.UTC(2026, 4, 1),
    cwd: "/projects/app",
    labels: {
      team: "app",
      lane: "art",
      role: "former-lead",
      "handoff-successor": "rn-art-lead-1",
      "vs.auto-archived": "1",
    },
  };
  const autoArchivedOld = {
    id: "rn-old-auto-none",
    status: "closed",
    archivedAt: Date.UTC(2026, 4, 1),
    cwd: "/projects/app",
    labels: {
      team: "app",
      lane: "ui",
      role: "old-lead",
      "vs.auto-archived": "1",
    },
  };
  const liveArt1 = { id: "rn-art-lead-1", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "art", role: "lead" } };
  const liveArt2 = { id: "rn-art-lead-2", status: "idle", cwd: "/projects/app", labels: { team: "app", lane: "art", role: "lead" } };
  const byId = new Map([autoArchivedFormer, autoArchivedOld, liveArt1, liveArt2].map((a) => [a.id, a]));

  const inputCalls = [];
  const unarchiveCalls = [];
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
      if (method === "POST" && reqPath.endsWith("/unarchive")) {
        const id = decodeURIComponent(reqPath.slice("/agents/".length, -"/unarchive".length));
        unarchiveCalls.push(id);
        const a = byId.get(id);
        if (a) a.archivedAt = null;
        return { ok: true };
      }
      if (method === "POST" && reqPath.endsWith("/input")) {
        const id = decodeURIComponent(reqPath.slice("/agents/".length, -"/input".length));
        inputCalls.push({ id, text: body?.displayText ?? body?.text });
        const a = byId.get(id);
        if (!a || a.status === "closed" || a.archivedAt) {
          throw Object.assign(new Error("agent is not running"), { status: 409 });
        }
        return { ok: true };
      }
      return {};
    },
  };

  const backend = new RunnerBackend({ client: fakeClient });
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
  const sFormer = store.create({ prompt: "former ambig", cadence: every, target: { type: "agent", agentId: autoArchivedFormer.id } });
  const sOld = store.create({ prompt: "old none", cadence: every, target: { type: "agent", agentId: autoArchivedOld.id } });

  for (let i = 0; i < 3; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }

  assert.deepEqual(inputCalls, [], "must never send to auto-archived former-lead/old-lead or ambiguous candidates");
  assert.deepEqual(unarchiveCalls, [], "must never unarchive/revive auto-archived former-lead or old-lead");
  assert.ok(autoArchivedFormer.archivedAt, "former-lead stays archived");
  assert.ok(autoArchivedOld.archivedAt, "old-lead stays archived");

  for (const s of [sFormer, sOld]) {
    const cur = store.get(s.id);
    assert.equal(cur.status, "paused", "confirmed retired former-lead/old-lead pauses after 3 skipped ticks");
    assert.match(String(cur.pausedReason), /no unambiguous live successor/i);
    const logs = store.logs(s.id);
    assert.equal(logs[0].skipped, "former-lead-no-successor");
    assert.equal(logs.filter((e) => e.paused === true).length, 1);
  }
});

test("Hub (2): confirmed retired former-lead with no live lead in lane pauses after bound and persists paused + pausedReason across reload", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = makeTeams({ controller: "classic" });
  const retiredFormer = {
    id: "rn-former-no-live-lead",
    status: "closed",
    archivedAt: Date.UTC(2026, 4, 1),
    cwd: "/projects/app",
    labels: {
      team: "app",
      lane: "art",
      role: "former-lead",
      "handoff-successor": "rn-gone-successor",
    },
  };
  let sendCalls = 0;
  const backend = {
    async fetchAgent(id) {
      return id === retiredFormer.id ? { agent: retiredFormer } : null;
    },
    async listAgents() {
      // No live lead in app/art.
      return [retiredFormer];
    },
    async sendAgentPrompt() {
      sendCalls += 1;
      return { ok: true };
    },
  };

  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
  const s = store.create({ prompt: "missing successor", cadence: every, target: { type: "agent", agentId: retiredFormer.id } });

  for (let i = 0; i < 3; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }
  const beforeReload = store.get(s.id);
  assert.equal(sendCalls, 0);
  assert.equal(beforeReload.status, "paused");
  assert.equal(beforeReload.nextRunAt, null);
  assert.match(String(beforeReload.pausedReason), /3 consecutive dead-target failures/i);
  assert.match(String(beforeReload.pausedReason), /no unambiguous live successor/i);

  // Simulate server restart / store reload against the same home directory.
  const reloaded = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
  const afterReload = reloaded.get(s.id);
  const listed = reloaded.list().find((row) => row.id === s.id);
  assert.equal(afterReload.status, "paused", "paused status persists across store reload");
  assert.equal(afterReload.nextRunAt, null, "nextRunAt remains null across store reload");
  assert.equal(afterReload.pausedReason, beforeReload.pausedReason, "pausedReason persists across store reload");
  assert.equal(listed.status, "paused");
  assert.equal(listed.pausedReason, beforeReload.pausedReason);

  clock.t += 60_000;
  assert.deepEqual(await reloaded.tick(), [], "reloaded paused schedule does not fire");
  assert.equal(sendCalls, 0);
});

test("Hub (3): owner-stopped label, unknown target, failed lookup, and empty lookup never count toward dead-target pause", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = makeTeams({ controller: "classic" });

  // 3a) vs.owner-stopped label: counter ignores both send failures and former-lead skips.
  const ownerStoppedLead = {
    id: "rn-owner-stopped-lead",
    status: "closed",
    labels: { team: "app", lane: "art", role: "lead", "vs.owner-stopped": "2026-06-01T11:55:00.000Z" },
  };
  const ownerStoppedFormer = {
    id: "rn-owner-stopped-former",
    status: "closed",
    archivedAt: Date.UTC(2026, 4, 1),
    labels: { team: "app", lane: "art", role: "former-lead", "vs.owner-stopped": "2026-06-01T11:55:00.000Z" },
  };
  const ownerStoppedAgents = new Map([
    [ownerStoppedLead.id, ownerStoppedLead],
    [ownerStoppedFormer.id, ownerStoppedFormer],
  ]);
  const ownerStoppedBackend = {
    async fetchAgent(id) {
      const a = ownerStoppedAgents.get(id);
      return a ? { agent: a } : null;
    },
    async listAgents() {
      return [...ownerStoppedAgents.values()];
    },
    async sendAgentPrompt() {
      throw new Error("agent is not running");
    },
  };
  const sOwner = createSchedulesStore({ home: mkHome(), backend: ownerStoppedBackend, now: () => clock.t, teamsConfig: () => cfg });
  const schStoppedLead = sOwner.create({ prompt: "stopped lead", cadence: every, target: { type: "agent", agentId: ownerStoppedLead.id } });
  const schStoppedFormer = sOwner.create({ prompt: "stopped former", cadence: every, target: { type: "agent", agentId: ownerStoppedFormer.id } });
  for (let i = 0; i < 4; i += 1) {
    clock.t += 60_000;
    await sOwner.tick();
  }
  assert.equal(sOwner.get(schStoppedLead.id).status, "active", "owner-stopped lead never pauses");
  assert.equal(sOwner.get(schStoppedLead.id).consecutiveDeadTargetFailures, undefined);
  assert.equal(sOwner.get(schStoppedFormer.id).status, "active", "owner-stopped former-lead never pauses");
  assert.equal(sOwner.get(schStoppedFormer.id).consecutiveDeadTargetFailures, undefined);

  // 3b) Unknown target (backend has no lookup methods).
  const noLookupBackend = {
    async sendAgentPrompt() {
      throw new Error("agent is not running");
    },
  };
  const sUnknown = createSchedulesStore({ home: mkHome(), backend: noLookupBackend, now: () => clock.t, teamsConfig: () => cfg });
  const schUnknownAgent = sUnknown.create({ prompt: "unknown agent", cadence: every, target: { type: "agent", agentId: "rn-unknown" } });
  const schUnknownSelf = sUnknown.create({ prompt: "unknown self", cadence: every, target: { type: "self", agentId: "rn-unknown" } });
  for (let i = 0; i < 4; i += 1) {
    clock.t += 60_000;
    await sUnknown.tick();
  }
  assert.equal(sUnknown.get(schUnknownAgent.id).status, "active", "unknown agent target never pauses");
  assert.equal(sUnknown.get(schUnknownAgent.id).consecutiveDeadTargetFailures, undefined);
  assert.equal(sUnknown.get(schUnknownSelf.id).status, "active", "unknown self target never pauses");
  assert.equal(sUnknown.get(schUnknownSelf.id).consecutiveDeadTargetFailures, undefined);

  // 3c) Lookup failed (fetchAgent and listAgents throw).
  const failedLookupBackend = {
    async fetchAgent() {
      throw new Error("lookup boom");
    },
    async listAgents() {
      throw new Error("list boom");
    },
    async sendAgentPrompt() {
      throw new Error("agent is not running");
    },
  };
  const sFailedLookup = createSchedulesStore({ home: mkHome(), backend: failedLookupBackend, now: () => clock.t, teamsConfig: () => cfg });
  const schFailedLookup = sFailedLookup.create({ prompt: "failed lookup", cadence: every, target: { type: "agent", agentId: "rn-lookup-fail" } });
  for (let i = 0; i < 4; i += 1) {
    clock.t += 60_000;
    await sFailedLookup.tick();
  }
  assert.equal(sFailedLookup.get(schFailedLookup.id).status, "active", "failed lookup never pauses");
  assert.equal(sFailedLookup.get(schFailedLookup.id).consecutiveDeadTargetFailures, undefined);

  // 3d) Lookup returned nothing (fetchAgent returns null, listAgents returns []).
  const emptyLookupBackend = {
    async fetchAgent() {
      return null;
    },
    async listAgents() {
      return [];
    },
    async sendAgentPrompt() {
      throw new Error("agent is not running");
    },
  };
  const sEmptyLookup = createSchedulesStore({ home, backend: emptyLookupBackend, now: () => clock.t, teamsConfig: () => cfg });
  const schEmptyLookup = sEmptyLookup.create({ prompt: "empty lookup", cadence: every, target: { type: "agent", agentId: "rn-missing" } });
  for (let i = 0; i < 4; i += 1) {
    clock.t += 60_000;
    await sEmptyLookup.tick();
  }
  assert.equal(sEmptyLookup.get(schEmptyLookup.id).status, "active", "empty lookup (returned nothing) never pauses");
  assert.equal(sEmptyLookup.get(schEmptyLookup.id).consecutiveDeadTargetFailures, undefined);
});

test("M3 (idea-4737): vs.owner-stopped skips direct target (coalesced, no R2 pause), resumes once cleared", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = makeTeams({ controller: "classic" });
  const agents = new Map([
    [
      "rn-art-lead",
      {
        id: "rn-art-lead",
        status: "idle",
        cwd: "/projects/app",
        labels: { team: "app", lane: "art", role: "lead", "vs.owner-stopped": "2026-06-01T11:55:00.000Z" },
      },
    ],
    [
      "rn-healthy-lead",
      {
        id: "rn-healthy-lead",
        status: "idle",
        cwd: "/projects/app",
        labels: { team: "app", lane: "ui", role: "lead" },
      },
    ],
  ]);
  const backend = makeFixtureBackend(agents);
  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

  const sStopped = store.create({ prompt: "art ping", cadence: every, maxRuns: 1, target: { type: "agent", agentId: "rn-art-lead" } });
  const sHealthy = store.create({ prompt: "ui ping", cadence: every, target: { type: "agent", agentId: "rn-healthy-lead" } });

  // 5 consecutive due ticks: stopped target gets zero sends, 1 coalesced skip entry, stays active (no R2 pause),
  // preserves maxRuns: 1; healthy target delivers every tick.
  for (let i = 0; i < 5; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }
  assert.equal(backend.calls.filter((c) => c[1] === "rn-art-lead").length, 0);
  assert.equal(backend.calls.filter((c) => c[1] === "rn-healthy-lead").length, 5);

  const stoppedAfter = store.get(sStopped.id);
  assert.equal(stoppedAfter.status, "active", "owner-stopped does not trigger R2 pause");
  assert.equal(stoppedAfter.runCount, 0, "owner-stopped does not consume maxRuns");
  assert.equal(stoppedAfter.lastError, undefined, "no error loop");
  assert.equal(stoppedAfter.consecutiveDeadTargetFailures, undefined);
  const skipLogs = store.logs(sStopped.id);
  assert.equal(skipLogs.length, 1, "consecutive owner-stopped skips coalesce into one entry");
  assert.equal(skipLogs[0].skipped, "owner-stopped");
  assert.equal(skipLogs[0].reason, "owner-stopped-target");
  assert.equal(skipLogs[0].skipCount, 5);
  assert.ok(skipLogs[0].lastSkippedAt);

  // Clear vs.owner-stopped -> delivery resumes and pending one-off completes.
  delete agents.get("rn-art-lead").labels["vs.owner-stopped"];
  clock.t += 60_000;
  await store.tick();
  assert.equal(backend.calls.filter((c) => c[1] === "rn-art-lead").length, 1);
  assert.equal(store.get(sStopped.id).runCount, 1);
  assert.equal(store.get(sStopped.id).status, "completed");
});

test("M3 (idea-4737): vs.owner-stopped skips redirected successors on BOTH R1 former-lead and 78cd7402d classic-successor paths, resumes once cleared", async () => {
  const home = mkHome();
  const teamsFile = path.join(home, "teams.json");
  const cfg = makeTeams({ controller: "classic" });
  fs.writeFileSync(teamsFile, JSON.stringify(cfg), "utf8");
  const prevTeams = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  try {
    const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
    const sentTo = [];
    const r1Former = {
      id: "rn-r1-former",
      status: "closed",
      archivedAt: Date.UTC(2026, 4, 1),
      cwd: "/projects/app",
      labels: { team: "app", lane: "art", role: "former-lead", "handoff-successor": "rn-r1-live" },
    };
    const r1Live = {
      id: "rn-r1-live",
      status: "idle",
      cwd: "/projects/app",
      labels: { team: "app", lane: "art", role: "lead", "vs.owner-stopped": "2026-06-01T11:55:00.000Z" },
    };
    const classicArchived = {
      id: "rn-cl-archived",
      status: "closed",
      archivedAt: Date.UTC(2026, 4, 1),
      cwd: "/projects/app",
      labels: { team: "app", lane: "ui", role: "lead", "vs.auto-archived": "1" },
    };
    const classicLive = {
      id: "rn-cl-live",
      status: "idle",
      cwd: "/projects/app",
      labels: { team: "app", lane: "ui", role: "lead", "vs.owner-stopped": "2026-06-01T11:55:00.000Z" },
    };
    const byId = new Map([r1Former, r1Live, classicArchived, classicLive].map((a) => [a.id, a]));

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
          const a = byId.get(id);
          if (!a || a.status === "closed" || a.archivedAt) {
            throw Object.assign(new Error("agent is not running"), { status: 409 });
          }
          sentTo.push({ id, text: body?.displayText ?? body?.text });
          return { ok: true };
        }
        return {};
      },
    };

    const backend = new RunnerBackend({ client: fakeClient });
    const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });

    const sR1 = store.create({ prompt: "r1 check", cadence: every, target: { type: "agent", agentId: r1Former.id } });
    const sClassic = store.create({ prompt: "classic check", cadence: every, target: { type: "agent", agentId: classicArchived.id } });

    // 4 ticks: neither redirected successor receives a send; both coalesce into one skip entry; neither pauses.
    for (let i = 0; i < 4; i += 1) {
      clock.t += 60_000;
      await store.tick();
    }
    assert.deepEqual(sentTo, []);
    for (const [sch, expectedSucc] of [[sR1, r1Live.id], [sClassic, classicLive.id]]) {
      const cur = store.get(sch.id);
      assert.equal(cur.status, "active");
      assert.equal(cur.lastError, undefined);
      assert.equal(cur.consecutiveDeadTargetFailures, undefined);
      const logs = store.logs(sch.id);
      assert.equal(logs.length, 1, `${sch.id} skips coalesce`);
      assert.equal(logs[0].skipped, "owner-stopped");
      assert.equal(logs[0].reason, "owner-stopped-successor");
      assert.equal(logs[0].redirectedTo, expectedSucc);
      assert.equal(logs[0].skipCount, 4);
    }

    // Clear vs.owner-stopped on both live successors -> delivery resumes cleanly through both paths.
    delete r1Live.labels["vs.owner-stopped"];
    delete classicLive.labels["vs.owner-stopped"];
    clock.t += 60_000;
    await store.tick();
    assert.deepEqual(
      sentTo.sort((a, b) => a.id.localeCompare(b.id)),
      [
        { id: classicLive.id, text: "classic check" },
        { id: r1Live.id, text: "r1 check" },
      ],
    );
    assert.equal(store.get(sR1.id).runCount, 1);
    assert.equal(store.get(sClassic.id).runCount, 1);
  } finally {
    if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = prevTeams;
  }
});

test("M4 (idea-4737): when all target lookups fail or return nothing, retired Buddy/lead never wake, reason is logged (coalesced, no R2 pause), healthy target resumes after recovery", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = makeTeams({ controller: "one-chat" });
  const agents = makeAgents();
  let mode = "throw"; // "throw" | "empty" | "null-wrap" | "ok"
  const calls = [];
  const backend = {
    async fetchAgent(id) {
      if (mode === "throw") throw new Error("fetch down");
      if (mode === "empty") return null;
      if (mode === "null-wrap") return { agent: null };
      const a = agents.get(id);
      return a ? { agent: a } : null;
    },
    async getAgent(id) {
      if (mode === "throw") throw new Error("get down");
      if (mode === "empty") return {};
      if (mode === "null-wrap") return { agent: null };
      return agents.get(id) ?? null;
    },
    async listAgents() {
      if (mode === "throw") throw new Error("list down");
      if (mode === "empty" || mode === "null-wrap") return [];
      return [...agents.values()];
    },
    async sendAgentPrompt(id, text, opts) {
      calls.push({ id, text, opts });
      return { ok: true };
    },
  };

  const store = createSchedulesStore({ home, backend, now: () => clock.t, teamsConfig: () => cfg });
  const sRetiredBuddy = store.create({ prompt: "retired buddy ping", cadence: every, maxRuns: 1, target: { type: "agent", agentId: "rn-ui-buddy" } });
  const sRetiredBuddySelf = store.create({ prompt: "retired buddy self ping", cadence: every, target: { type: "self", agentId: "rn-ui-buddy" } });
  const sRetiredLead = store.create({ prompt: "retired lead ping", cadence: every, target: { type: "agent", agentId: "rn-ui-lead" } });
  const sHealthyHub = store.create({ prompt: "hub lead ping", cadence: every, target: { type: "agent", agentId: "rn-hub-lead" } });

  // First 2 ticks: all lookups throw -> zero sends for agent AND self targets (pruneDead also skips on throw).
  for (let i = 0; i < 2; i += 1) {
    mode = "throw";
    clock.t += 60_000;
    await store.tick();
  }
  assert.deepEqual(calls, []);
  assert.equal(store.get(sRetiredBuddySelf.id).status, "active");
  assert.equal(store.logs(sRetiredBuddySelf.id)[0].skipped, "target-lookup-unavailable");
  assert.equal(store.logs(sRetiredBuddySelf.id)[0].skipCount, 2);

  // Next 2 ticks: empty ({}/null/[]) and { agent: null } -> agent targets stay active with coalesced skip.
  // (pruneDead legitimately removes self heartbeats when listAgents() succeeds without the agent.)
  for (const m of ["empty", "null-wrap"]) {
    mode = m;
    clock.t += 60_000;
    await store.tick();
  }
  assert.deepEqual(calls, []);
  for (const sch of [sRetiredBuddy, sRetiredLead, sHealthyHub]) {
    const cur = store.get(sch.id);
    assert.equal(cur.status, "active", `${sch.target.agentId} must not permanently pause on transient lookup outage`);
    assert.equal(cur.runCount, 0);
    assert.equal(cur.consecutiveDeadTargetFailures, undefined);
    assert.equal(cur.lastError, undefined);
    const logs = store.logs(sch.id);
    assert.equal(logs.length, 1, `${sch.target.agentId} lookup-unavailable skips coalesce`);
    assert.equal(logs[0].skipped, "target-lookup-unavailable");
    assert.equal(logs[0].reason, "target-lookup-unavailable");
    assert.equal(logs[0].skipCount, 4);
    assert.ok(logs[0].lastSkippedAt);
  }

  // Lookups recover: retired Buddy and retired lead are suppressed by legacy-one-chat; healthy hub lead delivers.
  mode = "ok";
  clock.t += 60_000;
  await store.tick();
  assert.deepEqual(calls.map((c) => c.id), ["rn-hub-lead"]);
  assert.equal(store.get(sHealthyHub.id).runCount, 1);
  assert.equal(store.get(sRetiredBuddy.id).runCount, 0);
  assert.equal(store.get(sRetiredLead.id).runCount, 0);
  assert.equal(store.logs(sRetiredBuddy.id).at(-1).skipped, "legacy-one-chat");
  assert.equal(store.logs(sRetiredLead.id).at(-1).skipped, "legacy-one-chat");
  assert.equal(store.logs(sHealthyHub.id).at(-1).ok, true);
});

test("M3 (rn-0c18ecf08b07): Classic agent & self schedules never wake or revive retired roles (former-buddy, retired, former-*, old), while preserving successor routing, live targets, Stop, outage, and pause", async () => {
  const home = mkHome();
  const clock = { t: Date.UTC(2026, 5, 1, 12, 0, 0) };
  const cfg = makeTeams({ controller: "classic" });

  const archivedAt = Date.UTC(2026, 4, 1);
  const autoFormerBuddy = {
    id: "rn-m3-former-buddy",
    status: "closed",
    archivedAt,
    cwd: "/projects/app",
    labels: { team: "app", lane: "ui", role: "former-buddy", "vs.auto-archived": "1" },
  };
  const autoRetired = {
    id: "rn-m3-retired",
    status: "closed",
    archivedAt,
    cwd: "/projects/app",
    labels: { team: "app", lane: "ui", role: "retired", "vs.auto-archived": "1" },
  };
  const autoFormerWorker = {
    id: "rn-m3-former-worker",
    status: "closed",
    archivedAt,
    cwd: "/projects/app",
    labels: { team: "app", lane: "ui", role: "former-worker", "vs.auto-archived": "1" },
  };
  const autoFormerCustom = {
    id: "rn-m3-former-custom",
    status: "closed",
    archivedAt,
    cwd: "/projects/app",
    labels: { team: "app", lane: "ui", role: "former-review", "vs.auto-archived": "1" },
  };
  const autoOld = {
    id: "rn-m3-old",
    status: "closed",
    archivedAt,
    cwd: "/projects/app",
    labels: { team: "app", lane: "ui", role: "old", "vs.auto-archived": "1" },
  };
  const idleFormerLeadSelf = {
    id: "rn-m3-former-lead-self",
    status: "idle",
    cwd: "/projects/app",
    labels: { team: "app", lane: "ui", role: "former-lead", "handoff-successor": "rn-m3-ui-lead" },
  };
  const stoppedFormerBuddy = {
    id: "rn-m3-stopped-former-buddy",
    status: "closed",
    archivedAt,
    cwd: "/projects/app",
    labels: {
      team: "app",
      lane: "ui",
      role: "former-buddy",
      "vs.auto-archived": "1",
      "vs.owner-stopped": "2026-06-01T11:55:00.000Z",
    },
  };
  const formerLeadWithSuccessor = {
    id: "rn-m3-former-lead-redir",
    status: "closed",
    archivedAt,
    cwd: "/projects/app",
    labels: {
      team: "app",
      lane: "ui",
      role: "former-lead",
      "handoff-successor": "rn-m3-ui-lead",
      "vs.auto-archived": "1",
    },
  };
  const liveUiLead = {
    id: "rn-m3-ui-lead",
    status: "idle",
    cwd: "/projects/app",
    labels: { team: "app", lane: "ui", role: "lead" },
  };
  const liveUiBuddy = {
    id: "rn-m3-ui-buddy",
    status: "idle",
    cwd: "/projects/app",
    labels: { team: "app", lane: "ui", role: "brainstorm" },
  };
  const autoArchivedLiveWorker = {
    id: "rn-m3-auto-worker",
    status: "closed",
    archivedAt,
    cwd: "/projects/app",
    labels: { team: "app", lane: "ui", role: "worker", "vs.auto-archived": "1" },
  };

  const all = [
    autoFormerBuddy,
    autoRetired,
    autoFormerWorker,
    autoFormerCustom,
    autoOld,
    idleFormerLeadSelf,
    stoppedFormerBuddy,
    formerLeadWithSuccessor,
    liveUiLead,
    liveUiBuddy,
    autoArchivedLiveWorker,
  ];
  const byId = new Map(all.map((a) => [a.id, a]));

  let runnerDown = false;
  const inputCalls = [];
  const unarchiveCalls = [];
  const fakeClient = {
    async requireRunning() {},
    async startOwned() {},
    async request(method, reqPath, body) {
      if (runnerDown) throw new RunnerHttpError(0, "runner is not running");
      if (method === "GET" && (reqPath === "/agents" || reqPath.startsWith("/agents?"))) {
        return { agents: [...byId.values()].map((a) => ({ ...a, meta: { labels: a.labels } })) };
      }
      if (method === "GET" && reqPath.startsWith("/agents/")) {
        const id = decodeURIComponent(reqPath.slice("/agents/".length).split("?")[0]);
        const a = byId.get(id);
        return a ? { ...a, meta: { labels: a.labels } } : null;
      }
      if (method === "POST" && reqPath.endsWith("/unarchive")) {
        const id = decodeURIComponent(reqPath.slice("/agents/".length, -"/unarchive".length));
        unarchiveCalls.push(id);
        const a = byId.get(id);
        if (a) {
          a.archivedAt = null;
          a.status = "idle";
        }
        return { ok: true };
      }
      if (method === "POST" && reqPath.endsWith("/input")) {
        const id = decodeURIComponent(reqPath.slice("/agents/".length, -"/input".length));
        const a = byId.get(id);
        if (!a || a.status === "closed" || a.archivedAt) {
          throw new RunnerHttpError(409, "agent is not running");
        }
        inputCalls.push({ id, text: body?.displayText ?? body?.text });
        return { ok: true };
      }
      return {};
    },
  };

  const backend = new RunnerBackend({ client: fakeClient });
  const store = createSchedulesStore({ home, backend, now: () => clock.t, pruneEveryMs: 1e15, teamsConfig: () => cfg });

  const retiredSchedules = [
    store.create({ prompt: "agent former-buddy", cadence: every, target: { type: "agent", agentId: autoFormerBuddy.id } }),
    store.create({ prompt: "self former-buddy", cadence: every, target: { type: "self", agentId: autoFormerBuddy.id } }),
    store.create({ prompt: "agent retired", cadence: every, target: { type: "agent", agentId: autoRetired.id } }),
    store.create({ prompt: "self retired", cadence: every, target: { type: "self", agentId: autoRetired.id } }),
    store.create({ prompt: "agent former-worker", cadence: every, target: { type: "agent", agentId: autoFormerWorker.id } }),
    store.create({ prompt: "self former-custom", cadence: every, target: { type: "self", agentId: autoFormerCustom.id } }),
    store.create({ prompt: "agent old", cadence: every, target: { type: "agent", agentId: autoOld.id } }),
    store.create({ prompt: "self former-lead", cadence: every, target: { type: "self", agentId: idleFormerLeadSelf.id } }),
  ];
  const sStopped = store.create({ prompt: "stopped former-buddy", cadence: every, target: { type: "agent", agentId: stoppedFormerBuddy.id } });
  const sRedir = store.create({ prompt: "former-lead successor ping", cadence: every, target: { type: "agent", agentId: formerLeadWithSuccessor.id } });
  const sLiveBuddy = store.create({ prompt: "live buddy self", cadence: every, target: { type: "self", agentId: liveUiBuddy.id } });
  const sAutoWorker = store.create({ prompt: "auto-archived live worker", cadence: every, target: { type: "agent", agentId: autoArchivedLiveWorker.id } });

  // 1) Outage tick: runner down -> skips target-lookup-unavailable, zero sends, zero unarchives, no dead-target count.
  runnerDown = true;
  clock.t += 60_000;
  await store.tick();
  assert.deepEqual(inputCalls, []);
  assert.deepEqual(unarchiveCalls, []);
  for (const s of [...retiredSchedules, sStopped, sRedir, sLiveBuddy, sAutoWorker]) {
    assert.equal(store.get(s.id).status, "active");
    assert.equal(store.get(s.id).consecutiveDeadTargetFailures, undefined);
    assert.equal(store.logs(s.id).at(-1).skipped, "target-lookup-unavailable");
  }

  // 2) Runner recovers: run 3 ticks.
  runnerDown = false;
  for (let i = 0; i < 3; i += 1) {
    clock.t += 60_000;
    await store.tick();
  }

  // Zero sends and zero unarchives to any retired target (only the auto-archived live worker is unarchived).
  const retiredIds = new Set([
    autoFormerBuddy.id,
    autoRetired.id,
    autoFormerWorker.id,
    autoFormerCustom.id,
    autoOld.id,
    idleFormerLeadSelf.id,
    stoppedFormerBuddy.id,
    formerLeadWithSuccessor.id,
  ]);
  assert.deepEqual(
    inputCalls.filter((c) => retiredIds.has(c.id)),
    [],
    "must never send input to any retired agent or self target",
  );
  assert.deepEqual(
    unarchiveCalls.filter((id) => retiredIds.has(id)),
    [],
    "must never unarchive/revive any retired target",
  );
  for (const a of [autoFormerBuddy, autoRetired, autoFormerWorker, autoFormerCustom, autoOld, stoppedFormerBuddy, formerLeadWithSuccessor]) {
    assert.ok(a.archivedAt, `${a.id} must remain archived`);
  }

  // All unstopped retired agent & self schedules log retired-target and auto-pause after 3 dead-target ticks.
  for (const s of retiredSchedules) {
    const cur = store.get(s.id);
    assert.equal(cur.status, "paused", `${s.target.type}:${s.target.agentId} should pause after 3 dead-target ticks`);
    assert.match(String(cur.pausedReason), /3 consecutive dead-target failures/i);
    const logs = store.logs(s.id);
    assert.ok(logs.some((e) => e.skipped === "retired-target"), `${s.target.type}:${s.target.agentId} logs retired-target`);
    assert.equal(logs.filter((e) => e.paused === true).length, 1);
  }

  // Owner-stopped retired target stays skipped with owner-stopped and NEVER pauses.
  assert.equal(store.get(sStopped.id).status, "active", "owner-stopped retired target must stay active");
  assert.equal(store.get(sStopped.id).consecutiveDeadTargetFailures, undefined);
  assert.equal(store.logs(sStopped.id).at(-1).skipped, "owner-stopped");

  // Supported former-lead successor routing, normal live self target, and auto-archived live worker all deliver normally.
  assert.equal(inputCalls.filter((c) => c.id === liveUiLead.id && c.text === "former-lead successor ping").length, 3);
  assert.equal(inputCalls.filter((c) => c.id === liveUiBuddy.id && c.text === "live buddy self").length, 3);
  assert.equal(inputCalls.filter((c) => c.id === autoArchivedLiveWorker.id && c.text === "auto-archived live worker").length, 3);
  assert.deepEqual(unarchiveCalls, [autoArchivedLiveWorker.id]);
  assert.equal(store.get(sRedir.id).status, "active");
  assert.equal(store.get(sLiveBuddy.id).status, "active");
  assert.equal(store.get(sAutoWorker.id).status, "active");
});
