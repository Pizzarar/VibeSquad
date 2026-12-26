import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const CONFIG_PATH = path.join(ROOT, ".oxlintrc.json");
const OXLINT_PKG = path.join(ROOT, "node_modules", "oxlint", "package.json");
const OXLINT_BIN = path.join(ROOT, "node_modules", "oxlint", "bin", "oxlint");
const DEPS_SYNC_URL = pathToFileURL(path.join(ROOT, "server", "deps-sync.mjs")).href;
const COMMENT_RE = /\/\*([\s\S]*?)\*\/|(?<!:)\/\/([^\n]*)/g;
const DISABLE_DIRECTIVE_RE = /^((?:eslint|oxlint)-disable(?:-next-line|-line)?)(?=$|\s|--|:)([\s\S]*)$/;
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;
const RULES_OF_HOOKS_MATCHERS = new Set([
  "rules-of-hooks",
  "react-hooks/rules-of-hooks",
  "react/rules-of-hooks",
  "react-hooks(rules-of-hooks)",
  "react-hooks",
  "react-hooks/*",
  "react/*",
  "*",
  "all",
]);

function getExpectedOxlintVersion() {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const pinned = pkg.devDependencies?.oxlint ?? pkg.dependencies?.oxlint;
  assert.equal(typeof pinned, "string", "Expected package.json to pin oxlint in devDependencies");
  assert.ok(pinned.length > 0, "Expected non-empty oxlint version in package.json");
  return pinned;
}

function buildInstallHint(detail) {
  const syncCommand =
    `node --input-type=module -e 'import { ensureMainNodeModules } from ${JSON.stringify(DEPS_SYNC_URL)}; ` +
    `console.log(ensureMainNodeModules({ repoRoot: "<main-checkout>", sourceDir: ${JSON.stringify(ROOT)} }));'`;
  return (
    `${detail} ` +
    "Never run npm (npm ci, npm install, etc.) in the main checkout or through a symlinked worktree node_modules " +
    "(it empties or dirties the shared node_modules used by the live server and worktrees; " +
    "see docs/lanes/bug-chaser/npm-ci-shared-node-modules-1225.md). " +
    "Instead, sync using ensureMainNodeModules in server/deps-sync.mjs " +
    "(repoRoot is the main checkout, sourceDir is the worktree that has this lockfile):\n" +
    syncCommand
  );
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "worktrees",
  ".worktrees",
  "fixtures",
  "__fixtures__",
  "dist",
  "dist-remote",
  "dist-desktop",
  ".vite",
  "scratch",
]);

const SKIP_REL_DIRS = new Set(["src-tauri/target", "src-tauri/runtime"]);

function checkOxlintInstall(pkgPath = OXLINT_PKG, binPath = OXLINT_BIN, expectedVersion = getExpectedOxlintVersion()) {
  if (!existsSync(pkgPath) || !existsSync(binPath)) {
    return buildInstallHint(`Missing dev dependency oxlint@${expectedVersion} in node_modules.`);
  }
  let installedVersion = null;
  try {
    installedVersion = JSON.parse(readFileSync(pkgPath, "utf8"))?.version ?? null;
  } catch (err) {
    return buildInstallHint(`Failed to read installed oxlint package.json (${err.message}); expected oxlint@${expectedVersion}.`);
  }
  if (installedVersion !== expectedVersion) {
    return buildInstallHint(
      `Installed oxlint version mismatch: found ${installedVersion ?? "<unknown>"}, expected ${expectedVersion} (from package.json).`,
    );
  }
  return null;
}

function requireOxlintBin() {
  const err = checkOxlintInstall();
  if (err) {
    assert.fail(err);
  }
  return OXLINT_BIN;
}

function listSourceFiles(targets, baseDir = ROOT) {
  const files = [];
  function walk(dir, relPrefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || SKIP_REL_DIRS.has(rel) || entry.name.startsWith(".tmp-")) {
          continue;
        }
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile() && SOURCE_FILE_RE.test(entry.name)) {
        files.push(path.join(dir, entry.name));
      }
    }
  }
  for (const target of targets) {
    const abs = path.isAbsolute(target) ? target : path.join(baseDir, target);
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isDirectory()) {
      walk(abs, path.relative(baseDir, abs).split(path.sep).join("/"));
    } else if (stat.isFile()) {
      files.push(abs);
    }
  }
  return files.sort();
}

