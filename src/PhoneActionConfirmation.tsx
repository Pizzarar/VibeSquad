import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type Ref } from "react";
import { usePhoneBackLayer } from "./phoneBack";
import { shouldConfirmSlide, slideProgress } from "./phoneActionConfirmationLogic";

const HANDLE_WIDTH = 44;

/**
 * Guards a grant/confirm button against key presses that began on another element,
 * including held-key auto-repeat (`event.repeat`) and orphaned Space `keyup`.
 * Deliberate Enter, Space, click, tap, and assistive virtual clicks still pass.
 */
export function useGrantKeyGuard() {
  const pressedKeyRef = useRef<"Enter" | " " | null>(null);
  const blockedRef = useRef(false);
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
  }, []);

  const clearBlockedSoon = () => {
    if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    resetTimerRef.current = window.setTimeout(() => {
      resetTimerRef.current = null;
      blockedRef.current = false;
    }, 0);
  };

  return {
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.repeat) {
        event.preventDefault();
        // A deliberate Space held past repeat delay must still activate once on keyup;
        // only cancel the repeat without clearing/blocking the remembered Space press.
        if (event.key === "Enter" || pressedKeyRef.current !== " ") {
          pressedKeyRef.current = null;
          blockedRef.current = true;
          clearBlockedSoon();
        }
        return;
      }
      pressedKeyRef.current = event.key;
      blockedRef.current = false;
    },
    onKeyUp(event: KeyboardEvent<HTMLElement>) {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.key === " " && pressedKeyRef.current !== " ") {
        event.preventDefault();
        blockedRef.current = true;
        clearBlockedSoon();
        return;
      }
      pressedKeyRef.current = null;
    },
    onPointerDown() {
      blockedRef.current = false;
    },
    onBlur() {
      pressedKeyRef.current = null;
      blockedRef.current = false;
    },
    onClickCapture(event: MouseEvent<HTMLElement>) {
      if (!blockedRef.current) return;
      blockedRef.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

export function PhoneActionConfirmation({ title, label, children, disabled, onConfirm, onCancel, cancelRef, onSlideActiveChange }: {
  title: string;
  label: string;
  children: ReactNode;
  disabled: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  cancelRef: Ref<HTMLButtonElement>;
  onSlideActiveChange?: (active: boolean) => void;
}) {
  const heading = useId();
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; start: number; travel: number } | null>(null);
  const [offset, setOffset] = useState(0);
  const grantKeyGuard = useGrantKeyGuard();
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const onSlideActiveChangeRef = useRef(onSlideActiveChange);
  onSlideActiveChangeRef.current = onSlideActiveChange;
  usePhoneBackLayer(true, () => {
    if (disabledRef.current) return false;
    onCancelRef.current();
  });

  useEffect(() => {
    if (disabled && drag.current) {
      drag.current = null;
      setOffset(0);
      onSlideActiveChangeRef.current?.(false);
    }
  }, [disabled]);

  useEffect(() => () => {
    if (drag.current) {
      drag.current = null;
      onSlideActiveChangeRef.current?.(false);
    }
  }, []);

  const start = (event: PointerEvent<HTMLSpanElement>) => {
    if (disabled || drag.current || !event.isPrimary || event.button !== 0 || !track.current) return;
    const travel = track.current.clientWidth - HANDLE_WIDTH;
    if (travel <= 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, start: event.clientX, travel };
    onSlideActiveChangeRef.current?.(true);
  };

  const move = (event: PointerEvent<HTMLSpanElement>) => {
    const active = drag.current;
    if (!active || active.id !== event.pointerId || disabled) return;
    setOffset(slideProgress(event.clientX - active.start, active.travel) * active.travel);
  };

  const finish = (event: PointerEvent<HTMLSpanElement>) => {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    drag.current = null;
    setOffset(0);
    onSlideActiveChangeRef.current?.(false);
    const progress = slideProgress(event.clientX - active.start, active.travel);
    if (shouldConfirmSlide(progress, event.type === "pointerup", disabled)) onConfirm();
  };

  return (
    <section className="phone-action-diff" aria-labelledby={heading} onKeyDown={(event) => {
      if (event.key !== "Escape" || disabled) return;
      event.stopPropagation();
      onCancel();
    }}>
      <strong id={heading}>{title}</strong>
      {children}
      <div className="phone-action-slide" ref={track} aria-hidden="true" data-testid="phone-action-slide">
        Slide to confirm
        <span className="phone-action-slide-handle" style={{ transform: `translateX(${offset}px)` }}
          onPointerDown={start} onPointerMove={move} onPointerUp={finish}
          onPointerCancel={finish} onLostPointerCapture={finish}>→</span>
      </div>
      <div className="boring-decision-choices">
        <button type="button" className="boring-decision-choice" ref={cancelRef} disabled={disabled} onClick={onCancel}>Cancel</button>
        <button type="button" className="boring-decision-choice" {...grantKeyGuard} disabled={disabled} onClick={onConfirm}>{label}</button>
      </div>
    </section>
  );
}
