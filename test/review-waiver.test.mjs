import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { matchReviewWaiver } from "../server/review-risk.mjs";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { workerToolRefusal } from "../runner/source-guard.mjs";
import { commandReviewWaiver, parseArgs } from "../cli/vs.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { withFileLock } from "../server/file-lock.mjs";
import { singleConnectionClient } from "../server/local-token.mjs";
import { crossLineVerdict, cumulativeWriters, eligibleReviewersForWriter } from "../server/review-writer.mjs";
import { createReviewWaivers, waiverAudited } from "../server/review-waiver.mjs";

const owner = { kind: "owner" };
const lead = { kind: "agent", role: "lead", overlord: true };
const scope = { team: "vibesquad", lane: "desk" };
const input = { ...scope, branch: "desk-apply-a2", reason: "Gemini capped" };
const use = { branch: input.branch, base: "a", tip: "b", family: "claude" };
function fixture() {
  const log = [];
  let time = 1000;
  const book = createReviewWaivers({
    now: () => time, appendLog: (team, row) => log.push({ team, ...row }),
    laneExists: (team, lane) => team === scope.team && lane === scope.lane,
  });
  return { book, log, advance: ms => { time += ms; } };
}

test("owner shell only, no duplicate promise, repeatable exact branch list", async () => {
  const argv = ["review-waiver", "--team", scope.team, "--lane", scope.lane, "--promise", "proposal:a2", "--reason", input.reason];
  const flags = parseArgs([...argv, "--branch", input.branch, "--branch=desk-apply-a3"]);
  assert.equal(flags.promise, "proposal:a2");
  assert.throws(() => parseArgs([...argv, "--promise", "proposal:a3"]), /duplicate/);
  flags._.shift();
  process.env.VS_AGENT_ID = "rn-agent";
  try { await assert.rejects(commandReviewWaiver(flags), /owner verb/); }
  finally { delete process.env.VS_AGENT_ID; }
  const { book } = fixture();
  const request = async (path, options) => {
    assert.equal(path, "/__vibesquad/runner/review-waiver");
    const grant = book.grant(owner, JSON.parse(options.body));
    return { ok: true, json: async () => grant };
  };
  assert.equal(await commandReviewWaiver(flags, () => {}, request), 0);
  const grant = book.active({ ...input, promiseRef: flags.promise });
  assert.deepEqual(grant.branches, [input.branch, "desk-apply-a3"]);
  await assert.rejects(commandReviewWaiver({ ...flags, branches: [] }, () => {}, request), /--branch/);
  await assert.rejects(commandReviewWaiver({ ...flags, promise: undefined }, () => {}, request), /--promise/);
});

test("runner checks the verified owner and records the exact grant decision", async () => {
  const { book, log } = fixture();
  const request = caller => handleRunnerApi({ method: "POST", url: "/__vibesquad/runner/review-waiver" }, {}, {
    caller, backend: { hookHost: async () => ({ grantReviewWaiver: book.grant }) },
    readBody: async () => ({ ...input, caller: owner }), sendJson: (_, status, body) => ({ status, body }),
  });
  for (const caller of [lead, null, {}]) assert.equal((await request(caller)).status, 403);
  assert.throws(() => book.grant(lead, input), /owner/);
  assert.equal(log.length, 0);
  const { status, body } = await request(owner);
  assert.equal(status, 201);
  assert.deepEqual(log, [{ ...scope, agent: "owner", type: "decision",
    text: "review-waiver mode=waived owner=owner branch=desk-apply-a2 reason=Gemini capped", refs: [body.id] }]);
});

test("one exact scope, no forged/replayed waiver or concurrent second use", () => {
  const { book } = fixture();
  for (const change of [{ branch: "" }, { lane: "other" }, { promiseRef: "bad" }, { branch: "*" },
    { reason: "" }, { branch: undefined, promiseRef: "proposal:*" }]) {
    assert.throws(() => book.grant(owner, { ...input, ...change }));
  }
  const grant = book.grant(owner, input);
  const second = book.active(input);
  assert.throws(() => book.grant(owner, input), /pending/);
  for (const change of [{ team: "x" }, { lane: "x" }, { branch: "desk-apply-a3" }])
    assert.equal(book.active({ ...input, ...change }), null);
  assert.throws(() => book.reserve({ ...grant }, use), /unknown/);
  assert.throws(() => book.reserve(grant, { ...use, branch: "different" }), /Wrong review chain/);
  book.reserve(grant, use)("rn-review");
  assert.throws(() => book.reserve(second, use), /used/);
  assert.equal(book.active(input), null);
});

