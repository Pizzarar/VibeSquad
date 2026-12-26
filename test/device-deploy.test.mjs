// @and P5a (idea-2868): server-side branch -> preview APK -> install -> launch deploy tests.
// Uses fake builder + fake adb (no SDK/NDK/JDK/Rust required).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { readLock, tryCreateLock } from "../runner/lock.mjs";
import {
  ANDROID_ACTIVITY,
  ANDROID_PACKAGE,
  DeployError,
  apkCacheDir,
  buildScrubbedAndroidEnv,
  checkAndroidToolchain,
  createDeviceDeployManager,
  deployStateDir,
  deployStateFile,
  runBuildProcess,
  sanitizeErrorTail,
} from "../server/device-deploy.mjs";
import {
  computeDeviceKey,
  createHostWithTransport,
  deviceKeySaltFile,
  loadOrCreateDeviceKeySalt,
} from "../server/device-host.mjs";
import { createFakeDeviceHost } from "../server/device-fake.mjs";
import { statSync } from "node:fs";
import { processStart } from "../server/file-lock.mjs";
import { createLocalScratch, readScratchRecords } from "../server/managed-scratch.mjs";
import { cancelDeferredScratchCleanup, flushDeferredScratchCleanups, pendingDeferredScratchCleanups } from "../server/team-worktrees.mjs";
import { DEVICE_SHUTDOWN_TIMEOUT_MS, createDeviceRoutes, deviceGate } from "../server/device-routes.mjs";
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
    ["POST", `/__vibesquad/device/${ID}/deploy/cancel`, { jobId: "dep_authcheck01" }],
    ["GET", `/__vibesquad/device/deploy/refs`, null],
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

  // L3: bug-tester and owner-playtest paired devices refused (403) on start, read, cancel, and refs
  const tester = await auth.redeemPairCode({ rawCode: auth.createPairCode(undefined, null, { role: "bug-tester", allowedTeams: ["squad-a"] }) });
  const playtest = await auth.redeemPairCode({ rawCode: auth.createPairCode(undefined, null, { role: "owner-playtest" }) });
  assert.equal(tester.state, "paired");
  assert.equal(playtest.state, "paired");
  for (const dev of [tester, playtest]) {
    const h = { "x-vs-device-token": dev.token };
    assert.equal((await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: h, body: { ref: "main" } })).status, 403, `${dev.role} POST deploy`);
    assert.equal((await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: h })).status, 403, `${dev.role} GET deploy`);
    assert.equal((await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, { headers: h, body: { jobId: "dep_authcheck01" } })).status, 403, `${dev.role} POST cancel`);
    assert.equal((await api(port, "GET", `/__vibesquad/device/deploy/refs`, { headers: h })).status, 403, `${dev.role} GET refs`);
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
  // State file exists at <home>/device-deploys/<project>/<jobId>.json
  assert.equal(existsSync(deployStateFile("repo-happy", done1.jobId, home)), true);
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

  const cancel = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, { headers: LOCAL, body: { jobId: start.body.job.jobId } });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.job.phase, "cancelled");

  await waitUntil(() => !pidAlive(pids.child) && !pidAlive(pids.grand));
  assert.equal(pidAlive(pids.child), false, "child must be dead after cancel");
  assert.equal(pidAlive(pids.grand), false, "grandchild must be dead after cancel");
  assert.equal(existsSync(scratchUsed), false, "scratch must be cleaned up on cancel");

  // Cancelling when nothing is active -> 409 NO_ACTIVE_DEPLOY
  const again = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, { headers: LOCAL, body: { jobId: start.body.job.jobId } });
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
  const statePath = deployStateFile("repo-restart", "dep_crashed01", home);
  mkdirSync(join(home, "device-deploys", "repo-restart"), { recursive: true });
  writeFileSync(statePath, JSON.stringify({
    jobId: "dep_crashed01",
    deviceId: ID,
    deviceKey: computeDeviceKey(loadOrCreateDeviceKeySalt(home), "fake", ID),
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
    serverProcessStart: "dead-boot/1",
    buildPid: null,
    buildProcessStart: null,
    scratch: sc.path,
    repoRoot: repo.dir,
  }));

  const mgr = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot });
  mgr.rememberDeviceKey(ID, createFakeDeviceHost({ home, devices: [{ id: ID, serial: ID, state: "device", kind: "emulator" }] }));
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
    "ghp_1234567890abcdefghij1234567890abcdef", // gitleaks:allow
    "adb failed on emulator-5554 at 192.168.1.42:5555",
    "x".repeat(6000),
  ].join("\n");
  const tail = sanitizeErrorTail(huge, { maxBytes: 4096, maxLines: 40, homeDir: "/home/alice" });
  assert.ok(Buffer.byteLength(tail, "utf8") <= 4096, `tail bytes=${Buffer.byteLength(tail, "utf8")}`);
  assert.ok(tail.startsWith("… (truncated)\n"));
  assert.ok(!tail.includes("super_secret_token_value_12345"));
  assert.ok(!tail.includes("mykeystorepass"));
  assert.ok(!tail.includes("sk-ant-api03-1234567890abcdef"));
  assert.ok(!tail.includes("ghp_1234567890abcdefghij1234567890abcdef")); // gitleaks:allow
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

// ---- Tier A review regression tests (H1, H2, M1, M2, M3, M4, L1, L2, L3) ----

function spawnSleeper() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
  return child;
}

// H1: two POSTs truly in parallel for the same device
test("H1: two parallel POSTs for the same device allow only one deploy and release slot on early failure", async () => {
  const repo = makeGitRepo("repo-h1");
  const { home, scratchRoot } = makeSandbox("sb-h1");
  let buildCalls = 0;
  const baseHost = createFakeDeviceHost({
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: ID, state: "device", kind: "emulator" }],
  });
  let online = true;
  const slowHost = {
    ...baseHost,
    async listDevices() {
      await new Promise((r) => setTimeout(r, 60));
      return online ? [{ id: ID, serial: ID, state: "device", kind: "emulator" }] : [];
    },
  };
  const { routes, port } = await startServer({
    host: slowHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        buildCalls++;
        await new Promise((r) => setTimeout(r, 40));
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });

  // Two truly concurrent POSTs for the same device while listDevices is in flight
  const [r1, r2] = await Promise.all([
    api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } }),
    api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } }),
  ]);
  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [202, 409], `expected [202, 409], got ${JSON.stringify(statuses)}`);
  const busy = r1.status === 409 ? r1 : r2;
  assert.equal(busy.body.code, "DEPLOY_BUSY");
  await routes.deploy.waitForDeploy(ID);
  assert.equal(buildCalls, 1, "only one build must run");

  // Early failure (UNKNOWN_DEVICE) must release the synchronous reservation
  online = false;
  const miss = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(miss.status, 404);
  assert.equal(miss.body.code, "UNKNOWN_DEVICE");

  online = true;
  const afterMiss = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(afterMiss.status, 202);
  await routes.deploy.waitForDeploy(ID);
});

// H2: live owner, dead owner, reused pid, and unsure owner
test("H2: reconcileOnStart protects live owner, recovers dead owner, and checks process start time for PID reuse", async () => {
  const repo = makeGitRepo("repo-h2");
  const { home, scratchRoot } = makeSandbox("sb-h2");
  const dir = deployStateDir("repo-h2", home);
  mkdirSync(dir, { recursive: true });

  const children = [];
  const track = (c) => { children.push(c); return c; };
  try {
    // 1. Live owner + live build: second manager MUST leave build alive, scratch intact, state untouched
    const liveOwner = track(spawnSleeper());
    const liveBuild = track(spawnSleeper());
    const scLive = createLocalScratch({ root: scratchRoot, project: "repo-h2", unit: "deploy-h2-live", branch: "main", repoRoot: repo.dir });
    writeFileSync(join(scLive.path, "marker.txt"), "live");
    const liveFile = join(dir, "dep_h2live01.json");
    writeFileSync(liveFile, JSON.stringify({
      jobId: "dep_h2live01",
      deviceId: ID,
      project: "repo-h2",
      ref: "main",
      slug: "preview-main-live",
      sha: repo.sha,
      target: "x86_64",
      phase: "building",
      reusedApk: false,
      startedAt: "2026-12-24T20:00:00.000Z",
      updatedAt: "2026-12-24T20:00:05.000Z",
      finishedAt: null,
      code: null,
      error: null,
      serverPid: liveOwner.pid,
      serverProcessStart: processStart(liveOwner.pid),
      buildPid: liveBuild.pid,
      buildProcessStart: processStart(liveBuild.pid),
      scratch: scLive.path,
      repoRoot: repo.dir,
    }));

    // 2. Dead owner + live stale build with matching start time: second manager MUST kill build, clean scratch, mark INTERRUPTED
    const deadOwner = track(spawnSleeper());
    const deadOwnerStart = processStart(deadOwner.pid);
    deadOwner.kill("SIGKILL");
    await waitUntil(() => !pidAlive(deadOwner.pid));
    const staleBuild = track(spawnSleeper());
    const scDead = createLocalScratch({ root: scratchRoot, project: "repo-h2", unit: "deploy-h2-dead", branch: "main", repoRoot: repo.dir });
    const deadFile = join(dir, "dep_h2dead01.json");
    writeFileSync(deadFile, JSON.stringify({
      jobId: "dep_h2dead01",
      deviceId: ID2,
      deviceKey: computeDeviceKey(loadOrCreateDeviceKeySalt(home), "fake", ID2),
      project: "repo-h2",
      ref: "main",
      slug: "preview-main-dead",
      sha: repo.sha,
      target: "x86_64",
      phase: "building",
      reusedApk: false,
      startedAt: "2026-12-24T20:00:00.000Z",
      updatedAt: "2026-12-24T20:00:05.000Z",
      finishedAt: null,
      code: null,
      error: null,
      serverPid: deadOwner.pid,
      serverProcessStart: deadOwnerStart,
      buildPid: staleBuild.pid,
      buildProcessStart: processStart(staleBuild.pid),
      scratch: scDead.path,
      repoRoot: repo.dir,
    }));

    // 3. Reused serverPid (live PID, different start time) + reused buildPid (live unrelated PID, different start time):
    //    MUST recover the job & clean scratch, but MUST NOT kill the unrelated buildPid!
    const reusedServer = track(spawnSleeper());
    const reusedBuild = track(spawnSleeper());
    const scReused = createLocalScratch({ root: scratchRoot, project: "repo-h2", unit: "deploy-h2-reused", branch: "main", repoRoot: repo.dir });
    const reusedFile = join(dir, "dep_h2reused1.json");
    writeFileSync(reusedFile, JSON.stringify({
      jobId: "dep_h2reused1",
      deviceId: "dev_fakeemulator03",
      deviceKey: computeDeviceKey(loadOrCreateDeviceKeySalt(home), "fake", "dev_fakeemulator03"),
      project: "repo-h2",
      ref: "main",
      slug: "preview-main-reused",
      sha: repo.sha,
      target: "x86_64",
      phase: "building",
      reusedApk: false,
      startedAt: "2026-12-24T20:00:00.000Z",
      updatedAt: "2026-12-24T20:00:05.000Z",
      finishedAt: null,
      code: null,
      error: null,
      serverPid: reusedServer.pid,
      serverProcessStart: "different-boot-id/1",
      buildPid: reusedBuild.pid,
      buildProcessStart: "different-boot-id/2",
      scratch: scReused.path,
      repoRoot: repo.dir,
    }));

    // 4. Unsure owner (live PID with missing serverProcessStart): MUST leave job, build, and scratch untouched
    const unsureOwner = track(spawnSleeper());
    const unsureBuild = track(spawnSleeper());
    const scUnsure = createLocalScratch({ root: scratchRoot, project: "repo-h2", unit: "deploy-h2-unsure", branch: "main", repoRoot: repo.dir });
    const unsureFile = join(dir, "dep_h2unsure1.json");
    writeFileSync(unsureFile, JSON.stringify({
      jobId: "dep_h2unsure1",
      deviceId: "dev_fakeemulator04",
      project: "repo-h2",
      ref: "main",
      slug: "preview-main-unsure",
      sha: repo.sha,
      target: "x86_64",
      phase: "building",
      reusedApk: false,
      startedAt: "2026-12-24T20:00:00.000Z",
      updatedAt: "2026-12-24T20:00:05.000Z",
      finishedAt: null,
      code: null,
      error: null,
      serverPid: unsureOwner.pid,
      serverProcessStart: null,
      buildPid: unsureBuild.pid,
      buildProcessStart: processStart(unsureBuild.pid),
      scratch: scUnsure.path,
      repoRoot: repo.dir,
    }));

    // Run second manager's reconcileOnStart
    const mgr2 = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot });
    const h2Fake = createFakeDeviceHost({
      home,
      devices: [
        { id: ID2, serial: ID2, state: "device", kind: "emulator" },
        { id: "dev_fakeemulator03", serial: "dev_fakeemulator03", state: "device", kind: "emulator" },
      ],
    });
    mgr2.rememberDeviceKey(ID2, h2Fake);
    mgr2.rememberDeviceKey("dev_fakeemulator03", h2Fake);

    // Live owner survived untouched
    assert.equal(pidAlive(liveBuild.pid), true, "live owner's build must NOT be killed");
    assert.equal(existsSync(scLive.path), true, "live owner's scratch must NOT be deleted");
    assert.equal(JSON.parse(readFileSync(liveFile, "utf8")).phase, "building", "live owner's job state must remain building");

    // Unsure owner survived untouched
    assert.equal(pidAlive(unsureBuild.pid), true, "unsure owner's build must NOT be killed");
    assert.equal(existsSync(scUnsure.path), true, "unsure owner's scratch must NOT be deleted");
    assert.equal(JSON.parse(readFileSync(unsureFile, "utf8")).phase, "building", "unsure owner's job state must remain building");

    // Dead owner recovered
    await waitUntil(() => !pidAlive(staleBuild.pid));
    assert.equal(pidAlive(staleBuild.pid), false, "dead owner's matching build must be killed");
    assert.equal(existsSync(scDead.path), false, "dead owner's scratch must be cleaned");
    assert.equal(mgr2.getDeployById(ID2, "dep_h2dead01").code, "INTERRUPTED");

    // Reused PID: job recovered, scratch cleaned, unrelated buildPid NOT killed
    assert.equal(existsSync(scReused.path), false, "reused-server-pid job's scratch must be cleaned");
    assert.equal(mgr2.getDeployById("dev_fakeemulator03", "dep_h2reused1").code, "INTERRUPTED");
    assert.equal(pidAlive(reusedBuild.pid), true, "reused buildPid with different start time must NOT be killed");
  } finally {
    for (const c of children) {
      try { c.kill("SIGKILL"); } catch {}
    }
  }
});

// M1: APK eviction during install (including from a second manager)
test("M1: pruneApkCache does not evict an APK while install is reading it, including from a second manager", async () => {
  const repo = makeGitRepo("repo-m1");
  const { home, scratchRoot } = makeSandbox("sb-m1");

  let installEntered;
  const enteredP = new Promise((r) => { installEntered = r; });
  let releaseInstall;
  const installGate = new Promise((r) => { releaseInstall = r; });
  let installingPath = null;
  let apkExistedAtEnd = false;

  const baseHost = createFakeDeviceHost({
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [
      { id: ID, serial: ID, state: "device", kind: "emulator" },
      { id: ID2, serial: ID2, state: "device", kind: "emulator" },
    ],
  });
  const host1 = {
    ...baseHost,
    async install(id, apkPath) {
      installingPath = apkPath;
      installEntered();
      await installGate;
      apkExistedAtEnd = existsSync(apkPath);
      return { ok: true, stageCleanup: "ok" };
    },
  };

  const makeBuilder = () => async ({ outDir, target, sha }) => {
    const p = join(outDir, `VibeSquad-preview-${target}.apk`);
    writeFileSync(p, `APK:${sha}:${target}`);
    return p;
  };

  const mgr1 = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot, maxCachedApks: 1, builder: makeBuilder() });
  const mgr2 = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot, maxCachedApks: 1, builder: makeBuilder() });

  await mgr1.startDeploy({ host: host1, deviceId: ID, ref: "main" });
  await enteredP;
  assert.ok(installingPath && existsSync(installingPath), "APK should exist at install start");

  // Commit v2 on a second branch and deploy from a SECOND manager (maxCachedApks: 1) -> triggers pruneApkCache
  repo.g("checkout", "-b", "v2");
  writeFileSync(join(repo.dir, "v2.txt"), "v2\n");
  repo.g("add", ".");
  repo.g("commit", "-m", "v2");
  repo.g("checkout", "main");

  await mgr2.startDeploy({ host: baseHost, deviceId: ID2, ref: "v2" });
  const d2 = await mgr2.waitForDeploy(ID2);
  assert.equal(d2.phase, "done");

  // The APK still being installed by mgr1 MUST NOT have been evicted!
  assert.equal(existsSync(installingPath), true, "APK in use by install must survive eviction by second manager");

  releaseInstall();
  const d1 = await mgr1.waitForDeploy(ID);
  assert.equal(d1.phase, "done");
  assert.equal(apkExistedAtEnd, true, "APK must still exist when install completes");
});

// M2: same ref on two devices, per-job state files, crash recovery cleans both, finished job bound
test("M2: same ref on two devices uses separate job files, crash recovery cleans both, and finished jobs are bounded", async () => {
  const repo = makeGitRepo("repo-m2");
  const { home, scratchRoot } = makeSandbox("sb-m2");
  const host = createFakeDeviceHost({
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [
      { id: ID, serial: ID, state: "device", kind: "emulator" },
      { id: ID2, serial: ID2, state: "device", kind: "emulator" },
    ],
  });

  const mgr = createDeviceDeployManager({
    repoRoot: repo.dir,
    home,
    scratchRoot,
    maxRetainedJobs: 3,
    builder: async ({ outDir, target, sha }) => {
      const p = join(outDir, `VibeSquad-preview-${target}.apk`);
      writeFileSync(p, `APK:${sha}`);
      return p;
    },
  });

  // Deploy the SAME ref ("main") to two different devices
  const j1 = await mgr.startDeploy({ host, deviceId: ID, ref: "main" });
  const j2 = await mgr.startDeploy({ host, deviceId: ID2, ref: "main" });
  await Promise.all([mgr.waitForDeploy(ID), mgr.waitForDeploy(ID2)]);

  const dir = deployStateDir("repo-m2", home);
  const jsonFiles = readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.equal(jsonFiles.length, 2, "two devices deploying the same ref must produce two distinct state files");
  assert.ok(jsonFiles.includes(`${j1.jobId}.json`));
  assert.ok(jsonFiles.includes(`${j2.jobId}.json`));

  // Simulate crash of two devices deploying the same ref: both scratches must be cleaned
  const scA = createLocalScratch({ root: scratchRoot, project: "repo-m2", unit: "deploy-m2-a", branch: "main", repoRoot: repo.dir });
  const scB = createLocalScratch({ root: scratchRoot, project: "repo-m2", unit: "deploy-m2-b", branch: "main", repoRoot: repo.dir });
  for (const [jid, dev, sc] of [["dep_crash_a", ID, scA], ["dep_crash_b", ID2, scB]]) {
    writeFileSync(join(dir, `${jid}.json`), JSON.stringify({
      jobId: jid,
      deviceId: dev,
      deviceKey: computeDeviceKey(loadOrCreateDeviceKeySalt(home), "fake", dev),
      project: "repo-m2",
      ref: "main",
      slug: "preview-main-same",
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
      serverProcessStart: "dead-boot/1",
      buildPid: null,
      buildProcessStart: null,
      scratch: sc.path,
      repoRoot: repo.dir,
    }));
  }
  const mgr2 = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot, maxRetainedJobs: 3 });
  const m2Fake = createFakeDeviceHost({
    home,
    devices: [
      { id: ID, serial: ID, state: "device", kind: "emulator" },
      { id: ID2, serial: ID2, state: "device", kind: "emulator" },
    ],
  });
  mgr2.rememberDeviceKey(ID, m2Fake);
  mgr2.rememberDeviceKey(ID2, m2Fake);
  assert.equal(existsSync(scA.path), false, "first device scratch must be cleaned");
  assert.equal(existsSync(scB.path), false, "second device scratch must be cleaned");
  assert.equal(mgr2.getDeployById(ID, "dep_crash_a").code, "INTERRUPTED");
  assert.equal(mgr2.getDeployById(ID2, "dep_crash_b").code, "INTERRUPTED");

  // Finished state files are bounded by maxRetainedJobs (3)
  const afterPrune = readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.ok(afterPrune.length <= 3, `expected <= 3 retained job files, got ${afterPrune.length}`);
});

// M3: cancel during install never launches; unabortable install reports truthfully and blocks overlap
test("M3: cancel during install never launches and unabortable install blocks overlapping deploy", async () => {
  const repo = makeGitRepo("repo-m3-cancel");
  const { home, scratchRoot } = makeSandbox("sb-m3-cancel");
  let installEntered;
  const enteredP = new Promise((r) => { installEntered = r; });
  let releaseInstall;
  const installGate = new Promise((r) => { releaseInstall = r; });
  const shellCalls = [];

  const hangingHost = {
    kind: "fake",
    targetKey: "fake-hang",
    deviceKey(id) { return computeDeviceKey(loadOrCreateDeviceKeySalt(home), "fake-hang", id); },
    async listDevices() { return [{ id: ID, serial: ID, state: "device", kind: "emulator" }]; },
    async install(_id, _apkPath) {
      // Intentionally ignores AbortSignal to simulate an install that cannot be stopped safely
      installEntered();
      await installGate;
      return { ok: true, stageCleanup: "ok" };
    },
    async shell(id, argv) {
      shellCalls.push({ id, argv });
      return { code: 0, stdout: "", stderr: "" };
    },
  };

  const { routes, port } = await startServer({
    host: hangingHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      cancelWaitMs: 100,
      builder: async ({ outDir, target, sha }) => {
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });

  const start = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(start.status, 202);
  await enteredP;

  const t0 = Date.now();
  const cancel = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, { headers: LOCAL, body: { jobId: start.body.job.jobId } });
  assert.ok(Date.now() - t0 < 1500, "cancel during hanging install must return promptly");
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.job.phase, "cancelled");
  assert.equal(cancel.body.job.code, "CANCELLED_INSTALL_IN_FLIGHT");
  assert.match(cancel.body.job.error, /install/i);

  // Overlapping deploy to the same device MUST be refused while the unabortable install is still running
  const overlap = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(overlap.status, 409);
  assert.equal(overlap.body.code, "DEPLOY_BUSY");

  // Even when the hanging install finally finishes, launch MUST NEVER run
  releaseInstall();
  await routes.deploy.waitForDeploy(ID);
  assert.equal(shellCalls.length, 0, "launch must NEVER run after cancel was accepted");

  // Once the install settled, a new deploy to this device is allowed again
  const next = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(next.status, 202);
});

