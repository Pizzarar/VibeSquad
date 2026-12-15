import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertFrozenCommit, runRelease, writeReleaseRecord } from "../server/release.mjs";
import {
  assertWithinReleaseFreeze, buildScopeManifest, canonicalManifestJson, extractLanesFromSubjects,
  findLastReleaseTag, readReleaseFreeze, renderScopeSection, runProtectedMomentsGate, scopeManifestName, verifyScopeManifest,
} from "../server/release-scope.mjs";

const head = "a".repeat(40);
const base = "b".repeat(40);
const other = "c".repeat(40);
const target = { project: "Demo", version: "1.2.3", channel: "stable" };
const freeze = { commit: base, at: "2026-12-15T00:00:00Z", items: ["idea-12", "decision:go", "plan:docs/PLAN.md"] };
const merge = { sha: head, subject: "Merge (@rel idea-12)" };
const row = (m) => [m.sha, m.subject].join("\x1f");

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "release-scope-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const teamsJsonPath = join(cwd, "teams.json");
  process.env.VIBESQUAD_TEAMS_FILE = teamsJsonPath;
  t.after(() => { delete process.env.VIBESQUAD_TEAMS_FILE; });
  const releases = join(cwd, "docs", "releases");
  mkdirSync(releases, { recursive: true });
  const manifestPath = join(releases, scopeManifestName(target.project, target.version));
  const record = join(releases, "demo-1.2.3.md");
  const state = { calls: [], merges: [merge], tag: "v1.2.2", history: [head, base + " " + other, merge.subject].join("\x1f") };
  const exec = (cmd, args) => {
    state.calls.push([cmd, ...args]);
    if (cmd === "gh") {
      if (args[0] === "api") throw new Error("HTTP 404: Not Found");
      if (args[1] === "view") throw new Error("not found");
      return "";
    }
    assert.equal(cmd, "git");
    if (args[0] === "rev-parse") return args[1] === "HEAD" ? head : base;
    if (args[0] === "describe") return state.tag;
    if (args[0] === "log") return args.includes("--merges") ? state.merges.map(row).join("\n") : state.history;
    if (args[0] === "diff-tree") return state.changedPaths;
    if (args[0] === "rev-list") return state.revisions;
    if (["status", "tag", "push"].includes(args[0])) return "";
    assert.fail(args);
  };
  const build = (extra) => buildScopeManifest({ ...target, frozenCommit: head, cwd, exec, ...extra });
  const verify = (extra) => verifyScopeManifest({ manifestPath, head, cwd, exec, ...extra });
  return { cwd, releases, teamsJsonPath, manifestPath, record, state, exec, build, verify };
}

test("lane tokens are case folded, deduplicated and sorted, including multiple lanes", () => {
  assert.deepEqual(extractLanesFromSubjects(["(@Z-1) (@ab_2) (@z-1)", "@no (@_no (@42)"]), ["@42", "@ab_2", "@z-1"]);
});

test("tag lookup only suppresses missing history tags", () => {
  const exec = () => { throw new Error("fatal: No names found, cannot describe anything."); };
  assert.equal(findLastReleaseTag({ exec }), "");
  assert.throws(() => findLastReleaseTag({ exec: () => { throw new Error("git failed"); } }), /git failed/);
});

test("scope bytes and hash are stable across runs and independent of timestamp and key order", (t) => {
  const { build, cwd, state } = fixture(t);
  const a = build({ releaseFreeze: freeze });
  const b = build({ releaseFreeze: { ...freeze, at: "later", items: [...freeze.items].reverse() } });
  assert.equal(a.sha256, b.sha256);
  assert.equal(a.json, canonicalManifestJson({ ...a.payload, merges: [{ subject: merge.subject, sha: head }] }));
  assert.equal(a.sha256, createHash("sha256").update(a.json).digest("hex"));
  assert.deepEqual(Object.keys(a.payload), ["schemaVersion", "project", "version", "channel", "frozenCommit", "baseTag", "merges", "lanes"]);
  assert.match(renderScopeSection(a, "fixture"), new RegExp("releaseFreeze: enforced at " + base));
  assert.ok(a.json.endsWith("\n") && !a.json.includes("\r") && !a.json.includes(cwd) && !a.json.includes(freeze.at));
  assert.deepEqual(a.payload.lanes, ["@rel"]);
  assert.deepEqual(state.calls[0], ["git", "describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"]);
  assert.deepEqual(state.calls.at(-1), ["git", "log", "--first-parent", "--merges", "--format=%H%x1f%s", "v1.2.2.." + head]);
});

