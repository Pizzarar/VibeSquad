// @Dra seat fix (Sol rn-4a763b165e79 FAIL 2/3/0 on 5d896a39): H1 stale runner refused, M1 cap text withheld, M2 stranded
// seats recovered, M3 abort at the commit boundary saves nothing. H2 (script-less seat versions) is in mock-station.test.mjs.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { Runner } from "../runner/runner.mjs";
import { createServer as createRunnerServer } from "../runner/server.mjs";
import { SEAT_SECURITY } from "../runner/seat-transcript.mjs";
import { RunnerBackend, SEAT_CAP_DIAGNOSTIC, capProviderOnUpstreamExit } from "../server/backend/runner-backend.mjs";
import { SEAT_LABELS, createSeatDispatch, readSeatLedger, recoverStrandedSeats } from "../server/mock-seat.mjs";
import { createMockHandler, riffHandler } from "../server/mock-artifacts-routes.mjs";
import { addMockVersion, createMock, listMockVersions } from "../server/mock-artifacts.mjs";
import { withFileLock } from "../server/file-lock.mjs";
import { storePath } from "../server/playable-store.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(tmpRoot, "vs-seat-fix-")); dirs.push(d); return d; };
const cleanups = [];
after(async () => { for (const f of cleanups) await f(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const ADMIN = "adm1n-t0k";
const SECRET = "OWNER-SPEC-SECRET";
const doc = (t) => `<!doctype html><html><body><p>${t}</p></body></html>`;
const fence = (t) => "```html\n" + doc(t) + "\n```";

// ---- H1: the seat capability on the runner that takes the prompt

function textOnlyAdapter() {
  return {
    canPark: true, textOnly: true,
    start({ id, emit }) {
      setImmediate(() => emit("session", { sessionId: `sess-${id}` }));
      return { pid: 6100, ready: Promise.resolve(), send() { emit("status", { status: "running" }); emit("status", { status: "idle" }); }, cancel() {}, kill() {} };
    },
  };
}
async function runnerHttp() {
  const runner = new Runner({ dir: path.join(tmp(), "agents"), adapters: { claude: textOnlyAdapter() }, parkGraceMs: 60_000, bgProbe: null });
  const srv = createRunnerServer(runner, { token: ADMIN, hash: "h", onShutdown() {} });
  const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
  cleanups.push(async () => { srv.closeAllConnections?.(); await new Promise((r) => srv.close(r)); runner.shutdown(); });
  const call = async (method, route, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  return { runner, call };
}

test("H1 runner: /health and a seat create advertise the seat capability; seatPrompt only for a text-only seat", async () => {
  const { runner, call } = await runnerHttp();
  assert.equal((await call("GET", "/health")).data.seatSecurity, SEAT_SECURITY);
  const seat = await call("POST", "/agents", { provider: "claude", cwd: process.cwd(), seatPrompt: `PROMPT ${SECRET}`, meta: { role: "worker", labels: { ...SEAT_LABELS } } });
  assert.equal(seat.status, 201, JSON.stringify(seat.data));
  assert.equal(seat.data.seatSecurity, SEAT_SECURITY);
  assert.ok(runner.store.read(seat.data.id).some((e) => e.type === "input" && e.text === `PROMPT ${SECRET}`), "the runner took seatPrompt as the prompt");
  // null/error paths: a non-seat record, or seatPrompt next to a plain prompt, is refused before anything is created
  const before = runner.list().length;
  const plain = await call("POST", "/agents", { provider: "claude", cwd: process.cwd(), seatPrompt: "x", meta: { role: "worker", labels: {} } });
  assert.equal(plain.status, 400);
  const both = await call("POST", "/agents", { provider: "claude", cwd: process.cwd(), seatPrompt: "x", prompt: "y", meta: { role: "worker", labels: { ...SEAT_LABELS } } });
  assert.equal(both.status, 400);
  assert.equal(runner.list().length, before);
  // an ordinary create carries no capability echo
  const normal = await call("POST", "/agents", { provider: "claude", cwd: process.cwd(), prompt: "hi", meta: { role: "worker", labels: {} } });
  assert.equal(normal.status, 201); assert.equal(normal.data.seatSecurity, undefined);
});

// A runner client fake. `health` / `createAnswer` model the runner build; calls are recorded.
function fakeRc({ health = { ok: true, seatSecurity: SEAT_SECURITY }, createAnswer = (b) => ({ id: "rn-seat1", ...(b.seatPrompt ? { seatSecurity: SEAT_SECURITY } : {}) }), fetchFails = false } = {}) {
  const calls = [];
  return {
    calls,
    async requireRunning() {},
    async request(method, route, body) {
      calls.push([method, route, body]);
      if (method === "GET" && route === "/health") return health;
      if (method === "POST" && route === "/agents") return createAnswer(body);
      if (method === "POST" && /\/archive$/.test(route)) return { ok: true };
      if (method === "GET" && route === "/agents/rn-seat1") {
        if (fetchFails) throw Object.assign(new Error("runner hiccup"), { status: 500 });
        return { id: "rn-seat1", provider: "claude", cwd: ".", status: "idle", meta: { title: "Mock seat", labels: { ...SEAT_LABELS } } };
      }
      throw new Error(`unexpected ${method} ${route}`);
    },
  };
}
const backendOn = (rc) => new RunnerBackend({ client: rc, hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
const seatReq = (extra = {}) => ({ config: { provider: "claude", cwd: ".", title: "Mock seat" }, seatPrompt: `P ${SECRET}`, labels: { ...SEAT_LABELS }, ...extra });

test("H1 backend: a stale runner (no capability on /health) is refused before the prompt is sent", async () => {
  const rc = fakeRc({ health: { ok: true, hash: "old" } });
  await assert.rejects(backendOn(rc).createAgent(seatReq()), { code: "SEAT_UNAVAILABLE", status: 503 });
  assert.equal(rc.calls.some(([m, r]) => m === "POST" && r === "/agents"), false, "the prompt never left the server");
});
test("H1 backend: a create answered by an older runner (no echo) archives the prompt-less agent and is refused", async () => {
  let seen = null;
  const rc = fakeRc({ createAnswer: () => ({ id: "rn-seat1" }) }); // older code: ignores seatPrompt, no echo
  await assert.rejects(backendOn(rc).createAgent(seatReq({ onCreated: (id) => { seen = id; } })), { code: "SEAT_UNAVAILABLE" });
  assert.equal(seen, "rn-seat1", "the caller learned the id");
  assert.ok(rc.calls.some(([m, r]) => m === "POST" && r === "/agents/rn-seat1/archive"), "the stray agent is archived");
});
test("H1 backend: a current runner gets seatPrompt (never `prompt`) and the seat starts", async () => {
  const rc = fakeRc();
  const agent = await backendOn(rc).createAgent(seatReq());
  assert.equal(agent.id, "rn-seat1");
  const post = rc.calls.find(([m, r]) => m === "POST" && r === "/agents")[2];
  assert.equal(post.seatPrompt, `P ${SECRET}`); assert.equal(post.prompt, undefined);
  // a seatPrompt with a second prompt, or from an agent caller, is refused outright
  await assert.rejects(backendOn(fakeRc()).createAgent(seatReq({ initialPrompt: "x" })), { code: "SEAT_UNAVAILABLE" });
  await assert.rejects(backendOn(fakeRc()).createAgent(seatReq({ caller: { id: "rn-x", token: "t" } })), { code: "SEAT_UNAVAILABLE" });
});
test("H1 dispatch: the real dispatcher over a stale runner answers SEAT_UNAVAILABLE (route 503)", async () => {
  const home = tmp();
  const dispatch = createSeatDispatch({ backend: backendOn(fakeRc({ health: { ok: true } })), home });
  await assert.rejects(dispatch("p"), { code: "SEAT_UNAVAILABLE" });
  const opts = { homeDir: home };
  const c = await createMockHandler("game", { html: doc("h1") }, opts);
  const r = await riffHandler("game", c.body.artifactId, { instruction: "x" }, { ...opts, dispatch });
  assert.equal(r.status, 503); assert.equal(r.body.error, "SEAT_UNAVAILABLE");
});

// ---- M1: cap text

test("M1: a seat's provider fault caps with its class and reset but a fixed diagnostic; a normal agent keeps the text", () => {
  const e = { type: "error", message: `You've hit your limit · resets in 2h ${SECRET}`, ts: 1000 };
  const run = (seat) => {
    let opts; const logs = [];
    const out = capProviderOnUpstreamExit("claude", e, { now: 1000, seat, readCaps: () => ({}), log: (m) => logs.push(m),
      cap: (_p, _on, o) => { opts = o; return { claude: { reason: o.reason, resetsAt: 1000 + o.ttlMs } }; } });
    return { out, opts, logs };
  };
  const s = run(true);
  assert.equal(s.out.kind, "quota"); assert.equal(s.out.ttlMs, 2 * 3600 * 1000, "classification + reset kept");
  assert.ok(s.opts.reason.endsWith(SEAT_CAP_DIAGNOSTIC), s.opts.reason);
  assert.doesNotMatch(JSON.stringify([s.out, s.opts, s.logs]), new RegExp(SECRET), "no seat text in the cap record or the metric");
  const n = run(false);
  assert.match(n.opts.reason, new RegExp(SECRET), "null path: an ordinary agent's cap still names the provider text");
});

// ---- M2: stranded seats

function seatBackend(over = {}) {
  const calls = [];
  return { calls,
    createAgent: async (a) => { calls.push(["create"]); a.onCreated?.("rn-m2"); return { id: "rn-m2" }; },
    waitForFinish: async () => ({ status: "idle" }),
    fetchAgentTimeline: async () => ({ entries: [{ item: { type: "assistant_message", text: "reply" } }] }),
    cancelAgent: async (id) => { calls.push(["cancel", id]); },
    archiveAgent: async (id) => { calls.push(["archive", id]); },
    listAgents: async () => [],
    ...over };
}
test("M2: a seat whose create follow-up read fails is archived at once (the id came from onCreated)", async () => {
  const home = tmp();
  const b = seatBackend({ createAgent: async (a) => { a.onCreated("rn-m2"); throw new Error("fetch after POST failed"); } });
  await assert.rejects(createSeatDispatch({ backend: b, home })("p"), { code: "SEAT_UNAVAILABLE" });
  assert.deepEqual(b.calls, [["archive", "rn-m2"]]);
  assert.deepEqual([...readSeatLedger(home)], [], "scrubbed, so off the ledger");
});
test("M2: an archive (scrub) failure keeps the seat on the ledger; the next dispatch retries it", async () => {
  const home = tmp();
  let failArchive = true;
  const b = seatBackend({ archiveAgent: async (id) => { b.calls.push(["archive", id]); if (failArchive) throw Object.assign(new Error("transcript rewrite failed"), { status: 500 }); } });
  assert.equal(await createSeatDispatch({ backend: b, home })("p"), "reply");
  assert.deepEqual([...readSeatLedger(home)], ["rn-m2"], "pending scrub survives the failed request");
  failArchive = false;
  b.createAgent = async (a) => { a.onCreated("rn-m2b"); return { id: "rn-m2b" }; };
  assert.equal(await createSeatDispatch({ backend: b, home })("p"), "reply");
  assert.deepEqual([...readSeatLedger(home)], []);
  assert.ok(b.calls.filter(([k, id]) => k === "archive" && id === "rn-m2").length >= 3, "retried (immediate + next dispatch)");
});
test("M2: recovery archives an unarchived seat nobody holds; non-seats, archived seats and a gone id are left alone", async () => {
  const home = tmp();
  const archived = [];
  const b = { archiveAgent: async (id) => { if (id === "rn-gone") throw Object.assign(new Error("no such agent rn-gone"), { status: 404 }); archived.push(id); },
    listAgents: async () => [
      { id: "rn-orphan", labels: { ...SEAT_LABELS } },
      { id: "rn-old", labels: { ...SEAT_LABELS }, archivedAt: "2026-12-19T00:00:00Z" },
      { id: "rn-worker", labels: { role: "worker" } },
    ] };
  mkdirSync(path.join(home, "mock-seats"), { recursive: true });
  // a ledger id the runner no longer has is dropped, not retried forever
  const { writeFileSync } = await import("node:fs");
  writeFileSync(path.join(home, "mock-seats", "pending-scrub.json"), JSON.stringify({ ids: ["rn-gone"] }));
  const done = await recoverStrandedSeats({ backend: b, home });
  assert.deepEqual(archived, ["rn-orphan"]);
  assert.deepEqual(done.sort(), ["rn-gone", "rn-orphan"]);
  assert.deepEqual([...readSeatLedger(home)], []);
  // a runner that is down never throws out of recovery
  assert.deepEqual(await recoverStrandedSeats({ backend: { archiveAgent: async () => { throw new Error("down"); }, listAgents: async () => { throw new Error("down"); } }, home }), []);
});
test("M2 boot: serve.mjs schedules seat recovery at start; it retries while the runner is down or a seat stays unscrubbed", async () => {
  const { scheduleSeatRecovery } = await import("../server/mock-seat.mjs");
  const src = (await import("node:fs")).readFileSync(new URL("../server/serve.mjs", import.meta.url), "utf8");
  assert.match(src, /scheduleSeatRecovery\(/, "serve.mjs never runs the stranded-seat recovery at boot");
  const home = tmp();
  const timers = [];
  const setTimer = (fn, ms) => timers.push({ fn, ms });
  const tick = async () => { const t = timers.shift(); assert.ok(t, "a retry was scheduled"); await t.fn(); };
  let up = false;
  let archiveOk = false;
  const archived = [];
  const b = {
    listAgents: async () => { if (!up) throw new Error("runner down"); return [{ id: "rn-boot", labels: { ...SEAT_LABELS } }]; },
    archiveAgent: async (id) => { if (!archiveOk) throw new Error("archive failed"); archived.push(id); },
  };
  const warns = [];
  const p = scheduleSeatRecovery({ backend: b, home, setTimer, firstDelayMs: 7, retryDelayMs: 9, maxTries: 4, warn: (t) => warns.push(t) });
  assert.equal(timers[0].ms, 7);
  await tick(); // runner down: nothing listed, so not done
  assert.equal(timers[0]?.ms, 9, "retried after a down runner");
  up = true;
  await tick(); // listed, archive fails: the seat stays in the ledger
  assert.deepEqual([...readSeatLedger(home)], ["rn-boot"]);
  archiveOk = true;
  await tick();
  const r = await p;
  assert.equal(r.ok, true); assert.equal(r.tries, 3); assert.deepEqual(archived, ["rn-boot"]);
  assert.deepEqual([...readSeatLedger(home)], []);
  assert.equal(timers.length, 0, "no retry after success");
  // null/boundary: a runner that stays down gives up after maxTries with one warning, never throws
  const t2 = [];
  const p2 = scheduleSeatRecovery({ backend: { listAgents: async () => { throw new Error("down"); }, archiveAgent: async () => {} }, home: tmp(), setTimer: (fn) => t2.push(fn), maxTries: 2, warn: (t) => warns.push(t) });
  await t2.shift()(); await t2.shift()();
  assert.equal((await p2).ok, false); assert.equal(t2.length, 0); assert.equal(warns.length, 1);
});

// ---- M3: abort at the commit boundary

test("M3: a close while the save waits on the evidence lock commits nothing and removes the staged html", async () => {
  const home = tmp();
  const opts = { homeDir: home };
  const c = await createMock("game", doc("v1"), { createdBy: "owner" }, opts);
  const id = c.artifactId;
  const dir = path.join(home, "scratch", "game", "mock-artifacts", id);
  let release;
  const gate = new Promise((r) => { release = r; });
  const held = withFileLock(storePath("game", "evidence", opts), () => gate); // the riff's save will wait here
  const ctl = new AbortController();
  const riff = riffHandler("game", id, { instruction: "x" }, { ...opts, signal: ctl.signal, dispatch: async () => fence("v2") });
  for (let i = 0; i < 200 && !existsSync(path.join(dir, "v2.html")); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(existsSync(path.join(dir, "v2.html")), "the save staged v2 and is waiting on the lock");
  ctl.abort(); // the owner closes the request while the save waits
  release(); await held;
  const r = await riff;
  assert.equal(r.status, 499, JSON.stringify(r.body)); assert.equal(r.body.error, "SEAT_CANCELLED");
  assert.deepEqual(listMockVersions("game", id, opts).map((v) => v.version), [1], "no version saved");
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".html")), ["v1.html"], "staged html removed");
  // null path: an uncancelled save under the same wait commits
  const ok = await addMockVersion("game", id, doc("v2"), { createdBy: "seat", cancelled: () => false }, opts);
  assert.equal(ok.version, 2); assert.equal(ok.createdBy, "seat");
});
