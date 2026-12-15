import test from "node:test";
import assert from "node:assert/strict";
import { classifyRisk, effectiveStakes, reviewRisk, STAKES_VALUES } from "../server/risk-classifier.mjs";

for (const [capability, floor, paths] of [
  ["credentials", "tierA-security", ["auth.mjs", "credentials.ts", "server/tokens/index.js", "secrets", "host-key.ts", "pairing", "crypto", "relay", "remoteProxy.ts", "HTTPSRelay.ts", "oauth2Token.ts"]],
  ["provider-routing", "tierA-security", [
    "provider-registry.mjs", "route-override", "spawn-route", "review-writer-evidence", "stakes-ladder", "risk-classifier",
    "server\\hooks\\agent-duties.ts", "server/provider-failover.mjs", "server/role-route.mjs", "server/review-eligibility.mjs",
    "server/review-rule.mjs", "server/verdict.mjs",
  ]],
  ["external-release", "tierA-security", ["scripts/release.mjs", "sign-windows", "signing", "packaging", "publish-beta", "release-desk/gate.ts"]],
  ["persistence", "tierA-invariant", ["profiles.json", "teams-file.mjs", "storage", "sessionStore.ts", "file-lock", "data-migrations/1.sql"]],
  ["spending-controls", "tierA-invariant", [
    "quota-alert", "cap", "headroom", "spill", "rate-limit", "go-usage-guard", "server/credit-guard.mjs", "server/limits-read.mjs",
  ]],
]) {
  test(`${capability} paths raise the floor and record each match`, () => {
    const risk = reviewRisk([...paths, ...paths], { stakes: "mechanical" });
    assert.equal(risk.stakes, floor);
    assert.deepEqual(risk.matches, paths.map(path => ({ capability, path, floor })));
    assert.ok(risk.metric.startsWith(`risk-elevated=${capability} `));
  });
}

test("caller, authorization and classified floor can only raise stakes", () => {
  for (const caller of STAKES_VALUES) for (const auth of STAKES_VALUES) for (const floor of STAKES_VALUES) {
    const expected = STAKES_VALUES.find(s => [caller, auth, floor].includes(s));
    assert.equal(effectiveStakes(caller, auth, floor), expected);
  }
  assert.equal(reviewRisk(["quota.ts"], { "vs.min-stakes": "tierA-security" }).stakes, "tierA-security");
  assert.throws(() => reviewRisk([], { "vs.min-stakes": "typo" }), /min-stakes/);
  assert.equal(reviewRisk([], { stakes: "mechanical" }).stakes, "mechanical");
});

test("sorted unique capability audit and no partial word matches", () => {
  assert.deepEqual(classifyRisk(["author", "capacity", "clock", "usageful", "statement", "README.md"]), { floorStakes: null, matches: [], capabilities: [] });
  const r = reviewRisk(["cap", "quota", "locks", "auth", "publish", "review-writer"]);
  assert.equal(r.floorStakes, "tierA-security");
  assert.match(r.metric, /^risk-elevated=credentials,external-release,persistence,provider-routing,spending-controls /);
  assert.equal(reviewRisk([], { stakes: "tierA-invariant", stakesReason: "atomic swaps" }).metric,
    'risk-discretionary-escalation stakes=tierA-invariant stakesReason="atomic swaps"');
});
