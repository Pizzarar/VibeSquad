// Audit F1/F8: held inbox card lifecycle (review-repeat reopen, owner-principle park expiry, capped weekly unpark).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { addInboxCards, readInboxCards, reopenDueParkedCards, reopenParkedCard, triageInboxCards } from "../server/inbox.mjs";
import { runUsageReview } from "../server/providers-catalog.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));

const TMP_ROOT = path.join(os.homedir(), ".cache", "vs-test-tmp", "bug767");
const ROOT = path.resolve(import.meta.dirname, "..");
const DAY_MS = 86_400_000;
const BASE_MS = Date.parse("2026-12-26T12:00:00.000Z");

const BUG_A = "[engine-bug] trace why orphan profile spawns when disabled -> profile resolver / provider-failover.mjs -> no orphan runs -> 4/10 errors";
const BUG_B = "[engine-bug] stop orphan profile spawns when disabled -> profile resolver / provider-failover.mjs -> eliminate orphan errors -> 6/10 errors";
const BUG_C = "[engine-bug] trace why orphan profile spawns when disabled -> profile resolver / provider-failover.mjs -> stale fallback mapping keeps routing errors -> add regression check covering reload retry window -> 9/10 recent agent failures";

function mkHome(t) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const h = fs.mkdtempSync(path.join(TMP_ROOT, "park-"));
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  return h;
}

