// Per-lane fail-streak spawn cap (idea-820; dups idea-660, idea-825). A lane whose last FAIL_STREAK_MAX worker spawns all
// failed at start (the first turn ended failed: died on launch, errored before any completed turn) is held: spawn_worker in
// that lane is refused for a cooldown instead of storming (usage review: 892 storms, android-app up to x11). The first refused
// spawn of each hold logs ONE notice (the caller's identity, server/mcp/tools.mjs): owner needs-you with gate "money" for a
// billing hold (idea-4630, idea-4638), or a non-owner blocker otherwise. A worker's first turn completing clears the lane and
// queues any open money needs-you notice for closing. A spawn after the cooldown is the half-open probe: if it fails too,
// the hold re-trips with a doubled cooldown.
// State is one JSON file (the `vs cap` store pattern, server/provider-failover.mjs) so the server (recorder,
// server/backend/runner-backend.mjs) and any MCP/CLI process (spawn_worker) share it.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isBillingError } from "../runner/provider-limit.mjs";
import { updateJsonFile } from "./file-lock.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";

export const FAIL_STREAK_MAX = 3;
export const FAIL_STREAK_COOLDOWN_MS = 10 * 60_000;
export const FAIL_STREAK_COOLDOWN_MAX_MS = 60 * 60_000;
/** Failures older than this no longer count toward a streak (a lane idle for an hour starts fresh). */
export const FAIL_STREAK_WINDOW_MS = 60 * 60_000;
/** Max close-write attempts for a queued spawn-hold money notice before giving up (idea-4643 L3). */
export const HOLD_CLOSE_MAX_ATTEMPTS = 3;
/** In-flight claim lease for closing a queued spawn-hold money notice so concurrent completions cannot double-close (idea-4642 L2). */
export const HOLD_CLOSE_LEASE_MS = 60_000;
const KEEP_IDS = 50;
const DECISION_ID_RE = /^n[yl]-[0-9a-f]{20}$/;

export function spawnStreakPath(env = process.env) {
  if (env.VIBESQUAD_SPAWN_STREAK_PATH) return env.VIBESQUAD_SPAWN_STREAK_PATH;
  return join(env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"), "lane-spawn-streaks.json");
}

export const laneKey = (team, lane) => `${String(team ?? "").trim().toLowerCase()}:${String(lane ?? "").trim().toLowerCase()}`;

// A test that forgot a temp VIBESQUAD_HOME must neither read nor write the real lane holds (test-guard.mjs).
const offLimits = (file) => isForbiddenRealHome(dirname(file));
const asObj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const cooldownFor = (trips) => Math.min(FAIL_STREAK_COOLDOWN_MS * 2 ** Math.max(0, trips - 1), FAIL_STREAK_COOLDOWN_MAX_MS);
const validNotices = (v) => (Array.isArray(v) ? v.filter((n) => n && typeof n === "object" && DECISION_ID_RE.test(String(n.decisionId ?? "")) && typeof n.agent === "string" && n.agent) : []);
const validClosedIds = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => String(x ?? "").trim()).filter((x) => DECISION_ID_RE.test(x)))].slice(-KEEP_IDS) : []);
const failIsBilling = (f) => Boolean(f && (typeof f.billing === "boolean" ? f.billing : isBillingError(f.error)));
function mergeNotices(base, extra) {
  const seen = new Set();
  const out = [];
  for (const n of [...validNotices(base), ...validNotices(extra)]) {
    if (seen.has(n.decisionId)) continue;
    seen.add(n.decisionId);
    out.push(n);
  }
  return out;
}

/**
 * Pure step: the lane record after one worker turn outcome. `outcome` is "completed" | "failed" (anything else: unchanged).
 * Only a worker's FIRST turn counts (an id that already completed a turn is a running worker, not a spawn). Billing vs
 * non-billing is classified once from the full error (or caller-supplied `billing` boolean) before truncating `error`.
 * Returns { rec, tripped, clearedNotices } where tripped = this failure started a new hold.
 */
