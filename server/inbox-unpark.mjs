// Audit F1/F8: slow weekly resurfacing of old held inbox cards + due parkUntil expiry sweep.
// Reuses existing scheduler (nextCronRun), ISO week (isoWeek), lock/atomic write (withFileLock, writeFileAtomic),
// and inbox helpers (updateInboxCards, reopenParkedCard, reopenDueParkedCards). Never wakes agents per card.
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./brief-write.mjs";
import { withFileLock } from "./file-lock.mjs";
import {
  parkedByTriage,
  parkUntilMs,
  reopenDueParkedCards,
  reopenParkedCard,
  updateInboxCards,
} from "./inbox.mjs";
import { REVIEW_RESEEN_RE } from "./providers-catalog.mjs";
import { isoWeek } from "./quota-alert.mjs";
import { nextCronRun } from "./schedules.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";
import { vibesquadHome } from "./user-settings.mjs";

/** Monday 14:00Z (one hour after usage-weekly). */
export const WEEKLY_UNPARK_CRON = "0 14 * * 1";
/** Only held cards older than 14 days enter the weekly backlog pass. */
export const UNPARK_MIN_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** Fixed cap: at most 3 old held cards per (teamId, laneId) per ISO week. */
export const UNPARK_PER_LANE_CAP = 3;
/** Fixed cap: at most 15 old held cards total per ISO week across all lanes (never dump 851 cards at once). */
export const UNPARK_TOTAL_CAP = 15;
/** Hourly check for due parkUntil dates and the weekly cron boundary. */
export const UNPARK_TICK_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

const dirOf = (home) => path.join(home || vibesquadHome(), "runner", "inbox-unpark");
export const unparkStatePath = (home) => path.join(dirOf(home), "state.json");

function readState(stateFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      lastRunAt: Number(parsed?.lastRunAt) || 0,
      weekKey: typeof parsed?.weekKey === "string" ? parsed.weekKey : "",
      releasedIds: Array.isArray(parsed?.releasedIds) ? parsed.releasedIds : [],
      releasedByLane: parsed?.releasedByLane && typeof parsed.releasedByLane === "object" ? parsed.releasedByLane : {},
    };
  } catch {
    return { lastRunAt: 0, weekKey: "", releasedIds: [], releasedByLane: {} };
  }
}

