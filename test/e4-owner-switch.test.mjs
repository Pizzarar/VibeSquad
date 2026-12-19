import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tmpdir } from "node:os";
import {
  ownerWorkerPrefixTrial, readWorkerPrefixTrial, workerPrefixTrialUnit, workerPrefixUnit, writeWorkerPrefixTrial,
} from "../server/exp-worker-prefix.mjs";
import { commandWorkerPrefixTrial } from "../cli/vs.mjs";

const file = () => join(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "e4sw-")), "worker-prefix-trial.json");
const eligible = { role: "worker", profile: "Implement", stakes: "mechanical", team: "squad", lane: "lane", workId: "u" };

test("switch defaults OFF, missing or corrupt file fails closed, write is reversible", async () => {
  const f = file();
  assert.equal(readWorkerPrefixTrial(f), false);
  writeWorkerPrefixTrial(true, f);
  assert.equal(readWorkerPrefixTrial(f), true);
  writeWorkerPrefixTrial(false, f);
  assert.equal(readWorkerPrefixTrial(f), false);
  (await import("node:fs")).writeFileSync(f, "{nope");
  assert.equal(readWorkerPrefixTrial(f), false);
});

test("trial unit bypasses only the date gate, same eligibility", () => {
  const before = Date.parse("2026-12-19T00:00:00Z");
  assert.equal(workerPrefixUnit({ ...eligible, mode: "core", now: before }), "", "formal arm still date gated");
  assert.ok(workerPrefixTrialUnit({ ...eligible, now: before }));
  for (const bad of [{ stakes: "normal" }, { role: "lead" }, { profile: "Review" }, { team: "" }, { workId: "" }]) {
    assert.equal(workerPrefixTrialUnit({ ...eligible, ...bad }), "", JSON.stringify(bad));
  }
});

test("only the owner may read or flip the switch; agents cannot", async () => {
  for (const kind of ["agent", "lead", "worker", undefined]) {
    for (const method of ["GET", "POST"]) {
      assert.throws(() => ownerWorkerPrefixTrial(method, { caller: { kind }, body: { enabled: true } }), /Owner only/);
    }
  }
  assert.throws(() => ownerWorkerPrefixTrial("POST", { caller: { kind: "owner" }, body: { enabled: "yes" } }), /enabled/);
  process.env.VS_AGENT_ID = "rn-agent";
  try { await assert.rejects(commandWorkerPrefixTrial({ _: ["on"] }, () => {}, async () => { throw new Error("no request"); }), /owner verb/); }
  finally { delete process.env.VS_AGENT_ID; }
  await assert.rejects(commandWorkerPrefixTrial({ _: ["maybe"] }), /on\|off\|status/);
});
