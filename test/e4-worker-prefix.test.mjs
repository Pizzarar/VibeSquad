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
  assert.equal(hash.digest("hex"), "e4d165b2017fbb7e2d88cf96f6c1d3a95bfae18b54eee2ef9774465f81065cf2"); // conf-second-pass M3 (CONFERENCE_FENCE_RULE documents room: <id>|latest and never opening a new room unless asked). Before: 9a0a273f (conf-second-pass (CONFERENCE_FENCE_RULE documents optional room: <room id>). Before: 043e7492 (idea-3849 (leadContextNote() wording in server/lead-thresholds.mjs: healthy self-handoff refused, wedged (--reason)). Before: 093e6910 (w23-wakes-lows (1d793da83: SHARED_NOTE_PREFIX documents ASLEEP in `vs who lead`). Before: ae341977 (idea-3497 (3cf27d601: feature=<plain title> in leadFallbackPack spawn rule) + no-verdict-label (30d67942a: UX Reviewer verdict line asks for typed PASS|FAIL H/M/L <full tip sha>). Before: e476bca8 (no-verdict-label) / 3f6a0a68 (idea-3789: 5727484bc (vs task list|add|set). Before: ae88e6fd (idea-3761: 921b6d204 (drop review round-cap asks, add never-ask-owner review rule, trim two leadFallbackPack clauses for e2-lead-boot) + 476d8d8e4 (restore '; touch nothing else there.' in ## In flight rule). Before: c8cbaabc (idea-3396: lead-pack Full-suite slot line names the 2h background timeout. Before: e8205c3d (idea-3138 fu2 fix: lane-lead Routing note gets the vs.ui-phase=1 sentence; Overlord HUB line dropped. Before: d24d3604 (idea-3109: pack order only; per-profile prompts byte-identical to 94202ef7)))))))))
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
