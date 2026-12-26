import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as grants from "../server/review-override-grants.mjs";
import { grantRefusal, grantReplyText } from "../server/decisions.mjs";
import { mayGroup } from "../server/decision-assistant.mjs";
import { validateNeedsYouFields } from "../server/needs-you-fields.mjs";

const home = process.env.VIBESQUAD_HOME;
const team = "vibesquad";
const lane = "bug-chaser";
const dir = join(home, "override-grants", team);
const { GRANT_TTL_MS, USED_RETENTION_MS, cardMinted, consumeGrant, grantDir, parseGrantRef, pruneGrants, revokeCardGrants } = grants;
// These unit tests stand in for the button handler: a minted grant is marked delivered (its own answer closed the card).
const mintGrant = (o) => { const r = grants.mintGrant(o); grants.markGrantDelivered(r.grant.id); return r; };
const liveIds = () => grants._liveGrantsForTest().map((g) => g.id);
let card = 0;
const nextCard = () => `ny-${String(++card).padStart(20, "0")}`;

test("two grants minted in the same millisecond have distinct random ids and each redeems once", () => {
  const now = Date.now();
  const a = mintGrant({ team, lane, caller: "rn-a", cardId: nextCard(), now }).grant;
  const b = mintGrant({ team, lane, caller: "rn-a", cardId: nextCard(), now }).grant;
  assert.notEqual(a.id, b.id);
  assert.equal(a.issuedAt, b.issuedAt);
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.equal(consumeGrant({ team, ref: `grant:${a.id}`, caller: "rn-a", lane, now }).ok, true);
  assert.equal(consumeGrant({ team, ref: `grant:${b.id}`, caller: "rn-a", lane, now }).ok, true);
  assert.match(consumeGrant({ team, ref: `grant:${a.id}`, caller: "rn-a", lane, now }).reason, /already used/);
});

test("re-minting for the same card reuses its live grant; a different caller for that card is refused", () => {
  const cardId = nextCard();
  const first = mintGrant({ team, lane, caller: "rn-a", cardId });
  const again = mintGrant({ team, lane, caller: "rn-a", cardId });
  assert.equal(again.reused, true);
  assert.equal(again.grant.id, first.grant.id);
  assert.throws(() => mintGrant({ team, lane, caller: "rn-b", cardId }), /another caller or lane/);
  assert.throws(() => mintGrant({ team, lane, caller: "owner", cardId: nextCard() }), /agent caller/);
  assert.throws(() => mintGrant({ team, lane: "", caller: "rn-a", cardId: nextCard() }), /team, lane and card id/);
});

test("refused uses (caller, lane, expiry, malformed) do not consume; expired grants are pruned", () => {
  const now = Date.now();
  const { grant } = mintGrant({ team, lane, caller: "rn-a", cardId: nextCard(), now });
  const ref = `grant:${grant.id}`;
  assert.match(consumeGrant({ team, ref, caller: "rn-b", lane, now }).reason, /bound to rn-a/);
  assert.match(consumeGrant({ team, ref, caller: "rn-a", lane: "x", now }).reason, /bound to lane bug-chaser/);
  assert.match(consumeGrant({ team, ref, caller: "", lane, now }).reason, /bound to rn-a/);
  assert.equal(consumeGrant({ team, ref: "grant:../../etc", caller: "rn-a", lane, now }).reason, "malformed grant ref");
  assert.equal(parseGrantRef("2026-12-22T00:00:00.000Z"), "");
  assert.ok(liveIds().includes(grant.id));
  const later = now + GRANT_TTL_MS;
  assert.match(consumeGrant({ team, ref, caller: "rn-a", lane, now: later }).reason, /unknown, expired or revoked/);
  assert.equal(liveIds().includes(grant.id), false);
});


test("grantRefusal allowlist and reply text", () => {
  const agents = [{ id: "rn-a", status: "idle", labels: { role: "lead" } }];
  const ok = { id: "ny-1", source: "log", reviewOverrideAsk: true, loggedAskerId: "rn-a", askerId: "rn-a", lane };
  assert.equal(grantRefusal(ok, { shownAsker: "rn-a", agents }), "");
  assert.match(grantRefusal(undefined, { shownAsker: "rn-a", agents }), /unknown or closed/);
  assert.match(grantRefusal({ ...ok, reviewOverrideAsk: undefined }, { shownAsker: "rn-a", agents }), /not a Review override ask/);
  assert.match(grantRefusal({ ...ok, source: "label" }, { shownAsker: "rn-a", agents }), /not a Review override ask/);
  assert.match(grantRefusal({ ...ok, askerId: "rn-new" }, { shownAsker: "rn-new", agents }), /handed off/);
  assert.match(grantRefusal(ok, { shownAsker: "rn-b", agents }), /reload the Desk/);
  assert.match(grantRefusal(ok, { shownAsker: "rn-a", agents: [] }), /not live/);
  const text = grantReplyText({ id: "a".repeat(32), caller: "rn-a", lane, expiresAt: "2026-12-22T01:00:00.000Z" });
  assert.match(text, /overrideAuthRef grant:a{32}/);
});