// M3: closeAll during a hanging install returns inside budget and marks INTERRUPTED
test("M3: closeAll during a hanging install returns inside DEVICE_SHUTDOWN_TIMEOUT_MS and marks INTERRUPTED", async () => {
  const repo = makeGitRepo("repo-m3-close");
  const { home, scratchRoot } = makeSandbox("sb-m3-close");
  let installEntered;
  const enteredP = new Promise((r) => { installEntered = r; });
  let releaseInstall;
  const installGate = new Promise((r) => { releaseInstall = r; });
  const shellCalls = [];

  const hangingHost = {
    kind: "fake",
    targetKey: "fake-close-hang",
    deviceKey(id) { return computeDeviceKey(loadOrCreateDeviceKeySalt(home), "fake-close-hang", id); },
    async listDevices() { return [{ id: ID, serial: ID, state: "device", kind: "emulator" }]; },
    async install() {
      installEntered();
      await installGate;
      return { ok: true, stageCleanup: "ok" };
    },
    async shell(id, argv) {
      shellCalls.push({ id, argv });
      return { code: 0, stdout: "", stderr: "" };
    },
  };

  const { routes, port } = await startServer({
    host: hangingHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      shutdownWaitMs: 150,
      builder: async ({ outDir, target, sha }) => {
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });

  const start = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(start.status, 202);
  const jobId = start.body.job.jobId;
  await enteredP;

  const t0 = Date.now();
  await routes.closeAll();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < Math.min(2000, DEVICE_SHUTDOWN_TIMEOUT_MS), `closeAll took ${elapsed}ms, must be well inside budget`);

  const persisted = JSON.parse(readFileSync(deployStateFile("repo-m3-close", jobId, home), "utf8"));
  assert.equal(persisted.phase, "failed");
  assert.equal(persisted.code, "INTERRUPTED");

  releaseInstall();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(shellCalls.length, 0, "launch must NEVER run after closeAll");
});

// L1 & M4: body > 4 KiB gives 413 + closes socket; unfinished body gives 408 + closes socket; unauth oversized/unfinished refused without reading
test("L1/M4: oversized body -> 413, unfinished body -> 408, unauth oversized/unfinished refused without reading", async () => {
  const repo = makeGitRepo("repo-l1");
  const { home, scratchRoot } = makeSandbox("sb-l1");
  const { port } = await startServer({
    deployOpts: { repoRoot: repo.dir, home, scratchRoot },
    routesOpts: { bodyTimeoutMs: 150 },
  });

  // 1. Body over 4 KiB -> 413 BODY_TOO_LARGE and socket closes
  const big = JSON.stringify({ ref: "main", pad: "x".repeat(5000) });
  const r413 = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: `/__vibesquad/device/${ID}/deploy`,
      headers: { host: `localhost:${port}`, ...LOCAL, "content-type": "application/json", "transfer-encoding": "chunked" },
      setHost: false,
    }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()), conn: res.headers.connection }));
    });
    req.on("error", () => {}); // ignore EPIPE/ECONNRESET if server closes while writing
    req.write(big);
    req.end();
  });
  assert.equal(r413.status, 413);
  assert.equal(r413.body.code, "BODY_TOO_LARGE");
  assert.equal(r413.conn, "close");

  // 2. Unfinished body (slowloris) -> 408 BODY_TIMEOUT and socket closes
  const r408 = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: `/__vibesquad/device/${ID}/deploy`,
      headers: { host: `localhost:${port}`, ...LOCAL, "content-type": "application/json", "content-length": "100" },
      setHost: false,
    }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()), conn: res.headers.connection }));
    });
    req.on("error", () => {});
    req.write('{"ref":"ma'); // never finish
  });
  assert.equal(r408.status, 408);
  assert.equal(r408.body.code, "BODY_TIMEOUT");
  assert.equal(r408.conn, "close");

  // 3. Unauthenticated request with oversized/unfinished body -> 401 immediately without waiting to read body
  const t0 = Date.now();
  const rUnauth = await new Promise((resolve) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: `/__vibesquad/device/${ID}/deploy`,
      headers: { host: `localhost:${port}`, "content-type": "application/json", "content-length": "10485760" },
      setHost: false,
    }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, conn: res.headers.connection }));
    });
    req.on("error", () => {});
    req.flushHeaders(); // send NO body bytes at all!
  });
  assert.equal(rUnauth.status, 401);
  assert.equal(rUnauth.conn, "close");
  assert.ok(Date.now() - t0 < 1000, "unauth unfinished oversized request must be refused without waiting for body");
});

// L2: cached APK sha256 verification
test("L2: cached APK stores sha256 sidecar and rebuilds on mismatch or missing sidecar", async () => {
  const repo = makeGitRepo("repo-l2");
  const { home, scratchRoot } = makeSandbox("sb-l2");
  let buildCalls = 0;

  const { routes, port } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        buildCalls++;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK-VALID:${sha}:${buildCalls}`);
        return p;
      },
    },
  });

  await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  const d1 = await routes.deploy.waitForDeploy(ID);
  assert.equal(d1.phase, "done");
  assert.equal(buildCalls, 1);

  const apkFile = join(apkCacheDir("repo-l2", home), `${repo.sha.toLowerCase()}-x86_64.apk`);
  const shaFile = `${apkFile}.sha256`;
  assert.equal(existsSync(shaFile), true, "cached APK must have a .sha256 sidecar");

  // Tamper with APK bytes -> must rebuild
  writeFileSync(apkFile, "TAMPERED_BYTES");
  await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  const d2 = await routes.deploy.waitForDeploy(ID);
  assert.equal(d2.phase, "done");
  assert.equal(d2.reusedApk, false, "tampered cached APK must not be reused");
  assert.equal(buildCalls, 2);

  // Remove .sha256 sidecar -> must rebuild
  rmSync(shaFile, { force: true });
  await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  const d3 = await routes.deploy.waitForDeploy(ID);
  assert.equal(d3.phase, "done");
  assert.equal(d3.reusedApk, false, "cached APK without .sha256 sidecar must not be reused");
  assert.equal(buildCalls, 3);
});

// L3: scratch cleanup removes managed-scratch registry records
test("L3: scratch cleanup removes managed-scratch registry records on success, cancel, and restart recovery", async () => {
  const repo = makeGitRepo("repo-l3");
  const { home, scratchRoot } = makeSandbox("sb-l3");

  const { routes, port } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });

  // After success
  await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  await routes.deploy.waitForDeploy(ID);
  assert.equal(readScratchRecords(scratchRoot).length, 0, "registry record must be removed after deploy success");

  // After cancel
  repo.g("checkout", "-b", "cancel-branch");
  writeFileSync(join(repo.dir, "c.txt"), "cancel\n");
  repo.g("add", ".");
  repo.g("commit", "-m", "cancel");
  repo.g("checkout", "main");
  let buildStarted;
  const startedP = new Promise((r) => { buildStarted = r; });
  const { port: cancelPort } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ signal }) => {
        buildStarted();
        await new Promise((res, rej) => {
          signal.addEventListener("abort", () => rej(new DeployError("CANCELLED", "cancelled")), { once: true });
        });
      },
    },
  });
  const cancelStart = await api(cancelPort, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "cancel-branch" } });
  await startedP;
  const cRes = await api(cancelPort, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, { headers: LOCAL, body: { jobId: cancelStart.body.job.jobId } });
  assert.equal(cRes.status, 200);
  assert.equal(cRes.body.job.phase, "cancelled");
  assert.equal(readScratchRecords(scratchRoot).length, 0, "registry record must be removed after deploy cancel");

  // After restart recovery
  const sc = createLocalScratch({ root: scratchRoot, project: "repo-l3", unit: "deploy-l3-crash", branch: "main", repoRoot: repo.dir });
  assert.equal(readScratchRecords(scratchRoot).length, 1);
  const dir = deployStateDir("repo-l3", home);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "dep_l3crash1.json"), JSON.stringify({
    jobId: "dep_l3crash1",
    deviceId: ID,
    project: "repo-l3",
    ref: "main",
    slug: "preview-main-l3",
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
    serverProcessStart: "dead-boot/1",
    buildPid: null,
    buildProcessStart: null,
    scratch: sc.path,
    repoRoot: repo.dir,
  }));
  createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot });
  assert.equal(readScratchRecords(scratchRoot).length, 0, "registry record must be removed after restart recovery");
});

// ---- P5a2 Tier A review leftover regression tests (M1, L1, L3) ----

// P5a2 M1: cross-process per-device occupancy lock (live second process past staleMs, unabortable install past staleMs, crashed/reused owner, unsure owner TTL)
test("P5a2 M1: cross-process device occupancy never expires a proven live owner by age (install or CANCELLED_INSTALL_IN_FLIGHT), reaps dead/reused owners immediately, and bounds unsure owners", async () => {
  const repo = makeGitRepo("repo-p5a2-m1");
  const { home, scratchRoot } = makeSandbox("sb-p5a2-m1");
  const deployModUrl = pathToFileURL(join(import.meta.dirname, "..", "server", "device-deploy.mjs")).href;
  const STALE_MS = 100;
  const HOLD_PAST_STALE_MS = STALE_MS * 5 + 50; // 5.5x deviceLockStaleMs

  // Helper to spawn a real second Node process running createDeviceDeployManager against the same home.
  function spawnPeerDeployer(name, { cancelDuringInstall = false } = {}) {
    const dir = join(work, name);
    mkdirSync(dir, { recursive: true });
    const readyFile = join(dir, "ready.json");
    const cancelledFile = join(dir, "cancelled.json");
    const releaseFile = join(dir, "release");
    const scriptPath = join(dir, "peer.mjs");
    writeFileSync(scriptPath, `
      import { existsSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { createDeviceDeployManager } from ${JSON.stringify(deployModUrl)};
      import { computeDeviceKey, loadOrCreateDeviceKeySalt } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "server", "device-host.mjs")).href)};
      const mgr = createDeviceDeployManager({
        repoRoot: ${JSON.stringify(repo.dir)},
        home: ${JSON.stringify(home)},
        scratchRoot: ${JSON.stringify(scratchRoot)},
        cancelWaitMs: 80,
        builder: async ({ outDir, target, sha }) => {
          const p = join(outDir, \`VibeSquad-preview-\${target}.apk\`);
          writeFileSync(p, \`APK:\${sha}\`);
          return p;
        },
      });
      let installEntered;
      const enteredP = new Promise((r) => { installEntered = r; });
      const host = {
        kind: "fake",
        targetKey: "fake",
        deviceKey(id) { return computeDeviceKey(loadOrCreateDeviceKeySalt(${JSON.stringify(home)}), "fake", id); },
        async listDevices() { return [{ id: ${JSON.stringify(ID)}, serial: ${JSON.stringify(ID)}, state: "device", kind: "emulator" }]; },
        async install() {
          installEntered();
          while (!existsSync(${JSON.stringify(releaseFile)})) {
            await new Promise((r) => setTimeout(r, 20));
          }
          return { ok: true, stageCleanup: "ok" };
        },
        async shell() { return { code: 0, stdout: "", stderr: "" }; },
      };
      const job = await mgr.startDeploy({ host, deviceId: ${JSON.stringify(ID)}, ref: "main" });
      await enteredP;
      writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, jobId: job.jobId }));
      if (${JSON.stringify(cancelDuringInstall)}) {
        const c = await mgr.cancelDeploy(${JSON.stringify(ID)}, job.jobId);
        writeFileSync(${JSON.stringify(cancelledFile)}, JSON.stringify(c));
      }
      await mgr.waitForDeploy(${JSON.stringify(ID)});
    `);
    const child = spawn(process.execPath, [scriptPath], { stdio: "ignore" });
    return { child, readyFile, cancelledFile, releaseFile };
  }

  const { routes, port } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      deviceLockStaleMs: STALE_MS,
      builder: async ({ outDir, target, sha }) => {
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });

  const children = [];
  const devKey = computeDeviceKey(loadOrCreateDeviceKeySalt(home), "fake", ID);
  const lockPath = join(deployStateDir("repo-p5a2-m1", home), `device-${devKey}.lock`);
  try {
    // 1a. Live second process holds the device slot well past 5x deviceLockStaleMs during install -> MUST still answer 409 DEPLOY_BUSY
    const peer1 = spawnPeerDeployer("peer-live", { cancelDuringInstall: false });
    children.push(peer1.child);
    const ready1 = await waitUntil(() => existsSync(peer1.readyFile) ? JSON.parse(readFileSync(peer1.readyFile, "utf8")) : null);

    await new Promise((r) => setTimeout(r, HOLD_PAST_STALE_MS));
    // reconcileOnStart on a fresh manager must also keep a proven live owner's lock past staleMs
    createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot, deviceLockStaleMs: STALE_MS });
    assert.equal(existsSync(lockPath), true, "reconcileOnStart must not reap a proven live owner lock past staleMs");

    const busy1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(busy1.status, 409, "proven live owner held past 5x deviceLockStaleMs during install must still get 409");
    assert.equal(busy1.body.code, "DEPLOY_BUSY");
    assert.equal(busy1.body.job?.jobId, ready1.jobId, "second server must return the peer's running job");

    // Release peer1's install and wait for it to exit -> our server can now deploy
    writeFileSync(peer1.releaseFile, "go");
    await waitUntil(() => !pidAlive(peer1.child.pid));
    const afterPeer1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(afterPeer1.status, 202);
    assert.equal((await routes.deploy.waitForDeploy(ID)).phase, "done");

    // 1b. Live second process cancels during unabortable install (CANCELLED_INSTALL_IN_FLIGHT) and holds well past 5x deviceLockStaleMs -> MUST still answer 409
    const peerCancel = spawnPeerDeployer("peer-live-cancel", { cancelDuringInstall: true });
    children.push(peerCancel.child);
    await waitUntil(() => existsSync(peerCancel.cancelledFile));
    await new Promise((r) => setTimeout(r, HOLD_PAST_STALE_MS));

    createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot, deviceLockStaleMs: STALE_MS });
    assert.equal(existsSync(lockPath), true, "reconcileOnStart must not reap a proven live owner lock after CANCELLED_INSTALL_IN_FLIGHT");

    const busyCancel = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(busyCancel.status, 409, "proven live owner held past 5x deviceLockStaleMs after CANCELLED_INSTALL_IN_FLIGHT must still get 409");
    assert.equal(busyCancel.body.code, "DEPLOY_BUSY");
    assert.equal(busyCancel.body.job?.code, "CANCELLED_INSTALL_IN_FLIGHT");

    writeFileSync(peerCancel.releaseFile, "go");
    await waitUntil(() => !pidAlive(peerCancel.child.pid));
    const afterPeerCancel = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(afterPeerCancel.status, 202);
    assert.equal((await routes.deploy.waitForDeploy(ID)).phase, "done");

    // 2a. Crashed second process (SIGKILL while holding slot) -> our already-running server reaps the dead lock immediately and succeeds
    const peer2 = spawnPeerDeployer("peer-crash");
    children.push(peer2.child);
    await waitUntil(() => existsSync(peer2.readyFile));
    peer2.child.kill("SIGKILL");
    await waitUntil(() => !pidAlive(peer2.child.pid));

    const afterCrash = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(afterCrash.status, 202, "dead peer lock must be reaped immediately so a new deploy succeeds");
    assert.equal((await routes.deploy.waitForDeploy(ID)).phase, "done");

    // 2b. Live PID with mismatched processStart (PID reuse) -> reaped immediately even when startedAt is fresh
    const reusedPidOwner = spawnSleeper();
    children.push(reusedPidOwner);
    writeFileSync(lockPath, JSON.stringify({
      pid: reusedPidOwner.pid,
      startedAt: Date.now(),
      token: "reused-tok",
      processStart: "old-boot/1",
      jobId: "dep_reused_01",
      deviceId: ID,
    }));
    const afterReuse = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(afterReuse.status, 202, "mismatched processStart (PID reuse) must be reaped immediately");
    assert.equal((await routes.deploy.waitForDeploy(ID)).phase, "done");

    // 3a. Unsure owner (live PID with null processStart) blocks while fresh, then expires after deviceLockStaleMs
    const unsureOwner = spawnSleeper();
    children.push(unsureOwner);
    writeFileSync(lockPath, JSON.stringify({
      pid: unsureOwner.pid,
      startedAt: Date.now(),
      token: "unsure-tok",
      processStart: null,
      jobId: "dep_unsure_01",
      deviceId: ID,
    }));
    const busyFresh = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(busyFresh.status, 409);
    assert.equal(busyFresh.body.code, "DEPLOY_BUSY");

    await new Promise((r) => setTimeout(r, STALE_MS + 60));
    const afterStale = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(afterStale.status, 202, "unsure owner lock (missing processStart) must expire once staleMs elapses");
    assert.equal((await routes.deploy.waitForDeploy(ID)).phase, "done");

    // 3b. Unsure owner (live PID with recorded processStart, but getProcessStart unreadable/undefined) expires after deviceLockStaleMs
    const unreadableStartServer = await startServer({
      deployOpts: {
        repoRoot: repo.dir,
        home,
        scratchRoot,
        deviceLockStaleMs: STALE_MS,
        getProcessStart: () => undefined,
        builder: async ({ outDir, target, sha }) => {
          const p = join(outDir, `VibeSquad-preview-${target}.apk`);
          writeFileSync(p, `APK:${sha}`);
          return p;
        },
      },
    });
    writeFileSync(lockPath, JSON.stringify({
      pid: unsureOwner.pid,
      startedAt: Date.now(),
      token: "unreadable-tok",
      processStart: "some-boot/42",
      jobId: "dep_unreadable_01",
      deviceId: ID,
    }));
    const busyUnreadable = await api(unreadableStartServer.port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(busyUnreadable.status, 409, "unreadable processStart owner must block while fresh");

    await new Promise((r) => setTimeout(r, STALE_MS + 60));
    const afterUnreadableStale = await api(unreadableStartServer.port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(afterUnreadableStale.status, 202, "unreadable processStart owner must expire once staleMs elapses");
    assert.equal((await unreadableStartServer.routes.deploy.waitForDeploy(ID)).phase, "done");
  } finally {
    for (const c of children) {
      try { c.kill("SIGKILL"); } catch {}
    }
    for (const c of children) {
      if (c.pid && pidAlive(c.pid)) {
        try { await waitUntil(() => !pidAlive(c.pid), 2000, 10); } catch {}
      }
    }
  }
});

// P5a2 L1: pruneApkCache cannot unlink an APK out from under a concurrent pin/acquire
test("P5a2 L1: pruneApkCache and acquireCachedApk are serialized so a concurrent pin is never unlinked", async () => {
  const repo = makeGitRepo("repo-p5a2-l1");
  const { home, scratchRoot } = makeSandbox("sb-p5a2-l1");
  repo.g("checkout", "-b", "v2");
  writeFileSync(join(repo.dir, "v2.txt"), "v2\n");
  repo.g("add", ".");
  repo.g("commit", "-m", "v2");
  repo.g("checkout", "main");

  const baseHost = createFakeDeviceHost({
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [
      { id: ID, serial: ID, state: "device", kind: "emulator" },
      { id: ID2, serial: ID2, state: "device", kind: "emulator" },
    ],
  });

  let install2SawApk = null;
  const host2 = {
    ...baseHost,
    targetKey: "fake-l1-host2",
    async install(_id, apkPath) {
      install2SawApk = existsSync(apkPath);
      return { ok: true, stageCleanup: "ok" };
    },
  };

  const makeBuilder = () => async ({ outDir, target, sha }) => {
    const p = join(outDir, `VibeSquad-preview-${target}.apk`);
    writeFileSync(p, `APK:${sha}:${target}`);
    return p;
  };

  let raced = false;
  let mgr2StartPromise = null;
  let resolveMgr2AtLock;
  const mgr2AtLockP = new Promise((r) => { resolveMgr2AtLock = r; });
  let mgr2SawLockHeld = false;
  const cacheLockFile = `${join(apkCacheDir("repo-p5a2-l1", home), ".cache")}.lock`;
  const mgr2 = createDeviceDeployManager({
    repoRoot: repo.dir,
    home,
    scratchRoot,
    maxCachedApks: 1,
    builder: makeBuilder(),
    onAcquireCacheLock: () => {
      mgr2SawLockHeld = existsSync(cacheLockFile);
      resolveMgr2AtLock();
    },
  });
  const mgr1 = createDeviceDeployManager({
    repoRoot: repo.dir,
    home,
    scratchRoot,
    maxCachedApks: 1,
    builder: makeBuilder(),
    onBeforePruneUnlink: async () => {
      if (raced) return;
      raced = true;
      // Launch mgr2 deploying "main" right after pruneApkCache has snapshotted the folder and before it unlinks main's APK.
      mgr2StartPromise = mgr2.startDeploy({ host: host2, deviceId: ID2, ref: "main" });
      await mgr2AtLockP;
    },
  });

  // Prime cache with "main"
  await mgr1.startDeploy({ host: baseHost, deviceId: ID, ref: "main" });
  assert.equal((await mgr1.waitForDeploy(ID)).phase, "done");

  // Deploy "v2" -> triggers pruneApkCache (maxCachedApks: 1), pausing between snapshot and unlink while mgr2 tries to acquire "main"
  await mgr1.startDeploy({ host: baseHost, deviceId: ID, ref: "v2" });
  const d1 = await mgr1.waitForDeploy(ID);
  assert.equal(d1.phase, "done");
  assert.equal(raced, true, "onBeforePruneUnlink must have fired");
  assert.equal(mgr2SawLockHeld, true, "mgr1 must still hold .cache.lock when mgr2 reaches acquireCachedApk");

  await mgr2StartPromise;
  const d2 = await mgr2.waitForDeploy(ID2);
  assert.equal(d2.phase, "done");
  assert.equal(install2SawApk, true, "installer must never receive an APK unlinked by a concurrent prune");
});

// P5a2 L3: cache hit at preflight that misses after queue wait fails as MISSING_TOOLCHAIN (not BUILD_FAILED)
test("P5a2 L3: cache miss after queue wait re-checks toolchain and fails with MISSING_TOOLCHAIN", async () => {
  const repo = makeGitRepo("repo-p5a2-l3");
  const { home, scratchRoot } = makeSandbox("sb-p5a2-l3");

  // Pre-populate a valid cached APK + sha256 sidecar so startDeploy preflight skips checkToolchain
  const cacheDir = apkCacheDir("repo-p5a2-l3", home);
  mkdirSync(cacheDir, { recursive: true });
  const apkFile = join(cacheDir, `${repo.sha.toLowerCase()}-x86_64.apk`);
  const content = "CACHED_APK_BYTES";
  writeFileSync(apkFile, content);
  writeFileSync(`${apkFile}.sha256`, `${createHash("sha256").update(content).digest("hex")}\n`);

  const localHost = {
    kind: "local",
    targetKey: "local-l3-test",
    deviceKey(id) { return computeDeviceKey(loadOrCreateDeviceKeySalt(home), "local-l3-test", id); },
    async listDevices() { return [{ id: ID, serial: ID, state: "device", kind: "emulator" }]; },
    async install() { return { ok: true, stageCleanup: "ok" }; },
    async shell() { return { code: 0, stdout: "", stderr: "" }; },
  };

  let toolchainChecks = 0;
  const mgr = createDeviceDeployManager({
    repoRoot: repo.dir,
    home,
    scratchRoot,
    checkToolchain: () => {
      toolchainChecks++;
      throw new DeployError("MISSING_TOOLCHAIN", "Cannot build Android preview APK: missing Android SDK", { status: 503, missing: ["Android SDK"] });
    },
  });

  // Hold the cross-process host build lock with a live peer PID so the job queues after preflight
  const blocker = spawnSleeper();
  const buildLockPath = join(deployStateDir("repo-p5a2-l3", home), "build-local-l3-test.lock");
  try {
    assert.equal(tryCreateLock(buildLockPath, blocker.pid, { body: { token: "hold", processStart: processStart(blocker.pid) }, budgetMs: 0 }), true);

    const job = await mgr.startDeploy({ host: localHost, deviceId: ID, ref: "main" });
    assert.equal(job.phase, "queued");
    assert.equal(toolchainChecks, 0, "preflight should skip checkToolchain on a valid cache hit");

    // Evict the cached APK while the job is waiting for the host build slot, then release the lock
    rmSync(apkFile, { force: true });
    rmSync(`${apkFile}.sha256`, { force: true });
    rmSync(buildLockPath, { force: true });

    const done = await mgr.waitForDeploy(ID);
    assert.equal(done.phase, "failed");
    assert.equal(done.code, "MISSING_TOOLCHAIN", "cache miss after queue wait must report MISSING_TOOLCHAIN, not BUILD_FAILED");
    assert.equal(toolchainChecks, 1, "checkToolchain must run on the actual build path");
    assert.equal(readScratchRecords(scratchRoot).length, 0, "no scratch should be created when toolchain is missing");
  } finally {
    try { blocker.kill("SIGKILL"); } catch {}
    try { rmSync(buildLockPath, { force: true }); } catch {}
  }
});

