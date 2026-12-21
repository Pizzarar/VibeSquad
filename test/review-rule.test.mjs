// U4 (@mod PLAN_AGNOSTIC_FIX_1212): server/review-rule.mjs is the ONE family-cross review rule. The gate
// (spawn-route.mjs roleSpawnProfile) routes by it and the profile text is rendered from it, for every writer family.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { OPENCODE_GO_POOL, MODEL_FAMILIES, PROVIDERS, REVIEW_FAMILY_IDS, ROLE_PROVIDER_CHAINS, familyLines, routesOfFamily } from "../server/provider-registry.mjs";
import { reviewFamiliesOfRoute, familyOfRoute, hasOwnRung, planningDocsReviewText, renderReviewRule, reviewRuleFor, reviewerDutyText, runnableReviewLines, selfReviewCapable, unrunnableReviewLines, writerTokensOf } from "../server/review-rule.mjs";
import { formatReviewWaits, invalidWriterTokens, invalidWriterTokensOf, parseWriterFamilies, reviewFamilyOf } from "../server/review-writer.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { DEFAULT_PACK_PROFILES, LEAD_NOTE_BODY, findProfile } from "../server/profiles.mjs";

const CHAIN = ROLE_PROVIDER_CHAINS.review;
const capsOf = (fams) => [...new Set(fams.flatMap(routesOfFamily))];
const goFamily = familyOfRoute(OPENCODE_GO_POOL);
const CHAIN_FAMS = [...new Set(CHAIN.flatMap(pool => reviewFamiliesOfRoute(pool)))];
/** A writer record that used one review line, leaving another free (gemini: the retired flash line, as review-route-b3). */
const oneLine = (fam) => {
  const l = fam === "gemini" ? "flash" : familyLines(fam).reviewLines[0];
  return { models: [l], records: [[l]], modelsKnown: true };
};
const landedFamily = (r) => reviewFamilyOf(r.route.provider, r.profile.model);

test("reviewer order per writer family = the Review chain minus the writer's family, no per-family case", () => {
  assert.deepEqual(CHAIN_FAMS, ["gemini", "claude", goFamily, "minimax", "codex", "grok"]);
  const want = {
    claude: ["gemini", goFamily, "minimax", "codex", "grok"],
    gemini: ["claude", goFamily, "minimax", "codex", "grok"],
    deepseek: ["gemini", "claude", goFamily, "minimax", "codex", "grok"],
    codex: ["gemini", "claude", goFamily, "minimax", "grok"],
    [goFamily]: ["gemini", "claude", "minimax", "codex", "grok"],
    minimax: ["gemini", "claude", goFamily, "codex", "grok"],
    grok: ["gemini", "claude", goFamily, "minimax", "codex"],
  };
  for (const [writer, reviewers] of Object.entries(want)) {
    const rule = reviewRuleFor([writer]);
    assert.equal(rule.ok, true, writer);
    assert.deepEqual(rule.reviewers, reviewers, writer);
    // The gate lands on the first one with nothing capped, and on the next when the first is capped.
    const r0 = roleSpawnProfile("Review", { writerFamilies: [writer] });
    assert.equal(r0.reviewWaits, undefined, writer);
    assert.equal(landedFamily(r0), reviewers[0], writer);
    const r1 = roleSpawnProfile("Review", { writerFamilies: [writer], caps: capsOf([reviewers[0]]) });
    if (!reviewers[1]) assert.equal(r1.reviewWaits?.kind, "capped");
    else assert.equal(landedFamily(r1), reviewers[1], `${writer} with ${reviewers[0]} capped`);
  }
  // Several writer families: every one is excluded.
  assert.deepEqual(reviewRuleFor(["claude", "gemini"]).reviewers, [goFamily, "minimax", "codex", "grok"]);
  assert.deepEqual(reviewRuleFor("claude+deepseek").reviewers, ["gemini", goFamily, "minimax", "codex", "grok"]);
});

