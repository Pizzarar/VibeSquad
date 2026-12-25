// usa-57: phone Usage view open/close store. Same shape as the Storybook store (StorybookView.tsx): module state mirrored in
// the URL (?usage=1) with one pushed history entry, so Back / browser Back / Esc close it and a reload keeps it.
// usa-82 r1: tab switches inside the view push further entries (state {usage:1, usageDepth:n}); closing goes back depth+1 entries in one go.
import { useSyncExternalStore } from "react";
const USAGE_PROVIDER_PARAM = "usageProvider"; // = usageHelpers USAGE_PROVIDER_PARAM
const USAGE_TAB_PARAM = "usageTab"; // = usageHelpers USAGE_TAB_PARAM (not imported: this module is loaded bare by node tests)

let open = false;
let pushed = false;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const urlOpen = (): boolean => typeof location !== "undefined" && new URLSearchParams(location.search).get("usage") === "1";
const withUsage = (on: boolean): string => {
  const p = new URLSearchParams(location.search);
  if (on) p.set("usage", "1"); else { p.delete("usage"); p.delete(USAGE_TAB_PARAM); p.delete(USAGE_PROVIDER_PARAM); }
  const q = p.toString();
  return `${location.pathname}${q ? `?${q}` : ""}${location.hash}`;
};

export function openPhoneUsage(opts?: { replace?: boolean }): void {
  if (open) return;
  open = true;
  if (opts?.replace === true) {
    const cur = history.state && typeof history.state === "object" ? { ...history.state } : {};
    delete cur.__vsPhoneLayers;
    history.replaceState({ ...cur, usage: 1, usageDepth: 0 }, "", withUsage(true));
  } else {
    history.pushState({ usage: 1, usageDepth: 0 }, "", withUsage(true));
  }
  pushed = true;
  emit();
}
/** A usage tab switch. With the phone view open the switch is its own history entry (Back steps tab by tab, then out), tagged with its
 * depth so close can undo them all; otherwise (desktop Usage is not a routed screen: Back there would leave it for the project page)
 * the entry is replaced in place, so Back never lands on a dead duplicate. */
export function navigateUsageTab(url: string, replace = false): void {
  const st = history.state;
  if (!replace && open && urlOpen() && st?.usage === 1) history.pushState({ ...st, usage: 1, usageDepth: (st.usageDepth ?? 0) + 1 }, "", url);
  else history.replaceState(st ?? null, "", url);
}
/** User Back/Esc/close button: undo our own pushed entries (the open entry plus any tab entries) while they are current; otherwise strip ?usage= in place. */
export function closePhoneUsage(): void {
  if (!open) return;
  const mine = pushed && urlOpen() && history.state?.usage === 1 && typeof history.state?.usageDepth === "number";
  const depth = mine ? history.state.usageDepth : 0;
  open = false;
  pushed = false;
  if (mine) { if (depth === 0) history.back(); else history.go(-(depth + 1)); } // popstate finds no ?usage= and open is already false: nothing more to do
  else if (urlOpen() || history.state?.usage) history.replaceState(null, "", withUsage(false));
  emit();
}
export const isPhoneUsageOpen = (): boolean => open;
if (typeof window !== "undefined") {
  open = urlOpen(); // reload / shared link
  window.addEventListener("popstate", () => {
    const now = urlOpen();
    if (now !== open) { open = now; if (!now) pushed = false; emit(); }
  });
}
export function usePhoneUsageOpen(): boolean {
  return useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, () => open, () => false);
}
