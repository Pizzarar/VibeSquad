import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractRelativeImports,
  runnerImportClosure,
  runnerRestartNeeded,
} from "../server/runner-closure.mjs";
import {
  DIST_STAMP,
  liveNeedsSince,
  readLiveNeeds,
  runSync,
  runnerRestartNeeded as reexportedRunnerRestartNeeded,
} from "../server/sync-runtime.mjs";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
};
const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: GIT_ENV }).trim();

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "vs-runner-closure-")); tmpDirs.push(d); return d; };
const put = (dir, rel, text) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const commit = (dir, msg, files = {}) => {
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", msg);
  return git(dir, "rev-parse", "HEAD");
};
const merge = (dir, branch, msg, files) => {
  git(dir, "checkout", "-qb", branch);
  commit(dir, `${branch} work`, files);
  git(dir, "checkout", "-q", "master");
  git(dir, "merge", "-q", "--no-ff", branch, "-m", msg);
  return git(dir, "rev-parse", "HEAD");
};

function makeRunnerRepo() {
  const dir = tmp();
  git(dir, "init", "-q", "-b", "master");
  const base = commit(dir, "init", {
    ".gitignore": "dist/\n",
    "runner/server.mjs": 'import { run } from "./runner.mjs";\nimport { shared } from "../server/shared.mjs";\nexport const s = [run, shared];\n',
    "runner/runner.mjs": 'export { helper } from "../cli/helper.mjs";\nexport const run = 1;\n',
    "runner/measure.mjs": "export const bench = 1;\n", // not imported by runner/server.mjs
    "server/shared.mjs": 'import { leaf } from "./leaf.mjs";\nexport const shared = leaf;\n',
    "server/leaf.mjs": "export const leaf = 42;\n",
    "server/serve.mjs": 'import { onlyServer } from "./only-server.mjs";\nexport const serve = onlyServer;\n',
    "server/only-server.mjs": "export const onlyServer = true;\n",
    "cli/helper.mjs": "export const helper = 'h';\n",
    "docs/readme.md": "hello\n",
  });
  return { dir, base };
}

function makeInstall(lastSynced) {
  const lad = tmp();
  const runtime = join(lad, "VibeSquad", "runtime");
  mkdirSync(runtime, { recursive: true });
  if (lastSynced) writeFileSync(join(runtime, "build-stamp.json"), JSON.stringify({ commit: lastSynced, repo: "x", builtAt: "t" }));
  const home = tmp();
  return { runtime, home, env: { LOCALAPPDATA: lad, VIBESQUAD_HOME: home, VIBESQUAD_RUNTIME_DIR: runtime } };
}

test("extractRelativeImports handles static, multi-line, side-effect, re-export, and dynamic imports while ignoring comments and bare specifiers", () => {
  const src = `
    import http from "node:http";
    import pkg from "some-pkg";
    // import { nope } from "./commented-out.mjs";
    /* export { nope2 } from "../block-comment.mjs"; */
    import {
      a,
      b,
    } from "./multi-line.mjs";
    import "./side-effect.mjs";
    export { x } from "../server/reexport.mjs";
    export * as ns from "./star.mjs";
    async function load() {
      return await import("./dyn.mjs");
    }
    const url = "https://example.com/not-a-comment";
  `;
  assert.deepEqual(extractRelativeImports(src).sort(), [
    "../server/reexport.mjs",
    "./dyn.mjs",
    "./multi-line.mjs",
    "./side-effect.mjs",
    "./star.mjs",
  ]);
});

test("runnerRestartNeeded is re-exported from sync-runtime.mjs", () => {
  assert.equal(reexportedRunnerRestartNeeded, runnerRestartNeeded);
});

