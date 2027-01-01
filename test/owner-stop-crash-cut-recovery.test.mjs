import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner, OWNER_STOPPED_LABEL, CONTINUE_PROMPT } from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "vs-crash-stop-"));
const TOKEN = "crash-stop-test-token";
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await tick(10);
  }
};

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
          { id: "bug", name: "Bug" },
        ],
      },
    ],
  }),
);
process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
test.after(() => rmSync(teamsDir, { recursive: true, force: true }));

function controllableAdapter({ lazyResume = true, hangResumeHandshake = false } = {}) {
  const sends = [];
  const starts = [];
  const activeTurns = new Map();
  const turnStartedWaiters = new Map();
  let nextPid = 7000;

  const notifyTurnStarted = (id) => {
    const list = turnStartedWaiters.get(id);
    if (!list?.length) return;
    turnStartedWaiters.delete(id);
    for (const fn of list) fn();
  };

  const waitForTurnStart = (id) => {
    if (activeTurns.has(id)) return Promise.resolve();
    return new Promise((resolve) => {
      const list = turnStartedWaiters.get(id) ?? [];
      list.push(resolve);
      turnStartedWaiters.set(id, list);
    });
  };

  const adapter = {
    canPark: true,
    lazyResume,
    start({ id, emit, resume }) {
      const pid = nextPid++;
      starts.push({ id, resume: resume ?? null });
      emit("session", { sessionId: resume ?? `sess-${id}` });
      const ready = hangResumeHandshake && resume ? new Promise(() => {}) : Promise.resolve();
      return {
        pid,
        ready,
        send(text, opts) {
          sends.push({ id, text });
          if (hangResumeHandshake && resume) {
            // Simulate a wedged handshake: status stays `starting`, never moves to `running`.
            return;
          }
          opts?.ownerReceipt?.settle(true);
          emit("status", { status: "running" });
          if (text === "init") {
            emit("output", { text: "init-ok" });
            emit("turn_done", {});
            emit("status", { status: "idle" });
            return;
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            if (activeTurns.get(id)?.finish === finish) activeTurns.delete(id);
            emit("output", { text: `done:${text}` });
            emit("turn_done", {});
            emit("status", { status: "idle" });
          };
          const cancel = () => {
            if (done) return;
            done = true;
            if (activeTurns.get(id)?.cancel === cancel) activeTurns.delete(id);
            emit("turn_done", { cancelled: true });
            emit("status", { status: "idle" });
          };
          activeTurns.set(id, { text, finish, cancel });
          notifyTurnStarted(id);
        },
        cancel() {
          activeTurns.get(id)?.cancel();
        },
        kill() {
          // Simulate abrupt process death without cancelling/logging idle.
        },
      };
    },
  };

  return { adapter, sends, starts, activeTurns, waitForTurnStart };
}

