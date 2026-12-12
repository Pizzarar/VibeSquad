// usa-95: post-merge Gemini spot-check fixes (UI model side). Pure helpers from the real module.
import { test } from "node:test";
import assert from "node:assert/strict";
import { providerBoxes, boxStatus, reviewMatrixModel, boxCreditLines, boxSubCapLines } from "../src/usageHelpers.ts";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const goSa = (over = {}) => ({ id: "opencode-go", prefix: "opencode-go/", label: "OpenCode Go", billing: "plan", status: "ok", limits: [], spendTodayUsd: 3.1, spend7dUsd: 14.62, ...over });
const dsSa = (over = {}) => ({ id: "deepseek", prefix: "deepseek/", label: "DeepSeek API", billing: "api", status: "ok", limits: [], credits: [{ provider: "deepseek", balance: 4.2, currency: "USD", checkedAt: "2026-12-12T11:00:00Z", status: "ok" }], spendTodayUsd: 1.5, spend7dUsd: 9.25, ...over });
const ocRow = (subAccounts, over = {}) => ({ id: "opencode", label: "OpenCode", status: "ok", limits: [], credits: dsSa().credits, subAccounts, agents: { live: 0, byRole: {} }, spendTodayUsd: 1.5, spend7dUsd: 9.25, ...over });
const row = (id, over = {}) => ({
  id, label: id, custom: false, status: "ok", statusDetail: "", limits: [], credits: [], agents: { live: 0, byRole: {} },
  spendTodayUsd: 0, spend7dUsd: 0, spendUsd: 0, costPerUnit: null, firstTryPassRate: null, reviews: { given: 0, received: 0 },
  failovers: { in: 0, out: 0, allCapped: 0, windowDays: 7 }, readyTime: null, ...over,
});

test("usa-95 #1: the DeepSeek credit under account|deepseek is a credit line (ProviderDetail Credits row is not '—')", () => {
  const box = providerBoxes([ocRow([dsSa(), goSa()])], NOW)[0];
  assert.ok(!box.subs.some((s) => s.key.startsWith("credit|")), "fixture: usa-93 moved the credit onto the account sub");
  const lines = boxCreditLines(box.subs);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].label, "DeepSeek API");
  assert.equal(lines[0].text, "$4.20 left");
});

test("usa-95 #1: a plain credit| sub still yields a credit line", () => {
  const box = providerBoxes([row("deepseek", { credits: [{ provider: "deepseek", balance: -0.06, currency: "USD", checkedAt: "2026-12-12T11:00:00Z", status: "ok", capped: true }] })], NOW)[0];
  const lines = boxCreditLines(box.subs);
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /^exhausted · balance/);
});

test("usa-95 #2: a capped account| sub (opencode-go) shows in the sub-cap lines with its why, like Overview's 'Go capped'", () => {
  const box = providerBoxes([ocRow([dsSa(), goSa({ status: "capped", statusDetail: "rate-limited (5h)" })])], NOW)[0];
  assert.equal(box.subNote?.text, "Go capped", "fixture: Overview names it");
  const caps = boxSubCapLines(box.subs);
  assert.deepEqual(caps.map((c) => c.text), ["OpenCode Go · capped: rate-limited (5h)"]);
});

test("usa-95 #2: pool capReason subs keep their line; an ok account sub adds none", () => {
  const box = providerBoxes([row("opencode", { subCaps: [{ id: "opencode-qwen", sub: "qwen", reason: "429 from pool" }] })], NOW)[0];
  assert.deepEqual(boxSubCapLines(box.subs).map((c) => c.text), ["Qwen · capped: 429 from pool"]);
  const ok = providerBoxes([ocRow([dsSa(), goSa()])], NOW)[0];
  assert.deepEqual(boxSubCapLines(ok.subs), []);
});

