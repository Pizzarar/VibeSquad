// idea-3172 (rescope of idea-3132): owner-minted single-use Review round-cap override grants.
//
// Allowlist, fail-closed: only the owner's "Grant review override" button on a needs-you card tagged as a review-cap override
// ask mints a grant (POST /__vibesquad/decisions/grant-override, server/decisions.mjs). Lean, option and free-text answers never
// mint. A grant is bound to the card's logged agent asker, its Squad, its lane and the card id, expires after 15 minutes and
// admits one capped Review spawn: spawn_worker overrideAuthRef=grant:<id> (server/hooks/agent-duties.ts).
//
// Trust root (Sol r2 H1): a live grant exists only in this server process's memory (the `live` Map below). No redeemable
// grant is ever written to disk, so no file any agent can write (leads and Buddies are not under the worker record guard)
// can create, extend or rebind one. Redeem checks only the Map. A server restart drops every live grant: fail closed (the
// lane asks again, the owner clicks again on the new card).
//  - The per-card ledger <VIBESQUAD_HOME>/override-grants/<team>/card-<cardId>.json is only a "this card already minted"
//    marker (created O_CREAT|O_EXCL|O_NOFOLLOW under symlink-free dirs, never pruned) that blocks a second grant for the same card, even across a restart.
//    It carries no authority: deleting it can only allow a re-mint, which still needs an owner click on an open, verified
//    card; writing it can only refuse a mint. Its content is never read for redeem.
//  - Single use: consume deletes the id from the Map synchronously, so of two overlapping spawns exactly one wins.
//  - Sol r3 M1 (allowlist): a grant redeems only after markGrantDelivered, i.e. its own delivery closed its card; any other
//    close leaves it pending and unredeemable, whatever the route.
//  - revokeCardGrants drops a card's live grant (Sol r2 M1: a `/vs-log --closes` close; Sol r2 M2: the asker retired before
//    delivery), so no live grant outlives its open card.
//  - The id is 128 random bits (randomBytes), never a timestamp.
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsc, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const GRANT_REF_PREFIX = "grant:";
export const GRANT_TTL_MS = 15 * 60 * 1000;
/** How long a used id is remembered (a second use within this time reports "already used" instead of "unknown"). */
export const USED_RETENTION_MS = 24 * 3600 * 1000;
const GRANT_ID_RE = /^[0-9a-f]{32}$/;
const CARD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_SEGMENT = /[^A-Za-z0-9_-]+/g;

/** id -> grant. The only redeemable grants (server-process memory, never persisted). */
const live = new Map();
/** id -> usedAt ms (for the "already used" message only). */
const used = new Map();
/** Sol r3 M1 / Bug57 (a): id -> { deliveredAt, closeRef }. Allowlist: a live grant redeems only once its own successful
 * delivery closed its card (markGrantDelivered, called only by the grant button handler). A grant whose delivery failed stays
 * pending: if its card then closes any other way (Desk answer, dismiss, `--closes`, an owner chat `you` entry, a future
 * route), the resend is refused on the closed card, the grant is never marked, and it can never redeem. */
const delivered = new Map();

const vsHome = (homeDir) => homeDir || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
const grantsRoot = (homeDir) => join(vsHome(homeDir), "override-grants");
/** The card-marker root for one Squad: <VIBESQUAD_HOME>/override-grants/<team>. */
export const grantDir = (team, homeDir) => join(grantsRoot(homeDir), String(team || "vibesquad").replace(SAFE_SEGMENT, "_"));

/** Sol r3 L1: a real directory (not a symlink) at `p`, created 0700 if missing; throws GRANT_DIR_UNSAFE otherwise. */
function realDir(p, { recursive = false } = {}) {
  try { mkdirSync(p, { recursive, mode: 0o700 }); } catch (e) { if (e?.code !== "EEXIST") throw e; }
  const st = lstatSync(p);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Object.assign(new Error(`override-grants path ${p} is a symlink or not a directory; refusing to write a card marker`), { code: "GRANT_DIR_UNSAFE" });
  }
}
const ledgerFile = (dir, cardId) => join(dir, `card-${cardId}.json`);

/** `grant:<id>` -> id, or "" when the ref is not a well-formed grant ref. */
export function parseGrantRef(ref) {
  const s = String(ref ?? "").trim();
  if (!s.startsWith(GRANT_REF_PREFIX)) return "";
  const id = s.slice(GRANT_REF_PREFIX.length);
  return GRANT_ID_RE.test(id) ? id : "";
}

export const isGrantRef = (ref) => String(ref ?? "").trim().startsWith(GRANT_REF_PREFIX);

/** Drops expired live grants and old used ids. Never throws.
 * @param {{ now?: number }} [opts] */
export function pruneGrants({ now = Date.now() } = {}) {
  for (const [id, g] of live) if (!(Date.parse(g.expiresAt) > now)) { live.delete(id); delivered.delete(id); }
  for (const [id, at] of used) if (now - at >= USED_RETENTION_MS) used.delete(id);
}

/** True when the card's "already minted" marker exists (any content).
 * @param {string} team
 * @param {string} cardId
 * @param {{ homeDir?: string }} [opts] */
export function cardMinted(team, cardId, { homeDir } = {}) {
  if (!CARD_ID_RE.test(String(cardId ?? ""))) return false;
  try { readFileSync(ledgerFile(grantDir(team, homeDir), cardId)); return true; } catch { return false; }
}

const liveForCard = (team, cardId) => [...live.values()].find((g) => g.team === String(team) && g.cardId === String(cardId)) ?? null;

