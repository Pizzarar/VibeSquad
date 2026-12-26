import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { composeSpawnPromptParts, dedupeNotesAgainst, EVERYONE_LAYER, injectedPrefix } from "../server/hooks/agent-duties.ts";
import { DEFAULT_PACK_PROFILES, deriveRole } from "../server/profiles.mjs";
import { STAKES_VALUES } from "../server/stakes-ladder.mjs";

import { decideWorkerPrefix, workerPrefixUnit, WORKER_PREFIX_LABEL, WORKER_PREFIX_UNIT_LABEL } from "../server/exp-worker-prefix.mjs";

process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;

const render = (profile, crunch, studio, arm) => {
  const prefix = injectedPrefix(deriveRole(profile.name, profile.role), "", crunch, false, crunch === "lane", studio, arm);
  const notes = dedupeNotesAgainst(String(profile.notes ?? "").trim(), prefix);
  return composeSpawnPromptParts(prefix, notes, "Unit brief", "Git snapshot").join("\n\n");
};

test("full prompt matrix matches origin/master 1e62ef14 + R0 line + process clauses + idea-3050 Tier A Pre-check rule + lead/Buddy recipe index + vs:conference lead rule", (t) => {
  const hash = createHash("sha256");
  let count = 0;
  for (const profile of DEFAULT_PACK_PROFILES) {
    for (const stakes of STAKES_VALUES) {
      for (const crunch of [false, true, "lane"]) {
        for (const studio of [false, true]) {
          const full = render(profile, crunch, studio, "full");
          assert.equal(render(profile, crunch, studio), full);
          hash.update(JSON.stringify([profile.name, stakes, crunch, studio, full]));
          count++;
        }
      }
    }
  }
  t.diagnostic(`${count} full prompt variants`);
  assert.equal(hash.digest("hex"), "c6c6568c0fc17809a7a36b42e816a01492ebce8d13d04195878ee531e8a2a400"); // rules-next + Batch 19 merge: combines rules-next L2/item-2 (be4fa7b6: LEAD_NOTE_BODY wording + VS/game rule gating) and Batch 19 conf-second-pass M3 (e4d165b2: CONFERENCE_FENCE_RULE room: <id>|latest). Before: be4fa7b6c8328fb5212ad8f4f04bc95e5dfd21cd31d2150e7ffc667887b85e44 (rules-next) / e4d165b2017fbb7e2d88cf96f6c1d3a95bfae18b54eee2ef9774465f81065cf2 (Batch 19)
});

const eligible = {
  mode: "core", role: "worker", profile: "Implement", stakes: "mechanical",
  team: "squad", lane: "lane", workId: "unit", now: Date.parse("2027-01-02T00:00:00Z"),
};

test("core changes only mechanical Implement prompts across the matrix", (t) => {
  const saves = [];
  for (const profile of DEFAULT_PACK_PROFILES) {
    const role = deriveRole(profile.name, profile.role);
    for (const stakes of STAKES_VALUES) {
      for (const crunch of [false, true, "lane"]) {
        for (const studio of [false, true]) {
          const unit = workerPrefixUnit({ ...eligible, profile: profile.name, role, stakes });
          const arm = decideWorkerPrefix("core", unit, []);
          const full = render(profile, crunch, studio, "full");
          const actual = render(profile, crunch, studio, arm);
          const implement = /^(Implement\b|Senior Reasoning - DSP$)/.test(profile.name);
          if (!implement || stakes !== "mechanical") {
            assert.equal(actual, full, profile.name);
            continue;
          }
          assert.ok(actual.length < full.length, profile.name);
          for (const name of ["R1", "R2/R7", "R4", "R6", "R8", "R10", "R11", "R12", "R13", "R17", "R19", "Attribution"]) {
            const rule = EVERYONE_LAYER.split("\n").find((line) => line.startsWith(`- ${name} `));
            assert.ok(rule && actual.split("\n").includes(rule), name);
          }
          const g1 = String(profile.notes).split("\n").find((line) => line.includes("Spawn Review by role name"));
          if (/^Implement\b/.test(profile.name)) assert.ok(g1 && actual.includes(g1), profile.name);
          if (g1) assert.ok(actual.includes(g1), profile.name);
          saves.push((full.length - actual.length) / 4);
        }
      }
    }
  }
  assert.ok(saves.length);
  t.diagnostic(`${saves.length} core variants save ${Math.min(...saves)}–${Math.max(...saves)} chars/4 proxy tokens`);
});

test("unit assignment survives rework and fails closed to full when disabled", () => {
  const unit = workerPrefixUnit(eligible);
  assert.ok(unit);
  const first = decideWorkerPrefix("core", unit, []);
  const roster = [{ labels: { [WORKER_PREFIX_LABEL]: first, [WORKER_PREFIX_UNIT_LABEL]: unit } }];
  const retry = workerPrefixUnit({ ...eligible, mode: "full", profile: "Implement - Sonnet" });
  assert.equal(retry, unit);
  assert.equal(decideWorkerPrefix("full", retry, roster), "core");
  assert.equal(decideWorkerPrefix("unknown", retry, roster), "");
  assert.equal(workerPrefixUnit({ ...eligible, mode: undefined }), "");
  assert.equal(workerPrefixUnit({ ...eligible, now: eligible.now - 1 }), "");
  assert.equal(workerPrefixUnit({ ...eligible, workId: "" }), "");
  const other = workerPrefixUnit({ ...eligible, lane: "other" });
  assert.equal(decideWorkerPrefix("full", other, roster), "full");
});
