import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { SOFT_FLAG_REASON } from "../server/token-flag.mjs";
import { PROVIDERS } from "../server/provider-registry.mjs";
import { compactNotAttempted, createCrossingTracker, parseCompactAttempt } from "../server/compact-crossing.mjs";

const newer = {
  "vs.compact-count": "8", "vs.compacted-at": "2026-12-28T00:00:00.000Z",
  "vs.compact-stage": "250000", "vs.compact-attempt-at": "newer",
};
const COMPACT_ATTEMPT_ID_LABEL = "vs.compact-attempt-id";
let seq = 0;
async function run(t, role, opts = {}) {
  const {
    ownership = "owned", outcome = "failed", reason, change = {}, cas, pin, extraPin,
    tokenFlag, concurrent, tokens = 200_000, provider = "codex", expectCompact = true,
  } = opts;
  const runtimeCap = PROVIDERS[provider]?.compact?.runtime === true;
  const compactSupported = "compactSupported" in opts ? opts.compactSupported : (runtimeCap ? true : undefined);
  const id = "rn-pin-" + ++seq;
  const original = { role, team: "t", squad: "t", lane: "l", "vs.needs-you": "owner question", custom: "keep", "handoff-nudged": "1" };
  if (tokenFlag) Object.assign(original, { "needs-you": SOFT_FLAG_REASON, "needs-you-at": "stamp" });
  const agent = {
    id, provider, status: "idle", wakeVersion: 1, wakeOrigins: [], labels: original, lastUsage: { contextWindowUsedTokens: tokens },
    ...(compactSupported !== undefined ? { compactSupported } : {}),
  };
  const live = structuredClone(agent);
  const reads = [], calls = [], writes = [], plain = [], crossings = [], seen = [];
  let emit, expected, before = { ...live.labels }, result;
  const matches = ({ ifArchived, ifLabels }) =>
    (ifArchived === undefined || ifArchived === Boolean(live.archivedAt)) &&
    Object.entries(ifLabels).every(([k, allowed]) => allowed.includes(String(live.labels[k] ?? "").trim()));
  const runner = {
    async sendAgentPrompt() {}, // Classic 250k requests a packet after the explicit retry fails.
    subscribeEvents(fn) { emit = fn; return () => {}; },
    async fetchAgent() { reads.push(live.labels[COMPACT_ATTEMPT_ID_LABEL]); return { agent: structuredClone(live) }; },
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
  const results = [];
  function compactResult(snapshot, opts) {
    seen.push(snapshot.labels.custom);
    if (seen.length > 2) throw new Error("unbounded retry");
    // Hub f45f5e588 compact-step.runOnce: only runtime providers declare ownership.
    const runtimeCap = PROVIDERS[snapshot.provider]?.compact?.runtime === true;
    const none = runtimeCap ? { labelOwnership: "none" } : {};
    if (outcome === "skipped" && ownership === "none") {
      if (concurrent && seen.length === 1) emit({ kind: "agent", agent: {
        ...agent, lastUsage: { contextWindowUsedTokens: 201_000 },
      } });
      live.labels.custom = "fresh";
      before = { ...live.labels };
      return { outcome, reason, ...none };
    }
    const finish = { outcome, before: snapshot.lastUsage.contextWindowUsedTokens, attempts: 1 };
    if (ownership === "none") {
      before = { ...live.labels };
      return { ...finish, attempts: 0, reason: "label-write", ...none };
    }
    const attemptMs = parseCompactAttempt(opts.labels["vs.compact-attempt-at"]).ms;
    const writtenLabels = {
      ...opts.labels,
      "vs.compacted-at": new Date(attemptMs || Date.now()).toISOString(),
      ...(runtimeCap ? { [COMPACT_ATTEMPT_ID_LABEL]: randomUUID() } : {}),
    };
    const previous = key => String(snapshot.labels[key] ?? "").trim();
    const replacedValues = Object.fromEntries(Object.keys(writtenLabels).map(k => [k, previous(k)]));
    Object.assign(live.labels, writtenLabels);
    expected = runtimeCap ? {
      ifLabels: {
        role: [previous("role")], team: [previous("team")], squad: [previous("squad")], lane: [previous("lane")],
        ...extraPin,
        ...Object.fromEntries(Object.entries(writtenLabels).map(([k, v]) => [k, [String(v)]])),
      },
      ifArchived: Boolean(snapshot.archivedAt),
    } : null;

    // Pre-delivery failures restore every stamped key under the original attempt pin.
    // Legacy agents restore only the timestamp and count, without ownership.
    if (!runtimeCap || ownership === "rolled-back" || ownership === "lost") {
      if (ownership === "lost") Object.assign(live.labels, change);
      const rollback = runtimeCap ? replacedValues : {
        "vs.compacted-at": replacedValues["vs.compacted-at"],
        "vs.compact-count": replacedValues["vs.compact-count"],
      };
      const rolledBack = !runtimeCap || matches(expected);
      if (rolledBack) Object.assign(live.labels, rollback, change);
      before = { ...live.labels };
      if (outcome === "skipped") return { outcome, reason, labelOwnership: rolledBack ? "rolled-back" : "lost" };
      return { ...finish, reason: "send",
        ...(rolledBack ? { uncounted: true, rollback } : {}),
        ...(runtimeCap ? { labelOwnership: rolledBack ? "rolled-back" : "lost" } : {}) };
    }

    Object.assign(live.labels, change);
    before = { ...live.labels };
    const extra = outcome === "ok" ? { after: 40_000 }
      : outcome === "still-over" ? { after: opts.cap }
      : { reason: reason ?? (outcome === "timeout" ? "turn" : "compact-failed") };
    return { ...finish, ...extra,
      ...(ownership === "missing" ? {} : { labelOwnership: "owned", attemptPin: pin === undefined ? expected : pin }) };
  }
  const compactor = { async run(snapshot, opts) {
    const res = compactResult(snapshot, opts);
    results.push(res);
    return res;
  } };
  const watcher = startTokenWatcher({ runner, rootDir: process.env.VIBESQUAD_HOME, baseHome: process.env.VIBESQUAD_HOME,
    compactor, compactCrossing: tracker });
  t.after(() => watcher.stop());
  if (outcome === "skipped") {
    emit({ kind: "agent", agent });
    await setImmediate();
    await setImmediate();
  } else if (role === "lead") result = (await watcher.evaluate(agent)).result;
  else await watcher.evaluate(agent);
  if (expectCompact) assert.ok(seen.length, "must reach compact step");
  else assert.equal(seen.length, 0, "must not reach compact step");
  const idle = () => role === "lead" ? watcher.evaluate(structuredClone(live)).then((r) => r.result) : watcher.evaluate(structuredClone(live));
  return { reads, calls, writes, plain, crossings, seen, results, expected, before, labels: live.labels, result, idle };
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
  for (const reason of ["no-compact", "stale-plan", "already-compacted"]) {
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
      assert.equal(r.labels["vs.compact-count"], "");
      assert.equal(r.labels[COMPACT_ATTEMPT_ID_LABEL], undefined);
      assert.equal(r.labels["vs.compact-stage"], "");
    });
  }
  for (const ownership of ["missing", "none"]) {
    test(role + " managed " + ownership, async t => unchanged(await run(t, role, { ownership })));
  }
  test(role + " skips compact when runtime or explicit capability is unsupported", async t => {
    for (const opts of [
      { provider: "codex", compactSupported: undefined },
      { provider: "codex", compactSupported: false },
      { provider: "claude", compactSupported: false },
      { provider: "antigravity-cli", compactSupported: false },
    ]) {
      unchanged(await run(t, role, { ...opts, expectCompact: false }));
    }
  });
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
    for (const key of ["vs.compact-stage", "vs.compact-attempt-at", "vs.compacted-at", "vs.compact-count", COMPACT_ATTEMPT_ID_LABEL]) {
      assert.equal(r.labels[key], "", key);
    }
    assert.equal(r.labels["vs.compact-failures"], undefined);
    assert.equal(r.labels["vs.compact-outcome"], undefined);
  });

  test(role + " rejects an otherwise identical replacement attempt by ID alone", async t => {
    const replacement = randomUUID();
    const r = await run(t, role, { change: { "vs.compact-attempt-id": replacement } });
    unchanged(r, 1);
    const { ifLabels } = r.calls[0];
    assert.deepEqual(Object.keys(ifLabels).sort(), [
      "lane", "role", "squad", "team", "vs.compact-attempt-at", "vs.compact-attempt-id",
      "vs.compact-count", "vs.compact-stage", "vs.compacted-at",
    ]);
    assert.equal(r.labels["vs.compact-attempt-id"], replacement);
    assert.deepEqual(Object.keys(ifLabels).filter(k => !ifLabels[k].includes(r.labels[k])), ["vs.compact-attempt-id"]);
  });

  test(role + " counted failure with superseded attempt pin advances nothing", async t => {
    const r = await run(t, role, { change: newer });
    unchanged(r, 1);
    assert.equal(r.labels["vs.compact-attempt-at"], newer["vs.compact-attempt-at"]);
    assert.equal(r.labels["vs.compact-failures"], undefined);
    assert.equal(r.labels["vs.compact-outcome"], undefined);
  });

  test(role + " forwards squad and unknown pin keys verbatim", async t => {
    const extraPin = { "future.guard": ["v2", "", "v1"] };
    const r = await run(t, role, { extraPin });
    assertPin(r);
    assert.equal(r.writes.length, 1);
    assert.strictEqual(r.calls[0].ifLabels, r.results[0].attemptPin.ifLabels);
    assert.deepEqual(r.calls[0].ifLabels.squad, ["t"]);
    assert.deepEqual(r.calls[0].ifLabels["future.guard"], ["v2", "", "v1"]);
  });

  for (const ownership of ["rolled-back", "lost"]) {
    test(role + " dropped-pre-delivery skip " + ownership + " never writes", async t => {
      const change = ownership === "lost" ? { [COMPACT_ATTEMPT_ID_LABEL]: randomUUID() } : {};
      const r = await run(t, role, { outcome: "skipped", reason: "dropped-pre-delivery", ownership, change });
      unchanged(r);
      // A lost attempt leaves the newer stage armed, so the fresh read suppresses dispatch.
      const idAfter = change[COMPACT_ATTEMPT_ID_LABEL] ?? "";
      const expectedReads = role === "lead"
        ? (ownership === "lost" ? [undefined, undefined, idAfter, idAfter] : [undefined, undefined, "", "", ""])
        : (ownership === "lost" ? [undefined, idAfter] : [undefined, "", ""]);
      assert.deepEqual(r.reads, expectedReads);
      assert.equal(r.results.length, ownership === "lost" ? 1 : 2);
      for (const res of r.results) {
        assert.deepEqual(res, { outcome: "skipped", reason: "dropped-pre-delivery", labelOwnership: ownership });
      }
      assert.equal(r.labels[COMPACT_ATTEMPT_ID_LABEL], change[COMPACT_ATTEMPT_ID_LABEL] ?? "");
    });
  }

  for (const reason of ["compact-failed", "missing-identity"]) {
    test(role + " counted " + reason + " anchors cooldown and permits one explicit retry", async t => {
      const start = Date.now();
      let now = start;
      t.mock.method(Date, "now", () => now);
      const lead = role === "lead";
      const cap = lead ? 250_000 : 150_000;
      const r = await run(t, role, { tokens: cap + 10_000, reason });
      assert.equal(r.results[0].reason, reason);
      assert.equal(r.results[0].labelOwnership, "owned");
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
      assert.notEqual(r.calls[0].ifLabels[COMPACT_ATTEMPT_ID_LABEL][0], r.calls[1].ifLabels[COMPACT_ATTEMPT_ID_LABEL][0]);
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
}
