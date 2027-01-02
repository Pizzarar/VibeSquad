import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_STAKES_LADDER, loadStakesLadder, normalizeStakes, resolveStakesRoute } from "../server/stakes-ladder.mjs";
import { resolveModelRequest } from "../server/provider-registry.mjs";

const claudeProfile = { model: "claude-sonnet-5-5", thinkingOptionId: "medium" };

test("tierA-security on claude -> opus-5-5 / medium for a writer (medium-all r2 H2), high for a Review", () => {
  const r = resolveStakesRoute("claude", claudeProfile, "tierA-security", false, { ladder: DEFAULT_STAKES_LADDER });
  assert.deepEqual([r.model, r.effort, r.reason, r.apply], ["claude-opus-5-5", "medium", "ladder", true]);
  const rev = resolveStakesRoute("claude", claudeProfile, "tierA-security", false, { ladder: DEFAULT_STAKES_LADDER, review: true });
  assert.equal(rev.effort, "high");
  // A user stakes-ladder.json rung at high is capped the same way (role names cap any top /high rung).
  const user = { claude: { "tierA-security": { model: "claude-opus-5-5", effort: "high" } } };
  assert.equal(resolveStakesRoute("claude", claudeProfile, "tierA-security", false, { ladder: user }).effort, "medium");
  assert.equal(resolveStakesRoute("claude", claudeProfile, "tierA-security", false, { ladder: user, review: true }).effort, "high");
  // An explicit caller effort is kept.
  assert.equal(resolveStakesRoute("claude", claudeProfile, "tierA-security", { effort: true }, { ladder: user }).effort, undefined);
});

test("tierA-invariant claude -> opus high; mechanical -> haiku low (A2 idea-986, was sonnet low)", () => {
  assert.equal(resolveStakesRoute("claude", claudeProfile, "tierA-invariant", false).model, "claude-opus-5-5");
  const m = resolveStakesRoute("claude", claudeProfile, "mechanical", false);
  assert.deepEqual([m.model, m.effort], ["claude-haiku-5-5", "low"]);
});

test("gemini rungs and opencode keeps the profile model", () => {
  const g = resolveStakesRoute("antigravity-cli", { model: "x" }, "tierA-security", false);
  assert.deepEqual([g.model, g.effort], ["gemini-4-neon", "medium"]);
  assert.equal(resolveStakesRoute("antigravity-cli", { model: "x", thinkingOptionId: "medium" }, "mechanical", false).model, "gemini-helium-medium");
  const o = resolveStakesRoute("opencode", { model: "deepseek/deepseek-v4-pro", thinkingOptionId: "default" }, "tierA-invariant", false);
  assert.deepEqual([o.model, o.effort], ["deepseek/deepseek-v4-pro", "default"]);
});

test("legacy stakes ladder has no direct DeepSeek models", () => {
  assert.equal(DEFAULT_STAKES_LADDER.opencode, undefined);
  assert.deepEqual(DEFAULT_STAKES_LADDER.claude.mechanical, { model: "claude-haiku-5-5", effort: "low" }); // A2: was sonnet/low
  assert.deepEqual(DEFAULT_STAKES_LADDER["antigravity-cli"].mechanical, {
    model: "gemini-helium-medium",
    effort: "medium",
    alternatives: [{ model: "gemini-4-hydrogen-low", effort: "low" }],
  });
});

test("missing / unknown stakes = normal = profile unchanged", () => {
  for (const s of [undefined, "", "bogus", "normal"]) {
    const r = resolveStakesRoute("claude", claudeProfile, s, false);
    assert.equal(r.apply, false);
    assert.equal(r.stakes, "normal");
    assert.equal(r.model, "claude-sonnet-5-5");
    assert.equal(r.reason, "default");
  }
  assert.equal(normalizeStakes("bogus"), "normal");
});

test("explicit wins and is reported", () => {
  const r = resolveStakesRoute("claude", claudeProfile, "tierA-security", true);
  assert.deepEqual([r.apply, r.reason, r.model], [false, "explicit", "claude-sonnet-5-5"]);
});

