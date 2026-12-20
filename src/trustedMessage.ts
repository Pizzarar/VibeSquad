// @Dra M3b1 (idea-2889): window "message" events are reachable by sandboxed mock frames (origin "null"),
// child iframes, and other windows. Only same-origin senders from the window itself (or ServiceWorker/null)
// may drive the app; service-worker messages arrive on navigator.serviceWorker instead.
export type TrustedMessageEvent = {
  origin: string;
  source?: MessageEventSource | null;
};

function isServiceWorkerSource(source: unknown): boolean {
  return typeof ServiceWorker !== "undefined" && source instanceof ServiceWorker;
}

export function isTrustedWindowMessage(
  event: TrustedMessageEvent,
  ownOrigin: string,
  ownWindow: unknown = typeof window !== "undefined" ? window : undefined,
): boolean {
  if (typeof event.origin !== "string" || event.origin === "" || event.origin === "null" || event.origin !== ownOrigin) {
    return false;
  }
  const source = event.source;
  if (source == null) return true;
  if (ownWindow !== undefined && source === ownWindow) return true;
  if (isServiceWorkerSource(source)) return true;
  return false;
}
