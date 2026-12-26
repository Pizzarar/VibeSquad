/**
 * /try-sandbox bootstrap entry.
 *
 * Runs inside a double-sandboxed opaque-origin document (`sandbox="allow-scripts allow-forms allow-pointer-lock"`
 * + HTTP `Content-Security-Policy: sandbox ...; connect-src blob: data:`).
 * Receives a single MessagePort from window.parent via `{ vsTryRelayInit: 1 }`, installs virtual
 * fetch/XHR/Worker/AudioWorklet/DOM shims backed by the port with pull/ack streaming, builds an importmap
 * for ES modules + rewrites CSS url(), keeps `vsTrySave: 1` and `try-place` working, and revokes blobs on pagehide.
 *
 * Never uses allow-same-origin, eval, new Function, or a service worker.
 */

const VIRTUAL_ORIGIN = "https://try-sandbox.invalid";
const IMPORT_MAP_PREFIX = "__vsmod/";
const PULL_BYTES = 256 * 1024;
const SAVE_KEY_RE = /^[A-Za-z0-9._/-]{1,120}$/;

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".pck": "application/octet-stream",
  ".data": "application/octet-stream",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
};

function guessMime(relPath: string, headerMime?: string | null): string {
  const clean = headerMime?.trim();
  const dot = relPath.lastIndexOf(".");
  const ext = dot >= 0 ? relPath.slice(dot).toLowerCase() : "";
  if (ext === ".wasm") return "application/wasm";
  if (clean && clean !== "application/octet-stream") return clean;
  return MIME_BY_EXT[ext] ?? clean ?? "application/octet-stream";
}

const CLASSIC_JS_MIME_RE = /^(?:text\/(?:javascript|ecmascript|jscript|livescript|x-javascript|x-ecmascript|javascript1\.[0-5])|application\/(?:javascript|ecmascript|x-javascript|x-ecmascript))$/i;

function isJavaScriptScriptType(rawType: string | null | undefined): boolean {
  const mime = (rawType ?? "").split(";", 1)[0].trim().toLowerCase();
  if (!mime) return true;
  return CLASSIC_JS_MIME_RE.test(mime);
}

/** Fail closed: /try-sandbox must only boot inside an opaque-origin sandboxed frame. */
export function isAllowedSandboxOrigin(origin: unknown): boolean {
  return origin === "null";
}

function getCurrentSelfOrigin(): string {
  try {
    return typeof self !== "undefined" ? String((self as { origin?: unknown }).origin ?? "") : "";
  } catch {
    return "";
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseSimpleRangeHeader(header: string | null): { start: number; end?: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d+)-(\d*)$/i.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (!m[2]) return { start };
  const end = Number(m[2]);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end };
}

function dirOfPath(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash >= 0 ? relPath.slice(0, slash + 1) : "";
}

function resolveRelativePath(spec: string, baseRelPath: string): string | null {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:") || trimmed.startsWith("about:")) return null;
  if (trimmed.startsWith("#")) return null;
  if (trimmed.startsWith("//")) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.origin !== VIRTUAL_ORIGIN && u.origin !== location.origin) return null;
      return normalizeVirtualPathname(u.pathname);
    } catch {
      return null;
    }
  }
  try {
    const baseUrl = trimmed.startsWith("/")
      ? VIRTUAL_ORIGIN + "/"
      : VIRTUAL_ORIGIN + "/" + dirOfPath(baseRelPath);
    const u = new URL(trimmed, baseUrl);
    if (u.origin !== VIRTUAL_ORIGIN) return null;
    return normalizeVirtualPathname(u.pathname);
  } catch {
    return null;
  }
}

function normalizeVirtualPathname(pathname: string): string | null {
  const stripped = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  if (!stripped || stripped === "index.html") return "";
  if (stripped.includes("\\") || stripped.includes("//") || /[\u0000-\u001f\u007f]/.test(stripped)) return null;
  const parts = stripped.split("/");
  if (parts.some((s) => s === "." || s === "..")) return null;
  return stripped;
}

/**
 * Scan ES module source for static import/export specifiers, dynamic literal import("..."),
 * computed dynamic import(expr), and import.meta.url, skipping comments and strings.
 */