// ---- P5b repair regression tests (H1, M2) ----

test("P5b H1: two-server lock contention reports peer job truthfully on GET/GET by id, refuses cancel without killing peer, and never returns older done job", async () => {
  const repo = makeGitRepo("repo-p5b-h1");
  repo.g("branch", "peer-branch");
  repo.g("branch", "old-done-branch");
  const { home, scratchRoot } = makeSandbox("sb-p5b-h1");
  const deployModUrl = pathToFileURL(join(import.meta.dirname, "..", "server", "device-deploy.mjs")).href;

  // Create an older finished job on this server first.
  const { routes, port } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  const oldStart = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "old-done-branch" } });
  assert.equal(oldStart.status, 202);
  const oldDone = await routes.deploy.waitForDeploy(ID);
  assert.equal(oldDone.phase, "done");
  assert.equal(oldDone.ref, "old-done-branch");

  // Spawn a real peer VS server process holding the device lock in installing phase.
  const peerDir = join(work, "peer-p5b-h1");
  mkdirSync(peerDir, { recursive: true });
  const readyFile = join(peerDir, "ready.json");
  const releaseFile = join(peerDir, "release");
  const scriptPath = join(peerDir, "peer.mjs");
  writeFileSync(scriptPath, `
    import { existsSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { createDeviceDeployManager } from ${JSON.stringify(deployModUrl)};
    import { computeDeviceKey, loadOrCreateDeviceKeySalt } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "server", "device-host.mjs")).href)};
    const mgr = createDeviceDeployManager({
      repoRoot: ${JSON.stringify(repo.dir)},
      home: ${JSON.stringify(home)},
      scratchRoot: ${JSON.stringify(scratchRoot)},
      builder: async ({ outDir, target, sha }) => {
        const p = join(outDir, \`VibeSquad-preview-\${target}.apk\`);
        writeFileSync(p, \`APK:\${sha}\`);
        return p;
      },
    });
    let entered;
    const enteredP = new Promise((r) => { entered = r; });
    const host = {
      kind: "fake",
      targetKey: "fake",
      deviceKey(id) { return computeDeviceKey(loadOrCreateDeviceKeySalt(${JSON.stringify(home)}), "fake", id); },
      async listDevices() { return [{ id: ${JSON.stringify(ID)}, serial: ${JSON.stringify(ID)}, state: "device", kind: "emulator" }]; },
      async install() {
        entered();
        while (!existsSync(${JSON.stringify(releaseFile)})) {
          await new Promise((r) => setTimeout(r, 20));
        }
        return { ok: true, stageCleanup: "ok" };
      },
      async shell() { return { code: 0, stdout: "", stderr: "" }; },
    };
    const job = await mgr.startDeploy({ host, deviceId: ${JSON.stringify(ID)}, ref: "peer-branch" });
    await enteredP;
    writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, jobId: job.jobId }));
    await mgr.waitForDeploy(${JSON.stringify(ID)});
  `);
  const peer = spawn(process.execPath, [scriptPath], { stdio: "ignore" });
  const devKey = computeDeviceKey(loadOrCreateDeviceKeySalt(home), "fake", ID);
  const lockPath = join(deployStateDir("repo-p5b-h1", home), `device-${devKey}.lock`);
  try {
    const ready = await waitUntil(() => existsSync(readyFile) ? JSON.parse(readFileSync(readyFile, "utf8")) : null);

    // 1. POST /deploy -> 409 DEPLOY_BUSY with otherServer: true and peer job
    const startBusy = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(startBusy.status, 409);
    assert.equal(startBusy.body.code, "DEPLOY_BUSY");
    assert.equal(startBusy.body.otherServer, true);
    assert.equal(startBusy.body.job?.jobId, ready.jobId);
    assert.equal(startBusy.body.job?.ref, "peer-branch");
    assert.equal(startBusy.body.job?.otherServer, true);

    // 2. GET /deploy -> MUST return peer's live job (NOT old-done-branch)
    const getStatus = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(getStatus.status, 200);
    assert.equal(getStatus.body.busy, true);
    assert.equal(getStatus.body.otherServer, true);
    assert.equal(getStatus.body.job?.jobId, ready.jobId);
    assert.equal(getStatus.body.job?.ref, "peer-branch");
    assert.equal(getStatus.body.job?.phase, "installing");

    // 3. GET /deploy/<peerJobId> -> MUST return peer's live state (NOT 404)
    const getById = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${ready.jobId}`, { headers: LOCAL });
    assert.equal(getById.status, 200);
    assert.equal(getById.body.job?.jobId, ready.jobId);
    assert.equal(getById.body.job?.ref, "peer-branch");
    assert.equal(getById.body.job?.otherServer, true);
    assert.equal(getById.body.job?.busy, true);

    // 4. POST /deploy/cancel -> MUST refuse with 409 DEPLOY_BUSY otherServer: true (NOT NO_ACTIVE_DEPLOY) and leave peer alive
    const cancelResp = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, { headers: LOCAL, body: { jobId: ready.jobId } });
    assert.equal(cancelResp.status, 409);
    assert.equal(cancelResp.body.code, "DEPLOY_BUSY");
    assert.equal(cancelResp.body.otherServer, true);
    assert.equal(pidAlive(peer.pid), true, "cancel on another server must never kill the peer process");

    // 5. Release peer -> wait for exit -> GET /deploy/<peerJobId> returns peer's real terminal done state
    writeFileSync(releaseFile, "go");
    await waitUntil(() => !pidAlive(peer.pid));
    const afterById = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${ready.jobId}`, { headers: LOCAL });
    assert.equal(afterById.status, 200);
    assert.equal(afterById.body.job?.phase, "done");
    assert.equal(afterById.body.job?.ref, "peer-branch");
    assert.equal(afterById.body.job?.otherServer, undefined, "finished job must not carry otherServer");

    // 5b. GET /deploy after peer releases lock returns the peer's finished record (not old-done-branch)
    const afterStatus = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(afterStatus.status, 200);
    assert.equal(afterStatus.body.job?.jobId, ready.jobId);
    assert.equal(afterStatus.body.job?.phase, "done");
    assert.equal(afterStatus.body.job?.ref, "peer-branch");
    assert.equal(afterStatus.body.otherServer, undefined);

    // 6. Peer lock with NO readable job record yet -> GET /deploy reports busy:true, otherServer:true, job:null (never older done job)
    const sleeper = spawnSleeper();
    try {
      writeFileSync(lockPath, JSON.stringify({
        pid: sleeper.pid,
        startedAt: Date.now(),
        token: "no-rec-tok",
        processStart: processStart(sleeper.pid),
        jobId: "dep_missing_rec_01",
        deviceKey: devKey,
      }));
      const noRecStatus = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
      assert.equal(noRecStatus.status, 200);
      assert.equal(noRecStatus.body.busy, true);
      assert.equal(noRecStatus.body.otherServer, true);
      assert.equal(noRecStatus.body.job, null, "must never return older finished job while peer holds lock");
    } finally {
      try { sleeper.kill("SIGKILL"); } catch {}
      try { rmSync(lockPath, { force: true }); } catch {}
    }
  } finally {
    try { peer.kill("SIGKILL"); } catch {}
  }
});

test("P5b M2: GET /__vibesquad/device/deploy/refs lists refs from the exact repo deploy builds", async () => {
  const repo = makeGitRepo("repo-p5b-m2");
  repo.g("checkout", "-b", "phone-preview-branch");
  writeFileSync(join(repo.dir, "feat.txt"), "hello\n");
  repo.g("add", ".");
  repo.g("commit", "-m", "Add phone preview feature");
  repo.g("checkout", "main");

  const { home, scratchRoot } = makeSandbox("sb-p5b-m2");
  const { port } = await startServer({ deployOpts: { repoRoot: repo.dir, home, scratchRoot } });

  const r = await api(port, "GET", `/__vibesquad/device/deploy/refs`, { headers: LOCAL });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.app, "VibeSquad");
  assert.equal(r.body.repo, "repo-p5b-m2");
  const refs = r.body.options.map((o) => o.ref);
  assert.ok(refs.includes("main"), `expected main in ${JSON.stringify(refs)}`);
  assert.ok(refs.includes("phone-preview-branch"), `expected phone-preview-branch in ${JSON.stringify(refs)}`);
});

// ---- idea-3681 / idea-3676 / idea-3686 regression tests ----

test("idea-3681: cancel requires valid jobId (400 BAD_JOB_ID), refuses mismatch (409 JOB_MISMATCH) without cancelling live job", async () => {
  const repo = makeGitRepo("repo-3681-cancel");
  const { home, scratchRoot } = makeSandbox("sb-3681-cancel");
  let buildStarted;
  const startedP = new Promise((r) => { buildStarted = r; });
  let releaseBuild;
  const gateP = new Promise((r) => { releaseBuild = r; });

  const { routes, port } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha, signal }) => {
        buildStarted();
        await new Promise((res, rej) => {
          const onAbort = () => rej(new DeployError("CANCELLED", "cancelled"));
          signal.addEventListener("abort", onAbort, { once: true });
          gateP.then(() => { signal.removeEventListener("abort", onAbort); res(); });
        });
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
    routesOpts: { bodyTimeoutMs: 150 },
  });

  const start = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(start.status, 202);
  const liveJobId = start.body.job.jobId;
  await startedP;

  // Missing jobId -> 400 BAD_JOB_ID
  const noBody = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, { headers: LOCAL });
  assert.equal(noBody.status, 400);
  assert.equal(noBody.body.code, "BAD_JOB_ID");

  // Invalid jobId -> 400 BAD_JOB_ID
  const badId = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, { headers: LOCAL, body: { jobId: "not-a-job-id" } });
  assert.equal(badId.status, 400);
  assert.equal(badId.body.code, "BAD_JOB_ID");

  // Oversized body on cancel -> 413 BODY_TOO_LARGE
  const bigCancel = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
    headers: LOCAL,
    body: JSON.stringify({ jobId: liveJobId, pad: "x".repeat(5000) }),
  });
  assert.equal(bigCancel.status, 413);
  assert.equal(bigCancel.body.code, "BODY_TOO_LARGE");

  // Unfinished body on cancel -> 408 BODY_TIMEOUT
  const slowCancel = await new Promise((resolve) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: `/__vibesquad/device/${ID}/deploy/cancel`,
      headers: { host: `localhost:${port}`, ...LOCAL, "content-type": "application/json", "content-length": "100" },
      setHost: false,
    }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on("error", () => {});
    req.write('{"jobId":"dep_');
  });
  assert.equal(slowCancel.status, 408);
  assert.equal(slowCancel.body.code, "BODY_TIMEOUT");

  // Mismatched jobId -> 409 JOB_MISMATCH with live job, live job untouched
  const mismatch = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
    headers: LOCAL,
    body: { jobId: "dep_staleold01" },
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.code, "JOB_MISMATCH");
  assert.equal(mismatch.body.job?.jobId, liveJobId);
  assert.equal(mismatch.body.job?.phase, "building");

  // Matching jobId still completes cleanly if we release the build
  releaseBuild();
  const finished = await routes.deploy.waitForDeploy(ID);
  assert.equal(finished.phase, "done");
  assert.equal(finished.jobId, liveJobId);
});

test("idea-3686: two DeviceHost instances (different random dev_ ids, same serial, same home) collide via salted deviceKey lock; salt race converges with 0600", async () => {
  const repo = makeGitRepo("repo-3686-keys");
  const { home, scratchRoot } = makeSandbox("sb-3686-keys");
  const hostModUrl = pathToFileURL(join(import.meta.dirname, "..", "server", "device-host.mjs")).href;

  // Concurrent child processes racing to create the salt must all end up with the exact same salt and mode 0600.
  const raceHome = join(work, "salt-race-home");
  mkdirSync(raceHome, { recursive: true });
  const results = await Promise.all(
    Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
      const code = `import { loadOrCreateDeviceKeySalt } from ${JSON.stringify(hostModUrl)}; process.stdout.write(loadOrCreateDeviceKeySalt(${JSON.stringify(raceHome)}));`;
      const c = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      c.stdout.on("data", (d) => { out += d; });
      c.on("exit", (rc) => (rc === 0 ? resolve(out.trim()) : reject(new Error(`exit ${rc}`))));
      c.on("error", reject);
    })),
  );
  assert.equal(new Set(results).size, 1, "all racing processes must converge on one salt");
  assert.match(results[0], /^[0-9a-f]{64}$/);
  if (process.platform !== "win32") {
    const mode = statSync(deviceKeySaltFile(raceHome)).mode & 0o777;
    assert.equal(mode, 0o600, `salt file must be 0600, got ${mode.toString(8)}`);
  }

  // Two DeviceHost instances with the same transport (same raw serial "RF8M1234ABC") mint distinct random dev_ ids,
  // yet compute the same deviceKey for the same targetKey and distinct keys for different targetKeys.
  const makeFakeTransport = (serial = "RF8M1234ABC") => ({
    remote: false,
    listeners: async () => ["127.0.0.1:5137"],
    run: async (_file, args) => {
      if (args[2] === "devices") return { code: 0, stdout: `List of devices attached\n${serial}\tdevice\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    spawn: () => { throw new Error("not used"); },
    connect: () => { throw new Error("not used"); },
    portFree: async () => true,
    stage: async (localPath, fn) => ({ value: await fn(localPath), cleanup: "ok" }),
    sdkPaths: async () => ({ adb: "fake-adb", emulator: null, sdkRoot: "/fake" }),
  });

  const hostA = createHostWithTransport(makeFakeTransport("RF8M1234ABC"), { targetKey: "local", home });
  const hostB = createHostWithTransport(makeFakeTransport("RF8M1234ABC"), { targetKey: "local", home });
  const hostOtherTarget = createHostWithTransport(makeFakeTransport("RF8M1234ABC"), { targetKey: "ssh:mediapp", home });

  const devA = (await hostA.listDevices())[0];
  const devB = (await hostB.listDevices())[0];
  const devOther = (await hostOtherTarget.listDevices())[0];
  assert.notEqual(devA.id, devB.id, "two DeviceHost instances mint different random dev_ ids");
  assert.equal(hostA.deviceKey(devA.id), hostB.deviceKey(devB.id), "same serial + same targetKey -> same deviceKey");
  assert.notEqual(hostA.deviceKey(devA.id), hostOtherTarget.deviceKey(devOther.id), "same serial + different targetKey -> different deviceKey");
  const realKey = hostA.deviceKey(devA.id);

  // Two real processes with DIFFERENT random dev_ ids for the SAME serial share the lock!
  const deployModUrl = pathToFileURL(join(import.meta.dirname, "..", "server", "device-deploy.mjs")).href;
  const peerDir = join(work, "peer-3686-diff-id");
  mkdirSync(peerDir, { recursive: true });
  const readyFile = join(peerDir, "ready.json");
  const releaseFile = join(peerDir, "release");
  const peerScript = join(peerDir, "peer.mjs");
  writeFileSync(peerScript, `
    import { existsSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { createDeviceDeployManager } from ${JSON.stringify(deployModUrl)};
    import { createHostWithTransport } from ${JSON.stringify(hostModUrl)};
    const mgr = createDeviceDeployManager({
      repoRoot: ${JSON.stringify(repo.dir)},
      home: ${JSON.stringify(home)},
      scratchRoot: ${JSON.stringify(scratchRoot)},
      builder: async ({ outDir, target, sha }) => {
        const p = join(outDir, \`VibeSquad-preview-\${target}.apk\`);
        writeFileSync(p, \`APK:\${sha}\`);
        return p;
      },
    });
    let entered;
    const enteredP = new Promise((r) => { entered = r; });
    const h = createHostWithTransport({
      remote: false,
      listeners: async () => ["127.0.0.1:5137"],
      run: async (_file, args) => {
        if (args[2] === "devices") return { code: 0, stdout: "List of devices attached\\nRF8M1234ABC\\tdevice\\n", stderr: "" };
        if (args[4] === "install") {
          entered();
          while (!existsSync(${JSON.stringify(releaseFile)})) await new Promise((r) => setTimeout(r, 20));
          return { code: 0, stdout: "Success\\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      spawn: () => { throw new Error("not used"); },
      connect: () => { throw new Error("not used"); },
      portFree: async () => true,
      stage: async (localPath, fn) => ({ value: await fn(localPath), cleanup: "ok" }),
      sdkPaths: async () => ({ adb: "fake-adb", emulator: null, sdkRoot: "/fake" }),
    }, { targetKey: "local", home: ${JSON.stringify(home)} });
    const d = (await h.listDevices())[0];
    const job = await mgr.startDeploy({ host: h, deviceId: d.id, ref: "main" });
    await enteredP;
    writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ devId: d.id, jobId: job.jobId }));
    await mgr.waitForDeploy(d.id);
  `);
  const peer = spawn(process.execPath, [peerScript], { stdio: "ignore" });
  try {
    const ready = await waitUntil(() => existsSync(readyFile) ? JSON.parse(readFileSync(readyFile, "utf8")) : null);
    assert.notEqual(ready.devId, devA.id, "peer process minted a different random dev_ id");

    const { port } = await startServer({
      host: hostA,
      deployOpts: { repoRoot: repo.dir, home, scratchRoot },
    });
    const busy = await api(port, "POST", `/__vibesquad/device/${devA.id}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(busy.status, 409);
    assert.equal(busy.body.code, "DEPLOY_BUSY");
    assert.equal(busy.body.otherServer, true);
    assert.equal(busy.body.job?.deviceId, devA.id, "publicView must return caller's deviceId, not peer's foreign id");
    assert.equal(busy.body.job?.otherServer, true);
    assert.equal(JSON.stringify(busy.body).includes("RF8M1234ABC"), false, "raw serial must never appear in HTTP response");
    assert.equal(JSON.stringify(busy.body).includes(realKey), false, "deviceKey must never appear in HTTP response");
    assert.equal(sanitizeErrorTail(`boom ${realKey}`).includes(realKey), false, "sanitizeErrorTail must redact deviceKey");

    // Host without deviceKey -> refused with 503 DEVICE_KEY_UNAVAILABLE (no fallback to random dev_ id)
    const mgrNoKey = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot });
    await assert.rejects(
      () => mgrNoKey.startDeploy({
        host: { kind: "fake", targetKey: "nokey", async listDevices() { return [{ id: ID, serial: ID, state: "device", kind: "emulator" }]; } },
        deviceId: ID,
        ref: "main",
      }),
      (e) => e instanceof DeployError && e.status === 503 && e.code === "DEVICE_KEY_UNAVAILABLE",
    );

    // readBusyJobFromLock ignores missing or mismatched deviceKey (old records / old locks)
    const oldLock = { pid: process.pid, jobId: ready.jobId };
    assert.equal(mgrNoKey.readBusyJobFromLock(oldLock, realKey), null, "lock without deviceKey must not match");
    assert.equal(mgrNoKey.readBusyJobFromLock({ ...oldLock, deviceKey: `dk_${"0".repeat(64)}` }, realKey), null, "mismatched deviceKey must not match");

    writeFileSync(releaseFile, "go");
    await waitUntil(() => !pidAlive(peer.pid));
  } finally {
    try { peer.kill("SIGKILL"); } catch {}
  }
});

test("idea-3686: GET status does not boot device host; active peer disk record carries otherServer, finished/own do not", async () => {
  const repo = makeGitRepo("repo-3686-status");
  const { home, scratchRoot } = makeSandbox("sb-3686-status");
  let getHostCalls = 0;
  const fakeHost = createFakeDeviceHost({ home, devices: [{ id: ID, serial: "SER-STATUS-1", state: "device", kind: "emulator" }] });
  const { routes, port } = await startServer({
    deployOpts: { repoRoot: repo.dir, home, scratchRoot },
    routesOpts: {
      getHost: () => {
        getHostCalls++;
        return fakeHost;
      },
    },
  });

  // GET /deploy before any host access must NOT invoke getHost()
  const coldGet = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
  assert.equal(coldGet.status, 200);
  assert.equal(coldGet.body.job, null);
  assert.equal(getHostCalls, 0, "GET /deploy must not start or boot the device host");

  // Populate deviceKey via rememberDeviceKey (same as GET /list)
  routes.deploy.rememberDeviceKey(ID, fakeHost);
  const devKey = fakeHost.deviceKey(ID);
  const dir = deployStateDir("repo-3686-status", home);
  mkdirSync(dir, { recursive: true });

  // Active job owned by another live PID (use parent pid) with a matching live lock file
  const peerActiveId = "dep_peeractive1";
  const peerLockFile = join(dir, `device-${devKey}.lock`);
  writeFileSync(peerLockFile, JSON.stringify({
    pid: process.ppid,
    startedAt: Date.now(),
    token: "peer-active-tok",
    processStart: processStart(process.ppid),
    jobId: peerActiveId,
    deviceKey: devKey,
  }));
  writeFileSync(join(dir, `${peerActiveId}.json`), JSON.stringify({
    jobId: peerActiveId,
    deviceId: "dev_foreignid99",
    deviceKey: devKey,
    project: "repo-3686-status",
    ref: "peer-active",
    slug: "peer-active",
    sha: repo.sha,
    target: "x86_64",
    phase: "building",
    reusedApk: false,
    startedAt: "2026-12-24T20:00:00.000Z",
    updatedAt: "2026-12-24T20:00:05.000Z",
    finishedAt: null,
    code: null,
    error: null,
    serverPid: process.ppid,
    serverProcessStart: processStart(process.ppid),
    buildPid: null,
    buildProcessStart: null,
    scratch: null,
  }));

  const activeResp = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${peerActiveId}`, { headers: LOCAL });
  assert.equal(activeResp.status, 200);
  assert.equal(activeResp.body.job?.deviceId, ID, "foreign deviceId must be mapped to caller's id");
  assert.equal(activeResp.body.job?.otherServer, true, "active job owned by another live server holding the lock must carry otherServer");
  rmSync(peerLockFile, { force: true });

  // Finished job owned by another server must NOT carry otherServer
  const peerDoneId = "dep_peerdone01";
  writeFileSync(join(dir, `${peerDoneId}.json`), JSON.stringify({
    jobId: peerDoneId,
    deviceId: "dev_foreignid99",
    deviceKey: devKey,
    project: "repo-3686-status",
    ref: "peer-done",
    slug: "peer-done",
    sha: repo.sha,
    target: "x86_64",
    phase: "done",
    reusedApk: false,
    startedAt: "2026-12-24T20:01:00.000Z",
    updatedAt: "2026-12-24T20:01:10.000Z",
    finishedAt: "2026-12-24T20:01:10.000Z",
    code: null,
    error: null,
    serverPid: process.ppid,
    serverProcessStart: processStart(process.ppid),
    buildPid: null,
    buildProcessStart: null,
    scratch: null,
  }));
  const doneResp = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${peerDoneId}`, { headers: LOCAL });
  assert.equal(doneResp.status, 200);
  assert.equal(doneResp.body.job?.otherServer, undefined, "finished job must not carry otherServer");

  // Own active job must NOT carry otherServer
  const ownActiveId = "dep_ownactive1";
  writeFileSync(join(dir, `${ownActiveId}.json`), JSON.stringify({
    jobId: ownActiveId,
    deviceId: ID,
    deviceKey: devKey,
    project: "repo-3686-status",
    ref: "own-active",
    slug: "own-active",
    sha: repo.sha,
    target: "x86_64",
    phase: "building",
    reusedApk: false,
    startedAt: "2026-12-24T20:02:00.000Z",
    updatedAt: "2026-12-24T20:02:05.000Z",
    finishedAt: null,
    code: null,
    error: null,
    serverPid: process.pid,
    serverProcessStart: processStart(process.pid),
    buildPid: null,
    buildProcessStart: null,
    scratch: null,
  }));
  const ownResp = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${ownActiveId}`, { headers: LOCAL });
  assert.equal(ownResp.status, 200);
  assert.equal(ownResp.body.job?.otherServer, undefined, "our own job must not carry otherServer");
});

test("idea-3686: listRefs filters out refs checkRef would reject before applying limit", async () => {
  const repo = makeGitRepo("repo-3686-refs");
  const { home, scratchRoot } = makeSandbox("sb-3686-refs");
  repo.g("branch", "good-one");
  repo.g("branch", "good-two");
  repo.g("checkout", "-b", "_invalid_leading_underscore");
  writeFileSync(join(repo.dir, "bad.txt"), "bad\n");
  repo.g("add", ".");
  repo.g("commit", "-m", "bad ref commit");
  repo.g("checkout", "-b", "valid+plus");
  writeFileSync(join(repo.dir, "bad2.txt"), "bad2\n");
  repo.g("add", ".");
  repo.g("commit", "-m", "bad2 ref commit");
  repo.g("checkout", "main");

  const mgr = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot });
  const res = await mgr.listRefs({ limit: 3 });
  const refs = res.options.map((o) => o.ref);
  assert.equal(refs.length, 3, `invalid refs must be filtered before limit, got ${JSON.stringify(refs)}`);
  assert.equal(refs.includes("_invalid_leading_underscore"), false);
  assert.equal(refs.includes("valid+plus"), false);
  assert.ok(refs.includes("main"));
  assert.ok(refs.includes("good-one"));
  assert.ok(refs.includes("good-two"));
});

// ---- idea-3687 regression tests ----

test("idea-3687: live legacy device-dev_*.lock refuses deploy as busy without deleting it; dead, reused, and stale legacy locks do not block", async () => {
  const repo = makeGitRepo("repo-3687-legacy");
  const { home, scratchRoot } = makeSandbox("sb-3687-legacy");
  const STALE_MS = 200;
  let buildCalls = 0;

  const { routes, port, host } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      deviceLockStaleMs: STALE_MS,
      builder: async ({ outDir, target, sha }) => {
        buildCalls++;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, host);
  const devKey = host.deviceKey(ID);
  const stateDir = deployStateDir("repo-3687-legacy", home);
  mkdirSync(stateDir, { recursive: true });
  const currentLockPath = join(stateDir, `device-${devKey}.lock`);

  const children = [];
  const waitExit = (child) => (child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((r) => child.once("exit", () => r())));

  try {
    // Live legacy holder (different phone's old-style lock)
    const livePeer = spawnSleeper();
    children.push(livePeer);
    const liveLegacyPath = join(stateDir, "device-dev_oldserver01.lock");
    writeFileSync(liveLegacyPath, JSON.stringify({
      pid: livePeer.pid,
      startedAt: Date.now() - STALE_MS * 10, // older than staleMs, yet proven live via processStart
      token: "legacy-live",
      processStart: processStart(livePeer.pid),
      jobId: "dep_legacy01",
      deviceId: "dev_oldserver01",
    }));
    const oldTime = (Date.now() - STALE_MS * 10) / 1000;
    utimesSync(liveLegacyPath, oldTime, oldTime);

    // Parallel POSTs both refused with 409 DEPLOY_BUSY, otherServer: true, no leaked job or current lock
    const [b1, b2] = await Promise.all([
      api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } }),
      api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } }),
    ]);
    for (const busy of [b1, b2]) {
      assert.equal(busy.status, 409);
      assert.equal(busy.body.code, "DEPLOY_BUSY");
      assert.equal(busy.body.otherServer, true);
      assert.equal(busy.body.job, undefined, "legacy lock must not leak an unmatched job record");
    }
    assert.equal(existsSync(currentLockPath), false, "refused deploy must release its own device-dk lock");
    assert.equal(existsSync(liveLegacyPath), true, "must never delete another process's legacy lock");
    assert.equal(buildCalls, 0);

    // GET /deploy reports busy + otherServer with null job (never unmatched legacy job)
    const status = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(status.status, 200);
    assert.equal(status.body.busy, true);
    assert.equal(status.body.otherServer, true);
    assert.equal(status.body.job, null);

    // POST /deploy/cancel refuses with 409 DEPLOY_BUSY otherServer: true (not NO_ACTIVE_DEPLOY)
    const cancel = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: "dep_legacy01" },
    });
    assert.equal(cancel.status, 409);
    assert.equal(cancel.body.code, "DEPLOY_BUSY");
    assert.equal(cancel.body.otherServer, true);

    // Kill the legacy holder (now dead) -> must NOT block, and file must NOT be deleted by startDeploy
    const deadStart = processStart(livePeer.pid);
    livePeer.kill("SIGKILL");
    await waitExit(livePeer);
    writeFileSync(liveLegacyPath, JSON.stringify({
      pid: livePeer.pid,
      startedAt: Date.now(),
      token: "legacy-dead",
      processStart: deadStart,
      jobId: "dep_legacy_dead",
      deviceId: "dev_oldserver01",
    }));

    // Also place a PID-reused legacy lock (live PID, mismatched processStart)
    const reusedPeer = spawnSleeper();
    children.push(reusedPeer);
    const reusedLegacyPath = join(stateDir, "device-dev_reused01.lock");
    writeFileSync(reusedLegacyPath, JSON.stringify({
      pid: reusedPeer.pid,
      startedAt: Date.now(),
      token: "legacy-reused",
      processStart: "old-boot/1",
      jobId: "dep_legacy_reused",
      deviceId: "dev_reused01",
    }));

    // Also place an unsure stale legacy lock (live PID, no processStart, past staleMs)
    const staleLegacyPath = join(stateDir, "device-dev_stale01.lock");
    writeFileSync(staleLegacyPath, JSON.stringify({
      pid: reusedPeer.pid,
      startedAt: Date.now() - STALE_MS - 1000,
      token: "legacy-stale",
      processStart: null,
      jobId: "dep_legacy_stale",
      deviceId: "dev_stale01",
    }));

    // Also place a non-deploy lock matching device-*.lock (device-key.salt.lock) — must NOT block
    const saltLockPath = join(stateDir, "device-key.salt.lock");
    writeFileSync(saltLockPath, JSON.stringify({
      pid: reusedPeer.pid,
      startedAt: Date.now(),
      token: "salt-lock",
      processStart: processStart(reusedPeer.pid),
    }));

    const okAfterDead = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(okAfterDead.status, 202);
    assert.equal((await routes.deploy.waitForDeploy(ID)).phase, "done");
    assert.equal(existsSync(liveLegacyPath), true, "dead legacy lock must not be deleted by startDeploy");
    assert.equal(existsSync(reusedLegacyPath), true, "reused legacy lock must not be deleted by startDeploy");
    assert.equal(existsSync(staleLegacyPath), true, "stale legacy lock must not be deleted by startDeploy");

    // Fresh empty/unreadable legacy lock (mid-O_EXCL create) must block as busy within unreadable grace
    const midWritePath = join(stateDir, "device-dev_midwrite01.lock");
    writeFileSync(midWritePath, "");
    const busyMid = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(busyMid.status, 409);
    assert.equal(busyMid.body.code, "DEPLOY_BUSY");
    assert.equal(busyMid.body.otherServer, true);
    assert.equal(existsSync(currentLockPath), false, "refused deploy must release its own device-dk lock");
    assert.equal(existsSync(midWritePath), true, "mid-write legacy lock must not be deleted");
    rmSync(midWritePath, { force: true });
    rmSync(saltLockPath, { force: true });
  } finally {
    for (const c of children) {
      try { c.kill("SIGKILL"); } catch {}
    }
    for (const c of children) {
      await waitExit(c);
    }
  }
});

