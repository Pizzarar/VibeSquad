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

test("H1: pre-sync localStorage draft (no sync block) merges with server copy instead of being overwritten", async () => {
  const store = mem();
  const local = edited("Local Old");
  const remote = edited("Server New");
  // Save without syncMeta (pre-sync master format: { v: 1, data })
  L.saveScreen("p1", "settings", local, store);
  assert.equal(L.loadScreenSyncMeta("p1", "settings", store), null);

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
  assert.equal(puts.length, 0, "does not overwrite server immediately on load");
  assert.equal(applied.length, 1);
  assert.equal(applied[0].t, L.CONFLICT_TOAST);
  assert.equal(applied[0].d.boxes[0].title, "Local Old", "pre-sync local draft stays active");
  assert.equal(applied[0].d.versions.length, 1, "server copy preserved as a Version");
  assert.equal(applied[0].d.versions[0].label, "From another device");
  assert.equal(applied[0].d.versions[0].boxes[0].title, "Server New");
  assert.equal(L.loadScreen("p1", "settings", store).boxes[0].title, "Local Old");
  assert.equal(L.loadScreen("p1", "settings", store).versions.length, 1);
  assert.equal(statuses.at(-1), "local-only");
  sync.dispose();
});

test("H1: pre-sync localStorage draft identical to server copy marks synced with no toast or extra Version", async () => {
  const store = mem();
  const shared = edited("Same Layout");
  L.saveScreen("p1", "settings", shared, store);
  assert.equal(L.loadScreenSyncMeta("p1", "settings", store), null);

  const statuses = [];
  const applied = [];
  const puts = [];
  const sync = L.createScreenSync({
    project: "p1",
    screenId: "settings",
    initialData: shared,
    store,
    api: {
      getWireframe: async () => rec(shared, 3, "w3-abcdef123456"),
      putWireframe: async (...a) => { puts.push(a); return rec(shared, 4); },
    },
    onData: (d, t) => applied.push({ d, t }),
    onStatus: (s) => statuses.push(s),
  });

  await sync.start();
  assert.equal(puts.length, 0);
  assert.equal(applied.length, 0);
  assert.equal(statuses.at(-1), "synced");
  assert.deepEqual(L.loadScreenSyncMeta("p1", "settings", store), {
    dirty: false,
    serverVersion: 3,
    serverEtag: "w3-abcdef123456",
  });
  sync.dispose();
});

test("load: clean cached draft (dirty: false) accepts newer server copy without conflict", async () => {
  const store = mem();
  const local = edited("Cached V1");
  const remote = edited("Server V3");
  L.saveScreen("p1", "settings", local, store, { dirty: false, serverVersion: 1, serverEtag: "w1-111111111111" });

  const statuses = [];
  const applied = [];
  const puts = [];
  const sync = L.createScreenSync({
    project: "p1",
    screenId: "settings",
    initialData: local,
    store,
    api: {
      getWireframe: async () => rec(remote, 3, "w3-333333333333"),
      putWireframe: async (...a) => { puts.push(a); return rec(remote, 4); },
    },
    onData: (d, t) => applied.push({ d, t }),
    onStatus: (s) => statuses.push(s),
  });

  await sync.start();
  assert.equal(puts.length, 0);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].d.boxes[0].title, "Server V3");
  assert.equal(applied[0].t, undefined);
  assert.equal(L.loadScreen("p1", "settings", store).boxes[0].title, "Server V3");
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

