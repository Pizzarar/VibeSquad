import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerHttpError } from "../server/backend/runner-client.mjs";
import { createPlugin, classifyWakeSendError } from "../server/hooks/agent-duties.ts";
import { addWatch, listWatches } from "../server/watch-sets.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const TEST_TMP_ROOT = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || tmpdir();

function withSandbox(fn) {
  return async () => {
    mkdirSync(TEST_TMP_ROOT, { recursive: true });
    const dir = mkdtempSync(join(TEST_TMP_ROOT, "vs-flush-wake-"));
    const home = join(dir, "home");
    const tmp = join(dir, "tmp");
    const repo = join(dir, "VibeSquad");
    mkdirSync(home, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const teamsFile = join(home, "teams.json");
    writeFileSync(
      teamsFile,
      JSON.stringify({
        teams: [
          {
            id: "vibesquad",
            name: "VibeSquad",
            paths: [repo],
            lanes: [{ id: "feat-alpha", name: "Alpha", paths: [repo] }],
          },
        ],
      }),
      "utf8",
    );
    const prev = {
      VIBESQUAD_HOME: process.env.VIBESQUAD_HOME,
      VIBESQUAD_TEAMS_FILE: process.env.VIBESQUAD_TEAMS_FILE,
    };
    process.env.VIBESQUAD_HOME = home;
    process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
    try {
      await fn({ dir, home, tmp, repo, teamsFile });
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function appendTeamLog(home, entries) {
  const logDir = join(home, "teams", "vibesquad");
  mkdirSync(logDir, { recursive: true });
  const file = join(logDir, "log.jsonl");
  const lines = entries.map((e) => JSON.stringify({ ts: new Date().toISOString(), lane: "feat-alpha", ...e })).join("\n") + "\n";
  writeFileSync(file, lines, { flag: "a" });
}

function makeHarness(sb, agents, opts = {}) {
  const sent = [];
  const attempts = [];
  const archivedIds = [];
  const listeners = new Map();
  const timelineByAgent = opts.timelineByAgent ?? new Map();
  const server = {
    before: () => () => {},
    on: (ev, fn) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
      return () => {};
    },
  };
  const stop = createPlugin({
    startWatcher: false,
    briefRoot: sb.repo,
    debounceMs: opts.debounceMs ?? 15,
    retryBaseMs: 10,
    leadWakeCooldownMs: opts.leadWakeCooldownMs ?? 15,
    leadWakeRetryBaseMs: opts.leadWakeRetryBaseMs ?? 30,
    leadWakeMaxRetries: opts.leadWakeMaxRetries ?? 3,
    firstPromptRedeliverMs: 60_000,
    setLabels: async () => {},
    archiveAgent: async (id) => {
      archivedIds.push(id);
      const a = agents.get(id);
      if (a) a.archivedAt = new Date().toISOString();
    },
    isWorktreeDirty: async () => false,
    watchSets: opts.watchSets ? { home: sb.home, tmpdir: sb.tmp, retryMs: 0, ...opts.watchSets } : false,
  })(server);

  const paseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => (agents.has(id) ? { agent: agents.get(id) } : null),
        send: async (text, sendOpts) => {
          const rec = { to: id, text, at: Date.now(), opts: sendOpts };
          attempts.push(rec);
          const res = opts.onSend ? await opts.onSend(id, text, sendOpts, attempts.length) : undefined;
          sent.push(rec);
          return res;
        },
        archive: async () => {
          archivedIds.push(id);
          const a = agents.get(id);
          if (a) a.archivedAt = new Date().toISOString();
        },
        detach: async () => {},
        timeline: {
          refetch: async () => {
            if (opts.onTimelineRefetch) return await opts.onTimelineRefetch(id);
            return { entries: timelineByAgent.get(id) ?? [] };
          },
        },
      }),
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })) }),
    },
  };
  stop.setPaseo(paseo);
  const emit = async (ev, payload) => {
    for (const fn of listeners.get(ev) ?? []) await fn(payload, { paseo });
  };
  return { stop, sent, attempts, archivedIds, timelineByAgent, watch: stop.watchSets, scanLogs: stop.scanLogs, emit };
}

function mkLead(id, repo, extra = {}) {
  const { labels, ...rest } = extra;
  return {
    id,
    title: `★ Alpha · ${id}`,
    cwd: repo,
    status: "idle",
    ...rest,
    labels: { team: "vibesquad", lane: "feat-alpha", role: "lead", ord: "1", ...(labels ?? {}) },
  };
}

function mkWorker(id, repo, extra = {}) {
  const { labels, ...rest } = extra;
  return {
    id,
    title: `Worker ${id}`,
    cwd: repo,
    status: "idle",
    ...rest,
    labels: { team: "vibesquad", lane: "feat-alpha", role: "worker", ...(labels ?? {}) },
  };
}

