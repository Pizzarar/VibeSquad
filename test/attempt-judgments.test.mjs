import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JUDGMENTS_MAX, judgmentsFile, listJudgments, recordJudgment, recordProposalCorrectionJudgment } from "../server/attempt-judgments.mjs";

const home = () => mkdtempSync(join(tmpdir(), "judg-"));
const j = (o = {}) => ({ kind: "failed-attempt", workId: "w1", buildSha: "abc1234", reason: "tests red", by: "lead", ...o });

test("record then list; filter by workId", async () => {
  const h = home();
  await recordJudgment("p", j(), { home: h });
  await recordJudgment("p", j({ workId: "w2", reason: "other" }), { home: h });
  assert.equal(listJudgments("p", { home: h }).length, 2);
  const only = listJudgments("p", { workId: "w2", home: h });
  assert.equal(only.length, 1);
  assert.deepEqual(Object.keys(only[0]).sort(), ["at", "buildSha", "by", "kind", "reason", "workId"]);
});

test("idempotent on identical kind/workId/buildSha/reason", async () => {
  const h = home();
  const a = await recordJudgment("p", j(), { home: h });
  const b = await recordJudgment("p", j({ by: "someone" }), { home: h });
  assert.equal(a.added, true);
  assert.equal(b.added, false);
  assert.equal(listJudgments("p", { home: h }).length, 1);
});

test("cap drops oldest", async () => {
  const h = home();
  const file = judgmentsFile("p", h);
  mkdirSync(join(h, "judgments"), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, judgments: Array.from({ length: JUDGMENTS_MAX }, (_, i) => j({ reason: `r${i}` })) }));
  await recordJudgment("p", j({ reason: "newest" }), { home: h });
  const rows = listJudgments("p", { home: h });
  assert.equal(rows.length, JUDGMENTS_MAX);
  assert.equal(rows[0].reason, "r1");
  assert.equal(rows.at(-1).reason, "newest");
});

test("concurrent writes lose nothing", async () => {
  const h = home();
  await Promise.all(Array.from({ length: 20 }, (_, i) => recordJudgment("p", j({ reason: `c${i}` }), { home: h })));
  assert.equal(listJudgments("p", { home: h }).length, 20);
});

test("bad kind / missing workId throw; missing or corrupt file lists []", async () => {
  const h = home();
  await assert.rejects(recordJudgment("p", j({ kind: "nope" }), { home: h }));
  await assert.rejects(recordJudgment("p", j({ workId: "" }), { home: h }));
  assert.deepEqual(listJudgments("p", { home: h }), []);
  mkdirSync(join(h, "judgments"), { recursive: true });
  writeFileSync(judgmentsFile("p", h), "{not json");
  assert.deepEqual(listJudgments("p", { home: h }), []);
});

test("project name cannot escape the judgments dir", () => {
  assert.ok(judgmentsFile("../../evil", "/h").startsWith("/h/judgments/"));
});

test("owner correction reuses proposals.recordCorrection and mirrors it", async () => {
  const h = home();
  const proposal = { id: "prop-1", revision: 2, targetSha: "deadbeef1" };
  const { record } = await recordProposalCorrectionJudgment("p", proposal, "wrong direction", { home: h, ts: "2026-12-22T00:00:00Z" });
  assert.equal(proposal.corrections.length, 1);
  assert.equal(proposal.corrections[0].text, "wrong direction");
  assert.equal(record.kind, "owner-correction");
  assert.equal(record.workId, "prop-1");
  assert.equal(JSON.parse(readFileSync(judgmentsFile("p", h), "utf8")).judgments.length, 1);
});

test("a judgment store failure leaves the proposal without the correction", async () => {
  const h = home();
  writeFileSync(join(h, "judgments"), "not a dir");
  const proposal = { id: "prop-2", revision: 1, targetSha: "deadbeef2" };
  await assert.rejects(recordProposalCorrectionJudgment("p", proposal, "nope", { home: h }));
  assert.equal(proposal.corrections, undefined);
});