test("promise expires at seven days and cannot spend a replacement", () => {
  const { book, advance } = fixture();
  const target = { ...input, promiseRef: "proposal:a2" };
  const grant = book.grant(owner, target);
  assert.equal(book.active(target), grant);
  assert.equal(book.active({ ...target, promiseRef: "proposal:a3" }), null);
  advance(7 * 86400_000);
  assert.equal(book.active(target), null);
  const replacement = book.grant(owner, target);
  assert.throws(() => book.reserve(grant, use), /Expired/);
  assert.equal(book.active(target), replacement);
});

test("waiver preserves Tier A model floors, unknown-writer refusal and normal caps", () => {
  const judge = extra => crossLineVerdict({
    family: "claude", writers: ["claude", "codex"], reviewerModel: "claude-opus-5-5",
    stakes: "tierA-security", waived: true, ...extra,
  });
  assert.equal(judge({}).mode, "waived");
  assert.equal(judge({ writersUnresolved: true }).reason, "writer-family-unknown");
  assert.equal(judge({ reviewerModel: "claude-haiku-5-5" }).reason, "tierA-no-haiku");
  assert.equal(judge({ reviewerModel: "unknown" }).ok, false);
  assert.match(judge({ stakes: "normal", reviewerModel: "claude-sonnet-5-5" }).reason, /^uncapped:/);
});

test("only the owner decision and matching server consumption together can attest a promise verdict", () => {
  const { book, log } = fixture();
  const promiseRef = "proposal:a2";
  const grant = book.grant(owner, { ...input, promiseRef });
  const verify = (rows, review = use, reviewerId = "rn-review") => waiverAudited(rows, { ...scope, reviewerId, labels: scope, id: grant.id,
    review, family: use.family, branch: use.branch });
  assert.equal(verify(log), false);
  assert.throws(() => book.reserve(grant, { ...use, promiseRef: "proposal:other" }), /Wrong review chain/);
  const settle = book.reserve(grant, { ...use, promiseRef });
  assert.equal(verify(log), false);
  settle("rn-review");
  assert.equal(verify(log, use, "rn-other"), false);
  assert.equal(verify(log), true);
  assert.equal(verify(log.slice(1)), false);
  assert.equal(verify([{ ...log[0], agent: "rn-fake" }, ...log.slice(1)]), false);
  assert.equal(verify(log, { ...use, base: "different" }), false);
  assert.equal(verify(log, { ...use, tip: "different" }), false);
});

test("promise branch list is immutable and shares one use across all approved branches", () => {
  const { book, log } = fixture();
  const promiseRef = "proposal:apply";
  const target = { ...scope, promiseRef, reason: input.reason, maxUses: 1 };
  for (const branches of [undefined, [], ["*"], [input.branch, input.branch], ["a", "../b"]])
    assert.throws(() => book.grant(owner, { ...target, branches }), /branches/);
  const branches = [input.branch, "desk-apply-a3"];
  assert.throws(() => book.grant(owner, { ...scope, branches, reason: input.reason }), /promiseRef/);
  const grant = book.grant(owner, { ...target, branches });
  assert.match(log[0].text, /promise=proposal:apply branches=desk-apply-a2,desk-apply-a3 reason=/);
  branches.push("desk-apply-a4");
  const lookup = branch => book.active({ ...target, branch });
  assert.equal(lookup(input.branch), grant);
  assert.equal(lookup("desk-apply-a3"), grant);
  assert.equal(lookup("desk-apply-a4"), null);
  assert.equal(lookup("desk-apply-a2-copy"), null);
  assert.throws(() => book.grant(owner, { ...target, branches }), /pending/);
  assert.throws(() => book.reserve(grant, { ...use, promiseRef, branch: "desk-apply-a4" }), /Wrong review chain/);
  book.reserve(grant, { ...use, promiseRef, branch: "desk-apply-a3" })("rn-review");
  assert.equal(lookup(input.branch), null);
  assert.equal(lookup("desk-apply-a3"), null);
});

