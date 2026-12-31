// Storybook owner marks (PLAN_STORYBOOK_V2 V6, storage option A). The owner's OK / Redo / Edit marks go into EFI's
// docs/review/text_review.csv columns status / owner_note / owner_rewrite / reviewed_hash, on an EFI branch
// storybook/review-<YYYY-MM-DD> checked out in a managed worktree (never EFI main, never pushed from here).
// EFI tools/review_pack.py stays the only game-data writer: VS writes the sheet, `--apply` (owner/EFI) writes data/.
//
// The csv contract mirrors review_pack.py (NARR-SHEET): CSV_COLS, STORY_STATUSES, text_hash = sha256(utf8 current_text)
// over the csv_unsafe text, reviewed_hash set only on OWNER-OK (finalize_story clears it on every other status), cells
// written through csv_safe, rows written by Python's csv.writer (QUOTE_MINIMAL, "\n" line ends, UTF-8 BOM). Only the
// rows we mark are re-serialized; every other byte of the file is kept, so a mark never reflows the sheet.
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { currentHeldLock, isFileLockError, withFileLock } from "../file-lock.mjs";
import { runGit, defaultBranch, inspectGitDir } from "./git-read.mjs";

export const SHEET = "docs/review/text_review.csv";
export const REVIEW_DIR = "docs/review";
export const MARK_COLS = ["status", "owner_note", "owner_rewrite", "reviewed_hash"];
export const STORY_STATUSES = ["STORY-TODO", "DRAFT", "NEEDS-REWRITE", "OWNER-OK"];
export const OWNER_MARKS = new Set(["OWNER-OK", "NEEDS-REWRITE"]);
export const ACTIONS = new Set(["ok", "redo", "edit", "clear"]);
export const NOTE_SEP = " | ";
export const MAX_TEXT = 4000;
const MAX_BATCH = 2000;

// ── pure: csv cells ─────────────────────────────────────────────────────────────

/** review_pack csv_safe: a cell starting + - = @ gets a leading apostrophe. */
export const csvSafe = (v) => { const s = String(v ?? ""); return /^[+\-=@]/.test(s) ? `'${s}` : s; };
/** review_pack csv_unsafe. */
export const csvUnsafe = (v) => { const s = String(v ?? ""); return s.length >= 2 && s[0] === "'" && "+-=@".includes(s[1]) ? s.slice(1) : s; };
/** review_pack text_hash over the csv_unsafe text (what finalize_story hashes). */
export const textHash = (s) => createHash("sha256").update(csvUnsafe(s), "utf8").digest("hex");

/** One cell as Python csv.writer QUOTE_MINIMAL writes it (delimiter ",", quotechar '"', lineterminator "\n"). */
export function pyCell(v) {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export const pyRow = (cells) => cells.map(pyCell).join(",");

/**
 * Split csv text into records WITH their byte (char) ranges, so a row can be replaced in place.
 * Returns {bom, header, records:[{cells, start, end}]} where text.slice(start, end) is the record without its line end.
 */
export function splitRecords(text) {
  const src = String(text ?? "");
  const bom = src.startsWith("﻿") ? "﻿" : "";
  const recs = [];
  let i = bom.length, start = i, cells = [], field = "", inQ = false, any = false;
  const endRow = (end) => { cells.push(field); recs.push({ cells, start, end }); cells = []; field = ""; any = false; };
  for (; i < src.length; i++) {
    const c = src[i];
    if (inQ) {
      if (c === '"') { if (src[i + 1] === '"') { field += '"'; i++; } else inQ = false; } else field += c;
      continue;
    }
    if (c === '"' && field === "") { inQ = true; any = true; }
    else if (c === ",") { cells.push(field); field = ""; any = true; }
    else if (c === "\n" || c === "\r") {
      const end = i;
      if (c === "\r" && src[i + 1] === "\n") i++;
      if (any || cells.length) endRow(end); else { field = ""; }
      start = i + 1;
    } else { field += c; any = true; }
  }
  if (any || cells.length || field !== "") endRow(src.length);
  const [head, ...records] = recs;
  return { bom, header: head ? head.cells : [], records };
}

export const toObj = (header, cells) => Object.fromEntries(header.map((h, k) => [h, cells[k] ?? ""]));

// ── pure: row identity (the same rules review_pack carries marks by) ────────────

/**
 * Identity of a sheet row. Data rows: (file, data_path), stable across a text edit. Code rows (gd/tscn): (file, where_seen,
 * text), because their line moves when code above them changes; the line only breaks a tie.
 */
/** data_path as one canonical string: the sheet holds Python json.dumps (", " separators), a client may send JSON.stringify. */
export function normDataPath(dp) {
  const s = String(dp ?? "").trim();
  if (!s) return "";
  try { return JSON.stringify(JSON.parse(s)); } catch { return s; }
}

export function rowKey(r) {
  const file = String(r?.file ?? "");
  const dp = normDataPath(r?.data_path);
  return dp ? `d\u0000${file}\u0000${dp}` : `t\u0000${file}\u0000${String(r?.where_seen ?? "")}\u0000${csvUnsafe(r?.current_text ?? r?.seen ?? "")}`;
}

/** Index of the record a target names, or {error}. A target is {file, data_path, where_seen, line, seen}. */
export function findRecord(header, records, target) {
  const want = rowKey({ ...target, current_text: target.seen });
  const hits = [];
  for (let k = 0; k < records.length; k++) if (rowKey(toObj(header, records[k].cells)) === want) hits.push(k);
  if (target.data_path || hits.length <= 1) {
    if (hits.length === 1) return { index: hits[0] };
    if (!hits.length) return { error: "not-found" };
    return { error: "ambiguous" };
  }
  const li = header.indexOf("line");
  const same = hits.filter((k) => String(records[k].cells[li]) === String(target.line ?? ""));
  return same.length === 1 ? { index: same[0] } : { error: "ambiguous" };
}

/** owner_note split into the row's own note and its per-contract segments ("contract:<id>: <note>"). */
export function parseNote(note) {
  const own = [], contracts = new Map();
  for (const seg of String(note ?? "").split(NOTE_SEP)) {
    const s = seg.trim();
    if (!s) continue;
    const m = /^contract:([^:\s]+):\s*(.*)$/s.exec(s);
    if (m) contracts.set(m[1], m[2]); else own.push(s);
  }
  return { own: own.join(NOTE_SEP), contracts };
}
export function joinNote({ own, contracts }) {
  return [own, ...[...contracts].map(([id, n]) => `contract:${id}: ${n}`)].filter((s) => s && s.trim()).join(NOTE_SEP);
}

const clean = (s) => String(s ?? "").replace(/\r\n?/g, "\n").trim().slice(0, MAX_TEXT);

/**
 * Apply one mark to a row object (csv cells, already csv_safe'd as stored). Returns the new row object.
 *   ok    -> OWNER-OK, reviewed_hash = text_hash(current_text). A typed/drafted owner_rewrite stays (OK approves it).
 *            ok / edit on a NEEDS-REWRITE row with open contract:<id> notes keep NEEDS-REWRITE (no reviewed_hash).
 *   redo  -> NEEDS-REWRITE + note (row note replaced; contract:<id> segments kept). With contract: only that segment.
 *   edit  -> owner_rewrite = text, OWNER-OK, reviewed_hash. Text equal to the current text keeps the current text: any
 *            drafted/earlier owner_rewrite is cleared, so `review_pack --apply` cannot write a rewrite the owner discarded.
 *            Refused with a contract: a contract preview never writes the shared template's owner_rewrite.
 *   clear -> the row's mark columns as they stand in `base` (the sheet before this review chain), else defaults.
 */
export function markRow(row, { action, note, text, contract, base } = {}) {
  const r = { ...row };
  const cur = csvUnsafe(r.current_text);
  if (action === "clear") {
    for (const c of MARK_COLS) r[c] = base ? base[c] ?? "" : "";
    if (!base) r.status = "STORY-TODO";
    return r;
  }
  if (action === "ok" || action === "edit") {
    // A contract row is a rendered preview of this ONE shared template row: an owner_rewrite here would replace the
    // template for every contract of that type. Per-contract wording goes in a contract:<id> note (action redo).
    if (action === "edit" && contract) throw new MarkError("edit on a contract preview would rewrite the shared template for every contract; send a contract note (redo) instead");
    if (action === "edit") {
      const t = clean(text);
      if (!t) throw new MarkError("edit needs text");
      r.owner_rewrite = t === cur ? "" : csvSafe(t);
    }
    const parsed = parseNote(csvUnsafe(r.owner_note));
    if (action === "ok" && contract) {
      const n = clean(note);
      if (n) parsed.contracts.set(String(contract), n.replace(/\s*\|\s*/g, "; "));
      else parsed.contracts.delete(String(contract));
      r.owner_note = csvSafe(joinNote(parsed));
    }
    // Never clobber NEEDS-REWRITE to OWNER-OK while a contract on this shared template still has an open note: not from
    // another contract's OK, and not from OK / Edit on the template row itself (an Edit's owner_rewrite is still stored).
    if (r.status === "NEEDS-REWRITE" && parsed.contracts.size > 0) {
      r.reviewed_hash = "";
      return r;
    }
    r.status = "OWNER-OK";
    r.reviewed_hash = textHash(cur);
    return r;
  }
  if (action === "redo") {
    const n = clean(note);
    if (!n) throw new MarkError("redo needs a note");
    const parsed = parseNote(csvUnsafe(r.owner_note));
    if (contract) parsed.contracts.set(String(contract), n.replace(/\s*\|\s*/g, "; ")); else parsed.own = n.replace(/\s*\|\s*/g, "; ");
    r.owner_note = csvSafe(joinNote(parsed));
    r.status = "NEEDS-REWRITE";
    r.reviewed_hash = "";
    return r;
  }
  throw new MarkError(`unknown action ${action}`);
}

export class MarkError extends Error {
  constructor(m, status = 400, details = null) {
    super(m);
    this.name = "MarkError";
    this.status = status;
    if (details) this.details = details;
  }
}

/**
 * Apply a batch of marks to the sheet text. Each mark: {target:{file,data_path,where_seen,line,seen}, action, note?, text?,
 * contract?}. A mark whose row text no longer hashes to what the owner saw (`seen`) is refused as stale, per mark.
 * baseText (optional): the committed sheet, read for `clear`. Returns {text, results:[{ok, error?, status?, key?}], changed}.
 */
export function applyMarks(text, marks, { baseText = null } = {}) {
  const { header, records } = splitRecords(text);
  for (const c of ["current_text", "file", "data_path", ...MARK_COLS]) if (!header.includes(c)) throw new MarkError(`${SHEET} has no ${c} column; update EFI review_pack first`, 409);
  let base = null;
  const replace = new Map(); // record index -> new cells
  const results = [];
  for (const m of marks) {
    try {
      if (!m || typeof m !== "object" || !ACTIONS.has(m.action)) throw new MarkError("bad mark");
      const t = m.target ?? {};
      if (typeof t.file !== "string" || !t.file || typeof t.seen !== "string") throw new MarkError("target needs file and seen");
      const hit = findRecord(header, records, t);
      if (hit.error) { results.push({ ok: false, error: hit.error === "not-found" ? "stale: row not in the sheet (text or key changed)" : "ambiguous row" }); continue; }
      const rec = records[hit.index];
      const cells = replace.get(hit.index) ?? rec.cells;
      const row = toObj(header, cells);
      if (textHash(row.current_text) !== textHash(t.seen)) { results.push({ ok: false, error: "stale: the row's text changed since you saw it" }); continue; }
      let baseRow = null;
      if (m.action === "clear") {
        base ??= baseText == null ? { header, records: [] } : splitRecords(baseText);
        const bh = findRecord(base.header, base.records, t);
        baseRow = bh.error ? null : toObj(base.header, base.records[bh.index].cells);
      }
      const next = markRow(row, { action: m.action, note: m.note, text: m.text, contract: m.contract, base: baseRow });
      replace.set(hit.index, header.map((h) => next[h] ?? ""));
      results.push({ ok: true, status: next.status, key: rowKey(next) });
    } catch (e) {
      results.push({ ok: false, error: e instanceof MarkError ? e.message : String(e?.message ?? e) });
    }
  }
  if (!replace.size) return { text, results, changed: 0 };
  let out = "", at = 0;
  const idx = [...replace.keys()].sort((a, b) => a - b);
  for (const k of idx) {
    const rec = records[k];
    out += text.slice(at, rec.start) + pyRow(replace.get(k));
    at = rec.end;
  }
  out += text.slice(at);
  return { text: out, results, changed: idx.length };
}

/** Canonical mark signature for comparing whether a row carries owner mark changes (ignores line moves and text churn). */
export function markSignature(row) {
  const status = String(row?.status ?? "").trim();
  const parsed = parseNote(csvUnsafe(row?.owner_note));
  const contracts = Object.fromEntries(
    [...parsed.contracts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const rewrite = csvUnsafe(row?.owner_rewrite);
  return JSON.stringify({ status, note: parsed.own, rewrite, contracts });
}

function indexSheetRows(text) {
  const byKey = new Map();
  const counts = new Map();
  const byId = new Map();
  if (text == null) return { byKey, counts, byId, header: [], records: [] };
  const { header, records } = splitRecords(text);
  for (const rec of records) {
    const r = toObj(header, rec.cells);
    const k = rowKey(r);
    counts.set(k, (counts.get(k) ?? 0) + 1);
    if (!byKey.has(k)) byKey.set(k, r);
    const id = String(r.id ?? "").trim();
    if (id) {
      const list = byId.get(id) ?? [];
      list.push(r);
      byId.set(id, list);
    }
  }
  return { byKey, counts, byId, header, records };
}

function isMarkedRow(r) {
  const st = String(r?.status ?? "").trim();
  if (OWNER_MARKS.has(st)) return true;
  return parseNote(csvUnsafe(r?.owner_note)).contracts.size > 0;
}

/**
 * Pure comparison of marks on `revSheet` against `baseSheet` (merge-base) and `mainSheet` (origin/<default>).
 * Classifies every mark added/changed on the review branch as:
 *   - carryMarks: exact rowKey match in mainSheet with identical textHash(current_text)
 *   - staleMarks: text changed, row missing, moved, or ambiguous in mainSheet (never dropped silently or overwritten)
 *   - alreadyInMain: count of marks whose identical mark + textHash already exists in mainSheet
 */
export function analyzeReviewMarks(baseSheet, revSheet, mainSheet) {
  if (revSheet == null) return { openCount: 0, carryMarks: [], staleMarks: [], alreadyInMain: 0 };
  if (baseSheet != null && revSheet === baseSheet) {
    return { openCount: 0, carryMarks: [], staleMarks: [], alreadyInMain: 0 };
  }
  const baseIdx = indexSheetRows(baseSheet);
  const revIdx = indexSheetRows(revSheet);
  const mainIdx = mainSheet != null ? indexSheetRows(mainSheet) : null;
  const carryMarks = [];
  const staleMarks = [];
  let alreadyInMain = 0;

  for (const rec of revIdx.records) {
    const r = toObj(revIdx.header, rec.cells);
    if (!isMarkedRow(r)) continue;
    const k = rowKey(r);
    const sig = markSignature(r);
    const b = baseIdx.byKey.get(k);
    if (b && markSignature(b) === sig) continue;

    const revHash = textHash(r.current_text);
    const parsed = parseNote(csvUnsafe(r.owner_note));
    const baseStale = {
      key: k,
      id: String(r.id ?? "").trim(),
      file: String(r.file ?? ""),
      line: String(r.line ?? ""),
      data_path: String(r.data_path ?? ""),
      where_seen: String(r.where_seen ?? ""),
      status: String(r.status ?? "").trim(),
      note: parsed.own,
      contracts: Object.fromEntries(parsed.contracts),
      rewrite: csvUnsafe(r.owner_rewrite),
      oldText: csvUnsafe(r.current_text),
    };

    if (!mainIdx) {
      carryMarks.push({
        key: k,
        id: baseStale.id,
        file: baseStale.file,
        line: baseStale.line,
        data_path: baseStale.data_path,
        where_seen: baseStale.where_seen,
        revHash,
        mark: {
          status: r.status ?? "",
          owner_note: r.owner_note ?? "",
          owner_rewrite: r.owner_rewrite ?? "",
          reviewed_hash: r.reviewed_hash ?? "",
        },
      });
      continue;
    }

    const matchCount = mainIdx.counts.get(k) ?? 0;
    if (matchCount > 1) {
      staleMarks.push({ ...baseStale, newText: null, reason: "ambiguous" });
      continue;
    }
    const m = mainIdx.byKey.get(k);
    if (m) {
      if (textHash(m.current_text) === revHash) {
        if (markSignature(m) === sig) {
          alreadyInMain++;
        } else {
          carryMarks.push({
            key: k,
            id: baseStale.id,
            file: baseStale.file,
            line: baseStale.line,
            data_path: baseStale.data_path,
            where_seen: baseStale.where_seen,
            revHash,
            mark: {
              status: r.status ?? "",
              owner_note: r.owner_note ?? "",
              owner_rewrite: r.owner_rewrite ?? "",
              reviewed_hash: r.reviewed_hash ?? "",
            },
          });
        }
      } else {
        staleMarks.push({ ...baseStale, newText: csvUnsafe(m.current_text), reason: "text-changed" });
      }
      continue;
    }

    const id = baseStale.id;
    const alt = id ? mainIdx.byId.get(id) : null;
    if (alt && alt.length === 1) {
      staleMarks.push({ ...baseStale, newText: csvUnsafe(alt[0].current_text), reason: "text-changed" });
    } else {
      staleMarks.push({ ...baseStale, newText: null, reason: "row-missing" });
    }
  }

  return { openCount: carryMarks.length + staleMarks.length, carryMarks, staleMarks, alreadyInMain };
}

/**
 * Copy verified `carryMarks` onto `sheetText` in place (only rows whose current_text still hashes to `revHash`).
 * Returns `{ text, appliedCount, skipped }` where `skipped` lists any marks whose row changed or vanished since inspection.
 */
export function applyCarriedMarks(sheetText, carryMarks) {
  if (!Array.isArray(carryMarks) || !carryMarks.length) {
    return { text: sheetText, appliedCount: 0, skipped: [] };
  }
  const { header, records } = splitRecords(sheetText);
  for (const c of ["current_text", "file", "data_path", ...MARK_COLS]) {
    if (!header.includes(c)) throw new MarkError(`${SHEET} has no ${c} column; update EFI review_pack first`, 409);
  }
  const byKey = new Map();
  const counts = new Map();
  for (let i = 0; i < records.length; i++) {
    const k = rowKey(toObj(header, records[i].cells));
    counts.set(k, (counts.get(k) ?? 0) + 1);
    if (!byKey.has(k)) byKey.set(k, i);
  }
  const replace = new Map();
  const skipped = [];
  for (const cm of carryMarks) {
    const k = cm.key;
    const parsedNote = parseNote(csvUnsafe(cm.mark?.owner_note));
    const asStale = (reason, newText = null) => ({
      key: k,
      id: cm.id ?? "",
      file: cm.file ?? "",
      line: cm.line ?? "",
      data_path: cm.data_path ?? "",
      where_seen: cm.where_seen ?? "",
      status: String(cm.mark?.status ?? "").trim(),
      note: parsedNote.own,
      contracts: Object.fromEntries(parsedNote.contracts),
      rewrite: csvUnsafe(cm.mark?.owner_rewrite),
      oldText: null,
      newText,
      reason,
    });
    const cnt = counts.get(k) ?? 0;
    if (cnt === 0) { skipped.push(asStale("row-missing")); continue; }
    if (cnt > 1) { skipped.push(asStale("ambiguous")); continue; }
    const idx = byKey.get(k);
    const row = toObj(header, replace.get(idx) ?? records[idx].cells);
    if (textHash(row.current_text) !== cm.revHash) {
      skipped.push(asStale("text-changed", csvUnsafe(row.current_text)));
      continue;
    }
    const next = { ...row };
    for (const c of MARK_COLS) next[c] = cm.mark?.[c] ?? "";
    replace.set(idx, header.map((h) => next[h] ?? ""));
  }
  if (!replace.size) return { text: sheetText, appliedCount: 0, skipped };
  let out = "", at = 0;
  const idxs = [...replace.keys()].sort((a, b) => a - b);
  for (const idx of idxs) {
    const rec = records[idx];
    out += sheetText.slice(at, rec.start) + pyRow(replace.get(idx));
    at = rec.end;
  }
  out += sheetText.slice(at);
  return { text: out, appliedCount: idxs.length, skipped };
}

/** The owner's marks in a sheet: rows with OWNER-OK / NEEDS-REWRITE, or a contract:<id> note. */
export function listMarks(text) {
  const { header, records } = splitRecords(text);
  const out = [];
  for (const rec of records) {
    const r = toObj(header, rec.cells);
    const st = String(r.status ?? "").trim();
    const note = csvUnsafe(r.owner_note);
    const parsed = parseNote(note);
    if (!OWNER_MARKS.has(st) && !parsed.contracts.size) continue;
    out.push({
      key: rowKey(r), file: r.file, line: r.line, data_path: r.data_path, where_seen: r.where_seen,
      status: st, note: parsed.own, contracts: Object.fromEntries(parsed.contracts), rewrite: csvUnsafe(r.owner_rewrite),
      text: csvUnsafe(r.current_text), hashOk: st !== "OWNER-OK" || r.reviewed_hash === textHash(r.current_text),
    });
  }
  return out;
}

// ── io: the EFI review branch + worktree ─────────────────────────────────────────

/** storybook/review-<UTC date>. */
export const reviewBranch = (now = new Date()) => `storybook/review-${new Date(now).toISOString().slice(0, 10)}`;

export const git = async (cwd, args, o) => {
  const r = await runGit(cwd, args, o);
  if (!r.ok) throw new MarkError(`git ${args[0]} failed: ${(r.err || r.out).trim().split("\n").slice(-2).join(" ").slice(0, 240)}`, 500);
  return r.out.trim();
};

const PYTHON_ENV_ALLOWLIST = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "COMSPEC",
  "WINDIR",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
]);

const SAFE_PYTHON_ENV = Object.freeze({
  PYTHONNOUSERSITE: "1",
  PYTHONDONTWRITEBYTECODE: "1",
  PYTHONIOENCODING: "utf-8",
  PYTHONUTF8: "1",
});

export function buildSafePythonEnv(sourceEnv = process.env) {
  const out = {};
  if (sourceEnv && typeof sourceEnv === "object") {
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (value === undefined) continue;
      if (PYTHON_ENV_ALLOWLIST.has(key.toUpperCase())) out[key] = value;
    }
  }
  return { ...out, ...SAFE_PYTHON_ENV };
}