test("usa-95 #6: selfPct divides by known pairs only; no known pairs -> null; unknown count kept", () => {
  const allUnknown = reviewMatrixModel({ gemini: { unknown: 5 } });
  assert.equal(allUnknown.selfPct, null);
  assert.equal(allUnknown.unknownReviewer, 5);
  assert.equal(allUnknown.total, 5);
  assert.equal(reviewMatrixModel({ unknown: { unknown: 5 } }).selfPct, null);
  const mixed = reviewMatrixModel({ claude: { claude: 103, gemini: 59, unknown: 30 }, unknown: { claude: 44 } });
  assert.equal(mixed.total, 236);
  assert.equal(mixed.self, 103);
  assert.ok(Math.abs(mixed.selfPct - 103 / 162) < 1e-9, `selfPct ${mixed.selfPct}`);
  assert.equal(mixed.unknownReviewer, 30);
});

test("usa-95 #7: a stale window never promotes to near cap; server stale + its why survive", () => {
  const r = row("g", { status: "stale", statusDetail: "no limit reading in the last 5h", limits: [{ provider: "g", window: "5h", usedPct: 92, resetsAt: iso(NOW - 7 * 3600_000), burnPctPerHour: 0, etaToCap: null, checkedAt: iso(NOW - 12 * 3600_000) }] });
  assert.equal(boxStatus(r, NOW), "stale");
  const [b] = providerBoxes([r], NOW);
  assert.equal(b.status, "stale");
  assert.equal(b.why, "no limit reading in the last 5h");
  // a fresh 92% window still reads near cap
  assert.equal(boxStatus(row("g", { limits: [{ provider: "g", window: "5h", usedPct: 92, resetsAt: iso(NOW + 3600_000), burnPctPerHour: 0, etaToCap: null, checkedAt: iso(NOW - 60_000) }] }), NOW), "near cap");
});

test("usa-95 r1: a stale 100% row alone stays 'stale' with its why-line (never promoted to capped)", () => {
  const r = row("g", { status: "stale", statusDetail: "no limit reading in the last 5h", limits: [{ provider: "g", window: "5h", usedPct: 100, resetsAt: iso(NOW - 7 * 3600_000), burnPctPerHour: 0, etaToCap: null, checkedAt: iso(NOW - 12 * 3600_000) }] });
  assert.equal(boxStatus(r, NOW), "stale");
  const [b] = providerBoxes([r], NOW);
  assert.equal(b.status, "stale");
  assert.equal(b.why, "no limit reading in the last 5h");
});

test("usa-95 r1: a stale 100% 5h row next to a fresh 40% weekly row (server ok) is not capped", () => {
  const r = row("g", { status: "ok", limits: [
    { provider: "g", window: "5h", usedPct: 100, resetsAt: iso(NOW - 7 * 3600_000), burnPctPerHour: 0, etaToCap: null, checkedAt: iso(NOW - 12 * 3600_000) },
    { provider: "g", window: "weekly", usedPct: 40, resetsAt: iso(NOW + 3 * 86400_000), burnPctPerHour: 0, etaToCap: null, checkedAt: iso(NOW - 60_000) },
  ] });
  assert.notEqual(boxStatus(r, NOW), "capped");
  assert.equal(boxStatus(r, NOW), "ok");
  // a fresh 100% row still caps
  assert.equal(boxStatus(row("g", { limits: [{ provider: "g", window: "5h", usedPct: 100, resetsAt: iso(NOW + 3600_000), burnPctPerHour: 0, etaToCap: null, checkedAt: iso(NOW - 60_000) }] }), NOW), "capped");
});

test("usa-95 r1: a billing sub-account's stale 95% window reads stale, not near cap", () => {
  const sa = goSa({ limits: [{ provider: "opencode-go", window: "5h", usedPct: 95, resetsAt: iso(NOW - 7 * 3600_000), burnPctPerHour: 0, etaToCap: null, checkedAt: iso(NOW - 12 * 3600_000) }] });
  const [b] = providerBoxes([ocRow([sa])], NOW);
  const sub = b.subs.find((s) => s.key === "account|opencode-go");
  assert.equal(sub.account.status, "stale");
});
