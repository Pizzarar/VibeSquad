import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readLimits } from "../server/limits-read.mjs";
import { createCodexUsagePoller, LimitStore } from "../runner/limits.mjs";
import { ANTIGRAVITY_PROVIDER_ID } from "../server/provider-registry.mjs";
import {
  checkBurnAlerts, checkWowAlerts, burnCrossings, wowCrossings, activeTripwireAlerts, isoWeek, startQuotaAlertWatcher,
  BURN_ALERT_PCT_PER_HOUR, BURN_ALERT_EARLY_PCT, BURN_ALERT_EARLY_HOURS, WOW_ALERT_INCREASE, WOW_MIN_UNITS,
} from "../server/quota-alert.mjs";

const TMP = process.env.VS_TEST_TMPDIR || os.tmpdir();
const T = Date.parse("2026-12-13T12:00:00Z"); // Sunday, ISO week 2026-W50
const DAY = 86400_000;

function rig({ pushEnabled = true, overlord = "rn-aaa111" } = {}) {
  const home = fs.mkdtempSync(path.join(TMP, "vs-tripwire-"));
  const r = { home, pushes: [], calls: [], limits: [], ledger: [] };
  const deps = () => ({
    home, readLimits: () => r.limits, readLedger: () => r.ledger, now: () => T, pushEnabled: () => pushEnabled,
    push: async (p) => { r.pushes.push(p); },
    runVs: async (a) => { r.calls.push(a); return a[0] === "who" ? (overlord ? { ok: true, out: `Overlord · ${overlord} · idle · 143k` } : { ok: false, error: "NONE" }) : { ok: true }; },
  });
  r.burn = () => checkBurnAlerts(deps());
  r.wow = () => checkWowAlerts(deps());
  r.deps = deps;
  return r;
}
const wk = (usedPct, burnPctPerHour, resetsAt, provider = "gemini", window = "weekly") => ({ provider, window, usedPct, burnPctPerHour, resetsAt });
const inDays = (d) => new Date(T + d * DAY).toISOString();

// ledger fixture: n units + tokens/runs spread over the 7 complete days of a window starting `from` days before today
function fill(ledger, fromDays, units, tokens, runs) {
  const today = Math.floor(T / DAY);
  for (let i = 0; i < units; i++) ledger.push({ kind: "unit", sha: `s${fromDays}-${i}`, ts: new Date((today - fromDays) * DAY + 3600_000 * (i + 1)).toISOString() });
  ledger.push({ kind: "day", day: new Date((today - fromDays) * DAY).toISOString().slice(0, 10), totalTokens: tokens, byPool: { claude: { runs: Math.floor(runs / 2) }, gemini: { runs: runs - Math.floor(runs / 2) } } });
}

test("constants are exported with the spec thresholds", () => {
  assert.equal(BURN_ALERT_PCT_PER_HOUR, 5);
  assert.equal(BURN_ALERT_EARLY_PCT, 15);
  assert.equal(BURN_ALERT_EARLY_HOURS, 6);
  assert.equal(WOW_ALERT_INCREASE, 0.35);
  assert.equal(WOW_MIN_UNITS, 5);
});

test("burn: >5%/hr fires on any pool's weekly window; exactly 5 and non-weekly do not", () => {
  const far = inDays(3); // 4d into the window, so the early rule is off
  assert.equal(burnCrossings([wk(40, 5.01, far, "codex")], { now: T }).length, 1);
  assert.equal(burnCrossings([wk(40, 5, far)], { now: T }).length, 0);
  assert.equal(burnCrossings([wk(40, 9, far, "gemini", "5h")], { now: T }).length, 0);
  assert.equal(burnCrossings([wk(40, 9, "2026-12-01T00:00:00Z")], { now: T }).length, 0, "past resetsAt");
});

test("burn: >15% within 6h of rollover fires; 15% or later than 6h does not", () => {
  const rolledHoursAgo = (h) => new Date(T - h * 3600_000 + 7 * DAY).toISOString(); // resetsAt for a window that began h hours ago
  assert.equal(burnCrossings([wk(15.5, 0, rolledHoursAgo(3))], { now: T })[0]?.reason, "early");
  assert.equal(burnCrossings([wk(15, 0, rolledHoursAgo(3))], { now: T }).length, 0);
  assert.equal(burnCrossings([wk(30, 0, rolledHoursAgo(7))], { now: T }).length, 0);
});

function useLimitSamples(r, { resetsAt, samples, checkedMinutesAgo, provider = wk(0, 0, resetsAt).provider }) {
  const dir = path.join(r.home, "runner");
  fs.mkdirSync(dir, { recursive: true });
  const at = (minutesAgo) => new Date(T - minutesAgo * 60_000).toISOString();
  fs.writeFileSync(path.join(dir, "limits.jsonl"), samples.map(([minutesAgo, usedPct, reset = resetsAt]) =>
    JSON.stringify({ provider, window: "weekly", at: at(minutesAgo), usedPct, resetsAt: reset })).join("\n"));
  if (checkedMinutesAgo !== undefined) {
    fs.writeFileSync(path.join(dir, "limits-checked.json"), JSON.stringify({ [`${provider}|weekly`]: at(checkedMinutesAgo) }));
  }
  r.limits = readLimits(r.home, { now: T });
}

function useLimitStoreSamples(r, { resetsAt, samples, provider = wk(0, 0, resetsAt).provider }) {
  const file = path.join(r.home, "runner", "limits.jsonl");
  for (const [minutesAgo, usedPct, reset = resetsAt] of samples) {
    // A fresh store models a runner restart: its in-memory dedupe cannot collapse repeated dip samples.
    new LimitStore(file).record({ provider, window: "weekly", usedPct, resetsAt: reset }, T - minutesAgo * 60_000);
  }
  r.limits = readLimits(r.home, { now: T });
  return file;
}

