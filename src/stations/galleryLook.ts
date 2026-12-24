import { boardKind, buildSubjects, isBoardArt, pieceName, withoutDoubles, type BoardAsset } from "../darkroomBoard";
import { vsReadFile } from "../vsFiles";

/** One picture on the Gallery: the newest live take of a subject. */
export type Piece = { title: string; path: string; place?: string; kind: string; state: "new" | "good"; asset: BoardAsset };
export type Shelf = { name: string; pieces: Piece[] };
export type Swatch = { name: string; hex: string };
export type Rule = { name: string; text: string };
/** What the project's own files say about its look. Missing means the project has not written it down. */
export type ProjectLook = { colours?: { from: string; swatches: Swatch[] }; rules?: { from: string; rules: Rule[] };
  /** Set when a file that may hold the missing part could not be read. */
  unread?: { colours?: true; rules?: true } };

const VIEW_ONLY = /^(?:Can't read files: )?read-only:/i;
export const isViewOnly = (message: string) => VIEW_ONLY.test(message);
/** The server's own words for a view-only window are for developers. */
export const plainArtError = (message: string, fallback: string) => isViewOnly(message)
  ? "This window can only look, so it cannot open or change this project’s art. Open VibeSquad on your own computer to do that."
  : message === "owner-only" ? "Only your own device can change art." : message || fallback;

/** Folders that say how far along a picture is, not what it shows. */
const STAGE_FOLDER = /^(?:ai_generated|generated|wip|drafts?|concepts?|takes?|redraws?|canon(?:ical)?|approved|final|pipeline_src|delivery(?:_.*)?|x\d+|v\d+(?:_.*)?)$/;
const ROUND_FOLDER = /^r\d+$/;
const ART_ROOT = /^(?:art|assets?|images?|img|media|pipeline)$/;
/** "AI_gemini_2026-11-20_enemy.scav.png" names its piece in full, wherever it is saved. */
const FULL_NAME = /^AI_.+?_\d{4}-\d{2}-\d{2}_[a-z][a-z_]*\.(?=.*\.)/i;

/**
 * Splits files that share a name into the pieces they really are. Finished pictures in different folders are different
 * pieces. A draft joins the finished piece whose folder it matches, or the only one when its own folder says nothing.
 */
function splitByFolder(takes: readonly BoardAsset[]): BoardAsset[][] {
  const placed = takes.map((asset) => {
    const made = asset.manifest?.source === "generated";
    // Generated files are saved as lane/job/..., and the job is already part of the subject.
    const folders = asset.path.toLowerCase().split("/").slice(made ? 2 : 0, -1);
    const kept = folders.filter((part) => !STAGE_FOLDER.test(part) && !(made && ROUND_FOLDER.test(part)));
    const named = FULL_NAME.test(asset.name);
    return { asset, draft: made || named || kept.length < folders.length, home: kept.join("/"),
      topic: named ? "" : kept.filter((part) => !ART_ROOT.test(part)).join("/") };
  });
  const finished = new Map<string, { topic: string; items: BoardAsset[] }>();
  for (const { draft, home, topic } of placed) if (!draft) finished.set(home, { topic, items: [] });
  const drafts = new Map<string, BoardAsset[]>();
  for (const { asset, draft, home, topic } of placed) {
    const group = !draft ? finished.get(home)
      : topic ? [...finished.values()].find((entry) => entry.topic === topic)
      : finished.size === 1 ? [...finished.values()][0] : undefined;
    if (group) group.items.push(asset);
    else drafts.set(topic, [...drafts.get(topic) ?? [], asset]);
  }
  return [...[...finished.values()].map(({ items }) => items), ...drafts.values()];
}

/** Real pictures of the project, one entry per subject. Old, rejected and test pictures stay out. */
export function projectPieces(assets: readonly BoardAsset[], verdicts: Readonly<Record<string, string>> = {}): Piece[] {
  const art = withoutDoubles(assets).filter((asset) => asset.kind === "image" && !asset.manifest?.pruned && isBoardArt(asset, verdicts));
  const cards = buildSubjects(art, verdicts).flatMap((card) => card.takes.length < 2 ? [card]
    : splitByFolder(card.takes).flatMap((takes) => buildSubjects(takes, verdicts)));
  return cards.flatMap((card): Piece[] => {
    const good = card.buckets.Good?.[0];
    const asset = card.buckets["Needs Review"]?.[0] ?? good;
    if (!asset) return [];
    const unit = asset.manifest?.source === "generated" ? asset.manifest.unit?.replace(/[-_]+/g, " ") : undefined;
    return [{ title: pieceName(card.title), path: asset.path, place: unit, kind: boardKind(asset), state: asset === good ? "good" : "new", asset }];
  });
}

export const OTHER_SHELF = "Other pictures";
const SMALL_SHELF = 4;
const FACES = /\b(?:portraits?|characters?|people|person|cast|heroe?s?|npcs?|traders?|enem(?:y|ies)|avatars?|busts?|mascots?)\b/i;

/** Pictures by what they show: faces first like the mock's cast, then the fullest shelf. */
export function pieceShelves(pieces: readonly Piece[]): Shelf[] {
  const groups = new Map<string, Piece[]>();
  for (const piece of pieces) {
    const name = /^(?:image|other)$/i.test(piece.kind) ? OTHER_SHELF : piece.kind.replace(/^[a-z]/, (c) => c.toUpperCase());
    groups.set(name, [...groups.get(name) ?? [], piece]);
  }
  const other = groups.get(OTHER_SHELF) ?? [];
  groups.delete(OTHER_SHELF);
  const shelves: Shelf[] = [];
  for (const [name, items] of groups) {
    if (items.length < SMALL_SHELF) other.push(...items);
    else shelves.push({ name, pieces: items });
  }
  shelves.sort((a, b) => Number(FACES.test(b.name)) - Number(FACES.test(a.name)) || b.pieces.length - a.pieces.length);
  return other.length ? [...shelves, { name: OTHER_SHELF, pieces: other }] : shelves;
}

const hexOf = (rgb: readonly number[]) => `#${rgb.map((n) => Math.min(255, n).toString(16).padStart(2, "0")).join("")}`;

/** GIMP (.gpl), JASC (.pal), plain hex lists and JSON lists of hex colours. */
export function parsePalette(text: string): Swatch[] {
  const swatches: Swatch[] = [];
  for (const line of text.split(/\r?\n/)) {
    const rgb = /^\s*(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})(?:\s+(.*))?$/.exec(line);
    if (rgb) {
      const hex = hexOf([+rgb[1], +rgb[2], +rgb[3]]);
      swatches.push({ hex, name: rgb[4]?.replace(/[_-]+/g, " ").trim() || hex });
    } else if (/^\s*[0-9a-f]{6}\s*$/i.test(line)) {
      const hex = `#${line.trim().toLowerCase()}`;
      swatches.push({ hex, name: hex });
    } else for (const [hex] of line.matchAll(/#[0-9a-f]{6}\b/gi)) swatches.push({ hex: hex.toLowerCase(), name: hex.toLowerCase() });
  }
  return [...new Map(swatches.map((swatch) => [swatch.hex, swatch])).values()];
}

const RULE_MAX = 150;
function plainRule(markdown: string): string {
  const text = markdown.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\([A-Z]{2,}-[^)]*\)/g, "").replace(/[*`]/g, "")
    .replace(/\s+/g, " ").replace(/\s+([.,;:])/g, "$1").trim();
  if (text.length <= RULE_MAX) return text;
  // Whole sentences while they fit, so a long rule does not stop halfway through a thought.
  let kept = "";
  for (const part of text.split(/(?<=[a-z0-9)]\.)\s+(?=[A-Z])/)) {
    if (kept.length + part.length > RULE_MAX) break;
    kept += (kept ? " " : "") + part;
  }
  return kept || `${text.slice(0, RULE_MAX).replace(/[\s,;:]+\S*$/, "").replace(/[,;:]$/, "")}…`;
}

/** The first "rules" section of an art document: its table rows or list items. */
export function parseArtRules(markdown: string): Rule[] {
  const lines = markdown.split(/\r?\n/);
  for (let at = 0; at < lines.length; at++) {
    if (!/^#{1,4}\s.*\brules?\b/i.test(lines[at])) continue;
    const rules: Rule[] = [];
    for (const line of lines.slice(at + 1)) {
      if (/^#{1,6}\s/.test(line)) break;
      const row = /^\|([^|]+)\|(.+)\|\s*$/.exec(line);
      const item = /^(?:[-*]|\d+[.)])\s+(.+)$/.exec(line);
      if (row) {
        const name = plainRule(row[1]);
        if (/^:?-+:?$/.test(name) || /^rules?$/i.test(name)) continue;
        rules.push({ name, text: plainRule(row[2]) });
      } else if (item) {
        const named = /^\*\*([^*]{1,40}?)[.:]?\*\*[.:]?\s+(.+)$/.exec(item[1]);
        rules.push(named ? { name: plainRule(named[1]), text: plainRule(named[2]) } : { name: "", text: plainRule(item[1]) });
      }
    }
    if (rules.length > 1) return rules;
  }
  return [];
}

const LOOKS = /style|palette|colou?r|light|setting|mood|outline|edge/i;
/** Rules about how it looks come before the ones about file formats. */
export const looksFirst = (rules: readonly Rule[]): Rule[] =>
  [...rules].sort((a, b) => Number(LOOKS.test(b.name)) - Number(LOOKS.test(a.name)));

const base = (path: string) => path.split("/").pop() ?? path;
export const paletteFiles = (files: readonly string[]) => files
  .filter((path) => /\.(?:gpl|pal|hex)$|palette[^/]*\.json$/i.test(path) && !/(?:^|\/)(?:old|archive|tests?)\//i.test(path))
  .sort((a, b) => Number(/\.json$/i.test(a)) - Number(/\.json$/i.test(b)) || base(b).localeCompare(base(a), undefined, { numeric: true }));
/** Documents about the look itself, not plans or reports that mention art. */
export const ruleFiles = (files: readonly string[]) => files
  .filter((path) => /\.md$/i.test(path) && !/^(?:PLAN|BRIEF|REVIEW|AUDIT)/i.test(base(path)) && !/\/(?:lanes|brainstorm|archive)\//i.test(path)
    && /(?:^|[_ -])(?:art|visual|style)(?:[_ -](?:spec|rules?|guide|style|bible|direction|production[_ -]guide))+\.md$|(?:^|\/)style[_ -]?guide\.md$/i.test(base(path)))
  .sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length);

async function listFiles(cwd: string, signal: AbortSignal): Promise<string[]> {
  const response = await fetch(`/__vibesquad/files?cwd=${encodeURIComponent(cwd)}`, { signal });
  const result = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(result?.files)) throw new Error(result?.error || "Could not read this project’s files.");
  return result.files;
}

/** Reads the first file that has something to show. A file that cannot be read is passed over, and its error is kept. */
async function firstOf<T>(cwd: string, paths: readonly string[], signal: AbortSignal, parse: (text: string) => T[]): Promise<{ first?: { from: string; found: T[] }; error?: unknown }> {
  let error: unknown;
  for (const path of paths.slice(0, 5)) {
    try {
      const { bytes } = await vsReadFile(cwd, path, 512 * 1024, signal);
      const found = parse(new TextDecoder().decode(bytes));
      if (found.length) return { first: { from: path, found } };
    } catch (reason) {
      if (signal.aborted) throw reason;
      error ??= reason;
    }
  }
  return { error };
}

export async function readProjectLook(cwd: string, signal: AbortSignal): Promise<ProjectLook> {
  const files = await listFiles(cwd, signal);
  const [palette, rules] = await Promise.all([
    firstOf(cwd, paletteFiles(files), signal, parsePalette),
    firstOf(cwd, ruleFiles(files), signal, parseArtRules),
  ]);
  const error = palette.error ?? rules.error;
  if (error && !palette.first && !rules.first) throw error;
  return {
    colours: palette.first && { from: palette.first.from, swatches: palette.first.found },
    rules: rules.first && { from: rules.first.from, rules: looksFirst(rules.first.found) },
    ...(error ? { unread: { ...(palette.error ? { colours: true as const } : {}), ...(rules.error ? { rules: true as const } : {}) } } : {}),
  };
}
