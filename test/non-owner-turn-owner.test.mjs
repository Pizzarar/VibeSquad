// idea-3048: non-owner senders (vs watch, restart-request, agent-to-agent vs send, burn-rate alerts)
// always stamp a non-owner turnOwner (including on antigravity-cli and across server restarts) so
// Timeline backstageRuns collapses them, while genuine owner turns keep turnOwner: "owner" (idea-2837).
import "./setup/hermetic.mjs";
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner } from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { RunnerBackend, toTimeline } from "../server/backend/runner-backend.mjs";
import { createContext } from "../server/mcp/tools.mjs";
import { parseArgs, runAgentVerb } from "../cli/vs.mjs";
import { checkBurnAlerts } from "../server/quota-alert.mjs";
import { startRunnerLifecycle, stopRunnerLifecycle } from "../server/backend/runner-lifecycle.mjs";
import { poolIds } from "../server/headroom-spill.mjs";

const tmpDirs = [];
const runners = [];
const track = (r) => { runners.push(r); return r; };
const tmp = (prefix = "vs-3048-") => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};

test.after(() => {
  for (const r of runners) r.closeRosterWatch?.();
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});

function fakeAdapter(tokens = new Map()) {
  return {
    start({ emit, env }) {
      if (env?.VS_AGENT_ID && env?.VS_AGENT_TOKEN) tokens.set(env.VS_AGENT_ID, env.VS_AGENT_TOKEN);
      return {
        send(text) {
          emit("status", { status: "running" });
          emit("output", { text: `reply:${text}` });
          emit("turn_done", {});
          emit("status", { status: "idle" });
        },
        cancel() {},
        kill() {},
      };
    },
  };
}

const until = async (fn, ms = 6000, what = "condition") => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

function setupHome() {
  const home = tmp("vs-3048-home-");
  const root = tmp("vs-3048-root-");
  const cwd = path.join(root, "VibeSquad");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(path.join(home, "local-token"), "b".repeat(64) + "\n");
  writeFileSync(
    path.join(home, "teams.json"),
    JSON.stringify({
      teams: [{
        id: "vibesquad",
        name: "VibeSquad",
        studioEnabled: true,
        paths: ["VibeSquad"],
        lanes: [{ id: "bug-chaser", paths: ["VibeSquad"] }],
      }],
    }),
  );
  return { home, root, cwd };
}

