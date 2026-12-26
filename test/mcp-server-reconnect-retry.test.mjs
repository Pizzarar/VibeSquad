// U2 (PLAN_CALM_RESTARTS.md): bounded retry on pre-connect ECONNREFUSED only (250, 500, 1000 ms)
// in server/local-token.mjs, server/mcp/tools.mjs requestAsCaller, and cli/vs.mjs local server fetches.
// Also covers review rn-02e8a18ba5fe L2 (reply-lost copy) and L3 (readServerPort dead-pid check).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { localProof } from "../server/auth.mjs";
import {
  SERVER_DISCOVERY_FILE,
  SERVER_RECONNECT_DELAYS_MS,
  ensureLocalToken,
  fetchWithLocalToken,
  isConnRefusedError,
  localTokenPath,
  makeServerPortResolver,
  readServerPort,
  requestLocalLoginUrl,
  retryOnConnRefused,
} from "../server/local-token.mjs";
import { createContext, postToVsServer } from "../server/mcp/tools.mjs";
import { requestPairStart, requestWorkerSweep } from "../cli/vs.mjs";

const baseHome = process.env.VIBESQUAD_HOME;
assert.ok(baseHome, "import ./setup/hermetic.mjs");
const scratch = mkdtempSync(join(baseHome, "u2-retry-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (server, port = 0) => new Promise((ok, fail) => {
  server.once("error", fail);
  server.listen(port, "127.0.0.1", () => ok(server.address().port));
});
const close = (server) => new Promise((ok) => {
  server.closeAllConnections?.();
  server.close(() => ok());
});

async function reserveDeadPort() {
  const s = createServer(() => {});
  const port = await listen(s, 0);
  await close(s);
  return port;
}

function makeTempHome(name) {
  const dir = mkdtempSync(join(scratch, name));
  const token = ensureLocalToken(localTokenPath(dir));
  return { dir, token, tokenFile: localTokenPath(dir) };
}

function makeHonestServer(token, seen, onAction) {
  return createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    seen.push({
      method: req.method,
      path: u.pathname,
      token: req.headers["x-vibesquad-token"] ?? null,
      agentId: req.headers["x-vs-agent-id"] ?? null,
      port: req.socket.localPort,
    });
    if (u.pathname === "/__vibesquad/local-proof") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({
        proof: localProof(token, u.searchParams.get("c"), req.socket.localPort),
        port: req.socket.localPort,
      }));
    }
    if (onAction) {
      const handled = onAction(req, res, u);
      if (handled !== false) return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, port: req.socket.localPort, dryRun: true, count: 0, code: "123456", pairUrl: "https://127.0.0.1/pair?code=123456" }));
  });
}

describe("retryOnConnRefused and isConnRefusedError", () => {
  test("uses exact 250 / 500 / 1000 ms backoff and rethrows original error after 4 tries", async () => {
    assert.deepEqual([...SERVER_RECONNECT_DELAYS_MS], [250, 500, 1000]);
    const waits = [];
    let calls = 0;
    const err = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    await assert.rejects(
      retryOnConnRefused(
        async () => {
          calls++;
          throw err;
        },
        { sleep: async (ms) => { waits.push(ms); } },
      ),
      (e) => e === err,
    );
    assert.equal(calls, 4);
    assert.deepEqual(waits, [250, 500, 1000]);
  });

  test("classifies only pre-connect ECONNREFUSED as retryable", () => {
    assert.equal(isConnRefusedError({ code: "ECONNREFUSED" }), true);
    assert.equal(isConnRefusedError({ cause: { code: "ECONNREFUSED" } }), true);
    assert.equal(isConnRefusedError({ cause: { errors: [{ code: "ECONNREFUSED" }, { code: "ECONNREFUSED" }] } }), true);
    assert.equal(isConnRefusedError({ cause: { errors: [{ code: "ECONNREFUSED" }, { code: "ECONNRESET" }] } }), false);
    assert.equal(isConnRefusedError({ code: "ECONNRESET" }), false);
    assert.equal(isConnRefusedError({ cause: { code: "ECONNRESET" } }), false);
    assert.equal(isConnRefusedError({ code: "ECONNREFUSED", proofFailed: true }), false);
    assert.equal(isConnRefusedError({ code: "ECONNREFUSED", timedOut: true }), false);
    assert.equal(isConnRefusedError({ code: "ECONNREFUSED", mayHaveBeenSent: true }), false);
    assert.equal(isConnRefusedError({ code: "ECONNREFUSED", status: 503 }), false);
    assert.equal(isConnRefusedError({ name: "TimeoutError", code: "ECONNREFUSED" }), false);
    assert.equal(isConnRefusedError({ name: "AbortError", code: "ECONNREFUSED" }), false);
    assert.equal(isConnRefusedError({ status: 500 }), false);
  });

  test("makeServerPortResolver keeps last discovered port when server.json disappears mid-restart", () => {
    const { dir } = makeTempHome("resolver-");
    const discFile = join(dir, SERVER_DISCOVERY_FILE);
    writeFileSync(discFile, JSON.stringify({ port: 54321, pid: process.pid }));
    const resolvePort = makeServerPortResolver({ home: dir, allowEnvPort: false });
    assert.equal(resolvePort(), 54321);
    // Simulate serve.mjs removing server.json on shutdown.
    rmSync(discFile);
    assert.equal(resolvePort(), 54321, "must not fall back to :4180 after seeing a live server.json");
    // Simulate new server binding a different port.
    writeFileSync(discFile, JSON.stringify({ port: 54322, pid: process.pid }));
    assert.equal(resolvePort(), 54322);
  });
});

