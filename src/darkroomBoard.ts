import { formatFileSize } from "./formatFileSize.ts";
import { isMediaNoise } from "../server/media-noise.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { MODEL_FAMILIES, PROVIDERS } from "../server/provider-registry.mjs";
import { assetKey, roundToken, type MediaAsset, type StageTransform } from "./darkroomLogic.ts";

export const boardTabs = ["Needs Review", "Good", "Missing", "Old / Cleanup"] as const;
export type BoardTab = typeof boardTabs[number];
type AssetTab = Exclude<BoardTab, "Missing">;
export type BoardSort = "Needs Review" | "Newest" | "Name";
export type BoardAsset = MediaAsset & { modifiedAt?: string };
export type MissingSlot = { id: string; title: string; kind?: string; brief?: string; unit?: string };
export type SubjectCard = {
  id: string;
  title: string;
  takes: BoardAsset[];
  buckets: Partial<Record<AssetTab, BoardAsset[]>>;
};

const registryTakeNames = [
  ...Object.entries<{ label: string }>(PROVIDERS),
  ...Object.entries<{ label: string }>(MODEL_FAMILIES),
];
const takeNames = new Map<string, string>();
for (const label of [...registryTakeNames.map(([, { label }]) => label), "Duet", "Canon"]) {
  takeNames.set(label.toLowerCase(), label);
}
for (const [id, { label }] of registryTakeNames) {
  if (!takeNames.has(id)) takeNames.set(id, label);
}

const escapeTakeToken = (token: string) => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const takeTokens = [...takeNames.keys()].map(escapeTakeToken);
const takeSuffix = new RegExp(`(?:[_ -](?:[vr]\\d+|${takeTokens.join("|")}))+$`, "i");
const takeMatchers = [...takeNames].map(([token, label]) => ({
  label,
  pattern: new RegExp(`(?:^|[^a-z0-9])${escapeTakeToken(token)}(?:$|[^a-z0-9])`, "i"),
}));
const namedTake = (value: string) => takeMatchers.find(({ pattern }) => pattern.test(value))?.label;

export function subjectStem(name: string): string {
  return name.replace(/\.[a-z0-9]+$/i, "")
    .replace(/^AI_.+?_\d{4}-\d{2}-\d{2}_/i, "")
    .replace(takeSuffix, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\s-]+/g, " ").trim().toLowerCase();
}

export const subjectTitle = (name: string) => subjectStem(name).replace(/\b[a-z]/g, (c) => c.toUpperCase()) || name;

export function filterAudioTracks<T extends MediaAsset>(tracks: readonly T[], search: string): T[] {
  const query = search.trim().toLowerCase();
  return tracks.filter((track) => [subjectTitle(track.name), track.path, track.manifest?.source ?? "project"]
    .some((field) => field.toLowerCase().includes(query)));
}

