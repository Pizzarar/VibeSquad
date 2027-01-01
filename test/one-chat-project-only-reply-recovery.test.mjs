// rn-5597c441ca84 M1: zero-lane project One Chat real owner-send writer -> restart recovery.
// Verifies handleRunnerApi/sendPilotChat + runner admission + deliverSuccessor connect to
// existing resumeProjectOnlyLead without fake lanes, cross-project leakage, or continuity edits.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LogStore } from "../runner/log.mjs";
import { Runner } from "../runner/runner.mjs";
import { createServer } from "../runner/server.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { runnerPaseoFacade } from "../server/backend/runner-hooks.mjs";
import { usesContextChips } from "../server/context-chips.mjs";
import {
  createLeadHandoffCoordinator,
  hasPilotLanes,
  isPilotLead,
  TAKEOVER_CONFIRM_INSTRUCTION,
} from "../server/lead-handoff.mjs";
import {
  createOneChatContinuity,
  OWNER_STOPPED_LABEL,
} from "../server/one-chat-continuity.mjs";
import { liveReplyLead, readReplyReceipt, replyLane } from "../server/owner-replies.mjs";
import { seedDefaultPack } from "../server/profiles.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";

const TEST_TMP_ROOT = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || tmpdir();

function mkLead(id, { team = "acme", lane, status = "idle", cwd, extraLabels = {} } = {}) {
  return {
    id,
    title: `★ ${team}1`,
    createdAt: "2099-01-01T00:00:00Z",
    status,
    cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    labels: {
      team,
      ...(lane !== undefined ? { lane } : {}),
      role: "lead",
      ord: "1",
      profile: "Lead",
      ...extraLabels,
    },
  };
}

function setup(t, { teams: customTeams } = {}) {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  const homeDir = mkdtempSync(join(TEST_TMP_ROOT, "one-chat-reply-recovery-"));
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

  const teams = customTeams ?? [
    { id: "acme", name: "Acme", controller: "one-chat", paths: [repoDir], lanes: [] },
    { id: "beta", name: "Beta", controller: "one-chat", paths: [repoDir], lanes: [] },
    { id: "classicproj", name: "ClassicProj", controller: "classic", paths: [repoDir], lanes: [] },
  ];
  writeFileSync(teamsFile, JSON.stringify({ folders: [], teams }), "utf8");
  writeFileSync(
    join(homeDir, "settings.json"),
    JSON.stringify({ runner: { quietHours: { enabled: false } } }),
    "utf8",
  );
  const profilesPath = join(homeDir, "profiles.json");
  seedDefaultPack(profilesPath);

  return { homeDir, repoDir, teamsFile, profilesPath, teams };
}

