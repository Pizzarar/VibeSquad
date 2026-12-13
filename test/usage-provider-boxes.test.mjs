// usa-87: one box per provider on Overview. Pure model (providerBoxes) from the real module; no provider is named by the code under test
// except the sub-account labels.
import { test } from "node:test";
import assert from "node:assert/strict";
import { providerBoxes, boxStatus, boxPlanStatusLines, providerLimitText, overviewMeter, fillBarTone, drainBarTone } from "../src/usageHelpers.ts";

const NOW = Date.parse("2026-12-12T16:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const row = (id, over = {}) => ({
  id, label: id, custom: false, status: "ok", statusDetail: "", limits: [], credits: [], agents: { live: 0, byRole: {} },
  spendTodayUsd: 0, spend7dUsd: 0, spendUsd: 0, costPerUnit: null, firstTryPassRate: null, reviews: { given: 0, received: 0 },
  failovers: { in: 0, out: 0, allCapped: 0, windowDays: 7 }, readyTime: null, ...over,
});
const lim = (provider, window, usedPct, over = {}) => ({ provider, window, usedPct, resetsAt: iso(NOW + 3 * 3600_000), burnPctPerHour: 0, etaToCap: null, checkedAt: iso(NOW - 60_000), ...over });

test("usa-87: a provider at 99% used shares near-cap status and has a red fill meter", () => {
  const [b] = providerBoxes([row("g", { limits: [lim("g", "weekly", 99)] })], NOW);
  assert.equal(b.status, "near cap");
  assert.equal(b.bars[0].leftText, "1% left");
  assert.deepEqual(overviewMeter(b.bars[0]), { mode: "fill", pct: 99, text: "99% used", tone: "red" });
});

test("usa-87: ETA-to-cap before the reset is near cap even at 66% used; an ETA after the reset is not", () => {
  const early = row("c", { limits: [lim("c", "weekly", 66, { etaToCap: iso(NOW + 3600_000) })] });
  const late = row("d", { limits: [lim("d", "weekly", 66, { etaToCap: iso(NOW + 9 * 3600_000) })] });
  assert.equal(boxStatus(early, NOW), "near cap");
  assert.equal(boxStatus(late, NOW), "ok");
  assert.equal(providerBoxes([early], NOW)[0].bars[0].etaText, "hits cap in 1h 0m");
  assert.equal(providerBoxes([late], NOW)[0].bars[0].etaText, "");
});

test("usa-92: imminent cap ETAs are relative and a cap 24h away uses the weekday", () => {
  const hour = 3600_000;
  const limits = [
    lim("g", "5h", 92, { etaToCap: iso(NOW + hour + 36 * 60_000) }),
    lim("g", "weekly", 92, { etaToCap: iso(NOW + 24 * hour), resetsAt: iso(NOW + 48 * hour) }),
  ];
  const [box] = providerBoxes([row("g", { limits })], NOW);
  assert.deepEqual(box.bars.map((bar) => bar.etaText), ["hits cap in 1h 36m", "hits cap ~Sun"]);
});

test("usa-87: status order is capped > near cap > stale > ok, then off / not installed last", () => {
  const rows = [
    row("ok", { limits: [lim("ok", "weekly", 10)] }),
    row("stale", { status: "stale", statusDetail: "no limit reading in the last 5h", limits: [lim("stale", "weekly", 5)] }),
    row("near", { limits: [lim("near", "5h", 95)] }),
    row("full", { status: "capped", statusDetail: "weekly window at 100%", limits: [lim("full", "weekly", 100)] }),
    row("gone", { status: "not installed" }),
    row("off", { status: "off" }),
  ];
  assert.deepEqual(providerBoxes(rows, NOW).map((b) => b.id), ["full", "near", "stale", "ok", "off", "gone"]);
});