const resetAfterRollover = (hours) => new Date(T - hours * 3600_000 + 7 * DAY).toISOString();

test("burn: a flat recent window suppresses an old burst, including during the early window", async () => {
  const r = rig();
  useLimitSamples(r, { resetsAt: resetAfterRollover(4), samples: [[230, 5], [95, 40], [45, 40], [0, 40]] });
  assert.equal(r.limits[0].recentBurnPctPerHour, 0);
  assert.deepEqual(await r.burn(), []);
  assert.deepEqual(r.pushes, []);
  assert.deepEqual(r.calls, []);
});

test("burn: active recent burn reaches the banner, push, Overlord and metric next to the weekly average", async () => {
  const r = rig();
  const provider = ANTIGRAVITY_PROVIDER_ID;
  useLimitSamples(r, { provider, resetsAt: inDays(6), samples: [[91, 5], [90, 10], [30, 22], [0, 28]] });
  const [hit] = await r.burn();
  assert.equal(hit?.reason, "rate");
  const displayed = "Gemini weekly burning fast: 12%/hr (last 90 min) vs 1.2%/hr avg · 28% used · cap in ~6h";
  assert.equal(hit.text, displayed);
  assert.equal(activeTripwireAlerts(r.home, { now: T, limits: r.limits })[0].text, displayed);
  assert.equal(r.pushes[0].title, displayed);
  assert.ok(r.calls.find((c) => c[0] === "send")[2].includes(displayed));
  assert.ok(r.calls.find((c) => c[0] === "log")[2].includes(displayed));

  useLimitSamples(r, { provider, resetsAt: inDays(6), samples: [[100, 10], [30, 28]], checkedMinutesAgo: 0 });
  assert.deepEqual(activeTripwireAlerts(r.home, { now: T, limits: r.limits }), []);
});

test("burn: cap ETA is omitted when the reset is sooner than or equal to the projection", async () => {
  for (const hoursUntilReset of [5.9, 6]) {
    const r = rig();
    const resetsAt = new Date(T + hoursUntilReset * 3600_000).toISOString();
    useLimitSamples(r, { resetsAt, samples: [[90, 10], [0, 28]] });
    const [hit] = await r.burn();
    assert.equal(hit.text, "Gemini weekly burning fast: 12%/hr (last 90 min) vs 0.2%/hr avg · 28% used");
  }
});

test("burn: sparse recent samples fall back to the labelled weekly average without crossing resets", async () => {
  const r = rig();
  useLimitSamples(r, { resetsAt: resetAfterRollover(1), samples: [[75, 10, resetAfterRollover(169)], [0, 12]] });
  assert.equal(r.limits[0].recentBurnPctPerHour, null);
  const [hit] = await r.burn();
  assert.equal(hit?.reason, "rate");
  assert.equal(hit.text, "Gemini weekly burning fast: 12.0%/hr avg (fallback: insufficient recent samples) · 12% used");
});

test("burn: a deduped quota check counts as an unchanged recent sample", async () => {
  const r = rig();
  useLimitSamples(r, { resetsAt: resetAfterRollover(4), samples: [[100, 5], [45, 40]], checkedMinutesAgo: 0 });
  assert.equal(r.limits[0].recentBurnPctPerHour, 0);
  assert.deepEqual(await r.burn(), []);
});

test("burn: a recent check keeps an old burst cooled after all samples leave the recent window", async () => {
  const r = rig();
  const resetsAt = resetAfterRollover(4);
  r.limits = [wk(40, 8, resetsAt)];
  assert.equal((await r.burn()).length, 1);

  useLimitSamples(r, { resetsAt, samples: [[200, 5], [100, 40]], checkedMinutesAgo: 0 });
  assert.equal(r.limits[0].recentBurnPctPerHour, 0);
  assert.deepEqual(activeTripwireAlerts(r.home, { now: T, limits: r.limits }), []);
  assert.deepEqual(burnCrossings(r.limits, { now: T }), []);
});

test("burn: a stale check leaves recent burn unknown after all samples leave the window", async () => {
  const r = rig();
  useLimitSamples(r, { resetsAt: resetAfterRollover(4), samples: [[200, 5], [100, 40]], checkedMinutesAgo: 91 });
  assert.equal(r.limits[0].recentBurnPctPerHour, null);
  const [hit] = await r.burn();
  assert.match(hit.text, /fallback: insufficient recent samples/);
});

