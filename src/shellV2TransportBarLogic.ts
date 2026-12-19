import { etClock, etDateTime } from "./etTime.ts";
import { formatUsd, spendSummary, type SchedulerStatus, type SchedulerWork } from "./shellV2Logic.ts";

type DatedWork = SchedulerWork & { deadlineAt?: unknown };

const amount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

function projectWork(status: SchedulerStatus | null, projectId: string | null): DatedWork[] {
  return status?.work.filter(work => !projectId || work.project.toLowerCase() === projectId.toLowerCase()) ?? [];
}

export function transportMetrics(status: SchedulerStatus | null, projectId: string | null) {
  const work = projectWork(status, projectId);
  const spend = spendSummary(status, projectId);
  const usd = spend && amount(spend.usd) && work.some(card => amount(card.spend?.usd)) ? spend.usd : null;
  const cap = amount(spend?.capUsd) ? spend.capUsd : null;
  const deadline = work.reduce((earliest, card) => {
    if (card.state === "done" || typeof card.deadlineAt !== "string") return earliest;
    const due = Date.parse(card.deadlineAt);
    return Number.isFinite(due) ? Math.min(earliest, due) : earliest;
  }, Infinity);

  return {
    spendLabel: (usd === null ? "—" : formatUsd(usd)) + (cap === null ? "" : " / " + formatUsd(cap)),
    spendFraction: usd !== null && cap !== null && cap > 0 ? Math.min(1, usd / cap) : null,
    dueLabel: etClock(deadline) || "—",
    dueTitle: Number.isFinite(deadline) ? "Next work deadline · " + etDateTime(deadline) : "No work deadline recorded",
    dueAt: Number.isFinite(deadline) ? new Date(deadline).toISOString() : null,
  };
}

export function tokenSample(status: SchedulerStatus, projectId: string | null, at: number) {
  const counters = new Map(projectWork(status, projectId).map(card => [card.workId, card.spend?.tokens]));
  return { at, counters };
}

export type TokenSample = ReturnType<typeof tokenSample>;

// A rate describes scheduler-recorded usage between successful reads of the same work.
export function recordedTokensPerMinute(previous: TokenSample, current: TokenSample): number | null {
  const minutes = (current.at - previous.at) / 60_000;
  if (minutes <= 0 || minutes > 2 || previous.counters.size !== current.counters.size) return null;
  let delta = 0;
  let measured = false;
  for (const [id, value] of current.counters) {
    if (!previous.counters.has(id)) return null;
    const before = previous.counters.get(id);
    if (before !== undefined && (!amount(before) || !amount(value) || value < before)) return null;
    if (value === undefined) continue;
    if (!amount(value)) return null;
    measured = true;
    delta += value - (before ?? 0);
  }
  const rate = delta / minutes;
  return measured && amount(rate) ? rate : null;
}
