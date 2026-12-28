/** Agent statuses that count as running (idea-786: also the runner supervisor's busy gate). A leaf: restart-request.mjs re-exports it. */
export const RUNNING = new Set(["running", "initializing", "starting", "working", "queued"]);