async function bootEnv(
  t,
  {
    dir = tmp(),
    home = tmp(),
    turnCaps,
    lazyResume = true,
    hangResumeHandshake = false,
    cleanup = true,
  } = {},
) {
  const claudeCtl = controllableAdapter({ lazyResume: true, hangResumeHandshake });
  const acpCtl = controllableAdapter({ lazyResume: false, hangResumeHandshake });
  const runner = new Runner({
    dir,
    adapters: {
      claude: lazyResume ? claudeCtl.adapter : acpCtl.adapter,
      codex: acpCtl.adapter,
    },
    bgProbe: async () => [],
    parkGraceMs: 60_000,
    ...(turnCaps ? { turnCaps } : {}),
  });
  const server = createServer(runner, { token: TOKEN });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  writeDiscovery(home, { port, token: TOKEN });

  const rc = new RunnerClient({ home, env: {} });
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "", hooks: false });

  let closed = false;
  const close = ({ keepResumable = false } = {}) => {
    if (closed) return;
    closed = true;
    if (keepResumable) {
      // Simulate runner crash: clear live map without logging exit/idle so the log remains mid-turn.
      for (const [, entry] of runner.live) {
        entry.parked = true;
        clearTimeout(entry.parkTimer);
      }
      runner.live.clear();
    } else {
      runner.shutdown();
    }
    server.close();
    server.closeAllConnections?.();
  };

  t.after(() => {
    close();
    if (cleanup) {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  const ctl = lazyResume ? claudeCtl : acpCtl;
  return {
    runner,
    server,
    port,
    dir,
    home,
    rc,
    backend,
    close,
    claudeCtl,
    acpCtl,
    ...ctl,
  };
}

test("M4 (rn-e82ee6c60028): durable Stop before crash-cut recovery prevents starting a turn on owner-stopped lead (lazyResume and non-lazyResume)", async (t) => {
  for (const provider of ["claude", "codex"]) {
    const dir = tmp();
    const home = tmp();
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });

    const env1 = await bootEnv(t, { dir, home, cleanup: false });
    const lead = await env1.backend.createAgent({
      config: {
        provider,
        model: provider === "claude" ? "claude-haiku-5-5" : "gpt-5.3-codex",
        cwd: process.cwd(),
        title: `★ Art1 · ${provider}`,
        modeId: "default",
      },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });

    // Start a real turn, persist durable Stop before cancel finishes, then crash mid-turn.
    await env1.backend.sendAgentPrompt(lead.id, "long-turn-before-crash", { owner: true });
    const ctl1 = provider === "claude" ? env1.claudeCtl : env1.acpCtl;
    await ctl1.waitForTurnStart(lead.id);
    const stopStamp = new Date().toISOString();
    const stamped = await env1.backend.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: stopStamp },
      ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
    });
    assert.equal(stamped?.applied, true);
    env1.close({ keepResumable: true });

    // Boot 2: Buddy/Hub calls resume on the owner-stopped lead whose log ended in `running`.
    const env2 = await bootEnv(t, { dir, home, cleanup: false });
    const ctl2 = provider === "claude" ? env2.claudeCtl : env2.acpCtl;
    const resumed = await env2.rc.request("POST", `/agents/${encodeURIComponent(lead.id)}/resume`, {});
    assert.equal(resumed?.ok, true);
    await tick(40);

    assert.equal(
      ctl2.sends.some((s) => s.id === lead.id && s.text === CONTINUE_PROMPT),
      false,
      `${provider}: crash-cut recovery must not send CONTINUE_PROMPT to owner-stopped lead`,
    );
    assert.equal(ctl2.sends.filter((s) => s.id === lead.id).length, 0, `${provider}: no turn may start on owner-stopped lead`);
    assert.equal(
      (await env2.backend.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL],
      stopStamp,
      `${provider}: durable Stop must remain intact`,
    );
    assert.equal(
      env2.runner.status(lead.id).status,
      provider === "claude" ? "parked" : "idle",
      `${provider}: lead settles cleanly without starting a turn`,
    );

    // Intentional owner resume still works cleanly after blocked crash-cut recovery.
    await env2.backend.sendAgentPrompt(lead.id, "intentional-owner-resume", { owner: true });
    await ctl2.waitForTurnStart(lead.id);
    assert.equal(ctl2.activeTurns.get(lead.id)?.text, "intentional-owner-resume");
    assert.equal(
      (await env2.backend.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL] ?? "",
      "",
      `${provider}: intentional owner resume clears Stop`,
    );
    assert.equal(
      ctl2.sends.some((s) => s.id === lead.id && s.text.includes(CONTINUE_PROMPT)),
      false,
      `${provider}: stale CONTINUE_PROMPT must never be prepended to owner resume`,
    );
    ctl2.activeTurns.get(lead.id).finish();
  }
});

