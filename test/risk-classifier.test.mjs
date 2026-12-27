import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

test("idea-3614: src/, docs/, and test/ do not elevate on non-credential filenames", () => {
  const nonElevating = [
    "src/UsagePanel.tsx",
    "src/stores/appStore.ts",
    "src/components/LockBadge.tsx",
    "src/QuotaBar.tsx",
    "src/ReleaseNotes.tsx",
    "src/review-risk.ts",
    "src/profiles.json",
    "./src/UsagePanel.tsx",
    "src\\components\\LockBadge.tsx",
    "docs/releases/v0.3.md",
    "docs/usage-and-quota.md",
    "docs/state-store.md",
    "docs/review-risk.md",
    "docs/profiles.json",
    "test/usage.test.mjs",
    "test/risk-classifier.test.mjs",
    "test/release.test.mjs",
    "test/state-store.test.mjs",
    "test/fixtures/profiles.json",
    "test/desk-answer-store-browser.test.mjs", // idea-3566: a test file with a "store" word stays normal (fixed by 3aa0fb305)
  ];
  assert.deepEqual(classifyRisk(nonElevating), { floorStakes: null, capabilities: [], matches: [] });
  assert.equal(reviewRisk(nonElevating, { stakes: "normal" }).stakes, "normal");
});

test("idea-3566: a test-only change to a store-named test is normal, the real store code stays persistence", () => {
  assert.equal(reviewRisk(["test/desk-answer-store-browser.test.mjs"], { stakes: "normal" }).stakes, "normal");
  assert.deepEqual(classifyRisk(["server/desk-answer-store.mjs"]).capabilities, ["persistence"]);
});

test("idea-3614: credentials stay tierA-security on every path and backend/traversal paths stay full-rule", () => {
  const credPaths = [
    "src/pairing.ts",
    "src/tokenHelper.ts",
    "src/stores/authStore.ts",
    "src/UsageTokenPanel.tsx",
    "src/SecretInputPopover.tsx",
    "src/remoteRelayTransport.ts",
    "src/crypto.ts",
    "server/auth.mjs",
    "docs/auth-notes.md",
    "test/runner-auth.test.mjs",
  ];
  const cred = classifyRisk(credPaths);
  assert.equal(cred.floorStakes, "tierA-security");
  assert.deepEqual(cred.capabilities, ["credentials"]);
  assert.deepEqual(cred.matches, credPaths.map(path => ({ capability: "credentials", path, floor: "tierA-security" })));

  // Non-narrowed zones, bare paths, wrong case, and traversal attempts keep all rules.
  const preserved = [
    ["server/usage.mjs", "spending-controls", "tierA-invariant"],
    ["runner/state.mjs", "persistence", "tierA-invariant"],
    ["cli/publish.mjs", "external-release", "tierA-security"],
    ["scripts/release.mjs", "external-release", "tierA-security"],
    ["src-tauri/storage.rs", "persistence", "tierA-invariant"],
    [".githooks/lock", "persistence", "tierA-invariant"],
    ["src/../server/verdict.mjs", "provider-routing", "tierA-security"],
    ["src\\..\\server\\usage.mjs", "spending-controls", "tierA-invariant"],
    ["docs/..//scripts/release.mjs", "external-release", "tierA-security"],
    ["test/foo/../../profiles.json", "persistence", "tierA-invariant"],
    ["/src/UsagePanel.tsx", "spending-controls", "tierA-invariant"],
    ["SRC/UsagePanel.tsx", "spending-controls", "tierA-invariant"],
    ["server/src/state.mjs", "persistence", "tierA-invariant"],
  ];
  for (const [path, capability, floor] of preserved) {
    const r = classifyRisk([path]);
    assert.equal(r.floorStakes, floor, path);
    assert.deepEqual(r.capabilities, [capability], path);
  }
});

test("risk-classifier stays browser-safe (no node: imports; imported by client via provider-registry)", () => {
  const src = readFileSync(new URL("../server/risk-classifier.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\bfrom\s+["']node:/);
  assert.doesNotMatch(src, /\bimport\s+["']node:/);
});

// idea-3656 M1: every file reachable from src/main.tsx ends up in the browser bundle.
test("idea-3656: nothing reachable from src/main.tsx imports a Node builtin", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const builtins = new Set(builtinModules.flatMap(m => [m, m.replace(/^node:/, "")]));
  const exts = ["", ".ts", ".tsx", ".js", ".mjs", ".jsx"];
  const resolveLocal = (fromFile, spec) => {
    const base = resolve(dirname(fromFile), spec);
    const candidates = [
      ...exts.map(e => base + e),
      ...exts.slice(1).map(e => join(base, "index" + e)),
    ];
    return candidates.find(c => existsSync(c) && statSync(c).isFile());
  };
  // Matches: import x from "s"; import "s"; export ... from "s"; import("s"). `import type` / `export type` are skipped.
  const importRe = /(?:^|[\s;])(?:import|export)\s+(type\s+)?(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;
  const seen = new Set();
  const queue = [join(root, "src/main.tsx")];
  const offenders = [];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.(?:[cm]?[jt]sx?)$/.test(file)) continue;
    const src = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const m of src.matchAll(importRe)) {
      if (m[1]) continue;
      const spec = m[2] ?? m[3];
      if (spec.startsWith("node:") || builtins.has(spec)) {
        offenders.push(`${relative(root, file)} -> ${spec}`);
      } else if (spec.startsWith(".") || spec.startsWith("/")) {
        const target = resolveLocal(file, spec);
        if (target) queue.push(target);
      }
    }
  }
  assert.ok(seen.size > 20, `walk looked too small (${seen.size} files)`);
  assert.deepEqual(offenders, []);
});

// idea-3656 L1: normalizePosix is private; load its source so it can be diffed against path.posix.normalize.
test("idea-3656: normalizePosix matches path.posix.normalize", () => {
  const src = readFileSync(new URL("../server/risk-classifier.mjs", import.meta.url), "utf8");
  const body = src.match(/function normalizePosix\(p\) \{[\s\S]*?\n\}\n/)?.[0];
  assert.ok(body, "normalizePosix source not found");
  const normalizePosix = new Function(`${body}; return normalizePosix;`)();
  const cases = [
    "", "/", "//", "///", ".", "./", "..", "../", "/..", "/../..", "a", "a/", "/a", "/a/", "a//b", "//a//b//",
    "a/./b", "./a", "a/.", "a/b/..", "a/b/../..", "a/b/../../..", "a/../..", "../a", "../../a/b", "a/../../b",
    "/a/../..", "/a/b/../c/", "a/b/./c/../d", "src/../server/x.mjs", "docs/..//scripts/release.mjs", "...", "a/.../b", "a/..b/c",
  ];
  for (const c of cases) assert.equal(normalizePosix(c), posix.normalize(c), JSON.stringify(c));
  for (const c of ["src\\components\\X.tsx", "src\\..\\server\\usage.mjs", "\\a\\b\\", "a\\\\b", "..\\a", ".\\a\\.\\b"]) {
    const converted = c.replaceAll("\\", "/");
    assert.equal(normalizePosix(converted), posix.normalize(converted), JSON.stringify(c));
  }
});