test("unknown provider has no rung -> default", () => {
  assert.equal(resolveStakesRoute("unknown-provider", { model: "m" }, "tierA-security", false).apply, false);
});

test("Codex legacy stakes ladder selects Astra at both Tier A stakes (medium for a writer, medium-all r2 H2)", () => {
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const { model, effort } = resolveStakesRoute("codex", { model: "gpt-6.2-sol" }, stakes, false, { ladder: DEFAULT_STAKES_LADDER });
    assert.deepEqual([model, effort], ["gpt-6.3-astra", "medium"]);
  }
});

test("idea-3109 r3 H1: Codex legacy Tier A Lead selects Sol (never Astra) at both Tier A stakes", () => {
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const byProfileRole = resolveStakesRoute("codex", { role: "lead", model: "gpt-6.2-sol" }, stakes, false, { ladder: DEFAULT_STAKES_LADDER });
    assert.deepEqual([byProfileRole.model, byProfileRole.effort], ["gpt-6.2-sol", "medium"], `profile.role ${stakes}`);
    const byOptRole = resolveStakesRoute("codex", { model: "gpt-6.2-sol" }, stakes, false, { ladder: DEFAULT_STAKES_LADDER, role: "lead" });
    assert.deepEqual([byOptRole.model, byOptRole.effort], ["gpt-6.2-sol", "medium"], `opts.role ${stakes}`);
  }
});

test("Codex legacy Tier A Review selects Sol at both stakes", () => {
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const { model, effort } = resolveStakesRoute("codex", { model: "gpt-6.2-sol" }, stakes, false, {
      ladder: DEFAULT_STAKES_LADDER, review: true,
    });
    assert.deepEqual([model, effort], ["gpt-6.2-sol", "high"]);
  }
});

test("legacy Tier A Review rejects Astra in another provider's custom ladder", () => {
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const override = { model: "gpt-6.3-astra", effort: "max" };
    const ladder = { claude: { [stakes]: override } };
    const review = resolveStakesRoute("claude", claudeProfile, stakes, false, { ladder, review: true });
    assert.deepEqual([review.model, review.effort], ["claude-opus-5-5", "high"]);

    const implement = resolveStakesRoute("claude", claudeProfile, stakes, false, { ladder });
    assert.deepEqual([implement.model, implement.effort], [override.model, override.effort]);
  }
});

test("legacy Tier A Review keeps a profile when its provider has no legacy rung", () => {
  const route = resolveStakesRoute("agy-claude", claudeProfile, "tierA-invariant", false, {
    ladder: DEFAULT_STAKES_LADDER, review: true,
  });
  assert.deepEqual([route.apply, route.model, route.effort], [false, claudeProfile.model, claudeProfile.thinkingOptionId]);
});

