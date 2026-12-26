import { ART_DUET, ART_PAINTERS, isLiveDuetMember } from "../server/art-duet.mjs";
import type { MediaAsset } from "./darkroomLogic";
import type { PaseoAgent } from "./agentTypes";
import type { buildDarkroomExportPayload } from "./darkroomAnnotate";

type Target = Pick<PaseoAgent, "id" | "labels" | "title" | "archivedAt"> & {
  status: string;
  queued?: unknown;
  // Prefer the app's resolved Squad (which also handles worktrees and unlabeled agents).
  teamId?: string;
};

export function resolveDarkroomTargets(agents: readonly Target[], { projectId, selectedAgentId }: {
  projectId: string;
  selectedAgentId?: string | null;
}) {
  const painters: Target[] = [];
  const directors: Target[] = [];
  const otherAgents: Target[] = [];
  for (const agent of agents) {
    const { team, profile, role = "" } = agent.labels;
    if (!projectId || (agent.teamId ?? team) !== projectId || !isLiveDuetMember(agent)
      || /^former-/i.test(role.trim()) || /\(old\)/i.test(agent.title ?? "")) continue;
    const name = profile?.trim() || role.trim().replaceAll("-", " ").replace(/\b\w/g, c => c.toUpperCase());
    if (ART_PAINTERS.has(name)) painters.push(agent);
    else if (Object.hasOwn(ART_DUET, name)) directors.push(agent);
    else otherAgents.push(agent);
  }
  const artAgents = [...painters, ...directors];
  const defaultTarget = artAgents[0] ?? otherAgents.find(a => a.id === selectedAgentId)
    ?? otherAgents.find(a => a.labels.role === "lead" || a.labels.role === "brainstorm") ?? otherAgents[0];
  return { defaultTarget, artAgents, otherAgents, hasArtAgent: artAgents.length > 0 };
}

export const onlyPainters = <T extends Pick<Target, "labels">>(agents: readonly T[]) =>
  agents.filter(({ labels }) => ART_PAINTERS.has(labels.profile?.trim() || (labels.role ?? "").trim().replaceAll("-", " ").replace(/\b\w/g, c => c.toUpperCase())));

type ExportPayload = ReturnType<typeof buildDarkroomExportPayload>;
type Attachment = { data: string; mimeType: string };
const attachment = ({ data, mimeType }: Attachment) => ({ data, mimeType });
// Runner input has a 24 MiB JSON body limit (server/vibesquad-api.mjs), no separate count cap.
const runnerInputBytes = 24 * 1024 * 1024;
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

const SOURCE_PREFIX_RE = /^(?:generated|scratch|repo-scratch|project):/;
const SAFE_SEGMENT_RE = /^[^/\\:\p{Cc}]+$/u;
const BLOCKED_SEGMENTS = new Set([".", ".."]);