test("retrying recordProposalCorrectionJudgment does not duplicate proposal.corrections", async () => {
  const h = home();
  const proposal = { id: "prop-retry", revision: 2, targetSha: "deadbeef1" };
  const first = await recordProposalCorrectionJudgment("p", proposal, "same correction", { home: h, ts: "2026-12-22T00:00:00Z" });
  const retry = await recordProposalCorrectionJudgment("p", proposal, "same correction", { home: h, ts: "2026-12-22T00:01:00Z", by: "other" });
  assert.equal(first.added, true);
  assert.equal(retry.added, false);
  assert.equal(proposal.corrections.length, 1);
  assert.equal(proposal.corrections[0].text, "same correction");
  assert.equal(proposal.corrections[0].ts, "2026-12-22T00:00:00Z");
  assert.equal(listJudgments("p", { home: h }).length, 1);
});

test("plain retry with identical ts gives one correction", async () => {
  const h = home();
  const ts = "2026-12-22T00:00:00Z";
  const proposal = { id: "prop-retry-same-ts", revision: 2, targetSha: "deadbeef1" };
  const first = await recordProposalCorrectionJudgment("p", proposal, "fix it", { home: h, ts });
  const retry = await recordProposalCorrectionJudgment("p", proposal, "fix it", { home: h, ts });
  assert.equal(first.added, true);
  assert.equal(retry.added, false);
  assert.equal(proposal.corrections.length, 1);
  assert.deepEqual(proposal.corrections[0], { type: "correction", revision: 3, text: "fix it", ts });
  assert.equal(listJudgments("p", { home: h }).length, 1);
});

test("judgment present but proposal missing correction recovers once on retry", async () => {
  const h = home();
  const originalTs = "2026-12-22T00:00:00Z";
  await recordJudgment("p", {
    kind: "owner-correction",
    workId: "prop-crash",
    buildSha: "deadbeef4",
    reason: "recovered correction",
    by: "owner",
    at: originalTs,
  }, { home: h });
  const proposal = { id: "prop-crash", revision: 2, targetSha: "deadbeef4" };
  const recovered = await recordProposalCorrectionJudgment("p", proposal, "recovered correction", { home: h, ts: "2026-12-22T00:05:00Z" });
  const retry = await recordProposalCorrectionJudgment("p", proposal, "recovered correction", { home: h, ts: "2026-12-22T00:10:00Z" });
  assert.equal(recovered.added, false);
  assert.equal(retry.added, false);
  assert.equal(proposal.corrections.length, 1);
  assert.deepEqual(proposal.corrections[0], { type: "correction", revision: 3, text: "recovered correction", ts: originalTs });
  assert.equal(listJudgments("p", { home: h }).length, 1);
});

test("existing proposal correction is not duplicated when judgment store lacks it", async () => {
  const h = home();
  const ts = "2026-12-22T00:00:00Z";
  const proposal = {
    id: "prop-evicted",
    revision: 3,
    targetSha: "deadbeef5",
    corrections: [{ type: "correction", revision: 3, text: "already saved", ts }],
  };
  const result = await recordProposalCorrectionJudgment("p", proposal, "already saved", { home: h, ts });
  assert.equal(result.added, true);
  assert.equal(proposal.corrections.length, 1);
  assert.equal(listJudgments("p", { home: h }).length, 1);
});

test("refuses symlinked judgments file and directory", { skip: process.platform === "win32" }, async () => {
  const hFile = home();
  const outside = home();
  const target = join(outside, "target.json");
  const sentinel = JSON.stringify({ version: 1, judgments: [] });
  writeFileSync(target, sentinel);
  mkdirSync(join(hFile, "judgments"), { recursive: true });
  symlinkSync(target, judgmentsFile("p", hFile));
  assert.throws(() => listJudgments("p", { home: hFile }), { code: "INVALID_STORE_PATH" });
  await assert.rejects(recordJudgment("p", j(), { home: hFile }), { code: "INVALID_STORE_PATH" });
  const proposal = { id: "prop-sym", revision: 1, targetSha: "deadbeef3" };
  await assert.rejects(recordProposalCorrectionJudgment("p", proposal, "nope", { home: hFile }), { code: "INVALID_STORE_PATH" });
  assert.equal(proposal.corrections, undefined);
  assert.equal(readFileSync(target, "utf8"), sentinel);

  const hDir = home();
  const outsideDir = join(outside, "jdir");
  mkdirSync(outsideDir, { recursive: true });
  symlinkSync(outsideDir, join(hDir, "judgments"));
  assert.throws(() => listJudgments("p", { home: hDir }), { code: "INVALID_STORE_PATH" });
  await assert.rejects(recordJudgment("p", j(), { home: hDir }), { code: "INVALID_STORE_PATH" });
});