test("M4 (rn-e82ee6c60028): durable Stop during recovery drops queued continue on cancel and blocks queued dispatch even without cancel", async (t) => {
  // Subcase A: Stop + cancel while continueJob is queued behind turn cap.
  {
    const dir = tmp();
    const home = tmp();
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });

    const env1 = await bootEnv(t, { dir, home, cleanup: false });
    const holder = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
      env: {},
    });
    const lead = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    await env1.backend.sendAgentPrompt(lead.id, "mid-turn-before-crash", { owner: true });
    await env1.waitForTurnStart(lead.id);
    env1.close({ keepResumable: true });

    // Boot 2 with turnCaps=1: occupy slot, then resume lead so CONTINUE_PROMPT queues.
    const env2 = await bootEnv(t, { dir, home, turnCaps: { claude: 1 }, cleanup: false });
    await env2.backend.sendAgentPrompt(holder.id, "occupy-slot", { owner: false });
    await env2.waitForTurnStart(holder.id);

    assert.equal(env2.runner.resume(lead.id), true);
    assert.equal(env2.runner.queue.some((j) => j.id === lead.id), true, "continueJob must queue behind full turn cap");

    // Owner presses Stop while continueJob is queued.
    await env2.backend.cancelAgent(lead.id, { owner: true });
    assert.equal(env2.runner.queue.some((j) => j.id === lead.id), false, "owner Stop cancel must drop queued continueJob");
    assert.ok((await env2.backend.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL]);

    // Free slot -> continueJob must NEVER start!
    env2.activeTurns.get(holder.id).finish();
    await tick(40);
    assert.equal(env2.sends.some((s) => s.id === lead.id && s.text.includes(CONTINUE_PROMPT)), false);
  }

  // Subcase B: Durable Stop stamped via updateLabelsIf WITHOUT cancel() while continueJob is queued.
  {
    const dir = tmp();
    const home = tmp();
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });

    const env1 = await bootEnv(t, { dir, home, cleanup: false });
    const holder = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
      env: {},
    });
    const lead = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    await env1.backend.sendAgentPrompt(lead.id, "mid-turn-before-crash-b", { owner: true });
    await env1.waitForTurnStart(lead.id);
    env1.close({ keepResumable: true });

    const env2 = await bootEnv(t, { dir, home, turnCaps: { claude: 1 }, cleanup: false });
    await env2.backend.sendAgentPrompt(holder.id, "occupy-slot-b", { owner: false });
    await env2.waitForTurnStart(holder.id);

    assert.equal(env2.runner.resume(lead.id), true);
    assert.equal(env2.runner.queue.some((j) => j.id === lead.id), true);

    const stopStamp = new Date().toISOString();
    await env2.backend.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: stopStamp },
      ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
    });

    // Free slot -> _deliverJob must drop continueJob instead of starting a turn!
    env2.activeTurns.get(holder.id).finish();
    await tick(40);
    assert.equal(env2.sends.some((s) => s.id === lead.id && s.text.includes(CONTINUE_PROMPT)), false);
    assert.equal((await env2.backend.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL], stopStamp);
  }

  // Subcase C: Wedged continueJob handshake + Stop + unwedge(retry: true) must not retry continue.
  {
    const dir = tmp();
    const home = tmp();
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });

    const env1 = await bootEnv(t, { dir, home, cleanup: false });
    const lead = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    await env1.backend.sendAgentPrompt(lead.id, "mid-turn-wedge", { owner: true });
    await env1.waitForTurnStart(lead.id);
    env1.close({ keepResumable: true });

    const env2 = await bootEnv(t, { dir, home, hangResumeHandshake: true, cleanup: false });
    assert.equal(env2.runner.resume(lead.id), true);
    await until(() => env2.runner.live.get(lead.id)?.status === "starting");
    const sendsBeforeStop = env2.sends.length;

    await env2.backend.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: new Date().toISOString() },
      ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
    });

    await env2.runner.unwedge(lead.id, { retry: true, reason: "handshake hung" });
    await tick(40);
    assert.equal(env2.sends.length, sendsBeforeStop, "unwedge(retry) must not re-deliver continueJob after Stop");
  }
});

