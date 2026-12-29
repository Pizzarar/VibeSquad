import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

// Model the Hub's capability before the frozen registry is built, in this process only.
const fixture = registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/server/provider-registry.mjs")) return result;
    return { ...result, source: String(result.source).replace("export const PROVIDERS = deepFreeze(",
      "providerEntries.codex.compact = { focus: false, runtime: true };\n$&") };
  },
});
const { startTokenWatcher } = await import("../server/token-watch.mjs");
const { SOFT_FLAG_REASON } = await import("../server/token-flag.mjs");
const { compactNotAttempted, createCrossingTracker } = await import("../server/compact-crossing.mjs");
fixture.deregister();

const newer = {
  "vs.compact-count": "8", "vs.compacted-at": "2026-12-28T00:00:00.000Z",
  "vs.compact-stage": "250000", "vs.compact-attempt-at": "newer",
};
const legacyRollback = { "vs.compact-count": "0", "vs.compacted-at": "" };
let seq = 0;
async function run(t, role, { ownership = "owned", outcome = "failed", reason, change = {}, cas, pin, tokenFlag, concurrent, tokens = 200_000, provider = "codex" } = {}) {
  const id = "rn-pin-" + ++seq;
  const original = { role, team: "t", lane: "l", "vs.needs-you": "owner question", custom: "keep", "handoff-nudged": "1" };
  if (tokenFlag) Object.assign(original, { "needs-you": SOFT_FLAG_REASON, "needs-you-at": "stamp" });
  const agent = { id, provider, status: "idle", labels: original, lastUsage: { contextWindowUsedTokens: tokens } };
  const live = structuredClone(agent);
  const calls = [], writes = [], plain = [], crossings = [], seen = [];
  let emit, expected, before, result;
  const matches = ({ ifArchived, ifLabels }) =>
    (ifArchived === undefined || ifArchived === Boolean(live.archivedAt)) &&
    Object.entries(ifLabels).every(([k, allowed]) => allowed.includes(String(live.labels[k] ?? "").trim()));
  const runner = {
    async sendAgentPrompt() {}, // Classic 250k requests a packet after the explicit retry fails.
    subscribeEvents(fn) { emit = fn; return () => {}; },
    async fetchAgent() { return { agent: structuredClone(live) }; },
    async updateAgent(_, { labels }) { plain.push(labels); Object.assign(live.labels, labels); },
    async updateLabelsIf(_, op) {
      calls.push(op);
      if (cas === "throw") throw Object.assign(new Error("unsupported"), { status: 404 });
      if (cas === "false" || !matches(op)) return { applied: false };
      writes.push(op.labels);
      Object.assign(live.labels, op.labels);
      return { applied: true };
    },
  };
  if (cas === "missing") delete runner.updateLabelsIf;
  const tracker = createCrossingTracker({ lifeCap: Infinity });
  for (const key of ["record", "rearm"]) {
    const apply = tracker[key];
    tracker[key] = (...args) => { crossings.push(key); return apply(...args); };
  }
  const compactor = { async run(snapshot, opts) {
    seen.push(snapshot.labels.custom);
    if (seen.length > 2) throw new Error("unbounded retry");
    const prior = { ...live.labels };
    const stamps = { ...opts.labels, "vs.compacted-at": new Date(Date.now()).toISOString() };
    if (outcome === "skipped") {
      if (concurrent && seen.length === 1) emit({ kind: "agent", agent: {
        ...agent, lastUsage: { contextWindowUsedTokens: 201_000 },
      } });
      live.labels.custom = "fresh";
    } else Object.assign(live.labels, stamps);
    expected = { ifArchived: false, ifLabels: Object.fromEntries(
      ["role", "team", "lane", ...Object.keys(opts.labels), "vs.compacted-at"].map(k => [k, [live.labels[k]]])) };
    // The compactor restores the entire pre-stamp state under its original pin.
    // A subsequent writer may advance it before the coordinator sees the result.
    if (ownership === "lost") Object.assign(live.labels, change);
    let terminal = ownership;
    if (ownership === "rolled-back" || ownership === "lost") {
      terminal = matches(expected) ? "rolled-back" : "lost";
      if (terminal === "rolled-back") live.labels = prior;
    }
    if (ownership !== "lost") Object.assign(live.labels, change);
    before = { ...live.labels };
    return { outcome, reason, after: 40_000,
      ...(ownership === "missing" && provider !== "codex" ? { uncounted: true, rollback: legacyRollback }
        : { uncounted: ownership !== "owned" }),
      ...(ownership === "missing" ? {} : { labelOwnership: terminal }),
      ...(ownership === "owned" ? { attemptPin: pin === undefined ? expected : pin } : {}) };
  } };
  const watcher = startTokenWatcher({ runner, rootDir: process.env.VIBESQUAD_HOME, baseHome: process.env.VIBESQUAD_HOME,
    compactor, compactCrossing: tracker });
  t.after(() => watcher.stop());
  if (outcome === "skipped") {
    emit({ kind: "agent", agent });
    await setImmediate();
    await setImmediate();
  } else if (role === "lead") result = await watcher.coordinator.evaluateLead(agent);
  else await watcher.evaluate(agent);
  assert.ok(seen.length, "must reach compact step");
  const idle = () => role === "lead" ? watcher.coordinator.evaluateLead(structuredClone(live)) : watcher.evaluate(structuredClone(live));
  return { calls, writes, plain, crossings, seen, expected, before, labels: live.labels, result, idle };
}

