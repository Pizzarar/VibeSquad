import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { AskText, type DecisionItem } from "./BoringDecisionDesk";
import { formatDecideCount, isDecideCountDash, isProjectDecideIncomplete, projectUnreadableCount } from "./decideCounts";
import { formatWaitingDuration, homeTryLabel } from "./homePortfolio";
import { prepareMessage } from "./paseo";
import { inkFor } from "./pixel";
import { isPhoneBackPop } from "./phoneBack";
import { fetchReturnDigest, type ReturnDigest, type ReturnPlayable, type ReturnProject } from "./returnDigest";
import { railInitials } from "./shellV2RailInitials";
import {
  buildKeepRef, fetchTryOptions, keepTry, startTryOption, stopTryOption,
  type TryBuild, type TryOption,
} from "./shellV2TryMonitorLogic";
import { TrySandboxedFrame, useTryFrameHref, useTrySaveVault } from "./TryFrameStage";
import { skyZonesFor } from "./skyZonesLogic";
import type { TeamView } from "./teams";
import { UnknownNote, useLiveness } from "./WorkingSignal";
import "./shellV2Cockpit.css";

const PHONE_TABS = ["Home", "Chat", "Timeline", "Try", "Needs"] as const;
export type ShellV2PhoneTab = typeof PHONE_TABS[number];
export type TryBadgeCount = number | string | null;
// Owner 12-22 rule: asks have one entry point, "Needs you". No Decide or Direction tab on the phone.
const TAB_LABEL: Record<ShellV2PhoneTab | "Direction", string> = {
  Home: "Home",
  Chat: "Chat",
  Timeline: "Timeline",
  Try: "Try",
  Needs: "Needs you",
  Direction: "Needs you",
};

export function ShellV2PhoneTabs({ active, onPick, needsCount, needsUnreadable = 0, needsIncomplete = false, tryCount }: {
  active: ShellV2PhoneTab;
  onPick: (tab: ShellV2PhoneTab) => void;
  needsCount: number | null;
  needsUnreadable?: number;
  needsIncomplete?: boolean;
  tryCount?: TryBadgeCount;
}) {
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    const index = Math.max(0, PHONE_TABS.indexOf(active));
    const last = PHONE_TABS.length - 1;
    const next = { ArrowLeft: index === 0 ? last : index - 1, ArrowRight: index === last ? 0 : index + 1, Home: 0, End: last };
    const target = next[event.key as keyof typeof next];
    if (target === undefined) return;
    event.preventDefault();
    onPick(PHONE_TABS[target]);
    event.currentTarget.querySelectorAll("button")[target]?.focus();
  }

  const needsPartial = needsUnreadable > 0 || needsIncomplete;
  const needsUnknown = isDecideCountDash(needsCount, needsUnreadable, needsIncomplete);
  const needsBadge = formatDecideCount(needsCount, needsUnreadable, needsIncomplete);
  const needsReason = needsUnreadable > 0
    ? `${needsUnreadable} ${needsUnreadable === 1 ? "chat" : "chats"} unreadable`
    : "proposals incomplete";
  const needsLabel = needsCount === null
    ? "Needs you, count unknown"
    : needsPartial
      ? needsCount > 0
        ? `Needs you, ${needsCount}+ open, ${needsReason}`
        : "Needs you, count unavailable"
      : needsCount > 0
        ? `Needs you, ${needsCount} open`
        : undefined;

  return <nav className="shell-v2-phone-tabs" role="tablist" aria-label="Cockpit" onKeyDown={onKeyDown}>
    {PHONE_TABS.map(tab => <button key={tab} type="button" role="tab" id={`shell-v2-phone-tab-${tab.toLowerCase()}`}
      aria-controls="shell-v2-phone-panel" aria-selected={tab === active} tabIndex={tab === active ? 0 : -1}
      aria-label={tab === "Needs" ? needsLabel : undefined}
      onClick={() => onPick(tab)}>
      {TAB_LABEL[tab]}
      {tab === "Try" && ((typeof tryCount === "number" && tryCount > 0) || (typeof tryCount === "string" && tryCount.length > 0)) && <span className="shell-v2-decide-count">{tryCount}</span>}
      {tab === "Needs" && (needsUnknown || (needsCount !== null && needsCount > 0)) && <span className="shell-v2-decide-count" data-unknown={needsUnknown || undefined} aria-hidden="true">{needsBadge}</span>}
    </button>)}
  </nav>;
}

const HOME_DECIDE_VISIBLE = 3;
const HOME_TRY_VISIBLE = 5;

function tryItemKey(item: ReturnPlayable): string {
  return item.kind === "version" ? item.versionId : item.href ?? item.label;
}

function isVersionBuild(item: ReturnPlayable): item is Extract<ReturnPlayable, { kind: "version" }> {
  return item.kind === "version" && /^pv_[a-z0-9_-]{6,32}$/.test(item.versionId);
}

function isItemKept(item: ReturnPlayable, keptKeys: ReadonlySet<string>): boolean {
  if (keptKeys.has(tryItemKey(item))) return true;
  if (item.kind !== "version") return false;
  const keepRef = buildKeepRef(item.versionId);
  return (item.verdicts ?? []).some(v => v.kind === "keep" && v.status === "active" && (!v.objectRef || v.objectRef === keepRef));
}

function tryItemKindLabel(item: ReturnPlayable): string {
  if (item.kind === "version") return "Saved build";
  if (item.kind === "storybook") return "Screen gallery";
  return "Playable preview";
}

const TRY_KEPT_PREFIX = "vs.phone.tryKept.";

function keptStorageKey(projectId: string): string {
  return `${TRY_KEPT_PREFIX}${projectId.toLowerCase()}`;
}

function readKeptTryKeys(projectId: string): Set<string> {
  if (!projectId) return new Set();
  try {
    const raw = sessionStorage.getItem(keptStorageKey(projectId));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return new Set();
  }
}