function runPython(cwd, args, { pythons = ["python3", "python"], timeoutMs = 120_000 } = {}) {
  const env = buildSafePythonEnv(process.env);
  return new Promise((resolve) => {
    const tryAt = (k) => {
      if (k >= pythons.length) return resolve({ ok: false, missing: true, out: "", code: null });
      execFile(pythons[k], args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
        if (err && err.code === "ENOENT") return tryAt(k + 1);
        resolve({ ok: !err, code: err ? (typeof err.code === "number" ? err.code : null) : 0, out: String(stdout ?? "") + String(stderr ?? "") });
      });
    };
    tryAt(0);
  });
}

/** review_pack --check / --write in the worktree. {ok, missing, code, out}. */
export const reviewPack = (wt, mode, o) => fs.existsSync(path.join(wt, "tools/review_pack.py"))
  ? runPython(wt, ["tools/review_pack.py", mode], o)
  : Promise.resolve({ ok: false, missing: true, out: "", code: null });

const sessions = new Map(); // lockKey(repo) -> {chain: Promise, timer, autoError}
/** One lock per repo however its path is spelled (trailing slash, relative, ..). */
export const lockKey = (repo) => path.resolve(String(repo));
/** Serialize every write to one repo's review worktree. */
export function locked(repo, fn) {
  const k = lockKey(repo);
  const s = sessions.get(k) ?? { chain: Promise.resolve(), timer: null, autoError: null };
  sessions.set(k, s);
  const run = s.chain.then(fn, fn);
  s.chain = run.catch(() => {});
  return run;
}

async function reviewBranches(repo) {
  const r = await runGit(repo, ["for-each-ref", "--sort=-refname", "--format=%(refname:short)", "refs/heads/storybook/review-*"]);
  if (!r.ok) throw new MarkError(UNKNOWN_BRANCH_MSG, 503);
  return r.out.split("\n").map((x) => x.trim()).filter(Boolean);
}
const samePath = (a, b) => {
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  const norm = (p) => (process.platform === "win32" ? real(p).toLowerCase() : real(p));
  return norm(a) === norm(b);
};
const sameReal = (a, b) => (process.platform === "win32" ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);

function isRefClashError(msg) {
  return /cannot lock ref|cannot create 'refs\/|'refs\/[^']+' exists|branch named '[^']+' already exists|already checked out at|already used by worktree|file exists|directory not empty/i.test(String(msg ?? ""));
}

function assertNotSymlinkFile(filePath, message) {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) throw new MarkError(message, 403);
}

function assertNoSymlinkPath(baseDir, relParts, label) {
  for (let i = 0; i < relParts.length; i++) {
    const cur = path.join(baseDir, ...relParts.slice(0, i + 1));
    const isLast = i === relParts.length - 1;
    assertNotSymlinkFile(`${cur}.lock`, `Repository ${label} lock file is a symlink or invalid`);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new MarkError(`Repository ${label} path contains a symlink and cannot be written safely`, 403);
    }
    if (st.isDirectory()) {
      if (!sameReal(fs.realpathSync.native(cur), cur)) {
        throw new MarkError(`Repository ${label} directory escapes the repository`, 403);
      }
      continue;
    }
    if (!st.isFile()) {
      throw new MarkError(`Repository ${label} path contains an invalid entry`, 403);
    }
    // A regular file at an intermediate segment (e.g. refs/heads/storybook) cannot redirect writes;
    // let the ref-clash handler return 409 for it.
    if (!isLast) break;
  }
}

function assertNoSymlinkDirEntries(dirPath, label) {
  for (const name of fs.readdirSync(dirPath)) {
    const entryPath = path.join(dirPath, name);
    const entrySt = fs.lstatSync(entryPath, { throwIfNoEntry: false });
    if (!entrySt) continue;
    if (entrySt.isSymbolicLink()) {
      throw new MarkError(`Repository ${label} contains a symlink and cannot be written safely`, 403);
    }
    if (entrySt.isDirectory() && !sameReal(fs.realpathSync.native(entryPath), entryPath)) {
      throw new MarkError(`Repository ${label} subdirectory escapes the repository`, 403);
    }
  }
}

/**
 * Verify that gitDir, commonDir, objects/, packed-refs, logs/, worktrees/, and target ref path components
 * under refs/ and logs/ do not traverse symlinks (and refuse objects/info alternates).
 */
export function assertNoGitRedirections(gitDirReal, commonDirReal, branchName = null) {
  const dirs = sameReal(gitDirReal, commonDirReal) ? [commonDirReal] : [commonDirReal, gitDirReal];
  for (const dir of dirs) {
    const dirSt = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory() || !sameReal(fs.realpathSync.native(dir), dir)) {
      throw new MarkError("Repository git directory escapes the repository", 403);
    }
    const objectsPath = path.join(dir, "objects");
    const objSt = fs.lstatSync(objectsPath, { throwIfNoEntry: false });
    if (objSt) {
      if (objSt.isSymbolicLink() || !objSt.isDirectory() || !sameReal(fs.realpathSync.native(objectsPath), objectsPath)) {
        throw new MarkError("Repository objects directory escapes the repository", 403);
      }
      assertNoSymlinkDirEntries(objectsPath, "objects directory");
      const objPackPath = path.join(objectsPath, "pack");
      const objPackSt = fs.lstatSync(objPackPath, { throwIfNoEntry: false });
      if (objPackSt) {
        if (objPackSt.isSymbolicLink() || !objPackSt.isDirectory() || !sameReal(fs.realpathSync.native(objPackPath), objPackPath)) {
          throw new MarkError("Repository objects/pack directory escapes the repository", 403);
        }
        assertNoSymlinkDirEntries(objPackPath, "objects/pack directory");
      }
      const objInfoPath = path.join(objectsPath, "info");
      const objInfoSt = fs.lstatSync(objInfoPath, { throwIfNoEntry: false });
      if (objInfoSt) {
        if (objInfoSt.isSymbolicLink() || !objInfoSt.isDirectory() || !sameReal(fs.realpathSync.native(objInfoPath), objInfoPath)) {
          throw new MarkError("Repository objects/info directory escapes the repository", 403);
        }
        assertNoSymlinkDirEntries(objInfoPath, "objects/info directory");
        if (
          fs.lstatSync(path.join(objInfoPath, "alternates"), { throwIfNoEntry: false }) ||
          fs.lstatSync(path.join(objInfoPath, "http-alternates"), { throwIfNoEntry: false })
        ) {
          throw new MarkError("Repository object alternates are not allowed", 403);
        }
      }
    }
    const infoPath = path.join(dir, "info");
    const infoSt = fs.lstatSync(infoPath, { throwIfNoEntry: false });
    if (infoSt && (infoSt.isSymbolicLink() || !infoSt.isDirectory() || !sameReal(fs.realpathSync.native(infoPath), infoPath))) {
      throw new MarkError("Repository info directory is not allowed", 403);
    }
    const shallowSt = fs.lstatSync(path.join(dir, "shallow"), { throwIfNoEntry: false });
    if (shallowSt?.isSymbolicLink()) throw new MarkError("Repository shallow file symlink is not allowed", 403);
    assertNotSymlinkFile(path.join(dir, "packed-refs"), "Repository packed-refs file is a symlink or invalid");
    assertNotSymlinkFile(path.join(dir, "packed-refs.lock"), "Repository packed-refs lock file is a symlink or invalid");
    assertNotSymlinkFile(path.join(dir, "HEAD"), "Repository HEAD file is a symlink or invalid");
    assertNotSymlinkFile(path.join(dir, "HEAD.lock"), "Repository HEAD lock file is a symlink or invalid");
    assertNotSymlinkFile(path.join(dir, "index"), "Repository index file is a symlink or invalid");
    assertNotSymlinkFile(path.join(dir, "index.lock"), "Repository index lock file is a symlink or invalid");
    const refsPath = path.join(dir, "refs");
    const refsSt = fs.lstatSync(refsPath, { throwIfNoEntry: false });
    if (refsSt && (refsSt.isSymbolicLink() || !refsSt.isDirectory() || !sameReal(fs.realpathSync.native(refsPath), refsPath))) {
      throw new MarkError("Repository refs directory is a symlink or invalid", 403);
    }
    const logsPath = path.join(dir, "logs");
    const logsSt = fs.lstatSync(logsPath, { throwIfNoEntry: false });
    if (logsSt && (logsSt.isSymbolicLink() || !logsSt.isDirectory() || !sameReal(fs.realpathSync.native(logsPath), logsPath))) {
      throw new MarkError("Repository logs directory is a symlink or invalid", 403);
    }
    assertNotSymlinkFile(path.join(logsPath, "HEAD"), "Repository logs/HEAD file is a symlink or invalid");
    assertNotSymlinkFile(path.join(logsPath, "HEAD.lock"), "Repository logs/HEAD lock file is a symlink or invalid");
    const reftablePath = path.join(dir, "reftable");
    const reftableSt = fs.lstatSync(reftablePath, { throwIfNoEntry: false });
    if (reftableSt) {
      if (reftableSt.isSymbolicLink() || !reftableSt.isDirectory() || !sameReal(fs.realpathSync.native(reftablePath), reftablePath)) {
        throw new MarkError("Repository reftable directory is not allowed", 403);
      }
      assertNoSymlinkDirEntries(reftablePath, "reftable directory");
    }
  }
  const worktreesDir = path.join(commonDirReal, "worktrees");
  const wtDirSt = fs.lstatSync(worktreesDir, { throwIfNoEntry: false });
  if (wtDirSt && (wtDirSt.isSymbolicLink() || !wtDirSt.isDirectory() || !sameReal(fs.realpathSync.native(worktreesDir), worktreesDir))) {
    throw new MarkError("Repository worktrees directory is a symlink or invalid", 403);
  }
  const refParts = branchName
    ? (branchName.startsWith("refs/") ? branchName.split("/").filter(Boolean) : ["refs", "heads", ...branchName.split("/").filter(Boolean)])
    : ["refs", "heads"];
  assertNoSymlinkPath(commonDirReal, refParts, "refs");
  assertNoSymlinkPath(commonDirReal, ["logs", ...refParts], "logs");
}

export function assertSafeRepo(repo, { allowedGitRoots = null, expectedCommonDir = null } = {}) {
  const info = inspectGitDir(repo, { allowedRoots: allowedGitRoots, expectedCommonDir });
  if (!info.ok) throw new MarkError(info.reason, info.status);
  return info;
}

/** Reject non-'files' git ref storage formats (e.g. reftable), matching darkroom-apply.mjs. */
export async function assertSupportedRefFormat(repo) {
  const r = await runGit(repo, ["rev-parse", "--show-ref-format"]);
  let refFormat = "files";
  if (r.ok) {
    const raw = r.out.trim().toLowerCase();
    // Git < 2.45 echoes unknown flags literally with exit 0 and only supports "files".
    if (raw && raw !== "--show-ref-format") refFormat = raw;
  } else {
    const msg = String(r.err || r.out || "");
    if (!/unknown option|ambiguous argument.*--show-ref-format|usage:/i.test(msg)) {
      throw new MarkError(`git rev-parse failed: ${tail(msg)}`, 500);
    }
  }
  if (refFormat !== "files") {
    throw new MarkError(`Unsupported git ref storage format '${refFormat}'; only 'files' is supported`, 400);
  }
}

async function addWorktree(repo, dest, branch, startRef) {
  const claim = reserveWorktreeFolder(dest);
  const args = startRef
    ? ["worktree", "add", "-b", branch, dest, startRef]
    : ["worktree", "add", dest, branch];
  try {
    const r = await runGit(repo, args);
    if (r.ok) return;
    const raw = `${r.err || ""}\n${r.out || ""}`;
    if (isRefClashError(raw)) {
      throw new MarkError(`Cannot create review branch ${branch} because a conflicting branch or ref already exists.`, 409);
    }
    throw new MarkError(`git worktree failed: ${tail(r.err || r.out)}`, 500);
  } catch (err) {
    try {
      const current = fs.lstatSync(dest, { bigint: true, throwIfNoEntry: false });
      if (current?.isDirectory() && current.dev === claim.dev && current.ino === claim.ino && current.birthtimeNs === claim.birthtimeNs) {
        // A non-recursive removal also protects files added after the claim.
        fs.rmdirSync(dest);
      }
    } catch {
      // Git may have already removed the claim or left files. Keep the original error.
    }
    throw err;
  }
}
/**
 * The linked worktree that has branch `b` checked out, or null. Never the main checkout: git lists the main worktree
 * first, and a review branch checked out there (or in `repo` itself) is refused with a 409 rather than written into.
 */
async function worktreeSnapshot(repo) {
  const r = await runGit(repo, ["worktree", "list", "--porcelain"]);
  if (!r.ok) throw new MarkError(UNKNOWN_BRANCH_MSG, 503);
  const map = new Map();
  const paths = [];
  let p = null, first = true, isMain = false;
  for (const line of r.out.split("\n")) {
    if (line.startsWith("worktree ")) {
      p = line.slice(9);
      paths.push(p);
      isMain = first || samePath(p, repo);
      first = false;
    } else if (line.startsWith("branch refs/heads/") && p) {
      const b = line.slice("branch refs/heads/".length);
      if (isMain) {
        map.set(b, { error: new MarkError(`${b} is checked out in the project's main checkout; Storybook only writes marks in a linked review worktree. Switch the main checkout back to its own branch, then retry.`, 409) });
      } else {
        map.set(b, p);
      }
    }
  }
  return { map, paths };
}

async function worktreeMap(repo) {
  return (await worktreeSnapshot(repo)).map;
}

function lookupWorktree(wtMap, b) {
  const v = wtMap.get(b);
  if (!v) return null;
  if (typeof v === "object" && v.error) throw v.error;
  return v;
}

export async function worktreeFor(repo, b) {
  return lookupWorktree(await worktreeMap(repo), b);
}

