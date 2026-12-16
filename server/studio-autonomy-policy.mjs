// Browser-safe descriptions of the scheduler policy enforced by studio-allocator.mjs.
export const AUTONOMY_MODES = Object.freeze(["explore", "build", "health", "leave"]);

export const AUTONOMY_DESCRIPTIONS = Object.freeze({
  explore: "Allows authorized Explore work only.",
  build: "Allows authorized Explore and Deliver work.",
  health: "Allows maintenance Deliver work only. Deadlines affect priority only.",
  leave: "Blocks new scheduled work and spawns. Running work can continue.",
});
