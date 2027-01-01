import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { computeDecideCounts, decideHeadingLabel, formatDecideCount, isDecideCountDash, unreadableChatsCopy } from "../src/decideCounts.ts";
import { tabTitle } from "../src/quickwins.ts";
import { clearDecideTarget, getDecideTarget, openDecideAt } from "../src/decideLink.ts";

const makeView = (id, folder) => ({
  team: { id, name: id, folder: folder ?? null, color: "#9b72e8", lanes: [] },
  lanes: [],
  members: [],
  running: 0,
  needsYou: 0,
});

test("computeDecideCounts: counts awake decisions (incl offscreen) + unanswered chat asks, deduped", () => {
  const views = [makeView("vibesquad"), makeView("asleep-proj", "Sleep")];
  const folders = [{ name: "Sleep", asleep: true }];
  const decisions = [
    { id: "d1", squad: "vibesquad", lane: "desk", ask: "D1", kind: "yesno", ts: 1000 },
    { id: "d1", squad: "vibesquad", lane: "desk", ask: "D1 dup", kind: "yesno", ts: 1000 },
    { id: "d2", squad: "vibesquad", lane: "desk", ask: "D2 offscreen", kind: "offscreen", ts: 2000 },
    { id: "mirror1", squad: "vibesquad", lane: "desk", ask: "Mirror", kind: "yesno", sourceRef: "ref-1", ts: 3000 },
    { id: "d-asleep", squad: "asleep-proj", lane: "desk", ask: "Asleep ask", kind: "yesno", ts: 500 },
  ];
  const chatOffersByProject = new Map([
    ["vibesquad", [
      { id: "c1", summary: "Chat 1", action: "Do it", alternatives: ["Other"], answered: false, riffLane: null, sourceRef: "ref-1" },
      { id: "c2", summary: "Chat 2 answered", action: "Done", alternatives: [], answered: true, riffLane: null },
    ]],
  ]);

  const counts = computeDecideCounts({ decisions, views, folders, chatOffersByProject, decisionsKnown: true });
  assert.equal(counts.total, 3, "d1 + d2 + c1 (mirror1 suppressed, c2 answered, d-asleep excluded)");
  assert.equal(counts.byProject.get("vibesquad"), 3);
  assert.equal(counts.byProject.has("asleep-proj"), false);
  assert.equal(counts.asleepCount, 1);
  assert.equal(counts.asleepOldestTs, 500);
});

test("computeDecideCounts: unknown data yields null total, empty byProject, and formats as em-dash", () => {
  const counts = computeDecideCounts({
    decisions: [{ id: "d1", squad: "vibesquad", lane: "desk", ask: "Open?", kind: "yesno", ts: 1000 }],
    views: [makeView("vibesquad")],
    folders: [],
    chatOffersByProject: new Map(),
    decisionsKnown: false,
  });
  assert.equal(counts.total, null);
  assert.equal(counts.byProject.size, 0, "per-project counts must be withheld when total is unknown");
  assert.equal(formatDecideCount(counts.total), "—");
  assert.equal(formatDecideCount(0), "0");
});

test("openDecideAt: sets and clears target askId with monotonic seq", () => {
  clearDecideTarget();
  const s0 = getDecideTarget().seq;
  openDecideAt("ask-42");
  const t1 = getDecideTarget();
  assert.equal(t1.askId, "ask-42");
  assert.equal(t1.seq, s0 + 1);
  openDecideAt();
  const t2 = getDecideTarget();
  assert.equal(t2.askId, null);
  assert.equal(t2.seq, s0 + 2);
});

test("computeDecideCounts: open logged decision wins over unanswered chat mirror (counted once, routed to server claim/close)", () => {
  const counts = computeDecideCounts({
    decisions: [
      { id: "orphan-mirror", squad: "orphan-proj", lane: "desk", ask: "Mirror", kind: "yesno", sourceRef: "ref-orphan", ts: 3000 },
    ],
    views: [makeView("vibesquad")],
    folders: [],
    chatOffersByProject: new Map([
      ["orphan-proj", [
        { id: "c-orphan", summary: "Chat orphan", action: "Do it", alternatives: [], answered: false, riffLane: null, sourceRef: "ref-orphan" },
      ]],
    ]),
    decisionsKnown: true,
  });
  assert.deepEqual(counts.awakeDecisions.map((d) => d.id), ["orphan-mirror"], "open logged decision is canonical");
  assert.equal(counts.unloggedChatOffersByProject.get("orphan-proj"), undefined, "unanswered chat mirror yields to logged decision");
  assert.equal(counts.byProject.get("orphan-proj"), 1, "counted once, not mirror + chat");
});

