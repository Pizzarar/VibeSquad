// @and P5a (idea-2868): server-side branch -> preview APK -> install -> launch deploy tests.
// Uses fake builder + fake adb (no SDK/NDK/JDK/Rust required).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  ANDROID_ACTIVITY,
  ANDROID_PACKAGE,
  DeployError,
  buildScrubbedAndroidEnv,
  checkAndroidToolchain,
  createDeviceDeployManager,
  deployStateFile,
  runBuildProcess,
  sanitizeErrorTail,
} from "../server/device-deploy.mjs";
import { createFakeDeviceHost } from "../server/device-fake.mjs";
import { createLocalScratch } from "../server/managed-scratch.mjs";
import { createDeviceRoutes, deviceGate } from "../server/device-routes.mjs";
import { DeviceStream } from "../server/device-stream.mjs";
import { normalizeRelayTarget } from "../server/relay-tunnel.mjs";

const auth = await import("../server/auth.mjs");
const LOCAL = { "x-vibesquad-token": auth.getLocalToken() };
const ID = "dev_fakeemulator01";
const ID2 = "dev_fakeemulator02";

const tmpBase = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "unit-and-phone-p5a");
mkdirSync(tmpBase, { recursive: true });
const work = mkdtempSync(join(tmpBase, "dev-deploy-"));
const servers = [];

after(async () => {
  for (const s of servers) {
    await s.routes.closeAll();
    s.server.closeAllConnections?.();
    s.server.close();
  }
  rmSync(work, { recursive: true, force: true });
});

function makeGitRepo(name) {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "test@example.com");
  g("config", "user.name", "Test");
  writeFileSync(join(dir, "README.md"), "v1\n");
  g("add", ".");
  g("commit", "-m", "initial");
  const sha = g("rev-parse", "HEAD");
  return { dir, g, sha };
}

function makeSandbox(name) {
  const base = join(work, name);
  const home = join(base, "home");
  const scratchRoot = join(base, "scratch");
  mkdirSync(home, { recursive: true });
  mkdirSync(scratchRoot, { recursive: true });
  return { home, scratchRoot };
}

async function startServer({ host, deployOpts = {}, routesOpts = {} } = {}) {
  const h = host ?? createFakeDeviceHost({
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [
      { id: ID, serial: ID, state: "device", kind: "emulator" },
      { id: ID2, serial: ID2, state: "device", kind: "emulator" },
    ],
  });
  const routes = createDeviceRoutes({
    getHost: () => h,
    streamFactory: (hh, id) => new DeviceStream(hh, id, { skipPush: true, retryMs: 5 }),
    pingMs: 0,
    deployOpts,
    ...routesOpts,
  });
  const server = createServer((req, res) => {
    const r = routes.handleHttp(req, res);
    if (!r) { res.statusCode = 404; res.end(); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  servers.push({ server, routes });
  return { host: h, routes, server, port };
}

function rawReq(port, method, path, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (typeof body === "string" ? body : JSON.stringify(body));
    const hdrs = {
      ...(payload !== null ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
      ...headers,
    };
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: hdrs, setHost: false }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

const api = (port, method, path, { headers = {}, body = null } = {}) =>
  rawReq(port, method, path, { headers: { host: `localhost:${port}`, ...headers }, body });

const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

async function waitUntil(pred, timeoutMs = 5000, stepMs = 20) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("waitUntil timed out");
}

// 1. Bad ref refused
test("bad ref refused with 400 BAD_REF before git or build runs", async () => {
  const repo = makeGitRepo("repo-badref");
  const { home, scratchRoot } = makeSandbox("sb-badref");
  let buildCalls = 0;
  const { port } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async () => { buildCalls++; throw new Error("should not run"); },
    },
  });
  for (const bad of ["../evil", "-flag", "a..b", "foo.lock", "foo/", "", "bad ref", "a;id", 123, null]) {
    const r = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: bad } });
    assert.equal(r.status, 400, `ref=${JSON.stringify(bad)}`);
    assert.equal(r.body.code, "BAD_REF", `ref=${JSON.stringify(bad)}`);
  }
  // Bad target also refused
  const badT = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main", target: "mips" } });
  assert.equal(badT.status, 400);
  assert.equal(badT.body.code, "BAD_TARGET");
  assert.equal(buildCalls, 0);
});

