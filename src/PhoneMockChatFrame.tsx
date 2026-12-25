// New-look phone chat frame: provides MockChatContext so phone reuses the exact desktop
// mock chat UI (Timeline, AgentDrawer, Composer, ComposerMore), keeps the reader's scroll
// place across bottom-tab switches, and shrinks the shell height to window.visualViewport
// when the on-screen keyboard opens so the message box and last reply stay visible above the tabs.
import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { MockChatContext, readChatSpot, restoreChatSpot, type ChatScrollSpot } from "./mockChat";
import "./phoneMockChat.css";

const KEYBOARD_MIN_SHRINK_PX = 80;

export function PhoneMockChatFrame({
  active,
  chatKey,
  trafficSlot,
  children,
}: {
  active: boolean;
  chatKey: string;
  trafficSlot: HTMLElement | null;
  children: ReactNode;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const spotRef = useRef<{ key: string; spot: ChatScrollSpot }>({ key: chatKey, spot: null });
  const mockChat = useMemo(() => ({ trafficSlot, active, shortPicker: true, keepDecisionApply: true }), [trafficSlot, active]);

  // Track scroll position continuously while Chat is visible so switching to another tab
  // (which hides this subtree with display:none) never loses the reader's place.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (spotRef.current.key !== chatKey) spotRef.current = { key: chatKey, spot: null };
    const onScroll = (ev: Event) => {
      const target = ev.target;
      if (!(target instanceof HTMLElement) || !target.matches(".timeline")) return;
      if (!active || !host.offsetParent || target.clientHeight === 0) return;
      spotRef.current = { key: chatKey, spot: readChatSpot(target) };
    };
    host.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => host.removeEventListener("scroll", onScroll, { capture: true });
  }, [active, chatKey]);

  // Restore scroll place when returning to the Chat tab.
  useLayoutEffect(() => {
    if (!active) return;
    const saved = spotRef.current;
    if (saved.key !== chatKey || !saved.spot) return;
    const list = hostRef.current?.querySelector<HTMLElement>(".timeline");
    restoreChatSpot(list, saved.spot);
  }, [active, chatKey]);

  // Keep the message box, last message, and bottom tabs inside the visual viewport
  // when a mobile browser shrinks visualViewport for the on-screen keyboard without
  // resizing 100dvh / innerHeight.
  useEffect(() => {
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    if (!vv) return;
    const root = document.getElementById("root") ?? document.documentElement;
    const clear = () => {
      delete root.dataset.vvOpen;
      root.style.removeProperty("--phone-vv-h");
      root.style.removeProperty("--phone-vv-top");
    };
    const sync = () => {
      const shrunk = window.innerHeight - vv.height > KEYBOARD_MIN_SHRINK_PX;
      if (!shrunk) {
        clear();
        return;
      }
      const list = hostRef.current?.querySelector<HTMLElement>(".timeline");
      const wasBottom = list ? readChatSpot(list) === "bottom" : false;
      root.dataset.vvOpen = "true";
      root.style.setProperty("--phone-vv-h", `${Math.max(120, Math.round(vv.height))}px`);
      root.style.setProperty("--phone-vv-top", `${Math.max(0, Math.round(vv.offsetTop))}px`);
      if (wasBottom && list) {
        requestAnimationFrame(() => {
          list.scrollTop = list.scrollHeight;
        });
      }
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    window.addEventListener("resize", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
      clear();
    };
  }, []);

  return (
    <div ref={hostRef} className="phone-mock-chat" data-testid="phone-mock-chat">
      <MockChatContext.Provider value={mockChat}>{children}</MockChatContext.Provider>
    </div>
  );
}
