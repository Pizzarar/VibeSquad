import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import http, { createServer } from "node:http";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

import { randomBytes } from "node:crypto";
import { getLocalToken } from "../server/auth.mjs";
import { localTokenPath } from "../server/local-token.mjs";
import {
  createVibesquadMiddleware,
  isGatedRead,
  agentWriteAllowed,
  testerRouteAllowed,
  playtestRouteAllowed,
} from "../server/vibesquad-api.mjs";
import {
  TIMELINE_PROMISES_PATH,
  addTimelinePromisePiece,
  computePartWorking,
  importTimelinePromise,
  listTimelinePromises,
  setTimelinePromisePiece,
  timelinePromisesFile,
  validatePromiseRecord,
} from "../server/timeline-promises.mjs";
import { HOOK_ONLY_SPAWN_LABELS } from "../runner/runner.mjs";
import { KNOWN_VERBS, assertPromiseCaller, commandPromise, parseArgs } from "../cli/vs.mjs";
import { serveDistWithPromiseWebp } from "../scripts/capture-promise-pictures.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_TMP_ROOT = path.join(os.homedir(), ".cache", "vs-test-tmp", "hub-promise-data");
mkdirSync(TEST_TMP_ROOT, { recursive: true });

function makeHome(t) {
  const dir = mkdtempSync(path.join(TEST_TMP_ROOT, "tp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "teams.json"), JSON.stringify({
    teams: [
      { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", hub: true }, { id: "bug-chaser" }] },
      { id: "other", name: "Other", lanes: [{ id: "other", hub: true }] },
    ],
  }));
  return dir;
}

function makePromise(overrides = {}) {
  return {
    id: "demo",
    title: "Demo promise",
    detail: "Every part works.",
    order: 2,
    groups: [
      { id: "g1", title: "Group one" },
      { id: "g2", title: "Group two" },
    ],
    parts: [
      {
        id: "alpha",
        title: "Alpha",
        groupId: "g1",
        image: "/ui/promise/alpha.webp",
        pieces: [
          { id: "a1", text: "First done piece", done: true },
          { id: "a2", text: "Second done piece", done: true },
        ],
      },
      {
        id: "beta",
        title: "Beta",
        groupId: "g2",
        image: null,
        pieces: [
          { id: "b1", text: "Done piece", done: true },
          { id: "b2", text: "Still missing", done: false },
        ],
      },
      {
        id: "empty-part",
        title: "Empty",
        groupId: "g2",
        image: null,
        pieces: [],
      },
    ],
    ...overrides,
  };
}

