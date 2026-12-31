import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BRAINSTORM_PACK, CONFERENCE_FENCE_RULE, CONFERENCE_FENCE_RULE_HISTORY, LEAD_FALLBACK_PACK, isConferenceFenceRuleLine, WORKER_PACK, rolePack } from "../server/hooks/agent-duties.ts";
import {
  buildBrainstormInitialPrompt,
  performBrainstormRestart,
  readBrainstormSummary,
  resetBrainstormRestartState,
} from "../server/brainstorm.mjs";
import { applyWhosHere, refreshWhosHere, whosHereBody } from "../server/whos-here.mjs";

// Mock-Paseo-daemon tests: the runner has a single owner and is never lazily started, so pin every lane to Paseo.
process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;

test("(a) packs carry the new rules", () => {
  for (const needle of [
    "Read `docs/brainstorm/<lane>.md` before anything else",
    "short diff",
    "## Done when",
    "Never complete a Team yourself",
    "vs:looks-done",
    "✓ Mark complete · Not yet",
    "vs:send-to <lane-id>",
    "I just thought of X",
    "overlap",
    "compacts you in place",
    "hard limit VS restarts you",
  ]) {
    assert.ok(BRAINSTORM_PACK.includes(needle), `BRAINSTORM_PACK missing: ${needle}`);
  }
  assert.ok(LEAD_FALLBACK_PACK.includes("## In flight"));
  assert.ok(LEAD_FALLBACK_PACK.includes("PASS"));
  for (const pack of [BRAINSTORM_PACK, LEAD_FALLBACK_PACK]) {
    assert.match(pack, /For a hard-gate owner decision with a named proposal, you can offer one-tap Apply.*```vs:promise.*proposal: prop-83bab5ab.*optional `lane:`/);
  }
  const overlord = rolePack("lead", "", false, true);
  assert.match(overlord, /For a hard-gate owner decision with a recommended action,.*```vs:decision/);
  assert.match(overlord, /For a hard-gate owner question that needs a written reply,.*```vs:decision.*`kind: answer`/);
  // idea-3080 / idea-3081: Brainstorm, Lead, and Overlord (hub Lead) all get the vs:conference docs:/context recipe; workers do not.
  for (const [label, pack] of [
    ["BRAINSTORM_PACK", BRAINSTORM_PACK],
    ["LEAD_FALLBACK_PACK", LEAD_FALLBACK_PACK],
    ["Overlord (hub lead)", rolePack("lead", "", false, true)],
  ]) {
    assert.ok(pack.includes(CONFERENCE_FENCE_RULE), `${label} missing CONFERENCE_FENCE_RULE`);
    assert.match(pack, /```vs:conference[\s\S]*separate lines/i, `${label} missing separate lines guidance`);
    assert.match(pack, /```vs:conference[\s\S]*docs:\s*docs\/plan\.md[\s\S]*Squad-relative Markdown or text/i, `${label} missing Squad-relative Markdown or text guidance`);
    assert.match(pack, /```vs:conference[\s\S]*docs:\s*docs\/plan\.md[\s\S]*room context/i, `${label} missing vs:conference docs/context guidance`);
    assert.match(pack, /no unrelated chat attachments/i, `${label} missing unrelated chat attachment guard`);
  }
  assert.doesNotMatch(WORKER_PACK, /vs:conference/, "workers should not receive vs:conference fence guidance");
  const prompt = buildBrainstormInitialPrompt({ laneId: "pinned", laneUpper: "PINNED", summaryContent: "x", latestPlan: "docs/PLAN_X.md" });
  assert.ok(prompt.includes("vs:looks-done") && prompt.includes("Who's here") && prompt.includes("Done when"));
  assert.ok(readBrainstormSummary("no-such-lane-xyz").content.includes("no brief yet"));
});