function repeatCount(card) {
  const m = String(card?.summaryNote || "").match(REVIEW_RESEEN_RE);
  const n = Number(m?.[1] ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function compareCandidates(a, b) {
  if (b.repeats !== a.repeats) return b.repeats - a.repeats;
  if (a.parkedMs !== b.parkedMs) return a.parkedMs - b.parkedMs;
  return String(a.card.id).localeCompare(String(b.card.id));
}

function laneKeyOf(card) {
  return `${String(card.teamId || "vibesquad").toLowerCase()}/${String(card.laneId || "_unassigned").toLowerCase()}`;
}

/**
 * Run one capped weekly unpark pass for old held cards.
 * Guarded by `state.json.lock` -> `inbox.json.lock` (fixed lock order) and keyed by ISO week so restarts
 * and repeated runs in the same week never release past the cap.
 */
export async function runWeeklyUnparkPass({
  home,
  nowMs = Date.now(),
  minAgeMs = UNPARK_MIN_AGE_MS,
  perLaneCap = UNPARK_PER_LANE_CAP,
  totalCap = UNPARK_TOTAL_CAP,
  logMetric,
} = {}) {
  const dir = home || vibesquadHome();
  const weekKey = isoWeek(nowMs);
  if (isForbiddenRealHome(dir)) return { skipped: true, weekKey, releasedIds: [], releasedByLane: {} };

  const stateFile = unparkStatePath(dir);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const date = new Date(nowMs).toISOString().slice(0, 10);
  const nowIso = new Date(nowMs).toISOString();

  return withFileLock(stateFile, async () => {
    const prior = readState(stateFile);
    if (prior.weekKey === weekKey) {
      return { alreadyRan: true, weekKey, releasedIds: [], releasedByLane: {} };
    }

    const releasedIds = [];
    const releasedByLane = {};
    const existingIds = [];
    const existingByLane = {};

    await updateInboxCards(dir, (cards) => {
      // Check the cards themselves under the inbox lock so a crash between the inbox write and state.json write,
      // or a damaged/deleted state.json, cannot release a second batch in the same week.
      for (const card of cards) {
        if (card?.unparkedWeek !== weekKey) continue;
        existingIds.push(card.id);
        (existingByLane[laneKeyOf(card)] ??= []).push(card.id);
      }
      if (existingIds.length > 0) return;

      const byLane = new Map();
      for (const card of cards) {
        if (!parkedByTriage(card)) continue;
        const parkedMs = Date.parse(card.parkedAt);
        if (!Number.isFinite(parkedMs) || nowMs - parkedMs < minAgeMs) continue;
        // Respect explicit future parkUntil dates (e.g. owner-principle cards parked until a chosen date).
        const untilMs = parkUntilMs(card.parkUntil);
        if (Number.isFinite(untilMs) && untilMs > nowMs) continue;
        const lk = laneKeyOf(card);
        if (!byLane.has(lk)) byLane.set(lk, []);
        byLane.get(lk).push({ card, laneKey: lk, repeats: repeatCount(card), parkedMs });
      }

      for (const list of byLane.values()) list.sort(compareCandidates);
      const lanes = [...byLane.entries()].sort((a, b) => compareCandidates(a[1][0], b[1][0]) || a[0].localeCompare(b[0]));

      // Round-robin across lanes (most repeated / oldest first) within both perLaneCap and totalCap.
      const picked = [];
      for (let round = 0; round < perLaneCap && picked.length < totalCap; round++) {
        let addedInRound = false;
        for (const [, list] of lanes) {
          if (picked.length >= totalCap) break;
          if (round >= list.length) continue;
          picked.push(list[round]);
          addedInRound = true;
        }
        if (!addedInRound) break;
      }

      for (const item of picked) {
        const ageDays = Math.floor((nowMs - item.parkedMs) / DAY_MS);
        const reason = item.repeats > 0
          ? `weekly review of old held cards (held ${ageDays}d, seen ${item.repeats}x).`
          : `weekly review of old held cards (held ${ageDays}d).`;
        if (!reopenParkedCard(item.card, { date, reason })) continue;
        item.card.unparkedWeek = weekKey;
        item.card.updatedAt = nowIso;
        releasedIds.push(item.card.id);
        (releasedByLane[item.laneKey] ??= []).push(item.card.id);
      }
    });

    if (existingIds.length > 0) {
      writeFileAtomic(stateFile, JSON.stringify({
        lastRunAt: nowMs,
        weekKey,
        releasedIds: existingIds,
        releasedByLane: existingByLane,
      }, null, 2));
      return { alreadyRan: true, weekKey, releasedIds: [], releasedByLane: {} };
    }

    writeFileAtomic(stateFile, JSON.stringify({ lastRunAt: nowMs, weekKey, releasedIds, releasedByLane }, null, 2));
    if (logMetric && releasedIds.length > 0) {
      const lanes = Object.keys(releasedByLane).length;
      try {
        await Promise.resolve(logMetric(`inbox-unpark: week=${weekKey} released=${releasedIds.length} lanes=${lanes}`));
      } catch {}
    }
    return { weekKey, releasedIds, releasedByLane };
  });
}

/**
 * Server job: wakes every tickMs (default 1h). Reopens any held card whose `parkUntil` date arrived
 * (uncapped), and runs the capped weekly unpark pass once per ISO week after WEEKLY_UNPARK_CRON.
 * State persists at `<home>/runner/inbox-unpark/state.json`.
 */
export function startInboxUnparkWatcher({
  home,
  tickMs = UNPARK_TICK_MS,
  now = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  log = () => {},
  logMetric,
  env = process.env,
  ...opts
} = {}) {
  if (env.VS_INBOX_UNPARK === "0") return { tick: async () => ({ skipped: true }), stop() {} };
  const dir = home || vibesquadHome();
  const stateFile = unparkStatePath(dir);
  let inFlight = null;

  const tick = () => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        if (isForbiddenRealHome(dir)) return { skipped: true };
        const t = now();
        const due = await reopenDueParkedCards({ baseHome: dir, nowMs: t });
        if (logMetric && due.reopenedIds.length > 0) {
          try {
            await Promise.resolve(logMetric(`inbox-unpark: due=${due.reopenedIds.length}`));
          } catch {}
        }
        const prior = readState(stateFile);
        const dueAt = nextCronRun(WEEKLY_UNPARK_CRON, prior.lastRunAt || t - WEEK_MS, "UTC");
        let weekly = null;
        if (dueAt !== null && dueAt <= t && prior.weekKey !== isoWeek(t)) {
          weekly = await runWeeklyUnparkPass({ home: dir, nowMs: t, logMetric, ...opts });
        }
        return { due, weekly };
      } catch (e) {
        log(`inbox-unpark failed: ${e?.message ?? e}`);
        return { error: String(e?.message ?? e) };
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  const timer = setIntervalFn(() => void tick(), tickMs);
  timer.unref?.();
  void tick();
  return { tick, stop() { clearIntervalFn(timer); } };
}
