import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eligibleReviewersForWriter as eligible, reviewerRefusal } from "../server/review-writer.mjs";
import { writerReviewAdmission } from "../server/review-eligibility.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { OPENCODE_GO_POOL, GROK_SUB_POOL } from "../server/provider-registry.mjs";
import { ROLE_TABLE } from "../server/role-route.mjs";
import { DEFAULT_TIER_LADDER, registerCustomProvider, clearCustomProviders } from "../server/provider-registry.mjs";
import { acpGateRefusal, hookRuleRefusal } from "../runner/rule-gates.mjs";
import { codexHookDecision } from "../runner/codex-hook.mjs";
import { agyHookDecision } from "../runner/agy-hook.mjs";

const roles = { review: { ...ROLE_TABLE.review, providers: ["codex"] } };
const { mid } = DEFAULT_TIER_LADDER.codex;
const tierAReviewer = "gpt-6.2-sol";
const options = { roles, caps: [] };

test("Review follows automatic modes, hard caps and the stakes ladder", () => {
  const reviewers = opts => eligible("gemini", { ...options, ...opts }).eligible.map(r => r.model);
  assert.deepEqual(reviewers({ modes: { codex: "active" } }), [mid.model]);
  for (const stakes of ["tierA-invariant", "tierA-security"]) {
    assert.deepEqual(reviewers({ stakes }), [tierAReviewer]);
    assert.deepEqual(reviewers({ stakes, modelModes: { [tierAReviewer]: "off" } }), []);
  }
  for (const mode of ["manual-only", "off"]) {
    assert.deepEqual(reviewers({ modes: { codex: mode } }), []);
    assert.deepEqual(reviewers({ modelModes: { [mid.model]: mode } }), []);
  }
  assert.deepEqual(reviewers({ disabledProviders: ["codex"] }), []);
  assert.deepEqual(reviewers({ caps: new Set(["codex"]) }), []);
  assert.deepEqual(reviewers({ usageList: [{ id: "codex", status: "exhausted" }] }), []);
  assert.deepEqual(eligible("codex", options), { eligible: [], reason: "no-independent-reviewer" });
});

test("unknown and custom lineage fail closed, hosted routes cannot count as independent", t => {
  assert.ok(registerCustomProvider({ id: "w1-custom", family: "w1-custom", label: "Custom", command: "example", models: [{ id: "custom-model" }] }));
  t.after(clearCustomProviders);
  for (const writer of ["w1-custom", "unregistered", "", null, "constructor"]) {
    assert.deepEqual(eligible(writer, options), { eligible: [], reason: "writer-family-unknown" });
  }
  assert.deepEqual(eligible("claude", { caps: [], roles: { review: { providers: ["claude", "agy-claude"] } } }).eligible, []);
  const shared = eligible("kimi", { caps: [], roles: { review: { providers: ["opencode-go"] } } });
  assert.deepEqual(shared.eligible.map(r => r.family), ["minimax"]);
});