test("(b) a brainstorm over the hard limit is retired and spawns a successor right away", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-pins-pack-"));
  const prev = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = join(dir, ".vibesquad");
  resetBrainstormRestartState();
  try {
    mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
    const calls = { create: 0, update: [], archive: [] };
    const daemon = {
      async createAgent() { calls.create++; return { id: "bs-next" }; },
      async cancelAgent() {},
      async updateAgent(id, patch) { calls.update.push({ id, patch }); },
      async archiveAgent(id) { calls.archive.push(id); },
    };
    const r = await performBrainstormRestart(
      {
        agentId: "bs-1", teamId: "site", laneId: "pinned", reason: "auto-150k", usedTokens: 160000,
        pendingPrompt: "keep this message",
        oldAgent: { id: "bs-1", title: "BRAINSTORM · PINNED", cwd: dir, labels: { team: "site", lane: "pinned", role: "brainstorm" } },
        agentClient: daemon,
        backstopDelayMs: 60000,
      },
      dir,
    );
    assert.equal(r.retired, true);
    assert.equal(r.newAgentId, "bs-next");
    assert.equal(r.pendingPrompt, "keep this message");
    assert.equal(calls.create, 1);
    assert.equal(calls.update[0].patch.labels.role, "former-brainstorm");
    assert.deepEqual(calls.archive, ["bs-1"]);
  } finally {
    resetBrainstormRestartState();
    if (prev === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(c) Who's here refresh for the pinned lane", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-whos-here-"));
  // Hermetic registry: a real "pinned" lane in ~/.vibesquad would redirect the brief to its project dir.
  const prevTeams = process.env.VIBESQUAD_TEAMS_FILE;
  writeFileSync(join(dir, "teams.json"), '{"teams":[]}');
  process.env.VIBESQUAD_TEAMS_FILE = join(dir, "teams.json");
  try {
    mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
    const brief = join(dir, "docs", "brainstorm", "pinned.md");
    writeFileSync(brief, "# Brainstorm Summary · PINNED TEAMS (`pinned`)\n\n> brief\n\n## Decided\n- a\n\n## Open\n- none\n", "utf8");
    const L = (id, title, role, extra = {}) => ({ id, title, status: "idle", labels: { lane: "pinned", role }, ...extra });
    const agents = [
      L("a1", "BRAINSTORM · PINNED", "brainstorm"),
      L("a2", "(old) BRAINSTORM · PINNED", "former-brainstorm"),
      L("a3", "★ LEAD · PINNED ord1", "lead"),
      L("a4", "w1", "worker", { status: "running" }),
      L("a5", "w2", "worker", { status: "queued" }),
      L("a7", "finished", "worker"), // idle = finished/parked: not in flight, not counted
      L("a6", "gone", "worker", { archivedAt: "2026-11-01" }),
      { id: "b1", title: "other", labels: { lane: "other", role: "worker" } },
    ];
    const res = refreshWhosHere({ laneId: "pinned", agents, rootDir: dir });
    assert.equal(res.changed, true);
    const out = readFileSync(brief, "utf8");
    console.log(out.split("## Decided")[0]);
    assert.match(out, /## Who's here\n- Brainstorm: BRAINSTORM · PINNED\n- Lead: ★ LEAD · PINNED ord1\n- Workers: 2\n\n## Decided/);
    assert.ok(!/a1|a3|\(old\)/.test(res.body), "no IDs or (old) rows");
    assert.equal(refreshWhosHere({ laneId: "pinned", agents, rootDir: dir }).changed, false, "idempotent");
    // replaces in place when roles change
    const next = applyWhosHere(out, whosHereBody(agents.slice(2), "pinned"));
    assert.match(next, /Brainstorm: none running/);
    assert.equal(next.match(/## Who's here/g).length, 1);
  } finally {
    if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = prevTeams;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(d) Lead and Overlord packs include vs:conference recipe with and without nonempty docs/LEAD_RULES.md", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-lead-rules-conf-"));
  try {
    // 1. Without docs/LEAD_RULES.md (default fallback pack)
    for (const [label, pack] of [
      ["Lead (default)", rolePack("lead", dir, false, false)],
      ["Overlord (default)", rolePack("lead", dir, false, true)],
    ]) {
      assert.ok(pack.includes(CONFERENCE_FENCE_RULE), `${label} missing CONFERENCE_FENCE_RULE`);
      assert.equal(pack.match(/```vs:conference/g)?.length, 1, `${label} should include vs:conference once`);
    }

    // 2. With nonempty docs/LEAD_RULES.md omitting vs:conference: VS lead rules stay first, project rules add after.
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "LEAD_RULES.md"), "Role: lead.\n- Custom project rule.\n", "utf8");
    for (const [label, pack] of [
      ["Lead (custom LEAD_RULES.md)", rolePack("lead", dir, false, false)],
      ["Overlord (custom LEAD_RULES.md)", rolePack("lead", dir, false, true)],
    ]) {
      assert.ok(pack.includes("Custom project rule."), `${label} missing custom LEAD_RULES.md content`);
      assert.ok(pack.includes(CONFERENCE_FENCE_RULE), `${label} missing CONFERENCE_FENCE_RULE`);
      assert.ok(pack.includes("Full-suite slot:"), `${label} must keep VS lead fallback rules`);
      assert.ok(pack.indexOf("Full-suite slot:") < pack.indexOf("Custom project rule."), `${label} puts VS rules before project rules`);
      assert.ok(pack.includes("project's win"), `${label} states project rules win on conflict`);
      assert.equal(pack.match(/```vs:conference/g)?.length, 1, `${label} should include vs:conference once`);
    }

    // 3. With nonempty docs/LEAD_RULES.md that already includes vs:conference (no duplication)
    writeFileSync(
      join(dir, "docs", "LEAD_RULES.md"),
      `Role: lead.\n- Custom project rule.\n${CONFERENCE_FENCE_RULE}\n`,
      "utf8",
    );
    for (const [label, pack] of [
      ["Lead (custom LEAD_RULES.md with recipe)", rolePack("lead", dir, false, false)],
      ["Overlord (custom LEAD_RULES.md with recipe)", rolePack("lead", dir, false, true)],
    ]) {
      assert.equal(pack.match(/```vs:conference/g)?.length, 1, `${label} should not duplicate vs:conference`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idea-3095 / idea-3113 L2: the conference rule keeps its exact seat-label hint, and an older project copy never duplicates it", () => {
  assert.match(CONFERENCE_FENCE_RULE, /seats: Fable 5\.2 -> gemini-4-carbon -> gpt-6\.3-astra \(exact seat labels or models, last seat finalizes\)/);
  const dir = mkdtempSync(join(tmpdir(), "vs-pins-pack-old-"));
  try {
    mkdirSync(join(dir, "docs"), { recursive: true });
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(
      join(dir, "docs", "LEAD_RULES.md"),
      `Role: lead.\n- Custom project rule.\n${[...CONFERENCE_FENCE_RULE_HISTORY].join("\n")}\n`,
      "utf8",
    );
    const pack = rolePack("lead", dir, false, false);
    assert.ok(pack.includes("Custom project rule."));
    assert.equal(pack.match(/```vs:conference/g)?.length, 1, "older copy dropped, shared rule kept");
    assert.ok(pack.includes("exact seat labels or models"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idea-3113 H2: a project's own customised Conference Room line in LEAD_RULES is preserved, only verbatim shipped copies dedupe", () => {
  const custom = "- Conference Room: ```vs:conference with seats: Architect -> Security (Security finalizes), docs: docs/threat-model.md.";
  assert.equal(isConferenceFenceRuleLine(custom), false);
  for (const old of CONFERENCE_FENCE_RULE_HISTORY) assert.equal(isConferenceFenceRuleLine(old), true);
  const dir = mkdtempSync(join(tmpdir(), "vs-pins-pack-custom-"));
  try {
    mkdirSync(join(dir, "docs"), { recursive: true });
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, "docs", "LEAD_RULES.md"), `Role: lead.\n${custom}\n`, "utf8");
    const pack = rolePack("lead", dir, false, false);
    assert.ok(pack.includes("Architect -> Security (Security finalizes)"), "custom project line kept");
    assert.equal(pack.match(/```vs:conference/g)?.length, 2, "shared rule + the project's own line");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
