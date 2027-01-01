import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { ActiveSelection, Crumb } from "./BoringAde";
import { spendPillText, type SpendSummary } from "./shellV2Logic";
import { UtilityIcon } from "./utilityIcons";
import { formatDecideCount, isDecideCountDash } from "./decideCounts";

type Action = (event: MouseEvent<HTMLButtonElement>) => void;
type Props = {
  selection: ActiveSelection;
  crumbs: readonly Crumb[];
  projectCrumb: boolean;
  projects: readonly { id: string; name: string }[];
  attentionCount: number | null;
  attentionUnreadable?: number;
  attentionIncomplete?: boolean;
  attentionError: boolean;
  decisionRefreshError?: boolean;
  onHome?: Action;
  onTry?: Action;
  onDecide: Action;
  onConference?: Action;
  onSearch: Action;
  onLeave?: (trigger: HTMLButtonElement) => void;
  onReturn?: (trigger: HTMLButtonElement) => void;
  onUsage: Action;
  onSettings: Action;
  onProject: (id: string) => void;
  onLane: () => void;
  /** Shell v2 only. Undefined in Classic, so the bar is unchanged there; null while the scheduler read is pending. */
  spend?: SpendSummary | null;
  /** Shown in the More group while Classic is on: the one way into Shell v2. */
  onShellV2?: Action;
};

type Disclosure = "projects" | "crumb" | "more";

