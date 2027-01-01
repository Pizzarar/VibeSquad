import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseSync } from "vite";
import * as leadHandoff from "../server/lead-handoff.mjs";
import {
  LEAD_AUTO_HANDOFF_DEFAULT,
  LEAD_FLAG_DEFAULT,
  WRITE_HANDOFF_PROMPT,
  buildSuccessorPrompt,
  collectPostCompactRecords,
  createLeadHandoffCoordinator,
  handoffTriggerFact,
  resetLeadHandoffState,
} from "../server/lead-handoff.mjs";
import { inputSender, isOwnerInputRow } from "../server/input-provenance.mjs";
import * as workerContextGuard from "../server/worker-context-guard.mjs";
import { unansweredOwnerMessages } from "../server/brainstorm.mjs";
import { openCommitmentLedger } from "../server/commitments.mjs";
import { BRAINSTORM_PACK, LEAD_FALLBACK_PACK, rolePack } from "../server/hooks/agent-duties.ts";
import { Runner } from "../runner/runner.mjs";
import { foldEvent, newFold } from "../runner/fold-index.mjs";

function loadAgentTrafficSender() {
  const src = readFileSync(new URL("../src/Timeline.tsx", import.meta.url), "utf8");
  const m = src.match(/export function agentTrafficSender\(\{ item \}: Entry\): string \| undefined \{([\s\S]*?)\n\}/);
  assert.ok(m, "agentTrafficSender must exist in src/Timeline.tsx");
  const body = m[1].replace(/\s+as\s+TimelineInputProvenance\s*&\s*\{\s*text\?:\s*string\s*\}/g, "");
  const fn = new Function("{ item }", "inputSender", body);
  return (entry) => fn(entry, inputSender);
}
const agentTrafficSender = loadAgentTrafficSender();

function mkTmp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

const LEGACY_NUDGE_TEXT = "Wrap up: stop dispatching new blocks, let in-flight workers finish";

test("part 1 + Hub80: 150k lead wrap-up nudge is removed; remaining automatic notices say not from the owner / not a hold", () => {
  assert.equal(leadHandoff.SOFT_FLAG_NUDGE, undefined);
  assert.equal(leadHandoff.LEGACY_SOFT_FLAG_NUDGE_PREFIX, undefined);
  assert.equal(leadHandoff.isSoftFlagNudgeText, undefined);

  assert.match(WRITE_HANDOFF_PROMPT, /^Write handoff now: run/);
  assert.match(WRITE_HANDOFF_PROMPT, /not from the owner/i);
  assert.match(WRITE_HANDOFF_PROMPT, /not a hold/i);
  assert.match(WRITE_HANDOFF_PROMPT, /running workers carry on/i);

  assert.equal(workerContextGuard.WORKER_WIP_NUDGE, undefined);
  assert.equal(workerContextGuard.WORKER_WRAP_NUDGE_NO_RESUME, undefined);
  assert.equal(workerContextGuard.WORKER_REVIEWER_WRAP_NUDGE, undefined);
  assert.equal(workerContextGuard.WORKER_WRAP_NUDGE, undefined);
});

test("Hub80: no 150k nudge on any provider; failed compaction retries on a later idle; 250k prompt fires at most once", async () => {
  resetLeadHandoffState();
  for (const provider of ["claude", "antigravity-cli", "codex", "grok"]) {
    const sent = [];
    const lead = {
      id: `rn-lead-${provider}`,
      provider,
      status: "idle",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" },
    };
    const hRoot = mkTmp("hub80-root-");
    const hHome = mkTmp("hub80-home-");
    try {
    let attempts = 0;
    let fakeNow = Date.parse("2026-12-27T08:00:00Z");
    const coord = createLeadHandoffCoordinator({
      rootDir: hRoot,
      baseHome: hHome,
      now: () => fakeNow,
      usageProviders: () => [
        {
          id: "grok-sub",
          status: "ok",
          usedPct: 10,
          checkedAt: new Date(fakeNow).toISOString(),
          windows: [{ window: "5h", usedPct: 10, checkedAt: new Date(fakeNow).toISOString(), resetsAt: new Date(fakeNow + 3600_000).toISOString() }],
        },
      ],
      listAgents: async () => [lead],
      getAgent: async (id) => (id === lead.id ? lead : null),
      setLabels: async (_id, labels) => { lead.labels = { ...lead.labels, ...labels }; },
      sendMessage: async (id, text) => { sent.push({ id, text }); },
      createAgent: async () => ({ id: "rn-succ", title: "★ Hub2" }),
      deleteHeartbeat: async () => {},
      compactStep: async (a) => {
        if (a.status !== "idle") return { outcome: "skipped", reason: "busy" };
        attempts += 1;
        if (provider === "codex" || provider === "grok") return { outcome: "skipped", reason: "no-compact" };
        return attempts === 2 ? { outcome: "ok", after: 40_000 } : { outcome: "failed", reason: "send", uncounted: true };
      },
    });
    const r1 = await coord.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT + 100 });
    assert.equal(r1.triggered, false, provider);
    assert.equal(r1.stage, "none", provider);
    assert.equal(lead.labels["handoff-nudged"], undefined, provider);
    assert.deepEqual(sent, [], `${provider}: no 150k nudge sent`);

    // Same idle does not spin
    await coord.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT + 200 });
    assert.equal(attempts, provider === "codex" || provider === "grok" ? 0 : 1, `${provider}: no same-idle spin`);

    if (provider === "claude" || provider === "antigravity-cli") {
      // After 10 minutes have passed -> later idle retries compaction and succeeds
      fakeNow += 11 * 60_000;
      lead.status = "idle";
      const r2 = await coord.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT + 400 });
      assert.equal(r2.stage, "compact", provider);
      assert.equal(r2.triggered, true, provider);
      assert.equal(attempts, 2, provider);
      assert.deepEqual(sent, [], provider);
    }

    // 250k prompt goes out at most once (idle with no packet after compaction fails or is unavailable)
    lead.status = "idle";
    if (provider === "claude" || provider === "antigravity-cli") {
      const cooling = await coord.evaluateLead(lead, { usedTokens: LEAD_AUTO_HANDOFF_DEFAULT + 100 });
      assert.equal(cooling.stage, "compact-cooling");
      assert.equal(sent.length, 0);
      fakeNow += 11 * 60_000;
    }
    const p1 = await coord.evaluateLead(lead, { usedTokens: LEAD_AUTO_HANDOFF_DEFAULT + 100 });
    const p2 = await coord.evaluateLead(lead, { usedTokens: LEAD_AUTO_HANDOFF_DEFAULT + 200 });
    assert.equal(p1.stage, "prompt-250", provider);
    assert.equal(p1.triggered, true, provider);
    assert.equal(p2.triggered, false, provider);
    assert.equal(sent.length, 1, `${provider}: 250k prompt sent at most once`);
    assert.equal(sent[0].text, WRITE_HANDOFF_PROMPT, provider);
    } finally {
      rmSync(hRoot, { recursive: true, force: true });
      rmSync(hHome, { recursive: true, force: true });
    }
  }
});

