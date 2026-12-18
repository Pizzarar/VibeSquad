import "./setup/hermetic.mjs";
import { routingFixture } from "./fixtures/inspect-spawn.mjs";
// idea-1414 (a): explicit provider/model pins on review-kind spawns must never reroute across provider families
// by soft-line or quota logic; hard-capped pins are refused with a clear error; unpinned spawns keep today's failover.
import { PROVIDER_IDS } from "../server/provider-registry.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ROUTE_LABEL, createPlugin } from "../server/hooks/agent-duties.ts";
import { normalizeProviderFamily } from "../server/provider-failover.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { routeProviderFamily } from "../server/stakes-ladder.mjs";
import {
  PROVIDER_PIN_ENV,
  PROVIDER_PIN_LABEL,
  ROUTE_OVERRIDE_LABEL,
  isForeignModel,
  isReviewRole,
  roleSpawnProfile,
} from "../server/spawn-route.mjs";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { parseArgs, runAgentVerb } from "../cli/vs.mjs";

const CWD = "/projects/VibeSquad/.worktrees/review-pin-test";

function withEnv(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-review-pin-"));
    const vsHome = join(dir, ".vibesquad");
    mkdirSync(vsHome, { recursive: true });
    const teamsFile = join(vsHome, "teams.json");
    writeFileSync(
      teamsFile,
      JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }),
      "utf8",
    );
    const profilesPath = join(vsHome, "profiles.json");
    writeFileSync(profilesPath, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");
    process.env.VIBESQUAD_HOME = vsHome;
    process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
    process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
    process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = join(vsHome, "capped-providers.json");
    try {
      await fn({ dir, vsHome });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function harness({ usage = [], cappedProviders = {} } = {}) {
  const before = new Map();
  const server = {
    before: (name, fn) => {
      before.set(name, fn);
      return () => before.delete(name);
    },
    on: () => () => {},
  };
  const stop = createPlugin({
    usageProviders: () => usage,
    cappedProviders,
    log: () => {},
  })(server);
  const spawn = async (config, extra = {}) => {
    const req = {
      config: { title: "Rev", cwd: CWD, ...config },
      prompt: "review this diff",
      ...extra,
    };
    return (await routingFixture(before.get("agent.create"))({ request: req })) ?? req;
  };
  return { spawn, stop };
}

const LABELS = (profile, extra = {}) => ({ team: "vibesquad", lane: "vibesquad", role: "worker", profile, writer: "glm", ...extra });
const OV = (provider, model) => ({
  [ROUTE_OVERRIDE_LABEL]: [provider && `provider=${provider}`, model && `model=${model}`].filter(Boolean).join(" "),
});

test("no enabled route refuses the spawn without suggesting a quota reset", withEnv(async () => {
  writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, JSON.stringify({
    profiles: DEFAULT_PACK_PROFILES, providers: { disabled: PROVIDER_IDS },
  }));
  const h = harness();
  try {
    for (const role of ["Implement", "Review"]) {
      await assert.rejects(
        () => h.spawn({ provider: "codex" }, { labels: LABELS(role, OV("codex")) }),
        { spawnRefused: true, reason: "provider-disabled", code: "PROVIDER_DISABLED" },
      );
    }
  } finally {
    h.stop();
  }
}));

test("short Claude model aliases (sonnet/opus/haiku) resolve to claude family", () => {
  for (const alias of ["sonnet", "opus", "haiku", "Sonnet", "OPUS"]) {
    assert.equal(normalizeProviderFamily(alias), "claude", alias);
    assert.equal(routeProviderFamily(alias), "claude", alias);
    assert.equal(isForeignModel("claude", alias), false, `claude + ${alias}`);
    assert.equal(isForeignModel("antigravity-cli", alias), true, `agy + ${alias}`);
  }
  assert.equal(normalizeProviderFamily("claude-sonnet-5-5"), "claude");
  assert.equal(routeProviderFamily("claude-sonnet-5-5"), "claude");
  assert.equal(isReviewRole("Review"), true);
  assert.equal(isReviewRole("UX Review"), true);
  assert.equal(isReviewRole("Review - Sonnet"), true);
  assert.equal(isReviewRole("Review - Gemini"), true);
  assert.equal(isReviewRole("UX Reviewer - Opus"), true);
  assert.equal(isReviewRole("Implement"), false);
});

test(
  "pinned Review (role) past Claude 70% soft line stays on Claude (provider=claude, model=sonnet, both, full id, UX Review)",
  withEnv(async () => {
    const usage = [
      { id: "claude", usedPct: 78 },
      { id: "antigravity-cli", usedPct: 10 },
    ];
    const h = harness({ usage });
    try {
      // 1. provider=claude
      const p = await h.spawn(
        { provider: "claude", model: "claude-sonnet-5-5", thinkingOptionId: "medium" },
        { labels: LABELS("Review", { "vs.profile-derived": "model,thinking", ...OV("claude") }) },
      );
      assert.equal(p.config.provider, "claude");
      assert.equal(p.config.model, "claude-sonnet-5-5");
      assert.match(p.labels[ROUTE_LABEL], /reason=override .*review-writer=label:glm /);

      // 2. model=sonnet only (short alias, no provider)
      const m = await h.spawn(
        { provider: "claude", model: "sonnet" },
        { labels: LABELS("Review", { ...OV("", "sonnet") }) },
      );
      assert.equal(m.config.provider, "claude");
      assert.equal(m.config.model, "sonnet");
      assert.match(m.labels[ROUTE_LABEL], /reason=override .*review-writer=label:glm /);

      // 3. provider=claude + model=sonnet
      const pm = await h.spawn(
        { provider: "claude", model: "sonnet" },
        { labels: LABELS("Review", { ...OV("claude", "sonnet") }) },
      );
      assert.equal(pm.config.provider, "claude");
      assert.equal(pm.config.model, "sonnet");

      // 4. full model id claude-sonnet-5-5 without kind=audit
      const full = await h.spawn(
        { provider: "antigravity-cli", model: "claude-sonnet-5-5" },
        { labels: LABELS("Review", { ...OV("", "claude-sonnet-5-5") }) },
      );
      assert.equal(full.config.provider, "claude");
      assert.equal(full.config.model, "claude-sonnet-5-5");

      // 5. UX Review pinned to claude past soft line
      const ux = await h.spawn(
        { provider: "claude" },
        { labels: LABELS("UX Review", { ...OV("claude") }) },
      );
      assert.equal(ux.config.provider, "claude");
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "pinned legacy Review - Sonnet past Claude 70% soft line stays on Claude (never fails over to Review - Gemini)",
  withEnv(async () => {
    const usage = [
      { id: "claude", usedPct: 78 },
      { id: "antigravity-cli", usedPct: 10 },
    ];
    const h = harness({ usage });
    try {
      // Pin via vs.provider-pin (from spawn_worker provider=claude)
      const byLabel = await h.spawn(
        { provider: "claude", model: "claude-sonnet-5-5", thinkingOptionId: "medium" },
        { labels: LABELS("Review - Sonnet", { "vs.profile-derived": "model,thinking", [PROVIDER_PIN_LABEL]: "1" }) },
      );
      assert.equal(byLabel.config.provider, "claude");
      assert.equal(byLabel.labels.profile, "Review - Sonnet");

      // Pin via env twin VS_PROVIDER_PIN
      const byEnv = await h.spawn(
        { provider: "claude", model: "claude-sonnet-5-5", thinkingOptionId: "medium" },
        { labels: LABELS("Review - Sonnet", { "vs.profile-derived": "model,thinking" }), env: { [PROVIDER_PIN_ENV]: "1" } },
      );
      assert.equal(byEnv.config.provider, "claude");
      assert.equal(byEnv.labels.profile, "Review - Sonnet");

      // Pin via vs.provider-pin with explicit model (from spawn_worker model=sonnet)
      const byModelPin = await h.spawn(
        { provider: "claude", model: "sonnet" },
        { labels: LABELS("Review - Sonnet", { "vs.profile-derived": "thinking", [PROVIDER_PIN_LABEL]: "1" }) },
      );
      assert.equal(byModelPin.config.provider, "claude");
      assert.equal(byModelPin.labels.profile, "Review - Sonnet");
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "UI / create_agent-style Review - Sonnet with model filled but NO pin marker still fails over when hard-capped",
  withEnv(async () => {
    const hCap = harness({ cappedProviders: { claude: { capped: true } } });
    try {
      // No vs.profile-derived, no vs.provider-pin / VS_PROVIDER_PIN: must fail over instead of refusing.
      const out = await hCap.spawn(
        { provider: "claude", model: "claude-sonnet-5-5", thinkingOptionId: "medium" },
        { labels: LABELS("Review - Sonnet") },
      );
      assert.equal(out.config.provider, "antigravity-cli");
      assert.equal(out.labels.profile, "Review - Gemini");
    } finally {
      hCap.stop?.();
    }
  }),
);

test(
  "hard-capped pin on Review / UX Review / Review - Sonnet is refused with a clear error",
  withEnv(async () => {
    // 1. Marked capped in cappedProviders
    const hCap = harness({ cappedProviders: { claude: { capped: true } } });
    try {
      await assert.rejects(
        () => hCap.spawn({ provider: "claude" }, { labels: LABELS("Review", OV("claude")) }),
        (err) => {
          assert.equal(err.spawnRefused, true);
          assert.equal(err.code, "PINNED_REVIEW_CAPPED");
          assert.match(err.message, /refused Review spawn.*claude.*hard-capped/i);
          assert.match(err.message, /hard-capped \(claude is marked capped \(manual cap, not a quota window; see vs cap list\); review pins/);
          return true;
        },
      );
      await assert.rejects(
        () => hCap.spawn({ provider: "claude", model: "sonnet" }, { labels: LABELS("Review", OV("", "sonnet")) }),
        (err) => err.spawnRefused === true && err.code === "PINNED_REVIEW_CAPPED",
      );
      await assert.rejects(
        () => hCap.spawn({ provider: "claude" }, { labels: LABELS("UX Review", OV("claude")) }),
        (err) => err.spawnRefused === true && err.code === "PINNED_REVIEW_CAPPED",
      );
      await assert.rejects(
        () =>
          hCap.spawn(
            { provider: "claude", model: "claude-sonnet-5-5" },
            { labels: LABELS("Review - Sonnet", { "vs.profile-derived": "model,thinking", [PROVIDER_PIN_LABEL]: "1" }) },
          ),
        (err) => {
          assert.equal(err.spawnRefused, true);
          assert.equal(err.code, "PINNED_REVIEW_CAPPED");
          assert.match(err.message, /refused Review - Sonnet spawn.*claude.*hard-capped/i);
          return true;
        },
      );
    } finally {
      hCap.stop?.();
    }

    // 2. Hard-capped by quota, including during the temporary 99% Review line.
    const hQuota = harness({
      usage: [
        { id: "claude", usedPct: 99 },
        { id: "antigravity-cli", usedPct: 10 },
      ],
    });
    try {
      await assert.rejects(
        () => hQuota.spawn({ provider: "claude" }, { labels: LABELS("Review", OV("claude")) }),
        (err) => err.spawnRefused === true && err.code === "PINNED_REVIEW_CAPPED",
      );
    } finally {
      hQuota.stop?.();
    }

    // 3. Direct roleSpawnProfile unit check: refused flag set, no failover hop
    const res = roleSpawnProfile("Review", { caps: ["claude"], override: { provider: "claude" } });
    assert.equal(res.override.refused, true);
    assert.equal(res.override.hopped, false);
    assert.equal(res.route.provider, "claude");
    assert.equal(res.route.capped, true);
  }),
);

test(
  "unpinned Review and unpinned Review - Sonnet still fail over past soft line and on hard cap",
  withEnv(async () => {
    // Unpinned Review - Sonnet past Claude soft line -> fails over to Review - Gemini
    const hSoft = harness({
      usage: [
        { id: "claude", usedPct: 78 },
        { id: "antigravity-cli", usedPct: 10 },
      ],
    });
    try {
      const legacySoft = await hSoft.spawn(
        { provider: "claude", model: "claude-sonnet-5-5", thinkingOptionId: "medium" },
        { labels: LABELS("Review - Sonnet", { "vs.profile-derived": "model,thinking" }) },
      );
      assert.equal(legacySoft.config.provider, "antigravity-cli");
      assert.equal(legacySoft.labels.profile, "Review - Gemini");
    } finally {
      hSoft.stop?.();
    }

    // Unpinned Review when Gemini is past soft line -> fails over off antigravity-cli
    const hGemSoft = harness({
      usage: [
        { id: "antigravity-cli", usedPct: 80 },
        { id: "agy-claude", usedPct: 90 },
        { id: "claude", usedPct: 20 },
      ],
    });
    try {
      const roleSoft = await hGemSoft.spawn(
        { provider: "antigravity-cli" },
        { labels: LABELS("Review", { "vs.profile-derived": "model,thinking" }) },
      );
      assert.equal(roleSoft.config.provider, "claude");
    } finally {
      hGemSoft.stop?.();
    }
  }),
);

test(
  "spawn_worker stamps vs.route-override for Review+model=sonnet and vs.provider-pin for legacy Review - Sonnet (forwards label-only attempts)",
  withEnv(async () => {
    const creates = [];
    const ctx = createContext({
      env: {},
      identity: { agentId: "rn-lead1", token: "tok", role: "lead", team: "vibesquad", lane: "vibesquad" },
      cwd: CWD,
      loadProfiles: async () => DEFAULT_PACK_PROFILES,
      withBackend: async (_opts, fn) =>
        fn({
          verifyAgent: async () => ({ id: "rn-lead1", role: "lead", team: "vibesquad", lane: "vibesquad" }),
          createAgent: async (req) => {
            creates.push(req);
            return { agent: { id: `rn-w${creates.length}`, title: req.config.title, provider: req.config.provider, model: req.config.model, labels: req.labels } };
          },
        }),
    });

    // 1. Role Review + model=sonnet resolves to provider=claude and stamps vs.route-override
    await callTool(ctx, "spawn_worker", { title: "R1", profile: "Review", model: "sonnet", prompt: "check" });
    assert.equal(creates[0].config.provider, "claude");
    assert.equal(creates[0].config.model, "sonnet");
    assert.equal(creates[0].labels[ROUTE_OVERRIDE_LABEL], "model=sonnet");

    // 2. Legacy Review - Sonnet + provider=claude stamps vs.provider-pin (and NOT vs.route-override)
    await callTool(ctx, "spawn_worker", { title: "R2", profile: "Review - Sonnet", provider: "claude", prompt: "check" });
    assert.equal(creates[1].labels[ROUTE_OVERRIDE_LABEL], undefined);
    assert.equal(creates[1].labels[PROVIDER_PIN_LABEL], "1");
    assert.equal(creates[1].env[PROVIDER_PIN_ENV], "1");

    // 3. A label-only attempt reaches the server authorization gate
    await callTool(ctx, "spawn_worker", { title: "R3", profile: "Review - Sonnet", labels: { [PROVIDER_PIN_LABEL]: "1" }, prompt: "check" });
    assert.equal(creates[2].labels[PROVIDER_PIN_LABEL], "1");
    assert.equal(creates[2].env[PROVIDER_PIN_ENV], "1");
  }),
);

test(
  "idea-1414 (b): vs spawn --provider / --model parse as valued flags and reach the same pin path as MCP spawn_worker",
  withEnv(async () => {
    const parsed = parseArgs(["--title", "RevCLI", "--profile", "Review", "--provider", "claude", "--model", "sonnet", "--prompt", "check"]);
    assert.equal(parsed.provider, "claude");
    assert.equal(parsed.model, "sonnet");
    assert.deepEqual(parsed._, []);

    const creates = [];
    const ctx = createContext({
      env: {},
      identity: { agentId: "rn-lead1", token: "tok", role: "lead", team: "vibesquad", lane: "vibesquad" },
      cwd: CWD,
      loadProfiles: async () => DEFAULT_PACK_PROFILES,
      withBackend: async (_opts, fn) =>
        fn({
          verifyAgent: async () => ({ id: "rn-lead1", role: "lead", team: "vibesquad", lane: "vibesquad" }),
          createAgent: async (req) => {
            creates.push(req);
            return { agent: { id: `rn-cli${creates.length}`, title: req.config.title, provider: req.config.provider, model: req.config.model, labels: req.labels } };
          },
        }),
    });

    // Role spawn with --provider claude --model sonnet
    await runAgentVerb("spawn", parsed, ctx);
    assert.equal(creates[0].config.provider, "claude");
    assert.equal(creates[0].config.model, "sonnet");
    assert.equal(creates[0].labels[ROUTE_OVERRIDE_LABEL], "provider=claude model=sonnet");

    // Role spawn with --provider claude only
    const provOnly = parseArgs(["--title", "RevCLI2", "--profile", "Review", "--provider", "claude", "--prompt", "check"]);
    await runAgentVerb("spawn", provOnly, ctx);
    assert.equal(creates[1].config.provider, "claude");
    assert.equal(creates[1].labels[ROUTE_OVERRIDE_LABEL], "provider=claude");

    // Legacy Review - Sonnet with --provider claude
    const legacy = parseArgs(["--title", "RevCLI3", "--profile", "Review - Sonnet", "--provider", "claude", "--prompt", "check"]);
    await runAgentVerb("spawn", legacy, ctx);
    assert.equal(creates[2].config.provider, "claude");
    assert.equal(creates[2].labels[PROVIDER_PIN_LABEL], "1");
    assert.equal(creates[2].env[PROVIDER_PIN_ENV], "1");
  }),
);

test("final admission honors explicit manual pins and rejects disabled canonical model and provider", withEnv(async () => {
  const { writeProviderModes } = await import("../server/profiles.mjs");
  const h = harness({ usage: PROVIDER_IDS.map(id => ({ id, usedPct: 10 })) });
  const provider = "codex";
  const model = "gpt-6.2-sol";
  const explicit = () => h.spawn({ provider, model }, { labels: LABELS("Implement", OV(provider, model)) });
  try {
    writeProviderModes({ modes: { [provider]: "manual-only" } });
    const auto = await h.spawn({ provider, model }, { labels: LABELS("Implement", { "vs.profile-derived": "model" }) });
    assert.notEqual(auto.config.provider, provider);
    assert.equal((await explicit()).config.model, model);
    writeProviderModes({ modes: {}, modelModes: { [model]: "manual-only" } });
    assert.equal((await explicit()).config.model, model);
    writeProviderModes({ modelModes: { [model]: "off" } });
    await assert.rejects(explicit, { code: "MODEL_DISABLED", reason: "model-disabled" });
    await assert.rejects(() => h.spawn({ provider, model: model + "[high]" }, { labels: LABELS("Implement", { "profile-override": "1" }) }),
      { code: "MODEL_DISABLED", reason: "model-disabled" });
    writeProviderModes({ modes: { [provider]: "off" }, modelModes: {} });
    await assert.rejects(explicit, { code: "PROVIDER_DISABLED", reason: "provider-disabled" });
  } finally {
    h.stop();
  }
}));
