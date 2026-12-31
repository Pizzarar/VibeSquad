import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  RULES_HASH_LABEL,
  formatRulesRefreshNote,
  hashRulesBlock,
  shouldRefreshRules,
  shouldRefreshRulesForRole,
  stripRulesRefreshNote,
} from "../server/rules-refresh.mjs";
import { RunnerBackend, toTimeline } from "../server/backend/runner-backend.mjs";
import { PROTECTED_LABEL_KEYS, protectedMetaIn } from "../runner/runner.mjs";
import {
  EVERYONE_LAYER,
  createPlugin,
  renderSharedRulesForAgent,
  sharedRulesBlock,
} from "../server/hooks/agent-duties.ts";

function makeFakeRunner({ agents = [], failNextInput = 0, failMeta = false, notRunningOnce = false, inputResponse = null } = {}) {
  const store = new Map(agents.map((a) => [a.id, structuredClone(a)]));
  const inputs = [];
  const metaUpdates = [];
  let remainingInputFails = failNextInput;
  let remainingNotRunning = notRunningOnce ? 1 : 0;

  const client = {
    env: {},
    async requireRunning() {},
    async request(method, url, body) {
      const mAgent = url.match(/^\/agents\/([^/?]+)$/);
      const mInput = url.match(/^\/agents\/([^/?]+)\/input$/);
      const mMeta = url.match(/^\/agents\/([^/?]+)\/meta$/);
      const mLabelsIf = url.match(/^\/agents\/([^/?]+)\/labels-if$/);
      const mUnarchive = url.match(/^\/agents\/([^/?]+)\/unarchive$/);
      if (method === "GET" && url.startsWith("/agents?")) {
        return { agents: [...store.values()].map((a) => structuredClone(a)) };
      }
      if (method === "GET" && mAgent) {
        const a = store.get(decodeURIComponent(mAgent[1]));
        if (!a) throw Object.assign(new Error("not found"), { status: 404 });
        return structuredClone(a);
      }
      if (method === "POST" && mInput) {
        const id = decodeURIComponent(mInput[1]);
        if (remainingInputFails > 0) {
          remainingInputFails--;
          throw Object.assign(new Error("transient failure"), { status: 500 });
        }
        if (remainingNotRunning > 0) {
          remainingNotRunning--;
          throw new Error(`agent ${id} is not running`);
        }
        const a = store.get(id);
        if (!a) throw new Error(`agent ${id} is not running`);
        inputs.push({ id, ...structuredClone(body) });
        if (typeof inputResponse === "function") return inputResponse({ id, body });
        return inputResponse ? structuredClone(inputResponse) : { ok: true, queued: false };
      }
      if (method === "POST" && mMeta) {
        const id = decodeURIComponent(mMeta[1]);
        if (failMeta) throw Object.assign(new Error("meta write failed"), { status: 500 });
        const a = store.get(id);
        if (!a) throw new Error("not found");
        const nextLabels = { ...(a.meta?.labels ?? a.labels ?? {}), ...(body?.labels ?? {}) };
        a.labels = nextLabels;
        if (a.meta) a.meta.labels = nextLabels;
        metaUpdates.push({ id, patch: structuredClone(body) });
        return { ok: true };
      }
      if (method === "POST" && mLabelsIf) {
        const id = decodeURIComponent(mLabelsIf[1]);
        const a = store.get(id);
        if (!a) throw new Error("not found");
        const cur = a.meta?.labels ?? a.labels ?? {};
        for (const [k, allowed] of Object.entries(body?.ifLabels ?? {})) {
          if (!allowed.includes(String(cur[k] ?? "").trim())) return { applied: false };
        }
        const nextLabels = { ...cur, ...(body?.labels ?? {}) };
        a.labels = nextLabels;
        if (a.meta) a.meta.labels = nextLabels;
        metaUpdates.push({ id, patch: structuredClone(body) });
        return { applied: true };
      }
      if (method === "POST" && mUnarchive) {
        const id = decodeURIComponent(mUnarchive[1]);
        const a = store.get(id);
        if (a) a.archivedAt = null;
        return { ok: true };
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    },
  };
  return { client, store, inputs, metaUpdates };
}

function makeAgent(id, { role = "lead", profile = "Lead - Claude", team = "vibesquad", lane = "bug-chaser", labels = {}, archivedAt = null, title = "Bug1" } = {}) {
  const merged = { role, profile, team, lane, ...labels };
  return {
    id,
    title,
    provider: "claude",
    model: "claude-opus-5-5",
    cwd: process.cwd(),
    status: archivedAt ? "exited" : "idle",
    archivedAt,
    resumable: Boolean(archivedAt),
    meta: { role, profile, team, lane, title, labels: { ...merged } },
    labels: { ...merged },
  };
}

test("hashRulesBlock normalizes line endings and detects changes", () => {
  const h1 = hashRulesBlock("line 1\r\nline 2  ");
  const h2 = hashRulesBlock("line 1\nline 2");
  const h3 = hashRulesBlock("line 1\nline 3");
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.equal(h1.length, 16);
});

test("shouldRefreshRules skips Review, Pre-check, UX-Review, Digest, Audit, Art Director, seats, retired, slash, and steerOnly", () => {
  assert.equal(shouldRefreshRules({ labels: { role: "lead", profile: "Lead - Claude" } }, "hello"), true);
  assert.equal(shouldRefreshRules({ labels: { role: "brainstorm", profile: "Buddy - Claude" } }, "hello"), true);
  assert.equal(shouldRefreshRules({ labels: { role: "worker", profile: "Implement - Sonnet" } }, "hello"), true);

  for (const profile of ["Review - Sonnet", "Review - Sol", "UX Review - Sonnet", "Pre-check - Haiku", "Pre-check - Flash", "Audit - DSF", "Art Director - Opus"]) {
    assert.equal(
      shouldRefreshRules({ labels: { role: "worker", profile } }, "check diff"),
      false,
      `expected skip for ${profile}`,
    );
  }
  assert.equal(shouldRefreshRules({ labels: { role: "worker", digestFor: "rn-w1" } }, "summarize"), false);
  assert.equal(shouldRefreshRules({ labels: { role: "worker", digestTurn: "1" } }, "summarize"), false);
  assert.equal(shouldRefreshRules({ labels: { role: "worker", "vs.attested-tier-a": "1" } }, "review"), false);
  assert.equal(shouldRefreshRules({ labels: { role: "worker", mockSeat: "1" } }, "riff"), false);
  assert.equal(shouldRefreshRules({ labels: { role: "worker", "vs.tools": "none" } }, "riff"), false);
  assert.equal(shouldRefreshRules({ labels: { role: "former-lead" } }, "hi"), false);
  assert.equal(shouldRefreshRules({ title: "(old) QA11", labels: { role: "lead" } }, "hi"), false);
  assert.equal(shouldRefreshRules({ labels: { role: "lead" } }, "/compact focus"), false);
  assert.equal(shouldRefreshRules({ labels: { role: "lead" } }, "/clear"), false);
  assert.equal(shouldRefreshRules({ labels: { role: "lead" } }, "hi", { steerOnly: true }), false);
  assert.equal(shouldRefreshRules({ labels: { role: "lead" } }, "hi", { resendOwnerInput: true }), false);
  assert.equal(shouldRefreshRulesForRole({ role: "worker", profile: "Review - Opus" }), false);
});

test("sharedRulesBlock includes EVERYONE_LAYER + lead compact-in-place guidance and changes when teams.json thresholds change", () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "vs-rules-refresh-"));
  const teamsFile = path.join(tmp, "teams.json");
  const prev = process.env.VIBESQUAD_TEAMS_FILE;
  try {
    fs.writeFileSync(teamsFile, JSON.stringify({
      leadFlagTokens: 150000,
      teams: [{ id: "demo", paths: [tmp], lanes: [{ id: "main", code: "m" }] }],
    }));
    process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
    const b1 = sharedRulesBlock("lead", tmp, false, false, false, false, "", { teamId: "demo" });
    assert.ok(b1.includes(EVERYONE_LAYER));
    assert.match(b1, /VS compacts in place at ~150k/);

    // Same file -> identical hash
    const b1Again = sharedRulesBlock("lead", tmp, false, false, false, false, "", { teamId: "demo" });
    assert.equal(hashRulesBlock(b1), hashRulesBlock(b1Again));

    // Threshold changed -> new hash (different size/mtime ensures stat cache refreshes)
    const updated = JSON.stringify({
      leadFlagTokens: 180000,
      teams: [{ id: "demo", paths: [tmp], lanes: [{ id: "main", code: "m" }] }],
    }, null, 2);
    fs.writeFileSync(teamsFile, updated);
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(teamsFile, future, future);
    const b2 = sharedRulesBlock("lead", tmp, false, false, false, false, "", { teamId: "demo" });
    assert.match(b2, /VS compacts in place at ~180k/);
    assert.notEqual(hashRulesBlock(b1), hashRulesBlock(b2));
  } finally {
    if (prev === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("before(agent.create) stamps vs.rules-hash for lead/buddy/worker and skips Review/Pre-check", async () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "vs-rules-hook-"));
  const beforeHandlers = [];
  const server = {
    before(name, fn) { if (name === "agent.create") beforeHandlers.push(fn); return () => {}; },
    on() { return () => {}; },
  };
  const dispose = createPlugin({
    setLabels: async () => {},
    archiveAgent: async () => {},
    refuseAgent: async () => {},
    deleteHeartbeat: async () => {},
    startWatcher: false,
  })(server);
  try {
    const runCreate = async (request) => {
      let cur = request;
      for (const fn of beforeHandlers) {
        const out = await fn({ request: cur });
        if (out !== undefined) cur = out;
      }
      return cur;
    };

    const leadReq = await runCreate({
      config: { cwd: tmp, provider: "claude", model: "claude-opus-5-5", title: "Lead - Claude" },
      labels: { role: "lead", team: "demo", lane: "main", profile: "Lead - Claude" },
      env: { VS_ROLE: "lead", VS_TEAM: "demo", VS_LANE: "main" },
    });
    const expectedLeadHash = hashRulesBlock(renderSharedRulesForAgent({
      cwd: tmp,
      role: "lead",
      profile: "Lead - Claude",
      labels: leadReq.labels,
    }));
    assert.equal(leadReq.labels[RULES_HASH_LABEL], expectedLeadHash);

    const precheckReq = await runCreate({
      config: { cwd: tmp, provider: "claude", model: "claude-haiku-5-5", title: "Pre-check - Haiku" },
      labels: { role: "worker", team: "demo", lane: "main", profile: "Pre-check - Flash" },
      env: { VS_ROLE: "worker", VS_TEAM: "demo", VS_LANE: "main", VS_PROFILE: "Pre-check - Flash" },
    });
    assert.equal(precheckReq.labels?.[RULES_HASH_LABEL], undefined);
  } finally {
    dispose?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("RunnerBackend: stale hash -> one refresh note on next turn/resume/post-compact, same hash -> none, second change -> one more", async () => {
  let rulesText = "Team rules v1: VS compacts in place at ~150k.";
  const v1Hash = hashRulesBlock(rulesText);
  const oldHash = hashRulesBlock("Team rules v0: at ~100k stop dispatching and write a handoff.");

  const lead = makeAgent("rn-qa11", {
    role: "lead",
    profile: "Lead - Claude",
    title: "QA11",
    labels: { [RULES_HASH_LABEL]: oldHash },
  });
  const fake = makeFakeRunner({ agents: [lead] });
  const backend = new RunnerBackend({
    client: fake.client,
    buildPrefix: async () => "",
    rulesRenderer: () => rulesText,
  });

  // 1. Old hash -> injects v1 refresh note ONCE and stamps v1 hash
  await backend.sendAgentPrompt("rn-qa11", "resume work");
  assert.equal(fake.inputs.length, 1);
  assert.equal(fake.inputs[0].text, `${formatRulesRefreshNote(rulesText)}\n\nresume work`);
  assert.equal(fake.store.get("rn-qa11").labels[RULES_HASH_LABEL], v1Hash);

  // 2. Same hash -> no refresh note
  await backend.sendAgentPrompt("rn-qa11", "second turn");
  assert.equal(fake.inputs.length, 2);
  assert.equal(fake.inputs[1].text, "second turn");

  // 3. Rules change to v2, then /compact runs -> /compact stays untouched; next post-compact turn gets v2 ONCE
  rulesText = "Team rules v2: VS compacts in place at ~150k; use vs watch add.";
  const v2Hash = hashRulesBlock(rulesText);
  await backend.sendAgentPrompt("rn-qa11", "/compact preserve open tasks");
  assert.equal(fake.inputs.length, 3);
  assert.equal(fake.inputs[2].text, "/compact preserve open tasks");
  assert.equal(fake.store.get("rn-qa11").labels[RULES_HASH_LABEL], v1Hash);

  await backend.sendAgentPrompt("rn-qa11", "[Post-compaction recall]");
  assert.equal(fake.inputs.length, 4);
  assert.equal(fake.inputs[3].text, `${formatRulesRefreshNote(rulesText)}\n\n[Post-compaction recall]`);
  assert.equal(fake.store.get("rn-qa11").labels[RULES_HASH_LABEL], v2Hash);

  // 4. Same hash (v2) -> no refresh note
  await backend.sendAgentPrompt("rn-qa11", "after recall");
  assert.equal(fake.inputs.length, 5);
  assert.equal(fake.inputs[4].text, "after recall");

  // 5. Second change (v3) -> exactly one more refresh note
  rulesText = "Team rules v3: R0 hard gates only.";
  const v3Hash = hashRulesBlock(rulesText);
  await backend.sendAgentPrompt("rn-qa11", "turn on v3");
  assert.equal(fake.inputs.length, 6);
  assert.equal(fake.inputs[5].text, `${formatRulesRefreshNote(rulesText)}\n\nturn on v3`);
  assert.equal(fake.store.get("rn-qa11").labels[RULES_HASH_LABEL], v3Hash);
});

test("RunnerBackend: skips Review/Pre-check/steerOnly/unlabelled; refreshes unstamped role-labelled once; keeps ownerText and timeline clean", async () => {
  const rulesText = "Team rules v1:\n\ncurrent.";
  const oldHash = hashRulesBlock("old");
  const v1Hash = hashRulesBlock(rulesText);
  const review = makeAgent("rn-rev1", { role: "worker", profile: "Review - Sonnet", labels: { [RULES_HASH_LABEL]: oldHash } });
  const precheck = makeAgent("rn-pc1", { role: "worker", profile: "Pre-check - Haiku", labels: { [RULES_HASH_LABEL]: oldHash } });
  const unlabelled = makeAgent("rn-unlabelled", { role: "", profile: "", labels: {} });
  delete unlabelled.labels.role;
  delete unlabelled.meta.role;
  const unstampedLead = makeAgent("rn-unstamped", { role: "lead", profile: "Lead - Claude", labels: {} }); // no prior stamp
  const lead = makeAgent("rn-lead1", { role: "lead", profile: "Lead - Claude", labels: { [RULES_HASH_LABEL]: oldHash } });
  const fake = makeFakeRunner({ agents: [review, precheck, unlabelled, unstampedLead, lead] });
  const backend = new RunnerBackend({
    client: fake.client,
    buildPrefix: async () => "",
    rulesRenderer: () => rulesText,
  });

  await backend.sendAgentPrompt("rn-rev1", "review diff");
  await backend.sendAgentPrompt("rn-pc1", "run checks");
  assert.equal(fake.inputs[0].text, "review diff");
  assert.equal(fake.inputs[1].text, "run checks");

  // Unhooked/test agent without VS role labels keeps skipping and is not stamped
  await backend.sendAgentPrompt("rn-unlabelled", "hello");
  assert.equal(fake.inputs[2].text, "hello");
  assert.equal(Object.prototype.hasOwnProperty.call(fake.store.get("rn-unlabelled").labels, RULES_HASH_LABEL), false);

  // Unstamped agent WITH VS role labels gets ONE refresh note and is stamped, then NONE on the next turn
  await backend.sendAgentPrompt("rn-unstamped", "first turn");
  assert.equal(fake.inputs[3].text, `${formatRulesRefreshNote(rulesText)}\n\nfirst turn`);
  assert.equal(fake.inputs[3].displayText, "first turn");
  assert.equal(fake.store.get("rn-unstamped").labels[RULES_HASH_LABEL], v1Hash);
  await backend.sendAgentPrompt("rn-unstamped", "second turn");
  assert.equal(fake.inputs[4].text, "second turn");
  assert.equal(fake.inputs[4].displayText, undefined);

  // steerOnly does not inject or stamp
  await backend.sendAgentPrompt("rn-lead1", "nudge", { steerOnly: true });
  assert.equal(fake.inputs[5].text, "nudge");
  assert.equal(fake.store.get("rn-lead1").labels[RULES_HASH_LABEL], oldHash);

  // Stale agent gets refreshed on owner turn, keeping ownerText/displayText and timeline text clean
  await backend.sendAgentPrompt("rn-lead1", "status?", { owner: true });
  assert.equal(fake.inputs[6].text, `${formatRulesRefreshNote(rulesText)}\n\nstatus?`);
  assert.equal(fake.inputs[6].ownerText, "status?");
  assert.equal(fake.inputs[6].displayText, "status?");
  assert.equal(fake.store.get("rn-lead1").labels[RULES_HASH_LABEL], v1Hash);

  // M1: timeline displays original owner/worker text across displayText, ownerInput.text, and marker-strip fallback
  const [ownerWithDisplay, ownerWithInput, workerFallback] = toTimeline([
    { seq: 1, ts: 1, type: "input", owner: true, text: fake.inputs[6].text, ownerInput: { text: "status?" }, displayText: fake.inputs[6].displayText },
    { seq: 2, ts: 2, type: "input", owner: true, text: fake.inputs[6].text, ownerInput: { text: "status?" } },
    { seq: 3, ts: 3, type: "input", senderId: "rn-lead1", text: `${formatRulesRefreshNote(rulesText)}\n\ndo work` },
  ]);
  assert.equal(ownerWithDisplay.item.text, "status?");
  assert.equal(ownerWithInput.item.text, "status?");
  assert.equal(workerFallback.item.text, "do work");
  assert.equal(stripRulesRefreshNote("plain message"), "plain message");
  assert.equal(stripRulesRefreshNote(`${formatRulesRefreshNote(rulesText)}\n\nactual body`), "actual body");
});

test("L1: vs.rules-hash is protected from agent meta patches (set, clear, delete)", () => {
  assert.ok(PROTECTED_LABEL_KEYS.includes(RULES_HASH_LABEL));
  assert.deepEqual(protectedMetaIn({ labels: { [RULES_HASH_LABEL]: "deadbeef00000000" } }), [`labels.${RULES_HASH_LABEL}`]);
  assert.deepEqual(protectedMetaIn({ labels: { [RULES_HASH_LABEL]: "" } }), [`labels.${RULES_HASH_LABEL}`]);
  assert.deepEqual(protectedMetaIn({ labels: { [RULES_HASH_LABEL]: null } }), [`labels.${RULES_HASH_LABEL}`]);
});

test("M1: Timeline stripBootPreamble strips rules-refresh blocks alone and ahead of boot preambles", async () => {
  const timelineSrc = fs.readFileSync(new URL("../src/Timeline.tsx", import.meta.url), "utf8");
  const m = timelineSrc.match(/export function stripBootPreamble[\s\S]*?\n}/);
  assert.ok(m, "could not locate stripBootPreamble in src/Timeline.tsx");
  const js = m[0].replace("(text: string): string", "(text)").replace("export function", "function");
  const strip = new Function(`${js}; return stripBootPreamble;`)();
  const rulesText = "Team rules v1:\n\nR0 north star.";
  assert.equal(strip(`${formatRulesRefreshNote(rulesText)}\n\nowner ask`), "owner ask");
  assert.equal(strip(`${formatRulesRefreshNote(rulesText)}\n\nboot\nUser message to answer now:\nreal ask`), "real ask");
  assert.equal(strip("plain owner ask"), "plain owner ask");
});

test("RunnerBackend: failed send does not stamp; concurrent sends inject only once; failed meta write falls back in memory", async () => {
  const rulesText = "Team rules v1: current.";
  const oldHash = hashRulesBlock("old");

  // Failed send -> retry delivers note once
  const leadFail = makeAgent("rn-fail", { labels: { [RULES_HASH_LABEL]: oldHash } });
  const fakeFail = makeFakeRunner({ agents: [leadFail], failNextInput: 1 });
  const backendFail = new RunnerBackend({
    client: fakeFail.client,
    buildPrefix: async () => "",
    rulesRenderer: () => rulesText,
  });
  await assert.rejects(() => backendFail.sendAgentPrompt("rn-fail", "try 1"), /transient failure/);
  assert.equal(fakeFail.store.get("rn-fail").labels[RULES_HASH_LABEL], oldHash);
  await backendFail.sendAgentPrompt("rn-fail", "try 2");
  assert.equal(fakeFail.inputs.length, 1);
  assert.match(fakeFail.inputs[0].text, /Shared rules updated since you started; current rules:/);
  assert.equal(fakeFail.store.get("rn-fail").labels[RULES_HASH_LABEL], hashRulesBlock(rulesText));

  // Concurrent sends -> only one refresh note
  const leadConc = makeAgent("rn-conc", { labels: { [RULES_HASH_LABEL]: oldHash } });
  const fakeConc = makeFakeRunner({ agents: [leadConc] });
  const backendConc = new RunnerBackend({
    client: fakeConc.client,
    buildPrefix: async () => "",
    rulesRenderer: () => rulesText,
  });
  await Promise.all([
    backendConc.sendAgentPrompt("rn-conc", "msg A"),
    backendConc.sendAgentPrompt("rn-conc", "msg B"),
  ]);
  const refreshed = fakeConc.inputs.filter((i) => i.text.includes("Shared rules updated since you started; current rules:"));
  assert.equal(refreshed.length, 1);

  // Meta write failure -> in-memory fallback suppresses duplicate refresh note for same hash
  const leadMeta = makeAgent("rn-meta", { labels: { [RULES_HASH_LABEL]: oldHash } });
  const fakeMeta = makeFakeRunner({ agents: [leadMeta], failMeta: true });
  const backendMeta = new RunnerBackend({
    client: fakeMeta.client,
    buildPrefix: async () => "",
    rulesRenderer: () => rulesText,
  });
  await backendMeta.sendAgentPrompt("rn-meta", "first");
  await backendMeta.sendAgentPrompt("rn-meta", "second");
  assert.match(fakeMeta.inputs[0].text, /Shared rules updated since you started; current rules:/);
  assert.equal(fakeMeta.inputs[1].text, "second");
});

test("RunnerBackend: auto-archived lead resumed on send gets one refresh note", async () => {
  const rulesText = "Team rules v2: resumed.";
  const oldHash = hashRulesBlock("old");
  const lead = makeAgent("rn-parked", {
    archivedAt: Date.parse("2026-12-20T00:00:00.000Z"),
    labels: { "vs.auto-archived": "1", [RULES_HASH_LABEL]: oldHash },
  });
  const fake = makeFakeRunner({ agents: [lead], notRunningOnce: true });
  const backend = new RunnerBackend({
    client: fake.client,
    buildPrefix: async () => "",
    rulesRenderer: () => rulesText,
  });

  await backend.sendAgentPrompt("rn-parked", "wake up");
  assert.equal(fake.inputs.length, 1);
  assert.equal(fake.inputs[0].text, `${formatRulesRefreshNote(rulesText)}\n\nwake up`);
  assert.equal(fake.store.get("rn-parked").labels[RULES_HASH_LABEL], hashRulesBlock(rulesText));
});

test("RunnerBackend M1: note delivered -> /compact (compacted event) -> next turn gets one note -> following turn gets none", async () => {
  const rulesText = "Team rules v1: VS compacts in place at ~150k.";
  const v1Hash = hashRulesBlock(rulesText);
  const oldHash = hashRulesBlock("old");
  const lead = makeAgent("rn-qa11-compact", {
    role: "lead",
    profile: "Lead - Claude",
    title: "QA11",
    labels: { [RULES_HASH_LABEL]: oldHash },
  });
  const fake = makeFakeRunner({ agents: [lead] });
  const backend = new RunnerBackend({
    client: fake.client,
    buildPrefix: async () => "",
    rulesRenderer: () => rulesText,
  });

  // 1. Initial refresh note delivered and stamped
  await backend.sendAgentPrompt("rn-qa11-compact", "turn 1");
  assert.equal(fake.inputs[0].text, `${formatRulesRefreshNote(rulesText)}\n\nturn 1`);
  assert.equal(fake.store.get("rn-qa11-compact").labels[RULES_HASH_LABEL], v1Hash);

  // 2. /compact runs (untouched) and runner emits compacted event -> clears vs.rules-hash
  await backend.sendAgentPrompt("rn-qa11-compact", "/compact keep open units");
  assert.equal(fake.inputs[1].text, "/compact keep open units");
  await backend.handleLogEvent({ id: "rn-qa11-compact", event: { seq: 10, ts: 1, type: "compacted", before: 160000, after: 40000, trigger: "manual" } });
  assert.equal(fake.store.get("rn-qa11-compact").labels[RULES_HASH_LABEL], "");

  // 3. Next non-slash turn gets EXACTLY ONE note even though rules hash is unchanged
  await backend.sendAgentPrompt("rn-qa11-compact", "[Post-compaction recall]");
  assert.equal(fake.inputs[2].text, `${formatRulesRefreshNote(rulesText)}\n\n[Post-compaction recall]`);
  assert.equal(fake.store.get("rn-qa11-compact").labels[RULES_HASH_LABEL], v1Hash);

  // 4. Following turn gets NONE
  await backend.sendAgentPrompt("rn-qa11-compact", "turn 4");
  assert.equal(fake.inputs[3].text, "turn 4");

  // 5. Second compaction re-invalidates -> one more note -> following turn none
  await backend.handleLogEvent({ id: "rn-qa11-compact", event: { seq: 20, ts: 2, type: "compacted", before: 165000, after: 42000, trigger: "auto" } });
  assert.equal(fake.store.get("rn-qa11-compact").labels[RULES_HASH_LABEL], "");
  await backend.sendAgentPrompt("rn-qa11-compact", "turn 5");
  assert.equal(fake.inputs[4].text, `${formatRulesRefreshNote(rulesText)}\n\nturn 5`);
  await backend.sendAgentPrompt("rn-qa11-compact", "turn 6");
  assert.equal(fake.inputs[5].text, "turn 6");
});

test("RunnerBackend M1: vs.compacted-at write invalidates vs.rules-hash; rollback does not; late events after refresh do not double-send", async () => {
  const rulesText = "Team rules v1: current.";
  const v1Hash = hashRulesBlock(rulesText);
  const lead = makeAgent("rn-c-label", {
    role: "lead",
    profile: "Lead - Claude",
    labels: { [RULES_HASH_LABEL]: v1Hash },
  });
  const fake = makeFakeRunner({ agents: [lead] });
  const backend = new RunnerBackend({
    client: fake.client,
    buildPrefix: async () => "",
    rulesRenderer: () => rulesText,
  });

  // Clearing vs.compacted-at (rollback) leaves vs.rules-hash intact
  await backend.updateLabelsIf("rn-c-label", { labels: { "vs.compacted-at": "" }, ifLabels: { role: ["lead"] } });
  assert.equal(fake.store.get("rn-c-label").labels[RULES_HASH_LABEL], v1Hash);

  // Writing non-empty vs.compacted-at atomically clears vs.rules-hash
  const wrote = await backend.updateLabelsIf("rn-c-label", {
    labels: { "vs.compacted-at": "2026-12-31T08:00:00.000Z" },
    ifLabels: { role: ["lead"] },
  });
  assert.equal(wrote.applied, true);
  assert.equal(fake.store.get("rn-c-label").labels[RULES_HASH_LABEL], "");

  await backend.sendAgentPrompt("rn-c-label", "after compact");
  assert.equal(fake.inputs[0].text, `${formatRulesRefreshNote(rulesText)}\n\nafter compact`);
  assert.equal(fake.store.get("rn-c-label").labels[RULES_HASH_LABEL], v1Hash);

  await backend.sendAgentPrompt("rn-c-label", "following");
  assert.equal(fake.inputs[1].text, "following");

  // Race: emitTimeline sees compacted seq 30 -> early turn refreshes -> delayed handleLogEvent + vs.compacted-at write must not wipe v1Hash
  backend.emitTimeline({ id: "rn-c-label", event: { seq: 30, ts: 3, type: "compacted" } });
  await backend.sendAgentPrompt("rn-c-label", "early post-compact turn");
  assert.equal(fake.inputs[2].text, `${formatRulesRefreshNote(rulesText)}\n\nearly post-compact turn`);
  assert.equal(fake.store.get("rn-c-label").labels[RULES_HASH_LABEL], v1Hash);

  await backend.handleLogEvent({ id: "rn-c-label", event: { seq: 30, ts: 3, type: "compacted" } });
  await backend.updateLabelsIf("rn-c-label", {
    labels: { "vs.compacted-at": "2026-12-31T08:05:00.000Z" },
    ifLabels: { role: ["lead"] },
  });
  assert.equal(fake.store.get("rn-c-label").labels[RULES_HASH_LABEL], v1Hash);

  await backend.sendAgentPrompt("rn-c-label", "no duplicate");
  assert.equal(fake.inputs[3].text, "no duplicate");
});

test("RunnerBackend L1: does not stamp vs.rules-hash when runner reports undelivered, delivered:false, or redirectedTo", async () => {
  const rulesText = "Team rules v1: current.";
  const oldHash = hashRulesBlock("old");
  const v1Hash = hashRulesBlock(rulesText);

  // 1. undelivered: true
  const leadUndel = makeAgent("rn-undel", { labels: { [RULES_HASH_LABEL]: oldHash } });
  const fakeUndel = makeFakeRunner({
    agents: [leadUndel],
    inputResponse: { ok: true, queued: false, undelivered: true },
  });
  const backendUndel = new RunnerBackend({
    client: fakeUndel.client,
    buildPrefix: async () => "",
    rulesRenderer: () => rulesText,
  });
  await backendUndel.sendAgentPrompt("rn-undel", "owner ping", { owner: true });
  assert.equal(fakeUndel.store.get("rn-undel").labels[RULES_HASH_LABEL], oldHash);

  // 2. delivered: false
  const leadDrop = makeAgent("rn-drop", { labels: { [RULES_HASH_LABEL]: oldHash } });
  const fakeDrop = makeFakeRunner({
    agents: [leadDrop],
    inputResponse: { ok: true, queued: false, delivered: false },
  });
  const backendDrop = new RunnerBackend({
    client: fakeDrop.client,
    buildPrefix: async () => "",
    rulesRenderer: () => rulesText,
  });
  await backendDrop.sendAgentPrompt("rn-drop", "dropped");
  assert.equal(fakeDrop.store.get("rn-drop").labels[RULES_HASH_LABEL], oldHash);

  // 3. redirectedTo winner lead -> old archived lead is NOT stamped; live winner IS stamped
  const oldLead = makeAgent("rn-old-lead", {
    archivedAt: Date.parse("2026-12-20T00:00:00.000Z"),
    labels: { "vs.auto-archived": "1", [RULES_HASH_LABEL]: oldHash },
  });
  const winnerLead = makeAgent("rn-new-lead", {
    title: "Bug2",
    labels: { [RULES_HASH_LABEL]: oldHash },
  });
  const fakeRedir = makeFakeRunner({
    agents: [oldLead, winnerLead],
    inputResponse: ({ id }) => {
      if (id === "rn-old-lead") throw new Error("agent rn-old-lead is not running");
      return { ok: true, queued: false };
    },
  });
  const backendRedir = new RunnerBackend({
    client: fakeRedir.client,
    buildPrefix: async () => "",
    rulesRenderer: () => rulesText,
  });
  const res = await backendRedir.sendAgentPrompt("rn-old-lead", "wake");
  assert.equal(res.redirectedTo, "rn-new-lead");
  assert.equal(fakeRedir.store.get("rn-old-lead").labels[RULES_HASH_LABEL], oldHash);
  assert.equal(fakeRedir.store.get("rn-new-lead").labels[RULES_HASH_LABEL], v1Hash);
});
