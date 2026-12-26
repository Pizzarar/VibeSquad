import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "rolldown";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const S = (globalThis.__lsf = {
  agents: new Map(),
  updates: [],
  messages: [],
  logs: [],
});

const FAKES = {
  "./demoFlag": `export const DEMO = false;`,
  "./paseo": `
    export const getPaseoState = () => ({ agents: globalThis.__lsf.agents });
    export const updateAgent = async (id, patch) => { globalThis.__lsf.updates.push([id, patch]); };
    export const sendMessage = async (id, text) => { globalThis.__lsf.messages.push([id, text]); };
    export const spawnTeamAgent = async () => ({ id: "spawned" });
  `,
  "./profiles": `export const getProfilesState = () => ({ profiles: [] });`,
  "./coordinatorChoices": `export const coordinatorSwitchChoices = () => [];`,
  "./handoffDraft": `export const successorSpawnRequest = (x) => x;`,
  "./TeamActions": `export const buildName = () => ({ title: "Lead ord2", labels: { role: "lead" } });`,
  "./TeamFeed": `export const postLog = async (teamId, entry) => { globalThis.__lsf.logs.push([teamId, entry]); };`,
};

const dir = mkdtempSync(join(tmpdir(), "lead-successor-filter-"));
const entry = join(ROOT, "test", "lead-successor-filter-entry.js");
const bundle = await rolldown({
  input: entry,
  platform: "node",
  shimMissingExports: true,
  plugins: [{
    name: "fakes",
    resolveId(source) {
      if (source === entry) return entry;
      if (source in FAKES) return `\0fake:${source}`;
      if (source.endsWith(".css")) return "\0css";
    },
    load(id) {
      if (id === "\0css") return "";
      if (id.startsWith("\0fake:")) return FAKES[id.slice(6)];
      if (id === entry) return `export * from "../src/leadSuccessor.ts"; export { resolve, kindOf } from "../src/teams.ts";`;
    },
  }],
});
await bundle.write({ file: join(dir, "ls.mjs"), format: "esm", codeSplitting: false });
await bundle.close();
const M = await import(pathToFileURL(join(dir, "ls.mjs")));
rmSync(dir, { recursive: true, force: true });

const makeAgent = (id, { role = "worker", lane = "solid", status = "running", parent = "lead-1", archivedAt = null } = {}) => ({
  id,
  title: id,
  status,
  provider: "claude",
  cwd: "/workspace/vibesquad",
  archivedAt,
  labels: { team: "vibesquad", lane, role, ...(parent ? { "vs.parent": parent } : {}) },
});

test("idea-3254: finishLeadSuccessor reuses the plan predicate for late joiners (worker + lane + live + parent)", async () => {
  S.updates = [];
  S.messages = [];
  S.logs = [];
  const leadAgent = makeAgent("lead-1", { role: "lead", lane: "solid", parent: null });
  const initialWorker = makeAgent("w-initial", { role: "worker", lane: "solid", parent: "lead-1" });
  const lateWorkerSameLane = makeAgent("w-late-ok", { role: "worker", lane: "solid", parent: "lead-1" });
  const lateWorkerOtherLane = makeAgent("w-late-other-lane", { role: "worker", lane: "bug-chaser", parent: "lead-1" });
  const lateBuddy = makeAgent("b-late", { role: "brainstorm", lane: "solid", parent: "lead-1" });
  const lateLead = makeAgent("l-late", { role: "lead", lane: "solid", parent: "lead-1" });
  const lateClosed = makeAgent("w-late-closed", { role: "worker", lane: "solid", status: "closed", parent: "lead-1" });
  const lateArchived = makeAgent("w-late-archived", { role: "worker", lane: "solid", archivedAt: "2026-12-26T00:00:00Z", parent: "lead-1" });
  const lateOtherParent = makeAgent("w-late-other-parent", { role: "worker", lane: "solid", parent: "lead-99" });

  // Build initial plan with only lead + initialWorker (plus ineligible members in view.members).
  const initialMap = new Map([
    [leadAgent.id, leadAgent],
    [initialWorker.id, initialWorker],
    [lateWorkerOtherLane.id, lateWorkerOtherLane],
    [lateBuddy.id, lateBuddy],
    [lateClosed.id, lateClosed],
    [lateArchived.id, lateArchived],
  ]);
  const initialMembers = M.resolve(initialMap);
  const leadMember = initialMembers.find((m) => m.agent.id === "lead-1");
  const view = {
    team: { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "solid", name: "Solid" }] },
    lanes: [{ lane: { id: "solid", name: "Solid" } }],
    members: initialMembers,
  };
  const plan = M.leadSuccessorPlan(view, leadMember, "claude");
  assert.deepEqual(plan.workers.map((w) => w.agent.id), ["w-initial"]);

  // Now simulate late joiners arriving before finishLeadSuccessor re-reads live agents.
  S.agents = new Map([
    [leadAgent.id, leadAgent],
    [initialWorker.id, initialWorker],
    [lateWorkerSameLane.id, lateWorkerSameLane],
    [lateWorkerOtherLane.id, lateWorkerOtherLane],
    [lateBuddy.id, lateBuddy],
    [lateLead.id, lateLead],
    [lateClosed.id, lateClosed],
    [lateArchived.id, lateArchived],
    [lateOtherParent.id, lateOtherParent],
  ]);

  await M.finishLeadSuccessor({
    plan,
    lead: leadMember,
    title: "Lead ord2",
    packet: { exists: true, path: "~/.vibesquad/teams/vibesquad/packet-solid.md" },
    successorId: "lead-2",
  });

  const reparentedIds = S.updates
    .filter(([id]) => id !== "lead-1")
    .map(([id]) => id);
  assert.deepEqual(reparentedIds, ["w-initial", "w-late-ok"]);
  assert.equal(S.updates.find(([id]) => id === "w-late-ok")[1].labels["vs.parent"], "lead-2");
  assert.deepEqual(S.messages.map(([id]) => id), ["w-initial", "w-late-ok"]);
  assert.match(S.logs[0][1].text, /2 worker\(s\) re-parented/);
});

