// rn-53067cc9cf6e M1: project-only One Chat (zero manual lanes) continuity.
// Verifies initial selection, delivery recheck, recovery (restart reply, closed+resumable,
// hub-is-target escalation), durable owner Stop, and no lane creation or revival of legacy seats.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createOneChatContinuity,
  ONE_CHAT_MAX_WAKE_ATTEMPTS,
  OWNER_STOPPED_LABEL,
} from "../server/one-chat-continuity.mjs";
import { readReplyReceipt, withReplyLane } from "../server/owner-replies.mjs";
import { createWork, getWork } from "../server/studio-scheduler.mjs";

const TEST_TMP_ROOT = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || tmpdir();

function mkProjectLead(id, { status = "idle", resumable, team = "acme", lane, cwd, extraLabels = {} } = {}) {
  return {
    id,
    title: `★ Acme1`,
    status,
    ...(resumable !== undefined ? { resumable } : {}),
    cwd,
    labels: {
      team,
      ...(lane !== undefined ? { lane } : {}),
      role: "lead",
      ord: "1",
      ...extraLabels,
    },
  };
}

function setup(t, { teams: customTeams } = {}) {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  const homeDir = mkdtempSync(join(TEST_TMP_ROOT, "one-chat-project-only-"));
  const repoDir = join(homeDir, "acme-repo");
  mkdirSync(repoDir, { recursive: true });

  const oldHome = process.env.VIBESQUAD_HOME;
  const oldTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  const teamsFile = join(homeDir, "teams.json");
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;

  t.after(() => {
    if (oldHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = oldHome;
    if (oldTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = oldTeamsFile;
    rmSync(homeDir, { recursive: true, force: true });
  });

  const writeTeams = (nextTeams) => {
    writeFileSync(teamsFile, JSON.stringify({ folders: [], teams: nextTeams }), "utf8");
  };

  writeTeams(
    customTeams ?? [
      { id: "acme", name: "Acme", controller: "one-chat", paths: [repoDir], lanes: [] },
    ],
  );
  writeFileSync(
    join(homeDir, "settings.json"),
    JSON.stringify({ runner: { quietHours: { enabled: false } } }),
    "utf8",
  );

  const opts = { homeDir, rootDir: homeDir, appendLog() {} };
  const sent = [];
  const logs = [];
  let agents = [mkProjectLead("lead-acme", { cwd: repoDir })];

  const makeLoop = (overrides = {}) =>
    createOneChatContinuity({
      rootDir: homeDir,
      baseHome: homeDir,
      listAgents: async () => agents,
      freshAgent: async (id) => agents.find((a) => a.id === id) ?? null,
      openNeedsYou: async () => false,
      send: async (id, text, sendOpts) => {
        sent.push({ id, text, opts: sendOpts });
        return { delivered: true };
      },
      log: async (entry) => {
        logs.push(entry);
      },
      ...overrides,
    });

  return {
    homeDir,
    repoDir,
    teamsFile,
    opts,
    sent,
    logs,
    writeTeams,
    getAgents: () => agents,
    setAgents: (next) => { agents = next; },
    makeLoop,
  };
}

test("project-only zero-lanes: initial selection wakes project lead, promotes queued work, preserves zero lanes and ignores legacy seats", async (t) => {
  const { repoDir, teamsFile, opts, sent, logs, setAgents, makeLoop } = setup(t);

  const activeJob = await createWork(
    { project: "acme", lane: "acme", kind: "deliver", state: "active", nextAction: "ship initial slice" },
    opts,
  );
  const queuedJob = await createWork(
    { project: "acme", lane: "design-pass", kind: "explore", state: "queued", nextAction: "explore layout" },
    opts,
  );

  // Include legacy seats that must never be selected or revived.
  setAgents([
    { id: "buddy-legacy", title: "Buddy", status: "idle", cwd: repoDir, labels: { team: "acme", role: "brainstorm" } },
    { id: "old-lead", title: "(old) Acme0", status: "idle", cwd: repoDir, labels: { team: "acme", role: "former-lead", ord: "0" } },
    { id: "dead-lead", title: "Acme dead", status: "closed", resumable: false, cwd: repoDir, labels: { team: "acme", role: "lead", ord: "2" } },
    mkProjectLead("lead-acme", { cwd: repoDir }),
  ]);

  const loop = makeLoop();
  const res = await loop.tick();

  assert.equal(res.length, 1);
  assert.equal(res[0].action, "continue");
  assert.equal(res[0].teamId, "acme");
  assert.equal(res[0].laneId, "acme");
  assert.equal(res[0].leadId, "lead-acme");
  assert.deepEqual(new Set(res[0].workIds), new Set([activeJob.workId, queuedJob.workId]));
  assert.equal(getWork(queuedJob.workId, opts).state, "active");

  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "lead-acme");
  assert.match(sent[0].text, new RegExp(activeJob.workId));
  assert.match(sent[0].text, new RegExp(queuedJob.workId));
  assert.equal(logs.some((e) => String(e.text).includes("one-chat-unrouted")), false);

  // Registry must still have zero manual lanes (no lane creation).
  const persisted = JSON.parse(readFileSync(teamsFile, "utf8"));
  assert.deepEqual(persisted.teams[0].lanes, []);
});

test("project-only zero-lanes: classic zero-lanes project is never woken", async (t) => {
  const { repoDir, opts, sent, setAgents, makeLoop } = setup(t, {
    teams: [{ id: "classicproj", name: "ClassicProj", controller: "classic", paths: [], lanes: [] }],
  });

  await createWork(
    { project: "classicproj", lane: "classicproj", kind: "deliver", state: "active", nextAction: "classic work" },
    opts,
  );
  setAgents([mkProjectLead("lead-classic", { team: "classicproj", lane: "classicproj", cwd: repoDir })]);

  const loop = makeLoop();
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);
});