test("override file merges rungs; bad file falls back to defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-stakes-"));
  try {
    const f = join(dir, "stakes-ladder.json");
    writeFileSync(f, JSON.stringify({ claude: { "tierA-security": { model: "claude-x", effort: "max" }, normal: { model: "no" } } }));
    const l = loadStakesLadder(f);
    assert.deepEqual(l.claude["tierA-security"], { model: "claude-x", effort: "max" });
    assert.deepEqual(l.claude["tierA-invariant"], DEFAULT_STAKES_LADDER.claude["tierA-invariant"]);
    assert.equal(l.claude.normal, undefined);
    writeFileSync(f, "{nope");
    assert.deepEqual(loadStakesLadder(f), DEFAULT_STAKES_LADDER);
    assert.deepEqual(loadStakesLadder(join(dir, "missing.json")), DEFAULT_STAKES_LADDER);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1/M2 regression (rn-42805ebb2c1a): legacy Tier A lead preserves saved low/medium effort and scopes high default to gemini-4-neon", () => {
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    // M1: explicit saved profile effort on legacy Lead - Gemini is preserved at Tier A.
    for (const savedEffort of ["low", "medium"]) {
      const r = resolveStakesRoute(
        "antigravity-cli",
        { role: "lead", provider: "antigravity-cli", model: "gemini-4-neon", thinkingOptionId: savedEffort },
        stakes,
        false,
        { ladder: DEFAULT_STAKES_LADDER, role: "lead" },
      );
      assert.equal(r.effort, undefined, `${stakes} saved=${savedEffort} must not overwrite thinkingOptionId`);
    }
    // M2: explicit gemini-4-carbon lead pin with no effort gets medium; gemini-4-neon gets high.
    const carbon = resolveStakesRoute(
      "antigravity-cli",
      { role: "lead", provider: "antigravity-cli", model: "gemini-4-carbon" },
      stakes,
      { model: true },
      { ladder: DEFAULT_STAKES_LADDER, role: "lead" },
    );
    assert.equal(carbon.effort, "medium", `${stakes} gemini-4-carbon lead defaults to medium`);
    const neon = resolveStakesRoute(
      "antigravity-cli",
      { role: "lead", provider: "antigravity-cli", model: "gemini-4-neon" },
      stakes,
      false,
      { ladder: DEFAULT_STAKES_LADDER, role: "lead" },
    );
    assert.equal(neon.effort, "high", `${stakes} gemini-4-neon lead without saved effort defaults to high`);
  }
});

test("M2 regression (rn-51980ef62570): non-Neon model pin on Neon Lead - Gemini profile does not inherit high effort", () => {
  const neonLeadProfile = { role: "lead", provider: "antigravity-cli", model: "gemini-4-neon", thinkingOptionId: "high" };
  const unsetEffortProfile = { role: "lead", provider: "antigravity-cli", model: "gemini-4-neon" };
  for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
    const carbon = resolveStakesRoute(
      "antigravity-cli",
      neonLeadProfile,
      stakes,
      { model: true },
      { ladder: DEFAULT_STAKES_LADDER, role: "lead", pinnedModel: "gemini-4-carbon" },
    );
    assert.equal(carbon.apply, true, stakes);
    assert.equal(carbon.effort, "medium", `${stakes} carbon pin on Neon profile should resolve medium`);

    const carbonUnset = resolveStakesRoute(
      "antigravity-cli",
      unsetEffortProfile,
      stakes,
      { model: true },
      { ladder: DEFAULT_STAKES_LADDER, role: "lead", pinnedModel: "gemini-4-carbon" },
    );
    assert.equal(carbonUnset.apply, true, `${stakes} carbon pin with unset profile effort should apply`);
    assert.equal(carbonUnset.effort, "medium", `${stakes} carbon pin with unset profile effort should resolve medium`);

    const carbonHigh = resolveStakesRoute(
      "antigravity-cli",
      neonLeadProfile,
      stakes,
      { model: true },
      { ladder: DEFAULT_STAKES_LADDER, role: "lead", pinnedModel: "gemini-4-carbon-high" },
    );
    assert.equal(carbonHigh.effort, "high", `${stakes} suffixed carbon-high pin preserves high`);

    const neon = resolveStakesRoute(
      "antigravity-cli",
      neonLeadProfile,
      stakes,
      { model: true },
      { ladder: DEFAULT_STAKES_LADDER, role: "lead", pinnedModel: "gemini-4-neon" },
    );
    assert.equal(neon.apply, false, `${stakes} neon pin keeps Neon profile high`);
  }
});

