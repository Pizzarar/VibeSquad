// idea-2961: during a restart drain or active vs restart, refuse new agent worker spawns with a retry time,
// never hold owner spawns or lead spawns, and self-release on abort, completion, deadline expiry, or dead script pid.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as rr from "../server/restart-request.mjs";
import { callTool, createContext } from "../server/mcp/tools.mjs";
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

test("idea-2961: restartDrainSpawnBlocker blocks during active drain and self-releases on abort, done, queued, deadline, or dead lock", () => {
  assert.equal(typeof rr.restartDrainSpawnBlocker, "function", "restartDrainSpawnBlocker must be exported");
  const home = tmp();
  assert.equal(rr.restartDrainSpawnBlocker(home, T0), null, "idle home is not blocked");

  // Queued window request does not block before window opens.
  rr.createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-ove", window: true, now: T0 });
  assert.equal(rr.restartDrainSpawnBlocker(home, T0), null, "queued request does not block worker spawns");

  // Immediate request (requested/draining) blocks until deadline.
  const req = rr.createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-ove", urgent: true, deadlineMin: 10, now: T0 });
  const b1 = rr.restartDrainSpawnBlocker(home, T0 + MIN);
  assert.ok(b1 && b1.kind === "request" && b1.id === req.id, "active drain blocks worker spawns");
  const msg = rr.formatRestartDrainSpawnRefusal(b1, T0 + MIN);
  assert.match(msg, /try again/i, "refusal says when to try again");
  assert.match(msg, /9 min|10 min|restart-done/i);

  // If the server dies mid-drain and deadline passes, hold self-releases.
  assert.equal(rr.restartDrainSpawnBlocker(home, T0 + 11 * MIN), null, "past deadline self-releases even if server died");

  // Aborted request releases immediately.
  rr.abortRestartRequest(home, { by: "owner", reason: "cancelled", now: T0 + 2 * MIN });
  assert.equal(rr.restartDrainSpawnBlocker(home, T0 + 2 * MIN), null, "aborted request releases immediately");

  // Active restart-runtime.lock with live pid blocks; dead pid self-releases.
  const lockPath = path.join(home, "restart-runtime.lock");
  writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: T0 }));
  writeFileSync(
    path.join(home, rr.PROGRESS_FILE),
    JSON.stringify({ pid: 999999, phase: "waiting", waitDeadline: new Date(T0 + 5 * MIN).toISOString(), startedAt: new Date(T0).toISOString() }),
  );
  const b2 = rr.restartDrainSpawnBlocker(home, T0 + MIN, { alive: (pid) => pid === 999999 });
  assert.ok(b2 && b2.kind === "script" && b2.pid === 999999, "live restart-runtime.lock blocks worker spawns");
  assert.match(rr.formatRestartDrainSpawnRefusal(b2, T0 + MIN), /4 min|restart-done/i);
  assert.equal(rr.restartDrainSpawnBlocker(home, T0 + MIN, { alive: () => false }), null, "dead restart-runtime.lock pid self-releases");
});

test("idea-2961: spawn_worker refuses agent worker spawns during drain, but never refuses owner spawns", async () => {
  const home = tmp();
  rr.createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-ove", urgent: true, deadlineMin: 15, now: T0 });

  // Agent worker spawn is refused with RESTART_DRAIN and retry time.
  const agent = fakeCtx(home, { agentId: "rn-lead-1", role: "lead", now: () => T0 + MIN });
  await assert.rejects(
    () => callTool(agent.ctx, "spawn_worker", { title: "W1 · work", prompt: "do work", provider: "claude" }),
    (err) => err?.code === "RESTART_DRAIN" && /try again/i.test(err.message),
  );
  assert.equal(agent.created.length, 0, "refused worker spawn never calls createAgent");

  // Owner spawn (no agentId) is NEVER held.
  const owner = fakeCtx(home, { agentId: "", role: "", now: () => T0 + MIN });
  await callTool(owner.ctx, "spawn_worker", { title: "Owner W1", prompt: "do owner work", provider: "claude" });
  assert.equal(owner.created.length, 1, "owner spawn succeeds even during drain");
});
