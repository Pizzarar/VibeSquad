// Keep this snapshot local to the modal request. A cancelled switch must never
// supply text to a later, unrelated manual handoff.
export type HandoffDraft = { text: string; onSpawned: () => void };
export type OpenSuccessor = (id: string, profileName?: string, draft?: HandoffDraft) => void;

export function stageHandoffDraft(text: string, source: string | undefined, read: () => string, clear: () => void): HandoffDraft {
  return {
    text,
    onSpawned() {
      if (source && read() === source) clear();
    },
  };
}

// One per modal. A retry after retirement fails can reuse the confirmed id.
export function createSuccessorSpawn() {
  let pending = false;
  let successor: { id: string } | undefined;
  return async (spawn: (prompt: string) => Promise<{ id: string }>, prompt: string, draft?: HandoffDraft) => {
    if (pending) throw new Error("Successor spawn already in progress.");
    if (successor) return successor;
    pending = true;
    try {
      successor = await spawn(draft?.text ? `${prompt}\n\nOwner message:\n${draft.text}` : prompt);
      draft?.onSpawned();
      return successor;
    } finally {
      pending = false;
    }
  };
}
