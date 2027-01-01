// M6 (rn-e9b58f87dfcc on 51277d19e): bound failed wake deliveries (throws and delivered:false,
// including mixed successes), persist budget across restart, escalate once via existing mechanism,
// reset on genuine progress only, and verify M8 no extra wake from escalation blocker logs.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import {
  createOneChatContinuity,
  ONE_CHAT_MAX_SEND_FAILURES,
  ONE_CHAT_MAX_WAKE_ATTEMPTS,
} from "../server/one-chat-continuity.mjs";
import { checkpointWork, createWork } from "../server/studio-scheduler.mjs";

const TEST_TMP_ROOT = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || tmpdir();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function mkLead(id, { status = "idle", lane = "art", team = "site", cwd = "/tmp/site", provider = "claude", model = "claude-opus-4-6", extraLabels = {} } = {}) {
  return {
    id,
    title: `Lead ${lane}`,
    status,
    provider,
    model,
    cwd,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { team, lane, lead: lane, role: "lead", ord: "1", ...extraLabels },
  };
}

function setup(t, { lanes = [{ id: "site", isHub: true, controller: "one-chat" }, { id: "art", controller: "one-chat" }] } = {}) {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  const homeDir = mkdtempSync(join(TEST_TMP_ROOT, "one-chat-wake-delivery-"));
  const repoDir = join(homeDir, "repo");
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

  writeFileSync(
    teamsFile,
    JSON.stringify({
      folders: [],
      teams: [{ id: "site", name: "Site", hub: "site", paths: [repoDir], lanes }],
    }),
    "utf8",
  );
  writeFileSync(
    join(homeDir, "settings.json"),
    JSON.stringify({ runner: { quietHours: { enabled: false } } }),
    "utf8",
  );

  const opts = { homeDir, rootDir: homeDir, appendLog() {} };
  const sent = [];
  const logs = [];
  let agents = [
    mkLead("lead-hub", { lane: "site", cwd: repoDir }),
    mkLead("lead-art", { lane: "art", cwd: repoDir }),
  ];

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
    opts,
    sent,
    logs,
    getAgents: () => agents,
    setAgents: (next) => { agents = next; },
    makeLoop,
  };
}

test("M6: failed wake deliveries (throw and delivered:false) are bounded over 10h fake clock and escalate once to hub", async (t) => {
  for (const mode of ["throw", "delivered-false"]) {
    const { opts, sent, logs, makeLoop } = setup(t);
    let clock = 1_700_000_000_000;
    const job = await createWork(
      { project: "site", lane: "art", kind: "deliver", state: "active", nextAction: `m6-${mode}` },
      opts,
    );

    let failedCalls = 0;
    const loop = makeLoop({
      now: () => clock,
      rearmBaseMs: 5 * 60_000,
      rearmMaxMs: 30 * 60_000,
      sendFailBaseMs: 60_000,
      sendFailMaxMs: 30 * 60_000,
      send: async (id, text, sendOpts) => {
        if (id === "lead-art") {
          failedCalls += 1;
          if (mode === "throw") throw new Error("runner transport 502");
          return { delivered: false };
        }
        sent.push({ id, text, opts: sendOpts, at: clock });
        return { delivered: true };
      },
    });

    // Advance 10 hours in 31-minute steps (past max backoff each step).
    const results = [];
    for (let i = 0; i < 20; i += 1) {
      results.push(...(await loop.tick()));
      clock += 31 * 60_000;
    }

    assert.equal(
      failedCalls,
      ONE_CHAT_MAX_SEND_FAILURES,
      `${mode}: stalled lead must not be retried beyond ONE_CHAT_MAX_SEND_FAILURES (${ONE_CHAT_MAX_SEND_FAILURES})`,
    );
    const hubEscalations = sent.filter((s) => s.id === "lead-hub");
    assert.equal(hubEscalations.length, 1, `${mode}: must escalate once to hub lead`);
    assert.match(hubEscalations[0].text, new RegExp(job.workId));
    assert.match(hubEscalations[0].text, new RegExp(`${ONE_CHAT_MAX_SEND_FAILURES} failed delivery attempt`));

    const escResults = results.filter((r) => r.action === "escalate");
    assert.equal(escResults.length, 1);
    assert.equal(escResults[0].delivered, true);
    assert.equal(escResults[0].recipientId, "lead-hub");
    assert.equal(escResults[0].attempts, ONE_CHAT_MAX_SEND_FAILURES);

    const blockerLogs = logs.filter((l) => l.type === "blocker" && l.text.includes("one-chat-stalled"));
    assert.equal(blockerLogs.length, 1, `${mode}: must log exactly one blocker on escalation`);
  }
});

