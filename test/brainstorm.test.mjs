import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { performBrainstormRestart, resetBrainstormRestartState } from "../server/brainstorm.mjs";
import { loadProfiles, seedDefaultPack, writeProviderModes } from "../server/profiles.mjs";

// Mock-Paseo-daemon tests: the runner has a single owner and is never lazily started, so pin every lane to Paseo.
process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;

function makeTestEnv(laneId = "bug-chaser", lastProfile = "Brainstorm") {
  const dir = mkdtempSync(join(tmpdir(), "vs-brainstorm-test-"));
  const vsHome = join(dir, ".vibesquad");
  const profilesPath = join(vsHome, "profiles.json");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  mkdirSync(vsHome, { recursive: true });
  writeFileSync(join(dir, "docs", "brainstorm", `${laneId}.md`), "# Brief\n\n## Open\n- Fix ghost agent\n", "utf8");
  writeFileSync(
    join(dir, "teams.json"),
    JSON.stringify({
      teams: [
        {
          id: "vibesquad",
          name: "VibeSquad",
          paths: ["vibesquad"],
          lanes: [{ id: laneId, name: laneId, lastProfile }],
        },
      ],
    }),
    "utf8",
  );
  seedDefaultPack(profilesPath);
  return {
    dir,
    vsHome,
    profilesPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("performBrainstormRestart archives ghost initializing/error brainstorm agent when client.createAgent throws", async () => {
  const env = makeTestEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  resetBrainstormRestartState();
  try {
    const agents = new Map([
      [
        "lead-1",
        {
          id: "lead-1",
          title: "★ LEAD · BUG CHASER",
          status: "running",
          labels: { team: "vibesquad", lane: "bug-chaser", role: "lead" },
        },
      ],
      [
        "other-lane-bs",
        {
          id: "other-lane-bs",
          title: "Other Buddy",
          status: "initializing",
          labels: { team: "vibesquad", lane: "other-lane", role: "brainstorm" },
        },
      ],
    ]);
    const archived = [];
    const agentClient = {
      async fetchAgents() {
        return {
          entries: [...agents.values()].filter((a) => !a.archivedAt).map((agent) => ({ agent })),
        };
      },
      async createAgent(req) {
        // Simulate Paseo persisting the agent record in "initializing" before timing out on provider refresh.
        agents.set("ghost-bs-1", {
          id: "ghost-bs-1",
          title: req.config?.title,
          status: "initializing",
          createdAt: new Date().toISOString(),
          labels: { ...(req.labels ?? {}) },
        });
        throw new Error("Timed out refreshing Claude after 120000ms; pending: version");
      },
      async archiveAgent(id) {
        archived.push(id);
        const a = agents.get(id);
        if (a) a.archivedAt = new Date().toISOString();
      },
      async updateAgent() {},
      async cancelAgent() {},
    };

    await assert.rejects(
      () =>
        performBrainstormRestart(
          {
            reason: "start-brainstorm",
            mode: "quick-start",
            teamId: "vibesquad",
            laneId: "bug-chaser",
            laneName: "Bug Chaser",
            agentClient,
            profilesPath: env.profilesPath,
          },
          env.dir,
        ),
      /Timed out refreshing Claude after 120000ms; pending: version/,
    );

    assert.deepEqual(archived, ["ghost-bs-1"], "only the ghost brainstorm agent in bug-chaser is archived");
    assert.ok(agents.get("ghost-bs-1").archivedAt, "ghost agent is marked archived");
    assert.equal(agents.get("lead-1").archivedAt, undefined, "lead in same lane is untouched");
    assert.equal(agents.get("other-lane-bs").archivedAt, undefined, "initializing brainstorm in another lane is untouched");
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("performBrainstormRestart surfaces a createAgent timeout instead of adopting the late agent", async () => {
  const env = makeTestEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  resetBrainstormRestartState();
  try {
    const agentClient = {
      async fetchAgents() {
        return [];
      },
      async createAgent() {
        throw new Error("agent.create.request timed out after 300000ms");
      },
      async archiveAgent() {},
      async updateAgent() {},
      async cancelAgent() {},
    };

    await assert.rejects(
      () =>
        performBrainstormRestart(
          {
            reason: "start-brainstorm",
            mode: "quick-start",
            teamId: "vibesquad",
            laneId: "bug-chaser",
            laneName: "Bug Chaser",
            agentClient,
            profilesPath: env.profilesPath,
          },
          env.dir,
        ),
      /agent\.create\.request timed out after 300000ms/,
    );
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("forceProvider accepts a manual-only Brainstorm profile and refuses the same profile when off", async t => {
  const env = makeTestEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  resetBrainstormRestartState();
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  });
  const { profiles } = loadProfiles(env.profilesPath, { autoSeed: false });
  const profile = profiles.find(row => row.role === "brainstorm");
  const createAgent = t.mock.fn(async req => ({ id: "bs-forced", labels: req.labels }));
  const body = {
    reason: "start-brainstorm",
    mode: "quick-start",
    teamId: "vibesquad",
    laneId: "bug-chaser",
    profileName: profile.name,
    forceProvider: true,
    forceNew: true,
    profilesPath: env.profilesPath,
    agentClient: { fetchAgents: async () => [], createAgent },
    backstopDelayMs: 60000,
  };
  writeProviderModes({ modes: { [profile.provider]: "manual-only" } }, env.profilesPath);
  const result = await performBrainstormRestart(body, env.dir);
  assert.equal(result.profile, profile.name);
  assert.equal(createAgent.mock.calls[0].arguments[0].config.provider, profile.provider);

  writeProviderModes({ modes: { [profile.provider]: "off" } }, env.profilesPath);
  await assert.rejects(performBrainstormRestart(body, env.dir), /no enabled Brainstorm provider/);
  assert.equal(createAgent.mock.callCount(), 1);
});

test("performBrainstormRestart accepts profileName for known brainstorm profiles and falls back for unknown/non-brainstorm names", async () => {
  const env = makeTestEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  resetBrainstormRestartState();
  try {
    const created = [];
    const agentClient = {
      async fetchAgents() {
        return [];
      },
      async createAgent(req) {
        created.push(req);
        return { id: `bs-${created.length}`, labels: req.labels };
      },
      async archiveAgent() {},
      async updateAgent() {},
      async cancelAgent() {},
    };

    // 1. Valid brainstorm profileName ("Brainstorm - Gemini") overrides the lane's profile ("Brainstorm").
    const resGemini = await performBrainstormRestart(
      {
        reason: "start-brainstorm",
        mode: "quick-start",
        teamId: "vibesquad",
        laneId: "bug-chaser",
        laneName: "Bug Chaser",
        profileName: "Brainstorm - Gemini",
        agentClient,
        profilesPath: env.profilesPath,
        backstopDelayMs: 60000,
      },
      env.dir,
    );
    assert.equal(resGemini.profile, "Brainstorm - Gemini");
    assert.equal(created[0].labels.profile, "Brainstorm - Gemini");
    assert.equal(created[0].config.provider, "antigravity-cli");

    // 2. Non-brainstorm or unknown profileName ("Lead") is ignored and falls back to the lane's profile ("Brainstorm").
    const resFallback = await performBrainstormRestart(
      {
        reason: "start-brainstorm",
        mode: "quick-start",
        teamId: "vibesquad",
        laneId: "bug-chaser",
        laneName: "Bug Chaser",
        profileName: "Lead",
        forceNew: true,
        agentClient,
        profilesPath: env.profilesPath,
        backstopDelayMs: 60000,
      },
      env.dir,
    );
    assert.equal(resFallback.profile, "Brainstorm - Gemini");
    assert.equal(created[1].labels.profile, "Brainstorm - Gemini");
    assert.equal(created[1].config.provider, "antigravity-cli");
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("Buddy restart migrates inherited Claude profiles by lane and keeps explicit Opus picks", async () => {
  const cases = [
    { lane: "usage", expected: "Sonnet" },
    { lane: "usage", profile: "Brainstorm - Claude", expected: "Claude" },
    { lane: "usage", profileName: "Brainstorm - Claude", expected: "Claude" },
    { lane: "usage", failover: true, expected: "Sonnet" },
    { lane: "release-desk", expected: "Claude" },
    { lane: "model-agnostic-ops", firstStart: true, expected: "Sonnet" },
  ];
  for (const { lane, expected, profile, profileName, failover, firstStart } of cases) {
    const env = makeTestEnv(lane, "Brainstorm - Claude");
    const prevHome = process.env.VIBESQUAD_HOME;
    process.env.VIBESQUAD_HOME = env.vsHome;
    resetBrainstormRestartState();
    try {
      const oldAgent = {
        id: "old-buddy",
        title: "Buddy",
        provider: failover ? "antigravity-cli" : "claude",
        cwd: env.dir,
        labels: {
          team: "vibesquad", lane, role: "brainstorm",
          profile: failover ? "Brainstorm - Gemini" : "Brainstorm - Claude",
          ...(failover ? { "vs.failover-from": "Brainstorm - Claude" } : {}),
        },
      };
      const created = [];
      const agentClient = {
        async fetchAgents() { return []; },
        async createAgent(req) {
          created.push(req);
          return { id: "new-buddy", labels: req.labels };
        },
        async archiveAgent() {},
        async updateAgent() {},
      };
      await performBrainstormRestart({
        ...(firstStart ? { reason: "start-brainstorm" } : { agentId: oldAgent.id, oldAgent, reason: "manual" }),
        laneId: lane,
        teamId: "vibesquad",
        profilesPath: env.profilesPath,
        cappedProviders: {},
        agents: [],
        agentClient,
        profile,
        profileName,
      }, env.dir);
      assert.equal(created[0]?.labels.profile, `Brainstorm - ${expected}`);
      assert.equal(created[0].config.model, expected === "Sonnet" ? "claude-sonnet-5-5" : "claude-opus-5-5");
    } finally {
      if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
      else process.env.VIBESQUAD_HOME = prevHome;
      env.cleanup();
    }
  }
});


test("Buddy restart and first spawn use Codex Astra medium when Gemini and Claude are capped (medium-all: coordinators resolve medium)", async (t) => {
  const lane = "codex-fallback";
  const env = makeTestEnv(lane, "Brainstorm - Gemini");
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  });
  resetBrainstormRestartState();
  const oldAgent = {
    id: "old-buddy", title: "Buddy", cwd: env.dir, provider: "antigravity-cli",
    labels: { team: "vibesquad", lane, role: "brainstorm", profile: "Brainstorm - Gemini" },
  };
  const created = [];
  const agentClient = {
    async fetchAgents() { return []; },
    async createAgent(req) {
      created.push(req.config);
      return { id: "new-buddy", labels: req.labels };
    },
    async archiveAgent() {},
    async updateAgent() {},
  };
  for (const request of [
    { agentId: oldAgent.id, oldAgent, reason: "manual" },
    { reason: "start-brainstorm", profile: "brainstorm" },
  ]) {
    await performBrainstormRestart({
      ...request, laneId: lane, teamId: "vibesquad", profilesPath: env.profilesPath,
      cappedProviders: ["antigravity-cli", "claude"], cappedProvidersPath: join(env.vsHome, "caps.json"),
      agents: [], agentClient,
    }, env.dir);
  }
  assert.deepEqual(created.map(({ provider, model, thinkingOptionId }) => [provider, model, thinkingOptionId]), [
    ["codex", "gpt-6.3-astra", "medium"],
    ["codex", "gpt-6.3-astra", "medium"],
  ]);
});
