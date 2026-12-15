import { formatObjectRef, parseObjectRef } from "./objectRef.ts";

type MessageEntry = { timestamp?: string; sourceAgentId?: string; seqStart?: number; item?: { type?: string; text?: unknown; detail?: unknown } };

export function messageSourceRef(agentId: string, entry: MessageEntry | undefined): string | undefined {
  if (entry?.timestamp) return formatObjectRef("message", `${entry.sourceAgentId ?? agentId}/${entry.timestamp}`);
}

export function messageSource(sourceRef: string | undefined) {
  const ref = parseObjectRef(sourceRef ?? "");
  if (ref?.kind !== "message") return null;
  const slash = ref.id.lastIndexOf("/");
  if (slash <= 0 || !Number.isFinite(Date.parse(ref.id.slice(slash + 1)))) return null;
  return { agentId: ref.id.slice(0, slash), timestamp: ref.id.slice(slash + 1) };
}

export function latestBuildId(versions: readonly { versionId?: string }[] | undefined) {
  return versions?.find(version => version.versionId?.startsWith("pv_"))?.versionId;
}

export function formatContextChip(project: string, lane?: string, build?: string, direction?: {
  priority?: string; autonomy?: string; hold?: unknown;
}) {
  return [
    lane ? `${project} › ${lane}` : project,
    build,
    direction?.priority,
    direction?.autonomy,
    direction?.hold ? "Hold" : undefined,
  ].filter(Boolean).join(" · ");
}

export function encodeChatTransfer(text: string, sourceRef?: string, chat?: string) {
  if (!messageSource(sourceRef)) return text;
  return `${text}\n[vs:transfer ${JSON.stringify({ sourceRef, chat })}]`;
}

export function decodeChatTransfer(text: string) {
  const suffix = /\r?\n\[vs:transfer (.+)\]$/.exec(text);
  if (!suffix) return null;
  try {
    const data = JSON.parse(suffix[1]);
    if (typeof data.sourceRef === "string" && messageSource(data.sourceRef)) {
      return { sourceRef: data.sourceRef as string, chat: typeof data.chat === "string" ? data.chat : undefined, body: text.slice(0, suffix.index) };
    }
  } catch {
    // A normal message can end with a similar marker.
  }
  return null;
}

export function logDecisionCommand(detail: unknown): string | undefined {
  if (!detail || typeof detail !== "object") return undefined;
  const { input, command } = detail as { input?: string | Record<string, unknown>; command?: unknown };
  const args = typeof input === "object" ? input : undefined;
  return [command, input, args?.command, args?.cmd, args?.CommandLine].find(
    (value): value is string => typeof value === "string" && /\bvs\s+log\s+(?:needs-you|decision)\b/.test(value),
  );
}

export function findContextEntry<E extends MessageEntry>(entries: E[], agentId: string, target: {
  sourceRef?: string; question?: string; askedAt?: number;
}): E | undefined {
  if (target.sourceRef) return entries.find(entry => messageSourceRef(agentId, entry) === target.sourceRef);
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
  const question = normalize(target.question ?? "");
  if (!question) return undefined;

  // Older Decision Desk entries can lack a message reference. Match their question in the chat
  // and use the log timestamp to distinguish repeated questions.
  let nearest: E | undefined;
  let distance = Infinity;
  for (const entry of entries) {
    const item = entry.item;
    const text = item?.type === "assistant_message" ? item.text
      : item?.type === "tool_call" ? logDecisionCommand(item.detail) : undefined;
    if (typeof text !== "string" || !normalize(text).includes(question)) continue;
    const timestamp = Date.parse(entry.timestamp ?? "");
    const delta = target.askedAt === undefined || !Number.isFinite(timestamp) ? Infinity : Math.abs(timestamp - target.askedAt);
    if (delta <= distance) {
      nearest = entry;
      distance = delta;
    }
  }
  return nearest;
}
