// One Chat W2-2 rebuild R1: the one registry resolver (docs/lanes/studio-scheduler/W2_2_REBUILD.md §2, invariant I4).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  REGISTRY_AMBIGUOUS, describeFaults, isRegistry, loadRegistry, registryFault, registryFaults, registryIdCollisions,
  resolveLane, resolveTeam,
} from "../server/registry-resolve.mjs";

const clean = { teams: [
  { id: "site", name: "Website", lanes: [{ id: "art" }, { id: "web" }] },
  { id: "game", lanes: [{ id: "art" }] },
], folders: [{ name: "Backlog", asleep: true }] };

test("I4 loadRegistry: frozen view, faults computed once, idempotent on a Registry, never mutates input", () => {
  const before = JSON.stringify(clean);
  const reg = loadRegistry(clean);
  assert.ok(isRegistry(reg));
  assert.ok(Object.isFrozen(reg));
  assert.equal(reg.teams, clean.teams);
  assert.equal(reg.folders, clean.folders);
  assert.deepEqual([reg.faults, reg.faulted], [[], false]);
  assert.equal(loadRegistry(reg), reg);
  assert.equal(loadRegistry(clean.teams).teams, clean.teams, "a bare teams array works too");
  assert.equal(loadRegistry(clean.teams).folders, undefined);
  for (const junk of [undefined, null, {}, { teams: "x" }, 7]) assert.deepEqual(loadRegistry(junk).teams, []);
  assert.equal(JSON.stringify(clean), before);
  assert.equal(isRegistry(clean), false);
});

test("I4 resolveTeam/resolveLane: case-insensitive ids only; found | missing | ambiguous", () => {
  const reg = loadRegistry(clean);
  assert.deepEqual(resolveTeam(reg, "SITE"), { kind: "found", team: clean.teams[0] });
  assert.deepEqual(resolveTeam(reg, " site "), { kind: "found", team: clean.teams[0] });
  assert.deepEqual(resolveTeam(reg, "Website"), { kind: "missing" }, "display names are CLI sugar, not resolver input");
  for (const id of ["", "  ", undefined, null, "nope"]) assert.deepEqual(resolveTeam(reg, id), { kind: "missing" });
  assert.deepEqual(resolveLane(reg, "Site", "ART"), { kind: "found", team: clean.teams[0], lane: clean.teams[0].lanes[0] });
  assert.deepEqual(resolveLane(reg, "game", "art").team, clean.teams[1], "the same lane id in two Squads is fine");
  assert.deepEqual(resolveLane(reg, "site", "ui"), { kind: "missing" });
  assert.deepEqual(resolveLane(reg, "nope", "art"), { kind: "missing" });
  // A raw cfg works without a loadRegistry call.
  assert.equal(resolveTeam(clean, "game").team, clean.teams[1]);
});

test("I4 faults: team and lane collisions, structured + labelled; ambiguity reported per id", () => {
  const teams = [
    { id: "site", lanes: [{ id: "art" }] }, { id: "SITE" },
    { id: "web", lanes: [{ id: "art" }, { id: "ART" }, { id: "ui" }] },
    { id: "ok", lanes: [{ id: "x" }] }, { nope: true }, null,
  ];
  const faults = registryFaults(teams);
  assert.deepEqual(faults, [{ scope: "team", ids: ["site", "SITE"] }, { scope: "lane", teamId: "web", ids: ["art", "ART"] }]);
  assert.deepEqual(describeFaults(faults), ["team site/SITE", "team web lane art/ART"]);
  assert.deepEqual(registryIdCollisions(teams), ["team site/SITE", "team web lane art/ART"]);
  const reg = loadRegistry({ teams });
  assert.equal(reg.faulted, true);
  assert.deepEqual(resolveTeam(reg, "Site"), { kind: "ambiguous", ids: ["site", "SITE"] });
  assert.deepEqual(resolveLane(reg, "site", "art"), { kind: "ambiguous", ids: ["site", "SITE"] }, "Squad ambiguity first");
  assert.deepEqual(resolveLane(reg, "web", "Art"), { kind: "ambiguous", ids: ["art", "ART"] });
  assert.equal(resolveLane(reg, "web", "ui").kind, "found", "per-id answer; the boundary check is registryFault");
  assert.equal(resolveTeam(reg, "ok").kind, "found");
});

test("I4 registryFault: null when clean, one 409 REGISTRY_AMBIGUOUS shape when faulted", () => {
  assert.equal(registryFault(clean), null);
  assert.equal(registryFault(loadRegistry(clean)), null);
  const f = registryFault({ teams: [{ id: "a" }, { id: "A" }] });
  assert.equal(f.status, 409);
  assert.equal(f.code, REGISTRY_AMBIGUOUS);
  assert.equal(REGISTRY_AMBIGUOUS, "REGISTRY_AMBIGUOUS");
  assert.deepEqual(f.collisions, ["team a/A"]);
  assert.match(f.error, /duplicate ids \(case-insensitive\): team a\/A/);
  assert.deepEqual(f.faults, [{ scope: "team", ids: ["a", "A"] }]);
});

test("I4 grep: teams-file and identity have no raw Squad/lane find outside registry-resolve.mjs", () => {
  const src = f => readFileSync(resolve(import.meta.dirname, "..", "server", f), "utf8");
  const raw = /\b(?:teams|lanes)\.(?:find|findIndex)\(|\.filter\(\(?t\)? => lc\(t\?\.id\)|same\(t\.id|canonicalRow|isAmbiguousRow|canonicalProject|ambiguousProject|warnAmbiguous/;
  for (const file of ["teams-file.mjs"]) {
    const hits = src(file).split("\n").filter(line => raw.test(line) && !/^\s*(\/\/|\*)/.test(line));
    assert.deepEqual(hits, [], file);
  }
  const hub = src("identity.mjs").match(/export function hubLeadSeat[\s\S]*?\n}/)[0];
  assert.doesNotMatch(hub, /teams\.find/);
});
