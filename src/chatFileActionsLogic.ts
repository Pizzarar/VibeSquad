// Pure rules for the chat file actions (Download / Attach to Conference room…). No DOM or app imports so node tests can run
// them directly; callers inject the I/O. Paths come from literalPath.ts and are used as given.

export const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
// Mirrors ConferenceRoom: 200k chars per doc (<= 3 UTF-8 bytes per UTF-16 unit, +3 BOM slack), 400k per room.
export const MAX_DOC_CHARS = 200_000;
export const MAX_ROOM_DOC_CHARS = 400_000;
export const MAX_DOC_BYTES = MAX_DOC_CHARS * 3 + 3;


/** Name stored in the room: base name without tag/control characters, at most 200 chars. */
export function safeDocName(name: string): string {
  const n = name.replace(/["<>\p{Cc}\p{Zl}\p{Zp}]/gu, "").trim().slice(0, 200);
  return n || "document.txt";
}

export type RoomChoice = { id: string; title: string; archived?: boolean; status?: string; docs?: { chars: number }[] };

/** Same-squad, live, idle rooms only. Duplicate titles get a " (n of m) · id" suffix so they stay distinct. */
export function roomOptions(rooms: RoomChoice[]): { id: string; label: string }[] {
  const usable = rooms.filter((r) => !r.archived && r.status !== "running");
  const counts = new Map<string, number>();
  for (const r of usable) counts.set(r.title, (counts.get(r.title) ?? 0) + 1);
  const seen = new Map<string, number>();
  return usable.map((r) => {
    if ((counts.get(r.title) ?? 0) < 2) return { id: r.id, label: r.title };
    const i = (seen.get(r.title) ?? 0) + 1;
    seen.set(r.title, i);
    return { id: r.id, label: `${r.title} (${i} of ${counts.get(r.title)}) · ${r.id.slice(0, 8)}` };
  });
}

/** Strict UTF-8 text from bytes, or throws a user-facing Error. Never truncates. */
export function decodeDocText(bytes: Uint8Array): string {
  const binary = () => new Error("Only UTF-8 text files can be attached. Binary files are refused.");
  if (bytes.length > MAX_DOC_BYTES) throw new Error("Docs can hold up to 200,000 characters each.");
  if (bytes.includes(0)) throw binary();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw binary();
  }
  if (!text.trim()) throw new Error("The file is empty.");
  if (text.length > MAX_DOC_CHARS) throw new Error("Docs can hold up to 200,000 characters each.");
  return text;
}

export const roomDocChars = (room: { docs?: { chars: number }[] }) => (room.docs ?? []).reduce((n, d) => n + d.chars, 0);

export function checkRoomFits(room: { squad?: string; archived?: boolean; rounds?: { status: string }[]; docs?: { chars: number }[] }, chars: number, expectedSquad?: string): void {
  if (expectedSquad !== undefined && room.squad !== expectedSquad) throw new Error("That room belongs to a different squad.");
  if (room.archived) throw new Error("That room is archived.");
  if (room.rounds?.some((r) => r.status === "running")) throw new Error("That room is running a round. Try again when it finishes.");
  if (roomDocChars(room) + chars > MAX_ROOM_DOC_CHARS) throw new Error("Room docs can hold up to 400,000 characters total.");
}

export function downloadError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type ReadFn = (cwd: string, path: string, maxBytes?: number, signal?: AbortSignal) => Promise<{ bytes: Uint8Array; mime: string }>;

/** Read exactly the file bytes (25 MB cap) for a download; throws user-facing errors. */
export async function readForDownload(read: ReadFn, cwd: string | undefined, path: string, name: string, demo: boolean): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
  if (demo) throw new Error("Download isn't available in demo mode");
  if (!cwd) throw new Error("This agent's workspace isn't known yet.");
  const r = await read(cwd, path, MAX_DOWNLOAD_BYTES);
  if (r.bytes.length > MAX_DOWNLOAD_BYTES) throw new Error("File too large to download (over 25 MB)");
  return { bytes: r.bytes, mime: r.mime || "application/octet-stream", name: name || "download" };
}

type ConfApi = {
  get: (id: string) => Promise<{ room: { squad?: string; archived?: boolean; rounds?: { status: string }[]; docs?: { chars: number }[] } }>;
  addDoc: (id: string, doc: { name: string; text: string }) => Promise<unknown>;
};

/** Revalidate the chosen room against fresh state, then add the doc snapshot. Throws on any failure; no truncation. */
export async function attachToRoom(api: ConfApi, roomId: string, allowedIds: string[], name: string, text: string, squad?: string, recheck?: () => string): Promise<void> {
  if (!roomId || !allowedIds.includes(roomId)) throw new Error("Choose a Conference room.");
  const { room } = await api.get(roomId);
  checkRoomFits(room, text.length, squad);
  const drift = recheck?.(); // context may have changed while the room GET was pending; nothing is written after this
  if (drift) throw new Error(drift);
  await api.addDoc(roomId, { name, text });
}

export type AttachContext = { agentId: string; squad: string; cwd: string; allowed: boolean };

/**
 * ONE guard for every file action: captured when the menu target is built and revalidated before the first request,
 * after each await and immediately before the POST. Covers agent, workspace, squad and (for Attach) permission.
 */
export type ActionGuard = { agentId: string; cwd: string; squad: string; allowed: boolean; needsPermission: boolean; needsSquad: boolean };

export function captureGuard(now: Partial<AttachContext> | null | undefined, opts: { needsPermission: boolean; needsSquad: boolean; cwd?: string }): ActionGuard {
  // opts.cwd is the workspace the link was resolved against at render; it wins over the live one so a drift is detected, not hidden.
  return { agentId: now?.agentId ?? "", cwd: opts.cwd || now?.cwd || "", squad: now?.squad ?? "", allowed: !!now?.allowed, needsPermission: opts.needsPermission, needsSquad: opts.needsSquad };
}

/** "" while the live context still equals the captured one; otherwise a user-facing reason (fail closed). */
export function guardDrift(g: ActionGuard, now: Partial<AttachContext> | null | undefined): string {
  if (g.needsPermission && (!g.allowed || !now?.allowed)) return "You no longer have permission to attach files.";
  if (!now?.agentId || now.agentId !== g.agentId || !g.agentId) return "The agent changed. Reopen the menu from the file link.";
  if (!g.cwd || !now.cwd || now.cwd !== g.cwd) return "The agent's workspace changed. Reopen the menu from the file link.";
  if (g.needsSquad && (!g.squad || !now.squad)) return "Can't tell which squad this agent belongs to.";
  if ((now.squad ?? "") !== g.squad) return "The agent's squad changed. Reopen the menu from the file link.";
  return "";
}

/** A submit token: bumped on unmount / agent change / dialog close; the POST re-checks it immediately before writing. */
export function tokenReason(mine: number, current: number): string {
  return mine === current ? "" : "Attach was cancelled before it was sent.";
}
