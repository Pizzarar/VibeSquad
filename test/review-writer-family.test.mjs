// idea-1517 (@per PLAN_PER_REVIEW_FAMILY_1206 V1): a Review spawn never routes into its writer's provider family.
// Claude-written + agy capped -> waits (never claude / agy-claude); Gemini-written + claude capped -> waits; writer unknown
// -> today's chain + review-writer=unknown; pins to the writer's family -> refused; caller labels cannot hide the writer.
// Temp homes only: never reads or writes the host's ~/.vibesquad.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ROUTE_LABEL, createPlugin } from "../server/hooks/agent-duties.ts";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import {
  WRITER_FAMILY_ENV,
  WRITER_FAMILY_LABEL,
  WRITER_SOURCE_ENV,
  WRITER_SOURCE_LABEL,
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

test("familyResetIso: cap entry and capped window bind (seconds or ISO); latest of them", () => {
  const iso = familyResetIso("antigravity-cli", {
    capMap: { "antigravity-cli": { capped: true, resetsAt: "2026-12-06T09:00:00Z" } },
    usageList: [{ id: "antigravity-cli", windows: [{ usedPct: 100, resetsAt: Date.parse("2026-12-06T11:00:00Z") / 1000 }] }],
  });
  assert.equal(iso, "2026-12-06T11:00:00.000Z");
  assert.equal(familyResetIso("claude", {}), "");
});

const NOW = Date.parse("2026-12-06T13:10:00Z");
const fiveH = { id: "5h", usedPct: 96, resetsAt: "2026-12-06T13:32:05Z" };
const weekly = { id: "weekly", usedPct: 51, resetsAt: "2026-12-12T22:32:05Z" };

test("familyResetIso: 5h capped + weekly not capped -> the 5h reset", () => {
  const iso = familyResetIso("antigravity-cli", { now: NOW, usageList: [{ id: "antigravity-cli", windows: [weekly, fiveH] }] });
  assert.equal(iso, "2026-12-06T13:32:05.000Z");
});

test("familyResetIso: both windows capped -> the later reset", () => {
  const iso = familyResetIso("antigravity-cli", {
    now: NOW,
    usageList: [{ id: "antigravity-cli", windows: [fiveH, { ...weekly, usedPct: 97 }] }],
  });
  assert.equal(iso, "2026-12-12T22:32:05.000Z");
});

test("familyResetIso: no window over the line -> the earliest future reset", () => {
  const iso = familyResetIso("antigravity-cli", {
    now: NOW,
    usageList: [{ id: "antigravity-cli", windows: [weekly, { ...fiveH, usedPct: 40 }, { id: "old", usedPct: 1, resetsAt: "2026-12-06T12:00:00Z" }] }],
  });
  assert.equal(iso, "2026-12-06T13:32:05.000Z");
});

test("familyResetIso: agy-claude line is 85 -> 88% weekly binds over a 40% 5h", () => {
  const iso = familyResetIso("agy-claude", {
    now: NOW,
    usageList: [{ id: "agy-claude", windows: [{ ...fiveH, usedPct: 40 }, { ...weekly, usedPct: 88 }] }],
  });
  assert.equal(iso, "2026-12-12T22:32:05.000Z");
});

