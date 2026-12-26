import "./setup/hermetic.mjs";
// Regression tests for idea-1380: tests that set nothing cannot inherit live VIBESQUAD_*/VS_* env
// or connect to the live VibeSquad server on :4180, while ephemeral localhost servers (port 0) work normally.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { childEnv, hermeticizeEnv } from "../scripts/test-child-env.mjs";
import { fetchWithLocalToken } from "../server/local-token.mjs";
import {
  ensureChildGuardNodeOptions,
  extractConnectTarget,
  installLiveServerGuard,
  isLocalHost,
  isLoopbackHost,
  LIVE_SERVER_BLOCKED_CODE,
  LIVE_SERVER_DEFAULT_PORT,
} from "./helpers/default-test-isolation.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

test("idea-1380: isLoopbackHost, isLocalHost, and extractConnectTarget classify loopback, hex IPv4-mapped, and local interface targets", () => {
  for (const h of [
    undefined,
    "",
    "localhost",
    "LOCALHOST",
    "localhost.",
    "127.0.0.1",
    "127.0.1.1",
    "::1",
    "[::1]",
    "[::1%lo]",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "[::ffff:7f00:1]",
    "::ffff:7f00:0",
    "::ffff:7fff:ffff",
    "0:0:0:0:0:ffff:7f00:1",
    "::ffff:0:0",
    "::ffff:0.0.0.0",
    "0.0.0.0",
    "::",
  ]) {
    assert.equal(isLoopbackHost(h), true, `expected loopback for ${JSON.stringify(h)}`);
  }
  for (const h of [
    "100.64.0.7",
    "192.168.1.20",
    "::ffff:c0a8:114",
    "::ffff:7e00:1",
    "::ffff:8000:1",
    "example.com",
    "127.example.com",
  ]) {
    assert.equal(isLoopbackHost(h), false, `expected non-loopback for ${JSON.stringify(h)}`);
  }

  // L2: local LAN/meshnet interface addresses (including IPv4-mapped hex/dotted and IPv6 with zone) are local.
  const fakeInterfaces = () => ({
    eth0: [
      { address: "192.168.1.20", family: "IPv4", internal: false },
      { address: "fe80::1a2b:3c4d%eth0", family: "IPv6", internal: false },
    ],
    tailscale0: [
      { address: "100.64.0.7", family: "IPv4", internal: false },
      { address: "fd7a:115c:a1e0::42", family: "IPv6", internal: false },
    ],
  });
  for (const h of [
    "192.168.1.20",
    "::ffff:192.168.1.20",
    "::ffff:c0a8:114",
    "[::ffff:c0a8:0114]",
    "100.64.0.7",
    "fe80::1a2b:3c4d",
    "fe80::1a2b:3c4d%eth0",
    "[FE80::1A2B:3C4D%eth0]",
    "fd7a:115c:a1e0:0:0:0:0:42",
  ]) {
    assert.equal(isLocalHost(h, { networkInterfaces: fakeInterfaces }), true, `expected local for ${JSON.stringify(h)}`);
  }
  for (const h of ["198.51.100.99", "::ffff:198.51.100.99", "2001:db8::1", "example.com"]) {
    assert.equal(isLocalHost(h, { networkInterfaces: fakeInterfaces }), false, `expected non-local for ${JSON.stringify(h)}`);
  }

  assert.deepEqual(extractConnectTarget([[{ port: "4180", host: "127.0.0.1" }, null]]), { port: 4180, host: "127.0.0.1" });
  assert.deepEqual(extractConnectTarget([{ port: 4180, host: "localhost" }]), { port: 4180, host: "localhost" });
  assert.deepEqual(extractConnectTarget([4180, "127.0.0.1"]), { port: 4180, host: "127.0.0.1" });
  assert.deepEqual(extractConnectTarget(["4180"]), { port: 4180, host: "" });
  assert.equal(extractConnectTarget([{ path: "/tmp/vs.sock" }]), null);
  assert.equal(extractConnectTarget(["/tmp/vs.sock"]), null);
});

