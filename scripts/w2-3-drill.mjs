#!/usr/bin/env node
// One Chat W2-3 revert-all DRILL (docs/PLAN_ONE_CHAT_W2.md W2-3 gate). Report: docs/lanes/studio-scheduler/W2_3_DRILL.md.
//
// ISOLATED: every run gets a fresh VIBESQUAD_HOME under --scratch, seeded with a COPY of the real teams.json (read-only).
// The live ~/.vibesquad runtime is never written, the live runner is never contacted (discovery is <home>/runner/runner.json).
//
// Per run: a fake runner (simulated leads + running workers; records every input and every cancel/archive/stop call) and a
// forked server child that imports server/serve.mjs's production `server` (handle: auth + API middleware) and wires
// startIdleLaneKick({ runner: sharedRunnerBackend(), rootDir }) exactly like serve.mjs, except a short tickMs.
//
// usage: node scripts/w2-3-drill.mjs --scratch <dir> [--runs 10] [--tick-ms 200] [--real-teams <path>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { fetchWithLocalToken, localTokenPath } from "../server/local-token.mjs";
import { modelRowOf } from "../server/provider-registry.mjs";

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), "..");
const TEAM = "vibesquad";
const OWNER_REPLY = lane => `OWNER-REPLY ${lane}: ship it after the drill (${lane})`;

// ---------------------------------------------------------------- child: the production server against the drill home
async function child() {
  let renames = 0;
  const realRename = fs.renameSync;
  const teamsFile = path.join(process.env.VIBESQUAD_HOME, "teams.json");
  fs.renameSync = (from, to) => {
    if (path.resolve(String(to)) === teamsFile) renames++;
    return realRename(from, to);
  };
  const { server } = await import("../server/serve.mjs");
  const { getLocalToken } = await import("../server/auth.mjs");
  const { startIdleLaneKick } = await import("../server/idle-lane-kick.mjs");
  const { sharedRunnerBackend } = await import("../server/backend/index.mjs");
  getLocalToken();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const runner = sharedRunnerBackend();
  const ik = startIdleLaneKick({ runner, rootDir: ROOT, tickMs: Number(process.env.DRILL_TICK_MS || 200) });
  process.on("message", async m => {
    if (m?.q === "renames") process.send({ a: "renames", renames });
    else if (m?.q === "reset") { renames = 0; process.send({ a: "reset" }); }
    else if (m?.q === "agents") {
      try { process.send({ a: "agents", agents: (await runner.listAgents()).map(x => ({ id: x.id, status: x.status, role: x.labels?.role, lane: x.labels?.lane })) }); }
      catch (e) { process.send({ a: "agents", error: String(e?.message ?? e) }); }
    } else if (m?.q === "stop") { ik.stop(); server.close(); process.exit(0); }
  });
  process.send({ a: "ready", port: server.address().port });
  // keep alive
  setInterval(() => {}, 1 << 30);
}

// ---------------------------------------------------------------- driver
function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
const sha1 = buf => createHash("sha1").update(buf).digest("hex");
const sleep = ms => new Promise(r => setTimeout(r, ms));

function seedTeams(real) {
  const d = structuredClone(real);
  const vs = d.teams.find(t => t.id === TEAM);
  vs.controller = "one-chat"; // project default
  const set = (id, c) => { const l = vs.lanes.find(x => x.id === id); if (!l) throw new Error("seed: no lane " + id); l.controller = c; };
  set("release-desk", "classic");   // override against the default
  set("perfection", "classic");     // override against the default
  set("bug-chaser", "one-chat");    // redundant override (same as default)
  set("desk", "one-chat");          // redundant override
  for (const l of vs.lanes) if (l.id !== "release-desk" && l.id !== "perfection" && l.controller === undefined) { /* inherit */ }
  // Another project: a one-chat lane override that a VibeSquad revert must NOT touch.
  const efi = d.teams.find(t => t.id === "efi");
  efi.lanes.find(l => l.id === "ui-lab").controller = "one-chat";
  return d;
}

// Live lanes: [lane, workers]. release-desk is a classic override: a lead + reply, never reverted, must stay untouched.
const LIVE = [["vibesquad", 1], ["bug-chaser", 2], ["desk", 2], ["boring-mode", 1], ["usage", 1], ["release-desk", 1]];

