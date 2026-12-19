// @Dra M3b1 (idea-2889): window "message" events are reachable by sandboxed mock frames (origin "null") and any other
// window. Only same-origin senders may drive the app; service-worker messages arrive on navigator.serviceWorker instead.
export function isTrustedWindowMessage(event: { origin: string }, ownOrigin: string): boolean {
  return typeof event.origin === "string" && event.origin !== "" && event.origin !== "null" && event.origin === ownOrigin;
}
