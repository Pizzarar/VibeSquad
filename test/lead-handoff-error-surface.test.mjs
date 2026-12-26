// idea-2628: failed lead handoff surfaces the real reason (e.g. "No eligible pool for lead: ...")
// in HTTP, MCP, and CLI answers instead of "see the server log", with secrets redacted.
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { spillRefusal } from "../server/headroom-spill.mjs";
import { sendCaughtError } from "../server/vibesquad-api.mjs";
import { callTool } from "../server/mcp/tools.mjs";

function startFakeApiServer(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

test("idea-2628: /__vibesquad/lead-handoff surfaces NO_ELIGIBLE_POOL instead of 'see the server log' and redacts secrets", async (t) => {
  const srv = await startFakeApiServer((req, res) => {
    if (req.url === "/__vibesquad/lead-handoff" && req.method === "POST") {
      const mode = req.headers["x-test-mode"];
      if (mode === "pool") {
        const err = spillRefusal("lead", { claude: "over-quota", gemini: "region-blocked" }, "all-capped");
        return sendCaughtError(req, res, err, "lead-handoff", { fallback: 400 });
      }
      if (mode === "secret") {
        const err = spillRefusal("lead", {
          claude: "Bearer sk-ant-secret1234567890 api_key=AIzaSyTestKey1234567890 token=ghp_0123456789abcdef0123456789abcdef",
        });
        return sendCaughtError(req, res, err, "lead-handoff", { fallback: 400 });
      }
      if (mode === "fs") {
        const err = Object.assign(new Error("ENOENT: no such file /secret/host/path"), { code: "ENOENT" });
        return sendCaughtError(req, res, err, "lead-handoff", { fallback: 400 });
      }
    }
    res.statusCode = 404;
    res.end();
  });
  t.after(() => srv.close());

  // Pool refusal: 409 with real reason, NOT "see the server log"
  const rPool = await fetch(`${srv.url}/__vibesquad/lead-handoff`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-mode": "pool" },
    body: JSON.stringify({}),
  });
  const jPool = await rPool.json();
  assert.equal(rPool.status, 409, `expected 409, got ${rPool.status}: ${JSON.stringify(jPool)}`);
  assert.equal(jPool.code, "NO_ELIGIBLE_POOL");
  assert.match(jPool.error, /No eligible pool for lead:/);
  assert.match(jPool.error, /over-quota/);
  assert.doesNotMatch(jPool.error, /see the server log/i);

  // Secrets in refusal text must be redacted
  const rSec = await fetch(`${srv.url}/__vibesquad/lead-handoff`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-mode": "secret" },
    body: JSON.stringify({}),
  });
  const jSec = await rSec.json();
  assert.equal(rSec.status, 409);
  assert.match(jSec.error, /No eligible pool for lead:/);
  assert.doesNotMatch(jSec.error, /sk-ant-secret1234567890/);
  assert.doesNotMatch(jSec.error, /AIzaSyTestKey1234567890/);
  assert.doesNotMatch(jSec.error, /ghp_0123456789abcdef/);
  assert.match(jSec.error, /\[REDACTED\]/);

  // FS errors still return generic "see the server log" (never leak host paths)
  const rFs = await fetch(`${srv.url}/__vibesquad/lead-handoff`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-mode": "fs" },
    body: JSON.stringify({}),
  });
  const jFs = await rFs.json();
  assert.equal(rFs.status, 500);
  assert.match(jFs.error, /see the server log/i);
  assert.doesNotMatch(jFs.error, /\/secret\/host\/path/);
});