test("M6: mixed successes and failed deliveries (throw + delivered:false) never reset failure budget and escalate once", async (t) => {
  const { opts, sent, logs, makeLoop } = setup(t);
  let clock = 1_700_000_000_000;
  const job = await createWork(
    { project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "mixed-delivery" },
    opts,
  );

  // Pattern for lead-art: fail(throw), fail(false), success, fail(throw), fail(false), fail(throw) -> 5 failures + 1 success.
  const outcomes = ["throw", "false", "ok", "throw", "false", "throw", "ok", "ok"];
  let artCalls = 0;
  let artSuccesses = 0;
  let artFailures = 0;

  const loop = makeLoop({
    now: () => clock,
    rearmBaseMs: 5 * 60_000,
    rearmMaxMs: 30 * 60_000,
    sendFailBaseMs: 60_000,
    sendFailMaxMs: 30 * 60_000,
    maxWakeAttempts: ONE_CHAT_MAX_WAKE_ATTEMPTS,
    maxSendFailures: ONE_CHAT_MAX_SEND_FAILURES,
    send: async (id, text, sendOpts) => {
      if (id === "lead-art") {
        const outcome = outcomes[artCalls] ?? "ok";
        artCalls += 1;
        if (outcome === "throw") {
          artFailures += 1;
          throw new Error("intermittent 503");
        }
        if (outcome === "false") {
          artFailures += 1;
          return { delivered: false };
        }
        artSuccesses += 1;
        sent.push({ id, text, opts: sendOpts, at: clock });
        return { delivered: true };
      }
      sent.push({ id, text, opts: sendOpts, at: clock });
      return { delivered: true };
    },
  });

  // Run 6 hours of fake clock ticks spaced 31m apart.
  for (let i = 0; i < 12; i += 1) {
    await loop.tick();
    clock += 31 * 60_000;
  }

  assert.equal(artSuccesses, 1, "expected 1 interleaved successful wake");
  assert.equal(artFailures, ONE_CHAT_MAX_SEND_FAILURES, "mixed success must NOT reset failed-delivery budget");
  assert.equal(artCalls, 1 + ONE_CHAT_MAX_SEND_FAILURES, "total calls to stalled lead must be strictly bounded");

  const hubEscalations = sent.filter((s) => s.id === "lead-hub");
  assert.equal(hubEscalations.length, 1, "must escalate once after mixed-success failure budget exhaustion");
  assert.match(hubEscalations[0].text, new RegExp(job.workId));
  assert.match(hubEscalations[0].text, /after 6 bounded wake\(s\) \(5 failed delivery attempt\(s\)\)/);

  const blockerLogs = logs.filter((l) => l.type === "blocker" && l.text.includes("one-chat-stalled"));
  assert.equal(blockerLogs.length, 1);
});

