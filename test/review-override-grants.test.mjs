import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GRANT_TTL_MS, USED_RETENTION_MS, cardLedger, consumeGrant, grantDir, mintGrant, parseGrantRef, pruneGrants } from "../server/review-override-grants.mjs";
import { workerToolRefusal } from "../runner/source-guard.mjs";
import { grantRefusal, grantReplyText } from "../server/decisions.mjs";
import { mayGroup } from "../server/decision-assistant.mjs";
import { validateNeedsYouFields } from "../server/needs-you-fields.mjs";

const home = process.env.VIBESQUAD_HOME;
const team = "vibesquad";
const lane = "bug-chaser";
const dir = join(home, "override-grants", team);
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
  assert.ok(existsSync(join(dir, `${grant.id}.json`)));
  const later = now + GRANT_TTL_MS;
  assert.match(consumeGrant({ team, ref, caller: "rn-a", lane, now: later }).reason, /unknown or expired/);
  assert.equal(existsSync(join(dir, `${grant.id}.json`)), false);
});

test("crash leftovers: a stray temp file is never a grant and is pruned; old used markers are pruned", () => {
  const now = Date.now();
  const { grant } = mintGrant({ team, lane, caller: "rn-a", cardId: nextCard(), now });
  const tmp = join(dir, ".tmp-deadbeefdeadbeefdeadbeefdeadbeef");
  writeFileSync(tmp, "{\"id\":\"deadbeefdeadbeefdeadbeefdeadbeef\"");
  assert.match(consumeGrant({ team, ref: "grant:deadbeefdeadbeefdeadbeefdeadbeef", caller: "rn-a", lane, now }).reason, /unknown/);
  assert.equal(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-a", lane, now }).ok, true);
  const used = join(dir, `used-${grant.id}.json`);
  assert.ok(existsSync(used));
  const old = (now - USED_RETENTION_MS - 1000) / 1000;
  utimesSync(used, old, old);
  utimesSync(tmp, old, old);
  pruneGrants(team, { now });
  assert.equal(existsSync(used), false);
  assert.equal(existsSync(tmp), false);
  assert.ok(readdirSync(dir).every((n) => !n.startsWith(".tmp-")));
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

test("Sol r1 H1: the grant root is guarded from worker shells and file tools", () => {
  assert.equal(grantDir(team, home), dir);
  const { grant } = mintGrant({ team, lane, caller: "rn-a", cardId: nextCard() });
  const env = { HOME: home, VIBESQUAD_HOME: home, VS_ROLE: "worker" };
  const file = join(dir, `${grant.id}.json`);
  for (const command of [`echo '{}' > ${file}`, `cp /dev/null ${join(dir, "card-ny-x.json")}`, `rm -f ${file}`]) {
    assert.match(workerToolRefusal({ kind: "execute", rawInput: { command } }, home, env) ?? "", /cannot write routing, provenance or credential records/, command);
  }
  assert.match(workerToolRefusal({ kind: "edit", locations: [{ path: file }] }, home, env) ?? "", /cannot write/);
});

test("Sol r1 H1: an edited grant file or a forged one with no ledger record is refused and not consumed", () => {
  const now = Date.now();
  const { grant } = mintGrant({ team, lane, caller: "rn-a", cardId: nextCard(), now });
  const file = join(dir, `${grant.id}.json`);
  // Edited: rebind to another caller.
  writeFileSync(file, JSON.stringify({ ...grant, caller: "rn-evil" }));
  assert.match(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-evil", lane, now }).reason, /issuance ledger/);
  // Edited: stretch the expiry.
  writeFileSync(file, JSON.stringify({ ...grant, expiresAt: new Date(now + 10 * GRANT_TTL_MS).toISOString() }));
  assert.match(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-a", lane, now }).reason, /issuance ledger/);
  assert.ok(existsSync(file), "a refused redeem does not consume");
  // Forged: a well-formed grant no card ledger points to.
  const fake = "f".repeat(32);
  writeFileSync(join(dir, `${fake}.json`), JSON.stringify({ ...grant, id: fake, cardId: "ny-99999999999999999999" }));
  assert.match(consumeGrant({ team, ref: `grant:${fake}`, caller: "rn-a", lane, now }).reason, /issuance ledger/);
  // Forged: points at a real card whose ledger names another grant.
  writeFileSync(join(dir, `${fake}.json`), JSON.stringify({ ...grant, id: fake }));
  assert.match(consumeGrant({ team, ref: `grant:${fake}`, caller: "rn-a", lane, now }).reason, /issuance ledger/);
  // Redeemed against another Squad's root: refused.
  writeFileSync(file, JSON.stringify(grant));
  assert.match(consumeGrant({ team: "other", ref: `grant:${grant.id}`, caller: "rn-a", lane, now }).reason, /unknown/);
  assert.equal(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-a", lane, now }).ok, true);
});

test("Sol r1 H2: a card mints at most one grant ever; a reopened card after consume or expiry gets no second grant", () => {
  const now = Date.now();
  const cardId = nextCard();
  const { grant } = mintGrant({ team, lane, caller: "rn-a", cardId, now });
  assert.equal(cardLedger(team, cardId).id, grant.id);
  assert.equal(consumeGrant({ team, ref: `grant:${grant.id}`, caller: "rn-a", lane, now }).ok, true);
  assert.throws(() => mintGrant({ team, lane, caller: "rn-a", cardId, now }), /already issued its one grant/);
  // Even after the used marker ages out and a prune runs, the ledger keeps the card spent.
  const used = join(dir, `used-${grant.id}.json`);
  const old = (now - USED_RETENTION_MS - 1000) / 1000;
  utimesSync(used, old, old);
  pruneGrants(team, { now });
  assert.equal(existsSync(used), false);
  assert.throws(() => mintGrant({ team, lane, caller: "rn-a", cardId, now }), /already issued its one grant/);
  // Expired unused grant: also spent.
  const card2 = nextCard();
  mintGrant({ team, lane, caller: "rn-a", cardId: card2, now: now - GRANT_TTL_MS - 1 });
  assert.throws(() => mintGrant({ team, lane, caller: "rn-a", cardId: card2, now }), /already issued its one grant/);
  // A ledger left by a crash between ledger write and grant rename: spent, fail closed.
  const card3 = nextCard();
  writeFileSync(join(dir, `card-${card3}.json`), JSON.stringify({ ...grant, id: "c".repeat(32), cardId: card3 }));
  assert.throws(() => mintGrant({ team, lane, caller: "rn-a", cardId: card3, now }), /already issued its one grant/);
  assert.ok(JSON.parse(readFileSync(join(dir, `card-${cardId}.json`), "utf8")).id === grant.id);
});