test("usa-87: same status sorts by the lowest '% left', boxes with no window data after those with data", () => {
  const rows = [row("none"), row("b", { limits: [lim("b", "weekly", 40)] }), row("a", { limits: [lim("a", "weekly", 60), lim("a", "5h", 20)] })];
  assert.deepEqual(providerBoxes(rows, NOW).map((b) => b.id), ["a", "b", "none"]);
});

test("usa-87: Gemini 5h and weekly land in one box, 5h first; the 3rd-party pool nests under it as its own indented sub-account", () => {
  const r = row("antigravity-cli", { label: "Gemini", limits: [
    lim("antigravity-cli", "weekly", 99), lim("antigravity-cli", "5h", 0),
    lim("antigravity-cli/claude-gpt", "weekly", 87, { pool: "claude-gpt" }), lim("antigravity-cli/claude-gpt", "5h", 0, { pool: "claude-gpt", resetsAt: null }),
  ] });
  const boxes = providerBoxes([r], NOW);
  assert.equal(boxes.length, 1);
  assert.deepEqual(boxes[0].bars.map((x) => x.window), ["5h", "weekly"]);
  assert.equal(boxes[0].subs.length, 1);
  assert.equal(boxes[0].subs[0].label, "3rd-party pool (Claude/GPT)");
  assert.deepEqual(boxes[0].subs[0].bars.map((x) => x.leftText), ["100% left", "13% left"]);
  assert.equal(boxes[0].subs[0].bars[0].resetText, "reset unknown");
  assert.equal(boxes[0].status, "near cap", "the pool at 87% never counts toward the box; the own weekly 99% does");
});

test("U5: Go and Qwen limits use registry pool names and have their own bars", () => {
  const [box] = providerBoxes([row("opencode", {
    limits: [lim("opencode-go", "weekly", 40), lim("opencode-qwen", "weekly", 75)],
  })], NOW);
  assert.equal(box.bars.length, 0);
  assert.deepEqual(box.subs.map(({ label, title }) => [label, title]), [
    ["OpenCode Go", "OpenCode Go has its own quota on OpenCode."],
    ["Qwen", "Qwen has its own quota on OpenCode."],
  ]);
});

test("usa-87: the DeepSeek credit sits under OpenCode with its own bar, capped, negative balance kept", () => {
  const r = row("opencode", { label: "OpenCode", status: "capped", statusDetail: "cli cap · DeepSeek credit −$0.06", credits: [{ provider: "deepseek", balance: -0.06, currency: "USD", checkedAt: iso(NOW - 60_000), status: "ok", capped: true }] });
  const [b] = providerBoxes([r], NOW, 10);
  assert.equal(b.status, "capped");
  assert.equal(b.subs.length, 1);
  assert.equal(b.subs[0].label, "DeepSeek credit");
  assert.equal(b.subs[0].bars[0].kind, "credit");
  assert.equal(b.subs[0].bars[0].leftText, "exhausted");
  assert.match(b.subs[0].bars[0].resetText, /-\$0\.06/);
  assert.equal(b.why, "DeepSeek credit exhausted", "the credit is stated once on its sub-line; the why-line only names it, no second amount or minus glyph");
  assert.deepEqual(overviewMeter(b.subs[0].bars[0]), { mode: "drain", pct: 0, text: "exhausted", tone: "red" });
  assert.equal(b.subs[0].bars[0].leftPct, 0);
  assert.equal(b.subs[0].bars[0].capped, true);
});

test("usa-92: credit meters show the remaining balance against the alert threshold", () => {
  for (const [balance, pct, text, tone] of [
    [12.34, 100, "$12.34 left", "teal"],
    [2.50, 25, "$2.50 left", "amber"],
    [0, 0, "exhausted", "red"],
  ]) {
    const [box] = providerBoxes([row("opencode", { credits: [{ provider: "deepseek", balance, currency: "USD", status: "ok" }] })], NOW, 10);
    assert.deepEqual(overviewMeter(box.subs[0].bars[0]), { mode: "drain", pct, text, tone });
  }
});