test("runnerImportClosure computes exact static ESM closure from runner/server.mjs", () => {
  const { dir, base } = makeRunnerRepo();
  const c = runnerImportClosure(dir, base);
  assert.equal(c.ok, true);
  assert.deepEqual([...c.files].sort(), [
    "cli/helper.mjs",
    "runner/runner.mjs",
    "runner/server.mjs",
    "server/leaf.mjs",
    "server/shared.mjs",
  ]);
  assert.equal(c.files.has("server/serve.mjs"), false);
  assert.equal(c.files.has("server/only-server.mjs"), false);
  assert.equal(c.files.has("runner/measure.mjs"), false);
});

test("runnerRestartNeeded: runner-imported shared file counts; server-only file does not", () => {
  const { dir, base } = makeRunnerRepo();

  // 1. Server-only file changed -> runner restart NOT needed
  const serverOnly = commit(dir, "server-only change", { "server/serve.mjs": "export const serve = 'v2';\n" });
  const r1 = runnerRestartNeeded(base, serverOnly, { repoRoot: dir });
  assert.equal(r1.needed, false);
  assert.equal(r1.failClosed, false);
  assert.deepEqual(r1.changed, []);
  assert.equal(r1.closureSize, 5);
  assert.match(r1.reason, /no file in runner import closure/);

  // 2. Transitive shared file imported by runner (server/leaf.mjs) changed -> runner restart NEEDED
  const sharedChange = commit(dir, "shared leaf change", { "server/leaf.mjs": "export const leaf = 99;\n" });
  const r2 = runnerRestartNeeded(serverOnly, sharedChange, { repoRoot: dir });
  assert.equal(r2.needed, true);
  assert.equal(r2.failClosed, false);
  assert.deepEqual(r2.changed, ["server/leaf.mjs"]);

  // 3. Re-exported cli/helper.mjs changed -> runner restart NEEDED
  const cliChange = commit(dir, "cli helper change", { "cli/helper.mjs": "export const helper = 'h2';\n" });
  const r3 = runnerRestartNeeded(sharedChange, cliChange, { repoRoot: dir });
  assert.equal(r3.needed, true);
  assert.equal(r3.failClosed, false);
  assert.deepEqual(r3.changed, ["cli/helper.mjs"]);

  // 4. Unimported runner/measure.mjs changed -> runner restart NEEDED (aligned with RR1's runner/**/*.mjs hash set)
  const measureChange = commit(dir, "bench change", { "runner/measure.mjs": "export const bench = 2;\n" });
  const r4 = runnerRestartNeeded(cliChange, measureChange, { repoRoot: dir });
  assert.equal(r4.needed, true, "runner/measure.mjs is hashed by RR1 and must require runner restart");
  assert.deepEqual(r4.changed, ["runner/measure.mjs"]);

  // 5. Docs-only change (including runner/README.md, not hashed by RR1) -> runner restart NOT needed
  const docsOnly = commit(dir, "docs only", { "docs/readme.md": "v2\n", "runner/README.md": "runner docs\n" });
  const r5 = runnerRestartNeeded(measureChange, docsOnly, { repoRoot: dir });
  assert.equal(r5.needed, false);
  assert.equal(r5.failClosed, false);
});