test("finishLeadSuccessor handles late workers when lead's team/lane is unregistered in TEAMS", async () => {
  S.updates = [];
  S.messages = [];
  S.logs = [];
  const leadAgent = {
    id: "lead-dyn",
    title: "lead-dyn",
    status: "idle",
    provider: "claude",
    cwd: "/w",
    labels: { team: "sq", lane: "lane-dyn", role: "lead", ord: "1" },
  };
  const leadMember = { kind: "lead", laneId: "lane-dyn", agent: leadAgent };
  const initialWorker = { kind: "worker", laneId: "lane-dyn", agent: { id: "w-dyn-init", status: "idle", labels: { "vs.parent": "lead-dyn" } } };
  const view = {
    team: { id: "sq", name: "sq", lanes: [{ id: "lane-dyn", name: "Dyn" }] },
    lanes: [{ lane: { id: "lane-dyn", name: "Dyn" } }],
    members: [leadMember, initialWorker],
  };
  const plan = M.leadSuccessorPlan(view, leadMember, "claude");
  assert.deepEqual(plan.workers.map((w) => w.agent.id), ["w-dyn-init"]);

  S.agents = new Map([
    [leadAgent.id, leadAgent],
    ["w-dyn-late-parent-only", { id: "w-dyn-late-parent-only", status: "running", labels: { "vs.parent": "lead-dyn" } }],
    ["w-dyn-late-same-lane", { id: "w-dyn-late-same-lane", status: "running", cwd: "/w", labels: { team: "sq", lane: "lane-dyn", "vs.parent": "lead-dyn" } }],
    ["w-dyn-late-other-lane", { id: "w-dyn-late-other-lane", status: "running", cwd: "/w", labels: { team: "sq", lane: "other-dyn", "vs.parent": "lead-dyn" } }],
    ["w-dyn-late-other-team", { id: "w-dyn-late-other-team", status: "running", labels: { team: "other-sq", "vs.parent": "lead-dyn" } }],
    ["w-dyn-late-orphan", { id: "w-dyn-late-orphan", status: "running", labels: { orphan: "1", "vs.parent": "lead-dyn" } }],
    ["b-dyn-late-buddy", { id: "b-dyn-late-buddy", status: "running", labels: { role: "brainstorm", "vs.parent": "lead-dyn" } }],
  ]);

  await M.finishLeadSuccessor({
    plan,
    lead: leadMember,
    title: "Lead ord2",
    packet: { exists: true, path: "p.md" },
    successorId: "lead-dyn-2",
  });

  const reparentedIds = S.updates.filter(([id]) => id !== "lead-dyn").map(([id]) => id);
  assert.deepEqual(reparentedIds, ["w-dyn-init", "w-dyn-late-parent-only", "w-dyn-late-same-lane"]);
  assert.match(S.logs[0][1].text, /3 worker\(s\) re-parented/);
});