test("usa-87: a custom provider the code has never seen gets a box; no-key credits are skipped", () => {
  const [b] = providerBoxes([row("brand-new", { label: "Brand New", custom: true, credits: [{ provider: "x", balance: null, currency: null, checkedAt: null, status: "no-key" }] })], NOW);
  assert.equal(b.id, "brand-new");
  assert.equal(b.label, "Brand New");
  assert.equal(b.custom, true);
  assert.equal(b.subs.length, 0);
  assert.equal(b.bars.length, 0, "no limit rows: the box renders 'no limit data yet', never 0%");
});

test("usa-87: a disabled provider sorts last even with the lowest % left, and keeps its why-line", () => {
  const rows = [row("off", { status: "off", statusDetail: "disabled in profiles.json", limits: [lim("off", "weekly", 98)] }), row("fine", { limits: [lim("fine", "weekly", 5)] })];
  const out = providerBoxes(rows, NOW);
  assert.deepEqual(out.map((b) => b.id), ["fine", "off"]);
  assert.equal(out[1].status, "off");
  assert.equal(out[1].why, "disabled in profiles.json");
});

test("usa-87: spend and live agents by role come from the row", () => {
  const [b] = providerBoxes([row("c", { spendTodayUsd: 256.87, spend7dUsd: 3163.6, agents: { live: 4, byRole: { lead: 3, worker: 1 } } })], NOW);
  assert.match(b.spendTodayText, /257/);
  assert.match(b.spend7dText, /3,?164/);
  assert.equal(b.agentsText, "3 lead · 1 worker");
});

test("usa-87 f1: Antigravity at 99% weekly reads near cap / 1% left in the box AND the Providers row text; no '% used'", () => {
  const r = row("antigravity-cli", { limits: [lim("antigravity-cli", "weekly", 99), lim("antigravity-cli", "5h", 0)] });
  const [b] = providerBoxes([r], NOW);
  assert.equal(b.status, "near cap");
  assert.equal(boxStatus(r, NOW), b.status, "the Providers table / detail chips call boxStatus: same word");
  assert.equal(b.bars.find((x) => x.window === "weekly").leftText, "1% left");
  assert.equal(providerLimitText(r, NOW), "1% left · weekly");
  assert.doesNotMatch(providerLimitText(r, NOW), /used/);
});

test("usa-87 f1: a pool at 95-100% with the provider's own windows low keeps the box ok", () => {
  for (const pct of [95, 100]) {
    const r = row("antigravity-cli", { limits: [lim("antigravity-cli", "weekly", 20), lim("antigravity-cli", "5h", 5), lim("antigravity-cli/claude-gpt", "weekly", pct, { pool: "claude-gpt" })] });
    const [b] = providerBoxes([r], NOW);
    assert.equal(b.status, "ok", `pool at ${pct}% never counts`);
    assert.equal(b.subs[0].bars[0].leftText, `${100 - pct}% left`);
  }
});

test("usa-87 f1: a Qwen pool cap gives a capped Qwen sub-line while the OpenCode box stays ok; no cap, no Qwen/Llama line", () => {
  const base = row("opencode", { label: "OpenCode", credits: [{ provider: "deepseek", balance: 40, currency: "USD", checkedAt: iso(NOW - 60_000), status: "ok" }] });
  const [none] = providerBoxes([base], NOW, 10);
  assert.deepEqual(none.subs.map((x) => x.label), ["DeepSeek credit"], "Qwen and Llama stay hidden until data exists");
  const [b] = providerBoxes([{ ...base, subCaps: [{ id: "opencode-qwen", sub: "qwen", reason: "plan cap" }] }], NOW, 10);
  assert.equal(b.status, "ok");
  const q = b.subs.find((x) => x.label === "Qwen");
  assert.ok(q);
  assert.equal(q.capReason, "plan cap");
  assert.equal(q.bars.length, 0);
  assert.equal(b.subs.find((x) => x.label === "DeepSeek credit").capReason, undefined);
});