// ---- idea-3696 & idea-3698 regression tests ----

function makeGate() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("idea-3696: reserving job is visible via GET /deploy and GET by id, cancels cleanly, allows immediate restart while gate is closed, and unwind leaves newer job intact", async () => {
  const repo = makeGitRepo("repo-3696-reserve-cancel");
  const { home, scratchRoot } = makeSandbox("sb-3696-reserve-cancel");
  let buildCalls = 0;
  let installCalls = 0;
  let shellCalls = 0;

  const listEntered = makeGate();
  const listGate = makeGate();
  let blockList = true;

  const build2Entered = makeGate();
  const build2Gate = makeGate();

  const rawSerial = "SER-3696-SECRET";
  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: rawSerial, state: "device", kind: "emulator" }],
  });
  const gatedHost = {
    ...baseHost,
    async listDevices() {
      if (blockList) {
        blockList = false;
        listEntered.resolve();
        await listGate.promise;
      }
      return [{ id: ID, serial: rawSerial, state: "device", kind: "emulator" }];
    },
    async install(...args) {
      installCalls++;
      return baseHost.install(...args);
    },
    async shell(...args) {
      shellCalls++;
      return baseHost.shell(...args);
    },
  };

  repo.g("branch", "feature-next");
  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        buildCalls++;
        build2Entered.resolve();
        await build2Gate.promise;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, gatedHost);
  const devKey = gatedHost.deviceKey(ID);
  const stateDir = deployStateDir("repo-3696-reserve-cancel", home);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const start1P = api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  let start2P;
  try {
    await listEntered.promise;

    // 1. Discover jobId strictly from GET /deploy (never from the lock file)
    const statusDuring = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(statusDuring.status, 200);
    assert.equal(statusDuring.body.busy, true);
    assert.equal(statusDuring.body.otherServer, undefined);
    const job1 = statusDuring.body.job;
    assert.ok(job1?.jobId, `expected reserving job on GET /deploy, got ${JSON.stringify(statusDuring.body)}`);
    assert.equal(job1.ref, "main");
    assert.equal(job1.target, null);
    assert.ok(job1.startedAt);
    assert.equal(job1.phase, "queued");
    const statusText = JSON.stringify(statusDuring.body);
    assert.equal(statusText.includes(rawSerial), false, "raw serial must not leak");
    assert.equal(statusText.includes(devKey), false, "deviceKey must not leak");
    assert.equal(statusText.includes(home), false, "home path must not leak");

    // GET by that jobId returns the same reserving job
    const byIdDuring = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${job1.jobId}`, { headers: LOCAL });
    assert.equal(byIdDuring.status, 200);
    assert.equal(byIdDuring.body.job?.jobId, job1.jobId);
    assert.equal(byIdDuring.body.job?.phase, "queued");
    assert.equal(byIdDuring.body.job?.ref, "main");
    assert.equal(JSON.stringify(byIdDuring.body).includes(devKey), false);
    assert.equal(JSON.stringify(byIdDuring.body).includes(rawSerial), false);

    // 2. Wrong jobId -> 409 JOB_MISMATCH, reservation and lock untouched
    const wrong = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: "dep_staleold01" },
    });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.code, "JOB_MISMATCH");
    assert.equal(wrong.body.job?.jobId, job1.jobId);
    assert.equal(readLock(lockPath)?.jobId, job1.jobId);

    // 3. Matching jobId -> 200 with cancelled job
    const cancel1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: job1.jobId },
    });
    assert.equal(cancel1.status, 200);
    assert.equal(cancel1.body.job?.jobId, job1.jobId);
    assert.equal(cancel1.body.job?.phase, "cancelled");
    assert.equal(cancel1.body.job?.code, "CANCELLED");
    assert.equal(existsSync(lockPath), false, "slot lock must be released immediately after reserving cancel");

    // Repeat cancel while idle matches finished-job behavior: 409 NO_ACTIVE_DEPLOY with cancelled job
    const repeatIdle = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: job1.jobId },
    });
    assert.equal(repeatIdle.status, 409);
    assert.equal(repeatIdle.body.code, "NO_ACTIVE_DEPLOY");
    assert.equal(repeatIdle.body.job?.jobId, job1.jobId);
    assert.equal(repeatIdle.body.job?.phase, "cancelled");

    // 4. Start a NEW build immediately while the first listDevices gate is still CLOSED
    const start2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "feature-next" } });
    assert.equal(start2.status, 202, `expected immediate restart to succeed, got ${start2.status} ${JSON.stringify(start2.body)}`);
    const job2 = start2.body.job;
    assert.notEqual(job2.jobId, job1.jobId);
    await build2Entered.promise;

    // Repeat cancel of job1 while job2 is live returns 409 JOB_MISMATCH pointing at job2
    const repeatDuringJob2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: job1.jobId },
    });
    assert.equal(repeatDuringJob2.status, 409);
    assert.equal(repeatDuringJob2.body.code, "JOB_MISMATCH");
    assert.equal(repeatDuringJob2.body.job?.jobId, job2.jobId);

    const lockBeforeUnwind = readLock(lockPath);
    assert.equal(lockBeforeUnwind?.jobId, job2.jobId);
    const rec2BeforeUnwind = JSON.parse(readFileSync(deployStateFile("repo-3696-reserve-cancel", job2.jobId, home), "utf8"));

    // Now open the first listDevices gate
    listGate.resolve();
    const start1Res = await start1P;
    assert.equal(start1Res.status, 409, `original start must answer 409 CANCELLED, got ${start1Res.status} ${JSON.stringify(start1Res.body)}`);
    assert.equal(start1Res.body.code, "CANCELLED");

    // Newer job's lock file, token, and record must be completely untouched
    const lockAfterUnwind = readLock(lockPath);
    assert.equal(lockAfterUnwind?.jobId, job2.jobId);
    assert.equal(lockAfterUnwind?.token, lockBeforeUnwind.token);
    const rec2AfterUnwind = JSON.parse(readFileSync(deployStateFile("repo-3696-reserve-cancel", job2.jobId, home), "utf8"));
    assert.equal(rec2AfterUnwind.jobId, rec2BeforeUnwind.jobId);
    assert.equal(rec2AfterUnwind.phase, rec2BeforeUnwind.phase);
    const statusAfterUnwind = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(statusAfterUnwind.body.job?.jobId, job2.jobId);
    assert.equal(statusAfterUnwind.body.job?.phase, "building");

    // Finish deploy 2
    build2Gate.resolve();
    start2P = routes.deploy.waitForDeploy(ID);
    const done2 = await start2P;
    assert.equal(done2.jobId, job2.jobId);
    assert.equal(done2.phase, "done");
    assert.equal(buildCalls, 1);
    assert.equal(installCalls, 1);
    assert.equal(shellCalls, 1);
  } finally {
    listGate.resolve();
    build2Gate.resolve();
    await Promise.allSettled([start1P, start2P].filter(Boolean));
  }
});

test("idea-3696: listDevices throwing after cancel while reserving answers 409 CANCELLED and leaves newer job intact", async () => {
  const repo = makeGitRepo("repo-3696-throw-after-cancel");
  const { home, scratchRoot } = makeSandbox("sb-3696-throw-after-cancel");
  let buildCalls = 0;
  let installCalls = 0;
  const listEntered = makeGate();
  const listGate = makeGate();
  const build2Entered = makeGate();
  const build2Gate = makeGate();
  let blockList = true;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: ID, state: "device", kind: "emulator" }],
  });
  const gatedHost = {
    ...baseHost,
    async listDevices() {
      if (blockList) {
        blockList = false;
        listEntered.resolve();
        await listGate.promise;
      }
      return [{ id: ID, serial: ID, state: "device", kind: "emulator" }];
    },
    async install(...args) {
      installCalls++;
      return baseHost.install(...args);
    },
  };

  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        buildCalls++;
        build2Entered.resolve();
        await build2Gate.promise;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, gatedHost);
  const devKey = gatedHost.deviceKey(ID);
  const lockPath = join(deployStateDir("repo-3696-throw-after-cancel", home), `device-${devKey}.lock`);

  const start1P = api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  try {
    await listEntered.promise;
    const status1 = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    const job1Id = status1.body.job?.jobId;
    assert.ok(job1Id, "expected reserving jobId from GET /deploy");

    const cancel1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: job1Id },
    });
    assert.equal(cancel1.status, 200);
    assert.equal(cancel1.body.job?.phase, "cancelled");

    const start2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start2.status, 202);
    const job2Id = start2.body.job.jobId;
    await build2Entered.promise;
    const lock2Before = readLock(lockPath);
    assert.equal(lock2Before?.jobId, job2Id);

    // Reject listDevices AFTER the cancel
    listGate.reject(new Error("adb crashed after cancel"));
    const start1Res = await start1P;
    assert.equal(start1Res.status, 409, `expected 409 CANCELLED, got ${start1Res.status} ${JSON.stringify(start1Res.body)}`);
    assert.equal(start1Res.body.code, "CANCELLED");

    const lock2After = readLock(lockPath);
    assert.equal(lock2After?.jobId, job2Id);
    assert.equal(lock2After?.token, lock2Before.token);

    build2Gate.resolve();
    const done2 = await routes.deploy.waitForDeploy(ID);
    assert.equal(done2.jobId, job2Id);
    assert.equal(done2.phase, "done");
    assert.equal(buildCalls, 1);
    assert.equal(installCalls, 1);
  } finally {
    listGate.resolve();
    build2Gate.resolve();
    await Promise.allSettled([start1P]);
  }
});

test("idea-3696: two manager instances on same phone stay serialized through reserving cancel and late unwind", async () => {
  const repo = makeGitRepo("repo-3696-two-managers");
  const { home, scratchRoot } = makeSandbox("sb-3696-two-managers");
  let installCalls = 0;
  let buildCalls = 0;

  const listEntered = makeGate();
  const listGate = makeGate();
  const build2Entered = makeGate();
  const build2Gate = makeGate();

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: "SER-3696-TWO", state: "device", kind: "emulator" }],
  });
  const gatedHostA = {
    ...baseHost,
    async listDevices() {
      listEntered.resolve();
      await listGate.promise;
      return [{ id: ID, serial: "SER-3696-TWO", state: "device", kind: "emulator" }];
    },
    async install(...args) {
      installCalls++;
      return baseHost.install(...args);
    },
  };
  const hostB = {
    ...baseHost,
    async install(...args) {
      installCalls++;
      return baseHost.install(...args);
    },
  };

  const mgrA = createDeviceDeployManager({
    repoRoot: repo.dir,
    home,
    scratchRoot,
    builder: async ({ outDir, target, sha }) => {
      buildCalls++;
      const p = join(outDir, `VibeSquad-preview-${target}.apk`);
      writeFileSync(p, `APK:${sha}`);
      return p;
    },
  });
  const mgrB = createDeviceDeployManager({
    repoRoot: repo.dir,
    home,
    scratchRoot,
    builder: async ({ outDir, target, sha }) => {
      buildCalls++;
      build2Entered.resolve();
      await build2Gate.promise;
      const p = join(outDir, `VibeSquad-preview-${target}.apk`);
      writeFileSync(p, `APK:${sha}`);
      return p;
    },
  });

  mgrA.rememberDeviceKey(ID, gatedHostA);
  mgrB.rememberDeviceKey(ID, hostB);
  const devKey = baseHost.deviceKey(ID);
  const lockPath = join(deployStateDir("repo-3696-two-managers", home), `device-${devKey}.lock`);

  const startAP = mgrA.startDeploy({ host: gatedHostA, deviceId: ID, ref: "main" });
  startAP.catch(() => {});
  try {
    await listEntered.promise;
    const statusA = mgrA.getDeployStatus(ID, { host: gatedHostA });
    assert.ok(statusA.job?.jobId, "mgrA must expose reserving job via getDeployStatus");

    // Second manager is strictly blocked while mgrA holds the reservation lock
    await assert.rejects(
      () => mgrB.startDeploy({ host: hostB, deviceId: ID, ref: "main" }),
      (e) => e instanceof DeployError && e.status === 409 && e.code === "DEPLOY_BUSY",
    );

    // Cancel on mgrA releases the lock immediately
    const cancelledA = await mgrA.cancelDeploy(ID, statusA.job.jobId, { host: gatedHostA });
    assert.equal(cancelledA.phase, "cancelled");
    assert.equal(existsSync(lockPath), false);

    // mgrB starts immediately while mgrA's listDevices gate is still closed
    const jobB = await mgrB.startDeploy({ host: hostB, deviceId: ID, ref: "main" });
    await build2Entered.promise;
    const lockB = readLock(lockPath);
    assert.equal(lockB?.jobId, jobB.jobId);

    // Unwind mgrA -> rejects 409 CANCELLED and never deletes mgrB's lock or record
    listGate.resolve();
    await assert.rejects(
      () => startAP,
      (e) => e instanceof DeployError && e.status === 409 && e.code === "CANCELLED",
    );
    const lockBAfter = readLock(lockPath);
    assert.equal(lockBAfter?.jobId, jobB.jobId);
    assert.equal(lockBAfter?.token, lockB.token);
    const recB = JSON.parse(readFileSync(deployStateFile("repo-3696-two-managers", jobB.jobId, home), "utf8"));
    assert.equal(recB.jobId, jobB.jobId);
    assert.equal(recB.phase, "building");

    build2Gate.resolve();
    const doneB = await mgrB.waitForDeploy(ID);
    assert.equal(doneB.jobId, jobB.jobId);
    assert.equal(doneB.phase, "done");
    assert.equal(buildCalls, 1);
    assert.equal(installCalls, 1);
  } finally {
    listGate.resolve();
    build2Gate.resolve();
    await Promise.allSettled([startAP]);
  }
});

test("idea-3698: empty device-dev_*.lock stops blocking after 1s grace without deletion; legacy lock leaks no ref, deviceId, or jobId on cancel or GET-by-id", async () => {
  const repo = makeGitRepo("repo-3698-legacy");
  const { home, scratchRoot } = makeSandbox("sb-3698-legacy");
  const { routes, port, host } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, host);
  const stateDir = deployStateDir("repo-3698-legacy", home);
  mkdirSync(stateDir, { recursive: true });

  // 1. Empty device-dev_*.lock blocks while fresh, stops blocking after its 1s grace, and remains on disk
  const emptyLegacyPath = join(stateDir, "device-dev_emptygrace01.lock");
  writeFileSync(emptyLegacyPath, "");
  const busyFresh = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(busyFresh.status, 409);
  assert.equal(busyFresh.body.code, "DEPLOY_BUSY");
  assert.equal(busyFresh.body.otherServer, true);

  const pastGrace = (Date.now() - 1500) / 1000;
  utimesSync(emptyLegacyPath, pastGrace, pastGrace);
  const okAfterGrace = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(okAfterGrace.status, 202);
  assert.equal((await routes.deploy.waitForDeploy(ID)).phase, "done");
  assert.equal(existsSync(emptyLegacyPath), true, "aged empty legacy lock must remain on disk");

  // 2. Live legacy lock + legacy disk record leak no ref, deviceId, or jobId on cancel or GET-by-id
  const livePeer = spawnSleeper();
  const waitExit = (child) => (child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((r) => child.once("exit", () => r())));
  try {
    const sentinelRef = "legacy-secret-ref-3698";
    const sentinelDevId = "dev_legacysentinel1";
    const sentinelJobId = "dep_legacysentinel1";
    const legacyLockPath = join(stateDir, `device-${sentinelDevId}.lock`);
    writeFileSync(legacyLockPath, JSON.stringify({
      pid: livePeer.pid,
      startedAt: Date.now(),
      token: "legacy-tok-3698", // gitleaks:allow
      processStart: processStart(livePeer.pid),
      jobId: sentinelJobId,
      deviceId: sentinelDevId,
    }));
    writeFileSync(join(stateDir, `${sentinelJobId}.json`), JSON.stringify({
      jobId: sentinelJobId,
      deviceId: sentinelDevId,
      project: "repo-3698-legacy",
      ref: sentinelRef,
      slug: sentinelRef,
      sha: repo.sha,
      target: "x86_64",
      phase: "building",
      reusedApk: false,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      finishedAt: null,
      code: null,
      error: null,
      serverPid: livePeer.pid,
      serverProcessStart: processStart(livePeer.pid),
    }));

    const cancelResp = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: sentinelJobId },
    });
    assert.equal(cancelResp.status, 409);
    assert.equal(cancelResp.body.code, "DEPLOY_BUSY");
    assert.equal(cancelResp.body.otherServer, true);
    const cancelText = JSON.stringify(cancelResp.body);
    assert.equal(cancelText.includes(sentinelRef), false, "cancel must not leak legacy ref");
    assert.equal(cancelText.includes(sentinelDevId), false, "cancel must not leak legacy deviceId");
    assert.equal(cancelText.includes(sentinelJobId), false, "cancel must not leak legacy jobId");

    const getByIdResp = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${sentinelJobId}`, { headers: LOCAL });
    assert.equal(getByIdResp.status, 404);
    assert.equal(getByIdResp.body.code, "NOT_FOUND");
    const getByIdText = JSON.stringify(getByIdResp.body);
    assert.equal(getByIdText.includes(sentinelRef), false, "GET-by-id must not leak legacy ref");
    assert.equal(getByIdText.includes(sentinelDevId), false, "GET-by-id must not leak legacy deviceId");
    assert.equal(getByIdText.includes(sentinelJobId), false, "GET-by-id must not leak legacy jobId");

    const getQueryResp = await api(port, "GET", `/__vibesquad/device/${ID}/deploy?jobId=${sentinelJobId}`, { headers: LOCAL });
    assert.equal(getQueryResp.status, 404);
    assert.equal(getQueryResp.body.code, "NOT_FOUND");
    const getQueryText = JSON.stringify(getQueryResp.body);
    assert.equal(getQueryText.includes(sentinelRef), false, "GET ?jobId must not leak legacy ref");
    assert.equal(getQueryText.includes(sentinelDevId), false, "GET ?jobId must not leak legacy deviceId");
    assert.equal(getQueryText.includes(sentinelJobId), false, "GET ?jobId must not leak legacy jobId");
  } finally {
    try { livePeer.kill("SIGKILL"); } catch {}
    await waitExit(livePeer);
  }
});

