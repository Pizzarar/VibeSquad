import { useEffect, useMemo, useRef, useState } from "react";
import {
  conference,
  ConferenceRequestError,
  roomImageUrl,
  type ChangeMark,
  type ChangePicture,
  type OwnerChangeMarks,
  type Room,
  type RoomChangesState,
  type SaveChangeMarksInput,
} from "./conferenceRoomClient";
import "./ConferenceChanges.css";

export type ConferenceViewMode = "classic" | "changes";
export const CONF_VIEW_MODE_KEY = "vs.conf.viewMode";

const EMPTY_MARKS: OwnerChangeMarks = { cards: {}, questions: {} };
const POLL_INTERVAL_MS = 1500;
const POLL_MAX_ATTEMPTS = 120;

const FRIENDLY_MODEL_RULES: Array<[RegExp, string]> = [
  [/^(?:[\w-]+\/)?gpt-6\.2-sol(?:-(?:low|medium|high|xhigh))?$/i, "Sol"],
  [/^(?:[\w-]+\/)?gpt-6\.3-astra(?:-(?:low|medium|high|xhigh))?$/i, "Astra"],
  [/^(?:[\w-]+\/)?gemini(?:[\w.-]*-)?neon(?:-(?:low|medium|high|xhigh))?$/i, "Neon"],
  [/^(?:[\w-]+\/)?gemini(?:[\w.-]*-)?carbon(?:-(?:low|medium|high|xhigh))?$/i, "Carbon"],
  [/^(?:[\w-]+\/)?gemini(?:[\w.-]*-)?hydrogen(?:-(?:low|medium|high|xhigh))?$/i, "Hydrogen"],
  [/^(?:[\w-]+\/)?gemini(?:[\w.-]*-)?helium(?:-(?:low|medium|high|xhigh))?$/i, "Helium"],
  [/^(?:[\w-]+\/)?claude-opus[\w.-]*$/i, "Opus"],
  [/^(?:[\w-]+\/)?claude-sonnet[\w.-]*$/i, "Sonnet"],
  [/^(?:[\w-]+\/)?claude-haiku[\w.-]*$/i, "Haiku"],
  [/^(?:[\w-]+\/)?claude-fable[\w.-]*$/i, "Fable"],
  [/^(?:claude\s+)?opus(?:\s+\d+(?:\.\d+)*)?$/i, "Opus"],
  [/^(?:claude\s+)?sonnet(?:\s+\d+(?:\.\d+)*)?$/i, "Sonnet"],
  [/^(?:claude\s+)?haiku(?:\s+\d+(?:\.\d+)*)?$/i, "Haiku"],
  [/^(?:claude\s+)?fable(?:\s+\d+(?:\.\d+)*)?$/i, "Fable"],
  [/^(?:[\w-]+\/)?kimi[\w.-]*$/i, "Kimi"],
  [/^(?:[\w-]+\/)?grok[\w.-]*$/i, "Grok"],
  [/^sol$/i, "Sol"],
  [/^astra$/i, "Astra"],
  [/^neon$/i, "Neon"],
  [/^carbon$/i, "Carbon"],
  [/^hydrogen$/i, "Hydrogen"],
  [/^helium$/i, "Helium"],
];

