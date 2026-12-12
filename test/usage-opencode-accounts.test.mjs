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
import { readGoUsageState, readLimits } from "../server/limits-read.mjs";
import { startOpencodeGoUsageWatcher } from "../server/go-usage-guard.mjs";
import { clearUsageCache, getUsage, subAccountOfRun } from "../server/providers-catalog.mjs";
import { accountSub, overviewMeter, providerBoxes } from "../src/usageHelpers.ts";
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
  assert.equal(subAccountOfRun("opencode", "opencode", "qwen/qwen3-coder"), null);
  assert.equal(subAccountOfRun("claude", "claude", "opencode-go/claude-sonnet-5-5"), null, "only rows with sub-accounts split");
});

test("getUsage: deepseek/… lands under DeepSeek API, opencode-go/… under OpenCode Go; parent $ excludes the Go API-equivalent", () => {
  const home = makeHome();
  try {
    seedRuns(home);
    const row = oc(usage(home));
    assert.ok(Array.isArray(row.subAccounts));
    assert.deepEqual(row.subAccounts.map((s) => s.id), ["deepseek", "opencode-go"]);
    const ds = subOf(row, "deepseek"), go = subOf(row, "opencode-go");
    assert.equal(ds.label, "DeepSeek API");
    assert.equal(ds.billing, "api");
    assert.equal(ds.spendTodayUsd, 1.5);
    assert.equal(go.label, "OpenCode Go");
    assert.equal(go.billing, "plan");
    assert.equal(go.spendTodayUsd, 6, "opencode-go/claude-… is billed under Go (prefix, not model name)");
    assert.equal(go.spend7dUsd, 6);
    // lead 12-12: Go is a flat plan, so its API-equivalent $ stays off the parent row
    assert.equal(row.spendTodayUsd, 1.5);
    assert.equal(row.spend7dUsd, 1.5);
    assert.equal(row.spendByDay.at(-1).costUsd, 1.5);
    assert.equal(go.spendByDay.at(-1).costUsd, 6);
    // the UI row: the Go sub-row says API-equivalent · plan, the parent spend text has no Go $
    const box = providerBoxes([row], NOW).find((b) => b.id === "opencode");
    assert.equal(box.spendTodayText, "$1.50");
    const goSub = box.subs.find((s) => s.key === "account|opencode-go");
    assert.equal(goSub.account.planNote, "~$6.00 API-equivalent · plan");
    assert.equal(goSub.account.noLimitText, "no limit data yet");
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
  assert.equal(none.account.noLimitText, "no limit data yet");
  assert.match(none.account.noLimitTitle, /404/);
  assert.equal(none.account.planNote, "$0 API-equivalent · plan");
});