// ---- idea-3702 reserving cancel / closeAll / save-fail / unknown-key tests ----

test("idea-3702: closeAll while a start is still reserving answers 503 INTERRUPTED, writes no install-in-flight record, releases lock, and starts nothing on unwind", async () => {
  const repo = makeGitRepo("repo-3702-closeall-reserving");
  const { home, scratchRoot } = makeSandbox("sb-3702-closeall-reserving");
  let buildCalls = 0;
  let installCalls = 0;
  let shellCalls = 0;

  const listEntered = makeGate();
  const listGate = makeGate();
  let blockList = true;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: "SER-3702-CLOSE", state: "device", kind: "emulator" }],
  });
  const gatedHost = {
    ...baseHost,
    async listDevices() {
      if (blockList) {
        blockList = false;
        listEntered.resolve();
        await listGate.promise;
      }
      return [{ id: ID, serial: "SER-3702-CLOSE", state: "device", kind: "emulator" }];
    },
    async install(...args) {
      installCalls++;
      return baseHost.install(...args);
    },
    async shell(...args) {
      shellCalls++;
      return baseHost.shell(...args);
    },
  };

  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        buildCalls++;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, gatedHost);
  const devKey = gatedHost.deviceKey(ID);
  const stateDir = deployStateDir("repo-3702-closeall-reserving", home);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const start1P = api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  try {
    await listEntered.promise;
    const statusDuring = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(statusDuring.status, 200);
    assert.ok(statusDuring.body.job?.jobId, "expected reserving job on GET /deploy");
    assert.equal(existsSync(lockPath), true, "reservation lock must exist before closeAll");

    const closed = await routes.deploy.closeAll();
    assert.deepEqual(closed, [], "closeAll must not report a reserving job as interrupted during install");

    const recordsAfterClose = existsSync(stateDir)
      ? readdirSync(stateDir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(stateDir, f), "utf8")))
      : [];
    assert.deepEqual(recordsAfterClose, [], "closeAll must not persist an install-in-flight record for a reserving job");

    listGate.resolve();
    const start1Res = await start1P;
    assert.equal(start1Res.status, 503, `expected 503 INTERRUPTED, got ${start1Res.status} ${JSON.stringify(start1Res.body)}`);
    assert.equal(start1Res.body.code, "INTERRUPTED");

    assert.equal(existsSync(lockPath), false, "lock file must be released after reserving closeAll unwind");
    const recordsAfterUnwind = existsSync(stateDir)
      ? readdirSync(stateDir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(stateDir, f), "utf8")))
      : [];
    for (const rec of recordsAfterUnwind) {
      assert.doesNotMatch(String(rec.error ?? ""), /install may still be in progress/i);
    }
    assert.deepEqual(recordsAfterUnwind, []);
    assert.equal(routes.deploy.getDeployStatus(ID, { host: gatedHost }).busy, false);
    assert.equal(buildCalls, 0);
    assert.equal(installCalls, 0);
    assert.equal(shellCalls, 0);
  } finally {
    listGate.resolve();
    await Promise.allSettled([start1P]);
  }
});

test("idea-3702: closeAll after a reserving cancel before listDevices settles keeps the record CANCELLED with lock and slot free", async () => {
  const repo = makeGitRepo("repo-3702-closeall-after-cancel");
  const { home, scratchRoot } = makeSandbox("sb-3702-closeall-after-cancel");
  let buildCalls = 0;
  let installCalls = 0;
  let shellCalls = 0;

  const listEntered = makeGate();
  const listGate = makeGate();
  let blockList = true;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: "SER-3702-CAC", state: "device", kind: "emulator" }],
  });
  const gatedHost = {
    ...baseHost,
    async listDevices() {
      if (blockList) {
        blockList = false;
        listEntered.resolve();
        await listGate.promise;
      }
      return [{ id: ID, serial: "SER-3702-CAC", state: "device", kind: "emulator" }];
    },
    async install(...args) {
      installCalls++;
      return baseHost.install(...args);
    },
    async shell(...args) {
      shellCalls++;
      return baseHost.shell(...args);
    },
  };

  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        buildCalls++;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, gatedHost);
  const devKey = gatedHost.deviceKey(ID);
  const stateDir = deployStateDir("repo-3702-closeall-after-cancel", home);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const start1P = api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  try {
    await listEntered.promise;
    const status1 = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    const job1Id = status1.body.job?.jobId;
    assert.ok(job1Id, "expected reserving jobId from GET /deploy");

    const cancel1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: job1Id },
    });
    assert.equal(cancel1.status, 200);
    assert.equal(cancel1.body.job?.phase, "cancelled");
    assert.equal(cancel1.body.job?.code, "CANCELLED");
    assert.equal(existsSync(lockPath), false, "lock must be released after reserving cancel");

    const closed = await routes.deploy.closeAll();
    assert.deepEqual(closed, [], "closeAll must ignore already-cancelled reserving job");

    const rec1Path = deployStateFile("repo-3702-closeall-after-cancel", job1Id, home);
    const rec1AfterClose = JSON.parse(readFileSync(rec1Path, "utf8"));
    assert.equal(rec1AfterClose.phase, "cancelled");
    assert.equal(rec1AfterClose.code, "CANCELLED");
    assert.equal(existsSync(lockPath), false, "lock must remain free after closeAll");

    const statusAfterClose = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(statusAfterClose.status, 200);
    assert.equal(statusAfterClose.body.busy, undefined, "slot must remain free after closeAll");
    assert.equal(statusAfterClose.body.job?.jobId, job1Id);
    assert.equal(statusAfterClose.body.job?.phase, "cancelled");
    assert.equal(statusAfterClose.body.job?.code, "CANCELLED");

    // Slot is genuinely free: a new deploy starts and completes while the first listDevices gate is still closed
    const start2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start2.status, 202, `expected restart after closeAll to succeed, got ${start2.status} ${JSON.stringify(start2.body)}`);
    assert.notEqual(start2.body.job.jobId, job1Id);
    const done2 = await routes.deploy.waitForDeploy(ID);
    assert.equal(done2.phase, "done");
    assert.equal(existsSync(lockPath), false);

    // Late unwind of start1 stays 409 CANCELLED and leaves the cancelled record intact
    listGate.resolve();
    const start1Res = await start1P;
    assert.equal(start1Res.status, 409, `expected 409 CANCELLED, got ${start1Res.status} ${JSON.stringify(start1Res.body)}`);
    assert.equal(start1Res.body.code, "CANCELLED");

    const rec1AfterUnwind = JSON.parse(readFileSync(rec1Path, "utf8"));
    assert.equal(rec1AfterUnwind.phase, "cancelled");
    assert.equal(rec1AfterUnwind.code, "CANCELLED");
    assert.equal(existsSync(lockPath), false);
    assert.equal(routes.deploy.getDeployStatus(ID, { host: gatedHost }).busy, false);
    assert.equal(buildCalls, 1);
    assert.equal(installCalls, 1);
    assert.equal(shellCalls, 1);
  } finally {
    listGate.resolve();
    await Promise.allSettled([start1P]);
  }
});

test("idea-3702: save failure during a reserving cancel still releases slot, key map, and lock, allows restart, and late unwind leaves newer job alone", async () => {
  const repo = makeGitRepo("repo-3702-save-fail-cancel");
  const { home, scratchRoot } = makeSandbox("sb-3702-save-fail-cancel");
  let buildCalls = 0;
  let installCalls = 0;
  let shellCalls = 0;

  const listEntered = makeGate();
  const listGate = makeGate();
  const build2Entered = makeGate();
  const build2Gate = makeGate();
  let blockList = true;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: "SER-3702-SAVEFAIL", state: "device", kind: "emulator" }],
  });
  const gatedHost = {
    ...baseHost,
    async listDevices() {
      if (blockList) {
        blockList = false;
        listEntered.resolve();
        await listGate.promise;
      }
      return [{ id: ID, serial: "SER-3702-SAVEFAIL", state: "device", kind: "emulator" }];
    },
    async install(...args) {
      installCalls++;
      return baseHost.install(...args);
    },
    async shell(...args) {
      shellCalls++;
      return baseHost.shell(...args);
    },
  };

  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        buildCalls++;
        build2Entered.resolve();
        await build2Gate.promise;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, gatedHost);
  const devKey = gatedHost.deviceKey(ID);
  const stateDir = deployStateDir("repo-3702-save-fail-cancel", home);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const start1P = api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  try {
    await listEntered.promise;
    const status1 = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    const job1Id = status1.body.job?.jobId;
    assert.ok(job1Id, "expected reserving jobId from GET /deploy");

    // Force writeJsonAtomic's renameSync to fail with EISDIR for job1 only (no production hook, works even as root)
    const job1File = deployStateFile("repo-3702-save-fail-cancel", job1Id, home);
    mkdirSync(job1File, { recursive: true });
    assert.equal(statSync(job1File).isDirectory(), true);

    const errLogs = [];
    const origConsoleError = console.error;
    let cancel1;
    console.error = (...args) => { errLogs.push(args.map(String).join(" ")); };
    try {
      cancel1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
        headers: LOCAL,
        body: { jobId: job1Id },
      });
    } finally {
      console.error = origConsoleError;
    }

    // Cancel still succeeds with 200 CANCELLED and leaks no file path or EISDIR in the reply
    assert.equal(cancel1.status, 200, `expected 200 CANCELLED even when saveRec throws, got ${cancel1.status} ${JSON.stringify(cancel1.body)}`);
    assert.equal(cancel1.body.job?.jobId, job1Id);
    assert.equal(cancel1.body.job?.phase, "cancelled");
    assert.equal(cancel1.body.job?.code, "CANCELLED");
    const cancelText = JSON.stringify(cancel1.body);
    assert.equal(cancelText.includes("EISDIR"), false, "cancel reply must not leak EISDIR");
    assert.equal(cancelText.includes(home), false, "cancel reply must not leak home/file path");
    assert.equal(cancelText.includes(job1File), false, "cancel reply must not leak state file path");
    assert.equal(cancelText.includes("SER-3702-SAVEFAIL"), false, "cancel reply must not leak serial");

    // Server logged jobId and error code only (no device id, serial, or path)
    const saveErrLog = errLogs.find((l) => l.includes(job1Id) && l.includes("EISDIR"));
    assert.ok(saveErrLog, `expected console.error with jobId and EISDIR, got ${JSON.stringify(errLogs)}`);
    assert.equal(saveErrLog.includes(ID), false, "server log must not contain raw deviceId");
    assert.equal(saveErrLog.includes("SER-3702-SAVEFAIL"), false, "server log must not contain serial");
    assert.equal(saveErrLog.includes(home), false, "server log must not contain home/file path");

    // No leftover temp file, lock released, slot released
    assert.deepEqual(readdirSync(stateDir).filter((f) => f.endsWith(".tmp")), [], "atomic write temp file must be cleaned up");
    assert.equal(existsSync(lockPath), false, "lock file must be released even when saveRec throws");

    // GET /deploy and GET by id show the cancelled job from memory before restart, and repeat cancel returns 409 NO_ACTIVE_DEPLOY
    const statusAfterFail = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(statusAfterFail.status, 200);
    assert.equal(statusAfterFail.body.busy, undefined, "slot must be released even when saveRec throws");
    assert.equal(statusAfterFail.body.job?.jobId, job1Id);
    assert.equal(statusAfterFail.body.job?.phase, "cancelled");
    assert.equal(statusAfterFail.body.job?.code, "CANCELLED");

    const byIdAfterFail = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${job1Id}`, { headers: LOCAL });
    assert.equal(byIdAfterFail.status, 200);
    assert.equal(byIdAfterFail.body.job?.jobId, job1Id);
    assert.equal(byIdAfterFail.body.job?.phase, "cancelled");
    assert.equal(byIdAfterFail.body.job?.code, "CANCELLED");

    const repeatCancel = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: job1Id },
    });
    assert.equal(repeatCancel.status, 409);
    assert.equal(repeatCancel.body.code, "NO_ACTIVE_DEPLOY");
    assert.equal(repeatCancel.body.job?.jobId, job1Id);
    assert.equal(repeatCancel.body.job?.phase, "cancelled");

    // New start succeeds immediately (proves both activeByDevice and activeByDeviceKey were cleared)
    const start2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start2.status, 202, `expected new start to succeed after save failure, got ${start2.status} ${JSON.stringify(start2.body)}`);
    const job2Id = start2.body.job.jobId;
    assert.notEqual(job2Id, job1Id);
    await build2Entered.promise;

    const lock2Before = readLock(lockPath);
    assert.equal(lock2Before?.jobId, job2Id);
    const rec2Path = deployStateFile("repo-3702-save-fail-cancel", job2Id, home);
    const rec2Before = JSON.parse(readFileSync(rec2Path, "utf8"));

    // Late unwind of start1 answers 409 CANCELLED and leaves job2's lock and record untouched
    listGate.resolve();
    const start1Res = await start1P;
    assert.equal(start1Res.status, 409, `expected 409 CANCELLED, got ${start1Res.status} ${JSON.stringify(start1Res.body)}`);
    assert.equal(start1Res.body.code, "CANCELLED");

    const lock2After = readLock(lockPath);
    assert.equal(lock2After?.jobId, job2Id);
    assert.equal(lock2After?.token, lock2Before.token);
    const rec2After = JSON.parse(readFileSync(rec2Path, "utf8"));
    assert.equal(rec2After.jobId, rec2Before.jobId);
    assert.equal(rec2After.phase, rec2Before.phase);
    const statusDuring2 = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(statusDuring2.body.job?.jobId, job2Id);
    assert.equal(statusDuring2.body.job?.phase, "building");

    build2Gate.resolve();
    const done2 = await routes.deploy.waitForDeploy(ID);
    assert.equal(done2.jobId, job2Id);
    assert.equal(done2.phase, "done");
    assert.equal(buildCalls, 1);
    assert.equal(installCalls, 1);
    assert.equal(shellCalls, 1);
  } finally {
    listGate.resolve();
    build2Gate.resolve();
    await Promise.allSettled([start1P]);
  }
});

test("idea-3702: cancel while deviceKey is unknown returns 200 cancelled, allows immediate restart, and late unwind takes no lock or build", async () => {
  const repo = makeGitRepo("repo-3702-unknown-key-cancel");
  const { home, scratchRoot } = makeSandbox("sb-3702-unknown-key-cancel");
  let buildCalls = 0;
  let installCalls = 0;
  let shellCalls = 0;
  let keyReady = false;
  let keyCalls = 0;

  const listEntered = makeGate();
  const listGate = makeGate();
  let blockList = true;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: "SER-3702-NOKEY", state: "device", kind: "emulator" }],
  });
  const expectedDevKey = baseHost.deviceKey(ID);
  const stateDir = deployStateDir("repo-3702-unknown-key-cancel", home);
  const lockPath = join(stateDir, `device-${expectedDevKey}.lock`);

  const gatedHost = {
    ...baseHost,
    deviceKey(id, opts) {
      keyCalls++;
      return keyReady ? baseHost.deviceKey(id, opts) : null;
    },
    async listDevices() {
      if (blockList) {
        blockList = false;
        listEntered.resolve();
        await listGate.promise;
      }
      return [{ id: ID, serial: "SER-3702-NOKEY", state: "device", kind: "emulator" }];
    },
    async install(...args) {
      installCalls++;
      return baseHost.install(...args);
    },
    async shell(...args) {
      shellCalls++;
      return baseHost.shell(...args);
    },
  };

  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        buildCalls++;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });

  const start1P = api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  try {
    await listEntered.promise;
    assert.equal(existsSync(lockPath), false, "no lock file should exist while deviceKey is unknown");

    const status1 = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(status1.status, 200);
    assert.equal(status1.body.busy, true);
    const job1Id = status1.body.job?.jobId;
    assert.ok(job1Id, "expected reserving jobId from GET /deploy even when deviceKey is unknown");

    const cancel1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: job1Id },
    });
    assert.equal(cancel1.status, 200);
    assert.equal(cancel1.body.job?.jobId, job1Id);
    assert.equal(cancel1.body.job?.phase, "cancelled");
    assert.equal(cancel1.body.job?.code, "CANCELLED");
    assert.equal(existsSync(lockPath), false, "lock must remain absent after cancel");
    assert.equal(
      existsSync(deployStateFile("repo-3702-unknown-key-cancel", job1Id, home)),
      false,
      "cancelled job with unknown deviceKey must not persist a keyless record",
    );

    // Key is now computable; start a new deploy immediately while start1's listDevices gate is still closed
    keyReady = true;
    const start2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start2.status, 202, `expected immediate restart to succeed, got ${start2.status} ${JSON.stringify(start2.body)}`);
    assert.notEqual(start2.body.job.jobId, job1Id);
    const done2 = await routes.deploy.waitForDeploy(ID);
    assert.equal(done2.phase, "done");
    assert.equal(existsSync(lockPath), false);
    assert.equal(buildCalls, 1);
    assert.equal(installCalls, 1);
    assert.equal(shellCalls, 1);

    // Late unwind with slot free and key now available must take no lock, compute no key, and start no build
    const keyCallsBeforeUnwind = keyCalls;
    listGate.resolve();
    const start1Res = await start1P;
    assert.equal(start1Res.status, 409, `expected 409 CANCELLED, got ${start1Res.status} ${JSON.stringify(start1Res.body)}`);
    assert.equal(start1Res.body.code, "CANCELLED");
    assert.equal(keyCalls, keyCallsBeforeUnwind, "late unwind must not call deviceKey");
    assert.equal(existsSync(lockPath), false, "late unwind must take no lock");
    assert.equal(
      existsSync(deployStateFile("repo-3702-unknown-key-cancel", job1Id, home)),
      false,
      "late unwind must not write a record for the cancelled keyless job",
    );
    assert.equal(buildCalls, 1);
    assert.equal(installCalls, 1);
    assert.equal(shellCalls, 1);
  } finally {
    listGate.resolve();
    await Promise.allSettled([start1P]);
  }
});

// ---- idea-3705 end-of-build / cancel / closeAll save-failure & lock-release tests ----

test("idea-3705: scratch build done save failure keeps done in memory, releases slot/key/lock, logs safely, and allows restart", async () => {
  const repo = makeGitRepo("repo-3705-scratch-done-savefail");
  const { home, scratchRoot } = makeSandbox("sb-3705-scratch-done-savefail");
  const shellEntered = makeGate();
  const shellGate = makeGate();
  let blockShell = true;
  let capturedScratch = null;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: "SER-3705-SDONE", state: "device", kind: "emulator" }],
  });
  const gatedHost = {
    ...baseHost,
    async shell(...args) {
      if (blockShell) {
        blockShell = false;
        shellEntered.resolve();
        await shellGate.promise;
      }
      return baseHost.shell(...args);
    },
  };

  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ cwd, outDir, target, sha }) => {
        capturedScratch = cwd;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, gatedHost);
  const devKey = gatedHost.deviceKey(ID);
  const stateDir = deployStateDir("repo-3705-scratch-done-savefail", home);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const errLogs = [];
  const origConsoleError = console.error;
  try {
    const start1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start1.status, 202);
    const job1Id = start1.body.job.jobId;

    await shellEntered.promise;
    assert.ok(capturedScratch, "expected scratch build");
    assert.equal(existsSync(lockPath), true);

    const job1File = deployStateFile("repo-3705-scratch-done-savefail", job1Id, home);
    rmSync(job1File, { force: true });
    mkdirSync(job1File, { recursive: true });
    assert.equal(statSync(job1File).isDirectory(), true);

    console.error = (...args) => { errLogs.push(args.map(String).join(" ")); };
    shellGate.resolve();
    const settled = await routes.deploy.waitForDeploy(ID);
    assert.equal(settled?.jobId, job1Id);
    assert.equal(settled?.phase, "done");
    assert.equal(settled?.code, null);
    assert.equal(settled?.error, null);

    const saveLog = errLogs.find((l) => l.includes(job1Id) && l.includes("EISDIR"));
    assert.ok(saveLog, `expected console.error with jobId and EISDIR, got ${JSON.stringify(errLogs)}`);
    for (const l of errLogs) {
      assert.equal(l.includes(ID), false, "log must not contain deviceId");
      assert.equal(l.includes("SER-3705-SDONE"), false, "log must not contain serial");
      assert.equal(l.includes(home), false, "log must not contain home/file path");
    }

    assert.equal(existsSync(lockPath), false, "lock file must be released after done save failure");
    assert.equal(existsSync(capturedScratch), false, "scratch dir must be cleaned up");
    assert.deepEqual(readdirSync(stateDir).filter((f) => f.endsWith(".tmp")), []);

    const status = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(status.status, 200);
    assert.equal(status.body.busy, undefined, "slot must be free after done save failure");
    assert.equal(status.body.job?.jobId, job1Id);
    assert.equal(status.body.job?.phase, "done");
    assert.equal(status.body.job?.code, null);
    assert.equal(status.body.job?.error, null);

    const byId = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${job1Id}`, { headers: LOCAL });
    assert.equal(byId.status, 200);
    assert.equal(byId.body.job?.jobId, job1Id);
    assert.equal(byId.body.job?.phase, "done");
    assert.equal(byId.body.job?.code, null);

    const start2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start2.status, 202, `expected restart to succeed, got ${start2.status} ${JSON.stringify(start2.body)}`);
    const done2 = await routes.deploy.waitForDeploy(ID);
    assert.equal(done2.phase, "done");
    assert.equal(existsSync(lockPath), false);
  } finally {
    console.error = origConsoleError;
    shellGate.resolve();
  }
});