test("reviewOverrideAsk field validation and no grouping", () => {
  assert.deepEqual(validateNeedsYouFields("needs-you", "Round 3?", { reviewOverrideAsk: true }), { summary: "Round 3?", reviewOverrideAsk: true });
  assert.equal(validateNeedsYouFields("needs-you", "Round 3?", { reviewOverrideAsk: false }), null);
  assert.throws(() => validateNeedsYouFields("needs-you", "Round 3?", { reviewOverrideAsk: "yes" }), /must be a boolean/);
  assert.equal(mayGroup({ squad: "a", reviewOverrideAsk: true }, { squad: "a" }), false);
});




test("Sol r2 H1: grant and ledger files written to disk (by any lead/Buddy file tool) are never redeemable", () => {
  const now = Date.now();
  const forged = { id: "e".repeat(32), team, lane, caller: "rn-a", cardId: "ny-forged0000000000000", issuer: "owner",
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + GRANT_TTL_MS).toISOString() };
  mkdirSync(dir, { recursive: true });
  // The b6f41985 on-disk layout, field for field: a live grant file plus its matching issuance ledger.
  writeFileSync(join(dir, `${forged.id}.json`), JSON.stringify(forged));
  writeFileSync(join(dir, `card-${forged.cardId}.json`), JSON.stringify(forged));
  const res = consumeGrant({ team, ref: `grant:${forged.id}`, caller: "rn-a", lane, now });
  assert.equal(res.ok, false, "a file on disk carries no authority");
  assert.match(res.reason, /unknown, expired or revoked/);
  rmSync(join(dir, `${forged.id}.json`), { force: true });
});

