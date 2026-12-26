// Audit F1/F8: held inbox card lifecycle (review-repeat reopen, owner-principle park expiry, capped weekly unpark).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { addInboxCards, readInboxCards, triageInboxCards } from "../server/inbox.mjs";
import { runUsageReview } from "../server/providers-catalog.mjs";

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
