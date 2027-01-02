// idea-1517 (@per PLAN_PER_REVIEW_FAMILY_1206 V1): a Review spawn never routes into its writer's provider family.
// Claude-written + agy capped -> waits (never claude / agy-claude); Gemini-written + claude capped -> waits; writer unknown
// -> refused at admission; pins to the writer's family -> refused; caller labels cannot hide the writer.
// Temp homes only: never reads or writes the host's ~/.vibesquad.
import "./setup/hermetic.mjs";
import { inspectSpawn, routingFixture } from "./fixtures/inspect-spawn.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordVerdict } from "./helpers/recorded-verdict.mjs";
import { readEarnedTrust } from "../server/earned-trust.mjs";
import { attestedVerdict, evaluateVerdictGate, GATE_EXIT } from "../server/verdict.mjs";
import { RunnerBackend, toAgent } from "../server/backend/runner-backend.mjs";
import { appendVsLogEntry } from "../server/brainstorm.mjs";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { ROUTE_LABEL, createPlugin } from "../server/hooks/agent-duties.ts";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { saveRoles } from "../server/roles-api.mjs";
import {
  CLAUDE_CROSS_LABEL,
  WRITER_FAMILY_ENV,
  WRITER_FAMILY_LABEL,
  WRITER_SOURCE_ENV,
  WRITER_SOURCE_LABEL,
  claudeCrossLabelText,
  claudeCrossMetricText,
  claudeCrossSpotCheckText,
  claudeCrossVerdict,
  claudeModelKeyOf,
  explicitWriterFamilies,
  invalidWriterTokens,
  readWriterValue,
  writerStampOf,
  familyResetIso,
  familyReviewLines,
  formatReviewWaits,
  splitReviewWaits,
  parseClaudeCrossLabel,
  parseWriterFamilies,
  resolveWriterFamilies,
  reviewBranchesOf,
  reviewFamilyOf,
  routeFamiliesOf,
  worktreeNameOfCwd,
  writerFamiliesFromAgents,
  writerFamiliesOfRun,
  writerRunsByEvidence,
} from "../server/review-writer.mjs";
import { GROK_SUB_POOL, isRegionGated, modelRows, OPENCODE_GO_POOL, ROUTE_POOLS } from "../server/provider-registry.mjs";
import { reviewFamiliesOfRoute } from "../server/review-rule.mjs";
import { defaultGit, loadRangeWriterFamilies, sameRepoAsRuns } from "../server/review-writer-evidence.mjs";
import { verifyReview } from "../server/review-risk.mjs";
import { ROUTE_OVERRIDE_LABEL, cappedFamilies, reviewRouteAvailability, roleSpawnProfile, routeMetricText } from "../server/spawn-route.mjs";

const UNIT = "unit-rw-test";
const CWD = `/home/u/.vibesquad/worktrees/VibeSquad/${UNIT}`;
const CLAUDE_REVIEW_CAPS = ["antigravity-cli", OPENCODE_GO_POOL, "codex", GROK_SUB_POOL];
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

/** resolveWriterFamilies' family fields only (idea-1798 adds writerModels / writerModelsKnown / tips, asserted separately). */
const core = ({ writerModels, records, writerModelsKnown, tips, tipBranch, ...rest }) => rest;

// ---- pure helpers

test("review line eligibility canonicalizes the family before applying tier-A restrictions", () => {
  assert.deepEqual(familyReviewLines(" CLAUDE ", "normal"), ["sonnet", "haiku"]);
  assert.deepEqual(familyReviewLines(" CLAUDE ", "tierA-invariant"), ["opus", "sonnet"]);
});