function matchDisallowedDirective(rawCommentBody) {
  const normalized = rawCommentBody
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^\*\s?/, ""))
    .join(" ")
    .trim();
  const match = DISABLE_DIRECTIVE_RE.exec(normalized);
  if (!match) return null;
  const directive = match[1];
  const rest = (match[2] ?? "").replace(/^:\s*/, "").trim();
  const rulesPart = rest.split(/(?:^|\s)-{2,}/)[0].trim();
  if (!rulesPart) {
    return `${directive} (blanket disable with no rule)`;
  }
  const rules = rulesPart
    .split(/[,\s]+/)
    .map((r) => r.trim())
    .filter(Boolean);
  if (rules.length === 0) {
    return `${directive} (blanket disable with no rule)`;
  }
  for (const rule of rules) {
    if (RULES_OF_HOOKS_MATCHERS.has(rule)) {
      return `${directive} ${rule}`;
    }
  }
  return null;
}

function findRulesOfHooksDisableComments(targets, baseDir = ROOT) {
  const hits = [];
  for (const filePath of listSourceFiles(targets, baseDir)) {
    const text = readFileSync(filePath, "utf8");
    const rel = path.relative(baseDir, filePath).split(path.sep).join("/");
    let line = 1;
    let cursor = 0;
    COMMENT_RE.lastIndex = 0;
    let match;
    while ((match = COMMENT_RE.exec(text)) !== null) {
      for (let i = cursor; i < match.index; i++) {
        if (text.charCodeAt(i) === 10) line++;
      }
      cursor = match.index;
      const reason = matchDisallowedDirective(match[1] ?? match[2] ?? "");
      if (reason) {
        hits.push(`${rel}:${line} ${reason}`);
      }
    }
  }
  return hits;
}

function findExtraReactFiles(root) {
  const found = [];
  function walk(dir, relPrefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (rel === "src" || SKIP_DIRS.has(entry.name) || SKIP_REL_DIRS.has(rel) || entry.name.startsWith(".tmp-")) {
          continue;
        }
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile() && /\.(?:tsx|jsx)$/i.test(entry.name)) {
        found.push(rel);
      }
    }
  }
  walk(root, "");
  return found.sort();
}

function formatDiagnostics(diagnostics, baseDir) {
  return diagnostics.map((d) => {
    const rawFile = d.filename || "<unknown>";
    const file = path.isAbsolute(rawFile) ? path.relative(baseDir, rawFile).split(path.sep).join("/") : rawFile;
    const span = d.labels?.[0]?.span;
    const loc = span?.line ? `:${span.line}${span.column ? `:${span.column}` : ""}` : "";
    const rule = d.code || "unknown-rule";
    return `${file}${loc} ${rule}: ${d.message}`;
  });
}

function runOxlint(targets, { baseDir = ROOT, noIgnore = false } = {}) {
  const bin = requireOxlintBin();
  const args = [bin, "-c", CONFIG_PATH, "-f", "json", ...(noIgnore ? ["--no-ignore"] : []), ...targets];
  const res = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    assert.fail(buildInstallHint(`Failed to run oxlint: ${res.error.message}.`));
  }
  let parsed = null;
  if (res.stdout?.trim()) {
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      parsed = null;
    }
  }
  const diagnostics = Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : [];
  const formatted = formatDiagnostics(diagnostics, baseDir);
  return { status: res.status, diagnostics, formatted, parsed, stdout: res.stdout || "", stderr: res.stderr || "" };
}

function makeFixtureDir() {
  const parent = process.env.VS_TEST_TMPDIR || tmpdir();
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(path.join(parent, "rules-of-hooks-"));
}

test("package.json defines lint script using .oxlintrc.json on src", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.scripts?.lint, "oxlint -c .oxlintrc.json src");
  assert.equal(existsSync(CONFIG_PATH), true, "Expected .oxlintrc.json at repo root");
});

