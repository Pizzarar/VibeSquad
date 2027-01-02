import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { inspectReview, matchHistoryWaiver, matchReviewWaiver, promiseWriterEvidence, reviewStamp, verifyReview } from "../server/review-risk.mjs";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { workerToolRefusal } from "../runner/source-guard.mjs";
import { commandReviewWaiver, parseArgs } from "../cli/vs.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { singleConnectionClient } from "../server/local-token.mjs";
import { crossLineVerdict, cumulativeWriters, eligibleReviewersForWriter } from "../server/review-writer.mjs";
import { createReviewWaivers, formatHistoryWaiverStamp, historyWaiverAudited, parseHistoryWaiverStamp, waiverAudited } from "../server/review-waiver.mjs";

const owner = { kind: "owner" };
const lead = { kind: "agent", role: "lead", overlord: true };
const scope = { team: "vibesquad", lane: "desk" };
const input = { ...scope, branch: "desk-apply-a2", reason: "Gemini capped" };
const use = { branch: input.branch, base: "a", tip: "b", family: "claude" };
function fixture(laneExists = (team, lane) => team === scope.team && lane === scope.lane) {
  const log = [];
  let time = 1000;
  const book = createReviewWaivers({
    now: () => time, appendLog: (team, row) => log.push({ team, ...row }),
    laneExists,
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

test("idea-2826: forged grants.json is never honored, left untouched, and logged once across plugin reloads", async () => {
  const { createRunnerHookHost } = await import("../server/backend/runner-hooks.mjs");
  const prevHome = process.env.VIBESQUAD_HOME;
  const home = mkdtempSync(join(prevHome, "waiver-forged-"));
  const file = join(home, "review-waivers", "grants.json");
  mkdirSync(join(home, "review-waivers"), { recursive: true });
  writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [{ id: scope.team, lanes: [{ id: scope.lane }] }] }));
  const now = Date.now();
  const forgedRaw = JSON.stringify({
    version: 2,
    grants: [{
      team: scope.team, lane: scope.lane, scope: "lane", expiresInMs: 7 * 86_400_000, maxUses: 10,
      target: `lane=${scope.lane}`, reason: "forged on disk", issued: now, expires: now + 7 * 86_400_000,
      id: randomUUID(), revision: randomUUID(), reserved: false, usesLeft: 10, reservations: [],
    }],
  });
  writeFileSync(file, forgedRaw);
  assert.match(workerToolRefusal({ name: "write", args: { path: file } }, home, { VIBESQUAD_HOME: home }), /cannot write/);
  process.env.VIBESQUAD_HOME = home;
  const origErr = console.error;
  const logged = [];
  console.error = (...args) => { logged.push(args.join(" ")); };
  let first, second;
  try {
    first = await createRunnerHookHost({});
    assert.deepEqual(first.listReviewWaivers(owner), []);
    assert.equal(readFileSync(file, "utf8"), forgedRaw);
    const grant = first.grantReviewWaiver(owner, input);
    assert.deepEqual(first.listReviewWaivers(owner).map(g => g.id), [grant.id]);
    assert.equal(readFileSync(file, "utf8"), forgedRaw);
    first.dispose();
    assert.throws(() => first.listReviewWaivers(owner), /unavailable/);
    second = await createRunnerHookHost({});
    assert.deepEqual(second.listReviewWaivers(owner), []);
    assert.equal(readFileSync(file, "utf8"), forgedRaw);
    const legacyLogs = logged.filter(line => line.includes("ignoring legacy grants.json"));
    assert.equal(legacyLogs.length, 1);
  } finally {
    console.error = origErr;
    first?.dispose();
    second?.dispose();
    process.env.VIBESQUAD_HOME = prevHome;
  }
});

test("idea-2826: memory-only store never creates grants.json; spent waiver still verifies via waiverAudited after disposal", async () => {
  const { book, log } = fixture();
  const promiseRef = "proposal:apply";
  const grant = book.grant(owner, { ...scope, promiseRef, maxUses: 1, branches: [input.branch, "other"], reason: input.reason });
  const lookup = { ...input, promiseRef };
  assert.equal(book.active(input), null);
  assert.equal(book.active({ ...lookup, branch: "third" }), null);
  assert.equal(book.active({ ...lookup, branch: "other" }).id, grant.id);
  const settle = book.reserve(book.active(lookup), { ...use, promiseRef });
  settle("rn-review");
  settle();
  book.dispose();
  assert.equal(book.active(lookup), null);
  assert.throws(() => book.reserve(grant, { ...use, promiseRef }), /unknown/);
  assert.equal(book.hasPending(), false);
  // Spent waiver still verifies at merge through waiverAudited() after store disposal/restart.
  assert.equal(waiverAudited(log, { ...scope, id: grant.id, labels: scope, review: use,
    family: use.family, branch: use.branch, reviewerId: "rn-review" }), true);
});

test("idea-3606: expired 24h waiver is ignored and waiver for branch A is refused on branch B", () => {
  const { book, advance } = fixture();
  const grant = book.grant(owner, { ...scope, branch: "branch-a", reason: "Gemini capped", expiresInMs: 24 * 3_600_000, maxUses: 1 });
  assert.equal(book.active({ ...scope, branch: "branch-b" }), null);
  assert.throws(() => book.reserve(grant, { ...use, branch: "branch-b" }), /Wrong review chain/);
  assert.equal(book.active({ ...scope, branch: "branch-a" }), grant);
  advance(24 * 3_600_000);
  assert.equal(book.active({ ...scope, branch: "branch-a" }), null);
  assert.throws(() => book.reserve(grant, { ...use, branch: "branch-a" }), /Expired/);
});