test("reviewFamilyOf maps providers, route families and model ids to review families", () => {
  assert.equal(reviewFamilyOf("claude"), "claude");
  assert.equal(reviewFamilyOf("claude", "claude-opus-5-5"), "claude");
  assert.equal(reviewFamilyOf("agy-claude"), "claude");
  assert.equal(reviewFamilyOf("antigravity-cli", "claude-sonnet-5-5-medium"), "claude");
  assert.equal(reviewFamilyOf("antigravity-cli", "claude-fable-5-2"), "claude");
  assert.equal(reviewFamilyOf("antigravity-cli", "gemini-4-neon"), "gemini");
  assert.equal(reviewFamilyOf("antigravity-cli"), "gemini");
  assert.equal(reviewFamilyOf("gemini"), "gemini");
  // B1 (PLAN_MODEL_AGNOSTIC_1211 Decided): DeepSeek's review family is `deepseek`; the old `opencode` string is its alias.
  assert.equal(reviewFamilyOf("opencode", "deepseek/deepseek-v4-pro"), "deepseek");
  assert.equal(reviewFamilyOf("deepseek"), "deepseek");
  assert.equal(reviewFamilyOf("", "claude-haiku-5-5"), "claude");
  assert.equal(reviewFamilyOf("claude-sonnet-5-5"), "claude");
  assert.equal(reviewFamilyOf("antigravity-cli", "gpt-6"), "codex", "a GPT id on agy is codex by lineage (agy-gpt-codex-family)");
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

test("idea-2471: an alias-prefixed writer id (agy/gpt-6.2-sol) names the model's family, never the CLI's default", () => {
  // Root cause (L2): review-writer's head strip only recognized provider IDS, so "agy/" and "antigravity/" (registry
  // routeNames, not ids) were left on the id: the pair fell to the provider's default family (gemini) and the r4 guard
  // refused the token -> a real agy GPT writer read as unknown/invalid. Registry-driven now (providerOfAlias).
  assert.equal(reviewFamilyOf("agy/gpt-6.2-sol"), "codex");
  assert.equal(reviewFamilyOf("antigravity/gpt-6.2-sol"), "codex");
  assert.equal(reviewFamilyOf("antigravity-cli/gpt-6.2-sol"), "codex", "the id spelling keeps working");
  assert.equal(reviewFamilyOf("agy/gemini-4-neon"), "gemini");
  assert.equal(reviewFamilyOf("antigravity/gemini-4-neon"), "gemini");
  // A writer label naming the writer that way is valid and excludes the model's family from the Review chain.
  assert.deepEqual(readWriterValue("agy/gpt-6.2-sol"), { families: ["codex"], invalid: [] });
  assert.deepEqual(parseWriterFamilies("agy/gpt-6.2-sol"), ["codex"]);
  assert.deepEqual(invalidWriterTokens({ writer: "agy/gpt-6.2-sol" }), [], "no longer an invalid token");
  assert.deepEqual(explicitWriterFamilies({ writerFamily: "agy/gpt-6.2-sol" }), ["codex"]);
  // The run form (familyOfRun) reads the same provider string.
  const w = writerFamiliesOfRun({ provider: "agy/gpt-6.2-sol", model: "" });
  assert.deepEqual(w.families, ["codex"]);
  assert.equal(w.unresolved, false);
  // A bare alias still reads as the provider's own family (gemini), and a two-family id still refuses (r4).
  assert.equal(reviewFamilyOf("agy"), "gemini");
  assert.equal(reviewFamilyOf("antigravity-cli/claude-gpt"), "");
  // r5 (rn-165ac79591d4 M1): the routeName "gemini" spells a family, so it is not a neutral head over another family's
  // leaf: the r4 whole-id guard refuses the two-family token instead of silently dropping "gemini/" (was: the leaf's family).
  assert.equal(reviewFamilyOf("gemini/gpt-6.2-sol"), "");
  assert.equal(reviewFamilyOf("gemini/claude-opus-5-5"), "");
  assert.equal(reviewFamilyOf("gemini/gemini-4-neon"), "gemini", "an own-family head still strips");
});

test("formatReviewWaits: capped text names family + reset + retry hint; pinned text; no-family text", () => {
  const t = formatReviewWaits({
    writer: ["claude"],
    waitingOn: ["antigravity-cli", "opencode"],
    resets: { "antigravity-cli": "2026-12-06T10:00:00.000Z" },
  });
  assert.match(t, /^review waits: antigravity-cli capped until 2026-12-06T10:00:00\.000Z, opencode capped \(no reset time known\);/);
  assert.match(t, /the same family reviews its own work only when every other review family is capped \(writer=claude;/);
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
  assert.deepEqual(writerFamiliesFromAgents(UNIT, [{ ...implRun("opencode", "deepseek/deepseek-v4-pro", { unit: UNIT }), cwd: "/x" }]), ["deepseek"]);
  assert.deepEqual(writerFamiliesFromAgents("", agents), []);
});

test("resolveWriterFamilies: branch record from cwd; unknown when nothing matches; agents() not needed without a branch", async () => {
  const agents = [implRun("claude", "claude-opus-5-5")];
  assert.deepEqual(core(await resolveWriterFamilies({ labels: {}, cwd: CWD, agents })), { families: ["claude"], source: "branch", branch: UNIT });
  assert.deepEqual(core(await resolveWriterFamilies({ labels: {}, cwd: CWD, agents: [] })), { families: [], source: "unknown", branch: UNIT });
  let called = 0;
  const r = await resolveWriterFamilies({ labels: {}, cwd: "/home/u/projects/VibeSquad", agents: () => (called++, agents) });
  assert.deepEqual(core(r), { families: [], source: "unknown", branch: "" });
  assert.equal(called, 0);
  // A throwing agent list degrades to unknown, never throws.
  const bad = await resolveWriterFamilies({ labels: {}, cwd: CWD, agents: async () => { throw new Error("down"); } });
  assert.equal(bad.source, "unknown");
  // Explicit label alone (no branch known).
  assert.deepEqual(core(await resolveWriterFamilies({ labels: { writer: "gemini" }, cwd: "", agents: [] })), { families: ["gemini"], source: "label", branch: "" });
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
  const hit = roleSpawnProfile("Review", { writerFamilies: moved.families, caps: CLAUDE_REVIEW_CAPS });
  assert.ok(hit?.reviewWaits, "waits");
  assert.equal(isClaudeRoute(hit) && !hit.reviewWaits, false);
});

// ---- roleSpawnProfile

test("Tier A Review shows a reset only for the hard-capped independent pool", () => {
  const hit = roleSpawnProfile("Review", {
    stakes: "tierA-invariant",
    writerFamilies: ["claude", "codex", "grok"],
    caps: ["antigravity-cli"],
  });
  assert.equal(hit.route.spill.exclusions[OPENCODE_GO_POOL], "inactive-or-role-tier");
  assert.deepEqual(hit.reviewWaits.waitingOn, ["antigravity-cli"]);
  const reset = "2026-12-06T13:32:05.000Z";
  const otherReset = "2026-12-06T13:14:00.000Z";
  const text = formatReviewWaits({
    ...hit.reviewWaits,
    independent: true,
    resets: { "antigravity-cli": reset, [OPENCODE_GO_POOL]: otherReset },
  });
  assert.ok(text.includes(`antigravity-cli capped until ${reset}`));
  assert.ok(text.includes(`${OPENCODE_GO_POOL}: no active rung for this review role and tier`));
  assert.ok(text.endsWith(`retry the Review spawn after ${reset}.`));
  assert.ok(!text.includes(otherReset));
});

test("Tier A Review with only a structural exclusion gives no cap retry hint", () => {
  const { reviewWaits } = roleSpawnProfile("Review", {
    stakes: "tierA-invariant",
    writerFamilies: ["claude", "codex", "gemini", "grok"],
  });
  assert.equal(reviewWaits.kind, "ineligible");
  assert.deepEqual(reviewWaits.waitingOn, []);
  const text = formatReviewWaits({ ...reviewWaits, independent: true });
  assert.ok(text.includes(`${OPENCODE_GO_POOL}: no active rung for this review role and tier`));
  assert.doesNotMatch(text, /capped|cap clears/);
});

test("Claude-written + agy and Codex capped -> reviewWaits; no claude / agy-claude route", () => {
  const hit = roleSpawnProfile("Review", { writerFamilies: ["claude"], caps: CLAUDE_REVIEW_CAPS });
  assert.ok(hit.reviewWaits, "must wait");
  assert.equal(hit.reviewWaits.kind, "capped");
  assert.deepEqual(hit.reviewWaits.writer, ["claude"]);
  assert.deepEqual(hit.reviewWaits.waitingOn, CLAUDE_REVIEW_CAPS);
  assert.ok(!CLAUDE_FAMS.has(hit.route.provider), `route ${hit.route.provider}`);
  assert.equal(hit.route.writerSkip, "claude");
  // Same with agy-claude capped too (as at the 85% pool line): still never claude.
  const hit2 = roleSpawnProfile("Review", { writerFamilies: ["claude"], caps: [...CLAUDE_REVIEW_CAPS, "agy-claude"] });
  assert.ok(hit2.reviewWaits);
  assert.ok(!CLAUDE_FAMS.has(hit2.route.provider));
  // Control: without the writer family, today's chain falls over to claude.
  const today = roleSpawnProfile("Review", { caps: CLAUDE_REVIEW_CAPS });
  assert.equal(today.reviewWaits, undefined);
});

test("Claude-written + agy capped routes to Go ahead of inactive DeepSeek", () => {
  const hit = roleSpawnProfile("Review", { writerFamilies: ["claude"], caps: ["antigravity-cli"] });
  assert.equal(hit.route.provider, OPENCODE_GO_POOL);
  assert.notEqual(hit.route.provider, "opencode");
});

test("Gemini-written + claude and agy-claude and codex capped -> waits (never Gemini)", () => {
  const hit = roleSpawnProfile("Review", { writerFamilies: ["gemini"], caps: ["claude", "agy-claude", "codex", OPENCODE_GO_POOL, GROK_SUB_POOL] });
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
  // Past the agy soft line only (not capped): Go takes it, never claude.
  const soft = roleSpawnProfile("Review", { writerFamilies: ["claude"], softCaps: ["antigravity-cli"], caps: ["opencode"] });
  assert.equal(soft.reviewWaits, undefined);
  assert.equal(soft.route.provider, OPENCODE_GO_POOL);
  // A prefer naming the writer's family cannot pull it back in.
  const pref = roleSpawnProfile("Review", { writerFamilies: ["claude"], prefer: "claude" });
  assert.equal(pref.route.provider, "antigravity-cli");
});

test("ladder previews without a writer keep the chain, unresolved admission waits", () => {
  const cases = [{}, { caps: ["antigravity-cli"] }, { caps: ["antigravity-cli", "opencode"] }, { softCaps: ["antigravity-cli"] }, { stakes: "tierA-security" }];
  for (const c of cases) {
    const a = roleSpawnProfile("Review", c);
    const b = roleSpawnProfile("Review", { ...c, writerFamilies: [] });
    assert.deepEqual(b, a, JSON.stringify(c));
    assert.equal(b.reviewWaits, undefined);
    assert.equal(b.route.writerSkip, undefined);
    assert.equal(roleSpawnProfile("Review", { ...c, writerFamilies: [], writersUnresolved: true }).reviewWaits.kind, "unknown");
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
  for (const override of [{ provider: "claude" }, { model: "claude-sonnet-5-5" }, { provider: "claude", model: "sonnet" }]) {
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
  const all = roleSpawnProfile("Review", { writerFamilies: ["claude", "gemini", "codex", "grok", ...reviewFamiliesOfRoute(OPENCODE_GO_POOL)] });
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

function harness({ plugin = createPlugin, usage = [], cappedProviders = {}, queueInboxCard, dispatchSlots, capGo = true } = {}) {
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
  // These hook cases exercise the original writer families and their cross-line fallback.
  const stop = plugin({
    dispatchSlots,
    usageProviders: () => capGo ? [...usage, { id: OPENCODE_GO_POOL, status: "exhausted", usedPct: 100 }] : usage,
    cappedProviders: capGo ? { [OPENCODE_GO_POOL]: { capped: true }, ...cappedProviders } : cappedProviders,
    log: () => {},
    ...(queueInboxCard ? { queueInboxCard } : {}),
  })(server);
  let paseoClient = null;
  const spawn = async (config, extra = {}) => {
    const req = { config: { title: "Rev", cwd: CWD, ...config }, prompt: "review this diff", ...extra };
    return inspectSpawn(routingFixture(before.get("agent.create")), req);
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
    paseoClient = paseo;
    try {
      await on.get("agent.created")?.({ agent: { id: "rn-attach", labels: {}, cwd: "/tmp/none" } }, { paseo });
    } catch {
      // The attach agent itself is irrelevant; only the stored client matters.
    }
  };
  /** idea-1798: fire agent.created for a spawned agent (the reviewer now has an id). */
  const created = (agent) => on.get("agent.created")?.({ agent }, { paseo: paseoClient });
  return { spawn, stop, attachPaseo, created, before: before.get("agent.create"), hook: (req) => routingFixture(before.get("agent.create"))({ request: req }) };
}

const LABELS = (profile, extra = {}) => ({ team: "vibesquad", lane: "vibesquad", role: "worker", profile, ...extra });
const AGY_CAPPED = { "antigravity-cli": { capped: true }, codex: { capped: true }, [GROK_SUB_POOL]: { capped: true } };
// Role routes read caps from usage rows (cappedFamilies), the legacy path from the cap map: give both.
const AGY_CAPPED_USAGE = [
  { id: "antigravity-cli", status: "exhausted", usedPct: 100 },
  { id: "codex", status: "exhausted", usedPct: 100 },
  { id: "claude", usedPct: 10 },
];

test(
  "2802: unknown writer refuses role, legacy and pinned reviews without a usable range",
  withEnv(async env => {
    const { repo } = evFixture(env);
    const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
    try {
      for (const labels of [
        LABELS("Review"), LABELS("Review - Sonnet"), LABELS("UX Review"),
        LABELS("Review", { reviewRange: "master..HEAD" }),
        LABELS("Review", { reviewRange: "bad..--all" }),
        LABELS("Review", { [ROUTE_OVERRIDE_LABEL]: "provider=claude", reviewRange: "master..HEAD" }),
      ]) {
        await assert.rejects(() => h.spawn({ provider: "claude", cwd: repo }, { labels }),
          e => UNKNOWN_WRITER(e) && e.spawnRefused && /Relabel the writer run/.test(e.message));
      }
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "hook: stamped writer (label or env twin) + agy and codex capped -> idea-2217 Claude self-review (models unknown)",
  withEnv(async () => {
    const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
    try {
      for (const extra of [{ labels: LABELS("Review", { [WRITER_FAMILY_LABEL]: "claude" }) }, { labels: LABELS("Review"), env: { [WRITER_FAMILY_ENV]: "claude" } }]) {
        const out = await h.spawn({ provider: "antigravity-cli" }, extra);
        assert.equal(out.config.provider, "claude");
        assert.match(String(out.labels[CLAUDE_CROSS_LABEL]), / mode=self /);
      }
      // With Gemini capped but Codex available, Sol reviews before any self-review.
      const h3 = harness({ usage: [{ id: "antigravity-cli", status: "exhausted", usedPct: 100 }, { id: "claude", usedPct: 10 }], cappedProviders: { "antigravity-cli": { capped: true } } });
      try {
        const o = await h3.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review", { [WRITER_FAMILY_LABEL]: "claude" }) });
        assert.equal(reviewFamilyOf(o.config.provider, o.config.model), "codex");
        assert.equal(o.labels[CLAUDE_CROSS_LABEL], undefined);
      } finally {
        h3.stop?.();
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
  "hook: branch record via agent list (Opus+Sonnet or unknown-model Claude implementers) + agy and codex capped -> normal self-review, Tier A waits",
  withEnv(async () => {
    // No git evidence here, so the writer models are unknown: idea-2217 lets a Claude line review (mode=self), preferring
    // a line no recorded writer used (Haiku for Sonnet+unknown; rn-db2035b45de2 M2: Haiku for Opus+Sonnet+unknown at normal
    // stakes, since a recorded writer line yields to the free line), Tier A requires an independent family.
    for (const [writers, line, stakes] of [
      [[implRun("claude", "claude-sonnet-5-5"), implRun("claude", "claude-opus-5-5")], "haiku", undefined],
      [[implRun("claude", "claude-sonnet-5-5"), implRun("claude", "claude-opus-5-5")], "opus", "tierA-security"],
      [[implRun("claude", "claude-sonnet-5-5"), { ...implRun("claude", ""), id: "rn-claude-nomodel" }], "haiku", undefined],
    ]) {
      const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
      try {
        await h.attachPaseo([...writers, reviewRun("antigravity-cli", "gemini-4-neon")]);
        if (stakes) {
          await assert.rejects(() => h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review", { stakes }) }), REFUSED);
          continue;
        }
        const out = await h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review", stakes ? { stakes } : {}) });
        const why = writers.map((w) => w.model || "?").join("+");
        assert.equal(out.config.provider, "claude", why);
        assert.match(String(out.labels[CLAUDE_CROSS_LABEL]), new RegExp(`^reviewer=${line} mode=self `), why);
      } finally {
        h.stop?.();
      }
    }
  }),
);

test(
  "hook security: a forged writer label (gemini) on a Claude-written branch cannot route the review to claude",
  withEnv(async () => {
    // idea-1798: a Sonnet-written branch may get an Opus claude-cross reviewer, never a Sonnet one. idea-2217: with no git
    // evidence the models are unknown, so an Opus+Sonnet-written branch gets a self-review (mode=self). The forged gemini
    // label changes neither.
    for (const [writers, never, mode] of [
      [[implRun("claude", "claude-sonnet-5-5")], /sonnet/, "self"],
      // rn-db2035b45de2 M2: the recorded writer lines yield to the free line (Haiku at normal stakes).
      [[implRun("claude", "claude-sonnet-5-5"), implRun("claude", "claude-opus-5-5")], /opus|sonnet/, "self"],
    ]) {
      const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
      try {
        await h.attachPaseo(writers);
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
          const fam = reviewFamilyOf(out.config.provider, out.config.model);
          assert.ok(fam !== "claude" || !never.test(String(out.config.model)), `routed to ${out.config.provider}/${out.config.model}`);
          if (fam === "claude") assert.match(String(out.labels["vs.claude-cross"]), new RegExp(` mode=${mode} `), "a Claude reviewer here is only ever a claude-cross grant");
        }
      } finally {
        h.stop?.();
      }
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

test("final admission crosses model spelling with role identity and profile key", withEnv(async () => {
  const pool = OPENCODE_GO_POOL;
  const { runner, modelPrefix } = ROUTE_POOLS[pool];
  const rows = modelRows().filter(r => r.pool === pool);
  const reviewers = rows.filter(r => r.status === "active" && r.bestRoles.some(b => b.role === "review"));
  assert.equal(reviewers.length, 2);
  const gated = rows.find(isRegionGated);
  const bare = modelPrefix.slice(0, -1);
  const forms = [
    ...reviewers.flatMap(row => [
      { model: modelPrefix + row.family, row },
      { model: row.id, row },
    ]),
    { model: bare, row: rows.find(row => !isRegionGated(row)) },
    { model: gated.id, row: gated },
  ];
  const h = harness({ capGo: false });
  try {
    for (const { model, row } of forms) {
      const other = reviewers.find(r => r.family !== row.family);
      for (const role of ["worker", "lead", "brainstorm"]) {
        for (const profile of ["Implement", "Review", "UX Review"]) {
          const at = [model, role, profile].join(" / ");
          const spawn = writer => h.spawn({ provider: runner, model }, {
            labels: LABELS(profile, {
              role, "profile-override": "1", [WRITER_FAMILY_LABEL]: writer,
              // A prefilled UX model reaches final admission without an earlier explicit-pin refusal.
              ...(profile === "UX Review" ? { "vs.profile-derived": "model" } : {}),
            }),
          });
          if (isRegionGated(row)) {
            await assert.rejects(spawn(other.family), { code: "NO_ELIGIBLE_POOL", reason: "region-blocked", spawnRefused: true }, at);
          } else if (model === bare) {
            await assert.rejects(spawn(other.family), { code: "NO_ELIGIBLE_POOL", spawnRefused: true }, at);
          } else if (role !== "worker" || profile === "UX Review") {
            const expected = { code: "NO_ELIGIBLE_POOL", spawnRefused: true };
            if (role !== "worker") expected.role = role;
            await assert.rejects(spawn(other.family), expected, at);
          } else {
            const out = await spawn(other.family);
            assert.equal(out.config.model, row.id, at);
            assert.equal(reviewFamilyOf(out.config.provider, out.config.model), row.family, at);
          }
          if (profile === "Review" && model !== bare && row.status === "active") {
            await assert.rejects(spawn(row.family), { code: "REVIEW_WAITS_WRITER_FAMILY", spawnRefused: true }, at);
          }
        }
      }
    }
  } finally { h.stop(); }
}));

test("route override enforces review admission for abbreviated and canonical model IDs", withEnv(async () => {
  const pool = OPENCODE_GO_POOL;
  const { runner, modelPrefix } = ROUTE_POOLS[pool];
  const reviewers = modelRows().filter(r => r.pool === pool && r.status === "active" && r.bestRoles.some(b => b.role === "review"));
  assert.equal(reviewers.length, 2);
  const h = harness({ capGo: false });
  try {
    for (const row of reviewers) {
      for (const model of [modelPrefix + row.family, row.id]) {
        const spawn = (writer, role = "worker") => h.spawn({ provider: runner }, {
          labels: LABELS("Review", {
            role, [WRITER_FAMILY_LABEL]: writer, [ROUTE_OVERRIDE_LABEL]: `provider=${runner} model=${model}`,
          }),
        });
        const out = await spawn("glm");
        assert.equal(out.config.model, row.id, model);
        assert.equal(reviewFamilyOf(out.config.provider, out.config.model), row.family, model);
        await assert.rejects(spawn(row.family), { code: "REVIEW_WAITS_WRITER_FAMILY", spawnRefused: true }, model);
        for (const role of ["lead", "brainstorm"]) {
          await assert.rejects(spawn("glm", role), { code: "NO_ELIGIBLE_POOL", spawnRefused: true, role }, `${model} / ${role}`);
        }
      }
    }
  } finally { h.stop(); }
}));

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
        [{ provider: "claude", model: "claude-sonnet-5-5" }, { env: { VS_PROFILE: "Review", VS_PROFILE_OVERRIDE: "1" } }],
        [{ provider: "claude", model: "claude-sonnet-5-5" }, { env: { VS_PROFILE: "Review - Gemini", VS_PROFILE_OVERRIDE: "1" } }],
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

const geminiPool = "antigravity-cli";

function mechanicalReview(dir) {
  const cheapModel = "gemini-helium-medium";
  const profilesPath = join(dir, "review-wait.json");
  writeFileSync(profilesPath, JSON.stringify({ providers: { modelModes: {
    [cheapModel]: "manual-only",
    "gemini-4-hydrogen-low": "off",
  } } }));
  return (caps, opts = {}) => roleSpawnProfile("Review", {
    profilesPath,
    stakes: "mechanical",
    writerFamilies: ["claude", "codex", "grok"],
    caps,
    advertisedModels: { [geminiPool]: { models: [{ id: cheapModel }, { id: "gemini-4-neon-medium" }] } },
    ...opts,
  });
}

test("idea-2936: a capped mid-tier Gemini review takes precedence over a manual-only cheap rung", withEnv(async ({ dir }) => {
  const review = mechanicalReview(dir);
  const { reviewWaits } = review([geminiPool, OPENCODE_GO_POOL]);
  assert.ok(reviewWaits);
  const message = formatReviewWaits(reviewWaits);
  assert.match(message, /antigravity-cli capped/);
  assert.match(message, /retry the Review spawn once a family's cap clears/);
  assert.doesNotMatch(message, /manual-only|set it active/);

  const { profile, route } = review([OPENCODE_GO_POOL]);
  assert.equal(profile?.provider, geminiPool);
  assert.equal(route.tier, "mid");
}));

test("idea-2936: mechanical step-up reports mid-tier reservations", withEnv(async ({ dir }) => {
  const review = mechanicalReview(dir);
  for (const blocked of ["reserved", "canary-in-flight"]) {
    const { reviewWaits: waits } = review([OPENCODE_GO_POOL], {
      slots: { state: (family) => family === geminiPool ? { blocked } : {} },
    });
    assert.deepEqual(waits.reservedOn, [geminiPool]);
    assert.equal(waits.reservedReasons[geminiPool], blocked);
  }
}));

test("idea-2936: active independent mid-tier rung blocks a mechanical same-family pin", withEnv(async ({ dir }) => {
  const review = mechanicalReview(dir);
  const pinned = review([OPENCODE_GO_POOL, "codex", GROK_SUB_POOL], {
    writerFamilies: ["claude"],
    claudeCross: { models: ["sonnet"], records: [["sonnet"]], modelsKnown: true },
    override: { provider: "claude", model: "claude-haiku-5-5" },
  });
  assert.equal(pinned.profile, null);
  assert.equal(pinned.reviewWaits.crossReason, `uncapped:${geminiPool}`);
}));

test("idea-2936: a no-writer mechanical refusal includes the mid-tier cap reset", withEnv(async ({ dir }) => {
  const review = mechanicalReview(dir);
  const reset = "2099-12-25T00:00:00.000Z";
  const { refusal } = review([...CLAUDE_REVIEW_CAPS, "claude", "agy-claude"], {
    writerFamilies: [],
    quota: { [geminiPool]: { overQuota: true, reason: `${geminiPool} 5h window 100%`, resetsAt: reset } },
  });
  assert.equal(refusal.nextResetAt, reset);
  assert.ok(refusal.message.includes(`next reset: ${reset}`));
}));

test("idea-2731: legacy model modes keep disabled review waits structural", withEnv(async ({ dir }) => {
  for (const mode of ["manual-only", "off"]) {
    const profilesPath = join(dir, `legacy-${mode}.json`);
    writeFileSync(profilesPath, JSON.stringify({ providers: { modelModes: { "gpt-6.2-sol": mode } } }));
    const waits = splitReviewWaits(["codex"], { codex: "Review - Codex is disabled for automatic routing" },
      reviewRouteAvailability("tierA-security", profilesPath));
    assert.deepEqual(waits.waitingOn, []);
    assert.match(waits.structuralReasons.codex, mode === "manual-only" ? /manual-only/ : /no active rung/);
    assert.doesNotMatch(formatReviewWaits(waits), /cap clears/);
  }
}));

test("idea-2731: only a provider switch gives a disabled hint when Sol cannot route", withEnv(async ({ dir }) => {
  const model = "gpt-6.2-sol";
  const review = (mode, disabled = []) => {
    const profilesPath = join(dir, `${mode}-${disabled.length}.json`);
    writeFileSync(profilesPath, JSON.stringify({ providers: { disabled, modelModes: { [model]: mode } } }));
    return roleSpawnProfile("Review", { profilesPath, stakes: "tierA-security", writerFamilies: ["claude", "gemini", "grok"] });
  };
  assert.equal(review("active").profile.model, model);
  for (const mode of ["manual-only", "off"]) {
    const { profile, reviewWaits } = review(mode);
    assert.equal(profile, null);
    assert.equal(reviewWaits.kind, "ineligible");
    assert.deepEqual(reviewWaits.waitingOn, []);
    assert.equal(reviewWaits.disabledOn, undefined);
    assert.match(reviewWaits.structuralReasons.codex, mode === "off" ? /no active rung/ : /manual-only/);
    if (mode === "off") assert.doesNotMatch(formatReviewWaits(reviewWaits), /pin it/);
  }
  const { reviewWaits } = review("manual-only", ["codex"]);
  assert.deepEqual(reviewWaits.disabledOn, ["codex"]);
  assert.match(formatReviewWaits(reviewWaits), /codex disabled \(providers\.disabled/);
  assert.doesNotMatch(formatReviewWaits(reviewWaits), /manual-only/);
}));

test("idea-2731: a provider-wide restriction cannot be lifted by activating the review model", withEnv(async ({ dir }) => {
  const manual = { "gpt-6.2-sol": "manual-only" };
  for (const [mode, modelModes] of [["manual-only", {}], ["manual-only", manual], ["off", manual]]) {
    const profilesPath = join(dir, `provider-${mode}-${Object.keys(modelModes).length}.json`);
    const providers = { modes: { codex: mode }, modelModes };
    writeFileSync(profilesPath, JSON.stringify({ providers }));
    const { profile, reviewWaits } = roleSpawnProfile("Review", {
      profilesPath, stakes: "tierA-security", writerFamilies: ["claude", "gemini", "grok"],
    });
    assert.equal(profile, null);
    assert.deepEqual(reviewWaits.waitingOn, []);
    assert.doesNotMatch(formatReviewWaits(reviewWaits), /manual-only|pin it/);
    if (mode === "off") assert.deepEqual(reviewWaits.disabledOn, ["codex"]);
    else assert.match(reviewWaits.structuralReasons.codex, /no active rung/);
  }
}));

test("idea-2731: runner and family aliases disable review pools and keep the re-enable hint", withEnv(async ({ dir }) => {
  for (const disabled of [["opencode", "codex"], ["kimi", "openai"]]) {
    const profilesPath = join(dir, `${disabled[0]}.json`);
    writeFileSync(profilesPath, JSON.stringify({ providers: { disabled } }));
    const { profile, reviewWaits } = roleSpawnProfile("Review", {
      profilesPath, stakes: "normal", writerFamilies: ["claude", "gemini", "grok"],
    });
    assert.equal(profile, null);
    assert.deepEqual(reviewWaits.waitingOn, []);
    assert.deepEqual(reviewWaits.disabledOn, [OPENCODE_GO_POOL, "codex"]);
    assert.equal(reviewWaits.kind, "disabled");
    const message = formatReviewWaits(reviewWaits);
    assert.match(message, /opencode-go disabled .*codex disabled .*re-enable opencode-go \/ codex/);
    assert.doesNotMatch(message, /manual-only|no active rung/);
  }
}));

test("idea-2731: Tier A role and legacy waits distinguish a manual-only rung from a disabled provider", withEnv(async () => {
  const providers = { disabled: ["agy-claude"], modelModes: { "gpt-6.2-sol": "manual-only" } };
  writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES, providers }));
  const h = harness({
    usage: [row("antigravity-cli", 100), row("codex", 10), row("claude", 10)],
    cappedProviders: { "antigravity-cli": { capped: true } },
  });
  try {
    for (const profile of ["Review", "UX Review", "Review - Gemini"]) {
      // idea-3379: tierA-security keeps the wait for every review role (tierA-invariant UX Review self-reviews, below).
      const labels = LABELS(profile, { stakes: "tierA-security", [WRITER_FAMILY_LABEL]: "claude" });
      await assert.rejects(h.spawn({ provider: "antigravity-cli" }, { labels }), e => {
        assert.equal(e.code, "REVIEW_WAITS_WRITER_FAMILY", e.message);
        assert.match(e.message, /antigravity-cli capped/);
        // idea-3379: availability is judged per review role. Codex has no top UX Review rung at all, so activating
        // Sol would not help a Tier A UX Review: it reads as rung-less, not manual-only.
        if (profile === "UX Review") {
          assert.match(e.message, /codex: no active rung for this review role and tier/);
        } else {
          assert.match(e.message, /codex: Tier A review rung gpt-6\.2-sol is manual-only/);
          assert.match(e.message, /pin it with owner\/Overlord approval or set it active/);
        }
        assert.doesNotMatch(e.message, /codex (disabled|capped)|re-enable codex/);
        return true;
      }, profile);
    }
    // idea-3379: a tierA-invariant UX Review has no independent UX Review route up (agy capped, agy-claude disabled, codex
    // rung-less), so the claude writer gets the binding same-family review on a Tier A line (never Haiku).
    const ux = await h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("UX Review", { stakes: "tierA-invariant", [WRITER_FAMILY_LABEL]: "claude" }) });
    assert.equal(reviewFamilyOf(ux.config.provider, ux.config.model), "claude", JSON.stringify(ux.config));
    assert.notEqual(claudeModelKeyOf(String(ux.config.model)), "haiku");
    assert.match(String(ux.labels[CLAUDE_CROSS_LABEL] ?? ""), /mode=(cross|self)/);
  } finally {
    h.stop();
  }
}));

test("idea-2601: role and legacy review refusals only show the binding quota reset", t => withEnv(async () => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-19T22:32:05.000Z"));
  const dispatchSlots = createDispatchSlots();
  for (let i = 0; i < 4; i++) await dispatchSlots.reserve("claude", "ux-review", { usedPct: 91, hard: 95 }, `ux-${i}`);
  const weekly = "2099-12-31T00:00:00.000Z";
  const reset = "2099-12-25T00:00:00.000Z";
  const usage = [
    { ...row("claude", 91), windows: [{ window: "weekly", usedPct: 91, resetsAt: weekly }] },
    { ...row("antigravity-cli", 95), windows: [{ window: "5h", usedPct: 95, resetsAt: reset }] },
    row("agy-claude", 100), row("opencode", 100),
  ];
  const h = harness({ usage, dispatchSlots });
  try {
    for (const profile of ["UX Review", "Review", "Review - Gemini", "Review - Sonnet"]) {
      const provider = profile === "Review - Gemini" ? "antigravity-cli" : "claude";
      await assert.rejects(h.spawn({ provider }, { labels: LABELS(profile, { [WRITER_FAMILY_LABEL]: "codex" }) }), e => {
        assert.equal(e.code, "REVIEW_WAITS_WRITER_FAMILY", e.message);
        assert.match(e.message, /claude temporarily reserved .*headroom/);
        assert.ok(e.message.includes(`antigravity-cli capped until ${reset}`), e.message);
        assert.ok(!e.message.includes(weekly), e.message);
        return true;
      }, profile);
    }
  } finally {
    h.stop?.();
  }
})());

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
  "M3 + rn-db2035b45de2 L5: legacy Review - Gemini on a Claude-written branch, agy + codex capped -> the Review role's claude-cross route (tierA-security waits, tierA-invariant on Opus, normal may be Haiku)",
  withEnv(async () => {
    const usage = [{ id: "antigravity-cli", status: "exhausted", usedPct: 100 }, { id: "codex", status: "exhausted", usedPct: 100 }, row("claude", 10)];
    // No git evidence: the writer models are unknown, so idea-2217 lets the old name land on a Claude line as a binding
    // self-review. L5: the old name never waits where a `Review` spawn would not, and lands on the same line as one.
    const opusSonnet = [implRun("claude", "claude-sonnet-5-5"), implRun("claude", "claude-opus-5-5")];
    const sonnetUnknown = [implRun("claude", "claude-sonnet-5-5"), { ...implRun("claude", ""), id: "rn-claude-nomodel" }];
    for (const [writers, stakes, line] of [
      [opusSonnet, undefined, "haiku"],
      [opusSonnet, "tierA-security", "opus"],
      [opusSonnet, "tierA-invariant", "opus"],
      [sonnetUnknown, undefined, "haiku"],
      [sonnetUnknown, "tierA-security", "opus"],
      [sonnetUnknown, "tierA-invariant", "opus"],
    ]) {
      const h = harness({ usage, cappedProviders: AGY_CAPPED });
      try {
        await h.attachPaseo(writers);
        const why = `${writers.map((w) => w.model || "?").join("+")} ${stakes ?? "normal"}`;
        const extra = stakes ? { stakes } : {};
        // idea-3379 (owner rule ny-4313066e): only tierA-security waits; tierA-invariant self-reviews on Opus (never Haiku).
        if (stakes === "tierA-security") {
          for (const name of ["Review - Gemini", "Review"]) {
            await assert.rejects(() => h.spawn({ provider: "antigravity-cli" }, { labels: LABELS(name, extra) }), REFUSED);
          }
          continue;
        }
        const out = await h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review - Gemini", extra) });
        assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "claude", why);
        assert.equal(claudeModelKeyOf(String(out.config.model)), line, why);
        assert.match(String(out.labels[CLAUDE_CROSS_LABEL]), new RegExp(`^reviewer=${line} mode=self `), why);
        // Agrees with the Review role route under the same caps and stakes.
        const role = await h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review", extra) });
        assert.equal(claudeModelKeyOf(String(role.config.model)), line, `role ${why}`);
      } finally {
        h.stop?.();
      }
    }
  }),
);

test(
  "M3: legacy Review - Sonnet: Claude-written + claude free -> a model pin is refused, the bare old name takes the unpinned Review route off Claude (idea-2951); claude hard-capped -> fails over to Gemini; Gemini-written -> Sonnet runs, Review - Gemini falls back off Gemini",
  withEnv(async ({ vsHome }) => {
    const h = harness();
    try {
      await h.attachPaseo([implRun("claude", "claude-sonnet-5-5")]);
      // A caller-set model is an explicit pin: it keeps the wait (idea-1414).
      await assert.rejects(
        () => h.spawn({ provider: "claude", model: "claude-sonnet-5-5" }, { labels: LABELS("Review - Sonnet") }),
        (e) => REFUSED(e) && /pinned provider "Review - Sonnet" is the writer's own family/.test(e.message),
      );
      // idea-2951: the old name alone (provider only, no caller model) takes the unpinned Review route off Claude.
      const out = await h.spawn({ provider: "claude" }, { labels: LABELS("Review - Sonnet") });
      assert.notEqual(reviewFamilyOf(out.config.provider, out.config.model), "claude", `${out.config.provider}/${out.config.model}`);
      assert.ok(metricLines(vsHome).some((t) => t.startsWith("review-writer: legacy-review-fallback: Review - Sonnet -> ")), metricLines(vsHome).join("\n"));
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
      // idea-2951: Review - Gemini on a Gemini-written scope no longer waits; it takes the Review route off Gemini.
      const fb = await h3.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review - Gemini") });
      assert.notEqual(reviewFamilyOf(fb.config.provider, fb.config.model), "gemini", `${fb.config.provider}/${fb.config.model}`);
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
const CODEX_CAPPED = { usage: [{ id: "codex", status: "exhausted", usedPct: 100 }, row("antigravity-cli", 10), row("claude", 10)], cappedProviders: { codex: { capped: true } } };

test("2802: Hub Review reads the named tip even when the cwd and writer worktrees differ", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  const base = evGit(repo, ["rev-parse", "HEAD"]);
  evGit(repo, ["commit", "--allow-empty", "-m", "Phone actions", "-m", "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"]);
  const tip = evGit(repo, ["rev-parse", "--short", "HEAD"]);
  evGit(repo, ["checkout", "-q", "-b", "hub", base]);
  const reviewRange = `${base}..${tip}`;
  const h = harness({ usage: [row("antigravity-cli", 100), row("codex", 10), row("claude", 10)] });
  try {
    await h.attachPaseo(agents.map(a => ({ ...a, cwd: join(env.dir, "worktrees", "desk") })));
    const out = await h.spawn({ provider: "claude", cwd: repo }, { labels: LABELS("Review", { reviewRange }) });
    assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "codex");
    assert.match(out.labels[ROUTE_LABEL], /review-writer=git:claude/);
    assert.equal(out.labels["vs.review-writers"], undefined, "credits cannot attest Usage evidence");
    await assert.rejects(() => h.spawn({ provider: "claude", cwd: repo }, {
      labels: LABELS("Review", { reviewRange, [ROUTE_OVERRIDE_LABEL]: "provider=claude" }),
    }), REFUSED);
    assert.equal(out.labels[CLAUDE_CROSS_LABEL], undefined);
  } finally {
    h.stop?.();
  }
}));

test("2802 M1: an unrelated Gemini run cannot hide a Claude range when Codex is capped", withEnv(async env => {
  const { repo, agents, geminiSha } = evFixture(env, { geminiCommits: true });
  evGit(repo, ["commit", "--amend", "-m", "Desk", "-m", "Co-Authored-By: Claude Sonnet 5.5 <bot@x>"], EV_T0 + 30 * EV_MIN);
  const tip = evGit(repo, ["rev-parse", "--short", "HEAD"]);
  const h = harness(CODEX_CAPPED);
  try {
    await h.attachPaseo([agents[0]]);
    const review = () => h.spawn({ provider: "antigravity-cli", cwd: repo }, {
      labels: LABELS("Review", { reviewRange: `master..${tip}` }),
    });
    const blocked = e => e.code === "REVIEW_WAITS_WRITER_FAMILY" && /writer=gemini\+claude/.test(e.message);
    // The Gemini run cannot explain the Claude commit.
    await assert.rejects(review, blocked);
    // Even a fully explained local branch is unrelated if the range ends elsewhere.
    evGit(repo, ["branch", "-m", "desk"]);
    evGit(repo, ["checkout", "-q", "-b", EV_UNIT, geminiSha]);
    await assert.rejects(review, blocked);
  } finally {
    h.stop?.();
  }
}));

test("2802 M2: an unknown co-author blocks a mixed range even with other writer evidence", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  const base = evGit(repo, ["rev-parse", "HEAD"]);
  const claude = "Co-Authored-By: Claude Sonnet 5.5 <bot@x>";
  const mystery = "Co-Authored-By: Mystery Model <bot@x>";
  evGit(repo, ["commit", "--allow-empty", "-m", "Known", "-m", claude]);
  evGit(repo, ["commit", "--allow-empty", "-m", "Human edit"]);
  const h = harness();
  try {
    const review = () => h.spawn({ provider: "antigravity-cli", cwd: repo }, {
      labels: LABELS("Review", { reviewRange: `${base}..HEAD` }),
    });
    assert.match((await review()).labels[ROUTE_LABEL], /review-writer=git:claude/);
    evGit(repo, ["commit", "--allow-empty", "-m", "Unknown", "-m", mystery]);
    const refused = e => UNKNOWN_WRITER(e) && e.spawnRefused && /Co-Authored-By/.test(e.message);
    await assert.rejects(review, refused);
    // Check each trailer independently, even on one commit with an unrelated local run.
    evGit(repo, ["commit", "--amend", "--allow-empty", "-m", "Mixed", "-m", `${claude}\n${mystery}`]);
    await h.attachPaseo([agents[0]]);
    await assert.rejects(review, refused);
  } finally {
    h.stop?.();
  }
}));

test("2802 L2: ambiguous branch writers exclude a family without attesting Usage authorship", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  // The same committing run and GPT lineage, first on an unsupported provider
  // (Codex is an exclusion only), then on its own provider as a control.
  for (const provider of ["opencode", "codex"]) {
    const h = harness();
    try {
      await h.attachPaseo([{ ...agents[1], provider, model: "gpt-6" }]);
      const out = await h.spawn({ provider: "antigravity-cli", cwd: repo }, {
        labels: LABELS("Review", { stakes: "normal" }),
      });
      assert.match(out.labels[ROUTE_LABEL], /review-writer=branch:codex/);
      assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "gemini");
      assert.equal(out.labels["vs.review-writers"], provider === "codex" ? "codex" : undefined);
      assert.equal(out.labels["vs.review-evidence"], provider === "codex" ? "usage" : undefined);
    } finally {
      h.stop?.();
    }
  }
}));

test("rn-6bb883c49166 H1: a narrowed normal-stakes Review carries the hook-only delta stamp and never attests a tip", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  const tip = evCommit(repo, "notes.txt", EV_T0 + 30 * EV_MIN);
  const deltaBase = evGit(repo, ["rev-parse", "HEAD~1"]);
  // idea-3177: the delta narrows only on a recorded PASS of its base for this branch, reviewed from the fork.
  recordVerdict(repo, { tip: deltaBase, branch: EV_UNIT, base: evGit(repo, ["rev-parse", "master"]) });
  for (const provider of ["opencode", "codex"]) {
    const h = harness();
    try {
      await h.attachPaseo([{ ...agents[1], provider, model: "gpt-6" }]);
      const out = await h.spawn({ provider: "antigravity-cli", cwd: repo }, {
        labels: LABELS("Review", { stakes: "normal", reviewRange: `${deltaBase}..HEAD` }),
      });
      assert.equal(out.labels.stakes, "normal", provider);
      // Normal route, with (codex) or without (opencode) Usage writer evidence: always the delta stamp, never "usage".
      assert.equal(out.labels["vs.review-evidence"], "delta", provider);
      const agent = toAgent({ meta: { labels: out.labels } });
      assert.equal(agent.labels["vs.review-evidence"], "delta");
      assert.equal(evaluateVerdictGate({ agent: { ...out.config, ...agent, title: "Review" },
        lastMessage: `PASS 0/0/0 ${tip.slice(0, 8)}`, tip }).ok, false, provider);
    } finally {
      h.stop?.();
    }
  }
}));

test("2802: non-merge authors and trailers only add exclusions, never a self-review", withEnv(async env => {
  const { repo } = evFixture(env);
  const base = evGit(repo, ["rev-parse", "HEAD"]);
  evGit(repo, ["commit", "--allow-empty", "--author=OpenAI Codex <bot@example.org>", "-m", "Author only"]);
  evGit(repo, ["checkout", "-q", "-b", "other"]);
  evGit(repo, ["commit", "--allow-empty", "-m", "Other", "-m", "Co-authored-by: Claude Sonnet 5.5 <bot@x>"]);
  evGit(repo, ["checkout", "-q", EV_UNIT]);
  evGit(repo, ["merge", "--no-ff", "other", "-m", "Merge", "-m", "Co-Authored-By: Gemini <bot@x>"]);
  const labels = { reviewRange: `${base}..HEAD` };
  const got = await resolveWriterFamilies({
    labels: { ...labels, writer: "qwen" }, cwd: repo, agents: [], perFamily: true,
    rangeWriters: () => loadRangeWriterFamilies(repo, labels),
  });
  assert.deepEqual(got.families.sort(), ["claude", "codex", "qwen"]);
  assert.equal(got.unresolved, true);
  assert.deepEqual(got.records, []);
  assert.deepEqual(got.writerModels, []);
  const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
  try {
    for (const extra of [{}, { writer: "claude" }]) {
      await assert.rejects(() => h.spawn({ provider: "claude", cwd: repo }, {
        labels: LABELS("Review", { ...labels, ...extra }),
      }), e => e.code === "REVIEW_WAITS_WRITER_FAMILY" && /claude/.test(e.message));
    }
  } finally {
    h.stop?.();
  }
}));

test("2802: a forged trailer cannot override a recorded writer or change its line evidence", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  evGit(repo, ["commit", "--amend", "-m", "Change", "-m", "Co-Authored-By: Gemini <bot@x>"], EV_T0 + 30 * EV_MIN);
  const h = harness(CODEX_CAPPED);
  try {
    await h.attachPaseo(agents);
    const out = await h.spawn({ provider: "claude", cwd: repo }, {
      labels: LABELS("Review", { reviewRange: "master..HEAD" }),
    });
    assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "gemini");
    assert.match(out.labels[ROUTE_LABEL], /review-writer=branch:claude/);
  } finally {
    h.stop?.();
  }
}));

test(
  "1782 hook: a Gemini run that only read the branch is not a writer -> Review routes to Gemini (was: both families wrote it -> waits)",
  withEnv(async (env) => {
    const { repo, agents } = evFixture(env);
    const h = harness(CODEX_CAPPED);
    try {
      await h.attachPaseo(agents);
      const out = await h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review") });
      assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "gemini", `${out.config.provider}/${out.config.model}`);
      assert.match(out.labels[ROUTE_LABEL], /reason=skip-writer-family:claude /);
      assert.equal(out.labels["vs.review-writers"], "claude");
      assert.equal(out.labels["vs.review-tip"], evGit(repo, ["rev-parse", "HEAD"]));
      // A Claude pin is still the writer's family: refused.
      await assert.rejects(() => h.spawn({ provider: "claude", model: "claude-sonnet-5-5", cwd: repo }, { labels: LABELS("Review", { [ROUTE_OVERRIDE_LABEL]: "provider=claude" }) }), (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY");
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "1782 hook fail-closed: the Gemini run left an uncommitted edit -> both families wrote it -> forged writer label cannot clear it; tierA-security waits",
  withEnv(async (env) => {
    const { repo, agents } = evFixture(env, { geminiLeftEdit: true });
    const h = harness(CODEX_CAPPED);
    try {
      await h.attachPaseo(agents);
      // At normal stakes, both evidenced families (claude+gemini) enter mode=pair; a forged writer=claude label cannot drop gemini.
      for (const labels of [LABELS("Review"), LABELS("Review", { [WRITER_FAMILY_LABEL]: "claude" })]) {
        const out = await h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels });
        assert.match(String(out.labels[CLAUDE_CROSS_LABEL] ?? ""), /\bmode=pair\b/, JSON.stringify(labels));
        assert.deepEqual(String(out.labels["vs.review-writers"] ?? "").split("+").sort(), ["claude", "gemini"]);
      }
      // Delta base is ineligible for mode=pair, so it waits.
      await assert.rejects(() => h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review", { writer: "claude", "review-base": EV_UNIT }) }), (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY");
      // tierA-security still refuses regardless of writer labels.
      for (const labels of [LABELS("Review", { stakes: "tierA-security" }), LABELS("Review", { stakes: "tierA-security", [WRITER_FAMILY_LABEL]: "claude" })]) {
        await assert.rejects(() => h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels }), (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY", JSON.stringify(labels));
      }
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "1785 hook: review-base past Gemini's commit scopes a delta re-review to Claude's commits -> Gemini may review; no base -> pair at normal, waits at tierA-security",
  withEnv(async (env) => {
    const { repo, agents, geminiSha } = evFixture(env, { geminiCommits: true });
    const h = harness(CODEX_CAPPED);
    try {
      await h.attachPaseo(agents);
      // With no delta base at normal stakes, mixed evidenced writers enter mode=pair (full range).
      const paired = await h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review") });
      assert.match(String(paired.labels[CLAUDE_CROSS_LABEL] ?? ""), /\bmode=pair\b/);
      assert.deepEqual(String(paired.labels["vs.review-writers"] ?? "").split("+").sort(), ["claude", "gemini"]);
      // At tierA-security, full-range review still waits for an independent family.
      await assert.rejects(() => h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review", { stakes: "tierA-security" }) }), (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY");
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

// ---- idea-1798 (@bug, owner go 12-06 11:00 AM ET): claude-cross. A Claude reviewer on Claude-written work only on a model
// line no Claude writer used, only while all independent reviewers are capped; metric + Gemini spot-check card when used.

const crossV = (writerModels, reviewerModel, { caps = CLAUDE_REVIEW_CAPS, known = true, writers = ["claude"], record = writerModels, stakes = "" } = {}) =>
  claudeCrossVerdict({ writers, writerModels, records: record ? [record] : record, writerModelsKnown: known, caps, stakes, reviewerModel });

test("1798 claudeModelKeyOf: Claude model lines; non-Claude and unknown ids are ''", () => {
  for (const [id, k] of [["claude-opus-5-5", "opus"], ["opus-5-5", "opus"], ["claude-sonnet-5-5", "sonnet"], ["sonnet-5-5-medium", "sonnet"], ["claude-haiku-5-5", "haiku"], ["claude-fable-5-2", "fable"], ["fable", "fable"]]) {
    assert.equal(claudeModelKeyOf(id), k, id);
  }
  for (const id of ["", "claude", "gemini-4-neon", "deepseek-v4", "opusx", "claude-next"]) assert.equal(claudeModelKeyOf(id), "", id);
});

test("1798 claudeCrossVerdict: Haiku on Sonnet-written ok when both capped; refused uncapped, same model, mixed, unknown", () => {
  assert.deepEqual(crossV(["sonnet"], "claude-haiku-5-5"), { ok: true, reason: "", reviewer: "haiku", mode: "cross" });
  assert.equal(crossV(["opus"], "claude-sonnet-5-5").ok, true);
  // deepseek ids count as the opencode family; a Set or a cap map works too.
  assert.equal(crossV(["sonnet"], "claude-haiku-5-5", { caps: new Set(CLAUDE_REVIEW_CAPS) }).ok, true);
  assert.equal(crossV(["sonnet"], "claude-haiku-5-5", { caps: Object.fromEntries(CLAUDE_REVIEW_CAPS.map(pool => [pool, true])) }).ok, true);
  // Either family uncapped -> refused.
  assert.equal(crossV(["sonnet"], "claude-haiku-5-5", { caps: CLAUDE_REVIEW_CAPS.slice(1) }).reason, "uncapped:antigravity-cli");
  assert.equal(crossV(["sonnet"], "claude-haiku-5-5", { caps: CLAUDE_REVIEW_CAPS.filter(pool => pool !== "codex") }).reason, "uncapped:codex");
  assert.equal(crossV(["sonnet"], "claude-haiku-5-5", { caps: [] }).reason, `uncapped:${CLAUDE_REVIEW_CAPS.join("+")}`);
  // Same model line while another review line is free (idea-2217: the free lines are named).
  assert.equal(crossV(["sonnet"], "claude-sonnet-5-5").reason, "same-model:sonnet free=haiku");
  assert.equal(crossV(["sonnet"], "sonnet-5-5-medium").reason, "same-model:sonnet free=haiku");
  // Mixed writers: neither Opus nor Sonnet qualifies while Haiku is free; Haiku is a cross reviewer (idea-2217).
  assert.equal(crossV(["opus", "sonnet"], "claude-sonnet-5-5").reason, "same-model:sonnet free=haiku");
  assert.equal(crossV(["opus", "sonnet"], "claude-haiku-5-5").mode, "cross");
  // Unknown writer model: never a cross grant; at caps a self-review (idea-2217). Unknown reviewer model, no Claude writer.
  assert.equal(crossV(["sonnet"], "claude-haiku-5-5", { known: false }).mode, "self");
  assert.equal(crossV([], "claude-haiku-5-5").mode, "self");
  assert.equal(crossV(["sonnet", "claude"], "claude-haiku-5-5").mode, "self");
  assert.equal(crossV(["sonnet"], "claude").reason, "reviewer-model-unknown");
  assert.equal(crossV(["sonnet"], "claude-haiku-5-5", { writers: ["gemini"] }).reason, "writer-not-claude");
});

/** rn-e943b4657995 M1: an evidence loader whose one commit falls inside every candidate run's lifetime (the scope is explained). */
const resolveWriterFamiliesRaw = resolveWriterFamilies;
const EXPLAINED = async ({ runs }) => {
  const t = Date.parse("2026-12-06T12:00:00Z");
  const activity = Object.fromEntries(runs.map((a) => [a.id, { startMs: t, endMs: t + 600000, writeMs: [] }]));
  return { commits: [{ sha: "c1", authorMs: t + 300000, commitMs: t + 300000, merge: false, inScope: true }], activity, range: false };
};

test("1798 resolveWriterFamilies: writer models from the branch record; labels only add; unknown model or label-only = not known", async () => {
  const runs = (...models) => models.map((m, i) => ({ ...implRun("claude", m), id: `rn-c${i}` }));
  const resolveWriterFamilies = (opts) => resolveWriterFamiliesRaw({ evidence: EXPLAINED, ...opts });
  const sonnet = await resolveWriterFamilies({ labels: {}, cwd: CWD, agents: runs("claude-sonnet-5-5") });
  assert.deepEqual([sonnet.writerModels, sonnet.writerModelsKnown], [["sonnet"], true]);
  // A label naming another Claude model ADDS that line (it can never remove sonnet).
  const added = await resolveWriterFamilies({ labels: { writer: "claude-opus-5-5" }, cwd: CWD, agents: runs("claude-sonnet-5-5") });
  assert.deepEqual([added.writerModels, added.writerModelsKnown], [["sonnet", "opus"], true]);
  assert.equal(crossV(added.writerModels, "claude-opus-5-5", { known: added.writerModelsKnown }).ok, false);
  // A Gemini label cannot remove the Sonnet line either.
  const gem = await resolveWriterFamilies({ labels: { writer: "gemini" }, cwd: CWD, agents: runs("claude-sonnet-5-5") });
  assert.deepEqual([gem.families, gem.writerModels], [["claude", "gemini"], ["sonnet"]]);
  // A Claude run with no model on record: not known (fail closed).
  const unk = await resolveWriterFamilies({ labels: {}, cwd: CWD, agents: [...runs("claude-sonnet-5-5"), { ...implRun("claude", ""), id: "rn-nomodel" }] });
  assert.equal(unk.writerModelsKnown, false);
  // Security: a forged label naming a Claude model on a branch with no recorded Claude writer earns no cross grant (idea-2217:
  // at caps an explicit family with an unknown model is a self-review).
  const forged = await resolveWriterFamilies({ labels: { writer: "claude-sonnet-5-5" }, cwd: CWD, agents: [] });
  assert.deepEqual([forged.families, forged.writerModels, forged.writerModelsKnown], [["claude"], ["sonnet"], false]);
  assert.equal(crossV(forged.writerModels, "claude-haiku-5-5", { known: forged.writerModelsKnown }).mode, "self");
});

test("1798 rn-3420d9683a8e M5: a label naming another branch cannot lend its Claude writer models; the spot-check targets the worktree", async () => {
  const resolveWriterFamilies = (opts) => resolveWriterFamiliesRaw({ evidence: EXPLAINED, ...opts });
  const OTHER = "some-sonnet-branch";
  const borrowed = { ...implRun("claude", "claude-sonnet-5-5", { unit: OTHER }), id: "rn-borrow", cwd: `/home/u/.vibesquad/worktrees/VibeSquad/${OTHER}` };
  // The worktree under review has no recorded run at all; a branch label points at a Sonnet-written branch.
  const none = await resolveWriterFamilies({ labels: { writer: "claude", branch: OTHER }, cwd: CWD, agents: [borrowed] });
  assert.deepEqual([none.families, none.writerModels, none.writerModelsKnown], [["claude"], ["sonnet"], false]);
  assert.equal(crossV(none.writerModels, "claude-haiku-5-5", { known: none.writerModelsKnown }).mode, "self");
  assert.equal(none.tipBranch, UNIT);
  // The worktree has only Gemini runs (a Claude writer of it is unrecorded): still not known.
  const gem = await resolveWriterFamilies({ labels: { writer: "claude", unit: OTHER }, cwd: CWD, agents: [borrowed, implRun("antigravity-cli", "gemini-4-neon")] });
  assert.equal(gem.writerModelsKnown, false);
  assert.equal(gem.tipBranch, UNIT);
  // Both branches with known Claude lines: known, and the models are the union.
  const both = await resolveWriterFamilies({ labels: { branch: OTHER }, cwd: CWD, agents: [borrowed, implRun("claude", "claude-sonnet-5-5")] });
  assert.deepEqual([both.writerModels, both.writerModelsKnown, both.tipBranch], [["sonnet"], true, UNIT]);
  // No worktree cwd: the first branch label is the tip branch.
  const main = await resolveWriterFamilies({ labels: { branch: OTHER }, cwd: "/home/u/projects/VibeSquad", agents: [borrowed] });
  assert.deepEqual([main.writerModelsKnown, main.tipBranch], [true, OTHER]);
});

test("1798 rn-e943b4657995 M1: an unexplained in-scope commit (or any evidence fallback) leaves the writer models unknown", async () => {
  const T = Date.parse("2026-12-06T12:00:00Z");
  const M = 60 * 1000;
  const sonnet = { ...implRun("claude", "claude-sonnet-5-5"), id: "rn-sonnet", status: "idle" };
  const commit = (sha, ms, extra = {}) => ({ sha, authorMs: ms, commitMs: ms, merge: false, inScope: true, ...extra });
  const activity = { "rn-sonnet": { startMs: T, endMs: T + 10 * M, writeMs: [T + 4 * M] } };
  const resolve = (evidence) => resolveWriterFamilies({ labels: {}, cwd: CWD, agents: [sonnet], evidence });
  // Control: the Sonnet worker's own commit C1 explains the branch -> Sonnet known, an Opus claude-cross reviewer is allowed.
  const ok = await resolve(async () => ({ commits: [commit("c1", T + 5 * M)], activity, range: false }));
  assert.deepEqual([ok.writerModels, ok.writerModelsKnown, ok.scope], [["sonnet"], true, "branch"]);
  assert.equal(crossV(ok.writerModels, "claude-haiku-5-5", { known: ok.writerModelsKnown }).ok, true);
  // The reviewer's scenario: a later commit C2 (an Opus lead's fix, a cherry-pick, a run past the agents.list cap) falls in no
  // recorded run's lifetime. Its model is unknown, so no Claude line may review: Opus must not be unlocked.
  const leadFix = async () => ({ commits: [commit("c2", T + 3 * 60 * M), commit("c1", T + 5 * M)], activity, range: false });
  assert.deepEqual(writerRunsByEvidence([sonnet], await leadFix()), { runs: [sonnet], fallback: true, unexplained: true });
  const lead = await resolve(leadFix);
  assert.deepEqual([lead.families, lead.writerModels, lead.writerModelsKnown, lead.scope], [["claude"], ["sonnet"], false, "fallback"]);
  assert.equal(crossV(lead.writerModels, "claude-haiku-5-5", { known: lead.writerModelsKnown }).mode, "self");
  // Every other fallback is unknown too: no evidence (loader null / throws: unreadable, truncated, another repo), no commit
  // list, a scope with only merges (nothing to explain), and no evidence loader at all.
  const fallbacks = {
    null: async () => null,
    throws: async () => {
      throw new Error("git failed");
    },
    "no commit list": async () => ({ activity, range: false }),
    "only merges": async () => ({ commits: [commit("m1", T + 5 * M, { merge: true })], activity, range: false }),
    "nothing in scope": async () => ({ commits: [commit("c1", T + 5 * M, { inScope: false })], activity, range: true }),
  };
  for (const [why, ev] of Object.entries(fallbacks)) {
    const got = await resolve(ev);
    assert.equal(got.writerModelsKnown, false, why);
    assert.equal(got.scope, "fallback", why);
    assert.equal(crossV(got.writerModels, "claude-haiku-5-5", { known: got.writerModelsKnown }).mode, "self", why);
  }
  const noLoader = await resolveWriterFamilies({ labels: {}, cwd: CWD, agents: [sonnet] });
  assert.deepEqual([noLoader.families, noLoader.writerModels, noLoader.writerModelsKnown], [["claude"], ["sonnet"], false]);
  // Two branches: one explained, one with an unexplained commit -> not known.
  const OTHER = "m1-other-branch";
  const other = { ...implRun("claude", "claude-sonnet-5-5", { unit: OTHER }), id: "rn-sonnet2", status: "idle", cwd: `/home/u/.vibesquad/worktrees/VibeSquad/${OTHER}` };
  const act2 = { ...activity, "rn-sonnet2": activity["rn-sonnet"] };
  const two = await resolveWriterFamilies({
    labels: { branch: OTHER },
    cwd: CWD,
    agents: [sonnet, other],
    evidence: async ({ branch }) => ({ commits: branch === OTHER ? [commit("c9", T + 9 * 60 * M)] : [commit("c1", T + 5 * M)], activity: act2, range: false }),
  });
  assert.equal(two.writerModelsKnown, false);
});

test("1798 roleSpawnProfile: claude-cross routes a waiting Review to the other Claude line; refusals keep waiting", () => {
  const route = (models, opts = {}) => roleSpawnProfile("Review", { writerFamilies: ["claude"], claudeCross: { models, records: [models], modelsKnown: opts.known ?? true }, caps: opts.caps ?? CLAUDE_REVIEW_CAPS, ...(opts.override ? { override: opts.override } : {}), ...(opts.stakes ? { stakes: opts.stakes } : {}) });
  const s = route(["sonnet"]);
  assert.equal(s.route.provider, "claude");
  assert.equal(s.profile.model, "claude-haiku-5-5");
  assert.deepEqual(s.route.claudeCross, { reviewer: "haiku", mode: "cross", model: "claude-haiku-5-5", writers: ["sonnet"] });
  assert.equal(s.reviewWaits, undefined);
  assert.equal(route(["sonnet"], { stakes: "tierA-security" }).profile.model, "claude-opus-5-5");
  assert.equal(route(["opus"]).profile.model, "claude-sonnet-5-5");
  // Claude capped too -> waits; gemini uncapped -> Gemini (no claude-cross). (Mixed / unknown: idea-2217 tests below.)
  for (const [why, r] of [["claude capped", route(["sonnet"], { caps: [...CLAUDE_REVIEW_CAPS, "claude"] })], ["claude capped, unknown", route([], { known: false, caps: [...CLAUDE_REVIEW_CAPS, "claude"] })]]) {
    assert.equal(r.reviewWaits?.kind, "capped", why);
    assert.ok(!isClaudeRoute(r), why);
  }
  const g = route(["sonnet"], { caps: ["opencode"] });
  assert.equal(g.route.provider, "antigravity-cli");
  assert.equal(g.route.claudeCross, undefined);
  // Pins: a Sonnet pin on Sonnet-written work still waits while Haiku is free. An Opus pin requires Tier A.
  const sp = route(["sonnet"], { override: { provider: "claude", model: "claude-sonnet-5-5" } });
  assert.equal(sp.reviewWaits?.kind, "pinned");
  assert.equal(sp.reviewWaits?.crossReason, "same-model:sonnet free=haiku");
  assert.equal(route(["sonnet"], { override: { provider: "claude", model: "claude-opus-5-5" } }).reviewWaits?.kind, "tierA-only");
  // No claudeCross argument (callers before idea-1798) = never.
  assert.equal(roleSpawnProfile("Review", { writerFamilies: ["claude"], caps: CLAUDE_REVIEW_CAPS }).reviewWaits?.kind, "capped");
});

test("idea-3382 roleSpawnProfile: only a pin in authorizedReviewPins lifts the Opus tierA-only rule; automatic routes and independence unchanged", () => {
  const route = (models, opts = {}) => roleSpawnProfile("Review", { writerFamilies: ["claude"], claudeCross: { models, records: [models], modelsKnown: true }, caps: CLAUDE_REVIEW_CAPS, ...opts });
  const OPUS = { provider: "claude", model: "claude-opus-5-5" };
  const shape = (r) => ({ model: r.profile?.model, cc: r.route?.claudeCross, waits: r.reviewWaits && [r.reviewWaits.kind, r.reviewWaits.crossReason] });
  // No list (every caller but the hook's own grant), an empty list, or a list naming another model: the pin waits.
  for (const authorizedReviewPins of [undefined, [], ["claude-fable-5-2"], ["claude-sonnet-5-5"]]) {
    const r = route(["sonnet"], { override: OPUS, ...(authorizedReviewPins ? { authorizedReviewPins } : {}) });
    assert.deepEqual(shape(r).waits, ["tierA-only", "opus-review-tierA-only"], JSON.stringify(authorizedReviewPins));
    assert.equal(route(["sonnet"], { explicitModel: "claude-opus-5-5", ...(authorizedReviewPins ? { authorizedReviewPins } : {}) }).reviewWaits?.kind, "tierA-only");
  }
  // Covered (exact id, or the same model line): the pin runs as a cross review on Sonnet-written work.
  for (const authorizedReviewPins of [["claude-opus-5-5"], ["opus"], ["anthropic/claude-opus-5-5"]]) {
    assert.deepEqual(shape(route(["sonnet"], { override: OPUS, authorizedReviewPins })), {
      model: "claude-opus-5-5", cc: { reviewer: "opus", mode: "cross", model: "claude-opus-5-5", writers: ["sonnet"] }, waits: undefined,
    }, JSON.stringify(authorizedReviewPins));
  }
  // A covered pin on the writer's own line still waits on the line rule.
  assert.deepEqual(shape(route(["opus"], { override: OPUS, authorizedReviewPins: ["claude-opus-5-5"] })).waits, ["pinned", "same-model:opus free=sonnet+haiku"]);
  // Automatic routes never take the pin list: Sonnet+Haiku wrote, Opus is free, the route is the same with or without it.
  assert.deepEqual(shape(route(["sonnet", "haiku"], { authorizedReviewPins: ["claude-opus-5-5"] })), shape(route(["sonnet", "haiku"])));
  assert.notEqual(route(["sonnet", "haiku"], { authorizedReviewPins: ["claude-opus-5-5"] }).profile?.model, "claude-opus-5-5");
  // tierA stakes: the list changes nothing (tierA-security independence is the hook's requiresIndependent gate,
  // asserted in "1798 hook refusals": a Claude Opus pin on Claude work at tierA-security is refused).
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    assert.deepEqual(shape(route(["sonnet"], { override: OPUS, stakes, authorizedReviewPins: ["claude-opus-5-5"] })), shape(route(["sonnet"], { override: OPUS, stakes })), stakes);
  }
});

// ---- idea-2217 (owner rule 12-11 via Rif3/EFI: "models can self review when caps are met").
test("2217 roleSpawnProfile: all capped + a non-writer line free -> that line (cross); tierA prefers Opus; Haiku before self", () => {
  const route = (models, opts = {}) => roleSpawnProfile("Review", { writerFamilies: ["claude"], claudeCross: { models, records: [models], modelsKnown: opts.known ?? true }, caps: opts.caps ?? CLAUDE_REVIEW_CAPS, ...(opts.override ? { override: opts.override } : {}), ...(opts.stakes ? { stakes: opts.stakes } : {}) });
  // Opus+Sonnet wrote: Haiku is the free line and reviews (cross) at normal and mechanical stakes. rn-db2035b45de2 L3:
  // tierA never lands on Haiku, so it is an Opus self-review (the stakes' rung) at both tierA stakes.
  for (const stakes of [undefined, "mechanical"]) {
    const r = route(["opus", "sonnet"], { stakes });
    assert.equal(r.reviewWaits, undefined, String(stakes));
    assert.equal(r.route.provider, "claude");
    assert.deepEqual([r.route.claudeCross.reviewer, r.route.claudeCross.mode], ["haiku", "cross"], String(stakes));
  }
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const r = route(["opus", "sonnet"], { stakes });
    assert.equal(r.reviewWaits, undefined, stakes);
    assert.deepEqual([r.route.provider, r.route.claudeCross.reviewer, r.route.claudeCross.mode, r.route.model], ["claude", "opus", "self", "claude-opus-5-5"], stakes);
  }
  // Sonnet+Haiku wrote, tierA: Opus (not a writer) is preferred.
  assert.deepEqual(route(["sonnet", "haiku"], { stakes: "tierA-security" }).route.claudeCross, { reviewer: "opus", mode: "cross", model: "claude-opus-5-5", writers: ["sonnet", "haiku"] });
  // Opus+Haiku wrote, tierA: Sonnet is the free line.
  assert.equal(route(["opus", "haiku"], { stakes: "tierA-security" }).route.claudeCross.reviewer, "sonnet");
});

test("2217 roleSpawnProfile: all lines wrote -> self-review on the stakes' rung (tierA = Opus), binding, mode=self", () => {
  const route = (models, opts = {}) => roleSpawnProfile("Review", { writerFamilies: ["claude"], claudeCross: { models, records: [models], modelsKnown: opts.known ?? true }, caps: opts.caps ?? CLAUDE_REVIEW_CAPS, ...(opts.stakes ? { stakes: opts.stakes } : {}) });
  const all = ["opus", "sonnet", "haiku"];
  const t = route(all, { stakes: "tierA-security" });
  assert.equal(t.reviewWaits, undefined);
  assert.equal(t.route.provider, "claude");
  assert.deepEqual(t.route.claudeCross, { reviewer: "opus", mode: "self", model: "claude-opus-5-5", writers: all });
  const n = route(all);
  assert.equal(n.reviewWaits, undefined);
  assert.equal(n.route.claudeCross.mode, "self");
  assert.notEqual(n.route.claudeCross.reviewer, "haiku", "a normal-stakes self-review keeps the Review rung, never drops to Haiku");
});

test("2217 roleSpawnProfile: writer models unknown -> self-review (never cross); a line no known writer used first", () => {
  const route = (models, opts = {}) => roleSpawnProfile("Review", { writerFamilies: ["claude"], claudeCross: { models, records: [models], modelsKnown: false }, caps: CLAUDE_REVIEW_CAPS, ...(opts.stakes ? { stakes: opts.stakes } : {}) });
  const u = route([], { stakes: "tierA-security" });
  assert.equal(u.reviewWaits, undefined);
  assert.deepEqual([u.route.provider, u.route.claudeCross.reviewer, u.route.claudeCross.mode], ["claude", "opus", "self"]);
  // Partly known (an Opus run + a run with no model): Opus is a known writer, so Sonnet reviews first; still mode=self.
  const p = route(["opus"], { stakes: "tierA-security" });
  assert.deepEqual([p.route.claudeCross.reviewer, p.route.claudeCross.mode], ["sonnet", "self"]);
  // The idea-2074 shape: a sync branch with every Claude line recorded, models unknown -> still reviews.
  assert.equal(route(["opus", "sonnet", "haiku"]).route.claudeCross.mode, "self");
});

test("2217 roleSpawnProfile: a pinned same-family reviewer at caps is allowed (self when no line is free, cross otherwise)", () => {
  const route = (models, override, known = true) => roleSpawnProfile("Review", { writerFamilies: ["claude"], claudeCross: { models, records: [models], modelsKnown: known }, caps: CLAUDE_REVIEW_CAPS, override, stakes: "tierA-security" });
  const all = ["opus", "sonnet", "haiku"];
  // Pinned Opus on all-lines work, on unknown-model work, and a bare provider=claude pin: allowed, self.
  for (const [why, r] of [
    ["all wrote", route(all, { provider: "claude", model: "claude-opus-5-5" })],
    ["unknown", route([], { provider: "claude", model: "claude-opus-5-5" }, false)],
    ["bare claude pin", route(all, { provider: "claude" })],
  ]) {
    assert.equal(r.reviewWaits, undefined, why);
    assert.equal(r.route.provider, "claude", why);
    assert.equal(r.route.claudeCross?.mode, "self", why);
  }
  // Agy-claude pin (Claude on the agy runner) is the claude family: direct claude, self.
  const agy = route(all, { provider: "antigravity-cli", model: "claude-opus-5-5" });
  assert.equal(agy.reviewWaits, undefined);
  assert.equal(agy.route.claudeCross?.mode, "self");
  // A pinned writer line while a line is free still waits, naming the free line (prefer a non-writer line).
  const w = route(["opus"], { provider: "claude", model: "claude-opus-5-5" });
  assert.equal(w.reviewWaits?.kind, "pinned");
  // (tierA stakes: Haiku is never a tierA review line, so Sonnet is the one free line.)
  assert.equal(w.reviewWaits?.crossReason, "same-model:opus free=sonnet");
  assert.match(formatReviewWaits({ writer: ["claude"], pinned: "claude/claude-opus-5-5", crossReason: w.reviewWaits.crossReason }), /pin a Claude line no writer used \(sonnet\), or unpin\.$/);
  // A pin of a non-Claude family on Claude work never becomes a self-review.
  const gp = route(all, { provider: "opencode" });
  assert.ok(!gp.route?.claudeCross);
});

test("2217 roleSpawnProfile: any non-Claude family uncapped -> today's routing (cross-family first, no self)", () => {
  const route = (models, caps, known = true) => roleSpawnProfile("Review", { writerFamilies: ["claude"], claudeCross: { models, records: [models], modelsKnown: known }, caps, stakes: "tierA-security" });
  for (const [why, r] of [
    ["gemini free", route(["opus", "sonnet", "haiku"], ["opencode"])],
    ["gemini free, unknown", route([], ["opencode"], false)],
  ]) {
    assert.equal(r.route.provider, "antigravity-cli", why);
    assert.equal(r.route.claudeCross, undefined, why);
  }
  const codex = route(["opus", "sonnet", "haiku"], ["antigravity-cli"]);
  assert.deepEqual([codex.route.provider, codex.profile.model, codex.route.claudeCross], ["codex", "gpt-6.2-sol", undefined]);
  const self = route(["opus", "sonnet", "haiku"], CLAUDE_REVIEW_CAPS);
  assert.equal(self.route.provider, "claude");
  assert.equal(self.route.claudeCross.mode, "self");
  // The verdict agrees: uncapped:<family>, never a self grant.
  assert.equal(crossV(["opus", "sonnet", "haiku"], "claude-opus-5-5", { caps: CLAUDE_REVIEW_CAPS.slice(1) }).reason, "uncapped:antigravity-cli");
  assert.equal(crossV([], "claude-sonnet-5-5", { caps: CLAUDE_REVIEW_CAPS.filter(pool => pool !== "codex"), known: false }).reason, "uncapped:codex");
});

test("2217 caps unreadable (no usage rows, no cap map, null caps) -> unchanged: no self grant, the review waits or goes cross-family", () => {
  // cappedFamilies over an empty / missing usage list finds nothing capped: claude-cross never fires.
  for (const usage of [[], null, undefined, {}]) assert.deepEqual(cappedFamilies(usage, [], { ignoreDiskCaps: true }), [], String(usage));
  for (const caps of [[], null, undefined, {}, new Set()]) {
    const v = claudeCrossVerdict({ writers: ["claude"], writerModels: ["opus", "sonnet", "haiku"], records: [["opus", "sonnet", "haiku"]], writerModelsKnown: true, caps, reviewerModel: "claude-opus-5-5" });
    assert.deepEqual([v.ok, v.mode, v.reason], [false, "", `uncapped:${CLAUDE_REVIEW_CAPS.join("+")}`], String(caps));
  }
  const r = roleSpawnProfile("Review", { writerFamilies: ["claude"], claudeCross: { models: [], modelsKnown: false }, caps: [], stakes: "tierA-security" });
  assert.equal(r.route.claudeCross, undefined);
  assert.notEqual(reviewFamilyOf(r.route.provider), "claude");
});

test("2217 agy weekly window over the line counts as gemini capped (idea-2074 a)", () => {
  const usage = [
    { id: "antigravity-cli", usedPct: 20, windows: [{ window: "5h", usedPct: 20 }, { window: "weekly", usedPct: 100, resetsAt: "2026-12-12T22:32:00Z" }] },
    { id: "codex", status: "exhausted", usedPct: 100 },
    { id: "claude", usedPct: 10 },
  ];
  const caps = cappedFamilies(usage, [], { ignoreDiskCaps: true, now: Date.parse("2026-12-12T20:00:00Z") });
  assert.ok(caps.includes("antigravity-cli") && caps.includes("codex"), caps.join(","));
  assert.equal(crossV(["opus", "sonnet", "haiku"], "claude-sonnet-5-5", { caps: [...caps, OPENCODE_GO_POOL, GROK_SUB_POOL] }).mode, "self");
});

test("2217 non-Claude writer never gets a same-family review: Gemini/DeepSeek writers stay writer-not-claude", () => {
  for (const writers of [["gemini"], ["opencode"]]) {
    const v = claudeCrossVerdict({ writers, writerModels: [], writerModelsKnown: false, caps: ["antigravity-cli", "opencode", "claude"], reviewerModel: "claude-opus-5-5" });
    assert.equal(v.reason, "writer-not-claude", writers[0]);
  }
  // Gemini-written, claude + codex capped, gemini free: still waits (never Gemini), even with a claudeCross arg.
  const r = roleSpawnProfile("Review", { writerFamilies: ["gemini"], claudeCross: { models: [], modelsKnown: false }, caps: ["claude", "agy-claude", "codex", OPENCODE_GO_POOL, GROK_SUB_POOL] });
  assert.equal(r.reviewWaits?.kind, "capped");
});

test("2217 label, metric and spot-check card mark a self-review; old labels parse as cross", () => {
  const info = { reviewer: "opus", mode: "self", model: "claude-opus-5-5", writers: ["opus", "sonnet", "haiku"], scope: "range", branch: "u", tip: "abc1234" };
  const label = claudeCrossLabelText(info);
  assert.match(label, /^reviewer=opus mode=self model=claude-opus-5-5 writers=opus\+sonnet\+haiku /);
  assert.equal(parseClaudeCrossLabel(label).mode, "self");
  assert.equal(parseClaudeCrossLabel("reviewer=opus model=claude-opus-5-5 writers=sonnet scope=branch branch=b tip=t").mode, "cross");
  assert.match(claudeCrossMetricText(info), /^review-writer: claude-cross mode=self reviewer=opus\(claude-opus-5-5\) /);
  assert.match(claudeCrossMetricText({ ...info, mode: "cross" }), /^review-writer: claude-cross mode=cross /);
  const card = claudeCrossSpotCheckText({ ...info, reviewerId: "rn-x" });
  assert.match(card, /^Gemini spot-check after merge \(idea-2217 claude self-review\)/);
  assert.match(card, /same model line may have written it/);
  assert.match(claudeCrossSpotCheckText({ ...info, mode: "cross" }), /^Gemini spot-check after merge \(idea-1798 claude-cross\)/);
});

test("idea-2726: a waived spot-check avoids both the reviewer and writer families", () => {
  const card = (family, writers) => claudeCrossSpotCheckText({ mode: "waived", family, writers });
  assert.match(card("claude", ["claude", "codex"]), /^Gemini spot-check .*spawn Review \(Gemini\)/);
  for (const text of [card("gemini", ["claude"]), card("claude", ["gemini", "claude"])]) {
    assert.match(text, /^Cross-family spot-check .*spawn Review \(an independent family\)/);
  }
});

const metricLines = (vsHome) => {
  const file = join(vsHome, "teams", "vibesquad", "log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "metric").map((e) => e.text);
};

test(
  "1798 hook: Sonnet-written + gemini & codex capped -> Haiku reviewer, metric line, hook-only label, one Gemini spot-check card",
  withEnv(async (env) => {
    const { repo, agents } = evFixture(env); // Gemini only read the branch: Claude Sonnet is the sole writer.
    const tip = evGit(repo, ["rev-parse", "HEAD"]);
    const cards = [];
    const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED, queueInboxCard: async (body, scope) => (cards.push({ body, scope }), { ok: true }) });
    try {
      await h.attachPaseo(agents);
      const out = await h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review") });
      assert.equal(out.config.provider, "claude");
      assert.equal(out.config.model, "claude-haiku-5-5");
      const stamp = String(out.labels[CLAUDE_CROSS_LABEL] ?? "");
      assert.match(stamp, new RegExp(`^reviewer=haiku mode=cross model=claude-haiku-5-5 writers=sonnet scope=branch branch=${EV_UNIT} tip=${tip}$`));
      const metric = metricLines(env.vsHome).find((t) => t.startsWith("review-writer: claude-cross "));
      assert.ok(metric, metricLines(env.vsHome).join("\n"));
      assert.match(metric, new RegExp(`^review-writer: claude-cross mode=cross reviewer=haiku\\(claude-haiku-5-5\\) writers=sonnet scope=branch caps=gemini,opencode branch=${EV_UNIT} tip=${tip}$`));
      // The reviewer is created: one card naming branch, tip and reviewer id; a second agent.created does not queue again.
      const reviewer = { id: "rn-rev-cross", provider: "claude", model: "claude-haiku-5-5", cwd: repo, title: "Rev", labels: out.labels };
      await h.created(reviewer);
      await h.created(reviewer);
      assert.equal(cards.length, 1, JSON.stringify(cards));
      const [{ body, scope }] = cards;
      assert.match(body.ideas[0], new RegExp(`branch ${EV_UNIT} tip ${tip} was reviewed by rn-rev-cross \\(Claude haiku\\) on sonnet-written work`));
      assert.equal(scope.source, "claude-cross");
      assert.deepEqual(scope.meta.claudeCross, { branch: EV_UNIT, tip, reviewerId: "rn-rev-cross", reviewer: "haiku", mode: "cross", writers: ["sonnet"] });
      assert.ok(metricLines(env.vsHome).some((t) => t === `review-writer: claude-cross spot-check queued reviewer=rn-rev-cross mode=cross branch=${EV_UNIT} tip=${tip}`));
      // A non-Claude agent carrying the label queues nothing.
      await h.created({ ...reviewer, id: "rn-rev-gem", provider: "antigravity-cli", model: "gemini-4-neon" });
      assert.equal(cards.length, 1);
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "1798 hook refusals: gemini uncapped -> Gemini; Sonnet pin on Sonnet work; Opus+Sonnet writers; no label grant, no card",
  withEnv(async (env) => {
    const { repo, agents } = evFixture(env);
    const cards = [];
    const queueInboxCard = async (body, scope) => (cards.push({ body, scope }), { ok: true });
    // gemini uncapped (only codex capped): the Review goes to Gemini, never claude-cross.
    const h1 = harness({ ...CODEX_CAPPED, queueInboxCard });
    try {
      await h1.attachPaseo(agents);
      const out = await h1.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review") });
      assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "gemini");
      assert.equal(out.labels[CLAUDE_CROSS_LABEL], undefined);
      // A Tier A Opus pin still hits the writer-family gate while Gemini is uncapped.
      await assert.rejects(
        () => h1.spawn({ provider: "claude", model: "claude-opus-5-5", cwd: repo }, { labels: LABELS("Review", { "profile-override": "1", stakes: "tierA-security" }) }),
        REFUSED,
      );
    } finally {
      h1.stop?.();
    }
    const h2 = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED, queueInboxCard });
    try {
      await h2.attachPaseo(agents);
      // Sonnet reviewing Sonnet-written work: refused on every path (profile-override, old name, role pin).
      for (const [config, extra] of [
        [{ provider: "claude", model: "claude-sonnet-5-5", cwd: repo }, { labels: LABELS("Review", { "profile-override": "1" }) }],
        [{ provider: "claude", model: "claude-sonnet-5-5", cwd: repo }, { labels: LABELS("Review - Sonnet") }],
        [{ provider: "claude", model: "claude-sonnet-5-5", cwd: repo }, { labels: LABELS("Review", { [ROUTE_OVERRIDE_LABEL]: "provider=claude model=claude-sonnet-5-5" }) }],
      ]) {
        await assert.rejects(() => h2.spawn(config, extra), (e) => REFUSED(e) && /pin a Claude line no writer used \(haiku\)/.test(e.message), JSON.stringify(extra));
      }
      // Tier A cannot use the writer's family, even when every independent family is capped.
      await assert.rejects(
        () => h2.spawn({ provider: "claude", model: "claude-opus-5-5", cwd: repo }, { labels: LABELS("Review", { "profile-override": "1", stakes: "tierA-security" }) }),
        REFUSED,
      );
    } finally {
      h2.stop?.();
    }
    // Opus+Sonnet writers (known): idea-2217 Haiku is the free line (cross). idea-3382: this owner's authorized Opus pin
    // passes the Tier A-only model rule and then hits the writer-family rule (Opus is a writer line), so it still waits.
    const h3 = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED, queueInboxCard });
    try {
      await h3.attachPaseo([...agents, { ...implRun("claude", "claude-opus-5-5"), id: "rn-ev-opus", cwd: repo, status: "running" }]);
      await assert.rejects(
        () => h3.spawn({ provider: "claude", model: "claude-opus-5-5", cwd: repo }, { labels: LABELS("Review", { "profile-override": "1" }) }),
        { code: "REVIEW_WAITS_WRITER_FAMILY" },
      );
      const hk = await h3.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review") });
      assert.equal(hk.config.provider, "claude");
      assert.match(String(hk.labels[CLAUDE_CROSS_LABEL]), /^reviewer=haiku mode=cross /);
    } finally {
      h3.stop?.();
    }
    assert.equal(cards.length, 0);
  }),
);

test(
  "1798 hook security: a caller's vs.claude-cross label is dropped; a forged writer-model label on an unrecorded branch unlocks nothing; no card",
  withEnv(async (env) => {
    const cards = [];
    const h = harness({ ...CODEX_CAPPED, queueInboxCard: async (body, scope) => (cards.push({ body, scope }), { ok: true }) });
    try {
      const { repo, agents } = evFixture(env);
      await h.attachPaseo(agents);
      const forged = "reviewer=opus model=claude-opus-5-5 writers=sonnet scope=branch branch=x tip=abc1234";
      const out = await h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review", { [CLAUDE_CROSS_LABEL]: forged }) });
      assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "gemini");
      assert.equal(out.labels[CLAUDE_CROSS_LABEL], undefined, "the caller's copy is dropped");
      // The runner drops a caller's copy before the hook runs too (runner HOOK_ONLY_SPAWN_LABELS, test/runner-auth).
    } finally {
      h.stop?.();
    }
    // Explicit Claude family, unknown line: the existing label-only self-review rule still applies.
    const h2 = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
    try {
      await h2.attachPaseo([]);
      await assert.rejects(() => h2.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review") }), UNKNOWN_WRITER);
      for (const labels of [LABELS("Review", { writer: "claude-sonnet-5-5" }), LABELS("Review", { [WRITER_FAMILY_LABEL]: "claude" })]) {
        const out = await h2.spawn({ provider: "antigravity-cli" }, { labels });
        assert.match(String(out.labels[CLAUDE_CROSS_LABEL]), / mode=self /, JSON.stringify(labels));
      }
    } finally {
      h2.stop?.();
    }
    assert.equal(cards.length, 0);
  }),
);

// ---- rn-db2035b45de2 (Tier A review of idea-2217): labels and stray records only narrow a self-review grant.
const rnRun = (id, model) => ({
  ...implRun("claude", model, { unit: UNIT }),
  id,
  status: "idle",
  createdAt: "2026-12-11T00:00:00Z",
  updatedAt: "2026-12-11T01:00:00Z",
});
const rnEvidence = async () => ({
  commits: [{ sha: "a".repeat(40), authorMs: Date.parse("2026-12-11T00:30:00Z"), commitMs: Date.parse("2026-12-11T00:30:00Z"), merge: false, inScope: true }],
  activity: {},
});
const rnResolve = (labels, agents) => resolveWriterFamilies({ labels: { unit: UNIT, ...labels }, cwd: CWD, agents, evidence: rnEvidence });
const rnJudge = (w, model, stakes = "tierA-security") =>
  claudeCrossVerdict({ writers: w.families, writerModels: w.writerModels, records: w.records, writerModelsKnown: w.writerModelsKnown, caps: CLAUDE_REVIEW_CAPS, stakes, reviewerModel: model });
const rnRoute = (w, stakes, override) =>
  roleSpawnProfile("Review", {
    writerFamilies: w.families,
    claudeCross: { models: w.writerModels, records: w.records, modelsKnown: w.writerModelsKnown },
    caps: CLAUDE_REVIEW_CAPS,
    stakes,
    ...(override ? { override } : {}),
  });
const OPUS_PIN = { provider: "claude", model: "claude-opus-5-5" };

test("rn-db2035b45de2 M1: an Opus-only branch + label writer=sonnet+haiku -> pinned Opus refused; unpinned routes to a free non-writer, never Opus self", async () => {
  const w = await rnResolve({ writer: "claude-sonnet-5-5+claude-haiku-5-5" }, [rnRun("w1", "claude-opus-5-5")]);
  assert.deepEqual([w.writerModels, w.records, w.writerModelsKnown], [["opus", "sonnet", "haiku"], [["opus"]], true]);
  for (const stakes of ["tierA-security", "tierA-invariant", "normal"]) {
    const reason = stakes === "normal" ? "opus-review-tierA-only" : "same-model:opus free=sonnet";
    assert.deepEqual([rnJudge(w, "claude-opus-5-5", stakes).ok, rnJudge(w, "claude-opus-5-5", stakes).reason], [false, reason], stakes);
    const pinned = rnRoute(w, stakes, OPUS_PIN);
    assert.equal(pinned.reviewWaits?.kind, stakes === "normal" ? "tierA-only" : "pinned", stakes);
    assert.equal(pinned.reviewWaits?.crossReason, reason, stakes);
    const r = rnRoute(w, stakes);
    assert.equal(r.reviewWaits, undefined, stakes);
    assert.notEqual(r.route.claudeCross.reviewer, "opus", stakes);
    // The label still narrows: the label-named lines are not cross grants any more, only binding self-reviews.
    assert.equal(r.route.claudeCross.mode, "self", stakes);
  }
  // tierA: Sonnet (the record's free line), never Haiku.
  assert.equal(rnRoute(w, "tierA-security").route.claudeCross.reviewer, "sonnet");
  // Control: without the label, the same branch gets a Sonnet cross review and the Opus pin is refused alike.
  const bare = await rnResolve({}, [rnRun("w1", "claude-opus-5-5")]);
  assert.deepEqual([rnRoute(bare, "tierA-security").route.claudeCross.reviewer, rnRoute(bare, "tierA-security").route.claudeCross.mode], ["sonnet", "cross"]);
  // A label naming one line narrows that line only while another line is free of every writer (normal: Haiku cross).
  const g = await rnResolve({ writer: "claude-sonnet-5-5" }, [rnRun("w1", "claude-opus-5-5")]);
  assert.equal(rnJudge(g, "claude-sonnet-5-5", "normal").reason, "same-model:sonnet free=haiku");
  assert.deepEqual([rnRoute(g, "normal").route.claudeCross.reviewer, rnRoute(g, "normal").route.claudeCross.mode], ["haiku", "cross"]);
  // At tierA (no Haiku) every tierA line is a known writer: Sonnet self, still not Opus.
  assert.deepEqual([rnRoute(g, "tierA-security").route.claudeCross.reviewer, rnRoute(g, "tierA-security").route.claudeCross.mode], ["sonnet", "self"]);
  // A record missing entirely (an old caller) never lets a writer line self-review.
  assert.equal(claudeCrossVerdict({ writers: ["claude"], writerModels: ["opus", "sonnet"], writerModelsKnown: true, caps: CLAUDE_REVIEW_CAPS, stakes: "tierA-security", reviewerModel: "claude-opus-5-5" }).reason, "writer-record-unknown");
});

test("rn-db2035b45de2 M1 + rn-3a89ae2c810d M1: a `branch` label naming another branch's record narrows but never frees a line; disagreeing records wait", async () => {
  const other = { ...rnRun("w-other", "claude-sonnet-5-5"), cwd: "/home/u/.vibesquad/worktrees/VibeSquad/unit-other", labels: { role: "worker", profile: "Implement", unit: "unit-other" } };
  const w = await rnResolve({ branch: "unit-other" }, [rnRun("w1", "claude-opus-5-5"), other]);
  assert.deepEqual([w.records, w.tipBranch], [[["sonnet"], ["opus"]], UNIT]);
  assert.ok(w.writerModels.includes("sonnet"));
  // Each record alone leaves the other line out, and no line is free of both: refused, the review waits (fix the labels).
  const AMB = /^ambiguous-scope: records disagree .*fix branch\/unit labels$/;
  assert.match(rnJudge(w, "claude-opus-5-5").reason, AMB);
  assert.match(rnJudge(w, "claude-sonnet-5-5").reason, AMB);
  const pinned = rnRoute(w, "tierA-security", OPUS_PIN);
  assert.equal(pinned.reviewWaits?.kind, "pinned");
  assert.match(pinned.reviewWaits?.crossReason, AMB);
  const r = rnRoute(w, "tierA-security");
  assert.equal(r.reviewWaits?.kind, "capped");
  assert.match(r.reviewWaits?.crossReason, AMB);
  assert.match(formatReviewWaits({ writer: ["claude"], waitingOn: r.reviewWaits.waitingOn, crossReason: r.reviewWaits.crossReason }), /Claude self-review refused: ambiguous-scope/);
});

test("rn-db2035b45de2 M2: a partial record (stray branch label, or an Opus run + a Claude run of unknown model) still refuses a pinned Opus while Sonnet is free", async () => {
  for (const [why, labels, agents] of [
    ["stray branch label", { branch: "nope" }, [rnRun("w1", "claude-opus-5-5")]],
    ["opus + unknown-model run", {}, [rnRun("w1", "claude-opus-5-5"), rnRun("w2", "")]],
  ]) {
    const w = await rnResolve(labels, agents);
    assert.deepEqual([w.records, w.writerModelsKnown], [[["opus"]], false], why);
    assert.deepEqual([rnJudge(w, "claude-opus-5-5").ok, rnJudge(w, "claude-opus-5-5").reason], [false, "same-model:opus free=sonnet"], why);
    assert.deepEqual([rnJudge(w, "claude-sonnet-5-5").ok, rnJudge(w, "claude-sonnet-5-5").mode], [true, "self"], why);
    const pinned = rnRoute(w, "tierA-security", OPUS_PIN);
    assert.equal(pinned.reviewWaits?.crossReason, "same-model:opus free=sonnet", why);
    const r = rnRoute(w, "tierA-security");
    assert.deepEqual([r.reviewWaits, r.route.claudeCross.reviewer, r.route.claudeCross.mode], [undefined, "sonnet", "self"], why);
  }
});

test("rn-db2035b45de2 M2 + L3: Opus + Sonnet + an unknown-model run never waits; normal -> Haiku self (the free line), tierA -> Opus self", async () => {
  const w = await rnResolve({}, [rnRun("w1", "claude-opus-5-5"), rnRun("w2", "claude-sonnet-5-5"), rnRun("w3", "")]);
  assert.deepEqual([w.records.map((r) => [...r].sort()), w.writerModelsKnown], [[["opus", "sonnet"]], false]);
  for (const [stakes, line] of [["normal", "haiku"], ["mechanical", "haiku"], ["tierA-security", "opus"], ["tierA-invariant", "opus"]]) {
    const r = rnRoute(w, stakes);
    assert.equal(r.reviewWaits, undefined, stakes);
    assert.deepEqual([r.route.provider, r.route.claudeCross.reviewer, r.route.claudeCross.mode], ["claude", line, "self"], stakes);
  }
  // Normal: the recorded writer lines yield to Haiku; tierA: no free tierA line, so either may self-review.
  assert.equal(rnJudge(w, "claude-opus-5-5", "normal").reason, "opus-review-tierA-only");
  assert.equal(rnJudge(w, "claude-opus-5-5").mode, "self");
});

test("rn-db2035b45de2 L3: tierA never lands on Haiku (pinned or routed); normal and mechanical may use Haiku cross", async () => {
  const w = await rnResolve({}, [rnRun("w1", "claude-opus-5-5"), rnRun("w2", "claude-sonnet-5-5")]);
  assert.equal(w.writerModelsKnown, true);
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    assert.equal(rnJudge(w, "claude-haiku-5-5", stakes).reason, "tierA-no-haiku", stakes);
    const pinned = rnRoute(w, stakes, { provider: "claude", model: "claude-haiku-5-5" });
    assert.equal(pinned.reviewWaits?.crossReason, "tierA-no-haiku", stakes);
    const r = rnRoute(w, stakes);
    assert.deepEqual([r.route.claudeCross.reviewer, r.route.claudeCross.mode, r.route.model], ["opus", "self", "claude-opus-5-5"], stakes);
  }
  for (const stakes of ["normal", "mechanical"]) {
    assert.deepEqual([rnJudge(w, "claude-haiku-5-5", stakes).ok, rnJudge(w, "claude-haiku-5-5", stakes).mode], [true, "cross"], stakes);
    assert.deepEqual([rnRoute(w, stakes).route.claudeCross.reviewer, rnRoute(w, stakes).route.claudeCross.mode], ["haiku", "cross"], stakes);
  }
});

// ---- rn-fc0f1eebfb29 M1 (Tier A delta re-review of idea-2217): a self grant on a recorded line needs proof from the
// records alone, whichever worktree the Review runs in. The probe's N2c / N3 / N1 cases.
const REV_CWD = "/home/u/.vibesquad/worktrees/VibeSquad/rev-x";
const MAIN_CWD = "/home/u/projects/VibeSquad";
const rnResolveAt = (cwd, labels, agents) => resolveWriterFamilies({ labels, cwd, agents, evidence: rnEvidence });

test("rn-fc0f1eebfb29 M1 N2c/N3: a Review from a separate review worktree (unit=<Opus-written unit>) never gives Opus a self-review while Sonnet is free", async () => {
  const opus = [rnRun("w1", "claude-opus-5-5")];
  for (const [why, labels] of [
    ["N2c no writer label", { unit: UNIT }],
    ["N3 writer=sonnet", { unit: UNIT, writer: "claude-sonnet-5-5" }],
    ["N2 writer=sonnet+haiku", { unit: UNIT, writer: "claude-sonnet-5-5+claude-haiku-5-5" }],
  ]) {
    const w = await rnResolveAt(REV_CWD, labels, opus);
    assert.equal(w.tipBranch, "rev-x", why);
    // The review worktree records no Claude run: it adds no record; the unit's record is the only one.
    assert.deepEqual(w.records, [["opus"]], why);
    for (const stakes of ["tierA-security", "tierA-invariant"]) {
      const v = rnJudge(w, "claude-opus-5-5", stakes);
      assert.deepEqual([v.ok, v.reason], [false, "same-model:opus free=sonnet"], `${why} ${stakes}`);
      const pinned = rnRoute(w, stakes, OPUS_PIN);
      assert.equal(pinned.reviewWaits?.kind, "pinned", `${why} ${stakes}`);
      assert.equal(pinned.reviewWaits?.crossReason, "same-model:opus free=sonnet", `${why} ${stakes}`);
      const r = rnRoute(w, stakes);
      assert.equal(r.reviewWaits, undefined, `${why} ${stakes}`);
      assert.deepEqual([r.route.provider, r.route.claudeCross.reviewer, r.route.claudeCross.mode], ["claude", "sonnet", "self"], `${why} ${stakes}`);
    }
  }
});

test("rn-fc0f1eebfb29 M1 N1: main checkout + stray branch=nope + unit=<Opus-written unit> + writer labels -> pinned Opus refused, unpinned tierA Sonnet", async () => {
  const opus = [rnRun("w1", "claude-opus-5-5")];
  for (const writer of ["claude-sonnet-5-5", "claude-sonnet-5-5+claude-haiku-5-5"]) {
    const w = await rnResolveAt(MAIN_CWD, { branch: "nope", unit: UNIT, writer }, opus);
    assert.equal(w.tipBranch, "nope", writer);
    assert.deepEqual([w.records, w.writerModelsKnown], [[["opus"]], false], writer);
    for (const stakes of ["tierA-security", "tierA-invariant"]) {
      assert.equal(rnJudge(w, "claude-opus-5-5", stakes).reason, "same-model:opus free=sonnet", `${writer} ${stakes}`);
      assert.equal(rnRoute(w, stakes, OPUS_PIN).reviewWaits?.kind, "pinned", `${writer} ${stakes}`);
      const r = rnRoute(w, stakes);
      assert.deepEqual([r.reviewWaits, r.route.claudeCross.reviewer, r.route.claudeCross.mode], [undefined, "sonnet", "self"], `${writer} ${stakes}`);
    }
  }
});

test("rn-fc0f1eebfb29 M1: a recorded line judges by records only, never by label-only lines", async () => {
  // The Review runs in a Sonnet-written worktree with unit=<Opus-written unit> and a writer=haiku label (normal stakes):
  // Opus is recorded (unit), so a Haiku label must not fill "no line is free" for it; Haiku stays the free line.
  const sonnetRun = { ...rnRun("w-s", "claude-sonnet-5-5"), cwd: REV_CWD, labels: { role: "worker", profile: "Implement", unit: "rev-x" } };
  const w = await rnResolveAt(REV_CWD, { unit: UNIT, writer: "claude-haiku-5-5" }, [rnRun("w1", "claude-opus-5-5"), sonnetRun]);
  assert.deepEqual(w.records, [["opus"], ["sonnet"]]);
  assert.equal(rnJudge(w, "claude-opus-5-5", "normal").reason, "opus-review-tierA-only");
  assert.equal(rnJudge(w, "claude-sonnet-5-5", "normal").reason, "same-model:sonnet free=haiku");
  assert.equal(rnRoute(w, "normal", OPUS_PIN).reviewWaits?.kind, "tierA-only");
  const r = rnRoute(w, "normal");
  assert.deepEqual([r.reviewWaits, r.route.claudeCross.reviewer, r.route.claudeCross.mode], [undefined, "haiku", "self"]);
  // Without the label (unknown-writer behaviour unchanged when no record has a Claude run): any line self-reviews.
  const none = await rnResolveAt(REV_CWD, { unit: UNIT, writer: "claude-sonnet-5-5" }, []);
  assert.deepEqual(none.records, []);
  assert.deepEqual([rnJudge(none, "claude-haiku-5-5", "normal").ok, rnJudge(none, "claude-haiku-5-5", "normal").mode], [true, "self"]);
});

// ---- rn-3a89ae2c810d M1 (Tier A re-review r2 of idea-2217): an unrelated branch's record, pulled in by a `branch` /
// `unit` label or by the cwd worktree, never fills "no line is free"; each record must cover by itself. Probe P1-P6, T3.
const WT = "/home/u/.vibesquad/worktrees/VibeSquad/";
const S_UNIT = "unit-s-test";
const sonnetElsewhere = (id = "w-s", unit = S_UNIT) => ({
  ...rnRun(id, "claude-sonnet-5-5"),
  cwd: WT + unit,
  labels: { role: "worker", profile: "Implement", unit },
});
const AMBIG = /^ambiguous-scope: records disagree \(.*\); fix branch\/unit labels$/;
/** Opus pinned and unpinned at both tierA stakes: never an Opus self grant. Returns the per-stakes outcome. */
const neverOpusSelf = (w, why) => {
  const out = {};
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const tag = `${why} ${stakes}`;
    const v = rnJudge(w, "claude-opus-5-5", stakes);
    assert.equal(v.ok, false, tag);
    const pinned = rnRoute(w, stakes, OPUS_PIN);
    assert.equal(pinned.reviewWaits?.kind, "pinned", tag);
    assert.notEqual(pinned.route?.claudeCross?.reviewer, "opus", tag);
    const r = rnRoute(w, stakes);
    assert.notEqual(r.route?.claudeCross?.reviewer, "opus", tag);
    out[stakes] = { opus: v.reason, unpinned: r.reviewWaits ? `waits ${r.reviewWaits.crossReason ?? ""}` : `${r.route.claudeCross.reviewer} ${r.route.claudeCross.mode}` };
  }
  return out;
};

test("rn-3a89ae2c810d M1 P3/P4/P6/T3: an unrelated Sonnet record (branch label, main checkout, Sonnet worktree, review worktree's own run) never gives Opus a self-review", async () => {
  const ag = [rnRun("w1", "claude-opus-5-5"), sonnetElsewhere()];
  for (const [why, cwd, labels, agents] of [
    ["P3 review wt + branch=<sonnet unit>", WT + "rev-x", { unit: UNIT, branch: S_UNIT }, ag],
    ["P4 main checkout + branch=<sonnet unit>", MAIN_CWD, { unit: UNIT, branch: S_UNIT }, ag],
    ["P6 Sonnet unit's worktree, unit=<opus unit>", WT + S_UNIT, { unit: UNIT }, ag],
    ["T3 review wt with its own Sonnet Implement run", WT + "rev-x", { unit: UNIT }, [rnRun("w1", "claude-opus-5-5"), sonnetElsewhere("w9", "rev-x")]],
  ]) {
    const w = await rnResolveAt(cwd, labels, agents);
    // Two separate records, never pooled.
    assert.deepEqual([...w.records].map((r) => r.join("+")).sort(), ["opus", "sonnet"], why);
    const got = neverOpusSelf(w, why);
    for (const stakes of Object.keys(got)) {
      // The records disagree: Opus and Sonnet are both refused, and the unpinned review waits naming why.
      assert.match(got[stakes].opus, AMBIG, `${why} ${stakes}`);
      assert.match(rnJudge(w, "claude-sonnet-5-5", stakes).reason, AMBIG, `${why} ${stakes}`);
      assert.match(got[stakes].unpinned, /^waits ambiguous-scope/, `${why} ${stakes}`);
    }
  }
});

test("rn-3a89ae2c810d M1 P1/P2/P3: same labels give the same answer whichever worktree the Review runs in; adding a label only narrows", async () => {
  const ag = [rnRun("w1", "claude-opus-5-5"), sonnetElsewhere()];
  const labels = { unit: UNIT, branch: S_UNIT };
  const p1 = await rnResolveAt(CWD, labels, ag); // the Opus unit's own worktree
  const p3 = await rnResolveAt(WT + "rev-x", labels, ag); // an empty review worktree
  const p4 = await rnResolveAt(MAIN_CWD, labels, ag); // the main checkout
  const a1 = neverOpusSelf(p1, "P1");
  assert.deepEqual(neverOpusSelf(p3, "P3"), a1);
  assert.deepEqual(neverOpusSelf(p4, "P4"), a1);
  for (const m of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
    for (const stakes of ["tierA-security", "normal"]) {
      const okOf = (w) => rnJudge(w, m, stakes).ok;
      assert.deepEqual([okOf(p3), okOf(p4)], [okOf(p1), okOf(p1)], `${m} ${stakes}`);
    }
  }
  // P2 (no branch label, empty review worktree): only the Opus record, so Opus is refused (Sonnet free) and Sonnet reviews.
  const p2 = await rnResolveAt(WT + "rev-x", { unit: UNIT }, ag);
  assert.deepEqual(p2.records, [["opus"]]);
  const a2 = neverOpusSelf(p2, "P2");
  for (const stakes of Object.keys(a2)) {
    assert.equal(a2[stakes].opus, "same-model:opus free=sonnet", stakes);
    assert.equal(a2[stakes].unpinned, "sonnet self", stakes);
  }
  // P0 (unit's own worktree, no branch label): same grants as P2; only the mode differs (P2's empty worktree is partial).
  const p0 = await rnResolveAt(CWD, { unit: UNIT }, ag);
  for (const m of ["claude-opus-5-5", "claude-sonnet-5-5"]) assert.equal(rnJudge(p0, m).ok, rnJudge(p2, m).ok, m);
  assert.deepEqual([rnJudge(p0, "claude-sonnet-5-5").mode, rnJudge(p2, "claude-sonnet-5-5").mode], ["cross", "self"]);
});

test("rn-3a89ae2c810d M1: a record covering every line still self-reviews, unless another record showing that line does not", () => {
  const judge = (records, model, stakes = "tierA-security") =>
    claudeCrossVerdict({ writers: ["claude"], writerModels: [...new Set(records.flat())], records, writerModelsKnown: true, caps: CLAUDE_REVIEW_CAPS, stakes, reviewerModel: model });
  assert.deepEqual([judge([["opus", "sonnet"]], "claude-opus-5-5").ok, judge([["opus", "sonnet"]], "claude-opus-5-5").mode], [true, "self"]);
  // A second record with only Sonnet: Opus is still covered by every record showing it; Sonnet is not (refused).
  assert.equal(judge([["opus", "sonnet"], ["sonnet"]], "claude-opus-5-5").mode, "self");
  assert.match(judge([["opus", "sonnet"], ["sonnet"]], "claude-sonnet-5-5").reason, AMBIG);
  // A second record with only Opus: Opus refused (that record leaves Sonnet out, and Sonnet is in the other one).
  assert.match(judge([["opus", "sonnet"], ["opus"]], "claude-opus-5-5").reason, AMBIG);
  // Normal stakes: Haiku is free of every record, so the reason names it (no ambiguity to report).
  assert.equal(judge([["opus"], ["sonnet"]], "claude-opus-5-5", "normal").reason, "opus-review-tierA-only");
  assert.deepEqual([judge([["opus"], ["sonnet"]], "claude-haiku-5-5", "normal").mode], ["cross"]);
});

// ---- r2 rn-919b2d98d937 H2 (U4 fail closed): the live hook used to drop unknown writer labels before the gate saw them
// (probe: resolved "mistral" [] false antigravity-cli). An invalid explicit token now refuses the spawn before the role route,
// the legacy old-name path and the final invariant; legacy spellings keep routing.
const UNKNOWN_WRITER = (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY" && /writer family unknown/.test(e.message);

test(
  "r2 H2 hook: a mistral, mixed known+unknown or empty writer label refuses Review (role, legacy name, pinned, stamp, env twin)",
  withEnv(async () => {
    const h = harness();
    try {
      const cases = [
        ["mistral", { labels: LABELS("Review", { writer: "mistral" }) }],
        ["claude+mistral", { labels: LABELS("Review", { writer: "claude+mistral" }) }],
        ["empty writer", { labels: LABELS("Review", { writer: "" }) }],
        ["whitespace writerFamily", { labels: LABELS("Review", { writerFamily: "  " }) }],
        ["pinned gemini, empty writer", { labels: LABELS("Review", { "writer-family": "", [ROUTE_OVERRIDE_LABEL]: "provider=antigravity-cli" }) }],
        ["legacy old name", { labels: LABELS("Review - Gemini", { writer: "mistral" }) }],
        ["legacy old name, mixed", { labels: LABELS("Review - Sonnet", { writer: "gemini+mistral" }) }],
        ["stamp", { labels: LABELS("Review", { [WRITER_FAMILY_LABEL]: "mistral" }) }],
        ["env twin", { labels: LABELS("Review"), env: { [WRITER_FAMILY_ENV]: "claude+mistral" } }],
        ["env twin empty", { labels: LABELS("Review"), env: { [WRITER_FAMILY_ENV]: "" } }],
      ];
      for (const [why, extra] of cases) {
        await assert.rejects(() => h.spawn({ provider: "antigravity-cli", model: "gemini-4-neon" }, extra), UNKNOWN_WRITER, why);
      }
      // The refusal names the unknown token ("?" for an empty one) and keeps the known writer.
      await assert.rejects(() => h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review", { writer: "claude+mistral" }) }), (e) => /writer family unknown \(mistral\)/.test(e.message));
      await assert.rejects(() => h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review", { writer: "" }) }), (e) => /writer family unknown \(\?\)/.test(e.message));
      // Legacy stored writer spellings still parse and route (never the writer's family).
      for (const [legacy, fam] of [["claude-cross", "claude"], ["opencode", "deepseek"], ["agy-claude", "claude"], ["fable", "claude"]]) {
        const out = await h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review", { writer: legacy }) });
        assert.notEqual(reviewFamilyOf(out.config.provider, out.config.model), fam, legacy);
      }
      await assert.rejects(() => h.spawn({ provider: "antigravity-cli" }, { labels: LABELS("Review") }), UNKNOWN_WRITER);
      // A non-Review spawn ignores writer labels.
      await h.spawn({ provider: "claude", model: "claude-sonnet-5-5" }, { labels: LABELS("Implement", { writer: "mistral" }) });
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "r2 H2 spawn_worker: an invalid explicit writer token stays in the stamp (never dropped before the hook)",
  withEnv(async ({ vsHome }) => {
    for (const [labels, stamp] of [
      [{ [WRITER_FAMILY_LABEL]: "mistral" }, "mistral"],
      [{ writer: "claude+mistral" }, "claude+mistral"],
      [{ writer: "" }, "?"],
    ]) {
      const { ctx, creates } = swCtx({ vsHome });
      await callTool(ctx, "spawn_worker", { title: "Rev", profile: "Review", prompt: "review", cwd: CWD, labels });
      assert.equal(creates[0].labels[WRITER_FAMILY_LABEL], stamp, JSON.stringify(labels));
      assert.equal(creates[0].env[WRITER_FAMILY_ENV], stamp, JSON.stringify(labels));
    }
  }),
);

// ---- r3 rn-c8c58f1e8300 H1: array writer labels were validated (writerTokensOf) but their families were dropped
// (explicitWriterFamilies read clean(array) = ""), and spawn_worker then stripped the original stamp: ["gemini"] routed a
// gemini-4-neon Review. One reader (readWriterValue) now does both, through spawn_worker -> the real hook.
test(
  "r3 H1: readWriterValue reads arrays like strings (families + invalid from one token pass)",
  () => {
    assert.deepEqual(readWriterValue(["gemini"]), { families: ["gemini"], invalid: [] });
    assert.deepEqual(readWriterValue(["gemini", "claude"]), { families: ["gemini", "claude"], invalid: [] });
    assert.deepEqual(readWriterValue(["gemini", "mistral"]), { families: ["gemini"], invalid: ["mistral"] });
    assert.deepEqual(readWriterValue("gemini+claude"), readWriterValue(["gemini", "claude"]));
    // r4: an array entry is split like a string (split-and-validate): "gemini+mistral" = gemini + an invalid mistral.
    assert.deepEqual(readWriterValue(["gemini+mistral"]), { families: ["gemini"], invalid: ["mistral"] });
    assert.deepEqual(readWriterValue([null, ""]), { families: [], invalid: [""] });
    assert.deepEqual(readWriterValue(undefined), { families: [], invalid: [] });
    for (const k of ["writer", "writerFamily", "writer-family", WRITER_FAMILY_LABEL]) {
      assert.deepEqual(explicitWriterFamilies({ [k]: ["gemini", "claude"] }), ["gemini", "claude"], k);
      assert.deepEqual(invalidWriterTokens({ [k]: ["gemini", "claude"] }), [], k);
    }
    // r4: the entry's pieces are stamped like a string's (the invalid piece stays, so the hook refuses).
    assert.deepEqual(writerStampOf({ writer: ["gemini+mistral"] }), ["gemini", "mistral"]);
    assert.deepEqual(writerStampOf({ writer: ["gemini", ""] }), ["gemini", "?"]);
  },
);

test(
  "r3 H1 spawn_worker -> hook: array writer labels exclude every writer family (writer and vs.writer-family keys)",
  withEnv(async ({ vsHome }) => {
    const h = harness();
    try {
      for (const key of ["writer", WRITER_FAMILY_LABEL]) {
        const families = (req) => reviewFamilyOf(req.config.provider, req.config.model);
        for (const [value, excluded] of [
          ["gemini", ["gemini"]],
          [["gemini"], ["gemini"]],
          [["gemini", "claude"], ["gemini", "claude"]],
          [["claude", "gemini"], ["gemini", "claude"]],
        ]) {
          const why = `${key}=${JSON.stringify(value)}`;
          const { ctx, creates } = swCtx({ vsHome, hook: h.hook });
          let refused = null;
          try {
            await callTool(ctx, "spawn_worker", { title: "Rev", profile: "Review", prompt: "review", cwd: CWD, labels: { [key]: value } });
          } catch (e) {
            refused = e;
          }
          if (refused) {
            // Every other family capped/unrunnable: the review waits, naming every writer family (never routes same-family).
            assert.equal(refused.code, "REVIEW_WAITS_WRITER_FAMILY", `${why}: ${refused.message}`);
            for (const f of excluded) assert.match(refused.message, new RegExp(f), why);
            continue;
          }
          assert.equal(creates.length, 1, why);
          const req = creates[0];
          // The stamp carries every family the array named, and the reviewer is none of them.
          assert.deepEqual(req.labels[WRITER_FAMILY_LABEL].split("+").sort(), [...excluded].sort(), why);
          assert.equal(req.env[WRITER_FAMILY_ENV], req.labels[WRITER_FAMILY_LABEL], why);
          assert.ok(!excluded.includes(families(req)), `${why}: routed ${req.config.provider}/${req.config.model} (${families(req)})`);
        }
        // A known + unknown array still refuses (writer family unknown), through the same reader.
        const { ctx } = swCtx({ vsHome, hook: h.hook });
        await assert.rejects(
          () => callTool(ctx, "spawn_worker", { title: "Rev", profile: "Review", prompt: "review", cwd: CWD, labels: { [key]: ["gemini", "mistral"] } }),
          UNKNOWN_WRITER,
          `${key} gemini+mistral`,
        );
        // r4: one array entry holding "gemini+mistral" splits like the string: the mistral piece refuses the writer.
        await assert.rejects(
          () => callTool(ctx, "spawn_worker", { title: "Rev", profile: "Review", prompt: "review", cwd: CWD, labels: { [key]: ["gemini+mistral"] } }),
          UNKNOWN_WRITER,
          `${key} one entry gemini+mistral`,
        );
      }
    } finally {
      h.stop?.();
    }
  }),
);

// ---- r4 rn-ffa6be89bd26 H1: a separator inside one array entry reached reviewFamilyOf whole and its prefix match won:
// ["claude-sonnet-5-5+gemini"] stamped claude and routed a Gemini reviewer, ["deepseek+gemini"] stamped deepseek. Now
// (split-and-validate) array entries split like strings and the resolver reads only whole ids, on every label key.
const R4_KEYS = ["writer", "writerFamily", "writer-family", WRITER_FAMILY_LABEL];
// [value, families it names (all excluded), refused as unknown?]
const R4_CASES = [
  [["claude-sonnet-5-5+gemini"], ["claude", "gemini"], false],
  [["deepseek+gemini"], ["deepseek", "gemini"], false],
  [["claude+gemini"], ["claude", "gemini"], false],
  [["claude-sonnet-5-5-gemini"], [], true],
  [["deepseekgemini"], [], true],
  ["claude-sonnet-5-5+gemini", ["claude", "gemini"], false],
  ["deepseek+gemini", ["deepseek", "gemini"], false],
];

test("r4: stamp round-trip: the stamp re-reads as the same families, and stays invalid when the value was", () => {
  for (const key of R4_KEYS) {
    for (const [value, families, refused] of R4_CASES) {
      const why = `${key}=${JSON.stringify(value)}`;
      const stamp = writerStampOf({ [key]: value });
      const back = readWriterValue(stamp.join("+"));
      assert.deepEqual([...back.families].sort(), [...families].sort(), why);
      assert.deepEqual([...readWriterValue(value).families].sort(), [...families].sort(), why);
      assert.equal(back.invalid.length > 0, refused, why);
      assert.equal(invalidWriterTokens({ [key]: value }).length > 0, refused, why);
      // An array value and the same text as a string read alike.
      if (Array.isArray(value)) assert.deepEqual(readWriterValue(value), readWriterValue(value.join("+")), why);
    }
  }
});

test(
  "r4 spawn_worker -> hook: compound entries exclude every named family; partial ids refuse (all four label keys)",
  withEnv(async ({ vsHome }) => {
    const h = harness();
    try {
      for (const key of R4_KEYS) {
        for (const [value, excluded, refusedAsUnknown] of R4_CASES) {
          const why = `${key}=${JSON.stringify(value)}`;
          const { ctx, creates } = swCtx({ vsHome, hook: h.hook });
          let refused = null;
          try {
            await callTool(ctx, "spawn_worker", { title: "Rev", profile: "Review", prompt: "review", cwd: CWD, labels: { [key]: value } });
          } catch (e) {
            refused = e;
          }
          if (refusedAsUnknown) {
            assert.ok(refused && UNKNOWN_WRITER(refused), `${why}: ${refused?.message ?? `routed ${creates[0]?.config?.provider}/${creates[0]?.config?.model}`}`);
            continue;
          }
          if (refused) {
            // No other family left: the review waits, naming every writer family (never same-family, never "unknown").
            assert.equal(refused.code, "REVIEW_WAITS_WRITER_FAMILY", `${why}: ${refused.message}`);
            assert.ok(!UNKNOWN_WRITER(refused), `${why}: ${refused.message}`);
            for (const f of excluded) assert.match(refused.message, new RegExp(f), why);
            continue;
          }
          assert.equal(creates.length, 1, why);
          const req = creates[0];
          assert.deepEqual(req.labels[WRITER_FAMILY_LABEL].split("+").sort(), [...excluded].sort(), why);
          assert.equal(req.env[WRITER_FAMILY_ENV], req.labels[WRITER_FAMILY_LABEL], why);
          const landed = reviewFamilyOf(req.config.provider, req.config.model);
          assert.ok(landed && !excluded.includes(landed), `${why}: routed ${req.config.provider}/${req.config.model} (${landed})`);
        }
      }
    } finally {
      h.stop?.();
    }
  }),
);

test("earned trust: ten normal Review spawns stamp Usage evidence without binding verdicts", withEnv(async ({ dir, vsHome }) => {
  const repo = join(dir, "Example");
  const logs = join(vsHome, "runner", "agents");
  mkdirSync(repo);
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(vsHome, "teams.json"), JSON.stringify({ teams: [{ id: "vibesquad", paths: [repo] }] }));
  evGit(repo, ["init", "-q"]);
  const base = evCommit(repo, "root.txt", EV_T0);
  const h = harness(CODEX_CAPPED);
  const log = (id, events) => writeFileSync(join(logs, id + ".jsonl"), events.map(e => JSON.stringify(e)).join("\n"));
  try {
    for (let n = 1; n <= 10; n++) {
      const branch = "unit-" + n, ts = EV_T0 + n * EV_MIN;
      evGit(repo, ["checkout", "-q", "-b", branch, "master"]);
      const tip = evCommit(repo, branch + ".txt", ts);
      const writer = { type: "created", ts, cwd: repo, provider: "claude", model: "claude-sonnet-5-5",
        meta: { labels: LABELS("Implement", { branch, stakes: "normal" }) } };
      log("rn-write-" + n, [writer]);
      const { labels, config } = await h.spawn({ provider: "antigravity-cli", cwd: repo }, {
        labels: LABELS("Review", { branch, stakes: "normal", writer: "claude" }),
      });
      assert.equal(labels["vs.review-tip"], tip);
      assert.equal(labels["vs.review-base"], base);
      assert.equal(labels["vs.review-branch"], branch);
      assert.equal(labels["vs.review-writers"], "claude");
      assert.equal(labels.stakes, "normal");
      assert.doesNotMatch(config.systemPrompt ?? "", /full-promise review/);
      const created = { type: "created", ts: ts + 1, cwd: repo, provider: config.provider, model: config.model, meta: { labels } };
      log("rn-review-" + n, [created, { type: "output", text: "PASS 0/0/0 " + tip }, { type: "turn_done" }]);
      // A normal review could already attest a different range. Only Usage
      // consumes the new evidence. Tier A assignments remain visible.
      const agent = toAgent({ ...created, id: "rn-review-" + n });
      const lastMessage = "PASS 0/0/0 " + base;
      assert.equal(evaluateVerdictGate({ agent, lastMessage, tip: base }).ok, true);
      assert.ok(attestedVerdict({ worker: agent, workerText: lastMessage }));
      assert.equal(labels["vs.review-tip"], tip);
    }
    const { records, groups } = await readEarnedTrust(vsHome);
    assert.equal(records.length, 10);
    assert.ok(records.every(r => r.clean), JSON.stringify(records[0]));
    assert.equal(groups[0].streak, 10);
    assert.equal(groups[0].triggerUnitId, records[9].unitId);
    const delta = await h.spawn({ provider: "antigravity-cli", cwd: repo }, {
      labels: LABELS("Review", { writer: "claude", "review-base": base }),
    });
    assert.equal(delta.labels["review-base"], base);
  } finally { h.stop?.(); }
}));

test("earned trust: Usage leaves an existing normal verdict assignment visible and unchanged", withEnv(async env => {
  const { repo } = evFixture(env);
  const base = evGit(repo, ["rev-parse", "HEAD"]);
  const tip = evCommit(repo, "change.txt", EV_T0 + 40 * EV_MIN);
  const h = harness(CODEX_CAPPED);
  try {
    for (const assignment of [{ "vs.review-base": base, "vs.review-tip": tip }, { "vs.review-base": base }, { "vs.review-tip": tip }]) {
      const { labels } = await h.spawn({ provider: "antigravity-cli", cwd: repo }, {
        labels: LABELS("Review", { stakes: "normal", writer: "claude", ...assignment }),
      });
      assert.equal(labels["vs.review-evidence"], undefined);
      const agent = toAgent({ meta: { labels } });
      assert.equal(agent.labels["vs.review-base"], assignment["vs.review-base"]);
      assert.equal(agent.labels["vs.review-tip"], assignment["vs.review-tip"]);
    }
  } finally { h.stop?.(); }
}));

test("W3: Review elevates the whole promise, records paths, and vs verdict rechecks the individual tip and every writer", withEnv(async env => {
  const { repo, agents, geminiSha } = evFixture(env, { geminiCommits: true });
  const paths = ["tokens.ts", "provider-registry.mjs", "release-gate.ts", "profiles.json", "quota.mjs"];
  for (const path of paths) evCommit(repo, path, EV_T0 + 30 * EV_MIN);
  const tip = evCommit(repo, "ordinary.txt", EV_T0 + 30 * EV_MIN);
  const base = evGit(repo, ["rev-parse", "master"]);
  const metrics = "risk-elevated=credentials,external-release,persistence,provider-routing,spending-controls";
  const h = harness();
  try {
    await h.attachPaseo(agents);
    const out = await h.spawn({ provider: "antigravity-cli", cwd: repo }, {
      labels: LABELS("Review", { stakes: "mechanical" }),
    });
    const { labels } = out;
    assert.equal(labels.stakes, "tierA-security");
    assert.equal(toAgent({ meta: { labels } }).labels["vs.review-tip"], tip);
    assert.equal(labels["vs.review-base"], base);
    assert.equal(labels["vs.review-tip"], tip);
    assert.equal(labels["review-range"], undefined);
    assert.equal(labels["vs.review-writers"], "claude+gemini");
    assert.deepEqual(JSON.parse(labels["vs.risk"]).map(m => m.path).sort(), paths.sort());
    assert.ok(labels["vs.route"].includes(metrics));
    assert.ok(metricLines(env.vsHome).some(t => t.startsWith(metrics) && paths.every(p => t.includes(p))), metricLines(env.vsHome).join("\n"));
    assert.ok(out.config.systemPrompt.includes(base + ".." + tip));
    const { commandVerdict } = await import("../cli/vs.mjs");
    const ordinaryChain = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
    const run = async (changes = {}, record = out.config, roster = agents, hash = tip) => {
      let err = "";
      const backend = {
        fetchAgent: async () => ({ agent: { ...record, title: "Review", chainProvenance: ordinaryChain, labels: { ...labels, ...changes } } }),
        fetchAgentTimeline: async () => ({ entries: [{ item: { type: "assistant_message", text: "PASS 0/0/0 " + hash } }] }),
        listAgents: async () => roster,
      };
      const code = await commandVerdict({ _: ["rn-w3"], branch: EV_UNIT, cwd: repo, team: "vibesquad", lane: "vibesquad" },
        () => ({ withBackend: (_opts, fn) => fn(backend) }), { out: () => {}, err: s => { err += s; } });
      return { code, err };
    };
    assert.deepEqual(await run(), { code: 0, err: "" });
    const wrappedRoster = { entries: agents.map(agent => ({ agent })) };
    assert.deepEqual(await run({}, out.config, wrappedRoster), { code: 0, err: "" });
    assert.match((await run({ stakes: "tierA-invariant" })).err, /requires stakes=tierA-security/);
    assert.match((await run({ "vs.review-base": geminiSha })).err, /full-promise/);
    assert.match((await run({ "review-base": geminiSha })).err, /full-promise/);
    assert.match((await run({}, out.config, agents, geminiSha)).err, /stale review/);
    assert.match((await run({}, out.config, agents.slice(1))).err, /Unexplained/);
    for (const writer of agents) {
      assert.match((await run({ "vs.review-writers": "" }, writer)).err, /reviewer-ineligible=/);
    }
    // idea-3162: a caller's delta narrows admission, keeps its range label and never attests the full promise.
    // idea-3177: only once its base has a recorded PASS on this branch covering the fork..base part.
    recordVerdict(repo, { tip: evGit(repo, ["rev-parse", "HEAD~1"]), branch: EV_UNIT, base });
    const delta = await h.spawn({ provider: "antigravity-cli", cwd: repo }, {
      labels: LABELS("Review", { stakes: "mechanical", "review-range": "HEAD~1..HEAD" }),
    });
    assert.equal(delta.labels.stakes, "tierA-security");
    assert.equal(delta.labels["vs.review-base"], evGit(repo, ["rev-parse", "HEAD~1"]));
    assert.equal(delta.labels["vs.review-tip"], tip);
    assert.equal(delta.labels["review-range"], "HEAD~1..HEAD");
    // rn-3e2c7f16c1ab H1: the hook-only delta stamp survives losing the range label; a full-promise stamp carries none.
    assert.equal(delta.labels["vs.review-evidence"], "delta");
    assert.equal(labels["vs.review-evidence"], undefined);
    assert.equal(evaluateVerdictGate({ agent: { ...delta.config, title: "Review", labels: { ...delta.labels, "review-range": "" } },
      lastMessage: `PASS 0/0/0 ${tip.slice(0, 8)}`, tip }).code, GATE_EXIT.staleHash);
    assert.match(delta.config.systemPrompt, /review of the delta .*not a full-promise verdict/);
    // idea-2999: the spawn text names the full tip SHA as the verdict target.
    assert.ok(delta.config.systemPrompt.includes(`use the full tip SHA ${tip} as the target`), delta.config.systemPrompt);
    assert.match((await run(delta.labels, delta.config)).err, /full-promise/);
  } finally { h.stop?.(); }
}));

test("W3: swept sanctuary writers still count, and a live foreign repo refuses review", async () => {
  await withEnv(async env => {
    const { repo, agents } = evFixture(env, { geminiCommits: true });
    const root = join(env.dir, "sanctuary");
    const previousRoot = process.env.VIBESQUAD_WORKTREES_DIR;
    process.env.VIBESQUAD_WORKTREES_DIR = root;
    const swept = join(root, EV_UNIT, "earlier-round");
    const writer = { ...agents[0], cwd: swept, labels: { ...agents[0].labels, branch: EV_UNIT } };
    const h = harness();
    try {
      evCommit(repo, "auth.mjs", EV_T0 + 30 * EV_MIN);
      evGit(repo, ["worktree", "add", "--detach", swept, "HEAD"]);
      evGit(repo, ["worktree", "remove", swept]);
      assert.equal(existsSync(swept), false);
      const spawn = () => h.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: LABELS("Review") });
      await h.attachPaseo([{ ...writer, cwd: join(root, "other-repo", "earlier-round") }, agents[1]]);
      await assert.rejects(spawn, /Cannot verify Tier A writer repositories/);
      await h.attachPaseo([writer, agents[1]]);
      const out = await spawn();
      assert.equal(out.labels["vs.review-writers"], "claude+gemini");

      mkdirSync(swept, { recursive: true });
      evGit(swept, ["init", "-q"]);
      assert.equal(await sameRepoAsRuns(repo, [writer], defaultGit), false);
      // idea-2983: a live foreign repo run is partitioned as otherRepo and never explains this repo's commits -> refused.
      await assert.rejects(spawn, /Unexplained Tier A commit/);
    } finally {
      if (previousRoot === undefined) delete process.env.VIBESQUAD_WORKTREES_DIR;
      else process.env.VIBESQUAD_WORKTREES_DIR = previousRoot;
      h.stop?.();
    }
  })();
});

test("W3: a post-merge review uses the full fork and rejects a narrowed range", withEnv(async env => {
  const { repo, agents, geminiSha } = evFixture(env, { geminiCommits: true });
  const base = evGit(repo, ["rev-parse", "master"]);
  const tip = evCommit(repo, "ordinary.txt", EV_T0 + 30 * EV_MIN);
  evGit(repo, ["checkout", "-q", "master"]);
  evGit(repo, ["merge", "-q", "--no-ff", "--no-edit", EV_UNIT]);
  const upstream = evCommit(repo, "mainline.txt", EV_T0 + 40 * EV_MIN);
  evGit(repo, ["update-ref", "refs/remotes/origin/master", upstream]);
  evGit(repo, ["update-ref", "refs/remotes/origin/main", geminiSha]);
  evGit(repo, ["checkout", "-q", EV_UNIT]);
  assert.equal(evGit(repo, ["log", "--oneline", "origin/master..HEAD"]), "");
  const h = harness();
  try {
    await h.attachPaseo(agents);
    const spawn = reviewRange => h.spawn({ provider: "antigravity-cli", cwd: repo }, {
      labels: LABELS("Review", { stakes: "tierA-security", reviewRange }),
    });
    await assert.rejects(() => spawn(`${geminiSha}..${tip}`), /verifiable full branch base/);
    const out = await spawn(`${base}..${tip}`);
    assert.equal(out.labels["vs.review-base"], base);
    assert.equal(out.labels["vs.review-tip"], tip);
    assert.equal(out.labels["vs.review-writers"], "claude+gemini");
    assert.equal(out.labels.reviewRange, undefined);
    const ordinaryChain = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
    await verifyReview(repo, tip, { ...out.config, labels: out.labels, chainProvenance: ordinaryChain }, async () => agents);
    // Solid62 M2: the hook-only delta evidence stamp is never Tier A, even with a full-fork base/tip stamp.
    await assert.rejects(() => verifyReview(repo, tip, { ...out.config, labels: { ...out.labels, "vs.review-evidence": "delta" }, chainProvenance: ordinaryChain },
      async () => agents), /full-promise review/);
    const narrowed = { ...out.config, labels: { ...out.labels, "vs.review-base": geminiSha }, chainProvenance: ordinaryChain };
    await assert.rejects(() => verifyReview(repo, tip, narrowed, async () => agents), /verifiable full branch base/);
    await assert.rejects(() => spawn(`${tip}..${tip}`), /verifiable full branch base/);
    evGit(repo, ["update-ref", "refs/remotes/origin/master", tip]);
    await assert.rejects(() => spawn(`${base}..${tip}`), /verifiable full branch base/);
  } finally { h.stop?.(); }
}));

test("W3: discretionary and authorized Tier A refuse same-family fallback with a delta base", withEnv(async env => {
  const { repo, agents, geminiSha } = evFixture(env, { geminiCommits: true });
  const h = harness(CODEX_CAPPED);
  try {
    await h.attachPaseo(agents);
    for (const extra of [{ stakes: "tierA-security", stakesReason: "sensitive transport" }, { "vs.min-stakes": "tierA-invariant" }]) {
      await assert.rejects(() => h.spawn({ provider: "antigravity-cli", cwd: repo }, {
        labels: LABELS("Review", { ...extra, "review-base": geminiSha }),
      }), { code: "REVIEW_WAITS_WRITER_FAMILY" });
    }
    const metrics = metricLines(env.vsHome);
    assert.ok(metrics.some(t => t.includes('risk-discretionary-escalation stakes=tierA-security stakesReason="sensitive transport"')));
    for (const family of ["claude", "gemini"]) assert.ok(metrics.some(t => t.includes("reviewer-ineligible=" + family)));
  } finally { h.stop?.(); }
}));

test("W3: a lock on a merged side branch raises stakes and counts the side parent writer", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  evGit(repo, ["checkout", "-q", "-b", "unit-side", "master"]);
  evCommit(repo, "file-lock.ts", EV_T0 + 5 * EV_MIN);
  evGit(repo, ["checkout", "-q", EV_UNIT]);
  evGit(repo, ["merge", "-q", "--no-ff", "-m", "fold side branch", "unit-side"], EV_T0 + 30 * EV_MIN);
  // idea-3177: the delta narrows only on a recorded PASS of its base for this branch, reviewed from the fork.
  recordVerdict(repo, { tip: evGit(repo, ["rev-parse", "HEAD~1"]), branch: EV_UNIT, base: evGit(repo, ["rev-parse", "master"]) });
  const h = harness();
  try {
    await h.attachPaseo(agents);
    const result = await h.spawn({ provider: "antigravity-cli", cwd: repo }, {
      labels: LABELS("Review", { stakes: "normal", "review-base": "HEAD~1" }),
    });
    assert.equal(result.labels.stakes, "tierA-invariant");
    assert.equal(result.labels["vs.review-writers"], "claude+gemini");
    // idea-3162: the delta HEAD~1..HEAD (merge + side parent) narrows admission; its range label stays.
    assert.equal(result.labels["vs.review-base"], evGit(repo, ["rev-parse", "HEAD~1"]));
    assert.equal(result.labels["review-base"], "HEAD~1");
    assert.ok(metricLines(env.vsHome).some(t => t.startsWith("risk-elevated=persistence ")));
  } finally { h.stop?.(); }
}));

test("beforeAgentCreate admits Review and UX Review for a Codex writer at 96% and 97% until each 99% threshold expires", t => withEnv(async () => {
  const claudeReset = Date.parse("2026-12-17T07:00:00.000Z");
  const geminiReset = Date.parse("2026-12-19T22:32:05.000Z");
  let now = claudeReset - 1;
  t.mock.method(Date, "now", () => now);
  // Put the healthy writer first, then prefer Claude over Gemini independently of research scores.
  const providers = ["codex", "claude", "antigravity-cli"];
  saveRoles({ review: { providers }, "ux-review": { providers } });
  const h = harness({ usage: [
    row("codex", 0), row("claude", 96), row("antigravity-cli", 97), row("agy-claude", 100), row("opencode", 100),
  ] });
  try {
    const spawn = profile => h.spawn({ provider: "claude" }, { labels: LABELS(profile, { [WRITER_FAMILY_LABEL]: "codex" }) });
    const profiles = ["Review", "UX Review"];
    const expectReviewer = async (provider, family) => {
      for (const profile of profiles) {
        const out = await spawn(profile);
        assert.equal(out.config.provider, provider, profile);
        assert.equal(reviewFamilyOf(out.config.provider, out.config.model), family, profile);
        assert.match(out.labels[ROUTE_LABEL], /skip-writer-family:codex\b/, profile);
      }
    };
    await expectReviewer("claude", "claude");
    now = claudeReset;
    await expectReviewer("antigravity-cli", "gemini");
    now = geminiReset - 1;
    await expectReviewer("antigravity-cli", "gemini");
    now = geminiReset;
    for (const profile of profiles) {
      await assert.rejects(spawn(profile), { code: "REVIEW_WAITS_WRITER_FAMILY" }, profile);
    }
  } finally {
    h.stop?.();
  }
})());

// Exercise the real dispatch settlement path. Only the runner transport is fake.
async function waiverDispatch(before, request, failure) {
  let posted;
  const backend = new RunnerBackend({
    client: {
      requireRunning: async () => {},
      request: async (method, path, body) => {
        assert.equal(method, "POST");
        assert.equal(path, "/agents");
        if (failure === "post") throw new Error("runner refused create");
        if (typeof failure === "function") failure();
        posted = body;
        return { id: "rn-apply-review" };
      },
    },
    hooks: { before: (_, ctx) => before(ctx) },
  });
  backend.fetchAgent = async id => {
    if (failure === "fetch") throw new Error("failed to fetch created reviewer");
    const { team, lane, role, profile, labels } = posted.meta;
    return { agent: { id, config: posted, labels: { team, lane, role, profile, ...labels } } };
  };
  backend.refreshLaneWhosHere = async () => {};
  return backend.createAgent(request);
}

test("idea-2726: Des18 pin needs owner waiver in addition to override auth, with exact range verdict and Gemini follow-up", withEnv(async env => {
  const { repo, agents } = evFixture(env, { geminiCommits: true });
  Object.assign(agents[0], { provider: "codex", model: "gpt-6.3-astra" });
  const cards = [];
  const h = harness({ usage: AGY_CAPPED_USAGE.filter(u => u.id !== "codex"), queueInboxCard: async (body, scope) => cards.push({ body, scope }) });
  try {
    await h.attachPaseo(agents);
    const scope = { team: "vibesquad", lane: "vibesquad" };
    // Register live lane "other" so canonicalOverrideLane resolves it and this assert exercises the writer-family refusal.
    writeFileSync(
      join(env.vsHome, "teams.json"),
      JSON.stringify({ teams: [{ id: scope.team, name: "VibeSquad", lanes: [{ id: scope.lane, paths: ["VibeSquad"] }, { id: "other", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }),
      "utf8",
    );
    const caller = { ...scope, kind: "agent", role: "lead", id: "rn-des18" };
    const { entry: authEntry } = appendVsLogEntry(
      { teamId: scope.team, laneId: scope.lane, agent: "owner", type: "decision",
        text: "review-override-auth caller=rn-des18 lane=vibesquad", reviewOverrideAuthority: "owner" },
      { homeDir: env.vsHome },
    );
    const { entry: otherAuthEntry } = appendVsLogEntry(
      { teamId: scope.team, laneId: "other", agent: "owner", type: "decision",
        text: "review-override-auth caller=rn-des18 lane=other", reviewOverrideAuthority: "owner" },
      { homeDir: env.vsHome },
    );
    const authRef = authEntry.ts;
    const model = "claude-opus-5-5";
    const spawn = (extra = {}, who = caller, failure) => waiverDispatch(ctx => h.before({ ...ctx, reviewCaller: async () => who }), {
      config: { title: "Review", cwd: repo, provider: "claude", model }, prompt: "review this diff",
      labels: LABELS("Review", { stakes: "tierA-security", stakesReason: "Apply relay auth",
        "vs.override-reason": "independent family capped", "vs.override-auth-ref": authRef,
        [ROUTE_OVERRIDE_LABEL]: "provider=claude model=" + model, ...extra }),
    }, failure);
    const refusal = /pinned provider "claude" is the writer's own family; Tier A requires an independent reviewer across the full promise \(writer=claude\+codex\)/;
    await assert.rejects(spawn({ [CLAUDE_CROSS_LABEL]: "mode=waived", "vs.review-waiver": "fake" }), refusal);
    const grant = target => h.stop.grantReviewWaiver({ kind: "owner" }, { ...scope, reason: "Gemini capped", ...target });
    await grant({ branch: "other" });
    await assert.rejects(spawn(), refusal);
    const waiver = await grant({ branch: EV_UNIT });
    await assert.rejects(spawn({ "vs.override-auth-ref": "fake" }), /REVIEW_OVERRIDE_UNAUTHORIZED|unauthorized/i);
    await assert.rejects(spawn({ unit: "other" }), refusal);
    await assert.rejects(spawn({ "vs.override-auth-ref": otherAuthEntry.ts }, { ...caller, lane: "other" }), refusal);
    await assert.rejects(spawn({ profile: "UX Review", unit: "other" }), refusal);
    await assert.rejects(spawn({ reviewRange: "master..other" }), refusal);
    await assert.rejects(spawn({}, caller, "post"), /runner refused create/);
    assert.ok(metricLines(env.vsHome).some(t => t.includes("review-waiver released mode=waived")));
    assert.equal(metricLines(env.vsHome).some(t => t.includes("review-waiver used")), false);
    const out = await spawn({ unit: EV_UNIT, reviewRange: "master..HEAD" });
    const tip = evGit(repo, ["rev-parse", "HEAD"]);
    const base = evGit(repo, ["rev-parse", "master"]);
    assert.equal(out.config.model, model);
    assert.equal(out.labels["vs.review-writers"], "claude+codex");
    assert.equal(out.labels.reviewRange, undefined);
    assert.match(out.labels[CLAUDE_CROSS_LABEL], new RegExp("mode=waived .*scope=waiver:" + waiver.id));
    assert.ok(out.config.systemPrompt.includes(base + ".." + tip));
    assert.ok(metricLines(env.vsHome).some(t => t.includes("review-waiver used mode=waived family=claude")));
    await assert.rejects(spawn(), refusal);
    const ordinaryChain = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
    const reviewer = { ...out.config, labels: out.labels, id: out.id, chainProvenance: ordinaryChain };
    await h.created(reviewer);
    await h.created(reviewer);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].scope.meta.claudeCross.mode, "waived");
    assert.match(cards[0].body.ideas[0], /Gemini spot-check after merge.*mode=waived.*spawn Review \(Gemini\)/);
    // Bind the CLI's home to this fixture, independent of earlier imports.
    const { commandVerdict } = await import("../cli/vs.mjs?waiver");
    const verdict = async (branch = EV_UNIT, stamp = out.labels[CLAUDE_CROSS_LABEL]) =>
      commandVerdict({ ...scope, _: [reviewer.id], branch, cwd: repo }, () => ({ withBackend: (_, fn) => fn({
        fetchAgent: async () => ({ agent: { ...reviewer, labels: { ...out.labels, [CLAUDE_CROSS_LABEL]: stamp } } }),
        fetchAgentTimeline: async () => ({ entries: [{ item: { type: "assistant_message", text: "PASS 0/0/0 " + tip } }] }),
        listAgents: async () => agents,
      }) }), { out: () => {}, err: () => {} });
    assert.equal(await verdict(), 0);
    assert.equal(await verdict(EV_UNIT, out.labels[CLAUDE_CROSS_LABEL].replace(waiver.id, "fake")), 4);
    evGit(repo, ["branch", "other", tip]);
    assert.equal(await verdict("other"), 4);
  } finally { h.stop?.(); }
}));

test("idea-2739: waived UX Review spends one branch grant and queues one spot-check without code verdict authority", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  const cards = [];
  const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED,
    queueInboxCard: async (body, scope) => cards.push({ body, scope }) });
  try {
    await h.attachPaseo(agents);
    const scope = { team: "vibesquad", lane: "vibesquad" };
    const caller = { ...scope, kind: "agent", role: "lead", id: "rn-des18" };
    const spawn = (extra = {}, who = caller) => waiverDispatch(ctx => h.before({ ...ctx, reviewCaller: async () => who }), {
      config: { title: "UX Review", provider: "claude", cwd: repo }, prompt: "review the UI",
      labels: LABELS("UX Review", { stakes: "tierA-security", "vs.profile-derived": "provider", ...extra }),
    });
    await assert.rejects(spawn({ "vs.review-waiver": "fake" }), REFUSED);
    const grant = await h.stop.grantReviewWaiver({ kind: "owner" }, { ...scope, branch: EV_UNIT, reason: "independent families capped" });
    await assert.rejects(spawn({ unit: "other" }), REFUSED);
    await assert.rejects(spawn({}, { ...caller, lane: "other" }), REFUSED);
    const out = await spawn();
    assert.match(out.labels[CLAUDE_CROSS_LABEL], new RegExp("mode=waived .*scope=waiver:" + grant.id));
    assert.equal(out.labels["vs.review-tip"], evGit(repo, ["rev-parse", "HEAD"]));
    assert.equal(out.labels["vs.review-base"], evGit(repo, ["rev-parse", "master"]));
    await assert.rejects(spawn(), REFUSED);
    const ordinaryChain = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
    const reviewer = { ...out.config, labels: out.labels, id: out.id, chainProvenance: ordinaryChain };
    const { isReviewerAgent } = await import("../server/verdict.mjs");
    assert.equal(isReviewerAgent(reviewer), false);
    await h.created(reviewer);
    await h.created(reviewer);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].scope.meta.claudeCross.mode, "waived");
    assert.match(cards[0].body.ideas[0], /spot-check after merge.*mode=waived/);
  } finally { h.stop?.(); }
}));

test("Solid859 M1: an uncertain dispatch (runner timeout, roster unreadable) keeps the waiver reserved and binds it to the late reviewer", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  const cards = [];
  const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED,
    queueInboxCard: async (body, scope) => cards.push({ body, scope }) });
  try {
    await h.attachPaseo(agents);
    const scope = { team: "vibesquad", lane: "vibesquad" };
    const caller = { ...scope, kind: "agent", role: "lead", id: "rn-des18" };
    const request = () => ({
      config: { title: "UX Review", provider: "claude", cwd: repo }, prompt: "review the UI",
      labels: LABELS("UX Review", { stakes: "tierA-security", "vs.profile-derived": "provider" }),
    });
    const grant = await h.stop.grantReviewWaiver({ kind: "owner" }, { ...scope, branch: EV_UNIT, reason: "independent families capped" });
    // The runner took the POST but the reply was lost (transport timeout): it may still create the reviewer.
    let sent;
    let rosterBroken = false;
    const roster = { map: (fn) => { if (rosterBroken) throw new Error("roster unreadable"); return agents.map(fn); } };
    const backend = new RunnerBackend({
      client: {
        requireRunning: async () => {},
        request: async (method, path, body) => {
          sent = body;
          rosterBroken = true;
          throw Object.assign(new Error("runner not responding (no answer in 15s)"), { status: 504, transport: true, timedOut: true });
        },
      },
      hooks: { before: (_, ctx) => h.before({ ...ctx, reviewCaller: async () => caller }) },
    });
    // The roster turns unreadable once the POST is out, while the settlement reconciles.
    await h.attachPaseo(roster);
    await assert.rejects(backend.createAgent(request()), /runner not responding/);
    const token = sent?.meta?.labels?.["vs.dispatch-lease"];
    assert.ok(token, "the dispatch carried a lease token");
    assert.equal(metricLines(env.vsHome).some(t => t.includes("review-waiver released mode=waived")), false, "waiver not released on an uncertain outcome");
    assert.deepEqual(h.stop.listReviewWaivers({ kind: "owner" }).map(g => ({ id: g.id, status: g.status, usesLeft: g.usesLeft })),
      [{ id: grant.id, status: "reserved", usesLeft: 0 }], "waiver stays reserved, not reusable");
    // A second reviewer cannot take the waiver while the first may still be created.
    rosterBroken = false;
    await assert.rejects(waiverDispatch(ctx => h.before({ ...ctx, reviewCaller: async () => caller }), request()), REFUSED);
    // The runner created it after all: the late agent.created binds the waiver to this agent id.
    const { team, lane, role, profile, labels } = sent.meta;
    const late = { id: "rn-late-reviewer", config: sent, cwd: repo, labels: { team, lane, role, profile, ...labels } };
    await h.created(late);
    const used = metricLines(env.vsHome).filter(t => t.includes("review-waiver used mode=waived"));
    assert.equal(used.length, 1, "one binding use");
    const rows = readFileSync(join(env.vsHome, "teams", scope.team, "log.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.equal(rows.filter(r => r.type === "metric" && r.text?.startsWith("review-waiver used mode=waived")).at(-1)?.refs?.[4], late.id,
      "the audit names the late reviewer (binding verdict)");
    assert.deepEqual(h.stop.listReviewWaivers({ kind: "owner" }), [], "the spent grant is gone, never revived");
    await h.created(late);
    assert.equal(cards.length, 1, "one spot-check card");
  } finally { h.stop?.(); }
}));