test("H1: offline edit and queued edit persist sync state across remount and never get overwritten by GET", async () => {
  const store = mem();
  const v1Data = edited("Server V1");
  let serverVer = 1;
  let serverEtag = "w1-111111111111";
  let serverData = v1Data;
  let online = true;
  const puts = [];

  const api = {
    getWireframe: async () => {
      if (!online) throw new Error("offline");
      return rec(serverData, serverVer, serverEtag);
    },
    putWireframe: async (_p, _s, d, o) => {
      if (!online) throw new Error("offline");
      puts.push({ d, o });
      serverVer += 1;
      serverEtag = `w${serverVer}-222222222222`;
      serverData = d;
      return rec(d, serverVer, serverEtag);
    },
  };

  // Mount 1: syncs v1, goes offline, edits, and closes
  const m1 = L.createScreenSync({
    project: "p1", screenId: "settings", initialData: L.loadScreen("p1", "settings", store),
    store, debounceMs: 50, api, onData: () => {}, onStatus: () => {},
  });
  await m1.start();
  online = false;
  m1.save(edited("Offline Draft"));
  await m1.flush();
  m1.dispose();

  // Mount 2: reopens while online; server is still at v1 -> pushes Offline Draft (does NOT overwrite with Server V1!)
  online = true;
  const m2Applied = [];
  const m2Statuses = [];
  const m2 = L.createScreenSync({
    project: "p1", screenId: "settings", initialData: L.loadScreen("p1", "settings", store),
    store, debounceMs: 50, api,
    onData: (d, t) => m2Applied.push({ d, t }),
    onStatus: (s) => m2Statuses.push(s),
  });
  await m2.start();
  assert.equal(puts.length, 1);
  assert.equal(puts[0].d.boxes[0].title, "Offline Draft");
  assert.equal(puts[0].o.expectedVersion, 1);
  assert.equal(puts[0].o.expectedEtag, "w1-111111111111");
  assert.equal(m2Applied.length, 0, "must not overwrite local draft with stale server v1");
  assert.equal(m2Statuses.at(-1), "synced");

  // Queued edit before screen switch (dispose before debounce fires) + server moved to v3 on another device -> conflict merge, never silent overwrite
  m2.save(edited("Queued Before Switch"));
  m2.dispose();
  serverVer = 3;
  serverEtag = "w3-333333333333";
  serverData = edited("Other Device V3");

  const m3Applied = [];
  const m3Statuses = [];
  const m3 = L.createScreenSync({
    project: "p1", screenId: "settings", initialData: L.loadScreen("p1", "settings", store),
    store, debounceMs: 50, api,
    onData: (d, t) => m3Applied.push({ d, t }),
    onStatus: (s) => m3Statuses.push(s),
  });
  await m3.start();
  assert.equal(m3Applied.length, 1);
  assert.equal(m3Applied[0].t, L.CONFLICT_TOAST);
  assert.equal(m3Applied[0].d.boxes[0].title, "Queued Before Switch");
  assert.equal(m3Applied[0].d.versions.at(-1).boxes[0].title, "Other Device V3");
  assert.equal(m3Statuses.at(-1), "local-only");
  m3.dispose();
});

test("H2: mergeConflict preserves both local and remote version histories without id collisions", () => {
  const local = edited("Local Active");
  const remote = edited("Remote Active");
  const sharedBoxes = edited("Shared V1").boxes;
  local.versions = [
    { v: 1, label: "Shared", boxes: sharedBoxes, name: "Settings", cols: 24, rows: 16 },
    { v: 2, label: "Local V2", boxes: edited("Local Snap").boxes, name: "Settings", cols: 24, rows: 16 },
  ];
  remote.versions = [
    { v: 1, label: "Shared", boxes: sharedBoxes, name: "Settings", cols: 24, rows: 16 },
    { v: 2, label: "Remote V2", boxes: edited("Remote Snap").boxes, name: "Settings", cols: 24, rows: 16 },
    { v: 5, label: "Remote V5", boxes: edited("Remote Snap 5").boxes, name: "Settings", cols: 24, rows: 16 },
  ];

  const merged = L.mergeConflict(local, remote);
  const ids = merged.versions.map((h) => h.v);
  assert.equal(new Set(ids).size, ids.length, "version ids must be unique");
  assert.equal(merged.versions.length, 5, "shared(1) + localV2 + remoteV2 + remoteV5 + remote active");
  assert.ok(merged.versions.some((h) => h.label === "Local V2" && h.boxes[0].title === "Local Snap"));
  assert.ok(merged.versions.some((h) => h.label === "Remote V2" && h.boxes[0].title === "Remote Snap"));
  assert.ok(merged.versions.some((h) => h.label === "Remote V5" && h.boxes[0].title === "Remote Snap 5"));
  assert.ok(merged.versions.some((h) => h.label === "From another device" && h.boxes[0].title === "Remote Active"));
});