test("familyResetIso: report.windows-shaped entry is read", () => {
  const iso = familyResetIso("antigravity-cli", {
    now: NOW,
    usageList: [{ id: "antigravity-cli", report: { windows: [weekly, fiveH] } }],
  });
  assert.equal(iso, "2026-12-06T13:32:05.000Z");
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
  return { spawn, stop, attachPaseo, hook: (req) => before.get("agent.create")({ request: req }) };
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

// ---- fix round rn-946125579299 (H1 final invariant, H2 title match, M3 legacy soft line, L4 stamp, L5 bare names)

test("L5: bare Claude names (fable, opus-5-5, sonnet-5-5-medium) are the claude family; lookalikes are not", () => {
  for (const id of ["fable", "fable-5", "opus-5-5", "sonnet-5-5-medium", "haiku"]) {
    assert.equal(reviewFamilyOf(id), "claude", id);
    assert.equal(reviewFamilyOf("", id), "claude", `model ${id}`);
    assert.equal(reviewFamilyOf("antigravity-cli", id), "claude", `agy ${id}`);
  }
  assert.deepEqual(explicitWriterFamilies({ writer: "fable" }), ["claude"]);
  for (const id of ["opusx", "fabled", "gemini-4-neon"]) assert.notEqual(reviewFamilyOf(id), "claude", id);
});

const REFUSED = (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY" && /writer=claude/.test(e.message);

test(
  "H1: profile-override / VS_PROFILE_OVERRIDE keeping a caller Claude provider on a Claude-written branch -> refused (final invariant)",
  withEnv(async () => {
    const h = harness();
    try {
      await h.attachPaseo([implRun("claude", "claude-sonnet-5-5")]);
      const cases = [
        // spawn_worker legacy name + provider pin + profile-override label (what tools.mjs hands the hook).
        [{ provider: "claude", model: "claude-sonnet-5-5" }, { labels: LABELS("Review - Gemini", { "profile-override": "1", "vs.provider-pin": "claude" }) }],
        // create_agent with the role name and a profile-override label.
        [{ provider: "claude", model: "claude-sonnet-5-5" }, { labels: LABELS("Review", { "profile-override": "1" }) }],
        // Paseo direct: env only (VS_PROFILE + VS_PROFILE_OVERRIDE), no labels.
        [{ provider: "claude", model: "claude-opus-5-5" }, { env: { VS_PROFILE: "Review", VS_PROFILE_OVERRIDE: "1" } }],
        [{ provider: "claude", model: "claude-opus-5-5" }, { env: { VS_PROFILE: "Review - Gemini", VS_PROFILE_OVERRIDE: "1" } }],
        // agy serving a Claude model is the claude family too.
        [{ provider: "antigravity-cli", model: "claude-sonnet-5-5" }, { labels: LABELS("Review", { "profile-override": "1" }) }],
      ];
      for (const [config, extra] of cases) {
        await assert.rejects(() => h.spawn(config, extra), REFUSED, JSON.stringify([config, extra]));
      }
      // Control: profile-override keeping a non-writer family (Gemini on agy) is allowed and kept.
      const ok = await h.spawn({ provider: "antigravity-cli", model: "gemini-4-neon" }, { labels: LABELS("Review", { "profile-override": "1" }) });
      assert.equal(reviewFamilyOf(ok.config.provider, ok.config.model), "gemini");
    } finally {
      h.stop?.();
    }
    // Gemini-written branch: the same Claude override is another family -> allowed.
    const h2 = harness();
    try {
      await h2.attachPaseo([implRun("antigravity-cli", "gemini-4-neon")]);
      const out = await h2.spawn({ provider: "claude", model: "claude-sonnet-5-5" }, { labels: LABELS("Review", { "profile-override": "1" }) });
      assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "claude");
    } finally {
      h2.stop?.();
    }
  }),
);

test(
  "H2: a title fuzzy-matched old review name (no profile label/env) resolves the writer and refuses the writer's family",
  withEnv(async () => {
    const h = harness();
    try {
      await h.attachPaseo([implRun("claude", "claude-sonnet-5-5")]);
      for (const title of ["Review - Sonnet · unit-rw-test", "Review - Gemini · unit-rw-test"]) {
        await assert.rejects(() => h.spawn({ title, provider: "claude", model: "claude-sonnet-5-5" }), REFUSED, title);
      }
      // A title match on a non-writer family still spawns.
      const ok = await h.spawn({ title: "Review - Gemini · unit-rw-test", provider: "antigravity-cli", model: "gemini-4-neon" });
      assert.equal(reviewFamilyOf(ok.config.provider, ok.config.model), "gemini");
    } finally {
      h.stop?.();
    }
  }),
);

const row = (id, usedPct) => ({ id, status: "ok", usedPct, remainingPct: 100 - usedPct });

test(
  "M3: legacy Review - Gemini on a Claude-written branch, agy past soft only -> stays on agy (no failover to Review - Sonnet, no wait)",
  withEnv(async () => {
    const usage = [row("antigravity-cli", 77), { id: "opencode", status: "exhausted", usedPct: 100 }, row("claude", 10)];
    const h = harness({ usage, cappedProviders: { opencode: { capped: true } } });
    try {
      await h.attachPaseo([implRun("claude", "claude-sonnet-5-5")]);
      const out = await h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review - Gemini") });
      assert.equal(out.config.provider, "antigravity-cli");
      assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "gemini", String(out.config.model));
      assert.notEqual(out.labels.profile, "Review - Sonnet");
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "M3: legacy Review - Gemini on a Claude-written branch, agy hard-capped + opencode capped -> waits naming antigravity-cli (never Review - Sonnet)",
  withEnv(async () => {
    const usage = [{ id: "antigravity-cli", status: "exhausted", usedPct: 100 }, { id: "opencode", status: "exhausted", usedPct: 100 }, row("claude", 10)];
    const h = harness({ usage, cappedProviders: { "antigravity-cli": { capped: true }, opencode: { capped: true } } });
    try {
      await h.attachPaseo([implRun("claude", "claude-sonnet-5-5")]);
      await assert.rejects(
        () => h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review - Gemini") }),
        (e) => REFUSED(e) && /review waits: [^;]*antigravity-cli capped/.test(e.message) && !/pinned provider/.test(e.message),
      );
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "M3: legacy Review - Sonnet: Claude-written + claude free -> refused (names the writer's family); claude hard-capped -> fails over to Gemini; Gemini-written -> Sonnet runs",
  withEnv(async () => {
    const h = harness();
    try {
      await h.attachPaseo([implRun("claude", "claude-sonnet-5-5")]);
      await assert.rejects(
        () => h.spawn({ provider: "claude", model: "claude-sonnet-5-5" }, { labels: LABELS("Review - Sonnet") }),
        (e) => REFUSED(e) && /pinned provider "Review - Sonnet" is the writer's own family/.test(e.message),
      );
    } finally {
      h.stop?.();
    }
    const usage = [{ id: "claude", status: "exhausted", usedPct: 100 }, row("antigravity-cli", 10), row("opencode", 10)];
    const h2 = harness({ usage, cappedProviders: { claude: { capped: true } } });
    try {
      await h2.attachPaseo([implRun("claude", "claude-sonnet-5-5")]);
      const out = await h2.spawn({ provider: "claude", model: "claude-sonnet-5-5" }, { labels: LABELS("Review - Sonnet") });
      assert.notEqual(reviewFamilyOf(out.config.provider, out.config.model), "claude", `${out.config.provider}/${out.config.model}`);
    } finally {
      h2.stop?.();
    }
    const h3 = harness();
    try {
      await h3.attachPaseo([implRun("antigravity-cli", "gemini-4-neon")]);
      const out = await h3.spawn({ provider: "claude", model: "claude-sonnet-5-5" }, { labels: LABELS("Review - Sonnet") });
      assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "claude");
      await assert.rejects(
        () => h3.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review - Gemini") }),
        (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY" && /writer=gemini/.test(e.message),
      );
    } finally {
      h3.stop?.();
    }
  }),
);

// spawn_worker (server/mcp/tools.mjs) -> the real spawn hook, as live: the backend's createAgent runs before(agent.create).
const SW_TEAMS = [{ id: "vibesquad", name: "VibeSquad", paths: ["VibeSquad"], lanes: [{ id: "vibesquad", name: "VibeSquad", paths: ["VibeSquad"] }] }];
function swCtx({ vsHome, hook = null }) {
  const creates = [];
  const fetches = [];
  let n = 0;
  const backend = {
    createAgent: async (req) => {
      const out = hook ? ((await hook(req)) ?? req) : req;
      creates.push(out);
      return { id: `rn-sw${++n}`, title: out.config.title };
    },
    sendAgentPrompt: async () => {},
    fetchAgents: async (opts) => {
      fetches.push(opts);
      return { entries: [] };
    },
  };
  const ctx = createContext({
    env: { VIBESQUAD_HOME: vsHome },
    ...verifiedIdentity({ agentId: "rn-lead1", team: "vibesquad", lane: "vibesquad", role: "lead" }, { backend, teams: SW_TEAMS }),
    cwd: CWD,
    teams: SW_TEAMS,
    loadProfiles: async () => DEFAULT_PACK_PROFILES,
    readCaps: async () => ({}),
    withBackend: async (_o, fn) => fn(backend),
    findLiveLeads: async () => [],
    writeLog: async () => {},
  });
  return { ctx, creates, fetches };
}

test(
  "spawn_worker: Review forwards only explicit writer labels (stamp + env), strips forged stamps, no archived-roster fetch (L4)",
  withEnv(async ({ vsHome }) => {
    // Explicit writer label -> stamped label + env twin, source=label.
    {
      const { ctx, creates, fetches } = swCtx({ vsHome });
      await callTool(ctx, "spawn_worker", { title: "Rev a", profile: "Review", prompt: "review", cwd: CWD, labels: { writer: "fable" } });
      const req = creates[0];
      assert.equal(req.labels[WRITER_FAMILY_LABEL], "claude");
      assert.equal(req.labels[WRITER_SOURCE_LABEL], "label");
      assert.equal(req.env[WRITER_FAMILY_ENV], "claude");
      assert.equal(req.env[WRITER_SOURCE_ENV], "label");
      assert.ok(!fetches.some((f) => f?.filter?.includeArchived), `archived roster fetched: ${JSON.stringify(fetches)}`);
    }
    // No writer label: no stamp, and a forged vs.writer-source is stripped.
    {
      const { ctx, creates } = swCtx({ vsHome });
      await callTool(ctx, "spawn_worker", { title: "Rev b", profile: "Review", prompt: "review", cwd: CWD, labels: { [WRITER_SOURCE_LABEL]: "branch" } });
      assert.equal(creates[0].labels[WRITER_FAMILY_LABEL], undefined);
      assert.equal(creates[0].labels[WRITER_SOURCE_LABEL], undefined);
      assert.equal(creates[0].env[WRITER_FAMILY_ENV], undefined);
    }
    // Non-Review spawn: any writer stamp is stripped.
    {
      const { ctx, creates } = swCtx({ vsHome });
      await callTool(ctx, "spawn_worker", { title: "Impl", profile: "Pre-check", prompt: "check", cwd: CWD, labels: { [WRITER_FAMILY_LABEL]: "claude", [WRITER_SOURCE_LABEL]: "label" } });
      assert.equal(creates[0].labels[WRITER_FAMILY_LABEL], undefined);
      assert.equal(creates[0].labels[WRITER_SOURCE_LABEL], undefined);
      assert.equal(creates[0].env[WRITER_FAMILY_ENV], undefined);
    }
  }),
);

test(
  "H1 end to end: spawn_worker legacy Review - Gemini + provider claude + profile-override on a Claude-written branch -> refused by the hook",
  withEnv(async ({ vsHome }) => {
    const h = harness();
    try {
      await h.attachPaseo([implRun("claude", "claude-sonnet-5-5")]);
      const { ctx, creates } = swCtx({ vsHome, hook: h.hook });
      await assert.rejects(
        () =>
          callTool(ctx, "spawn_worker", {
            title: "Rev pin",
            profile: "Review - Gemini",
            provider: "claude",
            model: "claude-sonnet-5-5",
            prompt: "review",
            cwd: CWD,
            labels: { "profile-override": "1" },
          }),
        REFUSED,
      );
      await assert.rejects(
        () => callTool(ctx, "spawn_worker", { title: "Rev role", profile: "Review", provider: "claude", model: "claude-sonnet-5-5", prompt: "review", cwd: CWD, labels: { "profile-override": "1" } }),
        REFUSED,
      );
      assert.equal(creates.length, 0);
    } finally {
      h.stop?.();
    }
  }),
);

// ---- idea-1782 / idea-1785 (@bug): the hook judges writers from git commits + runner logs (temp repo, temp runner home)

const EV_UNIT = "unit-rw-ev";
const EV_T0 = Date.parse("2026-12-06T12:00:00Z");
const EV_MIN = 60 * 1000;
function evGit(cwd, args, ms) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  if (ms !== undefined) env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `@${Math.floor(ms / 1000)} +0000`;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=master", ...args], { cwd, env, encoding: "utf8" }).trim();
}
function evCommit(cwd, name, ms) {
  writeFileSync(join(cwd, name), `${name}\n`);
  evGit(cwd, ["add", name]);
  evGit(cwd, ["commit", "-q", "-m", name], ms);
  return evGit(cwd, ["rev-parse", "HEAD"]);
}
/** A Gemini run (closed) then a Claude run on EV_UNIT; `geminiCommits` = Gemini committed its edit, `geminiLeftEdit` = an uncommitted edit after. */
function evFixture({ dir, vsHome }, { geminiCommits = false, geminiLeftEdit = false } = {}) {
  const repo = join(dir, "worktrees", EV_UNIT);
  mkdirSync(repo, { recursive: true });
  evGit(repo, ["init", "-q"]);
  evCommit(repo, "root.txt", EV_T0 - 60 * EV_MIN);
  evGit(repo, ["checkout", "-q", "-b", EV_UNIT]);
  const geminiSha = geminiCommits ? evCommit(repo, "gemini.txt", EV_T0 + 5 * EV_MIN) : "";
  evCommit(repo, "claude.txt", EV_T0 + 30 * EV_MIN);
  const agentsDir = join(vsHome, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  const log = (id, lines) => writeFileSync(join(agentsDir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
  log("rn-ev-gemini", [
    { ts: EV_T0, type: "created", cwd: repo },
    { ts: EV_T0 + EV_MIN, type: "tool", phase: "call", kind: "execute", name: "git status", command: "git status --short" },
    ...(geminiCommits ? [{ ts: EV_T0 + 4 * EV_MIN, type: "tool", phase: "call", kind: "edit", name: "File gemini.txt" }, { ts: EV_T0 + 5 * EV_MIN, type: "tool", phase: "call", kind: "execute", name: "git commit", command: "git commit -am g" }] : []),
    ...(geminiLeftEdit ? [{ ts: EV_T0 + 8 * EV_MIN, type: "tool", phase: "call", kind: "edit", name: "File claude.txt" }] : []),
    { ts: EV_T0 + 10 * EV_MIN, type: "turn_done" },
  ]);
  log("rn-ev-claude", [
    { ts: EV_T0 + 20 * EV_MIN, type: "created", cwd: repo },
    { ts: EV_T0 + 25 * EV_MIN, type: "tool", phase: "call", name: "Edit", input: { file_path: join(repo, "claude.txt") } },
    { ts: EV_T0 + 30 * EV_MIN, type: "tool", phase: "call", name: "Bash", input: { command: "git commit -am c" } },
    { ts: EV_T0 + 31 * EV_MIN, type: "turn_done" },
  ]);
  const agents = [
    { ...implRun("antigravity-cli", "gemini-4-neon"), id: "rn-ev-gemini", cwd: repo, status: "closed" },
    { ...implRun("claude", "claude-sonnet-5-5"), id: "rn-ev-claude", cwd: repo, status: "idle" },
  ];
  return { repo, agents, geminiSha };
}
const OPENCODE_CAPPED = { usage: [{ id: "opencode", status: "exhausted", usedPct: 100 }, row("antigravity-cli", 10), row("claude", 10)], cappedProviders: { opencode: { capped: true } } };

test(
  "1782 hook: a Gemini run that only read the branch is not a writer -> Review routes to Gemini (was: both families wrote it -> waits)",
  withEnv(async (env) => {
    const { repo, agents } = evFixture(env);
    const h = harness(OPENCODE_CAPPED);
    try {
      await h.attachPaseo(agents);
      const out = await h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review") });
      assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "gemini", `${out.config.provider}/${out.config.model}`);
      assert.match(out.labels[ROUTE_LABEL], /reason=skip-writer-family:claude /);
      // A Claude pin is still the writer's family: refused.
      await assert.rejects(() => h.spawn({ provider: "claude", model: "claude-sonnet-5-5", cwd: repo }, { labels: LABELS("Review", { [ROUTE_OVERRIDE_LABEL]: "provider=claude" }) }), (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY");
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "1782 hook fail-closed: the Gemini run left an uncommitted edit -> both families wrote it -> waits; a forged writer label cannot clear it",
  withEnv(async (env) => {
    const { repo, agents } = evFixture(env, { geminiLeftEdit: true });
    const h = harness(OPENCODE_CAPPED);
    try {
      await h.attachPaseo(agents);
      for (const labels of [LABELS("Review"), LABELS("Review", { [WRITER_FAMILY_LABEL]: "claude" }), LABELS("Review", { writer: "claude", "review-base": EV_UNIT })]) {
        await assert.rejects(() => h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels }), (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY", JSON.stringify(labels));
      }
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "1785 hook: review-base past Gemini's commit scopes a delta re-review to Claude's commits -> Gemini may review; no base -> waits",
  withEnv(async (env) => {
    const { repo, agents, geminiSha } = evFixture(env, { geminiCommits: true });
    const h = harness(OPENCODE_CAPPED);
    try {
      await h.attachPaseo(agents);
      await assert.rejects(() => h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review") }), (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY");
      for (const key of ["review-base", "reviewBase", "review-range", "reviewRange"]) {
        const value = key.endsWith("ange") ? `${geminiSha.slice(0, 10)}..HEAD` : geminiSha;
        const out = await h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review", { [key]: value }) });
        assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "gemini", key);
      }
      // A base that is not an ancestor of the tip (unknown ref) = whole branch: still waits.
      await assert.rejects(() => h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review", { "review-base": "no-such-ref" }) }), (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY");
    } finally {
      h.stop?.();
    }
  }),
);
