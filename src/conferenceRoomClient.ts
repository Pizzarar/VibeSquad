export type Seat = {
  provider: string;
  model: string;
  family: string;
  label: string;
  toolsAllowed?: string[];
};

export type TraySeat = Seat & { available: boolean; reason?: string };
type Usage = { inputTokens: number; outputTokens: number; costUsd: number | null };
export type Reply = {
  seatIndex: number;
  seat: Seat;
  toolsAllowed?: string[];
  status: "ok" | "timeout" | "error";
  text: string;
  error?: string;
  usage: Usage;
};
export type Round = {
  roundId: string;
  ts: string;
  seatStartedAt?: string;
  owner: string;
  status: "running" | "done" | "stopped";
  replies: Reply[];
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
  id: string;
  title: string;
  lineup: Seat[];
  finalizer: number;
  finalizerPinned?: boolean;
  slate: string;
  slateFlagged: boolean;
  archived: boolean;
};
export type Room = RoomFields & { rounds: Round[] };
export type RoomSummary = RoomFields & { roundCount: number; status?: Round["status"] };
export type RoomEdit = Partial<Pick<RoomFields, "title" | "lineup" | "finalizer" | "slate" | "archived">>;

export const MAX_LINEUP = 8;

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

async function request<T>(url: string, method = "GET", body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method, signal, cache: "no-store",
    ...(body && { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.error || `Conference request failed (${response.status})`);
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

export const conferenceLaunchRooms = sessionValues("vs.conference.room.");
const pitches = sessionValues("vs.conference.pitch.");

export function setPendingConferencePitch(roomId: string, pitch: string) {
  pitches.set(roomId, pitch);
}

export function consumePendingConferencePitch(roomId: string) {
  const pitch = pitches.get(roomId);
  if (pitch !== undefined) pitches.remove(roomId);
  return pitch;
}

export const conference = {
  seats: (signal?: AbortSignal) => request<{ seats: TraySeat[] }>("/__vibesquad/council/seats", "GET", undefined, signal),
  list: (squad: string, signal: AbortSignal) => request<{ rooms: RoomSummary[] }>(`${roomsPath}?squad=${encodeURIComponent(squad)}`, "GET", undefined, signal),
  get: (id: string, signal?: AbortSignal) => request<{ room: Room }>(roomPath(id), "GET", undefined, signal),
  create: (input: { squad: string; title: string; lineup: Seat[]; docPaths?: string[] }) =>
    request<{ room: Room }>(roomsPath, "POST", input),
  edit: (id: string, edit: RoomEdit) => request<{ room: Room }>(roomPath(id), "PATCH", edit),
  addDoc: (id: string, doc: { name: string; text: string; enabled?: boolean; pinned?: boolean }) =>
    request<{ room: Room; doc: RoomDoc }>(docsPath(id), "POST", doc),
  updateDoc: (id: string, docId: string, patch: Partial<Pick<RoomDoc, "name" | "text" | "enabled" | "pinned">>) =>
    request<{ room: Room; doc: RoomDoc }>(docPath(id, docId), "PATCH", patch),
  removeDoc: (id: string, docId: string) => request<{ room: Room }>(docPath(id, docId), "DELETE"),
  pitch: (id: string, message: string) => request<{ room: Room; round?: Round; roundId?: string }>(`${roomPath(id)}/round`, "POST", { message }),
  graduate: (id: string) => request<{ agentId: string; roomId: string; message: string }>(`${roomPath(id)}/graduate`, "POST"),
  stop: (id: string) => request<{ room: Room }>(`${roomPath(id)}/stop`, "POST"),
};
