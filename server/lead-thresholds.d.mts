export const LEAD_FLAG_DEFAULT: number;
export const LEAD_AUTO_HANDOFF_DEFAULT: number;
export const LEAD_HARD_CAP_DEFAULT: number;
export function kTokens(n: number): string;
export function leadContextNote(thresholds?: { flagTokens?: number; autoHandoffTokens?: number; hardCapTokens?: number }): string;
