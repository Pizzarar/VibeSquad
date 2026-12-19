// One Chat W2-2 review L2 (grok-4.7 Tier A): a whole-registry fault (case-colliding ids) freezes allocation fail-closed
// and loudly (docs/lanes/studio-scheduler/W2_2_REBUILD.md §2, I4). The spawn gate's idea and unmanaged-grant allows
// refuse REGISTRY_AMBIGUOUS like every write entry; the return digest carries exactly ONE registry-fault card.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkStudioSpawnGate } from "../server/studio-allocator.mjs";
import { buildReturnDigest } from "../server/return-digest.mjs";
import { createWork } from "../server/studio-scheduler.mjs";

const clean = [
  { id: "site", lanes: [{ id: "art" }], direction: { priority: "park" } },
  { id: "other", lanes: [{ id: "art" }] },
];
// The legacy hand-edit: `SITE` collides with `site`, so resolveTeam("site") is ambiguous and the direction park on
// `site` can't be read by projectPause.
const faulted = [...clean, { id: "SITE", lanes: [{ id: "art" }] }];

function setup(t, rows) {
  const homeDir = mkdtempSync(join(tmpdir(), "w2-2-fault-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = homeDir;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  const writeTeams = r => writeFileSync(join(homeDir, "teams.json"), JSON.stringify({ teams: r, folders: [] }, null, 2));
  writeTeams(rows);
  return { homeDir, writeTeams, opts: { homeDir, rootDir: homeDir, baseDir: homeDir, appendLog() {} } };
}

const gate = (opts, extra) => checkStudioSpawnGate({ ...opts, role: "worker", lane: "art", ...extra });

test("I4 spawn gate: a faulted registry refuses idea spawns and the unmanaged grant with REGISTRY_AMBIGUOUS", async t => {
  const { opts, writeTeams } = setup(t, [clean[1]]);
  // A state file exists so the unmanaged path would otherwise reach its grant.
  await createWork({ project: "other", lane: "art", kind: "deliver", state: "queued" }, opts);
  // Control (clean registry): the idea allow and the unmanaged grant both pass.
  assert.equal(gate(opts, { team: "other", kind: "idea" }).allowed, true, "clean: idea allowed");
  const unmanaged = gate(opts, { team: "other", lane: "web" });
  assert.equal(unmanaged.allowed, true, "clean: unmanaged lane granted");

  writeTeams([{ id: "other", lanes: [{ id: "art" }] }, { id: "OTHER", lanes: [] }]);
  for (const [label, extra] of [
    ["idea", { team: "other", kind: "idea" }],
    ["unmanaged grant", { team: "other", lane: "web" }],
    ["managed", { team: "other" }],
    ["clean Squad on a faulted registry", { team: "elsewhere", kind: "idea" }],
  ]) {
    const r = gate(opts, extra);
    assert.deepEqual([r.allowed, r.code], [false, "REGISTRY_AMBIGUOUS"], label);
    assert.deepEqual(r.collisions, ["team other/OTHER"], label);
  }
  // Read-only roles stay allowed: they can't write.
  assert.equal(gate(opts, { team: "other", role: "lead" }).allowed, true, "read-only lead still allowed");
});

test("I4 spawn gate: a direction park hidden by a case collision is not an idea/unmanaged allow", t => {
  const { opts, writeTeams } = setup(t, clean);
  assert.equal(gate(opts, { team: "site", kind: "idea" }).code, "PROJECT_PAUSED", "clean: the park refuses");
  writeTeams(faulted);
  assert.equal(gate(opts, { team: "site", kind: "idea" }).code, "REGISTRY_AMBIGUOUS");
  assert.equal(gate(opts, { team: "site", lane: "web" }).code, "REGISTRY_AMBIGUOUS");
});

const backend = { listAgents: async () => [] };

test("I4 return digest: a faulted registry adds exactly one fault card and keeps the project cards", async t => {
  const { homeDir, opts } = setup(t, faulted);
  const digest = await buildReturnDigest({ ...opts, homeDir, backend });
  assert.equal(digest.registryFault?.kind, "registry-fault");
  assert.equal(digest.registryFault.code, "REGISTRY_AMBIGUOUS");
  assert.deepEqual(digest.registryFault.collisions, ["team site/SITE"]);
  assert.match(digest.registryFault.title, /stopped for every project/);
  assert.match(digest.registryFault.text, /site\/SITE/);
  assert.deepEqual(digest.projects.map(p => p.projectId), ["site", "other", "SITE"], "project cards still render");
  assert.equal(digest.projects.filter(p => p.kind === "registry-fault").length, 0, "no per-project fault cards");
  // A single-project digest carries the same one card.
  const one = await buildReturnDigest({ ...opts, homeDir, backend, project: "other" });
  assert.deepEqual([one.registryFault?.code, one.projects.map(p => p.projectId)], ["REGISTRY_AMBIGUOUS", ["other"]]);
});

test("I4 return digest: a clean registry has no fault card and is otherwise unchanged", async t => {
  const { homeDir, opts } = setup(t, clean);
  const digest = await buildReturnDigest({ ...opts, homeDir, backend });
  assert.equal(digest.registryFault, null);
  assert.deepEqual(digest.projects.map(p => p.projectId), ["site", "other"]);
  assert.deepEqual([digest.projects[0].status.paused, digest.projects[0].status.pauseReasons], [true, ["direction-park"]]);
});
