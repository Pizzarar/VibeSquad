// Pure helpers for the side terminal (TerminalPanel): shell-ended notices, paste/copy key tests, and an ordered input sender.

/** What the pane prints when its shell ends. A server restart kills every terminal it owns (idea-698), so say that. */
export function exitNotice(code: number | null, reason?: string): string {
  if (reason === "server-restart") {
    return "\r\n[terminal ended: the VibeSquad server restarted and closed this shell. Open a new terminal. Whatever it was running was stopped: check for leftovers (e.g. a held apt/dpkg lock).]\r\n";
  }
  return `\r\n[process exited${code == null ? "" : ` with code ${code}`}]\r\n`;
}
/** Printed only when the shell is gone on the server (a 404 on re-subscribe): a dropped stream alone reconnects quietly. */
export const LOST_NOTICE =
  "\r\n[connection to the terminal was lost: the VibeSquad server restarted, which ends its shells. Open a new terminal.]\r\n";
/** A resumed stream whose cursor had scrolled out of the server's scrollback (PLAN_INBOX_1212B T2). */
export const RESUME_GAP_NOTICE = "\r\n[reconnected: some output was lost]\r\n";

type KeyLike = Pick<KeyboardEvent, "key" | "ctrlKey" | "shiftKey" | "metaKey" | "altKey">;

/** Ctrl+V, Ctrl+Shift+V, Cmd+V, Shift+Insert: the browser's native paste event should handle these, not a ^V byte. */
export function isPasteKey(e: KeyLike): boolean {
  const k = e.key.toLowerCase();
  if (k === "insert") return e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
  return k === "v" && (e.ctrlKey || e.metaKey) && !e.altKey;
}
/** Ctrl+C / Ctrl+Shift+C / Cmd+C copy only when something is selected; otherwise Ctrl+C stays SIGINT. */
export function isCopyKey(e: KeyLike, hasSelection: boolean): boolean {
  if (e.key.toLowerCase() !== "c" || e.altKey) return false;
  if (e.metaKey) return hasSelection;
  return e.ctrlKey && hasSelection;
}

/** Async clipboard read; rejects when the page is not a secure context (plain http LAN) or permission is denied. */
export async function readClipboardText(): Promise<string> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.readText) throw new Error("clipboard API unavailable");
  return navigator.clipboard.readText();
}

const OSC_52_MAX_BYTES = 1024 * 1024;
const osc52Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Decode the OSC 52 body supplied by xterm. Clipboard queries have no response. */
export function decodeOsc52Write(data: string): string | null {
  const separator = data.indexOf(";");
  if (separator === -1) return null;
  const selection = data.slice(0, separator);
  if (selection !== "" && (!/^[a-z0-7]*$/.test(selection) || !/[cp]/.test(selection))) return null;

  const payload = data.slice(separator + 1);
  if (payload === "?" || payload.length > Math.ceil(OSC_52_MAX_BYTES / 3) * 4) return null;

  try {
    const binary = atob(payload);
    if (binary.length > OSC_52_MAX_BYTES) return null;
    return osc52Decoder.decode(Uint8Array.from(binary, (byte) => byte.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Server input() keeps only the first 64 KiB per call, so a big paste is cut into chunks. */
export const INPUT_CHUNK = 16_384;
export const chunkInput = (data: string, size = INPUT_CHUNK): string[] => {
  const out: string[] = [];
  for (let i = 0; i < data.length; i += size) out.push(data.slice(i, i + size));
  return out;
};

/** Per-terminal FIFO: keystrokes and chunks of a paste are POSTed one after another, never racing out of order. */
export function makeInputSender(post: (id: string, data: string) => Promise<unknown>) {
  const tails = new Map<string, Promise<unknown>>();
  return (id: string, data: string) => {
    let p = tails.get(id) ?? Promise.resolve();
    for (const chunk of chunkInput(data)) p = p.then(() => post(id, chunk)).catch(() => {});
    tails.set(id, p);
    return p;
  };
}
