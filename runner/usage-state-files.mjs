// Filenames shared by the runner's usage writers and the server's state readers.
export const GO_USAGE_STATE_FILE = 'opencode-go-usage.json';
export const CODEX_USAGE_STATE_FILE = 'codex-usage.json';

export const GROK_USAGE_STATE_FILE = 'grok-usage.json';
export const GROK_USAGE_POLL_INTERVAL_MS = 30 * 60_000;
export const GROK_USAGE_MAX_AGE_MS = 2 * GROK_USAGE_POLL_INTERVAL_MS;

export function grokPlan(value) {
  return ['SuperGrok', 'SuperGrok Heavy', 'X Premium+', 'supergrok', 'supergrok-heavy', 'free'].includes(value) ? value : null;
}

// The same closed schema on both sides of the file boundary. No free-form CLI strings.
export function grokUsageState(doc) {
  const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
  const checkedAt = iso(doc?.checkedAt);
  const resetsAt = iso(doc?.resetsAt);
  if (checkedAt && doc.status === 'ok' && ['weekly', 'monthly'].includes(doc.window)
      && Number.isFinite(doc.usedPct) && doc.usedPct >= 0 && doc.usedPct <= 100
      && (doc.resetsAt == null || resetsAt)) {
    const plan = grokPlan(doc.plan);
    return { status: 'ok', checkedAt, window: doc.window, usedPct: doc.usedPct, resetsAt, ...(plan && { plan }) };
  }
  const reason = ['no-binary', 'not-logged-in', 'bad-shape', 'http-error', 'timeout'].includes(doc?.reason) ? doc.reason : 'bad-shape';
  return { status: 'unknown', reason, checkedAt };
}
