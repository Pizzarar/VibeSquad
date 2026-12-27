export type Seat = {
  provider: string;
  model: string;
  family: string;
  label: string;
  toolsAllowed?: string[];
  /** Tray seats only: true when the seat has a proven image transport. */
  images?: boolean;
};

export type RoomImage = { id: string; name: string; mime: string; bytes: number; sha256?: string };
export type ChangeMark = "keep" | "talk" | "cut";
export type ChangeSize = "S" | "M" | "L";
export type ChangePicture =
  | { kind: "swap"; before: string; after: string }
  | { kind: "steps"; items: string[] }
  | { kind: "split"; leftLabel: string; leftText: string; rightLabel: string; rightText: string }
  | { kind: "map"; nodes: string[] }
  | { kind: "image"; imageId: string; caption?: string };

export type ChangeCard = {
  id: string;
  section: string;
  title: string;
  today?: string;
  todayQuote?: string;
  change: string;
  why?: string;
  size?: ChangeSize;
  fingerprint?: string;
  modelsFor: string[];
  modelsAgainst?: string[];
  split?: boolean;
  picture?: ChangePicture;
};

export type ChangeCardSnapshot = {
  section: string;
  title: string;
  today?: string;
  change: string;
};

export type ExpectedKeptCard = {
  cardId: string;
  fingerprint: string;
};

export type ChangeQuestion = {
  id: string;
  prompt: string;
  choices: string[];
  cardId?: string;
};

export type OwnerChangeMarks = {
  cards: Record<string, { mark?: ChangeMark; note?: string; fingerprint?: string; snapshot?: ChangeCardSnapshot }>;
  questions: Record<string, { choice?: string; answer?: string }>;
  roomNote?: string;
  updatedAt?: string;
};

export type RoomChangesState = {
  roundId: string | null;
  sourceRoundId?: string | null;
  sourceRevision?: string;
  final?: boolean;
  generatedAt: string;
  source: "model" | "fallback";
  extractorModel?: string;
  error?: string;
  cards: ChangeCard[];
  questions: ChangeQuestion[];
  marks: OwnerChangeMarks;
};

export type SaveChangeMarksInput = {
  cardId?: string;
  fingerprint?: string;
  mark?: ChangeMark | null;
  note?: string;
  questionId?: string;
  choice?: string | null;
  answer?: string;
  roomNote?: string;
  cardsRevision?: string;
};
/** Set by the server relay: images this seat got, or why it did not. */
export type ReplyImages = { sent: number } | { sent?: 0; skipped: number; reason: string };

// pending: the seat's CLI version check is still running (not a verdict); re-fetch until it clears (src/seatWatch.ts).
export type TraySeat = Seat & { available: boolean; reason?: string; pending?: boolean; almostUsedUp?: boolean };
type Usage = { inputTokens: number; outputTokens: number; costUsd: number | null };
export type Reply = {
  seatIndex: number;
  seat: Seat;
  toolsAllowed?: string[];
  status: "ok" | "timeout" | "error";
  text: string;
  error?: string;
  timeoutMs?: number;
  quotaExhausted?: boolean;
  usage: Usage;
  images?: ReplyImages;
};
export type Round = {
  roundId: string;
  ts: string;
  seatStartedAt?: string;
  owner: string;
  status: "running" | "done" | "stopped" | "interrupted";
  interruptedLabel?: string;
  replies: Reply[];
  images?: RoomImage[];
  slateAfter?: string;
  slateParseOk?: boolean;
};
export type RoomDoc = {
  id: string;
  name: string;
  text?: string;
  chars: number;
  addedAt: string;
  enabled: boolean;
  pinned: boolean;
  sentInRound: string | null;
};

