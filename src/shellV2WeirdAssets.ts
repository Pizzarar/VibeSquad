// U7 K3 (@art): shell-v2 weird layer data. Mirrors public/ui/shell-v2/mascots.json (a test keeps them in step).
export const WEIRD_BASE = "/ui/shell-v2/";
export const MASCOT_ROLES = ["coordinator", "implementer", "ui-designer", "art-spatial", "reviewer", "side-chores"] as const;
export type MascotRole = (typeof MASCOT_ROLES)[number];
export const MASCOT_STATES = ["blocked", "stuck", "reviewing", "idle"] as const;
export type MascotState = (typeof MASCOT_STATES)[number];
/** Forehead offset in native 20px units, for overlays anchored to the forehead (reviewing). */
export const MASCOT_FOREHEAD: Record<MascotRole, readonly [number, number]> = {
  coordinator: [0, 1], implementer: [-3, 0], "ui-designer": [-1, 2], "art-spatial": [-2, 0], reviewer: [0, 2], "side-chores": [2, 0],
};
export const FOREHEAD_OVERLAYS: readonly MascotState[] = ["reviewing"];
export const mascotFile = (role: MascotRole, mode: "dark" | "light", x2 = false) => `${WEIRD_BASE}mascot-${role}-${mode}${x2 ? "@2x" : ""}.png`;
export const overlayFile = (state: MascotState, mode: "dark" | "light", x2 = false) => `${WEIRD_BASE}mascot-overlay-${state}-${mode}${x2 ? "@2x" : ""}.png`;
/** Static frame 0 for stuck (the 2-frame strip is not used: reduced-motion-safe and calm). */
export const mascotSrcSet = (file: (x2: boolean) => string) => `${file(false)} 1x, ${file(true)} 2x`;
/** Mascot role for a lane/agent label; unknown labels get no mascot rather than a wrong one. */
export function mascotRoleFor(label: string | undefined | null): MascotRole | null {
  const l = (label ?? "").toLowerCase();
  if (/\b(coordinator|overlord|riffbot)/.test(l)) return "coordinator";
  if (/\b(review|bugs)/.test(l)) return "reviewer";
  if (/\b(chore|mech)/.test(l)) return "side-chores";
  if (/\b(ui|design|buddy)/.test(l)) return "ui-designer";
  if (/\b(art|spatial|lead)/.test(l)) return "art-spatial";
  if (/\b(impl|worker)/.test(l)) return "implementer";
  return null;
}