test("quoted host paths in merge subjects stay out of the sidecar", (t) => {
  const { build, state } = fixture(t);
  state.merges = [{ sha: head, subject: "Merge (@rel) /home/example/code C:\\Users\\example\\code" }];
  assert.equal(build().payload.merges[0].subject, "Merge (@rel) <host-path> <host-path>");
});

test("releaseFreeze is read-only and scoped to the team and optional release", (t) => {
  const { teamsJsonPath } = fixture(t);
  const read = (version) => readReleaseFreeze({ teamsJsonPath, teamId: "demo", version });
  assert.equal(read(target.version), null);
  const scoped = { ...freeze, release: target.version };
  const raw = JSON.stringify({ teams: [{ id: "other" }, { id: "demo", direction: { releaseFreeze: scoped } }] });
  writeFileSync(teamsJsonPath, raw);
  assert.equal(read("2.0.0"), null);
  assert.deepEqual(read(target.version), scoped);
  assert.equal(readFileSync(teamsJsonPath, "utf8"), raw);
});

test("only exact approved refs can extend an active freeze", () => {
  const check = (subject) => assertWithinReleaseFreeze({ releaseFreeze: freeze, head, mergesAfterFreeze: [merge, { sha: other, subject }] });
  assertWithinReleaseFreeze({ head });
  assertWithinReleaseFreeze({ head: base, releaseFreeze: freeze });
  for (const ref of freeze.items) check(`Merge (@rel ${ref})`);
  check("Merge branch 'example' (idea-12: approved)");
  check("Merge (plan:docs/PLAN.md: approved)");
  for (const ref of ["idea-123", "xidea-12", "decision:gone", "plan:docs/PLAN.md.bak", "unapproved"]) {
    assert.throws(() => check(ref), /outside releaseFreeze; needs owner go/);
  }
  assert.throws(() => assertWithinReleaseFreeze({ releaseFreeze: freeze, head }), /outside releaseFreeze/);
});

test("direct commits and divergent first-parent histories cannot hide behind approved merges", (t) => {
  const { build, state } = fixture(t);
  state.changedPaths = "package.json\0server/foo.mjs\0";
  for (const parents of [base, other + " " + base]) {
    state.history = [head, parents, merge.subject].join("\x1f");
    assert.throws(() => build({ releaseFreeze: freeze }), /outside releaseFreeze; needs owner go/);
    assert.equal(build({ releaseFreeze: { ...freeze, release: "another" } }).releaseFreeze, null);
  }
});

test("a single-parent commit inside the live freeze may only change release metadata", (t) => {
  const { build, state } = fixture(t);
  state.history = [head, base, "Bump release version"].join("\x1f");
  state.changedPaths = "package.json\0src-tauri/tauri.android.conf.json\0docs/releases/demo-1.2.3.md\0";
  assert.deepEqual(build({ releaseFreeze: freeze }).releaseFreeze, { ...freeze, release: "" });
  for (const path of ["server/foo.mjs", "docs/releases/another-1.2.3.md", "package.json\n"]) {
    state.changedPaths = `package.json\0${path}\0`;
    assert.throws(() => build({ releaseFreeze: freeze }), /outside releaseFreeze/);
  }
});

test("optional sidecars preserve legacy callers, required sidecars fail closed", (t) => {
  const { cwd, exec, manifestPath, verify } = fixture(t);
  const args = { cwd, exec, commit: head, scopeManifestPath: manifestPath };
  assert.equal(assertFrozenCommit(args), head);
  assert.throws(() => assertFrozenCommit({ ...args, requireScope: true }), /Missing scope manifest/);
  assert.throws(() => verify(), /Missing scope manifest/);
});