async function bootRunner({ dir, home, root, provider = "antigravity-cli" }) {
  const tokens = new Map();
  const adapters = { [provider]: fakeAdapter(tokens), claude: fakeAdapter(tokens) };
  const runner = track(new Runner({ dir, adapters }));
  const server = createServer(runner, { token: "admin-tok" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const runnerHome = tmp("vs-3048-rhome-");
  writeDiscovery(runnerHome, { port: server.address().port, token: "admin-tok" });
  const makeBackend = (clientOpts = {}) => new RunnerBackend({
    client: new RunnerClient({ home: runnerHome, ...clientOpts }),
    rootDir: root,
    lanes: () => new Set(["bug-chaser"]),
  });
  return {
    runner,
    server,
    runnerHome,
    tokens,
    makeBackend,
    async close() {
      await new Promise((r) => server.close(r));
      runner.closeRosterWatch?.();
      await runner.shutdown();
    },
  };
}

test("idea-3048: toTimeline stamps non-owner turnOwner for serverPing (with or without owner), resume, and owed inputs across lost; preserves idea-2837", () => {
  const ev = [];
  const add = (type, d = {}) => ev.push({ seq: ev.length, ts: 1700000000000 + ev.length, type, ...d });

  // 1. vs watch ping (serverPing: true, no owner)
  add("input", { text: "Watch w-1 complete", serverPing: true });
  add("output", { text: "watch ack" });
  add("turn_done");

  // 2. restart-request / burn-rate alert (vs send --server-ping -> owner: true, serverPing: true)
  add("input", { text: "Restart requested", owner: true, serverPing: true });
  add("output", { text: "drain ack" });
  add("turn_done");

  // 3. genuine owner message (owner: true, no serverPing) -> MUST stay "owner"
  add("input", { text: "owner question", owner: true });
  add("input", { text: "mid-turn watch ping", serverPing: true, steerOnly: true });
  add("output", { text: "owner answer" });
  add("turn_done");

  // 4. genuine owner steering into an open serverPing turn upgrades turn to "owner"
  add("input", { text: "burn rate alert", owner: true, serverPing: true });
  add("input", { text: "owner jump-in", owner: true });
  add("output", { text: "answer to owner jump-in" });
  add("turn_done");

  // 5. runner restart (status: lost) cutting an owner turn + queued ownTurn serverPing:
  //    continuation inherits "owner" (idea-2837), queued watch ping stays "server".
  add("input", { text: "busy owner", owner: true });
  add("input", { text: "queued watch ping", serverPing: true, ownTurn: true });
  const queuedSeq = ev.length - 1;
  add("status", { status: "lost", resume: true });
  add("input", { text: "Continue.", resume: true });
  add("output", { text: "continued owner answer" });
  add("turn_done");
  add("inputs-consumed", { upTo: queuedSeq });
  add("output", { text: "queued watch reply" });
  add("turn_done");

  // 6. standalone resume: true with no prior lostOwner falls back to "resume"
  add("input", { text: "Continue standalone.", resume: true });
  add("output", { text: "standalone reply" });
  add("turn_done");

  const rows = toTimeline(ev);
  const byText = (t) => rows.find((r) => r.item.text === t);

  assert.equal(byText("Watch w-1 complete").turnOwner, "server");
  assert.equal(byText("watch ack").turnOwner, "server");

  assert.equal(byText("Restart requested").turnOwner, "server");
  assert.equal(byText("drain ack").turnOwner, "server");

  // idea-2837: genuine owner turn stays "owner" even when a serverPing steers mid-turn
  assert.equal(byText("owner question").turnOwner, "owner");
  assert.equal(byText("mid-turn watch ping").turnOwner, "owner");
  assert.equal(byText("owner answer").turnOwner, "owner");

  // idea-2837: owner steering into a serverPing turn upgrades the reply to "owner"
  assert.equal(byText("owner jump-in").turnOwner, "owner");
  assert.equal(byText("answer to owner jump-in").turnOwner, "owner");

  // runner restart cutting an owner turn: continuation stays "owner", owed serverPing after lost stays "server"
  assert.equal(byText("Continue.").turnOwner, "owner");
  assert.equal(byText("continued owner answer").turnOwner, "owner");
  assert.equal(byText("queued watch reply").turnOwner, "server");

  // standalone resume with no prior cut turn falls back to "resume"
  assert.equal(byText("Continue standalone.").turnOwner, "resume");
  assert.equal(byText("standalone reply").turnOwner, "resume");
});

test("idea-3048: runner restart cutting a non-owner (serverPing / agent) turn keeps continuation non-owner; paged window preserves lostOwner", async () => {
  const ev = [];
  const add = (type, d = {}) => ev.push({ seq: ev.length, ts: 1700000000000 + ev.length, type, ...d });

  // Interrupted serverPing turn -> continuation stays "server" (collapsed into backstage)
  add("input", { text: "Watch w-2 complete", serverPing: true });
  add("status", { status: "lost", resume: true });
  add("input", { text: "Continue.", resume: true });
  add("output", { text: "continued watch reply" });
  add("turn_done");

  // Interrupted agent-to-agent turn -> continuation stays senderId (collapsed into backstage)
  add("input", { text: "Worker handoff", senderId: "rn-worker42" });
  add("status", { status: "lost", resume: true });
  add("input", { text: "Continue.", resume: true });
  add("output", { text: "continued worker reply" });
  add("turn_done");

  const rows = toTimeline(ev);
  const byText = (t) => rows.find((r) => r.item.text === t);
  assert.equal(byText("continued watch reply").turnOwner, "server");
  assert.equal(byText("continued worker reply").turnOwner, "rn-worker42");
  const continues = rows.filter((r) => r.item.type === "user_message" && r.item.text === "Continue.");
  assert.deepEqual(continues.map((r) => r.turnOwner), ["server", "rn-worker42"]);

  // Paged-window read where the first tail window starts inside an owner turn right before status: "lost":
  // status: "lost" must NOT be treated as a clean ownership-reset boundary.
  const pagedEv = [];
  const padd = (type, d = {}) => pagedEv.push({ seq: pagedEv.length, ts: 1700000000000 + pagedEv.length, type, ...d });
  padd("input", { text: "earlier", senderId: "rn-worker42" });
  padd("output", { text: "earlier ack" });
  padd("turn_done");
  padd("input", { text: "long owner turn", owner: true });
  for (let i = 0; i < 420; i++) padd("tool", { phase: "call", id: `c${i}`, name: "x" });
  padd("status", { status: "lost", resume: true });
  padd("input", { text: "Continue.", resume: true });
  padd("output", { text: "paged owner continuation" });
  padd("turn_done");

  const b = Object.create(RunnerBackend.prototype);
  b.rc = {
    request: async (_m, p) => {
      const q = new URLSearchParams(p.split("?")[1] ?? "");
      const tail = Number(q.get("tail") ?? 0);
      const after = tail > 0 ? Math.max(0, pagedEv.length - tail) : Number(q.get("after") ?? 0);
      return { events: pagedEv.slice(after), from: after, total: pagedEv.length };
    },
  };
  const page = await b.fetchAgentTimeline("a", { direction: "tail", limit: 20 });
  const cont = page.entries.find((e) => e.item.text === "Continue.");
  const reply = page.entries.find((e) => e.item.text === "paged owner continuation");
  assert.equal(cont?.turnOwner, "owner");
  assert.equal(reply?.turnOwner, "owner");
});

test("idea-3048: all 4 non-owner senders stamp non-owner turnOwner on antigravity-cli and survive server + runner restarts", async () => {
  const { home, root, cwd } = setupHome();
  const runnerDir = tmp("vs-3048-rdir-");
  const boot = await bootRunner({ dir: runnerDir, home, root, provider: "antigravity-cli" });
  const backend = boot.makeBackend();

  try {
    const targetId = boot.runner.create({
      provider: "antigravity-cli",
      cwd,
      meta: { title: "★ Hub1", team: "vibesquad", lane: "vibesquad", role: "lead" },
    });
    const senderId = boot.runner.create({
      provider: "antigravity-cli",
      cwd,
      meta: { title: "Bug1 · worker", team: "vibesquad", lane: "bug-chaser", role: "worker" },
    });
    const target = { id: targetId };
    const sender = { id: senderId };
    const senderToken = boot.tokens.get(sender.id);
    assert.ok(senderToken, "runner exported VS_AGENT_TOKEN into antigravity-cli sender env");
    assert.equal(boot.runner.status(target.id).provider, "antigravity-cli");
    assert.equal(boot.runner.status(sender.id).provider, "antigravity-cli");

    const ownerCtx = createContext({
      env: { VIBESQUAD_HOME: home },
      identity: { agentId: "", token: "", team: "", lane: "", role: "" },
      withBackend: async (_opts, fn) => fn(backend),
    });

    const senderBackend = boot.makeBackend({ caller: { id: sender.id, token: senderToken } });
    const senderCtx = createContext({
      env: { VIBESQUAD_HOME: home },
      identity: { agentId: sender.id, token: senderToken, team: "vibesquad", lane: "bug-chaser", role: "worker" },
      withBackend: async (_opts, fn) => fn(senderBackend),
    });

    // 1. vs watch ping (serverPing: true via backend.sendAgentPrompt, same as flushWake)
    await backend.sendAgentPrompt(target.id, "Watch w-3048 complete", { serverPing: true });

    // 2. restart-request (vs send <id> <text> --server-ping)
    await runAgentVerb("send", parseArgs([target.id, "Restart drain requested", "--server-ping"]), ownerCtx);

    // 3. burn-rate alert (checkBurnAlerts -> vs send <overlord> ... --server-ping)
    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const resetsAt = new Date(nowMs + 5 * 86400_000).toISOString();
    await checkBurnAlerts({
      home,
      now: () => nowMs,
      readLimits: () => [{
        provider: "antigravity-cli",
        window: "weekly",
        usedPct: 45,
        resetsAt,
        recentBurnPctPerHour: 9.5,
        checkedAt: new Date(nowMs).toISOString(),
      }],
      pushEnabled: () => false,
      runVs: async (args) => {
        if (args[0] === "who") return { ok: true, out: `${target.id} ★ Hub1` };
        if (args[0] === "send") {
          await runAgentVerb("send", parseArgs(args.slice(1)), ownerCtx);
          return { ok: true, out: "" };
        }
        return { ok: true, out: "" };
      },
    });

    // 4. agent-to-agent vs send (verified antigravity-cli sender)
    await runAgentVerb("send", parseArgs([target.id, "Agent handoff ping"]), senderCtx);

    // 5. genuine owner message (must stay turnOwner: "owner")
    await runAgentVerb("send", parseArgs([target.id, "Owner direct question"]), ownerCtx);

    // Security check: an agent caller cannot spoof senderId in body
    await senderBackend.sendAgentPrompt(target.id, "Spoof attempt", { senderId: "rn-spoofed", skipRedirect: true });

    const verifyTimeline = async (b, label) => {
      const { entries } = await b.fetchAgentTimeline(target.id);
      const findPair = (needle) => {
        const idx = entries.findIndex((e) => e.item.type === "user_message" && e.item.text.includes(needle));
        assert.ok(idx >= 0, `${label}: missing user_message containing "${needle}"`);
        const reply = entries.slice(idx + 1).find((e) => e.item.type === "assistant_message" && e.item.text.includes(needle));
        assert.ok(reply, `${label}: missing assistant_message for "${needle}"`);
        return { input: entries[idx], reply };
      };

      for (const [needle, expected] of [
        ["Watch w-3048 complete", "server"],
        ["Restart drain requested", "server"],
        ["burning fast:", "server"],
        ["Agent handoff ping", sender.id],
        ["Spoof attempt", sender.id],
        ["Owner direct question", "owner"],
      ]) {
        const { input, reply } = findPair(needle);
        assert.equal(input.turnOwner, expected, `${label}: input turnOwner for "${needle}"`);
        assert.equal(reply.turnOwner, expected, `${label}: reply turnOwner for "${needle}"`);
      }
    };

    // Before restart
    await verifyTimeline(backend, "before-restart");

    // Simulated server restart: fresh RunnerBackend + RunnerClient against the live runner
    const restartedBackend = boot.makeBackend();
    await verifyTimeline(restartedBackend, "after-server-restart");

    // Simulated runner restart: shut down runner, start a brand-new Runner over the same persisted dir
    await boot.close();
    const boot2 = await bootRunner({ dir: runnerDir, home, root, provider: "antigravity-cli" });
    try {
      await verifyTimeline(boot2.makeBackend(), "after-runner-restart");
    } finally {
      await boot2.close();
    }
  } finally {
    await boot.close().catch(() => {});
  }
});

test("idea-3048: retired-lead redirect of agent-to-agent vs send preserves non-owner turnOwner on the live successor", async () => {
  const { home, root, cwd } = setupHome();
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_ROOT = root;

  const runnerDir = tmp("vs-3048-redir-");
  const boot = await bootRunner({ dir: runnerDir, home, root, provider: "antigravity-cli" });
  const backend = boot.makeBackend();
  const lifecycle = await startRunnerLifecycle({
    runner: backend,
    startWatcher: false,
    deps: { usageProviders: poolIds().map((id) => ({ id, usedPct: 0 })) },
  });

  try {
    const oldLead = await backend.createAgent({
      config: { provider: "antigravity-cli", cwd, title: "Bug1" },
      labels: { team: "vibesquad", lane: "bug-chaser", role: "lead" },
    });
    await until(async () => (await backend.getAgent(oldLead.id)).labels.ord, 6000, "old lead labelled");
    const newLead = await backend.createAgent({
      config: { provider: "antigravity-cli", cwd, title: "Bug2" },
      labels: { team: "vibesquad", lane: "bug-chaser", role: "lead" },
    });
    await until(async () => /^former/.test((await backend.getAgent(oldLead.id)).labels.role ?? ""), 8000, "old lead retired");

    const res = await backend.sendAgentPrompt(oldLead.id, "redirected agent ping", { senderId: "rn-worker99" });
    assert.equal(res?.redirectedTo, newLead.id);

    const row = await until(async () => {
      const { entries } = await backend.fetchAgentTimeline(newLead.id);
      return entries.find((e) => e.item.type === "user_message" && e.item.text === "redirected agent ping");
    }, 6000, "redirected message on newLead");
    assert.equal(row.turnOwner, "rn-worker99");
    assert.equal(row.item.senderId, "rn-worker99");

    const reply = await until(async () => {
      const { entries } = await backend.fetchAgentTimeline(newLead.id);
      return entries.find((e) => e.item.type === "assistant_message" && e.item.text.includes("redirected agent ping"));
    }, 6000, "redirected reply on newLead");
    assert.equal(reply.turnOwner, "rn-worker99");
  } finally {
    await lifecycle?.stop?.();
    await stopRunnerLifecycle();
    await boot.close();
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = prevRoot;
  }
});