test("burn: 12-16 Claude replay ignores same-reset jitter and measures the real 11-minute span", async () => {
  const r = rig();
  const now = Date.parse("2026-12-16T22:30:13.658Z");
  const resetsAt = "2026-12-17T07:00:00.000Z";
  const dir = path.join(r.home, "runner");
  fs.mkdirSync(dir, { recursive: true });
  const samples = [
    ["2026-12-16T22:19:02.800Z", 98],
    ["2026-12-16T22:30:06.800Z", 99],
    ["2026-12-16T22:30:08.300Z", 98],
    ["2026-12-16T22:30:10.300Z", 99],
  ];
  fs.writeFileSync(path.join(dir, "limits.jsonl"), samples.map(([at, usedPct]) =>
    JSON.stringify({ provider: "claude", window: "weekly", at, usedPct, resetsAt })).join("\n"));
  fs.writeFileSync(path.join(dir, "limits-checked.json"), JSON.stringify({ "claude|weekly": "2026-12-16T22:30:13.658Z" }));

  const [limit] = readLimits(r.home, { now });
  assert.equal(limit.recentBurnSpanMinutes, 11);
  assert.ok(Math.abs(limit.recentBurnPctPerHour - 3600_000 / 670_858) < 1e-9);
  assert.equal(limit.burnPctPerHour, 5.39);
  assert.equal(limit.etaToCap, "2026-12-16T22:41:17.800Z");

  const [hit] = await checkBurnAlerts({ ...r.deps(), readLimits: () => [limit], now: () => now });
  assert.equal(hit?.reason, "rate", "a measured 5.37%/hr still crosses the unchanged >5 threshold");
  assert.equal(hit.text, "Claude weekly burning fast: 5.37%/hr (last 11 min) vs 0.6%/hr avg · 99% used · cap in ~11m");
  assert.ok(!hit.text.includes("671.89"));
  assert.ok(!hit.text.includes("~0m"));
});

test("r3 M1: recent provider-tenths arithmetic preserves the strict 5%/hr boundary at millisecond precision", () => {
  for (const [firstSampleOffsetMs, expectedHits] of [[0, 0], [1, 1], [-1, 0]]) {
    const r = rig();
    const resetsAt = inDays(3);
    const dir = path.join(r.home, "runner");
    fs.mkdirSync(dir, { recursive: true });
    const samples = [[-792_000 + firstSampleOffsetMs, 40], [-786_000, 41.1], [-780_000, 40.1], [0, 41.1]];
    fs.writeFileSync(path.join(dir, "limits.jsonl"), samples.map(([offsetMs, usedPct]) =>
      JSON.stringify({ provider: "claude", window: "weekly", at: new Date(T + offsetMs).toISOString(), usedPct, resetsAt })).join("\n"));
    fs.writeFileSync(path.join(dir, "limits-checked.json"), JSON.stringify({ "claude|weekly": new Date(T).toISOString() }));

    const [limit] = readLimits(r.home, { now: T });
    assert.equal(limit.usedPct, 41.1, "raw reported usage stays unchanged");
    assert.equal(limit.recentBurnSpanMinutes, 13);
    if (firstSampleOffsetMs === 0) assert.equal(limit.recentBurnPctPerHour, 5, "1.1% over 792 seconds is exactly 5%/hr");
    const hits = burnCrossings([limit], { now: T });
    assert.equal(hits.length, expectedHits, `first-sample offset ${firstSampleOffsetMs}ms`);
    if (expectedHits) assert.ok(hits[0].recentBurnPctPerHour > 5, "a one-millisecond-shorter span remains a legitimate alert");
  }
});

test("r3 M1: weekly fallback provider-tenths arithmetic preserves the strict 5%/hr boundary at millisecond precision", () => {
  for (const [observedSpanMs, expectedHits] of [[3_384_000, 0], [3_383_999, 1], [3_384_001, 0]]) {
    const resetsAt = new Date(T - observedSpanMs + 7 * DAY).toISOString();
    const limit = { ...wk(4.7, 0, resetsAt), at: new Date(T).toISOString(), recentBurnPctPerHour: null };
    const hits = burnCrossings([limit], { now: T });
    assert.equal(hits.length, expectedHits, `4.7% over ${observedSpanMs}ms`);
    if (expectedHits) {
      assert.equal(hits[0].reason, "rate");
      assert.ok(hits[0].weeklyAverage > 5, "a one-millisecond-shorter span remains a legitimate alert");
    }
  }
});

const fractionalRecentCases = [
  { first: 40, last: 42.56, span: 1_843_200, rate: 5, fires: false },
  { first: 40, last: 42.51, span: 1_800_000, rate: 5.02, fires: true, nearBoundary: false },
  { first: 40.000005, last: 40.99998, span: 719_982, rate: 5, fires: false },
  { first: 0, last: 1.0000000000000002, span: 720_000, rate: 5.000000000000001, fires: true },
  { first: 2e-17, last: 1, span: 720_000, rate: 5, fires: false },
  { first: 4.999999999999999e-7, last: 1.0000005, span: 720_000, rate: 5, fires: true },
  { first: 0, last: Number.MIN_VALUE, span: 720_000, rate: 2.5e-323, fires: false, nearBoundary: false },
];
for (const { first, last, span, rate, fires, nearBoundary = true } of fractionalRecentCases) {
  test(`r4: Codex rollout ${first} → ${last} over ${span}ms preserves fractional burn`, async (t) => {
    const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/limits/codex-rollout.jsonl", import.meta.url), "utf8"));
    const resetsAt = T + 3 * DAY;
    for (const shift of [0, -1, 1]) {
      const r = rig();
      t.after(() => fs.rmSync(r.home, { recursive: true, force: true }));
      const codexHome = path.join(r.home, "codex");
      const sessions = path.join(codexHome, "sessions", "2026", "12", "13");
      fs.mkdirSync(sessions, { recursive: true });
      let now = T - span + shift;
      const limitStore = new LimitStore(path.join(r.home, "runner", "limits.jsonl"));
      const poll = createCodexUsagePoller({ limitStore, env: { CODEX_HOME: codexHome }, now: () => now });
      t.after(() => poll.shutdown());
      for (const used of [first, last]) {
        fixture.timestamp = new Date(now).toISOString();
        Object.assign(fixture.payload.rate_limits.primary, { used_percent: used, resets_at: resetsAt / 1000 });
        const file = path.join(sessions, "rollout-fractional.jsonl");
        fs.appendFileSync(file, JSON.stringify(fixture) + "\n");
        fs.utimesSync(file, now / 1000, now / 1000);
        await poll.onTurnEnd();
        now = T;
      }

      const [limit] = readLimits(r.home, { now: T });
      assert.equal(limit.provider, "codex");
      assert.equal(limit.usedPct, last);
      if (shift === 0) {
        assert.equal(limit.recentBurnPctPerHour, rate);
        assert.equal(limit.burnPctPerHour, Math.round(rate * 100) / 100);
        if (last === 42.56) assert.equal(limit.etaToCap, new Date(T + 41_356_800).toISOString());
        if (last === Number.MIN_VALUE) assert.equal(limit.etaToCap, null);
      }
      const expectedHits = nearBoundary && shift !== 0 ? Number(shift > 0) : Number(fires);
      assert.equal(burnCrossings([limit], { now: T }).length, expectedHits, `baseline shift ${shift}ms`);
    }
  });
}