/**
 * Mints the one grant a card may ever have. A retry for a card whose grant is still live returns that grant (a double click
 * or a resend after a failed delivery never opens a second window); once it is used, expired, revoked or dropped by a
 * restart the card is spent for good. Sync end to end, so one server process cannot interleave two mints.
 * @param {{ team?: string, lane?: string, caller?: string, cardId?: string, issuer?: string, now?: number, homeDir?: string }} [opts]
 */
export function mintGrant({ team, lane, caller, cardId, issuer = "owner", now = Date.now(), homeDir, canonicalizeLane } = {}) {
  if (!team || !lane || !cardId) throw new Error("a grant needs a team, lane and card id");
  if (!CARD_ID_RE.test(String(cardId))) throw new Error("a grant needs a plain card id");
  if (!String(caller ?? "").startsWith("rn-")) throw new Error("a grant binds to an agent caller (rn-...)");
  const resolvedLane = typeof canonicalizeLane === "function" ? String(canonicalizeLane(lane) ?? "").trim() : String(lane);
  if (!resolvedLane) throw new Error("a grant lane could not be resolved to a unique live lane id");
  pruneGrants({ now });
  const held = liveForCard(team, cardId);
  if (held) {
    if (held.caller !== String(caller) || held.lane !== resolvedLane) throw new Error("this card already holds a grant for another caller or lane");
    return { grant: held, reused: true };
  }
  const spent = () => Object.assign(new Error("this card already issued its one grant (used, expired or revoked); have the lane ask again"), { code: "GRANT_CARD_SPENT" });
  const dir = grantDir(team, homeDir);
  // Sol r3 L1: every component under the grants root (the root itself, the Squad dir) must be a real directory, and the
  // marker opens O_NOFOLLOW|O_CREAT|O_EXCL, so no symlink redirects the write outside the root.
  realDir(grantsRoot(homeDir), { recursive: true });
  realDir(dir);
  const id = randomBytes(16).toString("hex");
  const grant = Object.freeze({
    id, team: String(team), lane: resolvedLane, caller: String(caller), cardId: String(cardId), issuer: String(issuer),
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + GRANT_TTL_MS).toISOString(),
  });
  try {
    // The marker claims the card before the grant goes live. Informational content only; never read back for authority.
    const fd = openSync(ledgerFile(dir, cardId), fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
    try { writeSync(fd, JSON.stringify({ cardId: grant.cardId, mintedAt: grant.issuedAt })); } finally { closeSync(fd); }
  } catch (e) {
    if (e?.code === "EEXIST") throw spent();
    throw e;
  }
  live.set(id, grant);
  return { grant, reused: false };
}

/** Drops the live grant(s) of a card. Returns how many were revoked.
 * @param {string} cardId
 * @param {{ team?: string }} [opts] */
export function revokeCardGrants(cardId, { team } = {}) {
  let n = 0;
  for (const [id, g] of live) {
    if (g.cardId === String(cardId ?? "") && (team == null || g.team === String(team))) { live.delete(id); delivered.delete(id); n += 1; }
  }
  return n;
}

/**
 * Marks a live grant delivered: its own answer reached the grantee and closed its card (closeRef = the closing `you` entry,
 * informational). Only the grant button handler calls this, after a successful delivery. Returns false for no live grant.
 * @param {string} id
 * @param {{ closeRef?: string, now?: number }} [opts] */
export function markGrantDelivered(id, { closeRef = "", now = Date.now() } = {}) {
  if (!live.has(String(id))) return false;
  delivered.set(String(id), Object.freeze({ deliveredAt: new Date(now).toISOString(), closeRef: String(closeRef ?? "") }));
  return true;
}

/** The live grant for a ref (tests and diagnostics), or null. */
export function liveGrant(ref) {
  const g = live.get(parseGrantRef(ref));
  return g && Date.parse(g.expiresAt) > Date.now() ? g : null;
}

/**
 * Redeems `grant:<id>` for one capped Review. Returns { ok: true, grant } or { ok: false, reason }. A caller, Squad or lane
 * mismatch or an expired grant is refused without consuming it (another agent cannot burn the owner's grant).
 * @param {{ team?: string, ref?: string, caller?: string, lane?: string, now?: number }} [opts]
 * @returns {{ ok: true, grant: any } | { ok: false, reason: string }}
 */
export function consumeGrant({ team, ref, caller, lane, now = Date.now() } = {}) {
  const id = parseGrantRef(ref);
  if (!id) return { ok: false, reason: "malformed grant ref" };
  pruneGrants({ now });
  const g = live.get(id);
  if (!g) return { ok: false, reason: used.has(id) ? "grant already used (single use)" : "unknown, expired or revoked grant (a server restart drops live grants)" };
  if (g.team !== String(team ?? "")) return { ok: false, reason: "unknown, expired or revoked grant (a server restart drops live grants)" };
  if (!(Date.parse(g.expiresAt) > now)) return { ok: false, reason: "grant expired" };
  if (!caller || g.caller !== caller) return { ok: false, reason: `grant is bound to ${g.caller}, not ${caller || "this caller"}` };
  if (!lane || g.lane !== lane) return { ok: false, reason: `grant is bound to lane ${g.lane}, not ${lane || "this lane"}` };
  if (!delivered.has(id)) return { ok: false, reason: "grant was never delivered as its card's answer (the card closed another way or the delivery failed); have the lane ask again" };
  live.delete(id);
  delivered.delete(id); // the single-use gate (sync: no other redeem can interleave)
  used.set(id, now);
  return { ok: true, grant: g };
}

/** Test hook: forget every live and used grant (a simulated server restart). */
export function _resetGrantsForTest() {
  live.clear();
  used.clear();
  delivered.clear();
}

/** Test hook: the live grants (copies). */
export function _liveGrantsForTest() {
  return [...live.values()];
}
