// One Chat mixed-intent acknowledgment parser & helpers (idea-3077).
// Parses structured entry metadata (`entry.oneChatAck` / `entry.commitments`) or fenced `vs:ack` JSON blocks.

export type OneChatCommitmentKind = "ask" | "feedback" | "bug" | "idea" | "work";

export type OneChatCommitmentState =
  | "noted"
  | "claimed"
  | "building"
  | "ready_to_try"
  | "held"
  | "adopted"
  | "superseded"
  | "answered";

export type OneChatCommitment = {
  id?: string;
  kind: OneChatCommitmentKind;
  title: string;
  state: OneChatCommitmentState;
  waitReason?: string;
  waitNext?: string;
  revision?: string;
  supersededBy?: string;
  workId?: string;
  previewRef?: string;
  sha?: string;
  buildRevision?: string;
};

export type OneChatAck = {
  summary?: string;
  commitments: OneChatCommitment[];
};

export const ONE_CHAT_KIND_LABEL: Record<OneChatCommitmentKind, string> = {
  ask: "Ask",
  feedback: "Feedback",
  bug: "Bug",
  idea: "Idea",
  work: "Authorized work",
};

export const ONE_CHAT_STATE_LABEL: Record<OneChatCommitmentState, string> = {
  noted: "Noted",
  claimed: "Claimed",
  building: "Building",
  ready_to_try: "Ready to try",
  held: "Held",
  adopted: "Adopted",
  superseded: "Superseded",
  answered: "Answered",
};

const KIND_ALIASES: Record<string, OneChatCommitmentKind> = {
  ask: "ask",
  feedback: "feedback",
  bug: "bug",
  idea: "idea",
  work: "work",
  authorized_work: "work",
  "authorized-work": "work",
  "authorized work": "work",
};

const STATE_ALIASES: Record<string, OneChatCommitmentState> = {
  noted: "noted",
  claimed: "claimed",
  building: "building",
  ready_to_try: "ready_to_try",
  "ready-to-try": "ready_to_try",
  "ready to try": "ready_to_try",
  held: "held",
  adopted: "adopted",
  superseded: "superseded",
  answered: "answered",
};

function cleanStr(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s || undefined;
}

/**
 * Normalize a `revision` or `buildRevision` value from either a finite non-negative integer
 * (as emitted by K2 `server/commitment-ack.mjs`, including `0`) or a non-empty string.
 */
export function cleanRevision(v: unknown): string | undefined {
  if (typeof v === "number") {
    return Number.isSafeInteger(v) && v >= 0 ? String(v) : undefined;
  }
  return cleanStr(v);
}

/** Format a commitment revision for UI display, prefixing bare digits with `r` (e.g. `1` -> `r1`). */
export function formatRevisionLabel(rev: string): string {
  return /^\d+$/.test(rev) ? `r${rev}` : rev;
}

/**
 * True when a commitment is `ready_to_try` and its build is done (`buildRevision !== "0"`)
 * and current (`buildRevision === revision` when both are present).
 */
export function isCommitmentReadyToTry(
  c: Pick<OneChatCommitment, "state" | "revision" | "buildRevision">,
): boolean {
  if (c.state !== "ready_to_try") return false;
  if (c.buildRevision !== undefined) {
    if (c.buildRevision === "0") return false;
    if (c.revision !== undefined && c.buildRevision !== c.revision) return false;
  }
  return true;
}

export function normalizeCommitment(raw: unknown): OneChatCommitment | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const title = cleanStr(obj.title);
  if (!title) return null;

  const rawKind = cleanStr(obj.kind)?.toLowerCase() ?? "";
  const kind = KIND_ALIASES[rawKind];
  if (!kind) return null;

  const rawState = cleanStr(obj.state)?.toLowerCase() ?? "noted";
  const state = STATE_ALIASES[rawState] ?? "noted";

  const id = cleanStr(obj.id);
  const waitReason = cleanStr(obj.waitReason);
  const waitNext = cleanStr(obj.waitNext);
  const revision = cleanRevision(obj.revision);
  const supersededBy = cleanStr(obj.supersededBy);
  const workId = cleanStr(obj.workId);
  const previewRef = cleanStr(obj.previewRef);
  const sha = cleanStr(obj.sha);
  const buildRevision = cleanRevision(obj.buildRevision);

  return {
    ...(id ? { id } : {}),
    kind,
    title,
    state,
    ...(waitReason ? { waitReason } : {}),
    ...(waitNext ? { waitNext } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(supersededBy ? { supersededBy } : {}),
    ...(workId ? { workId } : {}),
    ...(previewRef ? { previewRef } : {}),
    ...(sha ? { sha } : {}),
    ...(buildRevision !== undefined ? { buildRevision } : {}),
  };
}

export type ResolvedSupersededBy = {
  id: string;
  label: string;
  foundInAck: boolean;
};

/** Resolve `supersededBy` to the replacing commitment's title if present in the same ack or live ledger, else its id. */
export function resolveSupersededBy(
  ack: OneChatAck,
  supersededBy: string | undefined,
  liveCommitments?: readonly OneChatCommitment[],
): ResolvedSupersededBy | null {
  const id = cleanStr(supersededBy);
  if (!id) return null;
  const replacement = ack.commitments.find((item) => item.id === id);
  if (replacement) {
    return {
      id,
      label: replacement.title,
      foundInAck: true,
    };
  }
  const liveReplacement = liveCommitments?.find((item) => item.id === id);
  return {
    id,
    label: liveReplacement ? liveReplacement.title : id,
    foundInAck: false,
  };
}

export function normalizeOneChatAck(raw: unknown): OneChatAck | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const commitments = raw.map(normalizeCommitment).filter((c): c is OneChatCommitment => c !== null);
    return commitments.length ? { commitments } : null;
  }
  if (typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.commitments)) return null;
  const commitments = obj.commitments.map(normalizeCommitment).filter((c): c is OneChatCommitment => c !== null);
  if (!commitments.length) return null;
  const summary = cleanStr(obj.summary);
  return { ...(summary ? { summary } : {}), commitments };
}

export function parseOneChatAckFence(code: string): OneChatAck | null {
  if (typeof code !== "string" || !code.trim()) return null;
  try {
    const parsed = JSON.parse(code);
    return normalizeOneChatAck(parsed);
  } catch {
    return null;
  }
}

export type AckEntryLike = {
  oneChatAck?: unknown;
  commitments?: unknown;
  item?: {
    text?: unknown;
    oneChatAck?: unknown;
    commitments?: unknown;
  };
};

/** Extract structured (non-fence) ack metadata attached to an entry or its item. */
export function extractEntryOneChatAck(entry: AckEntryLike | null | undefined): OneChatAck | null {
  if (!entry) return null;
  return (
    normalizeOneChatAck(entry.oneChatAck) ??
    normalizeOneChatAck(entry.commitments) ??
    normalizeOneChatAck(entry.item?.oneChatAck) ??
    normalizeOneChatAck(entry.item?.commitments)
  );
}

const VS_ACK_FENCE_RE = /```[ \t]*vs:ack[ \t]*\r?\n([\s\S]*?)```/i;

/** True when an entry carries either structured ack metadata or a valid fenced `vs:ack` block. */
export function hasOneChatAck(entry: AckEntryLike | null | undefined): boolean {
  if (!entry) return false;
  if (extractEntryOneChatAck(entry)) return true;
  const text = entry.item?.text;
  if (typeof text !== "string" || !/vs:ack/i.test(text)) return false;
  const m = VS_ACK_FENCE_RE.exec(text);
  return m ? parseOneChatAckFence(m[1]) !== null : false;
}
