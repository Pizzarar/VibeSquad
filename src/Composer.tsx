import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, useContext } from "react";
import { MockChatContext } from "./mockChat";
import { appendSaid, useDictation } from "./useDictation";
import type { PaseoAgent } from "./agentTypes";
import { stopAgent, usePaseo } from "./paseo";
import { vsListDirectory } from "./vsFiles";
import { DEMO } from "./demoFlag";
import { workspaceIdForAgent } from "./workspaceLogic";
import { addCtxSource, ctxGroupsFor, gitMenuItems, isCtxItem, laneMenuItems, useCtxSources, type CtxMenuItem } from "./contextSources";
import { getTeams, isHubLaneId, useTeams } from "./teams";
import { fetchChatContext, fetchGitContext, fetchTerminalContext, listTerminalNames } from "./contextFetch";
import type { DraftImageView } from "./imageDrafts";
import { formatSize, stageFiles, type useAttachments } from "./attachments";
import { isImeComposing, shouldComposerSubmit } from "./IdeaInbox";
import { SecretInputPopover } from "./SecretInputPopover";
import { ComposerMore } from "./ComposerMore";
import { BoringComposerBar, PLAIN_SECRET_TITLE } from "./BoringComposerBar";
import { useSkin } from "./useSkin";
import { UtilityIcon } from "./utilityIcons";
import type { useAgentConfig } from "./useAgentConfig";
import { composerKeyAction, usePref } from "./prefs";
import {
  filterListing,
  filterMentionEntries,
  isUrlMention,
  LIST_TIMEOUT_MS,
  mentionInsertText,
  mentionLabel,
  parentDirOf,
  urlMentions,
  resolveMentionEntries,
  type MentionEntry,
} from "./projectContext";
import { readableLeadTitle } from "./BoringAgentHeader";
import { composerSendTitle, describeQueueWait } from "./oneChatQueueReason";
import { oneChatFoldOn, setOneChatChip, setOneChatRecipient, useOneChatArmed } from "./oneChatPrefill";
import { draftIdeaInOneChat, focusAtEnd, IDEA_STUB } from "./prefillOverlordChat";
import { ONE_CHAT_VERB_COMMANDS, verbInfo } from "./oneChatVerbs";
import "./oneChat.css";

/** R4-7: in Normal mode the placeholder names the agent as the header does ("Main Game · Lead 75"), not the raw title. */
const composerTargetName = (agent: PaseoAgent): string =>
  (typeof document !== "undefined" && document.documentElement.getAttribute("data-vibe") === "boring" ? readableLeadTitle(agent) : null) ?? agent.title ?? "agent";

/** Concise target name for phone One Chat so the placeholder stays on one line on narrow viewports. */
const phoneTargetName = (agent: PaseoAgent): string => {
  const labels = (agent.labels ?? {}) as Record<string, string>;
  const laneKey = (labels.lane ?? labels.lead ?? "").trim();
  if (labels.role === "lead" && (isHubLaneId(laneKey) || /overlord/i.test(agent.title ?? ""))) return "Overlord";
  return readableLeadTitle(agent) ?? agent.title?.split("·")[0]?.trim() ?? "agent";
};


// ── Pure helpers (mirrored in test/ade-batch-f.test.mjs) ──────────────────────

export const FALLBACK_COMMANDS = ["/btw", "/compact", "/clear", "/help", "/model", "/mode", "/rewind"];
export const DEMO_MENTION_FILES = ["src/App.tsx", "src/Composer.tsx", "package.json", "README.md"];
const DEMO_ENTRIES: MentionEntry[] = [
  { path: "src", kind: "directory" },
  ...DEMO_MENTION_FILES.map((path) => ({ path, kind: "file" as const })),
];
export const FILE_ACCEPT =
  "image/*,.md,.txt,.log,.json,.ts,.tsx,.js,.mjs,.py,.rs,.css,.html,.yml,.yaml,.toml,.csv";

/** Slash token: `/word` at start of text or after whitespace, ending at the caret. */
export function slashToken(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)\/(\w*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  return { start: caret - m[2].length - 1, query: m[2] };
}

