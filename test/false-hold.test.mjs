import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  HANDOFF_NO_HOLD_LINE,
  SOFT_FLAG_NUDGE,
  UNSUPPORTED_OWNER_CLAIM_NOTE,
  WRITE_HANDOFF_PROMPT,
  annotateUnsupportedOwnerClaims,
  buildSuccessorPrompt,
  checkOwnerInputSupport,
  claimsOwnerRequest,
  createLeadHandoffCoordinator,
  handoffTriggerFact,
} from "../server/lead-handoff.mjs";
import { BRAINSTORM_WARN_NUDGE } from "../server/token-watch.mjs";
import { WORKER_REVIEWER_WRAP_NUDGE, WORKER_WRAP_NUDGE_NO_RESUME } from "../server/worker-context-guard.mjs";
import { unansweredOwnerMessages } from "../server/brainstorm.mjs";
import { BRAINSTORM_PACK, LEAD_FALLBACK_PACK, rolePack } from "../server/hooks/agent-duties.ts";
import { Runner, SERVER_PING_PREFIX, formatServerPingForModel } from "../runner/runner.mjs";
import { foldEvent, newFold } from "../runner/fold-index.mjs";

const TMP_BASE = join(homedir(), ".cache", "vs-test-tmp", "hub-false-hold");
function mkTmp(prefix) {
  mkdirSync(TMP_BASE, { recursive: true });
  return mkdtempSync(join(TMP_BASE, prefix));
}

test("part 1: automatic wrap-up nudges clearly state they are automatic, not from the owner, and not a hold", () => {
  assert.match(SOFT_FLAG_NUDGE, /automatic/i);
  assert.match(SOFT_FLAG_NUDGE, /not from the owner/i);
  assert.match(SOFT_FLAG_NUDGE, /size limit/i);
  assert.match(SOFT_FLAG_NUDGE, /THIS chat/);
  assert.match(SOFT_FLAG_NUDGE, /running workers carry on/i);
  assert.match(SOFT_FLAG_NUDGE, /NOT a hold/i);
  assert.match(SOFT_FLAG_NUDGE, /picks up all open work straight away/i);
  assert.match(SOFT_FLAG_NUDGE, /vs handoff --judgment-file/);
  assert.match(SOFT_FLAG_NUDGE, /handoff_lead/);

  assert.match(WRITE_HANDOFF_PROMPT, /^Write handoff now: run/);
  assert.match(WRITE_HANDOFF_PROMPT, /not from the owner/i);
  assert.match(WRITE_HANDOFF_PROMPT, /not a hold/i);
  assert.match(WRITE_HANDOFF_PROMPT, /running workers carry on/i);

  assert.match(BRAINSTORM_WARN_NUDGE, /^Context check: you are/);
  assert.match(BRAINSTORM_WARN_NUDGE, /not from the owner/i);
  assert.match(BRAINSTORM_WARN_NUDGE, /not a hold/i);

  for (const w of [WORKER_WRAP_NUDGE_NO_RESUME, WORKER_REVIEWER_WRAP_NUDGE]) {
    assert.match(w, /automatic VibeSquad notice, not from the owner/i);
  }
});

test("part 2: formatServerPingForModel prefixes plain automatic messages, skips slash commands and avoids double prefixing", () => {
  assert.equal(formatServerPingForModel("hello"), `${SERVER_PING_PREFIX} hello`);
  assert.equal(formatServerPingForModel(`${SERVER_PING_PREFIX} hello`), `${SERVER_PING_PREFIX} hello`);
  assert.equal(formatServerPingForModel("/compact keep the plan"), "/compact keep the plan");
  assert.equal(formatServerPingForModel("   "), "   ");
  assert.equal(formatServerPingForModel(""), "");
});