test("project-only zero-lanes: delivery recheck aborts on controller flip to classic or lead retirement mid-tick", async (t) => {
  // Case A: controller flips to classic before delivery recheck.
  {
    const { repoDir, opts, sent, writeTeams, makeLoop } = setup(t);
    await createWork(
      { project: "acme", lane: "acme", kind: "deliver", state: "active", nextAction: "recheck-flip" },
      opts,
    );
    let freshCalls = 0;
    const loop = makeLoop({
      freshAgent: async (id) => {
        freshCalls += 1;
        writeTeams([{ id: "acme", name: "Acme", controller: "classic", paths: [repoDir], lanes: [] }]);
        return mkProjectLead(id, { cwd: repoDir });
      },
    });
    assert.deepEqual(await loop.tick(), []);
    assert.equal(freshCalls, 1);
    assert.equal(sent.length, 0);
  }

  // Case B: lead is retired mid-tick before delivery recheck.
  {
    const { repoDir, opts, sent, makeLoop } = setup(t);
    await createWork(
      { project: "acme", lane: "acme", kind: "deliver", state: "active", nextAction: "recheck-retire" },
      opts,
    );
    const loop = makeLoop({
      freshAgent: async (id) => ({
        ...mkProjectLead(id, { cwd: repoDir }),
        labels: { team: "acme", role: "former-lead", ord: "1" },
      }),
    });
    assert.deepEqual(await loop.tick(), []);
    assert.equal(sent.length, 0);
  }
});