test("each family self-reviews only once every other chain family is capped (roleSpawnProfile + crossLines)", () => {
  for (const fam of CHAIN_FAMS) {
    const others = CHAIN_FAMS.filter((f) => f !== fam);
    // One other family up: it reviews, never the writer's own family.
    const up = roleSpawnProfile("Review", { writerFamilies: [fam], crossLines: { [fam]: oneLine(fam) }, caps: capsOf(others.slice(1)) });
    assert.equal(up.reviewWaits, undefined, fam);
    assert.equal(landedFamily(up), others[0], fam);
    assert.equal(up.route.crossLine, undefined, fam);
    // All others capped: the writer's family, on a line the writer did not use.
    const r = roleSpawnProfile("Review", { writerFamilies: [fam], crossLines: { [fam]: oneLine(fam) }, caps: capsOf(others) });
    if (!selfReviewCapable(fam)) {
      assert.equal(r.reviewWaits?.kind, "capped", fam);
      continue;
    }
    assert.equal(r.reviewWaits, undefined, fam);
    assert.equal(r.route.crossLine?.family, fam, fam);
    assert.equal(landedFamily(r), fam, fam);
    assert.notEqual(r.route.crossLine.reviewer, oneLine(fam).models[0], fam);
    assert.equal(selfReviewCapable(fam) && hasOwnRung(fam), true, fam);
  }
  // codex: Sol is on the chain, so exhausting its quota also blocks unpinned review; pinning a GPT model reaches its own provider.
  const caps = capsOf(CHAIN_FAMS);
  const data = { codex: { models: ["pro"], records: [["pro"]], modelsKnown: true } };
  assert.equal(hasOwnRung("codex"), true);
  assert.equal(selfReviewCapable("codex"), true);
  const waits = roleSpawnProfile("Review", { writerFamilies: ["codex"], crossLines: data, caps });
  assert.equal(waits.reviewWaits?.kind, "capped");
  const pinned = roleSpawnProfile("Review", { writerFamilies: ["codex"], crossLines: data, caps: capsOf(CHAIN_FAMS.filter(f => f !== "codex")), override: { provider: "codex", model: "gpt-5.4-mini" } });
  assert.equal(pinned.reviewWaits, undefined);
  assert.equal(pinned.route.provider, "codex");
  assert.equal(pinned.route.crossLine?.family, "codex");
  assert.equal(pinned.route.crossLine?.mode, "cross");
  // The same pin while another family is up is refused (pinned), never a same-family review.
  const early = roleSpawnProfile("Review", { writerFamilies: ["codex"], crossLines: data, caps: capsOf(["gemini"]), override: { provider: "codex", model: "gpt-5.4-mini" } });
  assert.equal(early.reviewWaits?.kind, "pinned");
});

test("no writer ([]) gets the whole chain and never a same-family grant", () => {
  const rule = reviewRuleFor([]);
  assert.deepEqual(rule.order, [...CHAIN]);
  assert.deepEqual(rule.self, []);
  assert.equal(rule.ok, true);
  // r2 (rn-919b2d98d937 H1): only [] or an omitted writer is "no writer"; an explicit null is an unknown token (below).
  assert.deepEqual(reviewRuleFor(undefined).order, [...CHAIN]);
  assert.equal(reviewRuleFor(null).reason, "writer-family-unknown");
  assert.deepEqual(roleSpawnProfile("Review", {}).route.provider, CHAIN[0]);
  const r = roleSpawnProfile("Review", { writerFamilies: [] });
  assert.equal(r.route.provider, CHAIN[0]);
  assert.equal(r.reviewWaits, undefined);
  // Even with line data for every family and everything capped, no writer = no cross-line grant.
  const all = roleSpawnProfile("Review", { writerFamilies: [], crossLines: Object.fromEntries(CHAIN_FAMS.map((f) => [f, oneLine(f)])), caps: capsOf(CHAIN_FAMS) });
  assert.equal(all?.route?.crossLine, undefined);
});

