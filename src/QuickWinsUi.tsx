import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import type { PaseoAgent } from "./agentTypes";
import { updateAgent } from "./paseo";
import { getPanes, pruneRestoredTabs } from "./panes";
import { exitSquadsHome, getPinFocus } from "./pinFocus";
import { planAgentRename, renameDraftFor } from "./renameAgent";
import { UNASSIGNED, getFolders, saveTeams, type TeamDef, type TeamView } from "./teams";
import { computeDecideCounts, isDecideCountDash } from "./decideCounts";
import { useDecisionKnown, useOpenDecisions } from "./BoringDecisionDesk";
import { buildLocalChatOffersByProject, useChatAsksAuthoritative, useChatAsksOk, useChatAsksUnreadable, useOpenChatAsks } from "./chatAskStore";
import { useClosedMirrorRefs, useTeamLogs } from "./closedMirrors";
import { DEMO } from "./demoFlag";
import { demoLog } from "./demo";
import { useRememberedChatAsks } from "./decideLink";
import { dismissedVersion, subscribeDismissed } from "./pinActions";
import { useProposalCounts, useProposalLoadingActive, useProposalStatus } from "./proposalCounts";
import { usePublishedAttention } from "./shellV2AttentionCounts";
import {
  BASE_TITLE,
  BUSY_DELAY_MS,
  fullTime,
  renameKeyAction,
  renameOutcome,
  tabTitle,
} from "./quickwins";
import { formatTimestamp, usePref } from "./prefs";
import { useClock } from "./ui";
import { chromeGlyphStyle } from "./chromeFont";

// ---- tab title + favicon dot (walk 57) -------------------------------------------------
let baseIcon: HTMLImageElement | null = null;
let originalHref: string | null = null;
let dottedHref: string | null = null;
let unknownHref: string | null = null;

function paintFavicon(count: number | null, unreadable = 0, incomplete = false) {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  originalHref ??= link.href;
  const origType = "image/x-icon";
  const unknown = isDecideCountDash(count, unreadable, incomplete);
  if (!unknown && count !== null && count <= 0) {
    if (link.href !== originalHref) {
      link.href = originalHref;
      link.type = origType;
    }
    return;
  }
  const cached = unknown ? unknownHref : dottedHref;
  if (cached) {
    link.type = "image/png";
    link.href = cached;
    return;
  }
  const draw = (img: HTMLImageElement) => {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    if (!g) return;
    g.drawImage(img, 0, 0, 64, 64);
    g.beginPath();
    g.arc(46, 18, 16, 0, Math.PI * 2);
    g.fillStyle = unknown ? "#9ca3af" : "#ff3d8b";
    g.fill();
    g.lineWidth = 4;
    g.strokeStyle = "#090714";
    g.stroke();
    link.type = "image/png";
    const href = c.toDataURL("image/png");
    if (unknown) unknownHref = href;
    else dottedHref = href;
    link.href = href;
  };
  if (baseIcon?.complete) return draw(baseIcon);
  baseIcon = new Image();
  baseIcon.onload = () => baseIcon && draw(baseIcon);
  baseIcon.src = "/vibesquad-192.png";
}

/** "(3) VibeSquad" in the tab title and a dot on the favicon while anything needs you. */
export function useAttentionTitle(views: readonly TeamView[]) {
  // One Decide: tab title and favicon match Decide's count (awake answerable asks + waiting proposals).
  // Prefer the published Shell v2 snapshot when present so unanswered chat offers are included too.
  const openDecisions = useOpenDecisions();
  const decisionsKnown = useDecisionKnown();
  const serverChatAsks = useOpenChatAsks();
  const chatAsksAuthoritative = useChatAsksAuthoritative();
  const chatAsksOk = useChatAsksOk();
  const chatAsksUnreadable = useChatAsksUnreadable();
  const rememberedChatAsks = useRememberedChatAsks();
  const dismissedRev = useSyncExternalStore(subscribeDismissed, dismissedVersion, dismissedVersion);
  const proposalCounts = useProposalCounts();
  const published = usePublishedAttention();
  const teamIdsKey = views.map((v) => v.team.id).join("|");
  const teamIds = useMemo(() => (teamIdsKey ? teamIdsKey.split("|") : []), [teamIdsKey]);
  const proposalStatus = useProposalStatus(teamIds);
  const proposalLoadingActive = useProposalLoadingActive(teamIds);
  const logsByTeam = useTeamLogs(teamIds, { enabled: !published && teamIds.length > 0, demoFallback: DEMO ? demoLog : undefined });
  const closedMirrorRefsByProject = useClosedMirrorRefs(decisionsKnown, openDecisions, logsByTeam);
  const chatOffersByProject = useMemo(
    () => buildLocalChatOffersByProject(serverChatAsks, rememberedChatAsks, views, closedMirrorRefsByProject),
    [serverChatAsks, rememberedChatAsks, views, closedMirrorRefsByProject, dismissedRev],
  );
  const local = computeDecideCounts({
    decisions: openDecisions,
    views,
    folders: getFolders(),
    chatOffersByProject,
    proposalCounts,
    decisionsKnown: decisionsKnown && (!chatAsksAuthoritative || chatAsksOk),
    unreadableCount: chatAsksAuthoritative ? chatAsksUnreadable : 0,
  });
  // Loading is transient only while a live proposal fetcher covers an unsettled Squad; with no fetcher it settles to unknown (never a false 0).
  const localLoading = teamIds.length > 0 && proposalStatus === "loading" && proposalLoadingActive;
  const localUnknown = teamIds.length > 0 && proposalStatus === "loading" && !proposalLoadingActive;
  const localIncomplete = teamIds.length > 0 && (proposalStatus === "error" || proposalStatus === "incomplete" || localLoading || localUnknown);
  const count: number | null = published ? published.total : local.total;
  const unreadable: number = published ? (published.unreadable ?? 0) : local.unreadableCount;
  const incomplete: boolean = published ? Boolean(published.incomplete) : localIncomplete;
  useEffect(() => {
    document.title = tabTitle(count, undefined, unreadable, incomplete);
    paintFavicon(count, unreadable, incomplete);
  }, [count, unreadable, incomplete]);
  useEffect(
    () => () => {
      document.title = BASE_TITLE;
      paintFavicon(0);
    },
    [],
  );
}

