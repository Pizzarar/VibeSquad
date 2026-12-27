// idea-2880 review fixes (rn-d35dd173d16b): SPAWN SUCCESSOR only after the compact-first fallback (L1), and the lead
// fallback pack renders the context sentence from the Squad's configured leadFlagTokens (L3).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import test from "node:test";
import { successorDue } from "../src/teams.ts";
import { LEAD_FALLBACK_PACK, leadFallbackPack, leadThresholdsForCwd, rolePack } from "../server/hooks/agent-duties.ts";
import { LEAD_AUTO_HANDOFF_DEFAULT, LEAD_FLAG_DEFAULT, leadContextNote } from "../server/lead-thresholds.mjs";

const lead = (used, labels = {}, team = undefined) => ({
  kind: "lead",
  team,
  agent: { id: "rn-l", labels: { role: "lead", ...labels }, lastUsage: { contextWindowUsedTokens: used } },
});

test("L1: no successor at the compact flag; due after the nudge, handoff-ready, or the 250k auto line", () => {
  assert.equal(successorDue(lead(LEAD_FLAG_DEFAULT + 5)), false, "at the flag VS compacts first");
  assert.equal(successorDue(lead(LEAD_AUTO_HANDOFF_DEFAULT - 1)), false);
  assert.equal(successorDue(lead(LEAD_AUTO_HANDOFF_DEFAULT)), true, "250k auto-handoff line");
  assert.equal(successorDue(lead(LEAD_FLAG_DEFAULT + 5, { "handoff-nudged": "1" })), false, "r5 M3: retired handoff-nudged stamp never shows Spawn successor");
  assert.equal(successorDue(lead(LEAD_FLAG_DEFAULT + 5, { "handoff-flagged": "1" })), true);
  assert.equal(successorDue(lead(10_000, { "handoff-ready": "1" })), true);
  assert.equal(successorDue(lead(200_000, {}, { id: "sq", leadAutoHandoffTokens: 180_000 })), true, "team auto line");
  const archived = lead(LEAD_AUTO_HANDOFF_DEFAULT);
  archived.agent.archivedAt = "2026-12-19T00:00:00Z";
  assert.equal(successorDue(archived), false);
  assert.equal(successorDue({ ...lead(LEAD_AUTO_HANDOFF_DEFAULT), kind: "worker" }), false);
});

function withTeams(file, fn) {
  const root = join(os.homedir(), ".cache", "vs-test-tmp", "2880");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "lead-pack-"));
  const prev = { h: process.env.VIBESQUAD_HOME, t: process.env.VIBESQUAD_TEAMS_FILE };
  const teamsFile = join(dir, "teams.json");
  writeFileSync(teamsFile, JSON.stringify(file), "utf8");
  process.env.VIBESQUAD_HOME = dir;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  try {
    return fn(dir);
  } finally {
    for (const [k, v] of [["VIBESQUAD_HOME", prev.h], ["VIBESQUAD_TEAMS_FILE", prev.t]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("L3: lead pack renders the Squad's leadFlagTokens from the cwd; unknown cwd keeps the top level / defaults", () => {
  assert.ok(LEAD_FALLBACK_PACK.includes(leadContextNote()), "static copy keeps the default sentence");
  withTeams(
    {
      leadFlagTokens: 140_000,
      teams: [
        { id: "alpha", name: "Alpha", paths: ["AlphaRepo2880"], leadFlagTokens: 120_000, lanes: [{ id: "alpha", paths: ["AlphaRepo2880"] }] },
        { id: "beta", name: "Beta", paths: ["BetaRepo2880"], lanes: [{ id: "beta", paths: ["BetaRepo2880"] }] },
      ],
    },
    (dir) => {
      const alpha = join(dir, "AlphaRepo2880");
      assert.equal(leadThresholdsForCwd(alpha).flagTokens, 120_000);
      const pack = rolePack("lead", alpha);
      assert.match(pack, /~120k \(leadFlagTokens\)/, "team flag rendered");
      assert.equal(pack, leadFallbackPack({ flagTokens: 120_000, autoHandoffTokens: undefined, hardCapTokens: undefined }));
      assert.match(rolePack("lead", join(dir, "BetaRepo2880")), /~140k \(leadFlagTokens\)/, "top-level flag when the team sets none");
      assert.match(rolePack("lead", ""), /~140k \(leadFlagTokens\)/, "no cwd: top level");
    },
  );
  withTeams({ teams: [] }, (dir) => {
    assert.equal(rolePack("lead", join(dir, "Nowhere")), LEAD_FALLBACK_PACK, "nothing configured: default pack");
  });
});