test("verify pins the staged base tag and refuses HEAD, merge and JSON drift", (t) => {
  const { manifestPath, build, verify, state } = fixture(t);
  const manifest = build();
  writeFileSync(manifestPath, manifest.json);
  state.tag = "v1.2.3";
  assert.deepEqual(verify(), manifest);
  assert.throws(() => verify({ head: other }), /frozenCommit.*HEAD/);
  state.revisions = `${other} ${head} ${base}`;
  assert.throws(() => verify({ head: other }), /Scope drift/);
  state.merges.unshift({ sha: other, subject: "Extra" });
  assert.throws(() => verify(), new RegExp("added .*" + other));
  state.merges = [];
  assert.throws(() => verify(), new RegExp("removed .*" + head));
  state.merges = [merge];
  writeFileSync(manifestPath, "{");
  assert.throws(() => verify(), /Invalid scope manifest JSON/);
  writeFileSync(manifestPath, manifest.json.replace("@rel", "@tampered"));
  assert.throws(() => verify(), /manifestSha256/);
});

test("protected moments pending message and U5 module verdicts", () => {
  const args = { project: "Demo", candidatePath: ".", versionId: target.version, timeoutMs: 20 };
  const logs = [];
  assert.deepEqual(runProtectedMomentsGate({ ...args, log: (s) => logs.push(s) }), {
    ok: true, total: 0, passed: 0, failed: 0, skipped: 0, results: [], pending: "vj-u5",
  });
  assert.deepEqual(logs, ["protected assertions: none registered (vj U5 pending)"]);
  for (const blocking of [true, false]) {
    const results = [{ versionId: args.versionId, objectRef: "main", blocking, error: "timeout" }];
    const verdict = { ok: !blocking, total: 1, passed: 0, failed: 1, skipped: 0, results };
    const runAssertions = (received) => { assert.deepEqual(received, args); return verdict; };
    assert.equal(runProtectedMomentsGate({ ...args, runAssertions }), verdict);
  }
});

function writeStageFiles({ cwd, releases }) {
  copyFileSync(join(import.meta.dirname, "../docs/releases/TEMPLATE.md"), join(releases, "TEMPLATE.md"));
  mkdirSync(join(cwd, "src-tauri"));
  mkdirSync(join(cwd, "dist-desktop"));
  for (const [path, contents] of Object.entries({
    "package.json": "{}", "src-tauri/tauri.conf.json": "{}", "src-tauri/Cargo.toml": 'version = "1.0.0"',
    "src-tauri/tauri.android.conf.json": "{}",
    "CREDITS.md": "- Implemented test feature — Thanks to **Fixture** by `fixture-author`\n",
    "dist-desktop/VibeSquad-setup.exe": "exe", "dist-desktop/VibeSquad-setup.exe.sig": "sig", "dist-desktop/latest.json": "{}",
  })) writeFileSync(join(cwd, path), contents);
}

function runStage(stage, commit, cwd, exec, logs) {
  return runRelease([stage, "--channel", target.channel, "--version", target.version, "--project", target.project, "--commit", commit],
    { rootDir: cwd, exec, env: {}, log: (s) => logs.push(s) });
}

function staged(t) {
  const fx = fixture(t);
  writeStageFiles(fx);
  const logs = [];
  const run = (stage) => runStage(stage, head, fx.cwd, fx.exec, logs);
  run("stage");
  return { ...fx, logs, publish: () => run("publish") };
}

function setLiveFreeze(teamsJsonPath, releaseFreeze) {
  writeFileSync(teamsJsonPath, JSON.stringify({ teams: [{ id: "demo", direction: { releaseFreeze } }] }));
}

test("enabling a live freeze after stage preserves the recorded digest and gates publish", (t) => {
  const { verify, publish, teamsJsonPath, build } = staged(t);
  const { sha256 } = build();
  setLiveFreeze(teamsJsonPath, { commit: head });
  assert.equal(verify().sha256, sha256);
  assert.equal(publish().commit, head);
  setLiveFreeze(teamsJsonPath, { commit: base, items: [] });
  assert.throws(verify, /outside releaseFreeze/);
});

