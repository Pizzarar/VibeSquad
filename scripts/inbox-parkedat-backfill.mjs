import { mkdtempSync, readFileSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeLedgerAtomic } from "../server/commitments.mjs";
import { withFileLockSync } from "../server/file-lock.mjs";
import { getInboxPath } from "../server/inbox.mjs";

const usage = `Usage:
  node scripts/inbox-parkedat-backfill.mjs --dry-run --cutoff <ISO timestamp>
  node scripts/inbox-parkedat-backfill.mjs --apply --cutoff <ISO timestamp>
  node scripts/inbox-parkedat-backfill.mjs --revert <reversalFile>`;
const jsonTokens = /"(?:[^"\\]|\\.)*"|[{}\[\]]/gs;

function parseCutoff(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value ?? "");
  const time = Date.parse(value);
  if (!match || !Number.isFinite(time)
      || new Date(match[1]).toISOString().slice(0, 10) !== match[1]) {
    throw new Error("--cutoff requires an ISO timestamp with a timezone");
  }
  return time;
}

// JSON.parse validates the document first. Scan strings and delimiters to locate
// direct card objects in either inbox format without reserializing other bytes.
function cardSpans(raw, wrapped) {
  let depth = 0;
  let arrayDepth = wrapped ? null : 1;
  let arrayStart = -1;
  let start;
  let spans = [];
  for (const token of raw.matchAll(jsonTokens)) {
    const [value] = token;
    if (wrapped && depth === 1 && value.startsWith('"') && JSON.parse(value) === "cards") {
      const array = /^\s*:\s*\[/.exec(raw.slice(token.index + value.length));
      if (array) arrayStart = token.index + value.length + array[0].length - 1;
    }
    if (value === "[" || value === "{") {
      if (value === "[" && token.index === arrayStart) {
        arrayDepth = depth + 1;
        spans = [];
      }
      if (value === "{" && depth === arrayDepth) start = token.index;
      depth++;
    } else if (value === "]" || value === "}") {
      depth--;
      if (value === "}" && depth === arrayDepth) spans.push([start, token.index + 1]);
      if (value === "]" && depth + 1 === arrayDepth) arrayDepth = null;
    }
  }
  return spans;
}

function readStore(path) {
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw.replace(/^\uFEFF/, ""));
  const wrapped = !Array.isArray(data);
  const cards = wrapped ? data?.cards : data;
  if (!Array.isArray(cards)) throw new Error("Unexpected inbox format");
  const ids = new Set();
  for (const card of cards) {
    if (typeof card?.id !== "string" || !card.id || ids.has(card.id)) {
      throw new Error("Inbox card IDs must be unique nonempty strings");
    }
    ids.add(card.id);
  }
  return { raw, cards, wrapped };
}

function patchCards({ raw, wrapped }, replacements) {
  const chunks = [];
  let cursor = 0;
  for (const [start, end] of cardSpans(raw, wrapped)) {
    const original = raw.slice(start, end);
    const card = JSON.parse(original);
    const replace = replacements.get(card.id);
    if (!replace) continue;
    chunks.push(raw.slice(cursor, start), replace(original));
    cursor = end;
  }
  chunks.push(raw.slice(cursor));
  return chunks.join("");
}

const stampSuffix = (parkedAt) => `,"parkedAt":${JSON.stringify(parkedAt)}}`;

// Existing parkedAt values reaching this path are falsy scalars or the
// timestamp being reverted. Keep the rest of the card's original spelling.
function editExistingStamp(raw, newValue) {
  let depth = 0;
  let field;
  for (const { 0: token, index } of raw.matchAll(jsonTokens)) {
    if (token === "{" || token === "[") depth++;
    if (token === "}" || token === "]") depth--;
    if (depth !== 1 || !token.startsWith('"') || JSON.parse(token) !== "parkedAt") continue;
    const afterKey = index + token.length;
    const colon = /^\s*:\s*/.exec(raw.slice(afterKey));
    if (!colon) continue;
    const start = afterKey + colon[0].length;
    const value = /^(?:"(?:[^"\\]|\\.)*"|null|false|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s*[,}])/s.exec(raw.slice(start));
    if (field || !value) throw new Error("Ambiguous parkedAt field in inbox card");
    field = { key: index, start, end: start + value[0].length };
  }
  if (!field) throw new Error("Missing parkedAt field in inbox card");
  if (newValue !== undefined) return raw.slice(0, field.start) + JSON.stringify(newValue) + raw.slice(field.end);
  const before = raw.slice(0, field.key).trimEnd();
  if (before.endsWith(",")) return before.slice(0, -1) + raw.slice(field.end);
  return raw.slice(0, field.key) + raw.slice(field.end).replace(/^\s*,/, "");
}

