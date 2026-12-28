// idea-1331: writer worker spawns whose cwd resolves to a git main checkout (gitDir == commonDir) are refused loudly
// at spawn time (with a `vs worktree create <unit>` hint) across spawn_worker, create_agent, vs spawn, and before(agent.create).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { parseArgs, runAgentVerb } from "../cli/vs.mjs";
import { RunnerBackend, spawnViaVsServer } from "../server/backend/runner-backend.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { handleMessage, toolList } from "../server/mcp/server.mjs";
import { gitCheckoutKind, isManagedScratchCheckout } from "../server/git-refs-fs.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { inspectReview, promiseWriters } from "../server/review-risk.mjs";
import { ALLOW_MAIN_CHECKOUT_ENV, ALLOW_MAIN_CHECKOUT_LABEL, isWriterRole } from "../server/spawn-route.mjs";
import { createManagedWorktree } from "../server/team-worktrees.mjs";
import { createSchedulesStore } from "../server/schedules.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();

function makeGitFixture() {
  const root = mkdtempSync(join(tmpdir(), "vs-mainguard-"));
  const repo = join(root, "merc-sim-game");
  const nonGit = join(root, "plain-folder");
  const sanctuary = join(root, "worktrees");
  mkdirSync(repo, { recursive: true });
  mkdirSync(nonGit, { recursive: true });
  git(repo, "init", "-q", "-b", "master");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "test");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "README.md"), "init\n", "utf8");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "init");
  const wt = createManagedWorktree(repo, "unit-1331", {
    env: { ...process.env, VIBESQUAD_WORKTREES_DIR: sanctuary },
    warn: () => {},
  });
  return {
    root,
    repo,
    worktree: wt.path,
    nonGit,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const TEAMS = [
  {
    id: "merc",
    name: "Merc",
    paths: ["merc-sim-game"],
    lanes: [
      { id: "feat", name: "Feat", paths: ["merc-sim-game"] },
      { id: "hub", name: "Hub", hub: true, paths: ["merc-sim-game"] },
    ],
  },
];

function makeToolCtx({ vsHome, cwd, identity = { agentId: "rn-lead1", team: "merc", lane: "feat", role: "lead" } }) {
  const creates = [];
  let n = 0;
  const backend = {
    createAgent: async (req) => {
      const id = `rn-w${++n}`;
      creates.push(req);
      return { id, title: req.config.title };
    },
    sendAgentPrompt: async () => {},
    fetchAgents: async () => ({ entries: [] }),
  };
  const ctx = createContext({
    env: { VIBESQUAD_HOME: vsHome },
    ...verifiedIdentity(identity, { backend, teams: TEAMS }),
    cwd,
    teams: TEAMS,
    loadProfiles: async () => DEFAULT_PACK_PROFILES,
    readCaps: async () => ({}),
    withBackend: async (_o, fn) => fn(backend),
    findLiveLeads: async () => [],
    writeLog: async () => {},
  });
  return { ctx, creates };
}

test("idea-2781: the Tier A HTTP 500 message reaches both spawn callers", async t => {
  const fx = makeGitFixture();
  t.after(fx.cleanup);
  writeFileSync(join(fx.worktree, "tokens.ts"), "// Tier A path fixture\n");
  git(fx.worktree, "add", "tokens.ts");
  git(fx.worktree, "commit", "-qm", "unrecorded work");
  const sha = git(fx.worktree, "rev-parse", "HEAD").slice(0, 8);
  const caller = { id: "rn-lead1", token: "test-token" };
  const backend = {
    async createAgent({ config: { cwd }, labels }) {
      await promiseWriters(cwd, labels, await inspectReview(cwd, labels), []);
      assert.fail("An unexplained commit must refuse the spawn");
    },
  };
  const { ctx } = makeToolCtx({ vsHome: fx.root, cwd: fx.worktree });
  ctx.exp14 = false;
  ctx.withBackend = async (_opts, fn) => fn({
    createAgent: body => spawnViaVsServer(body, caller, {
      env: { VIBESQUAD_PORT: "1" },
      fetchImpl: (_url, req) => handleRunnerApi({ url: "/__vibesquad/runner/spawn", method: req.method }, {}, {
        backend,
        caller: { kind: "agent", role: "lead", ...caller },
        readBody: async () => JSON.parse(req.body),
        sendJson: (_res, status, json) => Response.json(json, { status }),
      }),
    }),
  });
  const expected = `500: VS server spawn refused: Unexplained Tier A commit or missing writer history\n${sha} ("tokens.ts") — no writer history at all\nHint: recover the writer run history or have a recorded writer redo the work, then retry the Review spawn.`;
  const mcp = await handleMessage(ctx, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "spawn_worker", arguments: { title: "Review", profile: "Review", prompt: "Review the branch" } },
  });
  assert.equal(mcp.result.isError, true);
  assert.equal(mcp.result.content[0].text, expected);
  await assert.rejects(runAgentVerb("spawn", parseArgs(["--title", "Review", "--profile", "Review", "--prompt", "Review the branch"]), ctx),
    { message: expected });
});