export function filterSlash(cmds: string[], query: string, max = 8): string[] {
  const q = query.toLowerCase();
  return cmds.filter((c) => c.replace(/^\//, "").toLowerCase().startsWith(q)).slice(0, max);
}

export type QueuedTurnItem = {
  id: string;
  text: string;
  createdAt: number;
  images?: Array<{ name: string; mimeType: string; blob: Blob }>;
  waitReason?: string;
  waitNext?: string;
  steerEffect?: string;
  deliveryBlocked?: boolean;
};

export function shouldQueueOnSend(agentStatus: string | undefined, forceImmediate = false): boolean {
  return agentStatus === "running" && !forceImmediate;
}

/** Rewrites a `/btw <msg>` draft into a non-derailing side-note prefix. */
export function formatBtwPrompt(text: string): string {
  const m = /^\s*\/btw(?:\s+([\s\S]*))?$/i.exec(text);
  if (!m) return text;
  const body = (m[1] ?? "").trim();
  if (!body) return text;
  return `[BTW side-note — answer briefly in 1-2 lines or note in SPEC.md without stopping or changing current task]: ${body}`;
}

/** Mention token: `@partial/path` at start or after whitespace, ending at the caret. */
export function mentionToken(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@([^\s]*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  return { start: caret - m[2].length - 1, query: m[2] };
}

export function replaceToken(text: string, start: number, caret: number, replacement: string) {
  const next = text.slice(0, start) + replacement + text.slice(caret);
  return { text: next, caret: start + replacement.length };
}

export function relativizePath(p: string, cwd: string): string {
  const norm = p.split("\\").join("/");
  const base = cwd.split("\\").join("/").replace(/\/$/, "");
  return base && norm.startsWith(base + "/") ? norm.slice(base.length + 1) : norm;
}

/** Step through history. idx -1 = original draft. Returns next idx (clamped). */
export function historyStep(len: number, idx: number, dir: "up" | "down"): number {
  if (dir === "up") return Math.min(idx + 1, len - 1);
  return Math.max(idx - 1, -1);
}

export function searchHistory(history: string[], query: string): string[] {
  const q = query.toLowerCase();
  return history.filter((h) => h.toLowerCase().includes(q)).slice(0, 8);
}

export function pushHistory(history: string[], prompt: string, max = 50): string[] {
  const t = prompt.trim();
  if (!t) return history;
  return [t, ...history.filter((h) => h !== t)].slice(0, max);
}

const HIST_KEY = (id: string) => `vs.composerHistory.${id}`;
const DEMO_HISTORY = ["Summarize the open pull requests", "Run the tests and report failures"];
function loadHistory(id: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(HIST_KEY(id)) ?? "[]");
    const arr = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
    return DEMO && !arr.length ? DEMO_HISTORY : arr;
  } catch {
    return DEMO ? DEMO_HISTORY : [];
  }
}
function saveHistory(id: string, h: string[]) {
  try {
    localStorage.setItem(HIST_KEY(id), JSON.stringify(h));
  } catch {
    /* ignore */
  }
}

const listingCache = new Map<string, Promise<MentionEntry[]>>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any

const MENU_STYLE: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  maxHeight: 180,
  overflowY: "auto",
  border: "1px solid var(--border, #444)",
  borderRadius: 6,
  padding: 4,
  fontSize: 13,
};

type ImgDraft = {
  images: DraftImageView[];
  add: (files: Array<File | Blob>) => void;
  remove: (id: string) => void;
  clear: () => void;
};

type ComposerProps = {
  agent: PaseoAgent;
  draft: string;
  setDraft: (v: string) => void;
  busy: boolean;
  isBs: boolean;
  inboxParking: boolean;
  lastSteered: string | null;
  imgs: ImgDraft;
  atts: ReturnType<typeof useAttachments>;
  onSend: () => void;
  onInterrupt: () => void;
  onParkToInbox: (text: string, fromComposer: boolean) => void;
  queuedItems?: QueuedTurnItem[];
  onSendQueuedNow?: () => void;
  onCancelQueued?: () => void;
  /** B16: Normal mode only. When set, the two-row composer bar replaces ComposerMore. */
  boringConfig?: ReturnType<typeof useAgentConfig>;
  compactOverlordChat?: boolean;
  /** Recipient name for the compact chat's placeholder and label when it is not the Overlord. */
  compactTarget?: string;
  /** One Chat: a provider switch is running, so Send and interrupt are off until it settles. */
  switching?: boolean;
  /** One Chat: why a provider switch cannot start now (shown beside the provider controls). */
  switchBlocked?: string | null;
  /** One Chat: why Send is off while a provider switch is staged. */
  sendBlocked?: string | null;
  phoneChat?: boolean;
  prompts?: ReactNode;
  /** Conference B2: set only on the Squad's RiffBot; opens the "Ask a second model" modal. */
  onAskSecondModel?: () => void;
};

