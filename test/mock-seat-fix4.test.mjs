// @Dra seat fix4 (Sol Tier A FAIL 0/4/1 on 88946aed..cef79f26): M1 seat content never persisted in fold-index.json (and an
// older runner's seat entry leaves it at archive), M2 a runner restart never replays a seat's queued prompt (it archives and
// scrubs the seat instead), M3 the stranded-seat roster sweep never archives a seat a concurrent create is admitting, M4 a
// riff cancelled during setup never sends the create that would start Claude. L1 (ui-clicks frame text) is in scripts/ui-clicks.mjs.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { Runner } from "../runner/runner.mjs";
import { readFoldIndex, saveFold, serializeFoldIndex } from "../runner/fold-index.mjs";
import { SEAT_SECURITY } from "../runner/seat-transcript.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { SEAT_LABELS, createSeatDispatch, readSeatLedger, recoverStrandedSeats } from "../server/mock-seat.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(tmpRoot, "vs-seat-fix4-")); dirs.push(d); return d; };
const runners = [];
after(() => { for (const r of runners) { try { r.shutdown(); } catch { /* already down */ } } for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const SECRET = "OWNER-QUEUED-SEAT-SECRET";
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise((r) => setImmediate(r));

// ---- runner side (M1, M2)

function recordingAdapter(started) {
  return {
    canPark: true, textOnly: true,
    start({ id, emit }) {
      started.push(id);
      return { pid: 6200, ready: Promise.resolve(), send() { emit("status", { status: "running" }); }, cancel() {}, kill() {} };
    },
  };
}
function boot(home, started) {
  const r = new Runner({ dir: path.join(home, "agents"), adapters: { claude: recordingAdapter(started) }, turnCaps: { claude: 1 }, parkGraceMs: 60_000, bgProbe: null, foldIndexFile: path.join(home, "fold-index.json") });
  runners.push(r);
  return r;
}
const seatMeta = { role: "worker", profile: "Implement", labels: { ...SEAT_LABELS } };
const plainMeta = { team: "sq", lane: "art", role: "worker", labels: {} };

test("M1: a saved fold index never holds a seat (queued prompt, exit); a plain agent's entry is kept", async () => {
  const home = tmp();
  const started = [];
  const runner = boot(home, started);
  const blocker = runner.create({ provider: "claude", cwd: home, meta: plainMeta, prompt: "busy" }); // takes the one turn slot
  const seat = runner.create({ provider: "claude", cwd: home, meta: seatMeta, prompt: `SEAT ${SECRET}` });
  const plain = runner.create({ provider: "claude", cwd: home, meta: plainMeta, prompt: "PLAIN-QUEUED-TEXT" });
  assert.deepEqual(started, [blocker], "precondition: the seat and the plain agent wait in the queue");
  assert.equal(runner._fold(seat).pending[0].text, `SEAT ${SECRET}`, "precondition: the seat's fold holds its queued prompt");
  runner.store.append(seat, "exit", { code: 1, error: `EXIT ${SECRET}` });
  for (const id of runner.store.ids()) runner._fold(id); // the boot pass's fold of every log (what a save writes from)
  const sync = runner.saveFoldIndexSync();
  assert.equal(sync.result, "written");
  const disk = readFileSync(path.join(home, "fold-index.json"), "utf8");
  assert.ok(!disk.includes(SECRET), "no seat content in fold-index.json");
  const entries = readFoldIndex(path.join(home, "fold-index.json"));
  assert.equal(entries.has(seat), false, "no entry at all for the seat");
  assert.ok(entries.has(plain) && entries.has(blocker), "null path: ordinary agents keep their entries");
  assert.ok(disk.includes("PLAIN-QUEUED-TEXT"), "null path: an ordinary queued prompt is still persisted (the check would catch a seat's)");
  // the async (post-boot) save takes the same path
  assert.equal((await runner.saveFoldIndex()).result, "written");
  assert.ok(!readFileSync(path.join(home, "fold-index.json"), "utf8").includes(SECRET));
});

test("M1 archive: a seat entry an older runner saved is rewritten out of fold-index.json when the seat is archived", async () => {
  const home = tmp();
  const started = [];
  const first = boot(home, started);
  first.create({ provider: "claude", cwd: home, meta: plainMeta, prompt: "busy" });
  const seat = first.create({ provider: "claude", cwd: home, meta: seatMeta, prompt: `SEAT ${SECRET}` });
  const plain = first.create({ provider: "claude", cwd: home, meta: plainMeta, prompt: "other" });
  // An older runner's index: the seat's full fold (its queued prompt) saved as an entry.
  const st = first._fold(seat);
  const old = new Map([[seat, { size: st.stat.size, mtimeMs: st.stat.mtimeMs, statAt: st.stat.at, offset: st.offset, headLen: 1, head: "x", tail: "x", state: saveFold(st) }]]);
  first.shutdown();
  writeFileSync(path.join(home, "fold-index.json"), serializeFoldIndex(old));
  assert.ok(readFileSync(path.join(home, "fold-index.json"), "utf8").includes(SECRET), "precondition: the old index holds the prompt");
  const runner = boot(home, []);
  runner._loadFoldIndex(); // the boot pass's load and fold (recoverQueued would archive the seat itself: M2)
  for (const id of runner.store.ids()) runner._fold(id);
  runner._foldSeed = null;
  assert.ok(runner._indexedSeats.has(seat), "the loaded index's seat entry is noticed");
  runner.archive(seat);
  await tick(); await tick();
  await runner._foldSave;
  const disk = readFileSync(path.join(home, "fold-index.json"), "utf8");
  assert.ok(!disk.includes(SECRET), "the archive rewrote the seat entry out of the index");
  assert.equal(readFoldIndex(path.join(home, "fold-index.json")).has(seat), false);
  assert.ok(readFoldIndex(path.join(home, "fold-index.json")).has(plain), "null path: other entries are saved as usual");
  assert.ok(!readFileSync(runner.store.file(seat), "utf8").includes(SECRET), "and the log itself is scrubbed");
  assert.equal(runner._indexedSeats.size, 0);
});

test("M2: a restart never replays a seat's queued prompt: the seat is archived, scrubbed and sealed; plain queued work still runs", async () => {
  const home = tmp();
  const started = [];
  const first = boot(home, started);
  first.create({ provider: "claude", cwd: home, meta: plainMeta, prompt: "busy" });
  const seat = first.create({ provider: "claude", cwd: home, meta: seatMeta, prompt: `SEAT ${SECRET}` });
  const plain = first.create({ provider: "claude", cwd: home, meta: plainMeta, prompt: "plain queued" });
  first.shutdown();
  started.length = 0;
  const next = boot(home, started);
  const back = next.recoverQueued();
  assert.deepEqual(back, [plain], "only the ordinary agent's queued input is replayed");
  assert.deepEqual(started, [plain], "Claude is never started for the seat");
  assert.equal(next.queue.some((j) => j.id === seat), false, "no queued job for the seat");
  assert.ok(next._fold(seat).archived, "the stranded seat is archived at boot");
  assert.deepEqual(next._fold(seat).pending, [], "its owed input is dropped (an unarchive never replays it)");
  assert.ok(!readFileSync(next.store.file(seat), "utf8").includes(SECRET), "its log is scrubbed before the runner listens");
  assert.ok(next._sealedSeats.has(seat), "later appends are scrubbed at write time");
  assert.equal(next.tokensById.has(seat), false, "no boot token for the seat");
  // A second restart: an already-archived seat is re-sealed, never archived twice.
  next.shutdown();
  const third = boot(home, []);
  third.recoverQueued();
  assert.ok(third._sealedSeats.has(seat));
  assert.equal(third.store.read(seat).filter((e) => e.type === "archive").length, 1);
  third.store.append(seat, "output", { text: `LATE ${SECRET}` });
  assert.ok(!readFileSync(third.store.file(seat), "utf8").includes(SECRET), "re-sealed after the restart");
});

// ---- server side (M3, M4)

function seatBackend(over = {}) {
  const calls = [];
  return { calls,
    createAgent: async (a) => { calls.push(["create"]); a.onCreated?.("rn-x"); return { id: "rn-x" }; },
    waitForFinish: async () => ({ status: "idle" }),
    fetchAgentTimeline: async () => ({ entries: [{ item: { type: "assistant_message", text: "reply" } }] }),
    cancelAgent: async (id) => { calls.push(["cancel", id]); },
    archiveAgent: async (id) => { calls.push(["archive", id]); },
    listAgents: async () => [],
    ...over };
}

test("M3: a roster read while a create is admitting never archives that live seat; a later sweep still archives a real orphan", async () => {
  const home = tmp();
  const roster = deferred();
  const created = deferred();
  let lists = 0;
  const b = seatBackend({
    // the sweep's roster call is held; the dispatch's own recovery pass reads an empty roster
    listAgents: async () => (++lists === 1 ? roster.promise : []),
    createAgent: async (a) => { b.calls.push(["create"]); await created.promise; a.onCreated("rn-live"); return { id: "rn-live" }; },
  });
  const sweep = recoverStrandedSeats({ backend: b, home });
  await tick();
  const dispatch = createSeatDispatch({ backend: b, home })("p");
  for (let i = 0; i < 5 && !b.calls.some(([k]) => k === "create"); i++) await tick();
  assert.ok(b.calls.some(([k]) => k === "create"), "precondition: the create is in flight, its id not known yet");
  // The runner already has the new seat when it answers the held roster call.
  roster.resolve([{ id: "rn-live", labels: { ...SEAT_LABELS } }]);
  assert.deepEqual(await sweep, [], "the sweep archived nothing from a roster read during admission");
  assert.equal(b.calls.some(([k, id]) => k === "archive" && id === "rn-live"), false, "the live riff was not archived");
  created.resolve();
  assert.equal(await dispatch, "reply", "the riff completes");
  assert.deepEqual(b.calls.filter(([k]) => k === "archive"), [["archive", "rn-live"]], "archived once, by its own dispatch, after the reply");
  // null path: with no create in flight the sweep still archives an unheld seat
  const b2 = seatBackend({ listAgents: async () => [{ id: "rn-orphan", labels: { ...SEAT_LABELS } }] });
  assert.deepEqual(await recoverStrandedSeats({ backend: b2, home }), ["rn-orphan"]);
});

test("M3: a create that started and finished during the roster read also voids that roster", async () => {
  const home = tmp();
  const roster = deferred();
  let lists = 0;
  const b = seatBackend({ listAgents: async () => (++lists === 1 ? roster.promise : []), waitForFinish: () => new Promise(() => {}) });
  const sweep = recoverStrandedSeats({ backend: b, home });
  await tick();
  const ac = new AbortController();
  const dispatch = createSeatDispatch({ backend: b, home })("p", { signal: ac.signal });
  for (let i = 0; i < 5 && !b.calls.some(([k]) => k === "create"); i++) await tick();
  roster.resolve([{ id: "rn-x", labels: { ...SEAT_LABELS } }]);
  assert.deepEqual(await sweep, []);
  ac.abort();
  await assert.rejects(dispatch, { code: "SEAT_TIMEOUT" });
  assert.deepEqual(b.calls.filter(([k]) => k === "archive"), [["archive", "rn-x"]], "only its own dispatch archived it");
});

// A runner client fake (as in mock-seat-fix.test.mjs) whose create POSTs are recorded.
function fakeRc() {
  const calls = [];
  return {
    calls,
    async requireRunning() {},
    async request(method, route, body) {
      calls.push([method, route, body]);
      if (method === "GET" && route === "/health") return { ok: true, seatSecurity: SEAT_SECURITY };
      if (method === "POST" && route === "/agents") return { id: "rn-seat4", seatSecurity: SEAT_SECURITY };
      if (method === "POST" && /\/archive$/.test(route)) return { ok: true };
      if (method === "GET" && route === "/agents/rn-seat4") return { id: "rn-seat4", provider: "claude", cwd: ".", status: "idle", meta: { title: "Mock seat", labels: { ...SEAT_LABELS } } };
      throw new Error(`unexpected ${method} ${route}`);
    },
  };
}
const posted = (rc) => rc.calls.some(([m, r]) => m === "POST" && r === "/agents");

test("M4: a cancel during the backend's setup (after the dispatcher's checks) never sends the create POST", async () => {
  const home = tmp();
  const rc = fakeRc();
  const ac = new AbortController();
  // buildPrefix runs between /health and the POST: the riff is cancelled there
  const backend = new RunnerBackend({ client: rc, hooks: false, buildPrefix: async () => { ac.abort(); return ""; }, whosHere: async () => {} });
  backend.listAgents = async () => [];
  await assert.rejects(createSeatDispatch({ backend, home })(`P ${SECRET}`, { signal: ac.signal }), { code: "SEAT_TIMEOUT" });
  assert.equal(posted(rc), false, "Claude was never started");
  assert.deepEqual([...readSeatLedger(home)], [], "nothing to scrub");
  // null path: the same backend with no cancel creates the seat
  const rc2 = fakeRc();
  const ok = new RunnerBackend({ client: rc2, hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
  const agent = await ok.createAgent({ config: { provider: "claude", cwd: ".", title: "Mock seat" }, seatPrompt: "p", labels: { ...SEAT_LABELS }, signal: new AbortController().signal });
  assert.equal(agent.id, "rn-seat4");
  assert.ok(posted(rc2));
});

test("M4: a cancel during stranded-seat recovery stops the dispatch before any create", async () => {
  const home = tmp();
  const ac = new AbortController();
  const b = seatBackend({ listAgents: async () => { ac.abort(); return []; } });
  await assert.rejects(createSeatDispatch({ backend: b, home })("p", { signal: ac.signal }), { code: "SEAT_TIMEOUT" });
  assert.equal(b.calls.some(([k]) => k === "create"), false);
});

test("M4: a cancel while the create is in flight cancels and archives the seat as soon as its id is known", async () => {
  const home = tmp();
  const ac = new AbortController();
  const b = seatBackend({ createAgent: async (a) => { b.calls.push(["create"]); a.onCreated("rn-mid"); ac.abort(); return { id: "rn-mid" }; }, waitForFinish: () => new Promise(() => {}) });
  await assert.rejects(createSeatDispatch({ backend: b, home })("p", { signal: ac.signal }), { code: "SEAT_TIMEOUT" });
  assert.deepEqual(b.calls.filter(([k]) => k !== "create"), [["cancel", "rn-mid"], ["archive", "rn-mid"]]);
  assert.deepEqual([...readSeatLedger(home)], []);
});