// Solid867 M1: the real runner-client error shapes. A refused connect never reached the runner (confirmed: release now); a
// 500 after the runner wrote `created` may leave the reviewer alive (uncertain: keep the waiver and slot for a late bind).
for (const { name, fetchImpl, uncertain } of [
  { name: "ECONNREFUSED before the request reached the runner", uncertain: false,
    fetchImpl: async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }) }); } },
  { name: "HTTP 500 after the runner wrote created", uncertain: true,
    fetchImpl: async () => new Response(JSON.stringify({ error: "disk full appending input" }), { status: 500, headers: { "content-type": "application/json" } }) },
  { name: "mid-flight ECONNRESET", uncertain: true,
    fetchImpl: async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }); } },
  { name: "HTTP 409 refusal before created", uncertain: false,
    fetchImpl: async () => new Response(JSON.stringify({ error: "Can't switch: predecessor lead not found." }), { status: 409, headers: { "content-type": "application/json" } }) },
]) {
  test(`Solid867 M1: ${name} ${uncertain ? "keeps the waiver and slot reserved" : "releases the waiver and slot at once"}`, withEnv(async env => {
    const { RunnerClient } = await import("../server/backend/runner-client.mjs");
    const { repo, agents } = evFixture(env);
    const slots = createDispatchSlots();
    const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED, dispatchSlots: slots });
    try {
      await h.attachPaseo(agents);
      const scope = { team: "vibesquad", lane: "vibesquad" };
      const caller = { ...scope, kind: "agent", role: "lead", id: "rn-des18" };
      const request = () => ({
        config: { title: "UX Review", provider: "claude", cwd: repo }, prompt: "review the UI",
        labels: LABELS("UX Review", { stakes: "tierA-security", "vs.profile-derived": "provider" }),
      });
      const grant = await h.stop.grantReviewWaiver({ kind: "owner" }, { ...scope, branch: EV_UNIT, reason: "independent families capped" });
      let sent;
      const client = new RunnerClient({ home: env.vsHome, caller: null, fetchImpl: async (url, init) => { sent = JSON.parse(init.body); return fetchImpl(); } });
      void client.home; // pin the discovery home, then point at a fake runner
      client.conn = { port: 1, token: "t" };
      client.requireRunning = async () => {};
      const backend = new RunnerBackend({ client, hooks: { before: (_, ctx) => h.before({ ...ctx, reviewCaller: async () => caller }) } });
      await assert.rejects(backend.createAgent(request()));
      const token = sent?.meta?.labels?.["vs.dispatch-lease"];
      assert.ok(token, "the create request went out with a lease token");
      const released = metricLines(env.vsHome).some(t => t.includes("review-waiver released mode=waived"));
      const waivers = h.stop.listReviewWaivers({ kind: "owner" }).map(g => ({ id: g.id, status: g.status, usesLeft: g.usesLeft }));
      const pool = sent.provider;
      if (uncertain) {
        assert.equal(released, false, "waiver not released while the reviewer may exist");
        assert.deepEqual(waivers, [{ id: grant.id, status: "reserved", usesLeft: 0 }]);
        assert.equal(slots.state(pool, "ux-review", true).count, 1, "the slot stays counted for a late bind");
      } else {
        assert.equal(released, true, "a confirmed non-creation releases the waiver");
        assert.deepEqual(waivers, [{ id: grant.id, status: "pending", usesLeft: 1 }]);
        assert.equal(slots.state(pool, "ux-review", true).count, 0, "the slot is free at once");
      }
    } finally { h.stop?.(); }
  }));
}

