import { WorkingSignal, useRunnerLink } from "./WorkingSignal";
import { liveProjectState } from "./workingSignalLogic";
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import { useOpenDecisions } from "./BoringDecisionDesk";
import { migrateLastFolder, patchTeamsFolder, setLastFolder, type FolderOp } from "./boringFolders";
import { refreshTeams, SLEEP_FOLDER_NAME, snapshotTeams, type FolderDef } from "./teams";
import { FolderDeleteNote, FolderDialog, FolderNameField } from "./FolderDialog";
import { setPref } from "./prefs";
import { useSkin } from "./useSkin";
import { useTheme } from "./useBotFace";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import { initials, inkFor } from "./pixel";
import { jumpToAsk, nextRailIndex, type RailProject } from "./shellV2ProjectRailLogic";
import { railInitials } from "./shellV2RailInitials";
import { openDecideAt } from "./decideLink";
import { formatDecideCount, isDecideCountDash } from "./decideCounts";
import { UtilityIcon } from "./utilityIcons";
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
      {Object.entries({ a: color, w: "var(--rail-mark-detail, #f4f0ff)", d: "#12101f" }).map(([pixel, fill]) => (
        <path key={pixel} fill={fill} d={rows.flatMap((row, y) => [...row].map((cell, x) =>
          cell === pixel ? `M${x} ${y}h1v1h-1z` : "")).join("")} />
      ))}
    </svg>
  );
}

function RailDecide({ count, unreadable = 0, incomplete = false, onDecide }: { count: number | null; unreadable?: number; incomplete?: boolean; onDecide?: () => void }) {
  // In-app navigation keeps the session query (demo, riff) that a full-page link would drop.
  const partial = unreadable > 0 || incomplete;
  const isUnknown = isDecideCountDash(count, unreadable, incomplete);
  const badge = formatDecideCount(count, unreadable, incomplete);
  const reason = unreadable > 0
    ? `${unreadable} ${unreadable === 1 ? "chat" : "chats"} unreadable`
    : "proposals incomplete";
  const label = count === null
    ? "Decide, count unknown"
    : partial
      ? count > 0
        ? `Decide, ${count}+ open, ${reason}`
        : "Decide, count unavailable"
      : `Decide (${count})`;
  const showBadge = isUnknown || (count !== null && count > 0);
  return (
    <a href="?view=decisions" data-testid="shell-v2-rail-decide" aria-label={label} onClick={event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
      event.preventDefault();
      if (onDecide) onDecide();
      else openDecideAt();
    }}>
      Decide{showBadge && <span className="shell-v2-rail-badge" data-unknown={isUnknown || undefined} aria-hidden="true">{badge}</span>}
    </a>
  );
}

const COLLAPSED_KEY = "vs.rail.collapsedFolders";
const TOP_LEVEL = "";
type FolderDialog =
  | { kind: "move"; project: RailProject; folder?: string }
  | { kind: "create"; pair?: [RailProject, RailProject] }
  | { kind: "manage" | "delete"; folder: FolderDef };

