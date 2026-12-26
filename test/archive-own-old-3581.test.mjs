import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner } from "../runner/runner.mjs";
import { createServer } from "../runner/server.mjs";
import { createClaudeAdapter } from "../runner/adapters/claude.mjs";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "vs-archive-own-old-"));
const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

function fakeSpawn() {
  const byId = new Map();
  const impl = (_file, _args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => {
      child.exitCode = 0;
      child.emit("exit", 0, null);
    };
    child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
    child.finish = () => child.push({ type: "result", subtype: "success" });
    const agentId = opts?.env?.VS_AGENT_ID;
    setImmediate(() => child.push({ type: "system", subtype: "init", session_id: `sess-${agentId}`, model: "m" }));
    if (agentId) byId.set(agentId, child);
    return child;
  };
  impl.childOf = (id) => byId.get(id);
  return impl;
}

async function setup(t, extra = {}) {
  const dir = tmp();
  const spawnImpl = fakeSpawn();
  const runner = new Runner({
    dir,
    adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) },
    maxLive: 16,
    parkGraceMs: 60_000,
    turnCaps: { claude: 10 },
    ...extra,
  });
  const srv = createServer(runner, { token: "admin-tok" });
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  const { port } = srv.address();
  t.after(async () => {
    await new Promise((res) => srv.close(res));
    runner.shutdown();
    await tick(20);
    rmSync(dir, { recursive: true, force: true });
  });

  const callAs = async (agentId, method, urlPath, body) => {
    const tok = runner.tokensById.get(agentId) ?? "";
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: {
        "x-vs-agent-id": agentId,
        "x-vs-agent-token": tok,
        "content-type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  const spawnLead = async (labels, { finish = true } = {}) => {
    const id = runner.create({
      provider: "claude",
      cwd: process.cwd(),
      prompt: "boot",
      meta: { team: labels.team, lane: labels.lane, role: labels.role, labels },
    });
    await tick();
    if (finish) {
      spawnImpl.childOf(id).finish();
      await tick();
    }
    return id;
  };

  return { runner, spawnImpl, callAs, spawnLead };
}

test("idea-3581 happy path: live lead archives its idle direct predecessor with no unfinished workers and no undelivered messages", async (t) => {
  const { runner, callAs, spawnLead } = await setup(t);

  const oldLead = await spawnLead({ team: "sq", lane: "solid", role: "lead", ord: "1" });
  const liveLead = await spawnLead({
    team: "sq",
    lane: "solid",
    role: "lead",
    ord: "2",
    "vs.handoff-from": oldLead,
  });
  runner.updateMeta(oldLead, {
    role: "former-lead",
    labels: { team: "sq", lane: "solid", role: "former-lead", ord: "1", "handoff-successor": liveLead },
  });

  const res = await callAs(liveLead, "POST", `/agents/${oldLead}/archive`, {});
  assert.equal(res.status, 202, `expected 202, got ${res.status}: ${JSON.stringify(res.body)}`);
  assert.ok(runner.status(oldLead).archivedAt, "direct predecessor must be archived");

  // Unarchive remains forbidden for the lead on a former-lead.
  const unarch = await callAs(liveLead, "POST", `/agents/${oldLead}/unarchive`, {});
  assert.equal(unarch.status, 403, "unarchive of predecessor must remain refused");
});

test("idea-3581 refusal: non-predecessor, earlier ancestor, wrong lane, wrong Squad, and still-live lead are all refused (403)", async (t) => {
  const { runner, callAs, spawnLead } = await setup(t);

  // Chain ord1 -> ord2 -> ord3 on sq/solid
  const ord1 = await spawnLead({ team: "sq", lane: "solid", role: "lead", ord: "1" });
  const ord2 = await spawnLead({ team: "sq", lane: "solid", role: "lead", ord: "2", "vs.handoff-from": ord1 });
  runner.updateMeta(ord1, {
    role: "former-lead",
    labels: { team: "sq", lane: "solid", role: "former-lead", ord: "1", "handoff-successor": ord2 },
  });
  const ord3 = await spawnLead({ team: "sq", lane: "solid", role: "lead", ord: "3", "vs.handoff-from": ord2 });
  runner.updateMeta(ord2, {
    role: "former-lead",
    labels: { team: "sq", lane: "solid", role: "former-lead", ord: "2", "handoff-successor": ord3 },
  });

  // Earlier ancestor (ord1) is NOT ord3's direct predecessor
  assert.equal((await callAs(ord3, "POST", `/agents/${ord1}/archive`, {})).status, 403, "earlier ancestor refused");

  // Former lead on another lane of the same Squad
  const otherLaneOld = await spawnLead({ team: "sq", lane: "bug", role: "lead", ord: "1" });
  runner.updateMeta(otherLaneOld, {
    role: "former-lead",
    labels: { team: "sq", lane: "bug", role: "former-lead", ord: "1", "handoff-successor": ord3 },
  });
  assert.equal((await callAs(ord3, "POST", `/agents/${otherLaneOld}/archive`, {})).status, 403, "wrong lane refused");

  // Former lead on another Squad
  const otherSquadOld = await spawnLead({ team: "other", lane: "solid", role: "lead", ord: "1" });
  runner.updateMeta(otherSquadOld, {
    role: "former-lead",
    labels: { team: "other", lane: "solid", role: "former-lead", ord: "1", "handoff-successor": ord3 },
  });
  assert.equal((await callAs(ord3, "POST", `/agents/${otherSquadOld}/archive`, {})).status, 403, "wrong Squad refused");

  // Still-live lead (not retired) even if vs.handoff-from points to it
  const stillLive = await spawnLead({ team: "sq", lane: "art", role: "lead", ord: "1" });
  const artNext = await spawnLead({ team: "sq", lane: "art", role: "lead", ord: "2", "vs.handoff-from": stillLive });
  assert.equal((await callAs(artNext, "POST", `/agents/${stillLive}/archive`, {})).status, 403, "still-live lead refused");

  // Worker in the lane cannot archive former-lead
  const worker = await spawnLead({ team: "sq", lane: "solid", role: "worker", "vs.parent": ord3 });
  assert.equal((await callAs(worker, "POST", `/agents/${ord2}/archive`, {})).status, 403, "worker refused");
});