test("idea-2739: writer and reviewer match the same live promise, including expiry and revocation during lookup", withEnv(async env => {
  const { repo } = evFixture(env);
  const { createReviewWaivers } = await import("../server/review-waiver.mjs");
  const { matchReviewWaiver } = await import("../server/review-risk.mjs");
  let now = 1;
  const book = createReviewWaivers({ now: () => now, laneExists: () => true, appendLog() {} });
  const owner = { kind: "owner" };
  const promiseRef = "proposal:apply";
  const labels = LABELS("Implement", { "vs.promise-ref": promiseRef });
  const grant = () => book.grant(owner, { ...labels, promiseRef, branches: [EV_UNIT, "another"], reason: "capped" });
  for (const review of [null, { elevated: true, branch: EV_UNIT, base: "a", tip: "b" }]) {
    const match = (extra = {}, reviewCaller = async () => owner) =>
      matchReviewWaiver(book, { cwd: repo, labels: { ...labels, ...extra }, review, reviewCaller });
    const original = grant();
    assert.equal(await match(), original);
    assert.equal(await match({ "vs.promise-ref": "proposal:other" }), null);
    assert.equal(await match({ "vs.promise-ref": undefined }), null);
    assert.equal(await match({ branch: "another" }), null);
    if (review) {
      assert.equal(await match({}, async () => {
        evGit(repo, ["checkout", "-q", "-b", "another"]);
        return owner;
      }), null);
      evGit(repo, ["checkout", "-q", EV_UNIT]);
    }
    now = original.expires;
    assert.equal(await match(), null);
    grant();
    assert.equal(await match({}, async () => { book.revoke(owner, { all: true }); grant(); return owner; }), null);
    book.revoke(owner, { all: true });
    assert.equal(await match(), null);
  }
}));