test("part 2: Runner prefixes serverPing delivery to the model without changing the stored input event", async () => {
  const dir = mkTmp("runner-prefix-");
  const delivered = [];
  const adapter = {
    canPark: true,
    start({ emit }) {
      const handle = {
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
      return handle;
    },
  };
  const runner = new Runner({ dir: join(dir, "agents"), adapters: { fake: adapter }, maxLive: 2 });
  try {
    const id = runner.create({ provider: "fake", model: "m", cwd: dir, prompt: "boot" });
    await new Promise((r) => setTimeout(r, 20));
    runner.send(id, "Owner hello", { owner: true });
    await new Promise((r) => setTimeout(r, 20));
    runner.send(id, SOFT_FLAG_NUDGE, { serverPing: true });
    await new Promise((r) => setTimeout(r, 20));
    runner.send(id, "/compact keep plan", { serverPing: true });
    await new Promise((r) => setTimeout(r, 20));

    // Steer-only serverPing
    const liveEntry = runner.live.get(id);
    liveEntry.inflight = 1;
    runner.send(id, "Steer nudge", { serverPing: true, steerOnly: true });
    liveEntry.inflight = 0;

    // Model received prefixed non-slash serverPing messages only
    assert.ok(delivered.some((d) => d.text === "Owner hello"), "owner text untouched");
    assert.ok(delivered.some((d) => d.text === `${SERVER_PING_PREFIX} ${SOFT_FLAG_NUDGE}`), "serverPing prefixed");
    assert.ok(delivered.some((d) => d.text === "/compact keep plan"), "slash command untouched");
    assert.ok(delivered.some((d) => d.steerOnly && d.text === `${SERVER_PING_PREFIX} Steer nudge`), "steerOnly serverPing prefixed");

    // Stored input log keeps raw text untouched
    const rawLines = readFileSync(join(dir, "agents", `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const inputs = rawLines.filter((e) => e.type === "input");
    assert.ok(inputs.some((e) => e.text === SOFT_FLAG_NUDGE && e.serverPing === true), "stored serverPing text is raw");
    assert.ok(inputs.some((e) => e.text === "Steer nudge" && e.steerOnly === true && e.serverPing === true), "stored steerOnly text is raw");
    assert.ok(!inputs.some((e) => e.text.includes(SERVER_PING_PREFIX)), "prefix never stored in input log");

    // foldEvent retains serverPing on pending inputs
    const folded = newFold();
    for (const ev of [
      { seq: 1, type: "created", provider: "fake", model: "m", cwd: dir, meta: {} },
      { seq: 2, type: "status", status: "queued" },
      { seq: 3, type: "input", text: "Queued ping", serverPing: true, ownTurn: true },
    ]) foldEvent(folded, ev);
    assert.equal(folded.pending[0].serverPing, true);
  } finally {
    runner.shutdown?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("part 3: handoffTriggerFact maps server trigger records and buildSuccessorPrompt emits fact + no-hold line", () => {
  assert.equal(handoffTriggerFact("auto-250"), "size limit (auto-250)");
  assert.equal(handoffTriggerFact("hard-300"), "size limit (hard-300)");
  assert.equal(handoffTriggerFact("turn-rotation"), "size limit (turn-rotation)");
  assert.equal(handoffTriggerFact("capped"), "provider cap (capped)");
  assert.equal(handoffTriggerFact("owner"), "owner button (owner)");
  assert.equal(handoffTriggerFact("self"), "the lead's own choice (self)");

  const prompt = buildSuccessorPrompt({
    laneId: "vibesquad",
    laneName: "VibeSquad",
    nextOrd: 80,
    newTitle: "★ Hub80",
    oldLead: { id: "rn-old", title: "★ Hub79" },
    oldTitle: "(old) Hub79",
    trigger: "auto-250",
    reason: "vs-requested",
    packetPath: "/tmp/p.md",
    packetContent: "# Packet\n- all clear",
    summaryPath: "/tmp/s.md",
    summaryContent: "summary",
    latestPlan: "docs/PLAN.md",
  });
  assert.match(prompt, /^You are ★ Hub80, the successor lead for lane `vibesquad` \(handoff trigger=auto-250 from rn-old\)\./);
  assert.ok(prompt.includes("- **Trigger (server record):** size limit (auto-250)"));
  assert.ok(prompt.includes(`- **Hold status:** ${HANDOFF_NO_HOLD_LINE}`));
  assert.ok(prompt.includes("- **Lead reason:** vs-requested"));
  assert.ok(!prompt.includes(UNSUPPORTED_OWNER_CLAIM_NOTE));
});

test("part 3 + 5: replay of rn-cb46ccd5067d and rn-3c960243af0b input log shapes flags unsupported owner hold claims without refusing handoff", async () => {
  const home = mkTmp("handoff-replay-");
  const agentsDir = join(home, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  try {
    // Shape A: rn-cb46ccd5067d — non-stop owner messages + owner:true,serverPing:true quota alert + repeated SOFT_FLAG_NUDGE
    const hubEvents = [
      { seq: 1, ts: 1798330463924, type: "created" },
      { seq: 540, ts: 1798331620632, type: "input", owner: true, text: "i see efi handing off stilkl, just reporting in case not expected right now" },
      { seq: 647, ts: 1798331814657, type: "input", owner: true, serverPing: true, text: "Codex weekly burning fast: 5.25%/hr (last 46 min) vs 2.4%/hr avg · 5% used · cap in ~18h. Resets in 7d." },
      { seq: 3065, ts: 1798334720008, type: "input", owner: true, text: "i dont care for context being shoved under here" },
      { seq: 3575, ts: 1798334987978, type: "input", owner: true, text: "Ugh VS was supposed to have been fully moved over to one chat" },
      { seq: 4864, ts: 1798335869423, type: "input", serverPing: true, steerOnly: true, text: SOFT_FLAG_NUDGE },
      { seq: 4971, ts: 1798335923789, type: "input", serverPing: true, steerOnly: true, text: SOFT_FLAG_NUDGE },
    ];
    // Shape B: rn-3c960243af0b — zero owner messages + repeated SOFT_FLAG_NUDGE
    const bugEvents = [
      { seq: 1, ts: 1798330990523, type: "created" },
      { seq: 2324, ts: 1798333283263, type: "input", serverPing: true, steerOnly: true, text: SOFT_FLAG_NUDGE },
      { seq: 2569, ts: 1798333396581, type: "input", serverPing: true, steerOnly: true, text: SOFT_FLAG_NUDGE },
    ];

    writeFileSync(join(agentsDir, "rn-cb46ccd5067d.jsonl"), hubEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
    writeFileSync(join(agentsDir, "rn-3c960243af0b.jsonl"), bugEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const claim = "Owner explicitly requested wrap-up";
    assert.equal(claimsOwnerRequest(claim), true);
    assert.equal(claimsOwnerRequest(HANDOFF_NO_HOLD_LINE), false);

    // Quota alert with both owner:true and serverPing:true must NOT count as owner input
    const hubSupport = checkOwnerInputSupport({ agentId: "rn-cb46ccd5067d", baseHome: home, claimText: claim });
    assert.deepEqual(hubSupport, { checked: true, supported: false, ownerMessageCount: 3 });

    const bugSupport = checkOwnerInputSupport({ agentId: "rn-3c960243af0b", baseHome: home, claimText: claim });
    assert.deepEqual(bugSupport, { checked: true, supported: false, ownerMessageCount: 0 });

    // A genuine owner wrap-up message DOES support the claim
    const realStopSupport = checkOwnerInputSupport({
      events: [{ type: "input", owner: true, text: "please wrap up and pause for tonight" }],
      claimText: claim,
    });
    assert.equal(realStopSupport.supported, true);

    // A serverPing:true,owner:true message containing "hold" does NOT support the claim
    const spoofedStopSupport = checkOwnerInputSupport({
      events: [{ type: "input", owner: true, serverPing: true, text: "hold new background suites" }],
      claimText: claim,
    });
    assert.equal(spoofedStopSupport.supported, false);

    // unansweredOwnerMessages also ignores owner:true,serverPing:true alerts
    assert.equal(
      unansweredOwnerMessages([{ seq: 1, type: "input", owner: true, serverPing: true, text: "Codex weekly burning fast" }]).text,
      "",
    );

    // End-to-end coordinator handoff: does NOT refuse, flags the claim on both reason line and packet line
    const rootDir = mkTmp("handoff-root-");
    mkdirSync(join(rootDir, "docs", "brainstorm"), { recursive: true });
    writeFileSync(join(rootDir, "docs", "brainstorm", "vibesquad.md"), "## Summary\nactive\n");
    writeFileSync(
      join(home, "teams.json"),
      JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", paths: ["VibeSquad"], lanes: [{ id: "vibesquad", name: "Hub", code: "Hub", hub: true }] }] }),
    );
    const packetDir = join(home, "teams", "vibesquad");
    mkdirSync(packetDir, { recursive: true });
    writeFileSync(
      join(packetDir, "packet-vibesquad.md"),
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
      reason: claim,
    });
    assert.equal(res.triggered, true, "handoff must NOT be refused");
    const prompt = spawned[0].initialPrompt;
    assert.ok(prompt.includes(`- **Trigger (server record):** the lead's own choice (self)`));
    assert.ok(prompt.includes(`- **Hold status:** ${HANDOFF_NO_HOLD_LINE}`));
    assert.ok(prompt.includes(`- **Lead reason:** ${claim} ${UNSUPPORTED_OWNER_CLAIM_NOTE}`));
    assert.ok(prompt.includes(`- Status: Owner explicitly requested wrap-up; hold new dispatches. ${UNSUPPORTED_OWNER_CLAIM_NOTE}`));
    // annotateUnsupportedOwnerClaims skips quoted lines
    assert.equal(annotateUnsupportedOwnerClaims("> Owner requested wrap-up", bugSupport), "> Owner requested wrap-up");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("part 4: Lead and Buddy packs include concise owner-hold, reversible review, and lean rules", () => {
  const rule =
    "- Owner hold = owner's own words + time; without them there is no hold: carry on, never ask to lift it. Failed review on reversible work: start the next fix round, report after. Lean on something free and reversible: do it, don't ask.";
  assert.ok(LEAD_FALLBACK_PACK.includes(rule));
  assert.ok(BRAINSTORM_PACK.includes(rule));
  assert.ok(rolePack("lead", "", false, false).includes(rule));
  assert.ok(rolePack("brainstorm", "", false, false).includes(rule));
});
