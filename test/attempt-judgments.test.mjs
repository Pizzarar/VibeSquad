import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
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