function writeKeptTryKeys(projectId: string, keys: ReadonlySet<string>): void {
  if (!projectId) return;
  try {
    sessionStorage.setItem(keptStorageKey(projectId), JSON.stringify([...keys]));
  } catch {
    // ignore storage errors
  }
}

function safeTryHref(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (trimmed.startsWith("/")) {
    if (trimmed.length >= 2 && (trimmed[1] === "/" || trimmed[1] === "\\")) return null;
    return trimmed;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function playableTryItems(items: readonly ReturnPlayable[] | null | undefined): ReturnPlayable[] {
  if (!Array.isArray(items)) return [];
  return items.filter(item => Boolean(safeTryHref(item.href)));
}

const SAFE_TRY_ERRORS = new Set([
  "Two builds are already being made. Try again when one is done.",
  "That work is no longer there.",
  "It could not be started. Try again.",
  "It could not be stopped. Try again.",
  "Couldn't save that. Try again.",
  "No Overlord chat is available for this project.",
  "This project has no folder on this computer.",
]);

export function plainTryError(cause: unknown, fallback: string): string {
  const raw = cause instanceof Error ? cause.message.trim() : "";
  if (raw && SAFE_TRY_ERRORS.has(raw)) return raw;
  return fallback;
}

function formatFeedbackText(action: "good" | "back", item: ReturnPlayable, label: string, note?: string): string {
  const ref = isVersionBuild(item) ? item.versionId : (item.href ?? "");
  const suffix = ref ? ` (${ref})` : "";
  if (action === "good") return `Try feedback — It's good: ${label}${suffix}`;
  const cleanNote = (note ?? "").trim();
  return `Try feedback — Send it back: ${label}${suffix}${cleanNote ? `\nNote: ${cleanNote}` : ""}`;
}

function isPartialDigest(digest: ReturnDigest | null | undefined): boolean {
  if (!digest || !Array.isArray(digest.projects)) return false;
  return Boolean(digest.registryFault) || digest.projects.some(proj => !Array.isArray(proj.playable));
}

export function countToTry(digest: ReturnDigest | null | undefined): TryBadgeCount {
  if (!digest || !Array.isArray(digest.projects)) return null;
  let count = 0;
  for (const proj of digest.projects) {
    if (!Array.isArray(proj.playable)) continue;
    const keptForProj = readKeptTryKeys(proj.projectId);
    for (const item of playableTryItems(proj.playable)) {
      if (!isItemKept(item, keptForProj)) count++;
    }
  }
  if (isPartialDigest(digest)) return count > 0 ? `${count}+` : null;
  return count;
}

export function ShellV2PhoneHome({
  views, current, counts, needsTotal, needsUnreadable = 0, unreadableProjects, unreadableByProject, needsIncomplete = false, incompleteProjects, needsLoading, decisions, schedulerFresh = false, teamsLoaded = true, teamsError = false, onRetryTeams,
  onOpenProject, onOpenNeeds, onOpenTryItem, onOpenTryTab, onTryCountChange, now,
}: {
  views: TeamView[];
  current: string | undefined;
  counts: ReadonlyMap<string, number>;
  needsTotal: number | null;
  needsUnreadable?: number;
  unreadableProjects?: ReadonlySet<string>;
  unreadableByProject?: ReadonlyMap<string, number>;
  needsIncomplete?: boolean;
  incompleteProjects?: ReadonlySet<string>;
  needsLoading?: boolean;
  decisions: DecisionItem[];
  schedulerFresh?: boolean;
  teamsLoaded?: boolean;
  teamsError?: boolean;
  onRetryTeams?: () => void;
  onOpenProject: (id: string) => void;
  onOpenNeeds: (projectId?: string) => void;
  onOpenTryItem: (projectId: string, itemKey: string) => void;
  onOpenTryTab: () => void;
  onTryCountChange?: (count: TryBadgeCount) => void;
  now?: number;
}) {
  const live = useLiveness(schedulerFresh);
  const [digest, setDigest] = useState<ReturnDigest | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [showAllTry, setShowAllTry] = useState(false);
  const clock = now ?? Date.now();

  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    fetchReturnDigest({ portfolio: true, signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(result?.projects)) throw new Error("Invalid portfolio digest");
      setDigest(result);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [attempt]);

  const sortedDecisions = useMemo(() => [...decisions].sort((a, b) => a.ts - b.ts), [decisions]);
  const tryRows = useMemo(() => {
    if (!digest) return [];
    const rows: { key: string; projectId: string; projectName: string; item: ReturnPlayable; label: string; kept: boolean }[] = [];
    for (const proj of digest.projects) {
      if (!Array.isArray(proj.playable)) continue;
      const keptForProj = readKeptTryKeys(proj.projectId);
      for (const item of playableTryItems(proj.playable)) {
        rows.push({
          key: `${proj.projectId}:${tryItemKey(item)}`,
          projectId: proj.projectId,
          projectName: proj.name || proj.projectId,
          item,
          label: homeTryLabel(item),
          kept: isItemKept(item, keptForProj),
        });
      }
    }
    return rows;
  }, [digest]);

  const partialFailure = isPartialDigest(digest);
  const toTryCount = tryRows.filter(row => !row.kept).length;
  const tryBadge: TryBadgeCount = !digest ? null : partialFailure ? (toTryCount > 0 ? `${toTryCount}+` : null) : toTryCount;
  useEffect(() => {
    if (digest) onTryCountChange?.(tryBadge);
  }, [digest, tryBadge, onTryCountChange]);
  const tryKpiNum = !digest ? "—" : partialFailure ? (toTryCount > 0 ? `${toTryCount}+` : "—") : String(toTryCount);
  const tryKpiLabel = !digest ? (error ? "couldn't load" : "waiting for you to try") : partialFailure ? "waiting for you to try (partial)" : "waiting for you to try";
  const tryHeaderCount = partialFailure ? (tryRows.length > 0 ? `${tryRows.length}+` : "—") : String(tryRows.length);
  const agentsWorking = views.reduce((sum, v) => sum + (v.running > 0 ? v.running : 0), 0);
  const shownTry = showAllTry ? tryRows : tryRows.slice(0, HOME_TRY_VISIBLE);
  const moreTry = tryRows.length - HOME_TRY_VISIBLE;

  const unreadableProjectKeys = useMemo(() => {
    if (!unreadableProjects || unreadableProjects.size === 0) return null;
    const keys = new Set<string>();
    for (const id of unreadableProjects) {
      const key = id.trim().toLowerCase();
      if (key) keys.add(key);
    }
    return keys.size > 0 ? keys : null;
  }, [unreadableProjects]);

  const needsUnknown = isDecideCountDash(needsTotal, needsUnreadable, needsIncomplete);
  const needsBadgeText = formatDecideCount(needsTotal, needsUnreadable, needsIncomplete);
  const needsPartial = !needsUnknown && (needsUnreadable > 0 || needsIncomplete);
  const showChecking = needsTotal === null && (needsLoading ?? true);

  return <section className="phone-home" aria-label="Home" data-testid="phone-home">
    <div className="phone-home-kpi-strip" role="region" aria-label="Studio status">
      <button type="button" className="phone-home-kpi" data-tone={needsUnknown ? "unknown" : "pink"} data-unknown={needsUnknown || undefined} data-testid="phone-home-kpi-decide" onClick={() => onOpenNeeds()}>
        <span className="phone-home-kpi-num">{needsBadgeText}</span>
        <span className="phone-home-kpi-label">
          {needsUnknown ? <span className="vs-unknown" data-unknown="true">Count unavailable</span> : "to decide"}
        </span>
      </button>
      <button type="button" className="phone-home-kpi" data-tone="amber" data-testid="phone-home-kpi-try" onClick={onOpenTryTab}>
        <span className="phone-home-kpi-num">{tryKpiNum}</span>
        <span className="phone-home-kpi-label">{tryKpiLabel}</span>
      </button>
      <div className="phone-home-kpi" data-tone={live.known ? "mint" : undefined} data-unknown={!live.known || undefined} data-testid="phone-home-kpi-working">
        <span className="phone-home-kpi-num">{live.known ? agentsWorking : "—"}</span>
        <span className="phone-home-kpi-label">
          {live.known ? (agentsWorking === 1 ? "agent working" : "agents working") : <UnknownNote text="status unknown" />}
        </span>
      </div>
    </div>

    <section className="phone-home-section" aria-labelledby="phone-home-needs-title" data-testid="phone-home-needs">
      <div className="phone-home-head">
        <h2 id="phone-home-needs-title" className="mock-px">Needs you</h2>
        <span className="mock-rule" aria-hidden="true" />
        {(needsUnknown || (needsTotal !== null && needsTotal > 0)) && <span className="mock-chip" data-unknown={needsUnknown || undefined}>{needsBadgeText}</span>}
      </div>
      {showChecking ? (
        <p className="phone-home-muted" role="status">Checking what needs you…</p>
      ) : needsTotal === null ? (
        <p className="phone-home-muted" data-state="unknown">Count unavailable — some proposals couldn&apos;t be checked.</p>
      ) : sortedDecisions.length > 0 ? (
        <>
          <div className="phone-home-list">
            {sortedDecisions.slice(0, HOME_DECIDE_VISIBLE).map(item => {
              const wait = formatWaitingDuration(item.ts, clock);
              const waiting = wait === "just now" ? "just now" : wait ? `waiting ${wait}` : null;
              const projName = item.squadName ?? views.find(v => v.team.id.toLowerCase() === item.squad.toLowerCase())?.team.name ?? item.squad;
              return <button key={item.id} type="button" className="phone-home-card phone-home-need-card"
                onClick={() => onOpenNeeds(item.squad)}>
                <div className="phone-home-card-body">
                  <span className="phone-home-card-title"><AskText text={item.ask} /></span>
                  <span className="phone-home-card-meta">
                    {[projName, waiting].filter(Boolean).join(" · ")}
                  </span>
                  {item.decides?.trim() && <span className="phone-home-card-desc"><AskText text={item.decides.trim()} /></span>}
                </div>
                <span className="phone-home-card-cta mock-b1" aria-hidden="true">Review</span>
              </button>;
            })}
          </div>
          {(needsTotal > Math.min(sortedDecisions.length, HOME_DECIDE_VISIBLE) || needsPartial) && (
            <button type="button" className="mock-b2 phone-home-more-btn" onClick={() => onOpenNeeds()}>
              See all {needsBadgeText} in Needs you
            </button>
          )}
        </>
      ) : needsTotal > 0 ? (
        <div className="phone-home-card">
          <div className="phone-home-card-body">
            <span className="phone-home-card-title">
              {needsPartial
                ? `${needsBadgeText} items wait`
                : `${needsTotal} ${needsTotal === 1 ? "item waits" : "items wait"}`} for your answer
            </span>
            <span className="phone-home-card-meta">
              {needsPartial ? "Some proposals couldn't be checked. Open Needs you to review." : "Open Needs you to review and answer."}
            </span>
          </div>
          <button type="button" className="mock-b1" onClick={() => onOpenNeeds()}>Open</button>
        </div>
      ) : needsUnknown ? (
        <p className="phone-home-muted" data-state="unknown">Count unavailable — some proposals couldn&apos;t be checked.</p>
      ) : (
        <p className="phone-home-muted">Nothing needs you right now.</p>
      )}
    </section>

    <section className="phone-home-section" aria-labelledby="phone-home-try-title" data-testid="phone-home-try">
      <div className="phone-home-head">
        <h2 id="phone-home-try-title" className="mock-px">Ready to try</h2>
        <span className="mock-rule" aria-hidden="true" />
        {digest && (tryRows.length > 0 || partialFailure) && <span className="phone-home-count-pill">{tryHeaderCount}</span>}
      </div>
      {error && (
        <div className="phone-home-alert" role="alert">
          <span>{digest ? "Could not refresh playable results. Showing the last list." : "Could not load playable results."}</span>
          <button type="button" className="mock-b2" onClick={() => setAttempt(n => n + 1)}>Retry</button>
        </div>
      )}
      {partialFailure && (
        <div className="phone-home-alert" role="alert">
          <span>{digest?.registryFault?.title || "Some project results are unavailable."}</span>
          {!error && <button type="button" className="mock-b2" onClick={() => setAttempt(n => n + 1)}>Retry</button>}
        </div>
      )}
      {!digest && !error ? (
        <p className="phone-home-muted" role="status">Loading playable results…</p>
      ) : tryRows.length === 0 && !error && !partialFailure ? (
        <p className="phone-home-muted">Nothing ready to try yet.</p>
      ) : tryRows.length > 0 && (
        <>
          <div className="phone-home-list">
            {shownTry.map(row => (
              <article key={row.key} className="phone-home-card phone-home-try-card">
                <div className="phone-home-card-body">
                  <span className="phone-home-card-title">{row.label}</span>
                  <span className="phone-home-card-meta">
                    <span className="phone-home-proj-tag">{row.projectName}</span>
                    {row.item.noteCount ? <span className="phone-home-count-pill">{row.item.noteCount} {row.item.noteCount === 1 ? "note" : "notes"}</span> : null}
                    {row.kept && <span className="phone-try-kept-pill">Kept</span>}
                  </span>
                </div>
                <button type="button" className="mock-b2" aria-label={`Try ${row.label} in ${row.projectName}`}
                  onClick={() => onOpenTryItem(row.projectId, tryItemKey(row.item))}>Try it</button>
              </article>
            ))}
          </div>
          {moreTry > 0 && (
            <button type="button" className="mock-b2 phone-home-more-btn" aria-expanded={showAllTry}
              onClick={() => setShowAllTry(v => !v)}>
              {showAllTry ? "Show fewer" : `Show ${moreTry} more`}
            </button>
          )}
        </>
      )}
    </section>

    <section className="phone-home-section" aria-labelledby="phone-home-projects-title" data-testid="phone-home-projects">
      <div className="phone-home-head">
        <h2 id="phone-home-projects-title" className="mock-px">Projects</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      {!teamsLoaded && teamsError ? (
        <div className="phone-home-alert" role="alert">
          <span>Could not load projects.</span>
          {onRetryTeams && <button type="button" className="mock-b2" onClick={onRetryTeams}>Retry</button>}
        </div>
      ) : !teamsLoaded ? (
        <p className="phone-home-muted" role="status">Loading projects…</p>
      ) : views.length === 0 ? (
        <p className="phone-home-muted">No projects yet.</p>
      ) : (
        <div className="phone-home-list">
          {views.map(({ team, running, needsYou }) => {
            const name = team.name || team.id;
            const projectKey = team.id.toLowerCase();
            const projCount = needsTotal === null ? null : (counts.get(projectKey) ?? needsYou);
            const projectIncomplete = isProjectDecideIncomplete(needsIncomplete, incompleteProjects, projectKey);
            // Only scope global unreadable counts when explicit per-project unreadable attribution is provided.
            // Missing/empty/partial attribution and proposal-only incompleteProjects fail closed to conservative unknown.
            const projectUnreadable = unreadableByProject !== undefined
              ? projectUnreadableCount(needsUnreadable, unreadableByProject, projectKey)
              : needsUnreadable > 0 && (!unreadableProjectKeys || unreadableProjectKeys.has(projectKey))
                ? needsUnreadable
                : 0;
            const projDash = isDecideCountDash(projCount, projectUnreadable, projectIncomplete);
            const projFormatted = formatDecideCount(projCount, projectUnreadable, projectIncomplete);
            const tileBg = team.color || "var(--panel-hi)";
            const tileInk = team.color ? inkFor(team.color) : "var(--text)";
            const isCurrent = current === team.id;
            return <article key={team.id} className="phone-home-card phone-home-project-card" data-current={isCurrent || undefined}>
              <div className="phone-home-tile" style={{ background: tileBg, color: tileInk }} aria-hidden="true">
                {railInitials(name)}
              </div>
              <div className="phone-home-card-body">
                <h3 className="phone-home-project-name">{name}</h3>
                <p className="phone-home-card-meta">
                  <span data-state={live.known ? (running > 0 ? "running" : "idle") : "unknown"}>
                    {live.known ? `${running} running` : <UnknownNote text={`status unknown${running > 0 ? ` · last known ${running} running` : ""}`} />}
                  </span>
                  {" · "}
                  <span
                    data-state={projDash ? "unknown" : projCount! > 0 ? "attn" : "idle"}
                    data-testid="phone-home-project-needs"
                    aria-label={projDash ? `Can't check what needs you in ${name}` : undefined}
                  >
                    {projDash ? "Count unavailable" : `${projFormatted} need you`}
                  </span>
                </p>
              </div>
              {isCurrent
                ? <button type="button" className="mock-b2" aria-label={`Open ${name} chat`} onClick={() => onOpenProject(team.id)}>Open chat</button>
                : <button type="button" className="mock-b2" aria-label={`Open ${name}`} onClick={() => onOpenProject(team.id)}>Open</button>}
            </article>;
          })}
        </div>
      )}
    </section>
  </section>;
}

type PendingVerdict = { key: string; kind: "good" | "back" };
type ItemFeedback = { text: string; tone: "ok" | "error" };

export function ShellV2PhoneTry({
  project, projectView, initialItemKey, initialItemProject, onConsumeInitialItem, onTryCountChange,
}: {
  project: string | undefined;
  projectView?: TeamView;
  initialItemKey?: string | null;
  initialItemProject?: string | null;
  onConsumeInitialItem?: (project: string, key: string) => void;
  onTryCountChange?: (count: TryBadgeCount) => void;
}) {
  const [result, setResult] = useState<{ project: string; value: ReturnProject | null; fault?: string; error?: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingVerdict | null>(null);
  const [note, setNote] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [keptKeys, setKeptKeys] = useState<Set<string>>(() => (project ? readKeptTryKeys(project) : new Set()));
  const keptKeysRef = useRef(keptKeys);
  keptKeysRef.current = keptKeys;
  const [feedback, setFeedback] = useState<Record<string, ItemFeedback>>({});
  const [options, setOptions] = useState<TryOption[]>([]);
  const [optionsRev, setOptionsRev] = useState(0);
  const [stoppingRef, setStoppingRef] = useState<string | null>(null);
  const [startingRef, setStartingRef] = useState<string | null>(null);
  const [optionFeedback, setOptionFeedback] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resettingSave, setResettingSave] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const [frameVisit, setFrameVisit] = useState(0);
  const viewerFrameRef = useRef<HTMLIFrameElement>(null);
  const getViewerWindow = useCallback(() => viewerFrameRef.current?.contentWindow, []);
  const { resetProjectSave } = useTrySaveVault({ projectId: project, getMainWindow: getViewerWindow });
  const inFlight = useRef(false);
  const closingViewer = useRef(false);
  const preparedSends = useRef<Map<string, () => Promise<void>>>(new Map());
  const lastDigestRef = useRef<ReturnDigest | null>(null);
  const listRef = useRef<HTMLElement>(null);
  const viewerBackRef = useRef<HTMLButtonElement>(null);
  const savedScrollRef = useRef(0);
  const lastOpenedKeyRef = useRef<string | null>(null);
  const lastOpenedIndexRef = useRef(-1);
  const wasViewerOpenRef = useRef(false);
  const shown = result?.project === project ? result : undefined;

  useEffect(() => {
    const loaded = project ? readKeptTryKeys(project) : new Set<string>();
    keptKeysRef.current = loaded;
    setKeptKeys(loaded);
  }, [project]);

  useEffect(() => {
    if (!project) return;
    const controller = new AbortController();
    setRefreshing(true);
    fetchReturnDigest({ project, portfolio: true, signal: controller.signal }).then(digest => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(digest?.projects)) throw new Error("Invalid return digest");
      lastDigestRef.current = digest;
      onTryCountChange?.(countToTry(digest));
      const value = digest.projects.find(item => item.projectId.toLowerCase() === project.toLowerCase()) ?? null;
      const fault = digest.registryFault ? (digest.registryFault.title || "Some project results are unavailable.") : undefined;
      setResult({ project, value, fault, error: false });
    }).catch(() => {
      if (controller.signal.aborted) return;
      setResult(prev => (
        prev?.project === project
          ? { ...prev, error: true }
          : { project, value: null, error: true }
      ));
    }).finally(() => {
      if (!controller.signal.aborted) setRefreshing(false);
    });
    return () => controller.abort();
  }, [project, attempt, onTryCountChange]);

  const anyBuilding = options.some(opt => opt.state === "building");
  useEffect(() => {
    if (!project) { setOptions([]); return; }
    const controller = new AbortController();
    const load = () => fetchTryOptions(project, controller.signal).then(next => {
      if (!controller.signal.aborted) setOptions(next);
    }).catch(() => { /* Digest cards still work if try-builds is unavailable. */ });
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, anyBuilding ? 3_000 : 30_000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [project, anyBuilding, optionsRev, attempt]);

  const playable = useMemo(() => playableTryItems(shown?.value?.playable), [shown]);
  const projectName = shown?.value?.name || projectView?.team.name || project || "";
  const openIndex = openKey ? playable.findIndex(item => tryItemKey(item) === openKey) : -1;
  const openItem = openIndex >= 0 ? playable[openIndex] : null;
  const viewerOpen = Boolean(openItem && openItem.href);
  if (openIndex >= 0) lastOpenedIndexRef.current = openIndex;

  const openLabel = openItem ? homeTryLabel(openItem) : "";
  const openSafeHref = openItem?.href ? safeTryHref(openItem.href) : null;
  const openBuildVersionId = openItem ? (openItem.kind === "version" ? openItem.versionId : tryItemKey(openItem)) : "";
  const openBuild = useMemo<TryBuild | null>(() => (
    openSafeHref
      ? { versionId: openBuildVersionId, label: openLabel, href: openSafeHref }
      : null
  ), [openBuildVersionId, openLabel, openSafeHref]);
  const openFrameTarget = useTryFrameHref(project ?? "", openBuild, Boolean(viewerOpen && project && openBuild), frameVisit);
  const openOption = openItem && openItem.kind === "version"
    ? options.find(opt => (openItem.branch && opt.ref === openItem.branch) || opt.versionId === openItem.versionId) ?? null
    : null;

  async function handleStopOption(opt: TryOption) {
    if (!project || stoppingRef) return;
    setStoppingRef(opt.ref);
    setOptionFeedback(null);
    try {
      await stopTryOption(project, opt.ref);
      setOptions(current => current.map(item => item.ref === opt.ref ? { ...item, state: "ready", versionId: undefined, startedAt: undefined, error: undefined } : item));
      setOptionsRev(v => v + 1);
      if (viewerOpen && openOption?.ref === opt.ref) closeViewer();
      refresh();
    } catch (cause) {
      setOptionFeedback({ text: plainTryError(cause, "It could not be stopped. Try again."), tone: "error" });
    } finally {
      setStoppingRef(null);
    }
  }

  async function handleRetryOption(opt: TryOption) {
    if (!project || startingRef) return;
    setStartingRef(opt.ref);
    setOptionFeedback(null);
    try {
      await startTryOption(project, opt.ref);
      setOptions(current => current.map(item => item.ref === opt.ref ? { ...item, state: "building", error: undefined } : item));
      setOptionsRev(v => v + 1);
    } catch (cause) {
      setOptionFeedback({ text: plainTryError(cause, "It could not be started. Try again."), tone: "error" });
    } finally {
      setStartingRef(null);
    }
  }

  async function handleResetSave() {
    if (!project || resettingSave) return;
    setResettingSave(true);
    setConfirmReset(false);
    setSaveFeedback(null);
    try {
      await resetProjectSave();
      setFrameVisit(v => v + 1);
      setSaveFeedback({ text: "Save reset for this project.", tone: "ok" });
    } catch {
      setSaveFeedback({ text: "Could not reset the save. Try again.", tone: "error" });
    } finally {
      setResettingSave(false);
    }
  }

  useLayoutEffect(() => {
    if (!wasViewerOpenRef.current && viewerOpen) {
      if (listRef.current?.contains(document.activeElement) && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      viewerBackRef.current?.focus({ preventScroll: true });
    }
    if (wasViewerOpenRef.current && !viewerOpen) {
      const list = listRef.current;
      if (list) {
        list.scrollTop = savedScrollRef.current;
        const cards = Array.from(list.querySelectorAll<HTMLElement>("[data-try-key]"));
        const targetKey = lastOpenedKeyRef.current;
        const exactCard = targetKey ? cards.find(el => el.getAttribute("data-try-key") === targetKey) : undefined;
        const fallbackCard = !exactCard && cards.length > 0
          ? cards[Math.min(Math.max(0, lastOpenedIndexRef.current), cards.length - 1)]
          : undefined;
        const targetBtn = (exactCard ?? fallbackCard)?.querySelector<HTMLElement>("[data-try-open]")
          ?? list.querySelector<HTMLButtonElement>("button:not(:disabled)")
          ?? list;
        targetBtn.focus({ preventScroll: true });
      }
      lastOpenedKeyRef.current = null;
    }
    wasViewerOpenRef.current = viewerOpen;
  }, [viewerOpen]);

  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      if (isPhoneBackPop(e)) return;
      closingViewer.current = false;
      const viewerKey = typeof history !== "undefined" ? history.state?.phoneTryViewer : null;
      if (!inFlight.current) {
        setPending(null);
        setNote("");
      }
      setOpenKey(typeof viewerKey === "string" && viewerKey ? viewerKey : null);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Leaving the Try tab (or switching projects) while the viewer is open must pop its history entry so Back never lands on a dead entry.
  useEffect(() => () => {
    if (typeof window !== "undefined" && typeof history !== "undefined" && !closingViewer.current && history.state?.phoneTryViewer) {
      history.back();
    }
  }, []);

  function openViewer(key: string) {
    clearPending();
    setConfirmReset(false);
    setSaveFeedback(null);
    if (!viewerOpen) savedScrollRef.current = listRef.current?.scrollTop ?? 0;
    lastOpenedKeyRef.current = key;
    const idx = playable.findIndex(item => tryItemKey(item) === key);
    if (idx >= 0) lastOpenedIndexRef.current = idx;
    if (typeof window !== "undefined" && typeof history !== "undefined") {
      const base = history.state && typeof history.state === "object" ? history.state : {};
      if (base.phoneTryViewer !== key) {
        history.pushState({ ...base, phoneTryViewer: key }, "", location.href);
      }
    }
    setOpenKey(key);
  }

  function closeViewer() {
    clearPending();
    if (typeof window !== "undefined" && typeof history !== "undefined" && history.state?.phoneTryViewer) {
      if (closingViewer.current) return;
      closingViewer.current = true;
      window.addEventListener("popstate", () => { closingViewer.current = false; }, { once: true });
      history.back();
      return;
    }
    setOpenKey(null);
  }

  useEffect(() => {
    if (!project || !initialItemKey || !shown || shown.error) return;
    const targetProject = initialItemProject ?? project;
    if (targetProject.toLowerCase() !== project.toLowerCase()) return;
    if (shown.project.toLowerCase() !== targetProject.toLowerCase()) return;
    const match = playable.find(item => tryItemKey(item) === initialItemKey);
    if (match && safeTryHref(match.href)) {
      openViewer(initialItemKey);
    }
    onConsumeInitialItem?.(targetProject, initialItemKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, initialItemKey, initialItemProject, shown, playable, onConsumeInitialItem]);

  function refresh() {
    setRefreshing(true);
    setAttempt(value => value + 1);
  }

  function clearPending() {
    if (inFlight.current) return;
    setPending(null);
    setNote("");
  }

  function startVerdict(item: ReturnPlayable, kind: "good" | "back") {
    if (inFlight.current) return;
    const key = tryItemKey(item);
    setFeedback(prev => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setPending({ key, kind });
    if (kind === "back") setNote("");
  }

  async function confirmGood(item: ReturnPlayable) {
    if (!project || inFlight.current) return;
    const key = tryItemKey(item);
    const label = homeTryLabel(item);
    inFlight.current = true;
    setBusyKey(key);
    try {
      if (isVersionBuild(item)) {
        await keepTry(project, item.versionId, buildKeepRef(item.versionId));
      } else {
        const coord = projectView ? skyZonesFor(projectView).overlord.member?.agent : null;
        if (!coord) throw new Error("No Overlord chat is available for this project.");
        const sendKey = `good:${project}:${key}`;
        let send = preparedSends.current.get(sendKey);
        if (!send) {
          send = prepareMessage(coord.id, formatFeedbackText("good", item, label));
          preparedSends.current.set(sendKey, send);
        }
        await send();
        preparedSends.current.delete(sendKey);
      }
      const nextKept = new Set(keptKeysRef.current);
      nextKept.add(key);
      keptKeysRef.current = nextKept;
      writeKeptTryKeys(project, nextKept);
      setKeptKeys(nextKept);
      if (lastDigestRef.current) onTryCountChange?.(countToTry(lastDigestRef.current));
      setPending(null);
      setFeedback(prev => ({
        ...prev,
        [key]: { text: isVersionBuild(item) ? "Marked good." : "Sent \"It's good\" to Overlord.", tone: "ok" },
      }));
    } catch (cause) {
      setFeedback(prev => ({
        ...prev,
        [key]: { text: plainTryError(cause, "Couldn't save that. Check your connection and try again."), tone: "error" },
      }));
    } finally {
      inFlight.current = false;
      setBusyKey(null);
    }
  }

  async function confirmSendBack(item: ReturnPlayable) {
    if (!project || inFlight.current) return;
    const trimmed = note.trim();
    if (!trimmed) return;
    const key = tryItemKey(item);
    const label = homeTryLabel(item);
    const coord = projectView ? skyZonesFor(projectView).overlord.member?.agent : null;
    if (!coord) {
      setFeedback(prev => ({
        ...prev,
        [key]: { text: "No Overlord chat is available for this project.", tone: "error" },
      }));
      return;
    }
    inFlight.current = true;
    setBusyKey(key);
    try {
      const sendKey = `back:${project}:${key}:${trimmed}`;
      let send = preparedSends.current.get(sendKey);
      if (!send) {
        send = prepareMessage(coord.id, formatFeedbackText("back", item, label, trimmed));
        preparedSends.current.set(sendKey, send);
      }
      await send();
      preparedSends.current.delete(sendKey);
      setPending(null);
      setNote("");
      setFeedback(prev => ({
        ...prev,
        [key]: { text: "Sent back to Overlord.", tone: "ok" },
      }));
    } catch (cause) {
      setFeedback(prev => ({
        ...prev,
        [key]: { text: plainTryError(cause, "Couldn't send feedback. Check your connection and try again."), tone: "error" },
      }));
    } finally {
      inFlight.current = false;
      setBusyKey(null);
    }
  }

  function renderVerdictControls(item: ReturnPlayable, scope: "list" | "viewer", stopOption?: TryOption | null) {
    const key = tryItemKey(item);
    const label = homeTryLabel(item);
    const kept = isItemKept(item, keptKeys);
    const itemPending = pending?.key === key ? pending : null;
    const busy = busyKey === key;
    const itemFeedback = feedback[key];
    const noteId = scope === "viewer" ? `phone-try-viewer-note-${key}` : `phone-try-note-${key}`;

    return <div className="phone-try-verdict-wrap">
      {itemPending?.kind === "good" && (
        <div className="phone-try-confirm" role="group" aria-label={`Confirm marking ${label} good`}>
          <p>Mark “{label}” as good?</p>
          <div className="phone-try-confirm-actions">
            <button type="button" className="mock-b1" disabled={busy} onClick={() => void confirmGood(item)}>
              {busy ? "Saving…" : "Yes, it's good"}
            </button>
            <button type="button" className="mock-b2" disabled={busy} onClick={clearPending}>Cancel</button>
          </div>
        </div>
      )}
      {itemPending?.kind === "back" && (
        <div className="phone-try-confirm" role="group" aria-label={`Send ${label} back with a note`}>
          <label className="phone-try-note-label" htmlFor={noteId}>What needs fixing?</label>
          <textarea
            id={noteId}
            className="phone-try-note-input"
            rows={2}
            maxLength={1000}
            value={note}
            disabled={busy}
            placeholder="Write a short note for Overlord…"
            onChange={event => setNote(event.target.value)}
          />
          <div className="phone-try-confirm-actions">
            <button type="button" className="mock-b1" disabled={busy || !note.trim()} onClick={() => void confirmSendBack(item)}>
              {busy ? "Sending…" : "Confirm send back"}
            </button>
            <button type="button" className="mock-b2" disabled={busy} onClick={clearPending}>Cancel</button>
          </div>
        </div>
      )}
      {!itemPending && (
        <div className="phone-try-verdict-actions">
          {kept
            ? <span className="phone-try-kept-pill" data-testid="phone-try-kept">Kept</span>
            : <button type="button" className="mock-b2" disabled={busyKey !== null} onClick={() => startVerdict(item, "good")}>It's good</button>}
          <button type="button" className="mock-b2" disabled={busyKey !== null} onClick={() => startVerdict(item, "back")}>Send it back</button>
          {stopOption && (stopOption.state === "running" || stopOption.state === "building") && (
            <button type="button" className="mock-t phone-try-reset-btn" disabled={stoppingRef === stopOption.ref} onClick={() => void handleStopOption(stopOption)}>
              {stoppingRef === stopOption.ref ? "Stopping…" : "Stop"}
            </button>
          )}
        </div>
      )}
      {itemFeedback && (
        <p className="phone-try-feedback" data-tone={itemFeedback.tone} role={itemFeedback.tone === "error" ? "alert" : "status"}>
          {itemFeedback.text}
        </p>
      )}
    </div>;
  }

  if (!project) return <p className="shell-v2-phone-cards phone-home-muted">Select a project to see its playable results.</p>;

  const statusOptions = options.filter(opt => opt.state === "building" || opt.state === "failed");
  const openExternalHref = openFrameTarget.href ?? openSafeHref;

  return <>
    <section
      ref={listRef}
      className="phone-try"
      aria-label="Playable results"
      data-testid="phone-try"
      tabIndex={-1}
      hidden={viewerOpen}
      aria-hidden={viewerOpen || undefined}
      inert={viewerOpen || undefined}
    >
      <div className="phone-home-head">
        <h2 className="mock-px">Playable results</h2>
        <span className="mock-rule" aria-hidden="true" />
        {!shown?.error && !shown?.fault && (
          <button type="button" className="mock-b2" disabled={!shown || refreshing} onClick={refresh}>
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
        )}
      </div>
      {shown && !shown.error && (playable.length > 0 || shown.fault) && (
        <p className="phone-try-scope" data-testid="phone-try-count">
          {shown.fault ? (playable.length > 0 ? `${playable.length}+` : "—") : playable.length} for {projectName}
        </p>
      )}
      {shown?.fault && (
        <div className="phone-home-alert" role="alert">
          <span>{shown.fault}</span>
          {!shown.error && <button type="button" className="mock-b2" disabled={refreshing} onClick={refresh}>Retry</button>}
        </div>
      )}
      {shown?.error && (
        <div className="phone-home-alert" role="alert">
          <span>{playable.length > 0 ? "Could not refresh playable results. Showing the last list." : "Playable results are unavailable. Tap Retry to try again."}</span>
          <button type="button" className="mock-b2" disabled={refreshing} onClick={refresh}>Retry</button>
        </div>
      )}
      {optionFeedback && (
        <div className="phone-home-alert" role={optionFeedback.tone === "error" ? "alert" : "status"}>
          <span>{optionFeedback.text}</span>
        </div>
      )}
      {statusOptions.map(opt => (
        <div key={opt.ref} className="phone-home-alert" data-testid="phone-try-option-status" role={opt.state === "failed" ? "alert" : "status"}>
          <span>
            {opt.state === "building"
              ? `Building ${opt.title || opt.ref}…`
              : `${opt.title || opt.ref}: ${opt.error || "It could not be built as a web page."}`}
          </span>
          {opt.state === "building" ? (
            <button type="button" className="mock-b2" disabled={stoppingRef === opt.ref} onClick={() => void handleStopOption(opt)}>
              {stoppingRef === opt.ref ? "Stopping…" : "Stop"}
            </button>
          ) : (
            <button type="button" className="mock-b2" disabled={startingRef === opt.ref} onClick={() => void handleRetryOption(opt)}>
              {startingRef === opt.ref ? "Starting…" : "Try again"}
            </button>
          )}
        </div>
      ))}
      {!shown ? (
        <p className="phone-home-muted" role="status">Loading playable results…</p>
      ) : playable.length === 0 && !shown.error ? (
        <p className="phone-home-muted">No playable results yet.</p>
      ) : playable.length > 0 && (
        <div className="phone-try-list">
          {playable.map(item => {
            const key = tryItemKey(item);
            const label = homeTryLabel(item);
            return <article key={key} className="phone-try-card" data-testid="phone-try-card" data-try-key={key}>
              <div className="phone-try-card-top">
                <div className="phone-home-card-body">
                  <h3 className="phone-try-card-title">{label}</h3>
                  <div className="phone-home-card-meta">
                    <span className="phone-home-proj-tag">{tryItemKindLabel(item)}</span>
                    {item.noteCount ? <span className="phone-home-count-pill">{item.noteCount} {item.noteCount === 1 ? "note" : "notes"}</span> : null}
                  </div>
                </div>
                <button type="button" className="mock-b1" data-try-open="" aria-label={`Try ${label}`}
                  onClick={() => openViewer(key)}>Try it</button>
              </div>
              {renderVerdictControls(
                item,
                "list",
                item.kind === "version"
                  ? options.find(opt => (item.branch && opt.ref === item.branch) || opt.versionId === item.versionId) ?? null
                  : null,
              )}
            </article>;
          })}
        </div>
      )}
    </section>
    {viewerOpen && openItem && (
      <section className="phone-try-viewer" aria-label={`Trying ${openLabel}`} data-testid="phone-try-viewer">
        <header className="phone-try-viewer-bar">
          <button ref={viewerBackRef} type="button" className="mock-b2 phone-try-viewer-back" aria-label="Back to Try" onClick={closeViewer}>← Back</button>
          <h2 className="phone-try-viewer-title">{openLabel}</h2>
          {openExternalHref && !openFrameTarget.relay && (
            <a className="mock-t phone-try-viewer-ext" href={openExternalHref} target="_blank" rel="noopener noreferrer" aria-label={`Open ${openLabel} externally`}>Open ↗</a>
          )}
        </header>
        <div className="phone-try-stage">
          {!openSafeHref
            ? <div className="phone-try-elsewhere" role="alert">
                <p>This link can't be opened here.</p>
              </div>
            : openFrameTarget.pending
                ? <div className="phone-try-elsewhere" role="status">
                    <p>Opening build…</p>
                  </div>
                : openFrameTarget.href
                  ? <TrySandboxedFrame frameRef={viewerFrameRef} key={`${openKey}:${frameVisit}`} src={openFrameTarget.href} title={openLabel} expiresAt={openFrameTarget.expiresAt} onRetry={openFrameTarget.retry} />
                  : openFrameTarget.relay
                    ? <div className="phone-try-elsewhere" role="status">
                        <p>Couldn't open this build from here. Check your connection and try again.</p>
                        <button type="button" className="mock-b2" onClick={openFrameTarget.retry}>Try again</button>
                      </div>
                    : <div className="phone-try-elsewhere" role="status">
                        <p>This build opens only on the computer that runs VibeSquad.</p>
                        <a className="mock-b2" href={openSafeHref} target="_blank" rel="noopener noreferrer">Open link</a>
                      </div>}
        </div>
        <div className="phone-try-viewer-footer">
          {renderVerdictControls(openItem, "viewer")}
          <div className="phone-try-save-row">
            {confirmReset ? (
              <span className="phone-try-save-confirm" role="group" aria-label="Confirm reset save">
                <button type="button" className="mock-b2" disabled={resettingSave} onClick={() => void handleResetSave()}>
                  {resettingSave ? "Resetting…" : "Confirm reset"}
                </button>
                <button type="button" className="mock-b2" disabled={resettingSave} onClick={() => setConfirmReset(false)}>Cancel</button>
              </span>
            ) : (
              <button type="button" className="mock-t phone-try-reset-btn" disabled={resettingSave} onClick={() => setConfirmReset(true)}>
                Reset save
              </button>
            )}
            {openOption && (openOption.state === "running" || openOption.state === "building") && (
              <button type="button" className="mock-t phone-try-reset-btn" disabled={stoppingRef === openOption.ref} onClick={() => void handleStopOption(openOption)}>
                {stoppingRef === openOption.ref ? "Stopping…" : "Stop"}
              </button>
            )}
            <span className="phone-try-save-note">Saves stay on this device for now.</span>
          </div>
          {saveFeedback && (
            <p className="phone-try-feedback" data-tone={saveFeedback.tone} role={saveFeedback.tone === "error" ? "alert" : "status"}>
              {saveFeedback.text}
            </p>
          )}
        </div>
      </section>
    )}
  </>;
}
