import { boundHeadText, redactSecrets } from "../runner/redact-secrets.mjs";

function taskEvidenceText(value, limit = 400) {
  if (typeof value !== "string") return "";
  const bound = boundHeadText(value.trim(), limit, { margin: Math.min(80, Math.floor(limit / 2)), mask: "" });
  return redactSecrets(bound.early ?? bound.text).replace(/\s+/g, " ").trim();
}

export function taskCommit(value) {
  return typeof value === "string" && /^[0-9a-f]{7,40}$/i.test(value.trim()) ? value.trim() : undefined;
}

/** Optional TASKS.json evidence for the Floor's scope chip and outcome line. */
export function parseTaskCompletion(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rawScope = typeof value.scope === "string" ? value.scope.trim().toLowerCase() : "";
  const scope = rawScope === "milestone" || rawScope === "feature" || rawScope === "project" ? rawScope : undefined;
  const outcomes = Array.isArray(value.outcomes) ? value.outcomes.slice(0, 12).flatMap(outcome => {
    const title = taskEvidenceText(outcome?.title, 120);
    const detail = taskEvidenceText(outcome?.detail);
    return title && detail ? [{ title, detail }] : [];
  }) : [];
  return scope || outcomes.length ? { ...(scope ? { scope } : {}), outcomes } : undefined;
}
