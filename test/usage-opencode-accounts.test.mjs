// usa-93: OpenCode row billing sub-accounts (DeepSeek API vs OpenCode Go, split by the model's route prefix), the Go
// usage poller (injected fetch only: never a live call), token redaction, bar modes and per-account status chips.
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  GO_USAGE_POLL_INTERVAL_MS,
  GO_USAGE_STATE_FILE,
  GoUsageStateStore,
  LimitStore,
  OPENCODE_GO_USAGE_URL,
  createOpencodeGoUsagePoller,
  fetchOpencodeGoUsage,
  parseOpencodeGoUsage,
} from "../runner/limits.mjs";
import { QUOTA_WINDOW_MS, readGoUsageState, readLimits, usageFromLimits } from "../server/limits-read.mjs";
import { isProviderOverQuota } from "../server/provider-failover.mjs";
import { startOpencodeGoUsageWatcher } from "../server/go-usage-guard.mjs";
import { clearUsageCache, getUsage, subAccountOfRun } from "../server/providers-catalog.mjs";
import { accountSub, boxLimitStale, overviewMeter, providerBoxes } from "../src/usageHelpers.ts";
import "./helpers/keep-alive.mjs";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const scratch = join(homedir(), ".cache", "vs-test-tmp", "usa-93");
const FAKE_TOKEN = "sk-go-FAKE-9f3c1d2e7b6a5f4e3d2c1b0a";

