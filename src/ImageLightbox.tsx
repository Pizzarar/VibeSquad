import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { usePhoneBackLayer } from "./phoneBack";

export function ImageLightbox({
  src,
  alt,
  title,
  onClose,
  returnFocusRef,
}: {
  src: string;
  alt: string;
  title?: string;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImg = !!src && failedSrc !== src;

  usePhoneBackLayer(true, () => onCloseRef.current());

  useEffect(() => {
    const prev =
      returnFocusRef?.current ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    closeBtnRef.current?.focus();

    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.defaultPrevented || e.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === "Tab" && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        closeBtnRef.current?.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      if (prev && prev.isConnected) {
        window.requestAnimationFrame(() => {
          if (prev.isConnected) prev.focus();
        });
      }
    };
  }, [returnFocusRef]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="img-lightbox pv-image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={title ? `Full-size preview: ${title}` : alt}
      data-testid="pv-image-lightbox"
      onClick={onClose}
    >
      <div className="pv-lightbox-frame">
        <div className="pv-lightbox-bar" onClick={(e) => e.stopPropagation()}>
          {title && <span className="pv-lightbox-title">{title}</span>}
          <button
            ref={closeBtnRef}
            type="button"
            className="pv-lightbox-close"
            data-testid="pv-image-lightbox-close"
            aria-label="Close full-size preview"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="pv-lightbox-stage" onClick={onClose}>
          {showImg ? (
            <img
              className="pv-lightbox-img"
              src={src}
              alt={alt}
              onClick={(e) => e.stopPropagation()}
              onError={() => setFailedSrc(src)}
            />
          ) : (
            <div
              className="pv-lightbox-error"
              role="status"
              data-testid="pv-image-lightbox-error"
              onClick={(e) => e.stopPropagation()}
            >
              Preview could not be loaded.
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