test("M1: client rejects malformed GET/PUT/409 records and preserves local draft", async () => {
  const badRecord = { screenId: "settings", version: 2, etag: "w2-bad", updatedAt: "2026-12-20T00:00:00.000Z", data: { name: "Bad", cols: 24, rows: 16, boxes: "oops" } };
  const fakeFetch = (status, body) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });

  await assert.rejects(
    () => Api.getWireframe("p1", "settings", fakeFetch(200, { ok: true, ...badRecord })),
    (e) => e instanceof Api.WireframeApiError && e.code === "INVALID_RECORD",
  );
  await assert.rejects(
    () => Api.putWireframe("p1", "settings", L.sampleData("settings"), { expectedVersion: 0 }, fakeFetch(200, { ok: true, ...badRecord })),
    (e) => e instanceof Api.WireframeApiError && e.code === "INVALID_RECORD",
  );
  await assert.rejects(
    () => Api.putWireframe("p1", "settings", L.sampleData("settings"), { expectedVersion: 0 }, fakeFetch(409, { ok: false, error: "CONFLICT", current: badRecord })),
    (e) => e instanceof Api.WireframeConflictError && e.current === null,
  );

  // Sync controller receiving a malformed GET directly never caches or dispatches it and keeps local draft
  const store = mem();
  const local = edited("Keep Local Draft");
  L.saveScreen("p1", "settings", local, store);
  const applied = [];
  const statuses = [];
  const sync = L.createScreenSync({
    project: "p1", screenId: "settings", initialData: local, store,
    api: {
      getWireframe: async () => badRecord,
      putWireframe: async () => badRecord,
    },
    onData: (d, t) => applied.push({ d, t }),
    onStatus: (s) => statuses.push(s),
  });
  await sync.start();
  assert.equal(applied.length, 0);
  assert.equal(L.loadScreen("p1", "settings", store).boxes[0].title, "Keep Local Draft");
  assert.equal(statuses.at(-1), "local-only");
  sync.dispose();
});

test("M5: chip is never Synced while an edit is queued or in flight, and failed local write is distinct from Saved here only", async () => {
  assert.equal(L.syncChipText("unsaved"), "Not saved");
  assert.notEqual(L.syncChipText("unsaved"), L.syncChipText("local-only"));

  // 1) Queued edit and overlapping edit during in-flight PUT never show Synced until current edit is acked
  const store = mem();
  let resolvePut1;
  let putCount = 0;
  const statuses = [];
  const sync = L.createScreenSync({
    project: "p1", screenId: "settings", initialData: L.sampleData("settings"),
    store, debounceMs: 50,
    api: {
      getWireframe: async () => rec(L.sampleData("settings"), 1),
      putWireframe: async (_p, _s, d) => {
        putCount += 1;
        if (putCount === 1) {
          await new Promise((r) => { resolvePut1 = r; });
          return rec(d, 2);
        }
        return rec(d, 3);
      },
    },
    onData: () => {},
    onStatus: (s) => statuses.push(s),
  });

  await sync.start();
  assert.equal(statuses.at(-1), "synced");

  // Immediately after save (queued in debounce), status must NOT be synced
  sync.save(edited("Edit A"));
  assert.equal(statuses.at(-1), "syncing");

  // Start PUT #1, then make Edit B while PUT #1 is in flight
  const p1 = sync.flush();
  sync.save(edited("Edit B"));
  const beforeAckCount = statuses.length;
  resolvePut1();
  await p1;
  // Edit A's resolution must NOT have emitted "synced" before Edit B finished; final status after Edit B is "synced"
  const afterPut1 = statuses.slice(beforeAckCount);
  assert.equal(afterPut1.filter((s) => s === "synced").length, 1);
  assert.equal(afterPut1.at(-1), "synced");
  assert.equal(putCount, 2);
  sync.dispose();

  // 2) Failed localStorage write + offline server reports "unsaved" ("Not saved"), not "local-only"
  const throwingStore = {
    getItem: () => null,
    setItem: () => { throw new Error("QuotaExceededError"); },
  };
  const failStatuses = [];
  const syncFail = L.createScreenSync({
    project: "p1", screenId: "settings", initialData: L.sampleData("settings"),
    store: throwingStore, debounceMs: 10,
    api: {
      getWireframe: async () => { throw new Error("offline"); },
      putWireframe: async () => { throw new Error("offline"); },
    },
    onData: () => {},
    onStatus: (s) => failStatuses.push(s),
  });
  await syncFail.start();
  syncFail.save(edited("Cannot Save Anywhere"));
  await syncFail.flush();
  assert.equal(failStatuses.at(-1), "unsaved");
  syncFail.dispose();
});

