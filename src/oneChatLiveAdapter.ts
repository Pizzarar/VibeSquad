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
 * Live ledger state (`state`, `waitReason`, `waitNext`, `revision`, `buildRevision`, `supersededBy`, etc.)
 * overrides the snapshot embedded in the chat entry while keeping unmatched inline items intact.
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
    return { ...item, ...live };
  });

  return changed ? { ...ack, commitments } : ack;
}

/**
 * Subscribe to live K2 commitments for the active lane/project.
 * Re-fetches when `teamId`, `laneId`, or `refreshKey` changes; skips in `?demo=1` mode.
 */
export function useLiveCommitments(
  scope: CommitmentScope | null | undefined,
  refreshKey?: unknown,
): readonly OneChatCommitment[] {
  const teamId = scope?.teamId?.trim() ?? "";
  const laneId = scope?.laneId?.trim() ?? "";
  const [commitments, setCommitments] = useState<readonly OneChatCommitment[]>([]);

  useEffect(() => {
    if (DEMO || !teamId || !laneId) {
      setCommitments([]);
      return;
    }

    const controller = new AbortController();
    let active = true;

    void fetchLiveCommitments({ teamId, laneId }, { signal: controller.signal }).then((res) => {
      if (!active || controller.signal.aborted) return;
      if (res.ok) {
        setCommitments(res.commitments);
      }
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [teamId, laneId, refreshKey]);

  return commitments;
}