const INLINE_MODEL_RULES: Array<[RegExp, string]> = [
  [/(?<![\w/])(?:[\w-]+\/)?gpt-6\.2-sol(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Sol"],
  [/(?<![\w/])(?:[\w-]+\/)?gpt-6\.3-astra(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Astra"],
  [/(?<![\w/])(?:[\w-]+\/)?gemini(?:[\w.-]*-)?neon(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Neon"],
  [/(?<![\w/])(?:[\w-]+\/)?gemini(?:[\w.-]*-)?carbon(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Carbon"],
  [/(?<![\w/])(?:[\w-]+\/)?gemini(?:[\w.-]*-)?hydrogen(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Hydrogen"],
  [/(?<![\w/])(?:[\w-]+\/)?gemini(?:[\w.-]*-)?helium(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Helium"],
  [/(?<![\w/])(?:[\w-]+\/)?claude-opus[\w.-]*(?![\w-])/gi, "Opus"],
  [/(?<![\w/])(?:[\w-]+\/)?claude-sonnet[\w.-]*(?![\w-])/gi, "Sonnet"],
  [/(?<![\w/])(?:[\w-]+\/)?claude-haiku[\w.-]*(?![\w-])/gi, "Haiku"],
  [/(?<![\w/])(?:[\w-]+\/)?claude-fable[\w.-]*(?![\w-])/gi, "Fable"],
  [/(?<![\w/])grok-sub\/[\w.-]+(?![\w-])/gi, "Grok"],
  [/(?<![\w/])(?:[\w-]+\/)?kimi-[\w.-]+(?![\w-])/gi, "Kimi"],
  [/\b(?:Claude\s+)?Opus\s+\d+(?:\.\d+)*\b/gi, "Opus"],
  [/\b(?:Claude\s+)?Sonnet\s+\d+(?:\.\d+)*\b/gi, "Sonnet"],
  [/\b(?:Claude\s+)?Haiku\s+\d+(?:\.\d+)*\b/gi, "Haiku"],
  [/\b(?:Claude\s+)?Fable\s+\d+(?:\.\d+)*\b/gi, "Fable"],
];

function friendlyModelName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  for (const [pattern, friendly] of FRIENDLY_MODEL_RULES) {
    if (pattern.test(trimmed)) return friendly;
  }
  const leaf = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  for (const [pattern, friendly] of FRIENDLY_MODEL_RULES) {
    if (pattern.test(leaf)) return friendly;
  }
  return trimmed;
}

function cleanDisplayText(text: string): string {
  let s = text;
  for (const [pattern, friendly] of INLINE_MODEL_RULES) {
    s = s.replace(pattern, friendly);
  }
  return s.replace(/\b(the)\s+seats\b/gi, (_full, article: string) => (article[0] === "T" ? "The models" : "the models"));
}

export function readConferenceViewMode(): ConferenceViewMode {
  try {
    return localStorage.getItem(CONF_VIEW_MODE_KEY) === "changes" ? "changes" : "classic";
  } catch {
    return "classic";
  }
}

export function writeConferenceViewMode(mode: ConferenceViewMode): void {
  try {
    localStorage.setItem(CONF_VIEW_MODE_KEY, mode);
  } catch {
    /* storage unavailable */
  }
}

function usePhoneLayout(): boolean {
  const [phone, setPhone] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 680px)").matches : false,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mql = window.matchMedia("(max-width: 680px)");
    const sync = () => setPhone(mql.matches);
    sync();
    mql.addEventListener("change", sync);
    return () => mql.removeEventListener("change", sync);
  }, []);
  return phone;
}

function applyMarkPatch(prev: OwnerChangeMarks, patch: SaveChangeMarksInput): OwnerChangeMarks {
  const next: OwnerChangeMarks = {
    ...prev,
    cards: { ...prev.cards },
    questions: { ...prev.questions },
  };
  if (patch.cardId !== undefined) {
    const existing = { ...(next.cards[patch.cardId] ?? {}) };
    if ("mark" in patch) {
      if (patch.mark) existing.mark = patch.mark;
      else delete existing.mark;
    }
    if ("note" in patch) {
      if (patch.note) existing.note = patch.note;
      else delete existing.note;
    }
    if (existing.mark || existing.note) next.cards[patch.cardId] = existing;
    else delete next.cards[patch.cardId];
  }
  if (patch.questionId !== undefined) {
    const existing = { ...(next.questions[patch.questionId] ?? {}) };
    if ("choice" in patch) {
      if (patch.choice) existing.choice = patch.choice;
      else delete existing.choice;
    }
    if ("answer" in patch) {
      if (patch.answer) existing.answer = patch.answer;
      else delete existing.answer;
    }
    if (existing.choice || existing.answer) next.questions[patch.questionId] = existing;
    else delete next.questions[patch.questionId];
  }
  if ("roomNote" in patch) {
    if (patch.roomNote) next.roomNote = patch.roomNote;
    else delete next.roomNote;
  }
  return next;
}

export function ConferenceViewSwitch({ mode, onChange, mock }: {
  mode: ConferenceViewMode;
  onChange: (mode: ConferenceViewMode) => void;
  mock?: boolean;
}) {
  const btnClass = mock ? "mock-t conf-view-switch-btn" : "conf-view-switch-btn";
  return (
    <div className="conf-view-switch" data-testid="conf-view-switch" role="group" aria-label="Conference view">
      <button
        type="button"
        className={btnClass}
        data-testid="conf-view-room"
        aria-pressed={mode === "classic"}
        onClick={() => onChange("classic")}
      >
        Room
      </button>
      <button
        type="button"
        className={btnClass}
        data-testid="conf-view-changes"
        aria-pressed={mode === "changes"}
        onClick={() => onChange("changes")}
      >
        What’s changing
      </button>
    </div>
  );
}

function ChangePictureView({ roomId, cardTitle, picture }: {
  roomId: string;
  cardTitle: string;
  picture: ChangePicture;
}) {
  switch (picture.kind) {
    case "swap":
      return (
        <div className="cc-pic cc-pic-swap" data-pic-kind="swap">
          <div className="cc-swap-box is-before">
            <span className="cc-swap-label">Today</span>
            <span className="cc-swap-text">{cleanDisplayText(picture.before)}</span>
          </div>
          <span className="cc-swap-arrow" aria-hidden="true">→</span>
          <div className="cc-swap-box is-after">
            <span className="cc-swap-label">After</span>
            <span className="cc-swap-text">{cleanDisplayText(picture.after)}</span>
          </div>
        </div>
      );
    case "steps":
      return (
        <ol className="cc-pic cc-pic-steps" data-pic-kind="steps">
          {picture.items.map((item, idx) => (
            <li key={idx} className="cc-step-item">
              <span className="cc-step-num" aria-hidden="true">{idx + 1}</span>
              <span className="cc-step-text">{cleanDisplayText(item)}</span>
              {idx < picture.items.length - 1 && <span className="cc-step-arrow" aria-hidden="true">→</span>}
            </li>
          ))}
        </ol>
      );
    case "split":
      return (
        <div className="cc-pic cc-pic-split" data-pic-kind="split">
          <div className="cc-split-col">
            <span className="cc-split-label">{cleanDisplayText(picture.leftLabel)}</span>
            <span className="cc-split-text">{cleanDisplayText(picture.leftText)}</span>
          </div>
          <div className="cc-split-vs" aria-hidden="true">vs</div>
          <div className="cc-split-col is-right">
            <span className="cc-split-label">{cleanDisplayText(picture.rightLabel)}</span>
            <span className="cc-split-text">{cleanDisplayText(picture.rightText)}</span>
          </div>
        </div>
      );
    case "map":
      return (
        <div className="cc-pic cc-pic-map" data-pic-kind="map">
          {picture.nodes.map((node, idx) => (
            <span key={idx} className="cc-map-entry">
              <span className="cc-map-node">{cleanDisplayText(node)}</span>
              {idx < picture.nodes.length - 1 && <span className="cc-map-link" aria-hidden="true">─</span>}
            </span>
          ))}
        </div>
      );
    case "image":
      if (!picture.imageId) return null;
      return (
        <figure className="cc-pic cc-pic-image" data-pic-kind="image">
          <img
            src={roomImageUrl(roomId, picture.imageId)}
            alt={cleanDisplayText(picture.caption || cardTitle)}
            loading="lazy"
          />
          {picture.caption && <figcaption>{cleanDisplayText(picture.caption)}</figcaption>}
        </figure>
      );
    default:
      return null;
  }
}

export type ConferenceChangesProps = {
  room: Room;
  locked: boolean;
  mock?: boolean;
};

const ALL_FILTER = "__all__";
const SPLITS_FILTER = "__splits__";
const CONFLICT_DRAFT_MESSAGE = "Cards updated — review and save your draft";

// Persist per-room save ordering, per-field sequence numbers, and unresolved conflict drafts
// across Room <-> What's changing remounts.
const roomSaveQueue = new Map<string, Promise<void>>();
const roomFieldSeq = new Map<string, Map<string, number>>();
const roomConflictDrafts = new Map<string, Map<string, SaveChangeMarksInput>>();

function getRoomFieldSeq(roomId: string): Map<string, number> {
  let map = roomFieldSeq.get(roomId);
  if (!map) {
    map = new Map<string, number>();
    roomFieldSeq.set(roomId, map);
  }
  return map;
}

function getRoomConflictDrafts(roomId: string): Map<string, SaveChangeMarksInput> {
  let map = roomConflictDrafts.get(roomId);
  if (!map) {
    map = new Map<string, SaveChangeMarksInput>();
    roomConflictDrafts.set(roomId, map);
  }
  return map;
}

function deleteRoomConflictDraft(roomId: string, fieldKey: string): void {
  const map = roomConflictDrafts.get(roomId);
  if (!map) return;
  map.delete(fieldKey);
  if (map.size === 0) roomConflictDrafts.delete(roomId);
}

function replaceRoomConflictDrafts(roomId: string, next: Map<string, SaveChangeMarksInput>): void {
  if (next.size === 0) roomConflictDrafts.delete(roomId);
  else roomConflictDrafts.set(roomId, new Map(next));
}

function enqueueRoomSave(roomId: string, fn: () => Promise<void>): Promise<void> {
  const prev = roomSaveQueue.get(roomId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  roomSaveQueue.set(roomId, next);
  void next.then(
    () => {
      if (roomSaveQueue.get(roomId) === next) roomSaveQueue.delete(roomId);
    },
    () => {
      if (roomSaveQueue.get(roomId) === next) roomSaveQueue.delete(roomId);
    },
  );
  return next;
}

type RecoveryBaseline = {
  isRetry: boolean;
  cardsRevision: string | null;
  generatedAt: string | null;
  source: string | null;
};

function cardsRevisionOf(state: RoomChangesState | null): string {
  if (!state) return "";
  const ids = (state.cards ?? []).map(c => c.id).join(",");
  return `${state.generatedAt ?? ""}|${state.source ?? ""}|${ids}`;
}

function isSameCardsRevisionAndFingerprints(a: RoomChangesState | null, b: RoomChangesState | null): boolean {
  if (!a || !b) return false;
  const revA = cardsRevisionOf(a);
  const revB = cardsRevisionOf(b);
  if (!revA || revA !== revB) return false;
  const cardsA = a.cards ?? [];
  const cardsB = b.cards ?? [];
  if (cardsA.length !== cardsB.length) return false;
  return cardsA.every((card, idx) => {
    const other = cardsB[idx];
    return other && card.id === other.id && (card.fingerprint ?? "") === (other.fingerprint ?? "");
  });
}

function saveUnmountedConflictDraft(
  roomId: string,
  fieldKey: string,
  patch: SaveChangeMarksInput,
  seq: number,
  seqMap: Map<string, number>,
  serverChanges: RoomChangesState,
  baseChanges: RoomChangesState | null,
): void {
  const isStaleEdit = seqMap.get(fieldKey) !== seq;
  // Record unresolved conflict drafts before skipping unmount handling so they
  // survive switching to Room and back to What's changing, while still ignoring
  // stale edits against the same revision and fingerprints.
  if (isStaleEdit && isSameCardsRevisionAndFingerprints(serverChanges, baseChanges)) {
    return;
  }
  const drafts = getRoomConflictDrafts(roomId);
  if (!isStaleEdit || !drafts.has(fieldKey)) {
    drafts.set(fieldKey, patch);
  }
}

function saveUnmountedTransientDraft(
  roomId: string,
  fieldKey: string,
  patch: SaveChangeMarksInput,
  seq: number,
  seqMap: Map<string, number>,
): void {
  if (seqMap.get(fieldKey) !== seq) return;
  getRoomConflictDrafts(roomId).set(fieldKey, patch);
}

function buildPatchForFieldKey(fieldKey: string, currentMarks: OwnerChangeMarks): SaveChangeMarksInput | null {
  if (fieldKey === "room-note") {
    return { roomNote: currentMarks.roomNote ?? "" };
  }
  if (fieldKey.startsWith("card-mark:")) {
    const cardId = fieldKey.slice("card-mark:".length);
    return { cardId, mark: currentMarks.cards[cardId]?.mark ?? null };
  }
  if (fieldKey.startsWith("card-note:")) {
    const cardId = fieldKey.slice("card-note:".length);
    return { cardId, note: currentMarks.cards[cardId]?.note ?? "" };
  }
  if (fieldKey.startsWith("q-choice:")) {
    const questionId = fieldKey.slice("q-choice:".length);
    return { questionId, choice: currentMarks.questions[questionId]?.choice ?? null };
  }
  if (fieldKey.startsWith("q-answer:")) {
    const questionId = fieldKey.slice("q-answer:".length);
    return { questionId, answer: currentMarks.questions[questionId]?.answer ?? "" };
  }
  return null;
}

function isValidChoiceForQuestion(
  question: { choices?: string[] },
  rawChoice: unknown,
): boolean {
  if (rawChoice === undefined || rawChoice === null) return true;
  if (typeof rawChoice !== "string") return false;
  const trimmedChoice = rawChoice.trim();
  if (!trimmedChoice) return true;
  return Array.isArray(question.choices) && question.choices.includes(trimmedChoice);
}

function canApplyFieldKeyToState(
  nextChanges: RoomChangesState,
  fieldKey: string,
  patch?: SaveChangeMarksInput,
): boolean {
  if (fieldKey === "room-note") return true;
  if (fieldKey.startsWith("card-mark:")) {
    const cardId = fieldKey.slice("card-mark:".length);
    return nextChanges.cards.some(c => c.id === cardId);
  }
  if (fieldKey.startsWith("card-note:")) {
    const cardId = fieldKey.slice("card-note:".length);
    return nextChanges.cards.some(c => c.id === cardId);
  }
  if (fieldKey.startsWith("q-choice:")) {
    const questionId = fieldKey.slice("q-choice:".length);
    const question = nextChanges.questions.find(q => q.id === questionId);
    if (!question) return false;
    return patch ? isValidChoiceForQuestion(question, patch.choice) : true;
  }
  if (fieldKey.startsWith("q-answer:")) {
    const questionId = fieldKey.slice("q-answer:".length);
    return nextChanges.questions.some(q => q.id === questionId);
  }
  return false;
}

function hasDraftContent(patch: SaveChangeMarksInput): boolean {
  if (typeof patch.note === "string" && patch.note.trim().length > 0) return true;
  if (typeof patch.answer === "string" && patch.answer.trim().length > 0) return true;
  if (typeof patch.roomNote === "string" && patch.roomNote.trim().length > 0) return true;
  if (patch.mark === "keep" || patch.mark === "talk" || patch.mark === "cut") return true;
  if (typeof patch.choice === "string" && patch.choice.trim().length > 0) return true;
  return false;
}

function isPatchSameAsMarks(patch: SaveChangeMarksInput, marks: OwnerChangeMarks): boolean {
  if ("roomNote" in patch) {
    return (marks.roomNote ?? "") === (patch.roomNote ?? "");
  }
  if (patch.cardId !== undefined) {
    const entry = marks.cards[patch.cardId];
    if ("mark" in patch) return (entry?.mark ?? null) === (patch.mark ?? null);
    if ("note" in patch) return (entry?.note ?? "") === (patch.note ?? "");
  }
  if (patch.questionId !== undefined) {
    const entry = marks.questions[patch.questionId];
    if ("choice" in patch) return (entry?.choice ?? null) === (patch.choice ?? null);
    if ("answer" in patch) return (entry?.answer ?? "") === (patch.answer ?? "");
  }
  return false;
}

function describeOrphanedDraft(
  fieldKey: string,
  patch: SaveChangeMarksInput,
  currentChanges: RoomChangesState | null,
): { label: string; value: string } {
  const isIntermediate = currentChanges?.final === false;
  const cardSuffix = isIntermediate ? " (updating)" : " (card removed)";
  const qSuffix = isIntermediate ? " (updating)" : " (question removed)";
  if (fieldKey.startsWith("card-note:") && typeof patch.note === "string") {
    return { label: `Note${cardSuffix}`, value: patch.note };
  }
  if (fieldKey.startsWith("card-mark:") && patch.mark) {
    return { label: `Mark${cardSuffix}`, value: patch.mark.charAt(0).toUpperCase() + patch.mark.slice(1) };
  }
  if (fieldKey.startsWith("q-answer:") && typeof patch.answer === "string") {
    return { label: `Answer${qSuffix}`, value: patch.answer };
  }
  if (fieldKey.startsWith("q-choice:") && typeof patch.choice === "string") {
    const questionId = fieldKey.slice("q-choice:".length);
    const questionStillExists = Boolean(currentChanges?.questions.some(q => q.id === questionId));
    const choiceSuffix = isIntermediate
      ? " (updating)"
      : questionStillExists
        ? " (option removed)"
        : " (question removed)";
    return { label: `Choice${choiceSuffix}`, value: patch.choice };
  }
  if (fieldKey === "room-note" && typeof patch.roomNote === "string") {
    return { label: "Conference note", value: patch.roomNote };
  }
  return { label: isIntermediate ? "Draft (updating)" : "Removed item draft", value: "" };
}

function isRecoverableGenerateError(err: unknown): boolean {
  if (err instanceof ConferenceRequestError) {
    return err.status === 504 || err.status === 502 || err.status === 408 || err.status === 503;
  }
  if (err instanceof DOMException && err.name === "AbortError") {
    return false;
  }
  return err instanceof TypeError || err instanceof SyntaxError;
}

const TERMINAL_ROUND_STATUSES = new Set(["done", "stopped", "interrupted", "error"]);

function isContributingReply(rep: Room["rounds"][number]["replies"][number] | null | undefined): boolean {
  return rep?.status === "ok" && typeof rep.text === "string" && rep.text.trim().length > 0;
}

function hasOkReplyText(round: Room["rounds"][number] | null | undefined): boolean {
  return Array.isArray(round?.replies) && round.replies.some(isContributingReply);
}

function latestCompletedRoundForChanges(roomRounds: Room["rounds"]) {
  const rounds = Array.isArray(roomRounds) ? roomRounds : [];
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const r = rounds[i];
    if (TERMINAL_ROUND_STATUSES.has(r?.status ?? "") && hasOkReplyText(r)) {
      return r;
    }
  }
  return null;
}

const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u2028\u2029\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function plainLineForKey(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS_RE, "").trim();
  const clipped = cleaned.length <= max ? cleaned : cleaned.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
  return clipped.trim().replace(/\s+/g, " ").trim();
}

function effectiveSeatLegendKey(lineup: Room["lineup"], rounds: Room["rounds"]): string {
  const seatMap = new Map<number, string>();
  const canonicalByAlias = new Map<string, string>();
  const registerSeat = (seat: { label?: string; model?: string } | null | undefined, oneBasedIndex = 0) => {
    if (!seat || typeof seat !== "object") return;
    const label = plainLineForKey(seat.label, 80);
    const model = plainLineForKey(seat.model, 80);
    const friendly = friendlyModelName(label || model);
    if (!friendly) return;
    if (oneBasedIndex > 0 && !seatMap.has(oneBasedIndex)) {
      seatMap.set(oneBasedIndex, friendly);
    }
    const candidates = [friendly, label, model];
    if (model.includes("/")) candidates.push(model.slice(model.lastIndexOf("/") + 1));
    for (const c of candidates) {
      const clean = plainLineForKey(c, 80);
      if (!clean) continue;
      canonicalByAlias.set(clean.toLowerCase(), friendly);
    }
  };
  const seatList = Array.isArray(lineup) ? lineup : [];
  for (let i = 0; i < seatList.length; i += 1) {
    registerSeat(seatList[i], i + 1);
  }
  for (const round of Array.isArray(rounds) ? rounds : []) {
    for (const reply of Array.isArray(round?.replies) ? round.replies : []) {
      const idx = Number.isInteger(reply?.seatIndex) ? reply.seatIndex + 1 : 0;
      registerSeat(reply?.seat, idx);
    }
  }
  const legend = Array.from(seatMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([num, name]) => `${num}=${name}`);
  const aliases = Array.from(canonicalByAlias.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([alias, friendly]) => `${alias}->${friendly}`);
  return JSON.stringify([legend, aliases]);
}

function effectiveRoomImagesKey(rounds: Room["rounds"], pendingImages: Room["pendingImages"]): string {
  const seen = new Set<string>();
  const list: Array<[string, string]> = [];
  const add = (img: { id?: string; name?: string } | null | undefined) => {
    const id = typeof img?.id === "string" ? img.id.trim() : "";
    if (!id || seen.has(id)) return;
    seen.add(id);
    list.push([id, plainLineForKey(img?.name, 120) || "image"]);
  };
  for (const r of Array.isArray(rounds) ? rounds : []) {
    for (const img of Array.isArray(r?.images) ? r.images : []) add(img);
  }
  for (const img of Array.isArray(pendingImages) ? pendingImages : []) add(img);
  list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return JSON.stringify(list);
}

function roomSourceInputsKey(
  title: Room["title"],
  lineup: Room["lineup"],
  rounds: Room["rounds"],
  slate: Room["slate"],
  docs: Room["docs"],
  pendingImages: Room["pendingImages"],
): string {
  const latest = latestCompletedRoundForChanges(rounds);
  const slateText = typeof slate === "string" ? slate : "";
  const activeDocs = (Array.isArray(docs) ? docs : [])
    .filter(d => d && d.enabled !== false && (typeof d.text === "string" ? d.text.trim().length > 0 : d.chars > 0))
    .map(d => `${d.id ?? ""}:${d.name ?? ""}:${d.chars ?? 0}:${typeof d.text === "string" ? d.text : ""}`)
    .join("\0");
  const imageKey = effectiveRoomImagesKey(rounds, pendingImages);
  const titleKey = plainLineForKey(title, 160) || "Conference";
  const legendKey = effectiveSeatLegendKey(lineup, rounds);
  const contributingReplies = latest && Array.isArray(latest.replies)
    ? latest.replies
      .filter(isContributingReply)
      .map(r => `${r.seatIndex ?? ""}:${r.seat?.label ?? ""}:${r.seat?.model ?? ""}:${r.text.trim()}`)
      .join("\0")
    : "";
  const roundPart = latest
    ? `${latest.roundId || "round"}:${contributingReplies}`
    : "none";
  return JSON.stringify([roundPart, slateText, activeDocs, imageKey, titleKey, legendKey]);
}

function hasExtractableRoomContent(room: Room): boolean {
  if (typeof room.slate === "string" && room.slate.trim().length > 0) return true;
  if (Array.isArray(room.docs) && room.docs.some(d => d && d.enabled !== false && (typeof d.text === "string" ? d.text.trim().length > 0 : d.chars > 0))) {
    return true;
  }
  return latestCompletedRoundForChanges(room.rounds) !== null;
}

function normalizeServerMarks(raw?: OwnerChangeMarks): OwnerChangeMarks {
  if (!raw) return EMPTY_MARKS;
  return {
    cards: raw.cards ?? {},
    questions: raw.questions ?? {},
    ...(raw.roomNote ? { roomNote: raw.roomNote } : {}),
    ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
}

export function ConferenceChanges({
  room,
  locked,
  mock,
}: ConferenceChangesProps) {
  const isPhone = usePhoneLayout();
  const [changes, setChanges] = useState<RoomChangesState | null>(null);
  const [marks, setMarks] = useState<OwnerChangeMarks>(EMPTY_MARKS);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [pollActive, setPollActive] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState("");
  const [inFlightCount, setInFlightCount] = useState(0);
  const [conflictDrafts, setConflictDrafts] = useState<Array<[string, SaveChangeMarksInput]>>(() =>
    Array.from(roomConflictDrafts.get(room.id)?.entries() ?? []),
  );
  const [filter, setFilter] = useState<string>(ALL_FILTER);
  const [pageIndex, setPageIndex] = useState(0);

  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const debouncedPatchesRef = useRef<Map<string, { patch: SaveChangeMarksInput; seq: number }>>(new Map());
  const dirtyPatchesRef = useRef<Map<string, { patch: SaveChangeMarksInput; seq: number }>>(new Map());
  const recoveryPollRef = useRef(false);
  const recoveryErrorRef = useRef<string | null>(null);
  const recoveryBaselineRef = useRef<RecoveryBaseline | null>(null);
  const clearRecoveryState = () => {
    recoveryPollRef.current = false;
    recoveryErrorRef.current = null;
    recoveryBaselineRef.current = null;
  };
  const captureRecoveryBaseline = (isRetry: boolean): RecoveryBaseline => {
    const current = changesRef.current;
    const rev = cardsRevisionOf(current);
    return {
      isRetry,
      cardsRevision: rev || null,
      generatedAt: current?.generatedAt ?? null,
      source: current?.source ?? null,
    };
  };
  const retryAbortRef = useRef<AbortController | null>(null);
  const fieldSeqRef = useRef<Map<string, number>>(getRoomFieldSeq(room.id));
  const lastSentValuesRef = useRef<Map<string, string>>(new Map());
  const changesRef = useRef<RoomChangesState | null>(null);
  const marksRef = useRef<OwnerChangeMarks>(EMPTY_MARKS);
  const mountedRef = useRef(true);
  const inFlightSavesRef = useRef<Map<string, number>>(new Map());
  const failedKeysRef = useRef<Map<string, string>>(new Map());
  const failedPatchesRef = useRef<Map<string, { patch: SaveChangeMarksInput; seq: number }>>(new Map());
  const roomIdRef = useRef(room.id);
  const sourceInputsKey = useMemo(
    () => roomSourceInputsKey(room.title, room.lineup, room.rounds, room.slate, room.docs, room.pendingImages),
    [room.title, room.lineup, room.rounds, room.slate, room.docs, room.pendingImages],
  );
  const [loadedSourceRoomId, setLoadedSourceRoomId] = useState<string | null>(null);
  const [loadedSourceInputsKey, setLoadedSourceInputsKey] = useState<string | null>(null);
  const prevRoomIdRef = useRef(room.id);
  const prevSourceInputsKeyRef = useRef(sourceInputsKey);
  const sourceInputsKeyRef = useRef(sourceInputsKey);
  const sourceEpochRef = useRef(0);
  if (roomIdRef.current !== room.id || sourceInputsKeyRef.current !== sourceInputsKey) {
    sourceEpochRef.current += 1;
  }
  roomIdRef.current = room.id;
  sourceInputsKeyRef.current = sourceInputsKey;
  const isSourceInputChange = prevRoomIdRef.current === room.id && prevSourceInputsKeyRef.current !== sourceInputsKey;
  const isSourceStale = loadedSourceRoomId !== room.id || loadedSourceInputsKey !== sourceInputsKey;
  const isCurrentRequest = (reqRoomId: string, reqSourceKey: string, reqEpoch: number): boolean =>
    mountedRef.current
    && roomIdRef.current === reqRoomId
    && sourceInputsKeyRef.current === reqSourceKey
    && sourceEpochRef.current === reqEpoch;

  const syncInFlightCount = (roomId = roomIdRef.current): number => {
    let total = 0;
    for (const count of inFlightSavesRef.current.values()) total += count;
    if (mountedRef.current && roomIdRef.current === roomId) {
      setInFlightCount(total);
    }
    return total;
  };

  const addInFlightSave = (fieldKey: string, roomId = roomIdRef.current): number => {
    inFlightSavesRef.current.set(fieldKey, (inFlightSavesRef.current.get(fieldKey) ?? 0) + 1);
    return syncInFlightCount(roomId);
  };

  const removeInFlightSave = (fieldKey: string, roomId = roomIdRef.current): number => {
    const next = (inFlightSavesRef.current.get(fieldKey) ?? 0) - 1;
    if (next <= 0) inFlightSavesRef.current.delete(fieldKey);
    else inFlightSavesRef.current.set(fieldKey, next);
    return syncInFlightCount(roomId);
  };

  const settleSaveState = (activeRoomId: string, remainingInFlight: number, didSucceed = false) => {
    if (failedKeysRef.current.size > 0) {
      setSaveState("error");
      setSaveError(Array.from(failedKeysRef.current.values())[0] ?? "");
    } else if ((roomConflictDrafts.get(activeRoomId)?.size ?? 0) > 0) {
      setSaveState("error");
      setSaveError(CONFLICT_DRAFT_MESSAGE);
    } else if (remainingInFlight === 0 && timersRef.current.size === 0) {
      setSaveState(didSucceed ? "saved" : "idle");
      if (!didSucceed) setSaveError("");
    }
  };

  const syncConflictDrafts = (roomId = roomIdRef.current) => {
    if (mountedRef.current && roomIdRef.current === roomId) {
      setConflictDrafts(Array.from(roomConflictDrafts.get(roomId)?.entries() ?? []));
    }
  };

  const setChangesSynced = (next: RoomChangesState | null) => {
    changesRef.current = next;
    setChanges(next);
  };

  const setMarksSynced = (updater: OwnerChangeMarks | ((prev: OwnerChangeMarks) => OwnerChangeMarks)) => {
    const next = typeof updater === "function" ? updater(marksRef.current) : updater;
    marksRef.current = next;
    setMarks(next);
  };

  const seedSentValues = (loadedMarks: OwnerChangeMarks) => {
    lastSentValuesRef.current.clear();
    for (const [cardId, entry] of Object.entries(loadedMarks.cards ?? {})) {
      lastSentValuesRef.current.set(`card-note:${cardId}`, entry.note ?? "");
    }
    for (const [qId, entry] of Object.entries(loadedMarks.questions ?? {})) {
      lastSentValuesRef.current.set(`q-answer:${qId}`, entry.answer ?? "");
    }
    lastSentValuesRef.current.set("room-note", loadedMarks.roomNote ?? "");
  };

  const nextFieldSeq = (fieldKey: string): number => {
    const seqMap = getRoomFieldSeq(roomIdRef.current);
    fieldSeqRef.current = seqMap;
    const seq = (seqMap.get(fieldKey) ?? 0) + 1;
    seqMap.set(fieldKey, seq);
    return seq;
  };

  const applyServerState = (
    nextChanges: RoomChangesState,
    conflict?: { message: string; fieldKey: string; seq: number; patch?: SaveChangeMarksInput },
    options?: { preserveConflictDrafts?: boolean },
  ) => {
    const activeRoomId = roomIdRef.current;
    const storedDrafts = roomConflictDrafts.get(activeRoomId);
    const prevMarks = marksRef.current;
    const prevChanges = changesRef.current;
    const isIntermediate = nextChanges.final === false;
    const seqMap = getRoomFieldSeq(activeRoomId);
    fieldSeqRef.current = seqMap;
    const serverMarks = normalizeServerMarks(nextChanges.marks);
    const candidatePatches = new Map<string, SaveChangeMarksInput>();
    const revertedToServer = new Set<string>();
    const currentPatchFor = (key: string, fallback?: SaveChangeMarksInput): SaveChangeMarksInput | null => {
      const targetVisible = prevChanges ? canApplyFieldKeyToState(prevChanges, key, storedDrafts?.get(key) ?? fallback) : false;
      const livePatch = targetVisible ? buildPatchForFieldKey(key, prevMarks) : null;
      return livePatch ?? storedDrafts?.get(key) ?? fallback ?? null;
    };
    const addCandidate = (key: string, fallback?: SaveChangeMarksInput) => {
      if (candidatePatches.has(key)) return;
      const patch = currentPatchFor(key, fallback);
      if (patch) candidatePatches.set(key, patch);
    };

    const shouldHarvest = Boolean(conflict) || Boolean(options?.preserveConflictDrafts);
    if (conflict) {
      const { fieldKey: conflictFieldKey, seq: conflictSeq, patch: conflictPatch } = conflict;
      for (const [key, entry] of dirtyPatchesRef.current.entries()) {
        const isNewerSameField = key === conflictFieldKey && entry.seq > conflictSeq;
        const isOtherDirtyField = key !== conflictFieldKey;
        const isPendingDebounced = debouncedPatchesRef.current.has(key);
        if (isNewerSameField || isOtherDirtyField || isPendingDebounced) {
          addCandidate(key, entry.patch);
        }
      }
      for (const [key, entry] of failedPatchesRef.current.entries()) {
        if (seqMap.get(key) !== entry.seq) continue;
        if (key !== conflictFieldKey || entry.seq > conflictSeq) {
          addCandidate(key, entry.patch);
        }
      }
      if (conflictPatch && !candidatePatches.has(conflictFieldKey)) {
        addCandidate(conflictFieldKey, conflictPatch);
      }
      if (storedDrafts) {
        for (const key of storedDrafts.keys()) {
          if (key !== conflictFieldKey) addCandidate(key);
        }
      }
    } else if (options?.preserveConflictDrafts) {
      const harvestEntry = (key: string, entry: { patch: SaveChangeMarksInput; seq: number }) => {
        if (seqMap.get(key) !== entry.seq) return;
        if (candidatePatches.has(key) || revertedToServer.has(key)) return;
        const patch = currentPatchFor(key, entry.patch);
        if (!patch) return;
        if (isPatchSameAsMarks(patch, serverMarks)) {
          revertedToServer.add(key);
          return;
        }
        candidatePatches.set(key, patch);
      };
      // Harvest unsaved mounted edits (pending debounced timers, mounted failed PATCHes,
      // and in-flight dirty edits) BEFORE cancelling timers, clearing refs, or advancing seqMap.
      for (const [key, entry] of debouncedPatchesRef.current.entries()) {
        harvestEntry(key, entry);
      }
      for (const [key, entry] of failedPatchesRef.current.entries()) {
        harvestEntry(key, entry);
      }
      for (const [key, entry] of dirtyPatchesRef.current.entries()) {
        harvestEntry(key, entry);
      }
      if (storedDrafts) {
        for (const key of storedDrafts.keys()) {
          if (!revertedToServer.has(key)) addCandidate(key);
        }
      }
    }

    const hadMountedFailure = failedKeysRef.current.size > 0;
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();
    debouncedPatchesRef.current.clear();
    dirtyPatchesRef.current.clear();
    for (const [key, seq] of seqMap.entries()) {
      seqMap.set(key, seq + 1);
    }
    if (shouldHarvest) {
      failedKeysRef.current.clear();
      failedPatchesRef.current.clear();
    }
    let mergedMarks = serverMarks;
    const nextPreservedPatches = new Map<string, SaveChangeMarksInput>();
    for (const [key, patch] of candidatePatches.entries()) {
      if (canApplyFieldKeyToState(nextChanges, key, patch)) {
        mergedMarks = applyMarkPatch(mergedMarks, patch);
        const bumpedSeq = seqMap.get(key) ?? 1;
        dirtyPatchesRef.current.set(key, { patch, seq: bumpedSeq });
        nextPreservedPatches.set(key, patch);
      } else if (isIntermediate || hasDraftContent(patch)) {
        // Keep unresolved drafts parked through intermediate final:false polls,
        // and keep orphaned drafts with user content recoverable in the conflict
        // banner until the owner explicitly discards them.
        nextPreservedPatches.set(key, patch);
      }
    }
    replaceRoomConflictDrafts(activeRoomId, nextPreservedPatches);
    setConflictDrafts(Array.from(nextPreservedPatches.entries()));
    setChangesSynced(nextChanges);
    setMarksSynced(mergedMarks);
    seedSentValues(serverMarks);
    if (conflict) {
      if (nextChanges.final === false) {
        setGenerating(true);
        setPollActive(true);
      }
      setSaveState("error");
      setSaveError(
        nextPreservedPatches.size > 0
          ? CONFLICT_DRAFT_MESSAGE
          : conflict.message,
      );
    } else if (options?.preserveConflictDrafts && nextPreservedPatches.size > 0) {
      setSaveState("error");
      setSaveError(CONFLICT_DRAFT_MESSAGE);
    } else if (options?.preserveConflictDrafts && hadMountedFailure) {
      setSaveState("idle");
      setSaveError("");
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    const activeRoomId = room.id;
    const seqMap = getRoomFieldSeq(activeRoomId);
    fieldSeqRef.current = seqMap;
    failedKeysRef.current.clear();
    failedPatchesRef.current.clear();
    dirtyPatchesRef.current.clear();
    clearRecoveryState();
    setConflictDrafts(Array.from(roomConflictDrafts.get(activeRoomId)?.entries() ?? []));
    inFlightSavesRef.current.clear();
    setInFlightCount(0);
    return () => {
      mountedRef.current = false;
      for (const timer of timersRef.current.values()) clearTimeout(timer);
      timersRef.current.clear();
      const pending = Array.from(debouncedPatchesRef.current.entries());
      debouncedPatchesRef.current.clear();
      const failed = Array.from(failedPatchesRef.current.entries());
      failedPatchesRef.current.clear();
      for (const [fieldKey, { patch, seq }] of failed) {
        saveUnmountedTransientDraft(activeRoomId, fieldKey, patch, seq, seqMap);
      }
      const snapshotChanges = changesRef.current;
      if (snapshotChanges?.final !== false) {
        const rev = snapshotChanges ? cardsRevisionOf(snapshotChanges) : "";
        for (const [fieldKey, { patch, seq }] of pending) {
          const card = patch.cardId ? snapshotChanges?.cards.find(c => c.id === patch.cardId) : undefined;
          const payload: SaveChangeMarksInput = {
            ...patch,
            ...(card?.fingerprint ? { fingerprint: card.fingerprint } : {}),
            ...(rev ? { cardsRevision: rev } : {}),
          };
          enqueueRoomSave(activeRoomId, async () => {
            if (seqMap.get(fieldKey) !== seq) return;
            try {
              await conference.saveChangeMarks(activeRoomId, payload);
              if (seqMap.get(fieldKey) === seq) {
                deleteRoomConflictDraft(activeRoomId, fieldKey);
              }
            } catch (err) {
              if (err instanceof ConferenceRequestError && err.status === 409 && err.data?.changes && typeof err.data.changes === "object") {
                saveUnmountedConflictDraft(
                  activeRoomId,
                  fieldKey,
                  patch,
                  seq,
                  seqMap,
                  err.data.changes as RoomChangesState,
                  snapshotChanges,
                );
              } else {
                saveUnmountedTransientDraft(activeRoomId, fieldKey, patch, seq, seqMap);
              }
            }
          });
        }
      }
    };
  }, [room.id]);

  function sendPatchNow(fieldKey: string, patch: SaveChangeMarksInput, seq: number): Promise<void> {
    const existingTimer = timersRef.current.get(fieldKey);
    if (existingTimer) {
      clearTimeout(existingTimer);
      timersRef.current.delete(fieldKey);
    }
    debouncedPatchesRef.current.delete(fieldKey);
    failedPatchesRef.current.delete(fieldKey);
    const activeRoomId = roomIdRef.current;
    dirtyPatchesRef.current.set(fieldKey, { patch, seq });
    if (roomConflictDrafts.get(activeRoomId)?.has(fieldKey)) {
      getRoomConflictDrafts(activeRoomId).set(fieldKey, patch);
    }
    addInFlightSave(fieldKey, activeRoomId);
    setSaveState("saving");
    setSaveError("");
    const seqMap = getRoomFieldSeq(activeRoomId);
    fieldSeqRef.current = seqMap;
    const card = patch.cardId ? changesRef.current?.cards.find(c => c.id === patch.cardId) : undefined;
    const payload: SaveChangeMarksInput = {
      ...patch,
      ...(card?.fingerprint ? { fingerprint: card.fingerprint } : {}),
      ...(changesRef.current ? { cardsRevision: cardsRevisionOf(changesRef.current) } : {}),
    };
    return enqueueRoomSave(activeRoomId, async () => {
      // Skip truly superseded edits to the same field, but do not drop queued
      // edits just because the view unmounted while they waited in roomSaveQueue.
      if (seqMap.get(fieldKey) !== seq) {
        if (mountedRef.current && roomIdRef.current === activeRoomId) {
          const remaining = removeInFlightSave(fieldKey, activeRoomId);
          settleSaveState(activeRoomId, remaining, false);
        }
        return;
      }
      try {
        await conference.saveChangeMarks(activeRoomId, payload);
        if (seqMap.get(fieldKey) === seq) {
          deleteRoomConflictDraft(activeRoomId, fieldKey);
        }
        if (!mountedRef.current || roomIdRef.current !== activeRoomId) return;
        const remaining = removeInFlightSave(fieldKey, activeRoomId);
        // Always record the server's persisted patch on 200, even if seq shifted while in flight.
        if (changesRef.current) {
          changesRef.current = {
            ...changesRef.current,
            marks: applyMarkPatch(normalizeServerMarks(changesRef.current.marks), patch),
          };
        }
        // Ignore stale UI outcomes so an older save can never clobber a newer edit.
        if (seqMap.get(fieldKey) !== seq) {
          settleSaveState(activeRoomId, remaining, true);
          return;
        }
        dirtyPatchesRef.current.delete(fieldKey);
        syncConflictDrafts(activeRoomId);
        const sentText = "note" in patch && typeof patch.note === "string"
          ? patch.note
          : "answer" in patch && typeof patch.answer === "string"
            ? patch.answer
            : "roomNote" in patch && typeof patch.roomNote === "string"
              ? patch.roomNote
              : undefined;
        if (sentText !== undefined) {
          lastSentValuesRef.current.set(fieldKey, sentText);
        }
        failedKeysRef.current.delete(fieldKey);
        failedPatchesRef.current.delete(fieldKey);
        settleSaveState(activeRoomId, remaining, true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof ConferenceRequestError && err.status === 409 && err.data?.changes && typeof err.data.changes === "object") {
          const serverChanges = err.data.changes as RoomChangesState;
          const isStaleEdit = seqMap.get(fieldKey) !== seq;
          if (!mountedRef.current || roomIdRef.current !== activeRoomId) {
            saveUnmountedConflictDraft(activeRoomId, fieldKey, patch, seq, seqMap, serverChanges, changesRef.current);
            return;
          }
          const remaining = removeInFlightSave(fieldKey, activeRoomId);
          if (isStaleEdit && isSameCardsRevisionAndFingerprints(serverChanges, changesRef.current)) {
            settleSaveState(activeRoomId, remaining, false);
            return;
          }
          applyServerState(serverChanges, { message: msg, fieldKey, seq, patch });
          return;
        }
        if (!mountedRef.current || roomIdRef.current !== activeRoomId) {
          saveUnmountedTransientDraft(activeRoomId, fieldKey, patch, seq, seqMap);
          return;
        }
        const remaining = removeInFlightSave(fieldKey, activeRoomId);
        if (seqMap.get(fieldKey) !== seq) {
          settleSaveState(activeRoomId, remaining, false);
          return;
        }
        failedKeysRef.current.set(fieldKey, msg);
        failedPatchesRef.current.set(fieldKey, { patch, seq });
        setSaveState("error");
        setSaveError(msg);
      }
    });
  }

  const cards = changes?.cards ?? [];
  const questions = changes?.questions ?? [];
  const isFallback = changes?.source === "fallback";
  const hasRoomContent = hasExtractableRoomContent(room);
  const isEmptyRoom = Boolean(changes && !loading && !generating && !isSourceInputChange && !isSourceStale && !loadError && !hasRoomContent && cards.length === 0 && questions.length === 0);
  const isGenerating = generating || isSourceInputChange || (changes?.final === false && !loadError);
  const editsAllowed = Boolean(changes && !loading && !generating && !isSourceInputChange && !isSourceStale && changes.final !== false && !isEmptyRoom);
  const editsLocked = locked || !editsAllowed;

  function scheduleTextPatch(fieldKey: string, _value: string, patch: SaveChangeMarksInput) {
    if (locked || !editsAllowed) return;
    const seq = nextFieldSeq(fieldKey);
    setMarksSynced(prev => applyMarkPatch(prev, patch));
    debouncedPatchesRef.current.set(fieldKey, { patch, seq });
    dirtyPatchesRef.current.set(fieldKey, { patch, seq });
    failedPatchesRef.current.delete(fieldKey);
    const drafts = roomConflictDrafts.get(roomIdRef.current);
    if (drafts?.has(fieldKey)) {
      drafts.set(fieldKey, patch);
    }
    const prevTimer = timersRef.current.get(fieldKey);
    if (prevTimer) clearTimeout(prevTimer);
    setSaveState("saving");
    timersRef.current.set(fieldKey, setTimeout(() => {
      timersRef.current.delete(fieldKey);
      void sendPatchNow(fieldKey, patch, seq);
    }, 400));
  }

  function flushTextPatch(fieldKey: string, value: string, patch: SaveChangeMarksInput) {
    if (locked || !editsAllowed) return;
    const hadTimer = timersRef.current.has(fieldKey);
    const drafts = roomConflictDrafts.get(roomIdRef.current);
    const hasUnreviewedConflictDraft = Boolean(drafts?.has(fieldKey));
    const isFailedRetry = failedKeysRef.current.has(fieldKey);
    if (!hadTimer && hasUnreviewedConflictDraft && !isFailedRetry) return;
    const lastSent = lastSentValuesRef.current.get(fieldKey);
    if (!hadTimer && lastSent === value) return;
    const seq = nextFieldSeq(fieldKey);
    if (drafts?.has(fieldKey)) {
      drafts.set(fieldKey, patch);
    }
    void sendPatchNow(fieldKey, patch, seq);
  }

  function toggleCardMark(cardId: string, nextMark: ChangeMark) {
    if (locked || !editsAllowed) return;
    const current = marksRef.current.cards[cardId]?.mark;
    const resolved: ChangeMark | null = current === nextMark ? null : nextMark;
    const patch: SaveChangeMarksInput = { cardId, mark: resolved };
    setMarksSynced(prev => applyMarkPatch(prev, patch));
    const fieldKey = `card-mark:${cardId}`;
    void sendPatchNow(fieldKey, patch, nextFieldSeq(fieldKey));
  }

  function toggleQuestionChoice(questionId: string, choice: string) {
    if (locked || !editsAllowed) return;
    const current = marksRef.current.questions[questionId]?.choice;
    const resolved: string | null = current === choice ? null : choice;
    const patch: SaveChangeMarksInput = { questionId, choice: resolved };
    setMarksSynced(prev => applyMarkPatch(prev, patch));
    const fieldKey = `q-choice:${questionId}`;
    void sendPatchNow(fieldKey, patch, nextFieldSeq(fieldKey));
  }

  function savePreservedChanges() {
    const activeRoomId = roomIdRef.current;
    const drafts = roomConflictDrafts.get(activeRoomId);
    if (locked || !editsAllowed || inFlightSavesRef.current.size > 0 || !drafts || drafts.size === 0) return;
    const keys = Array.from(drafts.keys());
    const currentMarks = marksRef.current;
    const currentChanges = changesRef.current;
    for (const fieldKey of keys) {
      const storedPatch = drafts.get(fieldKey);
      if (currentChanges && storedPatch && !canApplyFieldKeyToState(currentChanges, fieldKey, storedPatch)) continue;
      const patch = buildPatchForFieldKey(fieldKey, currentMarks) ?? storedPatch;
      if (!patch) continue;
      if (currentChanges && !canApplyFieldKeyToState(currentChanges, fieldKey, patch)) continue;
      const seq = nextFieldSeq(fieldKey);
      void sendPatchNow(fieldKey, patch, seq);
    }
  }

  function discardPreservedChanges() {
    const activeRoomId = roomIdRef.current;
    const drafts = roomConflictDrafts.get(activeRoomId);
    if (!drafts || drafts.size === 0) return;
    const discardedKeys = Array.from(drafts.keys());
    if (discardedKeys.some(fieldKey => inFlightSavesRef.current.has(fieldKey))) return;
    const seqMap = getRoomFieldSeq(activeRoomId);
    fieldSeqRef.current = seqMap;
    const serverMarks = normalizeServerMarks(changesRef.current?.marks);
    let nextMarks = marksRef.current;

    for (const fieldKey of discardedKeys) {
      const timer = timersRef.current.get(fieldKey);
      if (timer) {
        clearTimeout(timer);
        timersRef.current.delete(fieldKey);
      }
      debouncedPatchesRef.current.delete(fieldKey);
      dirtyPatchesRef.current.delete(fieldKey);
      failedKeysRef.current.delete(fieldKey);
      failedPatchesRef.current.delete(fieldKey);
      deleteRoomConflictDraft(activeRoomId, fieldKey);
      if (seqMap.has(fieldKey)) {
        seqMap.set(fieldKey, (seqMap.get(fieldKey) ?? 0) + 1);
      }

      const revertPatch = buildPatchForFieldKey(fieldKey, serverMarks);
      if (revertPatch) {
        nextMarks = applyMarkPatch(nextMarks, revertPatch);
      }
      if (fieldKey === "room-note") {
        lastSentValuesRef.current.set("room-note", serverMarks.roomNote ?? "");
      } else if (fieldKey.startsWith("card-note:")) {
        const cardId = fieldKey.slice("card-note:".length);
        if (Object.prototype.hasOwnProperty.call(serverMarks.cards, cardId)) {
          lastSentValuesRef.current.set(fieldKey, serverMarks.cards[cardId]?.note ?? "");
        } else {
          lastSentValuesRef.current.delete(fieldKey);
        }
      } else if (fieldKey.startsWith("q-answer:")) {
        const questionId = fieldKey.slice("q-answer:".length);
        if (Object.prototype.hasOwnProperty.call(serverMarks.questions, questionId)) {
          lastSentValuesRef.current.set(fieldKey, serverMarks.questions[questionId]?.answer ?? "");
        } else {
          lastSentValuesRef.current.delete(fieldKey);
        }
      }
    }

    setConflictDrafts(Array.from(roomConflictDrafts.get(activeRoomId)?.entries() ?? []));
    setMarksSynced(nextMarks);
    if (failedKeysRef.current.size > 0) {
      setSaveState("error");
      setSaveError(Array.from(failedKeysRef.current.values())[0] ?? "");
    } else if (inFlightSavesRef.current.size > 0 || timersRef.current.size > 0) {
      setSaveState("saving");
      setSaveError("");
    } else {
      setSaveState("idle");
      setSaveError("");
    }
  }

  const latestRound = room.rounds.at(-1);
  const latestRoundId = latestRound?.roundId ?? null;
  const latestRoundStatus = latestRound?.status ?? null;
  const hasRunningRound = Array.isArray(room?.rounds) && room.rounds.some(r => r?.status === "running");
  const hasRunningRoundRef = useRef(hasRunningRound);
  hasRunningRoundRef.current = hasRunningRound;

  useEffect(() => {
    if (!pollActive) return;
    const abort = new AbortController();
    const reqRoomId = room.id;
    const reqSourceKey = sourceInputsKeyRef.current;
    const reqEpoch = sourceEpochRef.current;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let pollAttempts = 0;

    const markSourceLoaded = (loadedRoomId: string, loadedKey: string) => {
      setLoadedSourceRoomId(loadedRoomId);
      setLoadedSourceInputsKey(loadedKey);
    };

    const schedulePoll = () => {
      if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
      if (pollAttempts >= POLL_MAX_ATTEMPTS) {
        if (recoveryPollRef.current) {
          const msg = recoveryErrorRef.current || "Couldn't build cards right now. Try again.";
          clearRecoveryState();
          setLoadError(msg);
        }
        setPollActive(false);
        setGenerating(false);
        return;
      }
      pollAttempts += 1;
      pollTimer = setTimeout(() => {
        if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
        void conference.getChanges(reqRoomId, abort.signal)
          .then(pollRes => {
            if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
            applyServerState(pollRes.changes, undefined, { preserveConflictDrafts: true });
            markSourceLoaded(reqRoomId, reqSourceKey);
            if (pollRes.generating) {
              setGenerating(true);
              schedulePoll();
            } else if (pollRes.needsGenerate || pollRes.changes.final === false) {
              if (recoveryPollRef.current) {
                const msg = recoveryErrorRef.current || "Couldn't build cards right now. Try again.";
                clearRecoveryState();
                setPollActive(false);
                setGenerating(false);
                setLoadError(msg);
                return;
              }
              if (pollRes.needsGenerate && pollRes.changes.final === false && !hasRunningRoundRef.current) {
                setPollActive(false);
                setGenerating(true);
                const recoveryBaseline = captureRecoveryBaseline(false);
                void conference.generateChanges(reqRoomId)
                  .then(genRes => {
                    if (!isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
                    clearRecoveryState();
                    setLoadError("");
                    applyServerState(genRes.changes, undefined, { preserveConflictDrafts: true });
                    markSourceLoaded(reqRoomId, reqSourceKey);
                    if (genRes.changes.final === false) {
                      setGenerating(true);
                      setPollActive(true);
                      return;
                    }
                    setGenerating(false);
                  })
                  .catch(err => {
                    if (!isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
                    const msg = (err instanceof Error ? err.message : String(err)).trim() || "Couldn't build cards right now. Try again.";
                    if (isRecoverableGenerateError(err)) {
                      recoveryPollRef.current = true;
                      recoveryErrorRef.current = msg;
                      recoveryBaselineRef.current = recoveryBaseline;
                      setGenerating(true);
                      setPollActive(true);
                      return;
                    }
                    clearRecoveryState();
                    setLoadError(msg);
                    setGenerating(false);
                  });
              } else {
                setPollActive(false);
                setGenerating(false);
              }
            } else {
              if (recoveryPollRef.current) {
                const baseline = recoveryBaselineRef.current;
                const nextRev = cardsRevisionOf(pollRes.changes) || null;
                const nextGeneratedAt = pollRes.changes.generatedAt ?? null;
                const advanced = baseline?.isRetry
                  ? pollRes.changes.final === true && (
                    nextRev !== baseline.cardsRevision
                    || nextGeneratedAt !== baseline.generatedAt
                    || (baseline.source === "fallback" && pollRes.changes.source === "model")
                  )
                  : pollRes.changes.final === true && !pollRes.needsGenerate;
                if (!advanced) {
                  const msg = recoveryErrorRef.current || "Couldn't build cards right now. Try again.";
                  clearRecoveryState();
                  setPollActive(false);
                  setGenerating(false);
                  setLoadError(msg);
                  return;
                }
              }
              clearRecoveryState();
              setLoadError("");
              setPollActive(false);
              setGenerating(false);
            }
          })
          .catch(err => {
            if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
            if (isRecoverableGenerateError(err) && pollAttempts < POLL_MAX_ATTEMPTS) {
              setGenerating(true);
              schedulePoll();
              return;
            }
            clearRecoveryState();
            setPollActive(false);
            setGenerating(false);
            setLoadError(err instanceof Error ? err.message : String(err));
          });
      }, POLL_INTERVAL_MS);
    };

    schedulePoll();

    return () => {
      abort.abort();
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [room.id, pollActive]);

  useEffect(() => {
    const abort = new AbortController();
    const reqRoomId = room.id;
    const reqSourceKey = sourceInputsKey;
    const reqEpoch = sourceEpochRef.current;
    const isSourceReload = prevRoomIdRef.current === reqRoomId && prevSourceInputsKeyRef.current !== sourceInputsKey;
    prevRoomIdRef.current = reqRoomId;
    prevSourceInputsKeyRef.current = sourceInputsKey;

    clearRecoveryState();
    setLoading(true);
    setLoadError("");
    setGenerating(isSourceReload);
    setPollActive(false);

    const pendingSaves = (roomSaveQueue.get(reqRoomId) ?? Promise.resolve()).catch(() => {});
    void pendingSaves
      .then(() => {
        if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return null;
        return conference.getChanges(reqRoomId, abort.signal);
      })
      .then(res => {
        if (!res || abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
        applyServerState(res.changes, undefined, { preserveConflictDrafts: true });
        setLoadedSourceRoomId(reqRoomId);
        setLoadedSourceInputsKey(reqSourceKey);
        setLoading(false);

        if (res.generating) {
          setGenerating(true);
          setPollActive(true);
        } else if (res.needsGenerate && !hasRunningRoundRef.current) {
          setGenerating(true);
          const recoveryBaseline = captureRecoveryBaseline(false);
          void conference.generateChanges(reqRoomId, abort.signal)
            .then(genRes => {
              if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
              clearRecoveryState();
              setLoadError("");
              applyServerState(genRes.changes, undefined, { preserveConflictDrafts: true });
              setLoadedSourceRoomId(reqRoomId);
              setLoadedSourceInputsKey(reqSourceKey);
              if (genRes.changes.final === false) {
                setGenerating(true);
                setPollActive(true);
                return;
              }
              setGenerating(false);
            })
            .catch(err => {
              if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
              const msg = (err instanceof Error ? err.message : String(err)).trim() || "Couldn't build cards right now. Try again.";
              if (isRecoverableGenerateError(err)) {
                recoveryPollRef.current = true;
                recoveryErrorRef.current = msg;
                recoveryBaselineRef.current = recoveryBaseline;
                setGenerating(true);
                setPollActive(true);
                return;
              }
              clearRecoveryState();
              setLoadError(msg);
              setGenerating(false);
            });
        } else {
          clearRecoveryState();
          setGenerating(false);
        }
      })
      .catch(err => {
        if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoading(false);
        setGenerating(false);
      });

    return () => {
      abort.abort();
      retryAbortRef.current?.abort();
      retryAbortRef.current = null;
    };
  }, [room.id, latestRoundId, latestRoundStatus, hasRunningRound, sourceInputsKey]);

  function retryLoad() {
    if (loading || generating) return;
    retryAbortRef.current?.abort();
    const abort = new AbortController();
    retryAbortRef.current = abort;
    const reqRoomId = roomIdRef.current;
    const reqSourceKey = sourceInputsKeyRef.current;
    const reqEpoch = sourceEpochRef.current;
    clearRecoveryState();
    setLoading(true);
    setLoadError("");
    void conference.getChanges(reqRoomId, abort.signal)
      .then(res => {
        if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
        applyServerState(res.changes, undefined, { preserveConflictDrafts: true });
        setLoadedSourceRoomId(reqRoomId);
        setLoadedSourceInputsKey(reqSourceKey);
        setLoading(false);
        if (res.generating) {
          setGenerating(true);
          setPollActive(true);
        } else if (res.needsGenerate && !hasRunningRoundRef.current) {
          setGenerating(true);
          const recoveryBaseline = captureRecoveryBaseline(false);
          void conference.generateChanges(reqRoomId, abort.signal)
            .then(genRes => {
              if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
              clearRecoveryState();
              setLoadError("");
              applyServerState(genRes.changes, undefined, { preserveConflictDrafts: true });
              setLoadedSourceRoomId(reqRoomId);
              setLoadedSourceInputsKey(reqSourceKey);
              if (genRes.changes.final === false) {
                setGenerating(true);
                setPollActive(true);
                return;
              }
              setGenerating(false);
            })
            .catch(err => {
              if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
              const msg = (err instanceof Error ? err.message : String(err)).trim() || "Couldn't build cards right now. Try again.";
              if (isRecoverableGenerateError(err)) {
                recoveryPollRef.current = true;
                recoveryErrorRef.current = msg;
                recoveryBaselineRef.current = recoveryBaseline;
                setGenerating(true);
                setPollActive(true);
                return;
              }
              clearRecoveryState();
              setLoadError(msg);
              setGenerating(false);
            });
        } else {
          clearRecoveryState();
          setPollActive(false);
          setGenerating(false);
        }
      })
      .catch(err => {
        if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoading(false);
        setGenerating(false);
      });
  }

  function retryGenerate() {
    if (generating) return;
    retryAbortRef.current?.abort();
    const abort = new AbortController();
    retryAbortRef.current = abort;
    const reqRoomId = roomIdRef.current;
    const reqSourceKey = sourceInputsKeyRef.current;
    const reqEpoch = sourceEpochRef.current;
    clearRecoveryState();
    const recoveryBaseline = captureRecoveryBaseline(true);
    setGenerating(true);
    setLoadError("");
    void conference.generateChanges(reqRoomId, abort.signal)
      .then(res => {
        if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
        clearRecoveryState();
        setLoadError("");
        applyServerState(res.changes, undefined, { preserveConflictDrafts: true });
        setLoadedSourceRoomId(reqRoomId);
        setLoadedSourceInputsKey(reqSourceKey);
        if (res.changes.final === false) {
          setGenerating(true);
          setPollActive(true);
          return;
        }
        setGenerating(false);
      })
      .catch(err => {
        if (abort.signal.aborted || !isCurrentRequest(reqRoomId, reqSourceKey, reqEpoch)) return;
        const msg = (err instanceof Error ? err.message : String(err)).trim() || "Couldn't build cards right now. Try again.";
        if (isRecoverableGenerateError(err)) {
          recoveryPollRef.current = true;
          recoveryErrorRef.current = msg;
          recoveryBaselineRef.current = recoveryBaseline;
          setGenerating(true);
          setPollActive(true);
          return;
        }
        clearRecoveryState();
        setLoadError(msg);
        setGenerating(false);
      });
  }

  const sectionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    let splits = 0;
    for (const card of cards) {
      const sec = card.section || "Ideas";
      counts.set(sec, (counts.get(sec) ?? 0) + 1);
      if (card.split) splits += 1;
    }
    return { sections: Array.from(counts.entries()), splits };
  }, [cards]);

  useEffect(() => {
    if (filter !== ALL_FILTER && filter !== SPLITS_FILTER && !sectionCounts.sections.some(([sec]) => sec === filter)) {
      setFilter(ALL_FILTER);
    } else if (filter === SPLITS_FILTER && sectionCounts.splits === 0) {
      setFilter(ALL_FILTER);
    }
  }, [filter, sectionCounts]);

  const filteredCards = useMemo(() => {
    if (filter === ALL_FILTER) return cards;
    if (filter === SPLITS_FILTER) return cards.filter(card => card.split);
    return cards.filter(card => (card.section || "Ideas") === filter);
  }, [cards, filter]);

  const clampedPage = filteredCards.length ? Math.min(pageIndex, filteredCards.length - 1) : 0;
  const visibleCards = isPhone && filteredCards.length > 0 ? [filteredCards[clampedPage]] : filteredCards;

  const markCounts = useMemo(() => {
    let keep = 0;
    let talk = 0;
    let cut = 0;
    for (const card of cards) {
      const m = marks.cards[card.id]?.mark;
      if (m === "keep") keep += 1;
      else if (m === "talk") talk += 1;
      else if (m === "cut") cut += 1;
    }
    return { keep, talk, cut };
  }, [cards, marks]);

  const { applicableDrafts, orphanedDrafts } = useMemo(() => {
    const applicable: Array<{ fieldKey: string; patch: SaveChangeMarksInput }> = [];
    const orphaned: Array<{ fieldKey: string; patch: SaveChangeMarksInput }> = [];
    for (const [fieldKey, patch] of conflictDrafts) {
      if (!changes || canApplyFieldKeyToState(changes, fieldKey, patch)) {
        applicable.push({ fieldKey, patch });
      } else if (hasDraftContent(patch)) {
        orphaned.push({ fieldKey, patch });
      }
    }
    return { applicableDrafts: applicable, orphanedDrafts: orphaned };
  }, [conflictDrafts, changes]);
  const totalBannerDraftCount = applicableDrafts.length + orphanedDrafts.length;
  const hasInFlightSaves = inFlightCount > 0;

  const secondaryBtn = mock ? "mock-b2" : "cc-btn-secondary";

  return (
    <div
      className={[
        "conf-changes",
        mock ? "is-mock" : "is-classic",
        isFallback ? "is-fallback" : "",
      ].filter(Boolean).join(" ")}
      data-testid="conf-changes-view"
      data-source={changes?.source || undefined}
    >
      <div className="cc-topbar">
        <div className="cc-topbar-main">
          <h2 className={mock ? "mock-px cc-heading" : "cc-heading"}>What’s changing</h2>
          <p className="cc-subtitle">
            {isGenerating
              ? "Making cards from the room’s outcome and docs. Read-only until they finish."
              : loadError && (changes?.final === false || isSourceStale)
                ? "Couldn’t check card status. Read-only until cards finish loading — click Retry."
                : isEmptyRoom
                  ? "Nothing to compare yet — run a round or add a Slate or doc in the Room view."
                  : isFallback
                    ? "Plain points from the room’s outcome or replies. Mark each item, add notes, or Retry."
                    : "Compare today with what the models propose, mark each idea, and add notes."}
          </p>
        </div>
        <div className="cc-topbar-status">
          {isGenerating && (
            <span className="cc-pill is-updating" role="status" data-testid="conf-changes-updating">
              Making cards
            </span>
          )}
          {saveState === "saving" && (
            <span className="cc-pill is-saving" role="status" data-testid="conf-changes-save-status">Saving…</span>
          )}
          {saveState === "saved" && (
            <span className="cc-pill is-saved" role="status" data-testid="conf-changes-save-status">Saved</span>
          )}
          {saveState === "error" && (
            <span className="cc-pill is-error" role="alert" data-testid="conf-changes-save-status">
              Save failed{saveError ? `: ${saveError}` : ""}
            </span>
          )}
        </div>
      </div>

      {totalBannerDraftCount > 0 && (
        <div className="cc-banner is-error" role="alert" data-testid="conf-changes-conflict-banner">
          <span className="cc-banner-text">
            {CONFLICT_DRAFT_MESSAGE} ({totalBannerDraftCount} pending {totalBannerDraftCount === 1 ? "change" : "changes"}).
          </span>
          {orphanedDrafts.length > 0 && (
            <ul className="cc-orphaned-drafts" data-testid="conf-changes-orphaned-drafts">
              {orphanedDrafts.map(({ fieldKey, patch }) => {
                const desc = describeOrphanedDraft(fieldKey, patch, changes);
                return (
                  <li key={fieldKey} className="cc-orphaned-draft-item">
                    <span className="cc-orphaned-draft-label">{desc.label}:</span>{" "}
                    <span className="cc-orphaned-draft-value">{desc.value}</span>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="cc-banner-actions">
            {applicableDrafts.length > 0 && (
              <button
                type="button"
                className={secondaryBtn}
                data-testid="conf-changes-save-preserved"
                disabled={editsLocked || hasInFlightSaves}
                onMouseDown={e => e.preventDefault()}
                onClick={savePreservedChanges}
              >
                Save preserved changes
              </button>
            )}
            <button
              type="button"
              className={secondaryBtn}
              data-testid="conf-changes-discard-preserved"
              disabled={hasInFlightSaves || saveState === "saving"}
              onClick={discardPreservedChanges}
            >
              Discard
            </button>
          </div>
        </div>
      )}

      {changes?.source === "fallback" && !isEmptyRoom && (
        <div className="cc-banner is-fallback" role="status" data-testid="conf-changes-fallback">
          <span className="cc-banner-text">
            Showing plain points from the room’s outcome right now — visual summary cards aren’t ready yet.
            {changes.error ? ` (${changes.error})` : ""}
          </span>
          {!loadError && (
            <button
              type="button"
              className={secondaryBtn}
              data-testid="conf-changes-retry"
              disabled={generating}
              onClick={retryGenerate}
            >
              {generating ? "Retrying…" : "Retry"}
            </button>
          )}
        </div>
      )}

      {loadError && (
        <div className="cc-banner is-error" role="alert" data-testid="conf-changes-error">
          <span className="cc-banner-text">Couldn’t load the changes view: {loadError}</span>
          <button
            type="button"
            className={secondaryBtn}
            data-testid="conf-changes-retry"
            disabled={loading || generating}
            onClick={() => {
              if (!isSourceStale && !isEmptyRoom && !hasRunningRound && changes?.source === "fallback" && changes?.final === true) {
                retryGenerate();
              } else {
                retryLoad();
              }
            }}
          >
            {loading || generating ? "Retrying…" : "Retry"}
          </button>
        </div>
      )}

      {loading && !changes && (
        <p className="cc-loading" role="status">Loading what’s changing…</p>
      )}

      {changes && (
        <>
          {cards.length > 0 && (
            <nav className="cc-filters" aria-label="Filter changes by section" data-testid="conf-changes-filters">
              <button
                type="button"
                className={filter === ALL_FILTER ? "cc-filter-pill is-active" : "cc-filter-pill"}
                aria-pressed={filter === ALL_FILTER}
                onClick={() => { setFilter(ALL_FILTER); setPageIndex(0); }}
              >
                All <span className="cc-filter-count">{cards.length}</span>
              </button>
              {sectionCounts.sections.map(([section, count]) => (
                <button
                  key={section}
                  type="button"
                  className={filter === section ? "cc-filter-pill is-active" : "cc-filter-pill"}
                  aria-pressed={filter === section}
                  onClick={() => { setFilter(section); setPageIndex(0); }}
                >
                  {section} <span className="cc-filter-count">{count}</span>
                </button>
              ))}
              {sectionCounts.splits > 0 && (
                <button
                  type="button"
                  className={filter === SPLITS_FILTER ? "cc-filter-pill is-split is-active" : "cc-filter-pill is-split"}
                  aria-pressed={filter === SPLITS_FILTER}
                  onClick={() => { setFilter(SPLITS_FILTER); setPageIndex(0); }}
                >
                  Splits <span className="cc-filter-count">{sectionCounts.splits}</span>
                </button>
              )}
            </nav>
          )}

          {cards.length === 0 ? (
            <div className="cc-empty" data-testid="conf-changes-empty">
              <p>
                {isEmptyRoom
                  ? "Nothing to compare yet. Run a round or add a Slate or doc in the Room view."
                  : isFallback
                    ? "No change cards yet. Run a round in the Room view or use Retry above to build cards from the current outcome."
                    : "No change cards yet. Run a round in the Room view or click Retry to build cards from the current outcome."}
              </p>
              {!isEmptyRoom && !isFallback && !loadError && (
                <button
                  type="button"
                  className={secondaryBtn}
                  data-testid="conf-changes-retry"
                  disabled={generating}
                  onClick={retryGenerate}
                >
                  {generating ? "Generating…" : "Retry"}
                </button>
              )}
            </div>
          ) : (
            <>
              {isPhone && filteredCards.length > 0 && (
                <div className="cc-pager" data-testid="conf-changes-pager" aria-label="Card navigation">
                  <button
                    type="button"
                    className={secondaryBtn}
                    data-testid="conf-changes-prev"
                    disabled={clampedPage === 0}
                    onClick={() => setPageIndex(i => Math.max(0, i - 1))}
                  >
                    Prev
                  </button>
                  <span className="cc-pager-count" data-testid="conf-changes-counter">
                    {clampedPage + 1} / {filteredCards.length}
                  </span>
                  <button
                    type="button"
                    className={secondaryBtn}
                    data-testid="conf-changes-next"
                    disabled={clampedPage >= filteredCards.length - 1}
                    onClick={() => setPageIndex(i => Math.min(filteredCards.length - 1, i + 1))}
                  >
                    Next
                  </button>
                </div>
              )}

              <div className={[
                "cc-grid",
                isPhone ? "is-phone" : "",
                isFallback ? "is-fallback" : "",
              ].filter(Boolean).join(" ")}>
                {visibleCards.map(card => {
                  const cardMark = marks.cards[card.id]?.mark;
                  const cardNote = marks.cards[card.id]?.note ?? "";
                  const noteFieldKey = `card-note:${card.id}`;
                  const visibleModelsFor = Array.from(new Set(
                    card.modelsFor.filter(name => !/^seats?\s*\d/i.test(name)).map(friendlyModelName).filter(Boolean),
                  ));
                  const visibleModelsAgainst = Array.from(new Set(
                    (card.modelsAgainst ?? []).filter(name => !/^seats?\s*\d/i.test(name)).map(friendlyModelName).filter(Boolean),
                  ));
                  const todayText = cleanDisplayText(card.today?.trim() ?? "");
                  const hasToday = todayText.length > 0 && todayText.toLowerCase() !== "not stated";
                  const changeText = cleanDisplayText(card.change);
                  const whyText = card.why ? cleanDisplayText(card.why) : "";
                  const showPicture = !isFallback && card.picture && !(
                    card.picture.kind === "swap"
                    && card.picture.before.trim() === (card.today?.trim() || "Not stated")
                    && card.picture.after.trim() === card.change.trim()
                  );
                  return (
                    <article
                      key={card.id}
                      className={[
                        "cc-card",
                        isFallback ? "is-fallback" : "",
                        card.split ? "is-split" : "",
                        cardMark ? `is-mark-${cardMark}` : "",
                      ].filter(Boolean).join(" ")}
                      data-testid="conf-change-card"
                      data-card-id={card.id}
                      data-mark={cardMark || undefined}
                      data-split={card.split ? "true" : undefined}
                      data-fallback={isFallback ? "true" : undefined}
                    >
                      <header className="cc-card-head">
                        <div className="cc-card-tags">
                          <span className="cc-tag-section">{cleanDisplayText(card.section || "Ideas")}</span>
                          {card.split && (
                            <span className="cc-tag-split" data-testid="conf-change-split-badge">Split</span>
                          )}
                        </div>
                        {!isFallback && card.size && (
                          <span className="cc-size" data-size={card.size} title={`Rough size: ${card.size}`}>
                            {card.size}
                          </span>
                        )}
                      </header>

                      <h3 className="cc-card-title">{cleanDisplayText(card.title)}</h3>

                      {showPicture && card.picture && (
                        <ChangePictureView roomId={room.id} cardTitle={card.title} picture={card.picture} />
                      )}

                      {isFallback ? (
                        changeText.trim() && changeText.trim().toLowerCase() !== cleanDisplayText(card.title).trim().toLowerCase() && (
                          <p className="cc-fallback-text">{changeText}</p>
                        )
                      ) : hasToday ? (
                        <div className="cc-compare">
                          <div className="cc-compare-cell">
                            <span className="cc-label">Today</span>
                            <p className="cc-compare-text">{todayText}</p>
                          </div>
                          <div className="cc-compare-cell is-change">
                            <span className="cc-label">What would change</span>
                            <p className="cc-compare-text">{changeText}</p>
                          </div>
                        </div>
                      ) : (
                        <div className="cc-compare is-no-today">
                          <div className="cc-compare-cell is-change">
                            <span className="cc-label">What would change</span>
                            <p className="cc-compare-text">{changeText}</p>
                            <span className="cc-today-unstated">Today: not stated</span>
                          </div>
                        </div>
                      )}

                      {!isFallback && whyText && (
                        <p className="cc-why">
                          <span className="cc-why-label">Why: </span>
                          {whyText}
                        </p>
                      )}

                      {(visibleModelsFor.length > 0 || visibleModelsAgainst.length > 0) && (
                        <div className="cc-models">
                          {visibleModelsFor.length > 0 && (
                            <div className="cc-model-group">
                              <span className="cc-model-label">{isFallback ? "Mentioned:" : "For:"}</span>
                              {visibleModelsFor.map((name, idx) => (
                                <span key={`${name}-${idx}`} className="cc-model-chip is-for">{name}</span>
                              ))}
                            </div>
                          )}
                          {visibleModelsAgainst.length > 0 && (
                            <div className="cc-model-group">
                              <span className="cc-model-label">Against:</span>
                              {visibleModelsAgainst.map((name, idx) => (
                                <span key={`${name}-${idx}`} className="cc-model-chip is-against">{name}</span>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {editsAllowed && (
                        <div className="cc-card-controls">
                          <div className="cc-marks" role="group" aria-label={`Mark for ${card.title}`}>
                            <button
                              type="button"
                              className="cc-mark-btn is-keep"
                              data-testid="conf-mark-keep"
                              aria-pressed={cardMark === "keep"}
                              disabled={editsLocked}
                              onClick={() => toggleCardMark(card.id, "keep")}
                            >
                              Keep
                            </button>
                            <button
                              type="button"
                              className="cc-mark-btn is-talk"
                              data-testid="conf-mark-talk"
                              aria-pressed={cardMark === "talk"}
                              disabled={editsLocked}
                              onClick={() => toggleCardMark(card.id, "talk")}
                            >
                              Talk
                            </button>
                            <button
                              type="button"
                              className="cc-mark-btn is-cut"
                              data-testid="conf-mark-cut"
                              aria-pressed={cardMark === "cut"}
                              disabled={editsLocked}
                              onClick={() => toggleCardMark(card.id, "cut")}
                            >
                              Cut
                            </button>
                          </div>

                          <input
                            type="text"
                            className="cc-card-note"
                            data-testid="conf-card-note"
                            aria-label={`Note for ${card.title}`}
                            placeholder="Add a note on this idea…"
                            disabled={editsLocked}
                            value={cardNote}
                            onChange={e => scheduleTextPatch(noteFieldKey, e.target.value, { cardId: card.id, note: e.target.value })}
                            onBlur={e => flushTextPatch(noteFieldKey, e.target.value, { cardId: card.id, note: e.target.value })}
                          />
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </>
          )}

          {questions.length > 0 && (
            <section className="cc-questions" aria-label="Open questions" data-testid="conf-change-questions">
              <h3 className={mock ? "mock-px cc-section-title" : "cc-section-title"}>Open questions</h3>
              <div className="cc-question-list">
                {questions.map(q => {
                  const qEntry = marks.questions[q.id];
                  const selectedChoice = qEntry?.choice;
                  const answerText = qEntry?.answer ?? "";
                  const answerFieldKey = `q-answer:${q.id}`;
                  return (
                    <div key={q.id} className="cc-question-card" data-question-id={q.id}>
                      <p className="cc-question-prompt">{q.prompt}</p>
                      {editsAllowed && q.choices.length > 0 && (
                        <div className="cc-question-choices" role="group" aria-label={`Choices for ${q.prompt}`}>
                          {q.choices.map((choice, idx) => (
                            <button
                              key={`${choice}-${idx}`}
                              type="button"
                              className={selectedChoice === choice ? "cc-choice-btn is-selected" : "cc-choice-btn"}
                              aria-pressed={selectedChoice === choice}
                              disabled={editsLocked}
                              onClick={() => toggleQuestionChoice(q.id, choice)}
                            >
                              {choice}
                            </button>
                          ))}
                        </div>
                      )}
                      {editsAllowed && (
                        <input
                          type="text"
                          className="cc-question-answer"
                          data-testid="conf-question-answer"
                          aria-label={`Answer for ${q.prompt}`}
                          placeholder="Write your own answer…"
                          disabled={editsLocked}
                          value={answerText}
                          onChange={e => scheduleTextPatch(answerFieldKey, e.target.value, { questionId: q.id, answer: e.target.value })}
                          onBlur={e => flushTextPatch(answerFieldKey, e.target.value, { questionId: q.id, answer: e.target.value })}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {editsAllowed && (
            <section className="cc-room-note-wrap" aria-label="Conference note">
              <label className={mock ? "mock-px cc-section-title" : "cc-section-title"} htmlFor={`cc-room-note-${room.id}`}>
                Conference note
              </label>
              <textarea
                id={`cc-room-note-${room.id}`}
                className="cc-room-note"
                data-testid="conf-changes-room-note"
                rows={2}
                placeholder="Any big-picture thoughts for the whole conference…"
                disabled={editsLocked}
                value={marks.roomNote ?? ""}
                onChange={e => scheduleTextPatch("room-note", e.target.value, { roomNote: e.target.value })}
                onBlur={e => flushTextPatch("room-note", e.target.value, { roomNote: e.target.value })}
              />
            </section>
          )}

          <footer className="cc-action-bar" data-testid="conf-changes-actions">
            <div className="cc-summary-counts" data-testid="conf-changes-summary">
              <span className="cc-count is-keep">{markCounts.keep} Keep</span>
              <span className="cc-count is-talk">{markCounts.talk} Talk</span>
              <span className="cc-count is-cut">{markCounts.cut} Cut</span>
            </div>
            <span className="cc-summary-note" data-testid="conf-changes-room-hint">
              Switch to Room to run another round or send to RiffBot
            </span>
          </footer>
        </>
      )}
    </div>
  );
}