export function Composer({
  agent,
  draft,
  setDraft,
  busy,
  isBs,
  inboxParking,
  lastSteered,
  imgs,
  atts,
  onSend,
  onInterrupt,
  onParkToInbox,
  queuedItems,
  onSendQueuedNow,
  onCancelQueued,
  boringConfig,
  compactOverlordChat,
  compactTarget,
  switching = false,
  switchBlocked,
  sendBlocked,
  phoneChat,
  prompts,
  onAskSecondModel,
}: ComposerProps) {
  // Classic is the default shell (readShell) and has no docked One Chat, so an empty Park drafts `/idea ` in this composer; shell v2 drafts it in One Chat.
  const parkEmpty = !draft.trim();
  const parkBusy = inboxParking;
  const parkTitle = parkBusy ? "Parking\u2026" : parkEmpty ? "Draft an idea (starts /idea)" : "Park composer draft (1 or multiple newline-separated ideas) straight into Idea Inbox (0 tokens)";
  const parkAria = parkEmpty ? "Park: draft an idea" : "Park in Inbox";
  const parkDraft = () => {
    if (parkBusy) return;
    if (!parkEmpty) { onParkToInbox(draft, true); return; }
    // Look live (the 400ms poll can lag a click); the hook only keeps the button state fresh.
    if (isBs && draftIdeaInOneChat(true)) return;
    setDraft(IDEA_STUB);
    setCaret(IDEA_STUB.length);
    // Wait for React to commit the draft into the box, else the caret lands on the stale empty value.
    const t0 = Date.now();
    const startActive = document.activeElement; // the Park button itself; focus moved elsewhere since = not ours
    const place = () => {
      const ta = taRef.current; // re-read: the box can remount
      if (!ta) return;
      if (ta.value.length < IDEA_STUB.length) { if (Date.now() - t0 < 500) requestAnimationFrame(place); return; }
      if (document.activeElement && document.activeElement !== document.body && document.activeElement !== ta && document.activeElement !== startActive) return;
      focusAtEnd(ta, IDEA_STUB.length);
    };
    requestAnimationFrame(place);
  };
  const plainWords = useSkin();
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [cmds, setCmds] = useState<string[]>(FALLBACK_COMMANDS);
  const [files, setFiles] = useState<MentionEntry[]>(DEMO ? DEMO_ENTRIES : []);
  const [listFailed, setListFailed] = useState(false);
  const [sel, setSel] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [history, setHistory] = useState<string[]>(() => loadHistory(agent.id));
  const [histIdx, setHistIdx] = useState(-1);
  const origDraft = useRef("");
  const { agents, workspaces } = usePaseo();
  useTeams();
  const mock = useContext(MockChatContext);
  const draftNow = useRef(draft);
  draftNow.current = draft;
  const dictation = useDictation(said => { setDraft(appendSaid(draftNow.current, said)); taRef.current?.focus(); }, atts.setNotice);
  const foldOn = compactOverlordChat && oneChatFoldOn("f0");
  const armedNow = useOneChatArmed();
  const armedTo = compactOverlordChat && armedNow.recipient && armedNow.recipient !== agent.id ? agents.get(armedNow.recipient) : undefined;
  const armedName = armedTo ? composerTargetName(armedTo) : "an agent that is no longer running";
  /** One Chat: where the next send goes when it is not this chat's own agent. */
  const armed = !foldOn ? null
    : armedNow.chip ? { label: armedNow.chip.label, tone: armedNow.chip.tone ?? "neutral", field: armedNow.chip.label, placeholder: "Type your reply" }
    : armedNow.recipient && armedNow.recipient !== agent.id ? { label: `To: ${armedName}`, tone: "neutral", field: `Message ${armedName}`, placeholder: `Message ${armedName}` }
    : null;
  // One Chat grows with its draft up to ~6 lines (F13), then scrolls; an empty draft goes back to one line.
  const prevDraftLenRef = useRef(0);
  const lastTaHeightRef = useRef("");
  const lastTaOverflowRef = useRef("");
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    if (!foldOn) {
      if (lastTaHeightRef.current) { ta.style.height = ""; lastTaHeightRef.current = ""; }
      if (lastTaOverflowRef.current) { ta.style.overflowY = ""; lastTaOverflowRef.current = ""; }
      prevDraftLenRef.current = draft.length;
      return;
    } // flag off: no inline sizing
    const cap = 134;
    const prevLen = prevDraftLenRef.current;
    prevDraftLenRef.current = draft.length;
    if (!draft) {
      // Empty draft: go back to CSS min-height without forcing a scrollHeight layout pass.
      if (lastTaHeightRef.current) { ta.style.height = ""; lastTaHeightRef.current = ""; }
      if (lastTaOverflowRef.current !== "hidden") { ta.style.overflowY = "hidden"; lastTaOverflowRef.current = "hidden"; }
      return;
    }
    // Only reset height="auto" when shrinking (or first non-empty write); when growing, scrollHeight already exceeds clientHeight once wrapped.
    if (draft.length < prevLen || prevLen === 0) {
      const minH = parseFloat(getComputedStyle(ta).minHeight) || 40;
      ta.style.height = "auto";
      const sh = ta.scrollHeight + 2;
      const nextH = `${Math.min(Math.max(sh, minH), cap)}px`;
      const nextOverflow = sh > cap ? "auto" : "hidden";
      if (lastTaHeightRef.current !== nextH) { ta.style.height = nextH; lastTaHeightRef.current = nextH; }
      else ta.style.height = nextH;
      if (lastTaOverflowRef.current !== nextOverflow) { ta.style.overflowY = nextOverflow; lastTaOverflowRef.current = nextOverflow; }
      return;
    }
    const sh = ta.scrollHeight + 2;
    const curPx = parseFloat(lastTaHeightRef.current) || 0;
    if (sh > curPx) {
      const minH = curPx || parseFloat(getComputedStyle(ta).minHeight) || 40;
      const nextH = `${Math.min(Math.max(sh, minH), cap)}px`;
      const nextOverflow = sh > cap ? "auto" : "hidden";
      if (lastTaHeightRef.current !== nextH) { ta.style.height = nextH; lastTaHeightRef.current = nextH; }
      if (lastTaOverflowRef.current !== nextOverflow) { ta.style.overflowY = nextOverflow; lastTaOverflowRef.current = nextOverflow; }
    }
  }, [draft, compactOverlordChat, foldOn]);
  const disarm = () => { setOneChatChip(null); setOneChatRecipient(null); taRef.current?.focus(); };
  const slashMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (compactOverlordChat) slashMenuRef.current?.children[sel]?.scrollIntoView({ block: "nearest" });
  }, [sel, compactOverlordChat]);
  const ctx = useCtxSources(agent.id);
  const [terms, setTerms] = useState<Array<{ id: string; name: string }>>([]);
  const [ctxStatus, setCtxStatus] = useState<{ tone: "busy" | "fail"; text: string } | null>(null);
  const [searching, setSearching] = useState(false);
  const [hq, setHq] = useState("");
  const [secretOpen, setSecretOpen] = useState(false);

  const slash = dismissed ? null : slashToken(draft, caret);
  const mention = dismissed || slash ? null : mentionToken(draft, caret);
  // One Chat's own verbs come first, and only where they would run: at the start of the message.
  const slashItems = !slash ? [] : foldOn
    ? filterSlash([...(draft.slice(0, slash.start).trim() ? [] : ONE_CHAT_VERB_COMMANDS), ...cmds], slash.query, Infinity)
    : filterSlash(cmds, slash.query);
  const urlItem: MentionEntry | null = mention && isUrlMention(mention.query) ? { path: mention.query, kind: "file" } : null;
  const mentionItems: MentionEntry[] = urlItem ? [urlItem] : mention ? filterMentionEntries(files, mention.query) : [];
  const urlChips = urlMentions(draft);
  const ctxGroups = mention && !urlItem ? ctxGroupsFor(mention.query) : [];
  const myLabels = (agent.labels ?? {}) as Record<string, string>;
  const lane = myLabels.lane;
  const mySquad = getTeams().find((t) => t.id === myLabels.team);
  const laneEntries: MentionEntry[] = mention && !urlItem && mySquad
    ? laneMenuItems(mySquad.lanes ?? [], mention.query).slice(0, 6).map((l) => ({ path: l.handle.slice(1), kind: "file" as const }))
    : [];
  const ctxItems: CtxMenuItem[] = [
    ...(ctxGroups.includes("git") ? gitMenuItems() : []),
    ...(ctxGroups.includes("terminal")
      ? terms.map((t): CtxMenuItem => ({ ctx: true, kind: "terminal", label: `@terminal ${t.name}`, hint: "last 200 lines", arg: t.id }))
      : []),
    ...(ctxGroups.includes("chat") && lane
      ? [...agents.values()]
          .filter((a) => {
            const l = (a.labels ?? {}) as Record<string, string>;
            return a.id !== agent.id && !a.archivedAt && l.lane === lane && l.team === myLabels.team;
          })
          .slice(0, 8)
          .map((a): CtxMenuItem => ({ ctx: true, kind: "chat", label: `@chat ${a.title || a.id.slice(0, 8)}`, hint: "last turns", arg: a.id }))
      : []),
  ];
  const menuItems: Array<MentionEntry | CtxMenuItem> = [...ctxItems, ...laneEntries, ...mentionItems];
  const histItems = searching ? searchHistory(history, hq) : [];

  useEffect(() => {
    setHistory(loadHistory(agent.id));
    setHistIdx(-1);
    setCmds(FALLBACK_COMMANDS); // the runner has no slash-command listing route; the static list is the menu
  }, [agent.id, agent.status]);

  const mq = mention && !isUrlMention(mention.query) ? mention.query : undefined;
  useEffect(() => {
    if (mq === undefined) return;
    if (DEMO) {
      setFiles(DEMO_ENTRIES);
      return;
    }
    let cancelled = false;
    const toEntry = (e: { path?: string; kind?: string } | string): MentionEntry =>
      typeof e === "string"
        ? { path: e.replace(/\/+$/, ""), kind: e.endsWith("/") ? "directory" : "file" }
        : { path: e.path ?? "", kind: e.kind === "directory" ? "directory" : "file" };
    const cwd = agent.cwd ?? "";
    // Fuzzy suggestions can take 15s+ on a big repo with a busy daemon, so list the query's parent
    // folder in parallel (cached per folder) and use it when suggestions miss the deadline.
    const dir = parentDirOf(mq);
    const key = `${cwd}\n${dir}`;
    let listing = listingCache.get(key);
    if (!listing) {
      listing = vsListDirectory(cwd, dir).then((r) => r.entries.map(toEntry));
      listingCache.set(key, listing);
      listing.catch(() => listingCache.delete(key));
      setTimeout(() => listingCache.delete(key), 30_000);
    }
    // No fuzzy-suggest route on the VS server: the parent folder listing (filtered by the query) is the whole menu.
    const suggest = Promise.resolve([] as MentionEntry[]);
    (async () => {
      // Time-boxed: a slow or hung listing shows "couldn't list" instead of freezing the menu.
      const r = await resolveMentionEntries(suggest, listing!, LIST_TIMEOUT_MS, () => listingCache.delete(key));
      if (cancelled) return;
      const value = r.fromListing ? filterListing(r.value, mq) : r.value;
      const failed = r.failed;
      setListFailed(failed);
      setFiles(value.map((e) => ({ ...e, path: relativizePath(e.path, cwd) })));
    })();
    return () => {
      cancelled = true;
    };
  }, [mq, agent.cwd]);

  const termsWanted = ctxGroups.includes("terminal");
  const workspaceId = workspaceIdForAgent(agent, workspaces);
  const agentIdRef = useRef(agent.id);
  agentIdRef.current = agent.id;
  // Another agent or workspace: drop the old terminal list and any status line.
  useEffect(() => {
    setTerms([]);
    setCtxStatus(null);
  }, [agent.id, workspaceId]);
  useEffect(() => {
    if (!termsWanted) {
      // Leaving @terminal clears its "No terminals" / failure line (a busy fetch line belongs to pickCtx).
      setCtxStatus((s) => (s?.tone === "fail" ? null : s));
      return;
    }
    let cancelled = false;
    listTerminalNames(agent.cwd ?? "", workspaceId).then(
      (t) => !cancelled && (setTerms(t), setCtxStatus(t.length ? null : { tone: "fail", text: "No terminals open for this workspace" })),
      (e) => !cancelled && setCtxStatus({ tone: "fail", text: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [termsWanted, agent.id, agent.cwd, workspaceId]);

  const insertAt = (start: number, replacement: string) => {
    const r = replaceToken(draft, start, caret, replacement);
    setDraft(r.text);
    setCaret(r.caret);
    setSel(0);
    requestAnimationFrame(() => {
      taRef.current?.focus();
      taRef.current?.setSelectionRange(r.caret, r.caret);
    });
  };
  const pickSlash = (c: string) => slash && insertAt(slash.start, `${c} `);
  const pickMention = (e: MentionEntry) => mention && insertAt(mention.start, mentionInsertText(e));
  const pickCtx = async (it: CtxMenuItem) => {
    if (!mention) return;
    insertAt(mention.start, "");
    const forAgent = agent.id;
    const live = () => agentIdRef.current === forAgent;
    setCtxStatus({ tone: "busy", text: `Fetching ${it.label.replace(/^@/, "")}…` });
    try {
      const src =
        it.kind === "terminal"
          ? await fetchTerminalContext({ id: it.arg!, name: it.label.replace(/^@terminal /, "") })
          : it.kind === "chat"
            ? await fetchChatContext(it.arg!, it.label.replace(/^@chat /, ""))
            : await fetchGitContext(agent.cwd ?? "", it.kind as "git" | "git-base");
      // A slow fetch that lands after switching agents must not add a pill to the new one.
      if (!live()) return addCtxSource(forAgent, src);
      ctx.add(src);
      setCtxStatus(null);
    } catch (e) {
      if (live()) setCtxStatus({ tone: "fail", text: `Couldn't add ${it.label}: ${e instanceof Error ? e.message : String(e)}` });
    }
  };

  const addFiles = (all: File[]) => {
    if (all.length) void stageFiles(all, imgs, atts).then((note) => atts.setNotice(note));
  };

  const sendOff = switching || !!sendBlocked;
  const interrupt = () => { if (!sendOff) onInterrupt(); };
  const send = () => {
    if (sendOff) return;
    if (draft.trim()) {
      const h = pushHistory(history, draft);
      setHistory(h);
      saveHistory(agent.id, h);
    }
    setHistIdx(-1);
    onSend();
  };

  const onPaste = (e: React.ClipboardEvent) => {
    const fl = Array.from(e.clipboardData?.items ?? [])
      .filter((i) => i.kind === "file")
      .map((i) => i.getAsFile())
      .filter((f): f is File => !!f);
    if (fl.length) {
      e.preventDefault();
      addFiles(fl);
    }
  };

  const [sendKey] = usePref("chat.sendKey");
  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const menu: Array<string | MentionEntry | CtxMenuItem> = slash ? slashItems : mention ? menuItems : [];
    if (menu.length && !isImeComposing(e)) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setSel((i) => (e.key === "ArrowDown" ? (i + 1) % menu.length : (i - 1 + menu.length) % menu.length));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const item = menu[Math.min(sel, menu.length - 1)];
        if (slash) pickSlash(item as string);
        else if (isCtxItem(item)) void pickCtx(item);
        else pickMention(item as MentionEntry);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissed(true);
        return;
      }
    }
    if (armed && e.key === "Escape" && !isImeComposing(e)) {
      e.preventDefault();
      e.stopPropagation(); // the chip took this Esc, not the page
      disarm();
      return;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "r" && !e.metaKey) {
      e.preventDefault();
      setSearching(true);
      setHq("");
      return;
    }
    const t = e.currentTarget;
    if (e.key === "ArrowUp" && history.length && (draft === "" || (histIdx >= 0 && t.selectionStart === 0))) {
      e.preventDefault();
      if (histIdx < 0) origDraft.current = draft;
      const n = historyStep(history.length, histIdx, "up");
      setHistIdx(n);
      setDraft(history[n]);
      return;
    }
    if (e.key === "ArrowDown" && histIdx >= 0) {
      e.preventDefault();
      const n = historyStep(history.length, histIdx, "down");
      setHistIdx(n);
      setDraft(n < 0 ? origDraft.current : history[n]);
      return;
    }
    if (sendKey === "ctrl-enter" && e.key === "Enter" && !isImeComposing(e)) {
      // Settings › Chat › Send key = Ctrl+Enter: plain Enter is a new line, Ctrl+Shift+Enter interrupts.
      const action = composerKeyAction(e, sendKey);
      if (action === "newline") return;
      e.preventDefault();
      if (action === "interrupt") interrupt();
      else if (!e.repeat && !busy) send();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !isImeComposing(e)) {
      e.preventDefault();
      interrupt();
      return;
    }
    if (shouldComposerSubmit(e)) {
      e.preventDefault();
      if (e.repeat || busy) return;
      send();
    }
  };

  const running = agent.status === "running";
  const targetName = composerTargetName(agent);
  const queueWait = describeQueueWait(agent, queuedItems, { targetName });
  const sendTitle = composerSendTitle(agent, queuedItems, { targetName });
  const draftEmpty = !draft.trim() && !imgs.images.length && !atts.items.length && !ctx.items.length;
  const interruptTitle = `Interrupt current turn and send (${sendKey === "ctrl-enter" ? "Ctrl+Shift+Enter" : "Ctrl+Enter"})`;
  const stop = () => stopAgent(agent.id).catch((e) => atts.setNotice(`Couldn't stop: ${e instanceof Error ? e.message : String(e)}`));
  // One Chat puts them before the model so Send always shares the model's line; the classic row keeps them after Send.
  const turnButtons = running && !(compactOverlordChat && switching) && (
    <>
      <button
        type="button"
        className="btn ghost composer-stop-btn"
        title="Stop the current turn (keeps the agent)"
        aria-label="Stop"
        data-testid="composer-stop-btn"
        onClick={stop}
      >
        ■
      </button>
      <button
        type="button"
        className="btn warn composer-interrupt-btn"
        disabled={busy || draftEmpty || (compactOverlordChat && sendOff)}
        title={interruptTitle}
        aria-label={compactOverlordChat ? "Interrupt & send" : undefined}
        data-testid="composer-interrupt-btn"
        onClick={onInterrupt}
      >
        {compactOverlordChat ? (
          <>
            {/* Normal mode hides .emoji-glyph, so the icon-only button draws its own bolt. */}
            <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M9.5 1 3 9h4l-1 6 7-8.5H8.6z" /></svg>
            <span className="composer-interrupt-label">Interrupt &amp; send</span>
          </>
        ) : <><span className="emoji-glyph">⚡ </span>Interrupt &amp; send</>}
      </button>
    </>
  );

  return (
    <footer
      className={`composer ${dragOver ? "drag-over composer-drop-active" : ""}`}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        addFiles(Array.from(e.dataTransfer?.files ?? []));
      }}
    >
      {imgs.images.length > 0 && (
        <div className="composer-images composer-thumbs">
          {imgs.images.map((im) => (
            <div key={im.id} className="composer-thumb" title={im.name}>
              <img src={im.url} alt={im.name} />
              <span className="thumb-name">{im.name}</span>
              <button
                className="thumb-x composer-thumb-remove"
                aria-label={`Remove ${im.name}`}
                onClick={() => imgs.remove(im.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      {queuedItems && queuedItems.length > 0 && queueWait && (
        <div className="chip composer-queued-banner" data-testid="composer-queued-banner">
          <div className="one-chat-queue-top">
            <span className="composer-queued-text">
              Queued ({queuedItems.length}): {queuedItems[0].text.slice(0, 80)}{queuedItems[0].text.length > 80 ? "…" : ""}
            </span>
            {(onSendQueuedNow || onCancelQueued) && (
              <div className="one-chat-queue-actions">
                {onSendQueuedNow && (
                  <button
                    type="button"
                    className="btn small ok composer-send-now-btn"
                    data-testid="composer-send-now-btn"
                    title={queueWait.steerEffect}
                    onClick={onSendQueuedNow}
                  >
                    Send this now
                  </button>
                )}
                {onCancelQueued && (
                  <button
                    type="button"
                    className="btn ghost small composer-queued-cancel-btn"
                    data-testid="composer-queued-cancel-btn"
                    title="Remove queued message and restore to draft"
                    onClick={() => onCancelQueued()}
                  >
                    ✕
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="one-chat-queue-meta" data-testid="composer-queue-wait">
            <span className="one-chat-queue-why" data-testid="composer-queue-why">{queueWait.why}</span>
            <span className="one-chat-queue-next" data-testid="composer-queue-next">{queueWait.next}</span>
            {onSendQueuedNow && (
              <span className="one-chat-queue-steer" data-testid="composer-queue-steer">
                Send this now: {queueWait.steerEffect}
              </span>
            )}
          </div>
        </div>
      )}
      {lastSteered && (
        <div className="chip steered-chip" data-testid="steered-chip">
          steered
        </div>
      )}
      {atts.notice && (
        <div className="chip warn" data-testid="composer-file-notice">
          {atts.notice}
          <button className="thumb-x" aria-label="Dismiss" onClick={() => atts.setNotice(null)}>
            ✕
          </button>
        </div>
      )}
      {atts.items.length > 0 && (
        <div className="composer-files">
          {atts.items.map((f) => (
            <span key={f.id} className="chip file-chip" data-testid="composer-file-chip" title={f.name}>
              📄 <span className="file-chip-name">{f.name}</span> <span className="file-chip-size">{formatSize(f.size)}</span>{" "}
              <button className="thumb-x" aria-label={`Remove ${f.name}`} onClick={() => atts.remove(f.id)}>
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      {slashItems.length > 0 && (
        <div ref={slashMenuRef} className="composer-menu" style={MENU_STYLE} data-testid="composer-slash-menu" role="listbox">
          {slashItems.map((c, i) => (
            <div
              key={c}
              role="option"
              aria-selected={i === sel}
              className={`composer-menu-item ${i === sel ? "active" : ""}`}
              style={i === sel ? { background: "rgba(127,127,127,.25)", cursor: "pointer" } : { cursor: "pointer" }}
              data-testid="composer-slash-item"
              onMouseDown={(e) => {
                e.preventDefault();
                pickSlash(c);
              }}
            >
              {c}
              {foldOn && verbInfo(c) && (
                <span className="one-chat-verb-hint"> {verbInfo(c)!.usage} <span>{verbInfo(c)!.hint}</span></span>
              )}
            </div>
          ))}
        </div>
      )}
      {urlChips.length > 0 && (
        <div className="composer-files">
          {urlChips.map((u) => (
            <span key={u} className="chip file-chip link-chip" data-testid="composer-url-chip" title="Sent as-is; VibeSquad doesn't fetch it">
              🔗 <span className="file-chip-name">{u}</span>
            </span>
          ))}
        </div>
      )}
      {ctx.items.length > 0 && (
        <div className="composer-files">
          {ctx.items.map((c) => (
            <span key={c.id} className="chip file-chip link-chip" data-testid="composer-ctx-chip" title={`${c.label}, ${c.text.length} characters, appended on send`}>
              {c.kind === "terminal" ? "⌨" : c.kind === "chat" ? "💬" : "±"} <span className="file-chip-name">{c.label}</span>{" "}
              <button className="thumb-x" aria-label={`Remove ${c.label}`} onClick={() => ctx.remove(c.id)}>
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      {ctxStatus && (
        <div className={`chip ${ctxStatus.tone === "fail" ? "warn" : ""}`} data-testid="composer-ctx-status">
          {ctxStatus.text}
        </div>
      )}
      {mention && !mentionItems.length && !ctxItems.length && listFailed && (
        <div className="composer-menu muted small" style={MENU_STYLE} data-testid="composer-mention-failed">
          Couldn't list files here. Type the path and it is sent as written.
        </div>
      )}
      {menuItems.length > 0 && (
        <div className="composer-menu" style={MENU_STYLE} data-testid="composer-mention-menu" role="listbox">
          {menuItems.map((f, i) =>
            isCtxItem(f) ? (
              <div
                key={`ctx:${f.kind}:${f.arg ?? f.label}`}
                role="option"
                aria-selected={i === sel}
                className={`composer-menu-item ${i === sel ? "active" : ""}`}
                style={i === sel ? { background: "rgba(127,127,127,.25)", cursor: "pointer" } : { cursor: "pointer" }}
                data-testid="composer-ctx-item"
                onMouseDown={(e) => {
                  e.preventDefault();
                  void pickCtx(f);
                }}
              >
                {f.label} <span className="muted small">{f.hint}</span>
              </div>
            ) : (
            <div
              key={`${f.kind}:${f.path}`}
              role="option"
              aria-selected={i === sel}
              className={`composer-menu-item ${i === sel ? "active" : ""}`}
              style={i === sel ? { background: "rgba(127,127,127,.25)", cursor: "pointer" } : { cursor: "pointer" }}
              data-testid={f.kind === "directory" ? "composer-mention-folder" : "composer-mention-item"}
              onMouseDown={(e) => {
                e.preventDefault();
                pickMention(f);
              }}
            >
              {f === urlItem ? `🔗 ${f.path}` : mentionLabel(f)}
            </div>
            ),
          )}
        </div>
      )}
      {searching && (
        <div className="composer-menu composer-history-search" style={MENU_STYLE} data-testid="composer-history-search">
          <input
            autoFocus
            value={hq}
            placeholder="reverse-i-search…"
            onChange={(e) => setHq(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setSearching(false);
                taRef.current?.focus();
              } else if (e.key === "Enter" && histItems[0]) {
                e.preventDefault();
                setDraft(histItems[0]);
                setSearching(false);
                taRef.current?.focus();
              }
            }}
          />
          {histItems.map((h) => (
            <div
              key={h}
              className="composer-menu-item"
              style={{ cursor: "pointer" }}
              onMouseDown={(e) => {
                e.preventDefault();
                setDraft(h);
                setSearching(false);
                taRef.current?.focus();
              }}
            >
              {h}
            </div>
          ))}
        </div>
      )}
      {secretOpen && (
        <SecretInputPopover
          onClose={() => {
            setSecretOpen(false);
            taRef.current?.focus();
          }}
          onInsert={(token) => {
            const next = draft && !/\s$/.test(draft) ? `${draft} ${token}` : `${draft}${token}`;
            setDraft(next);
            setCaret(next.length);
            setSecretOpen(false);
            requestAnimationFrame(() => {
              taRef.current?.focus();
              taRef.current?.setSelectionRange(next.length, next.length);
            });
          }}
        />
      )}
      {prompts}
      {(switching || sendBlocked) && (
        <div className="shell-v2-chat-swap" role="status" data-testid="one-chat-swap-status">
          {switching ? "Switching provider. You can keep typing; Send is back when it finishes." : sendBlocked}
        </div>
      )}
      {armed && (
        <div className="one-chat-armed" data-tone={armed.tone} role="status" data-testid="one-chat-armed">
          <span title={armed.label}>{armed.label}</span>
          <button type="button" aria-label={`Clear “${armed.label}”`} title="Clear (Esc in the message box)" onClick={disarm}>✕</button>
        </div>
      )}
      <div className={boringConfig && !compactOverlordChat ? "composer-row boring-composer-row" : "composer-row"}>
        <textarea
          ref={taRef}
          value={draft}
          rows={compactOverlordChat ? 1 : undefined}
          aria-label={armed ? armed.field : compactOverlordChat ? `Message ${compactTarget ?? "Overlord"}` : undefined}
          aria-keyshortcuts={compactOverlordChat ? (sendKey === "ctrl-enter" ? "Control+Enter Control+Shift+Enter" : "Enter Control+Enter") : undefined}
          placeholder={
            armed ? armed.placeholder : compactOverlordChat
              ? `Steer ${compactTarget ?? "Overlord"}`
              : phoneChat
                ? `Message ${phoneTargetName(agent)}…`
                : `Message ${composerTargetName(agent)}… (${sendKey === "ctrl-enter" ? "Ctrl+Enter to send, Ctrl+Shift+Enter to interrupt" : "Enter to send, Ctrl+Enter to interrupt"})`
          }
          onChange={(e) => {
            setDismissed(false);
            setSel(0);
            setHistIdx(-1);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setDraft(e.target.value);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onPaste={onPaste}
          onKeyDown={onKey}
        />
        <input
          ref={fileInput}
          type="file"
          accept={FILE_ACCEPT}
          multiple
          hidden
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        {boringConfig && !compactOverlordChat ? (
          <BoringComposerBar
            providerSelect={boringConfig.providerSelect}
            modelControl={boringConfig.modelControl}
            thinkingSelect={boringConfig.thinkingSelect}
            modeSelect={boringConfig.modeSelect}
            providerSwitchBtn={boringConfig.providerSwitchBtn}
            stagedHint={boringConfig.staged ? `Switching to ${boringConfig.effectiveProv.name} on your next message` : null}
            isBs={isBs}
            inboxParking={parkBusy}
            parkTitle={parkTitle}
            parkAria={parkAria}
            running={agent.status === "running"}
            sendDisabled={busy || [draft.trim(), imgs.images.length, atts.items.length, ctx.items.length].every((v) => !v)}
            interruptDisabled={busy || [draft.trim(), imgs.images.length, atts.items.length, ctx.items.length].every((v) => !v)}
            interruptTitle={`Interrupt current turn and send (${sendKey === "ctrl-enter" ? "Ctrl+Shift+Enter" : "Ctrl+Enter"})`}
            sendTitle={sendTitle}
            onAttach={() => fileInput.current?.click()}
            onSecret={() => setSecretOpen((v) => !v)}
            onPark={parkDraft}
            onAskSecondModel={onAskSecondModel}
            onStop={() => stopAgent(agent.id).catch((e) => atts.setNotice(`Couldn't stop: ${e instanceof Error ? e.message : String(e)}`))}
            onInterrupt={onInterrupt}
            onSend={send}
          />
        ) : (
          <>
        {compactOverlordChat && (
          <button type="button" className="boring-composer-icon" data-testid="boring-composer-attach-btn" title="Attach file or image" aria-label="Attach file or image" onClick={() => fileInput.current?.click()}>
            <UtilityIcon kind="attach" />
          </button>
        )}
        {compactOverlordChat && turnButtons}
        {!switching && <ComposerMore
          compact={compactOverlordChat}
          config={compactOverlordChat && boringConfig ? {
            provider: boringConfig.staged ? `→ ${boringConfig.effectiveProv.name}` : boringConfig.effectiveProv.name,
            model: boringConfig.staged?.model || agent.model || "Default",
            staged: !!boringConfig.staged,
            thinking: boringConfig.thinkingSelect ? boringConfig.stagedThinking || "Default" : undefined,
            fields: (
              <>
                <label><span>Provider</span>{boringConfig.providerSelect}</label>
                <label><span>Model</span>{boringConfig.modelControl}</label>
                {boringConfig.thinkingSelect && <label><span>Think</span>{boringConfig.thinkingSelect}</label>}
                {boringConfig.modeSelect && <label><span>Mode</span>{boringConfig.modeSelect}</label>}
                {boringConfig.staged && (
                  <div className="boring-composer-staged" data-testid="boring-composer-staged" role="status">
                    Switching to {boringConfig.effectiveProv.name} on your next message
                  </div>
                )}
                {switchBlocked && !boringConfig.staged && <span className="shell-v2-chat-swap" data-testid="one-chat-swap-blocked">{switchBlocked}</span>}
                {boringConfig.modelError && <span role="alert">{boringConfig.modelError}</span>}
                {boringConfig.reloadError && <span role="status">{boringConfig.reloadError}</span>}
              </>
            ),
            switchBtn: boringConfig.providerSwitchBtn,
          } : undefined}
          items={[
            ...(compactOverlordChat ? [] : [{ key: "attach", label: "📎 Attach file or image", title: "Attach file or image", testid: "composer-attach-btn", onSelect: () => fileInput.current?.click() }]),
            {
              key: "secret",
              label: "🔒 Secure input",
              title: plainWords ? PLAIN_SECRET_TITLE : "Insert sealed secret (written to 0600 temp file, never shown in chat)",
              ariaLabel: "Secure Input",
              testid: "composer-secret-btn",
              onSelect: () => setSecretOpen((v) => !v),
            },
            ...(onAskSecondModel
              ? [{ key: "ask-guest", label: "🧑‍⚖️ Ask a second model", title: "Ask one guest model a question about this riff (read-only, shown in this thread)", ariaLabel: "Ask a second model", testid: "composer-ask-guest-btn", onSelect: onAskSecondModel }]
              : []),
            ...(isBs
              ? [
                  {
                    key: "park",
                    label: parkEmpty ? "📥 Draft an idea" : "📥 Park in Inbox",
                    title: parkTitle,
                    testid: "composer-park-inbox-btn",
                    disabled: parkBusy,
                    onSelect: parkDraft,
                  },
                ]
              : []),
          ]}
        />}
        {mock && dictation.supported && (
          <button type="button" className="shell-v2-chat-dictate" data-testid="one-chat-dictate" aria-pressed={dictation.listening} aria-label={dictation.listening ? "Stop dictating" : "Dictate"} disabled={busy || switching}
            title={dictation.listening ? "Stop listening" : "Speak instead of typing. Nothing is sent until you press Send."} onClick={dictation.toggle}>
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="6" y="1.5" width="4" height="8" rx="2" /><path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5" /></svg>
            <span>{dictation.listening ? "Stop" : "Dictate"}</span>
          </button>
        )}
        <button className={compactOverlordChat ? "btn shell-v2-chat-send" : "btn"} disabled={busy || draftEmpty || sendOff} onClick={send} title={sendBlocked ? sendBlocked : running ? "Queue for after current turn (or click Send this now to steer)" : undefined}>
          {switching ? "Switching…" : running && !compactOverlordChat ? "Queue" : "Send"}
        </button>
        {!compactOverlordChat && turnButtons}
          </>
        )}
      </div>
    </footer>
  );
}