function unchanged(r, attempts = 0) {
  assert.deepEqual(r.plain, []);
  assert.deepEqual(r.writes, []);
  assert.deepEqual(r.crossings, []);
  assert.deepEqual(r.labels, r.before);
  assert.equal(r.calls.length, attempts);
  if (attempts) assertPin(r);
}
function assertPin(r) {
  const { labels, ...pin } = r.calls[0];
  assert.deepEqual(pin, r.expected);
}

for (const role of ["brainstorm", "lead"]) {
  for (const ownership of ["lost", "rolled-back"]) {
    test(role + " preserves newer state on " + ownership, async t => {
      unchanged(await run(t, role, { ownership, change: newer }));
    });
  }
  for (const key of ["role", "lane"]) {
    test(role + " rejects changed " + key, async t => {
      unchanged(await run(t, role, { change: { [key]: "other" } }), 1);
    });
  }
  for (const outcome of ["failed", "timeout", ...(role === "lead" ? ["ok", "still-over"] : [])]) {
    test(role + " exact pin and minimal patch " + outcome, async t => {
      const r = await run(t, role, { outcome });
      assert.deepEqual(r.plain, []);
      assert.equal(r.writes.length, 1);
      assertPin(r);
      const patch = {};
      if (["failed", "timeout"].includes(outcome)) {
        patch["vs.compact-stage"] = "";
        patch["vs.compact-attempt-at"] = r.before["vs.compact-attempt-at"];
      }
      if (role === "lead") {
        patch["vs.compact-outcome"] = outcome;
        if (outcome === "ok") patch["handoff-nudged"] = "";
        else patch["vs.compact-failures"] = "1";
        assert.deepEqual(r.crossings, [outcome === "ok" || outcome === "still-over" ? "record" : "rearm"]);
      }
      assert.deepEqual(r.writes, [patch]);
      assert.deepEqual(r.labels, { ...r.before, ...patch });
    });
  }
  for (const reason of ["stale-plan", "already-compacted"]) {
    test(role + " bounded fresh retry " + reason, async t => {
      const r = await run(t, role, { outcome: "skipped", ownership: "none", reason });
      unchanged(r);
      assert.deepEqual(r.seen, ["keep", "fresh"]);
      assert.equal(compactNotAttempted({ outcome: "skipped", reason }), true);
    });
  }
  for (const cas of ["false", "throw", "missing"]) {
    test(role + " CAS " + cas, async t => {
      for (const outcome of role === "lead" ? ["ok", "still-over", "failed"] : ["failed"]) {
        unchanged(await run(t, role, { cas, outcome }), cas === "missing" ? 0 : 1);
      }
    });
  }
  test(role + " missing or malformed pin", async t => {
    for (const pin of [null, {}, { ifLabels: { role: [role] } }, ...[{}, [], { role: [] }, { role: [1] }, { role }].map(ifLabels => ({ ifLabels, ifArchived: false }))]) {
      unchanged(await run(t, role, { pin }));
    }
  });
  for (const provider of ["claude", "antigravity-cli"]) {
    test(role + " legacy " + provider, async t => {
      const r = await run(t, role, { provider, ownership: "missing", cas: "missing" });
      assert.equal(r.plain.length, 1);
      assert.equal(r.labels["vs.compact-count"], "0");
      assert.equal(r.labels["vs.compact-stage"], "");
    });
  }
  for (const ownership of ["missing", "none"]) {
    test(role + " managed " + ownership, async t => unchanged(await run(t, role, { ownership })));
  }
}