test("M6: failed-delivery budget persists across restart (mid-budget, empty boot roster, and pre-escalation exhaustion)", async (t) => {
  const { homeDir, opts, sent, getAgents, setAgents, makeLoop } = setup(t);
  let clock = 1_700_000_000_000;
  const job = await createWork(
    { project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "persist-across-restart" },
    opts,
  );

  let artCalls = 0;
  const failingSend = async (id, text, sendOpts) => {
    if (id === "lead-art") {
      artCalls += 1;
      if (artCalls % 2 === 1) throw new Error("runner down");
      return { delivered: false };
    }
    sent.push({ id, text, opts: sendOpts, at: clock });
    return { delivered: true };
  };

  // Phase 1: 3 failed wake attempts before restart.
  const loop1 = makeLoop({
    now: () => clock,
    sendFailBaseMs: 60_000,
    sendFailMaxMs: 30 * 60_000,
    maxSendFailures: 5,
    send: failingSend,
  });

  await loop1.tick(); // fail 1 at 0:00 (backoff 1m)
  clock += 60_000;
  await loop1.tick(); // fail 2 at 1:00 (backoff 2m)
  clock += 2 * 60_000;
  await loop1.tick(); // fail 3 at 3:00 (backoff 4m -> 7:00)
  assert.equal(artCalls, 3);

  const statePath = join(homeDir, "runner", "one-chat-continuity.json");
  const persisted = JSON.parse(readFileSync(statePath, "utf8"));
  const workRec = persisted.workNotified?.[`site::${job.workId}`];
  assert.equal(workRec?.attempts, 0);
  assert.equal(workRec?.failedAttempts, 3);
  assert.ok(Number.isFinite(workRec?.lastFailedAt) && workRec.lastFailedAt > 0);

  // Phase 2: Restart with empty boot roster first (must not wipe persisted failedAttempts).
  const savedAgents = getAgents();
  setAgents([]);
  clock += 60_000; // 4:00
  const loop2 = makeLoop({
    now: () => clock,
    sendFailBaseMs: 60_000,
    sendFailMaxMs: 30 * 60_000,
    maxSendFailures: 5,
    send: failingSend,
  });
  assert.deepEqual(await loop2.tick(), []);
  setAgents(savedAgents);

  // Still backed off at 5:00 (< 7:00).
  clock += 60_000; // 5:00
  assert.deepEqual(await loop2.tick(), []);
  assert.equal(artCalls, 3);

  // Remaining 2 failures (4 and 5) exhaust budget.
  clock += 2 * 60_000; // 7:00 -> fail 4 (backoff 8m -> 15:00)
  await loop2.tick();
  assert.equal(artCalls, 4);

  clock += 8 * 60_000; // 15:00 -> fail 5 (budget exhausted)
  await loop2.tick();
  assert.equal(artCalls, 5);

  // Phase 3: Restart AFTER fail 5 and BEFORE escalation tick -> must escalate once with 0 extra wakes.
  clock += 15_000; // 15:15
  const loop3 = makeLoop({
    now: () => clock,
    sendFailBaseMs: 60_000,
    sendFailMaxMs: 30 * 60_000,
    maxSendFailures: 5,
    send: failingSend,
  });
  const escRes = await loop3.tick();
  assert.equal(artCalls, 5, "restart after exhaustion must NOT send another wake to stalled lead");
  assert.equal(escRes.length, 1);
  assert.equal(escRes[0].action, "escalate");
  assert.equal(escRes[0].delivered, true);
  assert.equal(escRes[0].recipientId, "lead-hub");

  // Further ticks over 3h do nothing.
  for (let i = 0; i < 6; i += 1) {
    clock += 31 * 60_000;
    assert.deepEqual(await loop3.tick(), []);
  }
  assert.equal(artCalls, 5);
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 1);
});

test("M6: identical checkpoint does not reset failed-delivery budget; genuine progress resets and re-bounds cleanly", async (t) => {
  const { opts, sent, makeLoop } = setup(t);
  let clock = 1_700_000_000_000;
  const job = await createWork(
    { project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "step-1" },
    opts,
  );
  await checkpointWork(job.workId, { summary: "still stuck", nextAction: "step-1" }, opts);

  let artCalls = 0;
  let artFailing = true;
  const loop = makeLoop({
    now: () => clock,
    sendFailBaseMs: 60_000,
    sendFailMaxMs: 30 * 60_000,
    maxSendFailures: 3,
    send: async (id, text, sendOpts) => {
      if (id === "lead-art") {
        artCalls += 1;
        if (artFailing) return { delivered: false };
      }
      sent.push({ id, text, opts: sendOpts, at: clock });
      return { delivered: true };
    },
  });

  // Exhaust 3 failed deliveries + escalate once.
  for (let i = 0; i < 4; i += 1) {
    await loop.tick();
    clock += 31 * 60_000;
  }
  assert.equal(artCalls, 3);
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 1);

  // Identical no-progress checkpoint MUST NOT reset budget or re-wake.
  await checkpointWork(job.workId, { summary: "still stuck", nextAction: "step-1" }, opts);
  clock += 31 * 60_000;
  assert.deepEqual(await loop.tick(), []);
  assert.equal(artCalls, 3);
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 1);

  // Genuine progress (new nextAction + verificationSha) resets budget immediately and wakes cleanly.
  await checkpointWork(
    job.workId,
    { summary: "landed fix", nextAction: "step-2", verificationSha: "deadbeef1234" },
    opts,
  );
  artFailing = false;
  clock += 15_000;
  const resumed = await loop.tick();
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].action, "continue");
  assert.equal(resumed[0].attempt, 1);
  assert.equal(artCalls, 4);

  // If delivery breaks again after genuine progress, it re-bounds to maxSendFailures (3) + 1 escalation.
  artFailing = true;
  for (let i = 0; i < 6; i += 1) {
    clock += 31 * 60_000;
    await loop.tick();
  }
  assert.equal(artCalls, 4 + 3, "after genuine progress, new failure streak must be bounded to 3");
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 2, "must escalate once for the second stalled episode");
});

