// @Dra M3b fix3: mock seat transcript is owner-only (H1), agents cannot set the seat markers (M1), and a closed request
// cancels the riff (L1). In-process runner + HTTP server, fake adapter, temp dirs under ~/.cache/vs-test-tmp.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { EventEmitter } from "node:events";
import path from "node:path";
import test, { after } from "node:test";
import { Runner, spawnMetaForAgent, protectedMetaIn, PROTECTED_LABEL_KEYS } from "../runner/runner.mjs";
import { createServer as createRunnerServer } from "../runner/server.mjs";
import { SEAT_LABEL, SEAT_REDACTED, isSeatTranscript, redactSeatEvent, redactSeatStreamEvent, redactSeatTimeline } from "../runner/seat-transcript.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { SEAT_LABELS } from "../server/mock-seat.mjs";
import { createFromSpecHandler, createMockHandler, riffHandler } from "../server/mock-artifacts-routes.mjs";
import { listMockVersions } from "../server/mock-artifacts.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(tmpRoot, "vs-seat-tr-")); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const ADMIN = "adm1n-t0k";
const SECRET_IN = "OWNER-MOCK-HTML-SECRET";
const SECRET_OUT = "NEXT-MOCK-REPLY-SECRET";

function textOnlyAdapter() {
  return {
    canPark: true,
    textOnly: true,
    start({ id, emit }) {
      setImmediate(() => emit("session", { sessionId: `sess-${id}` }));
      return {
        pid: 6000, ready: Promise.resolve(),
        send(text) { emit("status", { status: "running" }); emit("output", { text: `${SECRET_OUT}:${text}` }); emit("status", { status: "idle" }); },
        cancel() {}, kill() {},
      };
    },
  };
}

async function setup() {
  const runner = new Runner({ dir: path.join(tmp(), "agents"), adapters: { claude: textOnlyAdapter() }, parkGraceMs: 60_000, bgProbe: null });
  const mk = (meta) => runner.create({ provider: "claude", cwd: process.cwd(), meta });
  const lead = mk({ team: "sq", lane: "art", role: "lead", labels: {} });
  const worker = mk({ team: "sq", lane: "art", role: "worker", profile: "Implement", labels: { "vs.parent": lead } });
  const seat = mk({ role: "worker", profile: "Implement", labels: { ...SEAT_LABELS } });
  const plain = mk({ team: "sq", lane: "art", role: "worker", labels: { "vs.parent": lead } });
  for (const id of [seat, plain]) runner.send(id, `PROMPT ${SECRET_IN}`);
  await new Promise((r) => setTimeout(r, 60));
  const srv = createRunnerServer(runner, { token: ADMIN, hash: "h", onShutdown() {} });
  const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
  const agentHdr = (id) => ({ "x-vs-agent-id": id, "x-vs-agent-token": runner.tokensById.get(id) });
  // `{ via: id }`: the VS server's leg of an agent spawn (runner-backend createAgent: admin bearer + the agent's headers).
  const hdr = (who) => (who === "admin" ? { authorization: `Bearer ${ADMIN}` } : who?.via ? { authorization: `Bearer ${ADMIN}`, ...agentHdr(who.via) } : agentHdr(who));
  const post = async (who, route, body) => { const r = await fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", headers: { ...hdr(who), "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, text: await r.text() }; };
  const get = async (who, route) => { const r = await fetch(`http://127.0.0.1:${port}${route}`, { headers: hdr(who) }); return { status: r.status, text: await r.text() }; };
  t_cleanup.push(async () => { srv.closeAllConnections?.(); await new Promise((r) => srv.close(r)); runner.shutdown(); });
  return { runner, ids: { lead, worker, seat, plain }, get, post };
}
const t_cleanup = [];
after(async () => { for (const f of t_cleanup) await f(); });