function makeHookHarness({ vsHome, usage = [], cappedProviders = {} } = {}) {
  const teamsFile = join(vsHome, "teams.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: TEAMS }), "utf8");
  const profilesPath = join(vsHome, "profiles.json");
  writeFileSync(profilesPath, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");
  const envKeys = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.VIBESQUAD_HOME = vsHome;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
  process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = join(vsHome, "capped-providers.json");

  const before = new Map();
  const server = {
    before: (name, fn) => {
      before.set(name, fn);
      return () => before.delete(name);
    },
    on: () => () => {},
  };
  const stopPlugin = createPlugin({
    usageProviders: () => usage,
    cappedProviders,
    log: () => {},
  })(server);
  const stop = () => {
    stopPlugin?.();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  };

  const runBefore = async (config, extra = {}) => {
    const req = { config: { title: "Feat · unit", ...config }, ...extra };
    return (await before.get("agent.create")({ request: req })) ?? req;
  };
  return { runBefore, stop };
}

test("idea-1331: isWriterRole classifies writer roles/profiles vs read-only and coordinator roles", () => {
  for (const writer of [
    "Implement",
    "implement",
    "Implement - Sonnet",
    "Implement - Opus",
    "Implement - Gemini (trial)",
    "Implement - Carbon (trial)",
    "Worker",
    "Work Order",
    "Work Order - DSP",
    "Work Order - Custom",
    "Mechanical - DSF",
    "Coder",
    "Art Painter",
    "Art Painter - Opus",
  ]) {
    assert.equal(isWriterRole(writer), true, `${writer} should be a writer role`);
  }
  for (const allowed of [
    "Review",
    "Review - Gemini",
    "Review - Sonnet",
    "Pre-check",
    "Pre-check - Flash",
    "Check - Haiku",
    "Audit - DSF",
    "Scout - Flash",
    "UX Review",
    "UX Reviewer - Opus",
    "Planner",
    "Planner - Sonnet",
    "Spec - Opus",
    "Art Director",
    "Art Director - Gemini",
    "Lead",
    "lead",
    "Brainstorm",
  ]) {
    assert.equal(isWriterRole(allowed), false, `${allowed} should not be a writer role`);
  }
});

test("idea-1331: gitCheckoutKind distinguishes main checkouts, linked worktrees, subdirs, and non-git cwds", async (t) => {
  const fx = makeGitFixture();
  t.after(fx.cleanup);

  const mainRes = await gitCheckoutKind(fx.repo);
  assert.equal(mainRes.kind, "main-checkout");
  assert.equal(resolve(mainRes.repoRoot), resolve(fx.repo));

  const subMain = join(fx.repo, "src", "deep", "nested");
  mkdirSync(subMain, { recursive: true });
  const subMainRes = await gitCheckoutKind(subMain);
  assert.equal(subMainRes.kind, "main-checkout");
  assert.equal(resolve(subMainRes.repoRoot), resolve(fx.repo));

  const wtRes = await gitCheckoutKind(fx.worktree);
  assert.equal(wtRes.kind, "worktree");
  assert.equal(resolve(wtRes.repoRoot), resolve(fx.repo));

  const subWt = join(fx.worktree, "src", "feature");
  mkdirSync(subWt, { recursive: true });
  assert.equal((await gitCheckoutKind(subWt)).kind, "worktree");

  assert.equal((await gitCheckoutKind(fx.nonGit)).kind, "non-git");
  const strayDotGit = join(fx.root, "stray");
  mkdirSync(join(strayDotGit, ".git"), { recursive: true });
  assert.equal((await gitCheckoutKind(strayDotGit)).kind, "non-git");
  assert.equal((await gitCheckoutKind("")).kind, "non-git");
});

test("idea-1331: spawn_worker / create_agent / vs spawn refuse writers in main checkouts and allow linked worktrees, read-only roles, non-git cwds, and opt-outs", async (t) => {
  const fx = makeGitFixture();
  t.after(fx.cleanup);
  const vsHome = join(fx.root, "vs-home");
  mkdirSync(vsHome, { recursive: true });

  // 1. Writer in main checkout (explicit cwd, nested subdir, inherited ctx.cwd, create_agent alias, and vs spawn CLI) -> refused.
  for (const profile of ["Implement", "Implement - Sonnet", "Work Order", "Art Painter"]) {
    const { ctx, creates } = makeToolCtx({ vsHome, cwd: fx.nonGit });
    await assert.rejects(
      callTool(ctx, "spawn_worker", { title: "Build unit", profile, prompt: "do work", cwd: fx.repo }),
      (err) => {
        assert.equal(err.code, "MAIN_CHECKOUT_WRITER");
        assert.equal(err.spawnRefused, true);
        assert.match(err.message, /vs worktree create <unit>/);
        return true;
      },
      `${profile} in main checkout must be refused`,
    );
    assert.equal(creates.length, 0);
  }

  // Inherited main-checkout ctx.cwd (when caller omits args.cwd) is also caught across create_agent and vs spawn.
  {
    const { ctx, creates } = makeToolCtx({ vsHome, cwd: join(fx.repo, "subdir-not-yet-created") });
    await assert.rejects(
      callTool(ctx, "create_agent", { title: "Alias", profile: "Implement", prompt: "go" }),
      /vs worktree create <unit>/,
    );
    await assert.rejects(
      runAgentVerb("spawn", parseArgs(["--title", "CLI", "--profile", "Implement", "--prompt", "go"]), ctx),
      /vs worktree create <unit>/,
    );
    assert.equal(creates.length, 0);
  }

  // 2. Writer in a linked worktree -> ok.
  {
    const { ctx, creates } = makeToolCtx({ vsHome, cwd: fx.repo });
    const res = await callTool(ctx, "spawn_worker", {
      title: "Linked",
      profile: "Implement",
      prompt: "build",
      cwd: fx.worktree,
    });
    assert.equal(res.id, "rn-w1");
    assert.equal(creates.length, 1);
    assert.equal(resolve(creates[0].config.cwd), resolve(fx.worktree));
  }

  // 3. Read-only roles (Review, Pre-check, UX Review, Planner) + Lead in a main checkout -> ok.
  for (const profile of ["Review", "Pre-check", "UX Review", "Planner"]) {
    const { ctx, creates } = makeToolCtx({ vsHome, cwd: fx.repo });
    const res = await callTool(ctx, "spawn_worker", {
      title: `RO ${profile}`,
      profile,
      prompt: "inspect",
      cwd: fx.repo,
    });
    assert.equal(res.id, "rn-w1", `${profile} allowed in main checkout`);
    assert.equal(creates.length, 1);
  }
  {
    const { ctx, creates } = makeToolCtx({
      vsHome,
      cwd: fx.repo,
      identity: { agentId: "rn-bud1", team: "merc", lane: "feat", role: "brainstorm" },
    });
    await callTool(ctx, "spawn_worker", {
      title: "★ Feat",
      profile: "lead",
      prompt: "coordinate",
      cwd: fx.repo,
      labels: { role: "lead" },
    });
    assert.equal(creates.length, 1, "Lead spawn in main checkout allowed");
  }

  // 4. Non-git cwd -> ok.
  {
    const { ctx, creates } = makeToolCtx({ vsHome, cwd: fx.nonGit });
    await callTool(ctx, "spawn_worker", {
      title: "Scratch",
      profile: "Implement",
      prompt: "go",
      cwd: fx.nonGit,
    });
    assert.equal(creates.length, 1);
  }

  // 5. Explicit opt-out label -> ok, forwards env flag to spawn hook.
  {
    const { ctx, creates } = makeToolCtx({ vsHome, cwd: fx.repo });
    await callTool(ctx, "spawn_worker", {
      title: "Docs note",
      profile: "Implement",
      prompt: "untracked report only",
      cwd: fx.repo,
      labels: { [ALLOW_MAIN_CHECKOUT_LABEL]: "1" },
    });
    assert.equal(creates.length, 1);
    assert.equal(creates[0].env[ALLOW_MAIN_CHECKOUT_ENV], "1");
  }
});

test("idea-1331: before(agent.create) refuses writer spawns in main checkouts (including under failover) and keeps read-only/digest/worktree/non-git spawns", async (t) => {
  const fx = makeGitFixture();
  t.after(fx.cleanup);
  const vsHome = join(fx.root, "vs-hook-home");
  mkdirSync(vsHome, { recursive: true });

  // Cap claude to exercise cross-profile failover of writer and read-only roles.
  const h = makeHookHarness({
    vsHome,
    usage: [{ id: "claude", percentUsed: 99, exhausted: true }],
  });
  t.after(() => h.stop());

  // Writer in main checkout (role name & failed-over legacy name) -> refused with spawnRefused=true.
  for (const profile of ["Implement", "Implement - Sonnet", "Work Order", "Art Painter"]) {
    await assert.rejects(
      h.runBefore({ cwd: fx.repo, profile, provider: "claude" }, { labels: { role: "worker", profile } }),
      (err) => {
        assert.equal(err.spawnRefused, true);
        assert.equal(err.code, "MAIN_CHECKOUT_WRITER");
        assert.match(err.message, /vs worktree create <unit>/);
        return true;
      },
      `hook must refuse ${profile} in main checkout`,
    );
  }

  // Writer in linked worktree -> ok.
  const okWt = await h.runBefore({ cwd: fx.worktree, profile: "Implement" }, { labels: { role: "worker", profile: "Implement" } });
  assert.ok(okWt.config);

  // Read-only roles in main checkout -> ok (including Planner - Sonnet under failover).
  for (const profile of ["Review", "Pre-check", "UX Review", "Planner", "Planner - Sonnet"]) {
    const out = await h.runBefore({ cwd: fx.repo, profile }, { labels: { role: "worker", profile, ...(/Review/.test(profile) && { writer: "claude" }) } });
    assert.ok(out.config, `${profile} allowed in main checkout`);
  }

  // Digest worker in main checkout (even on an executing worker profile) -> ok.
  const digestOut = await h.runBefore(
    { cwd: fx.repo, profile: "Work Order - DSP", provider: "opencode" },
    { labels: { role: "worker", profile: "Work Order - DSP", digestFor: "rn-rev1" } },
  );
  assert.ok(digestOut.config);

  // Non-git cwd and explicit opt-out -> ok.
  assert.ok((await h.runBefore({ cwd: fx.nonGit, profile: "Implement" }, { labels: { role: "worker", profile: "Implement" } })).config);
  assert.ok(
    (
      await h.runBefore(
        { cwd: fx.repo, profile: "Implement" },
        { labels: { role: "worker", profile: "Implement", [ALLOW_MAIN_CHECKOUT_LABEL]: "1" } },
      )
    ).config,
  );

  // Seeded daily audit schedule (uses Implement - Sonnet in the repo's main checkout to report only) opts out automatically.
  const schHome = join(fx.root, "sch-home");
  mkdirSync(schHome, { recursive: true });
  const schCreated = [];
  const schStore = createSchedulesStore({
    home: schHome,
    backend: {
      createAgent: async (req) => {
        const out = await h.runBefore(req.config, { labels: req.labels, env: req.env });
        schCreated.push(out);
        return { id: "rn-aud1" };
      },
      sendAgentPrompt: async () => {},
    },
  });
  const auditTeam = [{ id: "merc", name: "Merc", paths: ["merc-sim-game"], lanes: [{ id: "hub" }, { id: "perfection", kind: "audit", hidden: true }] }];
  const [schId] = schStore.seedAuditSchedules(auditTeam, fx.repo);
  const runRes = await schStore.runOnce(schId);
  assert.equal(runRes.result.agentId, "rn-aud1");
  assert.equal(schCreated.length, 1);
});


test("idea-2539: both spawn guards exempt only real standalone clones inside managed scratch", async (t) => {
  const fx = makeGitFixture();
  t.after(fx.cleanup);
  const scratch = join(fx.root, "scratch");
  const clone = join(scratch, "merc", "clone");
  const sibling = join(fx.root, "scratch2", "merc", "clone");
  for (const target of [clone, sibling]) {
    mkdirSync(target, { recursive: true });
    git(target, "clone", "-q", fx.repo, ".");
  }
  const vsHome = join(fx.root, "vs-home");
  mkdirSync(vsHome);
  const mainSubdir = join(fx.repo, "subdir");
  mkdirSync(mainSubdir);
  const escape = join(scratch, "escape");
  const escapeSubdir = join(scratch, "escape-subdir");
  symlinkSync(fx.repo, escape, "junction");
  symlinkSync(mainSubdir, escapeSubdir, "junction");

  const cloneSubdir = join(clone, "subdir");
  mkdirSync(cloneSubdir);
  const prevRoot = process.env.VIBESQUAD_SCRATCH_DIR;
  process.env.VIBESQUAD_SCRATCH_DIR = scratch;
  t.after(() => {
    if (prevRoot === undefined) delete process.env.VIBESQUAD_SCRATCH_DIR;
    else process.env.VIBESQUAD_SCRATCH_DIR = prevRoot;
  });
  const { ctx, creates } = makeToolCtx({ vsHome, cwd: fx.repo });
  const hook = makeHookHarness({ vsHome });
  t.after(hook.stop);
  const spawn = (cwd) => callTool(ctx, "spawn_worker", { title: "Build unit", profile: "Implement", prompt: "go", cwd });
  const runHook = (cwd) => hook.runBefore({ cwd, provider: "claude" }, { labels: { role: "worker", profile: "Implement" } });

  for (const cwd of [clone, cloneSubdir]) {
    assert.ok((await spawn(cwd)).id);
    assert.ok((await runHook(cwd)).config);
  }

  const traversalInside = [clone, "..", "clone"].join(sep);
  const traversalOutside = [scratch, "..", "merc-sim-game"].join(sep);
  for (const cwd of [
    fx.repo, escape, escapeSubdir, sibling, traversalInside, traversalOutside, join(clone, "missing"),
  ]) {
    await assert.rejects(spawn(cwd), { code: "MAIN_CHECKOUT_WRITER" }, cwd);
    await assert.rejects(runHook(cwd), { code: "MAIN_CHECKOUT_WRITER" }, cwd);
  }
  assert.equal(creates.length, 2);

  const checkout = await gitCheckoutKind(clone);
  assert.equal(await isManagedScratchCheckout(clone, checkout, join(fx.root, "missing-root")), false);
  const rootLink = join(fx.root, "root-link");
  symlinkSync(scratch, rootLink, "junction");
  assert.equal(await isManagedScratchCheckout(join(rootLink, "merc", "clone"), checkout, rootLink), false);
});


test("idea-2539: MCP advertises the opt-out and forwards it through the server spawn route and hook", async (t) => {
  const fx = makeGitFixture();
  t.after(fx.cleanup);
  const vsHome = join(fx.root, "vs-home");
  mkdirSync(vsHome);
  const hook = makeHookHarness({ vsHome });
  t.after(hook.stop);
  const caller = { id: "rn-lead1", token: "test-token" };
  let hookRequest;
  let runnerRequest;
  const serverBackend = new RunnerBackend({
    hooks: {
      before: async (_name, { request }) => {
        hookRequest = request;
        return hook.runBefore(request.config, request);
      },
    },
    client: {
      caller: null,
      async requireRunning() {},
      async request(method, route, body, options) {
        assert.equal(method, "POST");
        assert.equal(route, "/agents");
        assert.deepEqual(options.caller, { ...caller, viaServer: true });
        runnerRequest = body;
        return { id: "rn-created" };
      },
    },
  });
  serverBackend.fetchAgent = async (id) => ({ agent: { id, title: runnerRequest.meta.title, labels: runnerRequest.meta.labels } });
  serverBackend.refreshLaneWhosHere = async () => {};
  const sidecarBackend = new RunnerBackend({
    client: { caller },
    spawnViaServer: (body, identity) => spawnViaVsServer(body, identity, {
      env: { VIBESQUAD_PORT: "1" },
      fetchImpl: (_url, req) => handleRunnerApi({ url: "/__vibesquad/runner/spawn", method: req.method }, {}, {
        backend: serverBackend,
        caller: { kind: "agent", role: "lead", id: req.headers["x-vs-agent-id"], token: req.headers["x-vs-agent-token"] },
        readBody: async () => JSON.parse(req.body),
        sendJson: (_res, status, body) => Response.json(body, { status }),
      }),
    }),
  });
  const { ctx } = makeToolCtx({ vsHome, cwd: fx.repo });
  ctx.withBackend = async (_opts, fn) => fn(sidecarBackend);
  ctx.exp14 = false;

  const schema = toolList().find((tool) => tool.name === "spawn_worker").inputSchema.properties.labels;
  assert.equal(schema.properties[ALLOW_MAIN_CHECKOUT_LABEL].type, "string");
  assert.equal(schema.additionalProperties, true);

  const spawn = (labels) => handleMessage(ctx, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "spawn_worker", arguments: { title: "Read files", profile: "Implement", prompt: "Inspect the repo", labels } },
  });
  const refused = await spawn({ [ALLOW_MAIN_CHECKOUT_LABEL]: "0" });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /refused Implement spawn in main checkout/);
  assert.equal(hookRequest, undefined);

  const accepted = await spawn({
    [ALLOW_MAIN_CHECKOUT_LABEL]: "1",
    "vs.handoff-from": "forged",
    "vs.spawn-configured": "forged",
    "vs.route": "forged",
  });
  assert.equal(accepted.result.isError, undefined, accepted.result.content[0].text);
  assert.equal(JSON.parse(accepted.result.content[0].text).id, "rn-created");
  assert.equal(hookRequest.labels[ALLOW_MAIN_CHECKOUT_LABEL], "1");
  assert.equal(hookRequest.env[ALLOW_MAIN_CHECKOUT_ENV], "1");
  for (const key of ["vs.handoff-from", "vs.spawn-configured", "vs.route"]) {
    assert.equal(hookRequest.labels[key], undefined, key);
  }
  assert.equal(runnerRequest.meta.labels["vs.spawn-configured"], "1");
});

