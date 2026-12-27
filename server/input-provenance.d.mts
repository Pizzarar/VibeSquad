export const RETIRED_LEAD_NUDGE_PREFIXES: readonly string[];
export function isRetiredLeadNudgeText(text: unknown): boolean;
export function inputSender(row: {
  owner?: boolean;
  senderId?: string;
  origin?: string;
  resume?: boolean;
  serverPing?: boolean;
  text?: string;
} | null | undefined): string;
export function isOwnerInputRow(row: unknown): boolean;
export function isRetiredLeadNudgeRow(row: unknown): boolean;