test("idea-1380: a test setting nothing is blocked from connecting to :4180 via fetch, http.get, and net.connect", async () => {
  for (const url of [
    `http://127.0.0.1:${LIVE_SERVER_DEFAULT_PORT}/api/health`,
    `http://localhost:${LIVE_SERVER_DEFAULT_PORT}/api/health`,
    `http://[::1]:${LIVE_SERVER_DEFAULT_PORT}/api/health`,
    `http://[::ffff:7f00:1]:${LIVE_SERVER_DEFAULT_PORT}/api/health`,
  ]) {
    await assert.rejects(
      () => fetch(url),
      (err) => err?.cause?.code === LIVE_SERVER_BLOCKED_CODE && /live VibeSquad server/i.test(err.cause.message),
      `fetch(${url}) must be blocked`,
    );
  }

  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${LIVE_SERVER_DEFAULT_PORT}/api/health`, resolve);
        req.on("error", reject);
      }),
    (err) => err?.code === LIVE_SERVER_BLOCKED_CODE,
    "http.get(:4180) must be blocked",
  );

  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const sock = net.connect(LIVE_SERVER_DEFAULT_PORT, "127.0.0.1", resolve);
        sock.on("error", reject);
      }),
    (err) => err?.code === LIVE_SERVER_BLOCKED_CODE,
    "net.connect(4180) must be blocked",
  );

  // Real VibeSquad client helper that defaults to port 4180 when VIBESQUAD_PORT is unset: must fail closed.
  await assert.rejects(
    () => fetchWithLocalToken("/__vibesquad/health", { tokenOptional: true }),
    (err) => err?.unreachable === true && /127\.0\.0\.1:4180/.test(err.message),
    "fetchWithLocalToken() with default port must be blocked",
  );
});

test("idea-1380: ephemeral localhost servers (port 0) still work normally, and custom blocked ports block before hitting the listener", async () => {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  assert.notEqual(port, LIVE_SERVER_DEFAULT_PORT);

  try {
    const res = await fetch(`http://127.0.0.1:${port}/ping`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(hits, 1);

    // Proves the guard blocks BEFORE any TCP connection reaches the listener (hits stays 1).
    const guard = installLiveServerGuard({ blockedPorts: [LIVE_SERVER_DEFAULT_PORT, port] });
    try {
      await assert.rejects(
        () => fetch(`http://127.0.0.1:${port}/ping`),
        (err) => err?.cause?.code === LIVE_SERVER_BLOCKED_CODE,
      );
      assert.equal(hits, 1, "blocked request must never reach the server");
    } finally {
      guard.uninstall();
    }

    // After uninstalling the temporary override, the ephemeral server is reachable again and :4180 remains blocked.
    const res2 = await fetch(`http://127.0.0.1:${port}/ping`);
    assert.equal(res2.status, 200);
    assert.equal(hits, 2);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("idea-1380: preloaded child (hermetic, default-test-isolation, or clean-env) drops live VIBESQUAD_URL/VIBESQUAD_TOKEN/VS_AGENT_ID and blocks :4180", () => {
  const polluted = {
    ...process.env,
    VIBESQUAD_URL: "http://127.0.0.1:4180",
    VIBESQUAD_TOKEN: "secret-live-token",
    VIBESQUAD_PORT: "4180",
    VS_AGENT_ID: "rn-live-agent",
    VS_AGENT_TOKEN: "secret-agent-token",
  };
  const probe = `
    const env = {
      url: process.env.VIBESQUAD_URL ?? null,
      token: process.env.VIBESQUAD_TOKEN ?? null,
      port: process.env.VIBESQUAD_PORT ?? null,
      agentId: process.env.VS_AGENT_ID ?? null,
      agentToken: process.env.VS_AGENT_TOKEN ?? null,
      noDrift: process.env.VS_NO_MODEL_DRIFT ?? null,
    };
    let fetchCode = null;
    try { await fetch("http://127.0.0.1:4180/api/health"); } catch (e) { fetchCode = e?.cause?.code ?? e?.code ?? e?.message; }
    console.log(JSON.stringify({ env, fetchCode }));
  `;

  for (const preload of ["./test/setup/hermetic.mjs", "./test/helpers/default-test-isolation.mjs", "./test/helpers/clean-env.mjs"]) {
    const out = execFileSync(process.execPath, ["--import", preload, "--input-type=module", "-e", probe], {
      cwd: ROOT,
      env: polluted,
      encoding: "utf8",
    }).trim();
    const parsed = JSON.parse(out.split("\n").pop());
    assert.deepEqual(
      parsed.env,
      { url: null, token: null, port: null, agentId: null, agentToken: null, noDrift: "1" },
      `${preload} must strip live env vars and disable model drift`,
    );
    assert.equal(parsed.fetchCode, LIVE_SERVER_BLOCKED_CODE, `${preload} must block :4180`);
  }
});

test("idea-1380 (M1/L1/L2): NODE_OPTIONS guards child node processes, VS_ALLOW_LIVE_SERVER survives env scrubbing and opts out, and local NIC IPs on :4180 are blocked", async () => {
  // M1 helper: idempotent, preserves existing flags, and percent-encodes paths with spaces.
  const optsEnv = { NODE_OPTIONS: "--max-old-space-size=2048" };
  const first = ensureChildGuardNodeOptions(optsEnv, "/tmp/dir with spaces/preload.mjs");
  assert.match(first, /^--max-old-space-size=2048 --import=file:\/\/\/.*dir%20with%20spaces\/preload\.mjs$/);
  assert.equal(ensureChildGuardNodeOptions(optsEnv, "/tmp/dir with spaces/preload.mjs"), first, "must not duplicate");

  // L1: VS_ALLOW_LIVE_SERVER survives childEnv() and hermeticizeEnv(), and all 3 preloads preserve it.
  assert.equal(childEnv({ VS_ALLOW_LIVE_SERVER: "1", VIBESQUAD_TOKEN: "secret" }).VS_ALLOW_LIVE_SERVER, "1");
  const inPlace = { VS_ALLOW_LIVE_SERVER: "1", VS_AGENT_ID: "rn-x" };
  hermeticizeEnv(inPlace);
  assert.equal(inPlace.VS_ALLOW_LIVE_SERVER, "1");
  assert.equal(inPlace.VS_AGENT_ID, undefined);

  for (const preload of ["./test/setup/hermetic.mjs", "./test/helpers/default-test-isolation.mjs", "./test/helpers/clean-env.mjs"]) {
    const out = execFileSync(
      process.execPath,
      ["--import", preload, "-e", "console.log(JSON.stringify([process.env.VS_ALLOW_LIVE_SERVER ?? null, process.env.VS_AGENT_ID ?? null]))"],
      { cwd: ROOT, env: { ...process.env, VS_ALLOW_LIVE_SERVER: "1", VS_AGENT_ID: "rn-live" }, encoding: "utf8" },
    ).trim();
    assert.equal(out.split("\n").pop(), '["1",null]', `${preload} must preserve VS_ALLOW_LIVE_SERVER while scrubbing VS_AGENT_ID`);
  }

  // M1: a plain child `node -e` (no --import flag) inherits NODE_OPTIONS, blocks :4180, and keeps test-supplied VIBESQUAD_HOME.
  const childBlocked = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        let code = null;
        try { await fetch("http://127.0.0.1:4180/api/health"); } catch (e) { code = e?.cause?.code ?? e?.code ?? e?.message; }
        console.log(JSON.stringify({ code, home: process.env.VIBESQUAD_HOME ?? null }));
      `,
    ],
    { cwd: ROOT, env: { ...process.env, VIBESQUAD_HOME: "/tmp/test-child-home" }, encoding: "utf8" },
  ).trim();
  assert.deepEqual(JSON.parse(childBlocked.split("\n").pop()), {
    code: LIVE_SERVER_BLOCKED_CODE,
    home: "/tmp/test-child-home",
  });

  // M1 + L1: VS_ALLOW_LIVE_SERVER=1 opts out cleanly in a child process (verified against an ephemeral guarded port, never touching :4180).
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    const optOutScript = `
      import { installLiveServerGuard } from "./test/helpers/default-test-isolation.mjs";
      installLiveServerGuard({ blockedPorts: [4180, ${port}] });
      let status = null, code = null;
      try { const r = await fetch("http://127.0.0.1:${port}/ping"); status = r.status; }
      catch (e) { code = e?.cause?.code ?? e?.code ?? e?.message; }
      console.log(JSON.stringify({ allow: process.env.VS_ALLOW_LIVE_SERVER ?? null, status, code }));
    `;
    const { stdout: allowedOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", optOutScript], {
      cwd: ROOT,
      env: { ...process.env, VS_ALLOW_LIVE_SERVER: "1" },
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(allowedOut.trim().split("\n").pop()), { allow: "1", status: 200, code: null });

    const { stdout: deniedOut } = await execFileAsync(process.execPath, ["--input-type=module", "-e", optOutScript], {
      cwd: ROOT,
      env: { ...process.env, VS_ALLOW_LIVE_SERVER: "0" },
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(deniedOut.trim().split("\n").pop()), { allow: "0", status: null, code: LIVE_SERVER_BLOCKED_CODE });
  } finally {
    await new Promise((r) => server.close(r));
  }

  // L2: local non-loopback interface address on :4180 is blocked before TCP SYN (real NIC if present, plus injected NIC).
  const realLocalIps = Object.values(os.networkInterfaces())
    .flat()
    .filter((e) => e && !e.internal && e.family === "IPv4" && e.address)
    .map((e) => e.address);
  for (const ip of realLocalIps.slice(0, 1)) {
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const sock = net.connect(LIVE_SERVER_DEFAULT_PORT, ip, resolve);
          sock.on("error", reject);
        }),
      (err) => err?.code === LIVE_SERVER_BLOCKED_CODE,
      `net.connect(4180, ${ip}) on local interface must be blocked`,
    );
  }

  const injectedGuard = installLiveServerGuard({
    blockedPorts: [LIVE_SERVER_DEFAULT_PORT],
    networkInterfaces: () => ({ lan0: [{ address: "192.0.2.55", family: "IPv4", internal: false }] }),
  });
  try {
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const sock = net.connect(LIVE_SERVER_DEFAULT_PORT, "192.0.2.55", resolve);
          sock.on("error", reject);
        }),
      (err) => err?.code === LIVE_SERVER_BLOCKED_CODE,
      "injected local interface IP on :4180 must be blocked",
    );
  } finally {
    injectedGuard.uninstall();
  }
});