test("idea-2739: expiry during writer reservation refuses dispatch and rolls the lease back", t => withEnv(async env => {
  const { repo } = evFixture(env);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const slots = createDispatchSlots({ clock: () => 0 });
  let reserved = false;
  const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED, dispatchSlots: {
    ...slots, reserve: async (...args) => {
      const lease = await slots.reserve(...args);
      reserved = true;
      now += 7 * 86400_000;
      return lease;
    },
  } });
  try {
    const scope = { team: "vibesquad", lane: "vibesquad" };
    await h.stop.grantReviewWaiver({ kind: "owner" }, { ...scope, branch: EV_UNIT, reason: "capped" });
    await assert.rejects(waiverDispatch(routingFixture(h.before), {
      config: { title: "Implement", provider: "claude", cwd: repo }, prompt: "implement Apply",
      labels: LABELS("Implement", { stakes: "tierA-security", "vs.allow-main-checkout": "1",
        [ROUTE_OVERRIDE_LABEL]: "provider=claude" }),
    }), { code: "NO_ELIGIBLE_REVIEWER" });
    assert.equal(reserved, true);
    assert.equal(slots.state("claude", "implement", true).count, 0);
  } finally { h.stop?.(); }
})());

test("idea-2739: a live waiver leaves an independent Implement and Review pairing intact", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  saveRoles({ implement: { providers: ["claude", "codex"] }, review: { providers: ["claude"] } });
  const usage = [row("claude", 10), row("codex", 10)];
  const h = harness({ usage });
  try {
    const labels = { stakes: "tierA-security", "vs.allow-main-checkout": "1" };
    const spawn = profile => waiverDispatch(routingFixture(h.before), {
      config: { title: profile, provider: "claude", cwd: repo }, prompt: profile, labels: LABELS(profile, labels),
    });
    await h.stop.grantReviewWaiver({ kind: "owner" }, {
      team: "vibesquad", lane: "vibesquad", branch: EV_UNIT, reason: "fallback if Codex caps",
    });
    const writer = await spawn("Implement");
    assert.equal(reviewFamilyOf(writer.config.provider, writer.config.model), "codex");
    // Attribute the fixture's sole edit and commit to the selected writer.
    await h.attachPaseo([{ ...agents[1], provider: writer.config.provider, model: writer.config.model }]);
    const reviewer = await spawn("Review");
    assert.equal(reviewFamilyOf(reviewer.config.provider, reviewer.config.model), "claude");
    assert.match(reviewer.labels[ROUTE_LABEL], /review-writer=branch:codex/);
    assert.equal(reviewer.labels[CLAUDE_CROSS_LABEL], undefined);
    // Once the independent writer caps, the same grant is still available.
    usage[1] = { id: "codex", status: "exhausted", usedPct: 100 };
    const fallback = await spawn("Implement");
    assert.equal(reviewFamilyOf(fallback.config.provider, fallback.config.model), "claude");
    assert.equal(metricLines(env.vsHome).some(t => t.includes("review-waiver used")), false);
  } finally { h.stop?.(); }
}));

