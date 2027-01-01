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
    // Direction A
    ["rn-a-hub-buddy", { id: "rn-a-hub-buddy", status: "idle", labels: { team: "proj-a", lane: "proj-a", role: "brainstorm" } }],
    ["rn-a-ui-lead", { id: "rn-a-ui-lead", status: "idle", labels: { team: "proj-a", lane: "ui", role: "lead" } }],
    ["rn-a-art-alias", { id: "rn-a-art-alias", status: "idle", labels: { team: "proj-a", lane: "artwork", role: "lead" } }],
    // Direction B
    ["rn-b-hub-lead", { id: "rn-b-hub-lead", status: "idle", labels: { team: "proj-b", lane: "proj-b", role: "lead" } }],
    ["rn-b-hub-buddy", { id: "rn-b-hub-buddy", status: "idle", labels: { team: "proj-b", lane: "proj-b", role: "brainstorm" } }],
    ["rn-b-hub-former", { id: "rn-b-hub-former", status: "idle", labels: { team: "proj-b", lane: "proj-b", role: "former-lead" } }],
    ["rn-b-ui-lead", { id: "rn-b-ui-lead", status: "idle", labels: { team: "proj-b", lane: "ui", role: "lead" } }],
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
    "rn-b-ui-spec",
  ]);
  assert.equal(store.logs(ids["rn-a-ui-lead"].id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(ids["rn-b-hub-buddy"].id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(ids["rn-b-hub-former"].id)[0].skipped, "legacy-one-chat");
  assert.equal(store.logs(ids["rn-b-ui-lead"].id)[0].skipped, "legacy-one-chat");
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
