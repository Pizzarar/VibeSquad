import { useEffect, useMemo, useRef, useState } from "react";
import {
  conference,
  ConferenceRequestError,
  roomImageUrl,
  type ChangeCard,
  type ChangeMark,
  type ChangePicture,
  type ExpectedKeptCard,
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

export function buildAnotherRoundPitch(changes: RoomChangesState, marks: OwnerChangeMarks): string {
  const lines: string[] = [];
  const talkCards: { card: ChangeCard; note: string }[] = [];
  const keepCards: { card: ChangeCard; note: string }[] = [];
  const cutCards: { card: ChangeCard; note: string }[] = [];
  const notedUnmarked: { card: ChangeCard; note: string }[] = [];

  for (const card of changes.cards) {
    const entry = marks.cards[card.id];
    const note = (entry?.note ?? "").trim();
    if (entry?.mark === "talk") talkCards.push({ card, note });
    else if (entry?.mark === "keep") keepCards.push({ card, note });
    else if (entry?.mark === "cut") cutCards.push({ card, note });
    else if (note) notedUnmarked.push({ card, note });
  }

  lines.push("Follow-up from the “What's changing” review:");

  if (talkCards.length) {
    lines.push("", "Talk more about:");
    for (const { card, note } of talkCards) {
      lines.push(`- ${card.title}${note ? ` — ${note}` : ""}`);
    }
  }

  if (notedUnmarked.length) {
    lines.push("", "Notes on open ideas:");
    for (const { card, note } of notedUnmarked) {
      lines.push(`- ${card.title}: ${note}`);
    }
  }

  const answeredQuestions = changes.questions
    .map(q => ({ q, entry: marks.questions[q.id] }))
    .filter(({ entry }) => Boolean(entry?.choice?.trim() || entry?.answer?.trim()));
  if (answeredQuestions.length) {
    lines.push("", "Answers to open questions:");
    for (const { q, entry } of answeredQuestions) {
      const parts = [entry?.choice?.trim(), entry?.answer?.trim()].filter(Boolean);
      lines.push(`- ${q.prompt}: ${parts.join(" — ")}`);
    }
  }

  const roomNote = (marks.roomNote ?? "").trim();
  if (roomNote) {
    lines.push("", "Conference note:", roomNote);
  }

  if (keepCards.length) {
    lines.push("", "Keep (settled):");
    for (const { card, note } of keepCards) {
      lines.push(`- ${card.title}${note ? ` — ${note}` : ""}`);
    }
  }

  if (cutCards.length) {
    lines.push("", "Cut (out):");
    for (const { card, note } of cutCards) {
      lines.push(`- ${card.title}${note ? ` — ${note}` : ""}`);
    }
  }

  if (!talkCards.length && !notedUnmarked.length && !answeredQuestions.length && !roomNote && !keepCards.length && !cutCards.length) {
    lines.push("", "Let's refine the current proposal and clarify any open splits.");
  }

  return lines.join("\n");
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

export type BuildItResult = {
  ok: boolean;
  error?: string;
  conflictChanges?: RoomChangesState;
};

export type ConferenceChangesProps = {
  room: Room;
  locked: boolean;
  canGraduate: boolean;
  graduated: boolean;
  busy: boolean;
  mock?: boolean;
  onAnotherRound: (pitchText: string) => void;
  onBuildIt: (expectedKept: ExpectedKeptCard[]) => Promise<BuildItResult> | void;
};

const ALL_FILTER = "__all__";
const SPLITS_FILTER = "__splits__";

function cardsRevisionOf(state: RoomChangesState | null): string {
  if (!state) return "";
  const ids = (state.cards ?? []).map(c => c.id).join(",");
  return `${state.generatedAt ?? ""}|${state.source ?? ""}|${ids}`;
}

function fieldKeyTarget(fieldKey: string): { kind: "card" | "question" | "room"; id?: string } {
  if (fieldKey.startsWith("card-mark:")) return { kind: "card", id: fieldKey.slice("card-mark:".length) };
  if (fieldKey.startsWith("card-note:")) return { kind: "card", id: fieldKey.slice("card-note:".length) };
  if (fieldKey.startsWith("q-choice:")) return { kind: "question", id: fieldKey.slice("q-choice:".length) };
  if (fieldKey.startsWith("q-answer:")) return { kind: "question", id: fieldKey.slice("q-answer:".length) };
  return { kind: "room" };
}

function isFieldKeyInState(fieldKey: string, cardIds: Set<string>, questionIds: Set<string>): boolean {
  const target = fieldKeyTarget(fieldKey);
  if (target.kind === "card") return Boolean(target.id && cardIds.has(target.id));
  if (target.kind === "question") return Boolean(target.id && questionIds.has(target.id));
  return true;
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

function mergeLocalIntoServerMarks(
  serverMarks: OwnerChangeMarks,
  localMarks: OwnerChangeMarks,
  dirtyKeys: Set<string>,
  cardIds: Set<string>,
  questionIds: Set<string>,
): OwnerChangeMarks {
  const merged: OwnerChangeMarks = {
    ...serverMarks,
    cards: { ...serverMarks.cards },
    questions: { ...serverMarks.questions },
  };
  for (const fieldKey of dirtyKeys) {
    if (!isFieldKeyInState(fieldKey, cardIds, questionIds)) continue;
    if (fieldKey.startsWith("card-mark:")) {
      const id = fieldKey.slice("card-mark:".length);
      const next = { ...(merged.cards[id] ?? {}) };
      if (localMarks.cards[id]?.mark) next.mark = localMarks.cards[id].mark;
      else delete next.mark;
      if (next.mark || next.note) merged.cards[id] = next;
      else delete merged.cards[id];
    } else if (fieldKey.startsWith("card-note:")) {
      const id = fieldKey.slice("card-note:".length);
      const next = { ...(merged.cards[id] ?? {}) };
      if (localMarks.cards[id]?.note) next.note = localMarks.cards[id].note;
      else delete next.note;
      if (next.mark || next.note) merged.cards[id] = next;
      else delete merged.cards[id];
    } else if (fieldKey.startsWith("q-choice:")) {
      const id = fieldKey.slice("q-choice:".length);
      const next = { ...(merged.questions[id] ?? {}) };
      if (localMarks.questions[id]?.choice) next.choice = localMarks.questions[id].choice;
      else delete next.choice;
      if (next.choice || next.answer) merged.questions[id] = next;
      else delete merged.questions[id];
    } else if (fieldKey.startsWith("q-answer:")) {
      const id = fieldKey.slice("q-answer:".length);
      const next = { ...(merged.questions[id] ?? {}) };
      if (localMarks.questions[id]?.answer) next.answer = localMarks.questions[id].answer;
      else delete next.answer;
      if (next.choice || next.answer) merged.questions[id] = next;
      else delete merged.questions[id];
    } else if (fieldKey === "room-note") {
      if (localMarks.roomNote) merged.roomNote = localMarks.roomNote;
      else delete merged.roomNote;
    }
  }
  return merged;
}

export function ConferenceChanges({
  room,
  locked,
  canGraduate: _canGraduate,
  graduated,
  busy,
  mock,
  onAnotherRound,
  onBuildIt,
}: ConferenceChangesProps) {
  const isPhone = usePhoneLayout();
  const [changes, setChanges] = useState<RoomChangesState | null>(null);
  const [marks, setMarks] = useState<OwnerChangeMarks>(EMPTY_MARKS);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState("");
  const [flushing, setFlushing] = useState(false);
  const [filter, setFilter] = useState<string>(ALL_FILTER);
  const [pageIndex, setPageIndex] = useState(0);

  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingPatchesRef = useRef<Map<string, SaveChangeMarksInput>>(new Map());
  const lastSentValuesRef = useRef<Map<string, string>>(new Map());
  const dirtyKeysRef = useRef<Set<string>>(new Set());
  const inFlightKeysRef = useRef<Map<string, number>>(new Map());
  const changesRef = useRef<RoomChangesState | null>(null);
  const marksRef = useRef<OwnerChangeMarks>(EMPTY_MARKS);
  const flushingRef = useRef(false);
  const mountedRef = useRef(true);
  const inFlightSaveCountRef = useRef(0);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const failedKeysRef = useRef<Map<string, string>>(new Map());
  const conflictRef = useRef("");
  const roomIdRef = useRef(room.id);
  roomIdRef.current = room.id;

  const setChangesSynced = (next: RoomChangesState | null) => {
    changesRef.current = next;
    setChanges(next);
  };

  const setMarksSynced = (updater: OwnerChangeMarks | ((prev: OwnerChangeMarks) => OwnerChangeMarks)) => {
    const next = typeof updater === "function" ? updater(marksRef.current) : updater;
    marksRef.current = next;
    setMarks(next);
  };

  const seedSentValues = (loadedMarks: OwnerChangeMarks, preserveDirty = false) => {
    if (!preserveDirty) lastSentValuesRef.current.clear();
    for (const [cardId, entry] of Object.entries(loadedMarks.cards ?? {})) {
      const k = `card-note:${cardId}`;
      if (!preserveDirty || !dirtyKeysRef.current.has(k)) lastSentValuesRef.current.set(k, entry.note ?? "");
    }
    for (const [qId, entry] of Object.entries(loadedMarks.questions ?? {})) {
      const k = `q-answer:${qId}`;
      if (!preserveDirty || !dirtyKeysRef.current.has(k)) lastSentValuesRef.current.set(k, entry.answer ?? "");
    }
    if (!preserveDirty || !dirtyKeysRef.current.has("room-note")) {
      lastSentValuesRef.current.set("room-note", loadedMarks.roomNote ?? "");
    }
  };

  const hydrateFromServer = (nextChanges: RoomChangesState, opts?: { clearAllDirty?: boolean; conflictMsg?: string }) => {
    const cardIds = new Set((nextChanges.cards ?? []).map(c => c.id));
    const questionIds = new Set((nextChanges.questions ?? []).map(q => q.id));

    if (opts?.clearAllDirty) {
      for (const timer of timersRef.current.values()) clearTimeout(timer);
      timersRef.current.clear();
      pendingPatchesRef.current.clear();
      dirtyKeysRef.current.clear();
      failedKeysRef.current.clear();
    } else {
      // Drop any pending/dirty/error state for card/question IDs retired by a swap.
      for (const fieldKey of Array.from(dirtyKeysRef.current)) {
        if (!isFieldKeyInState(fieldKey, cardIds, questionIds)) {
          dirtyKeysRef.current.delete(fieldKey);
          pendingPatchesRef.current.delete(fieldKey);
          failedKeysRef.current.delete(fieldKey);
          const t = timersRef.current.get(fieldKey);
          if (t) {
            clearTimeout(t);
            timersRef.current.delete(fieldKey);
          }
        }
      }
    }

    const serverMarks = normalizeServerMarks(nextChanges.marks);
    const activeDirty = new Set<string>(dirtyKeysRef.current);
    for (const key of inFlightKeysRef.current.keys()) {
      if (isFieldKeyInState(key, cardIds, questionIds)) activeDirty.add(key);
    }
    const nextMarks = activeDirty.size > 0
      ? mergeLocalIntoServerMarks(serverMarks, marksRef.current, activeDirty, cardIds, questionIds)
      : serverMarks;

    setChangesSynced(nextChanges);
    setMarksSynced(nextMarks);
    seedSentValues(nextMarks, activeDirty.size > 0);
    if (opts?.conflictMsg) {
      setSaveState("error");
      setSaveError(opts.conflictMsg);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    const activeRoomId = room.id;
    saveQueueRef.current = Promise.resolve();
    failedKeysRef.current.clear();
    inFlightKeysRef.current.clear();
    dirtyKeysRef.current.clear();
    inFlightSaveCountRef.current = 0;
    return () => {
      mountedRef.current = false;
      for (const timer of timersRef.current.values()) clearTimeout(timer);
      timersRef.current.clear();
      const pending = Array.from(pendingPatchesRef.current.values());
      pendingPatchesRef.current.clear();
      for (const patch of pending) {
        saveQueueRef.current = saveQueueRef.current
          .then(() => conference.saveChangeMarks(activeRoomId, patch).then(() => undefined))
          .catch(() => {});
      }
    };
  }, [room.id]);

  function sendPatchNow(fieldKey: string, patch: SaveChangeMarksInput): Promise<void> {
    const existingTimer = timersRef.current.get(fieldKey);
    if (existingTimer) {
      clearTimeout(existingTimer);
      timersRef.current.delete(fieldKey);
    }
    pendingPatchesRef.current.delete(fieldKey);
    dirtyKeysRef.current.add(fieldKey);
    inFlightKeysRef.current.set(fieldKey, (inFlightKeysRef.current.get(fieldKey) ?? 0) + 1);
    inFlightSaveCountRef.current += 1;
    setSaveState("saving");
    setSaveError("");
    const activeRoomId = roomIdRef.current;
    const payload: SaveChangeMarksInput = {
      ...patch,
      ...(patch.cardId && changesRef.current ? { cardsRevision: cardsRevisionOf(changesRef.current) } : {}),
    };
    const task = saveQueueRef.current.then(async () => {
      try {
        await conference.saveChangeMarks(activeRoomId, payload);
        failedKeysRef.current.delete(fieldKey);
        const remainingForKey = (inFlightKeysRef.current.get(fieldKey) ?? 1) - 1;
        if (remainingForKey <= 0) inFlightKeysRef.current.delete(fieldKey);
        else inFlightKeysRef.current.set(fieldKey, remainingForKey);
        if (!pendingPatchesRef.current.has(fieldKey) && !timersRef.current.has(fieldKey) && remainingForKey <= 0) {
          dirtyKeysRef.current.delete(fieldKey);
        }
        if (!mountedRef.current || roomIdRef.current !== activeRoomId) return;
        inFlightSaveCountRef.current = Math.max(0, inFlightSaveCountRef.current - 1);
        if (failedKeysRef.current.size > 0) {
          setSaveState("error");
          setSaveError(Array.from(failedKeysRef.current.values())[0] ?? "");
        } else if (inFlightSaveCountRef.current === 0 && timersRef.current.size === 0) {
          setSaveState("saved");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const remainingForKey = (inFlightKeysRef.current.get(fieldKey) ?? 1) - 1;
        if (remainingForKey <= 0) inFlightKeysRef.current.delete(fieldKey);
        else inFlightKeysRef.current.set(fieldKey, remainingForKey);
        failedKeysRef.current.set(fieldKey, msg);
        if (!mountedRef.current || roomIdRef.current !== activeRoomId) return;
        inFlightSaveCountRef.current = Math.max(0, inFlightSaveCountRef.current - 1);
        if (err instanceof ConferenceRequestError && err.status === 409 && err.data?.changes && typeof err.data.changes === "object") {
          dirtyKeysRef.current.delete(fieldKey);
          failedKeysRef.current.delete(fieldKey);
          conflictRef.current = msg;
          hydrateFromServer(err.data.changes as RoomChangesState, { conflictMsg: msg });
          return;
        }
        setSaveState("error");
        setSaveError(msg);
      }
    });
    saveQueueRef.current = task;
    return task;
  }

  async function flushPendingSaves(): Promise<{ ok: boolean; error: string }> {
    while (true) {
      const pendingEntries = Array.from(pendingPatchesRef.current.entries());
      for (const timer of timersRef.current.values()) clearTimeout(timer);
      timersRef.current.clear();
      pendingPatchesRef.current.clear();
      for (const [fieldKey, patch] of pendingEntries) {
        if ("note" in patch && typeof patch.note === "string") lastSentValuesRef.current.set(fieldKey, patch.note);
        if ("answer" in patch && typeof patch.answer === "string") lastSentValuesRef.current.set(fieldKey, patch.answer);
        if ("roomNote" in patch && typeof patch.roomNote === "string") lastSentValuesRef.current.set(fieldKey, patch.roomNote);
        void sendPatchNow(fieldKey, patch);
      }
      const currentQueue = saveQueueRef.current;
      await currentQueue;
      if (
        saveQueueRef.current === currentQueue
        && pendingPatchesRef.current.size === 0
        && timersRef.current.size === 0
      ) {
        break;
      }
    }
    if (conflictRef.current) {
      const msg = conflictRef.current;
      conflictRef.current = "";
      return { ok: false, error: msg };
    }
    if (failedKeysRef.current.size > 0) {
      const firstError = Array.from(failedKeysRef.current.values())[0] || "Could not save your changes.";
      return { ok: false, error: firstError };
    }
    return { ok: true, error: "" };
  }

  function handleRetryClearConflict() {
    conflictRef.current = "";
  }

  function scheduleTextPatch(fieldKey: string, value: string, patch: SaveChangeMarksInput) {
    if (flushingRef.current || locked) return;
    handleRetryClearConflict();
    setMarksSynced(prev => applyMarkPatch(prev, patch));
    dirtyKeysRef.current.add(fieldKey);
    pendingPatchesRef.current.set(fieldKey, patch);
    const prevTimer = timersRef.current.get(fieldKey);
    if (prevTimer) clearTimeout(prevTimer);
    setSaveState("saving");
    timersRef.current.set(fieldKey, setTimeout(() => {
      timersRef.current.delete(fieldKey);
      lastSentValuesRef.current.set(fieldKey, value);
      void sendPatchNow(fieldKey, patch);
    }, 400));
  }

  function flushTextPatch(fieldKey: string, value: string, patch: SaveChangeMarksInput) {
    if (flushingRef.current || locked) return;
    const hadTimer = timersRef.current.has(fieldKey);
    const lastSent = lastSentValuesRef.current.get(fieldKey);
    if (!hadTimer && lastSent === value) return;
    lastSentValuesRef.current.set(fieldKey, value);
    void sendPatchNow(fieldKey, patch);
  }

  function toggleCardMark(cardId: string, nextMark: ChangeMark) {
    if (flushingRef.current || locked) return;
    handleRetryClearConflict();
    const current = marksRef.current.cards[cardId]?.mark;
    const resolved: ChangeMark | null = current === nextMark ? null : nextMark;
    const patch: SaveChangeMarksInput = { cardId, mark: resolved };
    setMarksSynced(prev => applyMarkPatch(prev, patch));
    void sendPatchNow(`card-mark:${cardId}`, patch);
  }

  function toggleQuestionChoice(questionId: string, choice: string) {
    if (flushingRef.current || locked) return;
    handleRetryClearConflict();
    const current = marksRef.current.questions[questionId]?.choice;
    const resolved: string | null = current === choice ? null : choice;
    const patch: SaveChangeMarksInput = { questionId, choice: resolved };
    setMarksSynced(prev => applyMarkPatch(prev, patch));
    void sendPatchNow(`q-choice:${questionId}`, patch);
  }

  const latestRound = room.rounds.at(-1);
  const latestRoundId = latestRound?.roundId ?? null;
  const latestRoundStatus = latestRound?.status ?? null;

  useEffect(() => {
    const abort = new AbortController();
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let pollAttempts = 0;

    const schedulePoll = () => {
      if (abort.signal.aborted || pollAttempts >= POLL_MAX_ATTEMPTS) {
        if (!abort.signal.aborted) setGenerating(false);
        return;
      }
      pollAttempts += 1;
      pollTimer = setTimeout(() => {
        if (abort.signal.aborted) return;
        void conference.getChanges(room.id, abort.signal)
          .then(pollRes => {
            if (abort.signal.aborted) return;
            hydrateFromServer(pollRes.changes);
            if (pollRes.generating) {
              setGenerating(true);
              schedulePoll();
            } else {
              setGenerating(false);
            }
          })
          .catch(() => {
            if (!abort.signal.aborted) setGenerating(false);
          });
      }, POLL_INTERVAL_MS);
    };

    setLoading(true);
    setLoadError("");
    setGenerating(false);
    dirtyKeysRef.current.clear();

    void conference.getChanges(room.id, abort.signal)
      .then(res => {
        if (abort.signal.aborted) return;
        hydrateFromServer(res.changes);
        setLoading(false);

        if (res.generating) {
          setGenerating(true);
          schedulePoll();
        } else if (res.needsGenerate) {
          setGenerating(true);
          void conference.generateChanges(room.id, abort.signal)
            .then(genRes => {
              if (abort.signal.aborted) return;
              hydrateFromServer(genRes.changes);
            })
            .catch(() => {
              /* Fallback cards are already displayed; Retry stays available. */
            })
            .finally(() => {
              if (!abort.signal.aborted) setGenerating(false);
            });
        }
      })
      .catch(err => {
        if (abort.signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      abort.abort();
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [room.id, latestRoundId, latestRoundStatus]);

  function retryGenerate() {
    if (generating) return;
    setGenerating(true);
    setLoadError("");
    void conference.generateChanges(room.id)
      .then(res => {
        if (!mountedRef.current) return;
        hydrateFromServer(res.changes);
      })
      .catch(err => {
        if (!mountedRef.current) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (mountedRef.current) setGenerating(false);
      });
  }

  const cards = changes?.cards ?? [];
  const questions = changes?.questions ?? [];
  const isFallback = changes?.source === "fallback";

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

  const canBuildIt = !locked && !busy && !flushing && markCounts.keep > 0;
  const editsLocked = locked || flushing;

  async function handleBuildItClick() {
    if (!canBuildIt || flushingRef.current) return;
    flushingRef.current = true;
    setFlushing(true);
    try {
      const flushed = await flushPendingSaves();
      if (!mountedRef.current) return;
      if (!flushed.ok) {
        setSaveState("error");
        setSaveError(flushed.error);
        return;
      }
      const latestChanges = changesRef.current;
      const latestMarks = marksRef.current;
      if (!latestChanges) return;
      const expectedKept = latestChanges.cards
        .filter(c => latestMarks.cards[c.id]?.mark === "keep")
        .map(c => ({ cardId: c.id, fingerprint: c.fingerprint ?? "" }));
      if (!expectedKept.length) return;
      const res = await onBuildIt(expectedKept);
      if (!mountedRef.current) return;
      if (res && !res.ok && res.conflictChanges) {
        hydrateFromServer(res.conflictChanges, { clearAllDirty: true, conflictMsg: res.error });
      }
    } finally {
      flushingRef.current = false;
      if (mountedRef.current) setFlushing(false);
    }
  }

  async function handleAnotherRoundClick() {
    if (locked || flushingRef.current || !changesRef.current) return;
    flushingRef.current = true;
    setFlushing(true);
    try {
      const flushed = await flushPendingSaves();
      if (!mountedRef.current) return;
      if (!flushed.ok) {
        setSaveState("error");
        setSaveError(flushed.error);
        return;
      }
      const latestChanges = changesRef.current;
      const latestMarks = marksRef.current;
      if (!latestChanges) return;
      onAnotherRound(buildAnotherRoundPitch(latestChanges, latestMarks));
    } finally {
      flushingRef.current = false;
      if (mountedRef.current) setFlushing(false);
    }
  }

  const primaryBtn = mock ? "mock-b1" : "cc-btn-primary";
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
            {isFallback
              ? "Plain points from the room’s outcome or replies while visual cards aren’t ready. Mark each item, add notes, or Retry."
              : "Compare today with what the models propose, mark each idea, then start another round or build the Keeps."}
          </p>
        </div>
        <div className="cc-topbar-status">
          {generating && (
            <span className="cc-pill is-updating" role="status" data-testid="conf-changes-updating">
              Updating cards…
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

      {changes?.source === "fallback" && (
        <div className="cc-banner is-fallback" role="status" data-testid="conf-changes-fallback">
          <span className="cc-banner-text">
            Showing plain points from the room’s outcome right now — visual summary cards aren’t ready yet.
            {changes.error ? ` (${changes.error})` : ""}
          </span>
          <button
            type="button"
            className={secondaryBtn}
            data-testid="conf-changes-retry"
            disabled={generating}
            onClick={retryGenerate}
          >
            {generating ? "Retrying…" : "Retry"}
          </button>
        </div>
      )}

      {loadError && !changes && (
        <div className="cc-banner is-error" role="alert" data-testid="conf-changes-error">
          <span className="cc-banner-text">Couldn’t load the changes view: {loadError}</span>
          <button type="button" className={secondaryBtn} data-testid="conf-changes-retry" onClick={retryGenerate}>
            Retry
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
              <p>No change cards yet. Run a round in the Room view or click Retry to build cards from the current outcome.</p>
              <button
                type="button"
                className={secondaryBtn}
                data-testid="conf-changes-retry"
                disabled={generating}
                onClick={retryGenerate}
              >
                {generating ? "Generating…" : "Retry"}
              </button>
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
                      {q.choices.length > 0 && (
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
                    </div>
                  );
                })}
              </div>
            </section>
          )}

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

          <footer className="cc-action-bar" data-testid="conf-changes-actions">
            <div className="cc-summary-counts" data-testid="conf-changes-summary">
              <span className="cc-count is-keep">{markCounts.keep} Keep</span>
              <span className="cc-count is-talk">{markCounts.talk} Talk</span>
              <span className="cc-count is-cut">{markCounts.cut} Cut</span>
              {graduated && (
                <span className="cc-graduated-note" role="status" data-testid="conf-changes-graduate-status">
                  Sent to RiffBot
                </span>
              )}
              {!locked && !graduated && markCounts.keep === 0 && (
                <span className="cc-build-hint" data-testid="conf-changes-build-hint">
                  Mark a Keep to build
                </span>
              )}
            </div>
            <div className="cc-action-btns">
              <button
                type="button"
                className={secondaryBtn}
                data-testid="conf-changes-another-round"
                disabled={locked || flushing}
                onClick={() => void handleAnotherRoundClick()}
              >
                Another round
              </button>
              <button
                type="button"
                className={primaryBtn}
                data-testid="conf-changes-build-it"
                disabled={!canBuildIt}
                title={
                  locked
                    ? "Round in progress"
                    : markCounts.keep === 0
                      ? "Mark at least one card Keep first"
                      : "Hand the Keeps and their notes to RiffBot"
                }
                onClick={() => void handleBuildItClick()}
              >
                Build it{markCounts.keep > 0 ? ` (${markCounts.keep} Keep${markCounts.keep === 1 ? "" : "s"})` : ""}
              </button>
            </div>
          </footer>
        </>
      )}
    </div>
  );
}
