import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const CONFIG_PATH = path.join(ROOT, ".oxlintrc.json");
const OXLINT_PKG = path.join(ROOT, "node_modules", "oxlint", "package.json");
const OXLINT_BIN = path.join(ROOT, "node_modules", "oxlint", "bin", "oxlint");
const INSTALL_HINT =
  "Missing dev dependency oxlint@1.99.0 in node_modules. " +
  "Install it in the shared/main checkout (never through a symlinked worktree node_modules) " +
  "with `npm ci` or `npm install --save-dev --save-exact oxlint@1.99.0`.";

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

function requireOxlintBin() {
  if (!existsSync(OXLINT_PKG) || !existsSync(OXLINT_BIN)) {
    assert.fail(INSTALL_HINT);
  }
  return OXLINT_BIN;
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
    assert.fail(`Failed to run oxlint: ${res.error.message}\n${INSTALL_HINT}`);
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
  const result = runOxlint(targets);
  if (result.status !== 0 || result.diagnostics.length > 0) {
    const details = result.formatted.length
      ? result.formatted.join("\n")
      : `exit=${result.status}\nstderr=${result.stderr}\nstdout=${result.stdout}`;
    assert.fail(`react-hooks/rules-of-hooks failed:\n${details}`);
  }
  assert.ok(result.parsed?.number_of_files > 0, "Expected oxlint to check React source files");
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