for (const [used, exactSpan] of [[4.76, 3_427_200], [4.765025, 3_430_818]]) {
  test(`r4: weekly fallback ${used}% over ${exactSpan}ms preserves the strict boundary`, () => {
    for (const shift of [0, -1, 1]) {
      const span = exactSpan + shift;
      const limit = { ...wk(used, 0, new Date(T - span + 7 * DAY).toISOString(), "codex"), at: new Date(T).toISOString() };
      const hits = burnCrossings([limit], { now: T });
      assert.equal(hits.length, Number(shift < 0), `observed span ${span}ms`);
      if (shift < 0) assert.ok(hits[0].weeklyAverage > 5);
      if (shift === 0) assert.equal(burnCrossings([limit], { now: T, perHour: 4 })[0]?.weeklyAverage, 5);
    }
  });
}

test("burn: positive spans under 10 minutes use the insufficient-sample fallback, not seconds extrapolation", () => {
  const r = rig();
  useLimitSamples(r, { resetsAt: inDays(3), samples: [[1 / 6, 40], [0, 90]] });
  assert.equal(r.limits[0].recentBurnPctPerHour, null);
  assert.equal(r.limits[0].recentBurnSpanMinutes, null);
  assert.equal(r.limits[0].burnPctPerHour, 0, "dashboard does not project a 10-second burst");
  assert.equal(r.limits[0].etaToCap, null);
  assert.deepEqual(burnCrossings(r.limits, { now: T }), []);
});

test("burn: a short flat sample still cools the early-alert path", () => {
  const r = rig();
  useLimitSamples(r, { resetsAt: resetAfterRollover(3), samples: [[1 / 6, 20], [0, 20]] });
  assert.equal(r.limits[0].recentBurnPctPerHour, 0);
  assert.deepEqual(burnCrossings(r.limits, { now: T }), []);
});

test("burn: same-reset downward jitter never produces a negative recent rate", () => {
  const r = rig();
  useLimitSamples(r, { resetsAt: inDays(3), samples: [[30, 40], [1 / 6, 41], [0, 40]] });
  assert.equal(r.limits[0].recentBurnPctPerHour, 0);
  assert.equal(r.limits[0].burnPctPerHour, 0);
  assert.equal(r.limits[0].etaToCap, null);
});

test("burn: reset changes and unknown resets still identify a new window after a one-point dip", () => {
  const r = rig();
  const oldReset = inDays(4), newReset = inDays(3);
  useLimitSamples(r, { resetsAt: newReset, samples: [[60, 99, oldReset], [30, 98, newReset], [20, 98, newReset], [0, 99, newReset]] });
  assert.equal(r.limits[0].burnPctPerHour, 2);
  assert.equal(r.limits[0].recentBurnPctPerHour, 2);
  assert.equal(r.limits[0].recentBurnSpanMinutes, 30);

  useLimitSamples(r, { resetsAt: null, samples: [[60, 50, null], [30, 49, null], [20, 49, null], [0, 50, null]] });
  assert.equal(r.limits[0].burnPctPerHour, 2);
  assert.equal(r.limits[0].recentBurnPctPerHour, 2);
  assert.equal(r.limits[0].recentBurnSpanMinutes, 30);

  useLimitSamples(r, { resetsAt: newReset, samples: [[60, 80], [30, 70], [20, 70], [0, 90]] });
  assert.equal(r.limits[0].burnPctPerHour, 40, "a true usage reset still starts a new baseline");
  assert.equal(r.limits[0].recentBurnPctPerHour, 40);
  assert.equal(r.limits[0].recentBurnSpanMinutes, 30);
});

test("idea-3523: a single 99%(old reset) -> 1%(new reset) rollover sample 5.191s later is a new window, not a drop or a burst", () => {
  const r = rig();
  const oldReset = new Date(T - 1000).toISOString(), newReset = inDays(6);
  const dir = path.join(r.home, "runner");
  fs.mkdirSync(dir, { recursive: true });
  const at = (ms) => new Date(T - ms).toISOString();
  fs.writeFileSync(path.join(dir, "limits.jsonl"), [
    { at: at(5191), usedPct: 99, resetsAt: oldReset },
    { at: at(0), usedPct: 1, resetsAt: newReset },
  ].map((x) => JSON.stringify({ provider: "claude", window: "weekly", ...x })).join("\n"));
  r.limits = readLimits(r.home, { now: T });
  assert.equal(r.limits[0].usedPct, 1);
  assert.equal(r.limits[0].resetsAt, newReset);
  assert.equal(r.limits[0].burnPctPerHour, 0, "old-window 99% never counts as the baseline of the new window");
  assert.equal(r.limits[0].recentBurnPctPerHour, null, "5s is under the 10-minute sample floor");
  assert.equal(r.limits[0].etaToCap, null);
  assert.deepEqual(burnCrossings(r.limits, { now: T }), []);
});

