import { useSyncExternalStore } from "react";

// A project without an Overlord offers to start one. Only an explicit choice (its button, or a palette ask that names the
// recipient) opens someone else's chat there. Kept in memory per project, for that one recipient.
const chosen = new Map<string, string>();
const listeners = new Set<() => void>();
const keyOf = (projectId: string) => projectId.toLowerCase();

/** Open `agentId`'s chat in a project with no Overlord; null goes back to the project's own start screen. */
export function chooseFallbackChat(projectId: string, agentId: string | null): void {
  const key = keyOf(projectId);
  if ((chosen.get(key) ?? null) === agentId) return;
  if (agentId) chosen.set(key, agentId); else chosen.delete(key);
  for (const listener of listeners) listener();
}
export const fallbackChatChoice = (projectId: string | null): string | null => (projectId === null ? null : chosen.get(keyOf(projectId)) ?? null);
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useFallbackChatChoice = (projectId: string | null): string | null =>
  useSyncExternalStore(subscribe, () => fallbackChatChoice(projectId));