test("H1 runner: a verified agent reads a stub of a seat timeline; the owner (admin) and plain agents read content", async () => {
  const { ids, get } = await setup();
  for (const who of [ids.worker, ids.lead]) {
    const r = await get(who, `/agents/${ids.seat}/timeline`);
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes(SECRET_IN) && !r.text.includes(SECRET_OUT), `${who} saw seat content`);
    assert.equal(JSON.parse(r.text).redacted, true);
    const tail = await get(who, `/agents/${ids.seat}/timeline?tail=50&types=output`);
    assert.ok(!tail.text.includes(SECRET_OUT));
  }
  const owner = await get("admin", `/agents/${ids.seat}/timeline`);
  assert.ok(owner.text.includes(SECRET_OUT), "owner reads the transcript");
  const plain = await get(ids.worker, `/agents/${ids.plain}/timeline`);
  assert.ok(plain.text.includes(SECRET_OUT), "null path: a non-seat agent is unredacted");
  const status = await get(ids.worker, `/agents/${ids.seat}`);
  assert.ok(!status.text.includes(SECRET_IN) && !status.text.includes(SECRET_OUT), "status record carries no transcript text");
  const sse = await get(ids.worker, "/events");
  assert.equal(sse.status, 403, "event stream stays admin only");
});

test("H1 runner: archive scrubs the stored log, seals the id against later appends, owner read stays scrubbed", async () => {
  const { runner, ids } = await setup();
  const file = runner.store.file(ids.seat);
  assert.ok(readFileSync(file, "utf8").includes(SECRET_OUT), "precondition: content stored while live");
  runner.archive(ids.seat);
  let disk = readFileSync(file, "utf8");
  assert.ok(!disk.includes(SECRET_IN) && !disk.includes(SECRET_OUT), "stored input/reply scrubbed after archive");
  assert.ok(runner._sealedSeats.has(ids.seat));
  runner.store.append(ids.seat, "output", { text: "LATE-TAIL-SECRET" });
  runner.store.append(ids.seat, "error", { error: "LATE-ERR-SECRET" });
  disk = readFileSync(file, "utf8");
  assert.ok(!disk.includes("LATE-TAIL-SECRET") && !disk.includes("LATE-ERR-SECRET"), "archived seat stays sealed");
  assert.ok(runner.timeline(ids.seat).some((e) => e.type === "archive"), "structural events survive");
  // a non-seat agent is never scrubbed; scrub refuses it
  assert.throws(() => runner.scrubSeatTranscript(ids.plain), /not a mock seat/);
  runner.archive(ids.plain);
  assert.ok(readFileSync(runner.store.file(ids.plain), "utf8").includes(SECRET_OUT));
});

test("H1 server: handleRunnerApi stubs the timeline for read-only/agent callers, full for the owner", async () => {
  const page = { entries: [{ timestamp: "t", seqStart: 1, seqEnd: 2, item: { type: "assistant_message", text: SECRET_OUT } }] };
  const backend = {
    fetchAgentTimeline: async () => page,
    fetchAgent: async () => ({ agent: { labels: { ...SEAT_LABELS } } }),
    live: { known: new Map() },
  };
  const run = async (caller, id = "rn-seat1") => {
    const out = {};
    await handleRunnerApi({ url: `/__vibesquad/runner/agents/${id}/timeline`, method: "GET", headers: {} }, {}, { readBody: async () => ({}), sendJson: (_r, status, body) => { out.status = status; out.body = body; }, backend, caller });
    return out;
  };
  for (const caller of [{ kind: "readonly" }, { kind: "agent", id: "rn-x", token: "t" }, { kind: "loopback" }]) {
    const r = await run(caller);
    assert.equal(r.status, 200);
    assert.ok(!JSON.stringify(r.body).includes(SECRET_OUT), caller.kind);
    assert.equal(r.body.redacted, true);
  }
  assert.ok(JSON.stringify((await run({ kind: "owner" })).body).includes(SECRET_OUT), "owner unredacted");
  backend.fetchAgent = async () => ({ agent: { labels: { role: "worker" } } });
  assert.ok(JSON.stringify((await run({ kind: "agent", id: "rn-x", token: "t" })).body).includes(SECRET_OUT), "non-seat unredacted");
  backend.fetchAgent = async () => { throw new Error("gone"); };
  const failed = await run({ kind: "agent", id: "rn-x", token: "t" });
  assert.notEqual(failed.status, 200, "an unreadable record is an error, never a content leak");
  assert.ok(!JSON.stringify(failed.body).includes(SECRET_OUT));
});