test("Sol r2 H1: a minted grant writes no redeemable file; only the card marker, whose content is never trusted", () => {
  const now = Date.now();
  const cardId = nextCard();
  const { grant } = mintGrant({ team, lane, caller: "rn-a", cardId, now });
  assert.equal(grantDir(team, home), dir);
  assert.equal(existsSync(join(dir, `${grant.id}.json`)), false);
  const marker = JSON.parse(readFileSync(join(dir, `card-${cardId}.json`), "utf8"));
  assert.deepEqual(Object.keys(marker).sort(), ["cardId", "mintedAt"]);
  // Tampering with the marker cannot rebind or extend the live grant.
  writeFileSync(join(dir, `card-${cardId}.json`), JSON.stringify({ ...grant, caller: "rn-evil", expiresAt: new Date(now + 99 * GRANT_TTL_MS).toISOString() }));
  assert.match(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-evil", lane, now }).reason, /bound to rn-a/);
  assert.match(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-a", lane, now: now + GRANT_TTL_MS }).reason, /unknown, expired or revoked/);
});

test("Sol r2 H1: a server restart drops live grants (fail closed); the card marker blocks a re-mint", () => {
  const now = Date.now();
  const cardId = nextCard();
  const { grant } = mintGrant({ team, lane, caller: "rn-a", cardId, now });
  grants._resetGrantsForTest(); // the restart
  assert.match(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-a", lane, now }).reason, /server restart drops live grants/);
  assert.ok(cardMinted(team, cardId));
  assert.throws(() => mintGrant({ team, lane, caller: "rn-a", cardId, now }), { code: "GRANT_CARD_SPENT" });
});

test("a card mints at most one grant ever: after consume, expiry or revoke it is spent; another Squad cannot redeem", () => {
  const now = Date.now();
  const cardId = nextCard();
  const { grant } = mintGrant({ team, lane, caller: "rn-a", cardId, now });
  assert.match(consumeGrant({ team: "other", ref: `grant:${grant.id}`, caller: "rn-a", lane, now }).reason, /unknown/);
  assert.equal(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-a", lane, now }).ok, true);
  assert.throws(() => mintGrant({ team, lane, caller: "rn-a", cardId, now }), /already issued its one grant/);
  pruneGrants({ now: now + USED_RETENTION_MS });
  assert.match(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-a", lane, now: now + USED_RETENTION_MS }).reason, /unknown/);
  const card2 = nextCard();
  mintGrant({ team, lane, caller: "rn-a", cardId: card2, now: now - GRANT_TTL_MS - 1 });
  assert.throws(() => mintGrant({ team, lane, caller: "rn-a", cardId: card2, now }), /already issued its one grant/);
  const card3 = nextCard();
  const g3 = mintGrant({ team, lane, caller: "rn-a", cardId: card3, now }).grant;
  assert.equal(revokeCardGrants(card3, { team }), 1);
  assert.match(consumeGrant({ team, ref: `grant:${g3.id}`, caller: "rn-a", lane, now }).reason, /revoked/);
  assert.throws(() => mintGrant({ team, lane, caller: "rn-a", cardId: card3, now }), /already issued its one grant/);
});

test("Sol r3 L1: a symlinked Squad dir, grants root or marker refuses the marker write and mints nothing", () => {
  const now = Date.now();
  const outside = join(home, "l1-outside");
  mkdirSync(outside, { recursive: true });
  // A symlinked Squad dir under the grants root.
  const t2 = "l1-squad";
  mkdirSync(join(home, "override-grants"), { recursive: true });
  rmSync(join(home, "override-grants", t2), { recursive: true, force: true });
  symlinkSync(outside, join(home, "override-grants", t2));
  assert.throws(() => mintGrant({ team: t2, lane, caller: "rn-a", cardId: nextCard(), now }), { code: "GRANT_DIR_UNSAFE" });
  assert.deepEqual(readdirSync(outside), []);
  // A symlinked marker file (planted in a real Squad dir) is not followed.
  const cardId = nextCard();
  mkdirSync(dir, { recursive: true });
  symlinkSync(join(outside, "planted.json"), join(dir, `card-${cardId}.json`));
  assert.throws(() => mintGrant({ team, lane, caller: "rn-a", cardId, now }));
  assert.deepEqual(readdirSync(outside), []);
  // A symlinked grants root.
  const home2 = join(home, "l1-home");
  mkdirSync(home2, { recursive: true });
  rmSync(join(home2, "override-grants"), { recursive: true, force: true });
  symlinkSync(outside, join(home2, "override-grants"));
  assert.throws(() => mintGrant({ team, lane, caller: "rn-a", cardId: nextCard(), now, homeDir: home2 }), { code: "GRANT_DIR_UNSAFE" });
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(grants._liveGrantsForTest().filter((g) => g.team === t2).length, 0);
  rmSync(join(dir, `card-${cardId}.json`), { force: true });
});

test("Sol r3 M1 (a): an undelivered grant never redeems and is not burned; delivery makes it redeemable once", () => {
  const now = Date.now();
  const { grant } = grants.mintGrant({ team, lane, caller: "rn-a", cardId: nextCard(), now });
  const ref = `grant:${grant.id}`;
  assert.match(consumeGrant({ team, ref, caller: "rn-a", lane, now }).reason, /never delivered/);
  assert.equal(liveIds().includes(grant.id), true, "a refused redeem does not consume");
  assert.equal(grants.markGrantDelivered("f".repeat(32)), false);
  assert.equal(grants.markGrantDelivered(grant.id, { closeRef: "x", now }), true);
  assert.equal(consumeGrant({ team, ref, caller: "rn-a", lane, now }).ok, true);
  assert.match(consumeGrant({ team, ref, caller: "rn-a", lane, now }).reason, /already used/);
});

test("idea-3666: mintGrant canonicalizes lane at issue and rejects unresolved handles", () => {
  const now = Date.now();
  const { grant } = mintGrant({
    team,
    lane: "@bug",
    caller: "rn-a",
    cardId: nextCard(),
    now,
    canonicalizeLane: (raw) => (raw === "@bug" ? "bug-chaser" : ""),
  });
  assert.equal(grant.lane, "bug-chaser");
  assert.equal(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-a", lane: "@bug", now }).ok, false);
  assert.equal(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-a", lane: "bug-chaser", now }).ok, true);
  assert.throws(
    () => mintGrant({ team, lane: "@missing", caller: "rn-a", cardId: nextCard(), now, canonicalizeLane: () => "" }),
    /could not be resolved/,
  );
});
