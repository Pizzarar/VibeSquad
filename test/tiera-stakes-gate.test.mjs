// SPAWN_LEAKS_1213 #3: tierA-* (tierA-security | tierA-invariant) spawns require stakesReason (min 8 chars),
// and rework/fixer respawns default stakes to normal unless an explicit tierA stakesReason is supplied.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ALL_TOOLS,
  MIN_STAKES_REASON_LEN,
  VS_TOOLS,
  callTool,
  createContext,
  isReworkSpawn,
  normalizeSpawnStakes,
} from "../server/mcp/tools.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";
import { USER_PROFILES } from "./helpers/route-golden.mjs";

process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
const TEAMS = [{ id: "mx", name: "Matrix", paths: ["matrix"], lanes: [{ id: "feat", name: "Feat" }, { id: "hub", name: "Hub", hub: true }] }];

function withCtx(fn) {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), "tiera-gate-"));
    try {
      const creates = [];
      let n = 0;
      const backend = {
        createAgent: async (req) => {
          creates.push(req);
          return { id: `rn-${++n}`, title: req.config.title };
        },
        sendAgentPrompt: async () => {},
        fetchAgents: async () => ({ entries: [] }),
      };
      const ctx = createContext({
        env: { VIBESQUAD_HOME: home, VS_EXP6_END: "2999-01-01T00:00:00Z" },
        ...verifiedIdentity({ agentId: "rn-lead1", team: "mx", lane: "feat", role: "lead" }, { backend, teams: TEAMS }),
        cwd: "/worktrees/unit-tiera",
        teams: TEAMS,
        loadProfiles: async () => USER_PROFILES,
        readCaps: async () => ({}),
        withBackend: async (_t, fn2) => fn2(backend),
        findLiveLeads: async () => [],
        writeLog: async () => {},
        exp14: false,
      });
      await fn({ ctx, creates });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };
}

test("schema: spawn_worker and create_agent expose stakesReason and rework; spawn_worker description mentions stakesReason", () => {
  assert.equal(MIN_STAKES_REASON_LEN, 8);
  for (const tool of [VS_TOOLS.spawn_worker, ALL_TOOLS.create_agent]) {
    assert.equal(tool.inputSchema.properties.stakesReason?.type, "string");
    assert.match(tool.inputSchema.properties.stakesReason?.description ?? "", /tierA-security.*tierA-invariant/);
    assert.equal(tool.inputSchema.properties.rework?.type, "boolean");
  }
  assert.match(VS_TOOLS.spawn_worker.description, /stakesReason/);
});

test(
  "tierA-invariant without stakesReason throws a clear error and spawns nothing",
  withCtx(async ({ ctx, creates }) => {
    await assert.rejects(
      callTool(ctx, "spawn_worker", { title: "Impl unit", profile: "Implement", prompt: "go", stakes: "tierA-invariant" }),
      /tierA-invariant spawns require stakesReason.*min 8 chars.*stakes="normal"/,
    );
    await assert.rejects(
      callTool(ctx, "create_agent", { title: "Impl alias", profile: "Implement", prompt: "go", labels: { stakes: "tierA-invariant" } }),
      /tierA-invariant spawns require stakesReason/,
    );
    assert.equal(creates.length, 0);
  }),
);

test(
  "tierA-security with short or blank stakesReason throws a clear error",
  withCtx(async ({ ctx, creates }) => {
    for (const bad of ["", "   ", "yes", "1234567", "   short  "]) {
      await assert.rejects(
        callTool(ctx, "spawn_worker", {
          title: "Auth unit",
          profile: "Implement",
          prompt: "go",
          stakes: "tierA-security",
          stakesReason: bad,
        }),
        /tierA-security spawns require stakesReason.*min 8 chars/,
        JSON.stringify(bad),
      );
    }
    await assert.rejects(
      callTool(ctx, "spawn_worker", {
        title: "Auth unit",
        profile: "Implement",
        prompt: "go",
        stakes: "tierA-security",
        labels: { stakesReason: "yes" },
      }),
      /tierA-security spawns require stakesReason/,
    );
    assert.equal(creates.length, 0);
  }),
);

test(
  "tierA-* with valid stakesReason (top-level or labels.stakesReason) succeeds and stamps labels.stakesReason",
  withCtx(async ({ ctx, creates }) => {
    await callTool(ctx, "spawn_worker", {
      title: "Lock unit",
      profile: "Implement",
      prompt: "go",
      stakes: "tierA-invariant",
      stakesReason: "  state-machine lock handoff  ",
    });
    assert.equal(creates[0].labels.stakes, "tierA-invariant");
    assert.equal(creates[0].labels.stakesReason, "state-machine lock handoff");
    assert.equal(creates[0].config.model, "gemini-4-neon");

    await callTool(ctx, "create_agent", {
      title: "Auth unit",
      profile: "Implement",
      prompt: "go",
      stakes: "tierA-security",
      stakesReason: "fallback reason",
      labels: { stakesReason: "auth relay token check" },
    });
    assert.equal(creates[1].labels.stakes, "tierA-security");
    assert.equal(creates[1].labels.stakesReason, "auth relay token check", "labels.stakesReason wins when both are supplied");

    // 8-char exact boundary passes.
    await callTool(ctx, "spawn_worker", {
      title: "Boundary",
      profile: "Implement",
      prompt: "go",
      stakes: "tierA-security",
      stakesReason: "authlock",
    });
    assert.equal(creates[2].labels.stakesReason, "authlock");
  }),
);