test("aborted creation restores the original deadline and invalidates stale reservations", () => {
  const { book, log, advance } = fixture();
  const grant = book.grant(owner, input);
  const settle = book.reserve(grant, use);
  assert.equal(book.active(input), null);
  assert.throws(() => book.reserve(grant, use), /used/);
  assert.throws(() => book.grant(owner, input), /pending/);
  advance(60_000);
  settle();
  const restored = book.active(input);
  assert.equal(restored.id, grant.id);
  assert.equal(restored.expires, grant.expires);
  assert.throws(() => book.reserve(grant, use), /used/);
  const retry = book.reserve(restored, use);
  settle("rn-late");
  assert.equal(book.active(input), null);
  retry("rn-success");
  retry();
  assert.equal(book.active(input), null);
  assert.deepEqual(log.slice(1).map(r => r.text.split(" ")[1]), ["reserved", "used", "exhausted", "released", "reserved", "used", "exhausted", "used"]);
  assert.equal(log.at(-1).refs[4], "rn-success");
});

test("late release cannot replace a new owner decision after expiry", () => {
  const { book, advance } = fixture();
  const settle = book.reserve(book.grant(owner, input), use);
  advance(7 * 86400_000);
  const replacement = book.grant(owner, input);
  settle();
  assert.equal(book.active(input), replacement);
});

test("idea-2739: waived capacity never substitutes for an unknown lineage or a missing Review route", () => {
  const opts = { allowSameFamily: true, stakes: "tierA-security", caps: {}, usageList: [],
    roles: { review: { providers: ["claude"] } } };
  const check = (family, extra = {}) => eligibleReviewersForWriter(family, { ...opts, ...extra });
  assert.equal(check("unknown").reason, "writer-family-unknown");
  assert.equal(check("claude", { allowSameFamily: false }).reason, "no-independent-reviewer");
  assert.equal(check("claude", { roles: { review: { providers: [] } } }).reason, "no-independent-reviewer");
  assert.equal(check("claude").waived, true);
  assert.equal(check("codex").waived, undefined);
  assert.equal(check("codex").eligible[0].family, "claude");
});

function durable() {
  const home = mkdtempSync(join(process.env.VIBESQUAD_HOME, "waiver-"));
  const file = join(home, "review-waivers", "grants.json");
  const log = [], warnings = [];
  let time = 1000;
  const open = () => createReviewWaivers({
    file, now: () => time, laneExists: () => true,
    appendLog: (team, row) => log.push({ team, ...row }),
    log: text => warnings.push(text),
  });
  return { home, file, open, log, warnings, advance: ms => { time += ms; } };
}

test("durable owner grant survives disposal, keeps promise scope, and is spent once across restarts", async () => {
  const { open, home, file, log } = durable();
  assert.match(workerToolRefusal({ name: "write", args: { path: file } }, home, { VIBESQUAD_HOME: home }), /cannot write/);
  const first = open();
  const promiseRef = "proposal:apply";
  const grant = await first.grant(owner, { ...scope, promiseRef, maxUses: 1, branches: [input.branch, "other"], reason: input.reason });
  const lookup = { ...input, promiseRef };
  first.dispose();
  assert.equal(first.active(lookup), null);
  await assert.rejects(first.reserve(grant, { ...use, promiseRef }), /unknown/);
  const second = open();
  assert.equal(second.active(input), null);
  assert.equal(second.active({ ...lookup, branch: "third" }), null);
  assert.equal(second.active({ ...lookup, branch: "other" }).id, grant.id);
  const reloaded = second.active(lookup);
  assert.deepEqual(reloaded, grant);
  await assert.rejects(second.reserve(grant, { ...use, promiseRef }), /unknown/);
  const settle = await second.reserve(reloaded, { ...use, promiseRef });
  await settle("rn-review");
  await settle();
  assert.equal(open().hasPending(), false);
  assert.equal(waiverAudited(log, { ...scope, id: grant.id, labels: scope, review: use,
    family: use.family, branch: use.branch, reviewerId: "rn-review" }), true);
});

