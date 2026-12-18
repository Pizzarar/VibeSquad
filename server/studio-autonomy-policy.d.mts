export const AUTONOMY_MODES: readonly ["explore", "build", "health", "leave"];
export type AutonomyMode = (typeof AUTONOMY_MODES)[number];
export const AUTONOMY_DESCRIPTIONS: Readonly<Record<AutonomyMode, string>>;