test("runnerRestartNeeded fails closed when baseline/target is missing, diff fails, or closure cannot be computed", () => {
  const { dir, base } = makeRunnerRepo();

  // Missing fromSha / toSha / unknown-baseline
  for (const [a, b] of [[null, base], [base, null], ["", base], ["unknown-baseline", base]]) {
    const r = runnerRestartNeeded(a, b, { repoRoot: dir });
    assert.equal(r.needed, true);
    assert.equal(r.failClosed, true);
  }

  // Bad commit SHA -> git diff fails -> fail closed
  const badDiff = runnerRestartNeeded("0".repeat(40), base, { repoRoot: dir });
  assert.equal(badDiff.needed, true);
  assert.equal(badDiff.failClosed, true);
  assert.match(badDiff.reason, /cannot diff/);

  // Dangling import in runner/server.mjs -> closure fails -> fail closed
  const broken = commit(dir, "broken import", {
    "runner/server.mjs": 'import { missing } from "./does-not-exist.mjs";\nexport const x = missing;\n',
  });
  const badClosure = runnerRestartNeeded(base, broken, { repoRoot: dir });
  assert.equal(badClosure.needed, true);
  assert.equal(badClosure.failClosed, true);
  assert.match(badClosure.reason, /missing runner\/does-not-exist\.mjs/);

  // Missing entry file -> fail closed
  const missingEntry = runnerRestartNeeded(base, base, { repoRoot: dir, entry: "runner/nonexistent.mjs" });
  assert.equal(missingEntry.needed, true);
  assert.equal(missingEntry.failClosed, true);
  assert.match(missingEntry.reason, /missing entry/);

  // gitBatch throws -> fail closed
  const batchErr = runnerRestartNeeded(base, base, {
    repoRoot: dir,
    gitBatch: () => { throw new Error("cat-file exploded"); },
  });
  assert.equal(batchErr.needed, true);
  assert.equal(batchErr.failClosed, true);
  assert.match(batchErr.reason, /cat-file exploded/);
});

test("idea-2975 P2 H1: runnerRestartNeeded fails closed on manifest/lockfile, computed import/require, invalid syntax, and unclassified runner files/config", () => {
  // (a) Dependency manifest / lockfile changes -> fail closed
  for (const manifestFile of ["package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"]) {
    const { dir, base } = makeRunnerRepo();
    const tip = commit(dir, `touch ${manifestFile}`, { [manifestFile]: '{"name":"x"}\n' });
    const r = runnerRestartNeeded(base, tip, { repoRoot: dir });
    assert.equal(r.needed, true, `${manifestFile} must require runner restart`);
    assert.equal(r.failClosed, true, `${manifestFile} must fail closed`);
    assert.match(r.reason, /manifest\/lockfile/);
  }

  // (b1) Computed/dynamic import(expr) -> fail closed
  {
    const { dir, base } = makeRunnerRepo();
    const tip = commit(dir, "computed dynamic import", {
      "runner/runner.mjs": 'export async function load(name) { return await import(name); }\nexport const run = 1;\n',
    });
    const r = runnerRestartNeeded(base, tip, { repoRoot: dir });
    assert.equal(r.needed, true);
    assert.equal(r.failClosed, true);
    assert.match(r.reason, /computed\/dynamic import/);
  }

  // (b2) Computed/dynamic require(expr) -> fail closed
  {
    const { dir, base } = makeRunnerRepo();
    const tip = commit(dir, "computed dynamic require", {
      "server/leaf.mjs": 'export function load(mod) { return require(mod); }\nexport const leaf = 1;\n',
    });
    const r = runnerRestartNeeded(base, tip, { repoRoot: dir });
    assert.equal(r.needed, true);
    assert.equal(r.failClosed, true);
    assert.match(r.reason, /computed\/dynamic import/);
  }

  // (c) Invalid module syntax -> fail closed
  {
    const { dir, base } = makeRunnerRepo();
    const tip = commit(dir, "invalid syntax in closure", {
      "server/leaf.mjs": "export const leaf = (((;\n",
    });
    const r = runnerRestartNeeded(base, tip, { repoRoot: dir });
    assert.equal(r.needed, true);
    assert.equal(r.failClosed, true);
    assert.match(r.reason, /invalid syntax/);
  }

  // (d) Unclassified runner file / runner config -> fail closed
  for (const cfgFile of ["runner/config.json", "runner/agy-gate/.agents/hooks.json", "runner/unknown-hook.mjs", "runner-config.json"]) {
    const { dir, base } = makeRunnerRepo();
    const tip = commit(dir, `change ${cfgFile}`, { [cfgFile]: '{"ok":true}\n' });
    const r = runnerRestartNeeded(base, tip, { repoRoot: dir });
    assert.equal(r.needed, true, `${cfgFile} must require runner restart`);
    assert.equal(r.failClosed, true, `${cfgFile} must fail closed`);
    assert.match(r.reason, /unclassified runner file\/config/);
  }
});