function makeHome() {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "home-"));
  mkdirSync(join(dir, "runner", "agents"), { recursive: true });
  return dir;
}
const writeLog = (home, id, events) => writeFileSync(join(home, "runner", "agents", `${id}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
const usage = (home) => { clearUsageCache(); return getUsage({ home, now: () => NOW, git: () => "", usageReview: { suppressSchedule: true } }); };
const oc = (u) => u.providers.find((p) => p.id === "opencode");
const subOf = (row, id) => row.subAccounts.find((s) => s.id === id);

const GO_BODY = {
  usage: {
    rolling: { status: "ok", percent: 12, resetsAt: "2026-12-12T15:00:00Z" },
    weekly: { status: "ok", percent: 40, resetsAt: "2026-12-14T00:00:00Z" },
    monthly: { status: "ok", percent: 95, resetsAt: "2027-01-10T00:00:00Z" },
  },
};
const rateLimitedBody = () => ({ usage: { ...GO_BODY.usage, rolling: { status: "rate-limited", percent: 100, resetsAt: "2026-12-12T15:00:00Z" } } });
const jsonRes = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

function seedRuns(home) {
  const run = (id, model, cost, role = "worker") => writeLog(home, id, [
    { type: "created", ts: "2026-12-12T10:00:00Z", provider: "opencode", model, meta: { role, lane: "usage", team: "alpha", profile: "Implement" } },
    { type: "usage", ts: "2026-12-12T10:04:00Z", inputTokens: 10, outputTokens: 2 },
    { type: "turn_done", ts: "2026-12-12T10:05:00Z", costUsd: cost },
  ]);
  run("a-ds", "deepseek/deepseek-chat", 1.5);
  run("a-go-claude", "opencode-go/claude-sonnet-5-5", 4);
  run("a-go-ds", "opencode-go/deepseek-v4-pro", 2);
}

// ---- billing split ---------------------------------------------------------------------------------------------------

test("subAccountOfRun: the route prefix decides the billing account, never the model name", () => {
  assert.equal(subAccountOfRun("opencode", "opencode", "deepseek/deepseek-chat")?.id, "deepseek");
  assert.equal(subAccountOfRun("opencode", "opencode", "opencode-go/claude-sonnet-5-5")?.id, "opencode-go");
  assert.equal(subAccountOfRun("opencode", "opencode", "opencode-go/deepseek-v4-pro")?.id, "opencode-go", "a Go-served DeepSeek id is Go, not the DeepSeek API");
  assert.equal(subAccountOfRun("opencode", "opencode", "opencode-go/qwen3-coder")?.id, "opencode-go");
  assert.equal(subAccountOfRun("opencode", "opencode", "xai/grok-4.7")?.id, "opencode-xai");
  assert.equal(subAccountOfRun("opencode", "opencode", "opencode-go/grok-4.7")?.id, "opencode-go");
  assert.equal(subAccountOfRun("opencode", "opencode", "qwen/qwen3-coder"), null);
  assert.equal(subAccountOfRun("claude", "claude", "opencode-go/claude-sonnet-5-5"), null, "only rows with sub-accounts split");
});

test("getUsage: deepseek/… lands under DeepSeek API, opencode-go/… under OpenCode Go; parent $ excludes the Go API-equivalent", () => {
  const home = makeHome();
  try {
    seedRuns(home);
    const row = oc(usage(home));
    assert.ok(Array.isArray(row.subAccounts));
    assert.deepEqual(row.subAccounts.map((s) => s.id), ["deepseek", "opencode-go", "opencode-xai"]);
    const ds = subOf(row, "deepseek"), go = subOf(row, "opencode-go");
    assert.equal(ds.label, "DeepSeek API");
    assert.equal(ds.billing, "api");
    assert.equal(ds.spendTodayUsd, 1.5);
    assert.equal(go.label, "OpenCode Go");
    assert.equal(go.billing, "plan");
    assert.equal(go.spendTodayUsd, 6, "opencode-go/claude-… is billed under Go (prefix, not model name)");
    assert.equal(go.spend7dUsd, 6);
    assert.equal(go.tokensToday, 24);
    assert.equal(go.tokens7d, 24);
    assert.equal(row.tokensToday, 12);
    assert.equal(row.tokens, 12);
    // lead 12-12: Go is a flat plan, so its API-equivalent $ stays off the parent row
    assert.equal(row.spendTodayUsd, 1.5);
    assert.equal(row.spend7dUsd, 1.5);
    assert.equal(row.spendByDay.at(-1).costUsd, 1.5);
    assert.equal(go.spendByDay.at(-1).costUsd, 6);
    // the UI row: the Go sub-row says plan · API-equivalent (its ~$ is in the spend column only), the parent spend text has no Go $
    const box = providerBoxes([row], NOW).find((b) => b.id === "opencode");
    assert.equal(box.spendTodayText, "$1.50 · 12 tok");
    assert.equal(box.apiSpendOnly, true);
    const goSub = box.subs.find((s) => s.key === "account|opencode-go");
    assert.equal(goSub.account.planNote, "plan · API-equivalent");
    assert.equal(goSub.account.spend7dText, "~$6.00 · 24 tok");
    assert.equal(goSub.account.noLimitText, "no limit data yet · not polled yet");
    assert.equal(box.subs.find((s) => s.key === "account|deepseek").account.planNote, "");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// ---- Go usage endpoint parse / fetch ---------------------------------------------------------------------------------

test("parseOpencodeGoUsage maps rolling -> 5h and keeps weekly / monthly; rejects other shapes", () => {
  const parsed = parseOpencodeGoUsage(GO_BODY);
  assert.deepEqual(parsed.map((w) => [w.window, w.usedPct, w.rateLimited]), [["5h", 12, false], ["weekly", 40, false], ["monthly", 95, false]]);
  assert.deepEqual(parsed.map((w) => Date.parse(w.resetsAt)), ["2026-12-12T15:00:00Z", "2026-12-14T00:00:00Z", "2027-01-10T00:00:00Z"].map(Date.parse));
  assert.equal(parseOpencodeGoUsage(rateLimitedBody())[0].rateLimited, true);
  assert.equal(parseOpencodeGoUsage({ hello: "world" }), null);
  assert.equal(parseOpencodeGoUsage({ usage: { rolling: { percent: "n/a" } } }), null);
  assert.equal(parseOpencodeGoUsage("not json"), null);
  assert.equal(parseOpencodeGoUsage([1, 2]), null);
});

test("fetchOpencodeGoUsage outcomes: ok, rate-limited, 404, bad shape, http error, timeout, no key", async () => {
  const calls = [];
  const f = (res) => async (url, init) => { calls.push({ url, auth: init.headers.Authorization }); return typeof res === "function" ? res() : res; };
  const ok = await fetchOpencodeGoUsage({ key: FAKE_TOKEN, fetchImpl: f(jsonRes(200, GO_BODY)) });
  assert.equal(ok.status, "ok");
  assert.equal(ok.windows.length, 3);
  assert.equal(calls[0].url, OPENCODE_GO_USAGE_URL);
  assert.equal(calls[0].auth, `Bearer ${FAKE_TOKEN}`);
  assert.equal((await fetchOpencodeGoUsage({ key: FAKE_TOKEN, fetchImpl: f(jsonRes(200, rateLimitedBody())) })).status, "rate-limited");
  const nf = await fetchOpencodeGoUsage({ key: FAKE_TOKEN, fetchImpl: f(jsonRes(404, {})) });
  assert.deepEqual([nf.status, nf.httpStatus, nf.windows], ["not-found", 404, []]);
  assert.equal((await fetchOpencodeGoUsage({ key: FAKE_TOKEN, fetchImpl: f(jsonRes(200, { nope: 1 })) })).status, "bad-shape");
  assert.equal((await fetchOpencodeGoUsage({ key: FAKE_TOKEN, fetchImpl: f(jsonRes(500, {})) })).status, "http-error");
  const hang = (_url, init) => new Promise((_res, rej) => { init.signal.addEventListener("abort", () => rej(new Error("aborted"))); });
  assert.equal((await fetchOpencodeGoUsage({ key: FAKE_TOKEN, fetchImpl: hang, timeoutMs: 20 })).status, "timeout");
  assert.equal((await fetchOpencodeGoUsage({ key: "", fetchImpl: f(jsonRes(200, GO_BODY)) })).status, "no-key");
  await assert.rejects(() => fetchOpencodeGoUsage({ key: FAKE_TOKEN }), /refusing to fetch/, "no live call under a test runner");
});

// ---- poller: throttle, backoff, stores -------------------------------------------------------------------------------

test("Go usage poller: one call per 30 min, failures back off x2^n (cap 6h), ok resets the backoff", async () => {
  let t = NOW;
  let next = jsonRes(200, GO_BODY);
  let calls = 0;
  const poll = createOpencodeGoUsagePoller({ now: () => t, resolveKey: async () => FAKE_TOKEN, fetchImpl: async () => { calls += 1; return next; }, warn: () => {} });
  assert.equal((await poll({ force: true })).status, "ok");
  assert.equal(calls, 1);
  t += 5 * 60_000; await poll(); // run end 5 min later: throttled
  assert.equal(calls, 1);
  t += 20 * 60_000; await poll({ force: true }); // tick at 25 min: still inside the 30 min minimum
  assert.equal(calls, 1);
  t += 5 * 60_000; await poll(); // 30 min after the first call
  assert.equal(calls, 2);
  // failures back off: 404 -> next call no sooner than 60 min, then 120 min
  next = jsonRes(404, {});
  t += 30 * 60_000; await poll({ force: true });
  assert.equal(calls, 3);
  assert.equal(poll.failures(), 1);
  t += 30 * 60_000; await poll({ force: true });
  assert.equal(calls, 3, "backed off: 30 min is not enough after a failure");
  t += 30 * 60_000; await poll({ force: true });
  assert.equal(calls, 4);
  assert.equal(poll.failures(), 2);
  t += 60 * 60_000; await poll({ force: true });
  assert.equal(calls, 4, "second failure: 120 min gap");
  t += 60 * 60_000; next = jsonRes(200, GO_BODY); await poll({ force: true });
  assert.equal(calls, 5);
  assert.equal(poll.failures(), 0, "ok clears the backoff");
  // cap at 6h
  const p2 = createOpencodeGoUsagePoller({ now: () => t, resolveKey: async () => FAKE_TOKEN, fetchImpl: async () => jsonRes(500, {}), warn: () => {} });
  for (let i = 0; i < 6; i++) { await p2({ force: true }); t += 6 * 3600_000; }
  assert.equal(p2.failures(), 6, "every 6h tick still calls once backoff hits the cap");
});

test("Go usage poller: no key is quiet and is not a failure", async () => {
  const warns = [];
  let calls = 0;
  const poll = createOpencodeGoUsagePoller({ now: () => NOW, resolveKey: async () => null, fetchImpl: async () => { calls += 1; return jsonRes(200, GO_BODY); }, warn: (m) => warns.push(m) });
  assert.equal((await poll({ force: true })).status, "no-key");
  assert.equal(calls, 0);
  assert.equal(poll.failures(), 0);
  assert.deepEqual(warns, []);
});

test("watcher writes opencode-go 5h / weekly / monthly to limits.jsonl and the outcome to opencode-go-usage.json", async () => {
  const home = makeHome();
  try {
    const w = startOpencodeGoUsageWatcher({ home, env: {}, now: () => NOW, resolveKey: async () => FAKE_TOKEN, fetchImpl: async () => jsonRes(200, GO_BODY), warn: () => {}, setIntervalFn: () => ({}), clearIntervalFn: () => {} });
    await w.tick();
    w.stop();
    const lim = readLimits(home, { now: NOW }).filter((l) => l.provider === "opencode-go");
    assert.deepEqual(lim.map((l) => [l.window, l.usedPct]).sort(), [["5h", 12], ["monthly", 95], ["weekly", 40]]);
    const st = readGoUsageState(home);
    assert.equal(st.status, "ok");
    assert.deepEqual(st.rateLimited, []);
    assert.ok(existsSync(join(home, "runner", GO_USAGE_STATE_FILE)));
    assert.equal(startOpencodeGoUsageWatcher({ home, env: { VS_GO_USAGE: "0" } }).disabled, true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// ---- token redaction -------------------------------------------------------------------------------------------------

test("the Go token never reaches warn output, limits.jsonl, the state file or the getUsage payload", async () => {
  const home = makeHome();
  const warns = [];
  try {
    seedRuns(home);
    const dir = join(home, "runner");
    const limitStore = new LimitStore(join(dir, "limits.jsonl"));
    const stateStore = new GoUsageStateStore(join(dir, GO_USAGE_STATE_FILE));
    let t = NOW - 10 * 3600_000;
    const responses = [
      async () => { throw new Error(`connect failed for Bearer ${FAKE_TOKEN}`); },
      async () => ({ status: 401, ok: false, json: async () => ({ error: `bad token ${FAKE_TOKEN}` }) }),
      async () => jsonRes(200, { echo: FAKE_TOKEN }),
      async () => jsonRes(200, { usage: { ...rateLimitedBody().usage, note: FAKE_TOKEN } }),
    ];
    for (const r of responses) {
      const poll = createOpencodeGoUsagePoller({ limitStore, stateStore, now: () => t, resolveKey: async () => FAKE_TOKEN, fetchImpl: r, warn: (m) => warns.push(m) });
      await poll({ force: true });
      t += GO_USAGE_POLL_INTERVAL_MS;
    }
    // a resolveKey that throws with the token in its message
    await createOpencodeGoUsagePoller({ stateStore, now: () => t, resolveKey: async () => { throw new Error(FAKE_TOKEN); }, fetchImpl: async () => jsonRes(200, GO_BODY), warn: (m) => warns.push(m) })({ force: true });
    assert.ok(warns.length >= 2, "failures did warn");
    assert.ok(warns.some((m) => m.includes("[redacted]")), "the thrown message was redacted, not dropped");
    for (const m of warns) assert.ok(!m.includes(FAKE_TOKEN), `warn leaked the token: ${m}`);
    const files = ["limits.jsonl", "limits-checked.json", GO_USAGE_STATE_FILE].filter((f) => existsSync(join(dir, f)));
    assert.ok(files.includes("limits.jsonl") && files.includes(GO_USAGE_STATE_FILE));
    for (const f of files) assert.ok(!readFileSync(join(dir, f), "utf8").includes(FAKE_TOKEN), `${f} has the token`);
    const payload = JSON.stringify(usage(home));
    assert.ok(!payload.includes(FAKE_TOKEN), "getUsage payload has the token");
    assert.ok(payload.includes("opencode-go"));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// ---- chips and bars --------------------------------------------------------------------------------------------------

test("rate-limited Go meter: Go chip capped, DeepSeek API chip and the parent row stay ok; the cap file is not written", async () => {
  const home = makeHome();
  try {
    seedRuns(home);
    writeFileSync(join(home, "runner", "credits.json"), JSON.stringify({ credits: { deepseek: { provider: "deepseek", balance: 20, currency: "USD", checkedAt: "2026-12-12T11:00:00Z", status: "ok" } } }));
    const w = startOpencodeGoUsageWatcher({ home, env: {}, now: () => NOW, resolveKey: async () => FAKE_TOKEN, fetchImpl: async () => jsonRes(200, rateLimitedBody()), warn: () => {}, setIntervalFn: () => ({}), clearIntervalFn: () => {} });
    await w.tick();
    w.stop();
    assert.equal(readGoUsageState(home).status, "rate-limited");
    assert.ok(!existsSync(join(home, "capped-providers.json")), "usa-93 never writes the cap file (@mod G1 owns it)");
    const row = oc(usage(home));
    const go = subOf(row, "opencode-go"), ds = subOf(row, "deepseek");
    assert.equal(go.status, "capped");
    assert.match(go.statusDetail, /rate-limited \(5h\)/);
    assert.equal(go.limitStatus, "rate-limited");
    assert.notEqual(ds.status, "capped");
    assert.notEqual(row.status, "capped", "a Go meter never caps the parent row");
    const box = providerBoxes([row], NOW).find((b) => b.id === "opencode");
    assert.equal(box.subs.find((s) => s.key === "account|opencode-go").account.status, "capped");
    assert.notEqual(box.subs.find((s) => s.key === "account|deepseek").account.status, "capped");
    assert.notEqual(box.status, "capped");
    assert.ok(!box.subs.some((s) => s.key.startsWith("pool|opencode-go")), "Go limits are not repeated as a pool line");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Go sub-row bars: 5h drains, weekly and monthly fill (monthly needs no special case)", () => {
  const lim = (window, usedPct, resetsAt) => ({ provider: "opencode-go", pool: "opencode-go", window, usedPct, resetsAt, checkedAt: "2026-12-12T11:50:00Z" });
  const sub = accountSub({
    id: "opencode-go", prefix: "opencode-go/", label: "OpenCode Go", billing: "plan", status: "ok",
    limits: [lim("monthly", 95, "2027-01-10T00:00:00Z"), lim("weekly", 40, "2026-12-14T00:00:00Z"), lim("5h", 12, "2026-12-12T15:00:00Z")],
    spendTodayUsd: 6, spend7dUsd: 6,
  }, NOW);
  assert.deepEqual(sub.bars.map((b) => b.window), ["5h", "weekly", "monthly"]);
  const [h5, wk, mo] = sub.bars.map((b) => overviewMeter(b));
  assert.equal(h5.mode, "drain");
  assert.equal(h5.pct, 88);
  assert.equal(wk.mode, "fill");
  assert.equal(wk.pct, 40);
  assert.equal(mo.mode, "fill");
  assert.equal(mo.pct, 95);
  assert.equal(mo.tone, "red");
  assert.equal(sub.account.status, "near cap", "monthly at 95% is near cap");
  assert.equal(sub.account.noLimitText, "");
  assert.equal(sub.account.spendTodayText, "~$6.00");
  // no limits + a failed poll: "no limit data yet" with the reason in the hover
  const none = accountSub({ id: "opencode-go", prefix: "opencode-go/", label: "OpenCode Go", billing: "plan", status: "no data", limits: [], limitStatus: "not-found", spendTodayUsd: 0, spend7dUsd: 0 }, NOW);
  assert.equal(none.account.noLimitText, "no limit data yet · endpoint 404", "r1 m3: the reason is visible, not only in the hover");
  assert.match(none.account.noLimitTitle, /404/);
  assert.equal(none.account.planNote, "plan · API-equivalent", "r1: no $ in the plan note (no '$0 API-equivalent')");
});

// ---- r1 fixes --------------------------------------------------------------------------------------------------------

const goSa = (over = {}) => ({ id: "opencode-go", prefix: "opencode-go/", label: "OpenCode Go", billing: "plan", status: "ok", limits: [], spendTodayUsd: 3.1, spend7dUsd: 14.62, ...over });
const goLim = (window, usedPct, resetsAt, checkedAt = "2026-12-12T11:50:00Z") => ({ provider: "opencode-go", pool: "opencode-go", window, usedPct, resetsAt, checkedAt });
const dsSa = (over = {}) => ({ id: "deepseek", prefix: "deepseek/", label: "DeepSeek API", billing: "api", status: "ok", limits: [], credits: [{ provider: "deepseek", balance: 20, currency: "USD", checkedAt: "2026-12-12T11:00:00Z", status: "ok" }], spendTodayUsd: 1.5, spend7dUsd: 9.25, ...over });
const ocRow = (subAccounts, over = {}) => ({ id: "opencode", label: "OpenCode", status: "ok", limits: [], credits: dsSa().credits, subAccounts, agents: { live: 0, byRole: {} }, spendTodayUsd: 1.5, spend7dUsd: 9.25, ...over });

test("r1: the Go $ is shown once (spend column); the name line only says plan · API-equivalent", () => {
  const sub = accountSub(goSa({ limits: [goLim("5h", 12, "2026-12-12T15:00:00Z")] }), NOW);
  assert.equal(sub.account.planNote, "plan · API-equivalent");
  assert.doesNotMatch(sub.account.planNote, /\$/);
  assert.equal(sub.account.spendTodayText, "~$3.10");
  assert.equal(sub.account.spend7dText, "~$14.62");
  assert.equal(sub.account.plan, true);
  const ds = accountSub(dsSa(), NOW);
  assert.equal(ds.account.planNote, "", "an API account has no plan note");
  assert.equal(ds.account.plan, false);
  assert.equal(ds.account.spend7dText, "$9.25");
});

test("r1 m3: the no-limit-data reason is visible for every Go poll outcome; never polled says so", () => {
  const cases = { "no-key": "no key", "not-found": "endpoint 404", "bad-shape": "bad response", "http-error": "endpoint error", timeout: "timed out", error: "call failed" };
  for (const [limitStatus, short] of Object.entries(cases)) {
    const sub = accountSub(goSa({ status: "no data", limitStatus }), NOW);
    assert.equal(sub.account.noLimitText, `no limit data yet · ${short}`, limitStatus);
    assert.match(sub.account.noLimitTitle, /^No limit data yet: .+\. Spend only\.$/, "the long reason stays in the hover");
  }
  assert.equal(accountSub(goSa({ status: "no data", limitStatus: null }), NOW).account.noLimitText, "no limit data yet · not polled yet");
  assert.equal(accountSub(goSa({ status: "no data", limitStatus: "ok" }), NOW).account.noLimitText, "no limit data yet", "an unexpected outcome adds no reason");
});

test("r1 m1: every Go reading stale -> the Go chip reads stale, not ok; one fresh reading keeps it ok; near cap / capped still win", () => {
  const old = "2026-12-12T05:00:00Z"; // 7h before NOW
  const stale = accountSub(goSa({ limits: [goLim("5h", 12, "2026-12-12T10:30:00Z", old), goLim("weekly", 40, "2026-12-30T00:00:00Z", "2026-12-01T00:00:00Z")] }), NOW);
  assert.ok(stale.bars.every((b) => b.stale));
  assert.equal(stale.account.status, "stale");
  const mixed = accountSub(goSa({ limits: [goLim("5h", 12, "2026-12-12T10:30:00Z", old), goLim("weekly", 40, "2026-12-14T00:00:00Z")] }), NOW);
  assert.equal(mixed.account.status, "ok");
  // usa-95 r1: a stale 95% reading never promotes to near cap (same rule as boxStatus #7); a fresh one still does
  assert.equal(accountSub(goSa({ limits: [goLim("5h", 95, "2026-12-12T10:30:00Z", old)] }), NOW).account.status, "stale");
  assert.equal(accountSub(goSa({ limits: [goLim("5h", 95, "2026-12-12T14:00:00Z")] }), NOW).account.status, "near cap");
  assert.equal(accountSub(goSa({ status: "capped", statusDetail: "rate-limited (5h)", limits: [goLim("5h", 12, "2026-12-12T10:30:00Z", old)] }), NOW).account.status, "capped");
  // a stale DeepSeek credit reading reads stale too (same rule as a provider row)
  assert.equal(accountSub(dsSa({ credits: [{ provider: "deepseek", balance: 20, currency: "USD", checkedAt: "2026-12-11T00:00:00Z", status: "ok" }] }), NOW).account.status, "stale");
  const box = providerBoxes([ocRow([dsSa(), goSa({ limits: [goLim("5h", 12, "2026-12-12T10:30:00Z", old)] })])], NOW)[0];
  assert.equal(box.subs.find((x) => x.key === "account|opencode-go").account.status, "stale");
});

test("r1: monthly is a 31-day window in both stale tables; a monthly reading is held to its reset like weekly", () => {
  assert.equal(QUOTA_WINDOW_MS.monthly, 31 * 24 * 3600_000);
  const checkedAt = new Date(NOW - 7 * 3600_000).toISOString(); // older than the 5h bound
  const row = (resetsAt) => ({ provider: "opencode-go", window: "monthly", usedPct: 60, resetsAt, checkedAt });
  const ahead = new Date(NOW + 20 * 86400_000).toISOString();
  // client: held to its reset (not stale), stale past one window, past reset or with a garbled far-out reset
  assert.equal(boxLimitStale(row(ahead), NOW), false, "monthly reset 20d ahead: a 7h-old reading is not stale");
  assert.equal(boxLimitStale(row(new Date(NOW + 40 * 86400_000).toISOString()), NOW), true, "a reset > 31d out is garbled: 5h bound");
  assert.equal(boxLimitStale(row(new Date(NOW - 60_000).toISOString()), NOW), true, "reset passed: 5h bound");
  assert.equal(boxLimitStale({ ...row(ahead), checkedAt: new Date(NOW - 32 * 86400_000).toISOString() }, NOW), true, "older than one window");
  assert.equal(boxLimitStale({ ...row(ahead), checkedAt: new Date(NOW - 60_000).toISOString() }, NOW), false);
  // server usageFromLimits (routing): same rules
  const kept = (r) => usageFromLimits([r], { now: NOW }).flatMap((e) => e.windows.map((w) => w.window));
  assert.deepEqual(kept(row(ahead)), ["monthly"]);
  assert.deepEqual(kept(row(new Date(NOW + 40 * 86400_000).toISOString())), []);
  assert.deepEqual(kept(row(new Date(NOW - 60_000).toISOString())), [], "a passed reset drops the row");
  assert.deepEqual(kept({ ...row(ahead), checkedAt: new Date(NOW - 32 * 86400_000).toISOString() }), []);
  // weekly and 5h unchanged
  assert.deepEqual(kept({ provider: "claude", window: "weekly", usedPct: 50, resetsAt: new Date(NOW + 3 * 86400_000).toISOString(), checkedAt }), ["weekly"]);
  assert.deepEqual(kept({ provider: "gemini", window: "5h", usedPct: 50, resetsAt: new Date(NOW + 3600_000).toISOString(), checkedAt: new Date(NOW - 6 * 3600_000).toISOString() }), []);
});

test("r1 m2 + owner lean: parent spend is labelled API spend; a capped / near-cap Go adds a suffix but keeps the parent chip and sort", () => {
  const ok = providerBoxes([ocRow([dsSa(), goSa({ limits: [goLim("5h", 12, "2026-12-12T15:00:00Z")] })])], NOW)[0];
  assert.equal(ok.apiSpendOnly, true);
  assert.equal(ok.subNote, undefined);
  assert.equal(ok.status, "ok");
  const capped = providerBoxes([ocRow([dsSa(), goSa({ status: "capped", statusDetail: "rate-limited (5h)", limits: [goLim("5h", 100, "2026-12-12T15:00:00Z")] })])], NOW)[0];
  assert.equal(capped.status, "ok", "usa-87 rule: a Go cap never caps the parent chip");
  assert.deepEqual({ text: capped.subNote.text, status: capped.subNote.status }, { text: "Go capped", status: "capped" });
  assert.match(capped.subNote.title, /OpenCode Go capped: rate-limited \(5h\)/);
  const near = providerBoxes([ocRow([dsSa(), goSa({ limits: [goLim("weekly", 93, "2026-12-14T00:00:00Z")] })])], NOW)[0];
  assert.equal(near.status, "ok");
  assert.deepEqual({ text: near.subNote.text, status: near.subNote.status }, { text: "Go near cap", status: "near cap" });
  // no re-sort: a capped Go OpenCode row still sorts by its own status, after a near-cap provider
  const other = { id: "claude", label: "Claude", status: "ok", limits: [{ provider: "claude", window: "weekly", usedPct: 92, resetsAt: "2026-12-14T00:00:00Z", checkedAt: "2026-12-12T11:50:00Z" }], credits: [], agents: { live: 0, byRole: {} }, spendTodayUsd: 0, spend7dUsd: 0 };
  assert.deepEqual(providerBoxes([ocRow([dsSa(), goSa({ status: "capped", statusDetail: "x", limits: [goLim("5h", 100, "2026-12-12T15:00:00Z")] })]), other], NOW).map((b) => b.id), ["claude", "opencode"]);
  // a capped DeepSeek API account is not a plan account: no suffix (it caps the parent itself)
  assert.equal(providerBoxes([ocRow([dsSa({ status: "capped", statusDetail: "credit −$0.06" }), goSa()], { status: "capped" })], NOW)[0].subNote, undefined);
  // a row with no plan sub-account gets no API spend label
  assert.equal(providerBoxes([other], NOW)[0].apiSpendOnly, undefined);
});

test("r1 code m2: the Go throttle survives a restart (lastAt seeded from opencode-go-usage.json checkedAt)", async () => {
  const home = makeHome();
  try {
    const file = join(home, "runner", GO_USAGE_STATE_FILE);
    const stateStore = new GoUsageStateStore(file);
    stateStore.record({ status: "ok", httpStatus: 200, checkedAt: new Date(NOW - 10 * 60_000).toISOString() }, NOW);
    let t = NOW, calls = 0;
    const mk = () => createOpencodeGoUsagePoller({ stateStore, now: () => t, resolveKey: async () => FAKE_TOKEN, fetchImpl: async () => { calls += 1; return jsonRes(200, GO_BODY); }, warn: () => {} });
    await mk()({ force: true }); // boot 10 min after the last poll
    assert.equal(calls, 0, "a reboot inside the 30 min spacing does not poll");
    await mk()(); // run-end trigger on another boot
    assert.equal(calls, 0);
    t = NOW + 20 * 60_000; // 30 min after the last recorded poll
    await mk()({ force: true });
    assert.equal(calls, 1);
    // the watcher's boot tick obeys the same seed
    const w = startOpencodeGoUsageWatcher({ home, env: {}, now: () => t + 60_000, resolveKey: async () => FAKE_TOKEN, fetchImpl: async () => { calls += 1; return jsonRes(200, GO_BODY); }, warn: () => {}, setIntervalFn: () => ({}), clearIntervalFn: () => {} });
    await w.tick();
    w.stop();
    assert.equal(calls, 1, "watcher boot 1 min after a poll: no call");
    // a checkedAt in the future holds at most one interval; a missing / corrupt file never blocks
    writeFileSync(file, JSON.stringify({ status: "ok", checkedAt: "2099-01-01T00:00:00Z" }));
    t = NOW + 2 * 3600_000;
    const skew = mk();
    await skew({ force: true });
    assert.equal(calls, 1);
    t += GO_USAGE_POLL_INTERVAL_MS;
    await skew({ force: true });
    assert.equal(calls, 2, "future checkedAt counts as now");
    writeFileSync(file, "{ not json");
    await mk()({ force: true });
    assert.equal(calls, 3);
    rmSync(file);
    await mk()({ force: true });
    assert.equal(calls, 4);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Mod4: a high opencode-go limits row trips opencode-go only (opencode = DeepSeek API key, opencode-qwen / -llama stay clear)", () => {
  const home = makeHome();
  try {
    const now = Date.now();
    const lim = new LimitStore(join(home, "runner", "limits.jsonl"));
    lim.record({ provider: "opencode-go", window: "5h", usedPct: 95, resetsAt: new Date(now + 3600_000).toISOString(), source: "provider" }, now);
    const up = usageFromLimits(readLimits(home, { includeExpired: true }), { now });
    assert.deepEqual(up.map((e) => e.id), ["opencode-go"]);
    const over = (id) => isProviderOverQuota(id, up, undefined, { ignoreDiskCaps: true }).overQuota;
    assert.equal(over("opencode-go"), true);
    for (const id of ["opencode", "deepseek", "opencode-qwen", "opencode-llama"]) assert.equal(over(id), false, `${id} must stay clear`);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("getUsage rolls up tokens from unpriced Codex turns", () => {
  const home = makeHome();
  try {
    writeLog(home, "codex-unpriced", [
      { type: "created", ts: "2026-12-12T10:00:00Z", provider: "codex", model: "gpt-6.2-terra[medium]", meta: { role: "worker", lane: "usage", team: "alpha" } },
      { type: "usage", ts: "2026-12-12T10:04:00Z", inputTokens: 22_000_000, outputTokens: 460_000 },
      { type: "turn_done", ts: "2026-12-12T10:05:00Z" },
    ]);
    const codex = usage(home).providers.find((p) => p.id === "codex");
    assert.deepEqual([codex.tokensToday, codex.tokens7d, codex.tokens], [22_460_000, 22_460_000, 22_460_000]);
    assert.equal(codex.spendTodayUsd, 0);
    assert.equal(providerBoxes([codex], NOW)[0].spendTodayText, "$0 · 22.5M tok");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