test("react-hooks/rules-of-hooks passes on src/ and any other .tsx/.jsx files", () => {
  const targets = ["src", ...findExtraReactFiles(ROOT)];
  const disables = findRulesOfHooksDisableComments(targets);
  if (disables.length > 0) {
    assert.fail(`Disallowed disable comment covering react-hooks/rules-of-hooks:\n${disables.join("\n")}`);
  }
  const result = runOxlint(targets);
  if (result.status !== 0 || result.diagnostics.length > 0) {
    const details = result.formatted.length
      ? result.formatted.join("\n")
      : `exit=${result.status}\nstderr=${result.stderr}\nstdout=${result.stdout}`;
    assert.fail(`react-hooks/rules-of-hooks failed:\n${details}`);
  }
  assert.ok(result.parsed?.number_of_files > 0, "Expected oxlint to check React source files");
});

test("missing or mismatched oxlint reports ensureMainNodeModules guidance and warns against npm", () => {
  const dir = makeFixtureDir();
  try {
    const expected = getExpectedOxlintVersion();
    const pkgPath = path.join(dir, "package.json");
    const binPath = path.join(dir, "oxlint");

    const missing = checkOxlintInstall(pkgPath, binPath, expected);
    assert.ok(missing, "Expected error when oxlint is missing");
    assert.match(missing, /Never run npm/);
    assert.match(missing, /ensureMainNodeModules/);
    assert.match(missing, /server\/deps-sync\.mjs/);
    assert.match(missing, /repoRoot:/);
    assert.match(missing, /sourceDir:/);
    assert.match(missing, /npm-ci-shared-node-modules-1225\.md/);

    writeFileSync(binPath, "");
    writeFileSync(pkgPath, JSON.stringify({ name: "oxlint", version: "0.0.1" }));
    const mismatch = checkOxlintInstall(pkgPath, binPath, expected);
    assert.ok(mismatch, "Expected error when oxlint version mismatches package.json");
    assert.match(mismatch, /0\.0\.1/);
    assert.match(mismatch, new RegExp(expected.replaceAll(".", "\\.")));
    assert.match(mismatch, /Never run npm/);
    assert.match(mismatch, /ensureMainNodeModules/);
    assert.match(mismatch, /server\/deps-sync\.mjs/);
    assert.match(mismatch, /repoRoot:/);
    assert.match(mismatch, /sourceDir:/);

    writeFileSync(pkgPath, JSON.stringify({ name: "oxlint", version: expected }));
    assert.equal(checkOxlintInstall(pkgPath, binPath, expected), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disable-comment guard flags rules-of-hooks and blanket disables with file and line", () => {
  const dir = makeFixtureDir();
  try {
    const badFile = path.join(dir, "bad-disables.tsx");
    const badLines = [
      'import { useState } from "react";', // line 1
      "// eslint-disable", // line 2
      "// eslint-disable-line", // line 3
      "// eslint-disable-next-line", // line 4
      "// eslint-disable-next-line -- reason only", // line 5
      "// eslint-disable-next-line react-hooks/rules-of-hooks", // line 6
      "// eslint-disable-line rules-of-hooks", // line 7
      "// eslint-disable-next-line react/rules-of-hooks", // line 8
      "// eslint-disable-next-line react-hooks/exhaustive-deps, react-hooks/rules-of-hooks", // line 9
      "/* eslint-disable */", // line 10
      "/* eslint-disable react-hooks/rules-of-hooks */", // line 11
      "/* eslint-disable", // line 12
      " * react-hooks/rules-of-hooks", // line 13
      " */", // line 14
      "// oxlint-disable", // line 15
      "// oxlint-disable-line", // line 16
      "// oxlint-disable-next-line", // line 17
      "// oxlint-disable-next-line react-hooks/rules-of-hooks", // line 18
      "// oxlint-disable-line rules-of-hooks", // line 19
      "/* oxlint-disable */", // line 20
      "/* oxlint-disable react-hooks/rules-of-hooks */", // line 21
      "/* eslint-disable-next-line react-hooks/rules-of-hooks */", // line 22
      "/* oxlint-disable-line */", // line 23
      "export const el = <div>{/* eslint-disable-next-line */}</div>;", // line 24
      "// oxlint-disable-next-line react-hooks/*", // line 25
      "// eslint-disable-next-line react-hooks", // line 26
      "// eslint-disable-next-line *", // line 27
      "// oxlint-disable-next-line all", // line 28
      "const [x] = useState(0); // eslint-disable-line react-hooks/rules-of-hooks", // line 29
    ];
    writeFileSync(badFile, badLines.join("\n") + "\n");
    const hits = findRulesOfHooksDisableComments([badFile], dir);
    const expectedLineNumbers = [
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29,
    ];
    assert.deepEqual(
      hits.map((h) => h.split(" ")[0]),
      expectedLineNumbers.map((n) => `bad-disables.tsx:${n}`),
      `Unexpected hits:\n${hits.join("\n")}`,
    );

    const allowedFile = path.join(dir, "allowed-disables.tsx");
    writeFileSync(
      allowedFile,
      [
        'import { useEffect } from "react";',
        "// eslint-disable-next-line no-control-regex",
        "// eslint-disable-next-line @typescript-eslint/no-explicit-any",
        "// eslint-disable-next-line react-hooks/exhaustive-deps -- mentions rules-of-hooks",
        "/* eslint-disable no-control-regex */",
        "// oxlint-disable-next-line no-unused-vars",
        "// Note: never add eslint-disable-next-line here",
        'const url = "https://eslint-disable.example.com";',
        "export function Ok() {",
        "  useEffect(() => {",
        "    // eslint-disable-next-line react-hooks/exhaustive-deps",
        "  }, []); // eslint-disable-line react-hooks/exhaustive-deps",
        "  return null;",
        "}",
        "",
      ].join("\n"),
    );
    const allowedHits = findRulesOfHooksDisableComments([allowedFile], dir);
    assert.deepEqual(allowedHits, [], `Expected allowed comments to pass, got:\n${allowedHits.join("\n")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("react-hooks/rules-of-hooks fails with file, line and rule for a hook inside an if", () => {
  const dir = makeFixtureDir();
  try {
    const badFile = path.join(dir, "bad.tsx");
    writeFileSync(
      badFile,
      [
        'import { useState } from "react";',
        "",
        "export function Bad({ show }: { show: boolean }) {",
        "  if (show) {",
        "    const [x] = useState(0);",
        "    return <div>{x}</div>;",
        "  }",
        "  return null;",
        "}",
        "",
      ].join("\n"),
    );
    const result = runOxlint([badFile], { baseDir: dir, noIgnore: true });
    assert.notEqual(result.status, 0, "Expected non-zero exit for conditional hook fixture");
    assert.equal(result.formatted.length, 1, `Expected 1 diagnostic, got:\n${result.formatted.join("\n") || result.stderr}`);
    const message = result.formatted[0];
    assert.match(message, /^bad\.tsx:5:\d+ react-hooks\(rules-of-hooks\):/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("react-hooks/rules-of-hooks passes a clean fixture and ignores unrelated rules", () => {
  const dir = makeFixtureDir();
  try {
    const cleanFile = path.join(dir, "clean.tsx");
    writeFileSync(
      cleanFile,
      [
        'import { useEffect, useState } from "react";',
        "",
        "export function Clean({ show }: { show: boolean }) {",
        "  const [count, setCount] = useState(0);",
        "  const unusedForOtherRules = 123;",
        "  useEffect(() => {",
        "    if (show) setCount((c) => c + 1);",
        "    // eslint-disable-next-line react-hooks/exhaustive-deps",
        "  }, []);",
        "  if (!show) return null;",
        "  return <div>{count}</div>;",
        "}",
        "",
      ].join("\n"),
    );
    const result = runOxlint([cleanFile], { baseDir: dir, noIgnore: true });
    assert.equal(
      result.status,
      0,
      `Expected clean fixture to pass, got:\n${result.formatted.join("\n") || result.stderr || result.stdout}`,
    );
    assert.equal(result.diagnostics.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
