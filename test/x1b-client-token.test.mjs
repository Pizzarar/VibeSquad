// X1b (docs/PLAN_X1_IDENTITY.md): the vs CLI resolves its caller from VS_AGENT_TOKEN. Every write goes to the VS server
// with x-vs-agent-id + x-vs-agent-token (never the owner's local token), the server verifies the pair against runner
// memory and re-attributes the entry; a wrong token is a 403 from the CLI; `vs handoff` stays a packet writer; an agent
// id without a token is a 403 before anything is sent (X1d: the rollout fallback and VS_AGENT_TOKEN_REQUIRED are gone).
// A real Runner + runner HTTP server answers GET /verify-agent; the VS middleware runs on a temp VIBESQUAD_HOME.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (p) => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
const ADMIN = "adm1n-t0k";
const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "cli", "vs.mjs");

// Env first: the server modules read VIBESQUAD_HOME / teams per call; the runner store must live under it. The home
// teams.json is the one registry both the in-process server and the spawned CLI read.
const HOME = tmp("vs-x1b-home-");
process.env.VIBESQUAD_HOME = HOME;
delete process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
for (const k of ["VS_AGENT_ID", "PASEO_AGENT_ID", "VS_AGENT_TOKEN", "VS_TEAM", "VS_LANE", "VS_ROLE", "VS_DIGEST"]) delete process.env[k];

const { Runner } = await import("../runner/runner.mjs");
const { createServer: createRunnerServer, writeDiscovery } = await import("../runner/server.mjs");
const { RunnerClient } = await import("../server/backend/runner-client.mjs");
const { RunnerBackend } = await import("../server/backend/runner-backend.mjs");
const { getLocalToken } = await import("../server/auth.mjs");
const { writeInboxCards, readInboxCards } = await import("../server/inbox.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");