test(
  "rework/fixer respawns with tierA-* and no stakesReason downgrade labels.stakes to normal (and route at normal)",
  withCtx(async ({ ctx, creates }) => {
    const cases = [
      { title: "Unit A", stakes: "tierA-invariant", rework: true },
      { title: "Unit B", stakes: "tierA-security", labels: { rework: "1" } },
      { title: "Unit C", stakes: "tierA-invariant", labels: { rework: "TRUE" } },
      { title: "Unit D", stakes: "tierA-invariant", labels: { respawnOf: "rn-dead1" } },
      { title: "Per6 · fixer for auth", stakes: "tierA-invariant" },
      { title: "Bug2 · rework round 2", labels: { stakes: "tierA-security" } },
      { title: "Per6 · review-fix H1", stakes: "tierA-invariant" },
      { title: "Per6 · delta fix", stakes: "tierA-invariant" },
      { title: "Unit E", stakes: "tierA-invariant", labels: { job: "review fix for lock" } },
    ];
    for (const [i, extra] of cases.entries()) {
      await callTool(ctx, "spawn_worker", { profile: "Implement", prompt: "fix it", ...extra });
      const req = creates[i];
      assert.equal(req.labels.stakes, "normal", JSON.stringify(extra));
      assert.equal(req.labels.stakesReason, undefined, JSON.stringify(extra));
      assert.equal(req.config.model, "gemini-4-hydrogen-medium", JSON.stringify(extra));
    }
  }),
);

test(
  "rework/fixer respawns with unset stakes explicitly stamp labels.stakes = normal; explicit stakesReason keeps tierA-*",
  withCtx(async ({ ctx, creates }) => {
    // Empty stakes on rework -> explicitly stamped "normal".
    await callTool(ctx, "spawn_worker", {
      title: "Per6 · fixer for lint",
      profile: "Implement",
      prompt: "fix lint",
    });
    assert.equal(creates[0].labels.stakes, "normal");

    // Explicit valid stakesReason on rework -> keeps tierA-* and stamps stakesReason.
    await callTool(ctx, "spawn_worker", {
      title: "Per6 · fixer for auth",
      profile: "Implement",
      prompt: "fix auth token",
      rework: true,
      stakes: "tierA-security",
      stakesReason: "auth relay token check",
    });
    assert.equal(creates[1].labels.stakes, "tierA-security");
    assert.equal(creates[1].labels.stakesReason, "auth relay token check");
    assert.equal(creates[1].config.model, "gemini-4-neon");

    // Explicit too-short stakesReason on rework -> rejected rather than silently downgraded.
    await assert.rejects(
      callTool(ctx, "spawn_worker", {
        title: "Per6 · fixer for auth",
        profile: "Implement",
        prompt: "fix auth",
        rework: true,
        stakes: "tierA-security",
        stakesReason: "yes",
      }),
      /tierA-security spawns require stakesReason/,
    );
    assert.equal(creates.length, 2);
  }),
);

test(
  "normal, mechanical, and default spawns without stakesReason are unaffected",
  withCtx(async ({ ctx, creates }) => {
    await callTool(ctx, "spawn_worker", { title: "Normal unit", profile: "Implement", prompt: "go", stakes: "normal" });
    assert.equal(creates[0].labels.stakes, "normal");
    assert.equal(creates[0].labels.stakesReason, undefined);

    await callTool(ctx, "spawn_worker", { title: "Mech unit", profile: "Implement", prompt: "go", stakes: "mechanical" });
    assert.equal(creates[1].labels.stakes, "mechanical");
    assert.equal(creates[1].labels.stakesReason, undefined);

    await callTool(ctx, "spawn_worker", { title: "Default unit", profile: "Implement", prompt: "go" });
    assert.equal(creates[2].labels.stakes, undefined);
    assert.equal(creates[2].labels.stakesReason, undefined);
  }),
);

test("pure helpers: isReworkSpawn and normalizeSpawnStakes", () => {
  assert.equal(isReworkSpawn({ title: "Implement feature" }), false);
  assert.equal(isReworkSpawn({ title: "prefixer tool" }), false, "word boundary required");
  assert.equal(isReworkSpawn({ rework: true, title: "Unit" }), true);
  assert.equal(isReworkSpawn({}, { rework: "1" }, "Unit"), true);
  assert.equal(isReworkSpawn({}, { respawnOf: "rn-1" }, "Unit"), true);
  assert.equal(isReworkSpawn({}, {}, "Per6 · delta-fix"), true);

  const downgraded = normalizeSpawnStakes({ stakes: "tierA-invariant", rework: true });
  assert.equal(downgraded.stakes, "normal");
  assert.equal(downgraded.labels.stakes, "normal");
});

test("W3: Review rework cannot silently lose caller Tier A stakes", () => {
  const request = { profile: "Review", rework: true, stakes: "tierA-security" };
  assert.throws(() => normalizeSpawnStakes(request), /require stakesReason/);
  assert.equal(normalizeSpawnStakes({ ...request, stakesReason: "credential handling" }).stakes, request.stakes);
});
