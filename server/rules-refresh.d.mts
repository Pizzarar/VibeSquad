export const RULES_HASH_LABEL: "vs.rules-hash";
export const RULES_REFRESH_PREFIX: string;
export const RULES_REFRESH_END_MARKER: string;
export function hashRulesBlock(text: string): string;
export function isSlashInput(text: unknown): boolean;
export function shouldRefreshRulesForRole(info?: {
  role?: string;
  profile?: string;
  roleKey?: string;
  labels?: Record<string, any>;
}): boolean;
export function shouldRefreshRules(
  agent: { title?: string; role?: string; profile?: string; labels?: Record<string, any> } | null | undefined,
  text: unknown,
  opts?: { steerOnly?: boolean; resendOwnerInput?: boolean },
): boolean;
export function formatRulesRefreshNote(currentBlock: string): string;
export function prependRulesRefreshNote(text: string, currentBlock: string): string;
export function stripRulesRefreshNote(text: unknown): unknown;