export function BoringStationBar({
  selection, crumbs, projectCrumb, projects, attentionCount, attentionUnreadable = 0, attentionIncomplete = false, attentionError, decisionRefreshError,
  onHome, onTry, onDecide, onConference, onSearch, onLeave, onReturn, onUsage, onSettings, onProject, onLane, spend, onShellV2,
}: Props) {
  const [open, setOpen] = useState<Disclosure | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const disclosure = useRef<HTMLDivElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector("button")?.focus();
    const dismiss = (event: Event) => {
      if (!disclosure.current?.contains(event.target as Node)) setOpen(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(null);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const toggle = (id: Disclosure, event: MouseEvent<HTMLButtonElement>) => {
    trigger.current = event.currentTarget;
    setOpen(open === id ? null : id);
  };
  const closeToTrigger = () => {
    setOpen(null);
    trigger.current?.focus();
  };

  const projectList = (id: "projects" | "crumb") => open === id && (
    <div ref={panel} id={`station-${id}-list`} className="station-popover" role="group" aria-label="Projects">
      {projects.map(project => (
        <button type="button" key={project.id} title={project.name}
          className={project.id === selection.teamId ? "station-current-project" : undefined}
          onClick={() => { closeToTrigger(); onProject(project.id); }}>
          {project.name}
        </button>
      ))}
      {projects.length === 0 && <span className="station-empty">No projects</span>}
    </div>
  );

  const overflowAction = (action: Action, event: MouseEvent<HTMLButtonElement>) => {
    if (open === "more") closeToTrigger();
    action(event);
  };

  const dialogAction = (action: (button: HTMLButtonElement) => void, event: MouseEvent<HTMLButtonElement>) => {
    const returnTo = open === "more" ? trigger.current ?? event.currentTarget : event.currentTarget;
    if (open === "more") closeToTrigger();
    action(returnTo);
  };

  return (
    <header className="boring-station-bar" data-testid="boring-station-bar">
      <nav className="station-actions" aria-label="Stations">
        {onHome && <button type="button" className="station-button" title="Home" aria-label="Home" onClick={onHome}
          aria-current={selection.mode === "home" ? "page" : undefined}>
          <UtilityIcon kind="home" className="station-icon" /><span className="station-label">Home</span>
        </button>}
        <button type="button" className="station-button" title={`Decide · ${formatDecideCount(attentionCount, attentionUnreadable, attentionIncomplete)}${decisionRefreshError ? " (refresh failed)" : ""}`} onClick={onDecide} data-testid="boring-decisions-nav"
          aria-label={`Decide, ${attentionCount === null ? "count unknown" : (attentionUnreadable > 0 || attentionIncomplete) ? (attentionCount > 0 ? `${attentionCount}+ open, ${attentionUnreadable > 0 ? `${attentionUnreadable} ${attentionUnreadable === 1 ? "chat" : "chats"} unreadable` : "proposals incomplete"}` : "count unavailable") : `${attentionCount} open`}${decisionRefreshError ? ", refresh failed" : ""}`}
          aria-current={selection.mode === "decisions" ? "page" : undefined}>
          <UtilityIcon kind="decide" className="station-icon" /><span className="station-label">Decide</span>
          <span data-testid="boring-decisions-nav-count" className="station-count"
            data-tone={attentionError || decisionRefreshError ? "error" : isDecideCountDash(attentionCount, attentionUnreadable, attentionIncomplete) ? "unknown" : attentionCount ? "attention" : undefined}>{`· ${formatDecideCount(attentionCount, attentionUnreadable, attentionIncomplete)}`}</span>
        </button>
        {onTry && <button type="button" className="station-button" title="Try" aria-label="Try" onClick={onTry}>
          <UtilityIcon kind="try" className="station-icon" /><span className="station-label">Try</span>
        </button>}
        {onConference && <button type="button" className="station-button" title="Conference" aria-label="Conference" onClick={onConference}>
          <UtilityIcon kind="conference" className="station-icon" /><span className="station-label">Conference</span>
        </button>}
        <button type="button" className="station-button" data-testid="boring-sidebar-search-btn" title="Command palette (Ctrl+K)"
          aria-label="Search (Ctrl+K)" aria-keyshortcuts="Control+K" onClick={onSearch}>
          <UtilityIcon kind="search" className="station-icon" /><span className="station-label">Search</span>
          <kbd className="boring-kbd station-label" aria-hidden="true">Ctrl+K</kbd>
        </button>
        <div className="station-projects" ref={open === "projects" ? disclosure : undefined}>
          <button type="button" className="station-button" title="Projects" aria-label="Projects"
            aria-expanded={open === "projects"} aria-controls={open === "projects" ? "station-projects-list" : undefined}
            onClick={event => toggle("projects", event)}>
            <UtilityIcon kind="projects" className="station-icon" /><span className="station-label" aria-hidden="true">Projects ▾</span>
          </button>
          {projectList("projects")}
        </div>
        <div className="station-more" ref={open === "more" ? disclosure : undefined}>
          <button type="button" className="station-button station-more-trigger" title="More stations" aria-label="More stations"
            aria-expanded={open === "more"} aria-controls="station-more-list" onClick={event => toggle("more", event)}>
            <UtilityIcon kind="more" className="station-more-icon" />
          </button>
          <div ref={open === "more" ? panel : undefined} id="station-more-list" className="station-secondary" data-open={open === "more"}>
            {onLeave && <button type="button" className="station-button" aria-haspopup="dialog" data-testid="boring-topbar-leave-btn"
              onClick={event => dialogAction(onLeave, event)}>Before you leave</button>}
            {onReturn && <button type="button" className="station-button" aria-haspopup="dialog" data-testid="boring-topbar-return-btn"
              onClick={event => dialogAction(onReturn, event)}>While you were away</button>}
            <button type="button" className="station-button" aria-label="Usage & workflows" data-testid="boring-usage-btn"
              aria-current={selection.mode === "usage" ? "page" : undefined}
              onClick={event => overflowAction(onUsage, event)}>Usage</button>
            <button type="button" className="station-button" data-testid="boring-settings-btn"
              onClick={event => overflowAction(onSettings, event)}>Settings</button>
            {onShellV2 && <button type="button" className="station-button" data-testid="boring-shell-v2-btn" title="Try the Shell v2 frame. Back to Classic is one tap."
              onClick={event => overflowAction(onShellV2, event)}>Shell v2</button>}
          </div>
        </div>
      </nav>
      <nav className="station-breadcrumb" data-testid="boring-breadcrumb" aria-label="Breadcrumb">
        {selection.mode !== "home" && onHome && <>
          <button type="button" className="station-home-crumb" aria-label="Go to Home" onClick={onHome}>Home</button><span className="station-separator" aria-hidden="true">›</span>
        </>}
        {crumbs.map((crumb, i) => {
          const current = i === crumbs.length - 1;
          const testId = `boring-crumb-${crumb.key}`;
          return (
            <div className={`station-segment boring-crumb-seg${crumb.key === "project" && projectCrumb ? " station-project-crumb" : ""}`} key={crumb.key} ref={crumb.key === "project" && open === "crumb" ? disclosure : undefined}>
              {i > 0 && <span className="station-separator" aria-hidden="true">›</span>}
              {crumb.key === "project" && projectCrumb ? (
                <button type="button" data-testid={testId} title={crumb.label}
                  aria-expanded={open === "crumb"} aria-controls={open === "crumb" ? "station-crumb-list" : undefined}
                  aria-current={current && selection.mode !== "home" && selection.mode !== "decisions" && selection.mode !== "usage" ? "page" : undefined} onClick={event => toggle("crumb", event)}>{crumb.label}</button>
              ) : crumb.key === "lane" && !current ? (
                <button type="button" data-testid={testId} title={crumb.label} onClick={onLane}>{crumb.label}</button>
              ) : (
                <span data-testid={testId} title={crumb.label} aria-current={current && selection.mode !== "home" && selection.mode !== "decisions" && selection.mode !== "usage" ? "page" : undefined}>{crumb.label}</span>
              )}
              {crumb.key === "project" && projectList("crumb")}
            </div>
          );
        })}
      </nav>
      {spend !== undefined && (() => {
        const text = spend && spendPillText(spend);
        return (
          <button type="button" className="station-spend" data-testid="boring-spend-pill" onClick={onUsage}
            aria-label={text ? text.label : "Spend is not loaded. Open Usage."} title={text ? text.label : "Spend is not loaded"}>
            <span data-testid="boring-spend-usd">{text ? text.usd : "$ —"}</span>
            <span className="station-spend-tokens" data-testid="boring-spend-tokens">{text ? text.tokens : "— tok"}</span>
          </button>
        );
      })()}
      <div className="station-relay" data-testid="boring-station-relay" />
    </header>
  );
}
