import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { getLocalToken } from "../server/auth.mjs";
import { localTokenPath } from "../server/local-token.mjs";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import {
  GIT_FETCH_MIN_INTERVAL_MS,
  GIT_STALE_AFTER_MS,
  TIMELINE_PROMISES_PATH,
  createTimelinePromisesGitCache,
  importTimelinePromise,
  listTimelinePromises,
  listTimelinePromisesWithGit,
  listTimelinePromisesWithGitStatus,
  loadPromiseGitInfo,
  parsePromisePieceTrailers,
  readOriginRefFreshnessMs,
  setTimelinePromisePartLinks,
  setTimelinePromisePiece,
  timelinePromisesFile,
  validatePromiseRecord,
} from "../server/timeline-promises.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { commandPromise, parseArgs } from "../cli/vs.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";
import { USER_PROFILES } from "./helpers/route-golden.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_TMP_ROOT = path.join(os.homedir(), ".cache", "vs-test-tmp", "hub-promise-live");
mkdirSync(TEST_TMP_ROOT, { recursive: true });

function makeHome(t) {
  const dir = mkdtempSync(path.join(TEST_TMP_ROOT, "home-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "teams.json"), JSON.stringify({
    teams: [
      { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", hub: true }, { id: "bug-chaser" }] },
      { id: "other", name: "Other", lanes: [{ id: "other", hub: true }] },
    ],
  }));
  writeFileSync(localTokenPath(dir), randomBytes(32).toString("hex") + "\n");
  return dir;
}

function makePromise(overrides = {}) {
  return {
    id: "demo",
    title: "Demo promise",
    detail: "Live checks.",
    order: 1,
    groups: [
      { id: "g1", title: "Core" },
    ],
    parts: [
      {
        id: "alpha",
        title: "Alpha",
        groupId: "g1",
        image: null,
        features: ["Timeline Redux"],
        paths: ["src/alpha.ts"],
        pieces: [
          { id: "a1", text: "Existing tick without evidence", done: true },
          { id: "a2", text: "Open piece", done: false },
        ],
      },
      {
        id: "beta",
        title: "Beta",
        groupId: "g1",
        image: null,
        features: ["Timeline Redux", "One Decide"],
        paths: ["src/beta/"],
        pieces: [
          { id: "b1", text: "Beta open", done: false },
        ],
      },
      {
        id: "gamma",
        title: "Gamma",
        groupId: "g1",
        image: null,
        pieces: [
          { id: "c1", text: "Gamma unlinked", done: false },
        ],
      },
    ],
    ...overrides,
  };
}

function git(cwd, args, envExtra = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...envExtra,
    },
  }).trim();
}

function makeGitRepo(t) {
  const dir = mkdtempSync(path.join(TEST_TMP_ROOT, "repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "-b", "master"]);
  mkdirSync(path.join(dir, "src", "beta"), { recursive: true });
  writeFileSync(path.join(dir, "src", "alpha.ts"), "export const a = 1;\n");
  writeFileSync(path.join(dir, "src", "beta", "view.ts"), "export const b = 1;\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "Initial commit"], {
    GIT_AUTHOR_DATE: "2026-12-20T10:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-20T10:00:00Z",
  });
  const head = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["update-ref", "refs/remotes/origin/master", head]);
  return dir;
}

function mergeBranchCommit(repoDir, { branch, files, message, isoDate }) {
  const master = git(repoDir, ["rev-parse", "master"]);
  git(repoDir, ["checkout", "-b", branch, master]);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoDir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", `Work on ${branch}`], {
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  });
  git(repoDir, ["checkout", "master"]);
  git(repoDir, ["merge", "--no-ff", branch, "-m", message], {
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  });
  const sha = git(repoDir, ["rev-parse", "HEAD"]);
  git(repoDir, ["update-ref", "refs/remotes/origin/master", sha]);
  return sha;
}

function spawnCtx(homeDir) {
  const creates = [];
  const teams = JSON.parse(readFileSync(path.join(homeDir, "teams.json"), "utf8")).teams;
  const backend = {
    createAgent: async (req) => {
      creates.push(req);
      return { id: `rn-${creates.length}`, title: req.config.title };
    },
    sendAgentPrompt: async () => {},
    fetchAgents: async () => ({ entries: [] }),
  };
  const ctx = createContext({
    env: { VIBESQUAD_HOME: homeDir, VS_EXP6_END: "2999-01-01T00:00:00Z" },
    ...verifiedIdentity({ agentId: "rn-lead", team: "vibesquad", lane: "bug-chaser", role: "lead" }, { backend, teams }),
    cwd: "/w",
    teams,
    loadProfiles: async () => USER_PROFILES,
    withBackend: async (_t, fn) => fn(backend),
    findLiveLeads: async () => [],
    writeLog: async () => {},
  });
  return { ctx, creates };
}

test("feature alias match, multi-part sharing, labels.part precedence, wrong team ignored, no title guessing", (t) => {
  const home = makeHome(t);
  importTimelinePromise("vibesquad", makePromise(), { homeDir: home });

  const agents = [
    // Alias for "Timeline Redux" -> matches BOTH alpha and beta!
    {
      id: "rn-feat-alias",
      title: "Unrelated title",
      status: "running",
      labels: { team: "vibesquad", feature: "Timeline shows features" },
    },
    // Alias for "One Decide" -> matches beta only.
    {
      id: "rn-decide",
      title: "Decide polish",
      status: "initializing",
      labels: { team: "vibesquad", feature: "one decide page" },
    },
    // Explicit labels.part wins over labels.feature ("One Decide" would hit beta, NOT gamma).
    {
      id: "rn-part-wins",
      title: "Explicit gamma",
      status: "running",
      labels: { team: "vibesquad", part: "demo/gamma", feature: "One Decide" },
    },
    // Explicit labels.part pointing to unknown part must NOT fall back to labels.feature!
    {
      id: "rn-part-unknown",
      title: "Unknown part",
      status: "running",
      labels: { team: "vibesquad", part: "demo/does-not-exist", feature: "Timeline Redux" },
    },
    // Wrong team must be ignored for both feature and part matching.
    {
      id: "rn-other-team-feat",
      title: "Other team feat",
      status: "running",
      labels: { team: "other", feature: "Timeline Redux" },
    },
    {
      id: "rn-other-team-part",
      title: "Other team part",
      status: "running",
      labels: { team: "other", part: "demo/gamma" },
    },
    // Title matches part name / feature name with no labels.part or labels.feature -> ignored.
    {
      id: "rn-title-only",
      title: "Timeline Redux Alpha demo/alpha",
      status: "running",
      labels: { team: "vibesquad" },
    },
    // Idle agent matching feature -> ignored.
    {
      id: "rn-idle",
      title: "Idle feat",
      status: "idle",
      labels: { team: "vibesquad", feature: "Timeline Redux" },
    },
  ];

  const [demo] = listTimelinePromises("vibesquad", { homeDir: home, agents });
  const byId = Object.fromEntries(demo.parts.map((p) => [p.id, p]));

  assert.deepEqual(byId.alpha.working, [{ agentId: "rn-feat-alias", title: "Unrelated title" }]);
  assert.deepEqual(byId.beta.working, [
    { agentId: "rn-feat-alias", title: "Unrelated title" },
    { agentId: "rn-decide", title: "Decide polish" },
  ]);
  assert.deepEqual(byId.gamma.working, [{ agentId: "rn-part-wins", title: "Explicit gamma" }]);
});