test("idea-2628: MCP handoff_lead surfaces redacted pool reason from server and in-process fallback", async () => {
  const mkCtx = (performHandoff) => ({
    identity: { role: "lead", team: "vibesquad", lane: "bug-chaser", agentId: "rn-lead-1", token: "tok-1" },
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "bug-chaser", name: "Bug Chaser" }] }],
    verifyAgent: async () => ({ id: "rn-lead-1", role: "lead", team: "vibesquad", lane: "bug-chaser", labels: { role: "lead", team: "vibesquad", lane: "bug-chaser" } }),
    withBackend: async (_o, fn) =>
      fn({
        fetchAgent: async () => ({
          agent: { id: "rn-lead-1", title: "★ Lead", status: "idle", labels: { role: "lead", team: "vibesquad", lane: "bug-chaser" } },
        }),
      }),
    performHandoff,
  });

  await assert.rejects(
    callTool(
      mkCtx(async () => ({
        ok: false,
        error: "No eligible pool for lead: {\"claude\":\"over-quota\"} Bearer sk-live-999999999999999999 -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
      })),
      "handoff_lead",
      { reason: "wedged" },
    ),
    (err) => {
      assert.match(err.message, /No eligible pool for lead:/);
      assert.doesNotMatch(err.message, /sk-live-999999999999999999/);
      assert.doesNotMatch(err.message, /BEGIN PRIVATE KEY/);
      assert.doesNotMatch(err.message, /see the server log/i);
      return true;
    },
  );

  // L2: in-process fallback when VS server is unreachable must redact host paths as well as secrets.
  const hostPath = `${process.cwd()}/secret-dispatch-ledger.json`;
  const inProcCtx = {
    identity: { role: "lead", team: "vibesquad", lane: "bug-chaser", agentId: "rn-lead-1", token: "tok-1" },
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "bug-chaser", name: "Bug Chaser" }] }],
    verifyAgent: async () => ({ id: "rn-lead-1", role: "lead", team: "vibesquad", lane: "bug-chaser", labels: { role: "lead", team: "vibesquad", lane: "bug-chaser" } }),
    withBackend: async (_o, fn) =>
      fn({
        fetchAgent: async () => ({
          agent: { id: "rn-lead-1", title: "★ Lead", status: "idle", labels: { role: "lead", team: "vibesquad", lane: "bug-chaser" } },
        }),
      }),
    fetch: async () => {
      throw new Error("ECONNREFUSED");
    },
    inProcessDeps: {
      oldLead: { id: "rn-lead-1", title: "★ Lead", status: "idle", cwd: process.cwd(), labels: { role: "lead", team: "vibesquad", lane: "bug-chaser" } },
      agents: [{ id: "rn-lead-1", title: "★ Lead", status: "idle", cwd: process.cwd(), labels: { role: "lead", team: "vibesquad", lane: "bug-chaser" } }],
      agentClient: {
        fetchAgents: async () => [{ agent: { id: "rn-lead-1", title: "★ Lead", status: "idle", cwd: process.cwd(), labels: { role: "lead", team: "vibesquad", lane: "bug-chaser" } } }],
        fetchAgent: async () => ({ agent: { id: "rn-lead-1", title: "★ Lead", status: "idle", cwd: process.cwd(), labels: { role: "lead", team: "vibesquad", lane: "bug-chaser" } } }),
        updateAgent: async () => {
          throw spillRefusal("dispatch", { ledger: `EACCES: permission denied, open '${hostPath}' Bearer sk-live-1234567890123456` });
        },
        createAgent: async () => {
          throw spillRefusal("dispatch", { ledger: `EACCES: permission denied, open '${hostPath}' Bearer sk-live-1234567890123456` });
        },
      },
    },
  };
  await assert.rejects(
    callTool(inProcCtx, "handoff_lead", { reason: "wedged" }),
    (err) => {
      assert.match(err.message, /handoff failed:/);
      assert.match(err.message, /No eligible pool for dispatch|request failed|host path/i);
      assert.doesNotMatch(err.message, /secret-dispatch-ledger\.json/);
      assert.doesNotMatch(err.message, /sk-live-1234567890123456/);
      return true;
    },
  );

  // L3: returned { ok: false, error } (not thrown) must also pass redactHostPaths.
  await assert.rejects(
    callTool(
      mkCtx(async () => ({
        ok: false,
        error: `could not retire the old lead: open '${hostPath}' failed Bearer sk-live-999999999999999999`,
      })),
      "handoff_lead",
      { reason: "wedged" },
    ),
    (err) => {
      assert.match(err.message, /handoff failed:/);
      assert.doesNotMatch(err.message, /secret-dispatch-ledger\.json/);
      assert.doesNotMatch(err.message, /sk-live-999999999999999999/);
      return true;
    },
  );
});
