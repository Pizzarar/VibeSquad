import { useEffect, useRef, type ReactNode, type RefObject } from "react";

const NAMES_SHOWN = 5;

/** "A, B and C" for what a reset changes, cut after a few names. */
export function resetNames(names: string[]): string {
  const shown = names.slice(0, NAMES_SHOWN);
  const more = names.length - shown.length;
  if (more > 0) return `${shown.join(", ")} and ${more} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0] ?? "";
}

/** Asks in the page instead of in a browser box. Focus starts on Cancel and returns to the button that asked. Escape answers this question only. */
export function InPageConfirm({ title, yes, trigger, onConfirm, onClose, testId, className = "", children }: {
  title: string;
  yes: string;
  trigger: RefObject<HTMLElement | null>;
  onConfirm: () => void;
  onClose: () => void;
  testId: string;
  className?: string;
  children: ReactNode;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { cancel.current?.focus(); }, []);
  const close = () => { onClose(); trigger.current?.focus(); };
  return (
    <div className={`settings-reset-confirm small ${className}`.trim()} role="alertdialog" aria-label={title} data-testid={testId} data-owns-escape=""
      onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); } }}>
      <span><b>{title}</b> {children}</span>
      <button type="button" className="btn small" data-testid={`${testId}-yes`} onClick={() => { onConfirm(); onClose(); }}>{yes}</button>
      <button type="button" ref={cancel} className="btn ghost small" onClick={close}>Cancel</button>
    </div>
  );
}

/** Asks before a reset and says what goes back to its default. */
export function ResetConfirm({ title, names, trigger, onConfirm, onClose }: {
  title: string;
  names: string[];
  trigger: RefObject<HTMLButtonElement | null>;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <InPageConfirm title={title} yes="Reset" trigger={trigger} onConfirm={onConfirm} onClose={onClose} testId="settings-reset-confirm">
      {names.length === 1 ? "This goes" : "These go"} back to the default: {resetNames(names)}.
    </InPageConfirm>
  );
}