export function stepLaneStreak(rec0, { agentId, outcome, error = "", billing, bornAt, now = Date.now() } = {}) {
  const rec = { fails: [], ok: [], trips: 0, heldUntil: 0, ...asObj(rec0) };
  rec.fails = (Array.isArray(rec.fails) ? rec.fails : []).filter((f) => f && now - f.at <= FAIL_STREAK_WINDOW_MS);
  rec.ok = Array.isArray(rec.ok) ? rec.ok : [];
  const id = String(agentId ?? "");
  if (!id || rec.ok.includes(id)) return { rec, tripped: false, clearedNotices: [] };
  if (outcome === "completed") {
    rec.ok = [...rec.ok, id].slice(-KEEP_IDS);
    const closedSet = new Set(validClosedIds(rec.closedNotices));
    const clearedNotices = validNotices(rec.notices).filter((n) => !closedSet.has(n.decisionId));
    const pendingCloses = mergeNotices(rec.pendingCloses, clearedNotices).filter((n) => !closedSet.has(n.decisionId));
    return {
      rec: {
        ...rec,
        fails: [],
        trips: 0,
        heldUntil: 0,
        billing: undefined,
        notifiedAt: undefined,
        notices: undefined,
        ...(pendingCloses.length ? { pendingCloses } : { pendingCloses: undefined }),
      },
      tripped: false,
      clearedNotices,
    };
  }
  if (outcome !== "failed" || rec.fails.some((f) => f.id === id)) return { rec, tripped: false, clearedNotices: [] };
  const isBilling = typeof billing === "boolean" ? billing : isBillingError(error);
  rec.fails = [...rec.fails, { id, at: now, error: String(error).replace(/\s+/g, " ").slice(0, 160), billing: isBilling }].slice(-KEEP_IDS);
  const heldUntil = Number(rec.heldUntil) || 0;
  if (now < heldUntil) return { rec, tripped: false, clearedNotices: [] }; // a spawn already in flight when the hold began: no extension or reclassification
  // Half-open: the first failure after a hold that ended within the window re-trips (the window would otherwise have aged
  // out the failures behind a 40-60 min hold, letting 3 more spawns storm). A hold older than that starts fresh.
  // Only a worker spawned AFTER the hold ended is the probe: one already in flight before it ended (bornAt < heldUntil)
  // failing late says nothing about the cure, so it neither re-trips nor resets the escalation (review L2b).
  const probe = (rec.trips || 0) > 0 && now - heldUntil <= FAIL_STREAK_WINDOW_MS;
  if (probe && Number.isFinite(bornAt) && bornAt < heldUntil) return { rec, tripped: false, clearedNotices: [] };
  if (!probe) rec.trips = 0;
  if (!probe && rec.fails.length < FAIL_STREAK_MAX) return { rec, tripped: false, clearedNotices: [] };
  rec.trips = (rec.trips || 0) + 1;
  rec.heldUntil = now + cooldownFor(rec.trips);
  rec.billing = isBilling;
  rec.notifiedAt = undefined;
  return { rec, tripped: true, clearedNotices: [] };
}

/** Recorder (server): fold one worker turn outcome into the lane's record. Never rejects; resolves the step result or null. */
export async function noteLaneSpawnOutcome({ team, lane, agentId, outcome, error, billing, bornAt, now = Date.now() }, { file = spawnStreakPath() } = {}) {
  if (!lane || !agentId || (outcome !== "completed" && outcome !== "failed") || offLimits(file)) return null;
  let out = null;
  try {
    await updateJsonFile(file, (doc) => {
      const lanes = asObj(asObj(doc).lanes);
      const key = laneKey(team, lane);
      out = stepLaneStreak(lanes[key], { agentId, outcome, error, billing, bornAt, now });
      return { lanes: { ...lanes, [key]: out.rec } };
    }, { fallback: { lanes: {} } });
  } catch {
    return null; // best effort: a missed outcome only delays a hold
  }
  return out;
}

/** The lane's live hold, or null: { streak, trips, until, lastError, ids, notified, billing }. Reads only. */
export function laneSpawnHold({ team, lane, now = Date.now() }, { file = spawnStreakPath() } = {}) {
  if (offLimits(file)) return null;
  let rec;
  try {
    rec = asObj(asObj(JSON.parse(readFileSync(file, "utf8"))).lanes)[laneKey(team, lane)];
  } catch {
    return null;
  }
  if (!rec || !(now < Number(rec.heldUntil))) return null;
  const fails = Array.isArray(rec.fails) ? rec.fails : [];
  const lastFail = fails.at(-1);
  // Legacy records written before rec.billing was persisted lack it; check all failures so a later in-flight
  // billing:false failure cannot demote a live legacy billing hold to a non-billing blocker (idea-4643 L1).
  const billing = typeof rec.billing === "boolean" ? rec.billing : fails.some(failIsBilling);
  return { streak: fails.length, trips: Number(rec.trips) || 1, until: Number(rec.heldUntil), lastError: lastFail?.error ?? "", ids: fails.slice(-FAIL_STREAK_MAX).map((f) => f.id), notified: !!rec.notifiedAt, billing };
}

