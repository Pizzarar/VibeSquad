// Feature page helpers (mock 03-feature): the recorded plan and "done when" text, and Park / Resume.
// Uses two existing routes only: GET /__vibesquad/proposals/find and POST /__vibesquad/scheduler/hold | unhold.
import { useCallback, useEffect, useRef, useState } from "react";
import { dedupedLoader, listenTabReturn } from "./tabReturn.ts";
import { fetchReturnDigest } from "./returnDigest.ts";
import { selectTryBuild, type TryBuild } from "./shellV2TryMonitorLogic.ts";
import {
  holdTargets, parseSchedulerStatus, SCHEDULER_CHANGED_EVENT, SCHEDULER_STATUS_PATH,
  type HoldRequest, type SchedulerStatus,
} from "./shellV2Logic.ts";

export type FeaturePlan = { plan: string[]; doneWhen: string[] };

const clean = (raw: unknown) => (typeof raw === "string" ? raw.trim() : "");
const norm = (s: string) => s.toLowerCase().replace(/[.!?]+$/, "").replace(/\s+/g, " ").trim();

/** One entry per written line, list markers dropped. Wording is never changed. */
function lines(raw: unknown): string[] {
  return clean(raw).split(/\r?\n/).map(l => l.replace(/^\s*(?:[-*•]\s+|\d+[.)]\s+)/, "").trim()).filter(Boolean);
}

/** Plan and "done when" from a full proposal record. Null when it records neither. */
export function planFromProposal(proposal: unknown): FeaturePlan | null {
  const promise = (proposal as { promise?: Record<string, unknown> } | null)?.promise;
  if (!promise || typeof promise !== "object") return null;
  const plan = promise.kind === "explore"
    ? [...lines(promise.curiosity), ...lines(promise.experiment)]
    : lines(promise.direction);
  const seen = new Set<string>();
  const doneWhen = [...lines(promise.completionCondition), ...lines(promise.acceptanceScene)]
    .filter(l => !seen.has(norm(l)) && !!seen.add(norm(l)));
  return plan.length || doneWhen.length ? { plan, doneWhen } : null;
}

export type FeaturePlanState = { plan: FeaturePlan | null; error: boolean };
const NO_PLAN: FeaturePlanState = { plan: null, error: false };

/** Loads the plan behind a feature. `revision` is only a reload key: a new revision on the scheduler feed reads the text again. */
export function useFeaturePlan(teamId: string, proposalId: string | null, revision: number | null): FeaturePlanState {
  const scope = teamId && proposalId ? `${teamId}|${proposalId}` : "";
  const [state, setState] = useState<FeaturePlanState & { scope: string }>({ scope: "", ...NO_PLAN });
  useEffect(() => {
    if (!scope || !proposalId) return;
    let current = true;
    let at = 0;
    const load = async () => {
      const mine = ++at;
      try {
        const response = await fetch(`/__vibesquad/proposals/find?${new URLSearchParams({ teamId, proposalId })}`, { cache: "no-store" });
        // 404 = the record is gone: nothing to show, not a failure.
        if (!response.ok && response.status !== 404) throw new Error(`request failed (${response.status})`);
        const body = response.ok ? await response.json() as { proposal?: unknown } | null : null;
        if (current && mine === at) setState({ scope, plan: planFromProposal(body?.proposal), error: false });
      } catch {
        if (current && mine === at) setState(prev => ({ scope, plan: prev.scope === scope ? prev.plan : null, error: true }));
      }
    };
    const onReturn = dedupedLoader(load);
    onReturn();
    const stop = listenTabReturn(onReturn);
    return () => { current = false; stop(); };
  }, [scope, teamId, proposalId, revision]);
  return state.scope === scope ? state : NO_PLAN;
}

export type TryBuildState = { known: boolean; build: TryBuild | null };
const BUILD_UNKNOWN: TryBuildState = { known: false, build: null };

/** The newest build the Try page can open for this project. Not known until the first good answer. */
export function useTryBuild(projectId: string, active: boolean): TryBuildState {
  const [state, setState] = useState<TryBuildState & { projectId: string }>({ projectId: "", ...BUILD_UNKNOWN });
  useEffect(() => {
    if (!active || !projectId) return;
    let current = true;
    const onReturn = dedupedLoader(async () => {
      try {
        const build = selectTryBuild(await fetchReturnDigest({ project: projectId, portfolio: true }), projectId);
        if (current) setState({ projectId, known: true, build });
      } catch { /* keep the last answer: the button stays rather than vanishing on a failed read */ }
    });
    onReturn();
    const stop = listenTabReturn(onReturn);
    return () => { current = false; stop(); };
  }, [projectId, active]);
  return state.projectId === projectId ? state : BUILD_UNKNOWN;
}

