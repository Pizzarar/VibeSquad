// Storybook AI pre-review suggestions store (PLAN_STORYBOOK_V2 V13a).
// Suggestions live server-side in VS data (<vs home>/storybook/<project>/suggestions.json), never in the project repo
// or EFI review branch. Dismissals live alongside them (<vs home>/storybook/<project>/suggestions-dismissed.json).
// Schema: version 1 (efiSha, judge, createdAt, rubric, suggestions[{ target, contract?, severity, tags, note }]).
// Notes only: never OK verdicts, never rewrite fields.
import fs from "node:fs";
import path from "node:path";
import { dataHome } from "./git-read.mjs";

export const SUGGESTIONS_VERSION = 1;
export const SUGGESTION_SEVERITIES = Object.freeze(["high", "med", "low"]);
export const SUGGESTION_TAGS = Object.freeze(["voice", "lore", "clarity", "tone", "typo", "length", "consistency", "balance"]);
const SEVERITY_SET = new Set(SUGGESTION_SEVERITIES);
const TAG_SET = new Set(SUGGESTION_TAGS);
const FORBIDDEN_FIELDS = Object.freeze(["rewrite", "owner_rewrite", "action", "ok", "verdict"]);
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const NOTE_MAX_LEN = 240;
export const DISMISSED_MAX = 5000;

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const safeProject = (project) => String(project ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "_");

export function suggestionsPath(project, { home } = {}) {
  const h = home || dataHome();
  return path.join(h, "storybook", safeProject(project), "suggestions.json");
}

export function dismissedPath(project, { home } = {}) {
  const h = home || dataHome();
  return path.join(h, "storybook", safeProject(project), "suggestions-dismissed.json");
}

/** Validate a V13 suggestions payload against SCHEMA.md. Returns { ok: true, data } or { ok: false, error }. */
export function validateSuggestionsFile(raw, { expectedProject } = {}) {
  if (!isPlainObject(raw)) return { ok: false, error: "suggestions file must be a JSON object" };
  if (raw.version !== SUGGESTIONS_VERSION) return { ok: false, error: `unsupported version: expected ${SUGGESTIONS_VERSION}` };
  if (typeof raw.project !== "string" || !raw.project.trim()) return { ok: false, error: "project must be a non-empty string" };
  const project = raw.project.trim().toLowerCase();
  if (expectedProject && project !== String(expectedProject).trim().toLowerCase()) {
    return { ok: false, error: `project mismatch: file is for "${project}", route is for "${expectedProject}"` };
  }
  if (typeof raw.efiSha !== "string" || !SHA_RE.test(raw.efiSha.trim())) {
    return { ok: false, error: "efiSha must be a 7-40 character hex SHA" };
  }
  if (typeof raw.judge !== "string" || !raw.judge.trim() || raw.judge.trim().length > 120) {
    return { ok: false, error: "judge must be a non-empty string (<= 120 chars)" };
  }
  if (typeof raw.createdAt !== "string" || !raw.createdAt.trim() || Number.isNaN(Date.parse(raw.createdAt))) {
    return { ok: false, error: "createdAt must be a valid ISO timestamp" };
  }
  if (!Array.isArray(raw.rubric) || !raw.rubric.every((r) => typeof r === "string" && r.trim().length > 0)) {
    return { ok: false, error: "rubric must be an array of non-empty strings" };
  }
  if (!Array.isArray(raw.suggestions)) return { ok: false, error: "suggestions must be an array" };

  const suggestions = [];
  for (let i = 0; i < raw.suggestions.length; i++) {
    const s = raw.suggestions[i];
    const at = `suggestions[${i}]`;
    if (!isPlainObject(s)) return { ok: false, error: `${at} must be an object` };
    for (const bad of FORBIDDEN_FIELDS) {
      if (Object.hasOwn(s, bad)) {
        return { ok: false, error: `${at}: forbidden field "${bad}" (suggestions are notes only, never OK or rewrite)` };
      }
    }
    if (!isPlainObject(s.target)) return { ok: false, error: `${at}.target must be an object` };
    const t = s.target;
    if (typeof t.file !== "string" || !t.file.trim()) return { ok: false, error: `${at}.target.file must be a non-empty string` };
    for (const k of ["data_path", "where_seen", "line", "seen"]) {
      if (typeof t[k] !== "string") return { ok: false, error: `${at}.target.${k} must be a string` };
    }
    if (s.contract !== undefined && (typeof s.contract !== "string" || !s.contract.trim())) {
      return { ok: false, error: `${at}.contract must be a non-empty string when present` };
    }
    if (typeof s.severity !== "string" || !SEVERITY_SET.has(s.severity)) {
      return { ok: false, error: `${at}.severity must be one of ${SUGGESTION_SEVERITIES.join(", ")}` };
    }
    if (!Array.isArray(s.tags) || s.tags.length === 0) {
      return { ok: false, error: `${at}.tags must be a non-empty array` };
    }
    const cleanTags = [];
    for (const tag of s.tags) {
      if (typeof tag !== "string" || !TAG_SET.has(tag)) {
        return { ok: false, error: `${at}.tags contains invalid tag "${String(tag)}"` };
      }
      if (!cleanTags.includes(tag)) cleanTags.push(tag);
    }
    if (typeof s.note !== "string" || !s.note.trim()) {
      return { ok: false, error: `${at}.note must be a non-empty string` };
    }
    if (s.note.length > NOTE_MAX_LEN) {
      return { ok: false, error: `${at}.note exceeds ${NOTE_MAX_LEN} chars (${s.note.length})` };
    }
    suggestions.push({
      target: {
        file: t.file,
        data_path: t.data_path,
        where_seen: t.where_seen,
        line: t.line,
        seen: t.seen,
      },
      ...(s.contract !== undefined ? { contract: s.contract.trim() } : {}),
      severity: s.severity,
      tags: cleanTags,
      note: s.note,
    });
  }

  return {
    ok: true,
    data: {
      version: SUGGESTIONS_VERSION,
      project,
      efiSha: raw.efiSha.trim(),
      judge: raw.judge.trim(),
      createdAt: raw.createdAt.trim(),
      rubric: raw.rubric.map((r) => r.trim()),
      suggestions,
    },
  };
}

function writeAtomicJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    }
  }
  return filePath;
}

export function readSuggestions(project, opts = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(suggestionsPath(project, opts), "utf8"));
    const v = validateSuggestionsFile(raw, { expectedProject: project });
    if (!v.ok) {
      console.warn(`[storybook] ignoring invalid suggestions file for ${project}: ${v.error}`);
      return null;
    }
    return v.data;
  } catch (e) {
    if (e?.code !== "ENOENT") console.warn(`[storybook] could not read suggestions for ${project}: ${e?.message ?? e}`);
    return null;
  }
}

export function writeSuggestions(project, raw, opts = {}) {
  const v = validateSuggestionsFile(raw, { expectedProject: project });
  if (!v.ok) {
    const err = new Error(v.error);
    err.status = 400;
    throw err;
  }
  const filePath = writeAtomicJson(suggestionsPath(project, opts), v.data);
  return { path: filePath, data: v.data };
}

export function readDismissed(project, opts = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(dismissedPath(project, opts), "utf8"));
    if (isPlainObject(raw) && Array.isArray(raw.dismissed)) {
      return [...new Set(raw.dismissed.filter((k) => typeof k === "string" && k.length > 0))];
    }
    return [];
  } catch {
    return [];
  }
}

export function writeDismissed(project, keys, opts = {}) {
  let clean = [...new Set((Array.isArray(keys) ? keys : []).filter((k) => typeof k === "string" && k.length > 0))];
  const cap = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : DISMISSED_MAX;
  if (clean.length > cap) clean = clean.slice(clean.length - cap);
  writeAtomicJson(dismissedPath(project, opts), { version: 1, dismissed: clean });
  return clean;
}

export function updateDismissed(project, key, { undo = false, home, max } = {}) {
  if (typeof key !== "string" || !key.length || key.length > 4096) {
    const err = new Error("key must be a non-empty string");
    err.status = 400;
    throw err;
  }
  const cur = new Set(readDismissed(project, { home }));
  if (undo) cur.delete(key);
  else {
    cur.delete(key);
    cur.add(key);
  }
  return writeDismissed(project, [...cur], { home, max });
}
