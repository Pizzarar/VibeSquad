// idea-2961 (H1 repair): worker spawns during an active restart drain are accepted (no spawn refusal gate),
// and a worker spawned mid-wait does not lengthen the restartRuntime wait beyond turns running when wait began.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as rr from "../server/restart-request.mjs";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { parseArgs, restartRuntime } from "../scripts/restart-runtime.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-2961-")); dirs.push(d); return d; };

const T0 = Date.parse("2026-12-26T02:00:00.000Z");
const MIN = 60_000;
const TEAMS = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "solid" }] }];

function fakeCtx(home, { agentId = "rn-lead-1", role = "lead", now = () => T0 } = {}) {
  const created = [];
  const env = { ...process.env, VIBESQUAD_HOME: home };
  const backend = {
    createAgent: async (spec) => {
      created.push(spec);
      return { id: `rn-w-${created.length}`, status: "running", labels: spec.labels ?? {} };
    },
    sendAgentPrompt: async () => {},
    fetchAgents: async () => ({ entries: [] }),
    listAgents: async () => [],
  };
  const ids = agentId
    ? verifiedIdentity({ agentId, role, team: "vibesquad", lane: "solid" }, { backend, teams: TEAMS })
    : { identity: {} };
  const ctx = createContext({
    env,
    ...ids,
    cwd: home,
    teams: TEAMS,
    loadProfiles: async () => [],
    readCaps: async () => ({}),
    withBackend: async (_opts, fn) => fn(backend),
    findLiveLeads: async () => [],
    writeLog: async () => {},
  });
  ctx.now = now;
  return { created, ctx };
}

test("idea-2961 H1: worker spawn during an active restart drain is accepted (MCP spawn_worker and runner-api POST /spawn)", async () => {
  assert.equal(rr.restartDrainSpawnBlocker, undefined, "restartDrainSpawnBlocker must be removed");
  assert.equal(rr.formatRestartDrainSpawnRefusal, undefined, "formatRestartDrainSpawnRefusal must be removed");

  const home = tmp();
  rr.createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-ove", urgent: true, deadlineMin: 15, now: T0 });
  writeFileSync(path.join(home, "restart-runtime.lock"), JSON.stringify({ pid: process.pid, at: T0 }));

  // 1) MCP spawn_worker from an agent succeeds during active drain + active lock.
  const agent = fakeCtx(home, { agentId: "rn-lead-1", role: "lead", now: () => T0 + MIN });
  const res = await callTool(agent.ctx, "spawn_worker", { title: "W1 · work", prompt: "do work", provider: "claude" });
  assert.equal(agent.created.length, 1, "agent worker spawn during drain is accepted");
  assert.ok(res);

  // 2) runner-api POST /spawn from an agent succeeds during active drain + active lock.
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  try {
    let status = 0;
    let body = null;
    const spawned = [];
    const req = { method: "POST", url: "/__vibesquad/runner/spawn" };
    const handled = await handleRunnerApi(req, {}, {
      readBody: async () => ({ config: { provider: "claude" }, prompt: "do work", labels: { role: "worker", team: "vibesquad", lane: "solid" } }),
      sendJson: (_res, code, data) => { status = code; body = data; return true; },
      backend: {
        createAgent: async (spec) => { spawned.push(spec); return { id: "rn-w-api", status: "running" }; },
      },
      caller: { kind: "agent", id: "rn-lead-1", role: "lead" },
    });
    assert.equal(handled, true);
    assert.equal(status, 201, `expected 201 from POST /spawn during drain, got ${status}: ${JSON.stringify(body)}`);
    assert.equal(spawned.length, 1);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
  }
});