function rewriteModuleSource(
  source: string,
  relPath: string,
  resolveDep: (depPath: string) => string,
  deps: Set<string>,
): string {
  const baseDir = dirOfPath(relPath);
  const len = source.length;
  let out = "";
  let i = 0;

  const readStringLiteral = (pos: number): { value: string; end: number; quote: string } | null => {
    const q = source[pos];
    if (q !== "'" && q !== '"' && q !== "`") return null;
    let p = pos + 1;
    let raw = "";
    while (p < len) {
      const ch = source[p];
      if (ch === "\\") {
        if (p + 1 >= len) return null;
        raw += source[p] + source[p + 1];
        p += 2;
        continue;
      }
      if (q === "`" && ch === "$" && source[p + 1] === "{") return null;
      if (ch === q) {
        return { value: raw, end: p + 1, quote: q };
      }
      raw += ch;
      p += 1;
    }
    return null;
  };

  const skipWhitespaceAndComments = (pos: number): number => {
    let p = pos;
    while (p < len) {
      const ch = source[p];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { p += 1; continue; }
      if (ch === "/" && source[p + 1] === "/") {
        p += 2;
        while (p < len && source[p] !== "\n") p += 1;
        continue;
      }
      if (ch === "/" && source[p + 1] === "*") {
        p += 2;
        while (p < len && !(source[p] === "*" && source[p + 1] === "/")) p += 1;
        p += 2;
        continue;
      }
      break;
    }
    return p;
  };

  const rewriteSpec = (rawSpec: string): string | null => {
    if (!rawSpec.startsWith("./") && !rawSpec.startsWith("../") && !rawSpec.startsWith("/")) return null;
    const dep = resolveRelativePath(rawSpec, relPath);
    if (dep === null) return null;
    deps.add(dep);
    return resolveDep(dep);
  };

  const isIdentChar = (c: string | undefined) => !!c && /[A-Za-z0-9_$]/.test(c);
  const REGEX_PREV_KEYWORDS = new Set([
    "return", "case", "throw", "typeof", "void", "delete", "in", "instanceof", "new", "of", "yield", "await", "else", "do",
  ]);
  let lastSigChar = "";
  let lastSigWord = "";
  const canStartRegex = () => {
    if (!lastSigChar) return true;
    if (/[(\[{,;=:!&|^~+\-*%<>?]/.test(lastSigChar)) return true;
    if (isIdentChar(lastSigChar) && REGEX_PREV_KEYWORDS.has(lastSigWord)) return true;
    return false;
  };

  while (i < len) {
    const ch = source[i];

    // Comments
    if (ch === "/" && source[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      out += source.slice(start, i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      out += source.slice(start, i);
      continue;
    }

    // Regex literal (avoid mis-parsing quotes inside /['"]/g as string delimiters)
    if (ch === "/" && canStartRegex()) {
      const start = i;
      let p = i + 1;
      let inClass = false;
      let closed = false;
      while (p < len) {
        const rc = source[p];
        if (rc === "\\") { p += 2; continue; }
        if (rc === "\n" || rc === "\r") break;
        if (rc === "[") { inClass = true; p += 1; continue; }
        if (rc === "]") { inClass = false; p += 1; continue; }
        if (rc === "/" && !inClass) {
          p += 1;
          while (p < len && /[a-z]/i.test(source[p])) p += 1;
          closed = true;
          break;
        }
        p += 1;
      }
      if (closed) {
        out += source.slice(start, p);
        i = p;
        lastSigChar = "/";
        lastSigWord = "";
        continue;
      }
    }

    // String / template literals (skip content so fake "import ..." inside strings isn't touched)
    if (ch === "'" || ch === '"' || ch === "`") {
      const start = i;
      const q = ch;
      i += 1;
      while (i < len) {
        if (source[i] === "\\") { i += 2; continue; }
        if (source[i] === q) { i += 1; break; }
        i += 1;
      }
      out += source.slice(start, i);
      lastSigChar = q;
      lastSigWord = "";
      continue;
    }

    // Identifiers & keywords
    if (isIdentChar(ch)) {
      const prev = i > 0 ? source[i - 1] : undefined;
      const start = i;
      i += 1;
      while (i < len && isIdentChar(source[i])) i += 1;
      const word = source.slice(start, i);

      // Avoid matching property accesses like obj.import or obj.from
      if (prev === ".") {
        out += word;
        lastSigChar = word[word.length - 1];
        lastSigWord = word;
        continue;
      }

      // import.meta.url
      if (word === "import" && source.startsWith(".meta.url", i) && !isIdentChar(source[i + 9])) {
        out += JSON.stringify(`${VIRTUAL_ORIGIN}/${relPath}`);
        i += 9;
        lastSigChar = '"';
        lastSigWord = "";
        continue;
      }

      // Dynamic import(...)
      if (word === "import") {
        const afterWs = skipWhitespaceAndComments(i);
        if (source[afterWs] === "(") {
          const argStart = skipWhitespaceAndComments(afterWs + 1);
          const lit = readStringLiteral(argStart);
          if (lit) {
            const afterLit = skipWhitespaceAndComments(lit.end);
            if (source[afterLit] === ")") {
              const target = rewriteSpec(lit.value);
              if (target !== null) {
                out += `import(${JSON.stringify(target)})`;
                i = afterLit + 1;
                lastSigChar = ")";
                lastSigWord = "";
                continue;
              }
            }
          }
          // Non-literal or computed dynamic import: route through sandbox helper.
          out += `globalThis.__vsTryImport(${JSON.stringify(baseDir)}, `;
          i = afterWs + 1;
          lastSigChar = "(";
          lastSigWord = "";
          continue;
        }

        // Side-effect static import "spec"
        const lit = readStringLiteral(afterWs);
        if (lit) {
          const target = rewriteSpec(lit.value);
          if (target !== null) {
            out += source.slice(start, afterWs) + JSON.stringify(target);
            i = lit.end;
            lastSigChar = '"';
            lastSigWord = "";
            continue;
          }
        }
      }

      // `from "spec"` in import/export statements
      if (word === "from") {
        const afterWs = skipWhitespaceAndComments(i);
        const lit = readStringLiteral(afterWs);
        if (lit) {
          const target = rewriteSpec(lit.value);
          if (target !== null) {
            out += source.slice(start, afterWs) + JSON.stringify(target);
            i = lit.end;
            lastSigChar = '"';
            lastSigWord = "";
            continue;
          }
        }
      }

      out += word;
      lastSigChar = word[word.length - 1];
      lastSigWord = word;
      continue;
    }

    out += ch;
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      lastSigChar = ch;
      lastSigWord = "";
    }
    i += 1;
  }

  return out;
}

/**
 * Install the try-place / vsTrySave compatibility layer matching server/try-place.mjs.
 * Keeps opaque-origin storage shims, IDBFS in-memory shim, rAF freeze, and place/scroll reporting.
 */
function installTryPlaceCompat(getVirtualPath: () => string) {
  if (window.parent === window) return;

  const validKey = (k: unknown): k is string =>
    typeof k === "string"
    && SAVE_KEY_RE.test(k)
    && !k.startsWith("/")
    && !k.endsWith("/")
    && !k.includes("..")
    && !k.includes("//")
    && !k.split("/").some((s) => !s || s === "." || s === ".." || s === "__proto__" || s === "constructor" || s === "prototype");

  const savedKv = new Map<string, string>();
  const idbDbs = new Map<string, Map<string, { timestamp: Date; mode: number; contents?: Uint8Array }>>();
  let saveReadOnly = false;
  let saveToken: string | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveHydrated!: () => void;
  const hydratedReady = new Promise<void>((resolve) => { resolveHydrated = resolve; });
  let hydratedDone = false;
  const finishHydrate = () => {
    if (hydratedDone) return;
    hydratedDone = true;
    resolveHydrated();
  };
  setTimeout(finishHydrate, 1500);

  const ensureIdbMap = (name: string) => {
    const key = String(name || "/userfs");
    let map = idbDbs.get(key);
    if (!map) { map = new Map(); idbDbs.set(key, map); }
    return map;
  };
  const hydrateIdbFile = (relKey: string, buffer: ArrayBuffer) => {
    if (!validKey(relKey)) return;
    const absPath = "/" + relKey;
    const mount = "/" + relKey.split("/")[0];
    const map = ensureIdbMap(mount);
    const parts = relKey.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur += "/" + parts[i];
      if (!map.has(cur)) map.set(cur, { timestamp: new Date(), mode: 16877 });
    }
    map.set(absPath, { timestamp: new Date(), mode: 33206, contents: new Uint8Array(buffer) });
  };
  const collectFiles = () => {
    const files: Record<string, ArrayBuffer> = Object.create(null);
    for (const map of idbDbs.values()) {
      for (const [absPath, entry] of map.entries()) {
        if (!entry?.contents) continue;
        const rel = absPath.startsWith("/") ? absPath.slice(1) : absPath;
        if (!validKey(rel)) continue;
        files[rel] = entry.contents.slice(0).buffer;
      }
    }
    return files;
  };
  const parentWin = window.parent;
  let unloadSent = false;
  const sendSave = () => {
    if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
    if (saveReadOnly || !hydratedDone || unloadSent) return;
    const kv: Record<string, string> = Object.create(null);
    for (const [k, v] of savedKv.entries()) {
      if (validKey(k) && typeof v === "string") kv[k] = v;
    }
    const files = collectFiles();
    try {
      parentWin.postMessage({ vsTrySave: 1, op: "put", ...(saveToken ? { saveToken } : {}), kv, files }, "*");
    } catch { /* parent unavailable */ }
  };
  const notifyUnload = () => {
    if (unloadSent) return;
    sendSave();
    unloadSent = true;
    if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
    try {
      parentWin.postMessage({ vsTrySave: 1, op: "unload", ...(saveToken ? { saveToken } : {}) }, "*");
    } catch { /* parent unavailable */ }
  };
  const scheduleSave = () => {
    if (saveReadOnly || !hydratedDone || unloadSent) return;
    if (flushTimer !== null) return;
    flushTimer = setTimeout(sendSave, 500);
  };
  addEventListener("pagehide", notifyUnload, { capture: true });
  addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") sendSave(); });

  for (const name of ["localStorage", "sessionStorage"] as const) {
    try { void window[name]; } catch {
      const kept = name === "localStorage" ? savedKv : new Map<string, string>();
      const touch = name === "localStorage" ? scheduleSave : () => {};
      Object.defineProperty(window, name, {
        configurable: true,
        value: {
          getItem: (k: string) => kept.get(String(k)) ?? null,
          setItem: (k: string, v: string) => { kept.set(String(k), String(v)); touch(); },
          removeItem: (k: string) => { kept.delete(String(k)); touch(); },
          clear: () => { kept.clear(); touch(); },
          key: (i: number) => [...kept.keys()][i] ?? null,
          get length() { return kept.size; },
        },
      });
    }
  }

  // Minimal in-memory IndexedDB shim for Emscripten/Godot IDBFS inside opaque-origin iframes.
  const makeFakeIdb = () => {
    type FakeReq = { result: unknown; error: unknown; onsuccess: ((e: unknown) => void) | null; onerror: ((e: unknown) => void) | null; onupgradeneeded: ((e: unknown) => void) | null; transaction?: unknown };
    const makeRequest = (): FakeReq => ({ result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null });
    const fire = (req: FakeReq, fn: "onsuccess" | "onerror") => {
      setTimeout(() => { if (typeof req[fn] === "function") req[fn]!({ target: req }); }, 0);
    };
    const makeStore = (map: Map<string, { timestamp: Date; mode: number; contents?: Uint8Array }>, readOnly: boolean) => {
      const txRef: { current: { __touch: () => void } | null } = { current: null };
      const store = {
        indexNames: { contains: (n: string) => n === "timestamp" },
        createIndex: () => ({}),
        index: () => ({
          openKeyCursor: () => {
            const req = makeRequest();
            const keys = [...map.keys()];
            let idx = 0;
            const step = () => {
              if (idx >= keys.length) {
                req.result = null;
                if (typeof req.onsuccess === "function") req.onsuccess({ target: req });
                return;
              }
              const key = keys[idx++];
              const entry = map.get(key);
              req.result = {
                primaryKey: key,
                key: entry?.timestamp instanceof Date ? entry.timestamp : new Date(),
                continue: () => setTimeout(step, 0),
              };
              if (typeof req.onsuccess === "function") req.onsuccess({ target: req });
            };
            setTimeout(step, 0);
            return req;
          },
        }),
        get: (key: string) => {
          const req = makeRequest();
          req.result = map.get(String(key));
          fire(req, "onsuccess");
          return req;
        },
        put: (value: { timestamp?: Date; mode?: number; contents?: ArrayBuffer | ArrayBufferView }, key: string) => {
          const req = makeRequest();
          if (readOnly) { req.error = new Error("ReadOnlyError"); fire(req, "onerror"); return req; }
          let copy: { timestamp: Date; mode: number; contents?: Uint8Array } = value as { timestamp: Date; mode: number; contents?: Uint8Array };
          if (value && typeof value === "object") {
            let bytes: Uint8Array | undefined;
            if (value.contents !== undefined) {
              bytes = ArrayBuffer.isView(value.contents)
                ? new Uint8Array(value.contents.buffer.slice(value.contents.byteOffset, value.contents.byteOffset + value.contents.byteLength))
                : value.contents instanceof ArrayBuffer
                  ? new Uint8Array(value.contents.slice(0))
                  : new Uint8Array(value.contents as unknown as ArrayLike<number>);
            }
            copy = {
              timestamp: value.timestamp instanceof Date ? value.timestamp : new Date(),
              mode: Number(value.mode) || 33206,
              ...(bytes !== undefined ? { contents: bytes } : {}),
            };
          }
          map.set(String(key), copy);
          if (copy?.contents) scheduleSave();
          req.result = String(key);
          fire(req, "onsuccess");
          txRef.current?.__touch();
          return req;
        },
        delete: (key: string) => {
          const req = makeRequest();
          if (readOnly) { req.error = new Error("ReadOnlyError"); fire(req, "onerror"); return req; }
          map.delete(String(key));
          scheduleSave();
          fire(req, "onsuccess");
          txRef.current?.__touch();
          return req;
        },
      };
      return { store, txRef };
    };
    return {
      open: (name: string, version?: number) => {
        const req = makeRequest();
        void hydratedReady.then(() => {
          const map = ensureIdbMap(name);
          const makeTx = (mode?: string) => {
            const { store, txRef } = makeStore(map, mode === "readonly");
            let completeScheduled = false;
            const tx = {
              onerror: null as ((e: unknown) => void) | null,
              oncomplete: null as ((e: unknown) => void) | null,
              onabort: null as ((e: unknown) => void) | null,
              objectStore: () => store,
              __touch: () => {
                if (completeScheduled) return;
                completeScheduled = true;
                setTimeout(() => { if (typeof tx.oncomplete === "function") tx.oncomplete({ target: tx }); }, 15);
              },
            };
            txRef.current = tx;
            setTimeout(() => { if (!completeScheduled && typeof tx.oncomplete === "function") tx.oncomplete({ target: tx }); }, 25);
            return tx;
          };
          const upgradeTx = makeTx("readwrite");
          req.result = {
            name: String(name || "/userfs"),
            version: Number(version) || 1,
            objectStoreNames: { contains: (n: string) => n === "FILE_DATA" },
            createObjectStore: () => makeStore(map, false).store,
            close: () => {},
            transaction: (_stores: unknown, mode?: string) => makeTx(mode),
          };
          req.transaction = upgradeTx;
          if (typeof req.onupgradeneeded === "function") req.onupgradeneeded({ target: req });
          if (typeof req.onsuccess === "function") req.onsuccess({ target: req });
        });
        return req;
      },
    };
  };

  let needsIdbShim = false;
  try {
    if (window.origin === "null" || (typeof location === "object" && location.origin === "null")) {
      needsIdbShim = true;
    } else {
      const idb = window.indexedDB;
      if (!idb || typeof idb.open !== "function") needsIdbShim = true;
    }
  } catch {
    needsIdbShim = true;
  }
  if (needsIdbShim) {
    Object.defineProperty(window, "indexedDB", { configurable: true, value: makeFakeIdb() });
  }

  try { window.parent.postMessage({ vsTrySave: 1, op: "load" }, "*"); } catch { finishHydrate(); }

  try { void navigator.serviceWorker; } catch {
    const none = {
      controller: null,
      ready: new Promise(() => {}),
      register: () => Promise.reject(new Error("Not available while trying a build")),
      getRegistration: async () => undefined,
      getRegistrations: async () => [],
      addEventListener() {},
      removeEventListener() {},
    };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: none });
  }

  const realRaf = window.requestAnimationFrame.bind(window);
  const cancelRaf = window.cancelAnimationFrame.bind(window);
  const frames = new Map<number, { run: FrameRequestCallback; real: number | null }>();
  let nextFrameId = 0;
  let frozen = false;
  let paused: Array<HTMLMediaElement | Animation> = [];
  const ask = (id: number, run: FrameRequestCallback) => {
    frames.set(id, { run, real: frozen ? null : realRaf((at) => { frames.delete(id); run(at); }) });
  };
  window.requestAnimationFrame = (run: FrameRequestCallback) => { ask(++nextFrameId, run); return nextFrameId; };
  window.cancelAnimationFrame = (id: number) => {
    const frame = frames.get(id);
    frames.delete(id);
    if (frame?.real != null) cancelRaf(frame.real);
  };
  const freeze = (on: boolean) => {
    if (on === frozen) return;
    frozen = on;
    if (on) {
      for (const frame of frames.values()) { if (frame.real !== null) cancelRaf(frame.real); frame.real = null; }
      const media = [...document.querySelectorAll<HTMLMediaElement>("audio, video")].filter((item) => !item.paused);
      const moving = document.getAnimations().filter((item) => item.playState === "running");
      paused = [...media, ...moving];
      for (const item of paused) item.pause();
    } else {
      for (const [id, frame] of [...frames]) ask(id, frame.run);
      for (const item of paused) {
        try {
          const maybe = item.play();
          if (maybe && typeof (maybe as Promise<void>).catch === "function") (maybe as Promise<void>).catch(() => {});
        } catch { /* ended meanwhile */ }
      }
      paused = [];
    }
  };

  let last = "";
  const tell = () => {
    const at = { vsTry: 1, place: getVirtualPath(), scroll: [Math.round(scrollX), Math.round(scrollY)] };
    const encoded = JSON.stringify(at);
    if (encoded === last) return;
    last = encoded;
    window.parent.postMessage(at, "*");
  };

  addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window.parent) return;
    if (event.data?.vsTrySave === 1 && event.data.op === "hydrated" && !hydratedDone) {
      saveReadOnly = event.data.readOnly === true;
      saveToken = typeof event.data.saveToken === "string" ? event.data.saveToken : null;
      if (event.data.kv && typeof event.data.kv === "object") {
        for (const [k, v] of Object.entries(event.data.kv)) {
          if (validKey(k) && typeof v === "string") savedKv.set(k, v);
        }
      }
      if (event.data.files && typeof event.data.files === "object") {
        for (const [k, v] of Object.entries(event.data.files)) {
          if (validKey(k) && (v instanceof ArrayBuffer || v instanceof Uint8Array)) {
            hydrateIdbFile(k, v instanceof Uint8Array ? v.slice(0).buffer : v);
          }
        }
      }
      finishHydrate();
      return;
    }
    if (event.data?.vsTry !== 1) return;
    if (typeof event.data.freeze === "boolean") freeze(event.data.freeze);
    if (Array.isArray(event.data.scroll)) {
      const [x, y] = event.data.scroll.map(Number);
      const until = Date.now() + 3000;
      const go = () => {
        scrollTo(x, y);
        if (Math.abs(scrollY - y) > 2 && Date.now() < until) setTimeout(go, 100);
        else tell();
      };
      go();
    }
  });
  addEventListener("load", tell);
  setInterval(tell, 250);
}