test("zero-lane project One Chat: real handleRunnerApi owner send writes reply store, passes real runner admission, and preserves owner/classic/isolation checks", async (t) => {
  const { homeDir, repoDir, teamsFile, teams } = setup(t);
  const acmeLead = mkLead("rn-acme-1", { team: "acme", cwd: repoDir });
  const acmeExplicitLane = mkLead("rn-acme-2", { team: "acme", lane: "ACME", cwd: repoDir });
  const acmeWrongLane = mkLead("rn-acme-bad", { team: "acme", lane: "beta", cwd: repoDir });
  const classicLead = mkLead("rn-classic-1", { team: "classicproj", cwd: repoDir });
  const roster = [acmeLead, acmeExplicitLane, acmeWrongLane, classicLead];

  // Scope resolution checks: zero-lane one-chat resolves; classic, wrong lane, and faulted fail closed.
  assert.equal(hasPilotLanes({ rootDir: homeDir }), true);
  assert.deepEqual(replyLane(acmeLead, teams), { teamId: "acme", laneId: "acme" });
  assert.deepEqual(replyLane(acmeExplicitLane, teams), { teamId: "acme", laneId: "acme" });
  assert.equal(replyLane(acmeWrongLane, teams), null);
  assert.equal(replyLane(classicLead, teams), null);
  assert.equal(usesContextChips("acme", "acme", { teams }), true);
  assert.equal(usesContextChips("acme", "beta", { teams }), false);
  assert.equal(usesContextChips("classicproj", "classicproj", { teams }), false);
  assert.equal(isPilotLead(acmeLead, { rootDir: homeDir }), true);
  assert.equal(isPilotLead(acmeWrongLane, { rootDir: homeDir }), false);
  assert.equal(isPilotLead(classicLead, { rootDir: homeDir }), false);

  // Faulted registry (case-colliding team ids) fails closed everywhere.
  const faulted = [
    { id: "acme", controller: "one-chat", lanes: [] },
    { id: "ACME", controller: "one-chat", lanes: [] },
  ];
  assert.equal(replyLane(acmeLead, faulted), null);
  assert.equal(usesContextChips("acme", "acme", { teams: faulted }), false);
  assert.equal(liveReplyLead(acmeLead, { teamId: "acme", laneId: "acme" }, faulted), false);

  // Real runner HTTP server + LogStore to verify admitPilotInput / liveReplyLead on zero-lane project lead.
  const store = new LogStore(join(homeDir, "runner", "agents"));
  const runner = Object.assign(Object.create(Runner.prototype), {
    store,
    live: new Map(),
    queue: [{ id: acmeLead.id, family: "claude", kind: "send", text: "", owner: true }],
    status: (id) => {
      const a = roster.find((x) => x.id === id);
      return a ? { id: a.id, status: "queued", meta: a.labels } : null;
    },
  });
  const server = createServer(runner, { hash: "test" });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const runnerBackend = new RunnerBackend({
    client: {
      request: async (method, path, body) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
          method,
          body: body ? JSON.stringify(body) : undefined,
        });
        const data = await res.json();
        if (!res.ok) throw Object.assign(new Error(data?.error || "runner error"), { status: res.status });
        return data;
      },
    },
  });
  const facade = runnerPaseoFacade(runnerBackend);
  const directSent = [];
  const backend = {
    fetchAgent: async (id) => ({ agent: roster.find((a) => a.id === id) ?? null, project: null }),
    listAgents: async () => roster,
    sendAgentPrompt: async (id, text, opts) => {
      directSent.push({ id, text, opts });
      if (id === acmeLead.id && opts?.pilotDelivery) {
        return facade.agents.ref(id).send(text, opts);
      }
      return { ok: true, delivered: true };
    },
  };
  const post = (id, body, caller = { kind: "owner" }) => {
    let status = 0;
    return handleRunnerApi(
      { method: "POST", url: `/__vibesquad/runner/agents/${id}/input`, headers: {} },
      {},
      {
        readBody: async () => body,
        sendJson: (_r, code) => { status = code; return code; },
        backend,
        caller,
        rootDir: homeDir,
        homeDir,
      },
    ).then(() => status);
  };

  // 1) Owner send to zero-lane one-chat lead goes through sendPilotChat + real runner admission.
  assert.equal(await post(acmeLead.id, { text: "kick off zero-lane work" }), 200);
  const receipt = readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir });
  assert.equal(receipt?.reply?.text, "kick off zero-lane work");
  assert.equal(receipt?.reply?.agentId, acmeLead.id);
  assert.equal(receipt?.pending, null);
  const events = store.read(acmeLead.id).filter((e) => e.type === "input");
  assert.equal(events.length, 1);
  assert.ok(events[0].pilotReceipt);
  assert.match(events[0].text, /# Context chips \(acme,/);
  assert.match(events[0].text, /kick off zero-lane work$/);

  // 2) Agent caller (non-owner) and steerOnly must NOT write reply state or attach pilotDelivery.
  assert.equal(
    await post(acmeLead.id, { text: "agent ping" }, { kind: "agent", id: "rn-other", token: "tok" }),
    200,
  );
  assert.equal(directSent.at(-1).text, "agent ping");
  assert.equal(directSent.at(-1).opts?.pilotDelivery, undefined);
  assert.equal(await post(acmeLead.id, { text: "steer ping", steerOnly: true }), 200);
  assert.equal(directSent.at(-1).opts?.pilotDelivery, undefined);
  assert.equal(readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })?.reply?.text, "kick off zero-lane work");

  // 3) Classic zero-lane project and mismatched-lane lead stay plain and never leak across projects.
  assert.equal(await post(classicLead.id, { text: "classic hello" }), 200);
  assert.equal(directSent.at(-1).text, "classic hello");
  assert.equal(directSent.at(-1).opts?.pilotDelivery, undefined);
  assert.equal(readReplyReceipt({ teamId: "classicproj", laneId: "classicproj", baseHome: homeDir }), null);

  assert.equal(await post(acmeWrongLane.id, { text: "wrong lane hello" }), 200);
  assert.equal(directSent.at(-1).text, "wrong lane hello");
  assert.equal(directSent.at(-1).opts?.pilotDelivery, undefined);
  assert.equal(readReplyReceipt({ teamId: "beta", laneId: "beta", baseHome: homeDir }), null);
  assert.equal(readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })?.reply?.text, "kick off zero-lane work");

  // 4) No fake lanes created in teams.json.
  const persisted = JSON.parse(readFileSync(teamsFile, "utf8"));
  for (const team of persisted.teams) assert.deepEqual(team.lanes, []);
});