describe("readServerPort dead-pid check (review rn-02e8a18ba5fe L3)", () => {
  test("returns port for live pid and null for dead pid", () => {
    const { dir } = makeTempHome("dead-pid-");
    const discFile = join(dir, SERVER_DISCOVERY_FILE);
    writeFileSync(discFile, JSON.stringify({ port: 55111, pid: process.pid }));
    assert.equal(readServerPort(dir), 55111);

    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    assert.ok(Number.isSafeInteger(exited.pid) && exited.pid > 0);
    writeFileSync(discFile, JSON.stringify({ port: 55111, pid: exited.pid }));
    assert.equal(readServerPort(dir), null, "dead pid in server.json must be rejected");
  });
});

describe("MCP requestAsCaller reconnect retry", () => {
  test("owner call: server down 600 ms then up succeeds with exactly one request received", async () => {
    const { dir, token } = makeTempHome("mcp-owner-up-");
    const port = await reserveDeadPort();
    const seen = [];
    const server = makeHonestServer(token, seen);
    const timer = setTimeout(() => {
      server.listen(port, "127.0.0.1");
    }, 600);
    try {
      const ctx = createContext({
        env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
        identity: { team: "t", lane: "l", role: "owner" },
      });
      const res = await postToVsServer(ctx, "/__vibesquad/test-action", { hello: "world" });
      assert.equal(res.ok, true);
      assert.equal(res.port, port);
      const actions = seen.filter((s) => s.path === "/__vibesquad/test-action");
      const proofs = seen.filter((s) => s.path === "/__vibesquad/local-proof");
      assert.equal(actions.length, 1, "business request must be delivered exactly once");
      assert.equal(proofs.length, 1, "proof ran before sending token");
      assert.equal(proofs[0].token, null);
      assert.equal(actions[0].token, token);
    } finally {
      clearTimeout(timer);
      await close(server);
    }
  });

  test("agent call: server down 600 ms then up succeeds with exactly one request received", async () => {
    const { dir, token } = makeTempHome("mcp-agent-up-");
    const port = await reserveDeadPort();
    const seen = [];
    const server = makeHonestServer(token, seen);
    const timer = setTimeout(() => {
      server.listen(port, "127.0.0.1");
    }, 600);
    try {
      const ctx = createContext({
        env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
        identity: { agentId: "rn-test-agent", token: "tok-agent-1", team: "t", lane: "l", role: "worker" },
      });
      const res = await postToVsServer(ctx, "/__vibesquad/test-agent", { n: 1 });
      assert.equal(res.ok, true);
      assert.equal(seen.length, 1, "agent request must arrive exactly once");
      assert.equal(seen[0].agentId, "rn-test-agent");
      assert.equal(seen[0].token, null);
    } finally {
      clearTimeout(timer);
      await close(server);
    }
  });

  test("re-reads server.json port and re-proves the new server on retry", async () => {
    const { dir, token } = makeTempHome("mcp-port-switch-");
    const oldPort = await reserveDeadPort();
    const seen = [];
    const newServer = makeHonestServer(token, seen);
    const newPort = await listen(newServer);
    writeFileSync(join(dir, SERVER_DISCOVERY_FILE), JSON.stringify({ port: oldPort, pid: process.pid }));
    const timer = setTimeout(() => {
      writeFileSync(join(dir, SERVER_DISCOVERY_FILE), JSON.stringify({ port: newPort, pid: process.pid }));
    }, 150);
    const prevPortEnv = process.env.VIBESQUAD_PORT;
    delete process.env.VIBESQUAD_PORT;
    try {
      const ctx = createContext({
        env: { VIBESQUAD_HOME: dir },
        identity: { team: "t", lane: "l", role: "owner" },
      });
      const res = await postToVsServer(ctx, "/__vibesquad/test-switch", { switched: true });
      assert.equal(res.ok, true);
      assert.equal(res.port, newPort);
      assert.deepEqual(seen.map((s) => [s.path, s.port]), [
        ["/__vibesquad/local-proof", newPort],
        ["/__vibesquad/test-switch", newPort],
      ]);
    } finally {
      clearTimeout(timer);
      if (prevPortEnv === undefined) delete process.env.VIBESQUAD_PORT;
      else process.env.VIBESQUAD_PORT = prevPortEnv;
      await close(newServer);
    }
  });

  test("rogue listener appearing on retry fails proof immediately and never receives token", async () => {
    const { dir } = makeTempHome("mcp-rogue-retry-");
    const port = await reserveDeadPort();
    const seen = [];
    const rogue = createServer((req, res) => {
      seen.push({ url: req.url, token: req.headers["x-vibesquad-token"] ?? null });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ proof: "f".repeat(64) }));
    });
    const timer = setTimeout(() => {
      rogue.listen(port, "127.0.0.1");
    }, 150);
    try {
      const ctx = createContext({
        env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
        identity: { team: "t", lane: "l", role: "owner" },
      });
      await assert.rejects(
        postToVsServer(ctx, "/__vibesquad/test-rogue", {}),
        (e) => e.proofFailed === true && /failed the local-token proof/.test(e.message),
      );
      assert.equal(seen.length, 1);
      assert.equal(seen[0].token, null);
    } finally {
      clearTimeout(timer);
      await close(rogue);
    }
  });

  test("HTTP 500 is NOT retried", async () => {
    const { dir, token } = makeTempHome("mcp-500-");
    const seen = [];
    const server = makeHonestServer(token, seen, (_req, res) => {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "boom" }));
    });
    const port = await listen(server);
    try {
      const ctx = createContext({
        env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
        identity: { team: "t", lane: "l", role: "owner" },
      });
      await assert.rejects(postToVsServer(ctx, "/__vibesquad/test-500", {}), (e) => e.status === 500);
      assert.equal(seen.filter((s) => s.path === "/__vibesquad/test-500").length, 1);
    } finally {
      await close(server);
    }
  });

  test("timeout after connecting is NOT retried", async () => {
    const { dir, token } = makeTempHome("mcp-timeout-");
    const seen = [];
    const server = makeHonestServer(token, seen, () => true); // accept request and never reply
    const port = await listen(server);
    try {
      const ctx = createContext({
        env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
        identity: { team: "t", lane: "l", role: "owner" },
      });
      await assert.rejects(
        postToVsServer(ctx, "/__vibesquad/test-timeout", {}, { timeoutMs: 120 }),
        (e) => e.unreachable === true && e.timedOut === true && e.mayHaveBeenSent === true,
      );
      assert.equal(seen.filter((s) => s.path === "/__vibesquad/test-timeout").length, 1);
    } finally {
      await close(server);
    }
  });

  test("socket reset after sending is NOT retried", async () => {
    const { dir, token } = makeTempHome("mcp-reset-");
    const seen = [];
    const server = makeHonestServer(token, seen, (req) => {
      req.socket.destroy();
    });
    const port = await listen(server);
    try {
      const ctx = createContext({
        env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
        identity: { team: "t", lane: "l", role: "owner" },
      });
      await assert.rejects(
        postToVsServer(ctx, "/__vibesquad/test-reset", {}),
        (e) => e.unreachable === true && e.mayHaveBeenSent === true,
      );
      assert.equal(seen.filter((s) => s.path === "/__vibesquad/test-reset").length, 1);
    } finally {
      await close(server);
    }
  });

  test("always down gives today's error after ~1.75 s", async () => {
    const { dir } = makeTempHome("mcp-down-");
    const port = await reserveDeadPort();
    const ctx = createContext({
      env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
      identity: { team: "t", lane: "l", role: "owner" },
    });
    const started = Date.now();
    await assert.rejects(
      postToVsServer(ctx, "/__vibesquad/test-down", {}),
      (e) => e.unreachable === true
        && new RegExp(`^VS server unreachable: no VibeSquad server on 127\\.0\\.0\\.1:${port} \\(Error\\); start it first \\(or set VIBESQUAD_PORT\\)$`).test(e.message),
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1650, `expected ~1.75s backoff before failing, got ${elapsed}ms`);
  });

  test("spawnViaServer reply-lost message drops contradictory 'no VibeSquad server' text (L2)", async () => {
    const { dir, token } = makeTempHome("mcp-l2-");
    const port = 54999;
    const ctx = createContext({
      env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
      identity: { team: "t", lane: "l", role: "owner" },
      fetch: async (url) => {
        const u = new URL(url);
        if (u.pathname === "/__vibesquad/local-proof") {
          return { ok: true, status: 200, json: async () => ({ proof: localProof(token, u.searchParams.get("c"), port), port }) };
        }
        throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } });
      },
    });
    await assert.rejects(
      () => ctx.spawnViaServer({ config: { provider: "claude", cwd: dir, title: "t" }, labels: {}, env: {} }),
      (e) => e.code === "VS_SERVER_REPLY_LOST"
        && e.status === 502
        && /may still land/.test(e.message)
        && !/no VibeSquad server/i.test(e.message)
        && !/start it first/i.test(e.message),
    );
  });
});

