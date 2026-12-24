import { useLayoutEffect, useState } from "react";
import { oneChatFoldOn } from "./oneChatPrefill";

/** Who One Chat is addressed to, while its composer is showing and the fold `id` is on. `inView`: only if it is not scrolled away
 *  (under 1600px a lane keeps One Chat in a bottom drawer that can open below the fold). */
export function foldTarget(id: string, inView = false): string | null {
  if (!oneChatFoldOn("f0") || !oneChatFoldOn(id)) return null;
  const panel = document.querySelector<HTMLElement>("#shell-v2-overlord-chat");
  const box = panel?.querySelector<HTMLElement>(".composer textarea");
  if (!panel || !box?.offsetParent) return null;
  if (inView) {
    const { top, bottom } = box.getBoundingClientRect();
    // Narrow screens hide the chat behind the page without taking it out of the layout.
    if (top < 0 || bottom > window.innerHeight || box.checkVisibility?.({ visibilityProperty: true }) === false) return null;
  }
  return panel.querySelector<HTMLElement>("[data-target-id]")?.dataset.targetId ?? null;
}

/** The rail can be folded, minimized or swapped while a question is open, so this keeps looking (only while a form is up).
 *  Moving to One Chat takes a composer in view; scrolling it away afterwards does not move the reply back. */
export function useFoldReady(id: string, enabled = true): boolean {
  const [ready, setReady] = useState(() => enabled && foldTarget(id, true) !== null);
  useLayoutEffect(() => {
    if (!enabled) { setReady(false); return; }
    const look = () => setReady(was => foldTarget(id, !was) !== null);
    look();
    const timer = setInterval(look, 400);
    return () => clearInterval(timer);
  }, [id, enabled]);
  return ready;
}