// @Dra M3b fix4 H1: GET /__vibesquad/runner/events is not owner-gated; a failed seat turn's error text (turn_ended
// outcome.error.message, upstream_exit error) must never reach a non-owner stream.
function sseClient(backend, caller) {
  const req = Object.assign(new EventEmitter(), { url: "/__vibesquad/runner/events", method: "GET", headers: {} });
  const res = Object.assign(new EventEmitter(), { chunks: [], writableEnded: false, destroyed: false, writeHead() {}, write(c) { this.chunks.push(c); return true; } });
  handleRunnerApi(req, res, { readBody: async () => ({}), sendJson: () => { throw new Error("SSE route answered JSON"); }, backend, caller });
  return { text: () => res.chunks.join(""), close: () => req.emit("close") };
}
test("H1 server SSE: non-owner streams never carry seat error text; owner and non-seat agents keep it", async () => {
  const listeners = new Set();
  const seatAgent = { id: "rn-seat1", title: "Mock seat", labels: { ...SEAT_LABELS } };
  const plainAgent = { id: "rn-plain1", title: "w", labels: { role: "worker" } };
  const backend = { subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); }, live: { known: new Map([[seatAgent.id, seatAgent]]) } };
  const clients = {
    owner: sseClient(backend, { kind: "owner" }),
    readonly: sseClient(backend, { kind: "readonly" }),
    agent: sseClient(backend, { kind: "agent", id: "rn-x", token: "t" }),
    unknown: sseClient(backend, undefined),
  };
  const events = [
    { kind: "turn_ended", agentId: seatAgent.id, agent: seatAgent, turnId: "7", outcome: { kind: "failed", error: { message: `${SECRET_OUT} <html>`, quota: true } } },
    { kind: "upstream_exit", agentId: seatAgent.id, agent: seatAgent, error: `${SECRET_OUT} exit`, ts: 5 },
    { kind: "upstream_exit", agentId: seatAgent.id, error: `${SECRET_IN} no-agent`, ts: 6 }, // resolved through live.known
    { kind: "status", agentId: seatAgent.id, agent: seatAgent, from: "running", to: "idle" },
    { kind: "turn_ended", agentId: plainAgent.id, agent: plainAgent, turnId: "8", outcome: { kind: "failed", error: { message: "PLAIN-ERR" } } },
  ];
  for (const ev of events) for (const fn of listeners) fn(ev);
  for (const who of ["readonly", "agent", "unknown"]) {
    const text = clients[who].text();
    assert.ok(!text.includes(SECRET_OUT) && !text.includes(SECRET_IN), `${who} stream leaked seat text: ${text}`);
    assert.ok(text.includes(SEAT_REDACTED), `${who} still sees the seat events, stubbed`);
    assert.ok(text.includes("PLAIN-ERR"), `${who}: a non-seat agent's error is unredacted`);
    const sent = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    const ended = sent.find((e) => e.kind === "turn_ended" && e.agentId === seatAgent.id);
    assert.deepEqual(ended.outcome, { kind: "failed", error: { message: SEAT_REDACTED, quota: true } }, "structure kept for watchers/hooks");
    assert.equal(ended.turnId, "7");
    assert.equal(sent.find((e) => e.kind === "status").to, "idle");
  }
  const ownerText = clients.owner.text();
  assert.ok(ownerText.includes(SECRET_OUT) && ownerText.includes(SECRET_IN), "owner stream is unredacted");
  for (const c of Object.values(clients)) c.close();
  assert.equal(listeners.size, 0, "every stream released its listener");
  // unit: non-seat and agent-less events pass through as is
  const roster = { kind: "roster", agents: [seatAgent] };
  assert.equal(redactSeatStreamEvent(roster, () => true), roster);
  const plainEv = events[4];
  assert.equal(redactSeatStreamEvent(plainEv, () => false), plainEv);
});