interface PendingHeader {
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
  relPath: string;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface ActiveBodyStream {
  controller: ReadableStreamDefaultController<Uint8Array>;
  cleanup: () => void;
}

function createSandboxRuntime(port: MessagePort) {
  if (!isAllowedSandboxOrigin(getCurrentSelfOrigin())) return;
  const blobUrls = new Set<string>();
  const assetBlobCache = new Map<string, Promise<string | null>>();
  const moduleBlobCache = new Map<string, string>();
  const moduleGraphFetched = new Set<string>();
  const pendingHeaders = new Map<number, PendingHeader>();
  const activeBodies = new Map<number, ActiveBodyStream>();

  let nextId = 1;
  let tornDown = false;
  let virtualPath = "/";

  const registerBlob = (blob: Blob): string => {
    const url = URL.createObjectURL(blob);
    blobUrls.add(url);
    return url;
  };

  const revokeAllBlobs = () => {
    tornDown = true;
    for (const [id, p] of pendingHeaders) {
      if (p.signal && p.onAbort) p.signal.removeEventListener("abort", p.onAbort);
      p.reject(new DOMException("Aborted", "AbortError"));
      try { port.postMessage({ op: "abort", id }); } catch { /* closed */ }
    }
    pendingHeaders.clear();
    for (const [id, b] of activeBodies) {
      b.cleanup();
      try { b.controller.error(new Error("Sandbox closed")); } catch { /* closed */ }
      try { port.postMessage({ op: "abort", id }); } catch { /* closed */ }
    }
    activeBodies.clear();
    for (const url of blobUrls) {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    blobUrls.clear();
    assetBlobCache.clear();
    moduleBlobCache.clear();
    try { port.close(); } catch { /* ignore */ }
  };

  addEventListener("pagehide", revokeAllBlobs, { once: true });

  port.onmessage = (ev: MessageEvent) => {
    const data: unknown = ev?.data;
    if (!isPlainObject(data)) return;
    const id = data.id;
    if (typeof id !== "number") return;
    const op = data.op;

    if (op === "res") {
      const pending = pendingHeaders.get(id);
      if (!pending) return;
      pendingHeaders.delete(id);
      if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);

      const status = typeof data.status === "number" ? data.status : 502;
      const rawHeaders = isPlainObject(data.headers) ? data.headers : {};
      const headers = new Headers();
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (typeof v === "string") {
          try { headers.set(k, v); } catch { /* ignore invalid */ }
        }
      }
      if (status >= 200 && status < 300) {
        const mime = guessMime(pending.relPath, headers.get("content-type"));
        if (pending.relPath.toLowerCase().endsWith(".wasm")) headers.set("content-type", "application/wasm");
        else if (!headers.has("content-type")) headers.set("content-type", mime);
      }

      if (!data.hasBody || status === 204 || status === 304) {
        pending.resolve(new Response(null, { status, headers }));
        return;
      }

      let closed = false;
      const cleanup = () => {
        closed = true;
        activeBodies.delete(id);
        if (pending.signal && onBodyAbort) pending.signal.removeEventListener("abort", onBodyAbort);
      };
      const onBodyAbort = pending.signal
        ? () => {
            if (closed) return;
            const b = activeBodies.get(id);
            cleanup();
            try { port.postMessage({ op: "abort", id }); } catch { /* ignore */ }
            if (b) {
              try { b.controller.error(new DOMException("Aborted", "AbortError")); } catch { /* ignore */ }
            }
          }
        : null;
      if (pending.signal && onBodyAbort) {
        if (pending.signal.aborted) {
          try { port.postMessage({ op: "abort", id }); } catch { /* ignore */ }
          pending.reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        pending.signal.addEventListener("abort", onBodyAbort, { once: true });
      }

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          activeBodies.set(id, { controller, cleanup });
        },
        pull() {
          if (closed || tornDown) return;
          try { port.postMessage({ op: "pull", id, bytes: PULL_BYTES }); } catch { /* ignore */ }
        },
        cancel() {
          if (closed) return;
          cleanup();
          try { port.postMessage({ op: "abort", id }); } catch { /* ignore */ }
        },
      });