async function resolveMainRef(repo) {
  const def = await defaultBranch(repo);
  const remote = `origin/${def}`;
  if ((await runGit(repo, ["rev-parse", "--verify", "--quiet", `${remote}^{commit}`])).ok) return remote;
  if ((await runGit(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${def}^{commit}`])).ok) return def;
  return remote;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function todayReviewBranches(repo, now, allBranches = null) {
  const base = reviewBranch(now);
  const all = allBranches ?? await reviewBranches(repo);
  const re = new RegExp(`^${escapeRe(base)}(?:-r(\\d+))?$`);
  const existing = all
    .filter((b) => re.test(b))
    .sort((a, b) => Number(re.exec(b)?.[1] ?? 1) - Number(re.exec(a)?.[1] ?? 1));
  return { base, existing };
}

function nextTodayBranchName(base, existing, makeDest, stopAt) {
  if (!existing.length && (!makeDest || !fs.lstatSync(makeDest(base), { throwIfNoEntry: false }) || stopAt?.(makeDest(base)))) return base;
  const re = new RegExp(`^${escapeRe(base)}(?:-r(\\d+))?$`);
  let maxN = 1;
  for (const b of existing) {
    const n = Number(re.exec(b)?.[1] ?? 1);
    if (n > maxN) maxN = n;
  }
  const occupied = new Set();
  for (let next = maxN + 1; Number.isSafeInteger(next); next++) {
    const branch = base + "-r" + String(next).padStart(2, "0");
    if (!makeDest) return branch;
    const dest = makeDest(branch);
    if (!fs.lstatSync(dest, { throwIfNoEntry: false }) || stopAt?.(dest)) return branch;
    if (occupied.has(dest)) break;
    occupied.add(dest);
  }
  throw new MarkError("Could not find a free folder for a new review branch.", 409);
}

// Git accepts an existing empty destination. Claim it before asking Git to populate it.
function reserveWorktreeFolder(dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.mkdirSync(dest);
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    throw new MarkError("A folder appeared where the new review branch would go. Try saving again.", 409);
  }
  return fs.lstatSync(dest, { bigint: true });
}

const UNKNOWN_BRANCH_MSG = "Could not check your review branch right now. Nothing was changed; try again.";
const DETERMINISTIC_BRANCH_ERR_RE = /bad object|missing (?:blob|tree|commit|tag|object)|unable to read (?:tree|blob|commit|tag|object|[0-9a-f]{7,64})|not a valid object name|invalid object|unknown revision|ambiguous argument|corrupt|is empty|does not point to a commit|bad tree object|bad commit|failed to parse|no merge base/i;
const TRANSIENT_GIT_ERR_RE = /cannot lock|unable to create|permission denied|out of memory|cannot allocate memory|resource temporarily unavailable|input\/output error|too many open files|killed|timed out|maxbuffer/i;

function isTransientGitResult(r) {
  if (!r) return true;
  if (r.ok) return false;
  if (r.code === null || r.code === undefined) return true;
  if (TRANSIENT_GIT_ERR_RE.test(r.err || "")) return true;
  return false;
}

function isDeterministicBranchError(r, { allowExit1 = false } = {}) {
  if (!r || r.ok) return false;
  if (isTransientGitResult(r)) return false;
  if (allowExit1 && r.code === 1) return true;
  if (r.code === 128 && DETERMINISTIC_BRANCH_ERR_RE.test(r.err || "")) return true;
  return false;
}

function isTodayBranch(branch, todayBase) {
  if (!branch || !todayBase) return false;
  const re = new RegExp(`^${escapeRe(todayBase)}(?:-r(\\d+))?$`);
  return re.test(branch);
}

function branchSkipWarning(branch, reason, { isToday = false, pendingPath = null } = {}) {
  const label = isToday ? "review branch" : "old review branch";
  const why = reason === "unrelated-history"
    ? "it has unrelated history"
    : reason === "missing-object"
      ? "git could not read one of its saved objects"
      : "git could not check it";
  const notesPart = "Its notes and applied lines are not shown here.";
  if (pendingPath) {
    return `Skipped ${label} ${branch} because ${why}. ${notesPart} Unsaved edits are still in ${pendingPath} and are not shown here.`;
  }
  return `Skipped ${label} ${branch} because ${why}. ${notesPart}`;
}

function pushUniqueWarning(list, msg) {
  if (list && msg && !list.includes(msg)) list.push(msg);
}

function isMissingPathGitError(res) {
  return Boolean(res && !res.ok && res.code === 128 && /does not exist in|exists on disk, but not in/i.test(res.err || ""));
}

async function readSheetAtRefChecked(repo, ref) {
  if (!ref) return { ok: true, text: null };
  const r = await runGit(repo, ["show", `${ref}:${SHEET}`]);
  if (r.ok) return { ok: true, text: r.out };
  if (isMissingPathGitError(r)) return { ok: true, text: null };
  return { ok: false, err: r.err || `git show failed (${r.code ?? "error"})`, result: r };
}

async function readBlobShaChecked(repo, ref, file) {
  const r = await runGit(repo, ["rev-parse", "--verify", "--quiet", `${ref}:${file}`]);
  if (r.ok) return { ok: true, sha: r.out.trim() };
  if (r.code === 1) return { ok: true, sha: "" };
  return { ok: false, sha: "", err: r.err || `git rev-parse failed (${r.code ?? "error"})`, result: r };
}

async function readSheetAtRef(repo, ref) {
  const r = await readSheetAtRefChecked(repo, ref);
  return r.ok ? r.text : null;
}

function staleMarkContentHash(m, { branchBlob = "", mergeBaseBlob = "", mainBlob = "" } = {}) {
  const h = createHash("sha256");
  if (m?.reason === "edit-needs-look") {
    h.update(JSON.stringify({
      v: 2,
      reason: "edit-needs-look",
      file: String(m?.file ?? ""),
      branchBlob: String(branchBlob ?? ""),
      mergeBaseBlob: String(mergeBaseBlob ?? ""),
      mainBlob: String(mainBlob ?? ""),
    }));
  } else {
    h.update(JSON.stringify({
      v: 2,
      reason: String(m?.reason ?? ""),
      status: String(m?.status ?? ""),
      note: String(m?.note ?? ""),
      rewrite: String(m?.rewrite ?? ""),
      contracts: Object.fromEntries(
        Object.entries(m?.contracts ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ),
      oldText: m?.oldText ?? null,
      newText: m?.newText ?? null,
    }));
  }
  return h.digest("hex");
}

function tagStaleMarks(staleMarks, branch) {
  return (staleMarks ?? []).map((m) => ({
    ...m,
    sourceBranch: branch,
    contentHash: staleMarkContentHash(m),
  }));
}

const ZERO_SHA = "0".repeat(40);
const MAX_APPLIED_LOG_COMMITS = 500;
const MAX_APPLIED_PATCH_COMMITS = 200;
const MAX_APPLIED_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_BRANCH_INSPECT_CACHE = 200;
const STALE_DISMISSED_FILE = "vs-storybook-stale-dismissed.json";
const MAX_DISMISSED_BYTES = 2 * 1024 * 1024;

// M2: Bounded LRU cache of pure committed branch-vs-main inspections, keyed by (repo, branchSha, mainSha).
const branchInspectCache = new Map();
let branchInspectCacheHits = 0;
let branchInspectCacheMisses = 0;

function getCachedInspect(cacheKey) {
  if (!branchInspectCache.has(cacheKey)) {
    branchInspectCacheMisses++;
    return null;
  }
  const val = branchInspectCache.get(cacheKey);
  branchInspectCache.delete(cacheKey);
  branchInspectCache.set(cacheKey, val);
  branchInspectCacheHits++;
  return val;
}

function setCachedInspect(cacheKey, val) {
  if (branchInspectCache.has(cacheKey)) branchInspectCache.delete(cacheKey);
  branchInspectCache.set(cacheKey, val);
  while (branchInspectCache.size > MAX_BRANCH_INSPECT_CACHE) {
    const oldest = branchInspectCache.keys().next().value;
    branchInspectCache.delete(oldest);
  }
}

export function clearBranchInspectCache() {
  branchInspectCache.clear();
  branchInspectCacheHits = 0;
  branchInspectCacheMisses = 0;
}

export function branchInspectCacheStats() {
  return {
    size: branchInspectCache.size,
    max: MAX_BRANCH_INSPECT_CACHE,
    hits: branchInspectCacheHits,
    misses: branchInspectCacheMisses,
  };
}

function readDismissedStale(commonDirReal) {
  if (!commonDirReal) return new Set();
  const p = path.join(commonDirReal, STALE_DISMISSED_FILE);
  const st = assertTxFileRegular(p);
  if (!st || st.size > MAX_DISMISSED_BYTES) return new Set();
  try {
    const data = JSON.parse(readRegularFd(p, STALE_DISMISSED_FILE).buf.toString("utf8"));
    const list = Array.isArray(data?.dismissed) ? data.dismissed : [];
    return new Set(list.filter((k) => typeof k === "string" && k.length > 0));
  } catch {
    return new Set();
  }
}

function writeDismissedStale(commonDirReal, dismissedSet) {
  const p = path.join(commonDirReal, STALE_DISMISSED_FILE);
  assertTxFileRegular(p);
  const tmpPath = path.join(commonDirReal, `.${STALE_DISMISSED_FILE}.${process.pid}.${Date.now()}.tmp`);
  assertTxFileRegular(tmpPath);
  const payload = JSON.stringify({ version: 1, dismissed: [...dismissedSet].sort() });
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmpPath, p);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function staleDismissKey(sourceBranch, key, contentHash = "") {
  return `${String(sourceBranch ?? "")}\u0000${String(key ?? "")}\u0000${String(contentHash ?? "")}`;
}

function filterDismissedStale(staleMarks, dismissed) {
  if (!dismissed?.size || !staleMarks?.length) return staleMarks ?? [];
  return staleMarks.filter((m) => !dismissed.has(staleDismissKey(m.sourceBranch ?? "", m.key, m.contentHash ?? "")));
}

function undecidedEditMarks(branch, files, undecidedMeta = {}) {
  return (files ?? []).map((f) => {
    const meta = undecidedMeta?.[f] ?? {};
    const m = {
      key: `applied\u0000${branch}\u0000${f}`,
      id: path.basename(f),
      file: f,
      line: "",
      data_path: "",
      where_seen: "",
      status: "APPLIED",
      note: "Check whether this edit from the older review is already in the latest game.",
      contracts: {},
      rewrite: "",
      oldText: null,
      newText: null,
      reason: "edit-needs-look",
      sourceBranch: branch,
    };
    return { ...m, contentHash: staleMarkContentHash(m, meta) };
  });
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Parse a single-file unified diff into hunk records:
 *   { sig: sha256(body), oldStart, newStart, preLines: string[] }.
 * Returns null for binary diffs or diffs that exceed MAX_APPLIED_DIFF_BYTES.
 */
function parseFileDiffHunks(diffText) {
  const src = String(diffText ?? "");
  if (src.length > MAX_APPLIED_DIFF_BYTES) return null;
  if (/^Binary files .* differ$/m.test(src) || /^GIT binary patch$/m.test(src)) return null;
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const hunks = [];
  let cur = null;
  let preLines = null;
  let oldStart = 0;
  let newStart = 0;
  let hasChange = false;
  const flush = () => {
    if (cur && hasChange) {
      hunks.push({
        sig: createHash("sha256").update(cur.join("\n"), "utf8").digest("hex"),
        oldStart,
        newStart,
        preLines,
      });
    }
    cur = null;
    preLines = null;
    hasChange = false;
  };
  for (const line of lines) {
    if (line.startsWith("@@ ")) {
      flush();
      const hm = HUNK_HEADER_RE.exec(line);
      oldStart = hm ? Number(hm[1]) : 0;
      newStart = hm ? Number(hm[2]) : 0;
      cur = [];
      preLines = [];
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      flush();
      continue;
    }
    if (line.startsWith("+")) {
      cur.push(line);
      hasChange = true;
    } else if (line.startsWith("-")) {
      cur.push(line);
      preLines.push(line.slice(1));
      hasChange = true;
    } else if (line.startsWith(" ")) {
      cur.push(line);
      preLines.push(line.slice(1));
    } else if (line.startsWith("\\ No newline at end of file")) {
      cur.push(line);
    }
  }
  flush();
  return hunks;
}

/** Count occurrences of `needleLines` in `haystackLines`, stopping at 2 (sufficient to detect ambiguity). */
function countLineSeqOccurrences(haystackLines, needleLines) {
  if (!haystackLines || !needleLines.length || needleLines.length > haystackLines.length) return 0;
  let count = 0;
  const last = haystackLines.length - needleLines.length;
  for (let i = 0; i <= last; i++) {
    if (haystackLines[i] !== needleLines[0]) continue;
    let match = true;
    for (let j = 1; j < needleLines.length; j++) {
      if (haystackLines[i + j] !== needleLines[j]) { match = false; break; }
    }
    if (match) {
      count++;
      if (count >= 2) return count;
    }
  }
  return count;
}

/**
 * L1: Verify every hunk in `hunks` matches a hunk in `mainHunksBySig` unambiguously.
 * An exact oldStart match always counts; if a hunk only matches at a different line number
 * (e.g. shifted by edits above), require its pre-image block to occur exactly once in mergeBase.
 */
async function hunksMatchMainUnambiguously(hunks, mainHunksBySig, getMbLines) {
  if (!hunks || !hunks.length) return false;
  for (const h of hunks) {
    const cands = mainHunksBySig.get(h.sig);
    if (!cands || !cands.length) return false;
    if (h.oldStart > 0 && cands.some((c) => c.oldStart === h.oldStart)) continue;
    const mbLines = await getMbLines();
    if (!mbLines || !h.preLines.length) return false;
    if (countLineSeqOccurrences(mbLines, h.preLines) !== 1) return false;
  }
  return true;
}

/**
 * Parse `git log --no-merges --no-renames --format=%x1e%H --raw --no-abbrev -z` into per-file sets of new blob SHAs.
 */
function parseRawLogBlobs(out, targetFiles) {
  const wanted = new Set(targetFiles);
  const blobsByFile = new Map(targetFiles.map((f) => [f, new Set()]));
  const commits = String(out ?? "").split("\x1e").filter(Boolean);
  for (const chunk of commits) {
    const tokens = chunk.split("\0");
    // tokens[0] is the commit sha; remaining tokens alternate metadata and path.
    for (let i = 1; i + 1 < tokens.length; i += 2) {
      const meta = tokens[i].replace(/^\r?\n+/, "");
      if (!meta.startsWith(":")) break;
      const file = tokens[i + 1];
      if (!wanted.has(file)) continue;
      const parts = meta.split(" ");
      if (parts.length < 4) continue;
      const newSha = parts[3] === ZERO_SHA ? "" : parts[3];
      blobsByFile.get(file)?.add(newSha);
    }
  }
  return { blobsByFile, commitCount: commits.length };
}

/**
 * Classify each file changed on `branch` outside docs/review/ relative to `mergeBase` and `main`:
 *   - "landed": blob matches current main, OR exact blob appeared in mergeBase..main history, OR the branch's
 *     combined diff / hunk signatures (or all branch commit diffs) landed in mergeBase..main history.
 *   - "unmerged": main never touched the file since mergeBase (mSha === mbSha and no commits touching it).
 *   - "undecided": main touched the file and we could not confirm whether the branch's edit landed.
 */
async function classifyAppliedFiles(repo, branch, main, mergeBase, candidates) {
  const unmerged = [];
  const undecided = [];
  const undecidedMeta = {};
  let incomplete = false;
  let branchCorrupt = false;
  let branchCorruptReason = null;
  if (!candidates.length) return { unmerged, undecided, undecidedMeta, incomplete, branchCorrupt, branchCorruptReason };
  if (!mergeBase) return { unmerged: [], undecided: [...candidates], undecidedMeta, incomplete: true, branchCorrupt, branchCorruptReason };

  const differing = [];
  const blobInfo = new Map(); // f -> { bSha, mSha, mbSha }
  for (const f of candidates) {
    const [bObj, mObj, mbObj] = await Promise.all([
      readBlobShaChecked(repo, branch, f),
      readBlobShaChecked(repo, main, f),
      readBlobShaChecked(repo, mergeBase, f),
    ]);
    if (!bObj.ok || !mObj.ok || !mbObj.ok) {
      if (!bObj.ok && mObj.ok && mbObj.ok && isDeterministicBranchError(bObj.result)) {
        branchCorrupt = true;
        branchCorruptReason ??= "missing-object";
      } else {
        incomplete = true;
      }
      undecided.push(f);
      undecidedMeta[f] = { branchBlob: bObj.sha, mergeBaseBlob: mbObj.sha, mainBlob: mObj.sha };
      continue;
    }
    const bSha = bObj.sha;
    const mSha = mObj.sha;
    const mbSha = mbObj.sha;
    if (bSha === mSha) continue; // identical on main today -> landed
    differing.push(f);
    blobInfo.set(f, { bSha, mSha, mbSha });
  }
  if (!differing.length) return { unmerged, undecided, undecidedMeta, incomplete, branchCorrupt, branchCorruptReason };

  const markUndecided = (f) => {
    const info = blobInfo.get(f);
    undecided.push(f);
    undecidedMeta[f] = {
      branchBlob: info?.bSha ?? "",
      mergeBaseBlob: info?.mbSha ?? "",
      mainBlob: info?.mSha ?? "",
    };
  };

  // Check exact blob history across mergeBase..main in one git log call.
  const rawRes = await runGit(repo, [
    "log", "--no-merges", "--no-renames", `--max-count=${MAX_APPLIED_LOG_COMMITS}`,
    "--format=%x1e%H", "--raw", "--no-abbrev", "-z", `${mergeBase}..${main}`, "--", ...differing,
  ], { literalPathspecs: true });
  if (!rawRes.ok) incomplete = true;
  const rawParsed = rawRes.ok ? parseRawLogBlobs(rawRes.out, differing) : null;

  for (const f of differing) {
    const { bSha, mSha, mbSha } = blobInfo.get(f);
    // L2: Deliberate policy — if the branch's exact blob landed in mergeBase..main and main later
    // reverted it, the edit still counts as "landed" (not re-surfaced as unmerged or needing a look),
    // because the revert on main was intentional and the old branch must not resurrect reverted text.
    if (rawParsed?.blobsByFile.get(f)?.has(bSha)) continue;

    // Check if ANY commit (including merge commits) touched this file on main since mergeBase.
    const anyTouch = await runGit(repo, ["log", "-n", "1", "--format=%H", `${mergeBase}..${main}`, "--", f], { literalPathspecs: true });
    if (!anyTouch.ok) incomplete = true;
    if (anyTouch.ok && !anyTouch.out.trim() && mSha === mbSha) {
      unmerged.push(f); // definitely unmerged: main never touched this file
      continue;
    }

    // Main touched this file. Compare unified diff hunks (handles squash merges where main edited other lines).
    const branchDiff = await runGit(repo, ["diff", "--no-color", "--no-ext-diff", "--no-renames", "-U3", mergeBase, branch, "--", f], { literalPathspecs: true });
    if (!branchDiff.ok) {
      if (isDeterministicBranchError(branchDiff)) {
        branchCorrupt = true;
        branchCorruptReason ??= "missing-object";
      } else {
        incomplete = true;
      }
      markUndecided(f);
      continue;
    }
    const branchHunks = parseFileDiffHunks(branchDiff.out);
    if (!branchHunks || !branchHunks.length) {
      markUndecided(f);
      continue;
    }

    const mainLog = await runGit(repo, [
      "log", "--no-merges", "--no-color", "--no-ext-diff", "--no-renames",
      `--max-count=${MAX_APPLIED_PATCH_COMMITS}`, "-U3", "-p", "--format=%x1e%H", `${mergeBase}..${main}`, "--", f,
    ], { literalPathspecs: true });
    if (!mainLog.ok) { incomplete = true; markUndecided(f); continue; }

    const mainChunks = mainLog.out.split("\x1e").filter(Boolean);
    const mainHunksBySig = new Map();
    let mainParseOk = true;
    for (const chunk of mainChunks) {
      const nl = chunk.indexOf("\n");
      const patch = nl === -1 ? "" : chunk.slice(nl + 1);
      const hunks = parseFileDiffHunks(patch);
      if (!hunks) { mainParseOk = false; continue; }
      for (const h of hunks) {
        const list = mainHunksBySig.get(h.sig);
        if (list) list.push(h);
        else mainHunksBySig.set(h.sig, [h]);
      }
    }

    let mbLinesLoaded = false;
    let mbLinesCache = null;
    const getMbLines = async () => {
      if (mbLinesLoaded) return mbLinesCache;
      mbLinesLoaded = true;
      if (!mbSha) return null;
      const mbRes = await runGit(repo, ["show", `${mergeBase}:${f}`]);
      if (!mbRes.ok) { incomplete = true; return null; }
      mbLinesCache = mbRes.out.replace(/\r\n?/g, "\n").split("\n");
      return mbLinesCache;
    };

    // Combined squash-merge match (L1: checks line position and pre-image uniqueness on shifted hunks).
    if (await hunksMatchMainUnambiguously(branchHunks, mainHunksBySig, getMbLines)) {
      continue;
    }

    // Per-commit match (handles cherry-picked / rebased commits that edited the same file sequentially).
    const branchLog = await runGit(repo, [
      "log", "--no-merges", "--no-color", "--no-ext-diff", "--no-renames",
      `--max-count=${MAX_APPLIED_PATCH_COMMITS}`, "-U3", "-p", "--format=%x1e%H", `${mergeBase}..${branch}`, "--", f,
    ], { literalPathspecs: true });
    if (!branchLog.ok) {
      if (isDeterministicBranchError(branchLog)) {
        branchCorrupt = true;
        branchCorruptReason ??= "missing-object";
      } else {
        incomplete = true;
      }
    } else {
      const branchChunks = branchLog.out.split("\x1e").filter(Boolean);
      const branchTruncated = branchChunks.length >= MAX_APPLIED_PATCH_COMMITS;
      if (!branchTruncated && branchChunks.length > 0 && mainParseOk) {
        let allMatched = true;
        for (const chunk of branchChunks) {
          const nl = chunk.indexOf("\n");
          const patch = nl === -1 ? "" : chunk.slice(nl + 1);
          const hunks = parseFileDiffHunks(patch);
          if (!hunks || !hunks.length || !(await hunksMatchMainUnambiguously(hunks, mainHunksBySig, getMbLines))) {
            allMatched = false;
            break;
          }
        }
        if (allMatched) continue;
      }
    }

    // Could not confirm the edit landed -> never silently use the old branch as base; surface as needing a look.
    markUndecided(f);
  }

  return { unmerged, undecided, undecidedMeta, incomplete, branchCorrupt, branchCorruptReason };
}

function isStaleDealtWith(m, todayIdx, mainIdx) {
  if (!todayIdx || m.reason === "edit-needs-look" || m.reason === "row-missing") return false;
  const tRow = todayIdx.byKey.get(m.key);
  if (!tRow || !isMarkedRow(tRow)) return false;
  const mRow = mainIdx?.byKey.get(m.key);
  return !mRow || markSignature(mRow) !== markSignature(tRow);
}

function filterStaleDealtWith(staleMarks, todaySheet, mainSheet) {
  if (!staleMarks?.length || todaySheet == null) return staleMarks ?? [];
  const todayIdx = indexSheetRows(todaySheet);
  const mainIdx = mainSheet != null ? indexSheetRows(mainSheet) : null;
  return staleMarks.filter((m) => !isStaleDealtWith(m, todayIdx, mainIdx));
}

async function resolveCommitShaChecked(repo, ref) {
  if (!ref) return { ok: false, sha: "", result: { ok: false, code: 1, err: "empty ref" } };
  const r = await runGit(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return r.ok ? { ok: true, sha: r.out.trim(), result: r } : { ok: false, sha: "", result: r };
}

async function resolveCommitSha(repo, ref) {
  const r = await resolveCommitShaChecked(repo, ref);
  return r.ok ? r.sha : "";
}

async function inspectReviewBranch(repo, branch, main, { livePath = null, mainSha = null, mainSheet = undefined, expectedCommonDir = null } = {}) {
  const live = livePath && fs.existsSync(livePath) ? livePath : null;
  const [branchShaRes, resolvedMainShaRes, pending] = await Promise.all([
    resolveCommitShaChecked(repo, branch),
    mainSha ? Promise.resolve({ ok: true, sha: mainSha, result: null }) : resolveCommitShaChecked(repo, main),
    live ? pendingRows(live) : Promise.resolve(0),
  ]);
  const makeUnknown = (reason = UNKNOWN_BRANCH_MSG) => ({
    branch,
    path: live,
    isAncestor: false,
    behindCount: 0,
    pending,
    mergeBase: null,
    appliedFiles: [],
    undecidedAppliedFiles: [],
    hasAppliedEdits: false,
    openMarks: 0,
    carryMarks: [],
    staleMarks: [],
    alreadyInMain: 0,
    isOpen: true,
    statusUnknown: true,
    statusSkipped: false,
    unknownReason: reason,
  });
  const makeSkipped = (reason = "missing-object") => ({
    branch,
    path: live,
    isAncestor: false,
    behindCount: 0,
    pending,
    mergeBase: null,
    appliedFiles: [],
    undecidedAppliedFiles: [],
    hasAppliedEdits: false,
    openMarks: 0,
    carryMarks: [],
    staleMarks: [],
    alreadyInMain: 0,
    isOpen: false,
    statusUnknown: false,
    statusSkipped: true,
    skipReason: reason,
  });

  // A failure on main itself always blocks (never skipped).
  if (!resolvedMainShaRes.ok || !resolvedMainShaRes.sha) {
    return makeUnknown();
  }
  const resolvedMainSha = resolvedMainShaRes.sha;

  if (!branchShaRes.ok || !branchShaRes.sha) {
    if (isDeterministicBranchError(branchShaRes.result, { allowExit1: true })) {
      return makeSkipped("missing-object");
    }
    return makeUnknown();
  }
  const branchSha = branchShaRes.sha;

  const cacheKey = `${lockKey(repo)}\0${branchSha}\0${resolvedMainSha}`;
  let cached = getCachedInspect(cacheKey);

  if (!cached) {
    let incomplete = false;
    let branchCorrupt = false;
    let branchCorruptReason = null;
    const isAncRes = await runGit(repo, ["merge-base", "--is-ancestor", branch, main]);
    if (!isAncRes.ok && isAncRes.code !== 1) {
      if (isDeterministicBranchError(isAncRes)) return makeSkipped("missing-object");
      return makeUnknown();
    }
    const isAncestor = isAncRes.ok;
    // L3: Always count commits behind main, even when branch is already an ancestor (merged while main moved on).
    const revCnt = await runGit(repo, ["rev-list", "--count", `${branch}..${main}`]);
    const behindRaw = revCnt.ok ? revCnt.out.trim() : "";
    if (!revCnt.ok || !/^\d+$/.test(behindRaw)) {
      if (isDeterministicBranchError(revCnt)) return makeSkipped("missing-object");
      return makeUnknown();
    }
    const behindCount = Number(behindRaw);

    if (isAncestor) {
      cached = {
        isAncestor: true,
        behindCount,
        mergeBase: branchSha,
        appliedFiles: [],
        undecidedAppliedFiles: [],
        undecidedMeta: {},
        analysis: { openCount: 0, carryMarks: [], staleMarks: [], alreadyInMain: 0 },
        hasRevSheet: false,
      };
    } else {
      const mbRes = await runGit(repo, ["merge-base", branch, main]);
      if (!mbRes.ok || !mbRes.out.trim()) {
        if (mbRes.code === 1 && !isTransientGitResult(mbRes)) {
          return makeSkipped("unrelated-history");
        }
        if (isDeterministicBranchError(mbRes)) return makeSkipped("missing-object");
        return makeUnknown();
      }
      const mergeBase = mbRes.out.trim();
      let appliedFiles = [];
      let undecidedAppliedFiles = [];
      let undecidedMeta = {};
      const diffRes = await runGit(repo, ["diff", "--name-only", "--no-renames", "-z", mergeBase, branch]);
      if (!diffRes.ok) {
        if (isDeterministicBranchError(diffRes)) return makeSkipped("missing-object");
        return makeUnknown();
      }
      const candidates = parseNulPaths(diffRes.out).filter((f) => f !== SHEET && !f.startsWith(`${REVIEW_DIR}/`));
      const classified = await classifyAppliedFiles(repo, branch, main, mergeBase, candidates);
      if (classified.incomplete) {
        incomplete = true;
      }
      if (classified.branchCorrupt) {
        branchCorrupt = true;
        branchCorruptReason ??= classified.branchCorruptReason || "missing-object";
      }
      appliedFiles = classified.unmerged;
      undecidedAppliedFiles = classified.undecided;
      undecidedMeta = classified.undecidedMeta;

      const committedRes = await readSheetAtRefChecked(repo, branch);
      let committedSheet = null;
      if (!committedRes.ok) {
        if (isDeterministicBranchError(committedRes.result)) {
          branchCorrupt = true;
          branchCorruptReason ??= "missing-object";
        } else {
          return makeUnknown();
        }
      } else {
        committedSheet = committedRes.text;
      }
      if (incomplete) {
        return makeUnknown();
      }
      if (branchCorrupt) {
        return makeSkipped(branchCorruptReason || "missing-object");
      }
      let analysis;
      if (committedSheet == null) {
        analysis = { openCount: 1, carryMarks: [], staleMarks: [], alreadyInMain: 0 };
      } else {
        const baseRes = await readSheetAtRefChecked(repo, mergeBase);
        if (!baseRes.ok) {
          return makeUnknown();
        }
        const baseSheet = baseRes.text;
        if (baseSheet != null && committedSheet === baseSheet) {
          analysis = { openCount: 0, carryMarks: [], staleMarks: [], alreadyInMain: 0 };
        } else {
          let resolvedMainSheet = mainSheet;
          if (resolvedMainSheet === undefined) {
            const msRes = await readSheetAtRefChecked(repo, main);
            if (!msRes.ok) return makeUnknown();
            resolvedMainSheet = msRes.text;
          }
          analysis = analyzeReviewMarks(baseSheet, committedSheet, resolvedMainSheet);
        }
      }
      cached = {
        isAncestor: false,
        behindCount,
        mergeBase,
        appliedFiles,
        undecidedAppliedFiles,
        undecidedMeta,
        analysis,
        hasRevSheet: committedSheet != null,
      };
    }
    setCachedInspect(cacheKey, cached);
  }

  if (cached.isAncestor && pending === 0) {
    return {
      branch, path: live, isAncestor: true, behindCount: cached.behindCount, pending: 0, mergeBase: branch,
      appliedFiles: [], undecidedAppliedFiles: [], hasAppliedEdits: false, openMarks: 0, carryMarks: [], staleMarks: [],
      alreadyInMain: 0, isOpen: false, statusUnknown: false,
    };
  }

  let analysis = cached.analysis;
  if (pending > 0 && live) {
    let revSheet = null;
    try {
      if (expectedCommonDir) assertSafeRepo(live, { expectedCommonDir });
      revSheet = readSheet(live);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (revSheet == null) {
      analysis = { openCount: pending, carryMarks: [], staleMarks: [], alreadyInMain: 0 };
    } else {
      const baseRes = cached.mergeBase ? await readSheetAtRefChecked(repo, cached.mergeBase) : { ok: true, text: null };
      if (!baseRes.ok) return makeUnknown();
      const baseSheet = baseRes.text;
      if (baseSheet != null && revSheet === baseSheet) {
        analysis = { openCount: 0, carryMarks: [], staleMarks: [], alreadyInMain: 0 };
      } else {
        let resolvedMainSheet = mainSheet;
        if (resolvedMainSheet === undefined) {
          const msRes = await readSheetAtRefChecked(repo, main);
          if (!msRes.ok) return makeUnknown();
          resolvedMainSheet = msRes.text;
        }
        analysis = analyzeReviewMarks(baseSheet, revSheet, resolvedMainSheet);
      }
    }
  }

  const staleMarks = [
    ...tagStaleMarks(analysis.staleMarks, branch),
    ...undecidedEditMarks(branch, cached.undecidedAppliedFiles, cached.undecidedMeta),
  ];
  const openMarks = analysis.carryMarks.length + staleMarks.length;
  const hasAppliedEdits = cached.appliedFiles.length > 0;
  const isOpen = pending > 0 || hasAppliedEdits || openMarks > 0;
  return {
    branch,
    path: live,
    isAncestor: cached.isAncestor,
    behindCount: cached.behindCount,
    pending,
    mergeBase: cached.mergeBase,
    appliedFiles: cached.appliedFiles,
    undecidedAppliedFiles: cached.undecidedAppliedFiles,
    hasAppliedEdits,
    openMarks,
    carryMarks: analysis.carryMarks,
    staleMarks,
    alreadyInMain: analysis.alreadyInMain,
    isOpen,
    statusUnknown: false,
  };
}

/**
 * M1: Collect stale marks from `seedStale` plus older review branches that are NOT ancestors of the
 * active/handled branch(es), filtering out any mark the owner has dismissed or already marked on `todaySheet`.
 */
async function collectCarryoverStaleMarks(
  repo,
  excludeBranches,
  todaySheet,
  main,
  { mainSha = null, mainSheet, expectedCommonDir, dismissed, seedStale = [], allBranches = null, wtMap = null, ancestorOfBranches = null, warnings = null, todayBase = null } = {},
) {
  const skipSet = new Set(
    (Array.isArray(excludeBranches) ? excludeBranches : (excludeBranches ? [excludeBranches] : [])).filter(Boolean),
  );
  const ancTargets = (ancestorOfBranches ?? [...skipSet]).filter(Boolean);
  const todayIdx = todaySheet != null ? indexSheetRows(todaySheet) : null;
  const mainIdx = mainSheet != null ? indexSheetRows(mainSheet) : null;
  const collected = [];
  const seenKeys = new Set();

  for (const m of filterDismissedStale(seedStale, dismissed)) {
    if (seenKeys.has(m.key)) continue;
    if (isStaleDealtWith(m, todayIdx, mainIdx)) continue;
    seenKeys.add(m.key);
    collected.push(m);
  }

  const all = allBranches ?? await reviewBranches(repo);
  const older = all.filter((b) => !skipSet.has(b));
  if (!older.length) return collected;

  const resolvedWtMap = wtMap ?? await worktreeMap(repo);
  let scanned = 0;
  let openChecked = 0;
  for (const b of older) {
    if (scanned >= 20 || openChecked >= 5) break;
    scanned++;
    const wt = lookupWorktree(resolvedWtMap, b);
    const live = wt && fs.existsSync(wt) ? wt : null;
    let isAnc = false;
    let skipAncErr = false;
    for (const target of ancTargets) {
      const ancRes = await runGit(repo, ["merge-base", "--is-ancestor", b, target]);
      if (!ancRes.ok && ancRes.code !== 1) {
        if (isDeterministicBranchError(ancRes)) {
          const pendingPath = await skippedBranchPendingPath(live);
          pushUniqueWarning(warnings, branchSkipWarning(b, "missing-object", { isToday: isTodayBranch(b, todayBase), pendingPath }));
          skipAncErr = true;
          break;
        }
        throw new MarkError(UNKNOWN_BRANCH_MSG, 503);
      }
      if (ancRes.ok) { isAnc = true; break; }
    }
    if (skipAncErr || isAnc) continue;
    const info = await inspectReviewBranch(repo, b, main, { livePath: live, mainSha, mainSheet, expectedCommonDir });
    if (info.statusUnknown) throw new MarkError(info.unknownReason || UNKNOWN_BRANCH_MSG, 503);
    if (info.statusSkipped) {
      const pendingPath = await skippedBranchPendingPath(live, info.pending);
      pushUniqueWarning(warnings, branchSkipWarning(b, info.skipReason, { isToday: isTodayBranch(b, todayBase), pendingPath }));
      continue;
    }
    if (!info.isOpen) continue;
    openChecked++;
    for (const m of info.staleMarks) {
      if (dismissed?.has(staleDismissKey(m.sourceBranch ?? b, m.key, m.contentHash ?? ""))) continue;
      if (seenKeys.has(m.key)) continue;
      if (isStaleDealtWith(m, todayIdx, mainIdx)) continue;
      seenKeys.add(m.key);
      collected.push(m);
    }
  }
  return collected;
}

async function carryMarksOntoWorktree(wt, branch, sourceInfo, { expectedCommonDir = null } = {}) {
  if (!sourceInfo || !sourceInfo.carryMarks?.length) {
    return { carriedMarks: 0, staleMarks: sourceInfo?.staleMarks ?? [] };
  }
  const wtInfo = assertSafeRepo(wt, { expectedCommonDir });
  await assertSupportedRefFormat(wt);
  assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, branch);
  let sheetText;
  try {
    sheetText = readSheet(wt);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        carriedMarks: 0,
        staleMarks: [
          ...(sourceInfo.staleMarks ?? []),
          ...sourceInfo.carryMarks.map((cm) => ({
            key: cm.key, id: cm.id, file: cm.file, line: cm.line, data_path: cm.data_path, where_seen: cm.where_seen,
            status: String(cm.mark?.status ?? "").trim(), note: parseNote(csvUnsafe(cm.mark?.owner_note)).own,
            contracts: Object.fromEntries(parseNote(csvUnsafe(cm.mark?.owner_note)).contracts),
            rewrite: csvUnsafe(cm.mark?.owner_rewrite), oldText: null, newText: null,
            reason: "row-missing", sourceBranch: sourceInfo.branch,
          })),
        ],
      };
    }
    throw err;
  }
  const applied = applyCarriedMarks(sheetText, sourceInfo.carryMarks);
  const extraStale = tagStaleMarks(applied.skipped, sourceInfo.branch);
  const allStale = [...(sourceInfo.staleMarks ?? []), ...extraStale];
  if (applied.appliedCount === 0) {
    return { carriedMarks: 0, staleMarks: allStale };
  }
  const origMode = readSheetBufferWithStat(wt).mode;
  writeSheet(wt, applied.text, origMode);
  const w = await reviewPack(wt, "--write");
  if (!w.ok && !w.missing) {
    await runGit(wt, ["checkout", "HEAD", "--", REVIEW_DIR], { literalPathspecs: true });
    throw new MarkError(`review_pack --write failed while carrying marks (exit ${w.code ?? "?"}): ${tail(w.out) || "no output"}`, 409);
  }
  const addTarget = w.missing ? SHEET : REVIEW_DIR;
  const headBefore = await git(wt, ["rev-parse", "HEAD"]);
  writeStagedTx(wtInfo.gitDirReal, { version: 1, kind: "marks", headBefore, files: [addTarget] });
  try {
    await git(wt, ["add", "--", addTarget]);
    if (!(await runGit(wt, ["diff", "--cached", "--quiet"])).ok) {
      const subject = `storybook review ${branch.replace(/^storybook\/review-/, "")}: carried ${applied.appliedCount} open mark${applied.appliedCount === 1 ? "" : "s"} from ${sourceInfo.branch}`;
      const body = [
        `Carried ${applied.appliedCount} still-matching mark(s) from ${sourceInfo.branch} onto a fresh branch from main.`,
        allStale.length ? `${allStale.length} mark(s) were NOT carried over because their line changed or moved; shown as needing a look.` : "",
        w.missing ? "review_pack --write NOT run (python or tools/review_pack.py not found)." : "review_pack --write ran (pack regenerated).",
      ].filter(Boolean).join("\n");
      await git(wt, ["commit", "-q", "-m", subject, "-m", body]);
    }
    clearStagedTx(wtInfo.gitDirReal);
  } catch (err) {
    await runGit(wt, ["reset", "-q", "HEAD", "--", addTarget], { literalPathspecs: true });
    await runGit(wt, ["checkout", "HEAD", "--", addTarget], { literalPathspecs: true });
    clearStagedTx(wtInfo.gitDirReal);
    throw err;
  }
  return { carriedMarks: applied.appliedCount, staleMarks: allStale };
}

/**
 * The review worktree for today's branch, created when absent. Never touches the main checkout's working tree and never
 * deletes, resets, or rewrites an existing review branch or worktree.
 *
 * Fresh-base policy:
 *   - New branches start from origin/<default> when no older branch has unmerged applied edits.
 *   - Still-open marks from an older review branch are carried over by row key when their line text still matches
 *     origin/<default>; marks whose line changed or vanished are surfaced in `staleMarks` (never dropped silently or
 *     applied over newer text).
 *   - A review branch whose marks are all cleared or already in origin/<default> (and with no applied edits) counts as
 *     finished and is ignored.
 *   - An older (or today's) review branch that has unmerged applied edits is preserved intact so applied text never
 *     vanishes or gets overwritten.
 *   - An existing review branch from today that is behind origin/<default> with no applied edits is left untouched;
 *     reads compare with origin/<default>, and writes allocate a fresh sibling branch (storybook/review-<date>-r02, ...).
 */
async function resolveSession(repo, { now = new Date(), create = true, wtPath, managedPath, allowedGitRoots, repoInfo, main, dismissed, warnings = [] } = {}) {
  const allBranches = await reviewBranches(repo);
  const { map: wtMap, paths: wtPaths } = await worktreeSnapshot(repo);
  const isRegisteredWorktree = (dest) => wtPaths.some((p) => samePath(p, dest));
  const { base, existing } = await todayReviewBranches(repo, now, allBranches);
  const mainSha = await resolveCommitSha(repo, main);
  if (!mainSha) throw new MarkError(UNKNOWN_BRANCH_MSG, 503);
  const mainSheetRes = await readSheetAtRefChecked(repo, main);
  if (!mainSheetRes.ok) throw new MarkError(UNKNOWN_BRANCH_MSG, 503);
  const mainSheet = mainSheetRes.text;
  const { resolveManagedWorktreePath } = await import("../team-worktrees.mjs");
  const makeDest = (b) => wtPath ?? (managedPath ?? resolveManagedWorktreePath)(repo, b);
  const readBranchSheet = async (branch, p) => {
    if (p) {
      try { return readSheet(p); } catch (err) { if (err?.code !== "ENOENT") throw err; }
    }
    const r = await readSheetAtRefChecked(repo, branch);
    if (!r.ok) throw new MarkError(UNKNOWN_BRANCH_MSG, 503);
    return r.text;
  };

  // 1. Existing branch(es) from today
  const skippedTodayBranches = [];
  const isSkippedWorktree = (dest) => skippedTodayBranches.some((b) => {
    const wt = wtMap.get(b);
    return typeof wt === "string" && samePath(wt, dest);
  });
  const isUnownedWorktree = (dest) => isRegisteredWorktree(dest) && !isSkippedWorktree(dest);
  for (const todayB of existing) {
    const wt = lookupWorktree(wtMap, todayB);
    const live = wt && fs.existsSync(wt) ? wt : null;
    const info = await inspectReviewBranch(repo, todayB, main, { livePath: live, mainSha, mainSheet, expectedCommonDir: repoInfo.commonDirReal });
    if (info.statusUnknown) throw new MarkError(info.unknownReason || UNKNOWN_BRANCH_MSG, 503);
    if (info.statusSkipped) {
      // Never block on a permanently broken branch and never touch its worktree.
      // Record it in warnings (with folder path when unsaved/unreadable edits live on disk) and fall through
      // so writes allocate the next free sibling (-r02, ...).
      const pendingPath = await skippedBranchPendingPath(live, info.pending);
      pushUniqueWarning(warnings, branchSkipWarning(todayB, info.skipReason, { isToday: true, pendingPath }));
      skippedTodayBranches.push(todayB);
      continue;
    }
    if (info.behindCount === 0 || info.hasAppliedEdits) {
      const todaySheet = await readBranchSheet(todayB, live);
      const common = {
        skipBranches: [todayB, ...skippedTodayBranches],
        ancestorOfBranches: [todayB],
        currentSheet: todaySheet,
        allBranchesEmpty: false,
        mainSheet,
        mainSha,
        allBranches,
        wtMap,
        todayBase: base,
      };
      if (live) {
        const wtInfo = assertSafeRepo(live, { expectedCommonDir: repoInfo.commonDirReal });
        if (create) assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, todayB);
        return {
          ...common,
          session: {
            branch: todayB,
            path: live,
            created: false,
            base: info.hasAppliedEdits && info.behindCount > 0 ? todayB : main,
            baseKind: info.hasAppliedEdits && info.behindCount > 0 ? "open-review-behind" : "open-review",
            compareRef: todayB,
            behindMain: info.behindCount,
            hasAppliedEdits: info.hasAppliedEdits,
            appliedFiles: info.appliedFiles,
            staleMarks: [],
            carryMarkCount: 0,
            carriedMarks: 0,
            sourceReviewBranch: todayB,
          },
        };
      }
      if (!create) {
        return {
          ...common,
          session: {
            branch: todayB,
            path: null,
            created: false,
            base: info.hasAppliedEdits && info.behindCount > 0 ? todayB : main,
            baseKind: info.hasAppliedEdits && info.behindCount > 0 ? "open-review-behind" : "open-review",
            compareRef: info.hasAppliedEdits ? todayB : main,
            behindMain: info.behindCount,
            hasAppliedEdits: info.hasAppliedEdits,
            appliedFiles: info.appliedFiles,
            staleMarks: [],
            carryMarkCount: 0,
            carriedMarks: 0,
            sourceReviewBranch: info.hasAppliedEdits ? todayB : null,
          },
        };
      }
      assertNoGitRedirections(repoInfo.gitDirReal, repoInfo.commonDirReal, todayB);
      let dest = makeDest(todayB);
      if (fs.lstatSync(dest, { throwIfNoEntry: false })) {
        // Keep refusing registered worktrees (e.g., detached HEAD or switched off todayB) and pinned wtPath destinations.
        if (wtPath || isRegisteredWorktree(dest)) {
          throw new MarkError(`review worktree folder already exists but is not on ${todayB}; remove it or finish that session`, 409);
        }
        // Reattach the existing branch in a free folder so its committed review work stays active.
        dest = makeDest(nextTodayBranchName(base, existing, makeDest));
      }
      await addWorktree(repo, dest, todayB);
      const wtInfo = assertSafeRepo(dest, { expectedCommonDir: repoInfo.commonDirReal });
      assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, todayB);
      return {
        ...common,
        session: {
          branch: todayB,
          path: dest,
          created: false,
          base: info.hasAppliedEdits && info.behindCount > 0 ? todayB : main,
          baseKind: info.hasAppliedEdits && info.behindCount > 0 ? "open-review-behind" : "open-review",
          compareRef: todayB,
          behindMain: info.behindCount,
          hasAppliedEdits: info.hasAppliedEdits,
          appliedFiles: info.appliedFiles,
          staleMarks: [],
          carryMarkCount: 0,
          carriedMarks: 0,
          sourceReviewBranch: todayB,
        },
      };
    }

    // Today's branch is behind origin/<default> (or already merged while main moved on) with NO unmerged applied edits:
    // leave it untouched, compare reads with origin/<default>, and allocate a fresh sibling branch on writes.
    const visibleStale = filterDismissedStale(info.staleMarks, dismissed);
    const hasCarry = info.carryMarks.length > 0 || visibleStale.length > 0;
    const carrySource = hasCarry ? { ...info, staleMarks: visibleStale } : null;
    const freshBranch = nextTodayBranchName(base, existing, wtPath ? null : makeDest, isUnownedWorktree);
    if (!create) {
      return {
        skipBranches: [todayB, ...skippedTodayBranches],
        ancestorOfBranches: [todayB],
        currentSheet: null, // todayB is behind main; don't let its stale marks suppress older branches
        allBranchesEmpty: false,
        mainSheet,
        mainSha,
        allBranches,
        wtMap,
        todayBase: base,
        session: {
          branch: carrySource && live ? todayB : freshBranch,
          freshBranch,
          path: carrySource ? live : null,
          created: false,
          base: main,
          baseKind: carrySource ? "main-plus-carry" : "main",
          compareRef: main,
          behindMain: info.behindCount,
          hasAppliedEdits: false,
          appliedFiles: [],
          staleMarks: visibleStale,
          carryMarks: carrySource ? info.carryMarks : [],
          carryMarkCount: carrySource ? info.carryMarks.length : 0,
          carriedMarks: 0,
          sourceReviewBranch: carrySource ? todayB : null,
        },
      };
    }
    assertNoGitRedirections(repoInfo.gitDirReal, repoInfo.commonDirReal, freshBranch);
    const dest = makeDest(freshBranch);
    if (fs.lstatSync(dest, { throwIfNoEntry: false }) && isUnownedWorktree(dest)) {
      throw new MarkError(`review worktree folder already exists but is not on ${freshBranch}; remove it or finish that session`, 409);
    }
    await addWorktree(repo, dest, freshBranch, main);
    const wtInfo = assertSafeRepo(dest, { expectedCommonDir: repoInfo.commonDirReal });
    assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, freshBranch);
    const baseline = await baselinePack(dest, freshBranch, repoInfo.commonDirReal);
    const carried = carrySource
      ? await carryMarksOntoWorktree(dest, freshBranch, carrySource, { expectedCommonDir: repoInfo.commonDirReal })
      : { carriedMarks: 0, staleMarks: [] };
    const destSheet = (() => { try { return readSheet(dest); } catch { return null; } })();
    return {
      skipBranches: [freshBranch, todayB, ...skippedTodayBranches],
      ancestorOfBranches: [freshBranch, todayB],
      currentSheet: destSheet,
      allBranchesEmpty: false,
      mainSheet,
      mainSha,
      allBranches,
      wtMap,
      todayBase: base,
      session: {
        branch: freshBranch,
        path: dest,
        created: true,
        base: main,
        baseKind: carrySource ? "main-plus-carry" : "main",
        compareRef: freshBranch,
        behindMain: 0,
        hasAppliedEdits: false,
        appliedFiles: [],
        baseline,
        carriedMarks: carried.carriedMarks,
        carryMarkCount: carried.carriedMarks,
        staleMarks: carried.staleMarks,
        sourceReviewBranch: carrySource ? todayB : null,
      },
    };
  }

  // 2. No usable branch from today yet: look for the newest review branch with real open work.
  const targetBranch = nextTodayBranchName(base, existing, wtPath ? null : makeDest, isUnownedWorktree);
  const candidateBranches = skippedTodayBranches.length ? allBranches.filter((b) => !skippedTodayBranches.includes(b)) : allBranches;
  const open = await newestOpenReview(repo, main, { expectedCommonDir: repoInfo.commonDirReal, allBranches: candidateBranches, wtMap, mainSha, mainSheet, warnings, todayBase: base });
  const openNeedsMainBase = Boolean(open && !open.hasAppliedEdits && (open.behindCount > 0 || (open.undecidedAppliedFiles?.length ?? 0) > 0));
  if (!create) {
    if (!open) {
      return {
        skipBranches: [...skippedTodayBranches],
        ancestorOfBranches: [],
        currentSheet: null,
        allBranchesEmpty: true,
        mainSheet,
        mainSha,
        allBranches,
        wtMap,
        todayBase: base,
        session: {
          branch: targetBranch,
          ...(skippedTodayBranches.length ? { freshBranch: targetBranch } : {}),
          path: null, created: false, base: main, baseKind: "main", compareRef: main,
          behindMain: 0, hasAppliedEdits: false, appliedFiles: [], staleMarks: [], carryMarks: [], carryMarkCount: 0,
          carriedMarks: 0, sourceReviewBranch: null,
        },
      };
    }
    const visibleOpenStale = filterDismissedStale(open.staleMarks, dismissed);
    if (openNeedsMainBase) {
      // Review page still sees open.path's marks; vault and Apply start from origin/<default> (never from the old branch).
      return {
        skipBranches: [open.branch, ...skippedTodayBranches],
        ancestorOfBranches: [open.branch],
        currentSheet: null,
        allBranchesEmpty: false,
        mainSheet,
        mainSha,
        allBranches,
        wtMap,
        todayBase: base,
        session: {
          branch: open.path ? open.branch : targetBranch,
          freshBranch: targetBranch,
          path: open.path,
          created: false,
          base: main,
          baseKind: "main-plus-carry",
          compareRef: main,
          behindMain: open.behindCount,
          hasAppliedEdits: false,
          appliedFiles: [],
          staleMarks: visibleOpenStale,
          carryMarks: open.carryMarks,
          carryMarkCount: open.carryMarks.length,
          carriedMarks: 0,
          sourceReviewBranch: open.branch,
        },
      };
    }
    // Open branch is either up to date with main OR has genuinely unmerged applied edits that must stay visible.
    if (open.path) assertSafeRepo(open.path, { expectedCommonDir: repoInfo.commonDirReal });
    const openSheet = await readBranchSheet(open.branch, open.path);
    return {
      skipBranches: [open.branch, ...skippedTodayBranches],
      ancestorOfBranches: [open.branch],
      currentSheet: openSheet,
      allBranchesEmpty: false,
      mainSheet,
      mainSha,
      allBranches,
      wtMap,
      todayBase: base,
      session: {
        branch: open.path || open.hasAppliedEdits ? open.branch : targetBranch,
        path: open.path,
        created: false,
        base: open.branch,
        baseKind: open.behindCount > 0 && open.hasAppliedEdits ? "open-review-behind" : "open-review",
        compareRef: open.branch,
        behindMain: open.behindCount,
        hasAppliedEdits: open.hasAppliedEdits,
        appliedFiles: open.appliedFiles,
        staleMarks: open.behindCount > 0 ? visibleOpenStale : [],
        carryMarks: open.behindCount > 0 ? open.carryMarks : [],
        carryMarkCount: open.behindCount > 0 ? open.carryMarks.length : 0,
        carriedMarks: 0,
        sourceReviewBranch: open.branch,
      },
    };
  }

  // Create today's new branch in the first eligible folder.
  assertNoGitRedirections(repoInfo.gitDirReal, repoInfo.commonDirReal, targetBranch);
  const dest = makeDest(targetBranch);
  if (fs.lstatSync(dest, { throwIfNoEntry: false }) && ((wtPath && targetBranch === base) || isUnownedWorktree(dest))) {
    throw new MarkError(`review worktree folder already exists but is not on ${targetBranch}; remove it or finish that session`, 409);
  }

  const startFromMain = !open || openNeedsMainBase;
  const startRef = startFromMain ? main : open.branch;
  await addWorktree(repo, dest, targetBranch, startRef);
  const wtInfo = assertSafeRepo(dest, { expectedCommonDir: repoInfo.commonDirReal });
  assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, targetBranch);
  const baseline = await baselinePack(dest, targetBranch, repoInfo.commonDirReal);

  let carried = { carriedMarks: 0, staleMarks: [] };
  if (open) {
    if (startFromMain) {
      carried = await carryMarksOntoWorktree(dest, targetBranch, open, { expectedCommonDir: repoInfo.commonDirReal });
    } else if (open.path && open.pending > 0) {
      // Carry uncommitted marks from open.path onto the new branch without touching open.path.
      const headSheet = await readSheetAtRef(repo, open.branch);
      const liveSheet = (() => { try { return readSheet(open.path); } catch { return null; } })();
      if (liveSheet != null) {
        const destSheet = (() => { try { return readSheet(dest); } catch { return null; } })();
        const pendingAnalysis = analyzeReviewMarks(headSheet, liveSheet, destSheet);
        if (pendingAnalysis.carryMarks.length || pendingAnalysis.staleMarks.length) {
          carried = await carryMarksOntoWorktree(dest, targetBranch, {
            branch: open.branch,
            carryMarks: pendingAnalysis.carryMarks,
            staleMarks: tagStaleMarks(pendingAnalysis.staleMarks, open.branch),
          }, { expectedCommonDir: repoInfo.commonDirReal });
        }
      }
    }
  }

  const destSheet = (() => { try { return readSheet(dest); } catch { return null; } })();
  const ancestorOfBranches = open ? [targetBranch, open.branch] : [targetBranch];
  const skipBranches = [...ancestorOfBranches, ...skippedTodayBranches];
  return {
    skipBranches,
    ancestorOfBranches,
    currentSheet: destSheet,
    allBranchesEmpty: !open,
    mainSheet,
    mainSha,
    allBranches,
    wtMap,
    todayBase: base,
    session: {
      branch: targetBranch,
      path: dest,
      created: true,
      base: startRef,
      baseKind: !open ? "main" : (startFromMain ? "main-plus-carry" : (open.behindCount > 0 ? "open-review-behind" : "open-review")),
      compareRef: targetBranch,
      behindMain: startFromMain ? 0 : (open?.behindCount ?? 0),
      hasAppliedEdits: startFromMain ? false : Boolean(open?.hasAppliedEdits),
      appliedFiles: startFromMain ? [] : (open?.appliedFiles ?? []),
      baseline,
      carriedMarks: carried.carriedMarks,
      carryMarkCount: carried.carriedMarks,
      staleMarks: carried.staleMarks,
      sourceReviewBranch: open ? open.branch : null,
    },
  };
}

// Linked checkouts share refs but have separate in-memory queues. Keep branch discovery, folder reservation,
// and Apply under one common-dir lock so a second writer can't skip an active claim or edit the same worktree.
async function withReviewSessionLock(commonDir, fn) {
  const target = path.join(commonDir, "storybook-review-session");
  if (currentHeldLock(target)) return fn();
  try {
    return await withFileLock(target, fn, { staleMs: Infinity, checkProcessStart: true });
  } catch (err) {
    if (!isFileLockError(err)) throw err;
    throw new MarkError("Another Storybook save is in progress. Try saving again.", 409);
  }
}

export async function ensureSession(repo, { now = new Date(), create = true, wtPath, managedPath, allowedGitRoots } = {}) {
  const repoInfo = assertSafeRepo(repo, { allowedGitRoots });
  if (create) await assertSupportedRefFormat(repo);
  const main = await resolveMainRef(repo);
  const dismissed = readDismissedStale(repoInfo.commonDirReal);
  const warnings = [];
  const resolve = () => resolveSession(repo, { now, create, wtPath, managedPath, allowedGitRoots, repoInfo, main, dismissed, warnings });
  const resolved = create ? await withReviewSessionLock(repoInfo.commonDirReal, resolve) : await resolve();

  // M1: Single place that completes `staleMarks` for EVERY session state so older marks needing a look
  // never disappear in behind-main or new-day states until dealt with or dismissed.
  const staleMarks = resolved.allBranchesEmpty
    ? filterDismissedStale(resolved.session.staleMarks, dismissed)
    : await collectCarryoverStaleMarks(repo, resolved.skipBranches, resolved.currentSheet, main, {
      mainSha: resolved.mainSha,
      mainSheet: resolved.mainSheet,
      expectedCommonDir: repoInfo.commonDirReal,
      dismissed,
      seedStale: resolved.session.staleMarks,
      allBranches: resolved.allBranches,
      wtMap: resolved.wtMap,
      ancestorOfBranches: resolved.ancestorOfBranches,
      warnings,
      todayBase: resolved.todayBase,
    });

  const out = { ...resolved.session, staleMarks, ...(warnings.length ? { warnings } : {}) };
  Object.defineProperty(out, "_mainSheet", { value: resolved.mainSheet, enumerable: false });
  return out;
}

/**
 * The newest review branch that really still has open work: uncommitted marks, unmerged applied edits outside
 * docs/review/, or net open marks vs its merge-base that are not already in origin/<default>.
 * Branches whose marks are all cleared or already in main (and with no applied edits) count as finished.
 */
async function newestOpenReview(repo, main, { expectedCommonDir = null, allBranches = null, wtMap = null, mainSha = null, mainSheet = undefined, warnings = null, todayBase = null } = {}) {
  let resolvedMainSheet = mainSheet;
  if (resolvedMainSheet === undefined) {
    const msRes = await readSheetAtRefChecked(repo, main);
    if (!msRes.ok) throw new MarkError(UNKNOWN_BRANCH_MSG, 503);
    resolvedMainSheet = msRes.text;
  }
  const resolvedWtMap = wtMap ?? await worktreeMap(repo);
  for (const b of (allBranches ?? await reviewBranches(repo))) {
    const p = lookupWorktree(resolvedWtMap, b);
    const live = p && fs.existsSync(p) ? p : null;
    const info = await inspectReviewBranch(repo, b, main, { livePath: live, mainSha, mainSheet: resolvedMainSheet, expectedCommonDir });
    if (info.statusUnknown) throw new MarkError(info.unknownReason || UNKNOWN_BRANCH_MSG, 503);
    if (info.statusSkipped) {
      const pendingPath = await skippedBranchPendingPath(live, info.pending);
      pushUniqueWarning(warnings, branchSkipWarning(b, info.skipReason, { isToday: isTodayBranch(b, todayBase), pendingPath }));
      continue;
    }
    if (info.isOpen) return info;
  }
  return null;
}

async function baselinePack(wt, branch = null, expectedCommonDir = null) {
  const chk = await reviewPack(wt, "--check");
  if (chk.missing) return { ran: false, reason: "python or tools/review_pack.py not found; review pack not regenerated" };
  if (chk.ok) return { ran: false, reason: "review pack already current" };
  const wtInfo = assertSafeRepo(wt, { expectedCommonDir });
  await assertSupportedRefFormat(wt);
  assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, branch);
  await recoverStagedTx(wt, wtInfo.gitDirReal);
  const w = await reviewPack(wt, "--write");
  if (!w.ok) {
    await runGit(wt, ["checkout", "HEAD", "--", REVIEW_DIR]); // a fresh worktree: nothing of the owner's to keep yet
    return { ran: true, ok: false, reason: `review_pack --write failed (exit ${w.code}): ${tail(w.out)}` };
  }
  const headBefore = await git(wt, ["rev-parse", "HEAD"]);
  writeStagedTx(wtInfo.gitDirReal, { version: 1, kind: "baseline", headBefore, files: [REVIEW_DIR] });
  try {
    await git(wt, ["add", "--", REVIEW_DIR]);
    if ((await runGit(wt, ["diff", "--cached", "--quiet"])).ok) {
      clearStagedTx(wtInfo.gitDirReal);
      return { ran: true, ok: true, committed: null };
    }
    await git(wt, ["commit", "-q", "-m", "storybook review: review_pack --write baseline (the pack on main was stale)"]);
    clearStagedTx(wtInfo.gitDirReal);
    return { ran: true, ok: true, committed: await git(wt, ["rev-parse", "HEAD"]) };
  } catch (err) {
    await runGit(wt, ["reset", "-q", "HEAD", "--", REVIEW_DIR], { literalPathspecs: true });
    clearStagedTx(wtInfo.gitDirReal);
    throw err;
  }
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

export function readRegularFd(full, label) {
  let fd;
  try {
    fd = fs.openSync(full, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw new MarkError(`${label} is a symlink and cannot be accessed safely.`, 403);
    }
    if (err?.code === "ENOENT") {
      const missing = new Error(`ENOENT: ${label} not found`);
      missing.code = "ENOENT";
      throw missing;
    }
    throw err;
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new MarkError(`${label} is not a regular file and cannot be accessed safely.`, 403);
    }
    return { buf: fs.readFileSync(fd), mode: fst.mode & 0o777 };
  } finally {
    fs.closeSync(fd);
  }
}

export function assertSafeWorktreeFile(wt, rel) {
  const target = resolveWorktreeEntryNoFollow(wt, rel);
  if (!target) {
    if (typeof wt === "string" && isSafeTxRelPath(String(rel ?? "")) && !fs.lstatSync(wt, { throwIfNoEntry: false })) {
      const missing = new Error(`ENOENT: ${rel} not found`);
      missing.code = "ENOENT";
      throw missing;
    }
    throw new MarkError(`${rel} contains a symlink or escapes the project root and cannot be accessed safely.`, 403);
  }
  if (target.parentMissing) return { ...target, st: null };
  const st = fs.lstatSync(target.full, { throwIfNoEntry: false });
  if (!st) return { ...target, st: null };
  if (st.isSymbolicLink()) {
    throw new MarkError(`${rel} is a symlink and cannot be accessed safely.`, 403);
  }
  if (!st.isFile()) {
    throw new MarkError(`${rel} is not a regular file and cannot be accessed safely.`, 403);
  }
  let realFull;
  try {
    realFull = fs.realpathSync.native(target.full);
  } catch {
    throw new MarkError(`${rel} escapes the project root and cannot be accessed safely.`, 403);
  }
  if (!sameReal(realFull, target.full) || (realFull !== target.realRoot && !realFull.startsWith(target.realRoot + path.sep))) {
    throw new MarkError(`${rel} escapes the project root and cannot be accessed safely.`, 403);
  }
  return { ...target, st };
}

function readSheetBufferWithStat(wt) {
  const safe = assertSafeWorktreeFile(wt, SHEET);
  if (!safe.st) {
    const missing = new Error(`ENOENT: ${SHEET} not found`);
    missing.code = "ENOENT";
    throw missing;
  }
  return readRegularFd(safe.full, SHEET);
}

export const readSheet = (wt) => readSheetBufferWithStat(wt).buf.toString("utf8");

function writeSheet(wt, content, mode) {
  const safe = assertSafeWorktreeFile(wt, SHEET);
  if (safe.parentMissing) {
    const missing = new Error(`ENOENT: ${SHEET} parent directory not found`);
    missing.code = "ENOENT";
    throw missing;
  }
  // Never pass O_TRUNC at open time: refuse symlinks/special files before truncating anything.
  const openMode = mode !== undefined && Number.isInteger(mode) ? (mode & 0o777) : 0o644;
  let fd;
  try {
    fd = fs.openSync(safe.full, fs.constants.O_WRONLY | fs.constants.O_CREAT | O_NOFOLLOW | O_NONBLOCK, openMode);
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw new MarkError(`${SHEET} is a symlink and cannot be accessed safely.`, 403);
    }
    throw err;
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new MarkError(`${SHEET} is not a regular file and cannot be accessed safely.`, 403);
    }
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, content, "utf8");
    if (mode !== undefined && Number.isInteger(mode)) fs.fchmodSync(fd, mode & 0o777);
  } finally {
    fs.closeSync(fd);
  }
}

export const tail = (s) => String(s ?? "").trim().split("\n").slice(-2).join(" ").slice(0, 240);

/** Split NUL-delimited git output (`-z`) into path entries without trimming spaces or C-unescaping. */
export function parseNulPaths(out) {
  return String(out ?? "").split("\0").filter(Boolean);
}

/** Pending (uncommitted) sheet changes in the worktree vs HEAD (includes staged and unstaged changes). */
export async function pendingRows(wt) {
  const r = await runGit(wt, ["diff", "--numstat", "HEAD", "--", SHEET]);
  const m = /^(\d+)\s+(\d+)/.exec(r.out.trim());
  return m ? Number(m[1]) : 0;
}

async function hasPendingOrUnreadableSheet(wt) {
  if (!wt || !fs.existsSync(wt)) return false;
  const r = await runGit(wt, ["diff", "--numstat", "HEAD", "--", SHEET]);
  if (!r.ok) {
    if (isTransientGitResult(r)) throw new MarkError(UNKNOWN_BRANCH_MSG, 503);
    return true;
  }
  const m = /^(\d+)\s+(\d+)/.exec(r.out.trim());
  return Boolean(m && Number(m[1]) > 0);
}

async function skippedBranchPendingPath(live, pendingCount = 0) {
  if (!live) return null;
  if (pendingCount > 0) return path.resolve(live);
  return (await hasPendingOrUnreadableSheet(live)) ? path.resolve(live) : null;
}

/** Commit pending marks in a worktree as one session commit (after `review_pack --write` so the branch passes --check). */
export async function commitIn(wt, branch, { reason = "", expectedCommonDir = null } = {}) {
  const wtInfo = assertSafeRepo(wt, { expectedCommonDir });
  await assertSupportedRefFormat(wt);
  assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, branch);
  await recoverStagedTx(wt, wtInfo.gitDirReal);
  const pending = await pendingRows(wt);
  if (!pending) return { committed: null, pending: 0 };
  const sheetBeforeInfo = readSheetBufferWithStat(wt);
  const sheetBefore = sheetBeforeInfo.buf.toString("utf8");
  const sheetBeforeMode = sheetBeforeInfo.mode;
  const before = listMarks(sheetBefore);
  const w = await reviewPack(wt, "--write");
  if (!w.ok && !w.missing) {
    // A failed regeneration is never committed: put the owner's marked sheet back, drop the half-written pack files.
    assertSafeWorktreeFile(wt, SHEET);
    const dirtyRes = await runGit(wt, ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--", REVIEW_DIR]);
    const dirty = dirtyRes.ok ? parseNulPaths(dirtyRes.out).filter((x) => x && x !== SHEET) : [];
    if (dirty.length) await runGit(wt, ["checkout", "HEAD", "--", ...dirty], { literalPathspecs: true });
    writeSheet(wt, sheetBefore, sheetBeforeMode);
    throw new MarkError(`review_pack --write failed (exit ${w.code ?? "?"}): ${tail(w.out) || "no output"}. Nothing committed; your marks are kept in the review worktree.`, 409);
  }
  const after = listMarks(readSheet(wt));
  const lost = before.filter((m) => !after.some((a) => a.key === m.key && a.status === m.status));
  const n = { ok: 0, redo: 0, edit: 0, cleared: 0 };
  const head = await runGit(wt, ["show", `HEAD:${SHEET}`]);
  const prev = new Map(head.ok ? listMarks(head.out).map((m) => [m.key, m]) : []);
  // Track pre-existing owner_rewrite (e.g. DRAFT rows) so "OK (draft)" counts as OK, not edit (W4 friction 7).
  const prevRewrite = new Map();
  if (head.ok) {
    const { header, records } = splitRecords(head.out);
    for (const rec of records) {
      const r = toObj(header, rec.cells);
      prevRewrite.set(rowKey(r), csvUnsafe(r.owner_rewrite));
    }
  }
  for (const m of after) {
    const p = prev.get(m.key);
    if (p && p.status === m.status && p.note === m.note && p.rewrite === m.rewrite && JSON.stringify(p.contracts) === JSON.stringify(m.contracts)) continue;
    const isEdit = Boolean(m.rewrite && m.rewrite !== (prevRewrite.get(m.key) ?? ""));
    const contractsChanged = JSON.stringify(p?.contracts ?? {}) !== JSON.stringify(m.contracts);
    const hasContractNote = Object.keys(m.contracts ?? {}).length > 0;
    if (m.status !== "OWNER-OK" || (contractsChanged && hasContractNote && !isEdit)) n.redo++;
    else if (isEdit) n.edit++;
    else n.ok++;
  }
  const afterKeys = new Set(after.map((m) => m.key));
  for (const k of prev.keys()) if (!afterKeys.has(k)) n.cleared++;
  const wtCommitInfo = assertSafeRepo(wt, { expectedCommonDir });
  assertNoGitRedirections(wtCommitInfo.gitDirReal, wtCommitInfo.commonDirReal, branch);
  const addTarget = w.missing ? SHEET : REVIEW_DIR; // no --write ran: only the sheet is ours to commit
  const headBefore = await git(wt, ["rev-parse", "HEAD"]);
  writeStagedTx(wtCommitInfo.gitDirReal, { version: 1, kind: "marks", headBefore, files: [addTarget] });
  try {
    await git(wt, ["add", "--", addTarget]);
    if ((await runGit(wt, ["diff", "--cached", "--quiet"])).ok) {
      clearStagedTx(wtCommitInfo.gitDirReal);
      return { committed: null, pending: 0 };
    }
    const subject = `storybook review ${branch.replace(/^storybook\/review-/, "")}: ${n.ok} OK, ${n.redo} redo, ${n.edit} edit${n.cleared ? `, ${n.cleared} cleared` : ""}`;
    const body = [
      "Owner marks from VibeSquad Storybook (status / owner_note / owner_rewrite / reviewed_hash in docs/review/text_review.csv).",
      "Apply OWNER-OK rewrites with: python tools/review_pack.py --apply docs/review/text_review.csv",
      w.missing ? "review_pack --write NOT run (python or tools/review_pack.py not found): run it before --check." : "review_pack --write ran (pack regenerated).",
      lost.length ? `WARNING: ${lost.length} mark(s) did not survive --write: ${lost.slice(0, 5).map((m) => `${m.file}:${m.line} ${m.data_path}`).join("; ")}` : "",
      reason,
    ].filter(Boolean).join("\n");
    await git(wt, ["commit", "-q", "-m", subject, "-m", body]);
    clearStagedTx(wtCommitInfo.gitDirReal);
    return { committed: await git(wt, ["rev-parse", "HEAD"]), subject, counts: n, lost: lost.length, write: w.missing ? "missing" : "ok", pending: 0 };
  } catch (err) {
    await runGit(wt, ["reset", "-q", "HEAD", "--", addTarget], { literalPathspecs: true });
    clearStagedTx(wtCommitInfo.gitDirReal);
    throw err;
  }
}

export const APPLY_TOOL_TIMEOUT_MS = 60_000;
export const APPLY_TOOL_MAX_OUTPUT = 64 * 1024;

/**
 * Run a project tool with an argument list (no shell), a strict timeout, and an output byte cap.
 * Drains stdout/stderr past the cap so the child never blocks on a full pipe.
 */
export function runReviewTool(cwd, args, { pythons = ["python3", "python"], timeoutMs = APPLY_TOOL_TIMEOUT_MS, maxOutputBytes = APPLY_TOOL_MAX_OUTPUT } = {}) {
  const env = buildSafePythonEnv(process.env);
  return new Promise((resolve) => {
    const tryAt = (k) => {
      if (k >= pythons.length) return resolve({ ok: false, missing: true, timedOut: false, truncated: false, code: null, out: "" });
      const child = spawn(pythons[k], args, { cwd, env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const chunks = [];
      let bytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;
      let killTimer = null;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        resolve(res);
      };
      const onData = (buf) => {
        if (bytes >= maxOutputBytes) { truncated = true; return; }
        const remain = maxOutputBytes - bytes;
        if (buf.length > remain) {
          chunks.push(buf.subarray(0, remain));
          bytes = maxOutputBytes;
          truncated = true;
        } else {
          chunks.push(buf);
          bytes += buf.length;
        }
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 1500);
        killTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();
      child.on("error", (err) => {
        if (err && err.code === "ENOENT") {
          clearTimeout(timer);
          clearTimeout(killTimer);
          settled = true;
          return tryAt(k + 1);
        }
        finish({ ok: false, missing: false, timedOut, truncated, code: null, out: Buffer.concat(chunks).toString("utf8") || String(err?.message ?? err) });
      });
      child.on("close", (code) => {
        const out = Buffer.concat(chunks).toString("utf8");
        finish({ ok: !timedOut && code === 0, missing: false, timedOut, truncated, code: typeof code === "number" ? code : null, out });
      });
    };
    tryAt(0);
  });
}

const stripStoryTodo = (s) => String(s ?? "").replace(/^STORY-TODO:\s*/, "");

/** Count OWNER-OK rows in a sheet that carry an edit ready for review_pack --apply. */
export function countApplyable(text) {
  const { header, records } = splitRecords(text);
  let count = 0;
  for (const rec of records) {
    const r = toObj(header, rec.cells);
    const st = csvUnsafe(r.status).trim();
    if (st !== "OWNER-OK") continue;
    const rw = csvUnsafe(r.owner_rewrite).trim();
    const cur = csvUnsafe(r.current_text);
    if (rw !== "" || (r.source === "data" && stripStoryTodo(cur) !== cur)) count++;
  }
  return count;
}

export const hasReviewTool = (dir) => Boolean(dir && fs.existsSync(path.join(dir, "tools/review_pack.py")));

export function resolveInsideWorktree(wt, rel) {
  const relStr = String(rel ?? "").trim();
  if (!relStr || path.isAbsolute(relStr)) return null;
  const root = path.resolve(wt);
  const full = path.resolve(root, relStr);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  if (!fs.existsSync(full)) return null;
  try {
    const realRoot = fs.realpathSync.native(root);
    const realFull = fs.realpathSync.native(full);
    if (realFull !== realRoot && !realFull.startsWith(realRoot + path.sep)) return null;
    return realFull;
  } catch {
    return null;
  }
}

export function getAtPath(obj, segs) {
  let cur = obj;
  for (const seg of segs) {
    if (cur == null || typeof cur !== "object") return { ok: false };
    if (Array.isArray(cur)) {
      if (typeof seg !== "number" || !Number.isInteger(seg) || seg < 0 || seg >= cur.length) return { ok: false };
      cur = cur[seg];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return { ok: false };
      cur = cur[seg];
    }
  }
  return typeof cur === "string" ? { ok: true, value: cur } : { ok: false };
}

function computeApplyDigest(head, sheetBuf, dataFileBufs) {
  const h = createHash("sha256");
  h.update("head\0");
  h.update(String(head));
  h.update("\0sheet\0");
  h.update(sheetBuf);
  for (const [rel, buf] of [...dataFileBufs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    h.update("\0file\0");
    h.update(rel);
    h.update("\0");
    h.update(buf);
  }
  return h.digest("hex");
}

async function runToolDryRun(cwd, changes, skipped, toolOpts = {}) {
  const dry = await runReviewTool(cwd, ["tools/review_pack.py", "--apply", SHEET], toolOpts);
  if (dry.missing) return { missing: true };
  if (dry.timedOut) {
    throw new MarkError("Preview timed out while running the project's review tool.", 504);
  }
  const { refused, aborted } = parseToolRefusals(dry.out);
  if (refused.length || aborted.size) {
    const refMap = new Map(refused.map((x) => [`${x.file}\0${x.dataPath}`, x.reason]));
    const kept = [];
    for (const ch of changes) {
      const why = refMap.get(`${ch.file}\0${normDataPath(ch.dataPath)}`) ?? aborted.get(ch.file);
      if (why) skipped.push({ ...ch, reason: why });
      else kept.push(ch);
    }
    changes.length = 0;
    changes.push(...kept);
  } else if (!dry.ok) {
    throw new MarkError(`review_pack --apply preview failed (exit ${dry.code ?? "?"}): ${tail(dry.out) || "no output"}`, 409);
  }
  return { missing: false };
}

function parseToolRefusals(out) {
  const refused = [];
  const aborted = new Map();
  for (const rawLine of String(out ?? "").split(/\r?\n/)) {
    const rm = /^\s*REFUSED\s+(\S+)\s+(\[.*\]):\s*(.+)$/.exec(rawLine);
    if (rm) {
      refused.push({ file: rm[1], dataPath: normDataPath(rm[2]), reason: rm[3].trim() });
      continue;
    }
    const am = /^\s*ABORT\s+(\S+):\s*(.+)$/.exec(rawLine);
    if (am) aborted.set(am[1], am[2].trim());
  }
  return { refused, aborted };
}

async function previewIn(wt, branch, toolOpts = {}) {
  if (!hasReviewTool(wt)) {
    return {
      branch, exists: true, hasTool: false,
      reason: "This project does not have tools/review_pack.py.",
      digest: null, changes: [], skipped: [],
      counts: { files: 0, changes: 0, skipped: 0 },
    };
  }
  const sheetBuf = readSheetBufferWithStat(wt).buf;
  const sheetText = sheetBuf.toString("utf8");
  const { header, records } = splitRecords(sheetText);
  const changes = [];
  const skipped = [];
  const jsonCache = new Map(); // rel -> { ok, value, buf }
  const dataFileBufs = new Map();

  for (const rec of records) {
    const r = toObj(header, rec.cells);
    const st = csvUnsafe(r.status).trim();
    if (st !== "OWNER-OK") continue;
    const rawRewrite = csvUnsafe(r.owner_rewrite);
    const cur = csvUnsafe(r.current_text);
    const hasTyped = rawRewrite.trim() !== "";
    const isTodoStrip = !hasTyped && r.source === "data" && stripStoryTodo(cur) !== cur;
    if (!hasTyped && !isTodoStrip) continue;
    const after = hasTyped ? stripStoryTodo(rawRewrite) : stripStoryTodo(cur);
    const baseItem = {
      file: String(r.file ?? ""),
      line: String(r.line ?? ""),
      dataPath: String(r.data_path ?? ""),
      id: String(r.id ?? ""),
      speaker: String(r.speaker ?? ""),
      before: cur,
      after,
    };
    if (r.source !== "data") {
      skipped.push({ ...baseItem, reason: "Code file (not JSON data) — must be updated in code" });
      continue;
    }
    let segs;
    try {
      segs = JSON.parse(r.data_path);
      if (!Array.isArray(segs)) throw new Error("not array");
    } catch {
      skipped.push({ ...baseItem, reason: "Row has an invalid data path" });
      continue;
    }
    let parsed = jsonCache.get(r.file);
    if (!parsed) {
      let safe;
      try {
        safe = assertSafeWorktreeFile(wt, r.file);
      } catch (err) {
        if (err instanceof MarkError) {
          parsed = { ok: false, reason: "Target file is a symlink or escapes the review worktree" };
        } else {
          throw err;
        }
      }
      if (!parsed) {
        if (!safe?.st) {
          parsed = { ok: false, reason: "Target file not found in the review worktree" };
        } else {
          try {
            const buf = readRegularFd(safe.full, r.file).buf;
            parsed = { ok: true, value: JSON.parse(buf.toString("utf8")), buf };
          } catch (err) {
            if (err instanceof MarkError) {
              parsed = { ok: false, reason: "Target file is a symlink or escapes the review worktree" };
            } else {
              parsed = { ok: false, reason: "Target file is not valid JSON" };
            }
          }
        }
      }
      jsonCache.set(r.file, parsed);
    }
    if (!parsed.ok) {
      skipped.push({ ...baseItem, reason: parsed.reason });
      continue;
    }
    const found = getAtPath(parsed.value, segs);
    if (!found.ok) {
      skipped.push({ ...baseItem, reason: "Path not found in the data file" });
      continue;
    }
    if (found.value !== cur) {
      skipped.push({ ...baseItem, reason: "Text in the data file changed since this row was exported" });
      continue;
    }
    dataFileBufs.set(r.file, parsed.buf);
    changes.push(baseItem);
  }

  // Dry-run the project's own review tool (no --yes) so tool-specific refusals or missing python are caught before apply.
  const dry = await runToolDryRun(wt, changes, skipped, toolOpts);
  if (dry.missing) {
    return {
      branch, exists: true, hasTool: false,
      reason: "Python was not found on this machine.",
      digest: null, changes: [], skipped: [],
      counts: { files: 0, changes: 0, skipped: 0 },
    };
  }

  const head = await git(wt, ["rev-parse", "HEAD"]);
  const activeBufs = new Map();
  for (const ch of changes) {
    const b = dataFileBufs.get(ch.file);
    if (b) activeBufs.set(ch.file, b);
  }
  const digest = computeApplyDigest(head, sheetBuf, activeBufs);
  const files = [...new Set(changes.map((c) => c.file))].sort();
  return {
    branch,
    exists: true,
    hasTool: true,
    digest,
    changes,
    skipped,
    counts: { files: files.length, changes: changes.length, skipped: skipped.length },
  };
}

export async function statusEntries(wt) {
  const r = await runGit(wt, ["status", "--porcelain", "-z", "-uall", "--no-renames"]);
  if (!r.ok) return [];
  const entries = [];
  const parts = r.out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const file = entry.slice(3);
    entries.push({ xy, file });
    if (xy[0] === "R" || xy[0] === "C") i++; // skip original path in -z rename/copy
  }
  return entries;
}

function resolveWorktreeEntryNoFollow(wt, rel) {
  const relStr = String(rel ?? "");
  if (!isSafeTxRelPath(relStr)) return null;
  let realRoot;
  try { realRoot = fs.realpathSync.native(wt); } catch { return null; }
  const full = path.resolve(realRoot, relStr);
  if (full === realRoot || !full.startsWith(realRoot + path.sep)) return null;
  const relParts = path.relative(realRoot, full).split(path.sep);
  if (!relParts.length || relParts.some((p) => !p || p === "." || p === "..")) return null;
  for (let i = 0; i < relParts.length - 1; i++) {
    const parent = path.join(realRoot, ...relParts.slice(0, i + 1));
    const pst = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (!pst) return { realRoot, full, parentMissing: true };
    if (pst.isSymbolicLink() || !pst.isDirectory()) return null;
    if (!sameReal(fs.realpathSync.native(parent), parent)) return null;
  }
  return { realRoot, full, parentMissing: false };
}

export const STAGED_TX_FILE = "vs-storybook-tx.json";
const MAX_TX_BYTES = 24 * 1024 * 1024;
const MAX_TX_SAVED_BYTES = 16 * 1024 * 1024;
const TX_KINDS = new Set(["author", "undo", "apply", "marks", "baseline"]);
const SHA40_RE = /^[0-9a-f]{40}$/;

function isSafeTxRelPath(rel) {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || rel.includes("\\") || path.isAbsolute(rel)) return false;
  return !rel.split("/").some((seg) => !seg || seg === "." || seg === "..");
}

function assertTxFileRegular(txPath) {
  const st = fs.lstatSync(txPath, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new MarkError("Storybook recovery journal is a symlink or invalid", 403);
  }
  return st;
}

export function writeStagedTx(gitDirReal, tx) {
  const txPath = path.join(gitDirReal, STAGED_TX_FILE);
  assertTxFileRegular(txPath);
  const tmpPath = path.join(gitDirReal, `.${STAGED_TX_FILE}.${process.pid}.${Date.now()}.tmp`);
  assertTxFileRegular(tmpPath);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(tx), { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmpPath, txPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function clearStagedTx(gitDirReal) {
  const txPath = path.join(gitDirReal, STAGED_TX_FILE);
  assertTxFileRegular(txPath);
  fs.rmSync(txPath, { force: true });
}

export async function buildStagedTx(wt, { kind, headBefore, files, preUntracked = new Set(), preDeleted = new Set(), preDirty = new Set(), savedBuffers = new Map(), savedModes = new Map() }) {
  const uniqueFiles = [...new Set(files)].filter(isSafeTxRelPath);
  const createdFiles = [];
  const cleanAtHead = [];
  const preDeletedOut = [];
  const savedFiles = {};
  let savedBytes = 0;
  for (const rel of uniqueFiles) {
    if (preDeleted.has(rel)) {
      preDeletedOut.push(rel);
      continue;
    }
    if (preDirty.has(rel) || preUntracked.has(rel)) {
      const buf = savedBuffers.get(rel);
      if (buf && Buffer.isBuffer(buf) && savedBytes + buf.length <= MAX_TX_SAVED_BYTES) {
        savedBytes += buf.length;
        const mode = savedModes.get(rel);
        savedFiles[rel] = mode !== undefined ? { b64: buf.toString("base64"), mode } : { b64: buf.toString("base64") };
      }
      continue;
    }
    const inHead = (await runGit(wt, ["cat-file", "-e", `${headBefore}:${rel}`])).ok;
    if (inHead) cleanAtHead.push(rel);
    else createdFiles.push(rel);
  }
  return {
    version: 1,
    kind,
    headBefore,
    files: uniqueFiles,
    createdFiles,
    cleanAtHead,
    preDeleted: preDeletedOut,
    savedFiles,
  };
}

function removeWorktreeEntryNoFollow(wt, rel) {
  const target = resolveWorktreeEntryNoFollow(wt, rel);
  if (!target || target.parentMissing) return;
  const lst = fs.lstatSync(target.full, { throwIfNoEntry: false });
  if (lst?.isSymbolicLink()) fs.unlinkSync(target.full);
  else if (lst) fs.rmSync(target.full, { recursive: true, force: true });
}

function restoreWorktreeFileNoFollow(wt, rel, buf, mode) {
  const target = resolveWorktreeEntryNoFollow(wt, rel);
  if (!target) return;
  fs.mkdirSync(path.dirname(target.full), { recursive: true });
  const verified = resolveWorktreeEntryNoFollow(wt, rel);
  if (!verified || verified.parentMissing) return;
  const lst = fs.lstatSync(verified.full, { throwIfNoEntry: false });
  if (lst?.isSymbolicLink()) fs.unlinkSync(verified.full);
  else if (lst && !lst.isFile()) return;
  const openMode = mode !== undefined && Number.isInteger(mode) ? (mode & 0o777) : 0o644;
  let fd;
  try {
    fd = fs.openSync(verified.full, fs.constants.O_WRONLY | fs.constants.O_CREAT | O_NOFOLLOW | O_NONBLOCK, openMode);
  } catch (err) {
    if (err?.code === "ELOOP") return;
    throw err;
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return;
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, buf);
    if (mode !== undefined && Number.isInteger(mode)) fs.fchmodSync(fd, mode & 0o777);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Snapshot tracked/review working-tree state before a mutation so rollback restores bytes, file modes, and earlier deletes.
 */
export function snapshotWorktreeFiles(wt, preStatus, { includeReviewUntracked = false, extraFiles = [] } = {}) {
  const preUntracked = new Set();
  const preDeleted = new Set();
  const preDirty = new Set();
  const savedBuffers = new Map();
  const savedModes = new Map();
  for (const { xy, file } of preStatus) {
    const target = resolveWorktreeEntryNoFollow(wt, file);
    const lst = target && !target.parentMissing ? fs.lstatSync(target.full, { throwIfNoEntry: false }) : null;
    const isReg = Boolean(lst && !lst.isSymbolicLink() && lst.isFile());
    if (xy === "??") {
      preUntracked.add(file);
      if (includeReviewUntracked && file.startsWith(`${REVIEW_DIR}/`) && isReg) {
        const snap = readRegularFd(target.full, file);
        savedBuffers.set(file, snap.buf);
        savedModes.set(file, snap.mode);
      }
      continue;
    }
    preDirty.add(file);
    if (!lst && (xy[0] === "D" || xy[1] === "D")) {
      preDeleted.add(file);
    } else if (isReg) {
      const snap = readRegularFd(target.full, file);
      savedBuffers.set(file, snap.buf);
      savedModes.set(file, snap.mode);
    }
  }
  for (const rel of extraFiles) {
    if (savedBuffers.has(rel)) continue;
    const target = resolveWorktreeEntryNoFollow(wt, rel);
    const lst = target && !target.parentMissing ? fs.lstatSync(target.full, { throwIfNoEntry: false }) : null;
    if (lst && !lst.isSymbolicLink() && lst.isFile()) {
      const snap = readRegularFd(target.full, rel);
      savedBuffers.set(rel, snap.buf);
      savedModes.set(rel, snap.mode);
    }
  }
  return { preUntracked, preDeleted, preDirty, savedBuffers, savedModes };
}

/**
 * Recover from an interrupted transaction left between `git add` and `git commit` (recorded in gitDirReal/vs-storybook-tx.json).
 * Never touches unrelated manually staged files.
 */
export async function recoverStagedTx(wt, gitDirReal) {
  const txPath = path.join(gitDirReal, STAGED_TX_FILE);
  const st = assertTxFileRegular(txPath);
  if (!st) return { recovered: false };
  if (st.size > MAX_TX_BYTES) {
    throw new MarkError("Storybook recovery journal is too large; inspect and remove vs-storybook-tx.json", 409);
  }
  let tx;
  try {
    tx = JSON.parse(readRegularFd(txPath, STAGED_TX_FILE).buf.toString("utf8"));
  } catch (err) {
    if (err instanceof MarkError) throw err;
    throw new MarkError("Storybook recovery journal is corrupt; inspect and remove vs-storybook-tx.json", 409);
  }
  if (!tx || typeof tx !== "object" || tx.version !== 1 || !TX_KINDS.has(tx.kind) || !SHA40_RE.test(tx.headBefore) || !Array.isArray(tx.files) || !tx.files.every(isSafeTxRelPath)) {
    throw new MarkError("Invalid Storybook recovery journal; inspect and remove vs-storybook-tx.json", 409);
  }
  const curHead = (await runGit(wt, ["rev-parse", "HEAD"])).out.trim();
  if (curHead !== tx.headBefore) {
    clearStagedTx(gitDirReal);
    return { recovered: true, action: "cleared-after-commit", kind: tx.kind };
  }
  const scope = [...new Set(tx.files)].filter(isSafeTxRelPath);
  if (tx.kind === "marks" || tx.kind === "baseline") {
    if (scope.length) await runGit(wt, ["reset", "-q", "HEAD", "--", ...scope], { literalPathspecs: true });
    clearStagedTx(gitDirReal);
    return { recovered: true, action: "unstaged", kind: tx.kind, files: scope };
  }
  const scopeSet = new Set(scope);
  const createdFiles = new Set(Array.isArray(tx.createdFiles) ? tx.createdFiles.filter((f) => scopeSet.has(f) && isSafeTxRelPath(f)) : []);
  const cleanAtHead = new Set(Array.isArray(tx.cleanAtHead) ? tx.cleanAtHead.filter((f) => scopeSet.has(f) && isSafeTxRelPath(f)) : []);
  const preDeleted = new Set(Array.isArray(tx.preDeleted) ? tx.preDeleted.filter((f) => scopeSet.has(f) && isSafeTxRelPath(f)) : []);
  const savedBuffers = new Map();
  const savedModes = new Map();
  if (tx.savedFiles && typeof tx.savedFiles === "object" && !Array.isArray(tx.savedFiles)) {
    for (const [rel, entry] of Object.entries(tx.savedFiles)) {
      if (!scopeSet.has(rel) || !isSafeTxRelPath(rel) || !entry || typeof entry !== "object" || typeof entry.b64 !== "string") continue;
      savedBuffers.set(rel, Buffer.from(entry.b64, "base64"));
      if (typeof entry.mode === "number" && Number.isInteger(entry.mode)) savedModes.set(rel, entry.mode & 0o777);
    }
  }
  await rollbackWorktree(wt, tx.headBefore, new Set(), savedBuffers, {
    preDeleted,
    savedModes,
    stagedOnly: scope,
    cleanAtHead,
    createdFiles,
  });
  clearStagedTx(gitDirReal);
  return { recovered: true, action: "rolled-back", kind: tx.kind, files: scope };
}

/** Capture the current index tree SHA when any staged changes exist (L2: keep staged files staged on rollback). */
export async function snapshotIndexTree(wt, preStatus = []) {
  const hasStaged = preStatus.some(({ xy }) => xy && xy[0] !== " " && xy[0] !== "?" && xy[0] !== "!");
  if (!hasStaged) return null;
  const hasUnmerged = preStatus.some(({ xy }) => xy && (xy[0] === "U" || xy[1] === "U" || xy === "AA" || xy === "DD"));
  if (hasUnmerged) return null;
  const r = await runGit(wt, ["write-tree"]);
  if (!r.ok) return null;
  const sha = r.out.trim();
  return SHA40_RE.test(sha) ? sha : null;
}

export async function rollbackWorktree(wt, headBefore, preUntracked, savedBuffers, opts = {}) {
  const { preDeleted = new Set(), savedModes = new Map(), stagedOnly = null, cleanAtHead = new Set(), createdFiles = new Set(), preIndexTree = null } = opts ?? {};
  if (Array.isArray(stagedOnly)) {
    const scope = [...new Set(stagedOnly)].filter(isSafeTxRelPath);
    if (scope.length) {
      await runGit(wt, ["reset", "-q", "HEAD", "--", ...scope], { literalPathspecs: true });
    }
    for (const rel of scope) {
      if (preDeleted.has(rel)) {
        removeWorktreeEntryNoFollow(wt, rel);
      } else if (savedBuffers.has(rel)) {
        const val = savedBuffers.get(rel);
        if (val === null) removeWorktreeEntryNoFollow(wt, rel);
        else restoreWorktreeFileNoFollow(wt, rel, val, savedModes.get(rel));
      } else if (cleanAtHead.has(rel)) {
        await runGit(wt, ["checkout", "HEAD", "--", rel], { literalPathspecs: true });
      } else if (createdFiles.has(rel)) {
        removeWorktreeEntryNoFollow(wt, rel);
      }
    }
    return;
  }
  const hasPreIndex = Boolean(preIndexTree && SHA40_RE.test(preIndexTree));
  const curHead = (await runGit(wt, ["rev-parse", "HEAD"])).out.trim();
  if (curHead && headBefore && curHead !== headBefore) {
    await runGit(wt, ["reset", "--hard", "-q", headBefore]);
  } else if (!hasPreIndex) {
    await runGit(wt, ["reset", "-q", "HEAD"]);
  }
  let indexRestored = false;
  if (hasPreIndex) {
    const rt = await runGit(wt, ["read-tree", preIndexTree]);
    if (rt.ok) indexRestored = true;
    else await runGit(wt, ["reset", "-q", "HEAD"]);
  }
  const dirty = await statusEntries(wt);
  const trackedToRestore = [];
  for (const { xy, file } of dirty) {
    if (xy === "??") {
      if (!preUntracked.has(file)) removeWorktreeEntryNoFollow(wt, file);
    } else if (!preDeleted.has(file) && !savedBuffers.has(file) && !(indexRestored && xy[0] !== " " && xy[0] !== "?")) {
      trackedToRestore.push(file);
    }
  }
  if (trackedToRestore.length) {
    await runGit(wt, ["checkout", "HEAD", "--", ...trackedToRestore], { literalPathspecs: true });
  }
  for (const rel of preDeleted) {
    removeWorktreeEntryNoFollow(wt, rel);
  }
  for (const [rel, val] of savedBuffers.entries()) {
    if (val === null) {
      removeWorktreeEntryNoFollow(wt, rel);
      continue;
    }
    restoreWorktreeFileNoFollow(wt, rel, val, savedModes.get(rel));
  }
}

async function previewFromRef(repo, ref, branch, carryMarks = [], toolOpts = {}) {
  const shaRes = await runGit(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!shaRes.ok) {
    return {
      branch, exists: false, hasTool: false,
      reason: `Could not read ${ref}.`,
      digest: null, changes: [], skipped: [],
      counts: { files: 0, changes: 0, skipped: 0 },
      baseRef: ref, freshBase: true,
    };
  }
  const sha = shaRes.out.trim();
  const hasTool = (await runGit(repo, ["rev-parse", "--verify", "--quiet", `${sha}:tools/review_pack.py`])).ok;
  if (!hasTool) {
    return {
      branch, exists: true, hasTool: false,
      reason: "This project does not have tools/review_pack.py.",
      digest: null, changes: [], skipped: [],
      counts: { files: 0, changes: 0, skipped: 0 },
      baseRef: ref, freshBase: true,
    };
  }
  const mainSheetRes = await runGit(repo, ["show", `${sha}:${SHEET}`]);
  if (!mainSheetRes.ok) {
    return {
      branch, exists: false, hasTool: true,
      digest: null, changes: [], skipped: [],
      counts: { files: 0, changes: 0, skipped: 0 },
      baseRef: ref, freshBase: true,
    };
  }
  const carried = applyCarriedMarks(mainSheetRes.out, carryMarks);
  const sheetBuf = Buffer.from(carried.text, "utf8");
  const { header, records } = splitRecords(carried.text);
  const changes = [];
  const skipped = [];
  const jsonCache = new Map();
  const dataFileBufs = new Map();

  for (const rec of records) {
    const r = toObj(header, rec.cells);
    const st = csvUnsafe(r.status).trim();
    if (st !== "OWNER-OK") continue;
    const rawRewrite = csvUnsafe(r.owner_rewrite);
    const cur = csvUnsafe(r.current_text);
    const hasTyped = rawRewrite.trim() !== "";
    const isTodoStrip = !hasTyped && r.source === "data" && stripStoryTodo(cur) !== cur;
    if (!hasTyped && !isTodoStrip) continue;
    const after = hasTyped ? stripStoryTodo(rawRewrite) : stripStoryTodo(cur);
    const baseItem = {
      file: String(r.file ?? ""),
      line: String(r.line ?? ""),
      dataPath: String(r.data_path ?? ""),
      id: String(r.id ?? ""),
      speaker: String(r.speaker ?? ""),
      before: cur,
      after,
    };
    if (r.source !== "data") {
      skipped.push({ ...baseItem, reason: "Code file (not JSON data) — must be updated in code" });
      continue;
    }
    let segs;
    try {
      segs = JSON.parse(r.data_path);
      if (!Array.isArray(segs)) throw new Error("not array");
    } catch {
      skipped.push({ ...baseItem, reason: "Row has an invalid data path" });
      continue;
    }
    let parsed = jsonCache.get(r.file);
    if (!parsed) {
      const fRes = await runGit(repo, ["show", `${sha}:${r.file}`]);
      if (!fRes.ok) {
        parsed = { ok: false, reason: "Target file not found in the latest game" };
      } else {
        try {
          const buf = Buffer.from(fRes.out, "utf8");
          parsed = { ok: true, value: JSON.parse(fRes.out), buf };
        } catch {
          parsed = { ok: false, reason: "Target file is not valid JSON" };
        }
      }
      jsonCache.set(r.file, parsed);
    }
    if (!parsed.ok) {
      skipped.push({ ...baseItem, reason: parsed.reason });
      continue;
    }
    const found = getAtPath(parsed.value, segs);
    if (!found.ok) {
      skipped.push({ ...baseItem, reason: "Path not found in the data file" });
      continue;
    }
    if (found.value !== cur) {
      skipped.push({ ...baseItem, reason: "Text in the data file changed since this row was exported" });
      continue;
    }
    dataFileBufs.set(r.file, parsed.buf);
    changes.push(baseItem);
  }

  // L4: Run the project's review tool dry run (no --yes) in a throwaway temp dir so tool refusals are
  // caught on the preview itself instead of failing after creating the fresh branch.
  if (changes.length > 0) {
    const toolRes = await runGit(repo, ["show", `${sha}:tools/review_pack.py`]);
    if (!toolRes.ok) {
      return {
        branch, exists: true, hasTool: false,
        reason: "This project does not have tools/review_pack.py.",
        digest: null, changes: [], skipped: [],
        counts: { files: 0, changes: 0, skipped: 0 },
        baseRef: ref, freshBase: true,
      };
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-sb-preview-"));
    try {
      const writeTmp = (rel, content) => {
        if (!isSafeTxRelPath(rel)) return;
        const full = path.join(tmpDir, ...rel.split("/"));
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };
      writeTmp("tools/review_pack.py", toolRes.out);
      writeTmp(SHEET, sheetBuf);
      for (const rel of new Set(changes.map((c) => c.file))) {
        const buf = dataFileBufs.get(rel);
        if (buf) writeTmp(rel, buf);
      }
      const dry = await runToolDryRun(tmpDir, changes, skipped, toolOpts);
      if (dry.missing) {
        return {
          branch, exists: true, hasTool: false,
          reason: "Python was not found on this machine.",
          digest: null, changes: [], skipped: [],
          counts: { files: 0, changes: 0, skipped: 0 },
          baseRef: ref, freshBase: true,
        };
      }
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  const activeBufs = new Map();
  for (const ch of changes) {
    const b = dataFileBufs.get(ch.file);
    if (b) activeBufs.set(ch.file, b);
  }
  const digest = computeApplyDigest(`fresh:${sha}`, sheetBuf, activeBufs);
  const files = [...new Set(changes.map((c) => c.file))].sort();
  return {
    branch,
    exists: true,
    hasTool: true,
    digest,
    changes,
    skipped,
    counts: { files: files.length, changes: changes.length, skipped: skipped.length },
    baseRef: ref,
    freshBase: true,
  };
}

async function applyIn(wt, branch, expectedDigest, toolOpts = {}, expectedCommonDir = null) {
  if (typeof expectedDigest !== "string" || !/^[0-9a-f]{64}$/.test(expectedDigest)) {
    throw new MarkError("Preview the changes first before applying.", 400);
  }
  const wtInfo = assertSafeRepo(wt, { expectedCommonDir });
  await assertSupportedRefFormat(wt);
  assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, branch);
  await recoverStagedTx(wt, wtInfo.gitDirReal);
  const preview = await previewIn(wt, branch, toolOpts);
  if (!preview.hasTool) {
    throw new MarkError(preview.reason || "This project does not have tools/review_pack.py.", 409);
  }
  if (preview.digest !== expectedDigest) {
    throw new MarkError("Your edits or the game files changed after you previewed. Preview again before applying.", 409);
  }
  if (!preview.changes.length) {
    throw new MarkError("There are no ready edits to put into the game files.", 409);
  }

  // Snapshot the worktree before any tool runs so rollback puts it back byte-for-byte, keeping uncommitted marks, staged files, deletes, and modes.
  const headBefore = await git(wt, ["rev-parse", "HEAD"]);
  const preStatus = await statusEntries(wt);
  const preIndexTree = await snapshotIndexTree(wt, preStatus);
  const { preUntracked, preDeleted, preDirty, savedBuffers, savedModes } = snapshotWorktreeFiles(wt, preStatus, { extraFiles: [SHEET] });
  let txGitDir = null;

  try {
    const applied = await runReviewTool(wt, ["tools/review_pack.py", "--apply", SHEET, "--yes"], toolOpts);
    if (applied.timedOut) {
      throw new MarkError("Putting edits into the game files timed out. Nothing was changed; your saved marks are kept.", 504);
    }
    if (!applied.ok) {
      throw new MarkError(`review_pack --apply --yes failed (exit ${applied.code ?? "?"}): ${tail(applied.out) || "no output"}. Nothing was changed; your saved marks are kept.`, 409);
    }

    const written = await runReviewTool(wt, ["tools/review_pack.py", "--write"], toolOpts);
    if (written.timedOut) {
      throw new MarkError("Updating the review pack timed out. Nothing was changed; your saved marks are kept.", 504);
    }
    if (!written.ok) {
      throw new MarkError(`review_pack --write failed (exit ${written.code ?? "?"}): ${tail(written.out) || "no output"}. Nothing was changed; your saved marks are kept.`, 409);
    }

    const previewedFiles = new Set(preview.changes.map((c) => c.file));
    const postStatus = await statusEntries(wt);
    const toCommit = postStatus
      .map((e) => e.file)
      .filter((f) => previewedFiles.has(f) || f === SHEET || f.startsWith(`${REVIEW_DIR}/`));
    const changedDataFiles = [...new Set(toCommit.filter((f) => previewedFiles.has(f)))].sort();
    if (!changedDataFiles.length) {
      throw new MarkError("The review tool did not change any game files. Nothing was committed; your saved marks are kept.", 409);
    }

    const commitFiles = [...new Set(toCommit)].sort();
    const wtCommitInfo = assertSafeRepo(wt, { expectedCommonDir });
    await assertSupportedRefFormat(wt);
    assertNoGitRedirections(wtCommitInfo.gitDirReal, wtCommitInfo.commonDirReal, branch);
    txGitDir = wtCommitInfo.gitDirReal;
    const tx = await buildStagedTx(wt, { kind: "apply", headBefore, files: commitFiles, preUntracked, preDeleted, preDirty, savedBuffers, savedModes });
    writeStagedTx(txGitDir, tx);
    await git(wt, ["add", "--", ...commitFiles], { literalPathspecs: true });
    if ((await runGit(wt, ["diff", "--cached", "--quiet", "--", ...commitFiles], { literalPathspecs: true })).ok) {
      throw new MarkError("Nothing to change. Your saved marks are kept.", 409);
    }
    const n = preview.changes.length;
    const nf = changedDataFiles.length;
    const subject = `storybook apply ${branch.replace(/^storybook\/review-/, "")}: ${n} edit${n === 1 ? "" : "s"} in ${nf} file${nf === 1 ? "" : "s"}`;
    const body = [
      "Applied OWNER-OK rewrites from VibeSquad Storybook on the review branch.",
      `Changed game files: ${changedDataFiles.join(", ")}`,
      "Ran tools/review_pack.py --apply docs/review/text_review.csv --yes and --write.",
    ].join("\n");
    // L5: Commit ONLY the files Apply wrote; anything else staged stays staged and out of the commit.
    const commitRes = await runGit(wt, ["commit", "--only", "-q", "-m", subject, "-m", body, "--", ...commitFiles], { literalPathspecs: true });
    if (!commitRes.ok) {
      // L6: Show calm plain wording to the owner; log raw git error and attach it only as details.
      const rawErr = tail(commitRes.err || commitRes.out) || `exit ${commitRes.code ?? "?"}`;
      console.warn(`[storybook] apply commit failed on ${branch}: ${rawErr}`);
      throw new MarkError("Could not save this change. Nothing was recorded.", 500, rawErr);
    }
    clearStagedTx(txGitDir);
    txGitDir = null;
    const committed = await git(wt, ["rev-parse", "HEAD"]);
    return {
      branch,
      committed,
      subject,
      files: changedDataFiles,
      allCommittedFiles: commitFiles,
      appliedCount: n,
      skippedCount: preview.skipped.length,
      pending: await pendingRows(wt),
    };
  } catch (err) {
    await rollbackWorktree(wt, headBefore, preUntracked, savedBuffers, { preDeleted, savedModes, preIndexTree });
    if (txGitDir) clearStagedTx(txGitDir);
    throw err;
  }
}

export const AUTO_COMMIT_MS = 10 * 60 * 1000;

/**
 * Marks API core, bound to one project repo. All writes are serialized per repo.
 *   get()            -> {branch, exists, head, pending, marks, hasApplyTool, applyableCount, autoCommitError?}
 *   set(marks)       -> {branch, results, pending, marks, hasApplyTool, applyableCount}
 *   commit()         -> {branch, committed, subject, counts, lost, write: "ok"|"missing"}
 *   previewApply()   -> {branch, exists, hasTool, digest, changes, skipped, counts, reason?}
 *   apply(digest)    -> {branch, committed, subject, files, allCommittedFiles, appliedCount, skippedCount, pending}
 */
export function marksFor(repo, { now = () => new Date(), autoCommitMs = AUTO_COMMIT_MS, toolTimeoutMs = APPLY_TOOL_TIMEOUT_MS, toolMaxOutputBytes = APPLY_TOOL_MAX_OUTPUT, pythons, ...o } = {}) {
  const toolOpts = { timeoutMs: toolTimeoutMs, maxOutputBytes: toolMaxOutputBytes, ...(pythons ? { pythons } : {}) };
  const session = () => sessions.get(lockKey(repo));
  const lockedApply = (fn) => locked(repo, () => {
    const repoInfo = assertSafeRepo(repo, { allowedGitRoots: o.allowedGitRoots });
    return withReviewSessionLock(repoInfo.commonDirReal, () => fn(repoInfo));
  });
  // Auto-commit commits whatever branch the session resolves to when it fires (after midnight that is still the branch
  // the marks were written on), and keeps its failure for the next get() so the owner sees it.
  const schedule = () => {
    const s = session();
    if (!s || !autoCommitMs) return;
    clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      locked(repo, async () => {
        const ses = await ensureSession(repo, { ...o, now: now(), create: false });
        if (ses.path) {
          const repoInfo = assertSafeRepo(repo, { allowedGitRoots: o.allowedGitRoots });
          await commitIn(ses.path, ses.branch, { reason: "auto-commit after the owner went idle", expectedCommonDir: repoInfo.commonDirReal });
        }
        s.autoError = null;
      }).catch((e) => { s.autoError = String(e?.message ?? e); console.warn(`[storybook] auto-commit failed: ${s.autoError}`); });
    }, autoCommitMs);
    s.timer.unref?.();
  };
  const autoError = () => session()?.autoError ?? null;
  return {
    get: () => locked(repo, async () => {
      const ses = await ensureSession(repo, { ...o, now: now(), create: false });
      const s = session();
      if (!ses.path) {
        if (s) s.autoError = null;
        return {
          branch: ses.branch, exists: false, head: null, pending: 0, marks: [],
          hasApplyTool: hasReviewTool(repo), applyableCount: 0,
          ...(ses.staleMarks?.length ? {
            staleMarks: ses.staleMarks,
            ...(ses.baseKind ? { compareKind: ses.baseKind } : {}),
            ...(ses.sourceReviewBranch ? { sourceReviewBranch: ses.sourceReviewBranch } : {}),
          } : {}),
          ...(ses.behindMain > 0 ? { behindMain: ses.behindMain } : {}),
          ...(ses.warnings?.length ? { warnings: ses.warnings } : {}),
        };
      }
      const pending = await pendingRows(ses.path);
      if (!pending && s) s.autoError = null;
      const ae = autoError();
      const sheetText = readSheet(ses.path);
      return {
        branch: ses.branch, exists: true, head: await git(ses.path, ["rev-parse", "HEAD"]),
        pending, marks: listMarks(sheetText),
        hasApplyTool: hasReviewTool(ses.path),
        applyableCount: countApplyable(sheetText),
        ...(ae ? { autoCommitError: ae } : {}),
        ...(ses.staleMarks?.length ? { staleMarks: ses.staleMarks } : {}),
        ...(ses.behindMain > 0 ? { behindMain: ses.behindMain } : {}),
        ...(ses.baseKind ? { compareKind: ses.baseKind } : {}),
        ...(ses.sourceReviewBranch ? { sourceReviewBranch: ses.sourceReviewBranch } : {}),
        ...(ses.warnings?.length ? { warnings: ses.warnings } : {}),
      };
    }),
    set: (marks) => {
      if (!Array.isArray(marks) || !marks.length) return Promise.reject(new MarkError("marks must be a non-empty array"));
      if (marks.length > MAX_BATCH) return Promise.reject(new MarkError(`at most ${MAX_BATCH} marks per request`));
      return locked(repo, async () => {
        const ses = await ensureSession(repo, { ...o, now: now() });
        const text = readSheet(ses.path);
        const needBase = marks.some((m) => m?.action === "clear");
        // clear = back to the row's pre-review state: the sheet where this review chain left main
        let baseText = null;
        if (needBase) {
          const mb = await runGit(ses.path, ["merge-base", "HEAD", `origin/${await defaultBranch(repo)}`]);
          const shown = mb.ok ? await runGit(ses.path, ["show", `${mb.out.trim()}:${SHEET}`]) : { ok: false };
          baseText = shown.ok ? shown.out : null;
        }
        const res = applyMarks(text, marks, { baseText });
        if (res.changed) writeSheet(ses.path, res.text);
        const s = session();
        if (s) s.autoError = null;
        schedule();
        // M2: Filter existing staleMarks in memory instead of re-running ensureSession a second time.
        const staleMarks = res.changed
          ? filterStaleDealtWith(ses.staleMarks, res.text, ses._mainSheet)
          : (ses.staleMarks ?? []);
        return {
          branch: ses.branch, results: res.results, changed: res.changed,
          pending: await pendingRows(ses.path), marks: listMarks(res.text),
          hasApplyTool: hasReviewTool(ses.path),
          applyableCount: countApplyable(res.text),
          created: ses.created, baseline: ses.baseline ?? null,
          ...(staleMarks.length ? { staleMarks } : {}),
          ...(ses.carriedMarks ? { carriedMarks: ses.carriedMarks } : {}),
          ...(ses.warnings?.length ? { warnings: ses.warnings } : {}),
        };
      });
    },
    commit: () => locked(repo, async () => {
      const ses = await ensureSession(repo, { ...o, now: now(), create: false });
      const s = session();
      if (!ses.path) {
        if (s) s.autoError = null;
        return { branch: ses.branch, committed: null, pending: 0, ...(ses.warnings?.length ? { warnings: ses.warnings } : {}) };
      }
      clearTimeout(s?.timer);
      const repoInfo = assertSafeRepo(repo, { allowedGitRoots: o.allowedGitRoots });
      const out = {
        branch: ses.branch,
        ...(await commitIn(ses.path, ses.branch, { expectedCommonDir: repoInfo.commonDirReal })),
        ...(ses.warnings?.length ? { warnings: ses.warnings } : {}),
      };
      if (s) s.autoError = null;
      return out;
    }),
    dismissStale: (body = {}) => locked(repo, async () => {
      const repoInfo = assertSafeRepo(repo, { allowedGitRoots: o.allowedGitRoots });
      assertNoGitRedirections(repoInfo.gitDirReal, repoInfo.commonDirReal);
      const rawItems = Array.isArray(body?.items) ? body.items : [body];
      if (!rawItems.length || rawItems.length > MAX_BATCH) {
        throw new MarkError("dismiss-stale needs 1 or more items", 400);
      }
      const ses = await ensureSession(repo, { ...o, now: now(), create: false });
      const currentStale = ses.staleMarks ?? [];
      const currentMap = new Map(currentStale.map((m) => [`${m.sourceBranch ?? ""}\u0000${m.key}`, m]));
      const dismissed = readDismissedStale(repoInfo.commonDirReal);
      const toAdd = [];
      const missing = [];
      for (const item of rawItems) {
        const sb = typeof item?.sourceBranch === "string" ? item.sourceBranch.trim() : "";
        const key = typeof item?.key === "string" ? item.key : "";
        if (!sb || !key || sb.length > 256 || key.length > 2048 || /[\r\n]/.test(sb) || /[\r\n]/.test(key)) {
          throw new MarkError("dismiss-stale item needs sourceBranch and key", 400);
        }
        const hasExplicitHash = item?.contentHash !== undefined && item?.contentHash !== null && item?.contentHash !== "";
        let contentHash = "";
        if (hasExplicitHash) {
          if (typeof item.contentHash !== "string" || item.contentHash.length > 128 || /[\r\n]/.test(item.contentHash)) {
            throw new MarkError("dismiss-stale item has invalid contentHash", 400);
          }
          contentHash = item.contentHash;
        } else {
          const found = currentMap.get(`${sb}\u0000${key}`);
          if (!found?.contentHash) {
            missing.push({ sourceBranch: sb, key });
            continue;
          }
          contentHash = found.contentHash;
        }
        toAdd.push(staleDismissKey(sb, key, contentHash));
      }
      if (missing.length > 0) {
        throw new MarkError(
          missing.length === 1
            ? "That item is no longer in the list. Refresh to see the latest list."
            : "Some items are no longer in the list. Refresh to see the latest list.",
          409,
        );
      }
      for (const dk of toAdd) dismissed.add(dk);
      if (toAdd.length) writeDismissedStale(repoInfo.commonDirReal, dismissed);
      return { ok: true, staleMarks: filterDismissedStale(currentStale, dismissed) };
    }),
    previewApply: () => locked(repo, async () => {
      const ses = await ensureSession(repo, { ...o, now: now(), create: false });
      // L4: When an older/behind branch is being carried over, preview against the latest game (never the old branch's copy).
      if (ses.baseKind === "main-plus-carry") {
        return previewFromRef(repo, ses.base, ses.freshBranch ?? ses.branch, ses.carryMarks ?? [], toolOpts);
      }
      if (!ses.path) {
        return {
          branch: ses.branch, exists: false, hasTool: hasReviewTool(repo),
          digest: null, changes: [], skipped: [],
          counts: { files: 0, changes: 0, skipped: 0 },
        };
      }
      return previewIn(ses.path, ses.branch, toolOpts);
    }),
    apply: (digest) => lockedApply(async (repoInfo) => {
      const ses = await ensureSession(repo, { ...o, now: now(), create: false });
      const s = session();
      clearTimeout(s?.timer);
      // L4: When an older/behind branch is being carried over, create a fresh branch from origin/<default> first.
      if (ses.baseKind === "main-plus-carry") {
        if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
          throw new MarkError("Preview the changes first before applying.", 400);
        }
        const expected = await previewFromRef(repo, ses.base, ses.freshBranch ?? ses.branch, ses.carryMarks ?? [], toolOpts);
        if (!expected.hasTool) {
          throw new MarkError(expected.reason || "This project does not have tools/review_pack.py.", 409);
        }
        if (expected.digest !== digest) {
          throw new MarkError("Your edits or the game files changed after you previewed. Preview again before applying.", 409);
        }
        if (!expected.changes.length) {
          throw new MarkError("There are no ready edits to put into the game files.", 409);
        }
        const freshSes = await ensureSession(repo, { ...o, now: now(), create: true });
        const freshPreview = await previewIn(freshSes.path, freshSes.branch, toolOpts);
        if (!freshPreview.hasTool) {
          throw new MarkError(freshPreview.reason || "This project does not have tools/review_pack.py.", 409);
        }
        const sig = (list) => list.map((c) => `${c.file}\0${normDataPath(c.dataPath)}\0${c.before}\0${c.after}`).sort().join("\n");
        if (sig(freshPreview.changes) !== sig(expected.changes)) {
          throw new MarkError("Your edits or the game files changed after you previewed. Preview again before applying.", 409);
        }
        const out = await applyIn(freshSes.path, freshSes.branch, freshPreview.digest, toolOpts, repoInfo.commonDirReal);
        if (s) s.autoError = null;
        return out;
      }
      if (!ses.path) throw new MarkError("No active review session.", 409);
      const out = await applyIn(ses.path, ses.branch, digest, toolOpts, repoInfo.commonDirReal);
      if (s) s.autoError = null;
      return out;
    }),
    applyAtomic: (marks) => {
      if (!Array.isArray(marks) || !marks.length) return Promise.reject(new MarkError("marks must be a non-empty array"));
      if (marks.length > MAX_BATCH) return Promise.reject(new MarkError(`at most ${MAX_BATCH} marks per request`));
      return lockedApply(async (repoInfo) => {
        const s = session();
        clearTimeout(s?.timer);
        const ses = await ensureSession(repo, { ...o, now: now(), create: true });
        const wt = ses.path;
        const wtInfo = assertSafeRepo(wt, { expectedCommonDir: repoInfo.commonDirReal });
        await assertSupportedRefFormat(wt);
        assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, ses.branch);
        await recoverStagedTx(wt, wtInfo.gitDirReal);

        const headBefore = await git(wt, ["rev-parse", "HEAD"]);
        const preStatus = await statusEntries(wt);
        const preIndexTree = await snapshotIndexTree(wt, preStatus);
        const outerSnap = snapshotWorktreeFiles(wt, preStatus, { extraFiles: [SHEET] });

        try {
          const text = readSheet(wt);
          const res = applyMarks(text, marks, { baseText: null });
          const failed = (res.results ?? []).filter((r) => !r.ok);
          if (failed.length) {
            throw new MarkError(`${failed[0]?.error || "Could not stage vault edit."} Nothing was recorded.`, 409);
          }
          if (res.changed) writeSheet(wt, res.text);

          const preview = await previewIn(wt, ses.branch, toolOpts);
          if (!preview.hasTool) {
            throw new MarkError(`${preview.reason || "This project does not have tools/review_pack.py."} Nothing was recorded.`, 409);
          }
          const readyKeys = new Set(preview.changes.map((c) => `${c.file}\0${normDataPath(c.dataPath)}`));
          const skippedByKey = new Map(preview.skipped.map((sk) => [`${sk.file}\0${normDataPath(sk.dataPath)}`, sk]));
          const postRows = splitRecords(readSheet(wt));
          const postByKey = new Map(
            postRows.records.map((rec) => {
              const r = toObj(postRows.header, rec.cells);
              return [`${r.file}\0${normDataPath(r.data_path)}`, r];
            }),
          );
          const notReady = [];
          for (const m of marks) {
            const k = `${m.target.file}\0${normDataPath(m.target.data_path)}`;
            if (!readyKeys.has(k)) {
              const sk = skippedByKey.get(k);
              const postRow = postByKey.get(k);
              if (sk) {
                notReady.push(`${sk.id || m.target.file}: ${sk.reason}`);
              } else if (postRow && csvUnsafe(postRow.status).trim() === "NEEDS-REWRITE") {
                notReady.push(`${postRow.id || m.target.file}: row is still NEEDS-REWRITE (open contract note)`);
              } else if (postRow && csvUnsafe(postRow.owner_rewrite).trim() === "" && stripStoryTodo(csvUnsafe(postRow.current_text)) === csvUnsafe(postRow.current_text)) {
                notReady.push(`${postRow.id || m.target.file}: matches the current game text already`);
              } else {
                notReady.push(`${postRow?.id || m.target.file}: not ready to apply`);
              }
            }
          }
          if (notReady.length) {
            throw new MarkError(`Could not apply to the game files (${notReady.join("; ")}). Nothing was recorded.`, 409);
          }
          if (!preview.changes.length) {
            throw new MarkError("No changes were ready to apply to the game files. Nothing was recorded.", 409);
          }

          const applied = await applyIn(wt, ses.branch, preview.digest, toolOpts, repoInfo.commonDirReal);
          const sAfter = session();
          if (sAfter) sAfter.autoError = null;
          return {
            ...applied,
            beforeHead: headBefore,
            baseline: ses.baseline ?? null,
            created: ses.created,
          };
        } catch (err) {
          await rollbackWorktree(wt, headBefore, outerSnap.preUntracked, outerSnap.savedBuffers, {
            preDeleted: outerSnap.preDeleted,
            savedModes: outerSnap.savedModes,
            preIndexTree,
          });
          throw err;
        }
      });
    },
  };
}