test("real Git stage, metadata commit and publish, then refuse post-stage code", (t) => {
  const fx = fixture(t);
  const { cwd, teamsJsonPath, record, manifestPath, state } = fx;
  writeStageFiles(fx);
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init");
  git("config", "user.name", "Release Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", "disabled-hooks");
  writeFileSync(join(cwd, ".gitignore"), "/dist-desktop/\n/teams.json\n");
  mkdirSync(join(cwd, "server"));
  const codePath = join(cwd, "server", "foo.mjs");
  writeFileSync(codePath, "export const foo = 1;\n");
  git("add", ".");
  git("commit", "-m", "Initial release source");
  const source = git("rev-parse", "HEAD");
  setLiveFreeze(teamsJsonPath, { commit: source });

  // Use real Git for the publish checks, with the forge fully stubbed.
  const exec = (cmd, args, options) => {
    if (cmd === "gh") return fx.exec(cmd, args);
    assert.equal(cmd, "git");
    assert.ok(!["push", "tag"].includes(args[0]));
    return execFileSync(cmd, args, options);
  };
  const run = (stage, commit) => runStage(stage, commit, cwd, exec, []);
  run("stage", source);
  assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).frozenCommit, source);
  git("add", ".");
  git("commit", "-m", "Freeze release metadata");
  const releaseCommit = git("rev-parse", "HEAD");
  assert.notEqual(releaseCommit, source);
  setLiveFreeze(teamsJsonPath, { commit: releaseCommit });
  const verified = verifyScopeManifest({ manifestPath, head: releaseCommit, cwd, exec });
  assert.equal(verified.payload.frozenCommit, source);
  assert.equal(verified.releaseFreeze.commit, releaseCommit);
  setLiveFreeze(teamsJsonPath, { commit: source });
  const stagedRecord = readFileSync(record);
  assert.equal(run("publish", releaseCommit).commit, releaseCommit);
  assert.ok(state.calls.some(([cmd, command, action, ...args]) =>
    cmd === "gh" && command === "release" && action === "create" && args.includes(releaseCommit)));
  writeFileSync(record, stagedRecord);

  state.calls.length = 0;
  writeFileSync(codePath, "export const foo = 2;\n");
  git("add", "server/foo.mjs");
  git("commit", "-m", "Change code after staging");
  assert.throws(() => run("publish", git("rev-parse", "HEAD")), /Scope drift/);
  git("revert", "--no-edit", "HEAD");
  assert.throws(() => run("publish", git("rev-parse", "HEAD")), /Scope drift/);
  assert.equal(state.calls.length, 0);
});

test("stage writes matching sidecar and record, publish retains scope and runs the pending gate", (t) => {
  const { manifestPath, record, build, logs, publish, state } = staged(t);
  const manifest = build();
  assert.equal(readFileSync(manifestPath, "utf8"), manifest.json);
  assert.equal(publish().commit, head);
  const text = readFileSync(record, "utf8");
  assert.match(text, /## Scope manifest/);
  assert.ok(text.includes(manifest.sha256) && text.includes("docs/releases/demo-1.2.3.scope.json"));
  assert.ok(logs.includes("protected assertions: none registered (vj U5 pending)"));
  assert.ok(state.calls.some(([cmd]) => cmd === "gh"));
});

test("existing records gain a single scope section on restage", (t) => {
  const { cwd, record } = fixture(t);
  writeFileSync(record, "## Audit\n\nReviewed\n");
  for (const scope of ["first", "second"]) writeReleaseRecord({ dir: cwd, ...target, scope });
  assert.equal(readFileSync(record, "utf8"), "## Audit\n\nReviewed\n\n## Scope manifest\n\nsecond\n");
});

test("drift, changed owner freeze, rehashed metadata and deleted sidecar all refuse before gh", (t) => {
  const { state, publish, teamsJsonPath, manifestPath, build } = staged(t);
  state.merges.push({ sha: other, subject: "unapproved" });
  assert.throws(publish, /Scope drift/);
  state.merges.pop();
  writeFileSync(manifestPath, build({ baseTag: "" }).json);
  assert.throws(publish, /manifestSha256/);
  writeFileSync(manifestPath, build({ channel: "beta" }).json);
  assert.throws(publish, /manifestSha256/);
  writeFileSync(manifestPath, build().json);
  const raw = JSON.stringify({ teams: [{ id: "demo", direction: { releaseFreeze: { ...freeze, items: [] } } }] });
  writeFileSync(teamsJsonPath, raw);
  assert.throws(publish, /outside releaseFreeze; needs owner go/);
  assert.equal(readFileSync(teamsJsonPath, "utf8"), raw);
  rmSync(manifestPath);
  assert.throws(publish, /Missing scope manifest/);
  assert.ok(!state.calls.some(([cmd]) => cmd === "gh"));
});