test("M6: hub-is-target failed-delivery exhaustion escalates once via existing notifyOwner push path with no self-send", async (t) => {
  const { opts, repoDir, setAgents, makeLoop } = setup(t, {
    lanes: [{ id: "site", isHub: true, controller: "one-chat" }],
  });
  let clock = 1_700_000_000_000;
  const job = await createWork(
    { project: "site", lane: "site", kind: "deliver", state: "active", nextAction: "hub-only-fail" },
    opts,
  );
  setAgents([mkLead("lead-hub", { lane: "site", cwd: repoDir })]);

  let hubWakeCalls = 0;
  const ownerNotices = [];
  const loop = makeLoop({
    now: () => clock,
    sendFailBaseMs: 60_000,
    sendFailMaxMs: 30 * 60_000,
    maxSendFailures: 3,
    send: async () => {
      hubWakeCalls += 1;
      throw new Error("hub transport 502");
    },
    notifyOwner: async (payload) => {
      ownerNotices.push(payload);
      return { delivered: true, sent: 1 };
    },
  });

  for (let i = 0; i < 8; i += 1) {
    await loop.tick();
    clock += 31 * 60_000;
  }

  assert.equal(hubWakeCalls, 3, "hub lead must not be woken past maxSendFailures");
  assert.equal(ownerNotices.length, 1, "must notify owner once via existing push path");
  assert.match(ownerNotices[0].body, new RegExp(job.workId));
  assert.match(ownerNotices[0].body, /after 3 wake\(s\)/);
});

test("M6 + M8 regression: escalation blocker log from exhausted failed delivery triggers 0 extra agent-duties wakes on stalled One Chat lead", async (t) => {
  const { homeDir, repoDir, opts, getAgents } = setup(t);
  let clock = 1_700_000_000_000;
  const job = await createWork(
    { project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "m8-no-extra-wake" },
    opts,
  );

  const agentMap = new Map(getAgents().map((a) => [a.id, a]));
  const dutiesSent = [];
  const server = {
    before: () => () => {},
    on: () => () => {},
  };
  const stopPlugin = createPlugin({
    startWatcher: false,
    briefRoot: repoDir,
    debounceMs: 10,
    retryBaseMs: 10,
    leadWakeCooldownMs: 0,
    leadWakeRetryBaseMs: 20,
    leadWakeMaxRetries: 2,
    firstPromptRedeliverMs: 60_000,
    setLabels: async () => {},
    archiveAgent: async () => {},
    isWorktreeDirty: async () => false,
    watchSets: false,
  })(server);
  t.after(() => stopPlugin());

  stopPlugin.setPaseo({
    agents: {
      ref: (id) => ({
        refresh: async () => (agentMap.has(id) ? { agent: agentMap.get(id) } : null),
        send: async (text, sendOpts) => { dutiesSent.push({ to: id, text, opts: sendOpts }); },
        archive: async () => {},
        detach: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
      list: async () => ({ entries: [...agentMap.values()].map((agent) => ({ agent })) }),
    },
  });
  stopPlugin.scanLogs(true);

  let continuityWakesToStalled = 0;
  let continuityEscToHub = 0;
  // Use default `log` (real appendVsLogEntry to team log.jsonl) so agent-duties scans the exact blocker entry.
  const loop = createOneChatContinuity({
    rootDir: homeDir,
    baseHome: homeDir,
    now: () => clock,
    sendFailBaseMs: 60_000,
    sendFailMaxMs: 30 * 60_000,
    maxSendFailures: 3,
    listAgents: async () => [...agentMap.values()],
    freshAgent: async (id) => agentMap.get(id) ?? null,
    openNeedsYou: async () => false,
    send: async (id) => {
      if (id === "lead-art") {
        continuityWakesToStalled += 1;
        return { delivered: false };
      }
      if (id === "lead-hub") {
        continuityEscToHub += 1;
        return { delivered: true };
      }
      return { delivered: true };
    },
  });

  // Exhaust 3 failed deliveries + 1 escalation (writes real type:"blocker" entry to teams/site/log.jsonl).
  for (let i = 0; i < 6; i += 1) {
    await loop.tick();
    clock += 31 * 60_000;
  }

  // Verify real blocker entry was written to log.jsonl.
  const logLines = readFileSync(join(homeDir, "teams", "site", "log.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const blockerLines = logLines.filter((e) => e.type === "blocker" && String(e.text).includes("one-chat-stalled"));
  assert.equal(blockerLines.length, 1, "expected 1 real blocker line written to team log.jsonl");
  assert.ok(blockerLines[0].refs?.includes(job.workId));

  // Trigger real agent-duties log scan and allow debounce/flush window to settle.
  stopPlugin.scanLogs(false);
  await wait(80);

  assert.equal(continuityWakesToStalled, 3, "continuity must cap failed wakes at maxSendFailures");
  assert.equal(continuityEscToHub, 1, "continuity must escalate once to hub");
  assert.equal(
    dutiesSent.filter((s) => s.to === "lead-art").length,
    0,
    "M8: agent-duties must NOT wake stalled One Chat lead from escalation blocker log",
  );
});
