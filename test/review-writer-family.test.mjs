// idea-1517 (@per PLAN_PER_REVIEW_FAMILY_1206 V1): a Review spawn never routes into its writer's provider family.
// Claude-written + agy capped -> waits (never claude / agy-claude); Gemini-written + claude capped -> waits; writer unknown
// -> today's chain + review-writer=unknown; pins to the writer's family -> refused; caller labels cannot hide the writer.
// Temp homes only: never reads or writes the host's ~/.vibesquad.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ROUTE_LABEL, createPlugin } from "../server/hooks/agent-duties.ts";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import {
  WRITER_FAMILY_ENV,
  WRITER_FAMILY_LABEL,
  explicitWriterFamilies,
  familyResetIso,
  formatReviewWaits,
  parseWriterFamilies,
  resolveWriterFamilies,
  reviewBranchesOf,
  reviewFamilyOf,
  routeFamiliesOf,
  worktreeNameOfCwd,
  writerFamiliesFromAgents,
} from "../server/review-writer.mjs";
import { ROUTE_OVERRIDE_LABEL, roleSpawnProfile, routeMetricText } from "../server/spawn-route.mjs";

const UNIT = "unit-rw-test";
const CWD = `/home/u/.vibesquad/worktrees/VibeSquad/${UNIT}`;
const CLAUDE_FAMS = new Set(["claude", "agy-claude"]);
const isClaudeRoute = (r) => CLAUDE_FAMS.has(r?.route?.provider) || /^claude/.test(String(r?.profile?.model ?? ""));

const implRun = (provider, model, extra = {}) => ({
  id: `rn-${provider}-${model}`,
  provider,
  model,
  cwd: CWD,
  title: "Per4 · unit",
  labels: { role: "worker", profile: "Implement", team: "vibesquad", lane: "perfection", ...extra },
});
const reviewRun = (provider, model) => ({
  id: `rn-rev-${provider}`,
  provider,
  model,
  cwd: CWD,
  title: "Review · unit",
  labels: { role: "worker", profile: "Review", team: "vibesquad", lane: "perfection" },
});

// ---- pure helpers

test("reviewFamilyOf maps providers, route families and model ids to review families", () => {
  assert.equal(reviewFamilyOf("claude"), "claude");
  assert.equal(reviewFamilyOf("claude", "claude-opus-5-5"), "claude");
  assert.equal(reviewFamilyOf("agy-claude"), "claude");
  assert.equal(reviewFamilyOf("antigravity-cli", "claude-sonnet-5-5-medium"), "claude");
  assert.equal(reviewFamilyOf("antigravity-cli", "claude-fable-5-2"), "claude");
  assert.equal(reviewFamilyOf("antigravity-cli", "gemini-4-neon"), "gemini");
  assert.equal(reviewFamilyOf("antigravity-cli"), "gemini");
  assert.equal(reviewFamilyOf("gemini"), "gemini");
  assert.equal(reviewFamilyOf("opencode", "deepseek/deepseek-v4-pro"), "opencode");
  assert.equal(reviewFamilyOf("deepseek"), "opencode");
  assert.equal(reviewFamilyOf("", "claude-haiku-5-5"), "claude");
  assert.equal(reviewFamilyOf("claude-sonnet-5-5"), "claude");
  assert.equal(reviewFamilyOf("antigravity-cli", "gpt-6"), "", "agy GPT pool is neither review family");
  assert.equal(reviewFamilyOf(""), "");
  assert.equal(reviewFamilyOf("nonsense-provider"), "");
  assert.deepEqual(routeFamiliesOf("claude"), ["claude", "agy-claude"]);
  assert.deepEqual(routeFamiliesOf("gemini"), ["antigravity-cli"]);
  assert.deepEqual(routeFamiliesOf("opencode"), ["opencode"]);
  assert.deepEqual(routeFamiliesOf(""), []);
  assert.deepEqual(parseWriterFamilies("claude+gemini, claude bogus"), ["claude", "gemini"]);
  assert.deepEqual(explicitWriterFamilies({ writer: "opus", [WRITER_FAMILY_LABEL]: "gemini" }), ["claude", "gemini"], "all writer keys union");
  assert.equal(worktreeNameOfCwd(CWD), UNIT);
  assert.equal(worktreeNameOfCwd("/home/u/projects/VibeSquad"), "", "main checkout has no unit name");
  assert.deepEqual(reviewBranchesOf({ branch: "origin/Other-Unit" }, CWD), ["other-unit", UNIT]);
});

