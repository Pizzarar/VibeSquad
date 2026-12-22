// idea-3172 (rescope of idea-3132): owner-minted single-use Review round-cap override grants.
//
// Allowlist, fail-closed: only the owner's "Grant review override" button on a needs-you card tagged as a review-cap override
// ask mints a grant (POST /__vibesquad/decisions/grant-override, server/decisions.mjs). Lean, option and free-text answers never
// mint. A grant is bound to the card's logged agent asker, its lane and the card id, expires after 15 minutes and admits one
// capped Review spawn: spawn_worker overrideAuthRef=grant:<id> (server/hooks/agent-duties.ts).
//
// Persistence: one JSON file per grant under <VIBESQUAD_HOME>/teams/<team>/override-grants/.
//  - mint writes <id>.json via a temp file + rename, so a crash leaves either the whole grant or nothing (no half-written grant).
//  - consume renames <id>.json to used-<id>.json. rename(2) is atomic: of two overlapping spawns exactly one rename succeeds,
//    the other gets ENOENT and is refused. A crash after the rename leaves the grant used; before it, still usable once.
//  - the id is 128 random bits (randomBytes), never a timestamp, so two grants minted in the same millisecond are distinct.
//  - expired grants and used markers older than USED_RETENTION_MS are pruned on every mint and consume.
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const GRANT_REF_PREFIX = "grant:";
export const GRANT_TTL_MS = 15 * 60 * 1000;
/** How long a used marker is kept (a second use within this time reports "already used" instead of "unknown"). */
export const USED_RETENTION_MS = 24 * 3600 * 1000;
const GRANT_ID_RE = /^[0-9a-f]{32}$/;
const SAFE_SEGMENT = /[^A-Za-z0-9_-]+/g;

const vsHome = (homeDir) => homeDir || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
const grantDir = (team, homeDir) => join(vsHome(homeDir), "teams", String(team || "vibesquad").replace(SAFE_SEGMENT, "_"), "override-grants");

/** `grant:<id>` -> id, or "" when the ref is not a well-formed grant ref. */
export function parseGrantRef(ref) {
  const s = String(ref ?? "").trim();
  if (!s.startsWith(GRANT_REF_PREFIX)) return "";
  const id = s.slice(GRANT_REF_PREFIX.length);
  return GRANT_ID_RE.test(id) ? id : "";
}

export const isGrantRef = (ref) => String(ref ?? "").trim().startsWith(GRANT_REF_PREFIX);

function readGrant(file) {
  try {
    const g = JSON.parse(readFileSync(file, "utf8"));
    return g && typeof g === "object" ? g : null;
  } catch {
    return null;
  }
}

/** Drops expired grants and old used markers. Never throws.
 * @param {string} team
 * @param {{ now?: number, homeDir?: string }} [opts] */
export function pruneGrants(team, { now = Date.now(), homeDir } = {}) {
  const dir = grantDir(team, homeDir);
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const file = join(dir, name);
    try {
      if (name.startsWith("used-")) {
        if (now - statSync(file).mtimeMs >= USED_RETENTION_MS) rmSync(file, { force: true });
      } else if (name.startsWith(".tmp-")) {
        if (now - statSync(file).mtimeMs >= GRANT_TTL_MS) rmSync(file, { force: true }); // a crash mid-mint
      } else if (name.endsWith(".json")) {
        const g = readGrant(file);
        if (!g || !(Date.parse(g.expiresAt) > now)) rmSync(file, { force: true });
      }
    } catch { /* best effort */ }
  }
}

/** The live (unexpired, unused) grant for a card, or null.
 * @param {string} team
 * @param {string} cardId
 * @param {{ now?: number, homeDir?: string }} [opts] */
export function activeGrantForCard(team, cardId, { now = Date.now(), homeDir } = {}) {
  const dir = grantDir(team, homeDir);
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
    const g = readGrant(join(dir, name));
    if (g && g.cardId === cardId && Date.parse(g.expiresAt) > now) return g;
  }
  return null;
}

/**
 * Mints a grant for one card. Re-minting for a card that already holds a live grant returns that grant (a double click or a
 * retry after a failed delivery never opens a second window). Sync end to end, so one server process cannot interleave two mints.
 * @param {{ team?: string, lane?: string, caller?: string, cardId?: string, issuer?: string, now?: number, homeDir?: string }} [opts]
 */
export function mintGrant({ team, lane, caller, cardId, issuer = "owner", now = Date.now(), homeDir } = {}) {
  if (!team || !lane || !cardId) throw new Error("a grant needs a team, lane and card id");
  if (!String(caller ?? "").startsWith("rn-")) throw new Error("a grant binds to an agent caller (rn-...)");
  pruneGrants(team, { now, homeDir });
  const held = activeGrantForCard(team, cardId, { now, homeDir });
  if (held) {
    if (held.caller !== caller || held.lane !== lane) throw new Error("this card already holds a grant for another caller or lane");
    return { grant: held, reused: true };
  }
  const dir = grantDir(team, homeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = randomBytes(16).toString("hex");
  const grant = {
    id, team: String(team), lane: String(lane), caller: String(caller), cardId: String(cardId), issuer: String(issuer),
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + GRANT_TTL_MS).toISOString(),
  };
  const tmp = join(dir, `.tmp-${id}`);
  writeFileSync(tmp, JSON.stringify(grant), { mode: 0o600, flag: "wx" });
  renameSync(tmp, join(dir, `${id}.json`));
  return { grant, reused: false };
}

/**
 * Redeems `grant:<id>` for one capped Review. Returns { ok: true, grant } or { ok: false, reason }. A caller or lane mismatch
 * or an expired grant is refused without consuming it (another agent cannot burn the owner's grant).
 * @param {{ team?: string, ref?: string, caller?: string, lane?: string, now?: number, homeDir?: string }} [opts]
 * @returns {{ ok: true, grant: any } | { ok: false, reason: string }}
 */
export function consumeGrant({ team, ref, caller, lane, now = Date.now(), homeDir } = {}) {
  const id = parseGrantRef(ref);
  if (!id) return { ok: false, reason: "malformed grant ref" };
  const dir = grantDir(team, homeDir);
  const file = join(dir, `${id}.json`);
  const used = join(dir, `used-${id}.json`);
  pruneGrants(team, { now, homeDir });
  const g = readGrant(file);
  if (!g) {
    let wasUsed = false;
    try { statSync(used); wasUsed = true; } catch { /* unknown */ }
    return { ok: false, reason: wasUsed ? "grant already used (single use)" : "unknown or expired grant" };
  }
  if (g.id !== id) return { ok: false, reason: "grant record mismatch" };
  if (!(Date.parse(g.expiresAt) > now)) return { ok: false, reason: "grant expired" };
  if (!caller || g.caller !== caller) return { ok: false, reason: `grant is bound to ${g.caller}, not ${caller || "this caller"}` };
  if (!lane || g.lane !== lane) return { ok: false, reason: `grant is bound to lane ${g.lane}, not ${lane || "this lane"}` };
  try {
    renameSync(file, used); // the atomic single-use gate
  } catch (e) {
    return { ok: false, reason: e?.code === "ENOENT" ? "grant already used (single use)" : "could not record the grant use" };
  }
  try { writeFileSync(used, JSON.stringify({ ...g, usedAt: new Date(now).toISOString() }), { mode: 0o600 }); } catch { /* the rename already consumed it */ }
  return { ok: true, grant: g };
}
