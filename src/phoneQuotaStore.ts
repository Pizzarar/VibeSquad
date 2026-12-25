// Shared phone-only state between QuotaAlertBanner (host + Usage overlay) and PhoneCockpit (⋯ warning badge).
import { useSyncExternalStore } from "react";
import {
  PHONE_QUOTA_DISMISS_KEY,
  phoneDismissExpiry,
  prunePhoneDismissed,
  type PhoneQuotaDismissals,
} from "./usageHelpers";

let warningCount = 0;
let dismissedCache: PhoneQuotaDismissals | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

function subscribe(cb: () => void): () => void {
  subs.add(cb);
  return () => { subs.delete(cb); };
}

function readStorage(now: number): PhoneQuotaDismissals {
  try {
    const raw = JSON.parse(localStorage.getItem(PHONE_QUOTA_DISMISS_KEY) || "{}");
    return prunePhoneDismissed(raw, now);
  } catch {
    return {};
  }
}

export function getPhoneQuotaWarnings(): number {
  return warningCount;
}

export function setPhoneQuotaWarnings(count: number): void {
  const next = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (next === warningCount) return;
  warningCount = next;
  emit();
}

export function usePhoneQuotaWarnings(): number {
  return useSyncExternalStore(subscribe, getPhoneQuotaWarnings, () => 0);
}

export function getPhoneQuotaDismissals(now = Date.now()): PhoneQuotaDismissals {
  if (dismissedCache === null) dismissedCache = readStorage(now);
  return dismissedCache;
}

export function dismissPhoneQuotaKey(key: string, resetsAt: string | null | undefined, now = Date.now()): PhoneQuotaDismissals {
  const base = prunePhoneDismissed(getPhoneQuotaDismissals(now), now);
  const next: PhoneQuotaDismissals = { ...base, [key]: phoneDismissExpiry(resetsAt, now) };
  dismissedCache = next;
  try { localStorage.setItem(PHONE_QUOTA_DISMISS_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
  emit();
  return next;
}

export function usePhoneQuotaDismissals(): PhoneQuotaDismissals {
  return useSyncExternalStore(subscribe, () => getPhoneQuotaDismissals(), () => ({}));
}

export function resetPhoneQuotaStoreForTest(): void {
  warningCount = 0;
  dismissedCache = null;
  emit();
}