test("idea-3523 L1: a reset change alone (no percentage drop) is a new window", () => {
  const r = rig();
  const oldReset = new Date(T - 1000).toISOString(), newReset = inDays(6);
  const dir = path.join(r.home, "runner");
  fs.mkdirSync(dir, { recursive: true });
  const at = (ms) => new Date(T - ms).toISOString();
  fs.writeFileSync(path.join(dir, "limits.jsonl"), [
    { at: at(3_600_000), usedPct: 50, resetsAt: oldReset },
    { at: at(0), usedPct: 55, resetsAt: newReset },
  ].map((x) => JSON.stringify({ provider: "claude", window: "weekly", ...x })).join("\n"));
  r.limits = readLimits(r.home, { now: T });
  assert.equal(r.limits[0].usedPct, 55);
  assert.equal(r.limits[0].burnPctPerHour, 0, "50% belonged to the old window, so 55% is not a 5-point burn");
});

test("burn: persisted samples with unknown usage do not replace a valid reading", () => {
  const r = rig();
  useLimitSamples(r, { resetsAt: inDays(3), samples: [[30, 40], [0, null]] });
  assert.equal(r.limits[0].usedPct, 40);
});

test("burn: rows with unknown usage are skipped even when the average exceeds the threshold", () => {
  assert.deepEqual(burnCrossings([wk(null, 8, inDays(3))], { now: T }), []);
});

test("burn: dedupe once per pool|window|resetsAt, a new resetsAt fires again", async () => {
  const r = rig();
  r.limits = [wk(40, 8, inDays(3))];
  assert.equal((await r.burn()).length, 1);
  assert.equal((await r.burn()).length, 0);
  r.limits = [wk(40, 8, inDays(10))];
  assert.equal((await r.burn()).length, 1);
});

test("burn delivery: push (kind usage-alert), Overlord send, one log metric, no needs-you", async () => {
  const r = rig();
  r.limits = [wk(40, 8, inDays(3))];
  await r.burn();
  assert.equal(r.pushes.length, 1);
  assert.equal(r.pushes[0].kind, "usage-alert");
  assert.deepEqual(r.calls[0], ["who", "lead", "--lane", "vibesquad", "--team", "vibesquad"]);
  const send = r.calls.filter((c) => c[0] === "send");
  assert.equal(send.length, 1);
  assert.equal(send[0][1], "rn-aaa111");
  assert.equal(send[0][3], "--server-ping");
  const metric = r.calls.filter((c) => c[0] === "log");
  assert.equal(metric.length, 1);
  assert.equal(metric[0][1], "metric");
  assert.ok(!r.calls.some((c) => c.includes("needs-you")));
  assert.ok(!r.pushes.some((p) => p.kind === "needs-you"));
  const banner = activeTripwireAlerts(r.home, { now: T });
  assert.equal(banner.length, 1);
  assert.equal(banner[0].kind, "burn");
});

test("delivery: push disabled skips only the push; no Overlord skips only the send", async () => {
  const r = rig({ pushEnabled: false, overlord: null });
  r.limits = [wk(40, 8, inDays(3))];
  await r.burn();
  assert.equal(r.pushes.length, 0);
  assert.equal(r.calls.filter((c) => c[0] === "send").length, 0);
  assert.equal(r.calls.filter((c) => c[0] === "log").length, 1);
});

test("12-12 replay: Gemini weekly 21% in <4h after reset fires burn exactly once across polls", async () => {
  const r = rig();
  const resetsAt = new Date(T - 3.5 * 3600_000 + 7 * DAY).toISOString();
  r.limits = [wk(21, 6, resetsAt)];
  for (let i = 0; i < 4; i++) await r.burn();
  assert.equal(r.pushes.length, 1);
  assert.equal(r.calls.filter((c) => c[0] === "log" && c[1] === "metric").length, 1);
  assert.match(r.pushes[0].title, /^Gemini weekly burning fast: .* · 21% used$/);
});

test("r2 M1: fresh LimitStore restarts normalize dip plateaus at both lookback boundaries", async () => {
  for (const firstMinutesAgo of [91, 121]) {
    for (const dipSamples of [1, 2, 5]) {
      const r = rig();
      const resetsAt = inDays(3);
      const samples = [
        [firstMinutesAgo, 99],
        ...Array.from({ length: dipSamples }, (_, i) => [11 - i, 98]),
        [0, 99],
      ];
      const file = useLimitStoreSamples(r, { resetsAt, samples });
      const [limit] = r.limits;
      assert.equal(limit.usedPct, 99, "normalization must not change reported usage");
      assert.equal(limit.recentBurnPctPerHour, 0, `${firstMinutesAgo}m lookback has zero net consumption`);
      assert.equal(limit.recentBurnSpanMinutes, 11);
      assert.equal(limit.burnPctPerHour, 0);
      assert.equal(limit.etaToCap, null);
      assert.deepEqual(burnCrossings(r.limits, { now: T }), []);
      assert.deepEqual(await r.burn(), []);
      assert.deepEqual(r.pushes, []);

      const raw = fs.readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
      assert.deepEqual(raw.map((p) => p.usedPct), samples.map((p) => p[1]), "raw history keeps every duplicate dip sample");
      assert.deepEqual(raw.map((p) => p.at), samples.map(([minutesAgo]) => new Date(T - minutesAgo * 60_000).toISOString()), "normalization preserves observation times");
    }
  }
});

