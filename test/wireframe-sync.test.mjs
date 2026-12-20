// Pure client sync + wireframeApi tests: migrate, server-wins, conflict (keep both + toast), offline, debounce.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { transformSync } from "rolldown/utils";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const dir = mkdtempSync(path.join(tmpRoot, "wf-sync-"));
const compile = (name, srcPath) => {
  let code = transformSync(`${name}.ts`, readFileSync(srcPath, "utf8"), { lang: "ts" }).code;
  for (const n of ["wireframeGrid", "wireframeSamples", "wireframeStationLogic", "wireframeApi"]) {
    code = code.replace(new RegExp(`from "\\./${n}(?:\\.ts)?"`, "g"), `from "./${n}.mjs"`);
  }
  writeFileSync(path.join(dir, `${name}.mjs`), code);
};
compile("wireframeGrid", fileURLToPath(new URL("../server/wireframe-grid.ts", import.meta.url)));
compile("wireframeSamples", fileURLToPath(new URL("../src/wireframeSamples.ts", import.meta.url)));
compile("wireframeStationLogic", fileURLToPath(new URL("../src/wireframeStationLogic.ts", import.meta.url)));
compile("wireframeApi", fileURLToPath(new URL("../src/wireframeApi.ts", import.meta.url)));
const L = await import(pathToFileURL(path.join(dir, "wireframeStationLogic.mjs")).href);
const Api = await import(pathToFileURL(path.join(dir, "wireframeApi.mjs")).href);
rmSync(dir, { recursive: true, force: true });

const mem = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, v), m };
};

const rec = (data, version = 1, etag = `w${version}-aaaaaaaaaaaa`) => ({
  screenId: "settings",
  version,
  etag,
  updatedAt: "2026-12-20T00:00:00.000Z",
  data,
});

const edited = (title) => {
  const d = L.sampleData("settings");
  d.boxes[0] = { ...d.boxes[0], title };
  return d;
};

test("syncChipText maps states honestly", () => {
  assert.equal(L.syncChipText("synced"), "Synced");
  assert.equal(L.syncChipText("local-only"), "Saved here only");
  assert.equal(L.syncChipText("syncing"), "Syncing…");
});

test("load: server copy wins over localStorage and refreshes local cache", async () => {
  const store = mem();
  const local = edited("Local Old");
  const remote = edited("Server New");
  L.saveScreen("p1", "settings", local, store);

  const statuses = [];
  const applied = [];
  const puts = [];
  const sync = L.createScreenSync({
    project: "p1",
    screenId: "settings",
    initialData: local,
    store,
    api: {
      getWireframe: async () => rec(remote, 3),
      putWireframe: async (...a) => { puts.push(a); return rec(remote, 4); },
    },
    onData: (d, t) => applied.push({ d, t }),
    onStatus: (s) => statuses.push(s),
  });

  await sync.start();
  assert.equal(puts.length, 0, "never overwrites server copy on load");
  assert.equal(applied.length, 1);
  assert.equal(applied[0].d.boxes[0].title, "Server New");
  assert.equal(applied[0].t, undefined);
  assert.equal(L.loadScreen("p1", "settings", store).boxes[0].title, "Server New");
  assert.equal(statuses.at(-1), "synced");
  sync.dispose();
});

test("migrate: local-only data uploads on first load with expectedVersion 0", async () => {
  const store = mem();
  const local = edited("Local Only");
  L.saveScreen("p1", "settings", local, store);

  const puts = [];
  const statuses = [];
  const sync = L.createScreenSync({
    project: "p1",
    screenId: "settings",
    initialData: local,
    store,
    api: {
      getWireframe: async () => null,
      putWireframe: async (p, s, d, o) => { puts.push({ p, s, d, o }); return rec(d, 1); },
    },
    onData: () => {},
    onStatus: (s) => statuses.push(s),
  });

  await sync.start();
  assert.equal(puts.length, 1);
  assert.equal(puts[0].o.expectedVersion, 0);
  assert.equal(puts[0].d.boxes[0].title, "Local Only");
  assert.equal(statuses.at(-1), "synced");
  sync.dispose();
});

test("migrate race: 409 CONFLICT keeps both copies and shows toast, never overwrites server", async () => {
  const store = mem();
  const local = edited("Phone Draft");
  const remote = edited("Desktop Newer");
  L.saveScreen("p1", "settings", local, store);

  const applied = [];
  const statuses = [];
  const sync = L.createScreenSync({
    project: "p1",
    screenId: "settings",
    initialData: local,
    store,
    api: {
      getWireframe: async () => null,
      putWireframe: async () => { throw new Api.WireframeConflictError("conflict", rec(remote, 1)); },
    },
    onData: (d, t) => applied.push({ d, t }),
    onStatus: (s) => statuses.push(s),
  });

  await sync.start();
  assert.equal(applied.length, 1);
  assert.equal(applied[0].t, L.CONFLICT_TOAST);
  assert.equal(applied[0].d.boxes[0].title, "Phone Draft", "owner's local layout stays active");
  assert.equal(applied[0].d.versions.length, 1, "server layout preserved in Versions");
  assert.equal(applied[0].d.versions[0].label, "From another device");
  assert.equal(applied[0].d.versions[0].boxes[0].title, "Desktop Newer");
  assert.equal(L.loadScreen("p1", "settings", store).versions.length, 1, "merged copy cached locally");
  assert.equal(statuses.at(-1), "local-only");
  sync.dispose();
});