test("idea-2975 P2 r2 H1: regex literal containing quotes (/'/, /\"/, /`/) never desyncs scanner before computed import(expr)", () => {
  for (const [label, regexSrc] of [
    ["single-quote regex", "const re = /'/g;"],
    ["double-quote regex", 'const re = /"/g;'],
    ["backtick regex", "const re = /`/g;"],
    ["char-class quote regex", "const re = /['\"`\\/]/g;"],
    ["control-paren regex", "if (true) /'/.test('a');"],
  ]) {
    const { dir, base } = makeRunnerRepo();
    const tip = commit(dir, `regex + dynamic import (${label})`, {
      "runner/runner.mjs": `${regexSrc}\nexport async function load(expr) { return await import(expr); }\nexport const run = 1;\n`,
    });
    const r = runnerRestartNeeded(base, tip, { repoRoot: dir });
    assert.equal(r.needed, true, `${label}: must require runner restart`);
    assert.equal(r.failClosed, true, `${label}: must fail closed on computed import(expr)`);
    assert.match(r.reason, /computed\/dynamic import/);
  }

  // Ambiguous `/` context (e.g. after `}`) must also fail closed rather than silently swallowing quotes
  {
    const { dir, base } = makeRunnerRepo();
    const tip = commit(dir, "ambiguous slash after block", {
      "runner/runner.mjs": "export function f(x) { if (x) { return 1; } /'/.test('a'); return 0; }\nexport const run = 1;\n",
    });
    const r = runnerRestartNeeded(base, tip, { repoRoot: dir });
    assert.equal(r.needed, true);
    assert.equal(r.failClosed, true);
    assert.match(r.reason, /ambiguous '\/'/);
  }
});

