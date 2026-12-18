import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { commandReviewWaiver, parseArgs } from "../cli/vs.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { crossLineVerdict, eligibleReviewersForWriter } from "../server/review-writer.mjs";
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

test("runner checks the verified owner and records the exact decision before granting", async () => {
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
  const target = { ...scope, promiseRef, reason: input.reason };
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
  assert.deepEqual(log.slice(1).map(r => r.text.split(" ")[1]), ["reserved", "released", "reserved", "used"]);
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