function seedCard(home, text, extra = {}) {
  const added = addInboxCards({ ideas: [text], laneId: "bug-chaser", teamId: "vibesquad", source: "seed", baseHome: home }, ROOT).added[0];
  if (Object.keys(extra).length) {
    const file = path.join(home, "inbox.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const cards = Array.isArray(raw) ? raw : raw.cards;
    const target = cards.find((c) => c.id === added.id);
    Object.assign(target, extra);
    fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  }
  return added.id;
}

function reviewOnce(home, bullets, nowMs = BASE_MS) {
  const reply = async () => ({
    ok: true,
    text: ["Grade: steady.", ...bullets.map((b) => `- ${b}`)].join("\n"),
    ms: 1,
  });
  return runUsageReview({
    home,
    trigger: "manual",
    usage: { totals: { turns: 1 } },
    runOpus: reply,
    runGemini: async () => ({ ok: false, error: "off", ms: 1 }),
    now: () => nowMs,
  });
}

test("F1: held card re-seen on a later UTC day reopens with parkedAt cleared and one plain reason line", async (t) => {
  const home = mkHome(t);
  const id = seedCard(home, BUG_A, {
    status: "parked",
    parkedAt: "2026-12-23T18:00:00.000Z",
    createdAt: "2026-12-23T10:00:00.000Z",
  });
  const res = await reviewOnce(home, [BUG_B], BASE_MS);
  assert.deepEqual(res.sentCardIds, []);
  const card = readInboxCards(home).find((c) => c.id === id);
  assert.equal(card.status, "parked");
  assert.equal(card.parkedAt, undefined, "parkedAt must be cleared on later-day repeat");
  const reopenLines = card.text.split("\n").filter((l) => /^Reopened 2026-12-26: /.test(l));
  assert.equal(reopenLines.length, 1, `expected 1 plain reopen line, got: ${card.text}`);
  assert.match(reopenLines[0], /usage review/i);
  assert.match(card.summaryNote, /re-seen by usage review x1, last 2026-12-26/);
});

test("F1: held card re-seen with identical wording on a later UTC day still reopens", async (t) => {
  const home = mkHome(t);
  const id = seedCard(home, BUG_A, {
    status: "parked",
    parkedAt: "2026-12-25T23:59:59.000Z",
  });
  await reviewOnce(home, [BUG_A], Date.parse("2026-12-26T00:05:00.000Z"));
  const card = readInboxCards(home).find((c) => c.id === id);
  assert.equal(card.parkedAt, undefined, "parkedAt must clear when UTC day advanced");
  assert.equal(card.text.split("\n").filter((l) => /^Reopened 2026-12-26: /.test(l)).length, 1);
});

test("F1: held card re-seen on the same UTC day stays held with text line only", async (t) => {
  const home = mkHome(t);
  const parkedAt = "2026-12-26T02:00:00.000Z";
  const id = seedCard(home, BUG_A, { status: "parked", parkedAt });
  await reviewOnce(home, [BUG_C], Date.parse("2026-12-26T22:00:00.000Z"));
  const card = readInboxCards(home).find((c) => c.id === id);
  assert.equal(card.parkedAt, parkedAt, "same-day repeat must keep parkedAt");
  assert.doesNotMatch(card.text, /^Reopened /m);
  assert.match(card.text, /\+ re-seen by usage review 2026-12-26/);
});

test("F1: dismissed (rejected) or archived cards never reopen when bug is seen again", async (t) => {
  const home = mkHome(t);
  const rejId = seedCard(home, BUG_A, { status: "rejected", parkedAt: "2026-12-20T00:00:00.000Z" });
  const arcId = seedCard(home, BUG_B, { status: "archived", parkedAt: "2026-12-20T00:00:00.000Z" });
  const prevRej = readInboxCards(home).find((c) => c.id === rejId);
  const prevArc = readInboxCards(home).find((c) => c.id === arcId);
  await reviewOnce(home, [BUG_A], BASE_MS + DAY_MS);
  const afterRej = readInboxCards(home).find((c) => c.id === rejId);
  const afterArc = readInboxCards(home).find((c) => c.id === arcId);
  assert.equal(afterRej.status, "rejected");
  assert.equal(afterRej.text, prevRej.text);
  assert.equal(afterArc.status, "archived");
  assert.equal(afterArc.text, prevArc.text);
});

test("F1: handed-off card does not gain a Reopened line on later-day repeat", async (t) => {
  const home = mkHome(t);
  const id = seedCard(home, BUG_A);
  triageInboxCards({ action: "update", cardId: id, patch: { status: "handed-off", handedOffAt: "2026-12-20T00:00:00.000Z" }, baseHome: home }, ROOT);
  await reviewOnce(home, [BUG_B], BASE_MS);
  const card = readInboxCards(home).find((c) => c.id === id);
  assert.equal(card.status, "handed-off");
  assert.doesNotMatch(card.text, /^Reopened /m);
});

test("F8: owner-principle card cannot be parked without a future reopen date", (t) => {
  const home = mkHome(t);
  const { added: [card] } = addInboxCards({
    ideas: ["Owner principle: every gate is reachable in one tap"],
    laneId: "bug-chaser",
    teamId: "vibesquad",
    ownerPrinciple: true,
    baseHome: home,
  }, ROOT);
  assert.equal(card.ownerPrinciple, true);

  assert.throws(
    () => triageInboxCards({ action: "update", cardId: card.id, patch: { status: "parked" }, baseHome: home }, ROOT),
    /reopen date|parkUntil|--until/i,
  );
  assert.throws(
    () => triageInboxCards({ action: "update", cardId: card.id, patch: { status: "parked", parkUntil: "2020-01-01" }, baseHome: home }, ROOT),
    /future|past|date/i,
  );
  assert.throws(
    () => triageInboxCards({ action: "update", cardId: card.id, patch: { status: "parked", parkUntil: "2026-02-31" }, baseHome: home }, ROOT),
    /invalid|date/i,
  );
  assert.equal(readInboxCards(home)[0].parkedAt, undefined, "refused park must not stamp parkedAt");

  const future = new Date(Date.now() + 7 * DAY_MS).toISOString().slice(0, 10);
  const res = triageInboxCards({
    action: "update",
    cardId: card.id,
    patch: { status: "parked", parkUntil: future },
    baseHome: home,
  }, ROOT);
  assert.ok(res.card.parkedAt);
  assert.equal(res.card.parkUntil, future);
});

test("F8: marking an already-held card ownerPrinciple without a date is refused; merging preserves ownerPrinciple", (t) => {
  const home = mkHome(t);
  const plainId = seedCard(home, "Plain target card");
  const heldId = seedCard(home, "Held card");
  triageInboxCards({ action: "update", cardId: heldId, patch: { status: "parked" }, baseHome: home }, ROOT);
  assert.throws(
    () => triageInboxCards({ action: "update", cardId: heldId, patch: { ownerPrinciple: true }, baseHome: home }, ROOT),
    /reopen date|parkUntil|--until/i,
  );
  const { added: [prin] } = addInboxCards({
    ideas: ["Principle source card"],
    laneId: "bug-chaser",
    teamId: "vibesquad",
    ownerPrinciple: true,
    baseHome: home,
  }, ROOT);
  const merged = triageInboxCards({ action: "merge", targetId: plainId, sourceIds: [prin.id], baseHome: home }, ROOT);
  assert.equal(merged.card.ownerPrinciple, true);
});

test("F8: dated parked card reopens automatically at its parkUntil date (and closed cards do not)", async (t) => {
  const home = mkHome(t);
  const due = new Date(BASE_MS - DAY_MS).toISOString().slice(0, 10);
  const later = new Date(BASE_MS + 5 * DAY_MS).toISOString().slice(0, 10);
  const dueId = seedCard(home, "Principle due now", {
    status: "parked",
    parkedAt: "2026-12-20T00:00:00.000Z",
    parkUntil: due,
    ownerPrinciple: true,
  });
  const laterId = seedCard(home, "Principle due later", {
    status: "parked",
    parkedAt: "2026-12-20T00:00:00.000Z",
    parkUntil: later,
    ownerPrinciple: true,
  });
  const closedId = seedCard(home, "Rejected with stale parkUntil", {
    status: "rejected",
    parkedAt: "2026-12-20T00:00:00.000Z",
    parkUntil: due,
    ownerPrinciple: true,
  });

  const res = await reopenDueParkedCards({ baseHome: home, nowMs: BASE_MS });
  assert.deepEqual(res.reopenedIds, [dueId]);

  const cards = readInboxCards(home);
  const dueCard = cards.find((c) => c.id === dueId);
  const laterCard = cards.find((c) => c.id === laterId);
  const closedCard = cards.find((c) => c.id === closedId);
  assert.equal(dueCard.parkedAt, undefined);
  assert.equal(dueCard.parkUntil, undefined);
  assert.match(dueCard.text, new RegExp(`^Reopened 2026-12-26: park date ${due} reached\\.$`, "m"));
  assert.ok(laterCard.parkedAt, "future parkUntil must stay held");
  assert.equal(laterCard.parkUntil, later);
  assert.equal(closedCard.status, "rejected");
  assert.doesNotMatch(closedCard.text, /^Reopened /m);
});

test("F8 CLI: vs inbox add --owner-principle and triage --park --until enforce the reopen date", (t) => {
  const home = mkHome(t);
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, VIBESQUAD_HOME: home, VS_API_URL: "http://127.0.0.1:1" },
  });
  const added = run("inbox", "add", "--lane", "bug-chaser", "--owner-principle", "R12 test principle");
  assert.equal(added.status, 0, added.stderr);
  assert.equal(readInboxCards(home)[0].ownerPrinciple, true);

  const token = "ab".repeat(32);
  fs.writeFileSync(path.join(home, "local-token"), token);
  const runOwner = (...args) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, VIBESQUAD_HOME: home, VS_API_URL: "http://127.0.0.1:1" },
  });
  const refused = runOwner("inbox", "triage", "--park", "idea-1");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /reopen date|parkUntil|--until/i);

  const future = new Date(Date.now() + 7 * DAY_MS).toISOString().slice(0, 10);
  const ok = runOwner("inbox", "triage", "--park", "idea-1", "--until", future);
  assert.equal(ok.status, 0, ok.stderr);
  const c = readInboxCards(home)[0];
  assert.ok(c.parkedAt);
  assert.equal(c.parkUntil, future);
});

