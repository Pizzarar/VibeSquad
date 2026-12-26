export const LEGACY_USER_TYPE: string;
export const LEGACY_NEEDS_LABEL: string;
export const LEGACY_NEEDS_REASON: string;
export const LEGACY_NEEDS_UNTIL: string;
export const DEFAULT_USER_NAME: string;
export function vibesquadHome(): string;
export function normalizeUserName(value: unknown): string;
export type UsageSubscription = { pool: string; usdPerMonth: number; since: string };
export const SUBSCRIPTION_POOL_IDS: readonly string[];
export function normalizeUsageSubscriptions(value: unknown): UsageSubscription[];
type UserSettings = { userName: string; usage?: { subscriptions: UsageSubscription[] } };
export function loadUserSettings(baseHome?: string): UserSettings;
export function saveUserSettings(patch: { userName?: unknown; usage?: { subscriptions?: unknown } }, baseHome?: string): UserSettings;
export function readJsonFileWithBom(
  filePath: string,
  opts?: { label?: string; fallback?: any; recordWarning?: boolean; rewriteBom?: boolean; rewriteIfBom?: boolean },
): { ok: boolean; exists: boolean; data: any; value: any; error: string | null; hadBom: boolean };
export const MAX_CORRUPT_BACKUPS: number;
export function backupDamagedJsonFile(filePath: string, opts?: { maxBackups?: number }): string | null;
export function readJsonFileStrict(
  filePath: string,
  opts?: {
    label?: string;
    validate?: ((data: any) => boolean) | null;
    code?: string;
    backup?: boolean;
    recordWarning?: boolean;
    rewriteBom?: boolean;
  },
): { exists: boolean; data: any; hadBom: boolean };
