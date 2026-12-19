export const SOFT_FLAG_REASON: string;
export const TOKEN_FLAG_REASONS: readonly string[];
export function isTokenFlagText(v: unknown): boolean;
export interface NeedsYouLabel {
  value: string;
  reason: string;
  at: string;
  untilMs: number;
  snoozed: boolean;
  tokenFlag: boolean;
}
type LabelsOrAgent = { labels?: Record<string, unknown> | null } | Record<string, unknown> | null | undefined;
export function needsYouLabelOf(agentOrLabels: LabelsOrAgent, now?: number): NeedsYouLabel | null;
export function ownerNeedsYouOf(agentOrLabels: LabelsOrAgent, now?: number): NeedsYouLabel | null;