test("worker shell and edit gates protect profiles, credentials and writer evidence", t => {
  const home = mkdtempSync(join(tmpdir(), "w1-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, VS_ROLE: "worker", VIBESQUAD_HOME: join(home, "vs"), CODEX_HOME: join(home, "login") };
  const profiles = join(home, "vs", "profiles.json");
  const auth = join(home, "login", "auth.json");
  const evidence = join(home, "vs", "runner", "agents", "rn-test.jsonl");
  for (const target of [profiles, auth, evidence, join(home, ".claude", ".credentials.json")]) {
    assert.match(acpGateRefusal('echo nope > "' + target + '"', { env }), /workers cannot write/);
    assert.match(hookRuleRefusal({ tool_name: "Edit", tool_input: { file_path: target } }, { env }), /workers cannot write/);
    assert.equal(agyHookDecision({ toolCall: { name: "write_to_file", args: { TargetFile: target } } }, { env })?.decision, "deny");
    assert.equal(codexHookDecision({ tool_name: "apply_patch", tool_input: "*** Update File: " + target }, { env })?.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(acpGateRefusal('cat "' + target + '"', { env }), null);
  }
  assert.match(acpGateRefusal('git diff --output="' + profiles + '"', { env }), /workers cannot write/);
  assert.match(acpGateRefusal('rm /custom/logs/rn-a.jsonl', { env: { ...env, VS_RUNNER_AGENT_DIR: "/custom/logs" } }), /workers cannot write/);
  const file = join(home, "profiles.json");
  writeFileSync(file, "{}");
  assert.equal(acpGateRefusal("echo ok > profiles.json", { env, cwd: home }), null);
  if (process.platform !== "win32") {
    symlinkSync(file, join(home, "alias"));
    assert.match(acpGateRefusal("tee alias", { env: { ...env, VIBESQUAD_PROFILES_PATH: file }, cwd: home }), /workers cannot write/);
  }
});

test("Review line floors and ceilings survive an owner-edited ladder", () => {
  const opts = { caps: [], roles: { review: { providers: ["claude"] } },
    ladder: { claude: { top: { model: "claude-haiku-9" }, mid: { model: "claude-opus-9" } } } };
  for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
    assert.equal(eligible("gemini", { ...opts, stakes }).reason, "no-independent-reviewer");
  }
});

test("explicit profiles path and active cap file govern default eligibility", t => {
  const dir = mkdtempSync(join(tmpdir(), "w1-caps-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profilesPath = join(dir, "profiles.json");
  const cappedProvidersPath = join(dir, "capped-providers.json");
  const opts = { roles, profilesPath, cappedProvidersPath, usageList: [] };
  const available = () => eligible("gemini", opts).eligible.length;
  writeFileSync(profilesPath, JSON.stringify({ providers: { disabled: ["codex"] } }));
  assert.equal(available(), 0);
  writeFileSync(profilesPath, JSON.stringify({ providers: { modes: { codex: "active" } } }));
  assert.equal(available(), 1);
  writeFileSync(cappedProvidersPath, JSON.stringify({ capped: { codex: { reason: "quota" } } }));
  assert.equal(available(), 0);
});

test("W1 counts independent Review headroom until each pool resets", () => {
  const review = { ...ROLE_TABLE.review, providers: ["claude", "antigravity-cli"] };
  const usageList = [{ id: "claude", usedPct: 96 }, { id: "antigravity-cli", usedPct: 97 }, { id: "agy-claude", usedPct: 100 }];
  const claudeReset = Date.parse("2026-12-17T07:00:00.000Z");
  const agyReset = Date.parse("2026-12-19T22:32:05.000Z");
  const pools = now => new Set(eligible("codex", { roles: { review }, caps: [], usageList, now }).eligible.map(r => r.pool));
  assert.deepEqual(pools(claudeReset - 1), new Set(["claude", "antigravity-cli"]));
  assert.deepEqual(pools(claudeReset), new Set(["antigravity-cli"]));
  assert.deepEqual(pools(agyReset), new Set());
});

test("idea-3256: Tier A refusal still refuses and notes Overlord-pinned review route only for 95-99% quota", () => {
  const now = Date.parse("2026-12-26T06:00:00.000Z");
  const baseReview = { ...ROLE_TABLE.review, providers: ["codex", "antigravity-cli"] };
  const row = (id, usedPct, extra = {}) => ({ id, status: "ok", checkedAt: now, windows: [{ window: "weekly", usedPct, remainingPct: 100 - usedPct }], ...extra });

  // Admission still refuses when codex is at 97% weekly and antigravity-cli is at 100%,
  // and names only codex as reachable by an Overlord-pinned review up to 99%.
  const usage97 = [row("claude", 20), row("codex", 97), row("antigravity-cli", 100)];
  const admission = writerReviewAdmission("claude", { roles: { review: baseReview }, stakes: "tierA-security", caps: {}, usageList: usage97, now });
  assert.equal(admission.reason, "no-independent-reviewer");
  assert.deepEqual(admission.eligible, []);
  assert.deepEqual(admission.pinnedReviewers?.map(r => [r.pool, r.family, r.usedPct, r.hard, r.pinHard]), [["codex", "codex", 97, 95, 99]]);
  const msg97 = reviewerRefusal("claude", admission.reason, { pinnedReviewers: admission.pinnedReviewers }).message;
  assert.match(msg97, /^NO_ELIGIBLE_REVIEWER: cannot start writer claude \(no-independent-reviewer\)\./);
  assert.match(msg97, /codex \(97%\)/);
  assert.doesNotMatch(msg97, /antigravity-cli/);
  assert.match(msg97, /Overlord-pinned review is still allowed up to 99%/);

  // Pool name and family name both appear when they differ (antigravity-cli/gemini).
  const usageAgy96 = [row("claude", 20), row("codex", 99), row("antigravity-cli", 96)];
  const admAgy = writerReviewAdmission("claude", { roles: { review: baseReview }, stakes: "tierA-security", caps: {}, usageList: usageAgy96, now });
  assert.equal(admAgy.reason, "no-independent-reviewer");
  const msgAgy = reviewerRefusal("claude", admAgy.reason, { pinnedReviewers: admAgy.pinnedReviewers }).message;
  assert.match(msgAgy, /antigravity-cli\/gemini \(96%\)/);
  assert.doesNotMatch(msgAgy, /codex/);
  assert.match(msgAgy, /Overlord-pinned review is still allowed up to 99%/);

  // Same-family writer does not claim itself as a pinned reviewer.
  const admSame = writerReviewAdmission("codex", { roles: { review: baseReview }, stakes: "tierA-security", caps: {}, usageList: [row("codex", 97), row("antigravity-cli", 100)], now });
  assert.deepEqual(admSame, { eligible: [], reason: "no-independent-reviewer" });

  // No pinned-route claim when no independent family is in the 95-99% band.
  const noPinCases = [
    ["99% weekly", { usageList: [row("codex", 99), row("antigravity-cli", 100)] }],
    ["exhausted at 97%", { usageList: [row("codex", 97, { status: "exhausted" }), row("antigravity-cli", 100)] }],
    ["manually capped at 97%", { caps: { codex: { capped: true } }, usageList: [row("codex", 97), row("antigravity-cli", 100)] }],
    ["weekly 96% + 5h 99%", { usageList: [{ id: "codex", status: "ok", checkedAt: now, windows: [{ window: "weekly", usedPct: 96 }, { window: "5h", usedPct: 99 }] }, row("antigravity-cli", 100)] }],
    ["shared pool opencode-go at 97%", { roles: { review: { ...ROLE_TABLE.review, providers: [OPENCODE_GO_POOL] } }, usageList: [row(OPENCODE_GO_POOL, 97)] }],
    ["grok-sub usage unknown", { roles: { review: { ...ROLE_TABLE.review, providers: [GROK_SUB_POOL] } }, usageList: [] }],
    ["codex manual-only at 97%", { modes: { codex: "manual-only" }, usageList: [row("codex", 97), row("antigravity-cli", 100)] }],
    ["Tier A model capped at 97%", { modelModes: { [tierAReviewer]: "off" }, usageList: [row("codex", 97), row("antigravity-cli", 100)] }],
  ];
  for (const [label, extra] of noPinCases) {
    const res = writerReviewAdmission("claude", { roles: { review: baseReview }, stakes: "tierA-security", caps: {}, now, ...extra });
    assert.deepEqual(res, { eligible: [], reason: "no-independent-reviewer" }, label);
    const msg = reviewerRefusal("claude", res.reason, { pinnedReviewers: res.pinnedReviewers }).message;
    assert.doesNotMatch(msg, /Overlord-pinned/i, label);
    assert.doesNotMatch(msg, /99%/, label);
  }

  // roleSpawnProfile propagates the pinned-review note on refusal.
  const prof = roleSpawnProfile("Implement", {
    prefer: "claude",
    stakes: "tierA-security",
    now,
    caps: ["codex", "antigravity-cli", "agy-claude", OPENCODE_GO_POOL, GROK_SUB_POOL],
    usageList: [row("claude", 20), row("codex", 97), row("antigravity-cli", 100), row("agy-claude", 100), row(OPENCODE_GO_POOL, 100), row(GROK_SUB_POOL, 100)],
  });
  assert.equal(prof.profile, null);
  assert.equal(prof.refusal?.code, "NO_ELIGIBLE_REVIEWER");
  assert.match(prof.refusal.message, /codex \(97%\)/);
  assert.match(prof.refusal.message, /Overlord-pinned review is still allowed up to 99%/);

  const prof99 = roleSpawnProfile("Implement", {
    prefer: "claude",
    stakes: "tierA-security",
    now,
    caps: ["codex", "antigravity-cli", "agy-claude", OPENCODE_GO_POOL, GROK_SUB_POOL],
    usageList: [row("claude", 20), row("codex", 99), row("antigravity-cli", 100), row("agy-claude", 100), row(OPENCODE_GO_POOL, 100), row(GROK_SUB_POOL, 100)],
  });
  assert.equal(prof99.profile, null);
  assert.equal(prof99.refusal?.code, "NO_ELIGIBLE_REVIEWER");
  assert.doesNotMatch(prof99.refusal.message, /Overlord-pinned/i);
});
