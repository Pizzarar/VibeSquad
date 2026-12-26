import "./setup/hermetic.mjs";
// Regression tests for idea-1380: tests that set nothing cannot inherit live VIBESQUAD_*/VS_* env
// or connect to the live VibeSquad server on :4180, while ephemeral localhost servers (port 0) work normally.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fetchWithLocalToken } from "../server/local-token.mjs";
import {
  extractConnectTarget,
  installLiveServerGuard,
  isLoopbackHost,
  LIVE_SERVER_BLOCKED_CODE,
  LIVE_SERVER_DEFAULT_PORT,
} from "./helpers/default-test-isolation.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

test("idea-1380: isLoopbackHost and extractConnectTarget classify loopback targets and ignore IPC paths", () => {
  for (const h of [undefined, "", "localhost", "LOCALHOST", "localhost.", "127.0.0.1", "127.0.1.1", "::1", "[::1]", "::ffff:127.0.0.1", "0.0.0.0", "::"]) {
    assert.equal(isLoopbackHost(h), true, `expected loopback for ${JSON.stringify(h)}`);
  }
  for (const h of ["100.64.0.7", "192.168.1.20", "example.com", "127.example.com"]) {
    assert.equal(isLoopbackHost(h), false, `expected non-loopback for ${JSON.stringify(h)}`);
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
