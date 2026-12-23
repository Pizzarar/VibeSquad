// Which feature a Decide question is about, and that feature's stage (Decide page side column, mock 01-decide).
// Links only on recorded ids. Two features can share a lane, so the lane never decides it: no recorded link means no feature shown.
// The stage comes from the Feature page's own model, so Decide and the page behind the link always agree.
import { buildFeatureDetailModel, FEATURE_STAGES } from "./featureDetailLogic.ts";
import { buildFeatureTimeline, type FeatureRow } from "./featureTimelineLogic.ts";
import type { SchedulerStatus } from "./shellV2Logic.ts";
import type { TeamView } from "./teams.ts";

export type DecideFeatureLink = { key: string; name: string; stageIndex: number; stageLabel: string };

export type DecideFeatureAsk = {
  id: string;
  askerId?: string;
  asker?: { id: string } | null;
  sourceIds?: string[];
  payload?: Record<string, unknown>;
};

type MatchRow = Pick<FeatureRow, "key" | "ask" | "agentIds" | "workIds" | "promiseIds">;

const text = (raw: unknown) => (typeof raw === "string" ? raw.trim() : "");

/** Feature keys a question may point at, best first. A recorded work or promise id is final: if nothing carries it, nothing else is tried. */
export function decideFeatureKeys(ask: DecideFeatureAsk, rows: readonly MatchRow[]): string[] {
  const workId = text(ask.payload?.workId);
  const promiseId = (text(ask.payload?.promiseId) || text(ask.payload?.promiseRef)).toLowerCase();
  if (workId || promiseId) {
    const byWork = workId ? rows.find((r) => r.workIds?.includes(workId)) : undefined;
    const byPromise = promiseId ? rows.find((r) => r.promiseIds?.includes(promiseId)) : undefined;
    // Planned and finished features are not timeline rows; they are found by their own key.
    return [byWork?.key, workId && `work:${workId}`, byPromise?.key, promiseId && `promise:${promiseId}`]
      .filter((key): key is string => Boolean(key));
  }
  const askIds = new Set([ask.id, ...(ask.sourceIds ?? [])]);
  const byAsk = rows.find((r) => r.ask?.id && askIds.has(r.ask.id));
  if (byAsk) return [byAsk.key];
  const asker = ask.askerId || ask.asker?.id;
  const byAsker = asker ? rows.filter((r) => r.agentIds.includes(asker)) : [];
  // An agent on several features does not say which one it is asking about.
  return byAsker.length === 1 ? [byAsker[0].key] : [];
}

export function decideFeatureLink(input: {
  ask: DecideFeatureAsk;
  projectId: string;
  status: SchedulerStatus | null;
  pending: Parameters<typeof buildFeatureTimeline>[0]["pending"];
  view: TeamView | null | undefined;
  now: number;
  /** False when the last refresh failed: the stage is then the last one known. */
  live: boolean;
}): DecideFeatureLink | null {
  const { ask, projectId, status, pending, view, now, live } = input;
  if (!status) return null;
  const timeline = buildFeatureTimeline({ status, projectId, pending, views: view ? [view] : [], now });
  for (const featureKey of decideFeatureKeys(ask, [...timeline.shown, ...timeline.quiet])) {
    const model = buildFeatureDetailModel({ featureKey, projectId, status, pending, view, now, live });
    if (!model.found) continue;
    const label = FEATURE_STAGES[model.stageIndex].label;
    return { key: model.key, name: model.title, stageIndex: model.stageIndex, stageLabel: live ? label : `Last known: ${label}` };
  }
  return null;
}