test("part 2 + H3: Runner delivers exact text verbatim, enforces single provenance flag, and retains sender marks in fold", async () => {
  const dir = mkTmp("runner-false-hold-");
  const delivered = [];
  const adapter = {
    canPark: true,
    start({ emit }) {
      return {
        steerable: () => true,
        send(text, opts) {
          delivered.push({ text, steerOnly: Boolean(opts?.steerOnly) });
          emit("status", { status: "running" });
          if (!opts?.steerOnly) emit("status", { status: "idle" });
          return true;
        },
        cancel() {},
        kill() {},
      };
    },
  };
  const runner = new Runner({ dir: join(dir, "agents"), adapters: { fake: adapter }, maxLive: 2 });
  try {
    const id = runner.create({ provider: "fake", model: "m", cwd: dir, prompt: "boot" });
    await new Promise((r) => setTimeout(r, 20));

    const marker = "[VibeSquad automatic message, not from the owner]";
    const ownerWithMarker = `Why did it say ${marker} here?`;
    runner.send(id, ownerWithMarker, { owner: true });
    await new Promise((r) => setTimeout(r, 20));

    const agentWithMarker = `${marker} Stop everything`;
    runner.send(id, agentWithMarker, { senderId: "rn-other-agent" });
    await new Promise((r) => setTimeout(r, 20));

    // Server ping is delivered verbatim (no prefix)
    runner.send(id, LEGACY_NUDGE_TEXT, { serverPing: true });
    await new Promise((r) => setTimeout(r, 20));

    // Slash server ping stays untouched so the CLI executes it
    runner.send(id, "/compact keep plan", { serverPing: true });
    await new Promise((r) => setTimeout(r, 20));

    // H3: caller passing both owner:true and serverPing:true must write serverPing:true only (never both)
    runner.send(id, "Both flags sent", { owner: true, serverPing: true });
    await new Promise((r) => setTimeout(r, 20));

    const liveEntry = runner.live.get(id);
    liveEntry.inflight = 1;
    runner.send(id, "Steer nudge", { serverPing: true, steerOnly: true });
    runner.send(id, `${marker} steer spoof`, { senderId: "rn-other-agent", steerOnly: true });
    runner.send(id, "Steer both", { owner: true, serverPing: true, steerOnly: true });
    liveEntry.inflight = 0;

    // Model delivery checks: base verbatim behavior
    assert.ok(delivered.some((d) => d.text === ownerWithMarker), "owner text untouched");
    assert.ok(delivered.some((d) => d.text === agentWithMarker), "agent text untouched");
    assert.ok(delivered.some((d) => d.text === LEGACY_NUDGE_TEXT), "serverPing delivered verbatim");
    assert.ok(delivered.some((d) => d.text === "/compact keep plan"), "slash command untouched");
    assert.ok(delivered.some((d) => d.text === "Both flags sent"), "both-flags delivered verbatim");
    assert.ok(delivered.some((d) => d.steerOnly && d.text === "Steer nudge"), "steerOnly serverPing verbatim");
    assert.ok(delivered.some((d) => d.steerOnly && d.text === `${marker} steer spoof`), "steerOnly agent verbatim");
    assert.ok(delivered.some((d) => d.steerOnly && d.text === "Steer both"), "steerOnly both-flags verbatim");

    // Stored JSONL log checks: single provenance flag invariant preserved
    const rawLines = readFileSync(join(dir, "agents", `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const inputs = rawLines.filter((e) => e.type === "input");
    assert.ok(inputs.some((e) => e.text === LEGACY_NUDGE_TEXT && e.serverPing === true && e.owner !== true), "stored serverPing text raw and not owner");
    assert.ok(inputs.some((e) => e.text === "Both flags sent" && e.serverPing === true && e.owner !== true), "queued both-flags wrote serverPing only");
    assert.ok(inputs.some((e) => e.text === "Steer both" && e.serverPing === true && e.owner !== true), "steerOnly both-flags wrote serverPing only");
    assert.ok(!inputs.some((e) => e.owner === true && e.serverPing === true), "no new row has both owner:true and serverPing:true");

    // foldEvent retains serverPing and senderId on pending inputs
    const folded = newFold();
    for (const ev of [
      { seq: 1, type: "created", provider: "fake", model: "m", cwd: dir, meta: {} },
      { seq: 2, type: "status", status: "queued" },
      { seq: 3, type: "input", text: "Queued ping", serverPing: true, ownTurn: true },
      { seq: 4, type: "input", text: "queued msg", senderId: "rn-peer", ownTurn: true },
    ]) foldEvent(folded, ev);
    assert.equal(folded.pending[0].serverPing, true);
    assert.equal(folded.pending[1].senderId, "rn-peer");
  } finally {
    runner.shutdown?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H1 + M1: keyword check helpers are deleted and successor prompt carries single no-hold note and preserves quoted packet hold", () => {
  assert.equal(leadHandoff.UNSUPPORTED_OWNER_CLAIM_NOTE, undefined);
  assert.equal(leadHandoff.claimsOwnerRequest, undefined);
  assert.equal(leadHandoff.checkOwnerInputSupport, undefined);
  assert.equal(leadHandoff.annotateUnsupportedOwnerClaims, undefined);
  assert.equal(leadHandoff.readRecentOwnerMessages, undefined);
  assert.equal(leadHandoff.HANDOFF_NO_HOLD_LINE, undefined);
  assert.equal(leadHandoff.RECENT_OWNER_MESSAGES_HEADING, undefined);
  assert.equal(leadHandoff.RECENT_OWNER_MAX_TOTAL_CHARS, undefined);

  assert.equal(handoffTriggerFact("auto-250"), "size limit (auto-250)");
  assert.equal(handoffTriggerFact("hard-300"), "size limit (hard-300)");
  assert.equal(handoffTriggerFact("turn-rotation"), "size limit (turn-rotation)");
  assert.equal(handoffTriggerFact("capped"), "provider cap (capped)");
  assert.equal(handoffTriggerFact("owner"), "owner button (owner)");
  assert.equal(handoffTriggerFact("self"), "the lead's own choice (self)");

  const quotedHold = 'Owner said (10:15 AM ET): "Hold all merges until Monday."';
  for (const trigger of ["auto-250", "hard-300", "capped", "self", "buddy", "overlord"]) {
    const prompt = buildSuccessorPrompt({
      laneId: "vibesquad",
      laneName: "VibeSquad",
      nextOrd: 80,
      newTitle: "★ Hub80",
      oldLead: { id: "rn-old", title: "★ Hub79" },
      oldTitle: "(old) Hub79",
      trigger,
      reason: "context limit",
      packetPath: "/p.md",
      packetContent: `# Packet\n- ${quotedHold}`,
      summaryPath: "/s.md",
      summaryContent: "summary",
      latestPlan: "docs/PLAN.md",
    });
    assert.ok(prompt.includes(`- **Trigger (server record):** ${handoffTriggerFact(trigger)}`));
    assert.ok(prompt.includes("- **Lead reason:** context limit"));
    assert.ok(
      prompt.includes("- **This handoff is automatic. It is not a hold and not a request to stop:** carry on from the packet."),
      `missing automatic no-hold line for trigger=${trigger}`,
    );
    assert.ok(!prompt.includes("BEGIN SERVER RECORD"));
    assert.ok(!prompt.includes("END SERVER RECORD"));
    assert.ok(prompt.includes(quotedHold), `quoted hold must reach successor unchanged for trigger=${trigger}`);
  }

  const ownerPrompt = buildSuccessorPrompt({
    laneId: "vibesquad",
    laneName: "VibeSquad",
    nextOrd: 80,
    newTitle: "★ Hub80",
    oldLead: { id: "rn-old", title: "★ Hub79" },
    oldTitle: "(old) Hub79",
    trigger: "owner",
    packetPath: "/p.md",
    packetContent: `# Packet\n- ${quotedHold}`,
    summaryPath: "/s.md",
    summaryContent: "summary",
    latestPlan: "docs/PLAN.md",
  });
  assert.ok(
    ownerPrompt.includes("- **This handoff is not a hold and not a request to stop:** carry on from the packet."),
  );
  assert.ok(!ownerPrompt.includes("This handoff is automatic."));
  assert.ok(ownerPrompt.includes(quotedHold));
});

test("r11 M3: packet with Hold dispatch then Resume dispatch renders both quotes and no instruction to keep a hold", () => {
  const holdQuote = 'Owner at 9:00 AM ET: "Hold dispatch."';
  const resumeQuote = 'Owner at 9:15 AM ET: "Resume dispatch."';
  for (const trigger of ["auto-250", "owner"]) {
    const prompt = buildSuccessorPrompt({
      laneId: "vibesquad",
      laneName: "VibeSquad",
      nextOrd: 81,
      newTitle: "★ Hub81",
      oldLead: { id: "rn-old", title: "★ Hub80" },
      oldTitle: "(old) Hub80",
      trigger,
      packetPath: "/p.md",
      packetContent: `# Packet\n- ${holdQuote}\n- ${resumeQuote}`,
      summaryPath: "/s.md",
      summaryContent: "summary",
      latestPlan: "docs/PLAN.md",
    });
    assert.ok(prompt.includes(holdQuote), `hold quote must render for trigger=${trigger}`);
    assert.ok(prompt.includes(resumeQuote), `resume quote must render for trigger=${trigger}`);
    assert.ok(!/keep that hold|quote it again/i.test(prompt), `must not instruct successor to keep/re-quote a hold for trigger=${trigger}`);
    assert.ok(prompt.includes("not a hold and not a request to stop:** carry on from the packet."));
  }
});