test("r2 M1: longer dip runs and repeated peaks normalize before both time cutoffs", () => {
  const r = rig();
  const samples = [[121, 99], [80, 98], [79, 98], [78, 98], [77, 98], [60, 99], [50, 99], [40, 98], [39, 98], [38, 98], [0, 99]];
  useLimitStoreSamples(r, { resetsAt: inDays(3), samples });
  const [limit] = r.limits;
  assert.equal(limit.recentBurnPctPerHour, 0);
  assert.equal(limit.recentBurnSpanMinutes, 80);
  assert.equal(limit.burnPctPerHour, 0);
  assert.equal(limit.etaToCap, null);
  assert.deepEqual(burnCrossings(r.limits, { now: T }), []);
});

test("r2 M1: a recovery above the old level remains a real rise", () => {
  const r = rig();
  useLimitStoreSamples(r, { resetsAt: inDays(3), samples: [[121, 99], [30, 98], [20, 98], [0, 100]] });
  const [limit] = r.limits;
  assert.equal(limit.usedPct, 100);
  assert.equal(limit.recentBurnPctPerHour, 4);
  assert.equal(limit.recentBurnSpanMinutes, 30);
  assert.equal(limit.burnPctPerHour, 4);
});

test("r2 M2: a sidecar-only poll matures the measured span without duplicate delivery", async () => {
  const r = rig();
  const resetsAt = inDays(3);
  useLimitSamples(r, { resetsAt, samples: [[9, 40], [0, 42]] });
  assert.equal(r.limits[0].recentBurnPctPerHour, null, "nine minutes is not yet measurable");

  let now = T, sidecarVersion = 0, reads = 0;
  const read = (home) => { reads++; return readLimits(home, { now }); };
  const stat = (file) => {
    const st = fs.statSync(file);
    return { mtimeMs: path.basename(file) === "limits-checked.json" ? sidecarVersion : 1, size: st.size };
  };
  const w = startQuotaAlertWatcher({
    ...r.deps(), now: () => now, readLimits: read, stat,
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
  });
  await new Promise((res) => setImmediate(res));
  assert.equal(reads, 1, "a missing sidecar does not block the initial JSONL check");
  assert.equal(r.pushes.length, 0);

  now += 60_000;
  sidecarVersion++;
  fs.writeFileSync(path.join(r.home, "runner", "limits-checked.json"), JSON.stringify({ "gemini|weekly": new Date(now).toISOString() }));
  const [matured] = readLimits(r.home, { now });
  assert.equal(matured.recentBurnPctPerHour, 12);
  assert.equal(matured.recentBurnSpanMinutes, 10);
  await w.tick();
  assert.equal(reads, 2, "one shared read covers quota and burn after a sidecar-only change");
  assert.equal(r.pushes.length, 1);
  assert.match(r.pushes[0].title, /12%\/hr \(last 10 min\)/);

  await w.tick();
  assert.equal(reads, 2, "unchanged JSONL and sidecar signatures stay cheap");
  assert.equal(r.pushes.length, 1);

  now += 30_000;
  sidecarVersion++;
  fs.writeFileSync(path.join(r.home, "runner", "limits-checked.json"), JSON.stringify({ "gemini|weekly": new Date(now).toISOString() }));
  await w.tick();
  assert.equal(reads, 3);
  assert.equal(r.pushes.length, 1, "later changed polls remain deduped");
  assert.equal(r.calls.filter((c) => c[0] === "log" && c[1] === "metric").length, 1);
  w.stop();
});

test("r2 M3: weekly fallback waits ten minutes while early usage remains independent", async () => {
  const shortReset = resetAfterRollover(1 / 360); // ten seconds since rollover
  const short = rig();
  useLimitSamples(short, { resetsAt: shortReset, samples: [[1 / 6, 0], [0, 1]] });
  assert.equal(short.limits[0].recentBurnPctPerHour, null);
  assert.deepEqual(burnCrossings(short.limits, { now: T }), [], "10 seconds must not extrapolate to 360%/hr");

  const early = rig();
  useLimitSamples(early, { resetsAt: shortReset, samples: [[1 / 6, 0], [0, 16]] });
  const [earlyHit] = await early.burn();
  assert.equal(earlyHit?.reason, "early", "the independent >15% early trigger still fires");
  assert.match(earlyHit.text, /avg unavailable/);
  assert.ok(!earlyHit.text.includes("5760.0%/hr"), "early-alert text also suppresses the short positive average");

  const boundary = rig();
  useLimitSamples(boundary, { resetsAt: resetAfterRollover(1 / 6), samples: [[10, 0], [0, 1]] });
  const [boundaryHit] = burnCrossings([{ ...boundary.limits[0], recentBurnPctPerHour: null }], { now: T });
  assert.equal(boundaryHit?.reason, "rate", "the average fallback is eligible at exactly ten minutes");
  assert.equal(boundaryHit.weeklyAverage, 6);
});

test("wow: tokens/unit and runs/unit >35% above prior 7d trigger", () => {
  const ledger = [];
  fill(ledger, 3, 6, 600, 12); // current: 100 tok/unit, 2 runs/unit
  fill(ledger, 10, 6, 360, 6); // prior: 60 tok/unit, 1 run/unit
  const hits = wowCrossings(ledger, { now: T });
  assert.deepEqual(hits.map((h) => h.metric).sort(), ["runsPerUnit", "tokensPerUnit"]);
  assert.equal(hits.find((h) => h.metric === "tokensPerUnit").pct, 67);
});