export function assetStatus(asset: BoardAsset, verdicts: Readonly<Record<string, string>> = {}): AssetTab {
  const manifest = asset.manifest;
  const verdict = (verdicts[assetKey(asset)] ?? manifest?.verdict)?.trim().toUpperCase();
  if (manifest?.pruned || verdict === "REMOVED" || verdict === "REJECTED" || verdict === "FAIL") return "Old / Cleanup";
  if (verdict === "PASS" || verdict === "APPROVED" || manifest?.promotedTo) return "Good";
  if (verdict === "WIP" || verdict === "NEEDS_REVIEW" || verdict === "REDO") return "Needs Review";
  if (isMediaNoise(asset.path) || (manifest && manifest.source !== "generated") || /^scratch\//i.test(asset.path)) return "Old / Cleanup";
  if (!manifest && /(?:^|\/)(?:canon(?:ical)?|approved)\//i.test(asset.path)) return "Good";
  if (manifest || /(?:^|\/)AI_GENERATED\/|(?:^|\/)WIP\/|^AI_|(?:^|[_ -])WIP(?:[_ .-]|$)/i.test(asset.path)
    || /^AI_|(?:^|[_ -])WIP(?:[_ .-]|$)/i.test(asset.name)) return "Needs Review";
  return "Good";
}

export const isPrunable = ({ manifest }: BoardAsset) =>
  !manifest?.pruned && !manifest?.pinned && (manifest?.source === "generated" || manifest?.source === "scratch");

const takeFilenameRound = (name: string) => {
  const match = /(?:^|[_ -])[rv](\d+)(?=[_ .-]|$)/i.exec(name);
  return match ? "r" + match[1] : undefined;
};

export function takeLabel({ name, path, manifest }: BoardAsset, index: number): string {
  const explicit = manifest?.takeLabel?.trim();
  if (explicit) return takeNames.get(explicit.toLowerCase()) ?? explicit;
  if (manifest?.promotedTo || /(?:^|\/)(?:canon(?:ical)?|approved)\//i.test(path)) return "Canon";
  const filenameRound = takeFilenameRound(name);
  return namedTake([manifest?.provider, manifest?.model].join(" "))
    ?? namedTake(name)
    ?? roundToken(manifest?.round)
    ?? filenameRound
    ?? `Take ${index + 1}`;
}

export function formatTakeChipLabel(label: string, index: number): string {
  const match = /^r(\d+)(?:\s*(#\d+))?$/i.exec(label.trim());
  if (!match) return label;
  return `Take ${index + 1} · redo ${match[1]}${match[2] ? ` ${match[2]}` : ""}`;
}

export function takeLabels(takes: readonly BoardAsset[]): string[] {
  const labels = takes.map(takeLabel);
  const counts = new Map<string, number>();
  for (const label of labels) {
    const key = label.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const used = new Set(counts.keys());
  const nextNumber = new Map<string, number>();
  return labels.map((label) => {
    const key = label.toLowerCase();
    if (counts.get(key) === 1) return label;
    let number = nextNumber.get(key) ?? 1;
    while (used.has((label + " #" + number).toLowerCase())) number++;
    const unique = label + " #" + number;
    used.add(unique.toLowerCase());
    nextNumber.set(key, number + 1);
    return unique;
  });
}

export function cleanupTakeLabel(take: BoardAsset, label?: string): string {
  const { name, manifest } = take;
  const round = takeFilenameRound(name) ?? roundToken(manifest?.round);
  const shortName = name.replace(/^AI_.+?_\d{4}-\d{2}-\d{2}_/i, "");
  const basename = shortName.length > 32 ? shortName.slice(0, 31) + "…" : shortName;
  const derived = label ?? takeLabel(take, 0);
  const title = /^Take \d+$/.test(derived) ? basename : derived;
  const version = round && !title.toLowerCase().split(/\s+/).includes(round.toLowerCase()) ? round : undefined;
  return [title, version, formatFileSize(manifest?.size)].filter(Boolean).join(" · ");
}

export function takeVerdict(asset: BoardAsset, verdicts: Readonly<Record<string, string>>) {
  if (asset.manifest?.pruned) return "pruned";
  const verdict = (verdicts[assetKey(asset)] ?? asset.manifest?.verdict)?.trim().toUpperCase();
  if (verdict === "REMOVED") return "REMOVED";
  if (verdict === "REDO") return "REDO";
  if (verdict === "REJECTED" || verdict === "FAIL") return "REJECTED";
  return assetStatus(asset, verdicts) === "Good" ? "PASS" : "NEEDS_REVIEW";
}

/** What a person reads for a take's state. The saved values stay PASS / NEEDS_REVIEW / REJECTED / REMOVED / REDO. */
export const verdictWords = (verdict: ReturnType<typeof takeVerdict>) =>
  ({ PASS: "Good", NEEDS_REVIEW: "To review", REJECTED: "Turned down", REMOVED: "Removed (hidden)", REDO: "Redo", pruned: "Deleted" })[verdict];

export function switchTake(takes: readonly BoardAsset[], index: number, viewport?: StageTransform) {
  const take = takes[index];
  return take && { key: assetKey(take), viewport };
}

export function otherPrunableTakes(takes: readonly BoardAsset[], selected: string) {
  return takes.filter((take) => assetKey(take) !== selected && isPrunable(take));
}

function assetTime(asset: BoardAsset): string {
  return asset.modifiedAt || asset.manifest?.modifiedAt || asset.manifest?.ts
    || /^AI_.+?_(\d{4}-\d{2}-\d{2})_/i.exec(asset.name)?.[1] || "";
}

const newest = (a: BoardAsset, b: BoardAsset) =>
  assetTime(b).localeCompare(assetTime(a)) || a.path.localeCompare(b.path);

export function buildSubjects(assets: readonly BoardAsset[], verdicts: Readonly<Record<string, string>> = {}): SubjectCard[] {
  const subjects = new Map<string, SubjectCard>();
  for (const asset of [...assets].sort(newest)) {
    const unit = asset.manifest?.source === "generated" ? asset.manifest.unit : undefined;
    const id = JSON.stringify([unit ?? "", subjectStem(asset.name) || asset.name.toLowerCase()]);
    let card = subjects.get(id);
    if (!card) {
      card = { id, title: subjectTitle(asset.name), takes: [], buckets: {} };
      subjects.set(id, card);
    }
    card.takes.push(asset);
    (card.buckets[assetStatus(asset, verdicts)] ??= []).push(asset);
  }
  return [...subjects.values()];
}

const shortName = (name: string) => name.replace(/^AI_.+?_\d{4}-\d{2}-\d{2}_/i, "");
/** "item.energy_drink.png" says it is an item. */
const nameKind = (name: string) => /^([a-z][a-z_]*)\.(?=.*\.)/i.exec(shortName(name))?.[1];
// Folders that say how or when a picture was made, not what it shows.
const PLUMBING_FOLDER_RE = /^(?:[a-z]{0,2}\d+(?:_.*)?|x\d+|v\d.*|delivery.*|strips?|src|raw|out|output|assets?|images?|img|media|art|public|ui|static|pipeline(?:_src)?|ai_generated|wip|generated|canon(?:ical)?|approved|mock|redraws?|redraw_work|refs?|scratch|concept)$/i;

const USUAL_KIND_RE = /^(?:sprites?|props?|icons?|portraits?|busts?|tiles?|backgrounds?)$/;
/** "HARBOR_PS2" is the harbor, "station-icons-b" is station icons, "raid_sprite" is a sprite. Nothing left means no shelf name. */
function plainKind(raw: string): string {
  const words = raw.toLowerCase().split(/[_\s-]+/).filter((word) => word && !/^[a-z]{1,2}\d+[a-z]?$|^\d+$/.test(word));
  if (words.length > 1 && /^[a-z]$/.test(words[words.length - 1])) words.pop();
  if (/^(?:raid|item)$/.test(words[0]) && USUAL_KIND_RE.test(words[words.length - 1])) return words[words.length - 1];
  return words.join(" ") || "image";
}

/** What a picture is of: its recorded kind, else its file name, else its folder. */
export function boardKind(asset: BoardAsset): string {
  if (asset.manifest?.kind || asset.kind !== "image") return asset.manifest?.kind || asset.kind;
  // One picture showing many pieces side by side is not a piece itself.
  if (/contact[_ -]?sheet/i.test(asset.name)) return "contact sheet";
  // A web app's public/office and public/ui hold parts of its screens, not buildings.
  const screenPart = /(?:^|\/)public\/(?:office|ui)\/(?:[a-z]\d+\/)*[^/]+$/i.test(asset.path);
  if (screenPart && !nameKind(asset.name)) return "ui";
  const folder = asset.path.split("/").slice(0, -1).reverse().find((part) => !PLUMBING_FOLDER_RE.test(part));
  return plainKind(nameKind(asset.name) ?? folder ?? asset.kind);
}

/** The name to show for a subject title: "Item.Energy Drink" sits on the Items shelf, so it reads "Energy Drink". */
export function pieceName(title: string): string {
  const parts = title.split(".").filter(Boolean);
  return parts.length > 1 && /^[a-z][a-z ]*$/i.test(parts[0]) ? parts.slice(1).join(", ") : title;
}

/** "lamp@2x.png" is the same picture as "lamp.png", only bigger. */
export function withoutDoubles<T extends BoardAsset>(assets: readonly T[]): T[] {
  const paths = new Set(assets.map((asset) => asset.path));
  return assets.filter(({ path }) => !/@\dx(?=\.\w+$)/i.test(path) || !paths.has(path.replace(/@\dx(?=\.\w+$)/i, "")));
}

export function filterSubjects(subjects: readonly SubjectCard[], tab: AssetTab, {
  search = "", kind = "", sort = "Needs Review", verdicts = {},
}: { search?: string; kind?: string; sort?: BoardSort; verdicts?: Readonly<Record<string, string>> } = {}) {
  const query = search.trim().toLowerCase();
  return subjects.flatMap((card) => {
    const eligible = (card.buckets[tab] ?? []).filter((asset) => !kind || boardKind(asset) === kind);
    const matches = (asset: BoardAsset) => [
      card.title, asset.path, asset.name, verdicts[assetKey(asset)], roundToken(asset.manifest?.round),
      asset.manifest && JSON.stringify(Object.values(asset.manifest)),
    ].some((value) => value?.toLowerCase().includes(query));
    const matching = query ? eligible.filter(matches) : eligible;
    // Search can find a subject through a sibling in another status.
    const candidates = matching.length || !card.takes.some((asset) => (!kind || boardKind(asset) === kind) && matches(asset))
      ? matching : eligible;
    const asset = candidates.find((item) => !item.manifest?.pruned) ?? candidates[0];
    return asset ? [{ card, asset, eligible }] : [];
  }).sort((a, b) => {
    const name = a.card.title.localeCompare(b.card.title);
    if (sort === "Name") return name || newest(a.asset, b.asset);
    if (sort === "Needs Review") {
      const difference = Number(!!b.card.buckets["Needs Review"]) - Number(!!a.card.buckets["Needs Review"]);
      if (difference) return difference;
    }
    return newest(a.asset, b.asset) || name;
  });
}

// A plan may be an array or { slots: [...] }. Titles are required; IDs default to unit/title.
export function parseMissingSlots(value: unknown): MissingSlot[] {
  const slots = Array.isArray(value) ? value : (value as { slots?: unknown } | null)?.slots;
  if (!Array.isArray(slots)) return [];
  return slots.flatMap((entry) => {
    if (!entry || typeof entry.title !== "string" || !entry.title.trim()) return [];
    const str = (field: unknown) => typeof field === "string" ? field.trim() || undefined : undefined;
    const title = entry.title.trim();
    const unit = str(entry.unit);
    return [{ id: str(entry.id) ?? JSON.stringify([unit ?? "", subjectStem(title)]), title,
      kind: str(entry.kind), brief: str(entry.brief) ?? str(entry.notes), unit }];
  });
}

export function mergeMissingSlots(planned: readonly MissingSlot[], local: readonly MissingSlot[]): MissingSlot[] {
  return [...new Map([...planned, ...local].map((slot) => [slot.id, slot])).values()];
}

export function unresolvedSlots(slots: readonly MissingSlot[], subjects: readonly SubjectCard[]): MissingSlot[] {
  return slots.filter((slot) => !subjects.some(({ buckets }) => buckets.Good?.some((asset) =>
    subjectStem(asset.name) === subjectStem(slot.title)
    && (!slot.unit || asset.manifest?.unit === slot.unit)
    && (!slot.kind || !asset.manifest?.kind || asset.manifest.kind === slot.kind))));
}

const slotsKey = (project: string) => "vs.darkroom.slots:" + project;
type SlotStorage = Pick<Storage, "getItem" | "setItem">;

export function loadMissingSlots(project: string, storage: SlotStorage): MissingSlot[] {
  try { return parseMissingSlots(JSON.parse(storage.getItem(slotsKey(project)) ?? "[]")); }
  catch { return []; }
}

export function saveMissingSlots(project: string, storage: SlotStorage, slots: readonly MissingSlot[]) {
  storage.setItem(slotsKey(project), JSON.stringify(slots));
}

export function addMissingSlot(project: string, storage: SlotStorage, slot: MissingSlot): MissingSlot[] {
  const slots = mergeMissingSlots(loadMissingSlots(project, storage), [slot]);
  saveMissingSlots(project, storage, slots);
  return slots;
}

export function removeMissingSlot(project: string, storage: SlotStorage, id: string): MissingSlot[] {
  const slots = loadMissingSlots(project, storage).filter((slot) => slot.id !== id);
  saveMissingSlots(project, storage, slots);
  return slots;
}

/** Slots with no art at all: a slot whose take is waiting for review is not made again. */
export function slotsWithoutArt(slots: readonly MissingSlot[], subjects: readonly SubjectCard[]): MissingSlot[] {
  return unresolvedSlots(slots, subjects).filter((slot) => !subjects.some(({ buckets }) => buckets["Needs Review"]?.some((asset) =>
    !asset.manifest?.pruned && subjectStem(asset.name) === subjectStem(slot.title)
    && (!slot.unit || !asset.manifest?.unit || asset.manifest.unit === slot.unit)
    && (!slot.kind || !asset.manifest?.kind || asset.manifest.kind === slot.kind))));
}

// Slots already asked for, so a reload or a second window does not send the same batch again.
const askedKey = (project: string) => "vs.darkroom.asked:" + project;
export const ASKED_TTL_MS = 12 * 60 * 60 * 1000;

export function loadAskedSlots(project: string, storage: SlotStorage, now = Date.now()): Record<string, number> {
  try {
    const saved: unknown = JSON.parse(storage.getItem(askedKey(project)) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, number] =>
      typeof entry[1] === "number" && now - entry[1] < ASKED_TTL_MS));
  } catch { return {}; }
}

export function markSlotsAsked(project: string, storage: SlotStorage, ids: readonly string[], now = Date.now()) {
  const asked = { ...loadAskedSlots(project, storage, now), ...Object.fromEntries(ids.map((id) => [id, now])) };
  storage.setItem(askedKey(project), JSON.stringify(asked));
  return asked;
}

export function clearAskedSlots(project: string, storage: SlotStorage, ids: readonly string[], now = Date.now()) {
  const gone = new Set(ids);
  const asked = Object.fromEntries(Object.entries(loadAskedSlots(project, storage, now)).filter(([id]) => !gone.has(id)));
  storage.setItem(askedKey(project), JSON.stringify(asked));
  return asked;
}

/** Remembers a "New take" request until the subject has more takes than it had when asked. */
const takeAskPrefix = (card: SubjectCard) => "take:" + card.id + ":";
export const takeAskId = (card: SubjectCard, takes = 1) => takeAskPrefix(card) + (card.takes.length + takes - 1);
export function waitingTakeId(card: SubjectCard, asked: Readonly<Record<string, number>>): string | undefined {
  const prefix = takeAskPrefix(card);
  return Object.keys(asked).find((id) => id.startsWith(prefix) && Number(id.slice(prefix.length)) >= card.takes.length);
}

type PainterState = { status: string; title?: string | null; queued?: unknown; labels: Readonly<Record<string, string | undefined>> };
/** "Painting" is only said while a painter is running a job that names this piece. */
export function isBeingPainted(slot: Pick<MissingSlot, "title">, painters: readonly PainterState[]): boolean {
  const words = (value?: string | null) => " " + (value ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";
  const title = words(slot.title);
  return title.trim() !== "" && painters.some((agent) => agent.status === "running" && !agent.queued
    && [agent.title, agent.labels.job].some((value) => words(value).includes(title)));
}

const explicitGood = (asset: BoardAsset, verdicts: Readonly<Record<string, string>>) =>
  /^(?:PASS|APPROVED)$/i.test((verdicts[assetKey(asset)] ?? asset.manifest?.verdict ?? "").trim());

/** The one take a subject keeps: the owner's pick, then the take already in use, then any other good one. */
export function keptTake(card: SubjectCard, verdicts: Readonly<Record<string, string>> = {}): BoardAsset | undefined {
  const good = (card.buckets.Good ?? []).filter((asset) => !asset.manifest?.pruned);
  return good.find((asset) => explicitGood(asset, verdicts)) ?? good.find((asset) => asset.manifest?.promotedTo) ?? good[0];
}

/** Takes that must give up their mark when another one is picked, so a subject never keeps two. */
export function takesToRelease(card: Pick<SubjectCard, "takes">, picked: BoardAsset, verdicts: Readonly<Record<string, string>> = {}): BoardAsset[] {
  return card.takes.filter((take) => assetKey(take) !== assetKey(picked) && !take.manifest?.pruned
    && take.manifest?.source !== "repo-scratch" && explicitGood(take, verdicts));
}

/** Test evidence and document pictures are media, but not art the project needs. */
export const isBoardArt = (asset: BoardAsset, verdicts: Readonly<Record<string, string>> = {}) =>
  !!asset.manifest || !!verdicts[assetKey(asset)] || !/^(?:docs(?!\/art\/)|artifacts|test|tests)\//i.test(asset.path);
