// Unified Wireframe station Body (L4): one tab per screen with a Mock / Boxes / Diff switch.
// Each visited screen keeps its own mounted MockStation and WireframeStation so switching views or screens preserves unsaved edits and selected version.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import MockStation from "../MockStation";
import WireframeStation, { DEFAULT_SCREEN } from "../WireframeStation";
import {
  linkScreenMock,
  linkedArtifactForScreen,
  linkedScreenForArtifact,
  screenLabel,
  unlinkScreenMock,
} from "../wireframeStationLogic";
import { resolveWireframeRoute, type WireframeView } from "./wireframeRoute";

const VIEWS: readonly { id: WireframeView; label: string }[] = [
  { id: "mock", label: "Mock" },
  { id: "boxes", label: "Boxes" },
  { id: "diff", label: "Diff" },
];

const BASE_SCREENS: readonly { id: string; label: string }[] = [
  { id: "settings", label: "Settings" },
  { id: "cockpit", label: "Cockpit" },
  { id: "mobile", label: "Phone" },
  { id: "blank", label: "Blank" },
];

const UNLINKED_OPTION = "__unlinked__";

type Slot =
  | { key: string; kind: "screen"; screenId: string }
  | { key: string; kind: "unlinked"; artifactId: string };

const screenSlot = (screenId: string): Slot => ({ key: `screen:${screenId}`, kind: "screen", screenId });
const unlinkedSlot = (artifactId: string): Slot => ({ key: `unlinked:${artifactId}`, kind: "unlinked", artifactId });

function initialSlot(route: { screenId?: string; artifactId?: string }): Slot {
  if (route.screenId) return screenSlot(route.screenId);
  if (route.artifactId) return unlinkedSlot(route.artifactId);
  return screenSlot(DEFAULT_SCREEN);
}