test("usa-92: fill and drain thresholds include their boundary values", () => {
  assert.deepEqual([0, 69.99, 70, 89.99, 90, 92, 100].map(fillBarTone), ["teal", "teal", "amber", "amber", "red", "red", "red"]);
  assert.deepEqual([0, 8, 9.99, 10, 25, 29.99, 30, 100].map(drainBarTone), ["red", "red", "red", "gray", "gray", "gray", "teal", "teal"]);
});

test("usa-92: 5h limits drain, including a 5h pool, and weekly limits fill", () => {
  const [b] = providerBoxes([row("p", { limits: [lim("p", "weekly", 92), lim("p/pool", "5h", 75)] })], NOW);
  assert.deepEqual(b.bars.map(overviewMeter), [{ mode: "fill", pct: 92, text: "92% used", tone: "red" }]);
  assert.deepEqual(b.subs[0].bars.map(overviewMeter), [{ mode: "drain", pct: 25, text: "25% left", tone: "gray" }]);
});

test("usa-87 f1: a provider with no readings is 'no data' (not ok), ranked after ok and before off", () => {
  const rows = [row("off", { status: "off" }), row("empty"), row("ok", { limits: [lim("ok", "weekly", 10)] })];
  const boxes = providerBoxes(rows, NOW);
  assert.deepEqual(boxes.map((b) => [b.id, b.status]), [["ok", "ok"], ["empty", "no data"], ["off", "off"]]);
});

test("usa-87 f1: a bar is stale by the server's rule (5h; a weekly with its reset ahead holds for a week), and so is the chip's input", () => {
  const stale = (window, ageMs, over = {}) => providerBoxes([row("p", { limits: [lim("p", window, 10, { checkedAt: iso(NOW - ageMs), ...over })] })], NOW)[0].bars[0].stale;
  assert.equal(stale("5h", 3 * 3600_000), false, "3h old: the old 2h rule said stale; the server's 5h rule says fresh");
  assert.equal(stale("5h", 6 * 3600_000), true);
  assert.equal(stale("weekly", 6 * 3600_000), false, "weekly with the reset ahead stays valid");
  assert.equal(stale("weekly", 6 * 3600_000, { resetsAt: iso(NOW - 1000) }), true);
});

test("usa-87 f1: Providers tab / box share the same status function; squad tag is a UI string (see e2e)", () => {
  const rows = [row("a", { limits: [lim("a", "weekly", 95)] }), row("b", { limits: [lim("b", "weekly", 10)] })];
  for (const b of providerBoxes(rows, NOW)) assert.equal(boxStatus(b.row, NOW), b.status);
});

test("OpenCode Go keeps its own status and activity when DeepSeek API is capped", () => {
  const limits = ["5h", "weekly", "monthly"].map((window) => lim("opencode-go", window, 0, { pool: "opencode-go" }));
  const [box] = providerBoxes([row("opencode", {
    status: "capped", limits,
    subAccounts: [
      { id: "deepseek", label: "DeepSeek API", billing: "api", status: "capped", limits: [], spendTodayUsd: 0, spend7dUsd: 0 },
      { id: "opencode-go", label: "OpenCode Go", billing: "plan", status: "ok", limits, spendTodayUsd: 0, spend7dUsd: 0, tokensToday: 31_452 },
    ],
  })], NOW);
  assert.equal(box.status, "capped");
  assert.equal(box.statusScope, "DeepSeek API");
  assert.deepEqual(boxPlanStatusLines(box.subs).map((line) => line.text), ["OpenCode Go · ok"]);
  const go = box.subs.find((sub) => sub.key === "account|opencode-go");
  assert.equal(go.account.spendTodayText, "$0 · 31.5k tokens");
  assert.deepEqual(go.bars.map((bar) => bar.leftPct), [100, 100, 100]);
  assert.deepEqual(box.bars, []);
});