function readCollapsed(): Record<string, boolean> {
  try {
    const value = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  return {};
}

export function ShellV2ProjectRail({ projects, decideCount, decideUnreadable = 0, decideIncomplete = false, folders, activeId, onProject, onNewProject, onSettings, onDecide, variant }: {
  projects: RailProject[];
  decideCount: number | null;
  decideUnreadable?: number;
  decideIncomplete?: boolean;
  folders: FolderDef[];
  activeId: string | null;
  onProject: (id: string) => void;
  onNewProject?: () => void;
  onSettings: () => void;
  onDecide?: () => void;
  /** "cockpit": one ghost + menu and a bottom Settings gear, no Decide link. Anything else keeps the classic utilities. */
  variant?: "cockpit";
}) {
  const link = useRunnerLink();
  const skinOn = useSkin();
  const openDecisions = useOpenDecisions();
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [moreBelow, setMoreBelow] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLSpanElement>(null);
  const phoneHint = useRef<HTMLDetailsElement>(null);
  const cockpit = variant === "cockpit";
  const theme = useTheme();
  const nextTheme = theme === "dark" ? "light" : "dark";
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const canEdit = role === "owner" && !readOnly;
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [dialog, setDialog] = useState<FolderDialog | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [dragging, setDragging] = useState<string | null>(null);
  const dragId = useRef<string | null>(null);
  const isCollapsed = (name: string) => Object.hasOwn(collapsed, name) ? collapsed[name] === true : name === SLEEP_FOLDER_NAME;
  const rememberCollapsed = (next: Record<string, boolean>) => {
    setCollapsed(next);
    try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next)); } catch {}
  };
  const openDialog = (next: FolderDialog) => {
    if (!canEdit || saving.current) return;
    setError("");
    setDialog(next);
  };
  const hasProjects = projects.length > 0 || folders.length > 0;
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
  const groups = folders.map(folder => ({ folder, members: projects.filter(project => project.folder === folder.name) }));
  const topLevel = projects.filter(project => !folders.some(folder => folder.name === project.folder));
  const visible = [...topLevel, ...groups.flatMap(({ folder, members }) => isCollapsed(folder.name) ? [] : members)];
  const tabId = visible.find(project => project.id === focusedId)?.id
    ?? visible.find(project => project.id === activeId)?.id ?? visible[0]?.id;

  const save = async (op: FolderOp, after?: () => void) => {
    if (!canEdit || saving.current) return;
    saving.current = true;
    setPending(true);
    setError("");
    try {
      // Bind the update to the registry the rail rendered. On failure reload before the owner retries.
      const { revision } = snapshotTeams();
      if (revision === "unknown") {
        await refreshTeams();
        setError("Project settings were refreshed. Try again.");
        return;
      }
      const result = await patchTeamsFolder(op, revision);
      if (!result.ok) {
        await refreshTeams();
        setError(result.error || "Could not update project folders.");
        return;
      }
      after?.();
      dialogRef.current?.close();
    } finally {
      saving.current = false;
      setPending(false);
    }
  };

  const move = (project: RailProject, folder: string | null) => {
    if (saving.current) return; // a running save owns the box: nothing else may close it
    if ((project.folder ?? null) === folder) {
      dialogRef.current?.close();
      return;
    }
    void save({ op: "setTeamFolder", teamId: project.id, folder }, () => setLastFolder(project.id, project.folder ?? null));
  };

  const stopDrag = () => {
    dragId.current = null;
    setDragging(null);
  };
  const dropTarget = (receive: (project: RailProject) => void, targetId?: string) => ({
    onDragOver: (event: DragEvent) => {
      if (!canEdit || !dragId.current || dragId.current === targetId) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
    },
    onDrop: (event: DragEvent) => {
      if (!canEdit || !dragId.current || dragId.current === targetId) return;
      event.preventDefault();
      event.stopPropagation();
      const project = projects.find(item => item.id === dragId.current);
      stopDrag();
      if (project) receive(project);
    },
  });

  const submitFolder = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!dialog || saving.current) return;
    const values = new FormData(event.currentTarget);
    if (dialog.kind === "move") {
      move(dialog.project, String(values.get("folder") ?? "") || null);
      return;
    }
    if (dialog.kind === "delete") {
      const { name } = dialog.folder;
      void save({ op: "deleteFolder", name }, () => {
        migrateLastFolder(name);
        const next = { ...collapsed };
        delete next[name];
        rememberCollapsed(next);
      });
      return;
    }
    const name = String(values.get("name") ?? "").trim();
    if (!name) return;
    if (dialog.kind === "create") {
      const [project, target] = dialog.pair ?? [];
      void save(project && target ? { op: "groupProjects", name, teamId: project.id, targetId: target.id }
        : { op: "createFolder", name });
      return;
    }
    const from = dialog.folder.name;
    if (name === from) {
      dialogRef.current?.close();
      return;
    }
    void save({ op: "renameFolder", name: from, newName: name }, () => {
      migrateLastFolder(from, name);
      const next = { ...collapsed, [name]: isCollapsed(from) };
      delete next[from];
      rememberCollapsed(next);
    });
  };

  const openProjectInDecide = (projectId: string) => {
    const first = openDecisions.find(item => item.squad.toLowerCase() === projectId.toLowerCase());
    jumpToAsk(first?.id, onDecide);
  };

  const renderProject = (project: RailProject) => {
    const { id, name, needsYou, needsIncomplete = false } = project;
    const live = liveProjectState(link, project.state);
    const state = live.state;
    const railRunning = project.state === "asleep" ? 0 : project.running;
    const color = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(project.color) ? project.color : "#b9a2ff";
    const mark = cockpit ? undefined : marks.get(id.toLowerCase());
    const shortName = id.toLowerCase() === "slimedrift" && name === "SlimeDrift (Godot)" ? "SlimeDrift" : name;
    const status = live.text[0].toUpperCase() + live.text.slice(1);
    const badgeDash = isDecideCountDash(needsYou, 0, needsIncomplete);
    const badgeText = formatDecideCount(needsYou, 0, needsIncomplete);
    const showBadge = badgeDash || (needsYou !== null && needsYou > 0);
    const title = needsYou === null
      ? `${name}: ${status}, count unknown`
      : needsIncomplete
        ? needsYou > 0
          ? `${name}: ${status}, ${needsYou}+ need you (proposals incomplete)`
          : `${name}: ${status}, count unavailable`
        : `${name}: ${status}${needsYou ? `, ${needsYou} need you` : ""}`;
    const label = needsYou === null
      ? `${name}, count unknown, ${live.text}`
      : needsIncomplete
        ? needsYou > 0
          ? `${name}, ${needsYou}+ need you, ${live.text}`
          : `${name}, count unavailable, ${live.text}`
        : `${name}, ${needsYou} need you, ${live.text}`;
    const targetFolder = folders.find(folder => folder.name === project.folder);
    return (
      <div className="shell-v2-rail-project" key={id}>
        <button type="button" aria-current={id === active?.id ? "true" : undefined}
          aria-label={label} title={title} tabIndex={id === tabId ? 0 : -1} data-state={state} data-rail-project={id}
          draggable={canEdit && !pending}
          onDragStart={event => {
            if (!canEdit || saving.current) { event.preventDefault(); return; }
            event.dataTransfer.setData("text/plain", id);
            event.dataTransfer.effectAllowed = "move";
            dragId.current = id;
            setDragging(id);
          }}
          onDragEnd={stopDrag}
          {...dropTarget(source => targetFolder ? move(source, targetFolder.name) :
            openDialog({ kind: "create", pair: [source, project] }), id)}
          onContextMenu={event => {
            if (!canEdit) return;
            event.preventDefault();
            openDialog({ kind: "move", project });
          }}
          onFocus={() => setFocusedId(id)} onClick={() => onProject(id)}
          onKeyDown={event => {
            if (canEdit && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
              event.preventDefault();
              openDialog({ kind: "move", project });
              return;
            }
            const next = nextRailIndex(event.key, visible.indexOf(project), visible.length);
            if (next === null) return;
            event.preventDefault();
            list.current?.querySelectorAll<HTMLButtonElement>("[data-rail-project]")[next]?.focus();
          }}>
          <span className="shell-v2-rail-icon-wrap" aria-hidden="true">
            <span className="shell-v2-rail-icon" style={{ color }}>
              {mark ? <RailMark rows={mark} color={color} size={26} /> :
                <span className="shell-v2-rail-initial" data-testid={cockpit ? "rail-initials" : undefined}
                  style={{ backgroundColor: color, color: inkFor(color) }}>
                  {cockpit ? railInitials(name) : initials(name)}
                </span>}
            </span>
            <span className="shell-v2-rail-dot" />
            <WorkingSignal marker="dot" announce={false} running={railRunning} className="shell-v2-rail-working" testId="rail-working-signal" />
            {showBadge && (
              <span className="shell-v2-rail-badge" data-unknown={badgeDash || undefined}>{badgeText}</span>
            )}
          </span>
          <span className="shell-v2-rail-name">{shortName}</span>
          <WorkingSignal marker="label" running={railRunning} className="shell-v2-rail-working-label" testId="rail-working-label" />
          <span className="shell-v2-rail-state">{live.short}</span>
        </button>
        {!skinOn && needsYou !== null && needsYou > 0 && <button type="button" className="shell-v2-rail-decide-jump"
          aria-label={`Open in Decide (${name})`} title="Open in Decide"
          onClick={() => openProjectInDecide(id)}>Open in Decide</button>}
        {canEdit && <button type="button" className="shell-v2-rail-action" aria-label={`Move ${name} to folder…`}
          title="Move to folder…" onClick={() => openDialog({ kind: "move", project })}>⋯</button>}
      </div>
    );
  };

  return (
    <nav className="shell-v2-project-rail" aria-label="Projects" data-variant={variant}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusedId(null); }}>
      {!cockpit && <span className="shell-v2-rail-logo" title="VibeSquad" aria-hidden="true"><RailMark rows={logo} color="var(--rail-accent)" size={32} /></span>}
      <div className="shell-v2-rail-scroll" data-more-below={moreBelow || undefined}>
        <div className="shell-v2-rail-projects" ref={list}>
          {topLevel.map(renderProject)}
          {groups.map(({ folder, members }) => {
            // Cockpit: an empty Sleep folder is just clutter; the + menu still sleeps a project.
            if (cockpit && folder.asleep && members.length === 0) return null;
            const closed = isCollapsed(folder.name);
            const count = members.length;
            const attention = !folder.asleep && members.some(project => project.needsYou || project.state === "on hold");
            const label = `${folder.name} folder, ${count} ${count === 1 ? "project" : "projects"}${folder.asleep ? ". Projects cannot wake automatically or start work" : ""}`;
            return (
              <div key={folder.name} className="shell-v2-rail-folder" data-asleep={folder.asleep || undefined}
                data-open={!closed || undefined} data-drop={Boolean(canEdit && dragging) || undefined}
                {...dropTarget(project => move(project, folder.name))}>
                <button type="button" className="shell-v2-rail-folder-toggle" title={label} aria-label={label}
                  aria-expanded={!closed} data-active-child={closed && members.some(project => project.id === activeId) || undefined}
                  onClick={() => rememberCollapsed({ ...collapsed, [folder.name]: !closed })}>
                  <span className="shell-v2-rail-folder-tile" aria-hidden="true">
                    {folder.asleep ? "☾" : closed && count > 0
                      ? <span className="shell-v2-rail-mini-grid">{members.slice(0, 4).map(project => <span key={project.id}>{initials(project.name)}</span>)}</span>
                      : closed ? "▸" : "▾"}
                    {attention && <span className="shell-v2-rail-folder-dot" />}
                  </span>
                  <span className="shell-v2-rail-name">{folder.name} · {count}</span>
                </button>
                {canEdit && folder.name !== SLEEP_FOLDER_NAME && <button type="button" className="shell-v2-rail-action"
                  aria-label={`Manage ${folder.name} folder`} onClick={() => openDialog({ kind: "manage", folder })}>⋯</button>}
                {!closed && <div className="shell-v2-rail-members">{members.map(renderProject)}</div>}
              </div>
            );
          })}
          <span className="shell-v2-rail-end" ref={end} aria-hidden="true" />
        </div>
        {canEdit && dragging && <div className="shell-v2-rail-drop" {...dropTarget(project => move(project, null))}>Top level</div>}
      </div>
      {canEdit && !dialog && error && <div role="alert" className="shell-v2-rail-error">{error}</div>}
      {canEdit && dialog && <FolderDialog dialogRef={dialogRef} saving={saving} pending={pending} error={error} onSubmit={submitFolder}
        title={dialog.kind === "move" ? "Move to folder…" : dialog.kind === "manage" ? "Manage folder" : dialog.kind === "delete" ? `Delete the folder ${dialog.folder.name}?` : "New folder"}
        submitLabel={dialog.kind === "move" ? "Move" : dialog.kind === "manage" ? "Rename" : dialog.kind === "delete" ? "Delete folder" : "Create"}
        danger={dialog.kind === "delete"}
        onClosed={() => { setDialog(null); setError(""); }}
        extraAction={dialog.kind === "manage" && <button type="button" disabled={pending} onClick={() => openDialog({ kind: "delete", folder: dialog.folder })}>Delete folder</button>}>
        {dialog.kind === "move" ? <label>{dialog.project.name}
          <select name="folder" defaultValue={dialog.folder ?? (folders.some(folder => folder.name === dialog.project.folder) ? dialog.project.folder : TOP_LEVEL)} autoFocus>
            <option value={TOP_LEVEL}>Top level</option>
            {folders.map(folder => <option key={folder.name} value={folder.name}>{folder.name}</option>)}
          </select>
        </label> : dialog.kind === "delete" ? <FolderDeleteNote folder={dialog.folder} /> : <FolderNameField defaultValue={dialog.kind === "manage" ? dialog.folder.name : ""} />}
      </FolderDialog>}
      {cockpit ? <>
        <details ref={phoneHint} className="shell-v2-rail-plus"
          onToggle={event => {
            // With many projects the "+" sits low: open upward when the menu would run off the bottom, and cap its height to what fits.
            const details = event.currentTarget;
            const menu = details.querySelector<HTMLElement>(".shell-v2-rail-plus-menu");
            if (!details.open || !menu) return;
            menu.style.maxHeight = "";
            menu.removeAttribute("data-flip");
            const anchor = details.getBoundingClientRect();
            const room = window.innerHeight - anchor.top - 8;
            const flip = menu.scrollHeight > room && anchor.bottom > room;
            if (flip) menu.setAttribute("data-flip", "up");
            menu.style.maxHeight = `${Math.max(120, Math.floor(flip ? anchor.bottom - 8 : room))}px`;
          }}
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
          <summary aria-label="Add or manage projects" title="New project, folder, sleep">+</summary>
          <div className="shell-v2-rail-plus-menu" role="group" aria-label="Project actions">
            {onNewProject && <button type="button" title="New project" aria-haspopup="dialog" data-testid="shell-v2-new-project-btn"
              onClick={() => { if (phoneHint.current) phoneHint.current.open = false; onNewProject(); }}>New project</button>}
            {canEdit && <button type="button" onClick={() => {
              if (phoneHint.current) phoneHint.current.open = false;
              openDialog({ kind: "create" });
            }}>New folder</button>}
            {canEdit && active && folders.some(folder => folder.asleep) && <button type="button" onClick={() => {
              if (phoneHint.current) phoneHint.current.open = false;
              openDialog({ kind: "move", project: active, folder: SLEEP_FOLDER_NAME });
            }}>Sleep {active.name}…</button>}
            <div className="shell-v2-rail-plus-foot">
              <button type="button" title={`Switch to ${nextTheme} theme`} onClick={() => setPref("app.theme", nextTheme)}>
                {theme === "dark" ? "Light" : "Dark"}
              </button>
              <p>Phone: open a playable build in Try and choose Phone under Preview size.</p>
            </div>
          </div>
        </details>
        <span className="shell-v2-rail-spacer" aria-hidden="true" />
        {canEdit && !skinOn && <RailDecide count={decideCount} unreadable={decideUnreadable} incomplete={decideIncomplete} onDecide={onDecide} />}
        <button type="button" className="shell-v2-rail-gear" aria-label="Settings" title="Settings" onClick={onSettings}>{skinOn ? "Settings" : "⚙"}</button>
      </> : <div className="shell-v2-rail-utilities" role="group" aria-label="Cockpit utilities">
        {onNewProject && <button type="button" className="shell-v2-rail-new-project" title="New project"
          aria-label="New project" aria-haspopup="dialog" data-testid="shell-v2-new-project-btn"
          onClick={onNewProject}><UtilityIcon kind="new-project" /><span>New project</span></button>}
        {canEdit && <button type="button" onClick={() => openDialog({ kind: "create" })}>+ New folder</button>}
        {canEdit && <RailDecide count={decideCount} unreadable={decideUnreadable} incomplete={decideIncomplete} onDecide={onDecide} />}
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
        <button type="button" onClick={onSettings}>Settings</button>
        <button type="button" title={`Switch to ${nextTheme} theme`}
          onClick={() => setPref("app.theme", nextTheme)}>
          {theme === "dark" ? "Light" : "Dark"}
        </button>
      </div>}
    </nav>
  );
}