test("spawn_worker validates labels.part without blocking on unknown id, missing store, or corrupt store", async (t) => {
  // 1. Missing store -> still spawns with warning.
  const emptyHome = makeHome(t);
  {
    const { ctx, creates } = spawnCtx(emptyHome);
    const res = await callTool(ctx, "spawn_worker", {
      title: "Missing store worker",
      profile: "Implement",
      prompt: "go",
      labels: { part: "demo/alpha" },
    });
    assert.equal(creates.length, 1);
    assert.equal(creates[0].labels.part, "demo/alpha");
    assert.match(res.warning ?? "", /vs promise list --team vibesquad/);
  }

  // 2. Corrupt store -> still spawns with warning.
  const corruptHome = makeHome(t);
  const corruptFile = timelinePromisesFile("vibesquad", { homeDir: corruptHome });
  mkdirSync(path.dirname(corruptFile), { recursive: true });
  writeFileSync(corruptFile, "{ broken json", "utf8");
  {
    const { ctx, creates } = spawnCtx(corruptHome);
    const res = await callTool(ctx, "spawn_worker", {
      title: "Corrupt store worker",
      profile: "Implement",
      prompt: "go",
      labels: { part: "demo/alpha" },
    });
    assert.equal(creates.length, 1);
    assert.match(res.warning ?? "", /unreadable/i);
    assert.match(res.warning ?? "", /vs promise list --team vibesquad/);
  }

  // 3. Valid store: unknown part warns, valid part has no warning.
  const liveHome = makeHome(t);
  importTimelinePromise("vibesquad", makePromise(), { homeDir: liveHome });
  {
    const { ctx, creates } = spawnCtx(liveHome);
    const badRes = await callTool(ctx, "spawn_worker", {
      title: "Bad part",
      profile: "Implement",
      prompt: "go",
      labels: { part: "demo/nope" },
    });
    assert.equal(creates.length, 1);
    assert.match(badRes.warning ?? "", /Unknown labels\.part "demo\/nope"/);
    assert.match(badRes.warning ?? "", /vs promise list --team vibesquad/);

    const okRes = await callTool(ctx, "spawn_worker", {
      title: "Good part",
      profile: "Implement",
      prompt: "go",
      labels: { part: "demo/alpha", feature: "Demo", doing: "Building the demo feature." },
    });
    assert.equal(creates.length, 2);
    assert.equal(okRes.warning, undefined);
  }
});

test("Promise-Piece trailer ticks piece at read time, path-only merge ticks nothing, manual --open beats older merge", async (t) => {
  const home = makeHome(t);
  const repo = makeGitRepo(t);
  const { file } = importTimelinePromise("vibesquad", makePromise(), { homeDir: home });
  const beforeDisk = readFileSync(file, "utf8");

  // Path-only merge touches src/alpha.ts with NO trailer -> updates lastChange, ticks NOTHING.
  const pathOnlySha = mergeBranchCommit(repo, {
    branch: "feat-path-only",
    files: { "src/alpha.ts": "export const a = 2;\n" },
    message: "Merge feat-path-only: tweak alpha file",
    isoDate: "2026-12-21T10:00:00Z",
  });

  const cache = createTimelinePromisesGitCache();
  let [demo] = await listTimelinePromisesWithGit("vibesquad", { homeDir: home, repoDir: repo, gitCache: cache });
  let alpha = demo.parts.find((p) => p.id === "alpha");
  assert.deepEqual(alpha.lastChange, {
    at: "2026-12-21T10:00:00Z",
    commit: pathOnlySha,
    title: "Merge feat-path-only: tweak alpha file",
  });
  assert.equal(alpha.pieces.find((pc) => pc.id === "a1").done, true);
  assert.equal("evidence" in alpha.pieces.find((pc) => pc.id === "a1"), false, "existing tick keeps no evidence");
  assert.equal(alpha.pieces.find((pc) => pc.id === "a2").done, false, "path-only merge must not tick a2");
  assert.equal(alpha.ready, false);

  // Merge with Promise-Piece trailer for demo/alpha/a2 plus an unknown id (ignored).
  const tickSha1 = mergeBranchCommit(repo, {
    branch: "feat-tick-a2",
    files: { "src/other.ts": "export const o = 1;\n" },
    message: "Merge feat-tick-a2: finish a2\n\nPromise-Piece: demo/alpha/a2\nPromise-Piece: demo/nope/missing\nPromise-Piece: malformed",
    isoDate: "2026-12-22T10:00:00Z",
  });

  [demo] = await listTimelinePromisesWithGit("vibesquad", { homeDir: home, repoDir: repo, gitCache: cache });
  alpha = demo.parts.find((p) => p.id === "alpha");
  assert.equal(alpha.pieces.find((pc) => pc.id === "a2").done, true);
  assert.deepEqual(alpha.pieces.find((pc) => pc.id === "a2").evidence, {
    kind: "merge",
    commit: tickSha1,
    at: "2026-12-22T10:00:00Z",
  });
  assert.equal(alpha.ready, true);
  assert.equal(readFileSync(file, "utf8"), beforeDisk, "applying trailers at read time must not write the store");

  // Later manual --open beats older merge M1, and M1 never re-ticks it on subsequent reads.
  setTimelinePromisePiece("vibesquad", "demo", "alpha", "a2", false, {
    homeDir: home,
    now: () => "2026-12-22T12:00:00.000Z",
  });
  [demo] = await listTimelinePromisesWithGit("vibesquad", { homeDir: home, repoDir: repo, gitCache: cache });
  alpha = demo.parts.find((p) => p.id === "alpha");
  assert.equal(alpha.pieces.find((pc) => pc.id === "a2").done, false);
  assert.deepEqual(alpha.pieces.find((pc) => pc.id === "a2").evidence, {
    kind: "manual",
    at: "2026-12-22T12:00:00.000Z",
  });
  assert.equal(alpha.ready, false);

  // Re-reading again still keeps it open.
  [demo] = await listTimelinePromisesWithGit("vibesquad", { homeDir: home, repoDir: repo, gitCache: cache });
  assert.equal(demo.parts.find((p) => p.id === "alpha").pieces.find((pc) => pc.id === "a2").done, false);

  // A strictly newer merge M2 ticks it again!
  const tickSha2 = mergeBranchCommit(repo, {
    branch: "feat-retick-a2",
    files: { "src/alpha.ts": "export const a = 3;\n" },
    message: "Merge feat-retick-a2: really finish a2\n\nPromise-Piece: demo/alpha/a2",
    isoDate: "2026-12-23T10:00:00Z",
  });
  [demo] = await listTimelinePromisesWithGit("vibesquad", { homeDir: home, repoDir: repo, gitCache: cache });
  alpha = demo.parts.find((p) => p.id === "alpha");
  assert.equal(alpha.pieces.find((pc) => pc.id === "a2").done, true);
  assert.deepEqual(alpha.pieces.find((pc) => pc.id === "a2").evidence, {
    kind: "merge",
    commit: tickSha2,
    at: "2026-12-23T10:00:00Z",
  });
  assert.equal(alpha.ready, true);
});

