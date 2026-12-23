// The look switch (vs.skin). On desktop the new look is the default: only an explicit "off" brings back the old one.
// On phones the old look is the default: only an explicit "final-mock" turns the new one on.
// Imports nothing but phoneShell.ts, so prefs.ts can use it. index.html repeats readSkin's rule before first paint
// (test/shell-v2-mock-skin-switch.test.mjs keeps the two in sync).

import { isAndroidUserAgent, isPhoneShell } from "./phoneShell.ts";

export const SKIN_KEY = "vs.skin";
export const SKIN_VALUE = "final-mock";
export const SKIN_OFF_VALUE = "off";
export const SKIN_EVENT = "vs:skin-changed";

/** The last choice made here when storage refused it, so the switch still works in this tab. */
let unsaved: boolean | null = null;

/** The saved choice. Unset, unknown or unreadable means the new look on desktop and the old one on phones. */
export function readSkinChoice(): boolean {
  if (unsaved !== null) return unsaved;
  let saved: string | null = null;
  try { saved = localStorage.getItem(SKIN_KEY); } catch { /* unreadable counts as unset */ }
  if (saved === SKIN_VALUE) return true;
  if (saved === SKIN_OFF_VALUE) return false;
  return typeof window === "undefined" || !isPhoneShell(isAndroidUserAgent(), window.innerWidth);
}

/** Whether the new look is on. Psycho mode (html[data-vibe="fun"]) keeps its own look whatever is saved. */
export function readSkin(): boolean {
  if (typeof document !== "undefined" && document.documentElement?.dataset?.vibe === "fun") return false;
  return readSkinChoice();
}

/** Mirrors readSkin onto html[data-skin="final-mock"]; the attribute is absent when off. */
export function applySkin() {
  if (typeof document === "undefined") return;
  const data = document.documentElement.dataset;
  if (!readSkin()) delete data.skin;
  else if (data.skin !== SKIN_VALUE) data.skin = SKIN_VALUE;
}

/** Applies the look, then tells every reader in this tab. */
export function announceSkin() {
  applySkin();
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new Event(SKIN_EVENT));
}

/** Another tab saved a look (or cleared storage, key null): that newer choice replaces one only this tab remembered. */
export function onSkinStorage(event: Pick<StorageEvent, "key">) {
  if (event.key === SKIN_KEY || event.key === null) unsaved = null;
}

export function writeSkin(on: boolean) {
  try {
    localStorage.setItem(SKIN_KEY, on ? SKIN_VALUE : SKIN_OFF_VALUE);
    unsaved = null;
  } catch { unsaved = on; }
  announceSkin();
}
