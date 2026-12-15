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
type RoomFields = {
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

async function request<T>(url: string, method = "GET", body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method, signal, cache: "no-store",
    ...(body && { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.error || `Conference request failed (${response.status})`);
  return data;
}

export const conference = {
  seats: (signal: AbortSignal) => request<{ seats: TraySeat[] }>("/__vibesquad/council/seats", "GET", undefined, signal),
  list: (squad: string, signal: AbortSignal) => request<{ rooms: RoomSummary[] }>(`${roomsPath}?squad=${encodeURIComponent(squad)}`, "GET", undefined, signal),
  get: (id: string, signal?: AbortSignal) => request<{ room: Room }>(roomPath(id), "GET", undefined, signal),
  create: (squad: string, title: string) => request<{ room: Room }>(roomsPath, "POST", { squad, title, lineup: [] }),
  edit: (id: string, edit: RoomEdit) => request<{ room: Room }>(roomPath(id), "PATCH", edit),
  pitch: (id: string, message: string) => request<{ room: Room; round?: Round; roundId?: string }>(`${roomPath(id)}/round`, "POST", { message }),
  graduate: (id: string) => request<{ agentId: string; roomId: string; message: string }>(`${roomPath(id)}/graduate`, "POST"),
  stop: (id: string) => request<{ room: Room }>(`${roomPath(id)}/stop`, "POST"),
};