// 2. Auth, origin, agent headers, Host, and relay refused
test("deploy routes enforce deviceGate: no auth, bad origin, agent headers, bad host, and relay refused", async () => {
  const repo = makeGitRepo("repo-auth");
  const { home, scratchRoot } = makeSandbox("sb-auth");
  const { port } = await startServer({ deployOpts: { repoRoot: repo.dir, home, scratchRoot } });

  for (const [method, path, body] of [
    ["POST", `/__vibesquad/device/${ID}/deploy`, { ref: "main" }],
    ["GET", `/__vibesquad/device/${ID}/deploy`, null],
    ["POST", `/__vibesquad/device/${ID}/deploy/cancel`, null],
  ]) {
    // No auth -> 401
    assert.equal((await api(port, method, path, { body })).status, 401, `no auth ${method} ${path}`);
    // Bad Origin -> 403
    assert.equal((await api(port, method, path, { headers: { ...LOCAL, origin: "https://evil.example" }, body })).status, 403, `bad origin ${method} ${path}`);
    // Cross-site Sec-Fetch-Site -> 403
    assert.equal((await api(port, method, path, { headers: { ...LOCAL, "sec-fetch-site": "cross-site" }, body })).status, 403, `cross-site ${method} ${path}`);
    // Agent headers -> 403 even with local token
    assert.equal((await api(port, method, path, { headers: { ...LOCAL, "x-vs-agent-token": "t" }, body })).status, 403, `agent header ${method} ${path}`);
    // Foreign Host -> 403
    assert.equal((await rawReq(port, method, path, { headers: { host: "evil.example:4180", ...LOCAL }, body })).status, 403, `bad host ${method} ${path}`);
  }

  // Relay denylist + deviceGate relay refusal
  assert.equal(normalizeRelayTarget("POST", `/__vibesquad/device/${ID}/deploy`), null);
  assert.equal(normalizeRelayTarget("GET", `/__vibesquad/device/${ID}/deploy`), null);
  assert.equal(normalizeRelayTarget("POST", `/__vibesquad/device/${ID}/deploy/cancel`), null);
  assert.equal(
    deviceGate({
      socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" },
      method: "POST",
      relayDevice: { id: "d1" },
      headers: { host: "localhost:4180", ...LOCAL },
    }).status,
    403,
  );
});