test("M4 (rn-e82ee6c60028): stale queued recovery never fires after later owner resume (both in-memory dispatch and reboot replay)", async (t) => {
  // Subcase A: In-memory queued continueJob -> Stop (without cancel) -> owner clears Stop & sends prompt -> slot frees.
  {
    const dir = tmp();
    const home = tmp();
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });

    const env1 = await bootEnv(t, { dir, home, cleanup: false });
    const holder = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
      env: {},
    });
    const lead = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    await env1.backend.sendAgentPrompt(lead.id, "mid-turn-stale-mem", { owner: true });
    await env1.waitForTurnStart(lead.id);
    env1.close({ keepResumable: true });

    const env2 = await bootEnv(t, { dir, home, turnCaps: { claude: 1 }, cleanup: false });
    await env2.backend.sendAgentPrompt(holder.id, "occupy-slot-mem", { owner: false });
    await env2.waitForTurnStart(holder.id);

    assert.equal(env2.runner.resume(lead.id), true);
    assert.equal(env2.runner.queue.some((j) => j.id === lead.id), true);

    // Stamp Stop without cancel, then clear Stop (simulating later resume) BEFORE slot frees.
    const stopStamp = new Date().toISOString();
    await env2.backend.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: stopStamp },
      ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
    });
    await env2.backend.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: "" },
      ifLabels: { [OWNER_STOPPED_LABEL]: [stopStamp] },
    });

    // Free slot -> stale pre-Stop continueJob MUST be dropped!
    env2.activeTurns.get(holder.id).finish();
    await tick(40);
    assert.equal(
      env2.sends.some((s) => s.id === lead.id && s.text.includes(CONTINUE_PROMPT)),
      false,
      "stale queued continueJob must never execute after Stop + resume",
    );
  }

  // Subcase B: Second crash while continueJob is queued + Stop persisted (then cleared) -> reboot recoverQueued() and direct owner send.
  {
    const dir = tmp();
    const home = tmp();
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });

    const env1 = await bootEnv(t, { dir, home, cleanup: false });
    const holder = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
      env: {},
    });
    const lead = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    await env1.backend.sendAgentPrompt(lead.id, "mid-turn-stale-boot", { owner: true });
    await env1.waitForTurnStart(lead.id);
    env1.close({ keepResumable: true });

    // Boot 2: queue continueJob under slot pressure, persist Stop (and clear Stop), then crash again!
    const env2 = await bootEnv(t, { dir, home, turnCaps: { claude: 1 }, cleanup: false });
    await env2.backend.sendAgentPrompt(holder.id, "occupy-slot-boot2", { owner: false });
    await env2.waitForTurnStart(holder.id);
    assert.equal(env2.runner.resume(lead.id), true);
    assert.equal(env2.runner.queue.some((j) => j.id === lead.id), true);

    const stopStamp = new Date().toISOString();
    await env2.backend.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: stopStamp },
      ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
    });
    await env2.backend.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: "" },
      ifLabels: { [OWNER_STOPPED_LABEL]: [stopStamp] },
    });
    env2.close({ keepResumable: true });

    // Boot 3: recoverQueued must discard the pre-Stop continueJob even though vs.owner-stopped was cleared!
    const env3 = await bootEnv(t, { dir, home, turnCaps: { claude: 1 }, cleanup: false });
    const recovered = env3.runner.recoverQueued();
    assert.equal(recovered.includes(lead.id), false, "recoverQueued must not re-enqueue stale pre-Stop continueJob");
    await tick(40);
    assert.equal(env3.sends.some((s) => s.id === lead.id && s.text.includes(CONTINUE_PROMPT)), false);

    // Owner sends an intentional prompt -> runs cleanly without CONTINUE_PROMPT.
    await env3.backend.sendAgentPrompt(lead.id, "fresh-owner-prompt-boot3", { owner: true });
    await env3.waitForTurnStart(lead.id);
    assert.equal(env3.activeTurns.get(lead.id)?.text, "fresh-owner-prompt-boot3");
    env3.activeTurns.get(lead.id).finish();
  }

  // Subcase B2: Second crash while continueJob is queued + Stop persisted -> direct owner send WITHOUT recoverQueued() still discards stale CONTINUE_PROMPT.
  {
    const dir = tmp();
    const home = tmp();
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });

    const env1 = await bootEnv(t, { dir, home, cleanup: false });
    const holder = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Bug1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "bug", role: "lead", ord: "1" },
      env: {},
    });
    const lead = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    await env1.backend.sendAgentPrompt(lead.id, "mid-turn-direct-send", { owner: true });
    await env1.waitForTurnStart(lead.id);
    env1.close({ keepResumable: true });

    const env2 = await bootEnv(t, { dir, home, turnCaps: { claude: 1 }, cleanup: false });
    await env2.backend.sendAgentPrompt(holder.id, "occupy-slot-b2", { owner: false });
    await env2.waitForTurnStart(holder.id);
    assert.equal(env2.runner.resume(lead.id), true);
    assert.equal(env2.runner.queue.some((j) => j.id === lead.id), true);

    const stopStamp = new Date().toISOString();
    await env2.backend.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: stopStamp },
      ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
    });
    env2.close({ keepResumable: true });

    // Boot 3: intentionally do NOT call recoverQueued(); owner sends a direct resume prompt.
    const env3 = await bootEnv(t, { dir, home, cleanup: false });
    await env3.backend.sendAgentPrompt(lead.id, "direct-owner-resume-no-recover", { owner: true });
    await env3.waitForTurnStart(lead.id);
    assert.equal(env3.activeTurns.get(lead.id)?.text, "direct-owner-resume-no-recover");
    assert.equal(env3.sends.some((s) => s.id === lead.id && s.text.includes(CONTINUE_PROMPT)), false);
    assert.equal((await env3.backend.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL] ?? "", "");
    env3.activeTurns.get(lead.id).finish();
  }

  // Subcase C: Pre-Stop cut turn whose Stop was cleared WITHOUT starting a new turn must not resume via _cutTurn.
  {
    const dir = tmp();
    const home = tmp();
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });

    const env1 = await bootEnv(t, { dir, home, cleanup: false });
    const lead = await env1.backend.createAgent({
      config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
      initialPrompt: "init",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
      env: {},
    });
    await env1.backend.sendAgentPrompt(lead.id, "pre-stop-cut-turn", { owner: true });
    await env1.waitForTurnStart(lead.id);
    const stopStamp = new Date().toISOString();
    await env1.backend.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: stopStamp },
      ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
    });
    env1.close({ keepResumable: true });

    const env2 = await bootEnv(t, { dir, home, cleanup: false });
    await env2.backend.updateLabelsIf(lead.id, {
      labels: { [OWNER_STOPPED_LABEL]: "" },
      ifLabels: { [OWNER_STOPPED_LABEL]: [stopStamp] },
    });
    assert.equal(env2.runner.resume(lead.id), true);
    await tick(40);
    assert.equal(
      env2.sends.some((s) => s.id === lead.id && s.text.includes(CONTINUE_PROMPT)),
      false,
      "clearing Stop without a new turn must not resurrect a pre-Stop cut turn",
    );
  }
});