test("idea-2739: Implement borrows exact active coverage, only Review can spend and attest it", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  const scope = { team: "vibesquad", lane: "desk" };
  writeFileSync(join(env.vsHome, "teams.json"), JSON.stringify({ teams: [
    { id: scope.team, lanes: [{ id: scope.lane, path: repo }] },
  ] }));
  const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
  try {
    await h.attachPaseo(agents);
    const caller = { ...scope, kind: "agent", role: "lead", id: "rn-des18" };
    const stakes = "tierA-security"; // idea-3379: only tierA-security still needs a waiver
    const spawn = (extra = {}, who = caller) => waiverDispatch(ctx => h.before({ ...ctx, reviewCaller: async () => who }), {
      config: { title: "Implement", provider: "claude", cwd: repo }, prompt: "implement Apply",
      labels: LABELS("Implement", { ...scope, stakes, "vs.allow-main-checkout": "1", [ROUTE_OVERRIDE_LABEL]: "provider=claude", ...extra }),
    });
    const refused = { code: "NO_ELIGIBLE_REVIEWER", writerFamily: "claude" };
    await assert.rejects(spawn({ "vs.review-waiver": "fake", [CLAUDE_CROSS_LABEL]: "mode=waived" }), refused);
    const grant = await h.stop.grantReviewWaiver({ kind: "owner" }, { ...scope, branch: EV_UNIT, reason: "independent families capped" });
    await assert.rejects(spawn({ unit: "other" }), refused);
    await assert.rejects(spawn({}, { ...caller, lane: "other" }), refused);
    evGit(repo, ["checkout", "-q", "-b", "other"]);
    await assert.rejects(spawn({ branch: EV_UNIT }), refused);
    evGit(repo, ["checkout", "-q", EV_UNIT]);
    const writer = await spawn({ branch: EV_UNIT });
    assert.equal(writer.config.provider, "claude");
    assert.equal(writer.labels[CLAUDE_CROSS_LABEL], undefined);
    assert.equal(writer.labels["vs.review-tip"], undefined);
    assert.equal(metricLines(env.vsHome).some(t => t.includes("review-waiver used")), false);
    const review = await waiverDispatch(routingFixture(h.before), {
      config: { title: "Review", provider: "claude", cwd: repo }, prompt: "review", labels: LABELS("Review", { ...scope, stakes }),
    });
    assert.match(review.labels[CLAUDE_CROSS_LABEL], new RegExp("mode=waived .*scope=waiver:" + grant.id));
    await assert.rejects(spawn(), refused);
  } finally { h.stop?.(); }
}));