const PARK_REASON = "Parked from the Feature page";
const RESUME_REASON = "Resumed from the Feature page";

export type ParkControl = {
  action: "park" | "resume";
  requests: HoldRequest[];
  /** Why it is on hold (resume only), when that was recorded and is not just this page's own note. */
  reason: string | null;
};

/**
 * What Park would do to this feature right now: a hold on each of its own work items, never the whole project.
 * A hold also stops and archives the agents on that work (server releaseWorkers), so the page asks before sending it.
 * Null when nothing here can be held or resumed. Part-held features offer Park for the rest first.
 */
export function parkControl(status: SchedulerStatus | null, projectId: string, workIds: readonly string[]): ParkControl | null {
  if (!status || !projectId) return null;
  const targets = [...new Set(workIds)]
    .map(workId => holdTargets(status, { projectId, laneId: null, workId, finalMock: true }).card)
    .filter(t => !t.disabled);
  const say = (reason: string) => (r: HoldRequest): HoldRequest => ({ ...r, body: { ...r.body, reason } });
  const open = targets.filter(t => !t.held);
  if (open.length) return { action: "park", requests: open.flatMap(t => t.place.map(say(PARK_REASON))), reason: null };
  if (!targets.length) return null;
  const reason = targets.map(t => t.holdReason ?? "").find(r => r && r !== PARK_REASON && !/\(Shell v2\)$/.test(r)) ?? null;
  return { action: "resume", requests: targets.flatMap(t => t.lift.map(say(RESUME_REASON))), reason };
}

/** Sends every request, then reports what failed. Work that already moved on (no longer holdable, or not held) is skipped. */
export async function sendParkRequests(requests: readonly HoldRequest[], fetcher: typeof fetch = fetch): Promise<{ done: number; skipped: number }> {
  let done = 0;
  let skipped = 0;
  const failed: string[] = [];
  for (const { path, body } of requests) {
    try {
      const response = await fetcher(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (response.ok) { done += 1; continue; }
      const detail = await response.json().catch(() => null) as { error?: string; code?: string } | null;
      const gone = path.endsWith("/unhold")
        ? detail?.code === "NOT_HELD" || detail?.error === "work is not held"
        : detail?.error === "work cannot be held";
      if (response.status === 409 && gone) skipped += 1;
      else failed.push(detail?.error || `request failed (${response.status})`);
    } catch (e) {
      failed.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (failed.length) throw new Error(requests.length > 1 ? `${failed.length} of ${requests.length} failed: ${failed[0]}` : failed[0]);
  return { done, skipped };
}

async function readStatusNow(projectId: string): Promise<SchedulerStatus> {
  const response = await fetch(`${SCHEDULER_STATUS_PATH}?project=${encodeURIComponent(projectId)}`, { cache: "no-store" });
  const status = response.ok ? parseSchedulerStatus(await response.json().catch(() => null)) : null;
  if (!status) throw new Error("could not read the current state");
  return status;
}

/** Runs Park or Resume once at a time. Park re-reads first; Resume sends exactly what was confirmed, so a changed hold is refused. */
export function useParkAction(projectId: string, workIds: readonly string[], scope: string) {
  const [state, setState] = useState<{ scope: string; busy: boolean; error: string | null }>({ scope, busy: false, error: null });
  const running = useRef(false);
  const run = useCallback(async (control: ParkControl) => {
    if (running.current) return;
    running.current = true;
    setState({ scope, busy: true, error: null });
    let error: string | null = null;
    try {
      if (control.action === "park") {
        const fresh = parkControl(await readStatusNow(projectId), projectId, workIds);
        // Someone else parked it first: that is the state asked for.
        if (fresh?.action === "park") {
          const { done } = await sendParkRequests(fresh.requests);
          if (!done) error = "This can't be parked any more.";
        } else if (!fresh) error = "This can't be parked any more.";
      } else await sendParkRequests(control.requests);
    } catch (e) {
      error = `Couldn't ${control.action} this: ${e instanceof Error ? e.message : String(e)}`;
    }
    running.current = false;
    setState({ scope, busy: false, error });
    window.dispatchEvent(new Event(SCHEDULER_CHANGED_EVENT));
  }, [projectId, workIds, scope]);
  return { busy: state.busy, error: state.scope === scope ? state.error : null, run };
}