test("computeDecideCounts: identical choice asks from two projects stay distinct with separate counts", () => {
  const counts = computeDecideCounts({
    decisions: [],
    views: [makeView("alpha"), makeView("beta")],
    folders: [],
    chatOffersByProject: new Map([
      ["alpha", [{ id: "decision:*:-:samehash", summary: "Ship?", action: "Yes", alternatives: ["No"], answered: false, riffLane: null }]],
      ["beta", [{ id: "decision:*:-:samehash", summary: "Ship?", action: "Yes", alternatives: ["No"], answered: false, riffLane: null }]],
    ]),
    decisionsKnown: true,
  });
  assert.equal(counts.total, 2);
  assert.equal(counts.byProject.get("alpha"), 1);
  assert.equal(counts.byProject.get("beta"), 1);
  const [alphaOffer] = counts.unloggedChatOffersByProject.get("alpha") ?? [];
  const [betaOffer] = counts.unloggedChatOffersByProject.get("beta") ?? [];
  assert.ok(alphaOffer && betaOffer);
  assert.notEqual(alphaOffer.id, betaOffer.id);
});

test("computeDecideCounts: orphan project whose sole decision is suppressed by another project key is absent from byProject", () => {
  const counts = computeDecideCounts({
    decisions: [
      { id: "orphan-mirror", squad: "orphan-proj", lane: "desk", ask: "Mirror", kind: "yesno", sourceRef: "ref-orphan", ts: 3000 },
    ],
    views: [makeView("vibesquad")],
    folders: [],
    chatOffersByProject: new Map([
      ["orphan-proj", [
        { id: "c-orphan-answered", summary: "Answered chat orphan", action: "Do it", alternatives: [], answered: true, riffLane: null, sourceRef: "ref-orphan" },
      ]],
    ]),
    decisionsKnown: true,
  });
  assert.equal(counts.awakeDecisions.length, 0, "mirror suppressed even when chat offer is answered");
  assert.equal(counts.byProject.has("orphan-proj"), false, "absent from byProject -> awake pill must render 0, not p.openCount");
  assert.equal(counts.byProject.get("orphan-proj") ?? 0, 0);
});

test("computeDecideCounts: waiting proposals join awake total and byProject; asleep proposals stay in asleepCount", () => {
  const views = [makeView("vibesquad"), makeView("sleepy", "Sleep")];
  const folders = [{ name: "Sleep", asleep: true }];
  const decisions = [
    { id: "d1", squad: "vibesquad", lane: "desk", ask: "D1", kind: "yesno", ts: 1000 },
    { id: "d-sleep", squad: "sleepy", lane: "desk", ask: "Sleep ask", kind: "yesno", ts: 500 },
  ];
  const chatOffersByProject = new Map([
    ["vibesquad", [
      { id: "c1", summary: "Chat 1", action: "Do it", alternatives: [], answered: false, riffLane: null },
    ]],
  ]);
  const proposalCounts = { VibeSquad: 2, sleepy: 3 };

  const counts = computeDecideCounts({
    decisions,
    views,
    folders,
    chatOffersByProject,
    proposalCounts,
    decisionsKnown: true,
  });
  assert.equal(counts.total, 4, "1 awake decision + 1 chat ask + 2 awake proposals");
  assert.equal(counts.byProject.get("vibesquad"), 4);
  assert.equal(counts.byProject.has("sleepy"), false, "asleep project excluded from byProject");
  assert.equal(counts.asleepCount, 4, "1 asleep decision + 3 asleep proposals");
});

test("idea-3596: asleepOldestTs includes unlogged chat ask sourceRef timestamps", () => {
  const views = [makeView("vibesquad"), makeView("sleepy", "Sleep")];
  const folders = [{ name: "Sleep", asleep: true }];
  const chatTs = Date.UTC(2026, 11, 23, 12, 0, 0);
  const chatRef = `message:rn-sleep-chat/${new Date(chatTs).toISOString()}`;
  const chatOnly = computeDecideCounts({
    decisions: [],
    views,
    folders,
    chatOffersByProject: new Map([
      ["sleepy", [{ id: "c-sleep", summary: "Sleep chat?", action: "Yes", alternatives: [], answered: false, riffLane: null, sourceRef: chatRef }]],
    ]),
    decisionsKnown: true,
  });
  assert.equal(chatOnly.asleepCount, 1);
  assert.equal(chatOnly.asleepOldestTs, chatTs, "asleep project with only a chat ask reports its age");

  const withNewerLog = computeDecideCounts({
    decisions: [{ id: "d-sleep", squad: "sleepy", lane: "desk", ask: "Newer", kind: "yesno", ts: chatTs + 60_000 }],
    views,
    folders,
    chatOffersByProject: new Map([
      ["sleepy", [{ id: "c-sleep", summary: "Older chat?", action: "Yes", alternatives: [], answered: false, riffLane: null, sourceRef: chatRef }]],
    ]),
    decisionsKnown: true,
  });
  assert.equal(withNewerLog.asleepOldestTs, chatTs, "older unlogged chat ask beats newer logged decision");
});

