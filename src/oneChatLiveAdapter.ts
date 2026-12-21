// Live K2 Commitment Adapter for One Chat UI (idea-3077).
// Fetches lane/project commitments from `GET /api/commitments` and hydrates inline `OneChatAck` cards
// so state transitions (`noted -> claimed -> building -> ready_to_try -> held -> adopted -> superseded`)
// reflect live K2 ledger state, while skipping network calls in `?demo=1` mode and failing gracefully.

import { useEffect, useState } from "react";
import { DEMO } from "./demoFlag.ts";
import {
  normalizeCommitment,
  type OneChatAck,
  type OneChatCommitment,
} from "./oneChatAck.ts";
import { subscribeCommitmentChanges } from "./runnerBridge.ts";

export type CommitmentScope = {
  teamId: string;
  laneId: string;
};

export type FetchLiveCommitmentsOptions = {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  demo?: boolean;
};

export type FetchLiveCommitmentsResult = {
  ok: boolean;
  commitments: OneChatCommitment[];
  skipped?: boolean;
};

export function commitmentsEndpointUrl(scope: CommitmentScope): string {
  const params = new URLSearchParams({
    teamId: scope.teamId.trim(),
    laneId: scope.laneId.trim(),
  });
  return `/api/commitments?${params.toString()}`;
}

export async function fetchLiveCommitments(
  scope: CommitmentScope | null | undefined,
  opts?: FetchLiveCommitmentsOptions,
): Promise<FetchLiveCommitmentsResult> {
  const isDemo = opts?.demo ?? DEMO;
  const teamId = scope?.teamId?.trim() ?? "";
  const laneId = scope?.laneId?.trim() ?? "";
  if (isDemo || !teamId || !laneId) {
    return { ok: true, commitments: [], skipped: true };
  }

  const doFetch = opts?.fetchImpl ?? (typeof fetch === "function" ? fetch : null);
  if (!doFetch) {
    return { ok: false, commitments: [] };
  }

  try {
    const res = await doFetch(commitmentsEndpointUrl({ teamId, laneId }), {
      cache: "no-store",
      signal: opts?.signal,
    });
    if (!res.ok) {
      return { ok: false, commitments: [] };
    }
    const data = (await res.json()) as { ok?: unknown; commitments?: unknown } | null;
    if (!data || data.ok !== true || !Array.isArray(data.commitments)) {
      return { ok: false, commitments: [] };
    }
    const commitments = data.commitments
      .map(normalizeCommitment)
      .filter((c): c is OneChatCommitment => c !== null);
    return { ok: true, commitments };
  } catch {
    return { ok: false, commitments: [] };
  }
}

/**
 * Merge live K2 ledger commitments into an inline `OneChatAck`, matching by `id`.
 * The live ledger record is the source of truth for matched rows so cleared optional
 * fields (`waitReason`, `waitNext`, `supersededBy`, etc.) are not preserved from the inline snapshot.
 */
export function hydrateOneChatAck(
  ack: OneChatAck,
  liveCommitments: readonly OneChatCommitment[],
): OneChatAck {
  if (!liveCommitments.length) return ack;
  const liveById = new Map<string, OneChatCommitment>();
  for (const item of liveCommitments) {
    if (item.id) liveById.set(item.id, item);
  }
  if (!liveById.size) return ack;

  let changed = false;
  const commitments = ack.commitments.map((item) => {
    if (!item.id) return item;
    const live = liveById.get(item.id);
    if (!live) return item;
    changed = true;
    return live;
  });

  return changed ? { ...ack, commitments } : ack;
}

/**
 * Subscribe to live K2 commitments for the active lane/project.
 * Keys the snapshot by `(teamId, laneId)` so a scope change immediately drops the previous
 * lane's ledger, and refreshes on lane-scoped commitment SSE events as well as `refreshKey`.
 */
export function useLiveCommitments(
  scope: CommitmentScope | null | undefined,
  refreshKey?: unknown,
): readonly OneChatCommitment[] {
  const teamId = scope?.teamId?.trim() ?? "";
  const laneId = scope?.laneId?.trim() ?? "";
  const scopeKey = !DEMO && teamId && laneId
    ? `${teamId.toLowerCase()}::${laneId.toLowerCase()}`
    : "";
  const [snapshot, setSnapshot] = useState<{
    scopeKey: string;
    commitments: readonly OneChatCommitment[];
  }>({ scopeKey: "", commitments: [] });
  const [changeSeq, setChangeSeq] = useState(0);

  useEffect(() => {
    if (!scopeKey) return;
    return subscribeCommitmentChanges({ teamId, laneId }, () => {
      setChangeSeq((n) => n + 1);
    });
  }, [scopeKey, teamId, laneId]);

  useEffect(() => {
    if (!scopeKey) {
      setSnapshot({ scopeKey: "", commitments: [] });
      return;
    }
    setSnapshot((prev) => (prev.scopeKey === scopeKey ? prev : { scopeKey, commitments: [] }));

    const controller = new AbortController();
    let active = true;

    void fetchLiveCommitments({ teamId, laneId }, { signal: controller.signal }).then((res) => {
      if (!active || controller.signal.aborted) return;
      if (res.ok) {
        setSnapshot({ scopeKey, commitments: res.commitments });
      }
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [scopeKey, teamId, laneId, refreshKey, changeSeq]);

  return snapshot.scopeKey === scopeKey ? snapshot.commitments : [];
}