test("formatReviewWaits: capped text names family + reset + retry hint; pinned text; no-family text", () => {
  const t = formatReviewWaits({
    writer: ["claude"],
    waitingOn: ["antigravity-cli", "opencode"],
    resets: { "antigravity-cli": "2026-12-06T10:00:00.000Z" },
  });
  assert.match(t, /^review waits: antigravity-cli capped until 2026-12-06T10:00:00\.000Z, opencode capped \(no reset time known\);/);
  assert.match(t, /the same family can't review its own work \(writer=claude;/);
  assert.match(t, /No same-family substitute; retry the Review spawn after 2026-12-06T10:00:00\.000Z\.$/);
  const p = formatReviewWaits({ writer: "claude", pinned: "claude" });
  assert.match(p, /^review waits: pinned provider "claude" is the writer's own family;.*Unpin, or pin another family\.$/);
  const none = formatReviewWaits({ writer: ["claude", "gemini", "opencode"], waitingOn: [] });
  assert.match(none, /no other review family in the Review chain/);
  assert.match(none, /`vs cap list`/);
});

test("familyResetIso: latest reset from cap file and usage rows (seconds or ISO)", () => {
  const iso = familyResetIso("antigravity-cli", {
    capMap: { "antigravity-cli": { capped: true, resetsAt: "2026-12-06T09:00:00Z" } },
    usageList: [{ id: "antigravity-cli", windows: [{ resetsAt: Date.parse("2026-12-06T11:00:00Z") / 1000 }] }],
  });
  assert.equal(iso, "2026-12-06T11:00:00.000Z");
  assert.equal(familyResetIso("claude", {}), "");
});

test("writerFamiliesFromAgents: implementer runs only (reviewers, leads, pre-checks skipped); several families = all", () => {
  const agents = [
    implRun("claude", "claude-sonnet-5-5"),
    reviewRun("antigravity-cli", "gemini-4-neon"),
    { ...implRun("antigravity-cli", "gemini-4-flash"), labels: { role: "worker", profile: "Pre-check - Flash" } },
    { ...implRun("antigravity-cli", "gemini-4-neon"), labels: { role: "lead" } },
    { ...implRun("opencode", "deepseek/deepseek-v4-pro"), cwd: "/home/u/.vibesquad/worktrees/VibeSquad/other-unit" },
  ];
  assert.deepEqual(writerFamiliesFromAgents(UNIT, agents), ["claude"]);
  assert.deepEqual(writerFamiliesFromAgents(UNIT, [...agents, implRun("antigravity-cli", "gemini-4-neon")]), ["claude", "gemini"]);
  // A run matched by its unit label (cwd elsewhere) also counts.
  assert.deepEqual(writerFamiliesFromAgents(UNIT, [{ ...implRun("opencode", "deepseek/deepseek-v4-pro", { unit: UNIT }), cwd: "/x" }]), ["opencode"]);
  assert.deepEqual(writerFamiliesFromAgents("", agents), []);
});

test("resolveWriterFamilies: branch record from cwd; unknown when nothing matches; agents() not needed without a branch", async () => {
  const agents = [implRun("claude", "claude-opus-5-5")];
  assert.deepEqual(await resolveWriterFamilies({ labels: {}, cwd: CWD, agents }), { families: ["claude"], source: "branch", branch: UNIT });
  assert.deepEqual(await resolveWriterFamilies({ labels: {}, cwd: CWD, agents: [] }), { families: [], source: "unknown", branch: UNIT });
  let called = 0;
  const r = await resolveWriterFamilies({ labels: {}, cwd: "/home/u/projects/VibeSquad", agents: () => (called++, agents) });
  assert.deepEqual(r, { families: [], source: "unknown", branch: "" });
  assert.equal(called, 0);
  // A throwing agent list degrades to unknown, never throws.
  const bad = await resolveWriterFamilies({ labels: {}, cwd: CWD, agents: async () => { throw new Error("down"); } });
  assert.equal(bad.source, "unknown");
  // Explicit label alone (no branch known).
  assert.deepEqual(await resolveWriterFamilies({ labels: { writer: "gemini" }, cwd: "", agents: [] }), { families: ["gemini"], source: "label", branch: "" });
});

test("security: a caller writer label cannot hide the branch's real implementer (label + branch record are unioned)", async () => {
  const agents = [implRun("claude", "claude-sonnet-5-5")];
  // Caller claims Gemini wrote a Claude-written branch: claude stays excluded.
  for (const key of ["writer", "writerFamily", "writer-family", WRITER_FAMILY_LABEL]) {
    const r = await resolveWriterFamilies({ labels: { [key]: "gemini" }, cwd: CWD, agents });
    assert.deepEqual(r.families.sort(), ["claude", "gemini"], key);
    assert.equal(r.source, "label+branch", key);
  }
  // A `branch` label naming another unit does not hide the cwd worktree's writer.
  const moved = await resolveWriterFamilies({ labels: { branch: "some-other-unit" }, cwd: CWD, agents });
  assert.deepEqual(moved.families, ["claude"]);
  // And through roleSpawnProfile: the union never lands on claude.
  const hit = roleSpawnProfile("Review", { writerFamilies: moved.families, caps: ["antigravity-cli", "opencode"] });
  assert.ok(hit?.reviewWaits, "waits");
  assert.equal(isClaudeRoute(hit) && !hit.reviewWaits, false);
});

// ---- roleSpawnProfile

test("Claude-written + agy capped -> reviewWaits; no claude / agy-claude route", () => {
  const hit = roleSpawnProfile("Review", { writerFamilies: ["claude"], caps: ["antigravity-cli", "opencode"] });
  assert.ok(hit.reviewWaits, "must wait");
  assert.equal(hit.reviewWaits.kind, "capped");
  assert.deepEqual(hit.reviewWaits.writer, ["claude"]);
  assert.deepEqual(hit.reviewWaits.waitingOn, ["antigravity-cli", "opencode"]);
  assert.ok(!CLAUDE_FAMS.has(hit.route.provider), `route ${hit.route.provider}`);
  assert.equal(hit.route.writerSkip, "claude");
  // Same with agy-claude capped too (as at the 85% pool line): still never claude.
  const hit2 = roleSpawnProfile("Review", { writerFamilies: ["claude"], caps: ["antigravity-cli", "agy-claude", "opencode"] });
  assert.ok(hit2.reviewWaits);
  assert.ok(!CLAUDE_FAMS.has(hit2.route.provider));
  // Control: without the writer family, today's chain falls over to claude.
  const today = roleSpawnProfile("Review", { caps: ["antigravity-cli", "opencode"] });
  assert.equal(today.reviewWaits, undefined);
});

test("Claude-written + agy capped, DeepSeek free -> opencode (another family), no wait", () => {
  const hit = roleSpawnProfile("Review", { writerFamilies: ["claude"], caps: ["antigravity-cli"] });
  assert.equal(hit.reviewWaits, undefined);
  assert.equal(hit.route.provider, "opencode");
});

test("Gemini-written + claude and agy-claude capped -> waits (never Gemini)", () => {
  const hit = roleSpawnProfile("Review", { writerFamilies: ["gemini"], caps: ["claude", "agy-claude", "opencode"] });
  assert.ok(hit.reviewWaits);
  assert.equal(hit.reviewWaits.kind, "capped");
  assert.deepEqual(hit.reviewWaits.writer, ["gemini"]);
  assert.ok(!hit.reviewWaits.waitingOn.includes("antigravity-cli"));
  assert.notEqual(hit.route.provider, "antigravity-cli");
  assert.equal(hit.route.writerSkip, "gemini");
  // Gemini-written, nothing capped: lands on a Claude model (agy-claude or claude), never a Gemini one.
  const free = roleSpawnProfile("Review", { writerFamilies: ["gemini"] });
  assert.equal(free.reviewWaits, undefined);
  assert.equal(reviewFamilyOf(free.route.provider, free.profile.model), "claude");
});

test("Claude-written + agy free -> antigravity-cli (Gemini model)", () => {
  const hit = roleSpawnProfile("Review", { writerFamilies: ["claude"] });
  assert.equal(hit.reviewWaits, undefined);
  assert.equal(hit.route.provider, "antigravity-cli");
  assert.equal(hit.profile.provider, "antigravity-cli");
  assert.match(String(hit.profile.model), /^gemini/);
  // Past the agy soft line only (not capped): agy still takes it, never claude.
  const soft = roleSpawnProfile("Review", { writerFamilies: ["claude"], softCaps: ["antigravity-cli"], caps: ["opencode"] });
  assert.equal(soft.reviewWaits, undefined);
  assert.equal(soft.route.provider, "antigravity-cli");
  // A prefer naming the writer's family cannot pull it back in.
  const pref = roleSpawnProfile("Review", { writerFamilies: ["claude"], prefer: "claude" });
  assert.equal(pref.route.provider, "antigravity-cli");
});

test("writer unknown -> today's chain exactly; routeMetricText shows review-writer=unknown", () => {
  const cases = [{}, { caps: ["antigravity-cli"] }, { caps: ["antigravity-cli", "opencode"] }, { softCaps: ["antigravity-cli"] }, { stakes: "tierA-security" }];
  for (const c of cases) {
    const a = roleSpawnProfile("Review", c);
    const b = roleSpawnProfile("Review", { ...c, writerFamilies: [] });
    assert.deepEqual(b, a, JSON.stringify(c));
    assert.equal(b.reviewWaits, undefined);
    assert.equal(b.route.writerSkip, undefined);
  }
  const txt = routeMetricText({ stakes: "normal", model: "gemini-4-neon", effort: "high", reason: "default", tier: "top", role: "review", reviewWriter: "unknown" });
  assert.match(txt, / review-writer=unknown$/);
  assert.doesNotMatch(txt, /skip-writer-family/);
  const known = routeMetricText({ stakes: "normal", model: "gemini-4-neon", effort: "", reason: "default", tier: "top", role: "review", writerSkip: "claude", reviewWriter: "branch:claude" });
  assert.match(known, /reason=skip-writer-family:claude /);
  assert.match(known, / review-writer=branch:claude$/);
  assert.match(routeMetricText({ stakes: "normal", model: "m", reason: "failover", writerSkip: "claude" }), /reason=failover\+skip-writer-family:claude /);
});

test("pin to the writer's family -> reviewWaits.kind === 'pinned' (provider, model, short alias); other-family pin ok", () => {
  for (const override of [{ provider: "claude" }, { model: "claude-opus-5-5" }, { provider: "claude", model: "sonnet" }]) {
    const hit = roleSpawnProfile("Review", { writerFamilies: ["claude"], override });
    assert.equal(hit?.reviewWaits?.kind, "pinned", JSON.stringify(override));
  }
  const g = roleSpawnProfile("Review", { writerFamilies: ["gemini"], override: { provider: "antigravity-cli", model: "gemini-4-neon" } });
  assert.equal(g?.reviewWaits?.kind, "pinned");
  const ok = roleSpawnProfile("Review", { writerFamilies: ["claude"], override: { provider: "antigravity-cli" } });
  assert.equal(ok.reviewWaits, undefined);
  assert.equal(ok.route.provider, "antigravity-cli");
});

test("every family wrote it -> waits with no family left; non-review roles ignore writerFamilies", () => {
  const all = roleSpawnProfile("Review", { writerFamilies: ["claude", "gemini", "opencode"] });
  assert.equal(all.profile, null);
  assert.equal(all.reviewWaits.kind, "capped");
  assert.deepEqual(all.reviewWaits.waitingOn, []);
  for (const role of ["Implement", "Lead", "Pre-check", "Work Order"]) {
    const a = roleSpawnProfile(role, {});
    const b = roleSpawnProfile(role, { writerFamilies: ["claude", "gemini"] });
    assert.deepEqual(b, a, role);
  }
});

// ---- spawn hook (agent-duties)

function withEnv(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-review-writer-"));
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
  const on = new Map();
  const server = {
    before: (name, fn) => {
      before.set(name, fn);
      return () => before.delete(name);
    },
    on: (name, fn) => {
      on.set(name, fn);
      return () => on.delete(name);
    },
  };
  const stop = createPlugin({ usageProviders: () => usage, cappedProviders, log: () => {} })(server);
  const spawn = async (config, extra = {}) => {
    const req = { config: { title: "Rev", cwd: CWD, ...config }, prompt: "review this diff", ...extra };
    return (await before.get("agent.create")({ request: req })) ?? req;
  };
  /** Hand the hook a Paseo client (as agent.created does live) whose agent list is `agents`. */
  const attachPaseo = async (agents) => {
    const paseo = {
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
        ref: () => ({ send: async () => {}, setLabels: async () => {}, archive: async () => {} }),
        get: async () => null,
        setLabels: async () => {},
      },
    };
    try {
      await on.get("agent.created")?.({ agent: { id: "rn-attach", labels: {}, cwd: "/tmp/none" } }, { paseo });
    } catch {
      // The attach agent itself is irrelevant; only the stored client matters.
    }
  };
  return { spawn, stop, attachPaseo };
}

const LABELS = (profile, extra = {}) => ({ team: "vibesquad", lane: "vibesquad", role: "worker", profile, ...extra });
const AGY_CAPPED = { "antigravity-cli": { capped: true }, opencode: { capped: true } };
// Role routes read caps from usage rows (cappedFamilies), the legacy path from the cap map: give both.
const AGY_CAPPED_USAGE = [
  { id: "antigravity-cli", status: "exhausted", usedPct: 100 },
  { id: "opencode", status: "exhausted", usedPct: 100 },
  { id: "claude", usedPct: 10 },
];

test(
  "hook: paseoApi null -> writer unknown -> today's chain (falls over to claude) + review-writer=unknown",
  withEnv(async () => {
    const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
    try {
      const out = await h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review") });
      // Today's failover: agy capped -> the Claude family (agy-claude on the agy runner, or direct claude).
      assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "claude", `${out.config.provider}/${out.config.model} ${out.labels[ROUTE_LABEL]}`);
      assert.match(out.labels[ROUTE_LABEL], / review-writer=unknown/);
      assert.doesNotMatch(out.labels[ROUTE_LABEL], /skip-writer-family/);
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "hook: stamped writer (label or env twin) + agy capped -> refused REVIEW_WAITS_WRITER_FAMILY",
  withEnv(async () => {
    const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
    try {
      for (const extra of [{ labels: LABELS("Review", { [WRITER_FAMILY_LABEL]: "claude" }) }, { labels: LABELS("Review"), env: { [WRITER_FAMILY_ENV]: "claude" } }]) {
        await assert.rejects(
          () => h.spawn({ provider: "antigravity-cli" }, extra),
          (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY" && /review waits: antigravity-cli capped/.test(e.message) && /writer=claude/.test(e.message),
        );
      }
      // Agy free: same stamp routes to Gemini and the metric names the skip.
      const h2 = harness();
      try {
        const ok = await h2.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review", { [WRITER_FAMILY_LABEL]: "claude" }) });
        assert.equal(ok.config.provider, "antigravity-cli");
        assert.match(String(ok.config.model), /^gemini/);
        assert.match(ok.labels[ROUTE_LABEL], /reason=skip-writer-family:claude /);
        assert.match(ok.labels[ROUTE_LABEL], / review-writer=label:claude/);
      } finally {
        h2.stop?.();
      }
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "hook: branch record via agent list (Claude implementer in the cwd worktree) + agy capped -> refused, never claude",
  withEnv(async () => {
    const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
    try {
      await h.attachPaseo([implRun("claude", "claude-sonnet-5-5"), reviewRun("antigravity-cli", "gemini-4-neon")]);
      await assert.rejects(
        () => h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review") }),
        (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY" && /writer=claude/.test(e.message),
      );
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "hook security: a forged writer label (gemini) on a Claude-written branch cannot route the review to claude",
  withEnv(async () => {
    const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
    try {
      await h.attachPaseo([implRun("claude", "claude-sonnet-5-5")]);
      for (const extra of [
        { labels: LABELS("Review", { [WRITER_FAMILY_LABEL]: "gemini", "vs.writer-source": "branch" }) },
        { labels: LABELS("Review", { writer: "gemini", branch: "some-other-unit" }) },
        { labels: LABELS("Review"), env: { [WRITER_FAMILY_ENV]: "gemini" } },
      ]) {
        let out = null;
        try {
          out = await h.spawn({ provider: "antigravity-cli" }, extra);
        } catch (e) {
          assert.equal(e.code, "REVIEW_WAITS_WRITER_FAMILY", e.message);
          continue;
        }
        assert.ok(!["claude", "agy-claude"].includes(out.config.provider) && !/^claude/.test(String(out.config.model)), `routed to ${out.config.provider}/${out.config.model}`);
      }
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "hook: pinned Review on the writer's family -> refused (pinned text)",
  withEnv(async () => {
    const h = harness();
    try {
      await assert.rejects(
        () =>
          h.spawn(
            { provider: "claude", model: "claude-sonnet-5-5" },
            { labels: LABELS("Review", { [WRITER_FAMILY_LABEL]: "claude", [ROUTE_OVERRIDE_LABEL]: "provider=claude" }) },
          ),
        (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY" && /pinned provider "claude" is the writer's own family/.test(e.message),
      );
    } finally {
      h.stop?.();
    }
  }),
);