async function startServer(t, homeDir, agents = []) {
  const api = createVibesquadMiddleware(REPO_ROOT, {
    homeDir,
    backend: { listAgents: async () => agents },
    verifyAgent: async ({ id }) => ({ id, team: "vibesquad", lane: "bug-chaser", role: "lead" }),
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test("GET /__vibesquad/timeline-promises contract shape, sorting, ready & working, nothing derived stored", async (t) => {
  const home = makeHome(t);
  const inputWithDerived = makePromise({
    parts: makePromise().parts.map((p) => ({
      ...p,
      ready: true, // must be stripped on save and recomputed on read
      working: [{ agentId: "rn-fake", title: "Fake" }],
    })),
  });
  importTimelinePromise("vibesquad", makePromise({ id: "first", order: 1, title: "First" }), { homeDir: home, now: () => "2026-12-24T10:00:00.000Z" });
  const { file } = importTimelinePromise("vibesquad", inputWithDerived, { homeDir: home, now: () => "2026-12-24T11:00:00.000Z" });

  // Verify derived fields are never stored on disk.
  const rawDisk = JSON.parse(readFileSync(file, "utf8"));
  for (const pr of rawDisk.promises) {
    for (const part of pr.parts) {
      assert.equal("ready" in part, false, "ready must never be stored");
      assert.equal("working" in part, false, "working must never be stored");
    }
  }

  const agents = [
    { id: "rn-run-1", title: "Build beta", status: "running", labels: { team: "vibesquad", part: "demo/beta" } },
    { id: "rn-init-1", title: "Start beta", status: "initializing", labels: { team: "VIBESQUAD", part: "demo/beta" } },
    { id: "rn-idle-1", title: "Idle beta", status: "idle", labels: { team: "vibesquad", part: "demo/beta" } },
    { id: "rn-closed-1", title: "Closed beta", status: "closed", labels: { team: "vibesquad", part: "demo/beta" } },
    { id: "rn-arch-1", title: "Archived beta", status: "running", archivedAt: "2026-12-24T00:00:00Z", labels: { team: "vibesquad", part: "demo/beta" } },
    { id: "rn-other-team", title: "Other team", status: "running", labels: { team: "other", part: "demo/beta" } },
    { id: "rn-title-only", title: "demo/beta Alpha", status: "running", labels: { team: "vibesquad" } },
    { id: "rn-wrong-part", title: "Wrong part", status: "running", labels: { team: "vibesquad", part: "demo/beta-2" } },
  ];

  const base = await startServer(t, home, agents);
  const owner = { "x-vibesquad-token": getLocalToken() };
  const res = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`, { headers: owner });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ["promises"]);
  assert.equal(body.promises.length, 2);
  assert.equal(body.promises[0].id, "first");
  assert.equal(body.promises[1].id, "demo");

  const demo = body.promises[1];
  assert.deepEqual(Object.keys(demo).sort(), ["detail", "groups", "id", "order", "parts", "title", "updatedAt"]);
  assert.equal(demo.updatedAt, "2026-12-24T11:00:00.000Z");
  assert.deepEqual(demo.groups, [{ id: "g1", title: "Group one" }, { id: "g2", title: "Group two" }]);

  const [alpha, beta, emptyPart] = demo.parts;
  assert.deepEqual(Object.keys(alpha).sort(), ["groupId", "id", "image", "pieces", "ready", "title", "working"]);
  assert.equal(alpha.ready, true);
  assert.deepEqual(alpha.working, []);
  assert.equal(alpha.image, "/ui/promise/alpha.webp");

  assert.equal(beta.ready, false);
  assert.equal(beta.image, null);
  assert.deepEqual(beta.working, [
    { agentId: "rn-run-1", title: "Build beta" },
    { agentId: "rn-init-1", title: "Start beta" },
  ]);

  assert.equal(emptyPart.ready, false, "empty pieces list is never ready");
  assert.deepEqual(emptyPart.working, []);

  // Unknown valid team -> { promises: [] }
  const unknownRes = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=no-such-team`, { headers: owner });
  assert.equal(unknownRes.status, 200);
  assert.deepEqual(await unknownRes.json(), { promises: [] });

  // Missing / invalid team -> 400
  const missingRes = await fetch(`${base}${TIMELINE_PROMISES_PATH}`, { headers: owner });
  assert.equal(missingRes.status, 400);
  const badRes = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=${encodeURIComponent("../etc")}`, { headers: owner });
  assert.equal(badRes.status, 400);
});

test("access rule matches existing Timeline read routes (owner only; testers & read-only blocked)", async (t) => {
  const home = makeHome(t);
  importTimelinePromise("vibesquad", makePromise(), { homeDir: home });
  const base = await startServer(t, home, []);

  assert.equal(isGatedRead(TIMELINE_PROMISES_PATH), true);
  assert.equal(agentWriteAllowed(TIMELINE_PROMISES_PATH), false);
  assert.equal(testerRouteAllowed("GET", TIMELINE_PROMISES_PATH), false);
  assert.equal(playtestRouteAllowed("GET", TIMELINE_PROMISES_PATH), false);

  // Read-only tab (no owner token) -> 403 readOnly
  const readOnlyRes = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`);
  assert.equal(readOnlyRes.status, 403);
  assert.equal((await readOnlyRes.json()).readOnly, true);

  // Verified agent -> 403
  const agentRes = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`, {
    headers: { "x-vs-agent-id": "rn-lead", "x-vs-agent-token": "verified" },
  });
  assert.equal(agentRes.status, 403);

  // Non-GET by owner -> 405; by non-owner -> 403
  const owner = { "x-vibesquad-token": getLocalToken() };
  assert.equal((await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`, { method: "POST", headers: owner })).status, 405);
  assert.equal((await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`, { method: "POST" })).status, 403);
});

test("corrupt store file returns 500, never empty list, and is never overwritten", async (t) => {
  const home = makeHome(t);
  const file = timelinePromisesFile("vibesquad", { homeDir: home });
  mkdirSync(path.dirname(file), { recursive: true });
  const broken = "{ not valid json";
  writeFileSync(file, broken, "utf8");

  const base = await startServer(t, home, []);
  const owner = { "x-vibesquad-token": getLocalToken() };
  const res = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`, { headers: owner });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.code, "TIMELINE_PROMISES_CORRUPT");
  assert.equal(readFileSync(file, "utf8"), broken, "corrupt JSON must never be overwritten");

  assert.throws(
    () => importTimelinePromise("vibesquad", makePromise(), { homeDir: home }),
    (e) => e.code === "TIMELINE_PROMISES_CORRUPT",
  );
  assert.equal(readFileSync(file, "utf8"), broken, "corrupt JSON must never be overwritten by import");

  // Valid JSON with wrong shape also fails closed without overwriting.
  const wrongShape = JSON.stringify({ wrong: [] });
  writeFileSync(file, wrongShape, "utf8");
  const res2 = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`, { headers: owner });
  assert.equal(res2.status, 500);
  assert.equal(readFileSync(file, "utf8"), wrongShape, "wrong-shape JSON must never be overwritten");
});

test("validation rejects malformed promises and duplicate/unknown references", () => {
  assert.throws(() => validatePromiseRecord(null), /JSON object/);
  assert.throws(() => validatePromiseRecord(makePromise({ id: "../bad" })), /invalid promise\.id/);
  assert.throws(() => validatePromiseRecord(makePromise({ title: "" })), /promise\.title/);
  assert.throws(() => validatePromiseRecord(makePromise({ order: "1" })), /finite number/);
  assert.throws(() => validatePromiseRecord(makePromise({
    groups: [{ id: "g1", title: "One" }, { id: "g1", title: "Dup" }],
  })), /duplicate group id/);
  assert.throws(() => validatePromiseRecord(makePromise({
    parts: [{ id: "p1", title: "P1", groupId: "missing", image: null, pieces: [] }],
  })), /does not match any group/);
  assert.throws(() => validatePromiseRecord(makePromise({
    parts: [
      { id: "p1", title: "P1", groupId: "g1", image: null, pieces: [] },
      { id: "p1", title: "P1b", groupId: "g1", image: null, pieces: [] },
    ],
  })), /duplicate part id/);
  assert.throws(() => validatePromiseRecord(makePromise({
    parts: [{ id: "p1", title: "P1", groupId: "g1", image: "", pieces: [] }],
  })), /image/);
  assert.throws(() => validatePromiseRecord(makePromise({
    parts: [{ id: "p1", title: "P1", groupId: "g1", image: null, pieces: [{ id: "x", text: "ok", done: "yes" }] }],
  })), /boolean/);
  assert.throws(() => validatePromiseRecord(makePromise({
    parts: [{
      id: "p1", title: "P1", groupId: "g1", image: null,
      pieces: [{ id: "x", text: "a", done: true }, { id: "x", text: "b", done: false }],
    }],
  })), /duplicate piece id/);
  assert.deepEqual(computePartWorking([{ id: "rn-1", title: "a/b", status: "running", labels: { team: "t" } }], "t", "a", "b"), []);
});

test("CLI caller check enforces lead/Overlord/owner and verifies agent token", async (t) => {
  const home = makeHome(t);
  writeFileSync(localTokenPath(home), randomBytes(32).toString("hex") + "\n");
  const teams = JSON.parse(readFileSync(path.join(home, "teams.json"), "utf8")).teams;

  // Owner shell (no agent env + readable local token) -> allowed
  const owner = await assertPromiseCaller("list", "vibesquad", teams, { VIBESQUAD_HOME: home });
  assert.equal(owner.owner, true);

  // Scrubbed shell (no token, no agent env) -> refused
  await assert.rejects(
    assertPromiseCaller("list", "vibesquad", teams, { VIBESQUAD_HOME: home }, { hasOwnerProof: () => false }),
    /no owner proof/,
  );

  // Agent id without token -> refused
  await assert.rejects(
    assertPromiseCaller("import", "vibesquad", teams, { VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-abc" }),
    /no VS_AGENT_TOKEN/,
  );

  // Agent with rejected token -> refused
  await assert.rejects(
    assertPromiseCaller("import", "vibesquad", teams, { VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-abc", VS_AGENT_TOKEN: "bad" }, {
      verify: async () => { throw Object.assign(new Error("bad token"), { status: 403 }); },
    }),
    /token does not match/,
  );

  // Verified worker (even if VS_ROLE=lead is spoofed in env) -> refused on writes, allowed on list/ls (idea-3712)
  for (const writeSub of ["import", "part", "piece", "piece-add"]) {
    await assert.rejects(
      assertPromiseCaller(writeSub, "vibesquad", teams, {
        VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-worker", VS_AGENT_TOKEN: "ok", VS_ROLE: "lead",
      }, {
        verify: async ({ id }) => ({ agent: { id, role: "worker", team: "vibesquad", lane: "bug-chaser" } }),
      }),
      /is a worker/,
    );
  }
  const workerList = await assertPromiseCaller("list", "vibesquad", teams, {
    VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-worker", VS_AGENT_TOKEN: "ok",
  }, {
    verify: async ({ id }) => ({ agent: { id, role: "worker", team: "vibesquad", lane: "bug-chaser" } }),
  });
  assert.equal(workerList.owner, false);
  assert.equal(workerList.role, "worker");
  const workerLs = await assertPromiseCaller("ls", "vibesquad", teams, {
    VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-worker", VS_AGENT_TOKEN: "ok",
  }, {
    verify: async ({ id }) => ({ agent: { id, role: "worker", team: "vibesquad", lane: "bug-chaser" } }),
  });
  assert.equal(workerLs.role, "worker");
  await assert.rejects(
    assertPromiseCaller("list", "other", teams, {
      VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-worker", VS_AGENT_TOKEN: "ok",
    }, {
      verify: async ({ id }) => ({ agent: { id, role: "worker", team: "vibesquad", lane: "bug-chaser" } }),
    }),
    /cross-Squad/,
  );
  await assert.rejects(
    assertPromiseCaller("list", "vibesquad", teams, {
      VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-worker",
    }),
    /no VS_AGENT_TOKEN/,
  );
  await assert.rejects(
    assertPromiseCaller("unknown", "vibesquad", teams, {
      VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-worker", VS_AGENT_TOKEN: "ok",
    }, {
      verify: async ({ id }) => ({ agent: { id, role: "worker", team: "vibesquad", lane: "bug-chaser" } }),
    }),
    /is a worker/,
  );

  // Verified Buddy -> refused on writes, allowed on list
  await assert.rejects(
    assertPromiseCaller("piece-add", "vibesquad", teams, {
      VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-buddy", VS_AGENT_TOKEN: "ok",
    }, {
      verify: async ({ id }) => ({ agent: { id, role: "brainstorm", team: "vibesquad", lane: "bug-chaser" } }),
    }),
    /is a brainstorm/,
  );
  const buddyList = await assertPromiseCaller("list", "vibesquad", teams, {
    VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-buddy", VS_AGENT_TOKEN: "ok",
  }, {
    verify: async ({ id }) => ({ agent: { id, role: "brainstorm", team: "vibesquad", lane: "bug-chaser" } }),
  });
  assert.equal(buddyList.role, "brainstorm");

  // Wrong-Squad lead -> refused
  await assert.rejects(
    assertPromiseCaller("import", "vibesquad", teams, {
      VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-otherlead", VS_AGENT_TOKEN: "ok",
    }, {
      verify: async ({ id }) => ({ agent: { id, role: "lead", team: "other", lane: "other" } }),
    }),
    /cross-Squad/,
  );

  // Same-Squad lane lead -> allowed
  const lead = await assertPromiseCaller("piece", "vibesquad", teams, {
    VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-lead", VS_AGENT_TOKEN: "ok",
  }, {
    verify: async ({ id }) => ({ agent: { id, role: "lead", team: "vibesquad", lane: "bug-chaser" } }),
  });
  assert.equal(lead.owner, false);
  assert.equal(lead.role, "lead");

  // Same-Squad Overlord (hub lead) -> allowed
  const overlord = await assertPromiseCaller("import", "vibesquad", teams, {
    VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-overlord", VS_AGENT_TOKEN: "ok",
  }, {
    verify: async ({ id }) => ({ agent: { id, role: "lead", team: "vibesquad", lane: "vibesquad" } }),
  });
  assert.equal(overlord.owner, false);
});

test("CLI vs promise subcommands round-trip and vs --help lists vs promise", async (t) => {
  assert.ok(KNOWN_VERBS.includes("promise"));
  const helpRun = spawnSync(process.execPath, [path.join(REPO_ROOT, "cli", "vs.mjs"), "--help"], {
    encoding: "utf8",
    env: { ...process.env },
  });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /vs promise list/);
  assert.match(helpRun.stdout, /vs promise import/);
  assert.match(helpRun.stdout, /vs promise piece/);
  assert.match(helpRun.stdout, /vs promise piece-add/);

  const home = makeHome(t);
  writeFileSync(localTokenPath(home), randomBytes(32).toString("hex") + "\n");
  const teams = JSON.parse(readFileSync(path.join(home, "teams.json"), "utf8")).teams;
  const importPath = path.join(home, "demo.json");
  writeFileSync(importPath, JSON.stringify(makePromise(), null, 2));

  const runCli = async (...args) => {
    const flags = parseArgs(["promise", ...args]);
    flags._.shift();
    let stdout = "";
    await commandPromise(flags, { env: { VIBESQUAD_HOME: home }, teams, out: (s) => { stdout += s; } });
    return stdout;
  };

  // import (create), then merge (default)
  const impOut = await runCli("import", importPath, "--team", "vibesquad");
  assert.match(impOut, /imported demo/);
  const impOut2 = await runCli("import", importPath, "--team", "vibesquad");
  assert.match(impOut2, /merged demo .*0 pieces kept/);

  // piece --done / --open
  await runCli("piece", "demo/beta/b2", "--done", "--team", "vibesquad");
  let list = JSON.parse(await runCli("list", "--team", "vibesquad", "--json"));
  assert.equal(list.promises[0].parts.find((p) => p.id === "beta").ready, true);

  await runCli("piece", "demo/beta/b2", "--open", "--team", "vibesquad");
  list = JSON.parse(await runCli("list", "--team", "vibesquad", "--json"));
  assert.equal(list.promises[0].parts.find((p) => p.id === "beta").ready, false);

  // Require exactly one of --done|--open
  await assert.rejects(runCli("piece", "demo/beta/b2", "--team", "vibesquad"), /exactly one of --done or --open/);
  await assert.rejects(runCli("piece", "demo/beta/b2", "--done", "--open", "--team", "vibesquad"), /exactly one of --done or --open/);

  // piece-add generates unique kebab-case ids
  const add1 = await runCli("piece-add", "demo/beta", "Add keyboard shortcut", "--team", "vibesquad", "--json");
  assert.equal(JSON.parse(add1).piece.id, "add-keyboard-shortcut");
  const add2 = await runCli("piece-add", "demo/beta", "Add keyboard shortcut", "--team", "vibesquad", "--json");
  assert.equal(JSON.parse(add2).piece.id, "add-keyboard-shortcut-2");

  // Re-importing the seed keeps done flags and added pieces
  await runCli("piece", "demo/beta/b2", "--done", "--team", "vibesquad");
  const reimportOut = await runCli("import", importPath, "--team", "vibesquad");
  assert.match(reimportOut, /merged demo .*2 pieces kept/);
  list = JSON.parse(await runCli("list", "--team", "vibesquad", "--json"));
  const betaMerged = list.promises[0].parts.find((p) => p.id === "beta");
  assert.equal(betaMerged.pieces.find((pc) => pc.id === "b2").done, true);
  assert.ok(betaMerged.pieces.some((pc) => pc.id === "add-keyboard-shortcut"));
  assert.ok(betaMerged.pieces.some((pc) => pc.id === "add-keyboard-shortcut-2"));

  // --replace drops done flags and added pieces
  const replaceOut = await runCli("import", importPath, "--replace", "--team", "vibesquad");
  assert.match(replaceOut, /replaced demo .*0 pieces kept/);
  list = JSON.parse(await runCli("list", "--team", "vibesquad", "--json"));
  const betaReplaced = list.promises[0].parts.find((p) => p.id === "beta");
  assert.equal(betaReplaced.pieces.find((pc) => pc.id === "b2").done, false);
  assert.equal(betaReplaced.pieces.some((pc) => pc.id === "add-keyboard-shortcut"), false);
  assert.equal(betaReplaced.pieces.length, 2);

  // Unknown ref errors
  assert.throws(() => setTimelinePromisePiece("vibesquad", "demo", "beta", "nope", true, { homeDir: home }), /not found/);
  assert.throws(() => addTimelinePromisePiece("vibesquad", "demo", "nope", "Text", { homeDir: home }), /not found/);

  // Verified worker can run `vs promise list` end-to-end and output carries no secrets, tokens or pairing links
  let workerOut = "";
  const workerFlags = parseArgs(["promise", "list", "--team", "vibesquad", "--json"]);
  workerFlags._.shift();
  await commandPromise(workerFlags, {
    env: { VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-worker", VS_AGENT_TOKEN: "secret-tok" },
    teams,
    agents: [],
    repoDir: null,
    verify: async ({ id }) => ({ agent: { id, role: "worker", team: "vibesquad", lane: "bug-chaser" } }),
    out: (s) => { workerOut += s; },
  });
  assert.equal(JSON.parse(workerOut).promises[0].id, "demo");
  assert.doesNotMatch(workerOut, /secret-tok|localToken|pair\?code|vibesquad:\/\/pair/i);
});

test("spawn label 'part' is not stripped as hook-only or restricted", () => {
  assert.equal(HOOK_ONLY_SPAWN_LABELS.includes("part"), false);
  const toolsSrc = readFileSync(path.join(REPO_ROOT, "server", "mcp", "tools.mjs"), "utf8");
  assert.doesNotMatch(toolsSrc, /delete labels\.part\b|delete labels\["part"\]|delete labels\['part'\]/);
  const runnerSrc = readFileSync(path.join(REPO_ROOT, "runner", "runner.mjs"), "utf8");
  const strippedMatch = runnerSrc.match(/STRIPPED_SPAWN_LABELS\s*=\s*new Set\(\[([^\]]+)\]\)/);
  assert.ok(strippedMatch, "found STRIPPED_SPAWN_LABELS");
  assert.doesNotMatch(strippedMatch[1], /'part'|"part"/);
});

test("docs/promises/vibesquad-ui.json validates and matches the required structure", (t) => {
  const home = makeHome(t);
  const uiFile = path.join(REPO_ROOT, "docs", "promises", "vibesquad-ui.json");
  const raw = JSON.parse(readFileSync(uiFile, "utf8"));
  assert.equal(raw.id, "vibesquad-ui");
  assert.equal(raw.title, "VibeSquad's UI is complete");
  assert.equal(raw.detail, "Every screen is made and you can open it, click around and test it. It doesn't have to be hooked up yet.");

  importTimelinePromise("vibesquad", raw, { homeDir: home });
  const [projected] = listTimelinePromises("vibesquad", { homeDir: home, agents: [] });

  assert.deepEqual(projected.groups.map((g) => g.title), [
    "Around every page",
    "Running the work",
    "Making things",
    "Testing and shipping",
  ]);

  const expectedPartIds = [
    "top-bar-and-rail", "one-chat",
    "home", "decide", "timeline", "feature-page",
    "conference", "wireframe", "blueprint", "darkroom", "gallery", "storybook",
    "try", "usage", "release",
  ];
  assert.deepEqual(projected.parts.map((p) => p.id), expectedPartIds);
  for (const part of projected.parts) {
    assert.equal(part.image, `/ui/promise/${part.id}.webp`);
    assert.ok(part.pieces.length >= 2 && part.pieces.length <= 4, `${part.id} piece count`);
  }

  const readyIds = projected.parts.filter((p) => p.ready).map((p) => p.id);
  const openIds = projected.parts.filter((p) => !p.ready).map((p) => p.id);
  assert.equal(readyIds.length, 9);
  assert.deepEqual(openIds, ["timeline", "feature-page", "wireframe", "blueprint", "gallery", "try"]);

  const tl = projected.parts.find((p) => p.id === "timeline");
  assert.deepEqual(tl.pieces.filter((pc) => pc.done).map((pc) => pc.text), [
    "Rows open to their pieces",
    "Workers show where work is happening",
  ]);
  assert.deepEqual(tl.pieces.filter((pc) => !pc.done).map((pc) => pc.text), [
    "Shows a promise and all its parts",
  ]);
  assert.deepEqual(projected.parts.find((p) => p.id === "try").pieces.filter((pc) => !pc.done).map((pc) => pc.text), [
    "Live tuning",
    "Games that run in their own window",
  ]);

  // No derived fields stored in the committed JSON file.
  for (const part of raw.parts) {
    assert.equal("ready" in part, false);
    assert.equal("working" in part, false);
  }
});

test("M1: image validation rejects unsafe prefixes/traversal and stored bad image triggers corrupt-store 500", async (t) => {
  const badImages = [
    "",
    "   ",
    "https://example.com/a.webp",
    "http://example.com/a.webp",
    "javascript:alert(1)",
    "data:image/png;base64,aaaa",
    "/ui/other/a.webp",
    "/other/promise/a.webp",
    "/ui/promise/../secret.webp",
    "/ui/promise/..",
    "/ui/promise/foo..bar.webp",
    "/ui/promise/sub/a.webp",
    "/ui/promise/a.webp?x=1",
    "/ui/promise/a.webp#hash",
    "/ui/promise/a b.webp",
    "../promise/a.webp",
    42,
    {},
  ];
  for (const img of badImages) {
    assert.throws(
      () => validatePromiseRecord(makePromise({
        parts: [{ id: "p1", title: "P1", groupId: "g1", image: img, pieces: [] }],
      })),
      /image/,
      `expected rejection for image=${JSON.stringify(img)}`,
    );
  }
  const ok = validatePromiseRecord(makePromise({
    parts: [
      { id: "p1", title: "P1", groupId: "g1", image: "/ui/promise/top-bar_1.2.webp", pieces: [] },
      { id: "p2", title: "P2", groupId: "g1", image: null, pieces: [] },
    ],
  }));
  assert.equal(ok.parts[0].image, "/ui/promise/top-bar_1.2.webp");
  assert.equal(ok.parts[1].image, null);

  // Already-stored bad image follows TIMELINE_PROMISES_CORRUPT (500) and is never overwritten.
  const home = makeHome(t);
  const file = timelinePromisesFile("vibesquad", { homeDir: home });
  mkdirSync(path.dirname(file), { recursive: true });
  const poisoned = JSON.stringify({
    promises: [{
      ...makePromise({
        parts: [{ id: "alpha", title: "Alpha", groupId: "g1", image: "javascript:alert(1)", pieces: [] }],
      }),
      updatedAt: "2026-12-24T10:00:00.000Z",
    }],
  });
  writeFileSync(file, poisoned, "utf8");

  const base = await startServer(t, home, []);
  const owner = { "x-vibesquad-token": getLocalToken() };
  const res = await fetch(`${base}${TIMELINE_PROMISES_PATH}?team=vibesquad`, { headers: owner });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).code, "TIMELINE_PROMISES_CORRUPT");
  assert.equal(readFileSync(file, "utf8"), poisoned, "corrupt stored image must never be overwritten");
  assert.throws(
    () => importTimelinePromise("vibesquad", makePromise(), { homeDir: home }),
    (e) => e.code === "TIMELINE_PROMISES_CORRUPT",
  );
  assert.equal(readFileSync(file, "utf8"), poisoned);
});

test("M2: merge preserves done flags, stored groups/parts/pieces, applies import metadata, no duplicates; --replace drops them", (t) => {
  const home = makeHome(t);
  const stored = makePromise({
    title: "Old title",
    detail: "Old detail",
    order: 9,
    groups: [
      { id: "g1", title: "Old G1" },
      { id: "g-stored", title: "Stored-only group" },
    ],
    parts: [
      {
        id: "alpha",
        title: "Old Alpha",
        groupId: "g1",
        image: "/ui/promise/old-alpha.webp",
        pieces: [
          { id: "a1", text: "Old a1", done: true },
          { id: "a2", text: "Old a2", done: false },
          { id: "a-extra", text: "Added later", done: true },
        ],
      },
      {
        id: "stored-part",
        title: "Stored-only part",
        groupId: "g-stored",
        image: "/ui/promise/stored-part.webp",
        pieces: [
          { id: "s1", text: "Stored piece 1", done: false },
          { id: "s2", text: "Stored piece 2", done: true },
        ],
      },
    ],
  });
  const first = importTimelinePromise("vibesquad", stored, { homeDir: home, now: () => "2026-12-24T10:00:00.000Z" });
  assert.equal(first.merged, false);
  assert.equal(first.replaced, false);
  assert.equal(first.keptPieces, 0);

  const updated = makePromise({
    title: "New title",
    detail: "New detail",
    order: 1,
    groups: [
      { id: "g1", title: "New G1" },
      { id: "g2", title: "New G2" },
    ],
    parts: [
      {
        id: "alpha",
        title: "New Alpha",
        groupId: "g2",
        image: "/ui/promise/new-alpha.webp",
        pieces: [
          { id: "a1", text: "New a1", done: false }, // stored true must win
          { id: "a2", text: "New a2", done: true },  // imported true must win
          { id: "a3", text: "New a3", done: false },
        ],
      },
    ],
  });

  const mergedRes = importTimelinePromise("vibesquad", updated, { homeDir: home, now: () => "2026-12-24T11:00:00.000Z" });
  assert.equal(mergedRes.merged, true);
  assert.equal(mergedRes.replaced, false);
  assert.equal(mergedRes.keptPieces, 3); // a-extra + s1 + s2

  const p = mergedRes.promise;
  assert.equal(p.title, "New title");
  assert.equal(p.detail, "New detail");
  assert.equal(p.order, 1);
  assert.equal(p.updatedAt, "2026-12-24T11:00:00.000Z");
  assert.deepEqual(p.groups, [
    { id: "g1", title: "New G1" },
    { id: "g2", title: "New G2" },
    { id: "g-stored", title: "Stored-only group" },
  ]);
  assert.deepEqual(p.parts.map((pt) => pt.id), ["alpha", "stored-part"]);

  const alpha = p.parts.find((pt) => pt.id === "alpha");
  assert.equal(alpha.title, "New Alpha");
  assert.equal(alpha.groupId, "g2");
  assert.equal(alpha.image, "/ui/promise/new-alpha.webp");
  assert.deepEqual(alpha.pieces, [
    { id: "a1", text: "New a1", done: true },
    { id: "a2", text: "New a2", done: true },
    { id: "a3", text: "New a3", done: false },
    { id: "a-extra", text: "Added later", done: true },
  ]);
  assert.equal(new Set(alpha.pieces.map((pc) => pc.id)).size, alpha.pieces.length, "no duplicate pieces");

  const storedPart = p.parts.find((pt) => pt.id === "stored-part");
  assert.deepEqual(storedPart.pieces, [
    { id: "s1", text: "Stored piece 1", done: false },
    { id: "s2", text: "Stored piece 2", done: true },
  ]);

  // Replace drops everything not in the import and resets done flags.
  const replacedRes = importTimelinePromise("vibesquad", updated, {
    homeDir: home,
    replace: true,
    now: () => "2026-12-24T12:00:00.000Z",
  });
  assert.equal(replacedRes.replaced, true);
  assert.equal(replacedRes.merged, false);
  assert.equal(replacedRes.keptPieces, 0);
  assert.deepEqual(replacedRes.promise.groups.map((g) => g.id), ["g1", "g2"]);
  assert.deepEqual(replacedRes.promise.parts.map((pt) => pt.id), ["alpha"]);
  assert.deepEqual(replacedRes.promise.parts[0].pieces, [
    { id: "a1", text: "New a1", done: false },
    { id: "a2", text: "New a2", done: true },
    { id: "a3", text: "New a3", done: false },
  ]);
});

test("L1: listTimelinePromises iterates the agent roster once per request across multiple promises and parts", (t) => {
  const home = makeHome(t);
  importTimelinePromise("vibesquad", makePromise({ id: "p1", order: 1 }), { homeDir: home });
  importTimelinePromise("vibesquad", makePromise({ id: "p2", order: 2 }), { homeDir: home });
  const rawAgents = [
    { id: "rn-1", title: "Work alpha", status: "running", labels: { team: "vibesquad", part: "p1/alpha" } },
    { id: "rn-2", title: "Work beta", status: "running", labels: { team: "vibesquad", part: "p2/beta" } },
  ];
  let iteratorCalls = 0;
  let elementReads = 0;
  const spyAgents = new Proxy(rawAgents, {
    get(target, prop, receiver) {
      if (prop === Symbol.iterator) {
        iteratorCalls++;
        return () => {
          let i = 0;
          return {
            next() {
              if (i >= target.length) return { done: true, value: undefined };
              elementReads++;
              return { done: false, value: target[i++] };
            },
          };
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const list = listTimelinePromises("vibesquad", { homeDir: home, agents: spyAgents });
  assert.equal(list.length, 2);
  assert.equal(iteratorCalls, 1, "roster must be iterated exactly once per request");
  assert.equal(elementReads, rawAgents.length, "each agent must be visited exactly once per request");
  assert.deepEqual(list[0].parts.find((p) => p.id === "alpha").working, [{ agentId: "rn-1", title: "Work alpha" }]);
  assert.deepEqual(list[1].parts.find((p) => p.id === "beta").working, [{ agentId: "rn-2", title: "Work beta" }]);
});

test("L2: symlink store file is rejected before read or write", (t) => {
  const home = makeHome(t);
  const storeDir = path.join(home, "timeline-promises");
  mkdirSync(storeDir, { recursive: true });
  const target = path.join(home, "target.json");
  writeFileSync(target, JSON.stringify({ promises: [] }), "utf8");
  const link = path.join(storeDir, "vibesquad.json");
  try {
    symlinkSync(target, link);
  } catch (e) {
    if (e?.code === "EPERM" || e?.code === "EACCES") t.skip("symlinks unavailable");
    throw e;
  }
  assert.throws(
    () => listTimelinePromises("vibesquad", { homeDir: home }),
    (e) => e.code === "INVALID_STORE_PATH",
  );
  assert.throws(
    () => importTimelinePromise("vibesquad", makePromise(), { homeDir: home }),
    (e) => e.code === "INVALID_STORE_PATH",
  );
  assert.equal(readFileSync(target, "utf8"), JSON.stringify({ promises: [] }));
});

test("idea-3679: re-import carries done across parts by piece id and drops the old copy", (t) => {
  const home = makeHome(t);
  const initial = makePromise({
    parts: [
      {
        id: "alpha",
        title: "Alpha",
        groupId: "g1",
        image: null,
        pieces: [
          { id: "shared", text: "Shared in alpha", done: true },
          { id: "moved-to-beta", text: "Old alpha text", done: true },
          { id: "alpha-only", text: "Stays in alpha", done: false },
        ],
      },
      {
        id: "beta",
        title: "Beta",
        groupId: "g2",
        image: null,
        pieces: [
          { id: "shared", text: "Shared in beta", done: false },
          { id: "b1", text: "Beta piece", done: false },
        ],
      },
      {
        id: "stored-only",
        title: "Stored only",
        groupId: "g2",
        image: null,
        pieces: [
          { id: "moved-to-gamma", text: "Old stored text", done: true },
          { id: "still-stored", text: "Remains in stored part", done: true },
        ],
      },
    ],
  });
  importTimelinePromise("vibesquad", initial, { homeDir: home, now: () => "2026-12-24T10:00:00.000Z" });

  const reimport = makePromise({
    parts: [
      {
        id: "alpha",
        title: "Alpha",
        groupId: "g1",
        image: null,
        pieces: [
          { id: "shared", text: "Shared in alpha updated", done: false },
        ],
      },
      {
        id: "beta",
        title: "Beta",
        groupId: "g2",
        image: null,
        pieces: [
          { id: "shared", text: "Shared in beta updated", done: false },
          { id: "b1", text: "Beta piece", done: false },
          { id: "moved-to-beta", text: "New beta text", done: false },
        ],
      },
      {
        id: "gamma",
        title: "Gamma",
        groupId: "g2",
        image: null,
        pieces: [
          { id: "moved-to-gamma", text: "Moved to gamma", done: false },
        ],
      },
    ],
  });

  const res = importTimelinePromise("vibesquad", reimport, { homeDir: home, now: () => "2026-12-24T11:00:00.000Z" });
  assert.equal(res.merged, true);
  assert.equal(res.keptPieces, 2); // alpha-only + still-stored (moved copies are dropped, not counted as kept)

  const byPart = Object.fromEntries(res.promise.parts.map((pt) => [pt.id, pt]));
  assert.deepEqual(byPart.alpha.pieces, [
    { id: "shared", text: "Shared in alpha updated", done: true },
    { id: "alpha-only", text: "Stays in alpha", done: false },
  ]);
  assert.deepEqual(byPart.beta.pieces, [
    { id: "shared", text: "Shared in beta updated", done: false },
    { id: "b1", text: "Beta piece", done: false },
    { id: "moved-to-beta", text: "New beta text", done: true },
  ]);
  assert.deepEqual(byPart.gamma.pieces, [
    { id: "moved-to-gamma", text: "Moved to gamma", done: true },
  ]);
  assert.deepEqual(byPart["stored-only"].pieces, [
    { id: "still-stored", text: "Remains in stored part", done: true },
  ]);

  // Verify moved piece ids appear exactly once across the entire promise.
  const occurrences = (id) => res.promise.parts.flatMap((pt) => pt.pieces.filter((pc) => pc.id === id));
  assert.equal(occurrences("moved-to-beta").length, 1);
  assert.equal(occurrences("moved-to-gamma").length, 1);
});

function readWebpSize(buf, label) {
  assert.ok(buf.length >= 30, `${label}: too short to be a WebP image`);
  assert.equal(buf.toString("ascii", 0, 4), "RIFF", `${label}: missing RIFF header`);
  assert.equal(buf.toString("ascii", 8, 12), "WEBP", `${label}: missing WEBP signature`);
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8X") {
    const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { w, h };
  }
  if (chunk === "VP8L") {
    assert.equal(buf[20], 0x2f, `${label}: bad VP8L signature`);
    const bits = buf.readUInt32LE(21);
    return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8 ") {
    assert.ok(buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a, `${label}: bad VP8 start code`);
    return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
  }
  assert.fail(`${label}: unsupported WebP chunk ${chunk}`);
}

test("all 15 promise part pictures exist and are 1600x900 (16:9)", () => {
  const uiFile = path.join(REPO_ROOT, "docs", "promises", "vibesquad-ui.json");
  const raw = JSON.parse(readFileSync(uiFile, "utf8"));
  assert.equal(raw.parts.length, 15);
  for (const part of raw.parts) {
    assert.ok(part.image?.startsWith("/ui/promise/"), `${part.id}: unexpected image path ${part.image}`);
    const file = path.join(REPO_ROOT, "public", part.image);
    const buf = readFileSync(file);
    const { w, h } = readWebpSize(buf, part.image);
    assert.equal(w, 1600, `${part.image}: expected width 1600, got ${w}`);
    assert.equal(h, 900, `${part.image}: expected height 900, got ${h}`);
    assert.equal(w * 9, h * 16, `${part.image}: expected exact 16:9 ratio, got ${w}x${h}`);
  }
});

function rawGet(baseUrl, requestPath) {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: requestPath, method: "GET" }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("capture-promise-pictures static server refuses traversal, null bytes, backslashes, and escaping symlinks", async (t) => {
  const root = mkdtempSync(path.join(TEST_TMP_ROOT, "cap-srv-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const publicDir = path.join(root, "public");
  const promiseDir = path.join(publicDir, "ui", "promise");
  const distDir = path.join(root, "dist");
  const outsideDir = path.join(root, "outside");
  mkdirSync(promiseDir, { recursive: true });
  mkdirSync(path.join(distDir, "assets"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(path.join(outsideDir, "secret.txt"), "TOP-SECRET");
  writeFileSync(path.join(outsideDir, "secret.webp"), "SECRET-WEBP");
  writeFileSync(path.join(promiseDir, "ok.webp"), "OK-WEBP");
  writeFileSync(path.join(distDir, "index.html"), "<html>OK-INDEX</html>");
  writeFileSync(path.join(distDir, "assets", "app.js"), "console.log('ok');");

  // Symlinks escaping public/ and dist/
  symlinkSync(path.join(outsideDir, "secret.webp"), path.join(promiseDir, "escape.webp"));
  symlinkSync(outsideDir, path.join(promiseDir, "escape-dir"));
  symlinkSync(path.join(outsideDir, "secret.txt"), path.join(distDir, "escape.txt"));
  symlinkSync(outsideDir, path.join(distDir, "escape-dir"));
  symlinkSync(path.join(outsideDir, "missing.txt"), path.join(distDir, "dangling.txt"));

  const srv = await serveDistWithPromiseWebp({ publicDir, distDir });
  t.after(() => srv.close());

  // Valid requests work
  const okIndex = await rawGet(srv.baseUrl, "/");
  assert.equal(okIndex.status, 200);
  assert.equal(okIndex.body, "<html>OK-INDEX</html>");

  const okAsset = await rawGet(srv.baseUrl, "/assets/app.js");
  assert.equal(okAsset.status, 200);
  assert.equal(okAsset.body, "console.log('ok');");

  const okWebp = await rawGet(srv.baseUrl, "/ui/promise/ok.webp");
  assert.equal(okWebp.status, 200);
  assert.equal(okWebp.body, "OK-WEBP");

  // Traversal, encoding, null-byte, backslash, and escaping-symlink requests must fail closed
  const badPaths = [
    "/../outside/secret.txt",
    "/assets/../../outside/secret.txt",
    "/ui/promise/../../../outside/secret.webp",
    "/%2e%2e/outside/secret.txt",
    "/ui/promise/%2e%2e/%2e%2e/%2e%2e/outside/secret.webp",
    "/assets/app.js%00.html",
    "/ui/promise/ok.webp%00.webp",
    "/..\\outside\\secret.txt",
    "/%5coutside%5csecret.txt",
    "/ui/promise/escape.webp",
    "/ui/promise/escape-dir/secret.webp",
    "/ui/promise/escape-dir/nonexistent.webp",
    "/escape.txt",
    "/escape-dir/secret.txt",
    "/escape-dir/nonexistent.txt",
    "/dangling.txt",
  ];
  for (const p of badPaths) {
    const res = await rawGet(srv.baseUrl, p);
    assert.ok(res.status === 403 || res.status === 404, `${p}: expected 403 or 404, got ${res.status}`);
    assert.ok(!res.body.includes("TOP-SECRET"), `${p}: leaked outside secret`);
    assert.ok(!res.body.includes("SECRET-WEBP"), `${p}: leaked outside webp`);
  }

  // Malformed percent-encoding returns 400 (never crashes server)
  const badEnc = await rawGet(srv.baseUrl, "/%E0%A4%A");
  assert.equal(badEnc.status, 400);
});