test("L1: schedules retry after applyConflict merge and after transient flush failures, bounded and cancelled on dispose", async () => {
  // 1) Conflict merge schedules a retry that pushes the merged record with the remote's version/etag
  const store1 = mem();
  const local = edited("Local Draft");
  const remote = edited("Remote Draft");
  L.saveScreen("p1", "settings", local, store1);
  const puts1 = [];
  const statuses1 = [];
  const sync1 = L.createScreenSync({
    project: "p1", screenId: "settings", initialData: local, store: store1,
    retryBaseMs: 15, retryMaxMs: 60, maxRetries: 3,
    api: {
      getWireframe: async () => rec(remote, 3, "w3-remote123456"),
      putWireframe: async (_p, _s, d, o) => {
        puts1.push({ d, o });
        return rec(d, 4, "w4-merged123456");
      },
    },
    onData: () => {},
    onStatus: (s) => statuses1.push(s),
  });
  await sync1.start();
  assert.equal(statuses1.at(-1), "local-only");
  assert.equal(puts1.length, 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(puts1.length, 1, "retry after conflict merge pushed merged copy");
  assert.equal(puts1[0].o.expectedVersion, 3);
  assert.equal(puts1[0].o.expectedEtag, "w3-remote123456");
  assert.equal(puts1[0].d.boxes[0].title, "Local Draft");
  assert.equal(puts1[0].d.versions.length, 1);
  assert.equal(statuses1.at(-1), "synced");
  sync1.dispose();

  // 2) Transient flush failures retry with backoff and recover when server comes back
  const store2 = mem();
  let attempts = 0;
  const statuses2 = [];
  const sync2 = L.createScreenSync({
    project: "p1", screenId: "settings", initialData: L.sampleData("settings"), store: store2,
    debounceMs: 5, retryBaseMs: 15, retryMaxMs: 60, maxRetries: 4,
    api: {
      getWireframe: async () => rec(L.sampleData("settings"), 1, "w1-111111111111"),
      putWireframe: async (_p, _s, d) => {
        attempts++;
        if (attempts === 1) throw new Error("network blip");
        if (attempts === 2) throw new Api.WireframeApiError(503, "STORE_BUSY", "busy");
        return rec(d, 2, "w2-222222222222");
      },
    },
    onData: () => {},
    onStatus: (s) => statuses2.push(s),
  });
  await sync2.start();
  sync2.save(edited("Retry Me"));
  await sync2.flush();
  assert.equal(attempts, 1);
  assert.equal(statuses2.at(-1), "local-only");
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(attempts, 3, "retried twice after initial transient failure and succeeded");
  assert.equal(statuses2.at(-1), "synced");
  sync2.dispose();

  // 3) Retries are bounded by maxRetries, and dispose cancels any pending retry timer
  const store3 = mem();
  let failAttempts = 0;
  const sync3 = L.createScreenSync({
    project: "p1", screenId: "settings", initialData: L.sampleData("settings"), store: store3,
    debounceMs: 5, retryBaseMs: 10, retryMaxMs: 20, maxRetries: 2,
    api: {
      getWireframe: async () => rec(L.sampleData("settings"), 1),
      putWireframe: async () => { failAttempts++; throw new Error("still down"); },
    },
    onData: () => {},
    onStatus: () => {},
  });
  await sync3.start();
  sync3.save(edited("Bounded"));
  await sync3.flush();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(failAttempts, 3, "1 initial flush + 2 bounded retries = 3 attempts");
  sync3.dispose();

  // 4) dispose cancels pending retry timer before it fires
  const store4 = mem();
  let afterDisposeCalls = 0;
  const sync4 = L.createScreenSync({
    project: "p1", screenId: "settings", initialData: L.sampleData("settings"), store: store4,
    debounceMs: 5, retryBaseMs: 25, retryMaxMs: 50, maxRetries: 3,
    api: {
      getWireframe: async () => rec(L.sampleData("settings"), 1),
      putWireframe: async () => { afterDisposeCalls++; throw new Error("down"); },
    },
    onData: () => {},
    onStatus: () => {},
  });
  await sync4.start();
  sync4.save(edited("Cancel Me"));
  await sync4.flush();
  assert.equal(afterDisposeCalls, 1);
  sync4.dispose();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(afterDisposeCalls, 1, "no retry fires after dispose()");
});

test("L2: client putWireframe fails closed when called without a precondition", async () => {
  let fetched = false;
  const fakeFetch = async () => { fetched = true; return { status: 200, ok: true, json: async () => ({ ok: true }) }; };
  await assert.rejects(
    () => Api.putWireframe("p1", "settings", L.sampleData("settings"), {}, fakeFetch),
    (e) => e instanceof Api.WireframeApiError && e.status === 428 && e.code === "PRECONDITION_REQUIRED",
  );
  assert.equal(fetched, false, "refused before sending request");
});