/** Claim the hold's one notice: true for exactly one caller per hold (sets notifiedAt). Never rejects. */
export async function claimHoldNotice({ team, lane, now = Date.now() }, { file = spawnStreakPath() } = {}) {
  if (offLimits(file)) return false;
  let claimed = false;
  try {
    await updateJsonFile(file, (doc) => {
      const lanes = asObj(asObj(doc).lanes);
      const key = laneKey(team, lane);
      const rec = lanes[key];
      if (!rec || !(now < Number(rec.heldUntil)) || rec.notifiedAt) return doc;
      claimed = now;
      return { lanes: { ...lanes, [key]: { ...rec, notifiedAt: now } } };
    }, { fallback: { lanes: {} } });
  } catch {
    return false;
  }
  return claimed !== false;
}

/** Record an open money needs-you notice on the live hold so clearing the hold closes that Decision Desk card.
 *  If the hold already cleared, expired, or was replaced before this call landed, queues the notice straight into
 *  pendingCloses (unless already closed) so the card is never orphaned (idea-4642 L2). Never rejects. */
export async function recordHoldNotice({ team, lane, decisionId, agent, teamId, laneId, holdUntil, now = Date.now() }, { file = spawnStreakPath() } = {}) {
  const id = String(decisionId ?? "").trim();
  const who = String(agent ?? "").trim();
  if (!DECISION_ID_RE.test(id) || !who || offLimits(file)) return false;
  let saved = false;
  try {
    await updateJsonFile(file, (doc) => {
      const lanes = asObj(asObj(doc).lanes);
      const key = laneKey(team, lane);
      const rec = asObj(lanes[key]);
      const closed = validClosedIds(rec.closedNotices);
      if (closed.includes(id)) return doc; // already closed: idempotent no-op
      const pending = validNotices(rec.pendingCloses);
      if (pending.some((n) => n.decisionId === id)) {
        saved = true;
        return doc; // already queued for close
      }
      const entry = { decisionId: id, agent: who, team: String(teamId || team || "").trim(), lane: String(laneId || lane || "").trim() };
      const sameLiveHold = now < Number(rec.heldUntil) && !!rec.notifiedAt && (holdUntil === undefined || Number(rec.heldUntil) === Number(holdUntil));
      saved = true;
      if (sameLiveHold) {
        const notices = mergeNotices(rec.notices, [entry]);
        return { lanes: { ...lanes, [key]: { ...rec, notices } } };
      }
      // Hold already cleared (or expired / replaced): queue straight to pendingCloses so the next completed outcome closes it.
      const pendingCloses = mergeNotices(pending, [entry]);
      return { lanes: { ...lanes, [key]: { fails: [], ok: [], trips: 0, heldUntil: 0, ...rec, pendingCloses } } };
    }, { fallback: { lanes: {} } });
  } catch {
    return false;
  }
  return saved;
}

/** Atomically claim eligible pendingCloses entries for one caller under the file lock (prevents concurrent double-closes
 *  and bounds retries via HOLD_CLOSE_MAX_ATTEMPTS). Never rejects; returns the claimed entries. */
export async function claimPendingHoldCloses({ team, lane, now = Date.now(), maxAttempts = HOLD_CLOSE_MAX_ATTEMPTS, leaseMs = HOLD_CLOSE_LEASE_MS }, { file = spawnStreakPath() } = {}) {
  if (offLimits(file)) return [];
  const claimed = [];
  try {
    await updateJsonFile(file, (doc) => {
      const lanes = asObj(asObj(doc).lanes);
      const key = laneKey(team, lane);
      const rec = lanes[key];
      if (!rec) return doc;
      const closedSet = new Set(validClosedIds(rec.closedNotices));
      const prev = validNotices(rec.pendingCloses);
      if (!prev.length) return doc;
      let changed = false;
      const next = [];
      for (const n of prev) {
        if (closedSet.has(n.decisionId)) {
          changed = true;
          continue;
        }
        const attempts = Number(n.attempts) || 0;
        const closingUntil = Number(n.closingUntil) || 0;
        if (attempts >= maxAttempts || now < closingUntil) {
          next.push(n);
          continue;
        }
        changed = true;
        const nextAttempts = attempts + 1;
        next.push({ ...n, closingUntil: now + leaseMs, attempts: nextAttempts });
        claimed.push({ decisionId: n.decisionId, agent: n.agent, attempts: nextAttempts, ...(n.team ? { team: n.team } : {}), ...(n.lane ? { lane: n.lane } : {}) });
      }
      if (!changed) return doc;
      return { lanes: { ...lanes, [key]: { ...rec, ...(next.length ? { pendingCloses: next } : { pendingCloses: undefined }) } } };
    }, { fallback: { lanes: {} } });
  } catch {
    return [];
  }
  return claimed;
}

/** Release an in-flight pendingCloses lease after a failed append so a later completed outcome can retry (within maxAttempts).
 *  When `prune` is true or `attempts >= maxAttempts`, drops the entry from pendingCloses (without marking closedNotices). Never rejects. */