function agentsFor() {
  const now = Date.now();
  const recs = [];
  const model = "claude-opus-5-5";
  const rec = (id, lane, role, status, extra = {}) => ({
    id, provider: modelRowOf(model).provider, model, cwd: ROOT, status, createdAt: now - 3600_000, updatedAt: now - 1800_000,
    meta: { title: `${role} ${lane}`, labels: { team: TEAM, lane, role, ...extra } },
  });
  for (const [lane, n] of LIVE) {
    recs.push(rec(`lead-${lane}`, lane, "lead", "idle"));
    for (let i = 1; i <= n; i++) recs.push(rec(`wk-${lane}-${i}`, lane, "worker", "running", { "vs.parent": `lead-${lane}` }));
  }
  return recs;
}

async function startFakeRunner(home) {
  const recs = agentsFor();
  const inputs = [];
  const destructive = [];
  let seq = 1;
  const srv = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const send = (code, body) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
    const u = new URL(req.url, "http://x");
    if (req.method === "GET" && u.pathname === "/health") return send(200, { ok: true });
    if (req.method === "GET" && u.pathname === "/write-seq") return send(200, { boot: "drill", seq });
    if (req.method === "GET" && u.pathname === "/agents") return send(200, { agents: recs, writeSeq: { boot: "drill", seq } });
    const m = u.pathname.match(/^\/agents\/([^/]+)(?:\/([a-z-]+))?$/);
    if (m && req.method === "GET" && !m[2]) {
      const r = recs.find(x => x.id === decodeURIComponent(m[1]));
      return r ? send(200, r) : send(404, { error: "not found" });
    }
    if (m && req.method === "POST" && m[2] === "input") {
      inputs.push({ at: performance.now(), id: decodeURIComponent(m[1]), body: raw ? JSON.parse(raw) : {} });
      return send(200, { ok: true, queued: false });
    }
    if (req.method !== "GET") destructive.push({ method: req.method, path: u.pathname });
    return send(404, { error: "drill fake runner: unsupported" });
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const rdir = path.join(home, "runner");
  fs.mkdirSync(rdir, { recursive: true });
  fs.writeFileSync(path.join(rdir, "runner.json"), JSON.stringify({ port: srv.address().port, pid: process.pid }));
  fs.writeFileSync(path.join(rdir, "token"), randomUUID(), { mode: 0o600 });
  return { srv, recs, inputs, destructive };
}

