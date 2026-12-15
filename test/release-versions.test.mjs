import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { listVersions, pruneVersions } from "../server/playable-versions.mjs";
import { protectPublishedRelease, registerReleaseCandidate } from "../server/release-versions.mjs";
import { runRelease } from "../server/release.mjs";

const repo = join(import.meta.dirname, "..");
const commit = "a".repeat(40);
const project = "VibeSquad";
const slug = "vibesquad";
const version = "0.4.1-beta.1";
const tag = `v${version}`;
const ref = `release:${tag}`;

function tempDir(t) {
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "release-versions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t, key, value) {
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = value;
}

function releaseFixture(t, { blockedStore = false } = {}) {
  const rootDir = tempDir(t);
  const home = join(rootDir, "home");
  if (blockedStore) {
    const store = join(home, "playable-versions", slug);
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, "versions.json"), "{}");
  }
  const env = { VIBESQUAD_HOME: home, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "fixture-password" };
  setEnv(t, "VIBESQUAD_TEAMS_FILE", join(rootDir, "teams.json"));
  for (const dir of ["src-tauri", "dist-desktop", "docs/releases"]) mkdirSync(join(rootDir, dir), { recursive: true });
  copyFileSync(join(repo, "docs/releases/TEMPLATE.md"), join(rootDir, "docs/releases/TEMPLATE.md"));
  for (const [path, content] of Object.entries({
    "teams.json": '{"teams":[]}',
    "package.json": "{}",
    "src-tauri/tauri.conf.json": JSON.stringify({ version }),
    "src-tauri/Cargo.toml": 'version = "0.4.0"',
    "CREDITS.md": "- Implemented test feature — Thanks to **Fixture** by `fixture-author`\n",
    "dist-desktop/VibeSquad-setup.exe": "exe",
    "dist-desktop/VibeSquad-setup.exe.sig": "sig",
    "dist-desktop/latest.json": "{}",
  })) writeFileSync(join(rootDir, path), content);

  const calls = [];
  function exec(command, args, options) {
    if (command === "git") return args[0] === "rev-parse" ? commit : "";
    if (command === "gh") {
      if (args[1] === "view") throw new Error("Release does not exist yet");
      calls.push(args[1]);
      return "";
    }
    assert.equal(command, process.execPath);
    assert.equal(args[0], join(rootDir, "server", "release-versions.mjs"));
    assert.deepEqual(options.env, { VIBESQUAD_HOME: home });
    calls.push(args.slice(1));
    return execFileSync(command, [join(repo, "server/release-versions.mjs"), ...args.slice(1)], options);
  }
  const warnings = [];
  const run = (stage) => runRelease([stage, "--channel", "beta", "--version", version, "--commit", commit, "--project", project], {
    rootDir, exec, env, log: () => {}, warn: (message) => warnings.push(message),
  });
  const record = () => readFileSync(join(rootDir, `docs/releases/${slug}-${version}.md`), "utf8");
  return { home, calls, warnings, run, record };
}

test("stage registers the frozen candidate artifact and records its ID", (t) => {
  const fx = releaseFixture(t);
  fx.run("stage");
  assert.deepEqual(fx.warnings, []);
  const [candidate, ...others] = listVersions(slug, { homeDir: fx.home });
  assert.deepEqual(others, []);
  assert.equal(candidate.project, slug);
  assert.equal(candidate.kind, "artifact");
  assert.equal(candidate.commit, commit);
  assert.equal(candidate.label, `${version} candidate`);
  assert.deepEqual(candidate.protectedBy, []);
  assert.ok(fx.record().includes(candidate.versionId));
  fx.run("publish");
  assert.deepEqual(fx.warnings, []);
  assert.ok(fx.record().includes(candidate.versionId));
  assert.deepEqual(listVersions(slug, { homeDir: fx.home })[0].protectedBy, [ref]);
});

test("the protected published artifact survives retention and appears in CLI JSON and text", async (t) => {
  const home = tempDir(t);
  setEnv(t, "VIBESQUAD_HOME", home);
  setEnv(t, "VIBESQUAD_TEAMS_FILE", join(home, "teams.json"));
  writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, '{"teams":[{"id":"vibesquad","paths":[],"lanes":[]}]}');
  const candidate = await registerReleaseCandidate({ project, commit, version });
  const input = { project, commit, tag, versionId: "pv_release_test" };
  const published = await protectPublishedRelease(input);
  assert.deepEqual(await protectPublishedRelease(input), published);
  assert.equal(published.label, tag);
  assert.equal(published.kind, "artifact");
  assert.equal(published.commit, commit);
  assert.deepEqual(published.protectedBy, [ref]);
  const pruned = await pruneVersions(slug, { keepUnprotected: 0, apply: true });
  assert.deepEqual(pruned.pruned, [candidate.versionId]);
  assert.deepEqual(pruned.keptProtected, [published.versionId]);

  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { getLocalToken } = await import("../server/auth.mjs");
  getLocalToken();
  const api = createVibesquadMiddleware(home);
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  t.after(() => new Promise((done) => server.close(done)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const args = [join(repo, "cli/vs.mjs"), "version", "list", "--project", slug];
  const options = { cwd: home, env: { VIBESQUAD_HOME: home, VIBESQUAD_TEAMS_FILE: process.env.VIBESQUAD_TEAMS_FILE, VIBESQUAD_PORT: String(server.address().port) } };
  const cli = promisify(execFile);
  const json = await cli(process.execPath, [...args, "--json"], options);
  const plain = await cli(process.execPath, args, options);
  assert.deepEqual(JSON.parse(json.stdout).versions[0], published);
  assert.ok(plain.stdout.includes(`${published.versionId}  ${commit}  artifact  ready  ${tag}  ${ref}`));
});

test("publish survives a store failure and emits the exact protection command", (t) => {
  const fx = releaseFixture(t, { blockedStore: true });
  assert.deepEqual(fx.run("publish"), { version, channel: "beta", commit });
  assert.deepEqual(fx.calls.slice(0, 2), ["create", "upload"]);
  const [action, actualProject, actualCommit, actualTag, versionId] = fx.calls[2];
  assert.deepEqual([action, actualProject, actualCommit, actualTag], ["published", slug, commit, tag]);
  const protect = `vs version protect ${versionId} --project ${slug} --ref ${ref}`;
  const warning = "WARNING: failed to register/protect release in playable-versions: Invalid playable versions store";
  assert.ok(fx.warnings[0].startsWith(warning), fx.warnings.join("\n"));
  assert.ok(fx.warnings[1].endsWith(`\n${protect}`));
  assert.ok(fx.record().includes(warning));
  assert.ok(fx.record().includes(protect));
});