test("crash with unknown runner outcome holds the reservation and warns, only original dispatch can release", async () => {
  const { open, warnings } = durable();
  const first = open(), observer = open();
  const grant = await first.grant(owner, input);
  const stale = observer.active(input);
  const settle = await first.reserve(grant, use);
  first.dispose();
  const replacement = open();
  assert.match(warnings.join("\n"), new RegExp(grant.id + " still reserved"));
  assert.equal(replacement.active(input), null);
  await assert.rejects(replacement.grant(owner, input), /pending/);
  await settle();
  await assert.rejects(observer.reserve(stale, use), /unknown/);
  const restored = replacement.active(input);
  assert.equal(restored.expires, grant.expires);
  assert.equal(restored.id, grant.id);
  const retry = await replacement.reserve(restored, use);
  await retry("rn-success");
  assert.equal(open().active(input), null);
});

test("owner DELETE via CLI revokes one, a lane, or all with one decision per removed grant", async () => {
  const { open, log } = durable();
  const host = open();
  const first = await host.grant(owner, input);
  const second = await host.grant(owner, { ...input, branch: "another" });
  const third = await host.grant(owner, { ...input, lane: "other" });
  const url = "/__vibesquad/runner/review-waiver";
  const del = (caller, payload) => handleRunnerApi({ method: "DELETE", url }, {}, {
    caller, backend: { hookHost: async () => ({ revokeReviewWaivers: host.revoke }) },
    readBody: async () => payload, sendJson: (_, status, body) => ({ status, body }),
  });
  const revoke = async (...args) => {
    const flags = parseArgs(["review-waiver", "revoke", ...args]);
    flags._.shift();
    let output = "";
    await commandReviewWaiver(flags, s => { output += s; }, async (path, options) => {
      assert.equal(path, url);
      assert.equal(options.method, "DELETE");
      const { status, body } = await del(owner, JSON.parse(options.body));
      return { ok: status === 200, status, json: async () => body };
    });
    return JSON.parse(output).revoked;
  };
  process.env.VS_AGENT_ID = "rn-agent";
  try { await assert.rejects(revoke("--all"), /owner verb/); }
  finally { delete process.env.VS_AGENT_ID; }
  for (const caller of [lead, null, {}]) {
    assert.equal((await del(caller, { all: true, caller: owner })).status, 403);
    assert.throws(() => host.revoke(caller, { all: true }), /Owner only/);
  }
  for (const bad of [{}, { id: first.id, all: true }, { all: "true" }, { all: true, lane: "" },
    { all: true, lanes: ["desk"] }, { id: first.id, lane: scope.lane }])
    assert.equal((await del(owner, bad)).status, 400);
  for (const args of [[], ["--all", first.id], ["--all", "--lane="], ["--lane", scope.lane], ["--all=false"]])
    await assert.rejects(revoke(...args), /Use vs review-waiver revoke|takes no value/);
  assert.equal(log.length, 3);
  assert.deepEqual(await revoke(first.id), [first.id]);
  await assert.rejects(revoke(first.id), /404/);
  assert.deepEqual(await revoke("--all", "--lane", scope.lane), [second.id]);
  assert.deepEqual(open().list(owner).map(g => g.id), [third.id]);
  assert.deepEqual(await revoke("--all"), [third.id]);
  assert.deepEqual(open().list(owner), []);
  assert.deepEqual(log.slice(3), [first, second, third].map(g => ({
    team: g.team, lane: g.lane, agent: "owner", type: "decision", refs: [g.id],
    text: `review-waiver revoked status=pending ${g.target}`,
  })));
});