// ---- timestamps (walk 64) ---------------------------------------------------------------
export function Stamp({ iso, className = "tl-stamp" }: { iso?: string | null; className?: string }) {
  const [fmt] = usePref("chat.timestampFormat");
  const text = useClock((now) => formatTimestamp(iso, fmt, now));
  if (!text) return null;
  return (
    <div className={className} title={fullTime(iso)} data-testid="tl-stamp">
      {text}
    </div>
  );
}

// ---- delayed busy indicator (walk 58) ---------------------------------------------------
/** True only once `busy` has lasted past the delay, so fast loads never flash a spinner. */
export function useDelayedBusy(busy: boolean, delay = BUSY_DELAY_MS): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!busy) return setShown(false);
    const t = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(t);
  }, [busy, delay]);
  return shown;
}

export function Spinner({ label, className = "" }: { label?: string; className?: string }) {
  return (
    <span className={`qw-spinner-wrap ${className}`} role="status" aria-live="polite">
      <span className="qw-spinner" aria-hidden="true" />
      {label && <span className="muted small">{label}</span>}
    </span>
  );
}

/** Skeleton rows shown in an empty transcript while the first load is slow. */
export function TimelineSkeleton() {
  return (
    <div className="qw-skeleton" data-testid="tl-skeleton" role="status" aria-label="Loading messages">
      {[70, 90, 55, 80].map((w, i) => (
        <div key={i} className="qw-skel-line" style={{ width: `${w}%` }} />
      ))}
    </div>
  );
}

// ---- inline rename (walk 62) ------------------------------------------------------------
/** Double-click the text to edit. Enter / blur saves, Esc cancels. `onSave` gets the trimmed new name. */
export function InlineRename({
  value,
  onSave,
  children,
  className = "",
  disabled = false,
}: {
  value: string;
  onSave: (next: string) => Promise<void> | void;
  children?: ReactNode;
  className?: string;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const done = useRef(false);
  const begin = () => {
    if (disabled) return;
    done.current = false;
    setDraft(value);
    setEditing(true);
  };
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    setEditing(false);
    const next = save ? renameOutcome(draft, value) : null;
    if (next) void Promise.resolve(onSave(next)).catch((e) => alert(`Rename failed: ${e}`));
  };
  const onKey = (e: KeyboardEvent) => {
    const act = renameKeyAction(e.key);
    if (!act) return;
    e.preventDefault();
    e.stopPropagation();
    finish(act === "save");
  };
  if (editing) {
    return (
      <input
        className={`qw-rename ${className}`}
        data-testid="inline-rename-input"
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKey}
        onKeyUp={(e) => e.stopPropagation()}
        onBlur={() => finish(true)}
        onFocus={(e) => e.currentTarget.select()}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        size={Math.max(8, draft.length + 1)}
      />
    );
  }
  return (
    <span className={className} title={disabled ? undefined : "Double-click to rename"} onDoubleClick={begin}>
      {children ?? value}
    </span>
  );
}

// ---- team + agent rename wrappers -------------------------------------------------------
/** The real name stays as live text (queries, screen readers); the painted-glyph copy is aria-hidden and only shown by the team header skin. */
function ChromeName({ name }: { name: string }) {
  return (
    <>
      <span className="chrome-real">{name}</span>
      <span className="chrome-glyphs" aria-hidden="true">
        {[...name].map((ch, i) => {
          const st = chromeGlyphStyle(ch);
          return st ? <span key={i} className="chrome-glyph" style={st} /> : <span key={i} className="chrome-glyph-gap" />;
        })}
      </span>
    </>
  );
}

export function TeamNameEdit({ team }: { team: Pick<TeamDef, "id" | "name"> }) {
  return (
    <InlineRename
      value={team.name}
      disabled={team.id === UNASSIGNED.id}
      onSave={async (name) => {
        await saveTeams((cur) => cur.map((t) => (t.id === team.id ? { ...t, name } : t)));
      }}
      className="team-name-chrome"
    >
      <ChromeName name={team.name} />
    </InlineRename>
  );
}

export function AgentTitleEdit({ agent, children }: { agent: PaseoAgent; children: ReactNode }) {
  return (
    <InlineRename
      value={renameDraftFor(agent)}
      disabled={!!agent.archivedAt}
      onSave={async (next) => {
        const { name, labels } = planAgentRename(agent, next);
        await updateAgent(agent.id, { name, ...(labels ? { labels } : {}) });
      }}
    >
      {children}
    </InlineRename>
  );
}

// ---- restore last view (walk 42) --------------------------------------------------------
/** Once the roster has loaded, drop restored tabs whose agent is gone or archived. Runs once per launch. */
export function useRestorePrune(agents: ReadonlyMap<string, PaseoAgent>, rosterLoaded: boolean) {
  const done = useRef(false);
  useEffect(() => {
    if (done.current || !rosterLoaded) return;
    done.current = true;
    pruneRestoredTabs((id) => {
      const a = agents.get(id);
      return !!a && !a.archivedAt;
    });
    // Nothing left to show (restored agent gone or archived): land on the grid, not an empty pane.
    if (!getPanes().leftActiveId && !getPinFocus()) exitSquadsHome();
  }, [agents, rosterLoaded]);
}