test("item 2: open logged ask A sharing a message sourceRef with unlogged ask B never hides B", () => {
  const views = [makeView("alpha")];
  const refShared = "message:rn-worker-alpha/2026-12-23T10:00:00.000Z";
  const counts = computeDecideCounts({
    decisions: [
      { id: "ny-a", squad: "alpha", lane: "main", ask: "Ship A?", kind: "yesno", sourceRef: refShared, ts: 1000 },
    ],
    views,
    folders: [],
    chatOffersByProject: new Map([
      ["alpha", [
        { id: "decision-p:alpha:*:-:askA", summary: "Ship A?", action: "Yes A", alternatives: [], answered: false, riffLane: null, sourceRef: refShared },
        { id: "decision-p:alpha:*:-:askB", summary: "Ship B?", action: "Yes B", alternatives: [], answered: false, riffLane: null, sourceRef: refShared },
      ]],
    ]),
    decisionsKnown: true,
  });
  const unlogged = counts.unloggedChatOffersByProject.get("alpha") ?? [];
  assert.deepEqual(unlogged.map((o) => o.summary), ["Ship B?"], "only ask A yields to logged A; sibling B stays visible");
  assert.equal(counts.total, 2, "logged A + unlogged B");

  // Duplicate summary in the same message is ambiguous: keep both chat offers visible rather than hiding B.
  const dupCounts = computeDecideCounts({
    decisions: [
      { id: "ny-dup", squad: "alpha", lane: "main", ask: "Ship?", kind: "yesno", sourceRef: refShared, ts: 1000 },
    ],
    views,
    folders: [],
    chatOffersByProject: new Map([
      ["alpha", [
        { id: "decision-p:alpha:*:-:dupA", summary: "Ship?", action: "Option A", alternatives: [], answered: false, riffLane: null, sourceRef: refShared },
        { id: "decision-p:alpha:*:-:dupB", summary: "Ship?", action: "Option B", alternatives: [], answered: false, riffLane: null, sourceRef: refShared },
      ]],
    ]),
    decisionsKnown: true,
  });
  assert.equal((dupCounts.unloggedChatOffersByProject.get("alpha") ?? []).length, 2, "ambiguous duplicate summaries keep both visible");
});

test("Solid288 1b/12: unreadableCount formats as '3+', grey dash when 0 known, and correct plural copy", () => {
  assert.equal(formatDecideCount(3, 0), "3");
  assert.equal(formatDecideCount(0, 0), "0");
  assert.equal(formatDecideCount(null, 0), "—");
  assert.equal(formatDecideCount(3, 1), "3+");
  assert.equal(formatDecideCount(0, 1), "—", "0 known + unreadable must show dash, never 0 or 0+");
  assert.equal(formatDecideCount(0, 2), "—");
  assert.equal(isDecideCountDash(null, 0), true);
  assert.equal(isDecideCountDash(0, 1), true);
  assert.equal(isDecideCountDash(3, 1), false);
  assert.equal(isDecideCountDash(0, 0), false);
  assert.equal(unreadableChatsCopy(1), "1 chat could not be read, so there may be more.");
  assert.equal(unreadableChatsCopy(2), "2 chats could not be read, so there may be more.");
  assert.equal(tabTitle(3, "VibeSquad", 1), "(3+) VibeSquad");
  assert.equal(tabTitle(0, "VibeSquad", 1), "(—) VibeSquad");
  assert.equal(tabTitle(120, "VibeSquad", 1), "(99+) VibeSquad");
  assert.equal(tabTitle(null, "VibeSquad", 0), "(—) VibeSquad");
  assert.equal(tabTitle(0, "VibeSquad", 0), "VibeSquad");
});

test("bug-4792 L2: 3 chat asks + loading incomplete formats as 3+ and heading says 3+ asks need you", () => {
  assert.equal(formatDecideCount(3, 0, true), "3+");
  assert.equal(isDecideCountDash(3, 0, true), false);
  assert.equal(isDecideCountDash(0, 0, true), true);
  assert.equal(decideHeadingLabel(3, 0, true), "3+ asks need you");
  assert.equal(decideHeadingLabel(1, 0, true), "1+ asks need you");
  assert.equal(decideHeadingLabel(3, 0, false), "3 asks need you");
  assert.equal(tabTitle(3, "VibeSquad", 0, true), "(3+) VibeSquad");
});