test("idea-1423: caller ctx.env VS_ALLOW_MAIN_CHECKOUT is not inherited by spawn_worker, and symlink into main checkout is refused", async (t) => {
  const fx = makeGitFixture();
  t.after(fx.cleanup);
  const vsHome = join(fx.root, "vs-1423-home");
  mkdirSync(vsHome, { recursive: true });

  // Caller env has VS_ALLOW_MAIN_CHECKOUT=1, spawn has no label -> refused (opt-out is per spawn only).
  {
    const { ctx, creates } = makeToolCtx({ vsHome, cwd: fx.repo });
    ctx.env = { ...ctx.env, [ALLOW_MAIN_CHECKOUT_ENV]: "1" };
    await assert.rejects(
      callTool(ctx, "spawn_worker", {
        title: "Worker",
        profile: "Implement",
        prompt: "go",
        cwd: fx.repo,
      }),
      (err) => err?.code === "MAIN_CHECKOUT_WRITER",
    );
    assert.equal(creates.length, 0);
  }

  // Symlink pointing into main checkout subdir -> refused as main-checkout writer.
  if (process.platform !== "win32") {
    const sub = join(fx.repo, "src");
    mkdirSync(sub, { recursive: true });
    const link = join(fx.root, "repo-link");
    symlinkSync(sub, link);
    assert.equal((await gitCheckoutKind(link)).kind, "main-checkout");
    const { ctx, creates } = makeToolCtx({ vsHome, cwd: link });
    await assert.rejects(
      callTool(ctx, "spawn_worker", {
        title: "Worker",
        profile: "Implement",
        prompt: "go",
        cwd: link,
      }),
      (err) => err?.code === "MAIN_CHECKOUT_WRITER",
    );
    assert.equal(creates.length, 0);
  }
});