type RoomFields = {
  docs?: RoomDoc[];
  draftPitch?: string;
  id: string;
  squad?: string;
  title: string;
  lineup: Seat[];
  finalizer: number;
  finalizerPinned?: boolean;
  slate: string;
  slateFlagged: boolean;
  slateEditedAfterRound?: string | null;
  /** Server-computed on GET: this process holds a live relay for the running round. False after a restart orphaned it. */
  relayActive?: boolean;
  archived: boolean;
  createdAt?: string;
  updatedAt?: string;
};
export type Room = RoomFields & { rounds: Round[]; pendingImages?: RoomImage[] };
export type RoomSummary = RoomFields & { roundCount: number; roundTimes?: string[]; status?: Round["status"] };
export type RoomEdit = Partial<Pick<RoomFields, "title" | "lineup" | "finalizer" | "slate" | "archived" | "draftPitch">>;

export const MAX_LINEUP = 8;
export const MAX_ROOM_IMAGES = 4;
export const MAX_IMAGE_BYTES = 3.75 * 1024 * 1024;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

const IMAGE_EXTENSIONS: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };

/** The file's image MIME: its type (any case), or from the extension when the browser sent no type. "" when unknown. */
export function imageMime(file: { name: string; type: string }): string {
  const type = file.type.trim().toLowerCase();
  if (type) return type;
  return IMAGE_EXTENSIONS[/\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? ""] ?? "";
}

/** True when the file is meant as an image (image/* type, or an image extension with no type). */
export const looksLikeImage = (file: { name: string; type: string }) =>
  imageMime(file).startsWith("image/") || /\.(svg|gif)$/i.test(file.name);

/** Plain-language refusal for a file the server would reject, or null when it looks fine. */
export function imageRefusal(file: { name: string; type: string; size: number }): string | null {
  const mime = imageMime(file);
  if (!IMAGE_TYPES.includes(mime)) {
    const what = /svg/.test(mime) || /\.svg$/i.test(file.name) ? "SVG" : /gif/.test(mime) || /\.gif$/i.test(file.name) ? "GIF" : "That file type";
    return `${what} isn't supported. Use a PNG, JPEG or WebP image.`;
  }
  if (file.size > MAX_IMAGE_BYTES) return `${file.name || "Image"} is too large (3.75 MiB max).`;
  return null;
}

/** Why a seat did not get this round's images, in the owner's words (server reasons from conference-room.mjs). */
export function imageSkipText(reason: string): string {
  switch (reason) {
    case "unsupported": return "this model can't read images, so it got the text and the file names only";
    case "unavailable": return "the image files couldn't be read";
    case "refused": return "the model refused the images when it ran";
    case "seat-unavailable": return "the model was unavailable when its turn came";
    case "timeout": return "the model timed out before the images were confirmed";
    default: return "the model didn't run";
  }
}

export const roomImageUrl = (roomId: string, imageId: string) =>
  `/__vibesquad/conference/rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(imageId)}`;

export function summarizeUsage(rounds: Round[]) {
  let tokens = 0;
  let cost = 0;
  let priced = 0;
  let replies = 0;
  for (const round of rounds) {
    for (const { usage } of round.replies) {
      tokens += usage.inputTokens + usage.outputTokens;
      replies++;
      if (usage.costUsd !== null) {
        cost += usage.costUsd;
        priced++;
      }
    }
  }
  return { tokens, cost, priced, replies };
}

const roomsPath = "/__vibesquad/conference/rooms";
const roomPath = (id: string) => `${roomsPath}/${encodeURIComponent(id)}`;
const docsPath = (id: string) => `${roomPath(id)}/docs`;
const docPath = (id: string, docId: string) => `${docsPath(id)}/${encodeURIComponent(docId)}`;

export class ConferenceRequestError extends Error {
  status: number;
  data: Record<string, unknown>;
  constructor(status: number, message: string, data: Record<string, unknown>) {
    super(message);
    this.name = "ConferenceRequestError";
    this.status = status;
    this.data = data;
  }
}