test("idea-3705: cached APK done save failure keeps done in memory (not launching or failed), releases lock, logs safely, and allows restart", async () => {
  const repo = makeGitRepo("repo-3705-cache-done-savefail");
  const { home, scratchRoot } = makeSandbox("sb-3705-cache-done-savefail");
  const shellEntered = makeGate();
  const shellGate = makeGate();
  let blockShell = false;
  let buildCalls = 0;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: "SER-3705-CDONE", state: "device", kind: "emulator" }],
  });
  const gatedHost = {
    ...baseHost,
    async shell(...args) {
      if (blockShell) {
        blockShell = false;
        shellEntered.resolve();
        await shellGate.promise;
      }
      return baseHost.shell(...args);
    },
  };

  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        buildCalls++;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, gatedHost);
  const devKey = gatedHost.deviceKey(ID);
  const stateDir = deployStateDir("repo-3705-cache-done-savefail", home);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const errLogs = [];
  const origConsoleError = console.error;
  try {
    // Warm up verified APK cache
    const warm = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(warm.status, 202);
    const warmDone = await routes.deploy.waitForDeploy(ID);
    assert.equal(warmDone.phase, "done");
    assert.equal(buildCalls, 1);

    // Second deploy hits cache (no scratchPath)
    blockShell = true;
    const start2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start2.status, 202);
    const job2Id = start2.body.job.jobId;

    await shellEntered.promise;
    assert.equal(existsSync(lockPath), true);

    const job2File = deployStateFile("repo-3705-cache-done-savefail", job2Id, home);
    rmSync(job2File, { force: true });
    mkdirSync(job2File, { recursive: true });

    console.error = (...args) => { errLogs.push(args.map(String).join(" ")); };
    shellGate.resolve();
    const settled = await routes.deploy.waitForDeploy(ID);
    assert.equal(settled?.jobId, job2Id);
    assert.equal(settled?.phase, "done");
    assert.equal(settled?.reusedApk, true);
    assert.equal(settled?.code, null);
    assert.equal(settled?.error, null);
    assert.equal(buildCalls, 1, "must have reused cached APK");

    const saveLog = errLogs.find((l) => l.includes(job2Id) && l.includes("EISDIR"));
    assert.ok(saveLog, `expected console.error with jobId and EISDIR, got ${JSON.stringify(errLogs)}`);
    for (const l of errLogs) {
      assert.equal(l.includes(ID), false, "log must not contain deviceId");
      assert.equal(l.includes("SER-3705-CDONE"), false, "log must not contain serial");
      assert.equal(l.includes(home), false, "log must not contain home/file path");
    }

    assert.equal(existsSync(lockPath), false);
    assert.deepEqual(readdirSync(stateDir).filter((f) => f.endsWith(".tmp")), []);

    const status = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(status.status, 200);
    assert.equal(status.body.busy, undefined);
    assert.equal(status.body.job?.jobId, job2Id);
    assert.equal(status.body.job?.phase, "done");
    assert.equal(status.body.job?.reusedApk, true);
    assert.equal(status.body.job?.code, null);

    const byId = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${job2Id}`, { headers: LOCAL });
    assert.equal(byId.status, 200);
    assert.equal(byId.body.job?.jobId, job2Id);
    assert.equal(byId.body.job?.phase, "done");
    assert.equal(byId.body.job?.reusedApk, true);

    const start3 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start3.status, 202);
    const done3 = await routes.deploy.waitForDeploy(ID);
    assert.equal(done3.phase, "done");
  } finally {
    console.error = origConsoleError;
    shellGate.resolve();
  }
});

test("idea-3705: scratch build failed save failure keeps failed/INSTALL_FAILED in memory, releases lock, and allows restart", async () => {
  const repo = makeGitRepo("repo-3705-scratch-fail-savefail");
  const { home, scratchRoot } = makeSandbox("sb-3705-scratch-fail-savefail");
  const installEntered = makeGate();
  const installGate = makeGate();
  let blockInstall = true;
  let failInstall = true;
  let capturedScratch = null;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: "SER-3705-SFAIL", state: "device", kind: "emulator" }],
  });
  const gatedHost = {
    ...baseHost,
    async install(...args) {
      if (blockInstall) {
        blockInstall = false;
        installEntered.resolve();
        await installGate.promise;
      }
      if (failInstall) {
        failInstall = false;
        throw new DeployError("INSTALL_FAILED", "fake install exploded");
      }
      return baseHost.install(...args);
    },
  };

  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ cwd, outDir, target, sha }) => {
        capturedScratch = cwd;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, gatedHost);
  const devKey = gatedHost.deviceKey(ID);
  const stateDir = deployStateDir("repo-3705-scratch-fail-savefail", home);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const errLogs = [];
  const origConsoleError = console.error;
  try {
    const start1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start1.status, 202);
    const job1Id = start1.body.job.jobId;

    await installEntered.promise;
    assert.ok(capturedScratch);

    const job1File = deployStateFile("repo-3705-scratch-fail-savefail", job1Id, home);
    rmSync(job1File, { force: true });
    mkdirSync(job1File, { recursive: true });

    console.error = (...args) => { errLogs.push(args.map(String).join(" ")); };
    installGate.resolve();
    const settled = await routes.deploy.waitForDeploy(ID);
    assert.equal(settled?.jobId, job1Id);
    assert.equal(settled?.phase, "failed");
    assert.equal(settled?.code, "INSTALL_FAILED");

    const saveLog = errLogs.find((l) => l.includes(job1Id) && l.includes("EISDIR"));
    assert.ok(saveLog, `expected console.error with jobId and EISDIR, got ${JSON.stringify(errLogs)}`);
    for (const l of errLogs) {
      assert.equal(l.includes(ID), false);
      assert.equal(l.includes("SER-3705-SFAIL"), false);
      assert.equal(l.includes(home), false);
    }

    assert.equal(existsSync(lockPath), false, "lock file must be released after failed save failure");
    assert.equal(existsSync(capturedScratch), false, "scratch dir must be cleaned up");
    assert.deepEqual(readdirSync(stateDir).filter((f) => f.endsWith(".tmp")), []);

    const status = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(status.body.busy, undefined);
    assert.equal(status.body.job?.jobId, job1Id);
    assert.equal(status.body.job?.phase, "failed");
    assert.equal(status.body.job?.code, "INSTALL_FAILED");

    const byId = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${job1Id}`, { headers: LOCAL });
    assert.equal(byId.body.job?.phase, "failed");
    assert.equal(byId.body.job?.code, "INSTALL_FAILED");

    const start2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start2.status, 202);
    const done2 = await routes.deploy.waitForDeploy(ID);
    assert.equal(done2.phase, "done");
  } finally {
    console.error = origConsoleError;
    installGate.resolve();
  }
});

test("idea-3705: cached APK failed save failure keeps failed/INSTALL_FAILED in memory (not installing) and releases lock", async () => {
  const repo = makeGitRepo("repo-3705-cache-fail-savefail");
  const { home, scratchRoot } = makeSandbox("sb-3705-cache-fail-savefail");
  const installEntered = makeGate();
  const installGate = makeGate();
  let blockInstall = false;
  let failInstall = false;
  let buildCalls = 0;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: "SER-3705-CFAIL", state: "device", kind: "emulator" }],
  });
  const gatedHost = {
    ...baseHost,
    async install(...args) {
      if (blockInstall) {
        blockInstall = false;
        installEntered.resolve();
        await installGate.promise;
      }
      if (failInstall) {
        failInstall = false;
        throw new DeployError("INSTALL_FAILED", "fake cached install exploded");
      }
      return baseHost.install(...args);
    },
  };

  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ outDir, target, sha }) => {
        buildCalls++;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, gatedHost);
  const devKey = gatedHost.deviceKey(ID);
  const stateDir = deployStateDir("repo-3705-cache-fail-savefail", home);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const errLogs = [];
  const origConsoleError = console.error;
  try {
    const warm = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(warm.status, 202);
    assert.equal((await routes.deploy.waitForDeploy(ID)).phase, "done");
    assert.equal(buildCalls, 1);

    blockInstall = true;
    failInstall = true;
    const start2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start2.status, 202);
    const job2Id = start2.body.job.jobId;

    await installEntered.promise;
    const job2File = deployStateFile("repo-3705-cache-fail-savefail", job2Id, home);
    rmSync(job2File, { force: true });
    mkdirSync(job2File, { recursive: true });

    console.error = (...args) => { errLogs.push(args.map(String).join(" ")); };
    installGate.resolve();
    const settled = await routes.deploy.waitForDeploy(ID);
    assert.equal(settled?.jobId, job2Id);
    assert.equal(settled?.phase, "failed");
    assert.equal(settled?.code, "INSTALL_FAILED");
    assert.equal(settled?.reusedApk, true);
    assert.equal(buildCalls, 1);

    assert.ok(errLogs.find((l) => l.includes(job2Id) && l.includes("EISDIR")));
    for (const l of errLogs) {
      assert.equal(l.includes(ID), false);
      assert.equal(l.includes("SER-3705-CFAIL"), false);
      assert.equal(l.includes(home), false);
    }

    assert.equal(existsSync(lockPath), false);
    const status = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(status.body.busy, undefined);
    assert.equal(status.body.job?.phase, "failed");
    assert.equal(status.body.job?.code, "INSTALL_FAILED");
    const byId = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${job2Id}`, { headers: LOCAL });
    assert.equal(byId.body.job?.phase, "failed");
    assert.equal(byId.body.job?.code, "INSTALL_FAILED");
  } finally {
    console.error = origConsoleError;
    installGate.resolve();
  }
});

test("idea-3705: scratch build cancel save failure keeps cancelled in memory, releases lock/scratch, and allows restart", async () => {
  const repo = makeGitRepo("repo-3705-scratch-cancel-savefail");
  const { home, scratchRoot } = makeSandbox("sb-3705-scratch-cancel-savefail");
  const buildEntered = makeGate();
  let capturedScratch = null;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: "SER-3705-SCANCEL", state: "device", kind: "emulator" }],
  });

  const { routes, port } = await startServer({
    host: baseHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ cwd, outDir, target, sha, signal }) => {
        capturedScratch = cwd;
        buildEntered.resolve();
        await new Promise((_, reject) => {
          if (signal.aborted) return reject(new DeployError("CANCELLED", "cancelled"));
          signal.addEventListener("abort", () => reject(new DeployError("CANCELLED", "cancelled")), { once: true });
        });
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, baseHost);
  const devKey = baseHost.deviceKey(ID);
  const stateDir = deployStateDir("repo-3705-scratch-cancel-savefail", home);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const errLogs = [];
  const origConsoleError = console.error;
  try {
    const start1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start1.status, 202);
    const job1Id = start1.body.job.jobId;

    await buildEntered.promise;
    assert.ok(capturedScratch);

    const job1File = deployStateFile("repo-3705-scratch-cancel-savefail", job1Id, home);
    rmSync(job1File, { force: true });
    mkdirSync(job1File, { recursive: true });

    console.error = (...args) => { errLogs.push(args.map(String).join(" ")); };
    const cancel1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: job1Id },
    });
    assert.equal(cancel1.status, 200);
    assert.equal(cancel1.body.job?.jobId, job1Id);
    assert.equal(cancel1.body.job?.phase, "cancelled");
    assert.equal(cancel1.body.job?.code, "CANCELLED");

    assert.ok(errLogs.find((l) => l.includes(job1Id) && l.includes("EISDIR")));
    for (const l of errLogs) {
      assert.equal(l.includes(ID), false);
      assert.equal(l.includes("SER-3705-SCANCEL"), false);
      assert.equal(l.includes(home), false);
    }

    assert.equal(existsSync(lockPath), false, "lock must be released after cancelled scratch build");
    assert.equal(existsSync(capturedScratch), false, "scratch must be cleaned up");
    assert.deepEqual(readdirSync(stateDir).filter((f) => f.endsWith(".tmp")), []);

    const status = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(status.body.busy, undefined);
    assert.equal(status.body.job?.phase, "cancelled");
    assert.equal(status.body.job?.code, "CANCELLED");
    const byId = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${job1Id}`, { headers: LOCAL });
    assert.equal(byId.body.job?.phase, "cancelled");
    assert.equal(byId.body.job?.code, "CANCELLED");

    const start2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start2.status, 202);
    await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: start2.body.job.jobId },
    });
    assert.equal(existsSync(lockPath), false);
  } finally {
    console.error = origConsoleError;
  }
});

