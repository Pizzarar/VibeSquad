import assert from "node:assert/strict";
import test from "node:test";
import { recordedTokensPerMinute, tokenSample, transportMetrics } from "../src/shellV2TransportBarLogic.ts";

const card = (workId, fields = {}) => ({ workId, project: "Studio", lane: "desk", state: "active", ...fields });
const status = (...work) => ({ projects: { studio: { spendingLimit: { maxUsd: 20 } } }, work });

test("transport shows recorded spend and the earliest unfinished work deadline in ET", () => {
  const data = status(
    card("active", { spend: { usd: 5 }, deadlineAt: "2026-12-20T02:00:00Z" }),
    card("done", { state: "done", spend: { usd: 5 }, deadlineAt: "2026-12-19T20:00:00Z" }),
    card("queued", { state: "queued", deadlineAt: "2026-12-20T01:00:00Z" }),
    card("other", { project: "Other", spend: { usd: 100 }, deadlineAt: "2026-12-19T19:00:00Z" }),
  );
  assert.deepEqual(transportMetrics(data, "STUDIO"), {
    spendLabel: "$10 / $20", spendFraction: 0.5, dueLabel: "8:00 PM ET",
    dueTitle: "Next work deadline · 2026-12-19 8:00 PM ET", dueAt: "2026-12-20T01:00:00.000Z",
  });
});

test("missing amounts and invalid deadlines show placeholders, while reported zero is measured", () => {
  assert.deepEqual(transportMetrics(null, "studio"), {
    spendLabel: "—", spendFraction: null, dueLabel: "—", dueTitle: "No work deadline recorded", dueAt: null,
  });
  const missing = transportMetrics(status(card("a", { spend: { usd: -8 }, deadlineAt: "invalid" })), "studio");
  assert.equal(missing.spendLabel, "— / $20");
  assert.equal(missing.dueAt, null);
  assert.equal(transportMetrics(status(card("a", { spend: { usd: 0 } })), "studio").spendFraction, 0);
});

test("token rate uses elapsed time and the selected project's recorded counters", () => {
  const sample = (at, tokens, extra) => tokenSample(status(
    card("a", { spend: { tokens } }),
    card("other", { project: "Other", spend: { tokens: 50_000 + at } }),
    ...(extra ? [card("b", { spend: { tokens: 90_000 } })] : []),
  ), "studio", at);

  const before = sample(0, 100);
  assert.equal(recordedTokensPerMinute(before, sample(30_000, 1100)), 2000);
  assert.equal(recordedTokensPerMinute(before, sample(30_000, 100)), 0);
  assert.equal(recordedTokensPerMinute(before, sample(30_000, 99)), null);
  assert.equal(recordedTokensPerMinute(before, sample(30_000, 200, true)), null);
  assert.equal(recordedTokensPerMinute(before, sample(30_000, undefined)), null);
  assert.equal(recordedTokensPerMinute(sample(0), sample(30_000)), null);
  assert.equal(recordedTokensPerMinute(before, sample(0, 200)), null);
  assert.equal(recordedTokensPerMinute(before, sample(121_000, 200)), null);
});
