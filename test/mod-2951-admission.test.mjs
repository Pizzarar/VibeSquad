// idea-2951 (@mod): ordinary writers without an independent reviewer are admitted for a marked self-review
// (+ cross-family spot-check after merge); tierA-security keeps the refusal (hard gate: Tier A security review independence).
// idea-3379 (owner decision ny-4313066e, 12-19: "all of them except tierA-security"): tierA-invariant takes the same path.
// A mechanical Review with no live cheap rung steps up to the mid tier, so grok-sub / codex count as reviewers.
import "./setup/hermetic.mjs";
import { routingFixture } from "./fixtures/inspect-spawn.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { GROK_SUB_POOL, OPENCODE_GO_POOL } from "../server/provider-registry.mjs";
import { eligibleReviewersForWriter, REVIEW_ADMISSION_LABEL, writerReviewAdmission } from "../server/review-eligibility.mjs";
import { reviewerRefusal } from "../server/review-writer.mjs";
import { resolveRoute, ROLE_TABLE } from "../server/role-route.mjs";
import { ROUTE_OVERRIDE_LABEL, roleSpawnProfile } from "../server/spawn-route.mjs";
import { DEFAULT_TIER_LADDER } from "../server/stakes-ladder.mjs";
import { landingPick } from "../src/roleSpawn.ts";

const A = "antigravity-cli";
const C = "claude";
const AGY = "agy-claude";
const CWD = "/projects/VibeSquad/.worktrees/mod-2951-test";
// The live 12-19 refusal a mechanical docs writer hit (before), and the tierA-security text that must stay (after).
const LIVE_REFUSAL = "NO_ELIGIBLE_REVIEWER: cannot start writer claude (no-independent-reviewer)";
const ORDINARY = ["mechanical", "normal", "tierA-invariant"];
const TIER_A = ["tierA-security"];
// Every independent Review route for a Claude writer capped (Gemini, codex, the Go pool, agy-claude); grok-sub unmetered.
const NO_REVIEWER = [A, "codex", OPENCODE_GO_POOL, AGY];
const capObj = (caps) => Object.fromEntries(caps.map((f) => [f, { capped: true }]));
const row = (id, usedPct) => ({ id, status: "ok", usedPct, remainingPct: 100 - usedPct, checkedAt: Date.now() });

