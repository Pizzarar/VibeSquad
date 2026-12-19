// Byte-preserving teams.json PATCH serializer (One Chat W2-2 R6, invariant I5 in
// docs/lanes/studio-scheduler/W2_2_REBUILD.md §4). Moved from teams-file.mjs (onechat-w2-2 161eadc4) unchanged except
// for key decoding (below).
//
// CONTRACT (I5). Given `raw` (the registry text as read under the write lock), `curTeams` (the parsed rows the planner
// started from) and `next` (the planned registry object):
//   1. If `raw` parses as a JSON object with exactly ONE top-level key that decodes to "teams" (spelled plainly or with
//      escapes, e.g. "teams"), whose value is an array, and the row count is the same in `raw`, `curTeams` and
//      `next.teams`, then every row of `next.teams` that is unchanged (=== or JSON-equal to curTeams[n]) keeps the exact
//      bytes it had in `raw` (whitespace, key order, string escapes, number spelling). A changed row is written as
//      2-space JSON at row indentation. Every byte outside the teams array is kept when the top-level fields are
//      unchanged; otherwise the top-level fields are serialized canonically around the kept array bytes.
//   2. Otherwise (unparseable text, BOM, duplicated or missing "teams", row count changed, non-string raw) the
//      spliced text is `undefined` and the caller writes the canonical form: JSON.stringify(next, null, 2) + "\n".
//   3. Either way JSON.parse(out) deep-equals `next` (checked: a splice that does not parse back to exactly `next`
//      is dropped for the canonical form). No value outside the spans is interpreted; strings are skipped escape-aware.

/** Canonical whole-file registry text (2-space JSON + trailing newline). */
export function canonicalRegistryText(next) {
  return JSON.stringify(next, null, 2) + "\n";
}

// Decodes the body of a JSON string literal (the bytes between the quotes). `null` when it is not a valid literal.
function decodeKey(body) {
  try { return JSON.parse(`"${body}"`); } catch { return null; }
}

/**
 * Byte spans [start, end) of the elements of the top-level "teams" array in `text` (`.array` = the span of the whole
 * array, brackets included), or null when the text is not a plain JSON object with exactly one such array. Keys are
 * compared decoded, so an escaped spelling of "teams" is the same key JSON.parse sees.
 */
export function teamRowSpans(text) {
  if (typeof text !== "string") return null;
  let i = 0;
  const ws = () => { while (/\s/.test(text[i] ?? "")) i++; };
  const str = () => {
    if (text[i] !== '"') return null;
    const start = ++i;
    while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    if (i >= text.length) return null;
    return text.slice(start, i++);
  };
  const skipValue = () => {
    ws();
    if (text[i] === '"') return str() !== null;
    if (text[i] !== "{" && text[i] !== "[") {
      while (i < text.length && !/[\s,}\]]/.test(text[i])) i++;
      return true;
    }
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === '"') { if (str() === null) return false; continue; }
      if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") depth--;
      i++;
      if (depth === 0) return true;
    }
    return false;
  };
  ws();
  if (text[i++] !== "{") return null;
  let spans = null;
  for (;;) {
    ws();
    if (text[i] === "}") break;
    const rawKey = str();
    if (rawKey === null) return null;
    const key = decodeKey(rawKey);
    if (key === null) return null;
    ws();
    if (text[i++] !== ":") return null;
    ws();
    if (key === "teams") {
      const arrayStart = i;
      if (spans || text[i++] !== "[") return null;
      spans = [];
      for (;;) {
        ws();
        if (text[i] === "]") { spans.array = [arrayStart, ++i]; break; }
        const start = i;
        if (!skipValue()) return null;
        spans.push([start, i]);
        ws();
        if (text[i] === ",") i++;
        else if (text[i] !== "]") return null;
      }
    } else if (!skipValue()) return null;
    ws();
    if (text[i] === ",") i++;
    else if (text[i] !== "}") return null;
  }
  return spans;
}

const withoutTeams = ({ teams: _teams, ...rest }) => rest;
const sameRow = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
const TEAMS_SPLICE_MARK = "\u0000vs-teams-splice\u0000";

/**
 * The bytes a PATCH would write if it kept every untouched team row as written (contract clause 1), or `undefined`
 * when the caller must use the canonical serializer (clause 2). Never throws.
 */
export function spliceTeamRows(raw, curTeams, next) {
  try {
    if (typeof raw !== "string" || raw.startsWith("﻿") || !Array.isArray(next?.teams) || !Array.isArray(curTeams)) {
      return undefined;
    }
    const old = JSON.parse(raw);
    if (!Array.isArray(old?.teams) || old.teams.length !== next.teams.length || curTeams.length !== next.teams.length) {
      return undefined;
    }
    const spans = teamRowSpans(raw);
    if (!spans?.array || spans.length !== next.teams.length) return undefined;
    const [arrayStart, arrayEnd] = spans.array;
    let teamsText = "", at = arrayStart;
    next.teams.forEach((row, n) => {
      if (sameRow(row, curTeams[n])) return;
      const [start, end] = spans[n];
      teamsText += raw.slice(at, start) + JSON.stringify(row, null, 2).replace(/\n/g, "\n    ");
      at = end;
    });
    teamsText += raw.slice(at, arrayEnd);
    let out;
    if (JSON.stringify(withoutTeams(old)) === JSON.stringify(withoutTeams(next))) {
      out = raw.slice(0, arrayStart) + teamsText + raw.slice(arrayEnd);
    } else {
      // Top-level fields changed (e.g. a legacy file gaining default lead-token fields): serialize them canonically
      // and drop the kept array bytes in where "teams" sits in `next`.
      const canonical = canonicalRegistryText({ ...next, teams: TEAMS_SPLICE_MARK });
      const mark = JSON.stringify(TEAMS_SPLICE_MARK);
      if (canonical.indexOf(mark) !== canonical.lastIndexOf(mark)) return undefined;
      out = canonical.replace(mark, () => teamsText);
    }
    // Parse-back guard (clause 3).
    return JSON.stringify(JSON.parse(out)) === JSON.stringify(next) ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Clause 1 when it applies, else the canonical text. */
export function registryPatchText(raw, curTeams, next) {
  return spliceTeamRows(raw, curTeams, next) ?? canonicalRegistryText(next);
}
