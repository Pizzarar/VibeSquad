import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { answerItem, attentionItems, clearItem, formatAge, isCountedAttention, itemSince, laterItem, matchesChatDecision, type AttentionDeps, type AttentionItem } from "./attentionItems";
import { SESSION_ONLY_DISMISS_NOTICE, clearUnreadLocal, dismissLocal, isAttentionStorageUnavailable, snoozeLocal, subscribeAttentionLocal } from "./attentionLocal";
import type { FeedEntry } from "./demo";
import { bumpAgents, clearAgentAttention, clearNeedsYou, snoozeNeedsYou } from "./paseo";
import { respondToPermission } from "./PermissionCard";
import { formatDisplayTitle } from "./identity";
import { condenseReason } from "./condenseReason";
import { boringLaneLabel, boringLocationLane } from "./boringLocation";
import type { Member, TeamView } from "./teams";
import { cleanTitle } from "./ui";
import { fetchLog } from "./TeamFeed";
import { messageSource } from "./contextChipLogic";
import { useChatDecisions, type ChatDecisionState } from "./DecisionCard";
import type { DecisionItem } from "./BoringDecisionDesk";
import { skyZonesFor } from "./skyZonesLogic";
import { useSharedChatAskTimeline } from "./Timeline";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import { isReasonClipped, showReasonToggle } from "./reasonClip";
import { UtilityIcon } from "./utilityIcons";

// D2 2.2 (docs/PLAN_DESK_UX_REDESIGN.md): the Normal-mode top-of-sidebar attention strip across every project.
// Labelled NEEDS YOU, never "Inbox": "Idea Inbox" stays the parked-ideas backlog. Thanks to Antigravity by Google DeepMind.

const deps: AttentionDeps = {
  clearNeedsYou: (a) => clearNeedsYou(a, { optimistic: true }),
  snoozeNeedsYou: (a, ms) => snoozeNeedsYou(a, ms, { optimistic: true }),
  clearAgentAttention: (id) => clearAgentAttention(id),
  respondToPermission,
  snoozeLocal,
  dismissLocal,
  clearUnreadLocal: (id) => clearUnreadLocal(id),
  now: () => Date.now(),
  after: (ms, fn) => void setTimeout(fn, Math.min(ms, 2 ** 31 - 1)),
  refresh: bumpAgents,
};

