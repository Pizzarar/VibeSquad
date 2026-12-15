import { useSyncExternalStore } from "react";
import { closeBlueprint, getBlueprintTarget, takeBlueprintReplace } from "./blueprintNavigation";
import { closeStorybook, getStorybookTarget, takeStorybookReplace } from "./StorybookView";
import { darkroomCloseAction, darkroomUrl, readDarkroomProject } from "./darkroomLogic";

type Target = { projectId: string; name: string } | null;
const fromUrl = (): Target => {
  const id = typeof location === "undefined" ? null : readDarkroomProject(location.search);
  return id ? { projectId: id, name: id } : null;
};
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

export const getDarkroomTarget = () => target;
export const darkroomBackInFlight = () => Date.now() < backUntil;
export function takeDarkroomReplace() {
  const replace = Date.now() < replaceUntil;
  replaceUntil = 0;
  return replace;
}

export function useDarkroomTarget() {
  return useSyncExternalStore((notify) => {
    subscribers.add(notify);
    return () => subscribers.delete(notify);
  }, getDarkroomTarget, () => null);
}

export function openDarkroom(projectId: string, name = projectId) {
  if (target?.projectId === projectId) return;
  const switching = Boolean(target || getStorybookTarget() || getBlueprintTarget());
  const owned = Boolean(history.state?.dr || history.state?.sb || history.state?.bp);
  closeBlueprint("replace");
  takeBlueprintReplace();
  closeStorybook("replace");
  takeStorybookReplace();
  const state = !switching || owned ? { dr: projectId } : null;
  history[switching ? "replaceState" : "pushState"](state, "", darkroomUrl(location, projectId));
  setTarget({ projectId, name });
}

export function closeDarkroom(mode?: "replace") {
  if (!target) return;
  const action = darkroomCloseAction(target.projectId, history.state?.dr, mode === "replace");
  if (mode === "replace") replaceUntil = Date.now() + 1000;
  if (action === "back") {
    backUntil = Date.now() + 1000;
    history.back();
  } else {
    const { dr: _, ...state } = history.state ?? {};
    history.replaceState(state, "", darkroomUrl(location, null));
  }
  setTarget(null);
}