test("M1 regression (rn-a56692f89615): legacy Lead - Gemini with unset effort resolves bare Neon to high at normal and mechanical stakes", () => {
  const unsetLead = { role: "lead", provider: "antigravity-cli", model: "gemini-4-neon" };
  const advertised = [{ modelId: "gemini-4-neon-medium" }, { modelId: "gemini-4-neon-high" }];
  for (const stakes of ["normal", "mechanical", "tierA-security", "tierA-invariant"]) {
    const pinned = resolveStakesRoute(
      "antigravity-cli",
      unsetLead,
      stakes,
      { model: true },
      { ladder: DEFAULT_STAKES_LADDER, role: "lead", pinnedModel: "gemini-4-neon" },
    );
    assert.equal(pinned.apply, true, `${stakes} bare neon pin applies high effort`);
    assert.equal(pinned.effort, "high", `${stakes} bare neon pin resolves high`);
    assert.equal(resolveModelRequest("gemini-4-neon", advertised, pinned.effort, "antigravity-cli"), "gemini-4-neon-high");

    const unpinned = resolveStakesRoute(
      "antigravity-cli",
      unsetLead,
      stakes,
      false,
      { ladder: DEFAULT_STAKES_LADDER, role: "lead" },
    );
    assert.equal(unpinned.apply, true, `${stakes} unpinned neon lead applies high effort`);
    assert.equal(unpinned.effort, "high", `${stakes} unpinned neon lead resolves high`);
    assert.equal(resolveModelRequest("gemini-4-neon", advertised, unpinned.effort, "antigravity-cli"), "gemini-4-neon-high");
  }

  // Saved low/medium profile efforts stay untouched at normal stakes.
  for (const savedEffort of ["low", "medium"]) {
    const saved = resolveStakesRoute(
      "antigravity-cli",
      { role: "lead", provider: "antigravity-cli", model: "gemini-4-neon", thinkingOptionId: savedEffort },
      "normal",
      { model: true },
      { ladder: DEFAULT_STAKES_LADDER, role: "lead", pinnedModel: "gemini-4-neon" },
    );
    assert.equal(saved.apply, false, `saved ${savedEffort} effort must not be overridden`);
    assert.equal(saved.effort, savedEffort);
  }

  // Explicit suffixed gemini-4-neon-medium pin keeps its suffix instead of applying high.
  const suffixed = resolveStakesRoute(
    "antigravity-cli",
    unsetLead,
    "normal",
    { model: true },
    { ladder: DEFAULT_STAKES_LADDER, role: "lead", pinnedModel: "gemini-4-neon-medium" },
  );
  assert.equal(suffixed.apply, false);

  // Explicit bare gemini-4-carbon pin still resolves medium.
  const carbon = resolveStakesRoute(
    "antigravity-cli",
    unsetLead,
    "normal",
    { model: true },
    { ladder: DEFAULT_STAKES_LADDER, role: "lead", pinnedModel: "gemini-4-carbon" },
  );
  assert.equal(carbon.apply, true);
  assert.equal(carbon.effort, "medium");
});

test("M1 regression (rn-4bbf132ef73d): non-Gemini legacy Lead uses custom stakes-ladder effort while saved Gemini Lead effort stays", () => {
  const customLadder = {
    ...DEFAULT_STAKES_LADDER,
    claude: {
      ...DEFAULT_STAKES_LADDER.claude,
      "tierA-security": { model: "claude-opus-5-5", effort: "low" },
      "tierA-invariant": { model: "claude-opus-5-5", effort: "low" },
    },
    "antigravity-cli": {
      ...DEFAULT_STAKES_LADDER["antigravity-cli"],
      "tierA-security": { model: "gemini-4-neon", effort: "high" },
      "tierA-invariant": { model: "gemini-4-neon", effort: "high" },
    },
  };
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const claudeLead = resolveStakesRoute(
      "claude",
      { role: "lead", provider: "claude", model: "claude-opus-5-6", thinkingOptionId: "medium" },
      stakes,
      false,
      { ladder: customLadder, role: "lead" },
    );
    assert.equal(claudeLead.apply, true, `${stakes} Lead - Claude applies custom rung`);
    assert.equal(claudeLead.effort, "low", `${stakes} Lead - Claude respects custom Tier A effort low`);

    const geminiSavedLead = resolveStakesRoute(
      "antigravity-cli",
      { role: "lead", provider: "antigravity-cli", model: "gemini-4-neon", thinkingOptionId: "medium" },
      stakes,
      false,
      { ladder: customLadder, role: "lead" },
    );
    assert.equal(geminiSavedLead.effort, undefined, `${stakes} saved Lead - Gemini medium still stays medium`);
  }
});