test("unmodified sample with no localStorage and 404 server does not upload", async () => {
  const store = mem();
  const puts = [];
  const statuses = [];
  const sync = L.createScreenSync({
    project: "p1",
    screenId: "settings",
    initialData: L.sampleData("settings"),
    store,
    api: {
      getWireframe: async () => null,
      putWireframe: async (...a) => { puts.push(a); return rec(L.sampleData("settings"), 1); },
    },
    onData: () => {},
    onStatus: (s) => statuses.push(s),
  });

  await sync.start();
  assert.equal(puts.length, 0);
  assert.equal(statuses.at(-1), "synced");
  sync.dispose();
});

test("save: writes local immediately, debounces PUT, and handles conflict + recovery", async () => {
  const store = mem();
  const base = L.sampleData("settings");
  let serverVer = 1;
  let serverData = base;
  const puts = [];
  const applied = [];
  const statuses = [];
  let forceConflict = false;

  const sync = L.createScreenSync({
    project: "p1",
    screenId: "settings",
    initialData: base,
    store,
    debounceMs: 20,
    api: {
      getWireframe: async () => rec(serverData, serverVer),
      putWireframe: async (_p, _s, d, o) => {
        puts.push({ d, o });
        if (forceConflict) {
          forceConflict = false;
          serverVer = 5;
          serverData = edited("Other PC");
          throw new Api.WireframeConflictError("stale", rec(serverData, serverVer));
        }
        serverVer += 1;
        serverData = d;
        return rec(d, serverVer);
      },
    },
    onData: (d, t) => applied.push({ d, t }),
    onStatus: (s) => statuses.push(s),
  });

  await sync.start();
  const e1 = edited("Edit 1");
  const e2 = edited("Edit 2");
  sync.save(e1);
  assert.equal(L.loadScreen("p1", "settings", store).boxes[0].title, "Edit 1", "written to localStorage immediately");
  sync.save(e2);
  assert.equal(L.loadScreen("p1", "settings", store).boxes[0].title, "Edit 2");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(puts.length, 1, "rapid edits coalesced into one debounced PUT");
  assert.equal(puts[0].d.boxes[0].title, "Edit 2");
  assert.equal(puts[0].o.expectedVersion, 1);
  assert.equal(statuses.at(-1), "synced");

  // Trigger a conflict on next save
  forceConflict = true;
  sync.save(edited("Edit 3"));
  await sync.flush();
  assert.equal(applied.length, 1);
  assert.equal(applied[0].t, L.CONFLICT_TOAST);
  assert.equal(applied[0].d.boxes[0].title, "Edit 3");
  assert.equal(applied[0].d.versions.at(-1).boxes[0].title, "Other PC");
  assert.equal(statuses.at(-1), "local-only");

  // Subsequent edit uses the updated server version (5) and syncs cleanly
  sync.save(applied[0].d);
  await sync.flush();
  assert.equal(puts.at(-1).o.expectedVersion, 5);
  assert.equal(statuses.at(-1), "synced");
  sync.dispose();
});

test("offline load and save stay honest (Saved here only) and keep localStorage intact", async () => {
  const store = mem();
  const statuses = [];
  const sync = L.createScreenSync({
    project: "p1",
    screenId: "settings",
    initialData: L.sampleData("settings"),
    store,
    debounceMs: 10,
    api: {
      getWireframe: async () => { throw new Error("network down"); },
      putWireframe: async () => { throw new Error("network down"); },
    },
    onData: () => {},
    onStatus: (s) => statuses.push(s),
  });

  await sync.start();
  assert.equal(statuses.at(-1), "local-only");
  const e = edited("Offline Edit");
  sync.save(e);
  assert.equal(L.loadScreen("p1", "settings", store).boxes[0].title, "Offline Edit");
  await sync.flush();
  assert.equal(statuses.at(-1), "local-only");
  sync.dispose();
});

test("wireframeApi: list, get (200/404), put (201/409 WireframeConflictError + If-Match)", async () => {
  const calls = [];
  const fakeFetch = (status, body) => async (url, init) => {
    calls.push({ url, init });
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };

  const list = await Api.listWireframes("p1", fakeFetch(200, { ok: true, screens: [{ screenId: "settings", version: 1 }] }));
  assert.equal(list.length, 1);
  assert.equal(calls.at(-1).url, "/__vibesquad/wireframes?project=p1");

  const miss = await Api.getWireframe("p1", "settings", fakeFetch(404, { ok: false, error: "SCREEN_NOT_FOUND" }));
  assert.equal(miss, null);

  const hit = await Api.getWireframe("p1", "settings", fakeFetch(200, { ok: true, ...rec(L.sampleData("settings"), 2) }));
  assert.equal(hit.version, 2);

  await Api.putWireframe("p1", "settings", L.sampleData("settings"), { expectedVersion: 2, expectedEtag: "w2-abcdef123456" }, fakeFetch(200, { ok: true, ...rec(L.sampleData("settings"), 3) }));
  assert.equal(calls.at(-1).init.method, "PUT");
  assert.equal(calls.at(-1).init.headers["if-match"], '"w2-abcdef123456"');

  await assert.rejects(
    () => Api.putWireframe("p1", "settings", L.sampleData("settings"), { expectedVersion: 1 }, fakeFetch(409, { ok: false, error: "CONFLICT", message: "stale", current: rec(L.sampleData("settings"), 3) })),
    (e) => e instanceof Api.WireframeConflictError && e.current?.version === 3,
  );
});
