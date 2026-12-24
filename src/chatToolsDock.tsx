// New-look chat: Tools sits between the conversation and the composer. It is as tall as its content up to a cap,
// and the cap is what a drag, the arrow keys or the Taller button change, so a short list never leaves empty space.
import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from "react";

export const TOOLS_SHARE_KEY = "vs.chat-tools.share"; // cap as a share of the chat's height; absent = the default
export const TOOLS_DEFAULT_SHARE = 0.4;
const chatMin = 140; // the conversation keeps at least this much
const panelMin = 110;
const keyboardStep = 24;

/** The panel's tallest height in px. `chat` is the whole chat, `room` what the conversation and the panel share. */
export function toolsCap(share: number, chat: number, room: number): number {
  const max = Math.max(room / 2, room - chatMin); // a very short chat splits evenly
  return Math.round(Math.max(Math.min(panelMin, max), Math.min(max, share * chat)));
}

export function parseToolsShare(raw: string | null): number | null {
  const share = raw ? Number(raw) : NaN;
  return share > 0 && share <= 1 ? share : null;
}

const readShare = () => {
  try { return parseToolsShare(localStorage.getItem(TOOLS_SHARE_KEY)); } catch { return null; }
};
const writeShare = (share: number | null) => {
  try {
    if (share === null) localStorage.removeItem(TOOLS_SHARE_KEY);
    else localStorage.setItem(TOOLS_SHARE_KEY, share.toFixed(3));
  } catch {}
};

/** `view` names what the panel shows, so a tab change measures again. */
export function useToolsDock(panel: RefObject<HTMLElement | null>, enabled: boolean, view: string) {
  const [saved, setSaved] = useState(readShare);
  const [preview, setPreview] = useState<number | null>(null);
  // room 0: the conversation is hidden (narrow window, minimized chat), and the stylesheet's own cap applies.
  const [size, setSize] = useState({ chat: 0, room: 0, content: 0 });
  const drag = useRef<{ pointer: number; y: number; height: number; scale: number } | null>(null);
  const share = preview ?? saved ?? TOOLS_DEFAULT_SHARE;
  const cap = toolsCap(share, size.chat, size.room);
  const usual = toolsCap(TOOLS_DEFAULT_SHARE, size.chat, size.room);
  const tallest = toolsCap(1, size.chat, size.room);

  useLayoutEffect(() => {
    const el = panel.current, shell = el?.parentElement, chat = shell?.parentElement;
    if (!enabled || !el || !shell || !chat) return;
    const measure = () => {
      const body = el.querySelector<HTMLElement>(".boring-ctx-body");
      const talking = !!shell.querySelector<HTMLElement>(".timeline")?.offsetParent;
      // An open file and the terminal take any height they are given.
      const fills = !!el.querySelector(".files-viewer, .terminal-panel");
      const next = { chat: chat.clientHeight, room: talking ? shell.clientHeight : 0,
        content: fills ? Infinity : body ? el.offsetHeight - body.clientHeight + body.scrollHeight : 0 };
      setSize(prev => prev.chat === next.chat && prev.room === next.room && prev.content === next.content ? prev : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const part of [el, shell, chat]) observer.observe(part);
    return () => observer.disconnect();
  }, [panel, enabled, view, cap]);

  if (!enabled) return null;
  const save = (next: number | null) => { setSaved(next); writeShare(next); };
  const shareFor = (height: number) => Math.min(1, toolsCap(height / size.chat, size.chat, size.room) / size.chat);
  const heightAt = (start: NonNullable<typeof drag.current>, y: number) => start.height + (start.y - y) * start.scale;

  function finishDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.pointer !== event.pointerId) return;
    drag.current = null;
    setPreview(null);
    if (event.type === "pointerup" && start.y !== event.clientY) save(shareFor(heightAt(start, event.clientY)));
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const height = panel.current?.offsetHeight ?? cap;
    switch (event.key) {
      case "ArrowUp": save(shareFor(height + keyboardStep)); break;
      case "ArrowDown": save(shareFor(height - keyboardStep)); break;
      case "Home": save(shareFor(0)); break;
      case "End": save(1); break;
      case "Enter": save(null); break;
      default: return;
    }
    event.preventDefault();
  }

  // Resizing is offered only where it does something: not for three rows that already fit.
  const resizable = size.room > 0 && (preview !== null || size.content > Math.min(cap, usual));
  const tall = cap >= tallest;
  return {
    style: (size.room > 0 ? { "--chat-tools-cap": `${cap}px` } : undefined) as CSSProperties | undefined,
    handle: resizable && (
      <div className="chat-tools-resize" data-testid="chat-tools-resize" role="separator" tabIndex={0} aria-orientation="horizontal" aria-label="Tools height"
        aria-valuemin={toolsCap(0, size.chat, size.room)} aria-valuemax={tallest} aria-valuenow={cap} aria-valuetext={`${cap} pixels`}
        title="Drag or use the up and down arrow keys to resize. Double-click or press Enter to reset."
        data-dragging={preview !== null || undefined}
        onPointerDown={event => {
          const el = panel.current;
          if (!el || event.button !== 0 || drag.current) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointer: event.pointerId, y: event.clientY, height: el.offsetHeight, scale: el.offsetHeight / el.getBoundingClientRect().height };
        }}
        onPointerMove={event => { if (drag.current?.pointer === event.pointerId) setPreview(shareFor(heightAt(drag.current, event.clientY))); }}
        onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
        onDoubleClick={() => save(null)} onKeyDown={onKeyDown} />
    ),
    button: resizable && tallest > usual && (
      <button type="button" className="boring-ctx-collapse" data-testid="chat-tools-expand" aria-label={tall ? "Make tools shorter" : "Make tools taller"}
        title={tall ? "Back to the usual height" : "Make tools taller"} onClick={() => save(tall ? null : 1)}>
        <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d={tall ? "M2 2.5l4 4 4-4M2 9.5h8" : "M2 2.5h8M2 9.5l4-4 4 4"} />
        </svg>
      </button>
    ),
  };
}
