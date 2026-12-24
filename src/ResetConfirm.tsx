import { useEffect, useRef, type RefObject } from "react";

const NAMES_SHOWN = 5;

/** "A, B and C" for what a reset changes, cut after a few names. */
export function resetNames(names: string[]): string {
  const shown = names.slice(0, NAMES_SHOWN);
  const more = names.length - shown.length;
  if (more > 0) return `${shown.join(", ")} and ${more} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0] ?? "";
}

/** Asks in the page before a reset and says what goes back to its default. Focus starts on Cancel and returns to the button that asked. */
export function ResetConfirm({ title, names, trigger, onConfirm, onClose }: {
  title: string;
  names: string[];
  trigger: RefObject<HTMLButtonElement | null>;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { cancel.current?.focus(); }, []);
  const close = () => { onClose(); trigger.current?.focus(); };
  return (
    <div className="settings-reset-confirm small" role="alertdialog" aria-label={title} data-testid="settings-reset-confirm"
      // Escape answers this question only; Settings stays open.
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); close(); } }}>
      <span><b>{title}</b> {names.length === 1 ? "This goes" : "These go"} back to the default: {resetNames(names)}.</span>
      <button type="button" className="btn small" data-testid="settings-reset-confirm-yes" onClick={() => { onConfirm(); onClose(); }}>Reset</button>
      <button type="button" ref={cancel} className="btn ghost small" onClick={close}>Cancel</button>
    </div>
  );
}