test("owner DELETE via CLI revokes one, a lane, or all with one decision per removed grant", async () => {
  const { book: host, log } = fixture(() => true);
  const first = host.grant(owner, input);
  const second = host.grant(owner, { ...input, branch: "another" });
  const third = host.grant(owner, { ...input, lane: "other" });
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
  assert.deepEqual(host.list(owner).map(g => g.id), [third.id]);
  assert.deepEqual(await revoke("--all"), [third.id]);
  assert.deepEqual(host.list(owner), []);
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

test("owner can revoke an interrupted reservation and re-grant without a late release or use", () => {
  for (const reviewer of ["", "rn-late"]) {
    const { book: host, log } = fixture();
    const grant = host.grant(owner, input);
    const settle = host.reserve(grant, use);
    assert.throws(() => host.grant(owner, input), { status: 409 });
    host.revoke(owner, { id: grant.id });
    assert.match(log.at(-1).text, /revoked status=reserved/);
    const fresh = host.grant(owner, input);
    assert.notEqual(fresh.id, grant.id);
    settle(reviewer);
    assert.deepEqual(host.active(input), fresh);
    assert.equal(log.length, 6);
  }
});

test("idea-2778: owner list is read-only, includes reservations and omits expired or spent grants", async () => {
  const { book: host, log, advance } = fixture();
  const grant = host.grant(owner, input);
  const settle = host.reserve(grant, use);
  const promiseRef = "proposal:apply";
  host.grant(owner, { ...scope, promiseRef, branches: ["a", "b"], reason: "limited capacity" });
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
  assert.equal(log.length, 5);
  settle("rn-review");
  assert.deepEqual(host.list(owner).map(g => g.status), ["pending"]);
  advance(7 * 86400_000);
  assert.match(await list(), /No pending/);
});

test("idea-2826: runner hook host keeps waivers in memory only and never writes grants.json", async () => {
  const { createRunnerHookHost } = await import("../server/backend/runner-hooks.mjs");
  const home = process.env.VIBESQUAD_HOME;
  const dir = mkdtempSync(join(home, "runner-hook-"));
  process.env.VIBESQUAD_HOME = dir;
  let host;
  try {
    writeFileSync(join(dir, "teams.json"),
      JSON.stringify({ teams: [{ id: scope.team, lanes: [{ id: scope.lane }] }] }));
    host = await createRunnerHookHost({});
    const grant = host.grantReviewWaiver(owner, input);
    assert.deepEqual(host.listReviewWaivers(owner).map(g => g.id), [grant.id]);
    assert.equal(existsSync(join(dir, "review-waivers", "grants.json")), false);
    assert.deepEqual(host.revokeReviewWaivers(owner, { id: grant.id }), { revoked: [grant.id] });
    assert.deepEqual(host.listReviewWaivers(owner), []);
    host.dispose();
    host = await createRunnerHookHost({});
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

test("two reserves charge two uses before settlement and cannot overdraw", () => {
  const { book, log } = fixture();
  const grant = book.grant(owner, { ...input, maxUses: 2 });
  const first = book.reserve(grant, use);
  const second = book.reserve(grant, use);
  assert.equal(book.list(owner)[0].usesLeft, 0);
  assert.throws(() => book.reserve(grant, use), /used/);
  const decisions = log.filter(r => r.type === "decision" && r.text.startsWith("review-waiver used"));
  assert.deepEqual(decisions.map(r => r.text), [1, 0].map(n =>
    `review-waiver used id=${grant.id} family=claude left=${n} a..b branch=${input.branch}`));
  assert.equal(log.filter(r => r.text.includes("exhausted")).length, 1);
  second("rn-second");
  first("rn-first");
  assert.deepEqual(book.list(owner), []);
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

test("open promise requires matching writer labels, counts across branches and attests each exact verdict", () => {
  const { book, log } = fixture();
  const grant = book.grant(owner, openPromise);
  assert.equal(grant.maxUses, 3);
  const promiseRef = openPromise.promiseRef;
  const writer = { ...scope, "vs.promise-ref": promiseRef };
  const request = { ...scope, ...use, writerLabels: [writer] };
  const active = book.active(request);
  assert.equal(active.id, grant.id);
  for (const bad of [{ writerLabels: [scope] }, { writerLabels: [] }, { writerLabels: [{ ...writer, team: "x" }] },
    { writerLabels: [{ ...writer, "vs.promise-ref": "proposal:wrong" }] }, { promiseRef: "proposal:other" }]) {
    assert.equal(book.active({ ...request, ...bad }), null);
    assert.throws(() => book.reserve(active, { ...request, ...bad }), /Wrong review chain/);
  }
  assert.throws(() => book.grant(owner, { ...openPromise, branches: ["another"] }), /pending/);
  for (const [index, branch] of [input.branch, "b", "c".repeat(210)].entries()) {
    const review = { ...request, branch, base: "a".repeat(40), tip: "b".repeat(40) };
    const reviewerId = "rn-" + index;
    const settle = book.reserve(book.active(review), review);
    const verify = reviewerId => waiverAudited(log, { ...scope, labels: scope, id: grant.id, reviewerId, review, branch, family: use.family });
    assert.equal(verify(reviewerId), false);
    settle(reviewerId);
    assert.equal(verify(reviewerId), true);
    assert.equal(verify("rn-other"), false);
  }
  assert.ok(log.every(r => r.text.length <= 240));
  assert.deepEqual(log.filter(r => r.type === "decision" && r.text.startsWith("review-waiver used")).at(-1).refs,
    [grant.id, "c".repeat(210), "a".repeat(40), "b".repeat(40), use.family]);
  assert.equal(book.active(request), null);
  assert.throws(() => book.reserve(active, request), /used/);
});

test("scope validation never broadens an invalid branch or explicit promise list", () => {
  const { book } = fixture();
  for (const invalid of [{ ...input, scope: "lane" }, { ...input, scope: "unknown" },
    { ...openPromise, scope: "branch" }, { ...openPromise, scope: "lane" }, { ...openPromise, promiseRef: "" },
    { ...openPromise, branches: [] }, { ...openPromise, branches: null }, { ...laneGrant, scope: "branch" }])
    assert.throws(() => book.grant(owner, invalid), { status: 400 });
  assert.deepEqual(book.list(owner), []);
});

test("a failed settlement after runner acceptance cannot be retried as an abort", () => {
  let failLog = false;
  const log = [];
  const book = createReviewWaivers({
    now: () => 1000,
    laneExists: () => true,
    appendLog(team, row) {
      if (failLog) throw new Error("log unavailable");
      log.push({ team, ...row });
    },
  });
  const settle = book.reserve(book.grant(owner, input), use);
  failLog = true;
  assert.throws(() => settle("rn-accepted"), /log unavailable/);
  failLog = false;
  settle();
  assert.deepEqual(book.list(owner), []);
  assert.equal(log.some(r => r.text.includes("released")), false);
});

test("Solid205 L1: owner-shell spawn_worker routes through VS server /spawn so it sees the live waiver store and fails closed when unreachable", async () => {
  const { callTool, createContext } = await import("../server/mcp/tools.mjs");
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { ensureLocalToken, localTokenPath } = await import("../server/local-token.mjs");
  const home = process.env.VIBESQUAD_HOME;
  const dir = mkdtempSync(join(home, "owner-spawn-"));
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevId = process.env.VS_AGENT_ID;
  const prevTok = process.env.VS_AGENT_TOKEN;
  delete process.env.VS_AGENT_ID;
  delete process.env.VS_AGENT_TOKEN;
  process.env.VIBESQUAD_HOME = dir;
  const serverLog = [];
  const serverSpawns = [];
  const book = createReviewWaivers({
    laneExists: (t, l) => t === scope.team && l === scope.lane,
    appendLog: (team, row) => serverLog.push({ team, ...row }),
  });
  const token = ensureLocalToken(localTokenPath(dir));
  writeFileSync(join(dir, "teams.json"), JSON.stringify({
    teams: [{ id: scope.team, lanes: [{ id: scope.lane }] }],
  }));
  const api = createVibesquadMiddleware(dir, {
    backend: {
      listAgents: async () => [],
      hookHost: async () => ({
        listReviewWaivers: book.list,
        grantReviewWaiver: book.grant,
        revokeReviewWaivers: book.revoke,
      }),
      async createAgent(req) {
        serverSpawns.push(req);
        // Simulate server hook seeing the live in-memory waiver.
        const active = book.active({ team: scope.team, lane: scope.lane, branch: input.branch });
        if (!active) {
          throw Object.assign(new Error("Tier A requires an independent reviewer"), {
            spawnRefused: true, code: "REVIEW_WAITS_WRITER_FAMILY", status: 400,
          });
        }
        return {
          id: "rn-owner-waived",
          title: req.config.title,
          provider: req.config.provider,
          model: req.config.model,
          labels: { ...req.labels, "vs.review-cross": `mode=waived scope=waiver:${active.id}` },
        };
      },
    },
  });
  const srv = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  try {
    // 1. Without a grant, the server refuses the spawn.
    const ctx = createContext({
      env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
      identity: { team: scope.team, lane: scope.lane, role: "owner" },
    });
    assert.equal(typeof ctx.spawnViaServer, "function", "owner-shell createContext must expose spawnViaServer");
    assert.equal(token.length, 64);

    // 2. Grant in the server's in-memory store; owner spawn_worker hits /__vibesquad/runner/spawn and sees it.
    book.grant(owner, input);
    const out = await ctx.spawnViaServer({
      config: { provider: "claude", model: "claude-opus-5-5", cwd: dir, title: "Review" },
      initialPrompt: "review",
      labels: { team: scope.team, lane: scope.lane, role: "worker" },
      env: { VS_TEAM: scope.team, VS_LANE: scope.lane },
    });
    assert.equal(out.id, "rn-owner-waived");
    assert.equal(serverSpawns.length, 1);
    assert.equal(serverSpawns[0].caller, undefined, "owner spawn must arrive as owner (no agent caller)");
    assert.match(out.labels["vs.review-cross"], /mode=waived scope=waiver:/);

    // 3. Invalid VIBESQUAD_PORT fails closed without sending anything.
    for (const badPort of ["4180@evil.example", "99999", "0", ""]) {
      const badCtx = createContext({
        env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: badPort },
        identity: { team: scope.team, lane: scope.lane, role: "owner" },
      });
      await assert.rejects(
        () => badCtx.spawnViaServer({ config: { provider: "claude", cwd: dir, title: "Review" }, labels: {}, env: {} }),
        (e) => e.code === "VS_SERVER_DOWN" && e.status === 503 && e.unreachable === true,
        `expected VS_SERVER_DOWN for port ${JSON.stringify(badPort)}`,
      );
    }

    // 4. Server unreachable fails closed with a clear message naming the waiver store.
    await new Promise(resolve => srv.close(resolve));
    await assert.rejects(
      () => ctx.spawnViaServer({ config: { provider: "claude", cwd: dir, title: "Review" }, labels: {}, env: {} }),
      (e) => e.code === "VS_SERVER_DOWN" && e.status === 503 && /VS server unreachable/i.test(e.message) && /waiver/i.test(e.message),
    );

    // 5. Overriding withBackend keeps fake-backend tests untouched.
    const fakeCtx = createContext({
      env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
      identity: { team: scope.team, lane: scope.lane, role: "owner" },
      withBackend: async (_opts, fn) => fn({ createAgent: async () => ({ id: "rn-fake" }) }),
    });
    assert.equal(fakeCtx.spawnViaServer, undefined);
    // Smoke check callTool with fakeCtx keeps working without hitting the server.
    const fakeOut = await callTool(fakeCtx, "spawn_worker", {
      title: "Fake worker", profile: "Implement - Sonnet", prompt: "do work", cwd: dir,
    }).catch((e) => ({ err: e.message }));
    assert.ok(fakeOut.id === "rn-fake" || !/VS server unreachable/.test(String(fakeOut.err ?? "")));
  } finally {
    await new Promise(resolve => srv.close(() => resolve()));
    process.env.VIBESQUAD_HOME = prevHome;
    if (prevId !== undefined) process.env.VS_AGENT_ID = prevId;
    if (prevTok !== undefined) process.env.VS_AGENT_TOKEN = prevTok;
  }
});

test("Solid205 L2: waiver reservation comment and CLI hint reflect memory-only lifecycle", () => {
  const waiverSrc = readFileSync(new URL("../server/review-waiver.mjs", import.meta.url), "utf8");
  assert.equal(/charged across restarts/i.test(waiverSrc), false);
  assert.match(waiverSrc, /charged while this process runs/i);
  const cliSrc = readFileSync(new URL("../cli/vs.mjs", import.meta.url), "utf8");
  assert.match(cliSrc, /interrupted dispatch leaves a reserved grant while the server is running/i);
});

test("Solid280 L5: owner-shell callTool('spawn_worker') uses the real switch in tools.mjs to reach VS server /spawn", async () => {
  const { callTool, createContext } = await import("../server/mcp/tools.mjs");
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { ensureLocalToken, localTokenPath } = await import("../server/local-token.mjs");
  const dir = mkdtempSync(join(process.env.VIBESQUAD_HOME, "owner-switch-"));
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevId = process.env.VS_AGENT_ID;
  const prevTok = process.env.VS_AGENT_TOKEN;
  delete process.env.VS_AGENT_ID;
  delete process.env.VS_AGENT_TOKEN;
  process.env.VIBESQUAD_HOME = dir;
  const serverSpawns = [];
  const book = createReviewWaivers({
    laneExists: (t, l) => t === scope.team && l === scope.lane,
    appendLog: () => {},
  });
  ensureLocalToken(localTokenPath(dir));
  writeFileSync(join(dir, "teams.json"), JSON.stringify({
    teams: [{ id: scope.team, lanes: [{ id: scope.lane }] }],
  }));
  const api = createVibesquadMiddleware(dir, {
    backend: {
      listAgents: async () => [],
      hookHost: async () => ({
        listReviewWaivers: book.list,
        grantReviewWaiver: book.grant,
        revokeReviewWaivers: book.revoke,
      }),
      async createAgent(req) {
        serverSpawns.push(req);
        return {
          id: "rn-switch-hit",
          title: req.config.title,
          provider: req.config.provider,
          model: req.config.model,
          labels: { ...req.labels },
        };
      },
    },
  });
  const srv = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  try {
    // No withBackend override: if tools.mjs's !agentCallerOf(ctx) && spawnViaServer switch is removed,
    // this call bypasses our throwaway server and serverSpawns stays empty.
    const ctx = createContext({
      env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
      identity: { team: scope.team, lane: scope.lane, role: "owner" },
    });
    const out = await callTool(ctx, "spawn_worker", {
      title: "Switch check worker",
      profile: "Implement - Sonnet",
      prompt: "verify owner switch",
      cwd: dir,
    });
    assert.equal(out.id, "rn-switch-hit");
    assert.equal(serverSpawns.length, 1, "spawn_worker must hit VS server /spawn through spawnViaServer");
    assert.equal(serverSpawns[0].caller, undefined, "owner spawn must arrive with no agent caller");
  } finally {
    await new Promise(resolve => srv.close(() => resolve()));
    process.env.VIBESQUAD_HOME = prevHome;
    if (prevId !== undefined) process.env.VS_AGENT_ID = prevId;
    if (prevTok !== undefined) process.env.VS_AGENT_TOKEN = prevTok;
  }
});

test("Solid280 M1: owner-shell spawn tells timeout / lost reply apart from pre-connect failure", async () => {
  const { callTool, createContext } = await import("../server/mcp/tools.mjs");
  const { ensureLocalToken, localTokenPath } = await import("../server/local-token.mjs");
  const { localProof } = await import("../server/auth.mjs");
  const dir = mkdtempSync(join(process.env.VIBESQUAD_HOME, "owner-timeout-"));
  const token = ensureLocalToken(localTokenPath(dir));
  const port = 54321;
  const makeFetch = (spawnErr) => async (url) => {
    const u = new URL(url);
    if (u.pathname === "/__vibesquad/local-proof") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ proof: localProof(token, u.searchParams.get("c"), port), port }),
      };
    }
    throw spawnErr;
  };
  const baseArgs = { title: "Timeout check", profile: "Implement - Sonnet", prompt: "do work", cwd: dir };

  // 1. Timeout after proof: must say the spawn may still land and to check vs who (NOT "nothing was spawned").
  const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const timeoutCtx = createContext({
    env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
    identity: { team: scope.team, lane: scope.lane, role: "owner" },
    fetch: makeFetch(timeoutErr),
  });
  await assert.rejects(
    () => callTool(timeoutCtx, "spawn_worker", baseArgs),
    (e) => e.code === "VS_SERVER_TIMEOUT" && e.status === 504 && /may still land/i.test(e.message) && /vs who/i.test(e.message) && !/nothing was spawned/i.test(e.message),
  );

  // 2. Reply lost after proof (ECONNRESET): also may have landed; must warn to check vs who.
  const resetErr = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } });
  const resetCtx = createContext({
    env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
    identity: { team: scope.team, lane: scope.lane, role: "owner" },
    fetch: makeFetch(resetErr),
  });
  await assert.rejects(
    () => callTool(resetCtx, "spawn_worker", baseArgs),
    (e) => e.code === "VS_SERVER_REPLY_LOST" && /may still land/i.test(e.message) && /vs who/i.test(e.message) && !/nothing was spawned/i.test(e.message),
  );

  // 3. Could not connect at all (ECONNREFUSED on proof): keeps "nothing was spawned ... retry".
  const refusedErr = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  const refusedCtx = createContext({
    env: { VIBESQUAD_HOME: dir, VIBESQUAD_PORT: String(port) },
    identity: { team: scope.team, lane: scope.lane, role: "owner" },
    fetch: async () => { throw refusedErr; },
  });
  await assert.rejects(
    () => callTool(refusedCtx, "spawn_worker", baseArgs),
    (e) => e.code === "VS_SERVER_DOWN" && e.status === 503 && /nothing was spawned/i.test(e.message),
  );
});