// 3. Happy path, prompt 202, state file, scratch cleanup, APK reuse, and moved branch rebuild
test("happy path returns 202 promptly, cleans scratch, reuses APK on same sha, rebuilds on moved branch, bounds APK cache", async () => {
  const repo = makeGitRepo("repo-happy");
  const { home, scratchRoot } = makeSandbox("sb-happy");
  const builtShas = [];
  const seenScratches = [];

  const { host, routes, port } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      maxCachedApks: 2,
      builder: async ({ cwd, outDir, target, sha }) => {
        builtShas.push(sha);
        seenScratches.push(cwd);
        await new Promise((r) => setTimeout(r, 40));
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}:${target}`);
        return p;
      },
    },
  });

  // First deploy: returns 202 promptly (before builder finishes)
  const t0 = Date.now();
  const r1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(r1.status, 202);
  assert.ok(r1.body.job.jobId.startsWith("dep_"));
  assert.equal(r1.body.job.sha, repo.sha);
  assert.equal(r1.body.job.target, "x86_64");
  assert.ok(Date.now() - t0 < 2000, "POST must return promptly");

  // Wait for completion via GET
  const done1 = await waitUntil(async () => {
    const g = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    return g.body.job?.phase === "done" ? g.body.job : null;
  });
  assert.equal(done1.reusedApk, false);
  assert.equal(done1.error, null);
  assert.equal(builtShas.length, 1);
  assert.equal(host.installLog.length, 1);
  assert.equal(host.shellLog.length, 1);
  assert.deepEqual(host.shellLog[0].argv, ["am", "start", "-n", `${ANDROID_PACKAGE}/${ANDROID_ACTIVITY}`]);
  // State file exists at <home>/device-deploys/<project>/<slug>.json
  assert.equal(existsSync(deployStateFile("repo-happy", "main", home)), true);
  // Scratch cleaned up after success
  assert.equal(existsSync(seenScratches[0]), false, "scratch must be cleaned up on success");
  // GET by jobId works
  const byId = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${done1.jobId}`, { headers: LOCAL });
  assert.equal(byId.status, 200);
  assert.equal(byId.body.job.jobId, done1.jobId);

  // Second deploy of SAME sha -> reuses cached APK (builder not called again)
  const r2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(r2.status, 202);
  const done2 = await routes.deploy.waitForDeploy(ID);
  assert.equal(done2.phase, "done");
  assert.equal(done2.reusedApk, true);
  assert.equal(builtShas.length, 1, "same sha must reuse cached APK");
  assert.equal(host.installLog.length, 2);

  // Move branch forward -> MUST rebuild (not reuse stale APK)
  writeFileSync(join(repo.dir, "README.md"), "v2\n");
  repo.g("add", ".");
  repo.g("commit", "-m", "v2");
  const sha2 = repo.g("rev-parse", "HEAD");
  assert.notEqual(sha2, repo.sha);

  const r3 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(r3.status, 202);
  assert.equal(r3.body.job.sha, sha2);
  const done3 = await routes.deploy.waitForDeploy(ID);
  assert.equal(done3.phase, "done");
  assert.equal(done3.reusedApk, false, "moved branch must not reuse stale APK");
  assert.deepEqual(builtShas, [repo.sha, sha2]);

  // Third commit -> APK cache stays bounded to maxCachedApks (2)
  writeFileSync(join(repo.dir, "README.md"), "v3\n");
  repo.g("add", ".");
  repo.g("commit", "-m", "v3");
  const r4 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(r4.status, 202);
  await routes.deploy.waitForDeploy(ID);
  assert.equal(routes.deploy.listCachedApks().length, 2, "APK cache must be bounded to maxCachedApks");
});

// 4. Concurrent requests: same device gets 409 DEPLOY_BUSY; second device queues (1 build at a time per host)
test("concurrent requests: same device refused with 409 DEPLOY_BUSY; different device serialized to one build per host", async () => {
  const repo = makeGitRepo("repo-conc");
  const { home, scratchRoot } = makeSandbox("sb-conc");
  let activeBuilds = 0;
  let maxConcurrentBuilds = 0;
  let releaseFirst;
  const firstEntered = new Promise((r) => {
    const check = () => r();
    releaseFirst = { entered: check, gate: null };
  });
  let unblockFirst;
  const firstGate = new Promise((r) => { unblockFirst = r; });

  const { routes, port } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        activeBuilds++;
        maxConcurrentBuilds = Math.max(maxConcurrentBuilds, activeBuilds);
        try {
          if (activeBuilds === 1 && releaseFirst.entered) {
            const fn = releaseFirst.entered;
            releaseFirst.entered = null;
            fn();
            await firstGate;
          }
          const p = join(outDir, `VibeSquad-preview-${target}.apk`);
          writeFileSync(p, `APK:${sha}`);
          return p;
        } finally {
          activeBuilds--;
        }
      },
    },
  });

  // Create a second branch so device 2 has a different sha (won't hit cache)
  repo.g("checkout", "-b", "other");
  writeFileSync(join(repo.dir, "other.txt"), "other\n");
  repo.g("add", ".");
  repo.g("commit", "-m", "other");
  repo.g("checkout", "main");

  const r1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(r1.status, 202);
  await firstEntered;

  // Same device while active -> 409 DEPLOY_BUSY with current job
  const dup = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, "DEPLOY_BUSY");
  assert.equal(dup.body.job.jobId, r1.body.job.jobId);

  // Different device on same host -> 202 queued, waits for host build slot
  const r2 = await api(port, "POST", `/__vibesquad/device/${ID2}/deploy`, { headers: LOCAL, body: { ref: "other" } });
  assert.equal(r2.status, 202);
  assert.equal(r2.body.job.phase, "queued");
  assert.equal(activeBuilds, 1, "second device must wait for host build slot");

  unblockFirst();
  const [d1, d2] = await Promise.all([routes.deploy.waitForDeploy(ID), routes.deploy.waitForDeploy(ID2)]);
  assert.equal(d1.phase, "done");
  assert.equal(d2.phase, "done");
  assert.equal(maxConcurrentBuilds, 1, "at most one build at a time per host");
});

