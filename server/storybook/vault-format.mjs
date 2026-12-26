// Pluggable vault page format registry. Each format turns a map of vault-relative `.md` files into
// normalized game-backed text blocks + seen-only items (notes, objectives, unkeyed lines, prose edits).
import { createHash } from "node:crypto";

const formats = new Map();

/** Strip a leading UTF-8 BOM and normalize CRLF/CR line endings to LF so Windows edits never cause phantom diffs. */
export function normalizeVaultText(raw) {
  return String(raw ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/** Normalize prose text for comparison (BOM stripped, LF endings, outer whitespace trimmed). */
export function normalizeBlockText(raw) {
  return normalizeVaultText(raw).trim();
}

export function hashVaultText(text) {
  return createHash("sha256").update(normalizeVaultText(text), "utf8").digest("hex");
}

export function hashBlockText(text) {
  return createHash("sha256").update(normalizeBlockText(text), "utf8").digest("hex");
}

/**
 * Normalize a vault-relative file path to forward slashes and verify it stays safely inside the project root.
 * Returns null for empty, absolute, drive-letter, traversal (`..`), NUL, or non-`.md` paths.
 */
export function sanitizeVaultRelPath(rel) {
  if (typeof rel !== "string") return null;
  if (!rel || rel.includes("\0")) return null;
  const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm || /^[A-Za-z]:/.test(norm)) return null;
  if (!norm.toLowerCase().endsWith(".md")) return null;
  const parts = norm.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  if (parts[0] === ".obsidian" || parts.some((p) => p === ".obsidian")) return null;
  return parts.join("/");
}

/**
 * Register a vault page format parser.
 * Contract: { id, label, detect?(filesMap), parseFile(relPath, rawContent), parseVault?(filesMap) }
 * `parseFile` returns:
 *   {
 *     role: "canonical" | "overview" | "lines" | "reference" | "other",
 *     fileHash: string,
 *     title: string,
 *     blocks: Array<{ id, kind, label, text, hash, canonical, line, targetKind, targetId }>,
 *     tracked: Array<{ key, kind, label, text, hash, line }>, // objectives, notes, unkeyed lines, code lines, prose
 *     residualHash: string, // hash of content outside blocks/tracked so NO edit is ever silently dropped
 *   }
 */
export function registerVaultFormat(format) {
  if (!format || typeof format.id !== "string" || !format.id.trim()) {
    throw new Error("vault format requires a string id");
  }
  if (typeof format.parseFile !== "function") {
    throw new Error(`vault format "${format.id}" requires parseFile(relPath, rawContent)`);
  }
  formats.set(format.id, Object.freeze({ ...format }));
  return formats.get(format.id);
}

export function getVaultFormat(id = "export-v1") {
  return formats.get(String(id || "export-v1")) ?? null;
}

export function listVaultFormats() {
  return [...formats.values()].map((f) => ({ id: f.id, label: f.label ?? f.id }));
}

export function detectVaultFormat(filesMap) {
  for (const fmt of formats.values()) {
    if (typeof fmt.detect === "function" && fmt.detect(filesMap)) return fmt;
  }
  return formats.get("export-v1") ?? null;
}

/**
 * Parse a vault's `{ [relPath]: rawContent }` map with the given format (defaults to "export-v1").
 * Ignores non-`.md` or unsafe paths. Returns `{ formatId, files: { [relPath]: parsedFile } }`.
 */
export function parseVaultFiles(filesMap, { formatId = "export-v1" } = {}) {
  const fmt = getVaultFormat(formatId) ?? detectVaultFormat(filesMap);
  if (!fmt) throw new Error(`unknown vault format: ${formatId}`);
  const safeFiles = {};
  for (const [rawRel, rawContent] of Object.entries(filesMap ?? {})) {
    const rel = sanitizeVaultRelPath(rawRel);
    if (!rel) continue;
    safeFiles[rel] = rawContent;
  }
  if (typeof fmt.parseVault === "function") {
    return { formatId: fmt.id, files: fmt.parseVault(safeFiles) };
  }
  const parsed = {};
  for (const rel of Object.keys(safeFiles).sort()) {
    parsed[rel] = fmt.parseFile(rel, safeFiles[rel]);
  }
  return { formatId: fmt.id, files: parsed };
}
