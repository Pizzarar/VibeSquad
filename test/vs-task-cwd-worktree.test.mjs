import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

// idea-1056: vs task/spec must write the caller's linked worktree, not the registry's main checkout.
const CLI = resolve(import.meta.dirname, "..", "cli", "vs.mjs");
const git = (cwd, ...a) => {
  const r = spawnSync("git", a, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
};

function setup({ registryPath, rootIsMain = false, homeRegistry = false, installed = false }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vs-1056-")));
  const main = join(dir, "projects", "Proj");
  const specRoot = installed ? join(dir, "install", "runtime") : join(dir, "projects", "Spec");
  const wt = join(dir, "wt", "unit-x");
  mkdirSync(main, { recursive: true });
  mkdirSync(specRoot, { recursive: true });
  git(main, "init", "-q");
  git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "worktree", "add", "-q", wt, "-b", "unit-x");
  const home = join(dir, ".vibesquad");
  if (homeRegistry) mkdirSync(home);
  const teamsFile = join(homeRegistry ? home : dir, "teams.json");
  const rp = registryPath(dir, main);
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: "squad", name: "Squad", paths: [rp], lanes: [{ id: "feat-x", name: "Feat X" }] }] }));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PASEO_(AGENT_|CLI)|VS_)/.test(k))),
    VIBESQUAD_HOME: home, VIBESQUAD_ROOT: rootIsMain ? main : specRoot, PASEO_HOME: join(dir, ".paseo") };
  if (installed) env.VIBESQUAD_RUNTIME_DIR = specRoot;
  if (homeRegistry) {
    // Simulate an ordinary CLI invocation. A false test detection hides this fake home registry.
    for (const key of ["NODE_TEST_CONTEXT", "NODE_ENV", "VITEST", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_IGNORE_HOME_TEAMS"]) delete env[key];
    env.HOME = env.USERPROFILE = dir;
    env.VS_TEST_REAL_HOME = home;
  } else {
    env.VIBESQUAD_TEAMS_FILE = teamsFile;
  }
  const run = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env, input: "" });
  return { dir, main, specRoot, wt, run };
}

const ids = ["--team", "squad", "--lane", "feat-x"];

