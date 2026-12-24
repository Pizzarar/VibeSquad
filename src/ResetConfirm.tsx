import { useEffect, useRef, type ReactNode, type RefObject } from "react";

const NAMES_SHOWN = 5;

/** "A, B and C" for what a reset changes, cut after a few names. */
export function resetNames(names: string[]): string {
  const shown = names.slice(0, NAMES_SHOWN);
  const more = names.length - shown.length;
  if (more > 0) return `${shown.join(", ")} and ${more} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0] ?? "";
}

const QUESTION = "[data-page-question]";
// A closed menu owns nothing, even while its attribute is still catching up with the toggle.
const ESCAPE_OWNERS = "dialog, [role='dialog'], details[open], [data-owns-escape]:not(details)";
const VISIBLE_MODALS = "dialog[open], [role='dialog'], .modal-back";
const isShown = (el: Element) => el.checkVisibility?.({ visibilityProperty: true }) !== false;

/** A question is on screen, so Escape is its answer and not a way out of the page behind it. */
export const pageQuestionOpen = () => [...document.querySelectorAll(QUESTION)].some(isShown);

/** Asks in the page instead of in a browser box. Focus starts on Cancel and returns to the button that asked.
 *  Escape answers this question only, also when focus has moved elsewhere; an open menu or box holding the focus goes first. */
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
  const root = useRef<HTMLDivElement>(null);
  const close = () => {
    const at = document.activeElement;
    const mine = !at || at === document.body || root.current?.contains(at); // someone typing elsewhere keeps their place
    onClose();
    if (mine) trigger.current?.focus();
  };
  const escape = useRef(close);
  escape.current = close;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const el = root.current;
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !el) return;
      if (!isShown(el)) return;
      // Yield to any visible modal sitting in front of this question (matching ShellV2StationStrip).
      if ([...document.querySelectorAll(VISIBLE_MODALS)].some(m => isShown(m) && !m.contains(el))) return;
      const target = event.target;
      const owner = target instanceof Element ? target.closest(ESCAPE_OWNERS) : null;
      if (owner && !owner.contains(el)) return;
      // With several visible questions and focus elsewhere, only the last (front-most) one answers.
      if (!(target instanceof Node) || !el.contains(target)) {
        const open = [...document.querySelectorAll(QUESTION)].filter(isShown);
        if (open.at(-1) !== el) return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      escape.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return (
    <div ref={root} className={`settings-reset-confirm small ${className}`.trim()} role="alertdialog" aria-label={title} data-testid={testId} data-page-question="" data-owns-escape="">
      <span><b>{title}</b> {children}</span>
      <span style={{ display: "inline-flex", gap: 8, flex: "none", marginLeft: "auto" }}>
        <button type="button" ref={cancel} className="btn ghost small" onClick={close}>Cancel</button>
        <button type="button" className="btn small" data-testid={`${testId}-yes`} onClick={() => { onConfirm(); onClose(); }}>{yes}</button>
      </span>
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