test("git cache avoids rerunning git for same origin/master SHA; git failure omits lastChange and still answers 200", async (t) => {
  const home = makeHome(t);
  const repo = makeGitRepo(t);
  importTimelinePromise("vibesquad", makePromise(), { homeDir: home });

  let gitCalls = 0;
  const fakeSha = "1".repeat(40);
  const cache = createTimelinePromisesGitCache();
  const gitFn = async (_cwd, args) => {
    gitCalls++;
    if (args.includes("--merges")) {
      return `\x1e${fakeSha}\x1f2026-12-24T01:00:00Z\x1fdemo/beta/b1\x1f`;
    }
    if (args.some((a) => a.includes("src/alpha.ts"))) {
      return `${fakeSha}\x002026-12-24T02:00:00Z\x00Merge alpha update\n`;
    }
    return "";
  };

  // First call hits git once for merges + once per unique path-set (alpha + beta = 3 total).
  await listTimelinePromisesWithGit("vibesquad", { homeDir: home, repoDir: repo, gitFn, gitCache: cache });
  assert.equal(gitCalls, 3);

  // Second call on same origin/master SHA runs 0 git commands.
  const second = await listTimelinePromisesWithGit("vibesquad", { homeDir: home, repoDir: repo, gitFn, gitCache: cache });
  assert.equal(gitCalls, 3, "cache must avoid rerunning git on same origin/master");
  assert.equal(second[0].parts.find((p) => p.id === "alpha").lastChange.commit, fakeSha);
  assert.equal(second[0].parts.find((p) => p.id === "beta").lastChange, undefined);
  assert.equal(second[0].parts.find((p) => p.id === "beta").pieces[0].done, true);

  // API still returns 200 without lastChange when git fails.
  const failCache = createTimelinePromisesGitCache();
  const api = createVibesquadMiddleware(repo, {
    homeDir: home,
    backend: { listAgents: async () => [] },
    gitCache: failCache,
    gitFn: async () => { throw new Error("git boom"); },
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const res = await fetch(`http://127.0.0.1:${server.address().port}${TIMELINE_PROMISES_PATH}?team=vibesquad`, {
    headers: { "x-vibesquad-token": getLocalToken() },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  const alpha = body.promises[0].parts.find((p) => p.id === "alpha");
  assert.equal("lastChange" in alpha, false, "lastChange must be omitted when git fails");
  assert.equal(alpha.pieces.find((pc) => pc.id === "a1").done, true, "stored tick preserved");
});

test("old store without features/paths/evidence loads unchanged; validation rejects bad new fields", (t) => {
  const home = makeHome(t);
  const file = timelinePromisesFile("vibesquad", { homeDir: home });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    promises: [{
      id: "old",
      title: "Old promise",
      detail: "Pre-live format.",
      order: 1,
      groups: [{ id: "g1", title: "G1" }],
      parts: [{
        id: "p1",
        title: "P1",
        groupId: "g1",
        image: null,
        pieces: [{ id: "x1", text: "Done before", done: true }],
      }],
      updatedAt: "2026-12-24T00:00:00.000Z",
    }],
  }, null, 2));

  const [loaded] = listTimelinePromises("vibesquad", { homeDir: home, agents: [] });
  const part = loaded.parts[0];
  assert.deepEqual(Object.keys(part).sort(), ["groupId", "id", "image", "pieces", "ready", "title", "working"]);
  assert.deepEqual(part.pieces[0], { id: "x1", text: "Done before", done: true });

  // Validation rejects bad features, paths, evidence.
  assert.throws(() => validatePromiseRecord(makePromise({
    parts: [{ id: "p1", title: "P1", groupId: "g1", image: null, features: "nope", pieces: [] }],
  })), /features/);
  assert.throws(() => validatePromiseRecord(makePromise({
    parts: [{ id: "p1", title: "P1", groupId: "g1", image: null, paths: ["/abs/path"], pieces: [] }],
  })), /relative/);
  assert.throws(() => validatePromiseRecord(makePromise({
    parts: [{ id: "p1", title: "P1", groupId: "g1", image: null, paths: ["src/../secret"], pieces: [] }],
  })), /\.\./);
  assert.throws(() => validatePromiseRecord(makePromise({
    parts: [{ id: "p1", title: "P1", groupId: "g1", image: null, pieces: [{ id: "x", text: "t", done: true, evidence: { kind: "guess", at: "2026-12-24T00:00:00Z" } }] }],
  })), /evidence\.kind/);
  assert.throws(() => validatePromiseRecord(makePromise({
    parts: [{ id: "p1", title: "P1", groupId: "g1", image: null, pieces: [{ id: "x", text: "t", done: true, evidence: { kind: "merge", commit: "not-a-sha", at: "2026-12-24T00:00:00Z" } }] }],
  })), /commit/);
});

test("CLI vs promise part sets/clears links, vs promise list shows links/evidence/working/lastChange, and re-import preserves them", async (t) => {
  const helpRun = spawnSync(process.execPath, [path.join(REPO_ROOT, "cli", "vs.mjs"), "--help"], { encoding: "utf8" });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /vs promise part/);

  const home = makeHome(t);
  const teams = JSON.parse(readFileSync(path.join(home, "teams.json"), "utf8")).teams;
  const repo = makeGitRepo(t);
  const seed = makePromise({
    parts: [
      { id: "alpha", title: "Alpha", groupId: "g1", image: null, pieces: [{ id: "a1", text: "First", done: false }] },
    ],
  });
  const seedFile = path.join(home, "seed.json");
  writeFileSync(seedFile, JSON.stringify(seed, null, 2));

  const runCli = async (extraOpts, ...args) => {
    const flags = parseArgs(["promise", ...args]);
    flags._.shift();
    let stdout = "";
    await commandPromise(flags, { env: { VIBESQUAD_HOME: home }, teams, out: (s) => { stdout += s; }, ...extraOpts });
    return stdout;
  };

  await runCli({}, "import", seedFile, "--team", "vibesquad");
  const partOut = await runCli({}, "part", "demo/alpha", "--features", "Timeline Redux, One Decide", "--paths", "src/alpha.ts", "--team", "vibesquad");
  assert.match(partOut, /features: Timeline Redux, One Decide; paths: src\/alpha\.ts/);

  await runCli({}, "piece", "demo/alpha/a1", "--done", "--team", "vibesquad");

  // Re-import seed without links/done -> preserves links and evidence!
  await runCli({}, "import", seedFile, "--team", "vibesquad");
  const listOut = await runCli({
    repoDir: repo,
    agents: [{ id: "rn-w1", title: "Alpha worker", status: "running", labels: { team: "vibesquad", feature: "Timeline shows features" } }],
  }, "list", "--team", "vibesquad");
  assert.match(listOut, /features: Timeline Redux, One Decide/);
  assert.match(listOut, /paths: src\/alpha\.ts/);
  assert.match(listOut, /last: [0-9a-f]{9} 2026-12-20T10:00:00Z Initial commit/);
  assert.match(listOut, /working: Alpha worker \(rn-w1\)/);
  assert.match(listOut, /\[x\] a1: First \(manual /);

  // Clearing features keeps paths untouched.
  await runCli({}, "part", "demo/alpha", "--features", "", "--team", "vibesquad");
  const afterClear = JSON.parse(await runCli({ repoDir: repo }, "list", "--team", "vibesquad", "--json"));
  assert.equal("features" in afterClear.promises[0].parts[0], false);
  assert.deepEqual(afterClear.promises[0].parts[0].paths, ["src/alpha.ts"]);

  // parsePromisePieceTrailers handles comma-separated and ignores malformed.
  const parsed = parsePromisePieceTrailers(`\x1e${"a".repeat(40)}\x1f2026-12-25T00:00:00Z\x1fa/b/c, bad, x/y/z\x1f`);
  assert.deepEqual([...parsed.keys()], ["a/b/c", "x/y/z"]);

  // Direct helper error when neither flag given.
  assert.throws(() => setTimelinePromisePartLinks("vibesquad", "demo", "alpha", {}, { homeDir: home }), /at least one/);
});

test("prefix paths match exact file, dir contents, and filename prefix literally against a real git repo", async (t) => {
  const home = makeHome(t);
  const repo = mkdtempSync(path.join(TEST_TMP_ROOT, "repo-prefix-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ["init", "-b", "master"]);
  const commitLiteral = (rel, message, isoDate) => {
    const full = path.join(repo, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, `${message}\n`);
    git(repo, ["add", "--", `:(literal)${rel}`]);
    git(repo, ["commit", "-m", message], {
      GIT_AUTHOR_DATE: isoDate,
      GIT_COMMITTER_DATE: isoDate,
    });
  };
  commitLiteral("src/TimelinePromiseViews.tsx", "prefix-file", "2026-12-21T10:00:00Z");
  commitLiteral("src/Timeline/sub/deep.ts", "dir-deep", "2026-12-21T11:00:00Z");
  commitLiteral("src/TimelineFoo/other.ts", "prefix-dir", "2026-12-21T12:00:00Z");
  commitLiteral("src/exact.ts", "exact-file", "2026-12-21T13:00:00Z");
  commitLiteral("src/star*file.ts", "literal-star", "2026-12-21T14:00:00Z");
  commitLiteral("src/starXYZfile.ts", "decoy-star", "2026-12-21T15:00:00Z");
  commitLiteral("src/a[1]/x.ts", "literal-bracket", "2026-12-21T16:00:00Z");
  commitLiteral("src/a1/y.ts", "decoy-bracket", "2026-12-21T17:00:00Z");
  commitLiteral("src/q?file.ts", "literal-q", "2026-12-21T18:00:00Z");
  commitLiteral("src/qXfile.ts", "decoy-q", "2026-12-21T19:00:00Z");
  commitLiteral(":(exclude)src/a1/y.ts", "literal-magic", "2026-12-21T20:00:00Z");
  commitLiteral(":colon.ts", "literal-colon", "2026-12-21T21:00:00Z");
  const head = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/master", head]);

  importTimelinePromise("vibesquad", makePromise({
    id: "paths",
    title: "Path matching",
    parts: [
      { id: "prefix", title: "Prefix", groupId: "g1", image: null, paths: ["src/Timeline"], pieces: [] },
      { id: "dir", title: "Dir", groupId: "g1", image: null, paths: ["src/Timeline/"], pieces: [] },
      { id: "exact", title: "Exact", groupId: "g1", image: null, paths: ["src/exact.ts"], pieces: [] },
      { id: "glob-star-absent", title: "Glob star", groupId: "g1", image: null, paths: ["src/Timeline*"], pieces: [] },
      { id: "literal-star", title: "Literal star", groupId: "g1", image: null, paths: ["src/star*"], pieces: [] },
      { id: "literal-bracket", title: "Literal bracket", groupId: "g1", image: null, paths: ["src/a[1]"], pieces: [] },
      { id: "literal-q", title: "Literal q", groupId: "g1", image: null, paths: ["src/q?"], pieces: [] },
      { id: "literal-magic", title: "Literal magic", groupId: "g1", image: null, paths: [":(exclude)src/a1/y.ts"], pieces: [] },
      { id: "literal-colon", title: "Literal colon", groupId: "g1", image: null, paths: [":colon"], pieces: [] },
    ],
  }), { homeDir: home });

  const [loaded] = await listTimelinePromisesWithGit("vibesquad", {
    homeDir: home,
    repoDir: repo,
    gitCache: createTimelinePromisesGitCache(),
  });
  const byId = Object.fromEntries(loaded.parts.map((p) => [p.id, p]));
  assert.equal(byId.prefix.lastChange?.title, "prefix-dir");
  assert.equal(byId.dir.lastChange?.title, "dir-deep");
  assert.equal(byId.exact.lastChange?.title, "exact-file");
  assert.equal(byId["glob-star-absent"].lastChange, undefined, "glob * in stored path must not match src/Timeline*");
  assert.equal(byId["literal-star"].lastChange?.title, "literal-star");
  assert.equal(byId["literal-bracket"].lastChange?.title, "literal-bracket");
  assert.equal(byId["literal-q"].lastChange?.title, "literal-q");
  assert.equal(byId["literal-magic"].lastChange?.title, "literal-magic");
  assert.equal(byId["literal-colon"].lastChange?.title, "literal-colon");

  // Also confirm a filename-only prefix commit (without TimelineFoo) matches src/Timeline.
  const singleRepo = mkdtempSync(path.join(TEST_TMP_ROOT, "repo-prefix-file-"));
  t.after(() => rmSync(singleRepo, { recursive: true, force: true }));
  git(singleRepo, ["init", "-b", "master"]);
  mkdirSync(path.join(singleRepo, "src"), { recursive: true });
  writeFileSync(path.join(singleRepo, "src", "TimelinePromiseViews.tsx"), "export {};\n");
  git(singleRepo, ["add", "."]);
  git(singleRepo, ["commit", "-m", "only-prefix-file"], {
    GIT_AUTHOR_DATE: "2026-12-22T10:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-22T10:00:00Z",
  });
  git(singleRepo, ["update-ref", "refs/remotes/origin/master", git(singleRepo, ["rev-parse", "HEAD"])]);
  const [single] = await listTimelinePromisesWithGit("vibesquad", {
    homeDir: home,
    repoDir: singleRepo,
    gitCache: createTimelinePromisesGitCache(),
  });
  assert.equal(single.parts.find((p) => p.id === "prefix").lastChange?.title, "only-prefix-file");
  assert.equal(single.parts.find((p) => p.id === "dir").lastChange, undefined);
});

test("handleTimelinePromises resolves requested team repo when rootDir is not a git repo and flags unavailable workers", async (t) => {
  const sandbox = mkdtempSync(path.join(TEST_TMP_ROOT, "runtime-box-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const runtimeDir = path.join(sandbox, "runtime");
  const projA = path.join(sandbox, "ProjectA");
  const projB = path.join(sandbox, "ProjectB");
  const home = path.join(sandbox, "home");
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(localTokenPath(home), randomBytes(32).toString("hex") + "\n");

  const initProjectRepo = (dir, rel, msg, isoDate) => {
    git(dir, ["init", "-b", "master"]);
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, "init\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "init"], {
      GIT_AUTHOR_DATE: "2026-12-20T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-20T10:00:00Z",
    });
    const sha = mergeBranchCommit(dir, {
      branch: "feat-live",
      files: { [rel]: "updated\n" },
      message: msg,
      isoDate,
    });
    return sha;
  };

  const shaA = initProjectRepo(projA, "src/TimelinePromiseViews.tsx", "Merge feat-live: ProjectA timeline (@hub idea-1)", "2026-12-24T12:00:00Z");
  const shaB = initProjectRepo(projB, "src/TimelinePromiseViews.tsx", "Merge feat-live: ProjectB timeline (@hub idea-2)", "2026-12-24T13:00:00Z");

  writeFileSync(path.join(home, "teams.json"), JSON.stringify({
    teams: [
      { id: "vibesquad", name: "VibeSquad", paths: ["ProjectA"], lanes: [{ id: "hub", hub: true }] },
      { id: "other", name: "Other", paths: ["ProjectB"], lanes: [{ id: "hub", hub: true }] },
      { id: "unlinked", name: "Unlinked", paths: [], lanes: [{ id: "hub", hub: true }] },
    ],
  }));

  const makeTeamPromise = () => makePromise({
    id: "p1",
    title: "Live check",
    parts: [
      { id: "tl", title: "Timeline", groupId: "g1", image: null, paths: ["src/Timeline"], pieces: [] },
    ],
  });
  importTimelinePromise("vibesquad", makeTeamPromise(), { homeDir: home });
  importTimelinePromise("other", makeTeamPromise(), { homeDir: home });
  importTimelinePromise("unlinked", makeTeamPromise(), { homeDir: home });

  let failAgents = false;
  const api = createVibesquadMiddleware(runtimeDir, {
    homeDir: home,
    gitCache: createTimelinePromisesGitCache(),
    backend: {
      listAgents: async () => {
        if (failAgents) throw new Error("runner down");
        return [];
      },
    },
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { "x-vibesquad-token": getLocalToken() };

  // vibesquad resolves ProjectA (never ProjectB) even though runtimeDir has no .git.
  const resA = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`, { headers });
  assert.equal(resA.status, 200);
  const bodyA = await resA.json();
  assert.equal(bodyA.workingUnavailable, undefined);
  assert.deepEqual(bodyA.promises[0].parts[0].lastChange, {
    at: "2026-12-24T12:00:00Z",
    commit: shaA,
    title: "Merge feat-live: ProjectA timeline (@hub idea-1)",
  });

  // other resolves ProjectB.
  const resB = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=other`, { headers });
  assert.equal(resB.status, 200);
  const bodyB = await resB.json();
  assert.equal(bodyB.promises[0].parts[0].lastChange.commit, shaB);

  // unlinked team gets 200 without lastChange (never falls back to ProjectA/ProjectB).
  const resU = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=unlinked`, { headers });
  assert.equal(resU.status, 200);
  const bodyU = await resU.json();
  assert.equal("lastChange" in bodyU.promises[0].parts[0], false);

  // Backend listAgents failure sets workingUnavailable: true instead of looking like nobody working.
  failAgents = true;
  const resFail = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`, { headers });
  assert.equal(resFail.status, 200);
  const bodyFail = await resFail.json();
  assert.equal(bodyFail.workingUnavailable, true);
  assert.equal(bodyFail.promises[0].parts[0].lastChange.commit, shaA);
});

test("re-import preserves manual reopen evidence (in-place and moved) against older merge trailers, and drops opposite-state evidence", async (t) => {
  const home = makeHome(t);
  const repo = makeGitRepo(t);
  const cache = createTimelinePromisesGitCache();

  // 1. Import promise with two open pieces (a2 in alpha, b1 in beta).
  importTimelinePromise("vibesquad", makePromise(), { homeDir: home });

  // 2. Older merges tick demo/alpha/a2 and demo/beta/b1 via Promise-Piece trailers.
  mergeBranchCommit(repo, {
    branch: "feat-old-merge-a2",
    files: { "src/alpha.ts": "export const a = 10;\n" },
    message: "Merge feat-old-merge-a2: finish a2\n\nPromise-Piece: demo/alpha/a2\nPromise-Piece: demo/beta/b1\nPromise-Piece: demo/gamma/b1",
    isoDate: "2026-12-22T10:00:00Z",
  });

  let [demo] = await listTimelinePromisesWithGit("vibesquad", { homeDir: home, repoDir: repo, gitCache: cache });
  assert.equal(demo.parts.find((p) => p.id === "alpha").pieces.find((pc) => pc.id === "a2").done, true);
  assert.equal(demo.parts.find((p) => p.id === "beta").pieces.find((pc) => pc.id === "b1").done, true);

  // 3. Reopen both pieces by hand after the merge timestamp.
  const reopenAt = "2026-12-22T12:00:00.000Z";
  setTimelinePromisePiece("vibesquad", "demo", "alpha", "a2", false, { homeDir: home, now: () => reopenAt });
  setTimelinePromisePiece("vibesquad", "demo", "beta", "b1", false, { homeDir: home, now: () => reopenAt });
  // Also reopen a1 by hand so we can test incoming done:true flipping it without carrying stale done:false evidence.
  setTimelinePromisePiece("vibesquad", "demo", "alpha", "a1", false, { homeDir: home, now: () => reopenAt });

  // 4. Re-import:
  //    - a2 stays in alpha with done:false (no incoming evidence) -> keeps manual reopen evidence, stays open!
  //    - b1 moves from beta -> gamma with done:false (no incoming evidence) -> keeps manual reopen evidence, stays open!
  //    - a1 stays in alpha with done:true (no incoming evidence) -> import flipped done, must NOT attach done:false manual evidence!
  const reimport = makePromise();
  reimport.parts[0].pieces = [
    { id: "a1", text: "Flipped done by import", done: true },
    { id: "a2", text: "Open piece", done: false },
  ];
  reimport.parts[1].pieces = [];
  reimport.parts[2].pieces = [
    { id: "c1", text: "Gamma unlinked", done: false },
    { id: "b1", text: "Beta open moved to gamma", done: false },
  ];
  const merged = importTimelinePromise("vibesquad", reimport, { homeDir: home });
  assert.equal(merged.merged, true);

  const storedA1 = merged.promise.parts.find((p) => p.id === "alpha").pieces.find((pc) => pc.id === "a1");
  assert.equal(storedA1.done, true);
  assert.equal("evidence" in storedA1, false, "import flipping done:false->true must not attach stale manual reopen evidence");

  const storedA2 = merged.promise.parts.find((p) => p.id === "alpha").pieces.find((pc) => pc.id === "a2");
  assert.equal(storedA2.done, false);
  assert.deepEqual(storedA2.evidence, { kind: "manual", at: reopenAt });

  const storedB1 = merged.promise.parts.find((p) => p.id === "gamma").pieces.find((pc) => pc.id === "b1");
  assert.equal(storedB1.done, false);
  assert.deepEqual(storedB1.evidence, { kind: "manual", at: reopenAt });

  // 5. Read with git trailers present: both a2 and moved b1 MUST stay open despite the older merge trailers!
  [demo] = await listTimelinePromisesWithGit("vibesquad", { homeDir: home, repoDir: repo, gitCache: cache });
  const projA2 = demo.parts.find((p) => p.id === "alpha").pieces.find((pc) => pc.id === "a2");
  const projB1 = demo.parts.find((p) => p.id === "gamma").pieces.find((pc) => pc.id === "b1");
  assert.equal(projA2.done, false, "in-place reopened piece must stay open after re-import");
  assert.deepEqual(projA2.evidence, { kind: "manual", at: reopenAt });
  assert.equal(projB1.done, false, "moved reopened piece must stay open after re-import");
  assert.deepEqual(projB1.evidence, { kind: "manual", at: reopenAt });

  // 6. Done piece with manual evidence moved to another part with incoming done:false keeps done:true AND its evidence!
  setTimelinePromisePiece("vibesquad", "demo", "gamma", "c1", true, { homeDir: home, now: () => "2026-12-23T09:00:00.000Z" });
  const moveDone = makePromise();
  moveDone.parts[0].pieces.push({ id: "c1", text: "Gamma done moved to alpha", done: false });
  moveDone.parts[2].pieces = [{ id: "b1", text: "Beta open moved to gamma", done: false }];
  const merged2 = importTimelinePromise("vibesquad", moveDone, { homeDir: home });
  const storedC1 = merged2.promise.parts.find((p) => p.id === "alpha").pieces.find((pc) => pc.id === "c1");
  assert.equal(storedC1.done, true);
  assert.deepEqual(storedC1.evidence, { kind: "manual", at: "2026-12-23T09:00:00.000Z" });
});

test("idea-3723: git failure keeps last good mergeTicks and lastChange marked stale, including across SHA advance and null ref", async (t) => {
  const repo = makeGitRepo(t);
  const promises = [makePromise()];
  const cache = createTimelinePromisesGitCache();
  const sha1 = "a".repeat(40);
  const sha2 = "b".repeat(40);
  let refSha = sha1;
  let clock = Date.parse("2026-12-25T05:00:00.000Z");
  const initialMs = clock - 60_000;
  let failGit = false;

  const gitFn = async (_cwd, args) => {
    if (failGit) return null;
    if (args.includes("--merges")) {
      return `\x1e${sha1}\x1f2026-12-25T04:50:00Z\x1fdemo/beta/b1\x1f`;
    }
    if (args.some((a) => a.includes("src/alpha.ts"))) {
      return `${sha1}\x002026-12-25T04:55:00Z\x00Merge alpha: good\n`;
    }
    return "";
  };

  // Initial good read -> fresh (gitStatus is null).
  const first = await loadPromiseGitInfo(repo, promises, {
    gitFn,
    gitCache: cache,
    now: () => clock,
    readRefShaFn: () => refSha,
    readRefFreshnessMsFn: () => initialMs,
    hasOriginRemoteFn: () => false,
  });
  assert.equal(first.gitStatus, null);
  assert.equal(first.mergeTicks.get("demo/beta/b1")?.commit, sha1);
  assert.equal(first.lastChangeByPathKey.get("src/alpha.ts")?.commit, sha1);

  // Advance origin/master to sha2, then fail git -> must keep sha1 evidence and mark stale!
  const goodAtIso = new Date(clock).toISOString();
  clock += 10_000;
  refSha = sha2;
  failGit = true;
  const failed = await loadPromiseGitInfo(repo, promises, {
    gitFn,
    gitCache: cache,
    now: () => clock,
    readRefShaFn: () => refSha,
    readRefFreshnessMsFn: () => clock - 1_000,
    hasOriginRemoteFn: () => false,
  });
  assert.equal(failed.mergeTicks.get("demo/beta/b1")?.commit, sha1, "must keep last good mergeTicks on git failure");
  assert.equal(failed.lastChangeByPathKey.get("src/alpha.ts")?.commit, sha1, "must keep last good lastChange on git failure");
  assert.equal(failed.gitStatus?.stale, true);
  assert.equal(failed.gitStatus?.reason, "git-failed");
  assert.equal(failed.gitStatus?.asOf, goodAtIso);

  // Even if readRefSha temporarily returns null, keep last good evidence marked git-failed!
  refSha = null;
  const nullRef = await loadPromiseGitInfo(repo, promises, {
    gitFn,
    gitCache: cache,
    now: () => clock + 1_000,
    readRefShaFn: () => refSha,
    readRefFreshnessMsFn: () => clock,
    hasOriginRemoteFn: () => false,
  });
  assert.equal(nullRef.mergeTicks.get("demo/beta/b1")?.commit, sha1);
  assert.equal(nullRef.lastChangeByPathKey.get("src/alpha.ts")?.commit, sha1);
  assert.equal(nullRef.gitStatus?.stale, true);
  assert.equal(nullRef.gitStatus?.reason, "git-failed");
  assert.equal(nullRef.gitStatus?.asOf, goodAtIso);

  // After retry window passes and git recovers, stale flag clears.
  refSha = sha2;
  failGit = false;
  clock += 31_000;
  const recovered = await loadPromiseGitInfo(repo, promises, {
    gitFn,
    gitCache: cache,
    now: () => clock,
    readRefShaFn: () => refSha,
    readRefFreshnessMsFn: () => clock - 1_000,
    hasOriginRemoteFn: () => false,
  });
  assert.equal(recovered.gitStatus, null);
  assert.equal(recovered.mergeTicks.get("demo/beta/b1")?.commit, sha1);
});

test("idea-3723: background fetch is non-blocking, single-flight, rate-limited, and marks stale/fetch-failed honestly", async (t) => {
  const repo = makeGitRepo(t);
  const promises = [makePromise()];
  const cache = createTimelinePromisesGitCache();
  const sha = "c".repeat(40);
  let clock = Date.parse("2026-12-25T06:00:00.000Z");
  const oldRefMs = clock - GIT_STALE_AFTER_MS - 60_000;
  let fetchCalls = 0;
  let resolveFetch;
  let fetchResult = true;

  const gitFn = async (_cwd, args) => {
    if (args.includes("--merges")) return `\x1e${sha}\x1f2026-12-25T05:00:00Z\x1fdemo/beta/b1\x1f`;
    return "";
  };
  const fetchFn = () => {
    fetchCalls++;
    return new Promise((res) => { resolveFetch = res; });
  };

  // First read starts background fetch without blocking and reports stale ref immediately.
  const opts = {
    gitFn,
    gitCache: cache,
    now: () => clock,
    fetchFn,
    readRefShaFn: () => sha,
    readRefFreshnessMsFn: () => oldRefMs,
    hasOriginRemoteFn: () => true,
  };
  const r1 = await loadPromiseGitInfo(repo, promises, opts);
  assert.equal(fetchCalls, 1);
  assert.equal(r1.gitStatus?.stale, true);
  assert.equal(r1.gitStatus?.reason, "stale");
  assert.equal(r1.gitStatus?.asOf, new Date(oldRefMs).toISOString());

  // Concurrent second read while fetch is in flight does NOT start a second fetch.
  await loadPromiseGitInfo(repo, promises, opts);
  assert.equal(fetchCalls, 1);

  // Resolve fetch ok -> next read is fresh even though origin/master SHA and oldRefMs didn't move.
  resolveFetch(fetchResult);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const r2 = await loadPromiseGitInfo(repo, promises, { ...opts, now: () => clock + 1_000 });
  assert.equal(fetchCalls, 1, "rate-limited within GIT_FETCH_MIN_INTERVAL_MS");
  assert.equal(r2.gitStatus, null, "successful fetch keeps status fresh");

  // After interval elapses, next view triggers a fetch; if it fails, mark fetch-failed with last good asOf.
  const lastOkIso = new Date(clock).toISOString();
  clock += GIT_FETCH_MIN_INTERVAL_MS + 1;
  fetchResult = false;
  const r3 = await loadPromiseGitInfo(repo, promises, opts);
  assert.equal(fetchCalls, 2);
  assert.equal(r3.gitStatus, null, "still within GIT_STALE_AFTER_MS while fetch is in flight");
  resolveFetch(fetchResult);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const r4 = await loadPromiseGitInfo(repo, promises, { ...opts, now: () => clock + 1_000 });
  assert.equal(r4.gitStatus?.stale, true);
  assert.equal(r4.gitStatus?.reason, "fetch-failed");
  assert.equal(r4.gitStatus?.asOf, lastOkIso);
});

test("idea-3723: API omits gitStatus when fresh and sends it when stale; default fetch leaves working tree untouched", async (t) => {
  const home = makeHome(t);
  const root = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), "tlp-remote-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, "origin.git");
  const work = path.join(root, "work");
  const other = path.join(root, "other");
  mkdirSync(bare, { recursive: true });
  execFileSync("git", ["init", "--bare", "-b", "master", bare], { stdio: "ignore" });
  execFileSync("git", ["clone", bare, work], { stdio: "ignore" });
  execFileSync("git", ["-C", work, "config", "user.email", "t@example.com"]);
  execFileSync("git", ["-C", work, "config", "user.name", "Test"]);
  writeFileSync(path.join(work, "src.txt"), "v1\n");
  execFileSync("git", ["-C", work, "add", "."]);
  execFileSync("git", ["-C", work, "commit", "-m", "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", work, "push", "-u", "origin", "master"], { stdio: "ignore" });
  const initialLocalSha = execFileSync("git", ["-C", work, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  // Dirty working tree file in work must stay untouched by background fetch.
  writeFileSync(path.join(work, "src.txt"), "dirty\n");

  // Push a new commit from another clone to origin/master.
  execFileSync("git", ["clone", bare, other], { stdio: "ignore" });
  execFileSync("git", ["-C", other, "config", "user.email", "t@example.com"]);
  execFileSync("git", ["-C", other, "config", "user.name", "Test"]);
  writeFileSync(path.join(other, "src.txt"), "v2\n");
  execFileSync("git", ["-C", other, "add", "."]);
  execFileSync("git", ["-C", other, "commit", "-m", "remote-v2"], { stdio: "ignore" });
  execFileSync("git", ["-C", other, "push", "origin", "master"], { stdio: "ignore" });
  const remoteSha = execFileSync("git", ["-C", other, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  importTimelinePromise("vibesquad", makePromise(), { homeDir: home });
  const cache = createTimelinePromisesGitCache();
  const res = await listTimelinePromisesWithGitStatus("vibesquad", {
    homeDir: home,
    repoDir: work,
    gitCache: cache,
    backgroundFetch: true,
    staleAfterMs: GIT_STALE_AFTER_MS,
  });
  assert.equal(res.gitStatus, null, "fresh ref omits gitStatus");
  const entry = cache.get(path.resolve(work));
  assert.ok(entry?.fetchInFlight, "background fetch started for repo with origin remote");
  await entry.fetchInFlight;

  const updatedOriginSha = execFileSync("git", ["-C", work, "rev-parse", "refs/remotes/origin/master"], { encoding: "utf8" }).trim();
  const localShaAfter = execFileSync("git", ["-C", work, "rev-parse", "refs/heads/master"], { encoding: "utf8" }).trim();
  assert.equal(updatedOriginSha, remoteSha, "origin/master moved to remote tip");
  assert.equal(localShaAfter, initialLocalSha, "local master branch must not move");
  assert.equal(readFileSync(path.join(work, "src.txt"), "utf8"), "dirty\n", "working tree must not be touched");
  assert.ok(readOriginRefFreshnessMs(work, remoteSha) !== null, "FETCH_HEAD records origin/master freshness");

  // HTTP endpoint omits gitStatus when fresh and includes gitStatus when stale.
  let clock = Date.now();
  const api = createVibesquadMiddleware(work, {
    homeDir: home,
    repoDir: work,
    gitCache: cache,
    gitNow: () => clock,
    gitStaleAfterMs: GIT_STALE_AFTER_MS,
    backend: { listAgents: async () => [] },
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { "x-vibesquad-token": getLocalToken() };

  const freshRes = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`, { headers });
  assert.equal(freshRes.status, 200);
  const freshBody = await freshRes.json();
  assert.equal("gitStatus" in freshBody, false, "HTTP response omits gitStatus when fresh");

  clock += GIT_STALE_AFTER_MS + 60_000;
  const staleRes = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`, { headers });
  assert.equal(staleRes.status, 200);
  const staleBody = await staleRes.json();
  assert.equal(staleBody.gitStatus?.stale, true, "HTTP response includes gitStatus when stale");
  assert.equal(typeof staleBody.gitStatus?.asOf, "string");
  if (entry.fetchInFlight) await entry.fetchInFlight;
});

test("idea-3724 (1): loadPromiseGitInfo triggers background fetch even when refs/remotes/origin/master is missing", async (t) => {
  const repo = makeGitRepo(t);
  const promises = [makePromise()];
  const cache = createTimelinePromisesGitCache();
  let fetchCalls = 0;
  let resolveFetch;
  const fetchFn = () => {
    fetchCalls++;
    return new Promise((res) => { resolveFetch = res; });
  };

  let refSha = null;
  const clock = Date.parse("2026-12-26T10:00:00.000Z");
  const r1 = await loadPromiseGitInfo(repo, promises, {
    gitFn: async () => "",
    gitCache: cache,
    now: () => clock,
    fetchFn,
    readRefShaFn: () => refSha,
    readRefFreshnessMsFn: () => null,
    hasOriginRemoteFn: () => true,
  });
  assert.equal(fetchCalls, 1, "missing origin/master must still trigger background fetch");
  assert.equal(r1.mergeTicks.size, 0);
  assert.equal(r1.lastChangeByPathKey.size, 0);

  // Concurrent read while fetch is in flight does not start a duplicate fetch.
  await loadPromiseGitInfo(repo, promises, {
    gitFn: async () => "",
    gitCache: cache,
    now: () => clock,
    fetchFn,
    readRefShaFn: () => refSha,
    readRefFreshnessMsFn: () => null,
    hasOriginRemoteFn: () => true,
  });
  assert.equal(fetchCalls, 1);

  resolveFetch(true);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Once the fetch populates origin/master, the next read loads commits and is fresh.
  refSha = "d".repeat(40);
  const r2 = await loadPromiseGitInfo(repo, promises, {
    gitFn: async (_cwd, args) => (args.includes("--merges") ? `\x1e${refSha}\x1f2026-12-26T09:59:00Z\x1fdemo/beta/b1\x1f` : ""),
    gitCache: cache,
    now: () => clock + 1_000,
    fetchFn,
    readRefShaFn: () => refSha,
    readRefFreshnessMsFn: () => null,
    hasOriginRemoteFn: () => true,
  });
  assert.equal(fetchCalls, 1, "rate limit carried over from missing-ref fetch");
  assert.equal(r2.gitStatus, null);
  assert.equal(r2.mergeTicks.get("demo/beta/b1")?.commit, refSha);
});

test("idea-3724 (2): packed-refs mtime does not count as origin/master fetch time", (t) => {
  const repo = makeGitRepo(t);
  const sha = git(repo, ["rev-parse", "refs/remotes/origin/master"]);
  // Pack refs so only packed-refs holds refs/remotes/origin/master (no loose ref, no FETCH_HEAD).
  git(repo, ["pack-refs", "--all"]);
  const gitDir = path.join(repo, ".git");
  rmSync(path.join(gitDir, "FETCH_HEAD"), { force: true });
  assert.equal(
    readOriginRefFreshnessMs(repo, sha),
    null,
    "packed-refs mtime must not be reported as origin/master fetch freshness",
  );
});

test("idea-3724 (3): background fetch is keyed by git common dir across linked worktrees", async (t) => {
  const repo = makeGitRepo(t);
  const wt = path.join(TEST_TMP_ROOT, `wt-3724-${process.pid}-${Date.now()}`);
  t.after(() => {
    try { git(repo, ["worktree", "remove", "--force", wt]); } catch {}
    rmSync(wt, { recursive: true, force: true });
  });
  git(repo, ["worktree", "add", "--detach", wt, "HEAD"]);

  const promises = [makePromise()];
  const cache = createTimelinePromisesGitCache();
  const sha = git(repo, ["rev-parse", "refs/remotes/origin/master"]);
  let clock = Date.parse("2026-12-26T10:00:00.000Z");
  const oldRefMs = clock - GIT_STALE_AFTER_MS - 60_000;
  let fetchCalls = 0;
  let resolveFetch;
  const fetchFn = () => {
    fetchCalls++;
    return new Promise((res) => { resolveFetch = res; });
  };
  const baseOpts = {
    gitFn: async () => "",
    gitCache: cache,
    now: () => clock,
    fetchFn,
    readRefShaFn: () => sha,
    readRefFreshnessMsFn: () => oldRefMs,
    hasOriginRemoteFn: () => true,
  };

  // First worktree triggers the fetch.
  await loadPromiseGitInfo(repo, promises, baseOpts);
  assert.equal(fetchCalls, 1);

  // Linked worktree sharing the same common dir must NOT start a second fetch while in flight.
  await loadPromiseGitInfo(wt, promises, baseOpts);
  assert.equal(fetchCalls, 1, "linked worktree must share in-flight fetch via git common dir");

  // After fetch succeeds, the linked worktree sees the fresh state and respects the shared rate limit.
  resolveFetch(true);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const rWt = await loadPromiseGitInfo(wt, promises, { ...baseOpts, now: () => clock + 1_000 });
  assert.equal(fetchCalls, 1, "linked worktree must share fetch rate limit via git common dir");
  assert.equal(rWt.gitStatus, null, "linked worktree must see lastFetchOkAt from shared fetch state");
});

test("bug790 item 12: origin/main repo loads merge ticks and missing default ref reports git-failed instead of null", async (t) => {
  const mainRepo = mkdtempSync(path.join(TEST_TMP_ROOT, "vs-tp-main-"));
  t.after(() => rmSync(mainRepo, { recursive: true, force: true }));
  git(mainRepo, ["init", "-q", "-b", "main"]);
  git(mainRepo, ["config", "user.email", "test@example.com"]);
  git(mainRepo, ["config", "user.name", "Test"]);
  writeFileSync(path.join(mainRepo, "a.txt"), "base\n");
  git(mainRepo, ["add", "a.txt"]);
  git(mainRepo, ["commit", "-q", "-m", "base"]);
  git(mainRepo, ["checkout", "-q", "-b", "feat"]);
  writeFileSync(path.join(mainRepo, "b.txt"), "feat\n");
  git(mainRepo, ["add", "b.txt"]);
  git(mainRepo, ["commit", "-q", "-m", "feat"]);
  git(mainRepo, ["checkout", "-q", "main"]);
  git(mainRepo, ["merge", "-q", "--no-ff", "feat", "-m", "Merge feat\n\nPromise-Piece: demo/beta/b1"]);
  const mainSha = git(mainRepo, ["rev-parse", "HEAD"]);
  git(mainRepo, ["update-ref", "refs/remotes/origin/main", mainSha]);

  const promises = [makePromise()];
  const resMain = await loadPromiseGitInfo(mainRepo, promises, {
    gitCache: createTimelinePromisesGitCache(),
    now: () => Date.now(),
  });
  assert.equal(resMain.mergeTicks.get("demo/beta/b1")?.commit, mainSha, "must read merge ticks from origin/main");
  assert.equal(resMain.gitStatus, null, "fresh origin/main ref must not warn");

  // Also test a repo with origin/HEAD -> origin/main even if an older origin/master ref exists.
  const bothRepo = mkdtempSync(path.join(TEST_TMP_ROOT, "vs-tp-both-"));
  t.after(() => rmSync(bothRepo, { recursive: true, force: true }));
  git(bothRepo, ["init", "-q", "-b", "main"]);
  git(bothRepo, ["config", "user.email", "test@example.com"]);
  git(bothRepo, ["config", "user.name", "Test"]);
  writeFileSync(path.join(bothRepo, "a.txt"), "base\n");
  git(bothRepo, ["add", "a.txt"]);
  git(bothRepo, ["commit", "-q", "-m", "base"]);
  const oldSha = git(bothRepo, ["rev-parse", "HEAD"]);
  git(bothRepo, ["update-ref", "refs/remotes/origin/master", oldSha]);
  git(bothRepo, ["checkout", "-q", "-b", "feat"]);
  writeFileSync(path.join(bothRepo, "b.txt"), "feat\n");
  git(bothRepo, ["add", "b.txt"]);
  git(bothRepo, ["commit", "-q", "-m", "feat"]);
  git(bothRepo, ["checkout", "-q", "main"]);
  git(bothRepo, ["merge", "-q", "--no-ff", "feat", "-m", "Merge feat\n\nPromise-Piece: demo/beta/b1"]);
  const headSha = git(bothRepo, ["rev-parse", "HEAD"]);
  git(bothRepo, ["update-ref", "refs/remotes/origin/main", headSha]);
  git(bothRepo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const resBoth = await loadPromiseGitInfo(bothRepo, promises, {
    gitCache: createTimelinePromisesGitCache(),
    now: () => Date.now(),
  });
  assert.equal(resBoth.mergeTicks.get("demo/beta/b1")?.commit, headSha, "origin/HEAD -> origin/main must win over origin/master");

  // Repo with neither origin/master nor origin/main must report git-failed, never null (fine).
  const noOriginRepo = mkdtempSync(path.join(TEST_TMP_ROOT, "vs-tp-none-"));
  t.after(() => rmSync(noOriginRepo, { recursive: true, force: true }));
  git(noOriginRepo, ["init", "-q", "-b", "main"]);
  git(noOriginRepo, ["config", "user.email", "test@example.com"]);
  git(noOriginRepo, ["config", "user.name", "Test"]);
  writeFileSync(path.join(noOriginRepo, "a.txt"), "base\n");
  git(noOriginRepo, ["add", "a.txt"]);
  git(noOriginRepo, ["commit", "-q", "-m", "base"]);
  const resNone = await loadPromiseGitInfo(noOriginRepo, promises, {
    gitCache: createTimelinePromisesGitCache(),
    now: () => Date.now(),
  });
  assert.deepEqual(resNone.gitStatus, { stale: true, asOf: null, reason: "git-failed" });
  assert.equal(resNone.mergeTicks.size, 0);
});