test("Solid280 L2: sandbox shell with VIBESQUAD_HOME and no VIBESQUAD_PORT never falls back to :4180", () => {
  const dir = mkdtempSync(join(process.env.VIBESQUAD_HOME, "owner-sandbox-"));
  const toolsUrl = new URL("../server/mcp/tools.mjs", import.meta.url).href;
  const localTokenUrl = new URL("../server/local-token.mjs", import.meta.url).href;
  const authUrl = new URL("../server/auth.mjs", import.meta.url).href;
  const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import { createContext } from ${JSON.stringify(toolsUrl)};
    import { ensureLocalToken, localTokenPath } from ${JSON.stringify(localTokenUrl)};
    import { localProof } from ${JSON.stringify(authUrl)};

    const dir = process.env.VIBESQUAD_HOME;
    const token = ensureLocalToken(localTokenPath(dir));
    const seen = [];
    const ctxNoPort = createContext({
      env: { VIBESQUAD_HOME: dir },
      identity: { team: "vibesquad", lane: "desk", role: "owner" },
      fetch: async (url) => {
        seen.push(url);
        throw Object.assign(new Error("blocked"), { cause: { code: "ECONNREFUSED" } });
      },
    });
    let err = null;
    try {
      await ctxNoPort.spawnViaServer({ config: { provider: "claude", cwd: dir, title: "t" }, labels: {}, env: {} });
    } catch (e) {
      err = e;
    }
    assert.ok(err, "missing server.json must fail closed");
    assert.equal(seen.length, 0, "must never call :4180 when VIBESQUAD_HOME is set without VIBESQUAD_PORT");
    assert.match(err.message, /VIBESQUAD_HOME|VIBESQUAD_PORT|server\\.json/);

    // With server.json naming the sandbox server's port, it connects there (never :4180).
    const discPort = 51234;
    fs.writeFileSync(path.join(dir, "server.json"), JSON.stringify({ port: discPort, pid: process.pid, bootId: "b1" }));
    const seenDisc = [];
    const ctxDisc = createContext({
      env: { VIBESQUAD_HOME: dir },
      identity: { team: "vibesquad", lane: "desk", role: "owner" },
      fetch: async (url) => {
        seenDisc.push(url);
        const u = new URL(url);
        if (u.pathname === "/__vibesquad/local-proof") {
          return { ok: true, status: 200, json: async () => ({ proof: localProof(token, u.searchParams.get("c"), discPort), port: discPort }) };
        }
        return { ok: true, status: 200, json: async () => ({ agent: { id: "rn-from-disc" } }) };
      },
    });
    const out = await ctxDisc.spawnViaServer({ config: { provider: "claude", cwd: dir, title: "t" }, labels: {}, env: {} });
    assert.equal(out.id, "rn-from-disc");
    assert.ok(seenDisc.every((u) => new URL(u).port === String(discPort)), "must talk only to server.json port");
  `;
  const cleanEnv = { ...process.env, VIBESQUAD_HOME: dir };
  delete cleanEnv.VIBESQUAD_PORT;
  delete cleanEnv.NODE_TEST_CONTEXT;
  delete cleanEnv.VITEST;
  delete cleanEnv.NODE_ENV;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: cleanEnv,
    stdio: "pipe",
  });
});

test("idea-2909: owner-only per-commit writer-history waiver CLI + store isolation + Tier A independence preserved", async () => {
  const sha1 = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const argv = ["review-waiver", "--team", scope.team, "--lane", scope.lane, "--branch", input.branch,
    "--commit", sha1, "--commit", sha2, "--writer", "claude", "--reason", "cherry-pick from reviewed unit"];
  const flags = parseArgs(argv);
  flags._.shift();
  assert.deepEqual(flags.commits, [sha1, sha2]);
  assert.deepEqual(flags.writers, ["claude"]);

  // Agents cannot grant writer-history waivers.
  process.env.VS_AGENT_ID = "rn-agent";
  try { await assert.rejects(commandReviewWaiver(flags), /owner verb/); }
  finally { delete process.env.VS_AGENT_ID; }

  const { book, log } = fixture();
  const request = async (url, options) => {
    assert.equal(url, "/__vibesquad/runner/review-waiver");
    const grant = book.grant(owner, JSON.parse(options.body));
    return { ok: true, json: async () => grant };
  };
  assert.equal(await commandReviewWaiver(flags, () => {}, request), 0);
  assert.equal(log[0].agent, "owner");
  assert.equal(log[0].type, "decision");
  assert.match(log[0].text, /^review-history-waiver owner=owner branch=desk-apply-a2 commits=/);
  assert.ok(log[0].refs.includes(sha1) && log[0].refs.includes(sha2));

  // Writer-history waiver NEVER satisfies an independence waiver lookup, and vice-versa.
  assert.equal(book.active({ ...scope, branch: input.branch }), null);
  const matched = book.active({ kind: "writer-history", ...scope, branch: input.branch, commits: [sha1] });
  assert.ok(matched);
  assert.equal(book.active({ kind: "writer-history", ...scope, branch: input.branch, commits: ["c".repeat(40)] }), null);

  // Independence waiver can coexist in its own slot and NEVER satisfies writer-history lookup.
  const indep = book.grant(owner, input);
  assert.equal(book.active({ ...scope, branch: input.branch }), indep);
  book.revoke(owner, { id: matched.id });
  assert.match(log.at(-1).text, /^review-history-waiver revoked status=pending branch=desk-apply-a2 /);
  assert.equal(book.active({ kind: "writer-history", ...scope, branch: input.branch, commits: [sha1] }), null);

  // Non-owner cannot grant.
  assert.throws(() => book.grant(lead, { kind: "writer-history", ...scope, branch: input.branch, commits: [sha1], writers: ["claude"], reason: "x" }), /owner/);
  // Solid444 H1: --writer is REQUIRED on writer-history grants (CLI + store + stamp).
  const noWriterFlags = parseArgs(["review-waiver", "--team", scope.team, "--lane", scope.lane, "--branch", input.branch,
    "--commit", sha1, "--reason", "missing writer"]);
  noWriterFlags._.shift();
  await assert.rejects(commandReviewWaiver(noWriterFlags, () => {}, request), /--writer/);
  assert.throws(() => book.grant(owner, { kind: "writer-history", ...scope, branch: input.branch, commits: [sha1], reason: "x" }), /Name 1 to 10 known writer families/);
  assert.throws(() => book.grant(owner, { kind: "writer-history", ...scope, branch: input.branch, commits: [sha1], writers: [], reason: "x" }), /Name 1 to 10 known writer families/);
  assert.throws(() => formatHistoryWaiverStamp({ id: matched.id, commits: [sha1], writers: [], branch: input.branch, tip: sha1 }), /known writer family/);
  assert.equal(parseHistoryWaiverStamp(`id=${matched.id} commits=${sha1} writers=none branch=${input.branch} tip=${sha1}`), null);
  // Invalid commit OID or unknown writer refused.
  assert.throws(() => book.grant(owner, { kind: "writer-history", ...scope, branch: input.branch, commits: ["not-a-sha"], writers: ["claude"], reason: "x" }), /OIDs/);
  assert.throws(() => book.grant(owner, { kind: "writer-history", ...scope, branch: input.branch, commits: [sha1], writers: ["mystery"], reason: "x" }), /Unknown writer/);
});

test("idea-2909: end-to-end unexplained Tier A commit waived by owner passes independent verifyReview and still refuses same-family", async () => {
  const dir = mkdtempSync(join(process.env.VIBESQUAD_HOME, "waiver-history-e2e-"));
  const repo = join(dir, "worktrees", input.branch);
  mkdirSync(repo, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_AUTHOR_DATE: "2026-12-23T06:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-23T06:00:00Z",
  };
  const g = (args) => execFileSync("git", args, { cwd: repo, env: gitEnv, encoding: "utf8" }).trim();
  g(["init", "-q", "-b", "master"]);
  writeFileSync(join(repo, "base.txt"), "base\n");
  g(["add", "base.txt"]);
  g(["commit", "-q", "-m", "base"]);
  g(["update-ref", "refs/remotes/origin/master", "HEAD"]);
  g(["checkout", "-q", "-b", input.branch]);
  writeFileSync(join(repo, "auth.ts"), "export const secret = 1;\n");
  g(["add", "auth.ts"]);
  g(["commit", "-q", "-m", "cherry-picked tierA commit"]);
  const tip = g(["rev-parse", "HEAD"]);

  const labels = { ...scope, branch: input.branch, stakes: "tierA-security" };
  const review = await inspectReview(repo, labels);
  assert.equal(review.elevated, true);
  assert.equal(review.stakes, "tierA-security");

  // Without waiver, promiseWriterEvidence refuses with unexplainedCommits containing tip.
  let firstErr = null;
  try { await promiseWriterEvidence(repo, labels, review, []); }
  catch (e) { firstErr = e; }
  assert.ok(firstErr);
  assert.match(firstErr.message, /Unexplained Tier A commit/);
  assert.deepEqual(firstErr.unexplainedCommits, [tip]);

  // Owner grants per-commit writer-history waiver naming claude as writer.
  const { book, log } = fixture();
  const grant = book.grant(owner, {
    kind: "writer-history", ...scope, branch: input.branch,
    commits: [tip], writers: ["claude"], reason: "cherry-picked Claude commit",
  });
  const matched = await matchHistoryWaiver(book, {
    reviewCaller: async () => ({ kind: "agent", id: "rn-lead", ...scope }),
    labels, env: {}, cwd: repo, review, commits: firstErr.unexplainedCommits,
  });
  assert.equal(matched, grant);

  // With the waiver, promiseWriterEvidence succeeds and excludes claude.
  const ev = await promiseWriterEvidence(repo, labels, review, [], repo, {
    waivedCommits: matched.commits, waivedWriters: matched.writers,
  });
  assert.deepEqual(ev.families, ["claude"]);
  assert.deepEqual(ev.usedWaivedCommits, [tip]);

  // Reserve and settle for an independent Gemini reviewer.
  const settle = book.reserve(matched, {
    kind: "writer-history", ...scope, branch: input.branch,
    base: review.base, tip: review.tip, commits: ev.usedWaivedCommits, writers: matched.writers,
  });
  settle("rn-rev-gemini");
  const stamp = formatHistoryWaiverStamp({
    id: matched.id, commits: ev.usedWaivedCommits, writers: matched.writers,
    branch: review.branch, tip: review.tip,
  });
  assert.deepEqual(parseHistoryWaiverStamp(stamp), {
    id: matched.id, commits: [tip], writers: ["claude"], branch: input.branch, tip,
  });

  const reviewerLabels = {
    ...scope, ...reviewStamp(review, ev.families),
    "vs.review-history-waiver": stamp,
  };
  const auditFn = (hw, rev) => historyWaiverAudited(log, {
    id: hw.id, reviewerId: "rn-rev-gemini", review: rev, branch: input.branch,
    labels: reviewerLabels, ...scope, commits: hw.commits, writers: hw.writers,
  });

  const ordinaryChain = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };

  // Independent Gemini reviewer PASSES verifyReview.
  await verifyReview(repo, tip, {
    id: "rn-rev-gemini", provider: "antigravity-cli", model: "gemini-4-neon", cwd: repo, labels: reviewerLabels, chainProvenance: ordinaryChain,
  }, async () => [], undefined, { historyWaiverAudit: auditFn });

  // Same-family Claude reviewer is STILL REFUSED (Tier A security independence preserved!).
  await assert.rejects(
    verifyReview(repo, tip, {
      id: "rn-rev-gemini", provider: "claude", model: "claude-opus-5-5", cwd: repo, labels: reviewerLabels, chainProvenance: ordinaryChain,
    }, async () => [], undefined, { historyWaiverAudit: auditFn }),
    /reviewer-ineligible=claude/,
  );

  // Unaudited / forged history waiver is REFUSED.
  await assert.rejects(
    verifyReview(repo, tip, {
      id: "rn-rev-gemini", provider: "antigravity-cli", model: "gemini-4-neon", cwd: repo, labels: reviewerLabels, chainProvenance: ordinaryChain,
    }, async () => [], undefined, { historyWaiverAudit: () => false }),
    /Unverified Tier A writer-history waiver/,
  );

  // Solid444 H1: stamp with writers=none is REFUSED by verifyReview even if audit returns true.
  const noneStamp = `id=${matched.id} commits=${tip} writers=none branch=${input.branch} tip=${tip}`;
  await assert.rejects(
    verifyReview(repo, tip, {
      id: "rn-rev-gemini", provider: "antigravity-cli", model: "gemini-4-neon", cwd: repo,
      labels: { ...reviewerLabels, "vs.review-history-waiver": noneStamp }, chainProvenance: ordinaryChain,
    }, async () => [], undefined, { historyWaiverAudit: () => true }),
    /Unverified Tier A writer-history waiver/,
  );

  // Waiver with empty writers on a branch with no writer runs still fails closed (no 0-writer Tier A review).
  await assert.rejects(
    promiseWriterEvidence(repo, labels, review, [], repo, { waivedCommits: [tip], waivedWriters: [] }),
    /Unknown Tier A writer family/,
  );
});

test("Solid444 H1: Gemini cherry-pick + Claude run refuses empty waivedWriters and refuses Gemini reviewer", async () => {
  const dir = mkdtempSync(join(process.env.VIBESQUAD_HOME, "waiver-history-h1-"));
  const repo = join(dir, "worktrees", input.branch);
  mkdirSync(repo, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const g = (args, date = "2026-12-23T06:00:00Z") =>
    execFileSync("git", args, {
      cwd: repo,
      env: { ...gitEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      encoding: "utf8",
    }).trim();
  g(["init", "-q", "-b", "master"]);
  writeFileSync(join(repo, "base.txt"), "base\n");
  g(["add", "base.txt"]);
  g(["commit", "-q", "-m", "base"]);
  g(["update-ref", "refs/remotes/origin/master", "HEAD"]);
  g(["checkout", "-q", "-b", input.branch]);
  // Commit 1: unexplained Gemini cherry-pick at 06:10Z (outside Claude's window).
  writeFileSync(join(repo, "auth.ts"), "export const cherryPickedByGemini = 1;\n");
  g(["add", "auth.ts"]);
  g(["commit", "-q", "-m", "gemini cherry-pick"], "2026-12-23T06:10:00Z");
  const cherrySha = g(["rev-parse", "HEAD"]);
  // Commit 2: Claude run commit at 08:00Z.
  writeFileSync(join(repo, "auth.ts"), "export const cherryPickedByGemini = 1;\nexport const claudeEdit = 2;\n");
  g(["add", "auth.ts"]);
  g(["commit", "-q", "-m", "claude follow-up"], "2026-12-23T08:00:00Z");
  const tip = g(["rev-parse", "HEAD"]);

  const claudeRun = {
    id: "rn-claude-writer", provider: "claude", model: "claude-opus-5-5",
    cwd: repo, status: "idle",
    createdAt: "2026-12-23T07:55:00Z", updatedAt: "2026-12-23T08:05:00Z",
    labels: { ...scope, role: "worker", profile: "Implement - Opus", branch: input.branch },
  };
  const labels = { ...scope, branch: input.branch, stakes: "tierA-security" };
  const review = await inspectReview(repo, labels);

  // Empty waivedWriters MUST be refused even when a Claude run explains the other commit.
  await assert.rejects(
    promiseWriterEvidence(repo, labels, review, [claudeRun], repo, { waivedCommits: [cherrySha], waivedWriters: [] }),
    /Unknown Tier A writer family/,
  );

  // Grant naming gemini as the waived commit's writer excludes BOTH claude and gemini.
  const { book, log } = fixture();
  const grant = book.grant(owner, {
    kind: "writer-history", ...scope, branch: input.branch,
    commits: [cherrySha], writers: ["gemini"], reason: "cherry-picked Gemini commit",
  });
  const ev = await promiseWriterEvidence(repo, labels, review, [claudeRun], repo, {
    waivedCommits: grant.commits, waivedWriters: grant.writers,
  });
  assert.deepEqual(ev.families, ["claude", "gemini"]);
  assert.deepEqual(ev.usedWaivedCommits, [cherrySha]);

  const settle = book.reserve(grant, {
    kind: "writer-history", ...scope, branch: input.branch,
    base: review.base, tip: review.tip, commits: ev.usedWaivedCommits, writers: grant.writers,
  });
  settle("rn-rev-codex");
  const stamp = formatHistoryWaiverStamp({
    id: grant.id, commits: ev.usedWaivedCommits, writers: grant.writers, branch: review.branch, tip: review.tip,
  });
  const reviewerLabels = { ...scope, ...reviewStamp(review, ev.families), "vs.review-history-waiver": stamp };
  const auditFn = (hw, rev) => historyWaiverAudited(log, {
    id: hw.id, reviewerId: "rn-rev-codex", review: rev, branch: input.branch,
    labels: reviewerLabels, ...scope, commits: hw.commits, writers: hw.writers,
  });

  const ordinaryChain = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };

  // Gemini reviewer MUST be refused (was the waived cherry-pick's writer).
  await assert.rejects(
    verifyReview(repo, tip, {
      id: "rn-rev-codex", provider: "antigravity-cli", model: "gemini-4-neon", cwd: repo, labels: reviewerLabels, chainProvenance: ordinaryChain,
    }, async () => [claudeRun], undefined, { historyWaiverAudit: auditFn }),
    /reviewer-ineligible=gemini/,
  );

  // Claude reviewer MUST also be refused (wrote commit 2).
  await assert.rejects(
    verifyReview(repo, tip, {
      id: "rn-rev-codex", provider: "claude", model: "claude-opus-5-5", cwd: repo, labels: reviewerLabels, chainProvenance: ordinaryChain,
    }, async () => [claudeRun], undefined, { historyWaiverAudit: auditFn }),
    /reviewer-ineligible=claude/,
  );

  // Independent Codex reviewer PASSES.
  await verifyReview(repo, tip, {
    id: "rn-rev-codex", provider: "codex", model: "gpt-6.3-astra", cwd: repo, labels: reviewerLabels, chainProvenance: ordinaryChain,
  }, async () => [claudeRun], undefined, { historyWaiverAudit: auditFn });
});