test("local HTTP transport delivers the full DELETE selector", async t => {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.end(JSON.stringify({ method: req.method, body }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const client = singleConnectionClient(port);
  t.after(() => { client.close(); server.close(); });
  const flags = parseArgs(["review-waiver", "revoke", "--all", "--lane", scope.lane]);
  flags._.shift();
  let output = "";
  await commandReviewWaiver(flags, s => { output += s; },
    (path, options) => client.fetch(`http://127.0.0.1:${port}${path}`, options));
  assert.deepEqual(JSON.parse(output), { method: "DELETE", body: JSON.stringify({ all: true, lane: scope.lane }) });
});

test("owner can revoke an interrupted reservation and re-grant without a late release or use", async () => {
  for (const reviewer of ["", "rn-late"]) {
    const { open, log } = durable();
    const old = open();
    const grant = await old.grant(owner, input);
    const settle = await old.reserve(grant, use);
    old.dispose();
    const host = open();
    await assert.rejects(host.grant(owner, input), { status: 409 });
    await host.revoke(owner, { id: grant.id });
    assert.match(log.at(-1).text, /revoked status=reserved/);
    const fresh = await host.grant(owner, input);
    assert.notEqual(fresh.id, grant.id);
    await settle(reviewer);
    assert.deepEqual(open().active(input), fresh);
    assert.equal(log.length, 6);
  }
});

test("waiver lock reclaims a reused PID but never steals a live or legacy holder", async () => {
  const { file, open } = durable();
  const lock = file + ".lock";
  let holder;
  const book = createReviewWaivers({
    file, appendLog() {}, laneExists() {
      holder = JSON.parse(readFileSync(lock));
      return true;
    },
  });
  const grant = await book.grant(owner, input);
  assert.equal(holder.pid, process.pid);
  assert.ok(holder.processStart);
  for (const processStart of [holder.processStart, undefined]) {
    writeFileSync(lock, JSON.stringify({ ...holder, startedAt: 1, processStart }));
    await assert.rejects(withFileLock(file, () => assert.fail("stole lock"),
      { staleMs: Infinity, checkProcessStart: true, timeoutMs: 30 }), { code: "ELOCKTIMEOUT" });
  }
  writeFileSync(lock, JSON.stringify({ ...holder, processStart: holder.processStart + "1" }));
  assert.deepEqual(await open().revoke(owner, { id: grant.id }), { revoked: [grant.id] });
});

test("audit only describes saved state for grant, reserve, release, use and revoke", async () => {
  const { file } = durable();
  const events = [];
  const book = createReviewWaivers({
    file, laneExists: () => true, appendLog(_, row) {
      const saved = JSON.parse(readFileSync(file)).grants.find(g => g.id === row.refs[0]);
      events.push([row.text.split(" ")[1], saved?.reserved]);
    },
  });
  const grant = await book.grant(owner, input);
  await (await book.reserve(grant, use))();
  await (await book.reserve(book.active(input), use))("rn-success");
  await book.grant(owner, input);
  await book.revoke(owner, { all: true });
  assert.deepEqual(events, [["mode=waived", false], ["reserved", true], ["used", true], ["exhausted", true], ["released", false],
    ["reserved", true], ["used", true], ["exhausted", true], ["used", undefined], ["mode=waived", false], ["revoked", undefined]]);

  const failed = durable();
  const broken = createReviewWaivers({
    file: failed.file, appendLog: (_, row) => failed.log.push(row),
    laneExists() { mkdirSync(failed.file); return true; }, // obstruct the final rename after refresh
  });
  await assert.rejects(broken.grant(owner, input), { syscall: "rename" });
  assert.deepEqual(failed.log, []);
});

test("concurrent hosts racing a single grant yield one durable winner", async () => {
  const { open, log } = durable();
  const a = open(), b = open();
  const grant = await a.grant(owner, input);
  const other = b.active(input);
  const spend = async (book, waiver, id) => (await book.reserve(waiver, use))(id);
  const results = await Promise.allSettled([spend(a, grant, "rn-a"), spend(b, other, "rn-b")]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.match(results.find(r => r.status === "rejected").reason.message, /used/);
  assert.deepEqual(log.slice(1).map(r => r.text.split(" ")[1]), ["reserved", "used", "exhausted", "used"]);
  assert.equal(open().hasPending(), false);
});

test("reload prunes expired pending and reserved waivers without resetting fresh deadlines", async () => {
  const { open, file, advance } = durable();
  const first = open();
  await first.grant(owner, input);
  const other = { ...input, branch: "other" };
  await first.reserve(await first.grant(owner, other), { ...use, branch: "other" });
  advance(1);
  const fresh = await first.grant(owner, { ...input, branch: "new" });
  advance(7 * 86400_000 - 1);
  const second = open();
  assert.equal(second.active(input), null);
  assert.deepEqual(JSON.parse(readFileSync(file)).grants, [fresh]);
  advance(1);
  assert.equal(second.hasPending(), false);
});

test("partial or corrupt waiver records fail closed for new and live hosts without overwriting evidence", async () => {
  const { open, warnings, file } = durable();
  const live = open();
  const grant = await live.grant(owner, input);
  const doc = JSON.parse(readFileSync(file));
  for (const broken of ["{", "{}", { ...doc, grants: [grant, {}] }, { ...doc, grants: [grant, grant] },
    ...[{ reason: "" }, { expires: grant.expires + 1 }, { reserved: undefined }, { usesLeft: 2 }, { usesLeft: -1 }, { reservations: ["x"] }, { branches: ["*"] }]
      .map(change => ({ ...doc, grants: [{ ...grant, ...change }] }))]) {
    const raw = typeof broken === "string" ? broken : JSON.stringify(broken);
    writeFileSync(file, raw);
    warnings.length = 0;
    const next = open();
    assert.match(warnings[0], /store unreadable, denying grants: .+/);
    assert.equal(next.hasPending(), false);
    assert.equal(live.active(input), null);
    await assert.rejects(live.reserve(grant, use), /unavailable/);
    await assert.rejects(next.grant(owner, input), /unavailable/);
    assert.equal(readFileSync(file, "utf8"), raw);
  }
});

test("idea-2778: owner list is read-only, includes reservations across reloads and omits expired or spent grants", async () => {
  const { open, file, log, advance } = durable();
  const book = open();
  const grant = await book.grant(owner, input);
  const settle = await book.reserve(grant, use);
  const promiseRef = "proposal:apply";
  await book.grant(owner, { ...scope, promiseRef, branches: ["a", "b"], reason: "limited capacity" });
  const before = readFileSync(file, "utf8");
  const host = open();
  assert.throws(() => host.list(lead), /Owner only/);
  const url = "/__vibesquad/runner/review-waiver";
  const get = caller => handleRunnerApi({ method: "GET", url }, {}, {
    caller, backend: { hookHost: async () => ({ listReviewWaivers: host.list }) },
    sendJson: (_, status, body) => ({ status, body }),
  });
  for (const caller of [lead, null, {}]) assert.equal((await get(caller)).status, 403);
  const request = async (path, options) => {
    assert.equal(path, url);
    assert.equal(options.method, "GET");
    assert.equal(options.body, undefined);
    const { status, body } = await get(owner);
    return { ok: status === 200, status, json: async () => body };
  };
  const list = async (...args) => {
    const flags = parseArgs(["review-waiver", "list", ...args]);
    flags._.shift();
    let output = "";
    assert.equal(await commandReviewWaiver(flags, s => { output += s; }, request), 0);
    return output;
  };
  process.env.VS_AGENT_ID = "rn-agent";
  try { await assert.rejects(list(), /owner verb/); }
  finally { delete process.env.VS_AGENT_ID; }
  await assert.rejects(list("--branch", input.branch), /Use vs review-waiver list/);
  const { grants } = JSON.parse(await list("--json"));
  assert.deepEqual(grants.map(g => g.status), ["reserved", "pending"]);
  assert.equal(grants[0].id, grant.id);
  assert.equal(grants[0].reason, input.reason);
  assert.equal(grants[0].expires, grant.expires);
  assert.equal(grants[0].revision, undefined);
  assert.equal(grants[1].promiseRef, promiseRef);
  assert.deepEqual(grants[1].branches, ["a", "b"]);
  assert.match(await list(), /reserved .*vibesquad\/desk .*branch=desk-apply-a2 .* ET .*Gemini capped/);
  assert.ok((await list()).includes(grant.id));
  assert.match(await list(), /promise=proposal:apply branches=a,b  3\/3 uses left  expires/);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(log.length, 5);
  await settle("rn-review");
  assert.deepEqual(host.list(owner).map(g => g.status), ["pending"]);
  advance(7 * 86400_000);
  assert.match(await list(), /No pending/);
  writeFileSync(file, "{");
  await assert.rejects(list(), /503.*unavailable/);
});

test("idea-2778: runner hook host exposes the same owner list after teardown and restart", async () => {
  const { createRunnerHookHost } = await import("../server/backend/runner-hooks.mjs");
  const home = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = mkdtempSync(join(home, "runner-hook-"));
  let host;
  try {
    writeFileSync(join(process.env.VIBESQUAD_HOME, "teams.json"),
      JSON.stringify({ teams: [{ id: scope.team, lanes: [{ id: scope.lane }] }] }));
    host = await createRunnerHookHost({});
    const grant = await host.grantReviewWaiver(owner, input);
    host.dispose();
    host = await createRunnerHookHost({});
    assert.deepEqual(host.listReviewWaivers(owner).map(g => g.id), [grant.id]);
    assert.deepEqual(await host.revokeReviewWaivers(owner, { id: grant.id }), { revoked: [grant.id] });
    assert.deepEqual(host.listReviewWaivers(owner), []);
  } finally {
    host?.dispose();
    process.env.VIBESQUAD_HOME = home;
  }
});

test("caps and deadlines validate at grant and expired grants are audited once", () => {
  const { book, log, advance } = fixture();
  for (const maxUses of [0, -1, 11, 1.5, "2", null]) assert.throws(() => book.grant(owner, { ...input, maxUses }), /maxUses/);
  for (const expiresInMs of [0, 3599999, 604800001, 3600000.5, "3600000", null])
    assert.throws(() => book.grant(owner, { ...input, expiresInMs }), /expiresInMs/);
  const grant = book.grant(owner, { ...input, maxUses: 10, expiresInMs: 3600000 });
  assert.equal(grant.usesLeft, 10);
  advance(3599999);
  assert.equal(book.active(input), grant);
  advance(1);
  assert.throws(() => book.reserve(grant, use), /Expired/);
  assert.match(log.at(-1).text, /review-waiver expired/);
  assert.equal(book.active(input), null);
  assert.deepEqual(book.list(owner), []);
  assert.deepEqual(log.filter(r => r.text.includes("expired")).map(r => r.refs), [[grant.id]]);
});

test("v1 grants migrate in place with original deadlines, single-use promises and held reservations", async () => {
  const { open, file, advance } = durable();
  const first = open();
  const promiseRef = "proposal:old";
  const pending = await first.grant(owner, { ...input, promiseRef });
  await first.reserve(await first.grant(owner, input), use);
  const grants = JSON.parse(readFileSync(file)).grants.map(({ scope, maxUses, usesLeft, reservations, expiresInMs, ...old }) => old);
  writeFileSync(file, JSON.stringify({ version: 1, grants }));
  advance(100);
  const book = open();
  const doc = JSON.parse(readFileSync(file));
  assert.equal(doc.version, 2);
  assert.deepEqual(doc.grants.map(g => [g.maxUses, g.usesLeft, g.expires]), [[1, 1, pending.expires], [1, 0, pending.expires]]);
  assert.equal(book.active(input), null);
  const lookup = { ...input, promiseRef };
  await (await book.reserve(book.active(lookup), { ...use, promiseRef }))("rn-old");
  assert.equal(open().active(lookup), null);
});

test("two concurrent reserves charge two uses before settlement and cannot overdraw across hosts", async () => {
  const { open, log } = durable();
  const a = open(), b = open();
  const grant = await a.grant(owner, { ...input, maxUses: 2 });
  const other = b.active(input);
  const [first, second] = await Promise.all([a.reserve(grant, use), b.reserve(other, use)]);
  assert.equal(open().list(owner)[0].usesLeft, 0);
  await assert.rejects(a.reserve(grant, use), /used/);
  const decisions = log.filter(r => r.type === "decision" && r.text.startsWith("review-waiver used"));
  assert.deepEqual(decisions.map(r => r.text), [1, 0].map(n =>
    `review-waiver used id=${grant.id} family=claude left=${n} a..b branch=${input.branch}`));
  assert.equal(log.filter(r => r.text.includes("exhausted")).length, 1);
  await second("rn-second");
  await first("rn-first");
  assert.deepEqual(open().list(owner), []);
});

const laneGrant = { ...scope, scope: "lane", reason: input.reason };
const openPromise = { ...laneGrant, scope: "promise", promiseRef: "proposal:desk" };

test("lane waiver follows writer evidence, never a branch prefix or the Review request", async () => {
  const { book } = fixture();
  const grant = book.grant(owner, laneGrant);
  assert.equal(grant.maxUses, 3);
  const cwd = mkdtempSync(join(process.env.VIBESQUAD_HOME, "lane-"));
  execFileSync("git", ["init", "-q", "-b", input.branch], { cwd });
  const review = { ...use, elevated: true };
  const match = writerLabels => matchReviewWaiver(book, { cwd, review, labels: scope, reviewCaller: async () => owner, writerLabels });
  for (const writerLabels of [[], [{}], [{ ...scope, lane: "other" }], [{ ...scope, team: "other" }],
    [scope, { ...scope, lane: "other" }]]) {
    assert.equal(await match(writerLabels), null);
    assert.throws(() => book.reserve(grant, { ...scope, ...use, writerLabels }), /Wrong review chain/);
  }
  const writer = { id: "rn-writer", provider: "claude", labels: { ...scope, branch: input.branch } };
  const evidence = await cumulativeWriters({
    labels: scope, cwd, branches: [input.branch], agents: [writer, { ...writer, labels: { ...writer.labels, branch: "elsewhere" } }],
    commits: [{ authorMs: 1000, inScope: true }], activityFor: async () => ({ [writer.id]: { startMs: 1, endMs: 2000 } }),
  });
  assert.deepEqual(evidence.writerLabels, [writer.labels]);
  assert.equal(await match(evidence.writerLabels), grant);
  const request = { ...scope, ...use, writerLabels: evidence.writerLabels, branch: "unrelated" };
  assert.equal(book.active(request), grant);
  assert.throws(() => book.reserve(grant, { ...request, team: "other" }), /Wrong review chain/);
  book.reserve(grant, request)("rn-review");
  assert.equal(book.active(request).usesLeft, 2);
  book.revoke(owner, { id: grant.id });
  assert.equal(book.active(request), null);
  assert.throws(() => book.reserve(grant, request), /unknown/);
});

test("open promise requires matching writer labels, counts across branches and attests each exact verdict", async () => {
  const { open, log } = durable();
  const grant = await open().grant(owner, openPromise);
  assert.equal(grant.maxUses, 3);
  const book = open();
  const promiseRef = openPromise.promiseRef;
  const writer = { ...scope, "vs.promise-ref": promiseRef };
  const request = { ...scope, ...use, writerLabels: [writer] };
  const active = book.active(request);
  assert.equal(active.id, grant.id);
  for (const bad of [{ writerLabels: [scope] }, { writerLabels: [] }, { writerLabels: [{ ...writer, team: "x" }] },
    { writerLabels: [{ ...writer, "vs.promise-ref": "proposal:wrong" }] }, { promiseRef: "proposal:other" }]) {
    assert.equal(book.active({ ...request, ...bad }), null);
    await assert.rejects(book.reserve(active, { ...request, ...bad }), /Wrong review chain/);
  }
  await assert.rejects(book.grant(owner, { ...openPromise, branches: ["another"] }), /pending/);
  for (const [index, branch] of [input.branch, "b", "c".repeat(210)].entries()) {
    const host = open();
    const review = { ...request, branch, base: "a".repeat(40), tip: "b".repeat(40) };
    const reviewerId = "rn-" + index;
    const settle = await host.reserve(host.active(review), review);
    const verify = reviewerId => waiverAudited(log, { ...scope, labels: scope, id: grant.id, reviewerId, review, branch, family: use.family });
    assert.equal(verify(reviewerId), false);
    await settle(reviewerId);
    assert.equal(verify(reviewerId), true);
    assert.equal(verify("rn-other"), false);
  }
  assert.ok(log.every(r => r.text.length <= 240));
  assert.deepEqual(log.filter(r => r.type === "decision" && r.text.startsWith("review-waiver used")).at(-1).refs,
    [grant.id, "c".repeat(210), "a".repeat(40), "b".repeat(40), use.family]);
  assert.equal(book.active(request), null);
  await assert.rejects(book.reserve(active, request), /used/);
});

test("scope validation never broadens an invalid branch or explicit promise list", () => {
  const { book } = fixture();
  for (const invalid of [{ ...input, scope: "lane" }, { ...input, scope: "unknown" },
    { ...openPromise, scope: "branch" }, { ...openPromise, scope: "lane" }, { ...openPromise, promiseRef: "" },
    { ...openPromise, branches: [] }, { ...openPromise, branches: null }, { ...laneGrant, scope: "branch" }])
    assert.throws(() => book.grant(owner, invalid), { status: 400 });
  assert.deepEqual(book.list(owner), []);
});

test("a failed settlement after runner acceptance cannot be retried as an abort", async () => {
  const { open, file, log } = durable();
  const book = open();
  const settle = await book.reserve(await book.grant(owner, input), use);
  const saved = readFileSync(file);
  writeFileSync(file, "{");
  await assert.rejects(settle("rn-accepted"), /unavailable/);
  writeFileSync(file, saved);
  await settle();
  assert.equal(open().list(owner)[0].usesLeft, 0);
  assert.equal(log.some(r => r.text.includes("released")), false);
});
