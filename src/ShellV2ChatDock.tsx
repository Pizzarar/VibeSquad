// New look: the Overlord chat is built once and its element is moved from page to page (idea-3520). Pages have different
// layouts, so rendering the chat inside each one rebuilt it: it reloaded and lost the reader's place.
import { useLayoutEffect, useRef, useState } from "react";
import { useCockpitColumns } from "./ShellV2ChatSplitter";
import { readChatSpot, restoreChatSpot, type ChatScrollSpot } from "./mockChat";

/** Everything in the frame that takes the owner to a page. */
export const SHELL_NAV_SELECTOR = [
  '[id^="station-tab-"]', '[data-testid="shell-v2-decide-open"]', '[data-testid="shell-v2-wordmark"]',
  '[data-testid="shell-v2-mock-overview"]', "#shell-v2-mock-project-list button", "[data-rail-project]",
].join(", ");

const LEAVE = "vs:chat-host-leave", ENTER = "vs:chat-host-enter";

export function useChatHost(): HTMLElement {
  const [host] = useState(() => {
    const el = document.createElement("aside");
    el.className = "shell-v2-right-stack";
    el.setAttribute("aria-label", "Cockpit right stack");
    el.dataset.testid = "shell-v2-right-stack";
    return el;
  });
  return host;
}

/** Where the chat sits on this page. */
export function ShellV2ChatDock({ host }: { host: HTMLElement }) {
  const mark = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    mark.current?.after(host);
    host.dispatchEvent(new Event(ENTER));
    return () => {
      if (!host.isConnected) return;
      host.dispatchEvent(new Event(LEAVE));
      host.remove();
    };
  }, [host]);
  return <span ref={mark} hidden />;
}

/** A moved element forgets its scroll and focus: keep both across the move. */
export function useChatHostSpot(host: HTMLElement | undefined) {
  useLayoutEffect(() => {
    if (!host) return;
    let spot: ChatScrollSpot = null;
    let focus: HTMLElement | null = null;
    const list = () => host.querySelector<HTMLElement>(".shell-v2-right-chat .timeline");
    const leave = () => {
      spot = readChatSpot(list());
      focus = host.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    };
    const enter = () => {
      restoreChatSpot(list(), spot);
      focus?.focus({ preventScroll: true });
      spot = focus = null;
    };
    host.addEventListener(LEAVE, leave);
    host.addEventListener(ENTER, enter);
    return () => { host.removeEventListener(LEAVE, leave); host.removeEventListener(ENTER, enter); };
  }, [host]);
}

/** The same drag handle and saved width as the project pages, for pages laid out by the app itself (Home, Decide, Usage). */
export function ShellV2PageChatSplitter() {
  const grid = useRef<HTMLElement | null>(null);
  const [ready, setReady] = useState(false);
  return <><span hidden ref={el => { if (el && !grid.current) { grid.current = el.closest<HTMLElement>(".boring-app"); setReady(true); } }} />
    {ready && <PageSplitter grid={grid} />}</>;
}
function PageSplitter({ grid }: { grid: React.RefObject<HTMLElement | null> }) {
  return useCockpitColumns(grid).chatSplitter;
}