function safeTargetSegment(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.startsWith(".") || trimmed.includes("..")
    || BLOCKED_SEGMENTS.has(trimmed) || !SAFE_SEGMENT_RE.test(trimmed) || /[. ]$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function splitSubjectVersion(fileName: string): { stem: string; version?: number } {
  const base = fileName.replace(/\.[a-z0-9]+$/i, "");
  const match = /_v(\d+)$/i.exec(base);
  if (match) {
    const stem = base.slice(0, match.index).replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "take";
    const version = Number(match[1]);
    return { stem, version: Number.isSafeInteger(version) && version >= 1 ? version : undefined };
  }
  const stem = base.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "take";
  return { stem };
}

export type RedoReturnTarget = { returnPath: string; parentTake: string };

/** Computes a deterministic `<lane>/<unit>/<subject>_vN.png` return target and `parentTake` ref for a redo request. */
export function nextRedoReturnTarget(
  asset: Pick<MediaAsset, "path" | "name" | "manifest">,
  existingPaths: readonly string[] = [],
  { lane: laneOverride, unit: unitOverride }: { lane?: string; unit?: string } = {},
): RedoReturnTarget {
  const source = asset.manifest?.source ?? "project";
  const cleanAssetPath = asset.path.replaceAll("\\", "/");
  const parentTake = `${source}:${cleanAssetPath}`;
  const pathParts = cleanAssetPath.split("/");
  const lane = safeTargetSegment(laneOverride)
    ?? safeTargetSegment(asset.manifest?.lane)
    ?? (source === "generated" && pathParts.length >= 3 ? safeTargetSegment(pathParts[0]) : undefined)
    ?? "darkroom";
  const unit = safeTargetSegment(unitOverride)
    ?? safeTargetSegment(asset.manifest?.unit)
    ?? (source === "generated" && pathParts.length >= 3 ? safeTargetSegment(pathParts[1]) : undefined)
    ?? "edits";
  const fileName = (asset.manifest?.file ?? asset.name ?? pathParts[pathParts.length - 1] ?? "").split(/[\\/]/).pop() ?? "";
  const { stem, version: ownVersion } = splitSubjectVersion(fileName);
  const unitPrefix = `${lane}/${unit}/`.toLowerCase();
  const escapedStem = stem.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const versionFileRe = new RegExp(`(?:^|/)${escapedStem}_v(\\d+)\\.[a-z0-9]+$`, "i");
  let maxUsed = ownVersion ?? 1;
  for (const raw of [cleanAssetPath, ...existingPaths]) {
    const normalized = raw.replace(SOURCE_PREFIX_RE, "").replaceAll("\\", "/");
    if (!normalized.toLowerCase().startsWith(unitPrefix)) continue;
    const rel = normalized.slice(unitPrefix.length);
    const match = versionFileRe.exec(rel);
    if (!match) continue;
    const num = Number(match[1]);
    if (Number.isSafeInteger(num) && num > maxUsed) maxUsed = num;
  }
  return {
    returnPath: `${lane}/${unit}/${stem}_v${maxUsed + 1}.png`,
    parentTake,
  };
}

/** Formats redo instructions with a deterministic return target path and parentTake reference. */
export function formatDarkroomRedoPrompt({
  returnPath = "",
  parentTake = "",
  markdown = "",
  overallNote = "",
}: {
  returnPath?: string;
  parentTake?: string;
  markdown?: string;
  overallNote?: string;
}): string {
  const targetLines = [
    returnPath && `Return target: ${returnPath}`,
    parentTake && `Parent take: ${parentTake}`,
  ].filter(Boolean);
  const targetBlock = targetLines.length
    ? [
        "Save the new take to this exact path (keep the parent take intact):",
        ...targetLines,
        "Record the same unit and parentTake in manifest.json so it shows up and highlights in the Darkroom.",
      ].join("\n")
    : "";
  return [overallNote.trim(), targetBlock, markdown.trim()].filter(Boolean).join("\n\n");
}

export type ActiveRedo = {
  subjectId: string;
  subjectTitle: string;
  parentTake: string;
  returnPath: string;
  knownKeys: readonly string[];
  sentAt: number;
};

const assetKeyOf = (asset: Pick<MediaAsset, "path" | "manifest">) => `${asset.manifest?.source ?? "project"}:${asset.path}`;

/** Returns the first newly landed generated take matching an active redo's returnPath or parentTake. */
export function findArrivedRedoTake<T extends Pick<MediaAsset, "path" | "manifest">>(
  redo: ActiveRedo,
  assets: readonly T[],
): T | undefined {
  const known = new Set(redo.knownKeys);
  const exactTarget = assets.find((asset) =>
    asset.manifest?.source === "generated"
    && !asset.manifest.pruned
    && asset.path === redo.returnPath
    && !known.has(assetKeyOf(asset)),
  );
  if (exactTarget) return exactTarget;
  return assets.find((asset) =>
    asset.manifest?.source === "generated"
    && !asset.manifest.pruned
    && Boolean(redo.parentTake)
    && asset.manifest.parentTake === redo.parentTake
    && !known.has(assetKeyOf(asset)),
  );
}

/** Splits active redos into still-waiting redos and arrived `{ redo, take, exact }` pairs.
 *  Exact matches (returnPath or parentTake) highlight and auto-select the returned take.
 *  Fallback matches (a new non-pruned take on the same subject card without metadata) clear
 *  the waiting badge without claiming an exact highlight match. */
export function resolveActiveRedos<T extends Pick<MediaAsset, "path" | "manifest">>(
  redos: readonly ActiveRedo[],
  assets: readonly T[],
  subjectCards: readonly { id: string; takes: readonly T[] }[] = [],
): { waiting: ActiveRedo[]; arrived: Array<{ redo: ActiveRedo; take: T; exact: boolean }> } {
  const waiting: ActiveRedo[] = [];
  const arrived: Array<{ redo: ActiveRedo; take: T; exact: boolean }> = [];
  for (const redo of redos) {
    const exactTake = findArrivedRedoTake(redo, assets);
    if (exactTake) {
      arrived.push({ redo, take: exactTake, exact: true });
      continue;
    }
    const known = new Set(redo.knownKeys);
    const matchingCard = subjectCards.find((card) =>
      (Boolean(redo.subjectId) && card.id === redo.subjectId)
      || (Boolean(redo.parentTake) && card.takes.some((take) => assetKeyOf(take) === redo.parentTake)),
    );
    const fallbackTake = matchingCard?.takes.find((take) =>
      !take.manifest?.pruned && !known.has(assetKeyOf(take)),
    );
    if (fallbackTake) arrived.push({ redo, take: fallbackTake, exact: false });
    else waiting.push(redo);
  }
  return { waiting, arrived };
}

/** Merges a newly arrived take key into an open subject's key list while keeping all earlier takes intact. */
export function mergeArrivedTakeKeys(existingKeys: readonly string[], arrivedKey: string): string[] {
  return existingKeys.includes(arrivedKey) ? [...existingKeys] : [...existingKeys, arrivedKey];
}

/** Returns true when any active redo targets the given subject card. */
export function isRedoWaitingForCard(
  redos: readonly ActiveRedo[],
  card: { id: string; takes: readonly Pick<MediaAsset, "path" | "manifest">[] },
): boolean {
  return redos.some((redo) =>
    (Boolean(redo.subjectId) && redo.subjectId === card.id)
    || (Boolean(redo.parentTake) && card.takes.some((take) => assetKeyOf(take) === redo.parentTake)),
  );
}

export function assembleDarkroomSendPayload({ markdown, overview, crops }: ExportPayload, {
  overallNote = "", maxImages = Infinity, maxBytes = runnerInputBytes, returnPath = "", parentTake = "",
}: { overallNote?: string; maxImages?: number; maxBytes?: number; returnPath?: string; parentTake?: string } = {}) {
  const notes = (returnPath || parentTake)
    ? formatDarkroomRedoPrompt({ returnPath, parentTake, markdown, overallNote })
    : [overallNote.trim(), markdown].filter(Boolean).join("\n\n");
  const images = [attachment(overview)];
  // Base64 is ASCII and never needs JSON escaping. Count each attachment once, including its comma.
  const emptyImageBytes = jsonBytes({ data: "", mimeType: overview.mimeType });
  let bytes = jsonBytes({ text: notes, images: [] }) + emptyImageBytes + overview.data.length;
  const limit = Math.min(maxBytes, runnerInputBytes);
  for (const crop of crops) {
    const extra = 1 + emptyImageBytes + crop.data.length;
    if (images.length >= maxImages || bytes + extra > limit) break;
    images.push(attachment(crop));
    bytes += extra;
  }
  const extraFields = {
    ...(returnPath ? { returnPath } : {}),
    ...(parentTake ? { parentTake } : {}),
  };
  // Keep a prefix in annotation order and make room for the omission notice itself.
  while (images.length && maxImages >= 1) {
    const omitted = crops.length + 1 - images.length;
    const notice = omitted
      ? `\n\nAttachment limit reached. Last ${omitted} ${omitted === 1 ? "crop" : "crops"} omitted. All fix notes are included.`
      : "";
    // JSON escapes the line breaks. Only the surrounding string quotes are already counted.
    if (bytes + jsonBytes(notice) - 2 <= limit) return { text: notes + notice, images, ...extraFields };
    bytes -= 1 + emptyImageBytes + images.pop()!.data.length;
  }
  throw new Error("The overview and notes exceed the send limit. Try a smaller image or shorter notes.");
}

type SlotBrief = { title: string; kind?: string; brief?: string; unit?: string };
/** The recorded look of a place: its style anchor file and palette. */
export type DarkroomLook = { anchor?: string; palette?: readonly string[] };

const slotLines = (slot: SlotBrief) => [
  "Title: " + slot.title,
  slot.kind && "Kind: " + slot.kind,
  slot.unit && "Unit: " + slot.unit,
  slot.brief,
];
const lookLines = (look?: DarkroomLook) => [
  look?.anchor && "Match the style of: " + look.anchor,
  look?.palette?.length && "Palette: " + look.palette.join(" "),
];

// The page spots new art by its file name, place and kind, so the brief has to ask for them.
const HAND_IN = " Name each file after its title, and record the same unit and kind in the manifest, so it shows up in the Darkroom.";

/** The most takes one press can ask for, so a slip cannot start a huge job. */
export const MAX_TAKES = 4;
const several = (takes: number) => takes > 1 ? ` Make the takes clearly different, and end their file names with _v1 to _v${takes}.` : "";

export function assembleMissingSlotBrief(slot: SlotBrief, look?: DarkroomLook, takes = 1) {
  return [`Generate ${takes > 1 ? `${takes} takes` : "a take"} for this Darkroom art slot.` + HAND_IN + several(takes), ...slotLines(slot), ...lookLines(look)].filter(Boolean).join("\n");
}

/** One brief for every missing slot, so the whole batch is a single send. */
export function assembleMissingBatchBrief(slots: readonly SlotBrief[], look?: DarkroomLook, takes = 1) {
  if (!slots.length) throw new Error("Nothing is missing.");
  if (slots.length === 1) return assembleMissingSlotBrief(slots[0], look, takes);
  return [
    `Generate ${takes > 1 ? `${takes} takes` : "one take"} for each of these ${slots.length} missing Darkroom art slots. Skip any that already have art.` + HAND_IN + several(takes),
    ...slots.map((slot, i) => [`Slot ${i + 1} of ${slots.length}`, ...slotLines(slot)].filter(Boolean).join("\n")),
    lookLines(look).filter(Boolean).join("\n"),
  ].filter(Boolean).join("\n\n");
}

/** Who takes a batch: a live Art Agent, else the Squad's lead or Buddy. Never an unrelated worker. */
export function batchTarget({ artAgents, otherAgents }: Pick<ReturnType<typeof resolveDarkroomTargets>, "artAgents" | "otherAgents">) {
  return artAgents[0] ?? otherAgents.find(a => a.labels.role === "lead") ?? otherAgents.find(a => a.labels.role === "brainstorm");
}

/** Who gets the project deletion request: the project's Overlord / lead first, then Buddy. */
export function deleteRequestTarget({ artAgents, otherAgents }: Pick<ReturnType<typeof resolveDarkroomTargets>, "artAgents" | "otherAgents">) {
  return otherAgents.find(a => a.labels.role === "lead") ?? otherAgents.find(a => a.labels.role === "brainstorm") ?? artAgents[0];
}

/** Prepares a single plain-language request listing removed files for the project's Overlord. Never deletes anything itself. */
export function assembleDeleteRequestBrief(projectName: string, files: readonly string[], note = ""): string {
  const unique = [...new Set(files.map((f) => f.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  if (!unique.length) throw new Error("No files are marked as removed.");
  const count = unique.length;
  const heading = `Please remove ${count} unused ${count === 1 ? "file" : "files"} from ${projectName || "this project"}.`;
  const steps = [
    "1. Work on a new branch (do not delete directly on the main branch).",
    "2. Check that nothing in the code, scenes, manifests, or docs still uses these files.",
    "3. Remove only the files that are truly unused, and open a normal review listing what you checked and anything you kept.",
  ];
  return [
    heading,
    steps.join("\n"),
    note.trim() && `Note: ${note.trim()}`,
    `Files (${count}):\n${unique.map((file) => `- ${file}`).join("\n")}`,
  ].filter(Boolean).join("\n\n");
}

/** Prepares one shared redo note covering several selected pictures at once. */
export function assembleBulkRedoBrief(paths: readonly string[], note: string): string {
  const unique = [...new Set(paths.map((p) => p.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  if (!unique.length) throw new Error("No pictures selected.");
  const count = unique.length;
  return [
    `Please redo ${count} ${count === 1 ? "picture" : "pictures"} from Darkroom.`,
    note.trim() && `What to change (for all of them): ${note.trim()}`,
    `Pictures (${count}):\n${unique.map((p) => `- ${p}`).join("\n")}`,
  ].filter(Boolean).join("\n\n");
}

export function assembleNewTakeBrief(title: string, asset: MediaAsset, tweak: string, takes = 1, returnTarget?: RedoReturnTarget) {
  return [
    `Generate ${takes > 1 ? `${takes} new takes` : "a new take"} for this Darkroom subject. Keep the reference take intact.` + HAND_IN
      + (takes > 1 ? " Make the new takes clearly different, and end each file name with its own next free number, like _v2." : ""),
    "Subject: " + title,
    "Reference take: " + asset.path,
    returnTarget?.returnPath && "Return target: " + returnTarget.returnPath,
    returnTarget?.parentTake && "Parent take: " + returnTarget.parentTake,
    "Source: " + (asset.manifest?.source ?? "project"),
    asset.manifest && "Take metadata: " + JSON.stringify(asset.manifest),
    tweak.trim() && "Tweak: " + tweak.trim(),
  ].filter(Boolean).join("\n");
}
