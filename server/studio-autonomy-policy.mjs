// Browser-safe descriptions of the scheduler policy enforced by studio-allocator.mjs.
export const AUTONOMY_MODES = Object.freeze(["explore", "build", "health", "leave"]);

export const AUTONOMY_DESCRIPTIONS = Object.freeze({
  explore: "Authorized Explore only.",
  build: "Allows authorized Explore and Deliver work.",
  health: "Maintenance only. Explore is blocked.",
  leave: "No new workers (including Review) or idle kicks.",
});