// 5. Cancel kills process group (real child + grandchild) and cleans scratch
test("cancel kills the entire build process group (child + grandchild) and cleans scratch", async () => {
  const repo = makeGitRepo("repo-cancel");
  const { home, scratchRoot } = makeSandbox("sb-cancel");
  const pidFile = join(work, "cancel-pids.json");
  let scratchUsed = null;

  const { port } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ cwd, env, signal, onSpawn }) => {
        scratchUsed = cwd;
        const script = `
          const { spawn } = require("node:child_process");
          const { writeFileSync } = require("node:fs");
          const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
          writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grand: grand.pid }));
          setInterval(() => {}, 10000);
        `;
        const r = await runBuildProcess([process.execPath, "-e", script], { cwd, env, timeoutMs: 30_000, signal, onSpawn });
        if (r.cancelled) throw new DeployError("CANCELLED", "deploy cancelled");
        throw new Error("expected cancel");
      },
    },
  });

  const start = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(start.status, 202);

  const pids = await waitUntil(() => {
    if (!existsSync(pidFile)) return null;
    try { return JSON.parse(readFileSync(pidFile, "utf8")); } catch { return null; }
  });
  assert.equal(pidAlive(pids.child), true, "child should be alive before cancel");
  assert.equal(pidAlive(pids.grand), true, "grandchild should be alive before cancel");

  const cancel = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, { headers: LOCAL });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.job.phase, "cancelled");

  await waitUntil(() => !pidAlive(pids.child) && !pidAlive(pids.grand));
  assert.equal(pidAlive(pids.child), false, "child must be dead after cancel");
  assert.equal(pidAlive(pids.grand), false, "grandchild must be dead after cancel");
  assert.equal(existsSync(scratchUsed), false, "scratch must be cleaned up on cancel");

  // Cancelling when nothing is active -> 409 NO_ACTIVE_DEPLOY
  const again = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, { headers: LOCAL });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "NO_ACTIVE_DEPLOY");
});

// 6. Timeout kills process group and cleans scratch
test("timeout kills the entire build process group and marks job failed/BUILD_TIMEOUT", async () => {
  const repo = makeGitRepo("repo-timeout");
  const { home, scratchRoot } = makeSandbox("sb-timeout");
  const pidFile = join(work, "timeout-pids.json");
  let scratchUsed = null;

  const { routes, port } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      buildTimeoutMs: 250,
      builder: async ({ cwd, env, signal, timeoutMs, onSpawn }) => {
        scratchUsed = cwd;
        const script = `
          const { spawn } = require("node:child_process");
          const { writeFileSync } = require("node:fs");
          const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
          writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grand: grand.pid }));
          setInterval(() => {}, 10000);
        `;
        const r = await runBuildProcess([process.execPath, "-e", script], { cwd, env, timeoutMs, signal, onSpawn });
        if (r.timedOut) throw new DeployError("BUILD_TIMEOUT", "preview build timed out");
        throw new Error("expected timeout");
      },
    },
  });

  const start = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(start.status, 202);
  const done = await routes.deploy.waitForDeploy(ID);
  assert.equal(done.phase, "failed");
  assert.equal(done.code, "BUILD_TIMEOUT");

  if (existsSync(pidFile)) {
    const pids = JSON.parse(readFileSync(pidFile, "utf8"));
    await waitUntil(() => !pidAlive(pids.child) && !pidAlive(pids.grand));
    assert.equal(pidAlive(pids.child), false);
    assert.equal(pidAlive(pids.grand), false);
  }
  assert.equal(existsSync(scratchUsed), false, "scratch must be cleaned up on timeout");
});