test("lead clears a token flag only after successful outcome CAS", async t => {
  const refused = await run(t, "lead", { outcome: "ok", tokenFlag: true, change: { lane: "other" } });
  unchanged(refused, 1);
  const accepted = await run(t, "lead", { outcome: "ok", tokenFlag: true });
  assertPin(accepted);
  assert.equal(accepted.writes[0]["vs.compact-outcome"], "ok");
  assert.equal(accepted.writes[1]["needs-you"], "");
});

test("lead coalesces a token jump with a stale plan into one fresh retry", async t => {
  const r = await run(t, "lead", { outcome: "skipped", reason: "stale-plan", ownership: "none", concurrent: true });
  unchanged(r);
  assert.deepEqual(r.seen, ["keep", "fresh"]);
});

for (const role of ["brainstorm", "lead"]) {
  test(role + " full rollback leaves no attempt or failure telemetry", async t => {
    const r = await run(t, role, { ownership: "rolled-back" });
    unchanged(r);
    for (const key of ["vs.compact-stage", "vs.compact-attempt-at", "vs.compacted-at", "vs.compact-count",
      "vs.compact-failures", "vs.compact-outcome"]) {
      assert.equal(r.labels[key], undefined, key);
    }
  });

  test(role + " counted failure with superseded attempt pin advances nothing", async t => {
    const r = await run(t, role, { change: newer });
    unchanged(r, 1);
    assert.equal(r.labels["vs.compact-attempt-at"], newer["vs.compact-attempt-at"]);
    assert.equal(r.labels["vs.compact-failures"], undefined);
    assert.equal(r.labels["vs.compact-outcome"], undefined);
  });

  test(role + " counted owned failure anchors cooldown and permits one explicit retry", async t => {
    const start = Date.now();
    let now = start;
    t.mock.method(Date, "now", () => now);
    const lead = role === "lead";
    const cap = lead ? 250_000 : 150_000;
    const r = await run(t, role, { tokens: cap + 10_000 });
    assertPin(r);
    assert.equal(r.writes.length, 1);
    assert.deepEqual(r.plain, []);
    assert.equal(r.labels["vs.compact-count"], "1");
    assert.equal(r.labels["vs.compact-stage"], "");
    const anchor = new Date(start).toISOString() + "|" + cap;
    assert.equal(r.writes[0]["vs.compact-attempt-at"], anchor);
    assert.equal(r.labels["vs.compact-attempt-at"], anchor);
    if (lead) {
      assert.equal(r.result.stage, "compact-cooling");
      assert.equal(r.labels["vs.compact-outcome"], "failed");
      assert.equal(r.labels["vs.compact-failures"], "1");
    }
    await r.idle();
    now = start + 600_000 - 1;
    await r.idle();
    assert.equal(r.seen.length, 1);
    assert.equal(r.calls.length, 1);
    assert.equal(r.labels["vs.compact-attempt-at"], anchor);
    // Lead retries at equality. Buddy's existing cooldown includes the last millisecond.
    now = start + 600_000;
    if (!lead) {
      await r.idle();
      assert.equal(r.seen.length, 1);
      now++;
    }
    await r.idle();
    assert.equal(r.seen.length, 2);
    assert.equal(r.labels["vs.compact-count"], "2");
    assert.equal(r.writes[1]["vs.compact-attempt-at"], new Date(now).toISOString() + "|" + cap);
    if (lead) {
      assert.equal(r.labels["vs.compact-failures"], "2");
      assert.equal(r.labels["vs.compact-outcome"], "failed");
      now += 600_001;
    }
    await r.idle();
    assert.equal(r.seen.length, 2);
  });
}
