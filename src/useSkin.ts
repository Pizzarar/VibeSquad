import { useEffect, useSyncExternalStore } from "react";
import { isAndroidUserAgent, isPhoneShell } from "./phoneShell";
import { applySkin, onSkinStorage, readSkin, readSkinChoice, SKIN_EVENT } from "./skin";

/** Another tab's change, or a resize across the phone width, reaches html[data-skin] before any reader re-renders, so CSS and components switch together. */
function subscribeSkin(notify: () => void): () => void {
  const onOutside = () => { applySkin(); notify(); };
  const onStorage = (event: StorageEvent) => { onSkinStorage(event); onOutside(); };
  window.addEventListener(SKIN_EVENT, notify);
  window.addEventListener("storage", onStorage);
  window.addEventListener("resize", onOutside);
  return () => {
    window.removeEventListener(SKIN_EVENT, notify);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("resize", onOutside);
  };
}

const off = () => false;

/** True while the new look is on. The one way for components to read the look. */
export const useSkin = (): boolean => useSyncExternalStore(subscribeSkin, readSkin, off);

const readDesktopSkin = () => readSkin() && !isPhoneShell(isAndroidUserAgent(), window.innerWidth);

/** True while the new look is on outside the phone shell. For wording the phone keeps as it was. */
export const useDesktopSkin = (): boolean => useSyncExternalStore(subscribeSkin, readDesktopSkin, off);

/** The saved choice, even while Psycho mode keeps the new look off. For the Settings switch only. */
export const useSkinChoice = (): boolean => useSyncExternalStore(subscribeSkin, readSkinChoice, off);

/** Keeps html[data-skin] right in every layout. App calls it, since the desktop shell is not mounted on phones. */
export function useSkinAttribute() {
  const on = useSkin();
  useEffect(applySkin, [on]);
}