test("idea-2975 P2: sync-runtime downgrades inferred unnecessary runner-restart, NEVER discards explicit Live-Needs: runner-restart, and keeps when closure changed or baseline missing", () => {
  const { dir, base } = makeRunnerRepo();
  put(dir, "dist/index.html", "ui");
  writeFileSync(join(dir, "dist", DIST_STAMP), JSON.stringify({ commit: base, dirty: false }));

  // 1. Explicit `Live-Needs: server-restart, runner-restart` trailer MUST NEVER be discarded even when only server/serve.mjs changed
  const tipExplicit = merge(dir, "unit-explicit-runner", "Merge unit-explicit-runner\n\nLive-Needs: server-restart, runner-restart", {
    "server/serve.mjs": "export const serve = 'v2';\n",
  });
  writeFileSync(join(dir, "dist", DIST_STAMP), JSON.stringify({ commit: tipExplicit, dirty: false }));

  const { env: envExplicit } = makeInstall(base);
  const linesExplicit = [];
  const resExplicit = runSync({ repoRoot: dir, env: envExplicit, log: (l) => linesExplicit.push(l), build: () => assert.fail("no build needed") });
  assert.equal(resExplicit.synced, true);
  assert.ok(resExplicit.live.needs["runner-restart"]?.length, "explicit Live-Needs: runner-restart trailer must NEVER be discarded");
  assert.equal(resExplicit.live.runnerRestartTrimmed, undefined);
  assert.doesNotMatch(linesExplicit.join("\n"), /downgraded runner-restart/);

  // 2. Undeclared merge touching only runner/README.md (not in closure and not hashed by RR1) -> inferred runner-restart IS downgraded to none
  const tipInferred = merge(dir, "unit-inferred-docs", "Merge unit-inferred-docs", {
    "runner/README.md": "updated runner docs\n",
  });
  writeFileSync(join(dir, "dist", DIST_STAMP), JSON.stringify({ commit: tipInferred, dirty: false }));

  const { runtime, env } = makeInstall(tipExplicit);
  const lines1 = [];
  const res1 = runSync({ repoRoot: dir, env, log: (l) => lines1.push(l), build: () => assert.fail("no build needed") });
  assert.equal(res1.synced, true);
  assert.equal(res1.live.needs["runner-restart"], undefined, "inferred runner-restart must be downgraded to nothing");
  assert.equal(res1.live.runnerRestartTrimmed?.trimmed, true);
  assert.match(lines1.join("\n"), /downgraded runner-restart to none: no file in runner import closure/);
  assert.doesNotMatch(lines1.join("\n"), /live-needs [0-9a-f]{7}\.\.[0-9a-f]{7}:.*runner-restart/);

  // Verify live-needs.json reflects the downgrade too
  const persisted = JSON.parse(readFileSync(join(runtime, "live-needs.json"), "utf8"));
  assert.equal(persisted.live.needs["runner-restart"], undefined);
  assert.equal(persisted.live.runnerRestartTrimmed?.trimmed, true);

  // 2b. Undeclared merge touching runner/measure.mjs (hashed by RR1) -> runner-restart MUST be kept
  const tipMeasure = merge(dir, "unit-measure", "Merge unit-measure", {
    "runner/measure.mjs": "export const bench = 3;\n",
  });
  writeFileSync(join(dir, "dist", DIST_STAMP), JSON.stringify({ commit: tipMeasure, dirty: false }));
  const resMeasure = runSync({ repoRoot: dir, env, log: () => {}, build: () => assert.fail("no build needed") });
  assert.equal(resMeasure.synced, true);
  assert.ok(resMeasure.live.needs["runner-restart"]?.length, "runner/measure.mjs must keep runner-restart (RR1 alignment)");
  assert.equal(resMeasure.live.runnerRestartTrimmed, undefined);

  // 3. Undeclared merge touches server/shared.mjs (inside runner closure) -> runner-restart MUST be kept
  const tip2 = merge(dir, "unit-shared", "Merge unit-shared", {
    "server/shared.mjs": 'import { leaf } from "./leaf.mjs";\nexport const shared = leaf + 1;\n',
  });
  writeFileSync(join(dir, "dist", DIST_STAMP), JSON.stringify({ commit: tip2, dirty: false }));
  const lines2 = [];
  const res2 = runSync({ repoRoot: dir, env, log: (l) => lines2.push(l), build: () => assert.fail("no build needed") });
  assert.equal(res2.synced, true);
  assert.ok(res2.live.needs["runner-restart"]?.length, "runner-restart must be kept when closure file changed");
  assert.equal(res2.live.runnerRestartTrimmed, undefined);
  assert.doesNotMatch(lines2.join("\n"), /downgraded runner-restart/);
  assert.match(lines2.join("\n"), /runner-restart/);

  // 4. Missing baseline -> fail closed (keep runner-restart)
  const liveNoBase = liveNeedsSince(dir, null, tip2);
  assert.ok(liveNoBase.needs["runner-restart"]?.length, "missing baseline must fail closed and keep runner-restart");
});

test("idea-2975 P2 r3 H1: JS line terminators (\\r, \\u2028, \\u2029) end // comments before computed import()", () => {
  for (const [label, sep] of [
    ["bare CR (\\r)", "\r"],
    ["LINE SEPARATOR (\\u2028)", "\u2028"],
    ["PARAGRAPH SEPARATOR (\\u2029)", "\u2029"],
  ]) {
    const { dir, base } = makeRunnerRepo();
    const tip = commit(dir, `line-comment ${label}`, {
      "runner/runner.mjs": `// comment${sep}export async function load(expr) { return await import(expr); }\nexport const run = 1;\n`,
    });
    const r = runnerRestartNeeded(base, tip, { repoRoot: dir });
    assert.equal(r.needed, true, `${label}: must require runner restart`);
    assert.equal(r.failClosed, true, `${label}: must fail closed on computed import(expr)`);
    assert.match(r.reason, /computed\/dynamic import/);

    const tipBetween = commit(dir, `line-comment between import and paren ${label}`, {
      "runner/runner.mjs": `export async function load(expr) { return await import // note${sep}(expr); }\nexport const run = 1;\n`,
    });
    const rBetween = runnerRestartNeeded(tip, tipBetween, { repoRoot: dir });
    assert.equal(rBetween.needed, true, `${label} between import and (: must require runner restart`);
    assert.equal(rBetween.failClosed, true, `${label} between import and (: must fail closed`);
    assert.match(rBetween.reason, /computed\/dynamic import/);
  }
});