test("M4 (rn-e82ee6c60028): legitimate non-stopped crash-cut recovery still continues (both fresh lead and post-resume turn after an earlier Stop)", async (t) => {
  const dir = tmp();
  const home = tmp();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  // Boot 1: normal lead crashes mid-turn (never stopped).
  const env1 = await bootEnv(t, { dir, home, cleanup: false });
  const lead = await env1.backend.createAgent({
    config: { provider: "claude", model: "claude-haiku-5-5", cwd: process.cwd(), title: "★ Art1 · lead", modeId: "default" },
    initialPrompt: "init",
    labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1" },
    env: {},
  });
  await env1.backend.sendAgentPrompt(lead.id, "normal-mid-turn", { owner: true });
  await env1.waitForTurnStart(lead.id);
  env1.close({ keepResumable: true });

  // Boot 2: resume continues the legitimate cut turn.
  const env2 = await bootEnv(t, { dir, home, cleanup: false });
  assert.equal(env2.runner.resume(lead.id), true);
  await env2.waitForTurnStart(lead.id);
  assert.equal(env2.activeTurns.get(lead.id)?.text, CONTINUE_PROMPT, "non-stopped cut turn must continue normally");
  env2.activeTurns.get(lead.id).finish();

  // Now owner Stops lead, then intentionally resumes lead with a NEW turn, and runner crashes mid-turn!
  await env2.backend.cancelAgent(lead.id, { owner: true });
  assert.ok((await env2.backend.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL]);

  await env2.backend.sendAgentPrompt(lead.id, "post-resume-new-turn", { owner: true });
  await env2.waitForTurnStart(lead.id);
  assert.equal((await env2.backend.fetchAgent(lead.id)).agent.labels?.[OWNER_STOPPED_LABEL] ?? "", "");
  env2.close({ keepResumable: true });

  // Boot 3: the NEW post-resume turn was NOT stopped -> crash-cut recovery MUST continue it!
  const env3 = await bootEnv(t, { dir, home, cleanup: false });
  assert.equal(env3.runner.resume(lead.id), true);
  await env3.waitForTurnStart(lead.id);
  assert.equal(
    env3.activeTurns.get(lead.id)?.text,
    CONTINUE_PROMPT,
    "post-resume non-stopped cut turn must continue normally",
  );
  env3.activeTurns.get(lead.id).finish();
});