// 7. Restart recovery (both crash reconciliation and graceful closeAll)
test("restart recovery marks in-flight jobs failed/INTERRUPTED and cleans leftover scratch", async () => {
  const repo = makeGitRepo("repo-restart");
  const { home, scratchRoot } = makeSandbox("sb-restart");

  // Simulate leftover managed scratch + in-flight state file from a crashed server
  const sc = createLocalScratch({ root: scratchRoot, project: "repo-restart", unit: "deploy-crashed-1", branch: "main", repoRoot: repo.dir });
  writeFileSync(join(sc.path, "junk.txt"), "leftover");
  const statePath = deployStateFile("repo-restart", "main", home);
  mkdirSync(join(home, "device-deploys", "repo-restart"), { recursive: true });
  writeFileSync(statePath, JSON.stringify({
    jobId: "dep_crashed01",
    deviceId: ID,
    project: "repo-restart",
    ref: "main",
    slug: "preview-main-test",
    sha: repo.sha,
    target: "x86_64",
    phase: "building",
    reusedApk: false,
    startedAt: "2026-12-24T20:00:00.000Z",
    updatedAt: "2026-12-24T20:00:05.000Z",
    finishedAt: null,
    code: null,
    error: null,
    serverPid: 999999,
    buildPid: null,
    scratch: sc.path,
    repoRoot: repo.dir,
  }));

  const mgr = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot });
  const recovered = mgr.getDeploy(ID);
  assert.equal(recovered.jobId, "dep_crashed01");
  assert.equal(recovered.phase, "failed");
  assert.equal(recovered.code, "INTERRUPTED");
  assert.match(recovered.error, /restart/i);
  assert.equal(existsSync(sc.path), false, "leftover scratch must be cleaned on restart recovery");
});

// 8. Error tail bounded and secrets/paths/serials redacted
test("error tail is bounded and redacts secrets, home paths, ANSI codes, and serials", () => {
  const huge = [
    ...Array.from({ length: 100 }, (_, i) => `noise line ${i}`),
    "\x1b[31mERROR\x1b[0m failed at /home/alice/secret/project",
    "Authorization: Bearer super_secret_token_value_12345",
    "VS_KS_PASS=mykeystorepass ANTHROPIC_API_KEY=sk-ant-api03-1234567890abcdef",
    "ghp_1234567890abcdefghij1234567890abcdef",
    "adb failed on emulator-5554 at 192.168.1.42:5555",
    "x".repeat(6000),
  ].join("\n");
  const tail = sanitizeErrorTail(huge, { maxBytes: 4096, maxLines: 40, homeDir: "/home/alice" });
  assert.ok(Buffer.byteLength(tail, "utf8") <= 4096, `tail bytes=${Buffer.byteLength(tail, "utf8")}`);
  assert.ok(tail.startsWith("… (truncated)\n"));
  assert.ok(!tail.includes("super_secret_token_value_12345"));
  assert.ok(!tail.includes("mykeystorepass"));
  assert.ok(!tail.includes("sk-ant-api03-1234567890abcdef"));
  assert.ok(!tail.includes("ghp_1234567890abcdefghij1234567890abcdef"));
  assert.ok(!tail.includes("/home/alice"));
  assert.ok(!tail.includes("emulator-5554"));
  assert.ok(!tail.includes("192.168.1.42:5555"));
  assert.ok(!tail.includes("\x1b["));
});