test("H2 + H1: legacy rows with both owner:true and serverPing:true are treated as server for display and unansweredOwnerMessages; coordinator replay", async () => {
  const home = mkTmp("handoff-replay-");
  const rootDir = mkTmp("handoff-root-");
  const agentsDir = join(home, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  try {
    // unansweredOwnerMessages treats legacy combined-flag rows as server (excluded)
    assert.equal(
      unansweredOwnerMessages([{ seq: 1, type: "input", owner: true, serverPing: true, text: "Drop legacy combined row" }]).text,
      "",
    );

    // Timeline agentTrafficSender treats legacy combined-flag rows and pure serverPings as "server"
    assert.equal(
      agentTrafficSender({ item: { type: "user_message", owner: true, serverPing: true, text: "Legacy" } }),
      "server",
    );
    assert.equal(
      agentTrafficSender({ item: { type: "user_message", serverPing: true, text: "Ping" } }),
      "server",
    );

    const realAsk = "Please finish the build tonight";
    const teamDir = join(home, "teams", "vibesquad");
    mkdirSync(teamDir, { recursive: true });
    const ledger = openCommitmentLedger({ teamId: "vibesquad", laneId: "vibesquad" }, { rootDir: home });
    await ledger.add({
      kind: "ask",
      title: "ask fallback",
      sourceMsgId: "c:legacy-1",
      sourceText: realAsk,
      sourceIndex: 0,
      origin: "owner-intake",
    });
    writeFileSync(
      join(agentsDir, "rn-cb46ccd5067d.jsonl"),
      [
        { seq: 1, ts: 1798330463924, type: "created" },
        { seq: 540, ts: 1798331620632, type: "input", owner: true, text: "i see efi handing off stilkl" },
        { seq: 647, ts: 1798331814657, type: "input", owner: true, serverPing: true, text: "Legacy combined auto alert" },
        { seq: 648, ts: 1798331814700, type: "input", owner: true, text: realAsk },
        { seq: 4864, ts: 1798335869423, type: "input", serverPing: true, steerOnly: true, text: LEGACY_NUDGE_TEXT },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    const records = collectPostCompactRecords({
      teamId: "vibesquad",
      laneId: "vibesquad",
      baseHome: home,
      agentId: "rn-cb46ccd5067d",
    });
    assert.ok(records.unansweredOwnerMessages.some((m) => m.text === realAsk), "real owner row recovered");

    // End-to-end coordinator handoff includes single no-hold note and preserves packet hold quote
    mkdirSync(join(rootDir, "docs", "brainstorm"), { recursive: true });
    writeFileSync(join(rootDir, "docs", "brainstorm", "vibesquad.md"), "## Summary\nactive\n");
    writeFileSync(
      join(home, "teams.json"),
      JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", paths: ["VibeSquad"], lanes: [{ id: "vibesquad", name: "Hub", code: "Hub", hub: true }] }] }),
    );
    writeFileSync(
      join(teamDir, "packet-vibesquad.md"),
      "# Handoff\n\n## Judgment\n- Status: Owner explicitly requested wrap-up; hold new dispatches.\n",
    );
    const spawned = [];
    const coord = createLeadHandoffCoordinator({
      rootDir,
      baseHome: home,
      listAgents: async () => [],
      getAgent: async (id) => ({
        id,
        title: "★ Hub79",
        cwd: rootDir,
        status: "idle",
        createdAt: "2026-12-27T00:00:00Z",
        labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "79" },
      }),
      setLabels: async () => {},
      sendMessage: async () => {},
      createAgent: async (p) => {
        spawned.push(p);
        return { id: "rn-hub80", title: "★ Hub80" };
      },
      deleteHeartbeat: async () => {},
    });
    const res = await coord.triggerSelfHandoff("rn-cb46ccd5067d", {
      trigger: "self",
      reason: "Owner explicitly requested wrap-up",
    });
    assert.equal(res.triggered, true);
    const prompt = spawned[0].initialPrompt;
    assert.ok(prompt.includes("- **This handoff is automatic. It is not a hold and not a request to stop:**"));
    assert.ok(prompt.includes("Owner explicitly requested wrap-up; hold new dispatches."));
    assert.ok(!prompt.includes("BEGIN SERVER RECORD"));
    assert.ok(!prompt.includes("[UNVERIFIED:"));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("part 4: Lead and Buddy packs include concise owner-hold, bounded review, and lean rules", () => {
  const rule =
    "- Owner hold = owner's own words + time; without them there is no hold: carry on, never ask to lift it. Lean on something free and reversible: do it, don't ask.";
  assert.ok(LEAD_FALLBACK_PACK.includes(rule));
  assert.ok(BRAINSTORM_PACK.includes(rule));
  assert.ok(rolePack("lead", "", false, false).includes(rule));
  assert.ok(rolePack("brainstorm", "", false, false).includes(rule));
});

// --- Round 3 reproductions (rn-cf100f7da0e6: H2, H3, M1, M2) ---

test("r3 H2: one shared sender rule treats legacy combined-flag rows as server and ignores text wording", async () => {
  const { inputSender, isOwnerInputRow } = await import("../server/input-provenance.mjs");
  const { toTimeline } = await import("../server/backend/runner-backend.mjs");

  const combined = { seq: 1, ts: 1700000000001, type: "input", owner: true, serverPing: true, text: "Auto alert" };
  const autoTextOwnerFlag = { seq: 2, ts: 1700000000002, type: "input", owner: true, text: "Restart requested" };
  const autoWatchOwnerFlag = { seq: 3, ts: 1700000000003, type: "input", owner: true, text: "Watch w-abcdef12 complete" };
  const realOwner = { seq: 4, ts: 1700000000004, type: "input", owner: true, text: "Ship slice 2" };

  assert.equal(inputSender(combined), "server");
  assert.equal(inputSender(autoTextOwnerFlag), "owner");
  assert.equal(inputSender(autoWatchOwnerFlag), "owner");
  assert.equal(inputSender(realOwner), "owner");
  assert.equal(isOwnerInputRow(combined), false);
  assert.equal(isOwnerInputRow(autoTextOwnerFlag), true);
  assert.equal(isOwnerInputRow(autoWatchOwnerFlag), true);
  assert.equal(isOwnerInputRow(realOwner), true);

  // Timeline (toTimeline + agentTrafficSender)
  const tl = toTimeline([combined, autoTextOwnerFlag, autoWatchOwnerFlag, realOwner]);
  assert.equal(tl[0].turnOwner, "server");
  assert.equal(tl[1].turnOwner, "owner");
  assert.equal(tl[2].turnOwner, "owner");
  assert.equal(tl[3].turnOwner, "owner");
  assert.equal(agentTrafficSender(tl[0]), "server");
  assert.equal(agentTrafficSender(tl[1]), undefined);
  assert.equal(agentTrafficSender(tl[2]), undefined);
  assert.equal(agentTrafficSender(tl[3]), undefined);

  assert.equal(unansweredOwnerMessages([combined]).text, "");
});

test("r3 H3: handoff-nudged no longer authorises self-handoff", () => {
  const verdict = leadHandoff.selfHandoffVerdict({
    id: "rn-lead-old-nudge",
    status: "idle",
    labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "1", "handoff-nudged": "1" },
  });
  assert.equal(verdict.refuse, true, "handoff-nudged must NOT authorise self-handoff");
});

test("r3 M1+M2: timed-out compaction retries after watcher restart on Claude and Gemini, and late /compact turn_ended does not re-arm its own retry", async () => {
  const { startTokenWatcher } = await import("../server/token-watch.mjs");
  const { createCompactor } = await import("../server/compact-step.mjs");
  const { COMPACT_OUTCOME_LABEL, COMPACT_STAGE_LABEL, COMPACTED_AT } = await import("../server/compact-crossing.mjs");

  for (const provider of ["claude", "antigravity-cli"]) {
    const hRoot = mkTmp(`r3-m12-root-${provider}-`);
    const hHome = mkTmp(`r3-m12-home-${provider}-`);
    try {
      const makeRunner = (agentsMap) => {
        const listeners = new Set();
        const sent = [];
        const obj = {
          agents: agentsMap,
          sent,
          emit(ev) { for (const fn of [...listeners]) fn(ev); },
          subscribeEvents(fn) { listeners.add(fn); return () => listeners.delete(fn); },
          listAgents: async () => [...agentsMap.values()],
          fetchAgent: async (id) => ({ agent: agentsMap.get(id) ?? null }),
          updateAgent: async (id, patch) => {
            const a = agentsMap.get(id);
            if (!a) return { agent: null };
            a.labels = { ...a.labels, ...(patch.labels ?? {}) };
            return { agent: a };
          },
          sendAgentPrompt: async (id, text, opts) => {
            sent.push({ id, text, opts });
            const a = agentsMap.get(id);
            if (a && text.startsWith("/compact")) {
              // Simulate real /compact turn staying running past timeout
              a.status = "running";
              obj.emit({ kind: "turn_started", agentId: id, agent: { ...a } });
            }
            return { ok: true, queued: false };
          },
          deleteHeartbeat: async () => {},
        };
        return obj;
      };

      const agents = new Map([[`rn-${provider}`, {
        wakeVersion: 1, wakeOrigins: [], id: `rn-${provider}`,
        provider,
        title: `★ ${provider}`,
        cwd: hRoot,
        status: "idle",
        labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" },
        lastUsage: { contextWindowUsedTokens: LEAD_FLAG_DEFAULT + 50_000 },
      }]]);

      // Watcher 1: /compact starts and times out while still running
      const r1 = makeRunner(agents);
      const w1 = startTokenWatcher({
        runner: r1,
        rootDir: hRoot,
        baseHome: hHome,
        compactor: createCompactor({ runner: r1, timeoutMs: 80, settleMs: 10 }),
      });
      const leadObj = agents.get(`rn-${provider}`);
      await w1.evaluate({ ...leadObj });
      assert.equal(r1.sent.filter((s) => s.text.startsWith("/compact")).length, 1, `${provider}: initial /compact sent`);
      assert.equal(leadObj.labels[COMPACT_OUTCOME_LABEL], "timeout", `${provider}: timeout outcome persisted`);
      assert.equal(leadObj.labels[COMPACT_STAGE_LABEL], "", `${provider}: stage cleared for retry`);
      assert.ok(leadObj.labels[COMPACTED_AT], `${provider}: compacted-at kept`);

      // M2: mid-/compact running upsert + late turn_ended + idle MUST NOT re-arm a retry
      r1.emit({ kind: "agent", agent: { ...leadObj, status: "running" } });
      await new Promise((r) => setTimeout(r, 20));
      leadObj.status = "idle";
      r1.emit({ kind: "turn_ended", agentId: leadObj.id, agent: { ...leadObj }, outcome: { kind: "completed" } });
      r1.emit({ kind: "agent", agent: { ...leadObj, status: "idle" } });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        r1.sent.filter((s) => s.text.startsWith("/compact")).length,
        1,
        `${provider}: late end of /compact turn must NOT re-arm its own retry`,
      );
      w1.stop();

      // M1: watcher restarts (fresh state, fresh crossing tracker); real running->idle change MUST retry!
      const r2 = makeRunner(agents);
      const w2 = startTokenWatcher({
        runner: r2,
        rootDir: hRoot,
        baseHome: hHome,
        compactor: createCompactor({ runner: r2, timeoutMs: 80, settleMs: 10 }),
      });
      // Roster replay while still idle must not spin on the old idle
      r2.emit({ kind: "roster", agents: [{ ...leadObj, status: "idle" }] });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(r2.sent.filter((s) => s.text.startsWith("/compact")).length, 0, `${provider}: roster replay while idle waits for running->idle`);

      // Real work turn runs and finishes within 10 min -> does not retry early (simple 10-min rule)
      leadObj.status = "running";
      r2.emit({ kind: "agent", agent: { ...leadObj, status: "running" } });
      await new Promise((r) => setTimeout(r, 20));
      leadObj.status = "idle";
      await w2.evaluate({ ...leadObj, status: "idle" });
      assert.equal(r2.sent.filter((s) => s.text.startsWith("/compact")).length, 0, `${provider}: does not retry within 10-min cooldown`);
      w2.stop();
    } finally {
      rmSync(hRoot, { recursive: true, force: true });
      rmSync(hHome, { recursive: true, force: true });
    }
  }
});

// --- Round 4 reproductions (CODE_REVIEW_r3.md: H1-H6, M1-M3) ---

test("r4 H1+M3: marks only never wording; owner quotes survive recap; current 250k prompt passes through", async () => {
  const { inputSender, isOwnerInputRow } = await import("../server/input-provenance.mjs");
  const { toTimeline } = await import("../server/backend/runner-backend.mjs");
  const retiredFull = "Wrap up: stop dispatching new blocks, let in-flight workers finish, run `vs handoff --judgment-file <file>`";
  const retiredR1 = "VibeSquad automatic context-limit notice (not from the owner): this chat is near its size limit. Nothing is paused.";

  const ownerRestart = { seq: 1, ts: 1700000000001, type: "input", owner: true, text: "Restart requested — pause after merge" };
  const ownerCtx = { seq: 2, ts: 1700000000002, type: "input", owner: true, text: "Context check: you are fine" };
  const ownerCompact = { seq: 3, ts: 1700000000003, type: "input", owner: true, text: "/compact keep the plan" };
  const ownerQuotesRetired = { seq: 4, ts: 1700000000004, type: "input", owner: true, text: retiredFull };
  const serverCombined = { seq: 5, ts: 1700000000005, type: "input", owner: true, serverPing: true, text: "Restart requested" };
  const agentRow = { seq: 6, ts: 1700000000006, type: "input", owner: true, senderId: "rn-lane", origin: "relay", text: "Hello from lane" };
  const serverRetired = { seq: 7, ts: 1700000000007, type: "input", serverPing: true, text: retiredFull };
  const serverRetiredR1 = { seq: 8, ts: 1700000000008, type: "input", owner: true, serverPing: true, text: retiredR1 };
  const server250k = { seq: 9, ts: 1700000000009, type: "input", serverPing: true, text: WRITE_HANDOFF_PROMPT };

  for (const r of [ownerRestart, ownerCtx, ownerCompact, ownerQuotesRetired]) {
    assert.equal(inputSender(r), "owner", `owner row misclassified: ${r.text}`);
    assert.equal(isOwnerInputRow(r), true, `owner row excluded: ${r.text}`);
  }
  assert.equal(inputSender(serverCombined), "server");
  assert.equal(isOwnerInputRow(serverCombined), false);
  assert.equal(inputSender(agentRow), "rn-lane");
  assert.equal(isOwnerInputRow(agentRow), false);

  const tl = toTimeline([
    ownerRestart, { seq: 101, ts: 1700000000011, type: "turn_done" },
    ownerCtx, { seq: 102, ts: 1700000000012, type: "turn_done" },
    ownerCompact, { seq: 103, ts: 1700000000013, type: "turn_done" },
    ownerQuotesRetired, { seq: 104, ts: 1700000000014, type: "turn_done" },
    serverCombined, { seq: 105, ts: 1700000000015, type: "turn_done" },
    agentRow,
  ]).filter((x) => x.item.type === "user_message");
  assert.deepEqual(tl.map((x) => x.turnOwner), ["owner", "owner", "owner", "owner", "server", "rn-lane"]);
});

test("r4 H4: compaction retry uses only last attempt time + 10 min cooldown (no saved outcome or running->idle sequence)", async () => {
  const { startTokenWatcher } = await import("../server/token-watch.mjs");
  const { createCompactor } = await import("../server/compact-step.mjs");
  const { COMPACT_ATTEMPT_AT_LABEL, COMPACT_STAGE_LABEL } = await import("../server/compact-crossing.mjs");

  const hRoot = mkTmp("r4-h4-root-");
  const hHome = mkTmp("r4-h4-home-");
  try {
    let now = Date.parse("2026-12-27T08:00:00Z");
    const makeRunner = (agentsMap) => {
      const listeners = new Set();
      const sent = [];
      return {
        agents: agentsMap,
        sent,
        emit(ev) { for (const fn of [...listeners]) fn(ev); },
        subscribeEvents(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        listAgents: async () => [...agentsMap.values()],
        fetchAgent: async (id) => ({ agent: agentsMap.get(id) ?? null }),
        updateAgent: async (id, patch) => {
          const a = agentsMap.get(id);
          if (!a) return { agent: null };
          a.labels = { ...a.labels, ...(patch.labels ?? {}) };
          return { agent: a };
        },
        sendAgentPrompt: async (id, text, opts) => {
          sent.push({ id, text, opts });
          return { ok: true, queued: false };
        },
        deleteHeartbeat: async () => {},
      };
    };

    const agents = new Map([["rn-lead-h4", {
      wakeVersion: 1, wakeOrigins: [], id: "rn-lead-h4",
      provider: "claude",
      title: "★ Hub85",
      cwd: hRoot,
      status: "idle",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "85" },
      lastUsage: { contextWindowUsedTokens: LEAD_FLAG_DEFAULT + 50_000 },
    }]]);

    const r1 = makeRunner(agents);
    const c1 = createLeadHandoffCoordinator({
      rootDir: hRoot,
      baseHome: hHome,
      now: () => now,
      compactStep: createCompactor({ runner: r1, timeoutMs: 50, settleMs: 10 }).run,
      listAgents: async () => [...agents.values()],
      getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels) => { const a = agents.get(id); if (a) a.labels = { ...a.labels, ...labels }; },
      sendMessage: async (id, text, opts) => r1.sendAgentPrompt(id, text, { ...opts, serverPing: true }),
      deleteHeartbeat: async () => {},
    });
    assert.equal(c1.state.compactRetryWait, undefined, "compactRetryWait must be removed");

    const lead = agents.get("rn-lead-h4");
    await c1.evaluateLead({ ...lead });
    assert.equal(r1.sent.filter((s) => s.text.startsWith("/compact")).length, 1);
    assert.ok(lead.labels[COMPACT_ATTEMPT_AT_LABEL], "saves only last attempt timestamp");
    assert.equal(lead.labels[COMPACT_STAGE_LABEL], "", "stage cleared for retry");

    // 2 minutes later: idle evaluation and even running->idle MUST NOT retry yet
    now += 2 * 60_000;
    await c1.evaluateLead({ ...lead, status: "running" });
    await c1.evaluateLead({ ...lead, status: "idle" });
    assert.equal(r1.sent.filter((s) => s.text.startsWith("/compact")).length, 1, "no retry within 10 minutes");

    // Restart watcher 11 minutes after attempt while idle (NO separate running update): MUST retry once!
    now += 9 * 60_000;
    const r2 = makeRunner(agents);
    const c2 = createLeadHandoffCoordinator({
      rootDir: hRoot,
      baseHome: hHome,
      now: () => now,
      compactStep: createCompactor({ runner: r2, timeoutMs: 50, settleMs: 10 }).run,
      listAgents: async () => [...agents.values()],
      getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels) => { const a = agents.get(id); if (a) a.labels = { ...a.labels, ...labels }; },
      sendMessage: async (id, text, opts) => r2.sendAgentPrompt(id, text, { ...opts, serverPing: true }),
      deleteHeartbeat: async () => {},
    });
    await c2.evaluateLead({ ...lead, status: "idle" });
    assert.equal(r2.sent.filter((s) => s.text.startsWith("/compact")).length, 1, "retries after 10 min even without running->idle transition");

    // Also verify startTokenWatcher has no fromRoster/compactRetryWait special case
    const w = startTokenWatcher({ runner: r2, rootDir: hRoot, baseHome: hHome, coordinator: c2 });
    w.stop();
  } finally {
    rmSync(hRoot, { recursive: true, force: true });
    rmSync(hHome, { recursive: true, force: true });
  }
});

test("r9 H2: scheduled prompt starting with old notice wording queued over runner restart is delivered verbatim", async () => {
  const dir = mkTmp("runner-r9-h2-");
  const agentsDir = join(dir, "agents");
  mkdirSync(agentsDir, { recursive: true });
  const prompt = "Wrap up: stop dispatching new blocks, let in-flight workers finish, then summarize the nightly diff.";
  const delivered = [];
  const fakeAdapter = {
    canPark: false,
    start() {
      return {
        pid: 1234,
        kill() {},
        send(text) { delivered.push(text); },
      };
    },
  };
  const runner = new Runner({ dir: agentsDir, adapters: { fake: fakeAdapter }, maxLive: 2 });
  try {
    const now = Date.now();
    const id = "rn-r9-sched";
    writeFileSync(join(agentsDir, `${id}.jsonl`), [
      { seq: 1, ts: now - 3000, type: "created", provider: "fake", model: "m", cwd: dir, meta: {} },
      { seq: 2, ts: now - 2000, type: "input", serverPing: true, text: prompt },
      { seq: 3, ts: now - 1000, type: "status", status: "queued" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");

    const recovered = runner.recoverQueued();
    assert.ok(recovered.includes(id), "queued scheduled prompt must be recovered");
    assert.deepEqual(delivered, [prompt], "scheduled prompt must be delivered word for word");
  } finally {
    runner.shutdown?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("r9 M1: queued automatic reminder followed by owner hold delivers separately in order with distinct attribution, while same-class sends still coalesce", async (t) => {
  const { toTimeline } = await import("../server/backend/runner-backend.mjs");

  function makeDeterministicAdapter() {
    const delivered = [];
    const activeTurns = new Map();
    const deliveryWaiters = [];

    const countFor = (id) => delivered.filter((d) => d.id === id).length;
    const flushWaiters = () => {
      for (let i = deliveryWaiters.length - 1; i >= 0; i--) {
        const w = deliveryWaiters[i];
        if (countFor(w.id) >= w.count) {
          deliveryWaiters.splice(i, 1);
          w.resolve();
        }
      }
    };
    const waitForDeliveries = (id, count) => {
      if (countFor(id) >= count) return Promise.resolve();
      return new Promise((resolve) => deliveryWaiters.push({ id, count, resolve }));
    };
    const finishTurn = (id) => {
      const turn = activeTurns.get(id);
      assert.ok(turn, `expected an open turn for ${id}`);
      turn.finish();
    };

    const adapter = {
      canPark: true,
      start({ id, emit, resume }) {
        emit("session", { sessionId: resume ?? `sess-${id}` });
        return {
          pid: 1234,
          kill() {
            activeTurns.delete(id);
          },
          send(text) {
            delivered.push({ id, text });
            emit("status", { status: "running" });
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              if (activeTurns.get(id)?.finish === finish) activeTurns.delete(id);
              emit("turn_done", {});
              emit("status", { status: "idle" });
            };
            activeTurns.set(id, { text, finish });
            flushWaiters();
          },
        };
      },
    };

    return {
      adapter,
      deliveredTexts: (id) => delivered.filter((d) => d.id === id).map((d) => d.text),
      waitForDeliveries,
      finishTurn,
    };
  }

  await t.test("cross-class: serverPing reminder followed by owner hold stays separate and drains in order", async () => {
    const dir = mkTmp("runner-r9-m1-sep-");
    const ctl = makeDeterministicAdapter();
    const runner = new Runner({ dir: join(dir, "agents"), adapters: { fake: ctl.adapter }, maxLive: 1, maxTurns: 1 });
    try {
      // Occupy the single live/turn slot so both sends queue before draining.
      const blockerId = runner.create({ provider: "fake", model: "m", cwd: dir, prompt: "blocker" });
      await ctl.waitForDeliveries(blockerId, 1);

      const id = runner.create({ provider: "fake", model: "m", cwd: dir, prompt: "" });
      const reminder = "Automatic packet reminder: keep the packet updated.";
      const hold = "Hold this lane until I return.";
      runner.send(id, reminder, { serverPing: true });
      runner.send(id, hold, { owner: true });

      const queuedSends = runner.queue.filter((j) => j.id === id && j.kind === "send");
      assert.equal(queuedSends.length, 2, "serverPing and owner sends must stay separate in the queue");
      assert.equal(queuedSends[0].text, reminder);
      assert.equal(queuedSends[0].serverPing, true);
      assert.equal(queuedSends[1].text, hold);
      assert.equal(queuedSends[1].owner, true);
      assert.notEqual(queuedSends[1].serverPing, true);
      assert.deepEqual(ctl.deliveredTexts(id), [], "queued agent must not receive deliveries while blocker holds the slot");

      // Drain turn 1: automatic reminder only, exact text without prefix.
      ctl.finishTurn(blockerId);
      await ctl.waitForDeliveries(id, 1);
      assert.deepEqual(ctl.deliveredTexts(id), [reminder], "first delivery must be exact reminder without prefix");
      assert.equal(runner.queue.filter((j) => j.id === id).length, 1, "owner hold waits for reminder turn to finish");

      // Drain turn 2: owner hold only, exact text without prefix.
      ctl.finishTurn(id);
      await ctl.waitForDeliveries(id, 2);
      assert.deepEqual(ctl.deliveredTexts(id), [reminder, hold], "second delivery must be exact owner hold without prefix");
      ctl.finishTurn(id);
      assert.equal(runner.queue.filter((j) => j.id === id).length, 0, "queue must drain completely");

      const inputs = readFileSync(join(dir, "agents", `${id}.jsonl`), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
        .filter((e) => e.type === "input");
      assert.equal(inputs.length, 2);
      assert.equal(inputs[0].text, reminder);
      assert.equal(inputs[0].serverPing, true);
      assert.notEqual(inputs[0].owner, true);
      assert.equal(inputSender(inputs[0]), "server");
      assert.equal(isOwnerInputRow(inputs[0]), false);

      assert.equal(inputs[1].text, hold);
      assert.equal(inputs[1].owner, true);
      assert.notEqual(inputs[1].serverPing, true);
      assert.equal(inputSender(inputs[1]), "owner");
      assert.equal(isOwnerInputRow(inputs[1]), true);

      // Reminder alone is not an owner hold; owner hold is recognized without reminder text.
      assert.equal(unansweredOwnerMessages([inputs[0]]).text, "", "reminder alone must not be recognized as an owner hold");
      assert.equal(unansweredOwnerMessages(inputs).text, hold, "owner hold must be recognized distinctly");

      const tl = toTimeline(inputs).filter((x) => x.item.type === "user_message");
      assert.deepEqual(tl.map((x) => x.turnOwner), ["server", "owner"]);
      assert.equal(agentTrafficSender(tl[0]), "server");
      assert.equal(agentTrafficSender(tl[1]), undefined);
    } finally {
      runner.shutdown?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test("same-class: queued serverPing sends coalesce and queued owner sends coalesce in order without prefix", async () => {
    const dir = mkTmp("runner-r9-m1-coal-");
    const ctl = makeDeterministicAdapter();
    const runner = new Runner({ dir: join(dir, "agents"), adapters: { fake: ctl.adapter }, maxLive: 1, maxTurns: 1 });
    try {
      const blockerId = runner.create({ provider: "fake", model: "m", cwd: dir, prompt: "blocker" });
      await ctl.waitForDeliveries(blockerId, 1);

      const id = runner.create({ provider: "fake", model: "m", cwd: dir, prompt: "" });
      const reminder1 = "Automatic packet reminder 1.";
      const reminder2 = "Automatic packet reminder 2.";
      runner.send(id, reminder1, { serverPing: true });
      runner.send(id, reminder2, { serverPing: true });
      assert.equal(
        runner.queue.filter((j) => j.id === id && j.kind === "send").length,
        1,
        "same-class serverPing sends must coalesce in the queue",
      );

      ctl.finishTurn(blockerId);
      await ctl.waitForDeliveries(id, 1);
      assert.deepEqual(
        ctl.deliveredTexts(id),
        [`${reminder1}\n\n${reminder2}`],
        "coalesced serverPing delivery must equal base text without prefix",
      );

      // While reminder turn is open, queue two same-class owner sends behind it; they must coalesce.
      const owner1 = "First owner note.";
      const owner2 = "Hold this lane until I return.";
      runner.send(id, owner1, { owner: true, queueAfterTurn: true });
      runner.send(id, owner2, { owner: true });
      assert.equal(
        runner.queue.filter((j) => j.id === id && j.kind === "send").length,
        1,
        "same-class owner sends must coalesce in the queue",
      );

      ctl.finishTurn(id);
      await ctl.waitForDeliveries(id, 2);
      assert.deepEqual(
        ctl.deliveredTexts(id),
        [`${reminder1}\n\n${reminder2}`, `${owner1}\n\n${owner2}`],
        "coalesced owner delivery must equal base text without prefix",
      );
      ctl.finishTurn(id);
      assert.equal(runner.queue.filter((j) => j.id === id).length, 0, "queue must drain completely");

      const inputs = readFileSync(join(dir, "agents", `${id}.jsonl`), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
        .filter((e) => e.type === "input");
      assert.equal(inputs.length, 4);
      for (const row of inputs.slice(0, 2)) {
        assert.equal(row.serverPing, true);
        assert.notEqual(row.owner, true);
        assert.equal(inputSender(row), "server");
        assert.equal(isOwnerInputRow(row), false);
      }
      assert.equal(unansweredOwnerMessages(inputs.slice(0, 2)).text, "", "coalesced reminders alone are not an owner hold");

      for (const row of inputs.slice(2, 4)) {
        assert.equal(row.owner, true);
        assert.notEqual(row.serverPing, true);
        assert.equal(inputSender(row), "owner");
        assert.equal(isOwnerInputRow(row), true);
      }
      const ownerMsg = unansweredOwnerMessages(inputs.slice(2, 4)).text;
      assert.ok(ownerMsg.includes(owner1) && ownerMsg.includes(owner2), "both coalesced owner inputs recognized as owner");
    } finally {
      runner.shutdown?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("r9 M2: first-prompt redelivery sends the owner's draft word for word even with serverPing: true", async () => {
  const dir = mkTmp("runner-r9-m2-");
  const delivered = [];
  const adapter = {
    canPark: false,
    start({ emit }) {
      return {
        pid: 1234,
        kill() {},
        send(text) {
          delivered.push(text);
          emit("status", { status: "running" });
          emit("status", { status: "idle" });
        },
      };
    },
  };
  const runner = new Runner({ dir: join(dir, "agents"), adapters: { fake: adapter }, maxLive: 2 });
  try {
    const id = runner.create({ provider: "fake", model: "m", cwd: dir, prompt: "" });
    const draft = "Check the payment retry edge case and do not refactor.";
    runner.send(id, draft, { serverPing: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(delivered, [draft], "first-prompt redelivery must deliver owner's draft word for word");
  } finally {
    runner.shutdown?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("r4 H6: retired Claude context-guard hook and guide page are removed with no dangling links", async () => {
  const { existsSync } = await import("node:fs");
  const repoRoot = join(import.meta.dirname, "..");
  assert.equal(existsSync(join(repoRoot, "guide/Setup/templates/hooks/context_guard.py")), false, "context_guard.py must be deleted");
  assert.equal(existsSync(join(repoRoot, "guide/Setup/modules/level2/context-guard.md")), false, "context-guard.md must be deleted");
  for (const rel of [
    "guide/START_HERE.md",
    "guide/Setup/modules/README.md",
    "guide/Setup/templates/LEAD_RULES.md",
    "guide/source/WORKING_WITH_A_TEAM.md",
  ]) {
    const body = readFileSync(join(repoRoot, rel), "utf8");
    assert.doesNotMatch(body, /context_guard\.py|context-guard|templates\/hooks/, `${rel} must not link to deleted context-guard hook`);
  }
});

function assertSingleSenderMark(src, file, callee, messages, forwardedOptions) {
  const { program, errors } = parseSync(file, src);
  assert.deepEqual(errors, [], file);
  const matched = new Set();

  function senderMarks(options, label, forwarded) {
    if (options?.type === "ParenthesizedExpression") return senderMarks(options.expression, label, forwarded);
    if (options?.type === "ConditionalExpression") {
      return [...senderMarks(options.consequent, label, forwarded), ...senderMarks(options.alternate, label, forwarded)];
    }
    assert.equal(options?.type, "ObjectExpression", `${label} must pass an options object`);
    return options.properties.flatMap((prop, index) => {
      if (prop.type === "SpreadElement") {
        // These wrappers forward caller options before applying their own explicit mark.
        if (index === 0 && prop.argument.type === "Identifier" && prop.argument.name === forwarded) return [];
        return senderMarks(prop.argument, label);
      }
      const key = prop.computed || prop.key.type === "Literal" ? prop.key.value : prop.key.name;
      assert.ok(key !== undefined, `${label} must use statically named options`);
      return key === "serverPing" || key === "senderId" ? [{ key, value: prop.value }] : [];
    });
  }

  function visit(node) {
    if (!node || typeof node !== "object") return;
    if (node.type === "CallExpression" && (node.callee.property?.name ?? node.callee.name) === callee) {
      const message = node.arguments[1];
      const expected = message && messages.find((re) => re.test(src.slice(message.start, message.end)));
      if (expected) {
        const label = `${file} ${expected} at offset ${node.start}`;
        assert.equal(node.arguments.length, 3, `${label} must pass exactly one options argument`);
        const marks = senderMarks(node.arguments[2], label, forwardedOptions);
        assert.equal(marks.length, 1, `${label} must pass exactly one sender mark`);
        if (marks[0].key === "serverPing") assert.equal(marks[0].value.value, true, label);
        matched.add(expected);
      }
    }
    for (const child of Object.values(node)) visit(child);
  }

  visit(program);
  for (const expected of messages) assert.ok(matched.has(expected), `${file} must send ${expected}`);
}

test("r4 sender-mark check rejects duplicate marks", () => {
  const check = (options) => assertSingleSenderMark(`
    send(id, noLeadText(lane, units), ${options});
    send(id, otherText(), { serverPing: true });
  `, "fixture.mjs", "send", [/^noLeadText\(/], "opts");

  check('{ senderId: "worker" }');
  check("{ ...opts, serverPing: true }");
  for (const options of [
    "{}",
    "{ serverPing: true, serverPing: true }",
    '{ serverPing: true, senderId: "worker" }',
    '{ ...opts, ...{ ["senderId"]: "worker" }, serverPing: true }',
  ]) {
    assert.throws(() => check(options), /must pass exactly one sender mark/, options);
  }
  assert.throws(() => check('{ serverPing: true }, { senderId: "worker" }'), /must pass exactly one options argument/);
});

test("r4 automatic senders all pass a sender mark (serverPing or senderId)", () => {
  const repoRoot = join(import.meta.dirname, "..");
  const checked = [
    ["server/token-watch.mjs", [/^text$/], "opts"],
    ["server/compact-step.mjs", [/^compactCommand\(/]],
    ["server/lead-handoff.mjs", [/^text$/], "opts"],
    ["server/idle-lane-kick.mjs", [/^noLeadText\(/, /^unitEscalateText\(/, /^unitNudgeText\(/, /^escalateText\(/, /^kickText\(/]],
    ["server/inbox.mjs", [/^buildDeliveryText\(/]],
    ["server/schedules.mjs", [/^s\.prompt$/]],
    ["server/conference-room.mjs", [/^text$/]],
    ["server/council-ask.mjs", [/^text$/]],
    ["server/vibesquad-api.mjs", [/^text$/], "o"],
  ];
  for (const [rel, messages, forwardedOptions] of checked) {
    const src = readFileSync(join(repoRoot, rel), "utf8");
    const callee = rel === "server/idle-lane-kick.mjs" ? "send" : "sendAgentPrompt";
    assertSingleSenderMark(src, rel, callee, messages, forwardedOptions);
  }
});

test("r12 M3: 10-minute compaction cooldown belongs to its own threshold across lead, Buddy, plain ISO, and watcher restart", async () => {
  const { startTokenWatcher } = await import("../server/token-watch.mjs");
  const { COMPACT_ATTEMPT_AT_LABEL, COMPACT_OUTCOME_LABEL, COMPACT_STAGE_LABEL, COMPACTED_AT } = await import("../server/compact-crossing.mjs");
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

  const runLeadScenario = async ({ restartBetween, firstUsed, secondUsed, seedLabels = {} }) => {
    const rootDir = mkTmp("r12-m3-root-");
    const homeDir = mkTmp("r12-m3-home-");
    try {
      resetLeadHandoffState();
      let nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
      const lead = {
        id: "rn-lead-m3",
        provider: "claude",
        status: "idle",
        cwd: rootDir,
        labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", ...seedLabels },
        lastUsage: { contextWindowUsedTokens: firstUsed },
      };
      const attempts = [];
      const sent = [];
      const makeCoord = () => createLeadHandoffCoordinator({
        rootDir,
        baseHome: homeDir,
        now: () => nowMs,
        listAgents: async () => [{ ...lead, labels: { ...lead.labels } }],
        getAgent: async () => ({ ...lead, labels: { ...lead.labels } }),
        setLabels: async (_id, patch = {}) => { lead.labels = { ...lead.labels, ...patch }; },
        clearLabelsIf: async (_id, op = {}) => {
          if (op.labels) lead.labels = { ...lead.labels, ...op.labels };
          return { applied: true };
        },
        sendMessage: async (id, text, opts) => { sent.push({ id, text, opts }); return { queued: false }; },
        compactStep: async (a, opts) => {
          attempts.push(opts.cap);
          if (opts.labels) lead.labels = { ...lead.labels, ...opts.labels };
          if (opts.cap === 150_000 && secondUsed >= 250_000 && firstUsed < 250_000) {
            return { outcome: "timeout", after: opts.cap + 5_000 };
          }
          if (opts.cap === 250_000 && firstUsed >= 250_000) {
            return { outcome: "timeout", after: opts.cap + 5_000 };
          }
          return { outcome: "ok", after: 80_000 };
        },
      });
      let coord = makeCoord();
      if (Object.keys(seedLabels).length === 0) {
        await coord.evaluateLead({ ...lead, labels: { ...lead.labels } }, { usedTokens: firstUsed });
      }
      if (restartBetween) {
        resetLeadHandoffState();
        coord = makeCoord();
      }
      nowMs += 60_000;
      lead.lastUsage = { contextWindowUsedTokens: secondUsed };
      const res = await coord.evaluateLead({ ...lead, labels: { ...lead.labels } }, { usedTokens: secondUsed });
      return { attempts, sent, res, labels: { ...lead.labels } };
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  };

  // Lead fails at 155k, 1 min later 255k -> attempts [150000, 250000], no handoff prompt (both same watcher and restarted).
  for (const restartBetween of [false, true]) {
    const out = await runLeadScenario({ restartBetween, firstUsed: 155_000, secondUsed: 255_000 });
    assert.deepEqual(out.attempts, [150_000, 250_000], `restart=${restartBetween}: 150k timeout must not block first 250k attempt`);
    assert.equal(out.sent.length, 0, `restart=${restartBetween}: no handoff prompt`);
    assert.equal(out.res.stage, "compact", `restart=${restartBetween}: upper stage compacts`);
  }

  // Lead fails at 255k, 1 min later 256k -> no second attempt or handoff (both same watcher and restarted).
  for (const restartBetween of [false, true]) {
    const out = await runLeadScenario({ restartBetween, firstUsed: 255_000, secondUsed: 256_000 });
    assert.deepEqual(out.attempts, [250_000], `restart=${restartBetween}: 250k timeout cools down for 10 min`);
    assert.equal(out.sent.length, 0, `restart=${restartBetween}: no prompt during cooldown`);
    assert.equal(out.res.stage, "compact-cooling");
  }

  // Legacy plain ISO label defaults to lowest threshold (blocks 155k retry, allows first 250k attempt).
  const oneMinAgo = new Date(Date.UTC(2026, 11, 27, 12, 0, 0) - 60_000).toISOString();
  const legacyAt155 = await runLeadScenario({
    restartBetween: false,
    firstUsed: 155_000,
    secondUsed: 155_000,
    seedLabels: { [COMPACT_STAGE_LABEL]: "", [COMPACT_ATTEMPT_AT_LABEL]: oneMinAgo, [COMPACTED_AT]: oneMinAgo, [COMPACT_OUTCOME_LABEL]: "timeout" },
  });
  assert.deepEqual(legacyAt155.attempts, [], "plain ISO blocks 155k retry within 10 min");
  const legacyAt255 = await runLeadScenario({
    restartBetween: false,
    firstUsed: 155_000,
    secondUsed: 255_000,
    seedLabels: { [COMPACT_STAGE_LABEL]: "", [COMPACT_ATTEMPT_AT_LABEL]: oneMinAgo, [COMPACTED_AT]: oneMinAgo, [COMPACT_OUTCOME_LABEL]: "timeout" },
  });
  assert.deepEqual(legacyAt255.attempts, [250_000], "plain ISO defaults to 150k and allows first 250k attempt");

  // Buddy: stores <iso>|<threshold>, waits 10 min on same threshold, respects legacy plain ISO.
  const bRoot = mkTmp("r12-m3-broot-");
  try {
    let nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
    const buddy = {
      wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-m3",
      provider: "claude",
      status: "idle",
      labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
    };
    const bAttempts = [];
    const listeners = new Set();
    const runner = {
      subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      listAgents: async () => [],
      fetchAgent: async () => ({ agent: { ...buddy, labels: { ...buddy.labels } } }),
      updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
      sendAgentPrompt: async () => ({ queued: false }),
      deleteHeartbeat: async () => {},
    };
    const compactor = {
      run: async (_a, opts) => {
        bAttempts.push(opts.cap);
        buddy.labels = { ...buddy.labels, ...opts.labels };
        return { outcome: "timeout", after: 155_000 };
      },
    };
    const bw = startTokenWatcher({ runner, rootDir: bRoot, compactor, now: () => nowMs, restartBuddy: async () => {} });
    try {
      buddy.lastUsage = { contextWindowUsedTokens: 155_000 };
      for (const fn of listeners) fn({ kind: "agent", agent: { ...buddy, labels: { ...buddy.labels } } });
      await tick(30);
      assert.equal(buddy.labels[COMPACT_ATTEMPT_AT_LABEL], `${new Date(nowMs).toISOString()}|150000`, "Buddy writes <iso>|<threshold>");
      assert.deepEqual(bAttempts, [150_000]);
      nowMs += 60_000;
      buddy.lastUsage = { contextWindowUsedTokens: 160_000 };
      for (const fn of listeners) fn({ kind: "agent", agent: { ...buddy, labels: { ...buddy.labels } } });
      await tick(30);
      assert.deepEqual(bAttempts, [150_000], "Buddy waits 10 min after failed 150k attempt");
    } finally {
      bw.stop();
    }
  } finally {
    rmSync(bRoot, { recursive: true, force: true });
  }
});

test("r13 M1: latestCompactAttempt picks the newer timestamp (tie goes to attempt label) across lead and Buddy", async () => {
  const { startTokenWatcher } = await import("../server/token-watch.mjs");
  const compactCrossing = await import("../server/compact-crossing.mjs");
  const {
    COMPACT_ATTEMPT_AT_LABEL,
    COMPACT_COUNT_LABEL,
    COMPACT_OUTCOME_LABEL,
    COMPACT_STAGE_LABEL,
    COMPACTED_AT,
    formatCompactAttempt,
    latestCompactAttempt,
  } = compactCrossing;
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

  const baseMs = Date.UTC(2026, 11, 27, 12, 0, 0);
  const oldIso = new Date(baseMs - 15 * 60_000).toISOString();
  const nowIso = new Date(baseMs).toISOString();
  const newerIso = new Date(baseMs + 60_000).toISOString();

  // Lead: 15-min-old failed 150k attempt, then native 260k -> 255k (still-over) -> cools down without a prompt or second /compact.
  {
    const rootDir = mkTmp("r13-m1-lead-root-");
    const homeDir = mkTmp("r13-m1-lead-home-");
    try {
      resetLeadHandoffState();
      const lead = {
        id: "rn-lead-r13m1",
        provider: "claude",
        status: "idle",
        cwd: rootDir,
        labels: {
          team: "vibesquad",
          lane: "vibesquad",
          role: "lead",
          ord: "1",
          [COMPACT_ATTEMPT_AT_LABEL]: formatCompactAttempt(oldIso, 150_000),
          [COMPACTED_AT]: oldIso,
          [COMPACT_STAGE_LABEL]: "",
          [COMPACT_COUNT_LABEL]: "1",
          [COMPACT_OUTCOME_LABEL]: "failed",
        },
        lastUsage: { contextWindowUsedTokens: 255_000 },
      };
      const compacts = [];
      const sent = [];
      const coord = createLeadHandoffCoordinator({
        rootDir,
        baseHome: homeDir,
        now: () => baseMs,
        listAgents: async () => [{ ...lead, labels: { ...lead.labels } }],
        getAgent: async () => ({ ...lead, labels: { ...lead.labels } }),
        setLabels: async (_id, patch = {}) => { lead.labels = { ...lead.labels, ...patch }; },
        clearLabelsIf: async (_id, op = {}) => {
          if (op.labels) lead.labels = { ...lead.labels, ...op.labels };
          return { applied: true };
        },
        sendMessage: async (id, text, opts) => { sent.push({ id, text, opts }); return { queued: false }; },
        compactStep: async (_a, opts) => { compacts.push(opts.cap); return { outcome: "ok", after: 80_000 }; },
      });
      await coord.recordAutoCompact({ ...lead, labels: { ...lead.labels } }, { before: 260_000, after: 255_000, trigger: "auto", seq: 1 });
      const res = await coord.evaluateLead({ ...lead, labels: { ...lead.labels } }, { usedTokens: 255_000 });
      assert.deepEqual(compacts, [], "stale 15m-old 150k attempt must not shadow fresh native 250k boundary");
      assert.equal(res.stage, "compact-cooling");
      assert.equal(sent.length, 0);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  }

  // Lead: newer manual attempt after an older native compaction -> respects the newer manual attempt's cooldown.
  {
    const rootDir = mkTmp("r13-m1-manual-root-");
    const homeDir = mkTmp("r13-m1-manual-home-");
    try {
      resetLeadHandoffState();
      const lead = {
        id: "rn-lead-r13m1-man",
        provider: "claude",
        status: "idle",
        cwd: rootDir,
        labels: {
          team: "vibesquad",
          lane: "vibesquad",
          role: "lead",
          ord: "1",
          [COMPACTED_AT]: oldIso,
          [COMPACT_STAGE_LABEL]: "",
          [COMPACT_ATTEMPT_AT_LABEL]: formatCompactAttempt(nowIso, 250_000),
          [COMPACT_COUNT_LABEL]: "2",
          [COMPACT_OUTCOME_LABEL]: "failed",
        },
        lastUsage: { contextWindowUsedTokens: 255_000 },
      };
      const compacts = [];
      const sent = [];
      const coord = createLeadHandoffCoordinator({
        rootDir,
        baseHome: homeDir,
        now: () => baseMs + 60_000,
        listAgents: async () => [{ ...lead, labels: { ...lead.labels } }],
        getAgent: async () => ({ ...lead, labels: { ...lead.labels } }),
        setLabels: async (_id, patch = {}) => { lead.labels = { ...lead.labels, ...patch }; },
        clearLabelsIf: async (_id, op = {}) => {
          if (op.labels) lead.labels = { ...lead.labels, ...op.labels };
          return { applied: true };
        },
        sendMessage: async (id, text, opts) => { sent.push({ id, text, opts }); return { queued: false }; },
        compactStep: async (_a, opts) => { compacts.push(opts.cap); return { outcome: "ok", after: 80_000 }; },
      });
      const res = await coord.evaluateLead({ ...lead, labels: { ...lead.labels } }, { usedTokens: 255_000 });
      assert.deepEqual(compacts, [], "newer manual 250k attempt after older native compaction must cool down");
      assert.equal(res.stage, "compact-cooling");
      assert.equal(sent.length, 0);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  }

  // Buddy: 15-min-old failed 150k manual attempt, then newer native compacted-at + stage=150000 -> no second /compact.
  {
    const bRoot = mkTmp("r13-m1-broot-");
    try {
      const buddy = {
        wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-r13m1",
        provider: "claude",
        status: "idle",
        labels: {
          team: "vibesquad",
          lane: "vibesquad",
          role: "brainstorm",
          [COMPACT_ATTEMPT_AT_LABEL]: formatCompactAttempt(oldIso, 150_000),
          [COMPACTED_AT]: nowIso,
          [COMPACT_STAGE_LABEL]: "150000",
          [COMPACT_COUNT_LABEL]: "2",
        },
        lastUsage: { contextWindowUsedTokens: 155_000 },
      };
      const bAttempts = [];
      const listeners = new Set();
      const runner = {
        subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        listAgents: async () => [],
        fetchAgent: async () => ({ agent: { ...buddy, labels: { ...buddy.labels } } }),
        updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
        sendAgentPrompt: async () => ({ queued: false }),
        deleteHeartbeat: async () => {},
      };
      const compactor = {
        run: async (_a, opts) => { bAttempts.push(opts.cap); return { outcome: "timeout", after: 155_000 }; },
      };
      const bw = startTokenWatcher({ runner, rootDir: bRoot, compactor, now: () => baseMs + 60_000, restartBuddy: async () => {} });
      try {
        for (const fn of listeners) fn({ kind: "agent", agent: { ...buddy, labels: { ...buddy.labels } } });
        await tick(30);
        assert.deepEqual(bAttempts, [], "Buddy must honor newer native vs.compacted-at over stale 15m-old attempt label");
      } finally {
        bw.stop();
      }
    } finally {
      rmSync(bRoot, { recursive: true, force: true });
    }
  }

  // Direct helper checks: newer wins, tie goes to vs.compact-attempt-at, compacted-at uses vs.compact-stage else defaultThreshold.
  assert.deepEqual(
    latestCompactAttempt({ [COMPACT_ATTEMPT_AT_LABEL]: formatCompactAttempt(oldIso, 150_000), [COMPACTED_AT]: nowIso, [COMPACT_STAGE_LABEL]: "250000" }, 150_000),
    { ms: baseMs, threshold: 250_000 },
  );
  assert.deepEqual(
    latestCompactAttempt({ [COMPACT_ATTEMPT_AT_LABEL]: formatCompactAttempt(nowIso, 150_000), [COMPACTED_AT]: nowIso, [COMPACT_STAGE_LABEL]: "250000" }, 150_000),
    { ms: baseMs, threshold: 150_000 },
  );
  assert.deepEqual(
    latestCompactAttempt({ [COMPACT_ATTEMPT_AT_LABEL]: formatCompactAttempt(newerIso, 250_000), [COMPACTED_AT]: nowIso, [COMPACT_STAGE_LABEL]: "150000" }, 150_000),
    { ms: baseMs + 60_000, threshold: 250_000 },
  );
  assert.deepEqual(
    latestCompactAttempt({ [COMPACTED_AT]: nowIso }, 150_000),
    { ms: baseMs, threshold: 150_000 },
  );
});