export async function releaseHoldNoticeClose({ team, lane, decisionId, error = "", prune = false, maxAttempts = HOLD_CLOSE_MAX_ATTEMPTS }, { file = spawnStreakPath() } = {}) {
  const id = String(decisionId ?? "").trim();
  if (!DECISION_ID_RE.test(id) || offLimits(file)) return false;
  let updated = false;
  try {
    await updateJsonFile(file, (doc) => {
      const lanes = asObj(asObj(doc).lanes);
      const key = laneKey(team, lane);
      const rec = lanes[key];
      if (!rec) return doc;
      const prev = validNotices(rec.pendingCloses);
      let changed = false;
      const errText = String(error ?? "").replace(/\s+/g, " ").slice(0, 160);
      const next = [];
      for (const n of prev) {
        if (n.decisionId !== id) {
          next.push(n);
          continue;
        }
        changed = true;
        if (prune || (maxAttempts > 0 && (Number(n.attempts) || 0) >= maxAttempts)) continue;
        next.push({ ...n, closingUntil: undefined, ...(errText ? { lastError: errText } : {}) });
      }
      if (!changed) return doc;
      updated = true;
      return { lanes: { ...lanes, [key]: { ...rec, ...(next.length ? { pendingCloses: next } : { pendingCloses: undefined }) } } };
    }, { fallback: { lanes: {} } });
  } catch {
    return false;
  }
  return updated;
}

/** Remove a closed money needs-you notice from pendingCloses and record its id in closedNotices so late retries never re-open it. Never rejects. */
export async function markHoldNoticeClosed({ team, lane, decisionId }, { file = spawnStreakPath() } = {}) {
  const id = String(decisionId ?? "").trim();
  if (!DECISION_ID_RE.test(id) || offLimits(file)) return false;
  let removed = false;
  try {
    await updateJsonFile(file, (doc) => {
      const lanes = asObj(asObj(doc).lanes);
      const key = laneKey(team, lane);
      const rec = lanes[key];
      if (!rec) return doc;
      const prev = validNotices(rec.pendingCloses);
      const next = prev.filter((n) => n.decisionId !== id);
      const prevClosed = validClosedIds(rec.closedNotices);
      const alreadyClosed = prevClosed.includes(id);
      if (next.length === prev.length && alreadyClosed) return doc;
      const closedNotices = alreadyClosed ? prevClosed : [...prevClosed, id].slice(-KEEP_IDS);
      removed = true;
      return {
        lanes: {
          ...lanes,
          [key]: {
            ...rec,
            ...(next.length ? { pendingCloses: next } : { pendingCloses: undefined }),
            closedNotices,
          },
        },
      };
    }, { fallback: { lanes: {} } });
  } catch {
    return false;
  }
  return removed;
}

/** Give the notice claim back (review L1: the needs-you write failed), so the next refused lead/Buddy/owner spawn retries it.
 *  Only clears this hold's claim (notifiedAt still set and the hold still live). Never rejects. */
export async function releaseHoldNotice({ team, lane, now = Date.now() }, { file = spawnStreakPath() } = {}) {
  if (offLimits(file)) return false;
  let released = false;
  try {
    await updateJsonFile(file, (doc) => {
      const lanes = asObj(asObj(doc).lanes);
      const key = laneKey(team, lane);
      const rec = lanes[key];
      if (!rec || !rec.notifiedAt || !(now < Number(rec.heldUntil))) return doc;
      released = true;
      return { lanes: { ...lanes, [key]: { ...rec, notifiedAt: undefined } } };
    }, { fallback: { lanes: {} } });
  } catch {
    return false;
  }
  return released;
}

/** "8:00 AM EST" (R15: owner-read times in US Eastern). */
export function etClock(ms) {
  return new Date(ms).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

/** The refusal / needs-you text for a hold. */
export function holdText(lane, hold) {
  const mins = Math.max(1, Math.ceil((hold.until - Date.now()) / 60_000));
  // After a hold, one failed probe re-trips it (stepLaneStreak), so the window may hold fewer than FAIL_STREAK_MAX fails (L2c).
  const what = hold.streak >= FAIL_STREAK_MAX ? `last ${hold.streak} worker spawns failed at start` : `the first worker spawn after an earlier hold failed at start again (hold #${hold.trips ?? 2}, ${hold.streak} failed in the last hour)`;
  return `SPAWN HOLD lane ${lane}: ${what} (${hold.ids.join(", ")}; last: ${hold.lastError || "no error text"}). spawn_worker refused until ${etClock(hold.until)} (~${mins} min). Fix the cause (provider cap/balance, cwd, binary) first.`;
}
