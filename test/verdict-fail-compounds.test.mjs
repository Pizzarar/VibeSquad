import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "./setup/hermetic.mjs";
import { getUsage, readUsageLogSignals } from "../server/providers-catalog.mjs";
import { reportsFailure, reviewVerdict } from "../server/verdict.mjs";

const PASS = "PASS 0/0/0 abc1234";
const FAIL = "FAIL-X: checks are red";
const PROSE = "PASS: verified the fail-closed guard and the ***FAIL***-closed fallback";
const time = Date.UTC(2026, 10, 8, 12);

test("3903: unknown uppercase FAIL suffixes still block a typed PASS", () => {
  for (const line of [FAIL, "Verdict: FAIL-X", "***FAIL***-X"]) {
    const report = `${PASS}\n${line}`;
    assert.equal(reviewVerdict(report), null, line);
    assert.equal(reportsFailure(report), true, line);
  }
});

test("3903: the review parser and failure detector agree on compound prose", () => {
  for (const line of [
    "fail-closed", "fail-open", "fail-safe", "fail-fast",
    "FAIL-over", "***FAIL***-closed", "___FAIL___-closed",
  ]) {
    const report = `${line}\n${PASS}`;
    assert.equal(reviewVerdict(report)?.verdict, "PASS", line);
    assert.equal(reportsFailure(report), false, line);
  }
});

function usageLog() {
  const home = mkdtempSync(join(tmpdir(), "vs-verdict-usage-"));
  const logs = join(home, "logs");
  mkdirSync(logs);
  const rows = [FAIL, PROSE].map((text, index) => ({
    ts: new Date(time + index * 1000).toISOString(),
    lane: "solid",
    type: "done",
    text,
  }));
  writeFileSync(join(logs, "vibesquad--solid.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return home;
}

test("3903: passing done logs about fail-closed behavior do not count as friction", () => {
  const { friction } = readUsageLogSignals(usageLog());
  assert.deepEqual(friction.map((row) => row.text), [FAIL]);
});

test("3903: passing done logs about fail-closed behavior resolve earlier failures", () => {
  const { stalls } = getUsage({ home: usageLog(), git: () => "" }).autonomy;
  assert.equal(stalls.failRuns, 1);
  assert.equal(stalls.medianUnblockMs, 1000);
});

test("3903: compound prose on an output boundary preserves the line PASS", () => {
  const home = mkdtempSync(join(tmpdir(), "vs-verdict-output-"));
  const agents = join(home, "runner", "agents");
  mkdirSync(agents, { recursive: true });
  const created = { ts: time, type: "created", provider: "antigravity-cli", model: "gemini-4-argon",
    meta: { lane: "solid", role: "worker", profile: "Review - Gemini" } };
  for (const [id, text] of [["prose", PROSE], ["fail", `${PASS}\n${FAIL}`]]) {
    const events = [created, { ts: time + 100, type: "output", text }, { ts: time + 200, type: "turn_done" }];
    writeFileSync(join(agents, `${id}.jsonl`), events.map((event, seq) => JSON.stringify({ seq, ...event })).join("\n") + "\n");
  }
  const [profile] = getUsage({ home, git: () => "" }).byProfile;
  assert.equal(profile.runs, 2);
  assert.equal(profile.passCount, 1);
});
