import { useState } from "react";
import { setPref } from "./prefs";
import { useTheme } from "./useBotFace";
import { TeamEmblem } from "./pixel";
import { nextRailIndex, type RailProject } from "./shellV2ProjectRailLogic";
import "./shellV2ProjectRail.css";

// Pixel marks from the final cockpit mock. Other projects use the app's team emblem.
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

export function ShellV2ProjectRail({ projects, activeId, onProject }: {
  projects: RailProject[];
  activeId: string | null;
  onProject: (id: string) => void;
}) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const theme = useTheme();
  const nextTheme = theme === "dark" ? "light" : "dark";
  if (!projects.length) return null;
  const active = projects.find(project => project.id === activeId);
  const tabId = projects.find(project => project.id === focusedId)?.id ?? active?.id ?? projects[0].id;
  return (
    <nav className="shell-v2-project-rail" aria-label="Projects"
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusedId(null); }}>
      <div className="shell-v2-rail-projects">
        <span className="shell-v2-rail-logo" title="VibeSquad" aria-hidden="true"><RailMark rows={logo} color="#b9a2ff" size={32} /></span>
        {projects.map((project, index) => {
          const { id, name, color, needsYou, state } = project;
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
                  {mark ? <RailMark rows={mark} color={color} size={26} /> : <TeamEmblem name={name} color={color} size={26} />}
                </span>
                <span className="shell-v2-rail-dot" />
                {needsYou > 0 && <span className="shell-v2-rail-badge">{needsYou}</span>}
              </span>
              <span className="shell-v2-rail-name">{shortName}</span>
              <span className="shell-v2-rail-state">{state}</span>
            </button>
          );
        })}
      </div>
      <button type="button" className="shell-v2-rail-theme" title={`Switch to ${nextTheme} theme`}
        onClick={() => setPref("app.theme", nextTheme)}>
        {theme === "dark" ? "Light" : "Dark"}
      </button>
    </nav>
  );
}
