// One Chat fold: is the docked One Chat composer on screen right now (and this fold's flag on)? Re-checked as the page changes, so a
// surface that folded its input into One Chat gets the input back the moment One Chat closes or minimizes.
import { useEffect, useState } from "react";
import { oneChatOnScreen } from "./mockRiffChip";
import { oneChatFoldOn } from "./oneChatPrefill";

export const oneChatFolded = (id: string): boolean => oneChatFoldOn(id) && oneChatFoldOn("f0") && oneChatOnScreen();

export function useOneChatHere(id: string): boolean {
  const [here, setHere] = useState(() => oneChatFolded(id));
  useEffect(() => {
    const check = () => setHere(oneChatFolded(id));
    check();
    const mo = new MutationObserver(check);
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-minimized"] });
    window.addEventListener("storage", check);
    return () => { mo.disconnect(); window.removeEventListener("storage", check); };
  }, [id]);
  return here;
}
