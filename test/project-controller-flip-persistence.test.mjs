// Project controller flip persistence: saveController through real /api/teams PATCH + teams.json,
// surviving refresh/reload, competing writes (stale revision 409 retry, concurrent saveTeams PUT,
// follow-up GET failure), and undo back to Classic.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getLocalToken } from "../server/auth.mjs";
import { patchTeamsRegistryAsync, teamsRevision, writeTeamsRegistryAsync } from "../server/teams-file.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

const TEAMS_URL = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "teams.ts")).href;

async function startServer(t, initialTeams) {
  const homeDir = mkdtempSync(join(tmpdir(), "vs-project-flip-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  const oldTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_HOME = homeDir;
  delete process.env.VIBESQUAD_TEAMS_FILE;
  const teamsFile = join(homeDir, "teams.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: initialTeams }, null, 2) + "\n", "utf8");
  const token = getLocalToken();
  const requests = [];
  const mw = createVibesquadMiddleware(homeDir, { homeDir });
  const server = createServer((req, res) => {
    if (req.url === "/api/teams") requests.push(req.method);
    mw(req, res, () => {
      res.statusCode = 404;
      res.end("not found");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => {
    server.close();
    if (oldHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = oldHome;
    if (oldTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = oldTeamsFile;
    rmSync(homeDir, { recursive: true, force: true });
  });
  const readDisk = () => JSON.parse(readFileSync(teamsFile, "utf8"));
  return { homeDir, teamsFile, token, baseUrl, requests, readDisk };
}

async function runClient(baseUrl, token, body, storageSeed = {}) {
  const script = `
    const store = new Map(Object.entries(${JSON.stringify(storageSeed)}));
    globalThis.localStorage = {
      getItem: (k) => store.has(k) ? store.get(k) : null,
      setItem: (k, v) => void store.set(k, String(v)),
      removeItem: (k) => void store.delete(k),
    };
    globalThis.location = { search: "", pathname: "/", hash: "", origin: ${JSON.stringify(baseUrl)} };
    globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, location: globalThis.location };
    globalThis.document = { hidden: false, visibilityState: "visible", addEventListener() {}, documentElement: { dataset: {}, style: { setProperty() {} } } };
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = (...a) => { const t = realSetInterval(...a); t.unref?.(); return t; };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, init = {}) => {
      const url = typeof input === "string" && input.startsWith("/") ? ${JSON.stringify(baseUrl)} + input : input;
      const headers = new Headers(init.headers || {});
      headers.set("x-vibesquad-token", ${JSON.stringify(token)});
      headers.set("origin", ${JSON.stringify(baseUrl)});
      return realFetch(url, { ...init, headers });
    };
    const teamsMod = await import(${JSON.stringify(TEAMS_URL)});
    const result = await (async () => {
      ${body}
    })();
    console.log(JSON.stringify({ result, storage: Object.fromEntries(store) }));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, stderr || stdout);
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

test("project Flip to One Chat persists through refresh and reload without converting lanes, and preserves undo", async t => {
  const { baseUrl, token, readDisk, teamsFile } = await startServer(t, [
    {
      id: "vibesquad",
      name: "VibeSquad",
      color: "#fff",
      paths: [],
      lanes: [
        { id: "vibesquad", name: "VibeSquad", hub: true },
        { id: "ui-bois", name: "UI Bois" },
      ],
    },
  ]);

  // 1. Owner clicks Flip project to One Chat; survives refreshTeams().
  const flipped = await runClient(baseUrl, token, `
    await teamsMod.refreshTeams();
    await teamsMod.saveController("vibesquad", undefined, "one-chat");
    const afterFlip = teamsMod.snapshotTeams();
    await teamsMod.refreshTeams();
    const afterRefresh = teamsMod.snapshotTeams();
    return {
      afterFlipController: afterFlip.teams[0].controller,
      afterFlipRev: afterFlip.revision,
      afterRefreshController: afterRefresh.teams[0].controller,
      afterRefreshRev: afterRefresh.revision,
    };
  `);
  assert.equal(flipped.result.afterFlipController, "one-chat");
  assert.equal(flipped.result.afterRefreshController, "one-chat");
  assert.equal(flipped.result.afterFlipRev, teamsRevision(teamsFile));

  // Verify disk: one project controller write, no lane overrides added.
  const diskAfterFlip = readDisk();
  assert.equal(diskAfterFlip.teams[0].controller, "one-chat");
  assert.deepEqual(diskAfterFlip.teams[0].lanes.map(l => l.controller), [undefined, undefined]);

  // 2. Simulate full browser reload with persisted localStorage cache + fresh GET.
  const reloaded = await runClient(baseUrl, token, `
    const firstPaint = teamsMod.getTeams()[0].controller;
    await teamsMod.refreshTeams();
    const afterGet = teamsMod.getTeams()[0].controller;
    // 3. Undo: Flip back to Classic.
    await teamsMod.saveController("vibesquad", undefined, "classic");
    const afterUndo = teamsMod.getTeams()[0].controller;
    await teamsMod.refreshTeams();
    return { firstPaint, afterGet, afterUndo, afterUndoRefresh: teamsMod.getTeams()[0].controller };
  `, flipped.storage);

  assert.equal(reloaded.result.firstPaint, "one-chat");
  assert.equal(reloaded.result.afterGet, "one-chat");
  assert.equal(reloaded.result.afterUndo, "classic");
  assert.equal(reloaded.result.afterUndoRefresh, "classic");
  assert.equal(readDisk().teams[0].controller, "classic");
});

test("saveController recovers from stale revision caused by a competing unrelated write", async t => {
  const { homeDir, baseUrl, token, readDisk, teamsFile } = await startServer(t, [
    {
      id: "vibesquad",
      name: "VibeSquad",
      color: "#fff",
      paths: [],
      lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true }],
    },
  ]);

  // Capture initial revision in client, then mutate teams.json on disk before client PATCH lands.
  const initialRev = teamsRevision(teamsFile);
  const cur = readDisk();
  cur.teams[0].lanes.push({ id: "competing-lane", name: "Competing Lane" });
  const writeRes = await writeTeamsRegistryAsync({ teams: cur.teams, revision: initialRev }, homeDir);
  assert.equal(writeRes.status, 200);
  const competingRev = teamsRevision(teamsFile);
  assert.notEqual(competingRev, initialRev);

  // Client starts with stale initialRev (intercept first GET to return pre-competing snapshot),
  // then clicks Flip project to One Chat -> first PATCH gets 409, auto-retries with competingRev -> 200.
  const run = await runClient(baseUrl, token, `
    const origFetch = globalThis.fetch;
    let firstGet = true;
    const patchStatuses = [];
    globalThis.fetch = async (input, init = {}) => {
      if (String(input).includes("/api/teams") && (!init.method || init.method === "GET") && firstGet) {
        firstGet = false;
        return new Response(JSON.stringify({
          revision: ${JSON.stringify(initialRev)},
          teams: [{ id: "vibesquad", name: "VibeSquad", color: "#fff", paths: [], lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true }] }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const res = await origFetch(input, init);
      if (String(input).includes("/api/teams") && init.method === "PATCH") patchStatuses.push(res.status);
      return res;
    };
    await teamsMod.refreshTeams();
    await teamsMod.saveController("vibesquad", undefined, "one-chat");
    return {
      patchStatuses,
      controller: teamsMod.getTeams()[0].controller,
      laneIds: teamsMod.getTeams()[0].lanes.map(l => l.id),
      revision: teamsMod.snapshotTeams().revision,
    };
  `);

  assert.deepEqual(run.result.patchStatuses, [409, 200]);
  assert.equal(run.result.controller, "one-chat");
  assert.deepEqual(run.result.laneIds, ["vibesquad", "competing-lane"]);
  assert.equal(run.result.revision, teamsRevision(teamsFile));
  const disk = readDisk();
  assert.equal(disk.teams[0].controller, "one-chat");
  assert.deepEqual(disk.teams[0].lanes.map(l => l.id), ["vibesquad", "competing-lane"]);
});

test("concurrent saveTeams PUT and saveController PATCH preserve both edits without clobbering controller", async t => {
  const { baseUrl, token, readDisk, teamsFile } = await startServer(t, [
    {
      id: "vibesquad",
      name: "VibeSquad",
      color: "#fff",
      paths: [],
      lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true }],
    },
  ]);

  const run = await runClient(baseUrl, token, `
    await teamsMod.refreshTeams();
    const [flipRes, saveRes] = await Promise.all([
      teamsMod.saveController("vibesquad", undefined, "one-chat").then(() => ({ ok: true })),
      teamsMod.saveTeams((cur) => cur.map(t => t.id === "vibesquad" ? { ...t, vibeMode: true } : t)),
    ]);
    await teamsMod.refreshTeams();
    return {
      flipRes,
      saveRes,
      controller: teamsMod.getTeams()[0].controller,
      vibeMode: teamsMod.getTeams()[0].vibeMode,
      revision: teamsMod.snapshotTeams().revision,
    };
  `);

  assert.equal(run.result.flipRes.ok, true);
  assert.equal(run.result.saveRes.disk, true);
  assert.equal(run.result.controller, "one-chat");
  assert.equal(run.result.vibeMode, true);
  assert.equal(run.result.revision, teamsRevision(teamsFile));
  const disk = readDisk();
  assert.equal(disk.teams[0].controller, "one-chat");
  assert.equal(disk.teams[0].vibeMode, true);
});

test("saveController adopts committed 200 PATCH body even if a follow-up GET would fail", async t => {
  const { baseUrl, token, teamsFile } = await startServer(t, [
    {
      id: "vibesquad",
      name: "VibeSquad",
      color: "#fff",
      paths: [],
      lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true }],
    },
  ]);

  const run = await runClient(baseUrl, token, `
    await teamsMod.refreshTeams();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      if (String(input).includes("/api/teams") && (!init.method || init.method === "GET")) {
        return new Response(JSON.stringify({ error: "transient GET failure" }), { status: 503 });
      }
      return origFetch(input, init);
    };
    await teamsMod.saveController("vibesquad", undefined, "one-chat");
    return {
      controller: teamsMod.getTeams()[0].controller,
      revision: teamsMod.snapshotTeams().revision,
    };
  `);

  assert.equal(run.result.controller, "one-chat");
  assert.equal(run.result.revision, teamsRevision(teamsFile));
});

test("patchTeamsRegistryAsync with fileOverride returns the override file revision", async t => {
  const dir = mkdtempSync(join(tmpdir(), "vs-override-rev-"));
  const defaultFile = join(dir, "default-teams.json");
  const overrideFile = join(dir, "override-teams.json");
  writeFileSync(defaultFile, JSON.stringify({ teams: [{ id: "other", lanes: [] }] }) + "\n", "utf8");
  writeFileSync(overrideFile, JSON.stringify({ teams: [{ id: "vibesquad", lanes: [{ id: "vibesquad" }] }] }) + "\n", "utf8");
  const oldTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_TEAMS_FILE = defaultFile;
  t.after(() => {
    if (oldTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = oldTeamsFile;
    rmSync(dir, { recursive: true, force: true });
  });

  const res = await patchTeamsRegistryAsync(
    { op: "setProjectController", teamId: "vibesquad", controller: "one-chat", revision: teamsRevision(overrideFile) },
    dir,
    overrideFile,
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.revision, teamsRevision(overrideFile));
  assert.notEqual(res.body.revision, teamsRevision(defaultFile));
});