const TEAMS = [{ id: "sq", name: "Squad", paths: [], lanes: [{ id: "sq", name: "Hub", hub: true }, { id: "art", name: "Art" }] }];
writeFileSync(path.join(HOME, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");

function fakeAdapter() {
  return {
    canPark: true,
    start({ id, emit }) {
      setImmediate(() => emit("session", { sessionId: `sess-${id}` }));
      return { pid: 5000, ready: Promise.resolve(), send(text) { emit("status", { status: "running" }); emit("output", { text: `echo:${text}` }); emit("status", { status: "idle" }); }, cancel() {}, kill() {} };
    },
  };
}

const runnerHome = path.join(HOME, "runner");
const runner = new Runner({ dir: path.join(runnerHome, "agents"), adapters: { claude: fakeAdapter() }, parkGraceMs: 60_000, bgProbe: null });
const mk = (meta) => runner.create({ provider: "claude", cwd: HOME, meta });
const ids = {
  overlord: mk({ team: "sq", lane: "sq", role: "lead", labels: {} }),
  lead: mk({ team: "sq", lane: "art", role: "lead", labels: {} }),
  buddy: mk({ team: "sq", lane: "art", role: "brainstorm", labels: {} }),
};
ids.worker = mk({ team: "sq", lane: "art", role: "worker", profile: "Implement", labels: { "vs.parent": ids.lead } });
ids.digest = mk({ team: "sq", lane: "art", role: "worker", profile: "Pre-check - Flash", labels: { digestFor: ids.worker } });
const runnerSrv = createRunnerServer(runner, { token: ADMIN, hash: "h" });
const runnerPort = await listen(runnerSrv);
writeDiscovery(runnerHome, { port: runnerPort, token: ADMIN });
const runnerHits = []; // every request the runner saw (X1d R1 H1: an agent shell must never reach it with the admin bearer)
runnerSrv.on("request", (req) => runnerHits.push({ url: req.url, admin: Boolean(req.headers.authorization), agent: req.headers["x-vs-agent-id"] ?? null }));

const backend = new RunnerBackend({ client: new RunnerClient({ home: runnerHome, env: {} }), hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
const api = createVibesquadMiddleware(ROOT, { backend });
const hits = [];
const vsSrv = http.createServer((req, res) => {
  hits.push({ method: req.method, url: req.url.split("?")[0], headers: { ...req.headers } });
  api(req, res, () => { res.statusCode = 404; res.end("no"); });
});
const vsPort = await listen(vsSrv);
after(async () => { await close(vsSrv); await close(runnerSrv); runner.shutdown(); });
const OWNER_TOKEN = getLocalToken(); // creates HOME/local-token, as a started server would
const tokenOf = (id) => runner.tokensById.get(id);

/** Run the real CLI as `who` (an agent id, with its right token unless `token` is given; "" = the owner's shell). Async: the VS server lives in this process. */
function vs(args, { who = "", token, extra = {} } = {}) {
  const env = { ...process.env, VIBESQUAD_HOME: HOME, VIBESQUAD_PORT: String(vsPort), VS_AGENT_ID: who, PASEO_AGENT_ID: who, VS_AGENT_TOKEN: token ?? (who ? tokenOf(who) : "") };
  for (const k of ["VS_TEAM", "VS_LANE", "VS_ROLE", "VS_DIGEST"]) delete env[k];
  Object.assign(env, extra);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, cwd: HOME, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr, json: () => JSON.parse(stdout.trim().split(String.fromCharCode(10)).map((l) => l.replace(String.fromCharCode(13), "")).at(-1)) }));
  });
}
const laneLog = () => (existsSync(path.join(HOME, "logs", "sq--art.jsonl")) ? readFileSync(path.join(HOME, "logs", "sq--art.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []);
const lastHit = () => hits.at(-1);

test("vs log: an agent with a token posts to /vs-log with agent headers only; the server attributes the entry from runner memory", async () => {
  const before = hits.length;
  const r = await vs(["log", "done", "finished the thing", "--ref", ids.lead], { who: ids.worker });
  assert.equal(r.status, 0, r.stderr);
  const entry = r.json();
  assert.deepEqual([entry.agent, entry.type, entry.refs], [ids.worker, "done", [ids.worker]], "a worker's done refs itself, whatever --ref said");
  assert.equal(hits.length, before + 1);
  const h = lastHit();
  assert.deepEqual([h.method, h.url], ["POST", "/__vibesquad/vs-log"]);
  assert.deepEqual([h.headers["x-vs-agent-id"], h.headers["x-vs-agent-token"]], [ids.worker, tokenOf(ids.worker)]);
  assert.equal(h.headers["x-vibesquad-token"], undefined, "an agent with a token never sends the owner's local token");
  assert.equal(h.headers.cookie, undefined);
  assert.equal(laneLog().at(-1).agent, ids.worker);
  // a lead keeps its types; the server saw the lead's own token
  const lead = await vs(["log", "decision", "we go with b"], { who: ids.lead });
  assert.equal(lead.status, 0, lead.stderr);
  assert.deepEqual([lead.json().agent, lead.json().type], [ids.lead, "decision"]);
  assert.equal(lastHit().headers["x-vs-agent-id"], ids.lead);
  // the digest worker's done is attributed to it with refs forced to the worker it digests
  const dg = await vs(["log", "done", "worker finished", "--ref", ids.lead], { who: ids.digest });
  assert.equal(dg.status, 0, dg.stderr);
  assert.deepEqual([dg.json().agent, dg.json().refs], [ids.digest, [ids.worker]]);
});

test("vs log: a wrong or missing token is a 403 and nothing is written; `you` / worker decision / --digest are refused client-side", async () => {
  const n = laneLog().length;
  const wrong = await vs(["log", "decision", "spoof"], { who: ids.lead, token: "not-the-token" });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /403/);
  const missing = await vs(["log", "decision", "spoof"], { who: ids.lead, token: "" });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /403/);
  assert.equal(laneLog().length, n, "no entry landed");
  const you = await vs(["log", "you", "I am the owner"], { who: ids.lead });
  assert.notEqual(you.status, 0);
  assert.match(you.stderr, /owner's/);
  const dec = await vs(["log", "decision", "nope"], { who: ids.worker });
  assert.notEqual(dec.status, 0);
  assert.match(dec.stderr, /role=worker cannot write/);
  const dig = await vs(["log", "done", "as digest", "--digest"], { who: ids.worker });
  assert.notEqual(dig.status, 0);
  assert.match(dig.stderr, /--digest \/ VS_DIGEST is ignored/);
  const digEnv = await vs(["log", "done", "as digest"], { who: ids.worker, extra: { VS_DIGEST: "1" } });
  assert.notEqual(digEnv.status, 0);
  assert.match(digEnv.stderr, /--digest \/ VS_DIGEST is ignored/);
  assert.equal(laneLog().length, n);
  // the real digest may pass --digest (a no-op: its record decides)
  const realDigest = await vs(["log", "metric", "digested", "--digest"], { who: ids.digest });
  assert.equal(realDigest.status, 0, realDigest.stderr);
});

test("X1d guard: an agent id without a token is a 403 before anything is sent (vs log, vs inbox triage, vs restart): no request reaches the VS server, the owner's local token never leaves the process, nothing is written; the owner's shell still posts with the local token", async () => {
  const n = laneLog().length;
  const before = hits.length;
  const noToken = await vs(["log", "decision", "pre-X1a child"], { who: ids.lead, token: "" });
  assert.notEqual(noToken.status, 0, "an id without a token no longer rides the owner header");
  assert.match(noToken.stderr, /403/);
  const flagged = await vs(["log", "decision", "flag says fallback"], { who: ids.lead, token: "", extra: { VS_AGENT_TOKEN_REQUIRED: "0" } });
  assert.notEqual(flagged.status, 0, "the X1a-X1b rollout flag is gone");
  assert.match(flagged.stderr, /403/);
  writeInboxCards([{ id: "idea-x1d", text: "x1d card", teamId: "sq", laneId: "art", status: "parked", createdAt: "2026-11-11T00:00:00.000Z" }]);
  const triage = await vs(["inbox", "triage", "--archive", "idea-x1d"], { who: ids.lead, token: "" });
  assert.notEqual(triage.status, 0);
  assert.match(triage.stderr, /403/, "the record on disk alone no longer passes the triage gate");
  assert.equal(readInboxCards().find((c) => c.id === "idea-x1d")?.status, "parked", "the card is untouched");
  const restart = await vs(["restart"], { who: ids.overlord, token: "" });
  assert.notEqual(restart.status, 0);
  assert.match(restart.stderr, /403/, "the Overlord's record on disk alone no longer passes the restart gate");
  assert.equal(hits.length, before, "nothing reached the VS server");
  assert.equal(laneLog().length, n, "no entry landed");
  const owner = await vs(["log", "you", "owner says hi"]);
  assert.equal(owner.status, 0, owner.stderr);
  assert.equal(owner.json().type, "you");
  assert.equal(lastHit().headers["x-vibesquad-token"], OWNER_TOKEN);
  assert.equal(lastHit().headers["x-vs-agent-id"], undefined);
});

test("vs inbox triage: a verified lead archives through the server; a worker and --delete are refused before any card is looked at; a wrong token is 403", async () => {
  writeInboxCards([
    { id: "idea-1", text: "sq card", teamId: "sq", laneId: "art", status: "parked", createdAt: "2026-11-11T00:00:00.000Z" },
    { id: "idea-2", text: "sq card 2", teamId: "sq", laneId: "art", status: "parked", createdAt: "2026-11-11T00:00:00.000Z" },
  ]);
  const status = (id) => readInboxCards().find((c) => c.id === id)?.status;
  const w = await vs(["inbox", "triage", "--archive", "idea-nope"], { who: ids.worker });
  assert.notEqual(w.status, 0);
  assert.match(w.stderr, /leads and Buddies of the card's Squad/, "role first: no card lookup for a worker");
  const wrong = await vs(["inbox", "triage", "--archive", "idea-1"], { who: ids.lead, token: "bad" });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /403/);
  assert.equal(status("idea-1"), "parked");
  const del = await vs(["inbox", "triage", "--delete", "idea-1"], { who: ids.lead });
  assert.notEqual(del.status, 0);
  assert.match(del.stderr, /owner-only/);
  const before = hits.length;
  const ok = await vs(["inbox", "triage", "--archive", "idea-1"], { who: ids.lead });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /archived idea-1/);
  assert.equal(status("idea-1"), "archived");
  assert.equal(hits.length, before + 1);
  assert.deepEqual([lastHit().url, lastHit().headers["x-vs-agent-id"], lastHit().headers["x-vibesquad-token"]], ["/__vibesquad/inbox/triage", ids.lead, undefined]);
  const buddy = await vs(["inbox", "triage", "--park", "idea-2"], { who: ids.buddy });
  assert.equal(buddy.status, 0, buddy.stderr);
  assert.equal(status("idea-2"), "parked");
  // the owner's shell may delete (through the server, with the local token)
  const own = await vs(["inbox", "triage", "--delete", "idea-2"]);
  assert.equal(own.status, 0, own.stderr);
  assert.equal(status("idea-2"), undefined);
  assert.equal(lastHit().headers["x-vibesquad-token"], OWNER_TOKEN);
});

test("vs handoff from a lead writes the packet and makes no HTTP call", async () => {
  const before = hits.length;
  const r = await vs(["handoff"], { who: ids.lead });
  assert.equal(r.status, 0, r.stderr);
  const packet = path.join(HOME, "teams", "sq", "packet-art.md");
  assert.equal(r.stdout.trim(), packet);
  assert.ok(existsSync(packet));
  assert.equal(hits.length, before, "no request reached the VS server");
});

test("vs restart from an agent shell: the gate verifies the token with the runner (a worker is refused, a wrong token is 403); nothing is launched", async () => {
  const worker = await vs(["restart"], { who: ids.worker });
  assert.notEqual(worker.status, 0);
  assert.match(worker.stderr, /only the owner or the Overlord/);
  const wrong = await vs(["restart"], { who: ids.overlord, token: "bad" });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /403/);
  const scrubbed = await vs(["restart"], { extra: { VIBESQUAD_HOME: tmp("vs-x1b-nohome-") } });
  assert.notEqual(scrubbed.status, 0);
  assert.match(scrubbed.stderr, /no owner proof/, "a scrubbed shell with no local token is not the owner");
  assert.doesNotMatch(scrubbed.stderr, /x-vibesquad-token|local-token|\.vibesquad|VIBESQUAD_|readable local token/i);
});