function runnerTransportError(code, timedOut = false) {
  const reason = timedOut ? "no answer in 15s" : code;
  return Object.assign(new RunnerHttpError(504, `runner not responding (${reason})`), {
    transport: true,
    port: 32123,
    timedOut,
    code,
  });
}

test("classifyWakeSendError separates refused-before-acceptance from timed-out/unknown", () => {
  assert.equal(classifyWakeSendError(Object.assign(new Error("runner is not running"), { status: 0 })), "refused");
  assert.equal(classifyWakeSendError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), "refused");
  assert.equal(classifyWakeSendError(Object.assign(new Error("busy"), { status: 503, code: "WORKTREE_CLEANUP_BUSY" })), "refused");
  assert.equal(classifyWakeSendError(Object.assign(new Error("not found"), { status: 404 })), "refused");
  assert.equal(classifyWakeSendError(Object.assign(new Error("no answer in 15s"), { status: 504, timedOut: true })), "ambiguous");
  assert.equal(classifyWakeSendError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), "ambiguous");
  assert.equal(classifyWakeSendError(Object.assign(new Error("internal error"), { status: 500 })), "ambiguous");
  assert.equal(classifyWakeSendError(new Error("post-accept crash")), "ambiguous");
});

test("classifyWakeSendError distinguishes runner transport failures from HTTP 504 responses", () => {
  assert.equal(classifyWakeSendError(runnerTransportError("ECONNREFUSED")), "refused");
  assert.equal(classifyWakeSendError(runnerTransportError("EHOSTUNREACH")), "refused");
  assert.equal(classifyWakeSendError(runnerTransportError("ECONNREFUSED", true)), "ambiguous");
  assert.equal(classifyWakeSendError(runnerTransportError("ECONNRESET")), "ambiguous");
  assert.equal(classifyWakeSendError(runnerTransportError("UND_ERR_SOCKET")), "ambiguous");
  assert.equal(classifyWakeSendError(new RunnerHttpError(504, "connect ECONNREFUSED")), "ambiguous");
});