test("idea-3705: cancel of running unabortable install with save failure returns 200 CANCELLED_INSTALL_IN_FLIGHT, holds lock until install finishes, then releases cleanly", async () => {
  const repo = makeGitRepo("repo-3705-running-cancel-savefail");
  const { home, scratchRoot } = makeSandbox("sb-3705-running-cancel-savefail");
  const installEntered = makeGate();
  const installGate = makeGate();
  let blockInstall = true;
  let capturedScratch = null;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [{ id: ID, serial: "SER-3705-INFLIGHT", state: "device", kind: "emulator" }],
  });
  const gatedHost = {
    ...baseHost,
    async install(...args) {
      if (blockInstall) {
        blockInstall = false;
        installEntered.resolve();
        await installGate.promise;
      }
      return baseHost.install(...args);
    },
  };

  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      cancelWaitMs: 50,
      builder: async ({ cwd, outDir, target, sha }) => {
        capturedScratch = cwd;
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, gatedHost);
  const devKey = gatedHost.deviceKey(ID);
  const stateDir = deployStateDir("repo-3705-running-cancel-savefail", home);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const errLogs = [];
  const origConsoleError = console.error;
  try {
    const start1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start1.status, 202);
    const job1Id = start1.body.job.jobId;

    await installEntered.promise;
    assert.ok(capturedScratch);

    const job1File = deployStateFile("repo-3705-running-cancel-savefail", job1Id, home);
    rmSync(job1File, { force: true });
    mkdirSync(job1File, { recursive: true });

    console.error = (...args) => { errLogs.push(args.map(String).join(" ")); };
    const cancel1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: job1Id },
    });
    assert.equal(cancel1.status, 200, `expected 200 CANCELLED_INSTALL_IN_FLIGHT, got ${cancel1.status} ${JSON.stringify(cancel1.body)}`);
    assert.equal(cancel1.body.job?.jobId, job1Id);
    assert.equal(cancel1.body.job?.phase, "cancelled");
    assert.equal(cancel1.body.job?.code, "CANCELLED_INSTALL_IN_FLIGHT");
    const cancelText = JSON.stringify(cancel1.body);
    assert.equal(cancelText.includes("EISDIR"), false, "cancel reply must not leak EISDIR");
    assert.equal(cancelText.includes(home), false, "cancel reply must not leak home/file path");
    assert.equal(cancelText.includes("SER-3705-INFLIGHT"), false, "cancel reply must not leak serial");

    assert.ok(errLogs.find((l) => l.includes(job1Id) && l.includes("EISDIR")));
    for (const l of errLogs) {
      assert.equal(l.includes(ID), false);
      assert.equal(l.includes("SER-3705-INFLIGHT"), false);
      assert.equal(l.includes(home), false);
    }

    // Slot and lock stay held while unabortable install is still in flight (M3)
    assert.equal(existsSync(lockPath), true, "lock must stay held until install settles");
    const statusDuring = await api(port, "GET", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL });
    assert.equal(statusDuring.body.busy, true);
    assert.equal(statusDuring.body.job?.phase, "cancelled");
    assert.equal(statusDuring.body.job?.code, "CANCELLED_INSTALL_IN_FLIGHT");
    const blockedStart = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(blockedStart.status, 409);
    assert.equal(blockedStart.body.code, "DEPLOY_BUSY");

    // Once install settles, lock and scratch are released and cancelled status stays readable from memory
    installGate.resolve();
    const settled = await routes.deploy.waitForDeploy(ID);
    assert.equal(settled?.jobId, job1Id);
    assert.equal(settled?.phase, "cancelled");
    assert.equal(settled?.code, "CANCELLED_INSTALL_IN_FLIGHT");
    assert.equal(existsSync(lockPath), false, "lock must be released after install finishes");
    assert.equal(existsSync(capturedScratch), false);
    assert.deepEqual(readdirSync(stateDir).filter((f) => f.endsWith(".tmp")), []);

    const byIdAfter = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${job1Id}`, { headers: LOCAL });
    assert.equal(byIdAfter.body.job?.phase, "cancelled");
    assert.equal(byIdAfter.body.job?.code, "CANCELLED_INSTALL_IN_FLIGHT");

    const start2 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start2.status, 202);
    assert.equal((await routes.deploy.waitForDeploy(ID)).phase, "done");
  } finally {
    console.error = origConsoleError;
    installGate.resolve();
  }
});

test("idea-3705: closeAll keeps handling other active jobs when one job's save fails", async () => {
  const repo = makeGitRepo("repo-3705-closeall-savefail");
  const { home, scratchRoot } = makeSandbox("sb-3705-closeall-savefail");
  const install1Entered = makeGate();
  const install2Entered = makeGate();
  const installGate = makeGate();
  let blocked1 = true;
  let blocked2 = true;

  const baseHost = createFakeDeviceHost({
    home,
    fps: 10,
    delays: { install: 5, launch: 5 },
    devices: [
      { id: ID, serial: "SER-3705-CA1", state: "device", kind: "emulator" },
      { id: ID2, serial: "SER-3705-CA2", state: "device", kind: "emulator" },
    ],
  });
  const gatedHost = {
    ...baseHost,
    async install(devId, apkPath, opts) {
      if (devId === ID && blocked1) {
        blocked1 = false;
        install1Entered.resolve();
        await installGate.promise;
      }
      if (devId === ID2 && blocked2) {
        blocked2 = false;
        install2Entered.resolve();
        await installGate.promise;
      }
      return baseHost.install(devId, apkPath, opts);
    },
  };

  const { routes, port } = await startServer({
    host: gatedHost,
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      shutdownWaitMs: 50,
      builder: async ({ outDir, target, sha }) => {
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}`);
        return p;
      },
    },
  });
  routes.deploy.rememberDeviceKey(ID, gatedHost);
  routes.deploy.rememberDeviceKey(ID2, gatedHost);
  const stateDir = deployStateDir("repo-3705-closeall-savefail", home);
  const lock1Path = join(stateDir, `device-${gatedHost.deviceKey(ID)}.lock`);
  const lock2Path = join(stateDir, `device-${gatedHost.deviceKey(ID2)}.lock`);

  const errLogs = [];
  const origConsoleError = console.error;
  try {
    const start1 = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start1.status, 202);
    const job1Id = start1.body.job.jobId;
    await install1Entered.promise;

    const start2 = await api(port, "POST", `/__vibesquad/device/${ID2}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(start2.status, 202);
    const job2Id = start2.body.job.jobId;
    await install2Entered.promise;

    // Force job 1's save to fail with EISDIR; leave job 2's state file writable
    const job1File = deployStateFile("repo-3705-closeall-savefail", job1Id, home);
    rmSync(job1File, { force: true });
    mkdirSync(job1File, { recursive: true });

    console.error = (...args) => { errLogs.push(args.map(String).join(" ")); };
    const closed = await routes.deploy.closeAll();
    assert.equal(closed.length, 2, `expected closeAll to handle both jobs, got ${JSON.stringify(closed)}`);
    assert.deepEqual(
      closed.map((c) => ({ jobId: c.jobId, phase: c.phase })),
      [
        { jobId: job1Id, phase: "failed" },
        { jobId: job2Id, phase: "failed" },
      ],
    );

    assert.ok(errLogs.find((l) => l.includes(job1Id) && l.includes("EISDIR")));
    for (const l of errLogs) {
      assert.equal(l.includes(ID), false);
      assert.equal(l.includes(ID2), false);
      assert.equal(l.includes("SER-3705-CA1"), false);
      assert.equal(l.includes("SER-3705-CA2"), false);
      assert.equal(l.includes(home), false);
    }

    // Job 2 must have been persisted as INTERRUPTED even though job 1's save failed
    const job2Disk = JSON.parse(readFileSync(deployStateFile("repo-3705-closeall-savefail", job2Id, home), "utf8"));
    assert.equal(job2Disk.phase, "failed");
    assert.equal(job2Disk.code, "INTERRUPTED");

    installGate.resolve();
    const s1 = await routes.deploy.waitForDeploy(ID);
    const s2 = await routes.deploy.waitForDeploy(ID2);
    assert.equal(s1?.phase, "failed");
    assert.equal(s1?.code, "INTERRUPTED");
    assert.equal(s2?.phase, "failed");
    assert.equal(s2?.code, "INTERRUPTED");

    assert.equal(existsSync(lock1Path), false);
    assert.equal(existsSync(lock2Path), false);
    assert.deepEqual(readdirSync(stateDir).filter((f) => f.endsWith(".tmp")), []);

    const byId1 = await api(port, "GET", `/__vibesquad/device/${ID}/deploy/${job1Id}`, { headers: LOCAL });
    assert.equal(byId1.body.job?.phase, "failed");
    assert.equal(byId1.body.job?.code, "INTERRUPTED");
  } finally {
    console.error = origConsoleError;
    installGate.resolve();
  }
});

// ---- idea-3707 peer active record without lock (RESULT_UNKNOWN) tests ----

const RESULT_UNKNOWN_MSG = "This build ended, but its result could not be saved.";

/** Spawns a real peer Node process hosting a DeviceDeployManager controlled via JSON-line stdio gates (no sleeps). */
function spawnPeerDeployServer({ repoDir, home, scratchRoot, deviceId, serial, gateList = false, gateShell = false }) {
  const deployModUrl = pathToFileURL(join(import.meta.dirname, "..", "server", "device-deploy.mjs")).href;
  const hostModUrl = pathToFileURL(join(import.meta.dirname, "..", "server", "device-host.mjs")).href;
  const script = `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { createInterface } from "node:readline";
    import { createDeviceDeployManager } from ${JSON.stringify(deployModUrl)};
    import { computeDeviceKey, loadOrCreateDeviceKeySalt } from ${JSON.stringify(hostModUrl)};

    const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
    const gates = new Map();
    const waitGate = (name) => new Promise((resolve) => gates.set(name, resolve));
    const rl = createInterface({ input: process.stdin });
    let mgr = null;
    const host = {
      kind: "fake",
      targetKey: "fake",
      deviceKey(id) { return computeDeviceKey(loadOrCreateDeviceKeySalt(${JSON.stringify(home)}), "fake", ${JSON.stringify(serial)}); },
      async listDevices() {
        if (${gateList ? "true" : "false"}) {
          send({ event: "list_entered" });
          await waitGate("list");
        }
        return [{ id: ${JSON.stringify(deviceId)}, serial: ${JSON.stringify(serial)}, state: "device", kind: "emulator" }];
      },
      async install() { return { ok: true, stageCleanup: "ok" }; },
      async shell() {
        if (${gateShell ? "true" : "false"}) {
          send({ event: "shell_entered" });
          await waitGate("shell");
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    mgr = createDeviceDeployManager({
      repoRoot: ${JSON.stringify(repoDir)},
      home: ${JSON.stringify(home)},
      scratchRoot: ${JSON.stringify(scratchRoot)},
      builder: async ({ outDir, target, sha }) => {
        const p = join(outDir, \`VibeSquad-preview-\${target}.apk\`);
        writeFileSync(p, \`APK:\${sha}\`);
        return p;
      },
    });
    mgr.rememberDeviceKey(${JSON.stringify(deviceId)}, host);
    send({ event: "ready", pid: process.pid, deviceKey: host.deviceKey(${JSON.stringify(deviceId)}) });

    rl.on("line", async (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.cmd === "start") {
        try {
          const job = await mgr.startDeploy({ host, deviceId: ${JSON.stringify(deviceId)}, ref: msg.ref || "main" });
          send({ event: "started", job });
        } catch (e) {
          send({ event: "start_error", code: e?.code ?? null, message: String(e?.message ?? e) });
        }
      } else if (msg.cmd === "release") {
        const fn = gates.get(msg.name);
        gates.delete(msg.name);
        if (fn) fn();
      } else if (msg.cmd === "wait") {
        const job = await mgr.waitForDeploy(${JSON.stringify(deviceId)});
        send({ event: "settled", job });
      } else if (msg.cmd === "exit") {
        await mgr.closeAll();
        rl.close();
        process.exit(0);
      }
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const queue = [];
  const waiters = [];
  let buf = "";
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const parsed = JSON.parse(line);
      const wIdx = waiters.findIndex((w) => w.pred(parsed));
      if (wIdx >= 0) {
        const [w] = waiters.splice(wIdx, 1);
        w.resolve(parsed);
      } else {
        queue.push(parsed);
      }
    }
  });
  const waitFor = (pred) => {
    const qIdx = queue.findIndex(pred);
    if (qIdx >= 0) return Promise.resolve(queue.splice(qIdx, 1)[0]);
    return new Promise((resolve, reject) => {
      const onExit = (code) => reject(new Error(`peer exited early (code=${code}): ${stderr}`));
      child.once("exit", onExit);
      waiters.push({
        pred,
        resolve: (v) => {
          child.off("exit", onExit);
          resolve(v);
        },
      });
    });
  };
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { send({ cmd: "exit" }); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 3000);
      t.unref?.();
      child.once("exit", () => { clearTimeout(t); resolve(); });
    });
  };
  return { child, send, waitFor, stop, getStderr: () => stderr };
}

test("idea-3707: two managers — peer active disk record after final save failure is RESULT_UNKNOWN, not busy, leaves file/lock untouched, and allows new build on B", async () => {
  const repo = makeGitRepo("repo-3707-savefail");
  const { home, scratchRoot } = makeSandbox("sb-3707-savefail");
  const ID_A = "dev_peer3707a1";
  const ID_B = "dev_peer3707b1";
  const SERIAL = "SER-3707-SHARED";
  const builder = async ({ outDir, target, sha }) => {
    const p = join(outDir, `VibeSquad-preview-${target}.apk`);
    writeFileSync(p, `APK:${sha}`);
    return p;
  };
  let peer = null;
  let mgrC = null;
  try {
    peer = spawnPeerDeployServer({
      repoDir: repo.dir,
      home,
      scratchRoot,
      deviceId: ID_A,
      serial: SERIAL,
      gateShell: true,
    });
    const hostB = createFakeDeviceHost({
      home,
      fps: 10,
      delays: { install: 5, launch: 5 },
      devices: [{ id: ID_B, serial: SERIAL, state: "device", kind: "emulator" }],
    });
    const srvB = await startServer({ host: hostB, deployOpts: { repoRoot: repo.dir, home, scratchRoot, builder } });
    srvB.routes.deploy.rememberDeviceKey(ID_B, hostB);
    const devKey = hostB.deviceKey(ID_B);
    const stateDir = deployStateDir("repo-3707-savefail", home);
    const lockPath = join(stateDir, `device-${devKey}.lock`);

    const ready = await peer.waitFor((m) => m.event === "ready");
    assert.equal(ready.deviceKey, devKey, "peer and B must share the same salted deviceKey");

    peer.send({ cmd: "start", ref: "main" });
    const started = await peer.waitFor((m) => m.event === "started");
    const job1Id = started.job.jobId;
    await peer.waitFor((m) => m.event === "shell_entered");

    const job1File = deployStateFile("repo-3707-savefail", job1Id, home);
    const preFinalBytes = readFileSync(job1File);
    const preFinalRec = JSON.parse(preFinalBytes.toString("utf8"));
    assert.equal(preFinalRec.phase, "launching");
    assert.equal(preFinalRec.serverPid, ready.pid);
    assert.equal(existsSync(lockPath), true);

    // Force peer A's final save to fail while allowing A to release the lock cleanly.
    rmSync(job1File, { force: true });
    mkdirSync(job1File, { recursive: true });
    peer.send({ cmd: "release", name: "shell" });
    peer.send({ cmd: "wait" });
    const settledA = await peer.waitFor((m) => m.event === "settled");
    assert.equal(settledA.job?.phase, "done");
    assert.equal(existsSync(lockPath), false, "peer A must release the lock after final save failure");

    // Put back the exact pre-failure active snapshot (what atomic rename preserves on a transient write failure).
    rmSync(job1File, { recursive: true, force: true });
    writeFileSync(job1File, preFinalBytes);
    const peerMtimeBefore = statSync(job1File).mtimeMs;

    // Fresh manager C runs reconcileOnStart while job1.json is active with live peer A and no lock.
    mgrC = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot, builder });
    mgrC.rememberDeviceKey(ID_B, hostB);
    assert.equal(mgrC.reconcileOnStart().recovered, 0, "live peer record must not be reconciled");

    const statusB = srvB.routes.deploy.getDeployStatus(ID_B, { host: hostB });
    assert.equal(statusB.busy, false, "un-locked peer active record must not report busy");
    assert.equal(statusB.otherServer, false, "un-locked peer active record must not report otherServer");
    assert.equal(statusB.job?.jobId, job1Id);
    assert.equal(statusB.job?.deviceId, ID_B);
    assert.equal(statusB.job?.phase, "failed");
    assert.equal(statusB.job?.code, "RESULT_UNKNOWN");
    assert.equal(statusB.job?.error, RESULT_UNKNOWN_MSG);
    assert.equal(statusB.job?.finishedAt, null);
    assert.equal(statusB.job?.otherServer, undefined);
    assert.equal(statusB.job?.busy, undefined);

    const byIdB = srvB.routes.deploy.getDeployById(ID_B, job1Id, { host: hostB });
    assert.equal(byIdB?.jobId, job1Id);
    assert.equal(byIdB?.deviceId, ID_B);
    assert.equal(byIdB?.phase, "failed");
    assert.equal(byIdB?.code, "RESULT_UNKNOWN");
    assert.equal(byIdB?.error, RESULT_UNKNOWN_MSG);
    assert.equal(byIdB?.otherServer, undefined);
    assert.equal(byIdB?.busy, undefined);

    const httpStatus = await api(srvB.port, "GET", `/__vibesquad/device/${ID_B}/deploy`, { headers: LOCAL });
    assert.equal(httpStatus.status, 200);
    assert.equal(httpStatus.body.busy, undefined);
    assert.equal(httpStatus.body.otherServer, undefined);
    assert.equal(httpStatus.body.job?.phase, "failed");
    assert.equal(httpStatus.body.job?.code, "RESULT_UNKNOWN");
    assert.equal(httpStatus.body.job?.error, RESULT_UNKNOWN_MSG);

    const httpById = await api(srvB.port, "GET", `/__vibesquad/device/${ID_B}/deploy/${job1Id}`, { headers: LOCAL });
    assert.equal(httpById.status, 200);
    assert.equal(httpById.body.job?.phase, "failed");
    assert.equal(httpById.body.job?.code, "RESULT_UNKNOWN");
    assert.equal(httpById.body.job?.error, RESULT_UNKNOWN_MSG);
    assert.equal(httpById.body.job?.otherServer, undefined);
    assert.equal(httpById.body.job?.busy, undefined);

    const cancelB = await api(srvB.port, "POST", `/__vibesquad/device/${ID_B}/deploy/cancel`, {
      headers: LOCAL,
      body: { jobId: job1Id },
    });
    assert.equal(cancelB.status, 409);
    assert.equal(cancelB.body.code, "NO_ACTIVE_DEPLOY");
    assert.equal(cancelB.body.otherServer, undefined);
    assert.equal(cancelB.body.job?.code, "RESULT_UNKNOWN");

    // Verify no leaks and that A's file and lock are untouched.
    const serialized = JSON.stringify({ status: httpStatus.body, byId: httpById.body, cancel: cancelB.body });
    assert.equal(serialized.includes(home), false, "response must not leak home path");
    assert.equal(serialized.includes(SERIAL), false, "response must not leak serial");
    assert.equal(serialized.includes(devKey), false, "response must not leak deviceKey");
    assert.equal(serialized.includes(String(ready.pid)), false, "response must not leak peer pid");
    assert.deepEqual(readFileSync(job1File), preFinalBytes, "B must not rewrite A's file");
    assert.equal(statSync(job1File).mtimeMs, peerMtimeBefore, "B must not touch A's file mtime");
    assert.equal(existsSync(lockPath), false, "B must not create or touch lock");

    // reconcileOnStart skips live peer records (leaves disk untouched and does not cache them in byJobId).
    const mgrCMiss = (() => {
      rmSync(job1File, { force: true });
      try {
        return mgrC.getDeployById(ID_B, job1Id, { host: hostB });
      } finally {
        writeFileSync(job1File, preFinalBytes);
      }
    })();
    assert.equal(mgrCMiss, null, "reconcileOnStart must not cache skipped live peer records");

    // B can immediately start a new build on the free phone.
    const startB = await api(srvB.port, "POST", `/__vibesquad/device/${ID_B}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(startB.status, 202, `expected B to start build, got ${startB.status} ${JSON.stringify(startB.body)}`);
    const job2Id = startB.body.job.jobId;
    const doneB = await srvB.routes.deploy.waitForDeploy(ID_B);
    assert.equal(doneB?.jobId, job2Id);
    assert.equal(doneB?.phase, "done");

    const oldAfterNew = srvB.routes.deploy.getDeployById(ID_B, job1Id, { host: hostB });
    assert.equal(oldAfterNew?.phase, "failed");
    assert.equal(oldAfterNew?.code, "RESULT_UNKNOWN");
    assert.equal(oldAfterNew?.otherServer, undefined);
    assert.equal(oldAfterNew?.busy, undefined);
  } finally {
    try { peer?.send({ cmd: "release", name: "shell" }); } catch {}
    await peer?.stop();
    await mgrC?.closeAll();
  }
});

test("idea-3707: live lock held for a different job keeps getDeployStatus busy on the locked job while getDeployById returns RESULT_UNKNOWN for the orphaned active record", async () => {
  const repo = makeGitRepo("repo-3707-otherjob");
  const { home, scratchRoot } = makeSandbox("sb-3707-otherjob");
  const ID_A = "dev_other3707a1";
  const ID_B = "dev_other3707b1";
  const SERIAL = "SER-3707-OTHER";
  const builder = async ({ outDir, target, sha }) => {
    const p = join(outDir, `VibeSquad-preview-${target}.apk`);
    writeFileSync(p, `APK:${sha}`);
    return p;
  };
  let peer = null;
  let mgrB = null;
  try {
    peer = spawnPeerDeployServer({
      repoDir: repo.dir,
      home,
      scratchRoot,
      deviceId: ID_A,
      serial: SERIAL,
      gateShell: true,
    });
    const hostB = createFakeDeviceHost({
      home,
      fps: 10,
      delays: { install: 5, launch: 5 },
      devices: [{ id: ID_B, serial: SERIAL, state: "device", kind: "emulator" }],
    });
    mgrB = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot, builder });
    mgrB.rememberDeviceKey(ID_B, hostB);
    const devKey = hostB.deviceKey(ID_B);
    const stateDir = deployStateDir("repo-3707-otherjob", home);
    const lockPath = join(stateDir, `device-${devKey}.lock`);

    const ready = await peer.waitFor((m) => m.event === "ready");
    assert.equal(ready.deviceKey, devKey);

    // Seed an orphaned active record owned by peer A's live PID before A starts job 2.
    mkdirSync(stateDir, { recursive: true });
    const orphanId = "dep_orphan3707";
    const orphanFile = join(stateDir, `${orphanId}.json`);
    const orphanBytes = Buffer.from(JSON.stringify({
      jobId: orphanId,
      deviceId: ID_A,
      deviceKey: devKey,
      project: "repo-3707-otherjob",
      ref: "orphan-branch",
      slug: "orphan-branch",
      sha: repo.sha,
      target: "x86_64",
      phase: "building",
      reusedApk: false,
      startedAt: "2026-12-25T01:00:00.000Z",
      updatedAt: "2026-12-25T01:00:05.000Z",
      finishedAt: null,
      code: null,
      error: null,
      serverPid: ready.pid,
      serverProcessStart: processStart(ready.pid),
      buildPid: null,
      buildProcessStart: null,
      scratch: null,
    }, null, 2) + "\n");
    writeFileSync(orphanFile, orphanBytes);
    const orphanMtime = statSync(orphanFile).mtimeMs;

    // Peer A acquires the real lock for job 2 and pauses in shell.
    peer.send({ cmd: "start", ref: "main" });
    const started = await peer.waitFor((m) => m.event === "started");
    const job2Id = started.job.jobId;
    await peer.waitFor((m) => m.event === "shell_entered");
    assert.equal(existsSync(lockPath), true);

    const statusB = mgrB.getDeployStatus(ID_B, { host: hostB });
    assert.equal(statusB.busy, true);
    assert.equal(statusB.otherServer, true);
    assert.equal(statusB.job?.jobId, job2Id);
    assert.equal(statusB.job?.phase, "launching");

    const lockedView = mgrB.getDeployById(ID_B, job2Id, { host: hostB });
    assert.equal(lockedView?.jobId, job2Id);
    assert.equal(lockedView?.otherServer, true);
    assert.equal(lockedView?.busy, true);
    assert.equal(lockedView?.phase, "launching");

    const orphanView = mgrB.getDeployById(ID_B, orphanId, { host: hostB });
    assert.equal(orphanView?.jobId, orphanId);
    assert.equal(orphanView?.deviceId, ID_B);
    assert.equal(orphanView?.phase, "failed");
    assert.equal(orphanView?.code, "RESULT_UNKNOWN");
    assert.equal(orphanView?.error, RESULT_UNKNOWN_MSG);
    assert.equal(orphanView?.otherServer, undefined);
    assert.equal(orphanView?.busy, undefined);

    assert.deepEqual(readFileSync(orphanFile), orphanBytes);
    assert.equal(statSync(orphanFile).mtimeMs, orphanMtime);
    assert.equal(existsSync(lockPath), true);

    peer.send({ cmd: "release", name: "shell" });
    peer.send({ cmd: "wait" });
    const settled = await peer.waitFor((m) => m.event === "settled");
    assert.equal(settled.job?.phase, "done");

    const afterStatus = mgrB.getDeployStatus(ID_B, { host: hostB });
    assert.equal(afterStatus.busy, false);
    assert.equal(afterStatus.otherServer, false);
    assert.equal(afterStatus.job?.jobId, job2Id);
    assert.equal(afterStatus.job?.phase, "done");

    const orphanAfter = mgrB.getDeployById(ID_B, orphanId, { host: hostB });
    assert.equal(orphanAfter?.phase, "failed");
    assert.equal(orphanAfter?.code, "RESULT_UNKNOWN");
  } finally {
    try { peer?.send({ cmd: "release", name: "shell" }); } catch {}
    await peer?.stop();
    await mgrB?.closeAll();
  }
});

test("idea-3707: view-only RESULT_UNKNOWN is never cached over a later saved terminal result", async () => {
  const repo = makeGitRepo("repo-3707-nocache");
  const { home, scratchRoot } = makeSandbox("sb-3707-nocache");
  const ID_B = "dev_nocache3707";
  const hostB = createFakeDeviceHost({
    home,
    devices: [{ id: ID_B, serial: "SER-3707-NOCACHE", state: "device", kind: "emulator" }],
  });
  const mgrB = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot });
  mgrB.rememberDeviceKey(ID_B, hostB);
  const devKey = hostB.deviceKey(ID_B);
  const stateDir = deployStateDir("repo-3707-nocache", home);
  mkdirSync(stateDir, { recursive: true });

  const jobId = "dep_nocache3707";
  const jobFile = join(stateDir, `${jobId}.json`);
  const baseRec = {
    jobId,
    deviceId: "dev_foreign3707b",
    deviceKey: devKey,
    project: "repo-3707-nocache",
    ref: "main",
    slug: "main",
    sha: repo.sha,
    target: "x86_64",
    phase: "launching",
    reusedApk: false,
    startedAt: "2026-12-25T03:00:00.000Z",
    updatedAt: "2026-12-25T03:00:05.000Z",
    finishedAt: null,
    code: null,
    error: null,
    serverPid: process.ppid,
    serverProcessStart: processStart(process.ppid),
    buildPid: null,
    buildProcessStart: null,
    scratch: null,
  };
  writeFileSync(jobFile, JSON.stringify(baseRec, null, 2) + "\n");

  try {
    const first = mgrB.getDeployStatus(ID_B, { host: hostB });
    assert.equal(first.busy, false);
    assert.equal(first.otherServer, false);
    assert.equal(first.job?.phase, "failed");
    assert.equal(first.job?.code, "RESULT_UNKNOWN");

    const firstById = mgrB.getDeployById(ID_B, jobId, { host: hostB });
    assert.equal(firstById?.phase, "failed");
    assert.equal(firstById?.code, "RESULT_UNKNOWN");

    // Now the real final save lands on disk with phase "done".
    writeFileSync(jobFile, JSON.stringify({
      ...baseRec,
      phase: "done",
      updatedAt: "2026-12-25T03:00:10.000Z",
      finishedAt: "2026-12-25T03:00:10.000Z",
    }, null, 2) + "\n");

    const afterStatus = mgrB.getDeployStatus(ID_B, { host: hostB });
    assert.equal(afterStatus.busy, false);
    assert.equal(afterStatus.otherServer, false);
    assert.equal(afterStatus.job?.phase, "done");
    assert.equal(afterStatus.job?.code, null);

    const afterById = mgrB.getDeployById(ID_B, jobId, { host: hostB });
    assert.equal(afterById?.phase, "done");
    assert.equal(afterById?.code, null);
  } finally {
    await mgrB.closeAll();
  }
});

test("idea-3707 (regression): lock before first save prevents false free, real peer build and legacy lock stay busy, and startup reconcile still recovers dead owners", async () => {
  const repo = makeGitRepo("repo-3707-reg");
  const { home, scratchRoot } = makeSandbox("sb-3707-reg");
  const ID_A = "dev_reg3707a1";
  const ID_B = "dev_reg3707b1";
  const SERIAL = "SER-3707-REG";
  const builder = async ({ outDir, target, sha }) => {
    const p = join(outDir, `VibeSquad-preview-${target}.apk`);
    writeFileSync(p, `APK:${sha}`);
    return p;
  };
  const waitExit = (child) => (child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((r) => child.once("exit", () => r())));
  let peer = null;
  let livePeer = null;
  let mgrDead = null;
  try {
    peer = spawnPeerDeployServer({
      repoDir: repo.dir,
      home,
      scratchRoot,
      deviceId: ID_A,
      serial: SERIAL,
      gateList: true,
      gateShell: true,
    });
    const hostB = createFakeDeviceHost({
      home,
      fps: 10,
      delays: { install: 5, launch: 5 },
      devices: [{ id: ID_B, serial: SERIAL, state: "device", kind: "emulator" }],
    });
    const srvB = await startServer({ host: hostB, deployOpts: { repoRoot: repo.dir, home, scratchRoot, builder } });
    srvB.routes.deploy.rememberDeviceKey(ID_B, hostB);
    const devKey = hostB.deviceKey(ID_B);
    const stateDir = deployStateDir("repo-3707-reg", home);
    livePeer = spawnSleeper();
    const ready = await peer.waitFor((m) => m.event === "ready");
    assert.equal(ready.deviceKey, devKey);

    // 1. Lock acquired before first save (during listDevices gate): B must report busy/otherServer, never free.
    peer.send({ cmd: "start", ref: "main" });
    await peer.waitFor((m) => m.event === "list_entered");
    assert.deepEqual(readdirSync(stateDir).filter((f) => f.endsWith(".json")), [], "no job record saved yet");

    const statusBeforeSave = srvB.routes.deploy.getDeployStatus(ID_B, { host: hostB });
    assert.equal(statusBeforeSave.busy, true);
    assert.equal(statusBeforeSave.otherServer, true);
    assert.equal(statusBeforeSave.job, null);
    const busyBeforeSave = await api(srvB.port, "POST", `/__vibesquad/device/${ID_B}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(busyBeforeSave.status, 409);
    assert.equal(busyBeforeSave.body.code, "DEPLOY_BUSY");
    assert.equal(busyBeforeSave.body.otherServer, true);

    // 2. Real running build on peer A (lock held + record saved): B reports busy/otherServer with A's job.
    peer.send({ cmd: "release", name: "list" });
    const started = await peer.waitFor((m) => m.event === "started");
    const jobAId = started.job.jobId;
    await peer.waitFor((m) => m.event === "shell_entered");

    const statusWhileRunning = srvB.routes.deploy.getDeployStatus(ID_B, { host: hostB });
    assert.equal(statusWhileRunning.busy, true);
    assert.equal(statusWhileRunning.otherServer, true);
    assert.equal(statusWhileRunning.job?.jobId, jobAId);
    assert.equal(statusWhileRunning.job?.phase, "launching");

    const byIdWhileRunning = srvB.routes.deploy.getDeployById(ID_B, jobAId, { host: hostB });
    assert.equal(byIdWhileRunning?.jobId, jobAId);
    assert.equal(byIdWhileRunning?.otherServer, true);
    assert.equal(byIdWhileRunning?.busy, true);

    // After peer A saves done and releases lock, B sees done (not RESULT_UNKNOWN).
    peer.send({ cmd: "release", name: "shell" });
    peer.send({ cmd: "wait" });
    const settled = await peer.waitFor((m) => m.event === "settled");
    assert.equal(settled.job?.phase, "done");
    const statusAfterDone = srvB.routes.deploy.getDeployStatus(ID_B, { host: hostB });
    assert.equal(statusAfterDone.busy, false);
    assert.equal(statusAfterDone.otherServer, false);
    assert.equal(statusAfterDone.job?.jobId, jobAId);
    assert.equal(statusAfterDone.job?.phase, "done");

    // 3. Live legacy lock still reports busy/otherServer.
    const legacyLockPath = join(stateDir, "device-dev_legacy3707.lock");
    writeFileSync(legacyLockPath, JSON.stringify({
      pid: livePeer.pid,
      startedAt: Date.now(),
      token: "legacy-3707",
      processStart: processStart(livePeer.pid),
      jobId: "dep_legacy3707",
      deviceId: "dev_legacy3707",
    }));
    const statusLegacy = srvB.routes.deploy.getDeployStatus(ID_B, { host: hostB });
    assert.equal(statusLegacy.busy, true);
    assert.equal(statusLegacy.otherServer, true);
    assert.equal(statusLegacy.job, null);
    const startLegacy = await api(srvB.port, "POST", `/__vibesquad/device/${ID_B}/deploy`, { headers: LOCAL, body: { ref: "main" } });
    assert.equal(startLegacy.status, 409);
    assert.equal(startLegacy.body.code, "DEPLOY_BUSY");
    assert.equal(startLegacy.body.otherServer, true);
    rmSync(legacyLockPath, { force: true });

    // 4. Startup reconcile of a dead owner's active record still marks INTERRUPTED.
    const deadId = "dep_dead3707";
    writeFileSync(join(stateDir, `${deadId}.json`), JSON.stringify({
      jobId: deadId,
      deviceId: ID_B,
      deviceKey: devKey,
      project: "repo-3707-reg",
      ref: "dead-branch",
      slug: "dead-branch",
      sha: repo.sha,
      target: "x86_64",
      phase: "building",
      reusedApk: false,
      startedAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:05.000Z",
      finishedAt: null,
      code: null,
      error: null,
      serverPid: 99999999,
      serverProcessStart: "dead-start",
      buildPid: null,
      buildProcessStart: null,
      scratch: null,
    }));
    mgrDead = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot, builder });
    mgrDead.rememberDeviceKey(ID_B, hostB);
    const deadRec = mgrDead.getDeployById(ID_B, deadId, { host: hostB });
    assert.equal(deadRec?.phase, "failed");
    assert.equal(deadRec?.code, "INTERRUPTED");
  } finally {
    try { peer?.send({ cmd: "release", name: "list" }); } catch {}
    try { peer?.send({ cmd: "release", name: "shell" }); } catch {}
    await peer?.stop();
    try { livePeer?.kill("SIGKILL"); } catch {}
    if (livePeer) await waitExit(livePeer);
    await mgrDead?.closeAll();
  }
});

test("idea-3708: getDeployStatus re-reads record when peer saves final result and releases lock between record read and second lock check", async () => {
  const repo = makeGitRepo("repo-3708-status-race");
  const { home, scratchRoot } = makeSandbox("sb-3708-status-race");
  const ID_B = "dev_race3708s";
  const hostB = createFakeDeviceHost({
    home,
    devices: [{ id: ID_B, serial: "SER-3708-STATUS", state: "device", kind: "emulator" }],
  });
  const devKey = hostB.deviceKey(ID_B);
  const stateDir = deployStateDir("repo-3708-status-race", home);
  mkdirSync(stateDir, { recursive: true });
  const jobId = "dep_race3708s";
  const jobFile = join(stateDir, `${jobId}.json`);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const baseRec = {
    jobId,
    deviceId: "dev_foreign3708s",
    deviceKey: devKey,
    project: "repo-3708-status-race",
    ref: "main",
    slug: "main",
    sha: repo.sha,
    target: "x86_64",
    phase: "launching",
    reusedApk: false,
    startedAt: "2026-12-25T04:00:00.000Z",
    updatedAt: "2026-12-25T04:00:05.000Z",
    finishedAt: null,
    code: null,
    error: null,
    serverPid: process.ppid,
    serverProcessStart: processStart(process.ppid),
    buildPid: null,
    buildProcessStart: null,
    scratch: null,
  };
  writeFileSync(jobFile, JSON.stringify(baseRec, null, 2) + "\n");

  let hookCalls = 0;
  const mgrB = createDeviceDeployManager({
    repoRoot: repo.dir,
    home,
    scratchRoot,
    onBeforePeerLockRecheck: ({ method, stage }) => {
      if (method === "getDeployStatus" && stage === "lock") {
        hookCalls++;
        // Exact peer save-before-release sequence landing between record read and second lock check.
        const tmp = `${jobFile}.peer.tmp`;
        writeFileSync(tmp, JSON.stringify({
          ...baseRec,
          phase: "done",
          updatedAt: "2026-12-25T04:00:10.000Z",
          finishedAt: "2026-12-25T04:00:10.000Z",
        }, null, 2) + "\n");
        renameSync(tmp, jobFile);
        rmSync(lockPath, { force: true });
      }
    },
  });
  try {
    mgrB.rememberDeviceKey(ID_B, hostB);
    // Lock file is absent at first check while active record is read; hook performs save + release before peerAfter.
    const status = mgrB.getDeployStatus(ID_B, { host: hostB });
    assert.equal(hookCalls, 1, "race hook must fire between record read and second lock check");
    assert.equal(status.busy, false);
    assert.equal(status.otherServer, false);
    assert.equal(status.job?.jobId, jobId);
    assert.equal(status.job?.deviceId, ID_B);
    assert.equal(status.job?.phase, "done");
    assert.equal(status.job?.code, null);
    assert.equal(status.job?.error, null);
    assert.equal(status.job?.finishedAt, "2026-12-25T04:00:10.000Z");
    assert.equal(existsSync(lockPath), false, "reader must not create a lock");
  } finally {
    await mgrB.closeAll();
  }
});

test("idea-3708: getDeployById re-reads record when peer saves final result and releases lock between record read and second lock check", async () => {
  const repo = makeGitRepo("repo-3708-byid-race");
  const { home, scratchRoot } = makeSandbox("sb-3708-byid-race");
  const ID_B = "dev_race3708b";
  const hostB = createFakeDeviceHost({
    home,
    devices: [{ id: ID_B, serial: "SER-3708-BYID", state: "device", kind: "emulator" }],
  });
  const devKey = hostB.deviceKey(ID_B);
  const stateDir = deployStateDir("repo-3708-byid-race", home);
  mkdirSync(stateDir, { recursive: true });
  const jobId = "dep_race3708b";
  const jobFile = join(stateDir, `${jobId}.json`);
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const baseRec = {
    jobId,
    deviceId: "dev_foreign3708b",
    deviceKey: devKey,
    project: "repo-3708-byid-race",
    ref: "main",
    slug: "main",
    sha: repo.sha,
    target: "x86_64",
    phase: "launching",
    reusedApk: false,
    startedAt: "2026-12-25T04:00:00.000Z",
    updatedAt: "2026-12-25T04:00:05.000Z",
    finishedAt: null,
    code: null,
    error: null,
    serverPid: process.ppid,
    serverProcessStart: processStart(process.ppid),
    buildPid: null,
    buildProcessStart: null,
    scratch: null,
  };
  writeFileSync(jobFile, JSON.stringify(baseRec, null, 2) + "\n");

  let hookCalls = 0;
  const mgrB = createDeviceDeployManager({
    repoRoot: repo.dir,
    home,
    scratchRoot,
    onBeforePeerLockRecheck: ({ method, stage }) => {
      if (method === "getDeployById" && stage === "lock") {
        hookCalls++;
        const tmp = `${jobFile}.peer.tmp`;
        writeFileSync(tmp, JSON.stringify({
          ...baseRec,
          phase: "done",
          updatedAt: "2026-12-25T04:00:10.000Z",
          finishedAt: "2026-12-25T04:00:10.000Z",
        }, null, 2) + "\n");
        renameSync(tmp, jobFile);
        rmSync(lockPath, { force: true });
      }
    },
  });
  try {
    mgrB.rememberDeviceKey(ID_B, hostB);
    const job = mgrB.getDeployById(ID_B, jobId, { host: hostB });
    assert.equal(hookCalls, 1, "race hook must fire between record read and second lock check");
    assert.equal(job?.jobId, jobId);
    assert.equal(job?.deviceId, ID_B);
    assert.equal(job?.phase, "done");
    assert.equal(job?.code, null);
    assert.equal(job?.error, null);
    assert.equal(job?.finishedAt, "2026-12-25T04:00:10.000Z");
    assert.equal(existsSync(lockPath), false, "reader must not create a lock");
  } finally {
    await mgrB.closeAll();
  }
});

test("idea-3708: getDeployStatus handles record removal, replacement by a terminal job, and a new held lock appearing before re-read", async () => {
  const repo = makeGitRepo("repo-3708-status-edge");
  const { home, scratchRoot } = makeSandbox("sb-3708-status-edge");
  const ID_B = "dev_edge3708";
  const hostB = createFakeDeviceHost({
    home,
    devices: [{ id: ID_B, serial: "SER-3708-EDGE", state: "device", kind: "emulator" }],
  });
  const devKey = hostB.deviceKey(ID_B);
  const stateDir = deployStateDir("repo-3708-status-edge", home);
  mkdirSync(stateDir, { recursive: true });
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const makeRec = (jobId, phase, ts, extra = {}) => ({
    jobId,
    deviceId: "dev_foreign3708e",
    deviceKey: devKey,
    project: "repo-3708-status-edge",
    ref: "main",
    slug: "main",
    sha: repo.sha,
    target: "x86_64",
    phase,
    reusedApk: false,
    startedAt: "2026-12-25T04:00:00.000Z",
    updatedAt: ts,
    finishedAt: phase === "done" ? ts : null,
    code: null,
    error: null,
    serverPid: process.ppid,
    serverProcessStart: processStart(process.ppid),
    buildPid: null,
    buildProcessStart: null,
    scratch: null,
    ...extra,
  });

  // 1. Latest record removed between record read and re-read -> job: null, not RESULT_UNKNOWN.
  {
    const job1File = join(stateDir, "dep_edge_del.json");
    writeFileSync(job1File, JSON.stringify(makeRec("dep_edge_del", "launching", "2026-12-25T04:00:05.000Z"), null, 2) + "\n");
    const mgr = createDeviceDeployManager({
      repoRoot: repo.dir,
      home,
      scratchRoot,
      onBeforePeerLockRecheck: ({ stage }) => {
        if (stage === "lock") rmSync(job1File, { force: true });
      },
    });
    try {
      mgr.rememberDeviceKey(ID_B, hostB);
      const status = mgr.getDeployStatus(ID_B, { host: hostB });
      assert.equal(status.busy, false);
      assert.equal(status.otherServer, false);
      assert.equal(status.job, null);
    } finally {
      await mgr.closeAll();
    }
  }

  // 2. Latest record replaced by a newer terminal job -> returns the newer terminal job.
  {
    const job1File = join(stateDir, "dep_edge_old.json");
    const job2File = join(stateDir, "dep_edge_new.json");
    writeFileSync(job1File, JSON.stringify(makeRec("dep_edge_old", "launching", "2026-12-25T04:00:05.000Z"), null, 2) + "\n");
    const mgr = createDeviceDeployManager({
      repoRoot: repo.dir,
      home,
      scratchRoot,
      onBeforePeerLockRecheck: ({ stage }) => {
        if (stage === "lock") {
          rmSync(job1File, { force: true });
          writeFileSync(job2File, JSON.stringify(makeRec("dep_edge_new", "done", "2026-12-25T04:00:12.000Z"), null, 2) + "\n");
        }
      },
    });
    try {
      mgr.rememberDeviceKey(ID_B, hostB);
      const status = mgr.getDeployStatus(ID_B, { host: hostB });
      assert.equal(status.busy, false);
      assert.equal(status.otherServer, false);
      assert.equal(status.job?.jobId, "dep_edge_new");
      assert.equal(status.job?.phase, "done");
    } finally {
      rmSync(job2File, { force: true });
      await mgr.closeAll();
    }
  }

  // 3. New active job AND its lock appear between peerAfter and fresh re-read -> reports busy/otherServer, not RESULT_UNKNOWN.
  {
    const job1File = join(stateDir, "dep_edge_prev.json");
    const job2File = join(stateDir, "dep_edge_live.json");
    writeFileSync(job1File, JSON.stringify(makeRec("dep_edge_prev", "launching", "2026-12-25T04:00:05.000Z"), null, 2) + "\n");
    let fired = 0;
    const mgr = createDeviceDeployManager({
      repoRoot: repo.dir,
      home,
      scratchRoot,
      onBeforePeerLockRecheck: ({ stage }) => {
        if (stage === "reread" && fired === 0) {
          fired++;
          writeFileSync(job2File, JSON.stringify(makeRec("dep_edge_live", "building", "2026-12-25T04:00:20.000Z"), null, 2) + "\n");
          writeFileSync(lockPath, JSON.stringify({
            pid: process.ppid,
            startedAt: Date.now(),
            token: "tok-3708-edge",
            processStart: processStart(process.ppid),
            jobId: "dep_edge_live",
            deviceKey: devKey,
          }));
        }
      },
    });
    try {
      mgr.rememberDeviceKey(ID_B, hostB);
      const status = mgr.getDeployStatus(ID_B, { host: hostB });
      assert.equal(fired, 1);
      assert.equal(status.busy, true);
      assert.equal(status.otherServer, true);
      assert.equal(status.job?.jobId, "dep_edge_live");
      assert.equal(status.job?.phase, "building");
    } finally {
      rmSync(lockPath, { force: true });
      rmSync(job1File, { force: true });
      rmSync(job2File, { force: true });
      await mgr.closeAll();
    }
  }
});

test("idea-3708: getDeployById handles record removal and a new lock appearing before re-read", async () => {
  const repo = makeGitRepo("repo-3708-byid-edge");
  const { home, scratchRoot } = makeSandbox("sb-3708-byid-edge");
  const ID_B = "dev_byidedge3708";
  const hostB = createFakeDeviceHost({
    home,
    devices: [{ id: ID_B, serial: "SER-3708-BYIDEDGE", state: "device", kind: "emulator" }],
  });
  const devKey = hostB.deviceKey(ID_B);
  const stateDir = deployStateDir("repo-3708-byid-edge", home);
  mkdirSync(stateDir, { recursive: true });
  const lockPath = join(stateDir, `device-${devKey}.lock`);

  const baseRec = {
    jobId: "dep_byidedge3708",
    deviceId: "dev_foreign3708be",
    deviceKey: devKey,
    project: "repo-3708-byid-edge",
    ref: "main",
    slug: "main",
    sha: repo.sha,
    target: "x86_64",
    phase: "launching",
    reusedApk: false,
    startedAt: "2026-12-25T04:00:00.000Z",
    updatedAt: "2026-12-25T04:00:05.000Z",
    finishedAt: null,
    code: null,
    error: null,
    serverPid: process.ppid,
    serverProcessStart: processStart(process.ppid),
    buildPid: null,
    buildProcessStart: null,
    scratch: null,
  };
  const jobFile = join(stateDir, `${baseRec.jobId}.json`);

  // 1. Record deleted between read and re-read -> null.
  {
    writeFileSync(jobFile, JSON.stringify(baseRec, null, 2) + "\n");
    const mgr = createDeviceDeployManager({
      repoRoot: repo.dir,
      home,
      scratchRoot,
      onBeforePeerLockRecheck: ({ stage }) => {
        if (stage === "lock") rmSync(jobFile, { force: true });
      },
    });
    try {
      mgr.rememberDeviceKey(ID_B, hostB);
      assert.equal(mgr.getDeployById(ID_B, baseRec.jobId, { host: hostB }), null);
    } finally {
      await mgr.closeAll();
    }
  }

  // 2. Lock for this job appears between peerAfter and fresh re-read -> busy/otherServer.
  {
    writeFileSync(jobFile, JSON.stringify(baseRec, null, 2) + "\n");
    let fired = 0;
    const mgr = createDeviceDeployManager({
      repoRoot: repo.dir,
      home,
      scratchRoot,
      onBeforePeerLockRecheck: ({ stage }) => {
        if (stage === "reread" && fired === 0) {
          fired++;
          writeFileSync(lockPath, JSON.stringify({
            pid: process.ppid,
            startedAt: Date.now(),
            token: "tok-3708-byid-edge", // gitleaks:allow
            processStart: processStart(process.ppid),
            jobId: baseRec.jobId,
            deviceKey: devKey,
          }));
        }
      },
    });
    try {
      mgr.rememberDeviceKey(ID_B, hostB);
      const job = mgr.getDeployById(ID_B, baseRec.jobId, { host: hostB });
      assert.equal(fired, 1);
      assert.equal(job?.jobId, baseRec.jobId);
      assert.equal(job?.otherServer, true);
      assert.equal(job?.busy, true);
      assert.equal(job?.phase, "launching");
    } finally {
      rmSync(lockPath, { force: true });
      rmSync(jobFile, { force: true });
      await mgr.closeAll();
    }
  }
});

test("review L2/L3: lock write failure throws LOCK_FAILED (not peer busy), and practice-stop lock reports stopping", async (t) => {
  const repo = makeGitRepo("repo-l2l3-lock");
  const { home, scratchRoot } = makeSandbox("sb-l2l3-lock");
  const devId = "dev_l2l3emu01";
  const devKey = `dk_${"a".repeat(64)}`;
  const host = { deviceKey: () => devKey, listDevices: async () => [{ id: devId, kind: "emulator", state: "device" }] };
  const realStateDir = deployStateDir(repo.dir.split(/[\\/]/).pop(), home);
  mkdirSync(realStateDir, { recursive: true });
  const lockPath = join(realStateDir, `device-${devKey}.lock`);

  // L3: live peer holds a practice-stop-* lock -> message says "stopping this device", not "deploying to this device".
  const peer = spawnSleeper();
  t.after(async () => {
    try { peer.kill("SIGKILL"); } catch {}
    await new Promise((r) => {
      if (peer.exitCode !== null || peer.signalCode !== null) r();
      else peer.once("exit", r);
    });
  });
  writeFileSync(lockPath, JSON.stringify({
    pid: peer.pid,
    startedAt: Date.now(),
    token: "tok-l3-stop", // gitleaks:allow
    processStart: processStart(peer.pid),
    jobId: "practice-stop-abcdef123456",
    deviceKey: devKey,
  }));
  const mgr = createDeviceDeployManager({ repoRoot: repo.dir, home, scratchRoot });
  try {
    assert.throws(
      () => mgr.acquireDeviceStopLock(devId, host),
      (err) => err?.code === "DEPLOY_BUSY" && err?.otherServer === true && /stopping this device/i.test(err.message) && !/deploying/i.test(err.message),
      "peer meeting a practice-stop-* lock must be told the device is being stopped",
    );
  } finally {
    rmSync(lockPath, { force: true });
    await mgr.closeAll();
  }

  // L2: unwritable lock folder so tryCreateLock fails with no real lock owner -> must throw LOCK_FAILED, not DEPLOY_BUSY/otherServer.
  const roHome = makeSandbox("sb-l2-ro").home;
  const roStateDir = deployStateDir(repo.dir.split(/[\\/]/).pop(), roHome);
  mkdirSync(roStateDir, { recursive: true });
  const mgr2 = createDeviceDeployManager({ repoRoot: repo.dir, home: roHome, scratchRoot });
  try {
    if (process.getuid?.() !== 0) {
      chmodSync(roStateDir, 0o555);
      assert.throws(
        () => mgr2.acquireDeviceStopLock(devId, host),
        (err) => err?.code === "LOCK_FAILED" && !err?.otherServer && !/another VibeSquad server/i.test(err.message),
        "unwritable lock folder must throw LOCK_FAILED, not report another VibeSquad server",
      );
    }
  } finally {
    try { chmodSync(roStateDir, 0o755); } catch {}
    await mgr2.closeAll();
  }
});

test("Solid411 L2/L3: device-deploy passes home to guardScratchWorktreeRemoval and re-queues skipped busy scratch cleanup", async (t) => {
  const repo = makeGitRepo("repo-l2-l3");
  const { home, scratchRoot } = makeSandbox("sb-l2-l3");
  const agentsDir = join(home, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  const agentFile = join(agentsDir, "rn-devdeploy001.jsonl");
  const writeAgent = (cwd, status) => {
    const ts = Date.now();
    const lines = [
      { seq: 0, ts, type: "created", provider: "claude", model: null, cwd, meta: { labels: { role: "lead", team: "vibesquad", lane: "solid" } } },
      { seq: 1, ts, type: "status", status },
      ...(status === "exited" ? [{ seq: 2, ts, type: "exit", code: 0 }] : []),
    ];
    writeFileSync(agentFile, lines.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };

  let scratchUsed = null;
  const { routes, port } = await startServer({
    deployOpts: {
      repoRoot: repo.dir,
      home,
      scratchRoot,
      builder: async ({ cwd, outDir, target, sha }) => {
        scratchUsed = cwd;
        // A live agent registered under this manager's `home` holds the scratch dir.
        writeAgent(cwd, "running");
        const p = join(outDir, `VibeSquad-preview-${target}.apk`);
        writeFileSync(p, `APK:${sha}:${target}`);
        return p;
      },
    },
  });
  t.after(() => { if (scratchUsed) cancelDeferredScratchCleanup(scratchUsed); });

  const r = await api(port, "POST", `/__vibesquad/device/${ID}/deploy`, { headers: LOCAL, body: { ref: "main" } });
  assert.equal(r.status, 202);
  const done = await routes.deploy.waitForDeploy(ID);
  assert.equal(done.phase, "done");
  assert.ok(scratchUsed && existsSync(scratchUsed), "scratch kept while live agent in manager home holds it (L2)");
  assert.ok(pendingDeferredScratchCleanups().includes(scratchUsed), "skipped scratch cleanup must be re-queued (L3)");

  // Persisted job record retains `scratch` path while cleanup was skipped.
  const recOnDisk = JSON.parse(readFileSync(deployStateFile("repo-l2-l3", done.jobId, home), "utf8"));
  assert.equal(recOnDisk.scratch, scratchUsed);

  // Agent exits: flushing deferred cleanups removes the scratch worktree cleanly.
  writeAgent(scratchUsed, "exited");
  const flushed = flushDeferredScratchCleanups();
  assert.ok(flushed.removed >= 1);
  assert.equal(existsSync(scratchUsed), false, "re-queued scratch cleanup removes worktree once agent exits");
});