test("a writer value naming no known family fails closed (kind unknown), pinned or not", () => {
  for (const bad of [["mistral"], [""], [null], ["claude", "mistral"], "mistral", "claude+mistral", null, "", "   ", "claude+", "\t"]) {
    const why = JSON.stringify(bad);
    const rule = reviewRuleFor(bad);
    assert.equal(rule.ok, false, why);
    assert.equal(rule.reason, "writer-family-unknown", why);
    assert.deepEqual(rule.order, [], why);
    assert.deepEqual(rule.self, [], why);
    for (const override of [undefined, { provider: "claude" }, { provider: "antigravity-cli" }, { provider: "codex", model: "gpt-5.4" }]) {
      const r = roleSpawnProfile("Review", { writerFamilies: bad, override, crossLines: { claude: oneLine("claude") }, caps: capsOf(CHAIN_FAMS) });
      assert.equal(r?.reviewWaits?.kind, "unknown", `${why} pin=${JSON.stringify(override)}`);
      assert.equal(r.route, null, why);
    }
  }
  assert.match(formatReviewWaits({ writer: ["mistral"] }), /writer family unknown \(mistral\)/);
  assert.match(formatReviewWaits({ writer: ["claude", ""] }), /writer family unknown \(\?\)/);
});

test('"antigravity-cli" (and other route/provider spellings) count as their family and are excluded', () => {
  const r = roleSpawnProfile("Review", { writerFamilies: ["antigravity-cli"] });
  assert.equal(r.reviewWaits, undefined);
  assert.deepEqual(r.route.writerFamilies, ["gemini"]);
  assert.notEqual(landedFamily(r), "gemini");
  assert.notEqual(r.route.provider, "antigravity-cli");
  const s = roleSpawnProfile("Review", { writerFamilies: "antigravity-cli" });
  assert.deepEqual(s.route.writerFamilies, ["gemini"]);
  const c = roleSpawnProfile("Review", { writerFamilies: ["claude-opus-5-5"] });
  assert.deepEqual(c.route.writerFamilies, ["claude"]);
  assert.equal(landedFamily(c), "gemini");
});

