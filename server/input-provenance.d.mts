export function inputSender(row: {
  owner?: boolean;
  senderId?: string;
  origin?: string;
  resume?: boolean;
  serverPing?: boolean;
  text?: string;
} | null | undefined): string;
export function isOwnerInputRow(row: unknown): boolean;
