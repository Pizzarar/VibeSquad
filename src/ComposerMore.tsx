// Slim composer (docs/PLAN_CHAT_ROOM.md C4): the rarer controls live behind a semi-transparent ◂ tab on the composer edge.
// Portaled to <body>, fixed + viewport-clamped (PLAN_RAIL_MENU_CLIP M1, same placement as the pin ⋯ menu).
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, useContext } from "react";
import { createPortal } from "react-dom";
import { MockChatContext, mockPhonePickerLabel, mockPickerLabel } from "./mockChat";
import { placePinMenuZoomed, rootZoom } from "./pinMenuPlace";
import { usePhoneBackLayer } from "./phoneBack";

export type ComposerMoreItem = {
  key: string;
  label: ReactNode;
  title?: string;
  testid?: string;
  ariaLabel?: string;
  disabled?: boolean;
  onSelect: () => void;
};

type ComposerMoreConfig = { provider?: string; model: string; thinking?: string; staged?: boolean; fields: ReactNode; switchBtn?: ReactNode };

export function ComposerMore({ items, compact, config }: { items: ComposerMoreItem[]; compact?: boolean; config?: ComposerMoreConfig }) {
  const mock = useContext(MockChatContext);
  const hasConfig = !!config;
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const tab = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const close = (refocus = true) => {
    setOpen(false);
    setPos(null);
    if (refocus) tab.current?.focus();
  };
  usePhoneBackLayer(open, () => close());

  useLayoutEffect(() => {
    const trigger = tab.current;
    const panel = list.current;
    if (!open || !trigger || !panel) return;
    const place = () => {
      const a = trigger.getBoundingClientRect();
      const l = panel.getBoundingClientRect();
      // The portal is inside the root's CSS zoom, but its rects are in viewport pixels.
      const vv = window.visualViewport;
      const vw = vv ? Math.min(window.innerWidth, vv.width) : window.innerWidth;
      const vh = vv ? Math.min(window.innerHeight, vv.height) : window.innerHeight;
      setPos(placePinMenuZoomed(a, { w: l.width, h: l.height }, { w: vw, h: vh }, rootZoom()));
    };
    place();
    if (!hasConfig) return;
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [open, hasConfig]);

  // Focus the first item once the list is placed (a visibility:hidden list can't take focus).
  const placed = pos !== null;
  useEffect(() => {
    const first = hasConfig ? "select:not(:disabled), input:not(:disabled), button:not(:disabled)" : "button:not(:disabled)";
    if (open && placed) list.current?.querySelector<HTMLElement>(first)?.focus();
  }, [open, placed, hasConfig]);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (tab.current?.contains(t) || list.current?.contains(t)) return;
      close(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // The shared custom-model input handles Escape itself and discards the edit.
      if (hasConfig && e.target instanceof HTMLInputElement && list.current?.contains(e.target)) {
        requestAnimationFrame(() => list.current?.querySelector("select")?.focus());
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    const move = () => close(false);
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc, true);
    window.addEventListener("resize", move);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", esc, true);
      window.removeEventListener("resize", move);
    };
  }, [open, hasConfig]);

  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key === "Tab") return close(false); // let focus move on naturally
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const btns = Array.from(list.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    if (!btns.length) return;
    e.preventDefault();
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    const n = e.key === "Home" ? 0 : e.key === "End" ? btns.length - 1 : (i + (e.key === "ArrowDown" ? 1 : -1) + btns.length) % btns.length;
    btns[n].focus();
  };

  const label = config
    ? `More composer controls.${config.provider ? ` Provider: ${config.provider}.` : ""} Model: ${config.model}${config.thinking ? `. Thinking: ${config.thinking}` : ""}`
    : "More composer controls";

  return (
    <>
      <button
        ref={tab}
        type="button"
        className={config ? "composer-more-tab shell-v2-chat-config-toggle" : "composer-more-tab"}
        title={label}
        aria-label={label}
        aria-haspopup={config ? "dialog" : "menu"}
        aria-expanded={open}
        data-testid="composer-more-btn"
        onClick={() => (open ? close() : setOpen(true))}
      >
        {config && mock ? <><span className="shell-v2-chat-config-model">{mock.shortPicker ? mockPhonePickerLabel(config) : mockPickerLabel(config)}</span><span aria-hidden="true">▾</span></> : config ? (
          <>
            {config.provider && <span className="shell-v2-chat-config-provider" data-staged={config.staged || undefined}>{config.provider}</span>}
            <span className="shell-v2-chat-config-model">{config.model}</span>
            {config.thinking && <span className="shell-v2-chat-config-think"><span>Think · </span>{config.thinking}</span>}
          </>
        ) : compact ? "⋯" : "◂"}
      </button>
      {open &&
        createPortal(
          <div
            ref={list}
            className="composer-more-list"
            role={config ? "dialog" : "menu"}
            aria-label={config ? "Composer controls" : undefined}
            data-testid="composer-more-menu"
            style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: "hidden" }}
            onKeyDown={config ? (e) => {
              if (e.key !== "Tab") return;
              const controls = e.currentTarget.querySelectorAll("select:not(:disabled), input:not(:disabled), button:not(:disabled)");
              if (e.target !== (e.shiftKey ? controls[0] : controls[controls.length - 1])) return;
              e.preventDefault();
              close();
            } : onListKey}
            onBlur={config ? (e) => {
              if (e.relatedTarget && e.relatedTarget !== tab.current && !e.currentTarget.contains(e.relatedTarget)) close(false);
            } : undefined}
          >
            {config && (
              <div className="shell-v2-chat-config-fields">
                {config.fields}
                {config.switchBtn && (
                  <div
                    className="shell-v2-chat-config-switch"
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest("button:not(:disabled)")) close(false);
                    }}
                  >
                    {config.switchBtn}
                  </div>
                )}
              </div>
            )}
            {items.map((it) => (
              <button
                key={it.key}
                type="button"
                role={config ? undefined : "menuitem"}
                className="composer-more-item"
                title={it.title}
                aria-label={it.ariaLabel}
                data-testid={it.testid}
                disabled={it.disabled}
                onClick={() => {
                  close();
                  it.onSelect();
                }}
              >
                {it.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