      pending.resolve(new Response(body, { status, headers }));
      return;
    }

    if (op === "chunk") {
      const body = activeBodies.get(id);
      if (!body) return;
      const buf = data.buf;
      if (!(buf instanceof ArrayBuffer)) return;
      try { port.postMessage({ op: "ack", id, bytes: buf.byteLength }); } catch { /* ignore */ }
      try { body.controller.enqueue(new Uint8Array(buf)); } catch { /* closed */ }
      return;
    }

    if (op === "end") {
      const body = activeBodies.get(id);
      if (!body) return;
      body.cleanup();
      try { body.controller.close(); } catch { /* closed */ }
      return;
    }

    if (op === "err") {
      const status = typeof data.status === "number" ? data.status : 502;
      const message = typeof data.message === "string" ? data.message : "Asset fetch failed";
      const pending = pendingHeaders.get(id);
      if (pending) {
        pendingHeaders.delete(id);
        if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
        pending.resolve(new Response(message, {
          status,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }));
        return;
      }
      const body = activeBodies.get(id);
      if (body) {
        body.cleanup();
        try { body.controller.error(new Error(message)); } catch { /* closed */ }
      }
    }
  };
  port.start();

  const portFetch = async (
    relPath: string,
    opts?: { method?: string; range?: { start: number; end?: number }; signal?: AbortSignal },
  ): Promise<Response> => {
    if (tornDown) throw new DOMException("Aborted", "AbortError");
    const method = (opts?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (opts?.signal?.aborted) throw new DOMException("Aborted", "AbortError");

    let range: { start: number; end: number } | undefined;
    if (opts?.range) {
      if (opts.range.end !== undefined) {
        range = { start: opts.range.start, end: opts.range.end };
      } else {
        // Resolve open-ended `bytes=start-` range using HEAD content-length.
        const head = await portFetch(relPath, { method: "HEAD", signal: opts.signal });
        const lenStr = head.headers.get("content-length");
        const total = lenStr && /^\d+$/.test(lenStr) ? Number(lenStr) : NaN;
        if (!Number.isSafeInteger(total) || total <= 0) return portFetch(relPath, { method, signal: opts.signal });
        if (opts.range.start >= total) {
          return new Response("Range not satisfiable", { status: 416, headers: { "content-range": `bytes */${total}` } });
        }
        range = { start: opts.range.start, end: total - 1 };
      }
    }

    const id = nextId++;
    return new Promise<Response>((resolve, reject) => {
      const onAbort = opts?.signal
        ? () => {
            pendingHeaders.delete(id);
            try { port.postMessage({ op: "abort", id }); } catch { /* ignore */ }
            reject(new DOMException("Aborted", "AbortError"));
          }
        : undefined;
      if (opts?.signal && onAbort) opts.signal.addEventListener("abort", onAbort, { once: true });
      pendingHeaders.set(id, { resolve, reject, relPath, signal: opts?.signal, onAbort });
      try {
        port.postMessage({
          op: "req",
          id,
          method,
          path: relPath,
          ...(range ? { range } : {}),
        });
      } catch (err) {
        pendingHeaders.delete(id);
        if (opts?.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    });
  };

  const fetchAssetBlobUrl = (relPath: string): Promise<string | null> => {
    const existing = assetBlobCache.get(relPath);
    if (existing) return existing;
    const p = (async () => {
      const res = await portFetch(relPath);
      if (!res.ok) { void res.body?.cancel().catch(() => {}); return null; }
      const buf = await res.arrayBuffer();
      const mime = guessMime(relPath, res.headers.get("content-type"));
      return registerBlob(new Blob([buf], { type: mime }));
    })();
    assetBlobCache.set(relPath, p);
    return p;
  };

  const rewriteCssText = async (css: string, baseRelPath: string, seen = new Set<string>()): Promise<string> => {
    const replacements = new Map<string, string>();
    const collect = new Set<string>();
    for (const m of css.matchAll(/url\(\s*(?:(["'])([^"']+)\1|([^)"'\s]+))\s*\)/gi)) {
      const raw = (m[2] ?? m[3] ?? "").trim();
      if (raw && !raw.startsWith("data:") && !raw.startsWith("blob:") && !raw.startsWith("#")) collect.add(raw);
    }
    for (const m of css.matchAll(/@import\s+(?:url\(\s*)?(["'])([^"']+)\1/gi)) {
      const raw = (m[2] ?? "").trim();
      if (raw && !raw.startsWith("data:") && !raw.startsWith("blob:")) collect.add(raw);
    }
    await Promise.all([...collect].map(async (raw) => {
      const resolved = resolveRelativePath(raw, baseRelPath);
      if (resolved === null) return;
      if (resolved.toLowerCase().endsWith(".css")) {
        if (seen.has(resolved)) return;
        seen.add(resolved);
        const cssUrl = await fetchCssBlobUrl(resolved, seen);
        if (cssUrl) replacements.set(raw, cssUrl);
        return;
      }
      const url = await fetchAssetBlobUrl(resolved);
      if (url) replacements.set(raw, url);
    }));

    let out = css.replace(/url\(\s*(?:(["'])([^"']+)\1|([^)"'\s]+))\s*\)/gi, (full, q: string | undefined, g2: string | undefined, g3: string | undefined) => {
      const raw = (g2 ?? g3 ?? "").trim();
      const rep = replacements.get(raw);
      return rep ? `url(${q ?? ""}${rep}${q ?? ""})` : full;
    });
    out = out.replace(/(@import\s+)(["'])([^"']+)\2/gi, (full, lead: string, q: string, raw: string) => {
      const rep = replacements.get(raw.trim());
      return rep ? `${lead}${q}${rep}${q}` : full;
    });
    return out;
  };

  const fetchCssBlobUrl = async (relPath: string, seen = new Set<string>()): Promise<string | null> => {
    const res = await portFetch(relPath);
    if (!res.ok) { void res.body?.cancel().catch(() => {}); return null; }
    const text = await res.text();
    const rewritten = await rewriteCssText(text, relPath, seen);
    return registerBlob(new Blob([rewritten], { type: "text/css; charset=utf-8" }));
  };

  const loadModuleGraph = async (
    entryPaths: string[],
    options?: { useImportMap?: boolean },
  ): Promise<Map<string, string>> => {
    const useImportMap = options?.useImportMap !== false;
    const newMappings = new Map<string, string>();
    const rawSources = new Map<string, string>();
    const queue = [...entryPaths];

    // Phase 1: discover & fetch all reachable modules.
    while (queue.length > 0) {
      const batch = queue.splice(0, 8);
      await Promise.all(batch.map(async (relPath) => {
        if (moduleBlobCache.has(relPath) || rawSources.has(relPath) || moduleGraphFetched.has(relPath)) return;
        moduleGraphFetched.add(relPath);
        const res = await portFetch(relPath);
        if (!res.ok) { void res.body?.cancel().catch(() => {}); return; }
        const src = await res.text();
        rawSources.set(relPath, src);
        const deps = new Set<string>();
        rewriteModuleSource(src, relPath, (d) => `${IMPORT_MAP_PREFIX}${d}`, deps);
        for (const d of deps) {
          if (!moduleBlobCache.has(d) && !rawSources.has(d) && !moduleGraphFetched.has(d)) queue.push(d);
        }
      }));
    }

    // Phase 2: rewrite sources and allocate blob URLs.
    if (useImportMap) {
      for (const [relPath, src] of rawSources) {
        const deps = new Set<string>();
        const rewritten = rewriteModuleSource(
          src,
          relPath,
          (d) => (rawSources.has(d) || moduleBlobCache.has(d) ? `${IMPORT_MAP_PREFIX}${d}` : `${VIRTUAL_ORIGIN}/${d}`),
          deps,
        );
        const blobUrl = registerBlob(new Blob([rewritten], { type: "text/javascript; charset=utf-8" }));
        moduleBlobCache.set(relPath, blobUrl);
        newMappings.set(`${IMPORT_MAP_PREFIX}${relPath}`, blobUrl);
      }
    } else {
      // Workers do not share the document importmap: rewrite deps directly to blob URLs.
      const order = [...rawSources.keys()].reverse();
      for (const relPath of order) {
        const deps = new Set<string>();
        const rewritten = rewriteModuleSource(
          rawSources.get(relPath)!,
          relPath,
          (d) => moduleBlobCache.get(d) ?? `${VIRTUAL_ORIGIN}/${d}`,
          deps,
        );
        const blobUrl = registerBlob(new Blob([rewritten], { type: "text/javascript; charset=utf-8" }));
        moduleBlobCache.set(relPath, blobUrl);
        newMappings.set(relPath, blobUrl);
      }
    }

    return newMappings;
  };

  const appendImportMap = (mappings: Map<string, string>) => {
    if (mappings.size === 0) return;
    const imports: Record<string, string> = {};
    for (const [k, v] of mappings) imports[k] = v;
    const el = document.createElement("script");
    el.type = "importmap";
    el.textContent = JSON.stringify({ imports });
    document.head.appendChild(el);
  };

  // Helper called by rewritten computed dynamic imports: import("./" + name)
  (globalThis as Record<string, unknown>).__vsTryImport = async (baseDir: string, spec: string) => {
    const resolved = resolveRelativePath(String(spec), baseDir);
    if (resolved === null) return import(String(spec));
    if (!moduleBlobCache.has(resolved)) {
      const added = await loadModuleGraph([resolved], { useImportMap: true });
      appendImportMap(added);
    }
    const url = moduleBlobCache.get(resolved);
    if (!url) throw new TypeError(`Failed to fetch dynamically imported module: ${spec}`);
    return import(url);
  };

  // ---- Install browser API shims ----
  const origFetch = window.fetch.bind(window);
  const origSetAttr = Element.prototype.setAttribute;
  const imgSrcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  const scriptSrcDesc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, "src");
  const linkHrefDesc = Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, "href");
  const sourceSrcDesc = Object.getOwnPropertyDescriptor(HTMLSourceElement.prototype, "src");
  const mediaSrcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");

  const getVirtualUrl = (input: unknown): { relPath: string; method?: string; range?: { start: number; end?: number }; signal?: AbortSignal } | null => {
    if (typeof input === "string") {
      const rel = resolveRelativePath(input, virtualPath.slice(1));
      return rel !== null ? { relPath: rel } : null;
    }
    if (input instanceof URL) {
      if (input.origin !== VIRTUAL_ORIGIN && input.origin !== location.origin) return null;
      const rel = normalizeVirtualPathname(input.pathname);
      return rel !== null ? { relPath: rel } : null;
    }
    if (typeof Request !== "undefined" && input instanceof Request) {
      const rel = resolveRelativePath(input.url, virtualPath.slice(1));
      if (rel === null) return null;
      return {
        relPath: rel,
        method: input.method,
        range: parseSimpleRangeHeader(input.headers.get("range")) ?? undefined,
        signal: input.signal,
      };
    }
    return null;
  };

  // 1. window.fetch
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const info = getVirtualUrl(input);
    if (!info) return origFetch(input, init);
    const hdrs = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const range = parseSimpleRangeHeader(hdrs.get("range")) ?? info.range;
    const method = init?.method ?? info.method ?? "GET";
    const signal = init?.signal ?? info.signal;
    return portFetch(info.relPath, { method, range, signal });
  };

  // 2. XMLHttpRequest
  const OrigXHR = window.XMLHttpRequest;
  if (typeof OrigXHR === "function") {
    const origOpen = OrigXHR.prototype.open;
    const origSend = OrigXHR.prototype.send;
    const origAbort = OrigXHR.prototype.abort;
    const origSetHeader = OrigXHR.prototype.setRequestHeader;
    const origOverrideMime = OrigXHR.prototype.overrideMimeType;
    const origGetHeader = OrigXHR.prototype.getResponseHeader;
    const origGetAllHeaders = OrigXHR.prototype.getAllResponseHeaders;

    type XhrState = {
      method: string;
      relPath: string;
      reqHeaders: Record<string, string>;
      overrideMime: string | null;
      abortCtrl: AbortController | null;
      readyState: number;
      status: number;
      statusText: string;
      resHeaders: Headers | null;
      response: unknown;
      responseText: string;
    };
    const xhrMap = new WeakMap<XMLHttpRequest, XhrState>();

    const defineXhrProp = (xhr: XMLHttpRequest, key: string, getter: () => unknown) => {
      Object.defineProperty(xhr, key, { configurable: true, get: getter });
    };

    OrigXHR.prototype.open = function open(method: string, url: string | URL, async?: boolean, username?: string | null, password?: string | null) {
      const rel = resolveRelativePath(String(url), virtualPath.slice(1));
      if (rel === null) {
        xhrMap.delete(this);
        return origOpen.call(this, method, url, async ?? true, username ?? null, password ?? null);
      }
      const state: XhrState = {
        method: String(method || "GET").toUpperCase(),
        relPath: rel,
        reqHeaders: {},
        overrideMime: null,
        abortCtrl: null,
        readyState: 1,
        status: 0,
        statusText: "",
        resHeaders: null,
        response: null,
        responseText: "",
      };
      xhrMap.set(this, state);
      defineXhrProp(this, "readyState", () => state.readyState);
      defineXhrProp(this, "status", () => state.status);
      defineXhrProp(this, "statusText", () => state.statusText);
      defineXhrProp(this, "response", () => state.response);
      defineXhrProp(this, "responseText", () => state.responseText);
      this.dispatchEvent(new Event("readystatechange"));
    };

    OrigXHR.prototype.setRequestHeader = function setRequestHeader(name: string, value: string) {
      const state = xhrMap.get(this);
      if (state) { state.reqHeaders[String(name).toLowerCase()] = String(value); return; }
      return origSetHeader.call(this, name, value);
    };

    OrigXHR.prototype.overrideMimeType = function overrideMimeType(mime: string) {
      const state = xhrMap.get(this);
      if (state) { state.overrideMime = String(mime); return; }
      return origOverrideMime.call(this, mime);
    };

    OrigXHR.prototype.getResponseHeader = function getResponseHeader(name: string) {
      const state = xhrMap.get(this);
      if (state) return state.resHeaders?.get(name) ?? null;
      return origGetHeader.call(this, name);
    };

    OrigXHR.prototype.getAllResponseHeaders = function getAllResponseHeaders() {
      const state = xhrMap.get(this);
      if (!state) return origGetAllHeaders.call(this);
      if (!state.resHeaders) return "";
      const lines: string[] = [];
      state.resHeaders.forEach((v, k) => lines.push(`${k}: ${v}`));
      return lines.join("\r\n");
    };

    OrigXHR.prototype.abort = function abort() {
      const state = xhrMap.get(this);
      if (!state) return origAbort.call(this);
      if (state.abortCtrl) state.abortCtrl.abort();
      state.readyState = 4;
      this.dispatchEvent(new ProgressEvent("abort"));
      this.dispatchEvent(new ProgressEvent("loadend"));
    };

    OrigXHR.prototype.send = function send(body?: Document | XMLHttpRequestBodyInit | null) {
      const state = xhrMap.get(this);
      if (!state) return origSend.call(this, body);
      const ctrl = new AbortController();
      state.abortCtrl = ctrl;
      const range = parseSimpleRangeHeader(state.reqHeaders["range"] ?? null) ?? undefined;
      void portFetch(state.relPath, { method: state.method, range, signal: ctrl.signal }).then(
        async (res) => {
          state.status = res.status;
          state.statusText = res.statusText;
          state.resHeaders = res.headers;
          state.readyState = 2;
          this.dispatchEvent(new Event("readystatechange"));

          const buf = await res.arrayBuffer();
          if (ctrl.signal.aborted) return;
          state.readyState = 3;
          this.dispatchEvent(new ProgressEvent("progress", { loaded: buf.byteLength, total: buf.byteLength, lengthComputable: true }));
          const rt = this.responseType;
          const mime = state.overrideMime ?? res.headers.get("content-type") ?? "application/octet-stream";
          if (rt === "arraybuffer") {
            state.response = buf;
          } else if (rt === "blob") {
            state.response = new Blob([buf], { type: mime });
          } else {
            const text = new TextDecoder().decode(buf);
            state.responseText = text;
            if (rt === "json") {
              try { state.response = JSON.parse(text); } catch { state.response = null; }
            } else if (rt === "document") {
              state.response = new DOMParser().parseFromString(text, mime.includes("xml") ? "application/xml" : "text/html");
            } else {
              state.response = text;
            }
          }
          state.readyState = 4;
          this.dispatchEvent(new Event("readystatechange"));
          this.dispatchEvent(new ProgressEvent("load", { loaded: buf.byteLength, total: buf.byteLength, lengthComputable: true }));
          this.dispatchEvent(new ProgressEvent("loadend", { loaded: buf.byteLength, total: buf.byteLength, lengthComputable: true }));
        },
        () => {
          if (ctrl.signal.aborted) return;
          state.readyState = 4;
          this.dispatchEvent(new Event("readystatechange"));
          this.dispatchEvent(new ProgressEvent("error"));
          this.dispatchEvent(new ProgressEvent("loadend"));
        },
      );
    };
  }

  // 3. Worker (classic via importScripts(blobUrl), module via import(blobUrl) — zero eval)
  const OrigWorker = window.Worker;
  if (typeof OrigWorker === "function") {
    const WrappedWorker = function Worker(url: string | URL, opts?: WorkerOptions) {
      const rel = resolveRelativePath(String(url), virtualPath.slice(1));
      if (rel === null) return new OrigWorker(url, opts);

      const isModule = opts?.type === "module";
      const bootSrc = isModule
        ? `const q = []; let ready = false;
           self.onmessage = async (e) => {
             if (!ready && e.data && e.data.__vsTryWorkerBoot === 1) {
               const u = e.data.url;
               self.onmessage = null;
               await import(u);
               ready = true;
               for (const item of q) self.dispatchEvent(new MessageEvent("message", { data: item.data, ports: item.ports }));
               q.length = 0;
               return;
             }
             if (!ready) q.push({ data: e.data, ports: e.ports });
           };`
        : `const q = []; let ready = false;
           self.onmessage = (e) => {
             if (!ready && e.data && e.data.__vsTryWorkerBoot === 1) {
               const u = e.data.url;
               self.onmessage = null;
               importScripts(u);
               ready = true;
               for (const item of q) self.dispatchEvent(new MessageEvent("message", { data: item.data, ports: item.ports }));
               q.length = 0;
               return;
             }
             if (!ready) q.push({ data: e.data, ports: e.ports });
           };`;
      const bootUrl = registerBlob(new Blob([bootSrc], { type: "text/javascript; charset=utf-8" }));
      const worker = new OrigWorker(bootUrl, opts);

      const loadPromise = isModule
        ? loadModuleGraph([rel], { useImportMap: false }).then(() => moduleBlobCache.get(rel) ?? null)
        : fetchAssetBlobUrl(rel);
      void loadPromise.then((scriptUrl) => {
        if (!scriptUrl) {
          worker.dispatchEvent(new ErrorEvent("error", { message: `Worker script not found: ${rel}` }));
          return;
        }
        worker.postMessage({ __vsTryWorkerBoot: 1, url: scriptUrl });
      });
      return worker;
    };
    WrappedWorker.prototype = OrigWorker.prototype;
    window.Worker = WrappedWorker as unknown as typeof Worker;
  }

  // 4. AudioWorklet.prototype.addModule (essential for Godot WebAudio worklets)
  if (typeof AudioWorklet !== "undefined" && AudioWorklet.prototype?.addModule) {
    const origAddModule = AudioWorklet.prototype.addModule;
    AudioWorklet.prototype.addModule = function addModule(moduleURL: string | URL, options?: WorkletOptions) {
      const rel = resolveRelativePath(String(moduleURL), virtualPath.slice(1));
      if (rel === null) return origAddModule.call(this, moduleURL, options);
      return portFetch(rel).then(async (res) => {
        if (!res.ok) {
          void res.body?.cancel().catch(() => {});
          throw new DOMException(`Failed to load worklet module (${res.status})`, "AbortError");
        }
        const buf = await res.arrayBuffer();
        const blobUrl = registerBlob(new Blob([buf], { type: "text/javascript; charset=utf-8" }));
        return origAddModule.call(this, blobUrl, options);
      });
    };
  }

  // 5. Audio constructor
  const OrigAudio = window.Audio;
  if (typeof OrigAudio === "function") {
    const WrappedAudio = function Audio(src?: string) {
      if (src === undefined) return new OrigAudio();
      const rel = resolveRelativePath(src, virtualPath.slice(1));
      if (rel === null) return new OrigAudio(src);
      const a = new OrigAudio();
      void fetchAssetBlobUrl(rel).then((u) => {
        if (u && mediaSrcDesc?.set) mediaSrcDesc.set.call(a, u);
      });
      return a;
    };
    WrappedAudio.prototype = OrigAudio.prototype;
    window.Audio = WrappedAudio as unknown as typeof Audio;
  }

  // Helper to apply a virtual asset URL to an element property.
  const applyElementAsset = (
    el: Element,
    prop: "src" | "href",
    raw: string,
    nativeSetter: (val: string) => void,
  ) => {
    const rel = resolveRelativePath(raw, virtualPath.slice(1));
    if (rel === null) { nativeSetter(raw); return; }

    if (el instanceof HTMLScriptElement && prop === "src") {
      if (el.type === "module") {
        void loadModuleGraph([rel], { useImportMap: true }).then((added) => {
          appendImportMap(added);
          const url = moduleBlobCache.get(rel);
          if (url) nativeSetter(url);
          else el.dispatchEvent(new Event("error"));
        });
      } else {
        void fetchAssetBlobUrl(rel).then((url) => {
          if (url) nativeSetter(url);
          else el.dispatchEvent(new Event("error"));
        });
      }
      return;
    }

    if (el instanceof HTMLLinkElement && prop === "href" && el.rel.toLowerCase().includes("stylesheet")) {
      void fetchCssBlobUrl(rel).then((url) => {
        if (url) nativeSetter(url);
        else el.dispatchEvent(new Event("error"));
      });
      return;
    }

    void fetchAssetBlobUrl(rel).then((url) => {
      if (url) nativeSetter(url);
      else el.dispatchEvent(new Event("error"));
    });
  };

  // 6. DOM asset setters (img/script/link/source/media)
  const patchSetter = (proto: object, prop: "src" | "href", desc: PropertyDescriptor | undefined) => {
    if (!desc?.set || !desc.configurable) return;
    const origSet = desc.set;
    Object.defineProperty(proto, prop, {
      ...desc,
      set(this: Element, val: unknown) {
        if (typeof val !== "string") { origSet.call(this, val); return; }
        applyElementAsset(this, prop, val, (next) => origSet.call(this, next));
      },
    });
  };
  patchSetter(HTMLImageElement.prototype, "src", imgSrcDesc);
  patchSetter(HTMLScriptElement.prototype, "src", scriptSrcDesc);
  patchSetter(HTMLLinkElement.prototype, "href", linkHrefDesc);
  patchSetter(HTMLSourceElement.prototype, "src", sourceSrcDesc);
  patchSetter(HTMLMediaElement.prototype, "src", mediaSrcDesc);

  Element.prototype.setAttribute = function setAttribute(name: string, value: string) {
    const low = String(name).toLowerCase();
    if (typeof value === "string" && (low === "src" || low === "href" || low === "poster")) {
      const rel = resolveRelativePath(value, virtualPath.slice(1));
      if (rel !== null) {
        if (this instanceof HTMLImageElement && low === "src" && imgSrcDesc?.set) {
          applyElementAsset(this, "src", value, (next) => imgSrcDesc.set!.call(this, next));
          return;
        }
        if (this instanceof HTMLScriptElement && low === "src" && scriptSrcDesc?.set) {
          applyElementAsset(this, "src", value, (next) => scriptSrcDesc.set!.call(this, next));
          return;
        }
        if (this instanceof HTMLLinkElement && low === "href" && linkHrefDesc?.set) {
          applyElementAsset(this, "href", value, (next) => linkHrefDesc.set!.call(this, next));
          return;
        }
        if (this instanceof HTMLSourceElement && low === "src" && sourceSrcDesc?.set) {
          applyElementAsset(this, "src", value, (next) => sourceSrcDesc.set!.call(this, next));
          return;
        }
        if (this instanceof HTMLMediaElement && low === "src" && mediaSrcDesc?.set) {
          applyElementAsset(this, "src", value, (next) => mediaSrcDesc.set!.call(this, next));
          return;
        }
        if (this instanceof HTMLVideoElement && low === "poster") {
          void fetchAssetBlobUrl(rel).then((u) => {
            if (u) origSetAttr.call(this, name, u);
          });
          return;
        }
      }
    }
    return origSetAttr.call(this, name, value);
  };

  // 7. Virtual history tracking (never mutates /try-sandbox pathname on the real URL bar)
  const updateVirtualPath = (url: unknown) => {
    if (typeof url !== "string") return;
    try {
      const u = new URL(url, VIRTUAL_ORIGIN + virtualPath);
      if (u.origin === VIRTUAL_ORIGIN) virtualPath = u.pathname + u.search + u.hash;
    } catch { /* ignore invalid */ }
  };
  const origPush = history.pushState.bind(history);
  const origReplace = history.replaceState.bind(history);
  history.pushState = (state: unknown, unused: string, url?: string | URL | null) => {
    if (url != null) updateVirtualPath(String(url));
    // Intentionally do not replace the shell URL with an arbitrary build path.
    origPush(state, unused);
  };
  history.replaceState = (state: unknown, unused: string, url?: string | URL | null) => {
    if (url != null) updateVirtualPath(String(url));
    origReplace(state, unused);
  };

  // 8. try-place + vsTrySave: 1 compatibility
  installTryPlaceCompat(() => virtualPath);

  const rewriteElementMedia = (root: ParentNode) => {
    for (const img of root.querySelectorAll<HTMLImageElement>("img[src]")) {
      const raw = img.getAttribute("src") ?? "";
      const rel = resolveRelativePath(raw, "");
      if (rel !== null) {
        img.removeAttribute("src");
        if (imgSrcDesc?.set) {
          void fetchAssetBlobUrl(rel).then((u) => { if (u) imgSrcDesc.set!.call(img, u); });
        }
      }
    }
    for (const el of root.querySelectorAll<HTMLSourceElement>("source[src]")) {
      const raw = el.getAttribute("src") ?? "";
      const rel = resolveRelativePath(raw, "");
      if (rel !== null) {
        el.removeAttribute("src");
        if (sourceSrcDesc?.set) {
          void fetchAssetBlobUrl(rel).then((u) => { if (u) sourceSrcDesc.set!.call(el, u); });
        }
      }
    }
    for (const el of root.querySelectorAll<HTMLMediaElement>("audio[src], video[src]")) {
      const raw = el.getAttribute("src") ?? "";
      const rel = resolveRelativePath(raw, "");
      if (rel !== null) {
        el.removeAttribute("src");
        if (mediaSrcDesc?.set) {
          void fetchAssetBlobUrl(rel).then((u) => { if (u) mediaSrcDesc.set!.call(el, u); });
        }
      }
    }
    for (const el of root.querySelectorAll<HTMLVideoElement>("video[poster]")) {
      const raw = el.getAttribute("poster") ?? "";
      const rel = resolveRelativePath(raw, "");
      if (rel !== null) {
        el.removeAttribute("poster");
        void fetchAssetBlobUrl(rel).then((u) => { if (u) origSetAttr.call(el, "poster", u); });
      }
    }
    for (const el of root.querySelectorAll<HTMLImageElement | HTMLSourceElement>("[srcset]")) {
      const srcset = el.getAttribute("srcset") ?? "";
      if (!srcset.trim()) continue;
      el.removeAttribute("srcset");
      const parts = srcset.split(",").map((p) => p.trim()).filter(Boolean);
      void Promise.all(parts.map(async (part) => {
        const m = /^(\S+)(\s+.*)?$/.exec(part);
        if (!m) return part;
        const rel = resolveRelativePath(m[1], "");
        if (rel === null) return part;
        const u = await fetchAssetBlobUrl(rel);
        return u ? `${u}${m[2] ?? ""}` : part;
      })).then((rewritten) => {
        origSetAttr.call(el, "srcset", rewritten.join(", "));
      });
    }
    for (const el of root.querySelectorAll<HTMLElement>("[style]")) {
      const style = el.getAttribute("style") ?? "";
      if (/url\(/i.test(style)) {
        el.removeAttribute("style");
        void rewriteCssText(style, "").then((next) => { origSetAttr.call(el, "style", next); });
      }
    }
  };

  const boot = async () => {
    const res = await portFetch("");
    if (!res.ok) {
      document.body.textContent = `Could not load build (${res.status})`;
      return;
    }
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, "text/html");

    // Copy html/title/meta attributes (skip meta CSP; HTTP CSP governs this document).
    for (const attr of doc.documentElement.attributes) {
      origSetAttr.call(document.documentElement, attr.name, attr.value);
    }
    if (doc.title) document.title = doc.title;

    const headScripts: HTMLScriptElement[] = [];
    const cssTasks: Promise<void>[] = [];
    for (const node of [...doc.head.childNodes]) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      if (tag === "meta") {
        if ((el.getAttribute("http-equiv") ?? "").toLowerCase() === "content-security-policy") continue;
        document.head.appendChild(document.importNode(el, true));
      } else if (tag === "style") {
        const text = el.textContent ?? "";
        const styleEl = document.createElement("style");
        styleEl.textContent = text;
        document.head.appendChild(styleEl);
        if (/url\(|@import/i.test(text)) {
          cssTasks.push(rewriteCssText(text, "").then((next) => { styleEl.textContent = next; }));
        }
      } else if (tag === "link") {
        const rel = (el.getAttribute("rel") ?? "").toLowerCase();
        const href = el.getAttribute("href") ?? "";
        if (rel.includes("stylesheet") && href) {
          const resolved = resolveRelativePath(href, "");
          if (resolved !== null) {
            const linkEl = document.createElement("link");
            linkEl.rel = "stylesheet";
            document.head.appendChild(linkEl);
            cssTasks.push(fetchCssBlobUrl(resolved).then(async (u) => {
              if (!u || !linkHrefDesc?.set) return;
              await new Promise<void>((resolve) => {
                linkEl.addEventListener("load", () => resolve(), { once: true });
                linkEl.addEventListener("error", () => resolve(), { once: true });
                linkHrefDesc.set!.call(linkEl, u);
              });
            }));
          }
        }
      } else if (tag === "script") {
        headScripts.push(el as HTMLScriptElement);
      }
    }

    // Collect body scripts and detach/rewrite virtual asset attrs BEFORE inserting into the live DOM
    // so the browser never fires blocked HTTP requests for unrewritten root-relative URLs.
    const bodyScripts = [...doc.body.querySelectorAll<HTMLScriptElement>("script")];
    for (const s of bodyScripts) s.remove();

    const importedNodes = [...doc.body.childNodes].map((n) => document.importNode(n, true));
    const staging = document.createDocumentFragment();
    for (const n of importedNodes) staging.appendChild(n);
    rewriteElementMedia(staging);

    for (const attr of doc.body.attributes) {
      origSetAttr.call(document.body, attr.name, attr.value);
    }
    document.body.innerHTML = "";
    document.body.appendChild(staging);

    const allScripts: Array<{ orig: HTMLScriptElement; inHead: boolean }> = [
      ...headScripts.map((orig) => ({ orig, inHead: true })),
      ...bodyScripts.map((orig) => ({ orig, inHead: false })),
    ];

    const copyDataScriptAttrs = (from: HTMLScriptElement, to: HTMLScriptElement) => {
      for (const attr of from.attributes) {
        const name = attr.name.toLowerCase();
        if (name === "src" || name === "integrity" || name === "crossorigin") continue;
        origSetAttr.call(to, attr.name, attr.value);
      }
    };

    const insertDataScript = (orig: HTMLScriptElement, inHead: boolean) => {
      const el = document.createElement("script");
      copyDataScriptAttrs(orig, el);
      el.textContent = orig.textContent ?? "";
      (inHead ? document.head : document.body).appendChild(el);
    };

    // Preserve non-executable data scripts (importmap, application/json, x-shader/*, etc.) with their original
    // type/attributes before executing any module or classic script.
    const executableScripts: HTMLScriptElement[] = [];
    for (const { orig, inHead } of allScripts) {
      const rawType = (orig.getAttribute("type") ?? "").trim();
      const lowerType = rawType.toLowerCase();
      if (lowerType === "module" || isJavaScriptScriptType(rawType)) {
        executableScripts.push(orig);
        continue;
      }
      // Inline importmaps must be in <head> before module graphs execute; data scripts stay in place without running as JS.
      insertDataScript(orig, lowerType === "importmap" ? true : inHead);
    }

    // Preload all <script type="module"> graphs and emit the importmap before any module executes.
    const moduleEntries: string[] = [];
    const inlineModules = new Map<HTMLScriptElement, string>();
    for (const s of executableScripts) {
      if ((s.type ?? "").toLowerCase() !== "module") continue;
      const src = s.getAttribute("src");
      if (src) {
        const rel = resolveRelativePath(src, "");
        if (rel !== null) moduleEntries.push(rel);
      } else {
        const code = s.textContent ?? "";
        const deps = new Set<string>();
        rewriteModuleSource(code, "index.html", (d) => `${IMPORT_MAP_PREFIX}${d}`, deps);
        for (const d of deps) moduleEntries.push(d);
        inlineModules.set(s, code);
      }
    }

    await Promise.all(cssTasks);

    if (moduleEntries.length > 0) {
      const mappings = await loadModuleGraph(moduleEntries, { useImportMap: true });
      appendImportMap(mappings);
    }

    // Execute scripts in document order.
    for (const orig of executableScripts) {
      if (tornDown) return;
      const isModule = (orig.type ?? "").toLowerCase() === "module";
      const src = orig.getAttribute("src");
      const el = document.createElement("script");
      if (isModule) el.type = "module";

      if (src) {
        const rel = resolveRelativePath(src, "");
        if (rel === null) continue;
        const blobUrl = isModule ? (moduleBlobCache.get(rel) ?? null) : await fetchAssetBlobUrl(rel);
        if (!blobUrl) continue;
        await new Promise<void>((resolve) => {
          el.onload = () => resolve();
          el.onerror = () => resolve();
          if (scriptSrcDesc?.set) scriptSrcDesc.set.call(el, blobUrl);
          else origSetAttr.call(el, "src", blobUrl);
          document.body.appendChild(el);
        });
      } else if (isModule) {
        const code = inlineModules.get(orig) ?? orig.textContent ?? "";
        const deps = new Set<string>();
        const rewritten = rewriteModuleSource(
          code,
          "index.html",
          (d) => (moduleBlobCache.has(d) ? `${IMPORT_MAP_PREFIX}${d}` : `${VIRTUAL_ORIGIN}/${d}`),
          deps,
        );
        const blobUrl = registerBlob(new Blob([rewritten], { type: "text/javascript; charset=utf-8" }));
        await new Promise<void>((resolve) => {
          el.onload = () => resolve();
          el.onerror = () => resolve();
          if (scriptSrcDesc?.set) scriptSrcDesc.set.call(el, blobUrl);
          else origSetAttr.call(el, "src", blobUrl);
          document.body.appendChild(el);
        });
      } else {
        const rawType = (orig.getAttribute("type") ?? "").trim();
        if (rawType) el.type = rawType;
        el.textContent = orig.textContent ?? "";
        document.body.appendChild(el);
      }
    }

    document.dispatchEvent(new Event("DOMContentLoaded"));
    window.dispatchEvent(new Event("load"));
  };

  void boot().catch(() => {
    if (!tornDown) document.body.textContent = "Couldn't start this build.";
  });
}

// Strict one-time initialization handshake (fail closed on non-opaque origins).
let initialized = false;
function onInitMessage(event: MessageEvent) {
  if (initialized) return;
  if (!isAllowedSandboxOrigin(getCurrentSelfOrigin())) return;
  if (event.source !== window.parent) return;
  const data: unknown = event.data;
  if (!isPlainObject(data) || data.vsTryRelayInit !== 1) return;
  if (!event.ports || event.ports.length !== 1) return;
  initialized = true;
  window.removeEventListener("message", onInitMessage);
  createSandboxRuntime(event.ports[0]);
}
if (typeof window !== "undefined" && isAllowedSandboxOrigin(getCurrentSelfOrigin())) {
  window.addEventListener("message", onInitMessage);
}
