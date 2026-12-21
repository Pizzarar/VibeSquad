// Keep this snapshot local to the modal request. A cancelled switch must never
// supply text to a later, unrelated manual handoff.
export type HandoffDraft = {
  text: string;
  onSpawned: () => void;
  model?: string;
  thinkingOptionId?: string | null;
  modeId?: string;
  /** idea-3109 r17 H4: the owner explicitly picked `model` in the staged switch's picker (not the target's prefilled
   * profile model). The successor carries it as an owner pin (vs.route-override), which the spawn hook honors only from
   * the owner / Overlord caller; a prefilled model stays an ordinary saved-profile echo. */
  ownerPick?: boolean;
};
export type OpenSuccessor = (id: string, profileName?: string, draft?: HandoffDraft) => void;

export function handoffSpawnOverrides(
  profile: { name?: string; provider?: string; model?: string; modeId?: string; thinkingOptionId?: string | null },
  defaultModeId: string | undefined,
  draft?: HandoffDraft,
  initialProfileName?: string,
): { model?: string; modeId?: string; thinkingOptionId?: string; labels: Record<string, string> } {
  const applyDraft = Boolean(draft && (!initialProfileName || profile.name === initialProfileName));
  const model = applyDraft && draft?.model ? draft.model : profile.model;
  const modeId = applyDraft && draft?.modeId ? draft.modeId : (profile.modeId ?? defaultModeId);
  const rawThinking = applyDraft && draft?.thinkingOptionId !== undefined
    ? draft.thinkingOptionId
    : profile.thinkingOptionId;
  // Same shape as server/route-override.mjs routeOverrideLabel (no .d.ts; values never hold spaces).
  const pick = applyDraft && draft?.ownerPick && draft.model ? draft.model.trim() : "";
  const provider = String(profile.provider ?? "").trim();
  const labels: Record<string, string> = pick && !/\s/.test(pick)
    ? { "vs.route-override": [provider && !/\s/.test(provider) ? `provider=${provider}` : "", `model=${pick}`].filter(Boolean).join(" ") }
    : {};
  return {
    model,
    modeId,
    thinkingOptionId: rawThinking ?? undefined,
    labels,
  };
}

/** The spawnTeamAgent request a Lead successor (HandoffModal) sends: profile + staged-draft overrides + the owner-pick label.
 * Pure, so test/spawn-route-hook.test.mjs can feed the real request to the spawn hook (idea-3109 r17 H4). */
export function successorSpawnRequest(opts: {
  profile: { name?: string; provider: string; model?: string; modeId?: string; thinkingOptionId?: string | null; featureValues?: any; notes?: string };
  defaults: { modeId?: string; approvalPolicy?: any; sandbox?: any; shareMcp?: any };
  draft?: HandoffDraft;
  initialProfileName?: string;
  labels: Record<string, string>;
  title: string;
  prompt: string;
  cwd: string;
}) {
  const { profile, defaults } = opts;
  const spawn = handoffSpawnOverrides(profile, defaults.modeId, opts.draft, opts.initialProfileName);
  return {
    provider: profile.provider,
    model: spawn.model,
    modeId: spawn.modeId,
    thinkingOptionId: spawn.thinkingOptionId,
    featureValues: profile.featureValues,
    notes: profile.notes,
    approvalPolicy: defaults.approvalPolicy,
    sandbox: defaults.sandbox,
    shareMcp: defaults.shareMcp,
    title: opts.title,
    labels: { ...opts.labels, ...spawn.labels },
    prompt: opts.prompt,
    cwd: opts.cwd,
  };
}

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
