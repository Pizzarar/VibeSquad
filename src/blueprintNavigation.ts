import { useSyncExternalStore } from "react";
import { closeDarkroom, getDarkroomTarget, takeDarkroomReplace } from "./darkroomNavigation";
import { darkroomCloseAction } from "./darkroomLogic";
import { closeStorybook, getStorybookTarget, takeStorybookReplace } from "./StorybookView";

import { blueprintUrl, readBlueprintProject } from "./blueprintLogic";

export { readBlueprintProject } from "./blueprintLogic";

type Target = { projectId: string; name: string } | null;
function fromUrl(): Target {
  const projectId = typeof location === "undefined" ? null : readBlueprintProject(location.search);
  return projectId ? { projectId, name: projectId } : null;
}

let target = fromUrl();
let backUntil = 0;
let replaceUntil = 0;
const subscribers = new Set<() => void>();

function setTarget(next: Target) {
  target = next;
  subscribers.forEach((notify) => notify());
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    backUntil = 0;
    replaceUntil = 0;
    setTarget(fromUrl());
  });
}

export const getBlueprintTarget = () => target;
export const blueprintBackInFlight = () => Date.now() < backUntil;

export function takeBlueprintReplace() {
  const replace = Date.now() < replaceUntil;
  replaceUntil = 0;
  return replace;
}

export function useBlueprintTarget() {
  return useSyncExternalStore((notify) => {
    subscribers.add(notify);
    return () => subscribers.delete(notify);
  }, getBlueprintTarget, () => null);
}

export function openBlueprint(projectId: string, name = projectId) {
  if (target?.projectId === projectId) return;
  const switching = Boolean(target || getDarkroomTarget() || getStorybookTarget());
  const owned = Boolean(history.state?.bp || history.state?.dr || history.state?.sb);
  closeDarkroom("replace");
  takeDarkroomReplace();
  closeStorybook("replace");
  takeStorybookReplace();
  const state = !switching || owned ? { bp: projectId } : null;
  history[switching ? "replaceState" : "pushState"](state, "", blueprintUrl(location, projectId));
  setTarget({ projectId, name });
}

export function closeBlueprint(mode?: "replace") {
  if (!target) return;
  const action = darkroomCloseAction(target.projectId, history.state?.bp, mode === "replace");
  if (mode === "replace") replaceUntil = Date.now() + 1000;
  if (action === "back") {
    backUntil = Date.now() + 1000;
    history.back();
  } else {
    const { bp: _, ...state } = history.state ?? {};
    history.replaceState(state, "", blueprintUrl(location, null));
  }
  setTarget(null);
}
