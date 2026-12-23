import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { CHAT_KEY, readWidth, resolveColumns, writeWidth, type ColumnLayout } from "./shellV2Columns";

const keyboardStep = 24;

type SplitterProps = {
  label: string;
  controls?: string;
  className?: string;
  /** +1: dragging right widens the column. -1: dragging left widens it (chat). */
  direction: 1 | -1;
  value: number;
  min: number;
  max: number;
  onPreview: (width: number | null) => void;
  /** A width to save, or null to reset to the default. */
  onCommit: (width: number | null) => void;
};

/** One vertical divider for any resizable cockpit column: pointer drag, arrow keys, Home/End, Enter or double-click to reset. */
export function ShellV2Splitter({ label, controls, className, direction, value, min, max, onPreview, onCommit }: SplitterProps) {
  const drag = useRef<{ pointer: number; x: number; width: number; scale: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const clamp = (width: number) => Math.max(min, Math.min(max, Math.round(width)));
  const widthAt = (start: NonNullable<typeof drag.current>, clientX: number) => clamp(start.width + (clientX - start.x) * start.scale * direction);

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    const grid = event.currentTarget.parentElement;
    if (!grid || event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, x: event.clientX, width: value, scale: grid.clientWidth / grid.getBoundingClientRect().width };
    setDragging(true);
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.pointer !== event.pointerId) return;
    onPreview(widthAt(start, event.clientX));
  }

  function finishDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.pointer !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    onPreview(null);
    if (event.type === "pointerup" && start.x !== event.clientX) onCommit(widthAt(start, event.clientX));
  }

  const grows = direction === 1 ? "ArrowRight" : "ArrowLeft";
  return <div className={`shell-v2-splitter ${className ?? ""}`} role="separator" tabIndex={0}
    aria-label={label} aria-controls={controls} aria-orientation="vertical"
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={value} aria-valuetext={`${value} pixels`}
    title="Drag or use arrow keys to resize. Double-click or press Enter to reset."
    data-dragging={dragging || undefined}
    onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={finishDrag}
    onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
    onDoubleClick={() => onCommit(null)}
    onKeyDown={event => {
      switch (event.key) {
        case "ArrowLeft":
        case "ArrowRight": onCommit(clamp(value + (event.key === grows ? keyboardStep : -keyboardStep))); break;
        case "Home": onCommit(min); break;
        case "End": onCommit(max); break;
        case "Enter": onCommit(null); break;
        default: return;
      }
      event.preventDefault();
    }} />;
}

/** Owns the chat width of one cockpit grid: measures it, applies --cockpit-chat-width, and saves per device.
 *  (The Promise track column and its splitter were removed 12-22; an old saved track width is ignored.) */
export function useCockpitColumns(grid: React.RefObject<HTMLElement | null>) {
  const [gridWidth, setGridWidth] = useState(0);
  const [saved, setSaved] = useState(() => readWidth(CHAT_KEY));
  const [preview, setPreview] = useState<number | null>(null);
  const layout: ColumnLayout = resolveColumns(gridWidth, { chat: preview ?? saved });

  useLayoutEffect(() => {
    const el = grid.current;
    if (!el) return;
    const measure = () => setGridWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [grid]);

  useLayoutEffect(() => {
    // Before the first measurement the CSS fallbacks apply.
    if (!gridWidth) return;
    grid.current?.style.setProperty("--cockpit-chat-width", `${layout.chat}px`);
  }, [grid, gridWidth, layout.chat]);

  const chatSplitter = <ShellV2Splitter label="Overlord chat width" className="shell-v2-chat-splitter" controls="shell-v2-overlord-chat"
    direction={-1} value={layout.chat} min={layout.chatMin} max={layout.chatMax}
    onPreview={setPreview} onCommit={width => { setSaved(width); writeWidth(CHAT_KEY, width); }} />;
  return { layout, chatSplitter };
}
