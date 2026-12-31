import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "vite";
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

function walkAst(node, visit) {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string") visit(node);
  for (const key of Object.keys(node)) {
    if (key === "start" || key === "end" || key === "type") continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && typeof item.type === "string") {
          walkAst(item, visit);
        }
      }
    } else if (val && typeof val === "object" && typeof val.type === "string") {
      walkAst(val, visit);
    }
  }
}

function staticStringValue(node) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  return null;
}

function unwrapExpr(node) {
  let cur = node;
  while (cur && typeof cur === "object") {
    if (
      cur.type === "ParenthesizedExpression"
      || cur.type === "ChainExpression"
      || cur.type === "TSAsExpression"
      || cur.type === "TSSatisfiesExpression"
      || cur.type === "TSNonNullExpression"
      || cur.type === "TSTypeAssertion"
    ) {
      cur = cur.expression;
    } else {
      break;
    }
  }
  return cur;
}

function calleeName(callee) {
  const node = unwrapExpr(callee);
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression") {
    if (!node.computed && node.property?.type === "Identifier") return node.property.name;
    if (node.computed) return staticStringValue(node.property);
  }
  return null;
}

function propertyKeyName(prop) {
  if (!prop || prop.type !== "Property") return null;
  if (!prop.computed && prop.key?.type === "Identifier") return prop.key.name;
  return staticStringValue(prop.key);
}

// Syntax-aware JS/TS/JSX/TSX dependency and request extractor using Vite's OXC parser.
function extractJsDependencies(path, source) {
  const { program, errors } = parseSync(path, source);
  assert.deepEqual(errors, [], path + " failed to parse");
  const imports = [];
  let hasRequire = false;
  const fetches = [];
  let hasMethodProp = false;

  walkAst(program, (node) => {
    if (node.type === "ImportDeclaration" && node.source) {
      const typeOnly = node.importKind === "type"
        || (node.specifiers.length > 0 && node.specifiers.every(s => s.importKind === "type"));
      imports.push({ spec: node.source.value, typeOnly });
    } else if (node.type === "ExportNamedDeclaration" && node.source) {
      const typeOnly = node.exportKind === "type"
        || (node.specifiers.length > 0 && node.specifiers.every(s => s.exportKind === "type"));
      imports.push({ spec: node.source.value, typeOnly });
    } else if (node.type === "ExportAllDeclaration" && node.source) {
      imports.push({ spec: node.source.value, typeOnly: node.exportKind === "type" });
    } else if (node.type === "ImportExpression") {
      imports.push({ spec: staticStringValue(node.source) ?? "<dynamic import>", typeOnly: false });
    } else if (node.type === "TSImportEqualsDeclaration" && node.moduleReference?.type === "TSExternalModuleReference") {
      hasRequire = true;
      imports.push({
        spec: staticStringValue(node.moduleReference.expression) ?? "<dynamic require>",
        typeOnly: node.importKind === "type",
      });
    } else if (node.type === "CallExpression") {
      const name = calleeName(node.callee);
      if (name === "require") {
        hasRequire = true;
      } else if (name === "fetch") {
        fetches.push(source.slice(node.start, node.end));
      }
    } else if (node.type === "ObjectExpression") {
      for (const prop of node.properties) {
        if (propertyKeyName(prop) === "method") hasMethodProp = true;
      }
    }
  });

  return { imports, hasRequire, fetches, hasMethodProp };
}