test(
  "refused plain worker report retries with growing delay and succeeds on try 2 (and structured ok:false refusal)",
  withSandbox(async (sb) => {
    const lead = mkLead("lead-1", sb.repo);
    const worker = mkWorker("w-1", sb.repo);
    const agents = new Map([["lead-1", lead], ["w-1", worker]]);
    let calls = 0;
    const h = makeHarness(sb, agents, {
      leadWakeRetryBaseMs: 40,
      leadWakeMaxRetries: 3,
      onSend: async (_id, _text, _opts, n) => {
        calls = n;
        if (n === 1) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        if (n === 2) return { ok: false, error: "queue refused" };
        return { ok: true, queued: false };
      },
    });
    try {
      appendTeamLog(sb.home, [{ agent: "w-1", type: "done", text: "PASS 0/0/0 abc1234", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(280);

      assert.equal(calls, 3, "retried after ECONNREFUSED and ok:false refusal, succeeded on try 3");
      assert.equal(h.attempts.length, 3);
      assert.match(h.attempts[2].text, /PASS 0\/0\/0 abc1234/);
      assert.ok(h.attempts[0].opts?.clientMsgId, "passes clientMsgId on wake send");
      assert.equal(h.attempts[0].opts.clientMsgId, h.attempts[2].opts.clientMsgId, "same batch keeps stable clientMsgId");

      const gap1 = h.attempts[1].at - h.attempts[0].at;
      const gap2 = h.attempts[2].at - h.attempts[1].at;
      assert.ok(gap1 >= 25, `first retry waited backoff (got ${gap1}ms)`);
      assert.ok(gap2 > gap1, `second retry delay grew over first (${gap2}ms > ${gap1}ms)`);
      assert.deepEqual(h.archivedIds, ["w-1"], "worker archived once delivery succeeded");
    } finally {
      h.stop();
    }
  }),
);

test(
  "all tries fail: bounded retries stop and emit one plain log entry naming the undelivered reports",
  withSandbox(async (sb) => {
    const lead = mkLead("lead-1", sb.repo);
    const agents = new Map([["lead-1", lead]]);
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(" "));
    const h = makeHarness(sb, agents, {
      leadWakeRetryBaseMs: 25,
      leadWakeMaxRetries: 2,
      onSend: async () => {
        throw Object.assign(new Error("runner unavailable"), { status: 503 });
      },
    });
    try {
      appendTeamLog(sb.home, [
        { agent: "w-alpha", type: "done", text: "PASS 0/0/0 deadbeef", refs: ["w-alpha"] },
        { agent: "w-beta", type: "blocker", text: "blocked on db migration", refs: ["w-beta"] },
      ]);
      h.scanLogs(false);
      await wait(250);

      assert.equal(h.attempts.length, 3, "1 initial try + 2 bounded retries = 3 total attempts");
      const exhausted = logs.filter((l) => l.includes("wakeup delivery exhausted for lead-1"));
      assert.equal(exhausted.length, 1, "exactly one plain log entry after the last try");
      assert.match(exhausted[0], /w-alpha/);
      assert.match(exhausted[0], /PASS 0\/0\/0 deadbeef/);
      assert.match(exhausted[0], /w-beta/);
      assert.match(exhausted[0], /blocked on db migration/);
    } finally {
      console.log = origLog;
      h.stop();
    }
  }),
);

test(
  "timed out plain report: retries when absent from timeline, does not duplicate when already in timeline",
  withSandbox(async (sb) => {
    // Part A: timed out and NOT in timeline -> retries and delivers on try 2.
    const leadA = mkLead("lead-a", sb.repo);
    const agentsA = new Map([["lead-a", leadA]]);
    const hA = makeHarness(sb, agentsA, {
      leadWakeRetryBaseMs: 30,
      leadWakeMaxRetries: 2,
      onSend: async (_id, _text, _opts, n) => {
        if (n === 1) throw Object.assign(new Error("runner not responding (no answer in 15s)"), { status: 504, timedOut: true });
        return { ok: true };
      },
    });
    try {
      appendTeamLog(sb.home, [{ agent: "w-1", type: "done", text: "PASS 0/0/0 timeout-missing", refs: ["w-1"] }]);
      hA.scanLogs(false);
      await wait(160);
      assert.equal(hA.attempts.length, 2, "retried once when timeline confirmed message was missing");
      assert.match(hA.attempts[1].text, /timeout-missing/);
    } finally {
      hA.stop();
    }

    // Part B: timed out AFTER acceptance (message present in timeline) -> no duplicate retry.
    const leadB = mkLead("lead-b", sb.repo);
    const workerB = mkWorker("w-2", sb.repo);
    const agentsB = new Map([["lead-b", leadB], ["w-2", workerB]]);
    const timelineB = new Map();
    const hB = makeHarness(sb, agentsB, {
      leadWakeRetryBaseMs: 30,
      leadWakeMaxRetries: 2,
      timelineByAgent: timelineB,
      onSend: async (id, text, opts) => {
        // Runner accepted the message and wrote it to the lead's log, then the HTTP response timed out.
        timelineB.set(id, [{ item: { type: "user_message", text, clientMsgId: opts?.clientMsgId } }]);
        throw Object.assign(new Error("runner not responding (no answer in 15s)"), { status: 504, timedOut: true });
      },
    });
    try {
      appendTeamLog(sb.home, [{ agent: "w-2", type: "done", text: "PASS 0/0/0 timeout-accepted", refs: ["w-2"] }]);
      hB.scanLogs(false);
      await wait(160);
      assert.equal(hB.attempts.length, 1, "must not resend when timeline already has the accepted message");
      assert.deepEqual(hB.archivedIds, ["w-2"], "confirmed delivery still finalizes worker auto-archive");
    } finally {
      hB.stop();
    }
  }),
);

test(
  "thrown after acceptance (generic error after runner logged input): no duplicate send",
  withSandbox(async (sb) => {
    const lead = mkLead("lead-1", sb.repo);
    const worker = mkWorker("w-1", sb.repo);
    const agents = new Map([["lead-1", lead], ["w-1", worker]]);
    const timeline = new Map();
    const h = makeHarness(sb, agents, {
      leadWakeRetryBaseMs: 25,
      leadWakeMaxRetries: 2,
      timelineByAgent: timeline,
      onSend: async (id, text, opts) => {
        timeline.set(id, [{ item: { type: "user_message", text, clientMsgId: opts?.clientMsgId } }]);
        throw new Error("unexpected post-accept error");
      },
    });
    try {
      appendTeamLog(sb.home, [{ agent: "w-1", type: "done", text: "PASS 0/0/0 post-accept-1", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(140);
      assert.equal(h.attempts.length, 1, "post-accept throw confirmed in timeline must not resend");
      assert.deepEqual(h.archivedIds, ["w-1"]);
    } finally {
      h.stop();
    }
  }),
);

test(
  "timed out with unreadable timeline recovers on try 2 without duplicating already-accepted report",
  withSandbox(async (sb) => {
    const lead = mkLead("lead-1", sb.repo);
    const agents = new Map([["lead-1", lead]]);
    let timelineDown = true;
    const acceptedEntries = [];
    const h = makeHarness(sb, agents, {
      leadWakeRetryBaseMs: 50,
      leadWakeMaxRetries: 3,
      onTimelineRefetch: async (id) => {
        if (id === "lead-1" && timelineDown) throw new Error("runner down");
        return { entries: id === "lead-1" ? acceptedEntries : [] };
      },
      onSend: async (_id, text, opts, n) => {
        if (n === 1) {
          acceptedEntries.push({ item: { type: "user_message", text, clientMsgId: opts?.clientMsgId } });
          throw Object.assign(new Error("runner not responding"), { status: 504, timedOut: true });
        }
        return { ok: true };
      },
    });
    try {
      appendTeamLog(sb.home, [{ agent: "w-1", type: "done", text: "PASS 0/0/0 first-report", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(35); // try 1 timed out + timeline check threw ("unknown")

      // Runner comes back and a second report arrives before retry 1 fires.
      timelineDown = false;
      appendTeamLog(sb.home, [{ agent: "w-2", type: "done", text: "PASS 0/0/0 second-report", refs: ["w-2"] }]);
      h.scanLogs(false);
      await wait(150);

      assert.equal(h.attempts.length, 2, "try 2 sends only the new second report");
      assert.doesNotMatch(h.attempts[1].text, /first-report/, "already-accepted first report is stripped, not duplicated");
      assert.match(h.attempts[1].text, /second-report/, "newly arrived second report is delivered");
    } finally {
      h.stop();
    }
  }),
);

test(
  "new report arriving during retry backoff merges after original report in original order",
  withSandbox(async (sb) => {
    const lead = mkLead("lead-1", sb.repo);
    const w1 = mkWorker("w-1", sb.repo);
    const w2 = mkWorker("w-2", sb.repo);
    const agents = new Map([["lead-1", lead], ["w-1", w1], ["w-2", w2]]);
    const timeline = new Map([
      ["w-1", [{ item: { type: "assistant_message", text: "FIRST_WORKER_FINAL" } }]],
      ["w-2", [{ item: { type: "assistant_message", text: "SECOND_WORKER_FINAL" } }]],
    ]);
    const h = makeHarness(sb, agents, {
      leadWakeRetryBaseMs: 80,
      leadWakeMaxRetries: 3,
      timelineByAgent: timeline,
      onSend: async (_id, _text, _opts, n) => {
        if (n === 1) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        return { ok: true };
      },
    });
    try {
      // Digest-authored [done] entries so workerReportBody includes both workers' finals in queue order.
      appendTeamLog(sb.home, [{ agent: "digest-1", type: "done", text: "w-1 PASS 0/0/0 aaa1111", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(45); // try 1 refused; now in 80ms backoff
      assert.equal(h.attempts.length, 1, "only try 1 has fired so far");

      // Second report arrives during retry backoff.
      appendTeamLog(sb.home, [{ agent: "digest-2", type: "done", text: "w-2 PASS 0/0/0 bbb2222", refs: ["w-2"] }]);
      h.scanLogs(false);
      await wait(25);
      assert.equal(h.attempts.length, 1, "new report during backoff waits for retry timer instead of bypassing backoff");

      await wait(120);
      assert.equal(h.attempts.length, 2, "retry 1 delivered both reports in one merged wake");
      const text = h.attempts[1].text;
      assert.match(text, /\(\+1 more\)/, "merged batch shows (+1 more)");
      const idx1 = text.indexOf("FIRST_WORKER_FINAL");
      const idx2 = text.indexOf("SECOND_WORKER_FINAL");
      assert.ok(idx1 >= 0 && idx2 >= 0, "both worker finals included");
      assert.ok(idx1 < idx2, `original order preserved (first at ${idx1} < second at ${idx2})`);
    } finally {
      h.stop();
    }
  }),
);

test(
  "lead archived or replaced between tries: queued reports redirect to the successor",
  withSandbox(async (sb) => {
    // Subcase A: lead-1 archived between tries, lead-2 is live successor.
    const lead1 = mkLead("lead-1", sb.repo, { labels: { ord: "1" } });
    const agents = new Map([["lead-1", lead1]]);
    const h = makeHarness(sb, agents, {
      leadWakeRetryBaseMs: 60,
      leadWakeMaxRetries: 3,
      onSend: async (id) => {
        if (id === "lead-1") throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        return { ok: true };
      },
    });
    try {
      appendTeamLog(sb.home, [{ agent: "w-1", type: "done", text: "PASS 0/0/0 archived-redirect", refs: ["w-1"] }]);
      h.scanLogs(false);
      await wait(35);
      assert.equal(h.attempts.length, 1);
      assert.equal(h.attempts[0].to, "lead-1");

      // Archive lead-1 and bring up lead-2 before retry fires.
      lead1.archivedAt = new Date().toISOString();
      agents.set("lead-2", mkLead("lead-2", sb.repo, { labels: { ord: "2" } }));

      await wait(160);
      const toSuccessor = h.sent.filter((s) => s.to === "lead-2");
      assert.equal(toSuccessor.length, 1, "archived lead's queued report redirected to lead-2");
      assert.match(toSuccessor[0].text, /archived-redirect/);
      assert.equal(h.attempts.filter((a) => a.to === "lead-1").length, 1, "never retried archived lead-1");
    } finally {
      h.stop();
    }

    // Subcase B: lead-3 retired (former-lead) between tries, lead-4 is live successor.
    const lead3 = mkLead("lead-3", sb.repo, { labels: { ord: "3" } });
    const agents2 = new Map([["lead-3", lead3]]);
    const h2 = makeHarness(sb, agents2, {
      leadWakeRetryBaseMs: 60,
      leadWakeMaxRetries: 3,
      onSend: async (id) => {
        if (id === "lead-3") throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        return { ok: true };
      },
    });
    try {
      appendTeamLog(sb.home, [{ agent: "w-2", type: "done", text: "PASS 0/0/0 retired-redirect", refs: ["w-2"] }]);
      h2.scanLogs(false);
      await wait(35);
      assert.equal(h2.attempts.length, 1);

      lead3.labels.role = "former-lead";
      agents2.set("lead-4", mkLead("lead-4", sb.repo, { labels: { ord: "4" } }));

      await wait(160);
      const toSuccessor = h2.sent.filter((s) => s.to === "lead-4");
      assert.equal(toSuccessor.length, 1, "retired lead's queued report redirected to lead-4");
      assert.match(toSuccessor[0].text, /retired-redirect/);
    } finally {
      h2.stop();
    }
  }),
);

test(
  "two concurrent flushWake calls serialize cleanly and flush reports queued during in-flight send",
  withSandbox(async (sb) => {
    const lead = mkLead("lead-1", sb.repo);
    const agents = new Map([["lead-1", lead]]);
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst;
    const firstStarted = new Promise((r) => {
      releaseFirst = r;
    });
    let resolveSend;
    const sendGate = new Promise((r) => {
      resolveSend = r;
    });
    const h = makeHarness(sb, agents, {
      leadWakeCooldownMs: 10,
      leadWakeRetryBaseMs: 20,
      onSend: async (_id, _text, _opts, n) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (n === 1) {
            releaseFirst();
            await sendGate;
          }
          return { ok: true };
        } finally {
          inFlight--;
        }
      },
    });
    try {
      appendTeamLog(sb.home, [{ agent: "w-1", type: "done", text: "PASS 0/0/0 batch-one", refs: ["w-1"] }]);
      h.scanLogs(false);
      await firstStarted;

      // While send #1 is in-flight, queue another report and trigger a concurrent flush via turn_ended.
      appendTeamLog(sb.home, [{ agent: "w-2", type: "done", text: "PASS 0/0/0 batch-two", refs: ["w-2"] }]);
      h.scanLogs(false);
      await wait(25);
      await h.emit("agent.turn_ended", { agent: lead, turnId: "t-concurrent", outcome: { kind: "completed" } });
      assert.equal(h.attempts.length, 1, "concurrent flushWake does not start a second overlapping send");

      resolveSend();
      await wait(120);
      assert.equal(maxInFlight, 1, "never more than one in-flight send per lead");
      assert.equal(h.sent.length, 2, "second report flushed after first send finished");
      assert.match(h.sent[0].text, /batch-one/);
      assert.match(h.sent[1].text, /batch-two/);
    } finally {
      h.stop();
    }
  }),
);

test(
  "watch pings: refused retries with attemptedAt kept before send; timeout does not resend and notifies lead",
  withSandbox(async (sb) => {
    const clock = { t: Date.now() };
    const lead = mkLead("lead-1", sb.repo);
    const w1 = mkWorker("w-refused", sb.repo, { status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() });
    const w2 = mkWorker("w-timeout", sb.repo, { status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() });
    const w3 = mkWorker("w-timeout-hit", sb.repo, { status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() });
    const agents = new Map([["lead-1", lead], ["w-refused", w1], ["w-timeout", w2], ["w-timeout-hit", w3]]);
    const timeline = new Map([
      ["w-refused", [{ item: { type: "assistant_message", text: "PASS 0/0/0 r111111" }, turnEnd: true }]],
      ["w-timeout", [{ item: { type: "assistant_message", text: "PASS 0/0/0 t222222" }, turnEnd: true }]],
      ["w-timeout-hit", [{ item: { type: "assistant_message", text: "PASS 0/0/0 h333333" }, turnEnd: true }]],
    ]);

    let mode = "refused";
    let attemptedBeforeFirstSend = false;
    let activeWatchId = "";
    const h = makeHarness(sb, agents, {
      leadWakeCooldownMs: 10,
      leadWakeRetryBaseMs: 30,
      leadWakeMaxRetries: 2,
      timelineByAgent: timeline,
      watchSets: { now: () => clock.t },
      onSend: async (id, text, opts, n) => {
        if (mode === "refused" && n === 1) {
          const rec = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === activeWatchId);
          attemptedBeforeFirstSend = Boolean(rec?.pings?.[0]?.attemptedAt);
          throw runnerTransportError("ECONNREFUSED");
        }
        if (mode === "timeout-missing" && text.includes(`Watch ${activeWatchId} complete`)) {
          throw Object.assign(new Error("runner not responding (no answer in 15s)"), { status: 504, timedOut: true });
        }
        if (mode === "timeout-hit" && text.includes(`Watch ${activeWatchId} complete`)) {
          timeline.set(id, [{ item: { type: "user_message", text, clientMsgId: opts?.clientMsgId } }]);
          throw Object.assign(new Error("runner not responding (no answer in 15s)"), { status: 504, timedOut: true });
        }
        return { ok: true };
      },
    });
    try {
      // 1) Refused before acceptance -> attemptedAt persisted before send, retried and delivered on try 2.
      const { id: watchRefused } = addWatch(
        { owner: "lead-1", team: "vibesquad", lane: "feat-alpha", items: [{ kind: "agent", ref: "w-refused" }] },
        { home: sb.home, now: clock.t },
      );
      activeWatchId = watchRefused;
      clock.t += 2000;
      await h.watch.tick();
      await wait(140);
      assert.equal(attemptedBeforeFirstSend, true, "attemptedAt is persisted BEFORE the send");
      const refusedRec = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchRefused);
      assert.ok(refusedRec?.pings?.[0]?.attemptedAt);
      assert.ok(refusedRec?.pings?.[0]?.deliveredAt, "refused watch ping delivered on retry");
      const refusedAttempts = h.attempts.filter((a) => a.text.includes(`Watch ${watchRefused} complete`));
      assert.equal(refusedAttempts.length, 2, "refused watch ping retried once");
      assert.equal(refusedAttempts[0].opts.clientMsgId, refusedAttempts[1].opts.clientMsgId);
      assert.equal(h.sent.filter((s) => s.text.includes(`Watch ${watchRefused} complete`)).length, 1);

      // 2) Timed out and absent from timeline -> watch ping NOT resent, lead gets plain missed-ping notice.
      mode = "timeout-missing";
      const { id: watchTimeout } = addWatch(
        { owner: "lead-1", team: "vibesquad", lane: "feat-alpha", items: [{ kind: "agent", ref: "w-timeout" }] },
        { home: sb.home, now: clock.t },
      );
      activeWatchId = watchTimeout;
      clock.t += 2000;
      await h.watch.tick();
      await wait(160);
      const timeoutAttempts = h.attempts.filter((a) => a.text.includes(`Watch ${watchTimeout} complete`));
      assert.equal(timeoutAttempts.length, 1, "timed-out watch ping is NEVER resent");
      const timeoutRec = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchTimeout);
      assert.ok(timeoutRec?.pings?.[0]?.attemptedAt);
      assert.ok(!timeoutRec?.pings?.[0]?.deliveredAt, "unconfirmed timed-out ping is not marked delivered");
      assert.ok(timeoutRec?.pings?.[0]?.error, "timed-out ping records error via markFailed");
      const notice = h.sent.find((s) => s.text.includes(`Watch ping (${watchTimeout}) may have been missed`));
      assert.ok(notice, "lead is told plainly that it may have missed the watch ping");

      // 3) Timed out AFTER acceptance (present in timeline) -> marked delivered, no resend, no missed-ping notice.
      mode = "timeout-hit";
      const { id: watchHit } = addWatch(
        { owner: "lead-1", team: "vibesquad", lane: "feat-alpha", items: [{ kind: "agent", ref: "w-timeout-hit" }] },
        { home: sb.home, now: clock.t },
      );
      activeWatchId = watchHit;
      clock.t += 2000;
      await h.watch.tick();
      await wait(160);
      assert.equal(h.attempts.filter((a) => a.text.includes(`Watch ${watchHit} complete`)).length, 1, "no resend");
      const hitRec = listWatches({ all: true }, { home: sb.home }).find((x) => x.id === watchHit);
      assert.ok(hitRec?.pings?.[0]?.deliveredAt, "confirmed in timeline -> marked delivered");
      assert.equal(
        h.sent.filter((s) => s.text.includes(`Watch ping (${watchHit}) may have been missed`)).length,
        0,
        "no missed-ping notice when timeline confirmed delivery",
      );
    } finally {
      h.stop();
    }
  }),
);

test(
  "mixed reports and watch pings: refused retries both; timeout retries plain report + missed-ping notice without resending watch ping",
  withSandbox(async (sb) => {
    const clock = { t: Date.now() };
    const lead = mkLead("lead-1", sb.repo, { status: "running" });
    const wWatch1 = mkWorker("w-mix-1", sb.repo, { status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() });
    const wWatch2 = mkWorker("w-mix-2", sb.repo, { status: "closed", archivedAt: new Date(clock.t + 1000).toISOString() });
    const agents = new Map([["lead-1", lead], ["w-mix-1", wWatch1], ["w-mix-2", wWatch2]]);
    const timeline = new Map([
      ["w-mix-1", [{ item: { type: "assistant_message", text: "PASS 0/0/0 mix1111" }, turnEnd: true }]],
      ["w-mix-2", [{ item: { type: "assistant_message", text: "PASS 0/0/0 mix2222" }, turnEnd: true }]],
    ]);

    let failMode = "refused";
    let failOnce = true;
    const h = makeHarness(sb, agents, {
      leadWakeCooldownMs: 10,
      leadWakeRetryBaseMs: 30,
      leadWakeMaxRetries: 2,
      timelineByAgent: timeline,
      watchSets: { now: () => clock.t },
      onSend: async () => {
        if (failOnce) {
          failOnce = false;
          if (failMode === "refused") {
            throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
          }
          throw Object.assign(new Error("runner not responding (no answer in 15s)"), { status: 504, timedOut: true });
        }
        return { ok: true };
      },
    });
    try {
      // Case A: Mixed batch refused -> retry delivers BOTH the watch ping and the plain report.
      const { id: watchA } = addWatch(
        { owner: "lead-1", team: "vibesquad", lane: "feat-alpha", items: [{ kind: "agent", ref: "w-mix-1" }] },
        { home: sb.home, now: clock.t },
      );
      clock.t += 2000;
      await h.watch.tick();
      appendTeamLog(sb.home, [{ agent: "w-plain-a", type: "done", text: "PASS 0/0/0 plain-mix-a", refs: ["w-plain-a"] }]);
      h.scanLogs(false);
      await wait(40); // both queued while lead is running

      lead.status = "idle";
      await h.emit("agent.turn_ended", { agent: lead, turnId: "t-mix-a", outcome: { kind: "completed" } });
      await wait(140);

      assert.equal(h.sent.length, 1, "refused mixed batch succeeded on retry");
      assert.match(h.sent[0].text, new RegExp(`Watch ${watchA} complete`), "watch ping delivered on retry");
      assert.match(h.sent[0].text, /plain-mix-a/, "plain report delivered on retry");

      // Case B: Mixed batch timed out -> watch ping NOT resent; retry delivers plain report + missed-ping notice.
      lead.status = "running";
      failMode = "timeout";
      failOnce = true;
      const { id: watchB } = addWatch(
        { owner: "lead-1", team: "vibesquad", lane: "feat-alpha", items: [{ kind: "agent", ref: "w-mix-2" }] },
        { home: sb.home, now: clock.t },
      );
      clock.t += 2000;
      await h.watch.tick();
      appendTeamLog(sb.home, [{ agent: "w-plain-b", type: "done", text: "PASS 0/0/0 plain-mix-b", refs: ["w-plain-b"] }]);
      h.scanLogs(false);
      await wait(40);

      lead.status = "idle";
      await h.emit("agent.turn_ended", { agent: lead, turnId: "t-mix-b", outcome: { kind: "completed" } });
      await wait(160);

      assert.equal(
        h.attempts.filter((a) => a.text.includes(`Watch ${watchB} complete`)).length,
        1,
        "timed-out watch ping in mixed batch is never resent",
      );
      const retrySend = h.sent[h.sent.length - 1];
      assert.ok(retrySend, "retry delivered plain report + missed-ping notice");
      assert.doesNotMatch(retrySend.text, new RegExp(`Watch ${watchB} complete`), "retry does not resend watch ping");
      assert.match(retrySend.text, /plain-mix-b/, "plain report retried and delivered");
      assert.match(retrySend.text, new RegExp(`Watch ping \\(${watchB}\\) may have been missed`), "missed-ping notice included");
    } finally {
      h.stop();
    }
  }),
);

test(
  "scheduled flushWake retry timer is unref'd and does not keep the process alive",
  withSandbox(async (sb) => {
    const script = `
      import { mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { createPlugin } from "./server/hooks/agent-duties.ts";

      const home = ${JSON.stringify(sb.home)};
      const repo = ${JSON.stringify(sb.repo)};
      const lead = { id: "lead-1", title: "★ Alpha", cwd: repo, status: "idle", labels: { team: "vibesquad", lane: "feat-alpha", role: "lead", ord: "1" } };
      const agents = new Map([["lead-1", lead]]);
      const stop = createPlugin({
        startWatcher: false,
        briefRoot: repo,
        debounceMs: 10,
        retryBaseMs: 10,
        leadWakeCooldownMs: 10,
        leadWakeRetryBaseMs: 60000,
        leadWakeMaxRetries: 3,
        firstPromptRedeliverMs: 60000,
        setLabels: async () => {},
        archiveAgent: async () => {},
        watchSets: false,
      })({ before: () => () => {}, on: () => () => {} });
      stop.setPaseo({
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: lead }),
            send: async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); },
            archive: async () => {},
            detach: async () => {},
            timeline: { refetch: async () => ({ entries: [] }) },
          }),
          list: async () => ({ entries: [{ agent: lead }] }),
        },
      });
      const logDir = join(home, "teams", "vibesquad");
      mkdirSync(logDir, { recursive: true });
      writeFileSync(join(logDir, "log.jsonl"), JSON.stringify({ ts: new Date().toISOString(), agent: "w-1", lane: "feat-alpha", type: "done", text: "PASS 0/0/0 unref-check", refs: ["w-1"] }) + "\\n");
      stop.scanLogs(false);
    `;
    const started = Date.now();
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, VIBESQUAD_HOME: sb.home, VIBESQUAD_TEAMS_FILE: sb.teamsFile },
      timeout: 5000,
      stdio: "pipe",
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 4500, `process exited promptly without waiting on 60s retry timer (${elapsed}ms)`);
  }),
);

test("r9 pending watch rechecks a missing member without dropping unrelated authorized work after Review steer",
  withSandbox(async sb => {
    const { withExactWakeOrigins } = await import("../server/wake-origin.mjs");
    const clean = { wakeVersion: 1, wakeOrigins: [] };
    const lead = mkLead("rn-lead", sb.repo, { ...clean, status: "running" });
    const watched = mkWorker("rn-watch", sb.repo, { ...clean, status: "closed", archivedAt: new Date().toISOString() });
    const plain = mkWorker("rn-plain", sb.repo, clean);
    const agents = new Map([lead, watched, plain].map(a => [a.id, a]));
    const h = makeHarness(sb, agents, { watchSets: {}, leadWakeCooldownMs: 10,
      timelineByAgent: new Map([[watched.id, [{ item: { type: "assistant_message", text: "PASS 0/0/0 watched" }, turnEnd: true }]]]) });
    try {
      const { id } = addWatch({ owner: lead.id, team: "vibesquad", lane: "feat-alpha",
        items: [{ kind: "agent", ref: watched.id }] }, { home: sb.home });
      await h.watch.tick();
      assert.ok(h.watch.get(id).pings.length);
      appendTeamLog(sb.home, [{ agent: plain.id, type: "done", text: "PASS 0/0/0 unrelated", refs: [plain.id] }]);
      h.scanLogs(false);
      await wait(80);
      assert.equal(h.sent.length, 0);
      agents.delete(watched.id);
      lead.status = "idle";
      lead.wakeOrigins = [{ id: "rn-review", readOnlySpawn: true }];
      await withExactWakeOrigins(lead, () => h.emit("agent.turn_ended", { agent: lead, turnId: "end", outcome: { kind: "completed" } }));
      await wait(100);
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].text, /unrelated/);
      assert.doesNotMatch(h.sent[0].text, /Watch |watched/);
    } finally { h.stop(); }
  }));

for (const scenario of ["A2 spawning Lead stamp", "A5 evicted ID in prose"]) {
  test(`r10 ${scenario} preserves authorized pending done`, withSandbox(async sb => {
    const { withExactWakeOrigins } = await import("../server/wake-origin.mjs");
    const lead = mkLead("rn-lead", sb.repo, { wakeVersion: 1, wakeOrigins: [], status: "running" });
    const wakeOrigins = scenario.startsWith("A2")
      ? [{ id: lead.id, role: "lead", profile: "Lead", readOnlySpawn: false }] : [];
    const worker = mkWorker("rn-work", sb.repo, { wakeVersion: 1, wakeOrigins });
    const h = makeHarness(sb, new Map([[lead.id, lead], [worker.id, worker]]), { leadWakeCooldownMs: 10 });
    try {
      const text = "PASS 0/0/0 authorized" + (scenario.startsWith("A5") ? " from rn-f349b66d3277" : "");
      appendTeamLog(sb.home, [{ agent: worker.id, type: "done", text, refs: [worker.id],
        ...(wakeOrigins.length ? { wakeOrigins } : {}) }]);
      h.scanLogs(false);
      await wait(80);
      assert.equal(h.sent.length, 0);
      lead.status = "idle";
      lead.wakeOrigins = [{ id: "rn-review", readOnlySpawn: true }];
      await withExactWakeOrigins(lead, () => h.emit("agent.turn_ended", { agent: lead, turnId: "end", outcome: { kind: "completed" } }));
      await wait(100);
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0].text, /authorized/);
    } finally { h.stop(); }
  }));
}