test("project-only zero-lanes: recovery handles restart pending reply (with backoff), closed+resumable lead, and hub-is-target stall escalation", async (t) => {
  // Case A: restart pending owner-reply recovery via durable receipt store + transient failure backoff.
  {
    const { homeDir, repoDir, sent, makeLoop } = setup(t);
    let clock = 1_700_000_000_000;
    const scope = { teamId: "acme", laneId: "acme", baseHome: homeDir };
    const lead = mkProjectLead("lead-acme", { cwd: repoDir, extraLabels: { "vs.handoff-from": "lead-prev" } });

    // Seed a pending restart block (failed adoption carried for restart recovery).
    await withReplyLane(scope, async (lane) => {
      const r = await lane.deliver({
        kind: "adopt",
        agent: lead,
        chips: "# Context chips (acme)\n- pending handoff",
        send: async () => ({ delivered: false }),
      });
      assert.equal(r.ok, false);
    });
    assert.ok(readReplyReceipt(scope)?.targets?.find((x) => x.id === "lead-acme")?.block);

    let failOnce = true;
    const loop = makeLoop({
      now: () => clock,
      sendFailBaseMs: 60_000,
      send: async (id, text, sendOpts) => {
        sent.push({ id, text, opts: sendOpts });
        if (failOnce) {
          failOnce = false;
          return { delivered: false };
        }
        return { delivered: true };
      },
    });

    // Tick 1: delivery fails -> backed off, block preserved.
    assert.deepEqual(await loop.tick(), []);
    assert.equal(sent.length, 1);
    assert.ok(readReplyReceipt(scope)?.targets?.find((x) => x.id === "lead-acme")?.block);

    // Tick 2 (inside backoff): skipped, no send.
    clock += 15_000;
    assert.deepEqual(await loop.tick(), []);
    assert.equal(sent.length, 1);

    // Tick 3 (after backoff): recovers and clears block.
    clock += 60_000;
    const res = await loop.tick();
    assert.equal(res.length, 1);
    assert.equal(res[0].action, "restart-reply");
    assert.equal(res[0].leadId, "lead-acme");
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /Runtime restarted/);
    assert.equal(readReplyReceipt(scope)?.targets?.find((x) => x.id === "lead-acme")?.block, undefined);
  }

  // Case B: closed + resumable lead recovers pending work.
  {
    const { repoDir, opts, sent, setAgents, makeLoop } = setup(t);
    const job = await createWork(
      { project: "acme", lane: "acme", kind: "deliver", state: "active", nextAction: "resume after crash" },
      opts,
    );
    setAgents([mkProjectLead("lead-acme", { status: "closed", resumable: true, cwd: repoDir })]);

    const loop = makeLoop();
    const res = await loop.tick();
    assert.equal(res.length, 1);
    assert.equal(res[0].action, "continue");
    assert.deepEqual(res[0].workIds, [job.workId]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].id, "lead-acme");
  }

  // Case C: hub-is-target stall escalation notifies owner (no self-send, no infinite defer).
  {
    const { opts, sent, makeLoop } = setup(t);
    let clock = 1_700_000_000_000;
    await createWork(
      { project: "acme", lane: "acme", kind: "deliver", state: "active", nextAction: "stalled work" },
      opts,
    );
    const notices = [];
    const loop = makeLoop({
      now: () => clock,
      rearmBaseMs: 60_000,
      rearmMaxMs: 60_000,
      notifyOwner: async (payload) => {
        notices.push(payload);
        return { delivered: true, sent: 1 };
      },
    });

    for (let i = 0; i < ONE_CHAT_MAX_WAKE_ATTEMPTS; i++) {
      const r = await loop.tick();
      assert.equal(r.length, 1);
      clock += 60_000;
    }
    const esc = await loop.tick();
    assert.equal(esc.length, 1);
    assert.equal(esc[0].action, "escalate");
    assert.equal(esc[0].reason, "owner-notice");
    assert.equal(esc[0].delivered, true);
    assert.equal(notices.length, 1);
    assert.equal(sent.length, ONE_CHAT_MAX_WAKE_ATTEMPTS); // no self-send
  }
});

test("project-only zero-lanes: durable owner Stop blocks wakes and restart recovery, and explicit resume restores wakes", async (t) => {
  const { homeDir, repoDir, opts, sent, setAgents, makeLoop } = setup(t);
  const job = await createWork(
    { project: "acme", lane: "acme", kind: "deliver", state: "active", nextAction: "stopped work" },
    opts,
  );

  // Seed a pending restart block too.
  const scope = { teamId: "acme", laneId: "acme", baseHome: homeDir };
  const baseLead = mkProjectLead("lead-acme", { cwd: repoDir, extraLabels: { "vs.handoff-from": "lead-prev" } });
  await withReplyLane(scope, async (lane) => {
    await lane.deliver({
      kind: "adopt",
      agent: baseLead,
      chips: "# Context chips (acme)\n- stopped",
      send: async () => ({ delivered: false }),
    });
  });

  // 1) Owner Stop stamped on lead: blocks both restart recovery and work wake.
  setAgents([
    mkProjectLead("lead-acme", {
      cwd: repoDir,
      extraLabels: { [OWNER_STOPPED_LABEL]: "1" },
    }),
  ]);
  const loop = makeLoop();
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);

  // 2) Owner Stop arrives mid-tick (between listAgents and freshAgent): blocks both restart recovery and work wake.
  setAgents([mkProjectLead("lead-acme", { cwd: repoDir })]);
  const raceLoop = makeLoop({
    freshAgent: async (id) =>
      mkProjectLead(id, {
        cwd: repoDir,
        extraLabels: { [OWNER_STOPPED_LABEL]: "1" },
      }),
  });
  assert.deepEqual(await raceLoop.tick(), []);
  assert.equal(sent.length, 0);

  // 3) Explicit resume (owner Stop label cleared): restart recovery runs first, then next tick wakes pending work.
  setAgents([mkProjectLead("lead-acme", { cwd: repoDir })]);
  const r1 = await loop.tick();
  assert.equal(r1.length, 1);
  assert.equal(r1[0].action, "restart-reply");
  assert.equal(sent.length, 1);

  const r2 = await loop.tick();
  assert.equal(r2.length, 1);
  assert.equal(r2[0].action, "continue");
  assert.deepEqual(r2[0].workIds, [job.workId]);
  assert.equal(sent.length, 2);
});