function withEnv(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-2951-"));
    const vsHome = join(dir, ".vibesquad");
    mkdirSync(vsHome, { recursive: true });
    const teamsFile = join(vsHome, "teams.json");
    writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
    const profilesPath = join(vsHome, "profiles.json");
    writeFileSync(profilesPath, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }));
    const keys = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    process.env.VIBESQUAD_HOME = vsHome;
    process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
    process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
    process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = join(vsHome, "capped-providers.json");
    try {
      await fn({ vsHome });
    } finally {
      for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function harness({ usage = [], cappedProviders = {} } = {}) {
  const before = new Map();
  const server = { before: (name, fn) => (before.set(name, fn), () => before.delete(name)), on: () => () => {} };
  const stop = createPlugin({ usageProviders: () => usage, cappedProviders, log: () => {} })(server);
  const spawn = async (config, extra = {}) => {
    const req = { config: { title: "W2951", cwd: CWD, ...config }, prompt: "do the unit", ...extra };
    return (await routingFixture(before.get("agent.create"))({ request: req })) ?? req;
  };
  return { spawn, stop };
}

const LABELS = (profile, extra = {}) => ({ team: "vibesquad", lane: "vibesquad", role: "worker", profile, ...extra });
const metricLines = (vsHome) => {
  const file = join(vsHome, "teams", "vibesquad", "log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "metric").map((e) => e.text);
};

test("writerReviewAdmission table: ordinary stakes and tierA-invariant admit a self-review-capable writer; tierA-security, unknown and line-less families refuse", () => {
  const caps = capObj(NO_REVIEWER);
  for (const stakes of [...ORDINARY, ...TIER_A]) {
    const independent = eligibleReviewersForWriter(C, { stakes, caps, usageList: [] });
    assert.equal(independent.reason, "no-independent-reviewer", stakes);
    const got = writerReviewAdmission(C, { stakes, caps, usageList: [] });
    if (TIER_A.includes(stakes)) {
      assert.deepEqual([got.reason, got.selfReview], ["no-independent-reviewer", undefined], stakes);
      assert.equal(reviewerRefusal(C, got.reason).message.startsWith(LIVE_REFUSAL), true, stakes);
    } else {
      assert.deepEqual(got, { eligible: [], reason: "", selfReview: true, independentReason: "no-independent-reviewer" }, stakes);
    }
  }
  // Unknown family: never admitted.
  assert.equal(writerReviewAdmission("bogus", { stakes: "mechanical", caps, usageList: [] }).reason, "writer-family-unknown");
  // A family with no review lines of its own (grok) cannot self-review: with Claude, Gemini, codex and the Go pool all
  // capped (and grok-sub unmetered) it still refuses below Tier A.
  const grokCaps = capObj([A, C, AGY, "codex", OPENCODE_GO_POOL]);
  const grok = writerReviewAdmission("grok", { stakes: "normal", caps: grokCaps, usageList: [] });
  assert.deepEqual([grok.reason, grok.selfReview], ["no-independent-reviewer", undefined]);
  // Independent coverage wins: no self-review mark when a reviewer exists.
  assert.deepEqual(writerReviewAdmission("gemini", { stakes: "mechanical", caps: {}, usageList: [] }).selfReview, undefined);
});

test("roleSpawnProfile: a stranded ordinary or tierA-invariant Implement is admitted with reviewAdmission=self-review; tierA-security refuses with the live string", () => {
  for (const stakes of ORDINARY) {
    const r = roleSpawnProfile("Implement", { prefer: A, caps: NO_REVIEWER, stakes });
    assert.equal(r.refusal, undefined, stakes);
    assert.deepEqual([r.profile.provider, r.route.reviewAdmission], [C, "self-review"], stakes);
  }
  for (const stakes of TIER_A) {
    const r = roleSpawnProfile("Implement", { prefer: A, caps: NO_REVIEWER, stakes });
    assert.equal(r.profile, null, stakes);
    assert.equal(r.refusal.code, "NO_ELIGIBLE_REVIEWER", stakes);
    assert.ok(r.refusal.message.startsWith(LIVE_REFUSAL), r.refusal.message);
  }
});

test("hook: a mechanical docs writer with no independent reviewer starts labelled self-review + admission metric (tierA-invariant too); tierA-security refuses", withEnv(async ({ vsHome }) => {
  const h = harness({ usage: [row(C, 10)], cappedProviders: capObj(NO_REVIEWER) });
  try {
    for (const stakes of ORDINARY) {
      const out = await h.spawn({ provider: C }, { labels: LABELS("Implement", { stakes, kind: "docs" }) });
      assert.equal(out.config.provider, C, stakes);
      assert.equal(out.labels[REVIEW_ADMISSION_LABEL], "self-review", stakes);
    }
    const admitted = metricLines(vsHome).filter((t) => t.startsWith("review-admission: admitted writer=claude"));
    assert.deepEqual(admitted, ORDINARY.map((s) =>
      `review-admission: admitted writer=claude stakes=${s} reason=no-independent-reviewer mode=self-review spot-check=after-merge`));
    for (const stakes of TIER_A) {
      await assert.rejects(h.spawn({ provider: C }, { labels: LABELS("Implement", { stakes, kind: "docs" }) }),
        (e) => e.code === "NO_ELIGIBLE_REVIEWER" && e.message.startsWith(LIVE_REFUSAL), stakes);
    }
  } finally {
    h.stop();
  }
  // With a fresh grok-sub meter the same writer has an independent (stepped-up) reviewer: no self-review mark.
  const usage = [row(C, 10), row(GROK_SUB_POOL, 10)];
  const h2 = harness({ usage, cappedProviders: capObj(NO_REVIEWER) });
  try {
    const out = await h2.spawn({ provider: C }, { labels: LABELS("Implement", { stakes: "mechanical", kind: "docs" }) });
    assert.equal(out.config.provider, C);
    assert.equal(out.labels[REVIEW_ADMISSION_LABEL], undefined);
  } finally {
    h2.stop();
  }
}));

test("explicit Review pin on a capped provider still refuses (PINNED_REVIEW_CAPPED)", withEnv(async () => {
  const h = harness({ cappedProviders: capObj([C]) });
  try {
    for (const stakes of ["mechanical", "normal"]) {
      await assert.rejects(
        h.spawn({ provider: C }, { labels: LABELS("Review", { stakes, writer: "glm", [ROUTE_OVERRIDE_LABEL]: "provider=claude" }) }),
        (e) => e.spawnRefused === true && e.code === "PINNED_REVIEW_CAPPED", stakes);
    }
  } finally {
    h.stop();
  }
}));

test("mechanical Review step-up: Gemini cheap rung capped -> mid tier; grok-sub counts as a reviewer (live: it did not)", () => {
  // Gemini Helium (cheap) capped and Claude (the other cheap rung) too: the cheap walk parks, the step-up lands mid.
  const caps = [A, C, AGY];
  const r = resolveRoute({ role: "review", stakes: "mechanical", caps });
  assert.equal(r.tier, "mid");
  assert.ok(r.reasons.includes("review-step-up"), r.reasons.join(","));
  assert.equal(r.stepUpFrom.tier, "cheap");
  assert.ok(["codex", OPENCODE_GO_POOL, GROK_SUB_POOL].includes(r.provider), r.provider);
  const r2 = resolveRoute({ role: "review", stakes: "mechanical", caps: [...caps, "codex", OPENCODE_GO_POOL] });
  assert.deepEqual([r2.provider, r2.model, r2.tier], [GROK_SUB_POOL, DEFAULT_TIER_LADDER[GROK_SUB_POOL].mid.model, "mid"]);
  // A live cheap rung keeps the cheap tier (no step-up).
  const cheap = resolveRoute({ role: "review", stakes: "mechanical", caps: [] });
  assert.deepEqual([cheap.tier, cheap.reasons.includes("review-step-up"), cheap.stepUpFrom], ["cheap", false, undefined]);
  // Pins and Tier A never step up.
  const pinned = resolveRoute({ role: "review", stakes: "mechanical", caps, explicit: { provider: A } });
  assert.equal(pinned.stepUpFrom, undefined);
  assert.equal(resolveRoute({ role: "review", stakes: "tierA-security", caps }).stepUpFrom, undefined);

  // The live defect: a Claude writer at mechanical stakes counted no reviewer although grok-sub (metered) could review.
  const usageList = [row(C, 10), row(A, 100), row("codex", 100), row(OPENCODE_GO_POOL, 100), row(GROK_SUB_POOL, 10), row(AGY, 10)];
  for (const stakes of ORDINARY) {
    const got = eligibleReviewersForWriter(C, { stakes, caps: {}, usageList });
    assert.equal(got.reason, "", stakes);
    assert.deepEqual(got.eligible.map((e) => e.pool), [GROK_SUB_POOL], stakes);
  }
  // codex counts too once it is the free mid route.
  const codex = eligibleReviewersForWriter(C, { stakes: "mechanical", caps: capObj([A, OPENCODE_GO_POOL]), usageList: [] });
  assert.ok(codex.eligible.some((e) => e.pool === "codex"), JSON.stringify(codex.eligible));

  // UI mirror: the New Agent badge lands where resolveRoute does.
  const ui = landingPick(ROLE_TABLE.review, DEFAULT_TIER_LADDER, "mechanical", { capped: caps, roleKey: "review" });
  assert.deepEqual([ui.provider, ui.allCapped], [r.provider, false]);
  assert.match(ui.via, /review step-up/);
});