function stripCssComments(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      out += " ";
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
      if (i < len) i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = source[i];
        out += c;
        i++;
        if (c === "\\" && i < len) {
          out += source[i];
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function assertUiSource(path, source, allowed, existingFetch) {
  if (path.endsWith(".css")) {
    const css = stripCssComments(source);
    assert.doesNotMatch(css, /@import\b/i, path + " gained an unexpected import");
    return;
  }
  const { imports, hasRequire, fetches, hasMethodProp } = extractJsDependencies(path, source);
  assert.deepEqual(
    imports.map(i => i.spec).filter(spec => !allowed.includes(spec)),
    [],
    path + " gained unexpected imports",
  );
  assert.equal(hasRequire, false, path + " gained an unexpected import");
  let matchedExisting = false;
  const unexpectedFetches = fetches.filter((call) => {
    if (existingFetch && !matchedExisting && call === existingFetch) {
      matchedExisting = true;
      return false;
    }
    return true;
  });
  assert.deepEqual(unexpectedFetches, [], path + " gained a direct request or method");
  assert.equal(hasMethodProp, false, path + " gained a direct request or method");
}

const excludedUiImports = {
  "src/stations/release.tsx": [
    "react", "../BoringDirectionMenu", "../BoringDecisionDesk", "../decideLink", "../demoFlag",
    "../prefillOverlordChat", "../shellV2BugsHits", "../TeamFeed", "../teams", "../userName",
    "../useSkin", "./project", "../skyZonesLogic", "../vsGit", "./releaseFinished", "./ReleaseView",
    "./releaseLogic", "./releaseRecords", "../builderNames", "../demo", "./types",
  ],
  "src/stations/release.css": [],
  "src/stations/ReleaseView.tsx": [
    "./release.css", "../demo", "../shellV2BugsHits", "../ShellV2StationFrame", "../ownerOnly.ts", "react", "./releaseLogic",
  ],
  "src/stations/releaseLogic.ts": ["../demo"],
  "src/stations/releaseRecords.ts": ["../vsFiles", "./releaseLogic"],
  "src/stations/releaseFinished.ts": [
    "react", "../featureTimelineLogic", "../shellV2Logic", "../ownerOnly.ts", "../teams.ts", "./releaseLogic",
  ],
  "src/usageHelpers.ts": [
    "../server/provider-registry.mjs", "../runner/adapters/pricing.mjs", "../server/wf-label.mjs",
    "../server/coordinator-profiles.mjs", "./types", "./etTime.ts",
  ],
};

const excludedUiFetches = {
  "src/stations/release.tsx": "fetch(url, { signal: ctrl.signal })",
  "src/stations/releaseFinished.ts": 'fetch(`${SCHEDULER_STATUS_PATH}?${new URLSearchParams({ project: projectId })}`, { cache: "no-store" })',
};

test("idea-3621: release station files and usage helpers stay within their import and fetch baselines", () => {
  // The classifier narrows all of src/. Pin the release station and usage helpers
  // here so new dependencies or direct requests in these files require test review.
  assert.ok("src/stations/releaseFinished.ts" in excludedUiImports, "releaseFinished.ts must be pinned");
  assert.ok("src/stations/releaseRecords.ts" in excludedUiImports, "releaseRecords.ts must be pinned");

  for (const [path, allowed] of Object.entries(excludedUiImports)) {
    assert.equal(classifyRisk([path]).floorStakes, null, path);
    const source = readFileSync(new URL("../" + path, import.meta.url), "utf8");
    assertUiSource(path, source, allowed, excludedUiFetches[path]);
  }
});

test("idea-4201 M2/M3: assertUiSource catches re-exports, comment-hiding tricks, and non-GET fetches", () => {
  // Re-exports must be caught just like imports and require().
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", 'export { run } from "../server/release.mjs";', []),
    /unexpected imports/,
  );
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", 'export * from "../server/release.mjs";', []),
    /unexpected imports/,
  );
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", 'export * as rel from "../server/release.mjs";', []),
    /unexpected imports/,
  );

  // `/*` inside a `//` line comment must NOT erase code before a later `*/`.
  const lineCommentTrick = [
    "// note: /*",
    'import bad from "../server/release.mjs";',
    "/* closing */",
  ].join("\n");
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", lineCommentTrick, []),
    /unexpected imports/,
  );

  // `/*` inside double, single, or template strings must NOT erase code before a later `*/`.
  for (const [open, close] of [['"/*"', '"*/"'], ["'/*'", "'*/'"], ["`/*`", "`*/`"]]) {
    const stringTrick = [
      `const a = ${open};`,
      'export { publish } from "../server/release.mjs";',
      `const b = ${close};`,
    ].join("\n");
    assert.throws(
      () => assertUiSource("src/stations/releaseFinished.ts", stringTrick, []),
      /unexpected imports/,
    );
  }

  // Non-GET fetch or extra fetch in releaseFinished.ts / releaseRecords.ts must fail.
  assert.throws(
    () => assertUiSource(
      "src/stations/releaseFinished.ts",
      'fetch("/api/release", { method: "POST" });',
      [],
      excludedUiFetches["src/stations/releaseFinished.ts"],
    ),
    /direct request or method/,
  );
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", 'fetch("/api/release");', []),
    /direct request or method/,
  );

  // Re-exports with quoted export names (ES2022 string module export names) must be caught.
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", 'export { "foo" as bar } from "./secret";', []),
    /unexpected imports/,
  );
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", 'export { foo as "bar" } from "./secret";', []),
    /unexpected imports/,
  );
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", 'export { "a" as "b" } from "./secret";', []),
    /unexpected imports/,
  );

  // Dynamic imports (literal and non-literal) and require() must be caught.
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", 'const mod = import("./secret");', []),
    /unexpected imports/,
  );
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", "const mod = import(target);", []),
    /unexpected imports/,
  );
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", 'const mod = require("./secret");', []),
    /unexpected import/,
  );

  // Code after a `//` comment terminated by CR (\r), U+2028, or U+2029 must NOT be dropped.
  for (const sep of ["\r", "\u2028", "\u2029"]) {
    assert.throws(
      () => assertUiSource("src/stations/releaseRecords.ts", `// comment${sep}import bad from "./secret";`, []),
      /unexpected imports/,
    );
    assert.throws(
      () => assertUiSource("src/stations/releaseRecords.ts", `// comment${sep}fetch("/api/release");`, []),
      /direct request or method/,
    );
  }

  // `/*` inside a `//` line comment or string literal above a `/** ... */` JSDoc block
  // must NOT erase code in between.
  const jsdocLineCommentTrick = [
    "// note: /*",
    'import bad from "../server/release.mjs";',
    "/** JSDoc block */",
    "export const ok = 1;",
  ].join("\n");
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", jsdocLineCommentTrick, []),
    /unexpected imports/,
  );
  for (const lit of ['"/*"', "'/*'", "`/*`"]) {
    const jsdocStringTrick = [
      `const marker = ${lit};`,
      'export { "foo" as bar } from "./secret";',
      "/** JSDoc block */",
      "export const ok = 1;",
    ].join("\n");
    assert.throws(
      () => assertUiSource("src/stations/releaseFinished.ts", jsdocStringTrick, []),
      /unexpected imports/,
    );
  }

  // Member-expression fetch, quoted/computed method properties, and CSS @import must fail.
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", 'window.fetch("/api/release");', []),
    /direct request or method/,
  );
  assert.throws(
    () => assertUiSource("src/stations/releaseRecords.ts", 'const opts = { ["method"]: "POST" };', []),
    /direct request or method/,
  );
  assert.throws(
    () => assertUiSource("src/stations/release.css", '@import "./evil.css";', []),
    /unexpected import/,
  );

  // Real comments mentioning import/fetch do not trigger false positives.
  assert.doesNotThrow(() => assertUiSource(
    "src/stations/releaseRecords.ts",
    '// import nope from "x"\n/* export * from "y"; fetch("/z") */\nexport const ok = 1;\n',
    [],
  ));
  assert.doesNotThrow(() => assertUiSource(
    "src/stations/release.css",
    '/* @import "./ignored.css"; */\n.station-release { color: red; }\n',
    [],
  ));
});