test("F1: held card with future parkUntil stays parked and keeps its date when usage review re-sees it, while counting the repeat", async (t) => {
  const home = mkHome(t);
  const futureUntil = "2027-01-15";
  const parkedAt = "2026-12-23T18:00:00.000Z";
  const id = seedCard(home, BUG_A, {
    status: "parked",
    parkedAt,
    parkUntil: futureUntil,
    ownerPrinciple: true,
    createdAt: "2026-12-23T10:00:00.000Z",
  });
  const dueUntil = "2026-12-25";
  const dueId = seedCard(home, "[engine-bug] retry queue stalls after disconnect -> runner/queue.mjs -> reconnect drops job -> 3/8 errors", {
    status: "parked",
    parkedAt,
    parkUntil: dueUntil,
    createdAt: "2026-12-23T10:00:00.000Z",
  });

  await reviewOnce(home, [
    BUG_B,
    "[engine-bug] retry queue stalls after disconnect -> runner/queue.mjs -> reconnect drops job -> 5/8 errors",
  ], BASE_MS);

  const cards = readInboxCards(home);
  const futureCard = cards.find((c) => c.id === id);
  assert.equal(futureCard.status, "parked");
  assert.equal(futureCard.parkedAt, parkedAt, "future parkUntil must keep parkedAt");
  assert.equal(futureCard.parkUntil, futureUntil, "future parkUntil must not be deleted");
  assert.doesNotMatch(futureCard.text, /^Reopened /m);
  assert.match(futureCard.summaryNote, /re-seen by usage review x1, last 2026-12-26/);

  const dueCard = cards.find((c) => c.id === dueId);
  assert.equal(dueCard.parkedAt, undefined, "past/due parkUntil should still reopen");
  assert.equal(dueCard.parkUntil, undefined);
  assert.match(dueCard.text, /^Reopened 2026-12-26: seen again by usage review/m);
});

