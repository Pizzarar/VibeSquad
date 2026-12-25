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
  TIMELINE_PROMISES_PATH,
  createTimelinePromisesGitCache,
  importTimelinePromise,
  listTimelinePromises,
  listTimelinePromisesWithGit,
  parsePromisePieceTrailers,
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
      labels: { part: "demo/alpha" },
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
    if (args.includes("src/alpha.ts")) {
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