async function request<T>(url: string, method = "GET", body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method, signal, cache: "no-store",
    ...(body && { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
  });
  const data = await response.json();
  if (!response.ok || !data.ok) {
    throw new ConferenceRequestError(
      response.status,
      data.error || `Conference request failed (${response.status})`,
      data && typeof data === "object" ? data : {},
    );
  }
  return data;
}

// Keep launch state tab-local. Storage can be blocked or full, so always retain a memory copy.
function sessionValues(prefix: string) {
  const values = new Map<string, string>();
  return {
    get(id: string) {
      if (values.has(id)) return values.get(id);
      try { return sessionStorage.getItem(prefix + id) ?? undefined; } catch { return undefined; }
    },
    set(id: string, value: string) {
      values.set(id, value);
      try { sessionStorage.setItem(prefix + id, value); } catch { /* memory only */ }
    },
    remove(id: string) {
      values.delete(id);
      try { sessionStorage.removeItem(prefix + id); } catch { /* memory only */ }
    },
  };
}

export const CONFERENCE_CARD_STORAGE_MAX = 200;

// Shared across panes and reloads via localStorage, with an in-memory copy if storage is blocked or full.
// When `maxEntries` is set, the oldest unretained entries are dropped on write so mounted cards never lose state.
export function persistentValues(prefix: string, options?: { maxEntries?: number }) {
  const maxEntries = options?.maxEntries;
  const orderKey = `${prefix.replace(/\.$/, "")}:__order__`;
  const values = new Map<string, string>();
  const retained = new Map<string, number>();
  const listeners = new Set<() => void>();
  let orderLoaded = false;
  let order: string[] = [];
  const notify = () => listeners.forEach(listener => listener());

  const loadOrder = () => {
    if (orderLoaded) return order;
    orderLoaded = true;
    const seen = new Set<string>();
    const next: string[] = [];
    // Discover any keys persisted before the order index existed, placing them oldest-first.
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || key === orderKey || !key.startsWith(prefix)) continue;
        const id = key.slice(prefix.length);
        if (!seen.has(id)) {
          seen.add(id);
          next.push(id);
        }
      }
      const raw = localStorage.getItem(orderKey);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const ordered: string[] = [];
          const orderedSet = new Set<string>();
          for (const item of parsed) {
            if (typeof item === "string" && !orderedSet.has(item) && (seen.has(item) || values.has(item))) {
              orderedSet.add(item);
              ordered.push(item);
            }
          }
          // Prepend legacy/untracked keys so they are evicted before recently written ones.
          for (const id of next) {
            if (!orderedSet.has(id)) {
              orderedSet.add(id);
              ordered.unshift(id);
            }
          }
          order = ordered;
          return order;
        }
      }
    } catch { /* storage unavailable or malformed order index */ }
    for (const id of values.keys()) {
      if (!seen.has(id)) {
        seen.add(id);
        next.push(id);
      }
    }
    order = next;
    return order;
  };

  const saveOrder = () => {
    if (maxEntries === undefined) return;
    try {
      if (order.length) localStorage.setItem(orderKey, JSON.stringify(order));
      else localStorage.removeItem(orderKey);
    } catch { /* memory only */ }
  };

  const bumpOrder = (id: string) => {
    if (maxEntries === undefined) return;
    const list = loadOrder();
    const idx = list.indexOf(id);
    if (idx !== -1) list.splice(idx, 1);
    list.push(id);
  };

  const dropOrder = (id: string) => {
    if (maxEntries === undefined) return;
    const list = loadOrder();
    const idx = list.indexOf(id);
    if (idx !== -1) list.splice(idx, 1);
    saveOrder();
  };

  const prune = (keepId?: string) => {
    if (maxEntries === undefined || maxEntries < 0) return;
    const list = loadOrder();
    let evicted = false;
    while (list.length > maxEntries) {
      const victimIndex = list.findIndex(k => k !== keepId && (retained.get(k) ?? 0) === 0);
      if (victimIndex === -1) break; // Every other stored entry is currently retained on screen.
      const [victim] = list.splice(victimIndex, 1);
      values.delete(victim);
      try { localStorage.removeItem(prefix + victim); } catch { /* memory only */ }
      evicted = true;
    }
    saveOrder();
    return evicted;
  };

  if (typeof window !== "undefined") {
    window.addEventListener("storage", event => {
      if (event.key === null) {
        values.clear();
        order = [];
        orderLoaded = false;
        notify();
        return;
      }
      if (event.key === orderKey || !event.key.startsWith(prefix)) return;
      const id = event.key.slice(prefix.length);
      if (event.newValue === null) {
        values.delete(id);
        if (orderLoaded) {
          const idx = order.indexOf(id);
          if (idx !== -1) order.splice(idx, 1);
        }
      } else {
        values.set(id, event.newValue);
        if (orderLoaded) {
          const idx = order.indexOf(id);
          if (idx !== -1) order.splice(idx, 1);
          order.push(id);
        }
      }
      notify();
    });
  }
  return {
    get(id: string) {
      if (values.has(id)) return values.get(id);
      try {
        const stored = localStorage.getItem(prefix + id);
        if (stored !== null) values.set(id, stored);
        return stored ?? undefined;
      } catch {
        return undefined;
      }
    },
    set(id: string, value: string) {
      if (values.get(id) === value) {
        if (maxEntries !== undefined) {
          bumpOrder(id);
          prune(id);
        }
        return;
      }
      values.set(id, value);
      try { localStorage.setItem(prefix + id, value); } catch { /* memory only */ }
      if (maxEntries !== undefined) {
        bumpOrder(id);
        prune(id);
      }
      notify();
    },
    remove(id: string) {
      values.delete(id);
      try { localStorage.removeItem(prefix + id); } catch { /* memory only */ }
      if (maxEntries !== undefined) dropOrder(id);
      notify();
    },
    retain(id: string) {
      retained.set(id, (retained.get(id) ?? 0) + 1);
      return () => {
        const next = (retained.get(id) ?? 1) - 1;
        if (next <= 0) retained.delete(id);
        else retained.set(id, next);
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const conferenceLaunchRooms = sessionValues("vs.conference.room.");
export const conferenceCardRooms = persistentValues("vs.conference.card.room.", { maxEntries: CONFERENCE_CARD_STORAGE_MAX });
export const conferenceCardPitchSent = persistentValues("vs.conference.card.pitchSent.", { maxEntries: CONFERENCE_CARD_STORAGE_MAX });
export const conferenceCardDraftKey = (id: string) => `conference:card:${id}:draft`;
const pitches = sessionValues("vs.conference.pitch.");

export function setPendingConferencePitch(roomId: string, pitch: string) {
  pitches.set(roomId, pitch);
}

export function consumePendingConferencePitch(roomId: string) {
  const pitch = pitches.get(roomId);
  if (pitch !== undefined) pitches.remove(roomId);
  return pitch;
}

async function uploadImage(id: string, file: File) {
  const response = await fetch(`${roomPath(id)}/attachments?name=${encodeURIComponent(file.name || "image")}`, {
    method: "POST", cache: "no-store", body: file, headers: { "Content-Type": imageMime(file) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) throw new Error(data.error || `Image upload failed (${response.status})`);
  return data as { room: Room; image: RoomImage };
}

export type CreatedInboxCard = {
  id: string;
  title: string;
  itemText?: string;
  text: string;
  teamId: string;
  laneId: string;
  status: string;
  requestId?: string;
};
export type ToInboxResult = {
  roomId: string;
  batch?: "first" | "rest";
  requestId: string;
  replayed: boolean;
  fallback: boolean;
  total?: number;
  omitted?: number;
  remaining?: number;
  cards: CreatedInboxCard[];
};

export const conference = {
  addImage: uploadImage,
  removeImage: (id: string, imageId: string) => request<{ room: Room }>(`${roomPath(id)}/attachments/${encodeURIComponent(imageId)}`, "DELETE"),
  seats: (signal?: AbortSignal) => request<{ seats: TraySeat[] }>("/__vibesquad/council/seats", "GET", undefined, signal),
  list: (squad: string, signal: AbortSignal, includeArchived = false) => request<{ rooms: RoomSummary[] }>(`${roomsPath}?squad=${encodeURIComponent(squad)}${includeArchived ? "&includeArchived=1" : ""}`, "GET", undefined, signal),
  get: (id: string, signal?: AbortSignal) => request<{ room: Room }>(roomPath(id), "GET", undefined, signal),
  create: (input: { squad: string; title: string; lineup: Seat[]; docPaths?: string[]; draftPitch?: string }) =>
    request<{ room: Room }>(roomsPath, "POST", input),
  edit: (id: string, edit: RoomEdit) => request<{ room: Room }>(roomPath(id), "PATCH", edit),
  addDoc: (id: string, doc: { name: string; text: string; enabled?: boolean; pinned?: boolean }) =>
    request<{ room: Room; doc: RoomDoc }>(docsPath(id), "POST", doc),
  updateDoc: (id: string, docId: string, patch: Partial<Pick<RoomDoc, "name" | "text" | "enabled" | "pinned">>) =>
    request<{ room: Room; doc: RoomDoc }>(docPath(id, docId), "PATCH", patch),
  removeDoc: (id: string, docId: string) => request<{ room: Room }>(docPath(id, docId), "DELETE"),
  pitch: (id: string, message: string) => request<{ room: Room; round?: Round; roundId?: string }>(`${roomPath(id)}/round`, "POST", { message }),
  retryFinalizer: (id: string) => request<{ room: Room; round?: Round; roundId?: string }>(`${roomPath(id)}/retry-finalizer`, "POST"),
  graduate: (id: string, options?: { fromChanges?: boolean; expectedKept?: ExpectedKeptCard[] }) =>
    request<{ agentId: string; roomId: string; message: string }>(
      `${roomPath(id)}/graduate`,
      "POST",
      options?.fromChanges
        ? {
            fromChanges: true,
            ...(options.expectedKept !== undefined ? { expectedKept: options.expectedKept } : {}),
          }
        : undefined,
    ),
  getChanges: (id: string, signal?: AbortSignal) =>
    request<{ changes: RoomChangesState; generating?: boolean; needsGenerate?: boolean }>(`${roomPath(id)}/changes`, "GET", undefined, signal),
  generateChanges: (id: string, signal?: AbortSignal) =>
    request<{ changes: RoomChangesState }>(`${roomPath(id)}/changes/generate`, "POST", {}, signal),
  saveChangeMarks: (id: string, patch: SaveChangeMarksInput) =>
    request<{ marks: OwnerChangeMarks; changes?: RoomChangesState }>(`${roomPath(id)}/changes/marks`, "PATCH", patch),
  toInbox: (id: string, batch?: "first" | "rest") =>
    request<ToInboxResult>(`${roomPath(id)}/to-inbox`, "POST", batch === "rest" ? { batch: "rest" } : {}),
  markInterrupted: (id: string, roundId: string) => request<{ room: Room; changed: boolean }>(`${roomPath(id)}/interrupt`, "POST", { roundId }),
  stop: (id: string) => request<{ room: Room }>(`${roomPath(id)}/stop`, "POST"),
};

/** Round status as the owner reads it. `interrupted` is its own state, never shown as a bare "Stopped". */
export const ROUND_STATUS_LABELS: Record<Round["status"], string> = {
  running: "Running", done: "Complete", stopped: "Stopped", interrupted: "Interrupted by restart",
};
export const MARK_INTERRUPTED_CONFIRM = "VibeSquad restarted during this round, so nobody is answering it. The answers so far are kept and you can ask again.";