describe("CLI reconnect retry and default opt-out", () => {
  test("requestWorkerSweep: server down 600 ms then up succeeds with exactly one request received", async () => {
    const { token, tokenFile } = makeTempHome("cli-sweep-up-");
    const port = await reserveDeadPort();
    const seen = [];
    const server = makeHonestServer(token, seen);
    const timer = setTimeout(() => {
      server.listen(port, "127.0.0.1");
    }, 600);
    try {
      const report = await requestWorkerSweep({ apply: false, port, file: tokenFile });
      assert.equal(report.dryRun, true);
      assert.equal(seen.filter((s) => s.path === "/__vibesquad/runner/sweep").length, 1);
      assert.equal(seen.filter((s) => s.path === "/__vibesquad/local-proof").length, 1);
    } finally {
      clearTimeout(timer);
      await close(server);
    }
  });

  test("requestPairStart: 500 is NOT retried", async () => {
    const { token, tokenFile } = makeTempHome("cli-pair-500-");
    const seen = [];
    const server = makeHonestServer(token, seen, (_req, res) => {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "server exploded" }));
    });
    const port = await listen(server);
    try {
      await assert.rejects(requestPairStart({ port, file: tokenFile }), /pairing refused \(500\)/);
      assert.equal(seen.filter((s) => s.path === "/__vibesquad/pair/start").length, 1);
    } finally {
      await close(server);
    }
  });

  test("requestWorkerSweep: always down gives today's error after ~1.75 s", async () => {
    const { tokenFile } = makeTempHome("cli-sweep-down-");
    const port = await reserveDeadPort();
    const started = Date.now();
    await assert.rejects(
      requestWorkerSweep({ apply: false, port, file: tokenFile }),
      (e) => e.unreachable === true && e.code === "ECONNREFUSED" && new RegExp(`no VibeSquad server on 127\\.0\\.0\\.1:${port} \\(Error\\)`).test(e.message),
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1650, `expected ~1.75s backoff before failing, got ${elapsed}ms`);
  });

  test("default fetchWithLocalToken and requestLocalLoginUrl do NOT retry (probe callers fail fast)", async () => {
    const { tokenFile } = makeTempHome("probe-fast-");
    const port = await reserveDeadPort();
    let calls = 0;
    const refusedFetch = async () => {
      calls++;
      throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    };
    await assert.rejects(fetchWithLocalToken("/__vibesquad/x", { port, file: tokenFile, fetchImpl: refusedFetch }), (e) => e.unreachable === true);
    assert.equal(calls, 1, "fetchWithLocalToken defaults to retry: false");
    await assert.rejects(requestLocalLoginUrl({ port, file: tokenFile, fetchImpl: refusedFetch }), (e) => e.unreachable === true);
    assert.equal(calls, 2, "requestLocalLoginUrl defaults to retry: false");
  });
});
