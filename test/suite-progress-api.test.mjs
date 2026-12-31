import "./setup/hermetic.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { handleRunnerApi, projectSuiteProgressSnapshot } from "../server/runner-api.mjs";
import { createSuiteProgressReader } from "../server/suite-progress.mjs";
import { resolveTeamsRegistry } from "../server/teams-file.mjs";
import { resolveTeam } from "../server/registry-resolve.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

const TEAMS_ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_IGNORE_HOME_TEAMS"];

// Isolate registry env per test without weakening the hermetic preload defaults.
async function withIsolatedTeamsEnv({ homeDir, teamsFile, ignoreHome = false } = {}, fn) {
  const prev = Object.fromEntries(TEAMS_ENV_KEYS.map((k) => [k, process.env[k]]));
  const ownHome = homeDir ? null : makeTempDir("vs-suite-home-");
  try {
    for (const k of TEAMS_ENV_KEYS) delete process.env[k];
    process.env.VIBESQUAD_HOME = homeDir ?? ownHome;
    if (teamsFile !== undefined) process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
    if (ignoreHome) process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
    return await fn({ homeDir: process.env.VIBESQUAD_HOME });
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (ownHome) fs.rmSync(ownHome, { recursive: true, force: true });
  }
}

function makeTempDir(prefix = "vs-suite-progress-api-") {
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

function makeMockRes() {
  const headers = new Map();
  return {
    headers,
    setHeader(k, v) {
      headers.set(String(k).toLowerCase(), v);
    },
    getHeader(k) {
      return headers.get(String(k).toLowerCase());
    },
  };
}

async function callRunnerApi({
  url = "/__vibesquad/runner/suite-progress",
  method = "GET",
  caller,
  backend,
  suiteProgressReader,
  rootDir,
  teamsRegistryReader = null,
  testerTeams = () => [],
}) {
  const res = makeMockRes();
  let status = null;
  let body = null;
  await handleRunnerApi(
    { url, method, headers: {} },
    res,
    {
      readBody: async () => ({}),
      sendJson: (_r, s, b) => {
        status = s;
        body = b;
      },
      backend,
      caller,
      rootDir,
      testerTeams,
      suiteProgressReader,
      teamsRegistryReader,
    },
  );
  return { status, body, headers: res.headers };
}

function writeTeamsJson(dir, data) {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  fs.writeFileSync(path.join(dir, "teams.json"), payload);
}

function sampleAgent(id, { team = "vibesquad", lane = "desk", workId = null, archivedAt = null, title = "Worker" } = {}) {
  return {
    id,
    title,
    status: archivedAt ? "closed" : "running",
    archivedAt,
    labels: {
      team,
      lane,
      role: "worker",
      ...(workId ? { "vs.work-id": workId } : {}),
    },
  };
}

describe("GET /__vibesquad/runner/suite-progress (idea-4491 owner feed)", () => {
  it("fails closed with 403 for all non-owner callers before any reader or roster access", async () => {
    let readerCalls = 0;
    let rosterCalls = 0;
    let registryCalls = 0;
    const reader = {
      read() {
        readerCalls++;
        return { observedAt: 1000, available: true, unavailableReason: null, queueTotal: 0, source: "none", items: [] };
      },
    };
    const backend = {
      async listAgents() {
        rosterCalls++;
        return [];
      },
    };
    const teamsRegistryReader = () => {
      registryCalls++;
      return [{ id: "vibesquad" }];
    };

    const nonOwners = [
      null,
      undefined,
      { kind: "unknown" },
      { kind: "agent", id: "rn-worker-1", token: "tok-1" },
      { kind: "tester", id: "tester-1", allowedTeams: ["vibesquad"] },
      { kind: "playtest", id: "playtest-1" },
      { kind: "denied", status: 403, error: "denied" },
    ];

    for (const caller of nonOwners) {
      const r = await callRunnerApi({ caller, backend, suiteProgressReader: reader, teamsRegistryReader });
      assert.equal(r.status, 403, `expected 403 for caller=${JSON.stringify(caller)}`);
      assert.equal(readerCalls, 0, `reader must not run for caller=${JSON.stringify(caller)}`);
      assert.equal(rosterCalls, 0, `roster must not run for caller=${JSON.stringify(caller)}`);
      assert.equal(registryCalls, 0, `registry must not run for caller=${JSON.stringify(caller)}`);
    }

    // Non-GET for non-owner still fails closed with 403 before method check.
    const postAgent = await callRunnerApi({
      method: "POST",
      caller: { kind: "agent", id: "rn-worker-1", token: "tok-1" },
      backend,
      suiteProgressReader: reader,
      teamsRegistryReader,
    });
    assert.equal(postAgent.status, 403);
    assert.equal(readerCalls, 0);
    assert.equal(rosterCalls, 0);
    assert.equal(registryCalls, 0);

    // Non-GET for owner returns 405 without reading storage or roster.
    const postOwner = await callRunnerApi({
      method: "POST",
      caller: { kind: "owner" },
      backend,
      suiteProgressReader: reader,
      teamsRegistryReader,
    });
    assert.equal(postOwner.status, 405);
    assert.equal(postOwner.headers.get("cache-control"), "no-store");
    assert.equal(readerCalls, 0);
    assert.equal(rosterCalls, 0);
    assert.equal(registryCalls, 0);
  });

  it("denies non-owner callers through createVibesquadMiddleware without extra wiring", async () => {
    const dir = makeTempDir("vs-suite-mw-");
    try {
      const mw = createVibesquadMiddleware(dir, {
        backend: {
          listAgents: async () => {
            throw new Error("listAgents must not be called for unauthorized caller");
          },
          verifyAgent: async () => ({ id: "rn-agent-1", token: "tok-1" }),
        },
      });
      const srv = http.createServer((req, res) => {
        mw(req, res, () => {
          res.writeHead(404);
          res.end();
        });
      });
      await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
      const { port } = srv.address();
      try {
        // Read-only loopback caller (no owner proof) -> 403 owner-only, Cache-Control includes no-store
        const r = await fetch(`http://127.0.0.1:${port}/__vibesquad/runner/suite-progress`);
        assert.equal(r.status, 403);
        assert.match(r.headers.get("cache-control") ?? "", /\bno-store\b/i);
        const data = await r.json();
        assert.equal(data.error, "owner-only");
      } finally {
        await new Promise((resolve) => srv.close(resolve));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves real hermetic reader snapshot over JSON wire with global queue context, scoping, and privacy allowlist", async () => {
    const dir = makeTempDir("vs-suite-wire-");
    try {
      const t0 = 1_767_100_000_000;
      const nowMs = t0 + 45_000;
      const holderPid = 51001;
      const humanPid = 51002;
      const waiterPid = 51003;
      const otherProjPid = 51004;
      const forgedPid = 51005;

      // Primary lock held by verified active agent
      fs.writeFileSync(
        path.join(dir, "vibesquad-npm-test.lock"),
        JSON.stringify({
          pid: holderPid,
          startedAt: t0 + 10_000,
          agentId: "rn-active-1",
          full: true,
          command: "npm test -- --secret-flag",
        }),
      );
      // Progress JSONL with host paths and duplicate file events
      fs.writeFileSync(
        path.join(dir, `vibesquad-npm-test-progress-${holderPid}.jsonl`),
        [
          JSON.stringify({ t: t0 + 15_000, file: "/home/secret-user/repo/test/alpha-secret.test.mjs" }),
          JSON.stringify({ t: t0 + 20_000, file: "/home/secret-user/repo/test/alpha-secret.test.mjs" }),
          JSON.stringify({ t: t0 + 35_000, file: "/home/secret-user/repo/test/beta-secret.test.mjs" }),
        ].join("\n") + "\n",
      );
      // Queue with 4 live waiters: #1 human (no agentId), #2 verified vibesquad/desk, #3 verified otherproj/bugs, #4 forged ID
      const queueLines = [
        JSON.stringify({ op: "join", id: "q-human-secret-1", pid: humanPid, at: t0 + 5_000 }),
        JSON.stringify({ op: "beat", id: "q-human-secret-1", pid: humanPid, at: t0 + 35_000 }),
        JSON.stringify({ op: "join", id: "q-agent-secret-2", pid: waiterPid, agentId: "rn-waiter-2", at: t0 + 12_000 }),
        JSON.stringify({ op: "beat", id: "q-agent-secret-2", pid: waiterPid, at: t0 + 40_000 }),
        JSON.stringify({ op: "join", id: "q-other-secret-3", pid: otherProjPid, agentId: "rn-other-3", at: t0 + 18_000 }),
        JSON.stringify({ op: "beat", id: "q-other-secret-3", pid: otherProjPid, at: t0 + 41_000 }),
        JSON.stringify({ op: "join", id: "q-forged-secret-4", pid: forgedPid, agentId: "rn-forged-999", at: t0 + 22_000 }),
        JSON.stringify({ op: "beat", id: "q-forged-secret-4", pid: forgedPid, at: t0 + 42_000 }),
      ];
      fs.writeFileSync(path.join(dir, "vibesquad-npm-test.queue"), queueLines.join("\n") + "\n");

      const livePids = new Set([holderPid, humanPid, waiterPid, otherProjPid, forgedPid]);
      const reader = createSuiteProgressReader({
        dir,
        legacyDir: null,
        now: () => nowMs,
        alive: (p) => livePids.has(p),
        inspect: () => null,
      });

      const listCalls = [];
      const backend = {
        async listAgents(opts) {
          listCalls.push(opts);
          return [
            sampleAgent("rn-active-1", { team: "vibesquad", lane: "desk", workId: "wrk_desk_abc123" }),
            sampleAgent("rn-waiter-2", { team: "vibesquad", lane: "desk", workId: "wrk_desk_def456" }),
            sampleAgent("rn-other-3", { team: "otherproj", lane: "bugs" }),
          ];
        },
      };

      // Hermetic teams registry with unique registered teams
      writeTeamsJson(dir, { teams: [{ id: "vibesquad" }, { id: "otherproj" }] });

      await withIsolatedTeamsEnv({ ignoreHome: true }, async () => {
        // Exercise over real HTTP JSON wire to verify headers + wire serialization
        const srv = http.createServer(async (req, res) => {
          await handleRunnerApi(req, res, {
            readBody: async () => ({}),
            sendJson: (r, code, data) => {
              r.writeHead(code, { "content-type": "application/json" });
              r.end(JSON.stringify(data));
            },
            backend,
            caller: { kind: "owner" },
            rootDir: dir,
            suiteProgressReader: reader,
          });
        });
        await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
        const { port } = srv.address();

        try {
          const resAll = await fetch(`http://127.0.0.1:${port}/__vibesquad/runner/suite-progress`);
          assert.equal(resAll.status, 200);
          assert.equal(resAll.headers.get("cache-control"), "no-store");
          const wireText = await resAll.text();
          const body = JSON.parse(wireText);

          // Verify backend.listAgents used includeArchived precedent
          assert.deepEqual(listCalls[0], { filter: { includeArchived: true } });

          // Top-level exact shape
          assert.deepEqual(Object.keys(body).sort(), ["available", "items", "observedAt", "queueTotal"]);
          assert.equal(body.available, true);
          assert.equal(body.observedAt, nowMs);
          assert.equal(body.queueTotal, 4); // global FIFO count includes human + forged
          assert.equal(body.items.length, 3); // only verified roster agents

          const running = body.items.find((it) => it.phase === "running");
          assert.ok(running);
          assert.match(running.key, /^r_[0-9a-f]{16}$/);
          assert.deepEqual(Object.keys(running).sort(), [
            "agentId",
            "archived",
            "filesSeen",
            "filesSeenIncomplete",
            "full",
            "key",
            "lane",
            "lastEventAt",
            "phase",
            "startedAt",
            "team",
            "workId",
          ]);
          assert.equal(running.agentId, "rn-active-1");
          assert.equal(running.team, "vibesquad");
          assert.equal(running.lane, "desk");
          assert.equal(running.workId, "wrk_desk_abc123");
          assert.equal(running.archived, false);
          assert.equal(running.full, true);
          assert.equal(running.startedAt, t0 + 10_000);
          assert.equal(running.lastEventAt, t0 + 35_000);
          assert.equal(running.filesSeen, 2);
          assert.equal(running.filesSeenIncomplete, false);

          const waiter = body.items.find((it) => it.agentId === "rn-waiter-2");
          assert.ok(waiter);
          assert.match(waiter.key, /^w_[0-9a-f]{16}$/);
          assert.deepEqual(Object.keys(waiter).sort(), [
            "agentId",
            "archived",
            "beatAt",
            "full",
            "joinedAt",
            "key",
            "lane",
            "phase",
            "position",
            "team",
            "total",
            "workId",
          ]);
          assert.equal(waiter.phase, "waiting");
          assert.equal(waiter.position, 2); // #2 of 4 behind human waiter #1
          assert.equal(waiter.total, 4);
          assert.equal(waiter.joinedAt, t0 + 12_000);
          assert.equal(waiter.beatAt, t0 + 40_000);

          // Privacy assertions on raw JSON wire string
          for (const forbidden of [
            String(holderPid),
            String(humanPid),
            String(waiterPid),
            String(otherProjPid),
            String(forgedPid),
            "q-human-secret-1",
            "q-agent-secret-2",
            "q-other-secret-3",
            "q-forged-secret-4",
            "rn-forged-999",
            "alpha-secret",
            "beta-secret",
            "secret-user",
            "secret-flag",
            dir,
            "vibesquad-npm-test",
          ]) {
            assert.equal(wireText.includes(forbidden), false, `wire leaked forbidden token: ${forbidden}`);
          }

          // Project-scoped query keeps global queueTotal and position/total intact
          const resScoped = await fetch(`http://127.0.0.1:${port}/__vibesquad/runner/suite-progress?team=vibesquad`);
          assert.equal(resScoped.status, 200);
          const scoped = await resScoped.json();
          assert.equal(scoped.queueTotal, 4);
          assert.deepEqual(
            scoped.items.map((it) => it.agentId),
            ["rn-active-1", "rn-waiter-2"],
          );
          assert.equal(scoped.items[1].position, 2);
          assert.equal(scoped.items[1].total, 4);
        } finally {
          await new Promise((resolve) => srv.close(resolve));
        }
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("attributes finished and stale runs to archived roster agents without leaking failingFiles/commands/output", async () => {
    const dir = makeTempDir("vs-suite-archived-");
    try {
      const t0 = 1_767_200_000_000;
      const pid = 52001;
      fs.writeFileSync(
        path.join(dir, "vibesquad-npm-test-last.json"),
        JSON.stringify({
          pid,
          startedAt: t0,
          finishedAt: t0 + 90_000,
          agentId: "rn-archived-fin",
          full: true,
          tests: 42,
          pass: 40,
          fail: 2,
          failingFiles: ["/home/secret/repo/test/private-failure.test.mjs"],
          exitCode: 1,
          command: "node scripts/run-tests.mjs --secret",
          output: "FAIL /home/secret/repo/test/private-failure.test.mjs",
        }),
      );

      const reader = createSuiteProgressReader({
        dir,
        legacyDir: null,
        now: () => t0 + 120_000,
        alive: () => false,
        inspect: () => null,
      });

      const archivedAgents = [
        sampleAgent("rn-archived-fin", {
          team: "vibesquad",
          lane: "desk",
          workId: "wrk_arch_fin",
          archivedAt: "2026-12-30T21:00:00.000Z",
        }),
        sampleAgent("rn-archived-died", {
          team: "vibesquad",
          lane: "desk",
          workId: "wrk_arch_died",
          archivedAt: "2026-12-30T21:05:00.000Z",
        }),
      ];
      const backend = {
        async listAgents(opts) {
          assert.deepEqual(opts, { filter: { includeArchived: true } });
          return archivedAgents;
        },
      };

      writeTeamsJson(dir, { teams: [{ id: "vibesquad" }] });

      await withIsolatedTeamsEnv({ ignoreHome: true }, async () => {
        const finRes = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir: dir, suiteProgressReader: reader });
        assert.equal(finRes.status, 200);
        assert.equal(finRes.headers.get("cache-control"), "no-store");
        assert.equal(finRes.body.items.length, 1);
        const fin = finRes.body.items[0];
        assert.equal(fin.phase, "finished");
        assert.equal(fin.agentId, "rn-archived-fin");
        assert.equal(fin.archived, true);
        assert.equal(fin.workId, "wrk_arch_fin");
        assert.deepEqual(fin.result, {
          tests: 42,
          pass: 40,
          fail: 2,
          failingFileCount: 1,
          exitCode: 1,
          signal: null,
          incomplete: false,
          orphaned: false,
          died: false,
        });
        const finWire = JSON.stringify(finRes.body);
        assert.equal(finWire.includes("private-failure"), false);
        assert.equal(finWire.includes("failingFiles"), false);
        assert.equal(finWire.includes("--secret"), false);
        assert.equal(finWire.includes(String(pid)), false);

        // Now overwrite last.json with a holder-died stale record for an archived agent
        fs.writeFileSync(
          path.join(dir, "vibesquad-npm-test-last.json"),
          JSON.stringify({
            pid: 52002,
            startedAt: t0 + 100_000,
            finishedAt: t0 + 115_000,
            agentId: "rn-archived-died",
            full: false,
            died: true,
            reason: "dead",
          }),
        );
        const staleRes = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir: dir, suiteProgressReader: reader });
        assert.equal(staleRes.status, 200);
        assert.equal(staleRes.body.items.length, 1);
        const stale = staleRes.body.items[0];
        assert.equal(stale.phase, "stale");
        assert.equal(stale.reason, "holder-died");
        assert.equal(stale.agentId, "rn-archived-died");
        assert.equal(stale.archived, true);
        assert.equal(stale.result.died, true);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns 503 unavailable without leaking paths on unsafe source, reader throw, or roster failure", async () => {
    const dir = makeTempDir("vs-suite-unavail-");
    try {
      // Symlinked lock dir -> reader returns available: false, unavailableReason: "unsafe-lock-dir"
      const target = path.join(dir, "real");
      const link = path.join(dir, "link");
      fs.mkdirSync(target);
      fs.symlinkSync(target, link);

      let rosterCalls = 0;
      const backend = {
        async listAgents() {
          rosterCalls++;
          return [];
        },
      };
      const unsafeReader = createSuiteProgressReader({ dir: link, legacyDir: null, now: () => 5000 });
      const r1 = await callRunnerApi({ caller: { kind: "owner" }, backend, suiteProgressReader: unsafeReader });
      assert.equal(r1.status, 503);
      assert.equal(r1.headers.get("cache-control"), "no-store");
      assert.deepEqual(r1.body, {
        available: false,
        observedAt: 5000,
        unavailableReason: "unsafe-lock-dir",
        queueTotal: 0,
        items: [],
      });
      assert.equal(rosterCalls, 0);

      // Throwing reader -> 503 with generic read-error and no raw error message
      const throwingReader = {
        read() {
          throw new Error("EACCES: permission denied, open '/home/secret/private.lock'");
        },
      };
      const r2 = await callRunnerApi({ caller: { kind: "owner" }, backend, suiteProgressReader: throwingReader });
      assert.equal(r2.status, 503);
      assert.equal(r2.body.available, false);
      assert.equal(r2.body.unavailableReason, "read-error");
      assert.equal(JSON.stringify(r2.body).includes("private.lock"), false);

      // Roster failure when items carry an agentId -> fail closed 503 roster-unavailable
      const r3 = await callRunnerApi({
        caller: { kind: "owner" },
        backend: {
          async listAgents() {
            throw new Error("runner down at /var/run/secret.sock");
          },
        },
        suiteProgressReader: {
          read: () => ({
            observedAt: 9000,
            available: true,
            unavailableReason: null,
            queueTotal: 1,
            source: "primary",
            items: [{ key: "r_0123456789abcdef", phase: "acquired", agentId: "rn-1", full: true, startedAt: 8000 }],
          }),
        },
      });
      assert.equal(r3.status, 503);
      assert.deepEqual(r3.body, {
        available: false,
        observedAt: 9000,
        unavailableReason: "roster-unavailable",
        queueTotal: 0,
        items: [],
      });
      assert.equal(JSON.stringify(r3.body).includes("secret.sock"), false);

      // Idle snapshot (no items) succeeds without calling listAgents
      const r4 = await callRunnerApi({
        caller: { kind: "owner" },
        backend,
        suiteProgressReader: {
          read: () => ({
            observedAt: 9500,
            available: true,
            unavailableReason: null,
            queueTotal: 0,
            source: "none",
            items: [],
          }),
        },
      });
      assert.equal(r4.status, 200);
      assert.deepEqual(r4.body, { available: true, observedAt: 9500, queueTotal: 0, items: [] });
      assert.equal(rosterCalls, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("projectSuiteProgressSnapshot enforces opaque keys, allowlisted fields, and omits invalid/unverified entries", () => {
    const snap = {
      observedAt: 10_000,
      available: true,
      queueTotal: 2,
      source: "primary",
      items: [
        // Rejected: non-opaque raw key
        { key: "raw-pid-12345", phase: "acquired", agentId: "rn-1", startedAt: 9000 },
        // Rejected: unknown phase
        { key: "r_0123456789abcdef", phase: "secret-phase", agentId: "rn-1", startedAt: 9000 },
        // Rejected: unverified agentId
        { key: "r_0123456789abcdef", phase: "acquired", agentId: "rn-unknown", startedAt: 9000 },
        // Accepted: valid opaque key + verified agent, extra fields stripped, unsafe signal/reason nulled
        {
          key: "r_fedcba9876543210",
          phase: "stale",
          agentId: "rn-1",
          full: true,
          reason: "/etc/passwd",
          startedAt: 9000,
          pid: 99999,
          command: "rm -rf /",
          cwd: "/home/secret",
          source: "legacy",
          result: {
            tests: 5,
            pass: 4,
            fail: 1,
            failingFileCount: 1,
            failingFiles: ["/secret/a.test.mjs"],
            exitCode: 1,
            signal: "bad/signal",
            incomplete: false,
            orphaned: true,
            died: true,
          },
        },
      ],
    };
    const agents = [sampleAgent("rn-1", { team: "VibeSquad", lane: "Desk", workId: "wrk_1" })];

    // Without validTeams, attribution fails closed while preserving global queueTotal
    const noReg = projectSuiteProgressSnapshot(snap, agents);
    assert.equal(noReg.available, true);
    assert.equal(noReg.queueTotal, 2);
    assert.deepEqual(noReg.items, []);

    const out = projectSuiteProgressSnapshot(snap, agents, { validTeams: [{ id: "vibesquad" }] });

    assert.equal(out.available, true);
    assert.equal(out.queueTotal, 2);
    assert.equal(out.items.length, 1);
    const it = out.items[0];
    assert.equal(it.key, "r_fedcba9876543210");
    assert.equal(it.team, "vibesquad");
    assert.equal(it.lane, "desk");
    assert.equal(it.reason, null);
    assert.equal(it.result.signal, null);
    assert.equal("pid" in it, false);
    assert.equal("command" in it, false);
    assert.equal("cwd" in it, false);
    assert.equal("source" in it, false);
    assert.equal("failingFiles" in it.result, false);
  });

  it("M1: rejects ambiguous, non-canonical, teamless, unverified-team, and active-phase archived attribution while keeping global FIFO counts", () => {
    const snap = {
      observedAt: 20_000,
      available: true,
      queueTotal: 6,
      source: "primary",
      items: [
        // Ambiguous duplicate exact id in roster
        { key: "w_0000000000000001", phase: "waiting", agentId: "rn-dup", joinedAt: 1000, beatAt: 2000, position: 1, total: 6 },
        // Ambiguous case-colliding id in roster
        { key: "w_0000000000000002", phase: "waiting", agentId: "rn-case", joinedAt: 1100, beatAt: 2100, position: 2, total: 6 },
        // Non-canonical whitespace-padded agentId in item
        { key: "w_0000000000000003", phase: "waiting", agentId: " rn-good ", joinedAt: 1200, beatAt: 2200, position: 3, total: 6 },
        // Teamless agent (no team label)
        { key: "w_0000000000000004", phase: "waiting", agentId: "rn-teamless", joinedAt: 1300, beatAt: 2300, position: 4, total: 6 },
        // Unassigned team agent
        { key: "w_0000000000000005", phase: "waiting", agentId: "rn-unassigned", joinedAt: 1400, beatAt: 2400, position: 5, total: 6 },
        // Unverified team (not in validTeams)
        { key: "w_0000000000000006", phase: "waiting", agentId: "rn-rogue-team", joinedAt: 1500, beatAt: 2500, position: 6, total: 6 },
        // Archived agent in waiting / acquired / running -> all rejected
        { key: "w_0000000000000007", phase: "waiting", agentId: "rn-arch", joinedAt: 1600, beatAt: 2600, position: 6, total: 6 },
        { key: "r_0000000000000008", phase: "acquired", agentId: "rn-arch", startedAt: 1700 },
        { key: "r_0000000000000009", phase: "running", agentId: "rn-arch", startedAt: 1700, lastEventAt: 1800, filesSeen: 1, filesSeenIncomplete: false },
        // Archived agent in finished and stale -> allowed
        { key: "r_000000000000000a", phase: "finished", agentId: "rn-arch", startedAt: 1700, finishedAt: 1900, result: { tests: 1, pass: 1, fail: 0, failingFileCount: 0, exitCode: 0, signal: null, incomplete: false, orphaned: false, died: false } },
        { key: "r_000000000000000b", phase: "stale", agentId: "rn-arch", reason: "holder-died", startedAt: 1700 },
        // Valid canonical active agent with verified team -> allowed, preserves global position/total
        { key: "w_000000000000000c", phase: "waiting", agentId: "rn-good", joinedAt: 1800, beatAt: 2800, position: 4, total: 6 },
      ],
    };

    const agents = [
      sampleAgent("rn-dup", { team: "vibesquad", lane: "desk" }),
      sampleAgent("rn-dup", { team: "vibesquad", lane: "bugs" }),
      sampleAgent("rn-case", { team: "vibesquad", lane: "desk" }),
      sampleAgent("RN-CASE", { team: "vibesquad", lane: "desk" }),
      sampleAgent("rn-good", { team: "vibesquad", lane: "desk", workId: "wrk_ok" }),
      { id: "rn-teamless", title: "NoTeam", status: "running", archivedAt: null, labels: { lane: "desk" } },
      sampleAgent("rn-unassigned", { team: "_unassigned", lane: "desk" }),
      sampleAgent("rn-rogue-team", { team: "unlisted", lane: "desk" }),
      sampleAgent("rn-arch", { team: "vibesquad", lane: "desk", archivedAt: "2026-12-30T20:00:00.000Z" }),
    ];

    const out = projectSuiteProgressSnapshot(snap, agents, { validTeams: [{ id: "vibesquad" }] });
    assert.equal(out.available, true);
    assert.equal(out.queueTotal, 6, "global queueTotal remains intact");
    assert.deepEqual(
      out.items.map((it) => `${it.agentId}:${it.phase}`),
      ["rn-arch:finished", "rn-arch:stale", "rn-good:waiting"],
    );
    const waiter = out.items.find((it) => it.agentId === "rn-good");
    assert.equal(waiter.position, 4);
    assert.equal(waiter.total, 6);
    assert.equal(waiter.team, "vibesquad");
    assert.equal(waiter.archived, false);
  });

  it("L1: enforces exact pathname /__vibesquad/runner/suite-progress (rejects trailing/double slashes with 404)", async () => {
    let readerCalls = 0;
    let rosterCalls = 0;
    const reader = {
      readAsync: async () => {
        readerCalls++;
        return { observedAt: 1000, available: true, unavailableReason: null, queueTotal: 0, source: "none", items: [] };
      },
    };
    const backend = {
      async listAgents() {
        rosterCalls++;
        return [];
      },
    };

    const nonMatches = [
      "/__vibesquad/runner/suite-progress/",
      "/__vibesquad/runner//suite-progress",
      "/__vibesquad/runner/suite-progress//",
      "/__vibesquad/runner/suite-progress/?team=vibesquad",
      "/__vibesquad/runner//suite-progress?team=vibesquad",
      "/__vibesquad/runner/suite-progress/extra",
    ];
    for (const badUrl of nonMatches) {
      const r = await callRunnerApi({ url: badUrl, caller: { kind: "owner" }, backend, suiteProgressReader: reader });
      assert.equal(r.status, 404, `expected 404 for ${badUrl}`);
    }
    assert.equal(readerCalls, 0);
    assert.equal(rosterCalls, 0);

    // Exact pathname (with and without query string) still succeeds
    const exact1 = await callRunnerApi({
      url: "/__vibesquad/runner/suite-progress",
      caller: { kind: "owner" },
      backend,
      suiteProgressReader: reader,
    });
    assert.equal(exact1.status, 200);
    const exact2 = await callRunnerApi({
      url: "/__vibesquad/runner/suite-progress?team=vibesquad&lane=desk",
      caller: { kind: "owner" },
      backend,
      suiteProgressReader: reader,
    });
    assert.equal(exact2.status, 200);
    assert.equal(readerCalls, 2);
  });

  it("M2: keeps ordinary second HTTP request responsive while simulated Windows async probe is pending and deduplicates concurrent probes", async () => {
    const dir = "C:\\Users\\owner\\.cache\\vibesquad-test-lock";
    const t0 = 1_767_300_000_000;
    const pid = 53001;
    const lockPath = `${dir}\\vibesquad-npm-test.lock`;
    const progPath = `${dir}\\vibesquad-npm-test-progress-${pid}.jsonl`;
    const files = new Map([
      [lockPath, Buffer.from(JSON.stringify({ pid, startedAt: t0, agentId: "rn-win-1", full: true }) + "\n")],
      [progPath, Buffer.from(JSON.stringify({ t: t0 + 1_000, file: "C:\\repo\\test\\win.test.mjs" }) + "\n")],
    ]);
    let nextFd = 1;
    const fdMap = new Map();
    const makeStat = (size) => ({
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => true,
      size,
      dev: 1,
      ino: 0,
      mtimeMs: t0 + 1_000,
      birthtimeMs: t0,
    });
    const fakeFs = {
      lstatSync(p) {
        if (p === dir) return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false, mode: 0o40700 };
        const b = files.get(p);
        if (!b) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return makeStat(b.length);
      },
      openSync(p) {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        const fd = nextFd++;
        fdMap.set(fd, b);
        return fd;
      },
      fstatSync(fd) {
        return makeStat(fdMap.get(fd).length);
      },
      readSync(fd, buf, offset, length, position) {
        return fdMap.get(fd).copy(buf, offset, position, position + length);
      },
      closeSync(fd) {
        fdMap.delete(fd);
      },
    };

    let probeCount = 0;
    let probeStarted;
    const probeStartedP = new Promise((resolve) => {
      probeStarted = resolve;
    });
    let finishProbe;
    const probeGate = new Promise((resolve) => {
      finishProbe = resolve;
    });

    const reader = createSuiteProgressReader({
      dir,
      platform: "win32",
      legacyDir: null,
      now: () => t0 + 5_000,
      alive: (p) => p === pid,
      fs: fakeFs,
      inspectAsync: async () => {
        probeCount++;
        probeStarted();
        await probeGate;
        return { name: "node.exe", createdMs: t0 - 500 };
      },
    });

    const backend = {
      async listAgents() {
        return [sampleAgent("rn-win-1", { team: "vibesquad", lane: "desk", workId: "wrk_win" })];
      },
    };

    const srv = http.createServer(async (req, res) => {
      await handleRunnerApi(req, res, {
        readBody: async () => ({}),
        sendJson: (r, code, data) => {
          r.writeHead(code, { "content-type": "application/json" });
          r.end(JSON.stringify(data));
        },
        backend,
        caller: { kind: "owner" },
        suiteProgressReader: reader,
        teamsRegistryReader: () => [{ id: "vibesquad" }],
      });
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const { port } = srv.address();

    try {
      // Start two concurrent suite-progress requests; both await the pending simulated Windows probe
      const feedReq1 = fetch(`http://127.0.0.1:${port}/__vibesquad/runner/suite-progress`);
      await probeStartedP;
      const feedReq2 = fetch(`http://127.0.0.1:${port}/__vibesquad/runner/suite-progress`);

      // Ordinary second request (/status) MUST complete immediately while the simulated Windows probe is pending
      const statusRes = await fetch(`http://127.0.0.1:${port}/__vibesquad/runner/status`);
      assert.equal(statusRes.status, 200);
      assert.deepEqual(await statusRes.json(), { enabled: true });

      // Now release the simulated Windows probe; both concurrent feed requests complete and share 1 probe
      finishProbe();
      const [r1, r2] = await Promise.all([feedReq1, feedReq2]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      const b1 = await r1.json();
      const b2 = await r2.json();
      assert.equal(probeCount, 1, "concurrent requests must deduplicate the Windows probe");
      assert.equal(b1.items.length, 1);
      assert.equal(b1.items[0].phase, "running");
      assert.equal(b1.items[0].agentId, "rn-win-1");
      assert.equal(b2.items[0].phase, "running");
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it("idea-4520 M1: requires exactly one registered normalized team match (even without ?team) and rejects duplicates/aliases while preserving global FIFO count", async () => {
    const dir = makeTempDir("vs-suite-reg-uniq-");
    try {
      const snap = {
        observedAt: 30_000,
        available: true,
        unavailableReason: null,
        queueTotal: 5,
        source: "primary",
        items: [
          { key: "r_0000000000000011", phase: "running", agentId: "rn-unique", full: true, startedAt: 25_000, lastEventAt: 29_000, filesSeen: 3, filesSeenIncomplete: false },
          { key: "w_0000000000000012", phase: "waiting", agentId: "rn-dup-case", full: true, joinedAt: 26_000, beatAt: 29_500, position: 2, total: 5 },
          { key: "w_0000000000000013", phase: "waiting", agentId: "rn-dup-pad", full: true, joinedAt: 27_000, beatAt: 29_500, position: 3, total: 5 },
          { key: "w_0000000000000014", phase: "waiting", agentId: "rn-alias-hit", full: true, joinedAt: 28_000, beatAt: 29_500, position: 4, total: 5 },
          { key: "w_0000000000000015", phase: "waiting", agentId: "rn-unreg", full: true, joinedAt: 28_500, beatAt: 29_500, position: 5, total: 5 },
        ],
      };
      const agents = [
        sampleAgent("rn-unique", { team: "OtherProj", lane: "desk", workId: "wrk_u1" }),
        sampleAgent("rn-dup-case", { team: "vibesquad", lane: "desk", workId: "wrk_d1" }),
        sampleAgent("rn-dup-pad", { team: "padteam", lane: "desk", workId: "wrk_p1" }),
        sampleAgent("rn-alias-hit", { team: "aliasteam", lane: "desk", workId: "wrk_a1" }),
        sampleAgent("rn-unreg", { team: "ghostteam", lane: "desk", workId: "wrk_g1" }),
      ];
      const backend = { async listAgents() { return agents; } };
      const reader = { read: () => snap };

      // Real teams.json via canonical loadTeamsRegistry(rootDir, { rewriteBom: false }):
      // - "OtherProj" is uniquely registered -> allowed
      // - "vibesquad" + "VibeSquad" collide case-insensitively -> rejected (not collapsed)
      // - "padteam" + " padteam " collide after trim/norm -> rejected
      // - "aliasteam" collides with another team's normalized alias -> rejected
      // - "ghostteam" is not registered -> rejected
      writeTeamsJson(dir, {
        teams: [
          { id: "OtherProj" },
          { id: "vibesquad" },
          { id: "VibeSquad" },
          { id: "padteam" },
          { id: " padteam " },
          { id: "aliasteam" },
          { id: "holder", aliases: ["AliasTeam"] },
        ],
      });

      await withIsolatedTeamsEnv({ ignoreHome: true }, async () => {
        // Even WITHOUT ?team filter, only the uniquely registered team projects, and global queueTotal is preserved
        const resNoFilter = await callRunnerApi({
          url: "/__vibesquad/runner/suite-progress",
          caller: { kind: "owner" },
          backend,
          rootDir: dir,
          suiteProgressReader: reader,
        });
        assert.equal(resNoFilter.status, 200);
        assert.equal(resNoFilter.headers.get("cache-control"), "no-store");
        assert.equal(resNoFilter.body.available, true);
        assert.equal(resNoFilter.body.queueTotal, 5);
        assert.deepEqual(
          resNoFilter.body.items.map((it) => `${it.agentId}:${it.team}`),
          ["rn-unique:otherproj"],
        );

        // Querying a duplicate team with ?team=vibesquad still suppresses attribution and preserves global queueTotal
        const resDupFilter = await callRunnerApi({
          url: "/__vibesquad/runner/suite-progress?team=vibesquad",
          caller: { kind: "owner" },
          backend,
          rootDir: dir,
          suiteProgressReader: reader,
        });
        assert.equal(resDupFilter.status, 200);
        assert.equal(resDupFilter.body.queueTotal, 5);
        assert.deepEqual(resDupFilter.body.items, []);
      });

      // Direct projection with duplicate string IDs or lone padded ID also suppresses attribution
      const dupStrings = projectSuiteProgressSnapshot(snap, agents, {
        validTeams: ["otherproj", "OTHERPROJ", " padteam "],
      });
      assert.equal(dupStrings.queueTotal, 5);
      assert.deepEqual(dupStrings.items, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("idea-4520 M1: suppresses attribution on missing, empty, malformed, and unsafe registry responses while preserving real global FIFO count", async () => {
    const baseDir = makeTempDir("vs-suite-reg-failclosed-");
    try {
      const snap = {
        observedAt: 40_000,
        available: true,
        unavailableReason: null,
        queueTotal: 3,
        source: "primary",
        items: [
          { key: "w_0000000000000021", phase: "waiting", agentId: "rn-active", full: true, joinedAt: 35_000, beatAt: 39_000, position: 2, total: 3 },
          {
            key: "r_0000000000000022",
            phase: "finished",
            agentId: "rn-archived",
            full: true,
            startedAt: 30_000,
            finishedAt: 34_000,
            result: { tests: 1, pass: 1, fail: 0, failingFileCount: 0, exitCode: 0, signal: null, incomplete: false, orphaned: false, died: false },
          },
        ],
      };
      const agents = [
        sampleAgent("rn-active", { team: "vibesquad", lane: "desk", workId: "wrk_a" }),
        sampleAgent("rn-archived", { team: "vibesquad", lane: "desk", workId: "wrk_b", archivedAt: "2026-12-30T20:00:00.000Z" }),
      ];
      const backend = { async listAgents() { return agents; } };
      const reader = { read: () => snap };

      await withIsolatedTeamsEnv({ ignoreHome: true }, async () => {
        // 1. Missing rootDir (registry unavailable)
        const noRoot = await callRunnerApi({ caller: { kind: "owner" }, backend, suiteProgressReader: reader });
        assert.equal(noRoot.status, 200);
        assert.equal(noRoot.body.available, true);
        assert.equal(noRoot.body.queueTotal, 3);
        assert.deepEqual(noRoot.body.items, []);

        // 2. Missing teams.json in rootDir
        const missingDir = path.join(baseDir, "missing");
        fs.mkdirSync(missingDir);
        assert.deepEqual(resolveTeamsRegistry(missingDir), {
          file: path.join(missingDir, "teams.example.json"),
          example: true,
        });
        const missingRes = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir: missingDir, suiteProgressReader: reader });
        assert.equal(missingRes.status, 200);
        assert.equal(missingRes.body.queueTotal, 3);
        assert.deepEqual(missingRes.body.items, []);

        // 3. Empty teams.json ({ teams: [] })
        const emptyDir = path.join(baseDir, "empty");
        fs.mkdirSync(emptyDir);
        writeTeamsJson(emptyDir, { teams: [] });
        assert.deepEqual(resolveTeamsRegistry(emptyDir), {
          file: path.join(emptyDir, "teams.json"),
          example: false,
        });
        const emptyRes = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir: emptyDir, suiteProgressReader: reader });
        assert.equal(emptyRes.status, 200);
        assert.equal(emptyRes.body.queueTotal, 3);
        assert.deepEqual(emptyRes.body.items, []);

        // 4. Malformed JSON in teams.json
        const malformedDir = path.join(baseDir, "malformed");
        fs.mkdirSync(malformedDir);
        writeTeamsJson(malformedDir, "{not valid json");
        assert.deepEqual(resolveTeamsRegistry(malformedDir), {
          file: path.join(malformedDir, "teams.json"),
          example: false,
        });
        const malformedRes = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir: malformedDir, suiteProgressReader: reader });
        assert.equal(malformedRes.status, 200);
        assert.equal(malformedRes.body.queueTotal, 3);
        assert.deepEqual(malformedRes.body.items, []);
        assert.equal(JSON.stringify(malformedRes.body).includes(malformedDir), false);

        // 5. Malformed teams shape in teams.json ({ teams: "vibesquad" })
        const badShapeDir = path.join(baseDir, "bad-shape");
        fs.mkdirSync(badShapeDir);
        writeTeamsJson(badShapeDir, { teams: "vibesquad" });
        assert.deepEqual(resolveTeamsRegistry(badShapeDir), {
          file: path.join(badShapeDir, "teams.json"),
          example: false,
        });
        const badShapeRes = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir: badShapeDir, suiteProgressReader: reader });
        assert.equal(badShapeRes.status, 200);
        assert.equal(badShapeRes.body.queueTotal, 3);
        assert.deepEqual(badShapeRes.body.items, []);

        // 6. Unsafe registry reader responses (throw with secret path, non-arrays, unsafe entries, throwing getter)
        const hostileEntry = {};
        Object.defineProperty(hostileEntry, "id", {
          enumerable: true,
          get() {
            throw new Error("getter exploded at /home/secret/teams.json");
          },
        });
        const unsafeReaders = [
          () => {
            throw new Error("EACCES: /home/secret/teams.json");
          },
          () => null,
          () => undefined,
          () => "vibesquad",
          () => 42,
          () => ({ teams: [{ id: "vibesquad" }] }),
          () => [null, undefined, 123, [], { id: "../etc/passwd" }, { id: "__proto__" }, { id: "_unassigned" }, { id: " vibesquad " }],
          () => [null, { id: "vibesquad" }],
          () => [{ id: "vibesquad", aliases: "not-an-array" }],
          () => [hostileEntry, { id: "vibesquad" }],
        ];

        for (const teamsRegistryReader of unsafeReaders) {
          const r = await callRunnerApi({
            caller: { kind: "owner" },
            backend,
            suiteProgressReader: reader,
            teamsRegistryReader,
          });
          assert.equal(r.status, 200);
          assert.equal(r.headers.get("cache-control"), "no-store");
          assert.equal(r.body.available, true);
          assert.equal(r.body.queueTotal, 3);
          assert.deepEqual(r.body.items, []);
          const wire = JSON.stringify(r.body);
          assert.equal(wire.includes("secret"), false);
          assert.equal(wire.includes("teams.json"), false);
        }

        // 7. Sanity check: once a unique valid registry is supplied, both active waiting and archived finished project with global position/total intact
        const okDir = path.join(baseDir, "ok");
        fs.mkdirSync(okDir);
        writeTeamsJson(okDir, { teams: [{ id: "vibesquad" }] });
        assert.deepEqual(resolveTeamsRegistry(okDir), {
          file: path.join(okDir, "teams.json"),
          example: false,
        });
        const okRes = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir: okDir, suiteProgressReader: reader });
        assert.equal(okRes.status, 200);
        assert.equal(okRes.body.queueTotal, 3);
        assert.deepEqual(
          okRes.body.items.map((it) => `${it.agentId}:${it.phase}:${it.archived}`),
          ["rn-active:waiting:false", "rn-archived:finished:true"],
        );
        assert.equal(okRes.body.items[0].position, 2);
        assert.equal(okRes.body.items[0].total, 3);
      });
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("M1 (rn-90ddb1f37d00): refuses teams.example.json fallback as registration while preserving global queueTotal, owner pre-read check, and configured-team positive", async () => {
    const rootDir = makeTempDir("vs-suite-example-root-");
    const lockDir = makeTempDir("vs-suite-example-lock-");
    try {
      await withIsolatedTeamsEnv({ ignoreHome: true }, async () => {
        // Only teams.example.json exists in rootDir (no configured teams.json).
        fs.writeFileSync(
          path.join(rootDir, "teams.example.json"),
          JSON.stringify({ teams: [{ id: "vibesquad" }, { id: "otherproj" }] }),
        );

        const t0 = 1_767_400_000_000;
        const nowMs = t0 + 30_000;
        const holderPid = 54001;
        const humanPid = 54002;
        const waiterPid = 54003;
        const otherPid = 54004;

        fs.writeFileSync(
          path.join(lockDir, "vibesquad-npm-test.lock"),
          JSON.stringify({ pid: holderPid, startedAt: t0 + 5_000, agentId: "rn-ex-active", full: true }),
        );
        fs.writeFileSync(
          path.join(lockDir, "vibesquad-npm-test.queue"),
          [
            JSON.stringify({ op: "join", id: "q-ex-human", pid: humanPid, at: t0 + 1_000 }),
            JSON.stringify({ op: "beat", id: "q-ex-human", pid: humanPid, at: t0 + 25_000 }),
            JSON.stringify({ op: "join", id: "q-ex-vs", pid: waiterPid, agentId: "rn-ex-waiter", at: t0 + 2_000 }),
            JSON.stringify({ op: "beat", id: "q-ex-vs", pid: waiterPid, at: t0 + 26_000 }),
            JSON.stringify({ op: "join", id: "q-ex-other", pid: otherPid, agentId: "rn-ex-other", at: t0 + 3_000 }),
            JSON.stringify({ op: "beat", id: "q-ex-other", pid: otherPid, at: t0 + 27_000 }),
          ].join("\n") + "\n",
        );

        const livePids = new Set([holderPid, humanPid, waiterPid, otherPid]);
        const baseReader = createSuiteProgressReader({
          dir: lockDir,
          legacyDir: null,
          now: () => nowMs,
          alive: (p) => livePids.has(p),
          inspect: () => null,
        });

        let readerCalls = 0;
        let rosterCalls = 0;
        const countingReader = {
          readAsync: async () => {
            readerCalls++;
            return baseReader.readAsync();
          },
        };
        const backend = {
          async listAgents() {
            rosterCalls++;
            return [
              sampleAgent("rn-ex-active", { team: "vibesquad", lane: "desk", workId: "wrk_ex_1" }),
              sampleAgent("rn-ex-waiter", { team: "vibesquad", lane: "desk", workId: "wrk_ex_2" }),
              sampleAgent("rn-ex-other", { team: "otherproj", lane: "bugs", workId: "wrk_ex_3" }),
            ];
          },
        };

        // 1. Existing owner pre-read check still fails closed before any reader/roster/registry access.
        const denied = await callRunnerApi({
          caller: { kind: "agent", id: "rn-ex-active", token: "tok-1" },
          backend,
          rootDir,
          suiteProgressReader: countingReader,
        });
        assert.equal(denied.status, 403);
        assert.equal(denied.headers.get("cache-control"), "no-store");
        assert.equal(readerCalls, 0);
        assert.equal(rosterCalls, 0);

        // 2. Real-path owner request with only teams.example.json present -> no attributed rows, authentic global queueTotal preserved.
        const exOnly = await callRunnerApi({
          caller: { kind: "owner" },
          backend,
          rootDir,
          suiteProgressReader: countingReader,
        });
        assert.equal(exOnly.status, 200);
        assert.equal(exOnly.headers.get("cache-control"), "no-store");
        assert.equal(exOnly.body.available, true);
        assert.equal(exOnly.body.queueTotal, 3);
        assert.deepEqual(exOnly.body.items, []);

        // Even with explicit ?team=vibesquad, example data is never treated as a registered team.
        const exScoped = await callRunnerApi({
          url: "/__vibesquad/runner/suite-progress?team=vibesquad",
          caller: { kind: "owner" },
          backend,
          rootDir,
          suiteProgressReader: countingReader,
        });
        assert.equal(exScoped.status, 200);
        assert.equal(exScoped.body.queueTotal, 3);
        assert.deepEqual(exScoped.body.items, []);

        // 3. Configured-team positive: writing actual teams.json attributes only configured teams, not example-only teams.
        writeTeamsJson(rootDir, { teams: [{ id: "vibesquad" }] });
        const configured = await callRunnerApi({
          caller: { kind: "owner" },
          backend,
          rootDir,
          suiteProgressReader: countingReader,
        });
        assert.equal(configured.status, 200);
        assert.equal(configured.headers.get("cache-control"), "no-store");
        assert.equal(configured.body.available, true);
        assert.equal(configured.body.queueTotal, 3);
        assert.deepEqual(
          configured.body.items.map((it) => `${it.agentId}:${it.team}:${it.phase}`),
          ["rn-ex-active:vibesquad:acquired", "rn-ex-waiter:vibesquad:waiting"],
        );
        assert.equal(configured.body.items[1].position, 2);
        assert.equal(configured.body.items[1].total, 3);
      });
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  });

  it("idea-4531: exercises production teams registry precedence without weakening the hermetic default", async () => {
    const baseDir = makeTempDir("vs-suite-reg-prec-");
    const initialEnv = Object.fromEntries(TEAMS_ENV_KEYS.map((k) => [k, process.env[k]]));
    try {
      const rootDir = path.join(baseDir, "root");
      const homeDir = path.join(baseDir, "home");
      const explicitFile = path.join(baseDir, "explicit-teams.json");
      const missingFile = path.join(baseDir, "missing-teams.json");
      fs.mkdirSync(rootDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });

      writeTeamsJson(rootDir, { teams: [{ id: "rootteam" }] });
      fs.writeFileSync(
        path.join(rootDir, "teams.example.json"),
        JSON.stringify({ teams: [{ id: "rootteam" }, { id: "hometeam" }, { id: "fileteam" }] }),
      );
      writeTeamsJson(homeDir, { teams: [{ id: "hometeam" }] });
      fs.writeFileSync(explicitFile, JSON.stringify({ teams: [{ id: "fileteam" }] }));

      const snap = {
        observedAt: 50_000,
        available: true,
        unavailableReason: null,
        queueTotal: 3,
        source: "primary",
        items: [
          { key: "w_0000000000000031", phase: "waiting", agentId: "rn-file", full: true, joinedAt: 45_000, beatAt: 49_000, position: 1, total: 3 },
          { key: "w_0000000000000032", phase: "waiting", agentId: "rn-home", full: true, joinedAt: 46_000, beatAt: 49_000, position: 2, total: 3 },
          { key: "w_0000000000000033", phase: "waiting", agentId: "rn-root", full: true, joinedAt: 47_000, beatAt: 49_000, position: 3, total: 3 },
        ],
      };
      const agents = [
        sampleAgent("rn-file", { team: "fileteam", lane: "desk", workId: "wrk_file" }),
        sampleAgent("rn-home", { team: "hometeam", lane: "desk", workId: "wrk_home" }),
        sampleAgent("rn-root", { team: "rootteam", lane: "desk", workId: "wrk_root" }),
      ];
      const backend = { async listAgents() { return agents; } };
      const reader = { read: () => snap };

      // 0. Hermetic preload default stays intact: empty VIBESQUAD_HOME/teams.json shadows rootDir/teams.json.
      assert.equal(process.env.VIBESQUAD_TEAMS_FILE, undefined);
      assert.equal(process.env.VIBESQUAD_IGNORE_HOME_TEAMS, undefined);
      assert.ok(process.env.VIBESQUAD_HOME);
      const hermeticTeamsFile = path.join(process.env.VIBESQUAD_HOME, "teams.json");
      assert.deepEqual(resolveTeamsRegistry(rootDir), { file: hermeticTeamsFile, example: false });
      const defaultRes = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir, suiteProgressReader: reader });
      assert.equal(defaultRes.status, 200);
      assert.equal(defaultRes.body.queueTotal, 3);
      assert.deepEqual(defaultRes.body.items, []);

      // 1. VIBESQUAD_HOME/teams.json beats rootDir/teams.json.
      await withIsolatedTeamsEnv({ homeDir }, async () => {
        assert.deepEqual(resolveTeamsRegistry(rootDir), { file: path.join(homeDir, "teams.json"), example: false });
        const r = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir, suiteProgressReader: reader });
        assert.equal(r.status, 200);
        assert.equal(r.body.queueTotal, 3);
        assert.deepEqual(r.body.items.map((it) => `${it.agentId}:${it.team}`), ["rn-home:hometeam"]);
      });

      // 2. VIBESQUAD_TEAMS_FILE beats both VIBESQUAD_HOME and rootDir.
      await withIsolatedTeamsEnv({ homeDir, teamsFile: explicitFile }, async () => {
        assert.deepEqual(resolveTeamsRegistry(rootDir), { file: explicitFile, example: false });
        const r = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir, suiteProgressReader: reader });
        assert.equal(r.status, 200);
        assert.equal(r.body.queueTotal, 3);
        assert.deepEqual(r.body.items.map((it) => `${it.agentId}:${it.team}`), ["rn-file:fileteam"]);
      });

      // 3. Missing VIBESQUAD_TEAMS_FILE falls through to VIBESQUAD_HOME/teams.json.
      await withIsolatedTeamsEnv({ homeDir, teamsFile: missingFile }, async () => {
        assert.deepEqual(resolveTeamsRegistry(rootDir), { file: path.join(homeDir, "teams.json"), example: false });
        const r = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir, suiteProgressReader: reader });
        assert.equal(r.status, 200);
        assert.equal(r.body.queueTotal, 3);
        assert.deepEqual(r.body.items.map((it) => `${it.agentId}:${it.team}`), ["rn-home:hometeam"]);
      });

      // 4. VIBESQUAD_IGNORE_HOME_TEAMS=1 skips VIBESQUAD_HOME so rootDir/teams.json wins.
      await withIsolatedTeamsEnv({ homeDir, ignoreHome: true }, async () => {
        assert.deepEqual(resolveTeamsRegistry(rootDir), { file: path.join(rootDir, "teams.json"), example: false });
        const r = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir, suiteProgressReader: reader });
        assert.equal(r.status, 200);
        assert.equal(r.body.queueTotal, 3);
        assert.deepEqual(r.body.items.map((it) => `${it.agentId}:${it.team}`), ["rn-root:rootteam"]);

        // 5. Removing rootDir/teams.json falls through to teams.example.json, which stays refused.
        fs.rmSync(path.join(rootDir, "teams.json"));
        assert.deepEqual(resolveTeamsRegistry(rootDir), { file: path.join(rootDir, "teams.example.json"), example: true });
        const exRes = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir, suiteProgressReader: reader });
        assert.equal(exRes.status, 200);
        assert.equal(exRes.body.queueTotal, 3);
        assert.deepEqual(exRes.body.items, []);
      });

      // 6. Hermetic default env is restored verbatim.
      assert.deepEqual(
        Object.fromEntries(TEAMS_ENV_KEYS.map((k) => [k, process.env[k]])),
        initialEnv,
      );
      assert.deepEqual(resolveTeamsRegistry(rootDir), { file: hermeticTeamsFile, example: false });
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("M1 (rn-b8babd58154d): requires canonical team record objects matching registry-resolve.mjs, treating string-only and mixed shapes as unregistered", async () => {
    const baseDir = makeTempDir("vs-suite-canonical-teams-");
    const initialEnv = Object.fromEntries(TEAMS_ENV_KEYS.map((k) => [k, process.env[k]]));
    try {
      const rootDir = path.join(baseDir, "root");
      const homeDir = path.join(baseDir, "home");
      fs.mkdirSync(rootDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });

      const snap = {
        observedAt: 60_000,
        available: true,
        unavailableReason: null,
        queueTotal: 4,
        source: "primary",
        items: [
          { key: "r_0000000000000041", phase: "running", agentId: "rn-vs", full: true, startedAt: 55_000, lastEventAt: 59_000, filesSeen: 2, filesSeenIncomplete: false },
          { key: "w_0000000000000042", phase: "waiting", agentId: "rn-other", full: true, joinedAt: 56_000, beatAt: 59_500, position: 3, total: 4 },
        ],
      };
      const agents = [
        sampleAgent("rn-vs", { team: "vibesquad", lane: "desk", workId: "wrk_vs" }),
        sampleAgent("rn-other", { team: "otherproj", lane: "bugs", workId: "wrk_other" }),
      ];
      const backend = { async listAgents() { return agents; } };
      const reader = { read: () => snap };

      // 0. Default hermetic preload remains intact and suppresses attribution when teams.json is empty.
      assert.ok(process.env.VIBESQUAD_HOME);
      const hermeticTeamsFile = path.join(process.env.VIBESQUAD_HOME, "teams.json");
      assert.deepEqual(resolveTeamsRegistry(rootDir), { file: hermeticTeamsFile, example: false });
      const hermeticDefault = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir, suiteProgressReader: reader });
      assert.equal(hermeticDefault.status, 200);
      assert.equal(hermeticDefault.headers.get("cache-control"), "no-store");
      assert.equal(hermeticDefault.body.queueTotal, 4);
      assert.deepEqual(hermeticDefault.body.items, []);

      // 1. String-only `teams` entry in real teams.json is missing in registry-resolve.mjs and must not register in suite-progress.
      const stringOnlyCfg = { teams: ["vibesquad"] };
      assert.deepEqual(resolveTeam(stringOnlyCfg, "vibesquad"), { kind: "missing" });
      writeTeamsJson(homeDir, stringOnlyCfg);

      await withIsolatedTeamsEnv({ homeDir }, async () => {
        assert.deepEqual(resolveTeamsRegistry(rootDir), { file: path.join(homeDir, "teams.json"), example: false });
        const resAll = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir, suiteProgressReader: reader });
        assert.equal(resAll.status, 200);
        assert.equal(resAll.headers.get("cache-control"), "no-store");
        assert.equal(resAll.body.available, true);
        assert.equal(resAll.body.queueTotal, 4);
        assert.deepEqual(resAll.body.items, []);

        const resScoped = await callRunnerApi({
          url: "/__vibesquad/runner/suite-progress?team=vibesquad",
          caller: { kind: "owner" },
          backend,
          rootDir,
          suiteProgressReader: reader,
        });
        assert.equal(resScoped.status, 200);
        assert.equal(resScoped.body.queueTotal, 4);
        assert.deepEqual(resScoped.body.items, []);
      });

      // 2. Direct projection with string-only validTeams also treats the team as missing.
      const directStringOnly = projectSuiteProgressSnapshot(snap, agents, { validTeams: ["vibesquad"] });
      assert.equal(directStringOnly.available, true);
      assert.equal(directStringOnly.queueTotal, 4);
      assert.deepEqual(directStringOnly.items, []);

      // 3. Duplicate and mixed string + canonical object shapes fail closed (matching prior malformed handling).
      const mixedShapes = [
        ["vibesquad", { id: "vibesquad" }],
        [{ id: "vibesquad" }, "vibesquad"],
        ["otherproj", { id: "vibesquad" }],
        [{ id: "vibesquad" }, "otherproj"],
      ];
      for (const teams of mixedShapes) {
        writeTeamsJson(homeDir, { teams });
        await withIsolatedTeamsEnv({ homeDir }, async () => {
          const r = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir, suiteProgressReader: reader });
          assert.equal(r.status, 200);
          assert.equal(r.headers.get("cache-control"), "no-store");
          assert.equal(r.body.available, true);
          assert.equal(r.body.queueTotal, 4);
          assert.deepEqual(r.body.items, []);
        });
        const direct = projectSuiteProgressSnapshot(snap, agents, { validTeams: teams });
        assert.equal(direct.queueTotal, 4);
        assert.deepEqual(direct.items, []);
      }

      // 4. Valid canonical team record objects (minimal and full shapes) resolve and project normally.
      const canonicalCfg = {
        teams: [
          { id: "vibesquad" },
          { id: "OtherProj", name: "Other Project", lanes: [{ id: "bugs" }], aliases: ["op"] },
        ],
      };
      assert.equal(resolveTeam(canonicalCfg, "vibesquad").kind, "found");
      assert.equal(resolveTeam(canonicalCfg, "otherproj").kind, "found");
      writeTeamsJson(homeDir, canonicalCfg);

      await withIsolatedTeamsEnv({ homeDir }, async () => {
        const ok = await callRunnerApi({ caller: { kind: "owner" }, backend, rootDir, suiteProgressReader: reader });
        assert.equal(ok.status, 200);
        assert.equal(ok.headers.get("cache-control"), "no-store");
        assert.equal(ok.body.available, true);
        assert.equal(ok.body.queueTotal, 4);
        assert.deepEqual(
          ok.body.items.map((it) => `${it.agentId}:${it.team}:${it.phase}`),
          ["rn-vs:vibesquad:running", "rn-other:otherproj:waiting"],
        );
        assert.equal(ok.body.items[1].position, 3);
        assert.equal(ok.body.items[1].total, 4);
      });

      // 5. Hermetic default env is restored verbatim.
      assert.deepEqual(
        Object.fromEntries(TEAMS_ENV_KEYS.map((k) => [k, process.env[k]])),
        initialEnv,
      );
      assert.deepEqual(resolveTeamsRegistry(rootDir), { file: hermeticTeamsFile, example: false });
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