test("idea-3581 refusal: running predecessor is refused until idle", async (t) => {
  const { runner, spawnImpl, callAs, spawnLead } = await setup(t);

  const oldLead = await spawnLead({ team: "sq", lane: "solid", role: "lead", ord: "1" }, { finish: false });
  const liveLead = await spawnLead({
    team: "sq",
    lane: "solid",
    role: "lead",
    ord: "2",
    "vs.handoff-from": oldLead,
  });
  runner.updateMeta(oldLead, {
    role: "former-lead",
    labels: { team: "sq", lane: "solid", role: "former-lead", ord: "1", "handoff-successor": liveLead },
  });

  const refused = await callAs(liveLead, "POST", `/agents/${oldLead}/archive`, {});
  assert.equal(refused.status, 403, "running predecessor must be refused");
  assert.match(refused.body.error, /running|active turn|idle/i);
  assert.equal(runner.status(oldLead).archivedAt, null);

  // Once the turn finishes and predecessor is idle, archive succeeds
  spawnImpl.childOf(oldLead).finish();
  await tick();
  const ok = await callAs(liveLead, "POST", `/agents/${oldLead}/archive`, {});
  assert.equal(ok.status, 202, `idle predecessor should archive, got ${ok.status}: ${JSON.stringify(ok.body)}`);
  assert.ok(runner.status(oldLead).archivedAt);
});

test("idea-3581 refusal: predecessor with unfinished workers or active background shells is refused until cleared", async (t) => {
  const { runner, callAs, spawnLead } = await setup(t);

  const oldLead = await spawnLead({ team: "sq", lane: "solid", role: "lead", ord: "1" });
  // Unfinished worker spawned by oldLead before retirement (and not yet re-pointed to liveLead)
  const w1 = await spawnLead({ team: "sq", lane: "solid", role: "worker", "vs.parent": oldLead });
  const liveLead = await spawnLead({
    team: "sq",
    lane: "solid",
    role: "lead",
    ord: "2",
    "vs.handoff-from": oldLead,
  });
  runner.updateMeta(oldLead, {
    role: "former-lead",
    labels: { team: "sq", lane: "solid", role: "former-lead", ord: "1", "handoff-successor": liveLead },
  });

  const refWorker = await callAs(liveLead, "POST", `/agents/${oldLead}/archive`, {});
  assert.equal(refWorker.status, 403, "predecessor with unfinished worker must be refused");
  assert.match(refWorker.body.error, /unfinished worker/i);

  // Archive the worker -> now simulate active background shell on oldLead
  runner.archive(w1);
  const oldEntry = runner.live.get(oldLead);
  assert.ok(oldEntry);
  oldEntry.heldSince = Date.now();
  oldEntry.heldNow = [{ pid: process.pid, name: "node", cmd: "node test" }];

  const refBg = await callAs(liveLead, "POST", `/agents/${oldLead}/archive`, {});
  assert.equal(refBg.status, 403, "predecessor with active background work must be refused");
  assert.match(refBg.body.error, /background/i);

  // Clear background hold -> now archive succeeds
  oldEntry.heldSince = null;
  oldEntry.heldNow = null;
  oldEntry.heldWork = null;
  const ok = await callAs(liveLead, "POST", `/agents/${oldLead}/archive`, {});
  assert.equal(ok.status, 202, `cleared predecessor should archive, got ${ok.status}: ${JSON.stringify(ok.body)}`);
  assert.ok(runner.status(oldLead).archivedAt);
});

test("idea-3581 refusal: predecessor with undelivered messages is refused", async (t) => {
  const { runner, callAs, spawnLead } = await setup(t);

  const oldLead = await spawnLead({ team: "sq", lane: "solid", role: "lead", ord: "1" });
  const liveLead = await spawnLead({
    team: "sq",
    lane: "solid",
    role: "lead",
    ord: "2",
    "vs.handoff-from": oldLead,
  });
  runner.updateMeta(oldLead, {
    role: "former-lead",
    labels: { team: "sq", lane: "solid", role: "former-lead", ord: "1", "handoff-successor": liveLead },
  });

  // Append an unconsumed input directly to the predecessor's log (simulating an undelivered message left pending)
  runner.store.append(oldLead, "input", { text: "pending message", own: true });
  runner.folds.delete(oldLead);
  runner._foldClean.delete(oldLead);

  const refused = await callAs(liveLead, "POST", `/agents/${oldLead}/archive`, {});
  assert.equal(refused.status, 403, "predecessor with undelivered messages must be refused");
  assert.match(refused.body.error, /undelivered message/i);
  assert.equal(runner.status(oldLead).archivedAt, null);
});