test("zero-lane project One Chat: real handleRunnerApi crash leaves pending reply settled by resumeProjectOnlyLead on restart", async (t) => {
  for (const delivered of [true, false]) {
    const { homeDir, repoDir } = setup(t);
    const lead = mkLead("rn-acme-crash", { team: "acme", cwd: repoDir });

    // Run real handleRunnerApi in a child process that exits mid-send before settle().
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { handleRunnerApi } from "./server/runner-api.mjs";
        import { LogStore } from "./runner/log.mjs";
        const homeDir = ${JSON.stringify(homeDir)};
        const lead = ${JSON.stringify(lead)};
        const delivered = ${JSON.stringify(delivered)};
        const store = new LogStore(homeDir + "/runner/agents");
        const backend = {
          fetchAgent: async () => ({ agent: lead, project: null }),
          listAgents: async () => [lead],
          sendAgentPrompt: async (id, text, opts) => {
            if (!opts?.pilotDelivery?.nonce) throw new Error("missing pilotDelivery");
            if (delivered) store.append(id, "input", { text, pilotReceipt: opts.pilotDelivery.nonce });
            process.exit(42);
          },
        };
        await handleRunnerApi(
          { method: "POST", url: "/__vibesquad/runner/agents/" + lead.id + "/input", headers: {} },
          {},
          {
            readBody: async () => ({ text: "crash-window owner message" }),
            sendJson: () => {},
            backend,
            caller: { kind: "owner" },
            rootDir: homeDir,
            homeDir,
          },
        );
        `,
      ],
      {
        encoding: "utf8",
        timeout: 15000,
        env: {
          ...process.env,
          VIBESQUAD_HOME: homeDir,
          VIBESQUAD_TEAMS_FILE: join(homeDir, "teams.json"),
        },
      },
    );
    assert.equal(child.status, 42, child.stderr);

    // Real writer produced durable pending reply state on disk.
    const before = readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir });
    assert.ok(before?.pending, `expected pending reply on disk (delivered=${delivered})`);
    assert.equal(before.pending.reply?.text, "crash-window owner message");
    assert.equal(before.reply, null);

    // Restart continuity tick routes through existing resumeProjectOnlyLead to settle pending state.
    const sent = [];
    const loop = createOneChatContinuity({
      rootDir: homeDir,
      baseHome: homeDir,
      listAgents: async () => [lead],
      freshAgent: async (id) => (id === lead.id ? lead : null),
      openNeedsYou: async () => false,
      send: async (id, text, opts) => {
        sent.push({ id, text, opts });
        return { delivered: true };
      },
      log: async () => {},
    });
    await loop.tick();

    const after = readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir });
    assert.equal(after?.pending, null, `expected pending cleared after restart tick (delivered=${delivered})`);
    if (delivered) {
      assert.equal(after?.reply?.text, "crash-window owner message");
      assert.equal(after?.reply?.agentId, lead.id);
    } else {
      assert.equal(after?.reply, null);
    }
    assert.equal(sent.length, 0);
  }
});

test("zero-lane project One Chat: real owner send + failed handoff adoption recovers through resumeProjectOnlyLead and honors Owner Stop", async (t) => {
  const { homeDir, repoDir, teamsFile, profilesPath } = setup(t);
  const oldLead = mkLead("rn-acme-old", { team: "acme", cwd: repoDir });
  const successor = mkLead("rn-acme-new", {
    team: "acme",
    cwd: repoDir,
    extraLabels: { ord: "2", "vs.handoff-from": oldLead.id },
  });
  let roster = [oldLead];

  // 1) Real owner send through handleRunnerApi.
  const backend = {
    fetchAgent: async (id) => ({ agent: roster.find((a) => a.id === id) ?? null, project: null }),
    listAgents: async () => roster,
    sendAgentPrompt: async () => ({ ok: true, delivered: true }),
  };
  let status = 0;
  await handleRunnerApi(
    { method: "POST", url: `/__vibesquad/runner/agents/${oldLead.id}/input`, headers: {} },
    {},
    {
      readBody: async () => ({ text: "initial project instruction" }),
      sendJson: (_r, code) => { status = code; return code; },
      backend,
      caller: { kind: "owner" },
      rootDir: homeDir,
      homeDir,
    },
  );
  assert.equal(status, 200);
  assert.equal(readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })?.reply?.text, "initial project instruction");

  // 2) Real handoff adoption fails during restart -> persists target.block in owner-replies/acme.acme.json.
  roster.push(successor);
  const coord = createLeadHandoffCoordinator({
    rootDir: homeDir,
    baseHome: homeDir,
    profilesPath,
    listAgents: async () => roster,
    getAgent: async (id) => roster.find((a) => a.id === id) ?? null,
    sendMessage: async () => ({ ok: false, delivered: false }),
    appendLog() {},
    deleteHeartbeat() {},
    setLabels: async (id, labels) => {
      const a = roster.find((x) => x.id === id);
      if (a) Object.assign(a.labels, labels);
    },
    createAgent: async (p) => {
      Object.assign(successor, { labels: { ...p.labels }, prompt: p.prompt });
      roster.push(successor);
      return successor;
    },
  });
  await coord.triggerSelfHandoff(oldLead, { retireImmediately: true });
  assert.equal(oldLead.labels.role, "former-lead", "old lead must be retired so successor is the unique live lead");
  const afterAdoptFail = readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir });
  assert.ok(
    afterAdoptFail?.targets?.find((x) => x.id === successor.id)?.block,
    "failed zero-lane adoption must persist pending restart block",
  );

  // 3) Owner Stop stamped on successor blocks resumeProjectOnlyLead and preserves pending block.
  const sent = [];
  const stoppedSuccessor = {
    ...successor,
    labels: { ...successor.labels, [OWNER_STOPPED_LABEL]: "1" },
  };
  roster = [oldLead, stoppedSuccessor];
  const stoppedLoop = createOneChatContinuity({
    rootDir: homeDir,
    baseHome: homeDir,
    listAgents: async () => roster,
    freshAgent: async (id) => roster.find((a) => a.id === id) ?? null,
    openNeedsYou: async () => false,
    send: async (id, text, opts) => {
      sent.push({ id, text, opts });
      return { delivered: true };
    },
    log: async () => {},
  });
  assert.deepEqual(await stoppedLoop.tick(), []);
  assert.equal(sent.length, 0);
  assert.ok(readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })?.targets?.find((x) => x.id === successor.id)?.block);

  // 4) Removing Owner Stop lets existing resumeProjectOnlyLead deliver restart recovery and clear block.
  roster = [oldLead, successor];
  const res = await stoppedLoop.tick();
  assert.equal(res.length, 1);
  assert.equal(res[0].action, "restart-reply");
  assert.equal(res[0].teamId, "acme");
  assert.equal(res[0].laneId, "acme");
  assert.equal(res[0].leadId, successor.id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, successor.id);
  assert.match(sent[0].text, /Runtime restarted/);
  assert.equal(
    readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })?.targets?.find((x) => x.id === successor.id)?.block,
    undefined,
  );
  assert.equal(existsSync(join(homeDir, "owner-replies", "beta.beta.json")), false);
  assert.deepEqual(JSON.parse(readFileSync(teamsFile, "utf8")).teams[0].lanes, []);
});

test("zero-lane project One Chat: real uncapped handoff overlap fails closed until retirement, then resumes pending owner reply once on unique successor", async (t) => {
  const { homeDir, repoDir, teamsFile, profilesPath } = setup(t);
  const oldLead = mkLead("rn-acme-overlap-old", { team: "acme", cwd: repoDir });
  const successor = mkLead("rn-acme-overlap-new", {
    team: "acme",
    cwd: repoDir,
    extraLabels: { ord: "2", "vs.handoff-from": oldLead.id },
  });
  const roster = [oldLead];

  // 1) Real owner send through handleRunnerApi writes durable reply state.
  const backend = {
    fetchAgent: async (id) => ({ agent: roster.find((a) => a.id === id) ?? null, project: null }),
    listAgents: async () => roster,
    sendAgentPrompt: async () => ({ ok: true, delivered: true }),
  };
  let status = 0;
  await handleRunnerApi(
    { method: "POST", url: `/__vibesquad/runner/agents/${oldLead.id}/input`, headers: {} },
    {},
    {
      readBody: async () => ({ text: "overlap pending instruction" }),
      sendJson: (_r, code) => { status = code; return code; },
      backend,
      caller: { kind: "owner" },
      rootDir: homeDir,
      homeDir,
    },
  );
  assert.equal(status, 200);
  assert.equal(
    readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })?.reply?.text,
    "overlap pending instruction",
  );

  // 2) Real uncapped handoff without retireImmediately leaves both leads live while failed adoption persists pending block.
  roster.push(successor);
  const coord = createLeadHandoffCoordinator({
    rootDir: homeDir,
    baseHome: homeDir,
    profilesPath,
    listAgents: async () => roster,
    getAgent: async (id) => roster.find((a) => a.id === id) ?? null,
    sendMessage: async () => ({ ok: false, delivered: false }),
    appendLog() {},
    deleteHeartbeat() {},
    setLabels: async (id, labels) => {
      const a = roster.find((x) => x.id === id);
      if (a) Object.assign(a.labels, labels);
    },
    createAgent: async (p) => {
      Object.assign(successor, { labels: { ...p.labels }, prompt: p.prompt });
      roster.push(successor);
      return successor;
    },
  });
  const handoff = await coord.triggerSelfHandoff(oldLead);
  assert.equal(handoff.retiredImmediately, false);
  assert.equal(handoff.pendingConfirmation, true);
  assert.equal(oldLead.labels.role, "lead", "old lead remains live during uncapped handoff overlap");
  assert.equal(oldLead.labels["handoff-capped"], undefined);
  assert.equal(successor.labels.role, "lead");
  assert.equal(successor.labels["vs.handoff-from"], oldLead.id);
  const afterAdoptFail = readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir });
  const persistedBlock = afterAdoptFail?.targets?.find((x) => x.id === successor.id)?.block;
  assert.ok(
    persistedBlock,
    "failed zero-lane adoption during overlap must persist pending restart block",
  );

  // 3) While ambiguous (both uncapped leads live), continuity fails closed with zero wakes and preserves pending block.
  const sent = [];
  const loop = createOneChatContinuity({
    rootDir: homeDir,
    baseHome: homeDir,
    listAgents: async () => roster,
    freshAgent: async (id) => roster.find((a) => a.id === id) ?? null,
    openNeedsYou: async () => false,
    send: async (id, text, opts) => {
      sent.push({ id, text, opts });
      return { delivered: true };
    },
    log: async () => {},
  });
  assert.deepEqual(await loop.tick(), []);
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);
  assert.equal(
    readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })?.targets?.find((x) => x.id === successor.id)?.block,
    persistedBlock,
    "ambiguous overlap must preserve pending owner reply block",
  );

  // 4) Real takeover confirmation retires oldLead so successor becomes the unique live lead.
  const confirm = await coord.confirmTakeover(successor.id);
  assert.equal(confirm.confirmed, true);
  assert.equal(oldLead.labels.role, "former-lead");
  assert.equal(oldLead.labels["handoff-successor"], successor.id);

  // 5) Pending owner reply resumes exactly once on the unique successor and clears the persisted block.
  const res = await loop.tick();
  assert.equal(res.length, 1);
  assert.equal(res[0].action, "restart-reply");
  assert.equal(res[0].teamId, "acme");
  assert.equal(res[0].laneId, "acme");
  assert.equal(res[0].leadId, successor.id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, successor.id);
  assert.match(sent[0].text, /Runtime restarted/);
  assert.ok(sent[0].text.endsWith(persistedBlock), "restart recovery must deliver the persisted pending block");
  assert.equal(
    readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })?.targets?.find((x) => x.id === successor.id)?.block,
    undefined,
  );

  // 6) Subsequent tick does not replay the owner reply.
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 1);
  assert.equal(existsSync(join(homeDir, "owner-replies", "beta.beta.json")), false);
  assert.deepEqual(JSON.parse(readFileSync(teamsFile, "utf8")).teams[0].lanes, []);
});

test("zero-lane project One Chat: real uncapped handoff createAgent branch overlaps safely until takeover confirmation, then recovers pending reply once on unique successor", async (t) => {
  const { homeDir, repoDir, teamsFile, profilesPath } = setup(t);
  const oldLead = mkLead("rn-acme-create-old", { team: "acme", cwd: repoDir });
  const roster = [oldLead];
  const createCalls = [];
  let createdSuccessor = null;

  // 1) Real owner send through handleRunnerApi writes durable reply state on the predecessor.
  const backend = {
    fetchAgent: async (id) => ({ agent: roster.find((a) => a.id === id) ?? null, project: null }),
    listAgents: async () => roster,
    sendAgentPrompt: async () => ({ ok: true, delivered: true }),
  };
  let status = 0;
  await handleRunnerApi(
    { method: "POST", url: `/__vibesquad/runner/agents/${oldLead.id}/input`, headers: {} },
    {},
    {
      readBody: async () => ({ text: "created successor pending instruction" }),
      sendJson: (_r, code) => { status = code; return code; },
      backend,
      caller: { kind: "owner" },
      rootDir: homeDir,
      homeDir,
    },
  );
  assert.equal(status, 200);
  assert.equal(
    readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })?.reply?.text,
    "created successor pending instruction",
  );

  // 2) Successor is absent before triggerSelfHandoff -> exercises the actual createAgent branch.
  assert.equal(roster.length, 1);
  assert.equal(roster.some((a) => a.labels?.["vs.handoff-from"] === oldLead.id), false);

  const makeCoord = () => createLeadHandoffCoordinator({
    rootDir: homeDir,
    baseHome: homeDir,
    profilesPath,
    listAgents: async () => roster,
    getAgent: async (id) => roster.find((a) => a.id === id) ?? null,
    sendMessage: async () => ({ ok: false, delivered: false }),
    appendLog() {},
    deleteHeartbeat() {},
    setLabels: async (id, labels) => {
      const a = roster.find((x) => x.id === id);
      if (a) Object.assign(a.labels, labels);
    },
    createAgent: async (p) => {
      createCalls.push(p);
      createdSuccessor = {
        id: "rn-acme-create-new",
        title: p.title,
        createdAt: "2099-01-01T00:01:00Z",
        status: "idle",
        cwd: p.cwd,
        provider: p.config?.provider || "claude",
        model: p.config?.model || "claude-opus-5-5",
        labels: { ...p.labels },
        prompt: p.prompt,
      };
      roster.push(createdSuccessor);
      return createdSuccessor;
    },
  });

  const coord = makeCoord();
  const handoff = await coord.triggerSelfHandoff(oldLead);
  assert.equal(createCalls.length, 1, "triggerSelfHandoff must take the actual createAgent branch when no successor exists");
  assert.ok(createdSuccessor, "createAgent must mint the successor");
  assert.equal(handoff.ok, true);
  assert.equal(handoff.successorId, createdSuccessor.id);
  assert.equal(handoff.retiredImmediately, false);
  assert.equal(handoff.pendingConfirmation, true);
  assert.equal(roster.length, 2);
  assert.equal(oldLead.labels.role, "lead", "old lead remains live during uncapped handoff overlap");
  assert.equal(oldLead.labels["handoff-capped"], undefined);
  assert.equal(createdSuccessor.labels.role, "lead");
  assert.equal(createdSuccessor.labels.team, "acme");
  assert.equal(createdSuccessor.labels.lane, "acme");
  assert.equal(createdSuccessor.labels.ord, "2");
  assert.equal(createdSuccessor.labels["vs.handoff-from"], oldLead.id);
  assert.equal(createCalls[0].initialPrompt, createCalls[0].prompt);
  assert.match(createCalls[0].prompt, /# Context chips \(acme,/);
  assert.ok(createCalls[0].prompt.includes(TAKEOVER_CONFIRM_INSTRUCTION));
  assert.doesNotMatch(createCalls[0].prompt, /created successor pending instruction/);
  assert.equal(
    readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })?.targets?.find((x) => x.id === createdSuccessor.id),
    undefined,
    "fresh createAgent branch delivers chips via initialPrompt without writing a target.block",
  );

  // 3) While overlapping leads are both live, continuity emits zero ambiguous wakes.
  const sent = [];
  const loop = createOneChatContinuity({
    rootDir: homeDir,
    baseHome: homeDir,
    listAgents: async () => roster,
    freshAgent: async (id) => roster.find((a) => a.id === id) ?? null,
    openNeedsYou: async () => false,
    send: async (id, text, opts) => {
      sent.push({ id, text, opts });
      return { delivered: true };
    },
    log: async () => {},
  });
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);

  // A restart/retry handoff evaluation while still overlapping adopts the created successor without minting another
  // agent and persists a pending target.block when adoption delivery fails; overlap must still fail closed.
  const retryHandoff = await makeCoord().triggerSelfHandoff(oldLead);
  assert.equal(createCalls.length, 1, "retry must adopt the created successor instead of calling createAgent twice");
  assert.equal(retryHandoff.successorId, createdSuccessor.id);
  const persistedBlock = readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })
    ?.targets?.find((x) => x.id === createdSuccessor.id)?.block;
  assert.ok(persistedBlock, "failed adoption on created successor must persist pending restart block");

  assert.deepEqual(await loop.tick(), []);
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);
  assert.equal(
    readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })
      ?.targets?.find((x) => x.id === createdSuccessor.id)?.block,
    persistedBlock,
    "ambiguous overlap must preserve pending owner reply block",
  );

  // 4) Real takeover confirmation retires oldLead so the created successor becomes the unique live lead.
  const confirm = await coord.confirmTakeover(createdSuccessor.id);
  assert.equal(confirm.confirmed, true);
  assert.equal(oldLead.labels.role, "former-lead");
  assert.equal(oldLead.labels["handoff-successor"], createdSuccessor.id);

  // 5) Pending owner reply resumes exactly once on the created successor and clears the persisted block.
  const res = await loop.tick();
  assert.equal(res.length, 1);
  assert.equal(res[0].action, "restart-reply");
  assert.equal(res[0].teamId, "acme");
  assert.equal(res[0].laneId, "acme");
  assert.equal(res[0].leadId, createdSuccessor.id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, createdSuccessor.id);
  assert.match(sent[0].text, /Runtime restarted/);
  assert.ok(sent[0].text.endsWith(persistedBlock), "restart recovery must deliver the persisted pending block");
  assert.equal(
    readReplyReceipt({ teamId: "acme", laneId: "acme", baseHome: homeDir })
      ?.targets?.find((x) => x.id === createdSuccessor.id)?.block,
    undefined,
  );

  // 6) Subsequent tick does not replay the owner reply.
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 1);
  assert.equal(existsSync(join(homeDir, "owner-replies", "beta.beta.json")), false);
  assert.deepEqual(JSON.parse(readFileSync(teamsFile, "utf8")).teams[0].lanes, []);
});

test("classic-only zero-lane registry makes zero fetchAgent calls on owner send", async (t) => {
  const { homeDir, repoDir } = setup(t, {
    teams: [{ id: "classicproj", name: "ClassicProj", controller: "classic", paths: [], lanes: [] }],
  });
  const classicLead = mkLead("rn-classic-only", { team: "classicproj", cwd: repoDir });
  assert.equal(hasPilotLanes({ rootDir: homeDir }), false);

  let fetches = 0;
  const sent = [];
  const backend = {
    live: { known: new Map([[classicLead.id, classicLead]]) },
    fetchAgent: async () => {
      fetches += 1;
      return { agent: classicLead, project: null };
    },
    listAgents: async () => [classicLead],
    sendAgentPrompt: async (id, text, opts) => {
      sent.push({ id, text, opts });
      return { ok: true, delivered: true };
    },
  };
  let status = 0;
  await handleRunnerApi(
    { method: "POST", url: `/__vibesquad/runner/agents/${classicLead.id}/input`, headers: {} },
    {},
    {
      readBody: async () => ({ text: "plain classic" }),
      sendJson: (_r, code) => { status = code; return code; },
      backend,
      caller: { kind: "owner" },
      rootDir: homeDir,
      homeDir,
    },
  );
  assert.equal(status, 200);
  assert.equal(fetches, 0);
  assert.equal(sent[0].text, "plain classic");
  assert.equal(sent[0].opts?.pilotDelivery, undefined);
});
