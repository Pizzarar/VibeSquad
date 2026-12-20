import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";

const storageKey = "vs.cockpitChatWidth";
const minWidth = 260;
const keyboardStep = 24;

function savedWidth() {
  try {
    const width = Number(localStorage.getItem(storageKey));
    return Number.isFinite(width) && width > 0 ? width : null;
  } catch {
    return null;
  }
}

export function ShellV2ChatSplitter() {
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; x: number; width: number; scale: number } | null>(null);
  const [gridWidth, setGridWidth] = useState(0);
  const [preferredWidth, setPreferredWidth] = useState(savedWidth);
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);

  const maxWidth = Math.max(minWidth, Math.floor(gridWidth * 0.5 - 100));
  const clampWidth = (width: number) => Math.max(minWidth, Math.min(maxWidth, Math.round(width)));
  const defaultWidth = clampWidth(gridWidth * 0.34 - 120);
  const width = clampWidth(previewWidth ?? preferredWidth ?? defaultWidth);

  useLayoutEffect(() => {
    const grid = handle.current?.parentElement;
    if (!grid) return;
    const measure = () => setGridWidth(grid.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    handle.current?.parentElement?.style.setProperty("--cockpit-chat-width", `${width}px`);
  }, [width]);

  function saveWidth(next: number | null) {
    setPreferredWidth(next);
    try {
      if (next === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, String(next));
    } catch {
      // Keep the chosen width for this session if storage is unavailable.
    }
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    const grid = event.currentTarget.parentElement;
    if (!grid || event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, x: event.clientX, width, scale: grid.clientWidth / grid.getBoundingClientRect().width };
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.pointer !== event.pointerId) return;
    setPreviewWidth(clampWidth(start.width + (start.x - event.clientX) * start.scale));
  }

  function finishDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.pointer !== event.pointerId) return;
    drag.current = null;
    setPreviewWidth(null);
    if (event.type === "pointerup" && start.x !== event.clientX) {
      saveWidth(clampWidth(start.width + (start.x - event.clientX) * start.scale));
    }
  }

  return <div ref={handle} className="shell-v2-chat-splitter" role="separator" tabIndex={0}
    aria-label="Overlord chat width" aria-controls="shell-v2-overlord-chat" aria-orientation="vertical"
    aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width} aria-valuetext={`${width} pixels`}
    title="Drag or use arrow keys to resize. Double-click or press Enter to reset."
    data-dragging={previewWidth !== null || undefined}
    onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={finishDrag}
    onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
    onDoubleClick={() => saveWidth(null)}
    onKeyDown={event => {
      const delta = event.key === "ArrowLeft" ? keyboardStep : -keyboardStep;
      switch (event.key) {
        case "ArrowLeft":
        case "ArrowRight": saveWidth(clampWidth(width + delta)); break;
        case "Home": saveWidth(minWidth); break;
        case "End": saveWidth(maxWidth); break;
        case "Enter": saveWidth(null); break;
        default: return;
      }
      event.preventDefault();
    }} />;
}