function startChild(home, tmp, tickMs) {
  const env = { ...process.env, VIBESQUAD_HOME: home, TMPDIR: tmp, VS_TEST_TMPDIR: tmp, DRILL_TICK_MS: String(tickMs),
    VIBESQUAD_START_RUNNER: "0", VS_RUNNER_HOOKS: "0" };
  for (const k of ["VS_AGENT_ID", "VS_AGENT_TOKEN", "PASEO_AGENT_ID", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PORT", "VIBESQUAD_IGNORE_HOME_TEAMS"]) delete env[k];
  const child = fork(SELF, ["--child"], { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const log = [];
  child.stdout.on("data", d => log.push(String(d)));
  child.stderr.on("data", d => log.push(String(d)));
  const ask = q => new Promise(res => {
    const on = m => { if (m?.a === q) { child.off("message", on); res(m); } };
    child.on("message", on);
    child.send({ q });
  });
  const ready = new Promise((res, rej) => {
    child.on("message", m => { if (m?.a === "ready") res(m); });
    child.once("exit", c => rej(new Error("child exited " + c + "\n" + log.join(""))));
  });
  return { child, ask, ready, log };
}

async function main() {
  const scratch = path.resolve(arg("--scratch", ""));
  if (!arg("--scratch")) throw new Error("--scratch <dir> required");
  const realHome = path.join(os.homedir(), ".vibesquad");
  if (scratch === realHome || !path.relative(realHome, scratch).startsWith("scratch")) {
    throw new Error("refusing: --scratch must be a managed scratch dir under ~/.vibesquad/scratch");
  }
  const runs = Number(arg("--runs", "10"));
  const tickMs = Number(arg("--tick-ms", "200"));
  const tmp = path.join(os.homedir(), ".cache", "vs-test-tmp", "w2-3-drill");
  fs.mkdirSync(tmp, { recursive: true });
  process.env.TMPDIR = tmp;
  const realTeamsPath = arg("--real-teams", path.join(realHome, "teams.json"));
  const realBytes = fs.readFileSync(realTeamsPath);
  const realRev = sha1(realBytes);
  const real = JSON.parse(realBytes);

  const results = [];
  for (let run = 1; run <= runs; run++) {
    const home = path.join(scratch, `run-${String(run).padStart(2, "0")}`, "home");
    fs.rmSync(path.dirname(home), { recursive: true, force: true });
    fs.mkdirSync(home, { recursive: true });
    process.env.VIBESQUAD_HOME = home; // this driver's own owner-replies / teams-file calls
    results.push(await oneRun(run, home, tmp, tickMs, real));
    process.stdout.write(`run ${run}: patch ${results.at(-1).patchMs.toFixed(1)} ms, reprime ${results.at(-1).reprimeMs?.toFixed(1)} ms, ` +
      `checks ${Object.entries(results.at(-1).checks).filter(([, v]) => !v.pass).map(([k]) => k).join(",") || "all PASS"}\n`);
  }
  const after = sha1(fs.readFileSync(realTeamsPath));
  const out = { realTeamsPath, realRevBefore: realRev, realRevAfter: after, realUntouched: realRev === after, tickMs, results };
  fs.writeFileSync(path.join(scratch, "drill-results.json"), JSON.stringify(out, null, 2));
  const ms = results.map(r => r.patchMs).sort((a, b) => a - b);
  const rp = results.map(r => r.reprimeMs).filter(Number.isFinite).sort((a, b) => a - b);
  const med = a => a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
  console.log(JSON.stringify({
    patchMs: { min: ms[0], median: med(ms), max: ms.at(-1), all: results.map(r => +r.patchMs.toFixed(1)) },
    reprimeMs: rp.length ? { min: rp[0], median: med(rp), max: rp.at(-1), all: results.map(r => r.reprimeMs == null ? null : +r.reprimeMs.toFixed(1)) } : null,
    allUnder5000: results.every(r => r.patchMs < 5000),
    realUntouched: out.realUntouched,
    failing: results.flatMap(r => Object.entries(r.checks).filter(([, v]) => !v.pass).map(([k, v]) => `run${r.run}:${k}:${v.detail}`)),
  }, null, 2));
}

async function oneRun(run, home, tmp, tickMs, real) {
  const { patchTeamsRegistryAsync, laneControllerOf, teamsRevision, projectControllerOf } = await import("../server/teams-file.mjs");
  const { withReplyLane } = await import("../server/owner-replies.mjs");
  const file = path.join(home, "teams.json");
  const seeded = seedTeams(real);
  fs.writeFileSync(file, JSON.stringify(seeded, null, 2) + "\n");
  const checks = {};
  const check = (k, pass, detail = "") => { checks[k] = { pass: !!pass, detail: String(detail) }; };

  const runner = await startFakeRunner(home);
  // Owner reply stored for every live lane (B7b store), delivered once to the lead as a chat (runner accepted).
  const leadOf = lane => ({ id: `lead-${lane}`, status: "idle", labels: { team: TEAM, lane, role: "lead" } });
  const replySeq = {};
  for (const [lane] of LIVE) {
    const r = await withReplyLane({ teamId: TEAM, laneId: lane }, store =>
      store.deliver({ kind: "chat", agent: leadOf(lane), chips: "", text: OWNER_REPLY(lane), send: async () => ({ ok: true }) }));
    replySeq[lane] = r.seq;
  }
  const replyFiles = Object.fromEntries(LIVE.map(([lane]) => [lane, path.join(home, "owner-replies", `${TEAM}.${lane}.json`)]));

  const c = startChild(home, tmp, tickMs);
  const { port } = await c.ready;
  const patch = body => fetchWithLocalToken("/api/teams", {
    port,
    file: localTokenPath(home),
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    // Let the idle kick see every lead idle (idleSince) on at least two ticks before the revert.
    await sleep(tickMs * 4);
    const inputsBefore = runner.inputs.length;
    const pre = JSON.parse(fs.readFileSync(file, "utf8"));
    const vsLanes = pre.teams.find(t => t.id === TEAM).lanes.map(l => l.id);
    const preOneChat = vsLanes.filter(l => laneControllerOf(TEAM, l, pre) === "one-chat");
    const preOverrides = pre.teams.find(t => t.id === TEAM).lanes.filter(l => l.controller !== undefined).map(l => l.id);
    check("seed:project-one-chat", projectControllerOf(TEAM, pre) === "one-chat" && preOneChat.length === vsLanes.length - 2 && preOverrides.length === 4,
      `default=${projectControllerOf(TEAM, pre)} lanes=${vsLanes.length} oneChat=${preOneChat.length} overrides=${preOverrides.join("/")}`);
    const revBefore = teamsRevision(file);
    await c.ask("reset");

    // (1) the timed revert
    const t0 = performance.now();
    const res = await patch({ op: "revertAllControllers", teamId: TEAM, revision: revBefore });
    const body = await res.json();
    const t1 = performance.now();
    const patchMs = t1 - t0;
    check("1:http-200", res.status === 200, `status=${res.status}`);
    check("1:under-5000ms", patchMs < 5000, `${patchMs.toFixed(1)} ms`);

    // (2) every lane effectively classic, default classic, overrides cleared, ONE write
    const post = JSON.parse(fs.readFileSync(file, "utf8"));
    const vsPost = post.teams.find(t => t.id === TEAM);
    const stillOneChat = vsPost.lanes.map(l => l.id).filter(l => laneControllerOf(TEAM, l, post) !== "classic");
    check("2:all-lanes-classic", stillOneChat.length === 0, `non-classic=${stillOneChat.join(",") || "none"} of ${vsPost.lanes.length}`);
    check("2:default-classic", vsPost.controller === "classic" && projectControllerOf(TEAM, post) === "classic", `team.controller=${vsPost.controller}`);
    const leftOverrides = vsPost.lanes.filter(l => l.controller !== undefined).map(l => l.id);
    check("2:overrides-cleared", leftOverrides.length === 0 && JSON.stringify([...body.cleared].sort()) === JSON.stringify([...preOverrides].sort()),
      `left=${leftOverrides.join(",") || "none"} cleared=${(body.cleared ?? []).join(",")}`);
    check("2:reverted-list", JSON.stringify(body.reverted) === JSON.stringify(preOneChat), `reverted=${body.reverted?.length} expected=${preOneChat.length}`);
    const { renames } = await c.ask("renames");
    const revAfter = teamsRevision(file);
    check("2:one-write", renames === 1 && revAfter !== revBefore && body.revision === revAfter, `renames=${renames} rev ${revBefore.slice(0, 8)}->${revAfter.slice(0, 8)} body.rev=${String(body.revision).slice(0, 8)}`);
    const efiPost = post.teams.find(t => t.id === "efi");
    check("2:other-project-untouched", laneControllerOf("efi", "ui-lab", post) === "one-chat" &&
      JSON.stringify(post.teams.filter(t => t.id !== TEAM)) === JSON.stringify(seeded.teams.filter(t => t.id !== TEAM)),
      `efi/ui-lab=${efiPost.lanes.find(l => l.id === "ui-lab").controller}`);

    // (3) owner reply survives and is delivered on the classic re-prime; workers kept
    const want = LIVE.map(([l]) => l).filter(l => preOneChat.includes(l));
    let reprimeMs = null;
    const deadline = performance.now() + 15000;
    for (;;) {
      const got = want.filter(l => runner.inputs.slice(inputsBefore).some(i => i.id === `lead-${l}` && /Classic control restored/.test(i.body.text)));
      if (got.length === want.length) { reprimeMs = runner.inputs.filter(i => /Classic control restored/.test(i.body.text)).map(i => i.at).reduce((a, b) => Math.max(a, b), 0) - t0; break; }
      if (performance.now() > deadline) break;
      await sleep(50);
    }
    const primes = runner.inputs.slice(inputsBefore);
    const detail = [];
    let replyOk = true;
    for (const lane of want) {
      const msg = primes.find(i => i.id === `lead-${lane}` && /Classic control restored/.test(i.body.text));
      const has = !!msg && msg.body.text.includes(OWNER_REPLY(lane));
      const state = JSON.parse(fs.readFileSync(replyFiles[lane], "utf8"));
      const kept = state.reply?.text === OWNER_REPLY(lane) && state.reply.seq === replySeq[lane];
      const rejected = state.targets.find(t => t.id === `lead-${lane}`)?.rejected === replySeq[lane];
      if (!has || !kept || !rejected) replyOk = false;
      detail.push(`${lane}:${has ? "delivered" : "MISSING"}${kept ? "+kept" : "+LOST"}${rejected ? "+acked" : ""}`);
    }
    check("3:owner-reply-delivered-after-revert", replyOk && reprimeMs != null, detail.join(" "));
    // The classic-override lane (never one-chat) gets no re-prime; its stored reply is untouched and still deliverable.
    const rd = await withReplyLane({ teamId: TEAM, laneId: "release-desk" }, s => s.savedFor(leadOf("release-desk"), { restore: true }));
    const rdPrimed = primes.some(i => i.id === "lead-release-desk");
    check("3:classic-lane-reply-intact", rd?.text === OWNER_REPLY("release-desk") && !rdPrimed, `saved=${!!rd} primed=${rdPrimed}`);
    const dupPrimes = want.filter(l => primes.filter(i => i.id === `lead-${l}`).length !== 1);
    check("3:one-reprime-per-lane", dupPrimes.length === 0, `dup=${dupPrimes.join(",") || "none"}`);
    const workerInputs = primes.filter(i => i.id.startsWith("wk-"));
    const agentsView = await c.ask("agents");
    const workers = (agentsView.agents ?? []).filter(a => a.role === "worker");
    const expectedWorkers = LIVE.reduce((n, [, w]) => n + w, 0);
    check("3:workers-kept", runner.destructive.length === 0 && workerInputs.length === 0 && workers.length === expectedWorkers && workers.every(w => w.status === "running"),
      `destructive=${runner.destructive.length} workerInputs=${workerInputs.length} serverView=${workers.length}/${expectedWorkers} running=${workers.filter(w => w.status === "running").length} ${agentsView.error ?? ""}`);

    // (4) idempotence: second revert is a no-op, no write
    await c.ask("reset");
    const bytes4 = fs.readFileSync(file);
    const r4 = await patch({ op: "revertAllControllers", teamId: TEAM });
    const b4 = await r4.json();
    const ren4 = (await c.ask("renames")).renames;
    check("4:idempotent-noop", r4.status === 200 && b4.reverted?.length === 0 && b4.cleared?.length === 0 && ren4 === 0 &&
      fs.readFileSync(file).equals(bytes4) && b4.revision === revAfter, `status=${r4.status} reverted=${b4.reverted?.length} cleared=${b4.cleared?.length} renames=${ren4}`);

    // (5) stale revision: re-flip, then revert with the pre-flip revision
    const flip = await patch({ op: "setProjectController", teamId: TEAM, controller: "one-chat" });
    await flip.json();
    await c.ask("reset");
    const bytes5 = fs.readFileSync(file);
    const r5 = await patch({ op: "revertAllControllers", teamId: TEAM, revision: revAfter });
    const b5 = await r5.json();
    const ren5 = (await c.ask("renames")).renames;
    check("5:stale-revision-409", r5.status === 409 && /teams.json changed/.test(b5.error) && ren5 === 0 && fs.readFileSync(file).equals(bytes5) &&
      projectControllerOf(TEAM, JSON.parse(bytes5)) === "one-chat", `status=${r5.status} error=${b5.error} renames=${ren5}`);

    // (6) whole-registry fault: duplicate lane ids -> 409 REGISTRY_AMBIGUOUS, nothing changes
    for (const [name, mutate] of [
      ["dup-lane-exact", d => d.teams.find(t => t.id === TEAM).lanes.push({ id: "desk" })],
      ["dup-lane-case", d => d.teams.find(t => t.id === TEAM).lanes.push({ id: "Desk" })],
      ["dup-team-other-project", d => d.teams.push({ id: "EFI", lanes: [{ id: "x" }] })],
    ]) {
      const d = structuredClone(seeded);
      mutate(d);
      fs.writeFileSync(file, JSON.stringify(d, null, 2) + "\n");
      const bytes6 = fs.readFileSync(file);
      await c.ask("reset");
      const r6 = await patch({ op: "revertAllControllers", teamId: TEAM });
      const b6 = await r6.json();
      const ren6 = (await c.ask("renames")).renames;
      check(`6:ambiguous-409:${name}`, r6.status === 409 && b6.code === "REGISTRY_AMBIGUOUS" && ren6 === 0 && fs.readFileSync(file).equals(bytes6),
        `status=${r6.status} code=${b6.code} renames=${ren6} collisions=${JSON.stringify(b6.collisions ?? null).slice(0, 120)}`);
    }
    return { run, patchMs, reprimeMs, revBefore, revAfter, reverted: body.reverted?.length, cleared: body.cleared, checks, rawBody1: { ok: body.ok, teamId: body.teamId, revision: body.revision, reverted: body.reverted, cleared: body.cleared },
      samplePrime: primes.find(i => i.id === "lead-desk")?.body.text ?? null, childLogTail: c.log.join("").slice(-2000) };
  } finally {
    c.child.send({ q: "stop" });
    await Promise.race([once(c.child, "exit"), sleep(3000)]);
    if (c.child.exitCode === null) c.child.kill("SIGKILL");
    runner.srv.close();
    runner.srv.closeAllConnections?.();
  }
}

if (process.argv[2] === "--child") await child();
else await main();
