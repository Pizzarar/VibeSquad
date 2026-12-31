export const SCRATCH_DOWNLOAD_REFUSAL = "Only files in VibeSquad scratch folders can be downloaded";

/** Accept a literal POSIX path or a local file URL. The server checks actual filesystem containment. */
export function scratchDeliveryPath(raw: string, root: string | null): string | null {
  if (!root) return null;
  let path = raw;
  if (/^file:/i.test(raw)) {
    const local = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(raw);
    if (!local) return null;
    try {
      path = decodeURIComponent(local[1]);
    } catch {
      return null;
    }
  }
  if (!path.startsWith(root + "/") || /[\x00-\x1f\x7f\\]/.test(path)) return null;
  const parts = path.slice(root.length + 1).split("/");
  return parts.every((part) => part && part !== "." && part !== "..") ? path : null;
}

export function bareScratchPattern(root: string | null): RegExp | null {
  if (!root) return null;
  const literal = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(String.raw`(?<![\w@./\\:#~-])${literal}/[^\s<>\x60"'()\[\]{}\\]+`, "g");
}

/** Walk whole parameter values so a semicolon inside a quoted fallback starts no parameter. */
export function scratchDownloadFilename(disposition: string | null): string {
  let fallback = "";
  let extended = "";
  for (const parameter of (disposition ?? "").matchAll(/;\s*([^\s=;]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]*))/g)) {
    const [, name, quoted, token] = parameter;
    if (name.toLowerCase() === "filename*" && quoted === undefined) {
      const value = /^utf-8'[^']*'(\S+)$/i.exec(token.trim())?.[1];
      if (value) {
        try {
          extended = decodeURIComponent(value);
        } catch {
          // A valid filename fallback is still usable.
        }
      }
    } else if (name.toLowerCase() === "filename") {
      fallback = quoted === undefined ? token.trim() : quoted.replace(/\\(.)/g, "$1");
    }
  }
  const filename = (extended || fallback).replace(/[\x00-\x1f\x7f/\\]/g, "_").trim();
  return filename && filename !== "." && filename !== ".." ? filename : "download";
}

let root: string | null = null;
let requestedRoot = false;
const listeners = new Set<() => void>();

export const scratchRootSnapshot = () => root;
export const subscribeScratchRoot = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export async function loadScratchRoot() {
  if (requestedRoot) return;
  requestedRoot = true;
  try {
    const res = await fetch("/__vibesquad/fs/download-root", { method: "POST" });
    if (!res.ok) {
      requestedRoot = false;
      return;
    }
    const data = await res.json();
    if (typeof data?.root !== "string" || !data.root.startsWith("/") || data.root === "/") return;
    root = data.root;
    listeners.forEach((listener) => listener());
  } catch {
    requestedRoot = false;
  }
}

export async function downloadScratchFile(path: string, signal: AbortSignal) {
  const res = await fetch("/__vibesquad/fs/download", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
    signal,
  });
  if (res.status === 413) throw new Error("This file exceeds the 32 MiB download limit");
  if (!res.ok || !res.headers.get("content-disposition")) throw new Error(SCRATCH_DOWNLOAD_REFUSAL);
  const blob = await res.blob();
  const length = res.headers.get("content-length");
  if (length === null || blob.size !== Number(length)) throw new Error("Download interrupted");
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = scratchDownloadFilename(res.headers.get("content-disposition"));
    anchor.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}