test("F1: repeated park/reopen cycles keep only the latest Reopened line per card", (t) => {
  const card = {
    id: "idea-1",
    status: "parked",
    parkedAt: "2026-12-01T00:00:00.000Z",
    text: [
      "Original bug summary",
      "Reopened 2026-12-02: weekly review of old held cards (held 20d).",
      "- Reopened 2026-12-05: park date 2026-12-05 reached.",
      "+ re-seen by usage review 2026-12-08 (usage-review:opus): extra detail",
    ].join("\n"),
  };
  assert.equal(reopenParkedCard(card, { date: "2026-12-10", reason: "seen again by usage review (usage-review:opus)." }), true);
  assert.equal(card.text, [
    "Original bug summary",
    "+ re-seen by usage review 2026-12-08 (usage-review:opus): extra detail",
    "Reopened 2026-12-10: seen again by usage review (usage-review:opus).",
  ].join("\n"));

  // Second bounce keeps only the newest line.
  card.parkedAt = "2026-12-12T00:00:00.000Z";
  assert.equal(reopenParkedCard(card, { date: "2026-12-26", reason: "weekly review of old held cards (held 14d)." }), true);
  const reopenLines = card.text.split("\n").filter((l) => /^(?:- )?Reopened \d{4}-\d\d-\d\d: /.test(l));
  assert.deepEqual(reopenLines, ["Reopened 2026-12-26: weekly review of old held cards (held 14d)."]);

  // Edge case: card with empty text or only a prior Reopened line produces no leading newline.
  const emptyCard = { id: "idea-2", status: "parked", parkedAt: "2026-12-01T00:00:00.000Z", text: "" };
  assert.equal(reopenParkedCard(emptyCard, { date: "2026-12-26", reason: "first reopen." }), true);
  assert.equal(emptyCard.text, "Reopened 2026-12-26: first reopen.");

  const onlyReopen = { id: "idea-3", status: "parked", parkedAt: "2026-12-01T00:00:00.000Z", text: "Reopened 2026-12-01: old." };
  assert.equal(reopenParkedCard(onlyReopen, { date: "2026-12-26", reason: "latest." }), true);
  assert.equal(onlyReopen.text, "Reopened 2026-12-26: latest.");

  // Unused import guard check isn't needed; confirm helper is exercised.
  assert.ok(t);
});

import { mayWake, resolveWakeSources, withWakeOrigins } from "../server/wake-origin.mjs";

for (const action of ["update", "merge"]) test(`r9 inbox ${action} retains restricted origins`, t => {
  const baseHome = mkHome(t);
  const sourceId = seedCard(baseHome, BUG_A, { wakeOrigins: [{ id: "rn-review", readOnlySpawn: true }] });
  const targetId = action === "merge" ? seedCard(baseHome, BUG_B) : sourceId;
  withWakeOrigins({ wakeOrigins: [{ id: "rn-lead", role: "lead", profile: "Lead", readOnlySpawn: false }] }, () =>
    triageInboxCards({ action, baseHome, targetId, sourceId, cardId: sourceId, patch: { text: BUG_C } }, ROOT));
  const card = readInboxCards(baseHome).find(c => c.id === targetId);
  assert.equal(mayWake(card), false);
  assert.equal(card.wakeOrigins.length, 2);
});

test("r9 inbox merges retain all reviewer references across collisions", async t => {
  const baseHome = mkHome(t);
  const targetId = seedCard(baseHome, BUG_A, { reviewMediums: { reviewerId: "rn-first" } });
  const sourceId = seedCard(baseHome, BUG_B, { reviewMediums: { reviewerId: "rn-second" },
    claudeCross: { reviewerId: "rn-third" }, crossLine: { reviewerId: "rn-fourth" } });
  triageInboxCards({ action: "merge", baseHome, targetId, sourceId }, ROOT);
  const card = readInboxCards(baseHome).find(c => c.id === targetId);
  const seen = new Set();
  await resolveWakeSources(card, id => {
    seen.add(id);
    return { id, wakeVersion: 1, wakeOrigins: [] };
  });
  assert.deepEqual(seen, new Set(["rn-first", "rn-second", "rn-third", "rn-fourth"]));
});