test("idea-3622 & idea-4201 M1: malformed release paths keep the external-release floor", () => {
  const paths = [
    "src/stations/../stations/release.tsx",
    "src/stations//release.tsx",
    "src/stations/./release.tsx",
    "src/stations/release.tsx\n",
    "src/stations/release.css\r",
    "src/stations/release.tsx\0",
    "src/stations/release\t.tsx",
    "src/stations/release\x1b.tsx",
    "src/sta\ttions/release.tsx",
    "src/stations/release\x7f.tsx",
    "src/stations/release.tsx.mjs",
    "src/stations/release.css.js",
    "src/stations/release.TSX",
    "src/stations/release.ts-X",
    "src/stations/release.CSS",
    "src/stations/release.TSX/",
    "src/stations/release.tsx.mjs/",
    "src/stations/release.tsx/",
    "src/stations/release.tsx\\",
  ];
  for (const path of paths) {
    assert.deepEqual(classifyRisk([path]), {
      floorStakes: "tierA-security",
      capabilities: ["external-release"],
      matches: [{ path, capability: "external-release", floor: "tierA-security" }],
    }, JSON.stringify(path));
  }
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
  const seen = new Set();
  const queue = [join(root, "src/main.tsx")];
  const offenders = [];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.(?:[cm]?[jt]sx?)$/.test(file)) continue;
    const { imports } = extractJsDependencies(relative(root, file), readFileSync(file, "utf8"));
    for (const { spec, typeOnly } of imports) {
      if (typeOnly) continue;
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