export default function WireframeBody(props: { project: string; screenId?: string; artifactId?: string }) {
  const computeRoute = () =>
    resolveWireframeRoute({
      screenId: props.screenId,
      artifactId: props.artifactId,
      linkedArtifactForScreen: (s) => linkedArtifactForScreen(props.project, s),
      linkedScreenForArtifact: (a) => linkedScreenForArtifact(props.project, a),
    });

  const initial = useRef(computeRoute());
  const [activeScreenId, setActiveScreenId] = useState<string | undefined>(initial.current.screenId);
  const [unlinkedArtifactId, setUnlinkedArtifactId] = useState<string | undefined>(
    initial.current.screenId ? undefined : initial.current.artifactId,
  );
  const [view, setView] = useState<WireframeView>(initial.current.defaultView);
  // null value means explicitly unlinked in this session (do not fall back to initial route)
  const [linkedOverrides, setLinkedOverrides] = useState<Record<string, string | null>>({});
  const [customScreenNames, setCustomScreenNames] = useState<Record<string, string>>({});
  const [visitedSlots, setVisitedSlots] = useState<Slot[]>(() => [initialSlot(initial.current)]);
  const tabRefs = useRef<Record<WireframeView, HTMLButtonElement | null>>({ mock: null, boxes: null, diff: null });
  const baseId = useId();
  const prevProps = useRef({ project: props.project, screenId: props.screenId, artifactId: props.artifactId });

  useEffect(() => {
    const prev = prevProps.current;
    if (prev.project === props.project && prev.screenId === props.screenId && prev.artifactId === props.artifactId) return;
    prevProps.current = { project: props.project, screenId: props.screenId, artifactId: props.artifactId };
    const next = computeRoute();
    initial.current = next;
    setActiveScreenId(next.screenId);
    setUnlinkedArtifactId(next.screenId ? undefined : next.artifactId);
    setView(next.defaultView);
    if (prev.project !== props.project) {
      setLinkedOverrides({});
      setCustomScreenNames({});
      setVisitedSlots([initialSlot(next)]);
    } else {
      const slot = initialSlot(next);
      setVisitedSlots((list) => (list.some((s) => s.key === slot.key) ? list : [...list, slot]));
    }
  }, [props.project, props.screenId, props.artifactId]);

  const ensureSlot = (slot: Slot) => {
    setVisitedSlots((list) => (list.some((s) => s.key === slot.key) ? list : [...list, slot]));
  };

  const artifactForScreen = (screenId: string): string | undefined => {
    if (Object.prototype.hasOwnProperty.call(linkedOverrides, screenId)) {
      return linkedOverrides[screenId] ?? undefined;
    }
    if (screenId === initial.current.screenId && initial.current.artifactId) {
      return initial.current.artifactId;
    }
    return linkedArtifactForScreen(props.project, screenId);
  };

  const activeSlotKey = activeScreenId
    ? `screen:${activeScreenId}`
    : unlinkedArtifactId
      ? `unlinked:${unlinkedArtifactId}`
      : `screen:${DEFAULT_SCREEN}`;

  const activeArtifactId = activeScreenId ? artifactForScreen(activeScreenId) : unlinkedArtifactId;

  const handleArtifactId = (id: string, meta?: { screenId?: string; screenName?: string }) => {
    const pickedScreen = meta?.screenId && /^[a-z][a-z0-9-]{0,63}$/.test(meta.screenId) ? meta.screenId : undefined;
    if (pickedScreen) {
      linkScreenMock(props.project, pickedScreen, id);
      if (meta?.screenName) {
        setCustomScreenNames((prev) => ({ ...prev, [pickedScreen]: meta.screenName! }));
      }
      setLinkedOverrides((prev) => ({ ...prev, [pickedScreen]: id }));
      setUnlinkedArtifactId(undefined);
      setActiveScreenId(pickedScreen);
      ensureSlot(screenSlot(pickedScreen));
      return;
    }
    if (activeScreenId) {
      linkScreenMock(props.project, activeScreenId, id);
      setLinkedOverrides((prev) => ({ ...prev, [activeScreenId]: id }));
    } else {
      setUnlinkedArtifactId(id);
      ensureSlot(unlinkedSlot(id));
    }
  };

  const handleClearLink = (screenId?: string) => {
    if (screenId) {
      unlinkScreenMock(props.project, screenId);
      setLinkedOverrides((prev) => ({ ...prev, [screenId]: null }));
    } else {
      setUnlinkedArtifactId(undefined);
    }
  };

  const handleScreenChange = (nextScreenId: string) => {
    if (!nextScreenId || nextScreenId === UNLINKED_OPTION) return;
    setActiveScreenId(nextScreenId);
    ensureSlot(screenSlot(nextScreenId));
  };

  const handlePin = (pinned: boolean) => {
    if (pinned && activeScreenId && activeArtifactId) {
      linkScreenMock(props.project, activeScreenId, activeArtifactId);
    }
  };

  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % VIEWS.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + VIEWS.length) % VIEWS.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = VIEWS.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const next = VIEWS[nextIdx].id;
    setView(next);
    tabRefs.current[next]?.focus();
  };

  const displayLabel = (id: string) => customScreenNames[id] ?? BASE_SCREENS.find((s) => s.id === id)?.label ?? screenLabel(id);

  const screenOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of BASE_SCREENS) map.set(s.id, s.label);
    for (const [id, name] of Object.entries(customScreenNames)) map.set(id, name);
    for (const slot of visitedSlots) {
      if (slot.kind === "screen" && !map.has(slot.screenId)) {
        map.set(slot.screenId, displayLabel(slot.screenId));
      }
    }
    if (activeScreenId && !map.has(activeScreenId)) {
      map.set(activeScreenId, displayLabel(activeScreenId));
    }
    return [...map.entries()].map(([id, label]) => ({ id, label }));
  }, [customScreenNames, visitedSlots, activeScreenId]);

  const mockTabId = `${baseId}-tab-mock`;
  const boxesTabId = `${baseId}-tab-boxes`;
  const diffTabId = `${baseId}-tab-diff`;
  const tabIdOf = (v: WireframeView) => (v === "mock" ? mockTabId : v === "boxes" ? boxesTabId : diffTabId);
  const mockPanelId = `${baseId}-panel-mock`;
  const boxesPanelId = `${baseId}-panel-boxes`;
  const diffPanelId = `${baseId}-panel-diff`;
  const panelIdOf = (v: WireframeView) => (v === "mock" ? mockPanelId : v === "boxes" ? boxesPanelId : diffPanelId);

  const visitedScreenIds = useMemo(() => {
    const ids: string[] = [];
    for (const slot of visitedSlots) {
      if (slot.kind === "screen" && !ids.includes(slot.screenId)) ids.push(slot.screenId);
    }
    if (!ids.length && view !== "mock") ids.push(activeScreenId ?? DEFAULT_SCREEN);
    return ids;
  }, [visitedSlots, activeScreenId, view]);

  const activeGridScreenId = activeScreenId ?? DEFAULT_SCREEN;

  return (
    <div
      className="wf-unified"
      data-testid="wireframe-unified"
      data-project={props.project}
      data-screen={activeScreenId || undefined}
      data-artifact={activeArtifactId || undefined}
      data-view={view}
    >
      <div className="wf-viewbar">
        <select
          className="wf-in wf-sel wf-viewscreen"
          aria-label="Screen"
          data-testid="wf-screen-picker"
          value={activeScreenId ?? UNLINKED_OPTION}
          onChange={(e) => handleScreenChange(e.target.value)}
        >
          {!activeScreenId ? <option value={UNLINKED_OPTION}>Unlinked mock</option> : null}
          {screenOptions.map((s) => (
            <option key={s.id} value={s.id}>{s.label}</option>
          ))}
        </select>
        <div className="wf-viewtabs" role="tablist" aria-label="Screen view">
          {VIEWS.map((item, idx) => {
            const active = view === item.id;
            return (
              <button
                key={item.id}
                ref={(el) => { tabRefs.current[item.id] = el; }}
                id={tabIdOf(item.id)}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={panelIdOf(item.id)}
                tabIndex={active ? 0 : -1}
                className={`wf-viewtab${active ? " on" : ""}`}
                data-testid={`wf-view-${item.id}`}
                onClick={() => setView(item.id)}
                onKeyDown={(e) => onTabKeyDown(e, idx)}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      <div
        id={mockPanelId}
        role="tabpanel"
        aria-labelledby={mockTabId}
        tabIndex={view === "mock" ? 0 : undefined}
        className="wf-viewpanel"
        hidden={view !== "mock"}
        style={{ display: view === "mock" ? undefined : "none" }}
        data-testid="wf-panel-mock"
      >
        {visitedSlots.map((slot) => {
          const isCurrent = slot.key === activeSlotKey;
          const slotArtifact = slot.kind === "screen" ? artifactForScreen(slot.screenId) : slot.artifactId;
          const slotScreen = slot.kind === "screen" ? slot.screenId : undefined;
          return (
            <div
              key={`${props.project}\u0000${slot.key}`}
              className="wf-slot"
              hidden={!isCurrent}
              style={{ display: isCurrent ? undefined : "none" }}
              data-slot={slot.key}
            >
              <MockStation
                project={props.project}
                screenId={slotScreen}
                artifactId={slotArtifact}
                active={view === "mock" && isCurrent}
                embedded
                onArtifactId={handleArtifactId}
                onClearLink={() => handleClearLink(slotScreen)}
              />
            </div>
          );
        })}
      </div>

      <div
        id={view === "diff" ? diffPanelId : boxesPanelId}
        role="tabpanel"
        aria-labelledby={view === "diff" ? diffTabId : boxesTabId}
        tabIndex={view !== "mock" ? 0 : undefined}
        className="wf-viewpanel"
        hidden={view === "mock"}
        style={{ display: view === "mock" ? "none" : undefined }}
        data-testid={view === "diff" ? "wf-panel-diff" : "wf-panel-boxes"}
      >
        {visitedScreenIds.map((sid) => {
          const isCurrent = sid === activeGridScreenId;
          const isGridActive = view !== "mock" && isCurrent;
          return (
            <div
              key={`${props.project}\u0000grid\u0000${sid}`}
              className="wf-slot"
              hidden={!isCurrent}
              style={{ display: isCurrent ? undefined : "none" }}
              data-grid-slot={sid}
            >
              <WireframeStation
                project={props.project}
                screenId={sid}
                artifactId={artifactForScreen(sid)}
                active={isGridActive}
                diffMode={view === "diff"}
                hideScreenPicker
                hideDiffToggle
                onDiffModeChange={(on) => setView(on ? "diff" : "boxes")}
                onScreenChange={handleScreenChange}
                onPin={handlePin}
              />
            </div>
          );
        })}
      </div>

      <div
        id={view === "diff" ? boxesPanelId : diffPanelId}
        role="tabpanel"
        aria-labelledby={view === "diff" ? boxesTabId : diffTabId}
        className="wf-viewpanel"
        hidden
        style={{ display: "none" }}
        data-testid={view === "diff" ? "wf-panel-boxes" : "wf-panel-diff"}
      />
    </div>
  );
}