for (const [checkout, registryPath] of [
  ["main", (dir, main) => main],
  ["wt", () => "Proj"],
]) {
  test(`idea-2654: installed task and spec commands use the registered ${checkout} checkout`, (t) => {
    const { dir, main, specRoot, wt, run } = setup({ registryPath, installed: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const root = checkout === "main" ? main : wt;
    const other = checkout === "main" ? wt : main;
    const cwd = join(root, "nested");
    mkdirSync(cwd);
    const lane = ["--lane", "feat-x"];
    const set = run(cwd, ["task", "set", "u1", "--status", "done", ...lane]);
    assert.equal(set.status, 0, set.stderr);
    const list = run(cwd, ["task", "list", "--json", ...lane]);
    assert.equal(list.status, 0, list.stderr);
    assert.equal(JSON.parse(list.stdout).units[0].status, "done");
    const spec = run(cwd, ["spec", "write", "# Installed", ...lane]);
    assert.equal(spec.status, 0, spec.stderr);
    const show = run(cwd, ["spec", "show", ...lane]);
    assert.equal(show.status, 0, show.stderr);
    assert.equal(show.stdout, "# Installed\n");
    const rel = join("docs", "lanes", "feat-x");
    assert.ok(existsSync(join(root, rel, "TASKS.json")));
    assert.ok(existsSync(join(root, rel, "SPEC.md")));
    for (const untouched of [other, specRoot]) assert.ok(!existsSync(join(untouched, rel)));
  });
}

test("idea-2618: test paths in task metadata keep the home registry and target the linked worktree", () => {
  const { dir, main, specRoot, wt, run } = setup({ registryPath: (d, m) => m, homeRegistry: true });
  try {
    const files = ["server/providers-catalog.mjs", "test/providers-catalog.test.mjs"];
    const doneCheck = "node --test test/providers-catalog.test.mjs";
    const set = run(wt, ["task", "set", "u1", "--files", files.join(","), "--done-check", doneCheck, ...ids]);
    assert.equal(set.status, 0, set.stderr);
    const list = run(wt, ["task", "list", "--json", ...ids]);
    assert.equal(list.status, 0, list.stderr);
    const [unit] = JSON.parse(list.stdout).units;
    assert.deepEqual(unit.files, files);
    assert.equal(unit.doneCheck, doneCheck);
    const rel = join("docs", "lanes", "feat-x", "TASKS.json");
    assert.ok(existsSync(join(wt, rel)));
    for (const root of [main, specRoot]) assert.ok(!existsSync(join(root, rel)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [name, registryPath] of [
  ["registry path is relative to the projects directory", () => "Proj"],
  ["registry path is a symlink to the main checkout", (dir, main) => { const l = join(dir, "projects", "link"); symlinkSync(main, l); return l; }],
]) {
  test(`vs task/spec from a linked worktree write the worktree (${name})`, () => {
    const { dir, main, specRoot, wt, run } = setup({ registryPath, rootIsMain: true });
    try {
      const rel = join("docs", "lanes", "feat-x");
      const set = run(wt, ["task", "set", "u1", "--status", "done", ...ids]);
      assert.equal(set.status, 0, set.stderr);
      assert.ok(existsSync(join(wt, rel, "TASKS.json")), "task set wrote the worktree");
      assert.equal(run(wt, ["task", "set", "u2", "--status", "todo", ...ids]).status, 0);
      assert.equal(JSON.parse(readFileSync(join(wt, rel, "TASKS.json"), "utf8")).units.length, 2);
      assert.equal(JSON.parse(run(wt, ["task", "list", "--json", ...ids]).stdout).units[0].status, "done");
      const sp = run(wt, ["spec", "write", "hello", ...ids]);
      assert.equal(sp.status, 0, sp.stderr);
      assert.ok(existsSync(join(wt, rel, "SPEC.md")), "spec write wrote the worktree");
      assert.match(run(wt, ["spec", "show", ...ids]).stdout, /hello/);
      for (const root of [main, specRoot]) {
        assert.ok(!existsSync(join(root, rel, "TASKS.json")), `${root} TASKS.json untouched`);
        assert.ok(!existsSync(join(root, rel, "SPEC.md")), `${root} SPEC.md untouched`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("registry resolves to the same repo under another existing path: the worktree still wins", () => {
  const { dir, main, wt, run } = setup({ registryPath: (d, m) => m });
  try {
    // Re-point the registry at a symlink inside the projects folder (same repo, different path string).
    const alias = join(dir, "projects", "ProjAlias");
    symlinkSync(main, alias);
    writeFileSync(join(dir, "teams.json"), JSON.stringify({ teams: [{ id: "squad", name: "Squad", paths: [alias], lanes: [{ id: "feat-x", name: "Feat X" }] }] }));
    const set = run(wt, ["task", "set", "u1", ...ids]);
    assert.equal(set.status, 0, set.stderr);
    assert.ok(existsSync(join(wt, "docs", "lanes", "feat-x", "TASKS.json")));
    assert.ok(!existsSync(join(main, "docs", "lanes", "feat-x", "TASKS.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registry resolves to a different repo: that repo is written, never the cwd worktree", () => {
  const { dir, wt, run } = setup({ registryPath: (d, m) => m });
  try {
    const other = join(dir, "projects", "Other");
    mkdirSync(other, { recursive: true });
    git(other, "init", "-q");
    writeFileSync(join(dir, "teams.json"), JSON.stringify({ teams: [{ id: "squad", name: "Squad", paths: [other], lanes: [{ id: "feat-x", name: "Feat X" }] }] }));
    const set = run(wt, ["task", "set", "u1", ...ids]);
    assert.equal(set.status, 0, set.stderr);
    assert.ok(existsSync(join(other, "docs", "lanes", "feat-x", "TASKS.json")));
    assert.ok(!existsSync(join(wt, "docs", "lanes", "feat-x", "TASKS.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idea-2654: an installed CLI refuses a checkout from a different repo when registry lookup needs cwd", (t) => {
  const { dir, main, specRoot, wt, run } = setup({ registryPath: () => "Other", installed: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const other = join(dir, "projects", "Other");
  mkdirSync(other);
  git(other, "init", "-q");
  const set = run(wt, ["task", "set", "u1", "--lane", "feat-x"]);
  assert.equal(set.status, 1, set.stdout);
  assert.match(set.stderr, /Cannot resolve a Git checkout for lane "feat-x"/);
  for (const root of [main, specRoot, wt, other]) assert.ok(!existsSync(join(root, "docs")));
});

for (const rootIsMain of [true, false]) {
  test(`unresolved registry refuses worktree writes (CLI root is ${rootIsMain ? "a checkout" : "a plain directory"})`, () => {
    const { dir, main, specRoot, wt, run } = setup({ registryPath: () => "NoSuchProject-1056", rootIsMain });
    try {
      const set = run(wt, ["task", "set", "u1", ...ids]);
      assert.equal(set.status, 1, set.stderr);
      assert.match(set.stderr, /Cannot resolve a Git checkout for lane "feat-x"/);
      for (const root of [main, specRoot, wt]) assert.equal(existsSync(join(root, "docs")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