test("idea-2975 P2 r3 M2: non-ASCII runner/résumé.mjs (NUL-delimited git paths) and runner/sample.test.mjs require runner-restart", () => {
  const { dir, base } = makeRunnerRepo();

  // 1. Non-ASCII path `runner/résumé.mjs` must not be C-quoted by git diff / git log
  const tipUnicode = commit(dir, "add unicode runner file", {
    "runner/résumé.mjs": "export const resume = 1;\n",
  });
  const rUnicode = runnerRestartNeeded(base, tipUnicode, { repoRoot: dir });
  assert.equal(rUnicode.needed, true, "runner/résumé.mjs must require runner restart");
  assert.deepEqual(rUnicode.changed, ["runner/résumé.mjs"]);

  const liveUnicode = liveNeedsSince(dir, base, tipUnicode);
  assert.ok(liveUnicode.needs["runner-restart"]?.length, "liveNeedsSince must require runner-restart for runner/résumé.mjs");
  assert.equal(liveUnicode.runnerRestartTrimmed, undefined);

  // 2. `runner/sample.test.mjs` is hashed by RR1 (runner/**/*.mjs) and must trigger runner-restart in liveNeedsSince
  const tipRunnerTest = commit(dir, "add runner test mjs", {
    "runner/sample.test.mjs": "export const t = 1;\n",
  });
  const rTest = runnerRestartNeeded(tipUnicode, tipRunnerTest, { repoRoot: dir });
  assert.equal(rTest.needed, true, "runner/sample.test.mjs must require runner restart");
  assert.deepEqual(rTest.changed, ["runner/sample.test.mjs"]);

  const liveTest = liveNeedsSince(dir, tipUnicode, tipRunnerTest);
  assert.ok(liveTest.needs["runner-restart"]?.length, "liveNeedsSince must require runner-restart for runner/sample.test.mjs");
  assert.equal(liveTest.runnerRestartTrimmed, undefined);
});

test("idea-2975 P2 r4 M1: renaming runner/sample.test.mjs -> docs/sample.test.mjs surfaces old path and triggers runner-restart", () => {
  const { dir } = makeRunnerRepo();
  const tipAdded = commit(dir, "add runner/sample.test.mjs", {
    "runner/sample.test.mjs": "export const sample = 'runner-test-file-content-for-rename-detection';\n",
  });

  mkdirSync(join(dir, "docs"), { recursive: true });
  git(dir, "mv", "runner/sample.test.mjs", "docs/sample.test.mjs");
  git(dir, "commit", "-qm", "move runner/sample.test.mjs to docs/sample.test.mjs");
  const tipRenamed = git(dir, "rev-parse", "HEAD");

  const direct = readLiveNeeds(dir, tipAdded, tipRenamed);
  assert.equal(direct.ok, true);
  assert.ok(
    direct.needs["runner-restart"]?.length,
    "readLiveNeeds must pass --no-renames so runner/sample.test.mjs -> docs/sample.test.mjs triggers runner-restart",
  );

  const live = liveNeedsSince(dir, tipAdded, tipRenamed);
  assert.ok(live.needs["runner-restart"]?.length, "liveNeedsSince must keep runner-restart when runner .mjs is renamed out of runner/");
  assert.equal(live.runnerRestartTrimmed, undefined);
});