test("wow: exactly +35% or less does not trigger", () => {
  const ledger = [];
  fill(ledger, 3, 5, 135, 5);
  fill(ledger, 10, 5, 100, 10);
  assert.deepEqual(wowCrossings(ledger, { now: T }), []);
});

test("wow: fewer than 5 merged units in either window skips", () => {
  const a = []; fill(a, 3, 4, 9000, 40); fill(a, 10, 6, 100, 6);
  assert.deepEqual(wowCrossings(a, { now: T }), [], "current has 4");
  const b = []; fill(b, 3, 6, 9000, 40); fill(b, 10, 4, 100, 6);
  assert.deepEqual(wowCrossings(b, { now: T }), [], "prior has 4");
});

test("wow: dedupe once per ISO week per metric, fires again next week", async () => {
  const r = rig();
  fill(r.ledger, 3, 6, 600, 6); fill(r.ledger, 10, 6, 360, 6); // tokens only (runs flat)
  assert.equal((await r.wow()).length, 1);
  assert.equal((await r.wow()).length, 0);
  assert.equal(isoWeek(T), "2026-W50");
  assert.notEqual(isoWeek(T + 2 * DAY), isoWeek(T));
  const later = { ...r.deps(), now: () => T + 8 * DAY };
  r.ledger = []; fill(r.ledger, -5, 6, 600, 6); fill(r.ledger, 2, 6, 360, 6);
  assert.equal((await checkWowAlerts(later)).length, 1);
});

test("wow delivery: push, Overlord send, one log metric, no needs-you", async () => {
  const r = rig();
  fill(r.ledger, 3, 6, 600, 6); fill(r.ledger, 10, 6, 360, 6);
  await r.wow();
  assert.equal(r.pushes.length, 1);
  assert.equal(r.pushes[0].kind, "usage-alert");
  assert.equal(r.calls.filter((c) => c[0] === "send" && c[1] === "rn-aaa111").length, 1);
  assert.equal(r.calls.filter((c) => c[0] === "log" && c[1] === "metric").length, 1);
  assert.ok(!r.calls.some((c) => c.includes("needs-you")));
  assert.equal(activeTripwireAlerts(r.home, { now: T })[0].kind, "wow");
});

test("watcher: wow runs at most once per wowIntervalMs, not every tick", async () => {
  const r = rig();
  fill(r.ledger, 3, 6, 600, 6); fill(r.ledger, 10, 6, 360, 6);
  let reads = 0; let now = T;
  const w = startQuotaAlertWatcher({ ...r.deps(), now: () => now, readLedger: () => { reads++; return r.ledger; }, stat: () => { throw new Error("none"); }, setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {} });
  await new Promise((res) => setImmediate(res)); // let the constructor's first tick finish
  await w.tick(); await w.tick();
  assert.equal(reads, 1);
  now += 3600_000; await w.tick();
  assert.equal(reads, 2);
  w.stop();
});

// ---- usa-98 r1 fixes
test("r1 M2: wow ignores unit rows marked excluded", () => {
  const ledger = [];
  fill(ledger, 3, 3, 900, 6); fill(ledger, 10, 6, 360, 6);
  for (let i = 0; i < 5; i++) ledger.push({ kind: "unit", sha: `x${i}`, excluded: "back-merge", ts: new Date((Math.floor(T / DAY) - 3) * DAY + 1000 * (i + 1)).toISOString() });
  assert.deepEqual(wowCrossings(ledger, { now: T }), [], "3 real units < 5 minimum even with 5 excluded rows");
});

test("r1 M3: runsPerUnit is skipped when any day row lacks byPool", () => {
  const ledger = [];
  fill(ledger, 3, 6, 360, 30); fill(ledger, 10, 6, 360, 6);
  ledger.push({ kind: "day", day: new Date((Math.floor(T / DAY) - 9) * DAY).toISOString().slice(0, 10), totalTokens: 0, byPool: { claude: { runs: 6 } } });
  assert.ok(wowCrossings(ledger, { now: T }).some((h) => h.metric === "runsPerUnit"), "sanity: full byPool fires");
  const today = Math.floor(T / DAY);
  const old = ledger.find((r) => r.kind === "day" && r.day === new Date((today - 10) * DAY).toISOString().slice(0, 10));
  delete old.byPool;
  assert.deepEqual(wowCrossings(ledger, { now: T }).filter((h) => h.metric === "runsPerUnit"), []);
});

test("r1 L4: a >14d window alert is not pruned by firedAt; burn path prunes dead keys", async () => {
  const r = rig();
  const monthly = inDays(20);
  const live = `gemini|monthly|${monthly}|burn`;
  const dead = `claude|weekly|${inDays(-30)}`;
  fs.writeFileSync(path.join(r.home, "quota-alerts.json"), JSON.stringify({ fired: {
    [live]: { firedAt: new Date(T - 16 * DAY).toISOString(), kind: "burn", text: "x", resetsAt: monthly },
    [dead]: { firedAt: new Date(T - 30 * DAY).toISOString() },
  } }));
  r.limits = [wk(30, 6, inDays(5))];
  await r.burn();
  const fired = JSON.parse(fs.readFileSync(path.join(r.home, "quota-alerts.json"), "utf8")).fired;
  assert.ok(fired[live], "live long-window alert kept");
  assert.equal(fired[dead], undefined, "dead key pruned from the burn path");
});

