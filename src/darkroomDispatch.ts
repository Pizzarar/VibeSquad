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

export function assembleDarkroomSendPayload({ markdown, overview, crops }: ExportPayload, {
  overallNote = "", maxImages = Infinity, maxBytes = runnerInputBytes,
}: { overallNote?: string; maxImages?: number; maxBytes?: number } = {}) {
  const notes = [overallNote.trim(), markdown].filter(Boolean).join("\n\n");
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
  // Keep a prefix in annotation order and make room for the omission notice itself.
  while (images.length && maxImages >= 1) {
    const omitted = crops.length + 1 - images.length;
    const notice = omitted
      ? `\n\nAttachment limit reached. Last ${omitted} ${omitted === 1 ? "crop" : "crops"} omitted. All fix notes are included.`
      : "";
    // JSON escapes the line breaks. Only the surrounding string quotes are already counted.
    if (bytes + jsonBytes(notice) - 2 <= limit) return { text: notes + notice, images };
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

export function assembleNewTakeBrief(title: string, asset: MediaAsset, tweak: string, takes = 1) {
  return [
    `Generate ${takes > 1 ? `${takes} new takes` : "a new take"} for this Darkroom subject. Keep the reference take intact.` + HAND_IN
      + (takes > 1 ? " Make the new takes clearly different, and end each file name with its own next free number, like _v2." : ""),
    "Subject: " + title,
    "Reference take: " + asset.path,
    "Source: " + (asset.manifest?.source ?? "project"),
    asset.manifest && "Take metadata: " + JSON.stringify(asset.manifest),
    tweak.trim() && "Tweak: " + tweak.trim(),
  ].filter(Boolean).join("\n");
}