test("idea-2726: writer relabelling cannot extend a promise waiver to another branch at the same tip", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  const scope = { team: "vibesquad", lane: "vibesquad" };
  const promiseRef = "proposal:apply";
  const { upsertProposal, authorizeProposalBuild } = await import("../server/proposals.mjs");
  const { createWork } = await import("../server/studio-scheduler.mjs");
  const { allocateSlots } = await import("../server/studio-allocator.mjs");
  writeFileSync(join(env.vsHome, "teams.json"), JSON.stringify({ teams: [
    { id: scope.team, lanes: [{ id: scope.lane, path: repo }] },
  ] }));
  const owner = { kind: "owner", id: "owner" };
  const opts = { homeDir: env.vsHome, rootDir: repo, baseDir: repo, appendLog() {} };
  const promise = { kind: "deliver", direction: "ship", accountableLead: scope.lane,
    acceptanceScene: "preview", completionCondition: "approved", spendingLimit: { maxUsd: 2 } };
  await upsertProposal(scope.team, scope.lane, { title: "Apply", id: "apply", promise }, owner, repo, repo);
  await authorizeProposalBuild(scope.team, scope.lane, { proposalId: "apply", revision: 1 }, owner, repo, repo);
  await createWork({ project: scope.team, lane: scope.lane, kind: "deliver", promiseRef }, opts);
  await allocateSlots(opts);
  const oldRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_ROOT = repo;
  const { createPlugin: plugin } = await import("../server/hooks/agent-duties.ts?waiver");
  if (oldRoot === undefined) delete process.env.VIBESQUAD_ROOT;
  else process.env.VIBESQUAD_ROOT = oldRoot;
  const h = harness({ plugin, usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
  try {
    await h.attachPaseo(agents);
    await h.stop.grantReviewWaiver(owner, { ...scope, promiseRef, branches: ["another-approved", EV_UNIT], maxUses: 1, reason: "independent family capped" });
    const spawn = (ref, failure) => waiverDispatch(routingFixture(h.before), {
      config: { title: "Review", provider: "claude", cwd: repo }, prompt: "review",
      labels: LABELS("Review", { stakes: "tierA-security", "vs.promise-ref": ref }),
    }, failure);
    evGit(repo, ["checkout", "-q", "-b", "unrelated"]);
    await assert.rejects(spawn(promiseRef), REFUSED);
    Object.assign(agents[1].labels, scope, { branch: "unrelated", "vs.promise-ref": promiseRef });
    await assert.rejects(spawn(promiseRef), REFUSED);
    evGit(repo, ["checkout", "-q", EV_UNIT]);
    delete agents[1].labels.branch;
    delete agents[1].labels["vs.promise-ref"];
    await assert.rejects(spawn("proposal:other"), REFUSED);
    // Once the runner returned an id, a failed follow-up read must not free the grant.
    await assert.rejects(spawn(promiseRef, "fetch"), /failed to fetch created reviewer/);
    assert.ok(metricLines(env.vsHome).some(t => t.includes("review-waiver used mode=waived")));
    await assert.rejects(spawn(promiseRef), REFUSED);
  } finally { h.stop?.(); }
}));

test("idea-2739: spawn_worker defers stranded writer previews to live admission, including no grant", withEnv(async env => {
  const { repo } = evFixture(env);
  const scope = { team: "vibesquad", lane: "desk" };
  const teams = [{ id: scope.team, lanes: [{ id: scope.lane }] }];
  writeFileSync(join(env.vsHome, "teams.json"), JSON.stringify({ teams }));
  saveRoles({ review: { providers: ["claude"] }, implement: { providers: ["claude"] } });
  const caller = { ...scope, id: "rn-desk", role: "lead", kind: "agent" };
  const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
  let attempts = 0;
  let unavailable = false;
  const backend = {
    fetchAgents: async () => ({ entries: [] }),
    createAgent: req => {
      attempts++;
      if (unavailable) {
        const offline = new RunnerBackend({ hooks: false, client: {
          requireRunning: async () => {}, request: async () => assert.fail("must not post without admission"),
        } });
        return offline.createAgent(req);
      }
      return waiverDispatch(ctx => {
        assert.equal(ctx.request.labels["vs.require-review-coverage"], undefined);
        return h.before({ ...ctx, reviewCaller: async () => caller });
      }, req);
    },
  };
  const ctx = createContext({
    ...verifiedIdentity({ ...scope, agentId: caller.id, role: caller.role }, { backend, teams }),
    env: { VIBESQUAD_HOME: env.vsHome }, teams, cwd: repo, readCaps: async () => ({}),
    loadProfiles: async () => DEFAULT_PACK_PROFILES, withBackend: async (_, fn) => fn(backend), writeLog: async () => {},
  });
  const spawn = () => callTool(ctx, "spawn_worker", {
    title: "Apply", profile: "Implement", provider: "claude", prompt: "Implement Apply",
    stakes: "tierA-security", stakesReason: "Apply authorization", labels: { "vs.allow-main-checkout": "1" },
  });
  try {
    await assert.rejects(spawn(), { code: "NO_ELIGIBLE_REVIEWER" });
    assert.equal(attempts, 1);
    await h.stop.grantReviewWaiver({ kind: "owner" }, { ...scope, branch: EV_UNIT, reason: "capped" });
    assert.equal((await spawn()).id, "rn-apply-review");
    assert.equal(attempts, 2);
    unavailable = true;
    await assert.rejects(spawn(), { code: "NO_ELIGIBLE_REVIEWER", status: 503 });
  } finally { h.stop?.(); }
}));

test("idea-2826: forged grants.json is ignored, hook reload clears pending waivers, and a failed waiver settlement cannot report spawn success", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  const config = { usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED };
  const file = join(env.vsHome, "review-waivers", "grants.json");
  mkdirSync(join(env.vsHome, "review-waivers"), { recursive: true });
  const now = Date.now();
  const forgedRaw = JSON.stringify({
    version: 2,
    grants: [{
      team: "vibesquad", lane: "vibesquad", scope: "lane", expiresInMs: 7 * 86_400_000, maxUses: 10,
      target: "lane=vibesquad", reason: "forged on disk", issued: now, expires: now + 7 * 86_400_000,
      id: "11111111-1111-4111-8111-111111111111", revision: "22222222-2222-4222-8222-222222222222",
      reserved: false, usesLeft: 10, reservations: [],
    }],
  });
  writeFileSync(file, forgedRaw);
  const first = harness(config);
  try {
    await first.stop.grantReviewWaiver({ kind: "owner" }, {
      team: "vibesquad", lane: "vibesquad", branch: EV_UNIT, reason: "independent families capped",
    });
  } finally { first.stop(); }
  const h = harness(config);
  try {
    await h.attachPaseo(agents);
    const spawn = failure => waiverDispatch(routingFixture(h.before), {
      config: { title: "Review", provider: "claude", cwd: repo }, prompt: "review",
      labels: LABELS("Review", { stakes: "tierA-security" }),
    }, failure);
    // Forged grants.json and pre-reload grants are not honored.
    await assert.rejects(spawn(), REFUSED);
    assert.equal(readFileSync(file, "utf8"), forgedRaw);
    // Grant in the live host, then obstruct settlement log write so settlement throws.
    await h.stop.grantReviewWaiver({ kind: "owner" }, {
      team: "vibesquad", lane: "vibesquad", branch: EV_UNIT, reason: "independent families capped",
    });
    const teamLog = join(env.vsHome, "teams", "vibesquad", "log.jsonl");
    const savedLog = readFileSync(teamLog, "utf8");
    await assert.rejects(spawn(() => {
      rmSync(teamLog, { force: true });
      mkdirSync(teamLog);
    }), { code: "WAIVER_SETTLEMENT_FAILED" });
    rmSync(teamLog, { recursive: true, force: true });
    writeFileSync(teamLog, savedLog);
    await assert.rejects(spawn(), REFUSED);
    assert.equal(metricLines(env.vsHome).some(t => t.includes("review-waiver used")), false);
  } finally { h.stop(); }
}));

test("idea-2990: post-merge UX Review of an FF-landed tip succeeds at stakes=normal while preserving writer independence and Tier A gates", withEnv(async env => {
  const repo = join(env.dir, "ff-cockpit-repo");
  mkdirSync(repo, { recursive: true });
  evGit(repo, ["init", "-q"]);
  const commitCredited = (file, msg, ms) => {
    writeFileSync(join(repo, file), `${file}\n`);
    evGit(repo, ["add", file]);
    evGit(repo, ["commit", "-q", "-m", msg], ms);
    return evGit(repo, ["rev-parse", "HEAD"]);
  };
  const base = commitCredited("auth.ts", "baseline auth", EV_T0 - 60 * EV_MIN);
  // Fast-forward-landed slice touching both UI and risk-classified state/approval files, authored by Claude.
  commitCredited("approval-state.ts", "cockpit state\n\nCo-Authored-By: Claude Sonnet <noreply@anthropic.com>", EV_T0 + 5 * EV_MIN);
  const tip = commitCredited("cockpit.tsx", "cockpit ui\n\nCo-Authored-By: Claude Sonnet <noreply@anthropic.com>", EV_T0 + 10 * EV_MIN);
  evGit(repo, ["update-ref", "refs/remotes/origin/master", tip]);
  assert.equal(evGit(repo, ["rev-parse", "origin/master"]), tip);

  const h = harness();
  try {
    await h.attachPaseo([]);
    const range = `${base}..${tip}`;

    // 1. Post-merge UX Review at stakes=normal succeeds on an FF-landed tip (even with risk-classified paths in range/history).
    const uxOut = await h.spawn({ provider: "antigravity-cli", cwd: repo }, {
      labels: LABELS("UX Review", { stakes: "normal", reviewRange: range }),
    });
    assert.equal(uxOut.labels.stakes, "normal");
    assert.equal(uxOut.labels["vs.review-base"], undefined);
    assert.equal(uxOut.labels["vs.review-tip"], undefined);
    assert.notEqual(reviewFamilyOf(uxOut.config.provider, uxOut.config.model), "claude");
    assert.match(uxOut.labels[ROUTE_LABEL], /skip-writer-family:claude\b/);
    const { isReviewerAgent } = await import("../server/verdict.mjs");
    assert.equal(isReviewerAgent({ ...uxOut.config, labels: uxOut.labels }), false);

    // 2. Legacy UX Reviewer alias can fall back to "Review" via legacy-review-fallback, so it stays fail-closed on FF tips.
    await assert.rejects(
      () => h.spawn({ provider: "antigravity-cli", cwd: repo }, {
        labels: LABELS("UX Reviewer - Opus", { stakes: "normal", reviewRange: range, "vs.profile-derived": "provider,model" }),
      }),
      /verifiable full branch base/,
    );

    // 3. Writer-family independence still holds on FF-landed UX Review: pinning the writer family (claude) refuses.
    await assert.rejects(
      () => h.spawn({ provider: "claude", cwd: repo }, {
        labels: LABELS("UX Review", { stakes: "normal", reviewRange: range, [ROUTE_OVERRIDE_LABEL]: "provider=claude" }),
      }),
      { code: "REVIEW_WAITS_WRITER_FAMILY" },
    );

    // 4. Non-ancestor / empty reviewRange with no other writer evidence still refuses fail-closed.
    for (const badRange of [`${tip}..${tip}`, `${tip}..${base}`]) {
      await assert.rejects(
        () => h.spawn({ provider: "antigravity-cli", cwd: repo }, {
          labels: LABELS("UX Review", { stakes: "normal", reviewRange: badRange }),
        }),
        { code: "REVIEW_WAITS_WRITER_FAMILY" },
        badRange,
      );
    }

    // 5. Adversarial bypass checks: code Review, forged UX title, mixed profile/env, explicit Tier A UX Review,
    //    Opus pin at normal stakes, and verifyReview all still fail closed on the FF-landed tip.
    await assert.rejects(
      () => h.spawn({ provider: "antigravity-cli", cwd: repo }, {
        labels: LABELS("Review", { stakes: "normal", reviewRange: range }),
      }),
      /verifiable full branch base/,
    );
    await assert.rejects(
      () => h.spawn({ provider: "antigravity-cli", cwd: repo, title: "UX Review · cockpit" }, {
        labels: LABELS("Review", { stakes: "normal", reviewRange: range }),
      }),
      /verifiable full branch base/,
    );
    await assert.rejects(
      () => h.spawn({ provider: "antigravity-cli", cwd: repo }, {
        labels: LABELS("UX Review", { stakes: "normal", reviewRange: range }),
        env: { VS_PROFILE: "Review" },
      }),
      /verifiable full branch base/,
    );
    for (const extra of [{ stakes: "tierA-security" }, { stakes: "normal", "vs.min-stakes": "tierA-invariant" }]) {
      await assert.rejects(
        () => h.spawn({ provider: "antigravity-cli", cwd: repo }, {
          labels: LABELS("UX Review", { reviewRange: range, ...extra }),
        }),
        /verifiable full branch base/,
      );
    }
    // idea-3382: the owner's authorized Opus pin passes the Tier A-only model rule; Claude wrote this tip, so writer
    // independence still refuses it.
    await assert.rejects(
      () => h.spawn({ provider: "claude", model: "claude-opus-5-5", cwd: repo }, {
        labels: LABELS("UX Review", { stakes: "normal", reviewRange: range, [ROUTE_OVERRIDE_LABEL]: "provider=claude model=claude-opus-5-5" }),
      }),
      { code: "REVIEW_WAITS_WRITER_FAMILY" },
    );
    const ordinaryChain = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
    await assert.rejects(
      () => verifyReview(repo, tip, { ...uxOut.config, labels: uxOut.labels, chainProvenance: ordinaryChain }, async () => []),
      /verifiable full branch base/,
    );
  } finally { h.stop?.(); }
}));

