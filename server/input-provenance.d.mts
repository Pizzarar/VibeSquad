export const RETIRED_LEAD_NUDGE_RE: RegExp;
export function isRetiredLeadNudgeText(text: unknown): boolean;
export function isKnownAutoServerText(text: unknown): boolean;
export function inputSender(row: {
  owner?: boolean;
  senderId?: string;
  origin?: string;
  resume?: boolean;
  serverPing?: boolean;
  text?: string;
} | null | undefined): string;
export function isOwnerInputRow(row: unknown): boolean;