function replaceInbox(path, text, lock) {
  writeLedgerAtomic(path, text, {
    rename(from, to) {
      lock.assertOwned();
      renameSync(from, to);
    },
  });
}

function backfill(path, cutoff, cutoffTime, apply) {
  const run = (lock) => {
    const store = readStore(path);
    const lanes = Object.create(null);
    const cards = [];
    const replacements = new Map();
    for (const card of store.cards) {
      if (card.status !== "parked" || card.parkedAt || typeof card.createdAt !== "string"
          || !(Date.parse(card.createdAt) < cutoffTime)) continue;
      const lane = card.laneId ?? "(unassigned)";
      lanes[lane] = (lanes[lane] ?? 0) + 1;
      // The cutoff and the stamp use the same historical timestamp. An edit
      // to a card does not make that edit look like a later triage action.
      const parkedAt = card.createdAt;
      cards.push({ id: card.id, parkedAt });
      replacements.set(card.id, (raw) => Object.hasOwn(card, "parkedAt")
        ? editExistingStamp(raw, parkedAt)
        : raw.slice(0, -1) + stampSuffix(parkedAt));
    }
    const result = { lanes, total: cards.length };
    if (!apply || !cards.length) return result;

    const next = patchCards(store, replacements);
    const directory = mkdtempSync(join(dirname(path), "parkedat-backfill-"));
    const reversalFile = join(directory, "reversal.json");
    writeLedgerAtomic(reversalFile, JSON.stringify({ cutoff, ts: new Date().toISOString(), cards }, null, 2) + "\n");
    try {
      replaceInbox(path, next, lock);
    } catch (error) {
      throw new Error(`${error.message}\nReversal list: ${reversalFile}`, { cause: error });
    }
    return { ...result, reversalFile };
  };
  return apply ? withFileLockSync(path, run) : run();
}

function revert(path, reversalFile) {
  const reversal = JSON.parse(readFileSync(reversalFile, "utf8"));
  const cutoffTime = parseCutoff(reversal?.cutoff);
  if (!Number.isFinite(Date.parse(reversal.ts)) || !Array.isArray(reversal.cards)) {
    throw new Error("Invalid reversal list");
  }
  const stamps = new Map();
  for (const entry of reversal.cards) {
    if (typeof entry?.id !== "string" || !entry.id || typeof entry.parkedAt !== "string"
        || !(Date.parse(entry.parkedAt) < cutoffTime) || stamps.has(entry.id)) {
      throw new Error("Invalid reversal entry");
    }
    stamps.set(entry.id, entry.parkedAt);
  }

  return withFileLockSync(path, (lock) => {
    const store = readStore(path);
    const replacements = new Map();
    for (const card of store.cards) {
      const stamp = stamps.get(card?.id);
      if (!stamp || card.status !== "parked" || card.parkedAt !== stamp || card.createdAt !== stamp) continue;
      replacements.set(card.id, (raw) => {
        const suffix = stampSuffix(stamp);
        if (raw.endsWith(suffix)) return raw.slice(0, -suffix.length) + "}";
        return editExistingStamp(raw);
      });
    }
    if (replacements.size) {
      const next = patchCards(store, replacements);
      replaceInbox(path, next, lock);
    }
    return { reverted: replacements.size, skipped: stamps.size - replacements.size };
  });
}

try {
  const { values } = parseArgs({ options: {
    "dry-run": { type: "boolean" },
    apply: { type: "boolean" },
    revert: { type: "string" },
    cutoff: { type: "string" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log(usage);
  } else {
    const modes = [values["dry-run"], values.apply, values.revert].filter(Boolean);
    if (modes.length !== 1 || (values.revert && values.cutoff !== undefined)) throw new Error(usage);
    const path = resolve(getInboxPath());
    const result = values.revert
      ? revert(path, values.revert)
      : backfill(path, values.cutoff, parseCutoff(values.cutoff), values.apply);
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
