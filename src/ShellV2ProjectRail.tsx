import { useEffect, useRef, useState } from "react";
import { useOpenDecisions } from "./BoringDecisionDesk";
import { setPref } from "./prefs";
import { useProposalCounts } from "./proposalCounts";
import { useTheme } from "./useBotFace";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import { initials, inkFor } from "./pixel";
import { nextRailIndex, type RailProject } from "./shellV2ProjectRailLogic";
import "./shellV2ProjectRail.css";

// Pixel marks from the final cockpit mock. Other projects use a rail-local initial.
const marks: ReadonlyMap<string, readonly string[]> = new Map([
  ["vibesquad", ["aaaaaaaa", "aaaaaaaa", "aadaadaa", "aadaadaa", "aaaaaaaa", "awaaaawa", "aawwwwaa", "aaaaaaaa"]],
  ["slimedrift", ["........", "...aa...", "..aaaa..", ".aawaaa.", ".aaaaaa.", "aadaadaa", "aaaaaaaa", "a.aa.aa."]],
  ["studiosite", ["aaaaaaaa", "awawaaaa", "aaaaaaaa", "a......a", "a.wwww.a", "a.ww...a", "a......a", "aaaaaaaa"]],
]);
const logo = ["aaaaaaaa", "a......a", "a.w..w.a", "a.w..w.a", "a......a", "a.wwww.a", "a......a", "aaaaaaaa"];

function RailMark({ rows, color, size }: { rows: readonly string[]; color: string; size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 8 8" shapeRendering="crispEdges" aria-hidden="true">
      {Object.entries({ a: color, w: "#f4f0ff", d: "#12101f" }).map(([pixel, fill]) => (
        <path key={pixel} fill={fill} d={rows.flatMap((row, y) => [...row].map((cell, x) =>
          cell === pixel ? `M${x} ${y}h1v1h-1z` : "")).join("")} />
      ))}
    </svg>
  );
}

function RailDecide() {
  const items = useOpenDecisions();
  const proposals = useProposalCounts();
  const count = Object.values(proposals).reduce((total, pending) => total + pending, items.length);
  return (
    <a href="?view=decisions" aria-label={`Decide (${count})`}>
      Decide{count > 0 && <span className="shell-v2-rail-badge" aria-hidden="true">{count}</span>}
    </a>
  );
}

export function ShellV2ProjectRail({ projects, activeId, onProject, onNewProject }: {
  projects: RailProject[];
  activeId: string | null;
  onProject: (id: string) => void;
  onNewProject?: () => void;
}) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [moreBelow, setMoreBelow] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLSpanElement>(null);
  const phoneHint = useRef<HTMLDetailsElement>(null);
  const theme = useTheme();
  const nextTheme = theme === "dark" ? "light" : "dark";
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const hasProjects = projects.length > 0;
  useEffect(() => {
    if (!list.current || !end.current) return;
    const observer = new IntersectionObserver(([entry]) => setMoreBelow(!entry.isIntersecting), {
      root: list.current,
      rootMargin: "0px 0px 5px",
    });
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [hasProjects]);
  useEffect(() => {
    if (!hasProjects) return;
    const dismissOutside = (event: PointerEvent) => {
      const hint = phoneHint.current;
      if (hint?.open && event.target instanceof Node && !hint.contains(event.target)) hint.open = false;
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    return () => document.removeEventListener("pointerdown", dismissOutside, true);
  }, [hasProjects]);
  if (!hasProjects) return null;
  const active = projects.find(project => project.id === activeId);
  const tabId = projects.find(project => project.id === focusedId)?.id ?? active?.id ?? projects[0].id;
  return (
    <nav className="shell-v2-project-rail" aria-label="Projects"
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusedId(null); }}>
      <span className="shell-v2-rail-logo" title="VibeSquad" aria-hidden="true"><RailMark rows={logo} color="#b9a2ff" size={32} /></span>
      <div className="shell-v2-rail-scroll" data-more-below={moreBelow || undefined}>
        <div className="shell-v2-rail-projects" ref={list}>
          {projects.map((project, index) => {
            const { id, name, needsYou, state } = project;
            const color = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(project.color) ? project.color : "#b9a2ff";
            const mark = marks.get(id.toLowerCase());
            const shortName = id.toLowerCase() === "slimedrift" && name === "SlimeDrift (Godot)" ? "SlimeDrift" : name;
            const status = state[0].toUpperCase() + state.slice(1);
            const title = `${name}: ${status}${needsYou ? `, ${needsYou} need you` : ""}`;
            const label = `${name}, ${needsYou} need you, ${state}`;
            return (
              <button key={id} type="button" aria-current={id === active?.id ? "true" : undefined}
                aria-label={label} title={title} tabIndex={id === tabId ? 0 : -1} data-state={state}
                onFocus={() => setFocusedId(id)} onClick={() => onProject(id)}
                onKeyDown={event => {
                  const next = nextRailIndex(event.key, index, projects.length);
                  if (next === null) return;
                  event.preventDefault();
                  event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
                }}>
                <span className="shell-v2-rail-icon-wrap" aria-hidden="true">
                  <span className="shell-v2-rail-icon">
                    {mark ? <RailMark rows={mark} color={color} size={26} /> :
                      <span className="shell-v2-rail-initial" style={{ backgroundColor: color, color: inkFor(color) }}>
                        {initials(name)}
                      </span>}
                  </span>
                  <span className="shell-v2-rail-dot" />
                  {needsYou > 0 && <span className="shell-v2-rail-badge">{needsYou}</span>}
                </span>
                <span className="shell-v2-rail-name">{shortName}</span>
                <span className="shell-v2-rail-state">{state}</span>
              </button>
            );
          })}
          <span className="shell-v2-rail-end" ref={end} aria-hidden="true" />
        </div>
      </div>
      <div className="shell-v2-rail-utilities" role="group" aria-label="Cockpit utilities">
        {onNewProject && <button type="button" title="New project" aria-label="New project"
          data-testid="shell-v2-new-project-btn" onClick={onNewProject}>+ New</button>}
        {role === "owner" && !readOnly && <RailDecide />}
        <details ref={phoneHint}
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }}
          onKeyDown={event => {
            if (event.key !== "Escape" || !event.currentTarget.open) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary")?.focus();
          }}>
          <summary>Phone</summary>
          <p>Open a playable build in Try and choose Phone under Preview size.</p>
        </details>
        <button type="button" title={`Switch to ${nextTheme} theme`}
          onClick={() => setPref("app.theme", nextTheme)}>
          {theme === "dark" ? "Light" : "Dark"}
        </button>
      </div>
    </nav>
  );
}
