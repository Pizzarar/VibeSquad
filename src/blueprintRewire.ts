import type { BlueprintEdge, BlueprintNode } from "./blueprintLogic";

export const rewireActions = {
  wire: "Wire to target",
  redirect: "Redirect",
  "remove-dead": "Remove dead",
  "merge-duplicate": "Merge duplicate",
  change: "Describe a change",
} as const;

/** The same choices in the owner's words (new look). */
export const plainRewireActions: Record<keyof typeof rewireActions, string> = {
  wire: "Connect it to a screen",
  redirect: "Point it somewhere else",
  "remove-dead": "Remove it",
  "merge-duplicate": "Merge the copies into one",
  change: "Describe a change",
};

export type RewireAction = keyof typeof rewireActions;
type Location = Pick<BlueprintNode, "id" | "label" | "file" | "line">;
export type RewireSource = Location & { kind: BlueprintNode["kind"] | BlueprintEdge["kind"] };
type Destination = Location & { kind: "screen" | "system" };

export type RewireIntent = {
  action: RewireAction;
  source: RewireSource;
  target?: Destination;
  related?: Location[];
  note?: string;
  projectName: string;
  projectRoot: string;
};

type Draft = {
  action: RewireAction;
  source: RewireSource;
  related?: readonly Location[];
  target?: Destination;
};

export type RewireState =
  | { step: "off" | "source" }
  | ({ step: "target" | "compose" } & Draft);

export type RewireEvent =
  | { type: "toggle" | "cancel" }
  | ({ type: "start" } & Omit<Draft, "target">)
  | { type: "pick-target" }
  | { type: "choose-target"; target: BlueprintNode }
  | { type: "change-action"; action: RewireAction };

export const needsRewireTarget = (action: RewireAction) => action === "wire" || action === "redirect";

export function transitionRewire(state: RewireState, event: RewireEvent): RewireState {
  switch (event.type) {
    case "cancel": return { step: "off" };
    case "toggle": return { step: state.step === "off" ? "source" : "off" };
    case "start": {
      const { action, source, related } = event;
      return { step: needsRewireTarget(action) ? "target" : "compose", action, source, related };
    }
    case "pick-target":
      return state.step === "compose" && needsRewireTarget(state.action)
        ? { ...state, step: "target", target: undefined } : state;
    case "choose-target": {
      const { target } = event;
      if (state.step !== "target" || target.kind === "control" || target.id === state.source.id) return state;
      return { ...state, step: "compose", target: { ...target, kind: target.kind } };
    }
    case "change-action":
      // While picking a target, only a choice that needs none can take over.
      if (state.step !== "compose" && !(state.step === "target" && !needsRewireTarget(event.action))) return state;
      return { ...state, action: event.action, step: needsRewireTarget(event.action) && !state.target ? "target" : "compose" };
  }
}

export const rewireLocation = ({ file, line }: Location) => `${file}:${line}`;

function checkedLocation({ id, label, file, line }: Location): Location {
  if (!id.trim() || !label.trim() || !file.trim() || /^(?:[\\/]|[a-z]:)/i.test(file)
      || /[\r\n\0]/.test(file) || file.split(/[\\/]/).includes("..") || !Number.isSafeInteger(line) || line < 1) {
    throw new Error("Rewire requires a valid project-relative file and line for each location.");
  }
  return { id, label, file, line };
}

export function buildRewireIntent({ action, source, target, related }: Draft, {
  projectName, projectRoot, note,
}: Pick<RewireIntent, "projectName" | "projectRoot" | "note">): RewireIntent {
  if (!Object.hasOwn(rewireActions, action) || !projectName.trim() || !projectRoot.trim() || !source.kind) {
    throw new Error("Rewire requires an action, source kind, and project.");
  }
  if (action === "change" && !note?.trim()) throw new Error("Say what should change.");
  const intent: RewireIntent = {
    action, source: { ...checkedLocation(source), kind: source.kind }, projectName, projectRoot,
    ...(note?.trim() && { note: note.trim() }),
  };
  if (needsRewireTarget(action)) {
    if (!target || !["screen", "system"].includes(target.kind) || source.id === target.id) {
      throw new Error("Select a different target screen or system.");
    }
    intent.target = { ...checkedLocation(target), kind: target.kind };
  }
  if (action === "merge-duplicate" && related?.length) intent.related = related.map(checkedLocation);
  return intent;
}

export function formatRewirePrompt(intent: RewireIntent): string {
  const { action, source, target, related, note, projectName, projectRoot } = buildRewireIntent(intent, intent);
  const describe = (node: Location, kind?: string) =>
    `${JSON.stringify(node.label)}${kind ? ` (${kind})` : ""} at ${rewireLocation(node)}`;
  return [
    `Blueprint rewire request for ${JSON.stringify(projectName)}`,
    `Scanned project root: ${JSON.stringify(projectRoot)}`,
    `Requested action: ${action} (${rewireActions[action]})`,
    `Source: ${describe(source, source.kind)}`,
    ...(target ? [`Target: ${describe(target, target.kind)}`] : []),
    ...(related ?? []).map((node) => `Related: ${describe(node)}`),
    ...(note ? ["", "Owner note:", note] : []),
    "", "R17: Edit only in a VibeSquad-managed worktree. Never edit files or run Git writes directly in the main checkout. Verify the cited locations before editing.",
  ].join("\n");
}
