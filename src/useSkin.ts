import { useEffect, useSyncExternalStore } from "react";
import { applySkin, readSkin, readSkinChoice, SKIN_EVENT } from "./skin";

/** Another tab's change reaches html[data-skin] before any reader re-renders, so CSS and components switch together. */
function subscribeSkin(notify: () => void): () => void {
  const onStorage = () => { applySkin(); notify(); };
  window.addEventListener(SKIN_EVENT, notify);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(SKIN_EVENT, notify);
    window.removeEventListener("storage", onStorage);
  };
}

const off = () => false;

/** True while the new look is on. The one way for components to read the look. */
export const useSkin = (): boolean => useSyncExternalStore(subscribeSkin, readSkin, off);

/** The saved choice, even while Psycho mode keeps the new look off. For the Settings switch only. */
export const useSkinChoice = (): boolean => useSyncExternalStore(subscribeSkin, readSkinChoice, off);

/** Keeps html[data-skin] right for as long as the app shell is mounted, in both layouts. */
export function useSkinAttribute() {
  const on = useSkin();
  useEffect(applySkin, [on]);
}
