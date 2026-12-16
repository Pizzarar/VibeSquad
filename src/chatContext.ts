import { useSyncExternalStore } from "react";
import { openAgent } from "./panes";

type ContextAnswer = {
  agentId: string;
  question: string;
  sourceRef?: string;
  askedAt?: number;
  undoMs?: number;
  send: (text: string) => Promise<void>;
};

let nextId = 0;
type Request = ContextAnswer & { requestId: number };
let current: Request | null = null;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function update(answer: Request | null) {
  current = answer;
  listeners.forEach(listener => listener());
}

export function openContextAnswer(answer: ContextAnswer, open?: () => void) {
  if (open) open();
  else {
    const handled = !window.dispatchEvent(new CustomEvent("vs:boring-open-agent", {
      detail: { agentId: answer.agentId },
      cancelable: true,
    }));
    if (!handled) openAgent(answer.agentId);
  }
  update({ ...answer, requestId: ++nextId });
}

export function closeContextAnswer(answer: ContextAnswer) {
  if (current === answer) update(null);
}

export function useContextAnswer(agentId: string) {
  return useSyncExternalStore(subscribe, () => current?.agentId === agentId ? current : null);
}