test("baked notes describe the review rule and point to the live order", () => {
  const eligibility = "Sol, Neon, Opus and Grok Build 4.7 can review automatically at Tier A. Astra and Fable require an authorized model pin for Review.";
  // Keep routing logic and shared ordering prose family-agnostic. The
  // rendered eligibility note names the owner-approved model choices.
  const src = readFileSync(new URL("../server/review-rule.mjs", import.meta.url), "utf8")
    .replace(eligibility, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  const names = new Set([...Object.keys(MODEL_FAMILIES), ...Object.values(MODEL_FAMILIES).map((f) => f.label), ...Object.keys(PROVIDERS)]);
  for (const n of names) {
    if (!n) continue;
    assert.ok(!new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}\\b`, "i").test(src), `review-rule.mjs code names "${n}" by hand`);
  }
  const order = "Review goes to the first enabled family in the review chain that isn't the writer's lineage (live order: `vs profiles`).";
  const rule = renderReviewRule();
  assert.ok(rule.includes(order));
  assert.ok(rule.includes(eligibility));
  assert.match(rule, /Tier A requires full base\.\.tip review by a family that wrote no commit in that range/);
  for (const f of REVIEW_FAMILY_IDS) assert.ok(!rule.replace(eligibility, "").includes(MODEL_FAMILIES[f].label), f);
  assert.ok(LEAD_NOTE_BODY.includes(rule));
  const notes = (name) => DEFAULT_PACK_PROFILES.find((p) => p.name === name).notes;
  for (const name of ["Spec - Opus", "Implement - Sonnet", "Implement - Opus", "Work Order - DSP"]) {
    assert.ok(notes(name).includes(rule), name);
  }
  for (const f of CHAIN_FAMS) {
    const duty = reviewerDutyText(f);
    assert.ok(duty.startsWith(order), f);
    assert.ok(duty.includes("after all other eligible routes are capped or disabled"), f);
    for (const other of REVIEW_FAMILY_IDS.filter((family) => family !== f)) {
      assert.ok(!duty.includes(MODEL_FAMILIES[other].label), f + " names " + other);
    }
  }
  assert.ok(notes("Review - Sonnet").includes(reviewerDutyText("claude")));
  assert.ok(notes("Review - Gemini").includes(reviewerDutyText("gemini")));
  assert.ok(findProfile("Lead", DEFAULT_PACK_PROFILES).notes.includes(planningDocsReviewText("claude")));
  assert.ok(findProfile("Lead - Gemini", DEFAULT_PACK_PROFILES).notes.includes(planningDocsReviewText("gemini")));
  assert.match(rule, /no own ladder rung can review its own work only through an eligible model pin/);
  assert.match(rule, /pin into the writer's family is refused while another eligible family is up/);
});

// r2 (rn-919b2d98d937 H1): a scalar "", whitespace or null writer used to read as "no writer", so a pinned Gemini review of a
// Gemini scope with that label went through. It is an unknown token now: the review waits, pinned or not, nothing capped.
test("scalar empty / whitespace / null writer with a pin into any family waits (kind unknown); omitted and [] do not", () => {
  for (const bad of [null, "", "   ", "\n"]) {
    for (const override of [{ provider: "antigravity-cli" }, { provider: "antigravity-cli", model: "gemini-4-neon" }, { provider: "claude" }, { provider: "opencode" }]) {
      const why = `${JSON.stringify(bad)} pin=${JSON.stringify(override)}`;
      const r = roleSpawnProfile("Review", { writerFamilies: bad, override });
      assert.equal(r?.reviewWaits?.kind, "unknown", why);
      assert.equal(r.route, null, why);
      assert.equal(r.profile, null, why);
      assert.match(formatReviewWaits({ writer: r.reviewWaits.writer }), /writer family unknown \(\?\)/, why);
    }
  }
  // The absent forms still route (the pin is honoured: nobody is "the writer's family").
  for (const absent of [undefined, []]) {
    const r = roleSpawnProfile("Review", { writerFamilies: absent, override: { provider: "antigravity-cli" } });
    assert.equal(r.reviewWaits, undefined, JSON.stringify(absent));
    assert.equal(r.route.provider, "antigravity-cli");
  }
  assert.deepEqual(writerTokensOf(undefined), []);
  assert.deepEqual(writerTokensOf([]), []);
  assert.deepEqual(writerTokensOf(null), [null]);
  assert.deepEqual(writerTokensOf("  "), [""]);
  assert.deepEqual(writerTokensOf("claude, gemini"), ["claude", "gemini"]);
  assert.deepEqual(writerTokensOf("claude+"), ["claude", ""]);
});

// r2 (rn-919b2d98d937 H2): writer resolution keeps invalid explicit tokens; legacy spellings stay valid.
test("invalidWriterTokens keeps unknown and empty label tokens; legacy writer spellings keep parsing", () => {
  assert.deepEqual(invalidWriterTokens({ writer: "mistral" }), ["mistral"]);
  assert.deepEqual(invalidWriterTokens({ writer: "claude+mistral" }), ["mistral"]);
  assert.deepEqual(invalidWriterTokens({ writerFamily: "" }), [""]);
  assert.deepEqual(invalidWriterTokens({ "writer-family": "  " }), [""]);
  assert.deepEqual(invalidWriterTokens({ "vs.writer-family": "gemini+?" }), ["?"]);
  assert.deepEqual(invalidWriterTokens({ branch: "x", unit: "y" }), [], "no writer label = nothing invalid");
  assert.deepEqual(invalidWriterTokensOf(undefined), []);
  assert.deepEqual(invalidWriterTokensOf(""), [""]);
  for (const legacy of ["claude-cross", "opencode", "agy-claude", "anthropic", "claude-opus-5-5", "gemini-4-neon", "antigravity-cli", "codex", "gpt-5.4", "deepseek/deepseek-v4-pro", "fable", "opus"]) {
    assert.deepEqual(invalidWriterTokens({ writer: legacy }), [], legacy);
    assert.equal(parseWriterFamilies(legacy).length, 1, legacy);
  }
  assert.deepEqual(parseWriterFamilies("claude-cross"), ["claude"]);
  assert.deepEqual(parseWriterFamilies("opencode"), ["deepseek"]);
});

// r2 (rn-919b2d98d937 M1): the same-family fallback is conditional on an eligible line, and the text says so.
test("Helium supplies a separate cheap Gemini line for a Neon writer", () => {
  assert.deepEqual(runnableReviewLines("gemini"), ["neon", "flash"]);
  assert.deepEqual(unrunnableReviewLines("gemini"), []);
  const neon = { models: ["neon"], records: [["neon"]], modelsKnown: true };
  const r = roleSpawnProfile("Review", { writerFamilies: ["gemini"], crossLines: { gemini: neon }, caps: capsOf(["claude", goFamily, "minimax", "codex", "grok"]) });
  assert.equal(r.profile.model, "gemini-helium-medium");
  assert.equal(r.route.crossLine.mode, "cross");
  const rule = renderReviewRule();
  assert.match(rule, /only if one of its model lines is eligible/);
  assert.match(rule, /With no eligible line the review waits for a reset/);
  assert.match(rule, /A free review line without a ladder rung requires a model pin/);
  assert.match(rule, /logged mode=self, queues a cross-family spot-check after merge/);
  assert.match(rule, /Tier A never lands on the family's weakest line/);
  // A Flash-written scope (neon free, has a rung) does run on Gemini: the text's cross case.
  const flash = roleSpawnProfile("Review", { writerFamilies: ["gemini"], crossLines: { gemini: oneLine("gemini") }, caps: capsOf(["claude", goFamily, "minimax", "codex", "grok"]) });
  assert.equal(flash.reviewWaits, undefined);
  assert.equal(flash.route.crossLine.mode, "cross");
});

// ---- r4 rn-ffa6be89bd26 H1: separator-containing array entries reached reviewFamilyOf whole, and its prefix match read
// ["claude-sonnet-5-5+gemini"] as claude (a Gemini reviewer) and ["deepseek+gemini"] as deepseek. Split-and-validate: array
// entries split exactly like strings, and the resolver only reads a whole id.
test("r4: array entries split like strings (split-and-validate); every piece judged alone", () => {
  for (const [arr, str] of [
    [["claude-sonnet-5-5+gemini"], "claude-sonnet-5-5+gemini"],
    [["deepseek+gemini"], "deepseek+gemini"],
    [["claude+gemini"], "claude+gemini"],
    [["claude-sonnet-5-5, gemini"], "claude-sonnet-5-5, gemini"],
    [["deepseek gemini"], "deepseek gemini"],
    [["gemini", "claude+"], "gemini+claude+"],
  ]) {
    assert.deepEqual(writerTokensOf(arr), writerTokensOf(str), JSON.stringify(arr));
    assert.deepEqual(parseWriterFamilies(arr), parseWriterFamilies(str), JSON.stringify(arr));
    assert.deepEqual(invalidWriterTokensOf(arr), invalidWriterTokensOf(str), JSON.stringify(arr));
  }
  assert.deepEqual(writerTokensOf(["claude-sonnet-5-5+gemini"]), ["claude-sonnet-5-5", "gemini"]);
  assert.deepEqual(writerTokensOf([null, undefined, " "]), ["", "", ""]);
  assert.deepEqual(writerTokensOf([["gemini", "claude"]]), ["gemini", "claude"]);
});

test("r4: reviewFamilyOf reads only a whole id; a partial or compound match is unknown", () => {
  for (const bad of [
    "claude-sonnet-5-5+gemini",
    "deepseek+gemini",
    "claude+gemini",
    "claude-sonnet-5-5,gemini",
    "deepseek gemini",
    "deepseek;gemini",
    "claude-sonnet-5-5|gemini",
    "claude-sonnet-5-5-gemini",
    "deepseekgemini",
    "deepseek-v4gemini",
    "deepseek-google",
    "geminix/claude-opus-5-5",
    "qwenx",
    "gpt-5.4&gemini",
  ]) {
    assert.equal(reviewFamilyOf(bad), "", bad);
    assert.equal(reviewFamilyOf("", bad), "", `model ${bad}`);
    // On opencode, a model of no known lineage keeps the provider's B6 fallback (deepseek); every other one is refused.
    if (bad !== "geminix/claude-opus-5-5") assert.equal(reviewFamilyOf("opencode", bad), "", `opencode + ${bad}`);
  }
  assert.equal(reviewFamilyOf("opencode/geminix/claude-opus-5-5"), "", "inline opencode/geminix/claude-opus-5-5");
  for (const [ok, fam] of [
    ["claude-sonnet-5-5", "claude"],
    ["claude-opus-5-5[1m]", "claude"],
    ["sonnet-5-5-medium", "claude"],
    ["claude-cross", "claude"],
    ["agy-claude", "claude"],
    ["antigravity-cli/claude-opus-5-5", "claude"],
    ["opencode-go/claude-opus-5-5", "claude"],
    ["gemini-4-neon", "gemini"],
    ["google", "gemini"],
    ["deepseek/deepseek-v4-pro", "deepseek"],
    ["opencode-go/deepseek-v4.1-flash", "deepseek"],
    ["opencode", "deepseek"],
    ["gpt-5.3-codex", "codex"],
    ["openai", "codex"],
    ["ollama/qwen3-coder:30b", "qwen"],
    ["opencode/ollama/qwen3-coder:30b", "qwen"],
    ["openrouter/qwen/qwen3-coder-plus", "qwen"],
    ["opencode-qwen", "qwen"],
    ["meta-llama/llama-4-maverick", "llama"],
    ["ollama/llama3.3:70b", "llama"],
  ]) {
    assert.equal(reviewFamilyOf(ok), fam, ok);
  }
  // A pair's provider/model fit is unchanged (agy-claude serves claude whatever model it names).
  assert.equal(reviewFamilyOf("agy-claude", "gemini-4-neon"), "claude");
  assert.equal(reviewFamilyOf("claude", "claude-sonnet-5-5"), "claude");
});

test("r4: a compound writer excludes every family it names; a partial id waits (kind unknown), pinned or not", () => {
  for (const [w, fams] of [
    [["claude-sonnet-5-5+gemini"], ["claude", "gemini"]],
    [["deepseek+gemini"], ["deepseek", "gemini"]],
    [["claude+gemini"], ["claude", "gemini"]],
    ["claude-sonnet-5-5+gemini", ["claude", "gemini"]],
    ["deepseek+gemini", ["deepseek", "gemini"]],
  ]) {
    const why = JSON.stringify(w);
    const r = roleSpawnProfile("Review", { writerFamilies: w });
    if (r?.reviewWaits) continue; // no other family left in this chain: waits, never same-family
    assert.deepEqual([...r.route.writerFamilies].sort(), [...fams].sort(), why);
    assert.ok(!fams.includes(landedFamily(r)), `${why} landed ${landedFamily(r)}`);
  }
  for (const bad of [["claude-sonnet-5-5-gemini"], ["deepseekgemini"], ["gemini+mistral"], "claude-sonnet-5-5-gemini", "deepseek;gemini"]) {
    for (const override of [undefined, { provider: "antigravity-cli" }, { provider: "codex", model: "gpt-5.4" }]) {
      const r = roleSpawnProfile("Review", { writerFamilies: bad, override });
      assert.equal(r?.reviewWaits?.kind, "unknown", `${JSON.stringify(bad)} pin=${JSON.stringify(override)}`);
      assert.equal(r.route, null);
    }
  }
});