test("idea-2961 H1: a worker spawned mid-wait is accepted and does not lengthen the restart wait", async () => {
  const dir = tmp();
  const outDir = path.join(dir, "vs");
  const home = path.join(outDir, "runner");
  const configDir = path.join(dir, "config");
  mkdirSync(home, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const token = "tok-drain-test";
  let liveAgents = [
    { id: "rn-initial", provider: "claude", state: "running", procCount: 1 },
  ];
  let agents = [
    { id: "rn-initial", status: "running", title: "Initial", provider: "claude", cwd: dir, meta: { labels: { role: "worker" } } },
  ];
  let stopped = false;
  let serverUp = true;
  let runnerPid = 1001;

  const runnerSrv = http.createServer((req, res) => {
    const json = (c, b) => { res.writeHead(c, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
    if (req.headers.authorization !== `Bearer ${token}`) return json(401, { error: "unauthorized" });
    const url = req.url.split("?")[0];
    if (url === "/health") {
      const running = liveAgents.filter((a) => a.state === "running").length;
      return json(200, { ok: true, running, held: 0, heldAgents: [], liveAgents, pid: runnerPid, hash: stopped ? "new-hash" : "old-hash" });
    }
    if (url === "/agents") return json(200, { agents });
    if (url === "/drain") return json(200, { ok: true });
    if (url === "/shutdown" && req.method === "POST") { stopped = true; alive.delete(runnerPid); return json(202, { ok: true }); }
    json(404, {});
  });
  await new Promise((r) => runnerSrv.listen(0, "127.0.0.1", r));
  const runnerPort = runnerSrv.address().port;

  const serverSrv = http.createServer((req, res) => {
    const json = (c, b) => { res.writeHead(c, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
    if (!serverUp) return json(503, {});
    if (req.url === "/api/health") return json(200, { ok: true });
    if (req.url === "/api/server-info") return json(200, { pid: 1002, port: serverPort, runtimeDir: dir });
    json(404, {});
  });
  await new Promise((r) => serverSrv.listen(0, "127.0.0.1", r));
  const serverPort = serverSrv.address().port;

  writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: runnerPort, pid: 1001, startedAt: Date.now() }));
  writeFileSync(path.join(home, "token"), token);
  writeFileSync(path.join(configDir, "server.pid"), "1002");

  const alive = new Set([1001, 1002]);
  let nowMs = T0;
  let waitPolls = 0;

  try {
    const res = await restartRuntime(
      { ...parseArgs([]), waitTimeoutSec: 60, outDir, port: serverPort, runnerHome: home, configDir },
      {
        now: () => nowMs,
        sleep: async (ms) => {
          if (ms === 2000 && !stopped) {
            waitPolls += 1;
            if (waitPolls === 1) {
              // Initial turn finishes, while a newly spawned worker starts mid-wait and stays running.
              liveAgents = [
                { id: "rn-initial", provider: "claude", state: "idle-unparked", procCount: 1 },
                { id: "rn-mid-spawn", provider: "claude", state: "running", procCount: 1 },
              ];
              agents = [
                { id: "rn-initial", status: "idle", title: "Initial", provider: "claude", cwd: dir, meta: { labels: { role: "worker" } } },
                { id: "rn-mid-spawn", status: "running", title: "Mid", provider: "claude", cwd: dir, meta: { labels: { role: "worker" } } },
              ];
            }
          }
          nowMs += ms;
        },
        pidAlive: (pid) => alive.has(pid),
        procEnv: (pid) => (pid === 1002 ? { VIBESQUAD_HOME: outDir } : null),
        procInfo: (pid) => (pid === runnerPid || pid === 1001 ? { pid, cmd: "node runner/server.mjs" } : { pid, cmd: "node server/serve.mjs" }),
        listenerPid: () => (serverUp ? 1002 : null),
        termGracefully: (pid) => { alive.delete(pid); if (pid === 1002) serverUp = false; },
        killHard: (pid) => { alive.delete(pid); if (pid === 1002) serverUp = false; },
        spawnDetached: () => {
          runnerPid = 1003;
          alive.add(1002);
          alive.add(runnerPid);
          serverUp = true;
          writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: runnerPort, pid: runnerPid, startedAt: nowMs }));
          return 1002;
        },
        runVs: () => ({ ok: true }),
      },
      { ...process.env, VIBESQUAD_HOME: outDir, VIBESQUAD_RUNTIME_DIR: dir, VIBESQUAD_CONFIG_DIR: configDir },
      () => {},
    );
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(waitPolls, 1, "wait must end once rn-initial finishes, not wait out 60s for rn-mid-spawn");
  } finally {
    runnerSrv.close();
    serverSrv.close();
  }
});