test("idea-2990 H1: explicitly stored 'UX Review' profile does not get path-risk exemption or relabel to code Review", withEnv(async env => {
  const { isReviewerAgent } = await import("../server/verdict.mjs");
  const repo = join(env.dir, "stored-ux-repo");
  mkdirSync(repo, { recursive: true });
  evGit(repo, ["init", "-q"]);
  const commitCredited = (file, msg, ms) => {
    writeFileSync(join(repo, file), `${file}\n`);
    evGit(repo, ["add", file]);
    evGit(repo, ["commit", "-q", "-m", msg], ms);
    return evGit(repo, ["rev-parse", "HEAD"]);
  };
  const base = commitCredited("auth.ts", "baseline auth", EV_T0 - 60 * EV_MIN);
  evGit(repo, ["update-ref", "refs/remotes/origin/master", base]);

  // Feature branch 1: non-risk UI-only commit authored by Claude.
  evGit(repo, ["checkout", "-q", "-b", "ui-only"]);
  const uiTip = commitCredited("cockpit.tsx", "cockpit ui\n\nCo-Authored-By: Claude Sonnet <noreply@anthropic.com>", EV_T0 + 5 * EV_MIN);

  // Feature branch 2: risk-classified state/approval file authored by Claude (verifiable base).
  evGit(repo, ["checkout", "-q", "-b", "risk-branch", base]);
  const riskTip = commitCredited("approval-state.ts", "cockpit state\n\nCo-Authored-By: Claude Sonnet <noreply@anthropic.com>", EV_T0 + 10 * EV_MIN);

  // FF-landed branch: tip == origin/master with risk-classified path.
  evGit(repo, ["checkout", "-q", "-b", "ff-branch", riskTip]);
  const ffTip = commitCredited("cockpit-ff.tsx", "cockpit ff\n\nCo-Authored-By: Claude Sonnet <noreply@anthropic.com>", EV_T0 + 15 * EV_MIN);

  const h = harness();
  try {
    await h.attachPaseo([]);

    // 1. Live role-routed UX Review (no stored profile named "UX Review") succeeds on FF-landed tip at stakes=normal.
    evGit(repo, ["update-ref", "refs/remotes/origin/master", ffTip]);
    const liveUx = await h.spawn({ provider: "antigravity-cli", cwd: repo }, {
      labels: LABELS("UX Review", { stakes: "normal", reviewRange: `${base}..${ffTip}` }),
    });
    assert.equal(liveUx.labels.stakes, "normal");
    assert.equal(liveUx.labels.profile, "UX Review");
    assert.equal(isReviewerAgent({ ...liveUx.config, labels: liveUx.labels }), false);

    // 2. Store an explicit profile named "UX Review" on the writer's provider (claude).
    //    Because matchStoredProfile matches it explicitly, role routing is skipped (spawnRoles is undefined).
    writeFileSync(
      join(env.vsHome, "profiles.json"),
      JSON.stringify({
        profiles: [
          ...DEFAULT_PACK_PROFILES,
          { name: "UX Review", provider: "claude", model: "claude-sonnet-4-6", mode: "default", role: "worker" },
        ],
      }),
      "utf8",
    );

    // 2a. On the FF-landed tip, the stored "UX Review" profile MUST NOT receive the path-risk exemption.
    await assert.rejects(
      () => h.spawn({ provider: "claude", cwd: repo }, {
        labels: LABELS("UX Review", { stakes: "normal", reviewRange: `${base}..${ffTip}`, "vs.profile-derived": "provider,model" }),
      }),
      /verifiable full branch base/,
    );

    // 2b. On a branch with a verifiable base touching a risk-classified path, the stored "UX Review" profile
    //     MUST elevate to Tier A (triggering Tier A cumulative writer-history enforcement, never bypassing
    //     path-risk elevation or falling back to code "Review" at normal stakes).
    evGit(repo, ["update-ref", "refs/remotes/origin/master", base]);
    evGit(repo, ["checkout", "-q", "risk-branch"]);
    await assert.rejects(
      () => h.spawn({ provider: "claude", cwd: repo }, {
        labels: LABELS("UX Review", { stakes: "normal", reviewRange: `${base}..${riskTip}`, "vs.profile-derived": "provider,model" }),
      }),
      /Unexplained Tier A commit/,
    );
    // Even if the stored profile is on an independent provider (antigravity-cli), it still elevates to Tier A.
    writeFileSync(
      join(env.vsHome, "profiles.json"),
      JSON.stringify({
        profiles: [
          ...DEFAULT_PACK_PROFILES,
          { name: "UX Review", provider: "antigravity-cli", model: "gemini-3-flash", mode: "default", role: "worker" },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => h.spawn({ provider: "antigravity-cli", cwd: repo }, {
        labels: LABELS("UX Review", { stakes: "normal", reviewRange: `${base}..${riskTip}`, "vs.profile-derived": "provider,model" }),
      }),
      /Unexplained Tier A commit/,
    );

    // 2c. On a non-risk UI-only branch where legacy-review-fallback fires for a stored "UX Review" profile
    //     on the writer's family, it MUST stay "UX Review" and NEVER relabel to code "Review".
    writeFileSync(
      join(env.vsHome, "profiles.json"),
      JSON.stringify({
        profiles: [
          ...DEFAULT_PACK_PROFILES,
          { name: "UX Review", provider: "claude", model: "claude-sonnet-4-6", mode: "default", role: "worker" },
        ],
      }),
      "utf8",
    );
    evGit(repo, ["checkout", "-q", "ui-only"]);
    const storedFallbackOut = await h.spawn({ provider: "claude", cwd: repo }, {
      labels: LABELS("UX Review", { stakes: "normal", reviewRange: `${base}..${uiTip}`, "vs.profile-derived": "provider,model" }),
    });
    assert.equal(storedFallbackOut.labels.stakes, "normal");
    assert.equal(storedFallbackOut.labels.profile, "UX Review");
    assert.notEqual(reviewFamilyOf(storedFallbackOut.config.provider, storedFallbackOut.config.model), "claude");
    assert.equal(isReviewerAgent({ ...storedFallbackOut.config, labels: storedFallbackOut.labels }), false);
  } finally { h.stop?.(); }
}));

// idea-3379 end to end (owner rule ny-4313066e): the hook's own stamp on a tierA-invariant same-family Review is what
// `vs verdict` (verifyReview) accepts; the same record relabelled tierA-security, or with the stamp dropped, fails closed.
test("idea-3379: tierA-invariant Claude self-review admitted by the hook passes verifyReview; stripped or tierA-security fails", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  const tip = evGit(repo, ["rev-parse", "HEAD"]);
  const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
  try {
    await h.attachPaseo(agents);
    const out = await h.spawn({ provider: "antigravity-cli", cwd: repo }, {
      labels: LABELS("Review", { stakes: "tierA-invariant", stakesReason: "lock state machine" }),
    });
    assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "claude", JSON.stringify(out.config));
    assert.match(String(out.labels[CLAUDE_CROSS_LABEL] ?? ""), new RegExp(`mode=(cross|self) .*tip=${tip}`));
    assert.equal(out.labels["vs.review-tip"], tip);
    const ordinaryChain = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
    const record = { ...out.config, labels: out.labels, chainProvenance: ordinaryChain };
    await verifyReview(repo, tip, record, async () => agents);
    const { [CLAUDE_CROSS_LABEL]: _drop, ...stripped } = out.labels;
    await assert.rejects(verifyReview(repo, tip, { ...record, labels: stripped }, async () => agents), /reviewer-ineligible=claude/);
    const sec = { ...record, labels: { ...out.labels, stakes: "tierA-security", "vs.min-stakes": "tierA-security" } };
    await assert.rejects(verifyReview(repo, tip, sec, async () => agents), /reviewer-ineligible=claude/);
  } finally { h.stop?.(); }
}));

// idea-3427 (UX Review same-family refusal): a recorded Claude run whose commit also carries a Claude Co-Authored-By credit
// is a known writer. The credit repeats it, so it must not mark the scope unresolved for the (non-Tier-A) same-family grant.
test("3427: a Claude run corroborated by its own credit is cross-resolved; credit-only or extra-family credits stay unresolved", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  evGit(repo, ["commit", "--amend", "-m", "Change", "-m", "Co-Authored-By: Claude Sonnet 5.5 <bot@x>"], EV_T0 + 30 * EV_MIN);
  const labels = { reviewRange: "master..HEAD" };
  const run = (ags) => resolveWriterFamilies({
    labels, cwd: repo, agents: ags, perFamily: true,
    rangeWriters: () => loadRangeWriterFamilies(repo, labels),
  });
  const claudeRun = agents.filter((a) => a.id === "rn-ev-claude");
  const withRun = await run(claudeRun);
  assert.ok(withRun.families.includes("claude"));
  assert.equal(withRun.unresolved, true, "strict flag unchanged (Tier A and the final invariant read it)");
  assert.equal(withRun.crossUnresolved, false, "credit repeats the recorded Claude run");
  const creditOnly = await run([]);
  assert.equal(creditOnly.unresolved, true);
  assert.equal(creditOnly.crossUnresolved, true, "no run: a trailer alone never grants");
  // idea-3431: label-only (no recorded run) stays crossUnresolved.
  const labelOnly = await resolveWriterFamilies({
    labels: { ...labels, writer: "claude" }, cwd: repo, agents: [], perFamily: true,
    rangeWriters: () => loadRangeWriterFamilies(repo, labels),
  });
  assert.equal(labelOnly.crossUnresolved, true, "label-only without a recorded run never corroborates credits");
  evGit(repo, ["commit", "--amend", "-m", "Change", "-m", "Co-Authored-By: Claude Sonnet 5.5 <bot@x>\nCo-Authored-By: Gemini <bot@x>"], EV_T0 + 30 * EV_MIN);
  assert.equal((await run(claudeRun)).crossUnresolved, true, "a credit naming another family is not corroborated");
  // idea-3431: unknown Co-Authored-By trailer stays crossUnresolved (and marks invalid) even with a recorded Claude run.
  evGit(repo, ["commit", "--amend", "-m", "Change", "-m", "Co-Authored-By: MysteryBot <bot@x>"], EV_T0 + 30 * EV_MIN);
  const unknownCoauthor = await run(claudeRun);
  assert.equal(unknownCoauthor.crossUnresolved, true, "unknown co-author is never corroborated");
  assert.ok(unknownCoauthor.invalid?.includes("Co-Authored-By"));
}));

test("idea-3431: hook-level UX Review spawn with peers capped allows credit-corroborated Claude run and refuses credit-only or extra-family", withEnv(async env => {
  const { repo, agents } = evFixture(env);
  const claudeRun = agents.filter((a) => a.id === "rn-ev-claude");
  const claudeCredit = "Co-Authored-By: Claude Sonnet 5.5 <bot@x>";
  // Date outside claudeRun's window (--date updates author date on --amend) so evidence falls back (explainedTip="")
  // and loadRangeWriterFamilies reads Co-Authored-By credits alongside the recorded Claude run.
  const outsideWindow = EV_T0 + 5 * 60 * EV_MIN;
  const outsideDate = `@${Math.floor(outsideWindow / 1000)} +0000`;
  evGit(repo, ["commit", "--amend", `--date=${outsideDate}`, "-m", "Change", "-m", claudeCredit], outsideWindow);
  const uxLabels = () => LABELS("UX Review", { stakes: "normal", reviewRange: "master..HEAD" });

  // 1. Recorded Claude run corroborated by Claude Co-Authored-By with peers capped -> UX Review admitted on Claude.
  const h1 = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
  try {
    await h1.attachPaseo(claudeRun);
    const out = await h1.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: uxLabels() });
    assert.equal(reviewFamilyOf(out.config.provider, out.config.model), "claude", JSON.stringify(out.config));
  } finally { h1.stop?.(); }

  // 2. Credit-only (no recorded run) -> UX Review refused when peers are capped.
  const h2 = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
  try {
    await h2.attachPaseo([]);
    await assert.rejects(
      () => h2.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: uxLabels() }),
      e => e?.code === "REVIEW_WAITS_WRITER_FAMILY",
    );
  } finally { h2.stop?.(); }

  // 3. Extra-family credit (Claude + Gemini) with only Claude run -> UX Review refused when peers are capped.
  evGit(repo, ["commit", "--amend", `--date=${outsideDate}`, "-m", "Change", "-m", `${claudeCredit}\nCo-Authored-By: Gemini <bot@x>`], outsideWindow);
  const h3 = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
  try {
    await h3.attachPaseo(claudeRun);
    await assert.rejects(
      () => h3.spawn({ provider: "antigravity-cli", cwd: repo }, { labels: uxLabels() }),
      e => e?.code === "REVIEW_WAITS_WRITER_FAMILY",
    );
  } finally { h3.stop?.(); }
}));

test("idea-2719 / idea-3175: Review spawn at origin/master (0 commits ahead) stamps vs.review-evidence=non-code and refuses code verdict", withEnv(async env => {
  const { repo } = evFixture(env);
  evCommit(repo, "tokens.ts", EV_T0 + 40 * EV_MIN);
  evGit(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  const tip = evGit(repo, ["rev-parse", "HEAD"]);
  const wt = join(env.dir, "wt-at-upstream");
  evGit(repo, ["worktree", "add", "-q", "-b", "unit-plan-2719", wt, "origin/master"]);
  const h = harness();
  try {
    await h.attachPaseo([]);
    const out = await h.spawn({ provider: "antigravity-cli", cwd: wt }, {
      labels: LABELS("Review", { stakes: "normal", kind: "docs", writer: "claude" }),
    });
    assert.equal(out.labels.stakes, "normal");
    assert.equal(out.labels["vs.review-evidence"], "non-code");
    assert.equal(toAgent({ meta: { labels: out.labels } }).labels["vs.review-evidence"], "non-code");
    // Code PASS is refused by evaluateVerdictGate and verifyReview; plan PASS is accepted by evaluateVerdictGate.
    const ordinaryChain = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
    const agent = { ...out.config, id: "rn-plan-2719", title: "Review · plan", labels: out.labels, chainProvenance: ordinaryChain };
    assert.equal(evaluateVerdictGate({ agent, lastMessage: `PASS 0/0/0 ${tip.slice(0, 8)}`, tip }).code, GATE_EXIT.staleHash);
    await assert.rejects(() => verifyReview(wt, tip, agent, async () => []), /Non-code review cannot attest a code tip/);
    const planSha = "b".repeat(64);
    assert.equal(evaluateVerdictGate({ agent, lastMessage: `PASS 0/0/0 plan:${planSha}`, planSha }).code, GATE_EXIT.pass);
    // Explicit Tier A stakes at 0 commits ahead still refuse.
    await assert.rejects(
      () => h.spawn({ provider: "antigravity-cli", cwd: wt }, {
        labels: LABELS("Review", { stakes: "tierA-security", writer: "claude" }),
      }),
      /Tier A requires a verifiable full branch base/,
    );
    // Unknown writer still refuses (invariant: unknown writer never counts as independent).
    await assert.rejects(
      () => h.spawn({ provider: "antigravity-cli", cwd: wt }, {
        labels: LABELS("Review", { stakes: "normal", kind: "docs" }),
      }),
      e => e?.code === "REVIEW_WAITS_WRITER_FAMILY",
    );
    // Main checkout with an unpushed lead commit touching Tier A paths stays refused (no kind=docs bypass).
    evCommit(repo, "auth.ts", EV_T0 + 50 * EV_MIN);
    await assert.rejects(
      () => h.spawn({ provider: "antigravity-cli", cwd: repo }, {
        labels: LABELS("Review", { stakes: "normal", kind: "docs", writer: "claude" }),
      }),
      /Unexplained Tier A/,
    );
  } finally { h.stop?.(); }
}));

test("idea-3606 step 4: Tier A writer-family refusal prints a shell-safe review-waiver card hint accepted by the real card route, and omits it when a waiver cannot help", withEnv(async env => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const http = await import("node:http");
  const { fileURLToPath } = await import("node:url");
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { getLocalToken } = await import("../server/auth.mjs");
  const { createReviewWaivers } = await import("../server/review-waiver.mjs");
  const { repo, agents } = evFixture(env);
  const oddBranch = "feat/odd.name-1_2";
  evGit(repo, ["checkout", "-q", "-b", oddBranch]);
  // Give the writer fixture a run stamped on oddBranch so writer families resolve cleanly.
  const oddAgents = agents.map(a => a.labels?.branch === EV_UNIT ? { ...a, labels: { ...a.labels, branch: oddBranch } } : a);
  const scope = { team: "vibesquad", lane: "vibesquad" };
  writeFileSync(
    join(env.vsHome, "teams.json"),
    JSON.stringify({ teams: [{ id: scope.team, name: "VibeSquad", lanes: [{ id: scope.lane, paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }),
    "utf8",
  );
  const caller = { ...scope, kind: "agent", role: "lead", id: "rn-lead-hint" };
  const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
  const hintLineRe = /To ask the owner from chat, run: (vs log needs-you .+)$/;
  try {
    await h.attachPaseo(oddAgents);
    const spawn = (extra = {}, envExtra = {}, title = "Review") => waiverDispatch(
      ctx => h.before({ ...ctx, reviewCaller: async () => caller }),
      {
        config: { title, cwd: repo, provider: "claude" },
        prompt: "review this diff",
        labels: LABELS(title, { stakes: "tierA-security", stakesReason: "Auth check", "vs.profile-derived": "provider", ...extra }),
        env: envExtra,
      },
    );

    let err;
    try {
      await spawn();
      assert.fail("expected Tier A refusal");
    } catch (e) {
      err = e;
    }
    assert.equal(err.code, "REVIEW_WAITS_WRITER_FAMILY");
    const m = hintLineRe.exec(err.message);
    assert.ok(m, `expected one-line waiver hint in refusal, got:\n${err.message}`);
    assert.equal(err.message.split("\n").at(-1), m[0], "hint must be the last line of the refusal");
    const cmd = m[1];
    assert.match(cmd, /--kind action --verb review-waiver --args '/);

    // Execute the exact printed command against a real middleware server and verify preview accepts it.
    const waiverBook = createReviewWaivers({
      laneExists: (t, l) => t === scope.team && l === scope.lane,
      appendLog: (teamId, { lane: laneId, ...entry }) => appendVsLogEntry({ teamId, laneId, ...entry }, { homeDir: env.vsHome }),
    });
    const api = createVibesquadMiddleware(env.vsHome, {
      backend: {
        listAgents: async () => [{ id: caller.id, labels: { team: scope.team, lane: scope.lane, role: caller.role } }],
        hookHost: async () => ({
          listReviewWaivers: waiverBook.list,
          grantReviewWaiver: waiverBook.grant,
          revokeReviewWaivers: waiverBook.revoke,
        }),
      },
      verifyAgent: async ({ id, token }) => (id === caller.id && token === "good" ? caller : null),
    });
    const server = http.createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = server.address().port;
      const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
      const { stdout } = await promisify(execFile)(
        "bash",
        ["-c", cmd.replace(/^vs /, `node "${cli}" `)],
        {
          cwd: repo,
          env: {
            ...process.env,
            VIBESQUAD_HOME: env.vsHome,
            VIBESQUAD_PORT: String(port),
            VS_AGENT_ID: caller.id,
            VS_AGENT_TOKEN: "good",
            VS_TEAM: scope.team,
            VS_LANE: scope.lane,
            VS_ROLE: caller.role,
          },
        },
      );
      const logged = JSON.parse(stdout);
      assert.match(logged.decisionId, /^ny-/);
      assert.equal(logged.kind, "action");
      assert.deepEqual(logged.action, {
        verb: "review-waiver",
        args: { team: scope.team, lane: scope.lane, branch: oddBranch, reason: "<why>", expiresInMs: 24 * 3_600_000 },
      });
      const previewRes = await fetch(`http://127.0.0.1:${port}/__vibesquad/owner-actions/preview?cardId=${logged.decisionId}`, {
        headers: { "x-vibesquad-token": getLocalToken() },
      });
      assert.equal(previewRes.status, 200);
      const { preview } = await previewRes.json();
      assert.equal(preview.verb, "review-waiver");
      assert.equal(preview.maxUses, 1);
      assert.equal(preview.expiresAfterMs, 24 * 3_600_000);
      assert.deepEqual(preview.targets, [{
        team: scope.team, lane: scope.lane, branch: oddBranch, reason: "<why>",
        expiresInMs: 24 * 3_600_000, scope: "branch", maxUses: 1,
      }]);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }

    // No hint when a waiver could not help.
    for (const [label, extra, envExtra] of [
      ["mismatched unit", { unit: "other" }, {}],
      ["mismatched reviewRange", { reviewRange: "master..other" }, {}],
      ["mismatched env.VS_LANE", {}, { VS_LANE: "other" }],
      ["scheduler attempt", { "vs.scheduler-attempt": "1" }, {}],
      ["unknown writer family", { "vs.writer-family": "mistral" }, {}],
    ]) {
      await assert.rejects(
        () => spawn(extra, envExtra),
        (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY" && !hintLineRe.test(e.message),
        `${label}: expected no waiver hint`,
      );
    }

    // No hint when the branch name is too long for review-waiver's 240-char decision line.
    const longBranch = "feat/" + "x".repeat(230);
    evGit(repo, ["checkout", "-q", "-b", longBranch]);
    await h.attachPaseo(agents.map(a => a.labels?.branch === EV_UNIT ? { ...a, labels: { ...a.labels, branch: longBranch } } : a));
    await assert.rejects(
      () => spawn(),
      (e) => e.code === "REVIEW_WAITS_WRITER_FAMILY" && !hintLineRe.test(e.message),
      "overlong branch: expected no waiver hint",
    );
  } finally { h.stop?.(); }
}));

test("Solid444 M1+L2: beforeAgentCreate writer-history waiver flow, UX Review exclusion, settlement chaining & rollback", t => withEnv(async env => {
  const { parseHistoryWaiverStamp } = await import("../server/review-waiver.mjs");
  const { repo, agents } = evFixture(env);
  // Add an unexplained cherry-picked commit far outside the Claude writer run's window.
  const oldDate = "2026-12-20T01:00:00Z";
  writeFileSync(join(repo, "server-auth.mjs"), "export const cherryPicked = true;\n");
  evGit(repo, ["add", "server-auth.mjs"]);
  execFileSync("git", ["commit", "-q", "-m", "unexplained gemini cherry-pick"], {
    cwd: repo,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_AUTHOR_DATE: oldDate, GIT_COMMITTER_DATE: oldDate,
    },
  });
  const cherrySha = evGit(repo, ["rev-parse", "HEAD"]);

  let now = Date.now() + 5_000;
  let expireAfterReservedCount = Infinity;
  let expireOffsetMs = 0;
  t.mock.method(Date, "now", () => {
    if (expireAfterReservedCount !== Infinity &&
        metricLines(env.vsHome).filter(t => t.includes("review-history-waiver reserved")).length > expireAfterReservedCount) {
      return now + expireOffsetMs;
    }
    return now;
  });

  const scope = { team: "vibesquad", lane: "vibesquad" };
  const caller = { ...scope, kind: "agent", role: "lead", id: "rn-lead-m1" };
  const h = harness({ usage: AGY_CAPPED_USAGE, cappedProviders: AGY_CAPPED });
  try {
    await h.attachPaseo(agents);
    const reviewReq = (profile = "Review", extra = {}) => ({
      config: { title: profile, cwd: repo, provider: "claude" },
      prompt: "review this diff",
      labels: LABELS(profile, {
        stakes: "tierA-security",
        "vs.profile-derived": "provider",
        ...extra,
      }),
    });
    const spawn = (profile = "Review", extra = {}, failure) =>
      waiverDispatch(ctx => h.before({ ...ctx, reviewCaller: async () => caller }), reviewReq(profile, extra), failure);

    // 1. Without a history waiver, beforeAgentCreate refuses with unexplained commit.
    await assert.rejects(spawn("Review"), /Unexplained Tier A commit/);

    // 2. Owner grants a single-use writer-history waiver naming gemini for cherrySha.
    const histGrant = h.stop.grantReviewWaiver({ kind: "owner" }, {
      kind: "writer-history", ...scope, branch: EV_UNIT,
      commits: [cherrySha], writers: ["gemini"], reason: "cherry-picked Gemini commit",
    });

    // 3. L2: UX Review MUST NOT match or consume the code-review writer-history waiver.
    await assert.rejects(spawn("UX Review"), /Unexplained Tier A commit/);
    assert.deepEqual(
      h.stop.listReviewWaivers({ kind: "owner" }).map(g => ({ id: g.id, status: g.status, usesLeft: g.usesLeft })),
      [{ id: histGrant.id, status: "pending", usesLeft: 1 }],
    );

    // 4. Grant an independence waiver too (1h TTL) so both waivers chain via addWaiverSettlement.
    const indepGrant = h.stop.grantReviewWaiver({ kind: "owner" }, {
      ...scope, branch: EV_UNIT, expiresInMs: 3_600_000, reason: "independent families capped",
    });

    // 5. If runner dispatch fails ("post"), chained addWaiverSettlement releases BOTH reservations.
    await assert.rejects(spawn("Review", {}, "post"), /runner refused create/);
    assert.ok(metricLines(env.vsHome).some(t => t.includes("review-history-waiver released")));
    assert.ok(metricLines(env.vsHome).some(t => t.includes("review-waiver released mode=waived")));
    assert.deepEqual(
      h.stop.listReviewWaivers({ kind: "owner" }).map(g => ({ id: g.id, status: g.status, usesLeft: g.usesLeft })),
      [
        { id: histGrant.id, status: "pending", usesLeft: 1 },
        { id: indepGrant.id, status: "pending", usesLeft: 1 },
      ],
    );

    // 6. If a later admission step throws (missing onDispatch after both reserve), BOTH reservations release.
    await assert.rejects(
      h.before({ request: reviewReq("Review"), reviewCaller: async () => caller }),
      /Review waiver requires runner dispatch confirmation/,
    );
    assert.deepEqual(
      h.stop.listReviewWaivers({ kind: "owner" }).map(g => ({ id: g.id, status: g.status, usesLeft: g.usesLeft })),
      [
        { id: histGrant.id, status: "pending", usesLeft: 1 },
        { id: indepGrant.id, status: "pending", usesLeft: 1 },
      ],
    );

    // 7. If the later independence reserve throws (e.g. independence waiver expires right after history reserve),
    //    the catch handler releases the already-reserved history waiver.
    const prevReserved = metricLines(env.vsHome).filter(t => t.includes("review-history-waiver reserved")).length;
    const prevReleased = metricLines(env.vsHome).filter(t => t.includes("review-history-waiver released")).length;
    expireAfterReservedCount = prevReserved;
    expireOffsetMs = 3_600_000;
    try {
      await assert.rejects(spawn("Review"), /Expired, unknown or already used review waiver/);
    } finally {
      expireAfterReservedCount = Infinity;
      expireOffsetMs = 0;
    }
    assert.equal(
      metricLines(env.vsHome).filter(t => t.includes("review-history-waiver reserved")).length,
      prevReserved + 1,
      "history waiver must have been reserved before independence reserve threw",
    );
    assert.equal(
      metricLines(env.vsHome).filter(t => t.includes("review-history-waiver released")).length,
      prevReleased + 1,
      "catch handler must release history waiver when independence reserve throws",
    );
    // History waiver must still be pending with 1 use left (released on rollback).
    const afterThrow = h.stop.listReviewWaivers({ kind: "owner" }).filter(g => g.id === histGrant.id);
    assert.deepEqual(afterThrow.map(g => ({ id: g.id, status: g.status, usesLeft: g.usesLeft })),
      [{ id: histGrant.id, status: "pending", usesLeft: 1 }]);

    // Re-grant independence waiver (the 1h one was pruned on expiry above).
    const indepGrant2 = h.stop.grantReviewWaiver({ kind: "owner" }, {
      ...scope, branch: EV_UNIT, reason: "independent families capped",
    });

    // 8. Happy path: catches unexplainedCommits -> matchHistoryWaiver -> re-runs evidence -> reserves both ->
    //    stamps vs.review-history-waiver -> settles both on dispatch.
    const out = await spawn("Review");
    const parsedStamp = parseHistoryWaiverStamp(out.labels["vs.review-history-waiver"]);
    assert.deepEqual(parsedStamp, {
      id: histGrant.id,
      commits: [cherrySha],
      writers: ["gemini"],
      branch: EV_UNIT,
      tip: cherrySha,
    });
    assert.equal(out.labels["vs.review-writers"], "claude+gemini");
    assert.match(out.labels[CLAUDE_CROSS_LABEL], new RegExp("mode=waived .*scope=waiver:" + indepGrant2.id));
    assert.ok(metricLines(env.vsHome).some(t => t.includes("review-history-waiver used")));
    assert.ok(metricLines(env.vsHome).some(t => t.includes("review-waiver used mode=waived family=claude")));
    assert.deepEqual(h.stop.listReviewWaivers({ kind: "owner" }), []);
  } finally { h.stop?.(); }
})());