/** idea-2777: reason clamped to 2 lines; a compact button expands it in place, only when the text is actually clipped. */
function NeedsReason({ text, toggle }: { text: string; toggle: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  // A different reason on the same row (keyed by agent id) starts collapsed; remember if the toggle held focus.
  const seenText = useRef(text);
  useLayoutEffect(() => {
    if (seenText.current === text) return;
    seenText.current = text;
    pendingFocus.current = typeof document !== "undefined" && !!toggleRef.current && document.activeElement === toggleRef.current;
    setExpanded(false);
  }, [text]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || expanded) return; // measure only while collapsed; the toggle stays while expanded
    const measure = () => {
      const next = isReasonClipped(el.scrollHeight, el.clientHeight);
      const held = pendingFocus.current || (typeof document !== "undefined" && !!toggleRef.current && document.activeElement === toggleRef.current);
      pendingFocus.current = false;
      if (held && !next) el.closest("li")?.querySelector<HTMLElement>(".boring-needs-open")?.focus(); // the focused toggle is about to go
      setClipped(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // A web font landing re-flows the text without resizing the clamped box, so the observer stays silent: remeasure.
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    fonts?.addEventListener?.("loadingdone", measure);
    return () => { ro.disconnect(); fonts?.removeEventListener?.("loadingdone", measure); };
  }, [text, expanded]);
  return (
    <>
      <span ref={ref} className={`boring-needs-reason${expanded ? " expanded" : ""}`} data-testid="boring-needs-reason">{text}</span>
      {toggle && showReasonToggle(clipped, expanded) && (
        <button ref={toggleRef} type="button" className="boring-needs-reason-toggle" data-testid="boring-needs-reason-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </>
  );
}

export type NeedsYouRow = { item: AttentionItem; member: Member; view: TeamView; teamId: string; project: string; lane: string; age: string; since: number; who: string; chatDecisionId?: string };
type DoneLog = { teamId: string; project: string; entries: FeedEntry[] };

/** R6-3: "<Lane> · Lead 17" repeats the lane that line 1 already shows; keep only the role part. */
export function roleOnlyWho(who: string, lane: string): string {
  const p = `${lane} · `;
  return lane && who.startsWith(p) && who.length > p.length ? who.slice(p.length) : who;
}

/** What the row says: for a permission, the tool and its command ("Bash: rg --stats"); otherwise the attention reason. */
export function needsYouReason(item: Pick<AttentionItem, "kind" | "reason" | "agent">): string {
  if (item.kind !== "permission") return item.kind === "error" ? condenseReason(item.reason) : item.reason;
  const p = item.agent.pendingPermissions?.[0] as { name?: string; title?: string; input?: Record<string, unknown>; detail?: Record<string, unknown> } | undefined;
  if (!p) return item.reason;
  const tool = p.name ?? p.title;
  const arg = [p.input?.command, p.detail?.command, p.input?.file_path, p.input?.path, p.input?.pattern].find((v): v is string => typeof v === "string" && v.length > 0);
  if (!tool) return item.reason;
  if (!arg && typeof p.title === "string" && p.title.startsWith(tool)) return p.title;
  return arg ? `${tool}: ${arg}` : tool;
}

/** Opening a row: an `unread` row is read once opened (same as SquadQueue). */
export function openNeedsYouRow(row: NeedsYouRow, onOpen: (row: NeedsYouRow) => void, clearUnread: (id: string) => void = deps.clearUnreadLocal): void {
  if (row.item.kind === "unread") clearUnread(row.item.id);
  onOpen(row);
}

/** R3.7: one count style across the list: "8 more", "Done recently · 4". */
export const moreLabel = (n: number) => `${n} more`;
export const doneLabel = (n: number) => `Done recently · ${n}`;

export const NEEDS_YOU_VISIBLE = 5;
export const RECENT_DONE_VISIBLE = 8;
const KIND_RANK: Record<AttentionItem["kind"], number> = { permission: 0, label: 1, unread: 1, error: 2, stalled: 3, finished: 4 };

/**
 * What the row calls the agent. Leads and Buddies are named from their resolved labels with formatDisplayTitle (hub lead = "Overlord",
 * hub Buddy = "RiffBot", other leads = lane code + ord with no star); anything without the labels falls back to cleanTitle.
 */
export function needsYouTitle(item: Pick<AttentionItem, "who">, member: Pick<Member, "kind" | "agent">, lane: { laneName?: string; laneId?: string; hub?: boolean }): string {
  const l = (member.agent.labels ?? {}) as Record<string, string>;
  const fallback = cleanTitle(item.who);
  if (member.kind === "lead" && (l.ord || lane.hub)) return formatDisplayTitle({ role: "lead", ...lane, laneName: lane.laneName ? boringLaneLabel(lane.laneName) : lane.laneName, ord: l.ord, job: l.job, star: false, readable: true });
  if (member.kind === "brainstorm" && lane.hub && !l.topic?.trim()) return formatDisplayTitle({ role: "brainstorm", ...lane });
  return fallback;
}

/** Cross-project queue: permission › question/pick (needs-you label, marked unread) › error › stalled › finished; oldest first within a rank. */
export function needsYouRows(views: TeamView[], now = Date.now()): NeedsYouRow[] {
  const rows: NeedsYouRow[] = [];
  for (const view of views) {
    const byId = new Map(view.members.map((m) => [m.agent.id, m]));
    for (const item of attentionItems(view.members, now)) {
      const member = byId.get(item.id);
      if (!member) continue;
      const laneDef = view.team.lanes.find((l) => l.id === member.laneId);
      const lane = boringLocationLane(view.team, member.laneId, view.lanes?.map((l) => l.lane));
      const hub = lane === "Desk";
      const since = itemSince(item);
      const who = needsYouTitle(item, member, { laneName: hub ? laneDef?.name : lane, laneId: member.laneId ?? undefined, hub });
      rows.push({ item, member, view, teamId: view.team.id, project: view.team.name, lane, age: formatAge(since, now), since: since ?? Infinity, who });
    }
  }
  return rows.sort((a, b) => KIND_RANK[a.item.kind] - KIND_RANK[b.item.kind] || (a.since === b.since ? 0 : a.since - b.since));
}

export type DoneRow = { entry: FeedEntry; project: string; teamId: string };
const DECISION_REF_PREFIX = "decision:";

/** True when a log entry records an owner decision answer written by server/decisions.mjs (`type: "you"`, `refs: ["decision:..."]`). */
export function isDecisionAnswerLog(entry: FeedEntry | null | undefined): boolean {
  if (!entry || (entry.type !== "you" && entry.type !== "user")) return false;
  return Array.isArray(entry.refs) && entry.refs.some((r) => typeof r === "string" && r.startsWith(DECISION_REF_PREFIX));
}

/** Format a server/decisions.mjs `deliveryLogSummary` string as "You answered: <ask> → <choice>". */
export function formatDecisionAnswerText(rawText: string): string {
  const body = rawText.replace(/^Decision Desk:\s*/, "");
  const reIdx = body.lastIndexOf(' re "');
  if (reIdx !== -1 && body.endsWith('"')) {
    const askJson = body.slice(reIdx + 4);
    try {
      const ask = JSON.parse(askJson);
      if (typeof ask === "string" && ask.length > 0) {
        let choice = body.slice(0, reIdx);
        const arrowIdx = choice.lastIndexOf(" → ");
        const lastQuoteIdx = choice.lastIndexOf('"');
        if (arrowIdx !== -1 && arrowIdx > lastQuoteIdx) {
          choice = choice.slice(0, arrowIdx);
        }
        return `You answered: ${ask} → ${choice.trim()}`;
      }
    } catch { /* fall through to plain prefix */ }
  }
  return `You answered: ${body}`;
}

/** Newest `done` entries and answered decision (`you` + `decision:` ref) entries across every Squad. */
export function recentDone(logs: DoneLog[], limit = 12): DoneRow[] {
  const out: DoneRow[] = [];
  for (const l of logs) {
    if (!Array.isArray(l?.entries)) continue;
    for (const entry of l.entries) {
      if ((entry?.type === "done" || isDecisionAnswerLog(entry)) && typeof entry.ts === "string" && typeof entry.text === "string") {
        out.push({ entry, project: l.project, teamId: l.teamId });
      }
    }
  }
  return out.sort((a, b) => b.entry.ts.localeCompare(a.entry.ts)).slice(0, limit);
}

type DoneItem = { key: string; text: string; where: string; age: string; ts: number; row?: NeedsYouRow };
/** Done recently: agents that finished and wait to be read, plus the newest `done` and decision-answer log entries; newest first, capped. */
export function doneRecently(finished: NeedsYouRow[], logs: DoneLog[], limit = RECENT_DONE_VISIBLE, now = Date.now(), views: TeamView[] = []): DoneItem[] {
  const fromAgents: DoneItem[] = finished.map((r) => ({ key: `fin|${r.item.id}`, text: needsYouReason(r.item), where: `${r.project} › ${r.lane}`, age: r.age, ts: Number.isFinite(r.since) ? r.since : 0, row: r }));
  const fromLog: DoneItem[] = recentDone(logs, limit).map((d) => ({
    key: `${d.teamId}|${d.entry.ts}|${d.entry.agent}`,
    text: isDecisionAnswerLog(d.entry) ? formatDecisionAnswerText(d.entry.text) : d.entry.text,
    where: `${d.project} › ${boringLocationLane(views.find((v) => v.team.id === d.teamId)?.team ?? { id: d.teamId, lanes: [] }, d.entry.lane, views.find((v) => v.team.id === d.teamId)?.lanes?.map((l) => l.lane))}`,
    age: formatAge(Date.parse(d.entry.ts), now),
    ts: Date.parse(d.entry.ts) || 0,
  }));
  return [...fromAgents, ...fromLog].sort((a, b) => b.ts - a.ts).slice(0, limit);
}

/** `now` is owned by BoringApp (one tick shared with the sidebar badges, so heading == badge sum at the 600s boundary). */
/**
 * `sidebarMenu` (Psycho left sidebar, default false = Normal markup unchanged): the hover `⋯` menu drops role="menu"/"menuitem", because the
 * always-mounted hidden menu would match SKY_ESC_POPOVER_SELECTOR (`[role='menu']`) and make an open sky takeover ignore Esc.
 */
/**
 * Live, non-retired members of a project view whose chats can contain open unlogged `vs:decision` asks
 * (Overlord, lane leads, Buddies, and workers). Deduplicated by agent id.
 */
export function chatAskMembersForView(view: TeamView): Member[] {
  const seen = new Set<string>();
  const out: Member[] = [];
  const add = (m: Member | null | undefined) => {
    if (!m?.agent?.id || seen.has(m.agent.id)) return;
    if (m.kind === "old-lead" || m.agent.archived || m.agent.archivedAt || m.agent.status === "closed") return;
    const role = String(((m.agent.labels ?? {}) as Record<string, string>).role ?? "").toLowerCase();
    if (role === "former-lead" || role === "former-brainstorm") return;
    seen.add(m.agent.id);
    out.push(m);
  };
  add(skyZonesFor(view).overlord.member);
  for (const m of view.members ?? []) add(m);
  return out;
}

export function InboxChatDecisions({ member, onChange, onStatus }: {
  member: Member;
  onChange: (agentId: string, decisions: ChatDecisionState[]) => void;
  onStatus?: (agentId: string, status: { loaded: boolean; error: string | null }) => void;
}) {
  const { id, status, labels } = member.agent;
  const restartedFrom = labels?.["vs.restarted-from"];
  const predecessorId = restartedFrom && restartedFrom !== "start-brainstorm" ? restartedFrom : undefined;
  const projectScope = member.team?.id ?? labels?.team ?? "";
  const { entries, loaded, error } = useSharedChatAskTimeline(id, status, predecessorId);
  const offers = useChatDecisions(id, entries, true, projectScope);
  useEffect(() => onChange(id, offers), [id, offers, onChange]);
  useEffect(() => onStatus?.(id, { loaded, error }), [id, loaded, error, onStatus]);
  useEffect(() => () => {
    onChange(id, []);
    onStatus?.(id, { loaded: true, error: null });
  }, [id, onChange, onStatus]);
  return null;
}

export function BoringInbox({ views, onOpen, now, rows: suppliedRows, logs: injected, sidebarMenu = false, showEveryRow = false, showVignette = false, decisionCount, logDecisions, chat, doneOnly = false, noDone = false, hideEmpty = false, refreshKey = 0 }: { doneOnly?: boolean; noDone?: boolean; hideEmpty?: boolean; refreshKey?: number; views: TeamView[]; onOpen: (row: NeedsYouRow) => void; now: number; rows?: NeedsYouRow[]; logs?: DoneLog[]; sidebarMenu?: boolean; showEveryRow?: boolean; showVignette?: boolean; decisionCount?: number; logDecisions?: readonly DecisionItem[]; chat?: { offers: readonly ChatDecisionState[]; render: (offer: ChatDecisionState, agentId: string) => React.ReactNode } }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const storageUnavailable = useSyncExternalStore(subscribeAttentionLocal, isAttentionStorageUnavailable, () => false);
  const [showAll, setShowAll] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  const [fetched, setFetched] = useState<DoneLog[]>([]);
  const teamKey = views.map((v) => v.team.id).join("|");
  useEffect(() => {
    if (injected) return;
    let live = true;
    Promise.all(views.map((v) => fetchLog(v.team.id).then((entries) => ({ teamId: v.team.id, project: v.team.name, entries }), () => null))).then((all) => {
      if (live) setFetched(all.filter((x): x is DoneLog => x !== null));
    });
    return () => { live = false; };
  }, [teamKey, injected, refreshKey]);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const [offersByAgent, setOffersByAgent] = useState<Record<string, ChatDecisionState[]>>({});
  const noteChatDecisions = useCallback((id: string, offers: ChatDecisionState[]) => {
    setOffersByAgent(previous => {
      if (offers.length) return { ...previous, [id]: offers };
      if (!(id in previous)) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }, []);
  const overlords = role === "owner" && !readOnly ? views.flatMap(view => {
    const member = skyZonesFor(view).overlord.member;
    return member ? [{ member, view }] : [];
  }) : [];
  const chatRows: NeedsYouRow[] = overlords.flatMap(({ member, view }) => {
    const { agent } = member;
    const agentOffers = chat?.offers ?? offersByAgent[agent.id] ?? [];
    const summariesByRef = new Map<string, Map<string, string>>();
    const duplicateSummaryRefs = new Set<string>();
    for (const o of agentOffers) {
      if (!o.sourceRef) continue;
      let byId = summariesByRef.get(o.sourceRef);
      if (!byId) {
        byId = new Map<string, string>();
        summariesByRef.set(o.sourceRef, byId);
      }
      if (byId.has(o.id)) continue;
      const sum = o.summary.replace(/\s+/g, " ").trim().toLowerCase();
      if (sum) {
        for (const other of byId.values()) {
          if (other === sum) {
            duplicateSummaryRefs.add(o.sourceRef);
            break;
          }
        }
      }
      byId.set(o.id, sum);
    }
    return agentOffers.filter(offer => !offer.answered &&
      !logDecisions?.some(item => item.squad.toLowerCase() === view.team.id.toLowerCase() && matchesChatDecision(
        item,
        offer,
        offer.sourceRef ? {
          ambiguousSourceRef: (summariesByRef.get(offer.sourceRef)?.size ?? 0) > 1,
          duplicateSummary: duplicateSummaryRefs.has(offer.sourceRef),
        } : undefined,
      ))).map(offer => {
      const ts = Date.parse(messageSource(offer.sourceRef)?.timestamp ?? "");
      const since = Number.isFinite(ts) ? ts : null;
      const item: AttentionItem = { id: agent.id, agent, who: "Overlord", kind: "label", reason: offer.summary };
      return { item, member, view, teamId: view.team.id, project: view.team.name, lane: "Desk", age: formatAge(since, now),
        since: since ?? Infinity, who: "Overlord", chatDecisionId: offer.id };
    });
  });
  const chatById = new Map(chat?.offers.map(offer => [offer.id, offer]));
  const all = suppliedRows ?? needsYouRows(views, now);
  // Finished work is not a request: it lists under Done recently, so the count always equals the rows above it.
  const rows = [...all.filter(r => isCountedAttention(r.item)), ...chatRows].sort((a, b) =>
    KIND_RANK[a.item.kind] - KIND_RANK[b.item.kind] || (a.since === b.since ? 0 : a.since - b.since));
  const count = rows.length + (decisionCount ?? 0);
  const finished = all.filter((r) => r.item.kind === "finished");
  const shown = showEveryRow || showAll ? rows : rows.slice(0, NEEDS_YOU_VISIBLE);
  const done = doneRecently(finished, injected ?? fetched, RECENT_DONE_VISIBLE, now, views);
  const run = (id: string, fn: () => Promise<void>) => {
    setBusy(id);
    setErr(null);
    fn().catch((e) => setErr(e instanceof Error ? e.message : String(e))).finally(() => setBusy(null));
  };
  /** Hover `⋯` menu (shown on row hover or keyboard focus): Snooze for 2h / Dismiss. Permissions are answered, never dismissed. */
  const menu = (r: NeedsYouRow) => {
    const { item } = r;
    const dis = busy === item.id;
    return (
      <div className="boring-needs-menu-wrap">
        <button type="button" className="boring-needs-more" data-testid={`boring-needs-menu-${item.id}`} aria-haspopup="menu" aria-label={`More actions for ${r.who}`} title="More actions">⋯</button>
        <div className="boring-needs-menu" role={sidebarMenu ? "group" : "menu"} aria-label={sidebarMenu ? "Row actions" : undefined}>
          <button type="button" role={sidebarMenu ? undefined : "menuitem"} className="boring-needs-menu-item" disabled={dis} data-testid="boring-needs-snooze" onClick={() => run(item.id, () => laterItem(item, deps))}>Snooze 2h</button>
          {item.kind !== "permission" && (
            <button type="button" role={sidebarMenu ? undefined : "menuitem"} className="boring-needs-menu-item" disabled={dis} data-testid="boring-needs-dismiss" onClick={() => run(item.id, () => clearItem(item, deps))}>Dismiss</button>
          )}
        </div>
      </div>
    );
  };
  return (
    <section className="boring-needs-you" data-testid="boring-needs-you" aria-label={doneOnly ? "Done recently" : "Needs you"}>
      {!chat && !doneOnly && overlords.map(({ member }) => <InboxChatDecisions key={member.agent.id} member={member} onChange={noteChatDecisions} />)}
      {!doneOnly && <div className="boring-section-label boring-needs-head">
        <span title={decisionCount === undefined ? "Permissions, errors and stalls. Decisions live in Decisions." : "Permissions, errors, stalls and decisions."}><UtilityIcon kind="needs-you" /> Needs you</span>
        {count > 0 && <span className="badge boring-badge" data-testid="boring-needs-you-count">{count}</span>}
        <kbd className="boring-kbd" title="Open the top NEEDS YOU agent">Ctrl+J</kbd>
      </div>}
      {err && <div className="boring-needs-err" role="alert">{err}</div>}
      {storageUnavailable && <div className="boring-needs-notice" role="status" data-testid="boring-needs-storage-notice">{SESSION_ONLY_DISMISS_NOTICE}</div>}
      {doneOnly ? null : count === 0 ? (hideEmpty ? null :
        <>{showVignette && <span className="shell-v2-slot-vignette" data-weird-slot="vignette" data-vignette="mall" aria-hidden="true" />}<p className="boring-muted" data-testid="boring-needs-you-empty">All clear. Nobody needs you.</p></>
      ) : rows.length > 0 && (
        <ul className="boring-needs-rows">
          {shown.map((r) => {
            const { item } = r;
            const dis = busy === item.id;
            const quick = item.kind === "permission" && item.quickPermission;
            const offer = r.chatDecisionId ? chatById.get(r.chatDecisionId) : undefined;
            if (chat && offer) return <li key={offer.id} className="boring-needs-item attn-label">{chat.render(offer, item.agent.id)}</li>;
            return (
              <li key={r.chatDecisionId ?? item.id} className={`boring-needs-item attn-${item.kind}`} data-testid="boring-needs-you-item" data-kind={item.kind}>
                <div className="boring-needs-line">
                  <button type="button" className="boring-needs-open" data-testid={r.chatDecisionId ? "boring-needs-chat-decision" : `boring-needs-open-${item.id}`} title={`${r.who}: ${needsYouReason(item)}`} onClick={() => openNeedsYouRow(r, onOpen)}>
                    <span className={`boring-dot st-${item.kind === "error" ? "err" : item.kind === "stalled" ? "stalled" : "attn"}`} />
                    <span className="boring-needs-main">
                      <span className="boring-needs-who">{r.chatDecisionId ? needsYouReason(item) : roleOnlyWho(r.who, r.lane)}</span>
                      <span className="boring-needs-where boring-needs-where-inline" data-testid="boring-needs-where" title={`${r.lane} · ${r.project}`}><span className="boring-needs-lane">{sidebarMenu && r.lane === "Desk" ? null : r.lane}</span><span className="boring-needs-proj">{r.project}</span></span>
                    </span>
                    <span className="boring-conv-age">{r.age}</span>
                  </button>
                  {role === "owner" && !readOnly && !r.chatDecisionId && menu(r)}
                </div>
                {!r.chatDecisionId && <div className="boring-needs-why" title={`${needsYouReason(item)} · ${r.project} › ${r.lane}`}>
                  <NeedsReason text={needsYouReason(item)} toggle={!sidebarMenu} />
                </div>}
                {role === "owner" && !readOnly && quick && (
                    <span className="boring-needs-actions">
                      <button type="button" className="boring-needs-btn ok" disabled={dis} data-testid="boring-needs-allow" onClick={() => run(item.id, () => answerItem(item, "allow", deps))}>Allow</button>
                      <button type="button" className="boring-needs-btn bad" disabled={dis} data-testid="boring-needs-deny" onClick={() => run(item.id, () => answerItem(item, "deny", deps))}>Deny</button>
                    </span>
                  )}
              </li>
            );
          })}
        </ul>
      )}
      {!doneOnly && !showEveryRow && rows.length > NEEDS_YOU_VISIBLE && (
        <button type="button" className="boring-idle-toggle" data-testid="boring-needs-you-more" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
          {showAll ? "▾ Show fewer" : `▸ ${moreLabel(rows.length - NEEDS_YOU_VISIBLE)}`}
        </button>
      )}
      {!showAll && !noDone && <div className="boring-recent-done" data-testid="boring-recent-done">
        {doneOnly ? (
          <div className="boring-section-label" data-testid="boring-recent-done-head">{doneLabel(done.length)}</div>
        ) : (
          <button type="button" className="boring-idle-toggle" data-testid="boring-recent-done-toggle" aria-expanded={doneOpen} onClick={() => setDoneOpen((v) => !v)}>
            {doneOpen ? "▾" : "▸"} {doneLabel(done.length)}
          </button>
        )}
        {(doneOnly || doneOpen) && (
          <ul className="boring-done-rows">
            {done.map((d) =>
              d.row ? (
                <li key={`fin|${d.row.item.id}`} className="boring-done-row" data-testid="boring-recent-done-item" data-kind="finished" title={d.text}>
                  <button type="button" className="boring-needs-open boring-done-open" data-testid={`boring-needs-open-${d.row.item.id}`} onClick={() => openNeedsYouRow(d.row!, onOpen)}>
                    <span className="boring-dot st-done" />
                    <span className="boring-done-text">{d.row.who}: {d.text}</span>
                  </button>
                  {role === "owner" && !readOnly && menu(d.row)}
                  <span className="boring-needs-where">{d.where} · {d.age}</span>
                </li>
              ) : (
                <li key={d.key} className="boring-done-row" data-testid="boring-recent-done-item" title={d.text}>
                  <div className="boring-needs-line"><span className="boring-dot st-done" /><span className="boring-done-text">{d.text}</span></div>
                  <span className="boring-needs-where">{d.where} · {d.age}</span>
                </li>
              ),
            )}
            {done.length === 0 && <li className="boring-muted">No finished work logged yet.</li>}
          </ul>
        )}
      </div>}
    </section>
  );
}