test("H1 unit: redactors keep structure, drop content, are idempotent", () => {
  assert.equal(isSeatTranscript({ labels: { [SEAT_LABEL]: "1" } }), true);
  assert.equal(isSeatTranscript({ meta: { labels: { "vs.tools": "none" } } }), true);
  assert.equal(isSeatTranscript({ labels: { role: "worker" } }), false);
  assert.equal(isSeatTranscript(undefined), false);
  const ev = redactSeatEvent({ seq: 3, ts: 9, type: "output", text: SECRET_OUT, extra: { nested: SECRET_IN } });
  assert.deepEqual(ev, { seq: 3, ts: 9, type: "output", text: SEAT_REDACTED, redacted: true });
  assert.deepEqual(redactSeatEvent(ev), ev);
  assert.ok(!JSON.stringify(redactSeatEvent({ seq: 1, type: "created", systemPrompt: SECRET_IN, provider: "claude" })).includes(SECRET_IN));
  const t = redactSeatTimeline({ entries: [{ item: { type: "assistant_message", text: SECRET_OUT, extra: SECRET_IN } }], cursor: 1 });
  assert.ok(!JSON.stringify(t).includes(SECRET_OUT) && !JSON.stringify(t).includes(SECRET_IN));
});

test("M1: agent callers cannot spawn with the seat markers; the owner-internal path (no caller) and normal spawns still work", () => {
  const callers = [
    { id: "rn-l", role: "lead", team: "sq", lane: "art" },
    { id: "rn-w", role: "worker", profile: "Implement", team: "sq", lane: "art" },
    { id: "rn-o", role: "lead", team: "sq", lane: "sq" },
  ];
  const attempts = [
    { labels: { "vs.tools": "none" } }, { labels: { mockSeat: "1" } }, { labels: { "vs.tools": "all" } }, { labels: { mockSeat: "0" } },
    { "vs.tools": "none" }, { mockSeat: "1" }, { labels: { ...SEAT_LABELS } },
  ];
  for (const caller of callers) {
    for (const meta of attempts) assert.throws(() => spawnMetaForAgent(caller, meta), (e) => e.status === 403 && /mock seat/.test(e.message), `${caller.id} ${JSON.stringify(meta)}`);
    const ok = spawnMetaForAgent(caller, { labels: { custom: "x" } });
    assert.equal(ok.labels["vs.tools"], undefined);
    assert.equal(ok.labels.mockSeat, undefined);
  }
  // meta patch by an agent that sets or clears either marker is refused (protected)
  assert.ok(PROTECTED_LABEL_KEYS.includes("vs.tools") && PROTECTED_LABEL_KEYS.includes("mockSeat"));
  for (const patch of [{ labels: { "vs.tools": "none" } }, { labels: { mockSeat: "1" } }]) assert.ok(protectedMetaIn(patch).length > 0, JSON.stringify(patch));
});