// 9. Scrubbed build env
test("buildScrubbedAndroidEnv strips VS/VIBESQUAD tokens, provider keys, signing vars, and NODE_OPTIONS", () => {
  const tmpHome = join(work, "scrub-home");
  const hostEnv = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: "/home/owner",
    VIBESQUAD_TOKEN: "vs-secret",
    VIBESQUAD_HOME: "/home/owner/.vibesquad",
    VS_KS_PASS: "keystore-secret",
    VS_LOCAL_TOKEN: "local-secret",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    OPENAI_API_KEY: "sk-openai-secret",
    GEMINI_API_KEY: "AIzaSecret",
    GH_TOKEN: "ghp_secret",
    NODE_OPTIONS: "--require /evil.js",
    ANDROID_HOME: "/opt/android-sdk",
    NDK_HOME: "/opt/android-sdk/ndk/26.1",
    JAVA_HOME: "/opt/jdk-17",
  };
  const env = buildScrubbedAndroidEnv(tmpHome, hostEnv, { home: "/home/owner" });
  assert.equal(env.HOME, tmpHome);
  assert.equal(env.TMPDIR, tmpHome);
  assert.equal(env.ANDROID_HOME, "/opt/android-sdk");
  assert.equal(env.NDK_HOME, "/opt/android-sdk/ndk/26.1");
  assert.equal(env.JAVA_HOME, "/opt/jdk-17");
  for (const forbidden of [
    "VIBESQUAD_TOKEN",
    "VIBESQUAD_HOME",
    "VS_KS_PASS",
    "VS_LOCAL_TOKEN",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GH_TOKEN",
    "NODE_OPTIONS",
  ]) {
    assert.equal(env[forbidden], undefined, `env must not contain ${forbidden}`);
  }
  assert.ok(!Object.keys(env).some((k) => k.startsWith("VIBESQUAD_") || k.startsWith("VS_")));
});

// 10. Missing SDK/NDK/JDK/Rust target gives specific readable error without starting a build
test("checkAndroidToolchain reports missing SDK, NDK, JDK, and Rust target specifically", () => {
  const emptyEnv = { ANDROID_HOME: join(work, "no-sdk"), NDK_HOME: join(work, "no-ndk"), JAVA_HOME: join(work, "no-jdk"), PATH: "" };
  const failingExec = () => { throw new Error("ENOENT"); };
  assert.throws(
    () => checkAndroidToolchain({ target: "x86_64", env: emptyEnv, exec: failingExec, home: join(work, "no-home") }),
    (e) => {
      assert.equal(e.code, "MISSING_TOOLCHAIN");
      assert.equal(e.status, 503);
      assert.match(e.message, /Android SDK/);
      assert.match(e.message, /Android NDK/);
      assert.match(e.message, /JDK/);
      assert.match(e.message, /x86_64-linux-android/);
      return true;
    },
  );
});

// 11. Installing does not take or break an active StreamLease
test("deploy install + launch does not disturb an active StreamLease", async () => {
  const repo = makeGitRepo("repo-lease");
  const { home, scratchRoot } = makeSandbox("sb-lease");
  const { host, routes, port } = await startServer({ deployOpts: { repoRoot: repo.dir, home, scratchRoot } });

  const stream = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  await stream.start();
  assert.equal(host.leaseState(ID), "active");

  const r = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(r.status, 202);
  const done = await routes.deploy.waitForDeploy(ID);
  assert.equal(done.phase, "done");
  assert.equal(host.leaseState(ID), "active", "stream lease must remain active during and after deploy");

  await stream.stop("TEST_DONE");
  assert.equal(host.leaseState(ID), "none");
});

// 12. VS_DEVICE_FAKE=1 built-in fake builder: happy path and failure path
test("VS_DEVICE_FAKE=1 built-in fake builder walks phases for success and failure without SDK", async () => {
  const repo = makeGitRepo("repo-fake");
  const { home, scratchRoot } = makeSandbox("sb-fake");
  const { host, routes, port } = await startServer({
    deployOpts: { repoRoot: repo.dir, home, scratchRoot, fakeStepDelayMs: 10 },
  });

  // Success path
  const ok = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(ok.status, 202);
  const doneOk = await routes.deploy.waitForDeploy(ID);
  assert.equal(doneOk.phase, "done");
  assert.equal(host.installLog.length, 1);

  // Failure path via fake/fail ref
  const failBuild = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "fake/fail" } });
  assert.equal(failBuild.status, 202);
  const doneFail = await routes.deploy.waitForDeploy(ID);
  assert.equal(doneFail.phase, "failed");
  assert.equal(doneFail.code, "BUILD_FAILED");
  assert.match(doneFail.error, /fake_broken|FAILED/);

  // Failure path in installing phase
  const failInst = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "fake/fail-installing" } });
  assert.equal(failInst.status, 202);
  const doneInst = await routes.deploy.waitForDeploy(ID);
  assert.equal(doneInst.phase, "failed");
  assert.equal(doneInst.code, "INSTALL_FAILED");
});