test("r1 L5: rollover derives from the window length; negative sinceRoll never fires early", () => {
  const l = { provider: "gemini", window: "weekly", usedPct: 20, burnPctPerHour: 1 };
  assert.deepEqual(burnCrossings([{ ...l, resetsAt: new Date(T + 7 * DAY + 3600_000).toISOString() }], { now: T }), [], "resetsAt beyond a full window");
  const hit = burnCrossings([{ ...l, resetsAt: new Date(T - 2 * 3600_000 + 3 * DAY).toISOString() }], { now: T, windowMs: { weekly: 3 * DAY } });
  assert.equal(hit.length, 1, "3d window rolled 2h ago fires early");
});

test("r1 L6: resolveOverlord passes --team vibesquad", async () => {
  const r = rig();
  r.limits = [wk(21, 6, new Date(T - 3 * 3600_000 + 7 * DAY).toISOString())];
  await r.burn();
  const who = r.calls.find((c) => c[0] === "who");
  assert.deepEqual(who, ["who", "lead", "--lane", "vibesquad", "--team", "vibesquad"]);
});

test("w23-wakes L4: resolveOverlord never returns an ASLEEP Overlord even if runVs reports ok=true", async () => {
  const { resolveOverlord } = await import("../server/quota-alert.mjs");
  const asleepOut = "ASLEEP\n★ Overlord (rn-deadbeef1234)\n";
  assert.equal(await resolveOverlord(async () => ({ ok: false, out: asleepOut })), null);
  assert.equal(await resolveOverlord(async () => ({ ok: true, out: asleepOut })), null, "ASLEEP header must not wake Overlord");
  assert.equal(await resolveOverlord(async () => ({ ok: true, out: "CONFLICT\n★ Overlord (rn-deadbeef1234)\n" })), null);
  assert.equal(await resolveOverlord(async () => ({ ok: true, out: "NONE\n" })), null);
  assert.equal(await resolveOverlord(async () => ({ ok: true, out: "  NONE  \n" })), null);
  assert.equal(await resolveOverlord(async () => ({ ok: true, out: "★ Overlord (rn-deadbeef1234)\n" })), "rn-deadbeef1234");
});

test("w23-wakes-left L2: resolveOverlord accepts Overlord titles starting with Conflict, None, or Asleep", async () => {
  const { resolveOverlord } = await import("../server/quota-alert.mjs");
  assert.equal(await resolveOverlord(async () => ({ ok: true, out: "Conflict Resolver · rn-deadbeef1234 · idle · 12k\n" })), "rn-deadbeef1234");
  assert.equal(await resolveOverlord(async () => ({ ok: true, out: "Conflict · rn-1234567890ab · idle · 1k\n" })), "rn-1234567890ab");
  assert.equal(await resolveOverlord(async () => ({ ok: true, out: "None-the-wiser · rn-abcdef012345 · idle · 8k\n" })), "rn-abcdef012345");
  assert.equal(await resolveOverlord(async () => ({ ok: true, out: "Asleep No More · rn-fedcba987654 · idle · 2k\n" })), "rn-fedcba987654");
});

test("idea-2665: revalidates stored wow alerts after ledger backfill, preserves valid alerts, and unblocks later genuine alerts", async () => {
  const r = rig();
  // Fire W50 tokensPerUnit on incomplete ledger (600/6 = 100 vs 360/6 = 60, +67%)
  fill(r.ledger, 3, 6, 600, 6);
  fill(r.ledger, 10, 6, 360, 6);
  assert.equal((await r.wow()).length, 1);
  assert.equal(activeTripwireAlerts(r.home, { now: T }).length, 1);
  const key = `wow|${isoWeek(T)}|tokensPerUnit`;

  // Empty ledger must NOT invalidate stored historical alerts
  const emptyCheck = await checkWowAlerts({ ...r.deps(), readLedger: () => [], now: () => T + 1000 });
  assert.equal(emptyCheck.length, 0);
  assert.equal(activeTripwireAlerts(r.home, { now: T + 1000 }).length, 1, "incomplete ledger preserves alert");

  // Backfill proves no crossing at fire time (600/10 = 60 vs 360/6 = 60, 0%) -> invalidates without deleting
  fill(r.ledger, 3, 4, 0, 0);
  assert.equal((await checkWowAlerts({ ...r.deps(), now: () => T + 2000 })).length, 0);
  assert.equal(activeTripwireAlerts(r.home, { now: T + 2000 }).length, 0, "invalidated alert leaves banner");
  const afterInv = JSON.parse(fs.readFileSync(path.join(r.home, "quota-alerts.json"), "utf8")).fired[key];
  assert.ok(afterInv?.invalidatedAt, "record preserved with invalidatedAt");
  assert.equal(r.pushes.length, 1, "no duplicate notification");

  // A genuine later crossing in the same ISO week is no longer blocked and preserves invalidated history
  r.ledger = [];
  fill(r.ledger, 3, 6, 900, 6); // 150 tok/unit
  fill(r.ledger, 10, 6, 360, 6); // 60 tok/unit (+150%)
  const refired = await checkWowAlerts({ ...r.deps(), now: () => T + 3000 });
  assert.equal(refired.length, 1, "genuine later alert in same week fires once");
  assert.equal(r.pushes.length, 2);
  const afterRefire = JSON.parse(fs.readFileSync(path.join(r.home, "quota-alerts.json"), "utf8")).fired[key];
  assert.equal(afterRefire.invalidatedAt, undefined);
  assert.equal(afterRefire.previousInvalidated.length, 1);

  // Calling again when still valid does not re-fire or duplicate
  assert.equal((await checkWowAlerts({ ...r.deps(), now: () => T + 4000 })).length, 0);
  assert.equal(r.pushes.length, 2);
});