test("M1 runner HTTP: an agent POST /agents or /meta with the seat markers is 403 and the seat is untouched", async () => {
  const { ids, post, runner } = await setup();
  for (const body of [{ labels: { "vs.tools": "none" } }, { labels: { mockSeat: "1" } }]) {
    for (const who of [ids.worker, ids.lead]) {
      const r = await post(who, `/agents/${ids.plain}/meta`, body);
      assert.equal(r.status, 403, `${who} ${JSON.stringify(body)} ${r.text}`);
    }
  }
  // @Dra M3b fix4 M1: the real agent spawn leg (bearer + agent headers, what POST /__vibesquad/runner/spawn sends). An
  // agent-only POST /agents is 403 "spawn via the VS server" before spawnMetaForAgent runs, so it proves nothing here.
  const spawn = (who, labels) => post({ via: who }, "/agents", { provider: "claude", cwd: process.cwd(), meta: { role: "worker", labels } });
  for (const who of [ids.worker, ids.lead]) {
    for (const labels of [{ "vs.tools": "none" }, { mockSeat: "1" }, { ...SEAT_LABELS }]) {
      const sp = await spawn(who, labels);
      assert.equal(sp.status, 403, sp.text);
      assert.match(sp.text, /mock seat/, `seat-label refusal, not a generic one: ${sp.text}`);
      assert.doesNotMatch(sp.text, /spawn via the VS server/);
    }
  }
  const before = runner.list().length;
  const okSpawn = await spawn(ids.lead, { custom: "x" });
  assert.equal(okSpawn.status, 201, `null path: the same leg without seat markers spawns: ${okSpawn.text}`);
  assert.equal(runner.list().length, before + 1);
  assert.equal(runner.status(JSON.parse(okSpawn.text).id).meta?.labels?.mockSeat, undefined);
  const agentOnly = await post(ids.lead, "/agents", { provider: "claude", cwd: process.cwd(), meta: { labels: { mockSeat: "1" } } });
  assert.equal(agentOnly.status, 403, agentOnly.text);
  const clr = await post(ids.lead, `/agents/${ids.seat}/meta`, { labels: { "vs.tools": "all", mockSeat: "0" } });
  assert.equal(clr.status, 403, clr.text);
  assert.throws(() => spawnMetaForAgent({ id: ids.worker, role: "worker", profile: "Implement", team: "sq", lane: "art" }, { labels: { "vs.tools": "none" } }), { status: 403 });
  assert.equal(runner.status(ids.seat).meta?.labels?.mockSeat ?? runner.status(ids.seat).labels?.mockSeat, "1");
});

// ---- L1: request close aborts the riff
test("L1: caller abort cancels the dispatch, returns 499, saves no version, releases the lock", async () => {
  const home = tmp();
  const opts = { homeDir: home };
  const doc = (x) => `<!doctype html><html><body><p>${x}</p></body></html>`;
  const created = await createMockHandler("demo", { html: doc("v1") }, opts);
  const id = created.body.artifactId;
  const before = listMockVersions("demo", id, opts).length;
  const ctl = new AbortController();
  let dispatchSignal, settled = false;
  const dispatch = (_p, o) => { dispatchSignal = o.signal; return new Promise((_, rej) => o.signal.addEventListener("abort", () => setTimeout(() => { settled = true; rej(new Error("cancelled")); }, 10))); };
  const p = riffHandler("demo", id, { instruction: "x" }, { ...opts, dispatch, signal: ctl.signal });
  await new Promise((r) => setTimeout(r, 20));
  ctl.abort();
  const r = await p;
  assert.equal(r.status, 499);
  assert.equal(dispatchSignal.aborted, true, "dispatcher told to cancel (seat cancelled + archived there)");
  assert.equal(settled, true, "handler waited for the cancel to settle");
  assert.equal(listMockVersions("demo", id, opts).length, before, "no version saved after abort");
  // a reply racing the abort is dropped
  const ctl2 = new AbortController();
  const r2 = await riffHandler("demo", id, { instruction: "x" }, { ...opts, signal: ctl2.signal, dispatch: async () => { ctl2.abort(); return "```html\n" + doc("late") + "\n```"; } });
  assert.equal(r2.status, 499);
  assert.equal(listMockVersions("demo", id, opts).length, before);
  // already-aborted never dispatches; null path: no signal still saves
  const ctl3 = new AbortController(); ctl3.abort();
  let called = false;
  assert.equal((await riffHandler("demo", id, { instruction: "x" }, { ...opts, signal: ctl3.signal, dispatch: async () => { called = true; return ""; } })).status, 499);
  assert.equal(called, false);
  assert.equal((await riffHandler("demo", id, { instruction: "x" }, { ...opts, dispatch: async () => "```html\n" + doc("ok") + "\n```" })).status, 201);
  assert.equal((await createFromSpecHandler("demo", { spec: "s" }, { ...opts, signal: ctl3.signal, dispatch: async () => "" })).status, 499);
});