test("owner verbs (pair, devices, open, host-key, archive --sweep) never run from an agent shell and make no server call", async () => {
  const before = hits.length;
  for (const args of [["pair"], ["devices"], ["devices", "revoke", "x"], ["open"], ["host-key"], ["host-key", "show"], ["host-key", "rotate"], ["archive", "--sweep"]]) {
    const r = await vs(args, { who: ids.overlord });
    assert.notEqual(r.status, 0, args.join(" "));
    assert.match(r.stderr, /owner verb/, args.join(" "));
  }
  assert.equal(hits.length, before, "no request reached the VS server");
});

// ---------- X1b review R1 (Bug17): H1 an empty id without owner proof is not the owner; M1 a leftover token is not the owner ----------
test("R1 H1: a scrubbed shell (no agent id, no local token) is refused on vs inbox triage (--delete and --archive) and vs log you; nothing is written", async () => {
  const home = tmp("vs-x1b-scrubbed-");
  writeFileSync(path.join(home, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");
  writeInboxCards([{ id: "idea-s1", text: "scrubbed card", teamId: "sq", laneId: "art", status: "parked", createdAt: "2026-11-11T00:00:00.000Z" }], home);
  const status = () => readInboxCards(home).find((c) => c.id === "idea-s1")?.status;
  const before = hits.length;
  for (const args of [["inbox", "triage", "--delete", "idea-s1"], ["inbox", "triage", "--archive", "idea-s1"], ["log", "you", "I am the owner"], ["log", "decision", "as nobody"]]) {
    const r = await vs(args, { extra: { VIBESQUAD_HOME: home } });
    assert.notEqual(r.status, 0, args.join(" "));
    assert.match(r.stderr, /no owner proof/, args.join(" "));
    assert.doesNotMatch(r.stderr, /x-vibesquad-token|local-token|\.vibesquad|VIBESQUAD_|readable local token/i, args.join(" "));
  }
  assert.equal(status(), "parked", "the card is untouched");
  assert.equal(existsSync(path.join(home, "logs")), false, "no log file was written");
  assert.equal(hits.length, before, "nothing reached the VS server");
});

test("R1 M1: a leftover VS_AGENT_TOKEN with the agent id cleared is not the owner: triage/log/restart are refused and the local token is never sent", async () => {
  writeInboxCards([{ id: "idea-m1", text: "m1 card", teamId: "sq", laneId: "art", status: "parked", createdAt: "2026-11-11T00:00:00.000Z" }]);
  const before = hits.length;
  const leftover = { extra: { VS_AGENT_TOKEN: tokenOf(ids.lead) } }; // who = "" (ids cleared), HOME holds the owner's local token
  const del = await vs(["inbox", "triage", "--delete", "idea-m1"], leftover);
  assert.notEqual(del.status, 0);
  assert.match(del.stderr, /403/);
  assert.equal(readInboxCards().find((c) => c.id === "idea-m1")?.status, "parked");
  const you = await vs(["log", "you", "owner?"], leftover);
  assert.notEqual(you.status, 0);
  assert.match(you.stderr, /403|owner/);
  const restart = await vs(["restart"], leftover);
  assert.notEqual(restart.status, 0);
  assert.match(restart.stderr, /no owner proof/);
  const pair = await vs(["pair"], leftover);
  assert.notEqual(pair.status, 0);
  assert.match(pair.stderr, /owner verb/);
  // X1d: an incomplete (id, token) pair is refused in-process, before any socket opens (X1b refused it at the server).
  assert.equal(hits.length, before, "nothing reached the VS server, so the local token was never presented either");
  // masked id: PASEO_AGENT_ID="" must not hide VS_AGENT_ID (the lead still logs as itself)
  const masked = await vs(["log", "decision", "still me"], { who: ids.lead, extra: { PASEO_AGENT_ID: "" } });
  assert.equal(masked.status, 0, masked.stderr);
  assert.equal(masked.json().agent, ids.lead);
});

// ---------- X1d: the verified-lead triage paths that used to live on the record-based local gate ----------
test("X1d: a verified lead can --set-status and --merge through the server (--merge archives its sources); the server re-checks the role from runner memory", async () => {
  writeInboxCards([
    { id: "idea-m-a", text: "merge target", teamId: "sq", laneId: "art", status: "parked", createdAt: "2026-11-11T00:00:00.000Z" },
    { id: "idea-m-b", text: "merge source", teamId: "sq", laneId: "art", status: "parked", createdAt: "2026-11-11T00:00:00.000Z" },
  ]);
  const status = (id) => readInboxCards().find((c) => c.id === id)?.status;
  const before = hits.length;
  const set = await vs(["inbox", "triage", "--set-status", "idea-m-a", "--status", "accepted"], { who: ids.lead });
  assert.equal(set.status, 0, set.stderr);
  assert.equal(status("idea-m-a"), "accepted");
  const m = await vs(["inbox", "triage", "--merge", "idea-m-a", "idea-m-b"], { who: ids.lead });
  assert.equal(m.status, 0, m.stderr);
  assert.deepEqual([status("idea-m-a"), status("idea-m-b")], ["accepted", "archived"]);
  assert.equal(hits.length, before + 2, "both went through the VS server");
  for (const h of hits.slice(before)) assert.deepEqual([h.url, h.headers["x-vs-agent-id"], h.headers["x-vibesquad-token"]], ["/__vibesquad/inbox/triage", ids.lead, undefined]);
  // a verified worker is refused with the role message (the gate ran after verification, before any card lookup)
  const w = await vs(["inbox", "triage", "--set-status", "idea-m-a", "--status", "archived"], { who: ids.worker });
  assert.notEqual(w.status, 0);
  assert.match(w.stderr, /leads and Buddies of the card's Squad/);
  assert.equal(status("idea-m-a"), "accepted");
});

// ---------- X1d review R1 (Bug18) H1: vs archive verifies the caller; an agent shell never reaches the runner as admin ----------
test("X1d R1 H1 guard: vs archive from an agent shell goes through verifyCaller: a leftover token with the id cleared, or an id without a token, is 403 before any socket (the runner sees no request, nothing is archived); vs inspect / vs logs refuse the same way; a verified worker cannot archive its lead; a verified lead archives its lane worker", async () => {
  const victim = mk({ team: "sq", lane: "art", role: "worker", labels: { "vs.parent": ids.lead } });
  const rh = runnerHits.length;
  const vh = hits.length;
  const leftover = await vs(["archive", ids.lead], { extra: { VS_AGENT_TOKEN: tokenOf(ids.worker) } });
  assert.notEqual(leftover.status, 0, "a leftover token with the id cleared is not admin");
  assert.match(leftover.stderr, /403/);
  const noToken = await vs(["archive", ids.lead], { who: ids.worker, token: "" });
  assert.notEqual(noToken.status, 0);
  assert.match(noToken.stderr, /403/);
  for (const args of [["inspect", ids.lead], ["logs", ids.lead]]) {
    const r = await vs(args, { extra: { VS_AGENT_TOKEN: tokenOf(ids.worker) } });
    assert.notEqual(r.status, 0, args.join(" "));
    assert.match(r.stderr, /403/, `${args.join(" ")}: ${r.stderr}`);
  }
  assert.equal(runnerHits.length, rh, "the runner saw no request (admin or otherwise)");
  assert.equal(hits.length, vh, "nothing reached the VS server");
  assert.ok(!runner.status(ids.lead)?.archivedAt, "the lead is not archived");
  // a verified worker is in scope for the runner, which refuses archiving its lead
  const w = await vs(["archive", ids.lead], { who: ids.worker });
  assert.notEqual(w.status, 0);
  assert.match(w.stderr, /403|may not archive/, "the runner scope rule refuses (its own message, after verification)");
  assert.ok(!runner.status(ids.lead)?.archivedAt);
  // a verified lead archives a worker in its lane; every archive call the runner saw carried agent headers, never the bearer
  const ok = await vs(["archive", victim], { who: ids.lead });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).archived, true); // the CLI pretty-prints the result
  assert.ok(runner.status(victim)?.archivedAt, "the worker is archived");
  const archives = runnerHits.slice(rh).filter((h) => h.url.endsWith("/archive"));
  assert.ok(archives.length >= 1);
  for (const h of archives) assert.deepEqual([h.admin, Boolean(h.agent)], [false, true], `${h.url}: an archive rode the admin bearer`);
});
