// Unified Wireframe station Body (L4): one tab per screen with a Mock / Boxes / Diff switch.
// Each visited screen keeps its own mounted MockStation and WireframeStation so switching views or screens preserves unsaved edits and selected version.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import MockStation from "../MockStation";
import WireframeStation, { DEFAULT_SCREEN } from "../WireframeStation";
import { listUiPackScreens } from "../mockApi";
import type { UiPackScreen } from "../mockArtifactView";
import {
  freshMockScreenId,
  hasSavedBoxes,
  linkScreenMock,
  loadLastOpen,
  loadLiveCaptures,
  loadMockLinks,
  saveLastOpen,
  linkedArtifactForScreen,
  linkedScreenForArtifact,
  loadScreenMockHistory,
  madeScreenIds,
  screenLabel,
  unlinkScreenMock,
} from "../wireframeStationLogic";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "../ShellV2StationFrame";
import { openAgent } from "../panes";
import { LOOP_STEPS, resolveWireframeRoute, type LoopStep, type WireframeView } from "./wireframeRoute";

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

/** New look: with no screen open, Boxes and Diff open an empty screen, never somebody else's layout. */
const BLANK_SCREEN = "blank";

const UNLINKED_OPTION = "__unlinked__";

type PendingCapture = { screenEntryId: string; name: string; theme: "dark" | "light" };

type Slot =
  | { key: string; kind: "screen"; screenId: string }
  | { key: string; kind: "unlinked"; artifactId: string }
  | { key: "picker"; kind: "picker" };

const screenSlot = (screenId: string): Slot => ({ key: `screen:${screenId}`, kind: "screen", screenId });
const unlinkedSlot = (artifactId: string): Slot => ({ key: `unlinked:${artifactId}`, kind: "unlinked", artifactId });
const pickerSlot = (): Slot => ({ key: "picker", kind: "picker" });

function initialSlot(route: { screenId?: string; artifactId?: string }): Slot {
  if (route.screenId) return screenSlot(route.screenId);
  if (route.artifactId) return unlinkedSlot(route.artifactId);
  return pickerSlot();
}

type RemountState = {
  activeScreenId?: string;
  unlinkedArtifactId?: string;
  view: WireframeView;
  visitedSlots: Slot[];
  steps: Record<string, LoopStep>;
  linkedOverrides?: Record<string, string | null>;
  customScreenNames?: Record<string, string>;
  pendingCaptures?: Record<string, PendingCapture | null>;
  snapshotScreens?: Record<string, boolean>;
  at: number;
};

// Preserve the active screen and view across shell remounts (e.g. BoringShellV2 switching between cockpit and portal on Project overview).
export const REMOUNT_CACHE_MAX = 20;
const remountCache = new Map<string, RemountState>();
const routeKeyOf = (project: string, screenId?: string, artifactId?: string) => `${project}\0${screenId ?? ""}\0${artifactId ?? ""}`;

function getRemountCache(key: string): RemountState | undefined {
  const hit = remountCache.get(key);
  if (!hit) return undefined;
  remountCache.delete(key);
  remountCache.set(key, hit);
  return hit;
}

function setRemountCache(key: string, value: RemountState): void {
  if (remountCache.has(key)) remountCache.delete(key);
  remountCache.set(key, value);
  while (remountCache.size > REMOUNT_CACHE_MAX) {
    const oldest = remountCache.keys().next().value;
    if (oldest === undefined) break;
    remountCache.delete(oldest);
  }
}

export function clearWireframeRemountCache(routeKey?: string): void {
  if (routeKey === undefined) remountCache.clear();
  else remountCache.delete(routeKey);
}

export function getWireframeRemountCacheKeysForTest(): string[] {
  return [...remountCache.keys()];
}

export default function WireframeBody(props: { project: string; screenId?: string; artifactId?: string }) {
  const inMockFrame = useStationMockFrame();
  const computeRoute = () =>
    resolveWireframeRoute({
      screenId: props.screenId,
      artifactId: props.artifactId,
      linkedArtifactForScreen: (s) => linkedArtifactForScreen(props.project, s),
      linkedScreenForArtifact: (a) => linkedScreenForArtifact(props.project, a),
    });

  const routeKey = routeKeyOf(props.project, props.screenId, props.artifactId);
  const keptOf = (c?: RemountState) => ({ linkedOverrides: c?.linkedOverrides, customScreenNames: c?.customScreenNames, pendingCaptures: c?.pendingCaptures, snapshotScreens: c?.snapshotScreens });
  // Opened without a screen: go back to where the owner left off, also after a reload or a trip to take a picture.
  const fromLast = (): RemountState | undefined => {
    const cached = getRemountCache(routeKey);
    const last = inMockFrame && !props.screenId && !props.artifactId ? loadLastOpen(props.project) : null;
    if (!last || (cached && cached.at >= last.at)) return cached;
    const slot = initialSlot(last);
    return { activeScreenId: last.screenId, unlinkedArtifactId: last.artifactId, view: last.view, visitedSlots: [slot], ...keptOf(cached), steps: { ...cached?.steps, [`${props.project}\0${slot.key}`]: last.step }, at: last.at };
  };
  // A link saved while this page was closed (a new picture) is newer than what we kept.
  const linksOf = (c?: RemountState): Record<string, string | null> => {
    const saved = loadMockLinks(props.project);
    return Object.fromEntries(Object.entries(c?.linkedOverrides ?? {}).map(([id, kept]) => [id, saved[id] ?? kept]));
  };
  const restored = useRef<RemountState | undefined>(undefined);
  if (restored.current === undefined) restored.current = fromLast();
  const initial = useRef(computeRoute());
  const [activeScreenId, setActiveScreenId] = useState<string | undefined>(
    restored.current ? restored.current.activeScreenId : initial.current.screenId,
  );
  const [unlinkedArtifactId, setUnlinkedArtifactId] = useState<string | undefined>(
    restored.current
      ? restored.current.unlinkedArtifactId
      : initial.current.screenId ? undefined : initial.current.artifactId,
  );
  const [view, setView] = useState<WireframeView>(
    restored.current ? restored.current.view : initial.current.defaultView,
  );
  // null value means explicitly unlinked in this session (do not fall back to initial route)
  const [linkedOverrides, setLinkedOverrides] = useState<Record<string, string | null>>(() => linksOf(restored.current));
  const [customScreenNames, setCustomScreenNames] = useState<Record<string, string>>(() => restored.current?.customScreenNames ?? {});
  const [visitedSlots, setVisitedSlots] = useState<Slot[]>(() =>
    restored.current?.visitedSlots.length ? restored.current.visitedSlots : [initialSlot(initial.current)],
  );
  const [uiPackScreens, setUiPackScreens] = useState<UiPackScreen[]>([]);
  const [uiPackLoading, setUiPackLoading] = useState(false);
  const [uiPackError, setUiPackError] = useState<string | null>(null);
  const [pendingCaptures, setPendingCaptures] = useState<Record<string, PendingCapture | null>>(() => restored.current?.pendingCaptures ?? {});
  const [snapshotScreens, setSnapshotScreens] = useState<Record<string, boolean>>(() => restored.current?.snapshotScreens ?? {});
  // Final-mock loop, per project and slot: the step the owner is on, and whether that slot really has a mock on screen (a linked one can be missing).
  const [steps, setSteps] = useState<Record<string, LoopStep>>(() => restored.current?.steps ?? {});
  const [loadedSlots, setLoadedSlots] = useState<Record<string, boolean>>({});
  const loopKey = (slotKey: string) => `${props.project}\0${slotKey}`;
  const setStep = (slotKey: string, step: LoopStep) =>
    setSteps((prev) => (prev[loopKey(slotKey)] === step ? prev : { ...prev, [loopKey(slotKey)]: step }));
  const setSlotLoaded = (slotKey: string, on: boolean) =>
    setLoadedSlots((prev) => (Boolean(prev[loopKey(slotKey)]) === on ? prev : { ...prev, [loopKey(slotKey)]: on }));
  const stepOf = (slotKey: string): LoopStep => (loadedSlots[loopKey(slotKey)] ? steps[loopKey(slotKey)] ?? "riff" : "mock");
  const [historyVersion, setHistoryVersion] = useState(0);
  const tabRefs = useRef<Record<WireframeView, HTMLButtonElement | null>>({ mock: null, boxes: null, diff: null });
  const baseId = useId();
  const prevProps = useRef({ project: props.project, screenId: props.screenId, artifactId: props.artifactId });
  const selfUrlRef = useRef<{ screenId?: string; artifactId?: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setUiPackScreens([]); // never the last project's, also when this one's list does not load
    setUiPackLoading(true);
    setUiPackError(null);
    listUiPackScreens(props.project)
      .then((list) => { if (!cancelled) setUiPackScreens(list); })
      .catch((e) => { if (!cancelled) setUiPackError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (!cancelled) setUiPackLoading(false); });
    return () => { cancelled = true; };
  }, [props.project]);

  const isRouteSynced =
    prevProps.current.project === props.project &&
    prevProps.current.screenId === props.screenId &&
    prevProps.current.artifactId === props.artifactId;
  const closedRef = useRef(false);
  useEffect(() => {
    closedRef.current = false;
    const onStation = (e: Event) => {
      if ((e as CustomEvent<{ stationId?: unknown }>).detail?.stationId !== "__close__") return;
      closedRef.current = true;
      clearWireframeRemountCache(routeKey);
    };
    window.addEventListener("vs:shell-open-station", onStation);
    return () => window.removeEventListener("vs:shell-open-station", onStation);
  }, [routeKey]);
  useEffect(() => {
    if (!isRouteSynced || closedRef.current) return;
    if (inMockFrame && (activeScreenId || unlinkedArtifactId)) saveLastOpen(props.project, { screenId: activeScreenId, artifactId: unlinkedArtifactId, view, step: steps[loopKey(activeSlotKey)] ?? "riff" });
    setRemountCache(routeKey, { activeScreenId, unlinkedArtifactId, view, visitedSlots, steps, linkedOverrides, customScreenNames, pendingCaptures, snapshotScreens, at: Date.now() });
  }, [isRouteSynced, routeKey, activeScreenId, unlinkedArtifactId, view, visitedSlots, steps, linkedOverrides, customScreenNames, pendingCaptures, snapshotScreens]);

  useEffect(() => {
    const prev = prevProps.current;
    if (prev.project === props.project && prev.screenId === props.screenId && prev.artifactId === props.artifactId) return;
    prevProps.current = { project: props.project, screenId: props.screenId, artifactId: props.artifactId };
    // A route update triggered by our own syncWireframeUrl must not reset the active view (e.g. picking Blank from Mock).
    const self = selfUrlRef.current;
    selfUrlRef.current = null;
    if (prev.project === props.project && self && self.screenId === props.screenId && self.artifactId === props.artifactId) return;
    const next = computeRoute();
    initial.current = next;
    // Another project in the same open page: pick up what we kept of it, as when the page is opened anew.
    const back = prev.project !== props.project ? fromLast() : undefined;
    setActiveScreenId(back ? back.activeScreenId : next.screenId);
    setUnlinkedArtifactId(back ? back.unlinkedArtifactId : next.screenId ? undefined : next.artifactId);
    setView(back ? back.view : next.defaultView);
    if (prev.project !== props.project) {
      setLinkedOverrides(linksOf(back));
      setCustomScreenNames(back?.customScreenNames ?? {});
      setPendingCaptures(back?.pendingCaptures ?? {});
      setSnapshotScreens(back?.snapshotScreens ?? {});
      setSteps((now) => ({ ...now, ...back?.steps }));
      setVisitedSlots(back?.visitedSlots.length ? back.visitedSlots : [initialSlot(next)]);
    } else {
      const slot = initialSlot(next);
      setVisitedSlots((list) => (list.some((s) => s.key === slot.key) ? list : [...list, slot]));
    }
  }, [props.project, props.screenId, props.artifactId]);

  // A picture of the running app was taken. If this page stayed mounted meanwhile, pick the result up here.
  const [captureVersion, setCaptureVersion] = useState(0);
  useEffect(() => {
    const h = (e: Event) => {
      if ((e as CustomEvent<{ project?: string }>).detail?.project !== props.project) return;
      setCaptureVersion((n) => n + 1);
      const last = loadLastOpen(props.project);
      const artifact = last?.screenId ? linkedArtifactForScreen(props.project, last.screenId) : undefined;
      if (!last?.screenId || !artifact || (last.screenId === activeScreenId && artifact === activeArtifactId)) return;
      setLinkedOverrides((prev) => ({ ...prev, [last.screenId!]: artifact }));
      setPendingCaptures((prev) => ({ ...prev, [last.screenId!]: null }));
      setUnlinkedArtifactId(undefined);
      setActiveScreenId(last.screenId);
      ensureSlot(screenSlot(last.screenId));
      setStep(`screen:${last.screenId}`, last.step);
      setView(last.view);
      setHistoryVersion((v) => v + 1);
    };
    window.addEventListener("vs:wireframe-open", h);
    return () => window.removeEventListener("vs:wireframe-open", h);
  });
  const captures = useMemo(() => (inMockFrame ? loadLiveCaptures(props.project) : {}), [inMockFrame, props.project, captureVersion]);

  // Boxes -> Mock: the drawing goes to the mock of the same screen (or the open unlinked one).
  const [request, setRequest] = useState<{ slot: string; n: number; text: string } | null>(null);
  const requestN = useRef(0);
  const handleUseBoxes = (screenId: string, text: string) => {
    const slot = unlinkedArtifactId ? unlinkedSlot(unlinkedArtifactId) : screenSlot(screenId);
    if (!unlinkedArtifactId) setActiveScreenId(screenId);
    ensureSlot(slot);
    setRequest({ slot: slot.key, n: ++requestN.current, text });
    setView("mock");
  };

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
      : "picker";

  const activeArtifactId = activeScreenId ? artifactForScreen(activeScreenId) : unlinkedArtifactId;

  // Open screens count as taken too: one may hold a mock still being made. A ref, because a mock that took minutes finishes in the render it began in.
  const takenIds = useRef<string[]>([]);
  takenIds.current = [...Object.keys(linkedOverrides).filter((id) => linkedOverrides[id]), ...visitedSlots.flatMap((s) => (s.kind === "screen" ? [s.screenId] : []))];
  const freshScreen = () => freshMockScreenId(props.project, takenIds.current);

  const syncWireframeUrl = (screenId?: string, artifactId?: string) => {
    if (!inMockFrame) return;
    selfUrlRef.current = { screenId, artifactId };
    if (screenId) openAgent(`wireframe:${screenId}`);
    else if (artifactId) openAgent(`wireframe:mock:${artifactId}`);
    else openAgent("station:wireframe");
  };

  /** New look: Mock, Boxes and Diff always show one screen, so a mock that came from none gets its own. */
  const openOwnScreen = (artifactId: string, step: LoopStep) => {
    const screenId = linkedScreenForArtifact(props.project, artifactId)
      ?? freshScreen();
    linkScreenMock(props.project, screenId, artifactId);
    setLinkedOverrides((prev) => ({ ...prev, [screenId]: artifactId }));
    setUnlinkedArtifactId(undefined);
    setActiveScreenId(screenId);
    setVisitedSlots((list) => {
      const rest = list.filter((s) => !(s.kind === "unlinked" && s.artifactId === artifactId));
      return rest.some((s) => s.key === `screen:${screenId}`) ? rest : [...rest, screenSlot(screenId)];
    });
    setStep(`screen:${screenId}`, step);
    setHistoryVersion((v) => v + 1);
    syncWireframeUrl(screenId);
  };

  const handleArtifactId = (id: string, meta?: { screenId?: string; screenName?: string; createdBy?: string | null; ownScreen?: boolean }) => {
    if (inMockFrame && !meta?.screenId && (meta?.ownScreen || !activeScreenId)) {
      if (activeScreenId) setStep(activeSlotKey, "riff"); // the screen we leave goes back to its own mock
      openOwnScreen(id, "riff");
      return;
    }
    const pickedScreen = meta?.screenId && /^[a-z][a-z0-9-]{0,63}$/.test(meta.screenId) ? meta.screenId : undefined;
    setStep(pickedScreen ? `screen:${pickedScreen}` : activeScreenId ? `screen:${activeScreenId}` : `unlinked:${id}`, "riff");
    if (pickedScreen) {
      linkScreenMock(props.project, pickedScreen, id);
      if (meta?.screenName) {
        setCustomScreenNames((prev) => ({ ...prev, [pickedScreen]: meta.screenName! }));
      }
      const isSnap = meta?.createdBy === "snapshot";
      setSnapshotScreens((prev) => (Boolean(prev[pickedScreen]) === isSnap ? prev : { ...prev, [pickedScreen]: isSnap }));
      setLinkedOverrides((prev) => ({ ...prev, [pickedScreen]: id }));
      setPendingCaptures((prev) => ({ ...prev, [pickedScreen]: null }));
      setUnlinkedArtifactId(undefined);
      setActiveScreenId(pickedScreen);
      ensureSlot(screenSlot(pickedScreen));
      setHistoryVersion((v) => v + 1);
      syncWireframeUrl(pickedScreen);
      return;
    }
    if (activeScreenId) {
      linkScreenMock(props.project, activeScreenId, id);
      const isSnap = meta?.createdBy === "snapshot";
      setSnapshotScreens((prev) => (Boolean(prev[activeScreenId]) === isSnap ? prev : { ...prev, [activeScreenId]: isSnap }));
      setLinkedOverrides((prev) => ({ ...prev, [activeScreenId]: id }));
      setPendingCaptures((prev) => ({ ...prev, [activeScreenId]: null }));
      setHistoryVersion((v) => v + 1);
    } else {
      setUnlinkedArtifactId(id);
      ensureSlot(unlinkedSlot(id));
      syncWireframeUrl(undefined, id);
    }
  };

  const handleOpenExistingScreen = (pickedScreenId: string, capture: PendingCapture) => {
    setCustomScreenNames((prev) => ({ ...prev, [pickedScreenId]: capture.name }));
    setPendingCaptures((prev) => ({ ...prev, [pickedScreenId]: capture }));
    setUnlinkedArtifactId(undefined);
    setActiveScreenId(pickedScreenId);
    ensureSlot(screenSlot(pickedScreenId));
    setStep(`screen:${pickedScreenId}`, "riff");
    setView("mock");
    syncWireframeUrl(pickedScreenId);
  };

  const handleSelectHistoryMock = (screenId: string, artifactId: string) => {
    linkScreenMock(props.project, screenId, artifactId);
    setSnapshotScreens((prev) => (prev[screenId] ? { ...prev, [screenId]: false } : prev));
    setLinkedOverrides((prev) => ({ ...prev, [screenId]: artifactId }));
    setPendingCaptures((prev) => ({ ...prev, [screenId]: null }));
    setHistoryVersion((v) => v + 1);
  };

  const handleClearLink = (screenId?: string) => {
    if (screenId) {
      unlinkScreenMock(props.project, screenId);
      setSnapshotScreens((prev) => (prev[screenId] ? { ...prev, [screenId]: false } : prev));
      setLinkedOverrides((prev) => ({ ...prev, [screenId]: null }));
      setPendingCaptures((prev) => ({ ...prev, [screenId]: null }));
    } else {
      setUnlinkedArtifactId(undefined);
      ensureSlot(pickerSlot());
    }
  };

  const handleScreenChange = (pickedScreenId: string) => {
    if (!pickedScreenId || pickedScreenId === UNLINKED_OPTION) return;
    // New look: "Blank" is a new screen each time, so what is made there never sits under the name Blank. Only one already in use opens as it was.
    const reuse = !inMockFrame || pickedScreenId !== BLANK_SCREEN || hasSavedBoxes(props.project, BLANK_SCREEN) || artifactForScreen(BLANK_SCREEN);
    const nextScreenId = reuse ? pickedScreenId : freshScreen();
    setUnlinkedArtifactId(undefined);
    setActiveScreenId(nextScreenId);
    ensureSlot(screenSlot(nextScreenId));
    syncWireframeUrl(nextScreenId);
  };

  const openView = (next: WireframeView, fresh = false) => {
    if (inMockFrame && next !== "mock" && (fresh || activeSlotKey === "picker")) handleScreenChange(freshScreen());
    setView(next);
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
    openView(next);
    tabRefs.current[next]?.focus();
  };

  const displayLabel = (id: string) => {
    if (customScreenNames[id]) return customScreenNames[id];
    const fromPack = uiPackScreens.find((s) => s.screenId === id)?.name;
    if (fromPack) return fromPack;
    const fromBase = BASE_SCREENS.find((s) => s.id === id)?.label;
    if (fromBase) return fromBase;
    const fromSample = screenLabel(id);
    if (fromSample !== id) return fromSample;
    return id.split("-").filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || id;
  };

  const screenOptions = useMemo(() => {
    const map = new Map<string, string>();
    if (inMockFrame) {
      // Only this project's own screens: the samples are VibeSquad's, so one shows up only if the owner drew on it here.
      for (const s of BASE_SCREENS) if (s.id === BLANK_SCREEN || hasSavedBoxes(props.project, s.id)) map.set(s.id, s.label);
      for (const id of madeScreenIds(props.project)) if (!map.has(id)) map.set(id, displayLabel(id));
    } else for (const s of BASE_SCREENS) map.set(s.id, s.label);
    for (const s of uiPackScreens) {
      if (!map.has(s.screenId)) map.set(s.screenId, s.name);
    }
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
  }, [inMockFrame, props.project, uiPackScreens, customScreenNames, visitedSlots, activeScreenId, historyVersion, captureVersion]);

  const mockTabId = `${baseId}-tab-mock`;
  const boxesTabId = `${baseId}-tab-boxes`;
  const diffTabId = `${baseId}-tab-diff`;
  const tabIdOf = (v: WireframeView) => (v === "mock" ? mockTabId : v === "boxes" ? boxesTabId : diffTabId);
  const mockPanelId = `${baseId}-panel-mock`;
  const boxesPanelId = `${baseId}-panel-boxes`;
  const diffPanelId = `${baseId}-panel-diff`;
  const panelIdOf = (v: WireframeView) => (v === "mock" ? mockPanelId : v === "boxes" ? boxesPanelId : diffPanelId);

  const activeGridScreenId = activeScreenId ?? (inMockFrame ? BLANK_SCREEN : DEFAULT_SCREEN);
  const visitedScreenIds = useMemo(() => {
    const ids: string[] = [];
    for (const slot of visitedSlots) {
      if (slot.kind === "screen" && !ids.includes(slot.screenId)) ids.push(slot.screenId);
    }
    if (view !== "mock" && (inMockFrame ? !ids.includes(activeGridScreenId) : !ids.length)) ids.push(activeGridScreenId);
    return ids;
  }, [visitedSlots, activeGridScreenId, inMockFrame, view]);

  const screenHistories = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const slot of visitedSlots) {
      if (slot.kind === "screen" && !map.has(slot.screenId)) {
        map.set(slot.screenId, loadScreenMockHistory(props.project, slot.screenId));
      }
    }
    return map;
  }, [props.project, visitedSlots, historyVersion]);

  const selectValue = activeScreenId ?? (unlinkedArtifactId ? UNLINKED_OPTION : "");

  const screenPicker = (
    <select
      className="wf-in wf-sel wf-viewscreen"
      aria-label="Screen"
      data-testid="wf-screen-picker"
      value={selectValue}
      onChange={(e) => handleScreenChange(e.target.value)}
    >
      {!activeScreenId && !unlinkedArtifactId ? <option value="">Pick a screen</option> : null}
      {!activeScreenId && unlinkedArtifactId ? <option value={UNLINKED_OPTION}>Unlinked mock</option> : null}
      {screenOptions.map((s) => (
        <option key={s.id} value={s.id}>{s.label}</option>
      ))}
    </select>
  );
  const viewTabs = (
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
            className={inMockFrame ? "mock-t" : `wf-viewtab${active ? " on" : ""}`}
            data-testid={`wf-view-${item.id}`}
            onClick={() => openView(item.id)}
            onKeyDown={(e) => onTabKeyDown(e, idx)}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );

  const activeStep = stepOf(activeSlotKey);
  const activeLoaded = Boolean(loadedSlots[loopKey(activeSlotKey)]);
  const activeStepIdx = LOOP_STEPS.findIndex((s) => s.id === activeStep);
  const activeName = activeScreenId ? displayLabel(activeScreenId) : undefined;
  useStationFrameTitle(inMockFrame ? (activeName ? `Wireframe: ${activeName}` : "Wireframe") : null);

  return (
    <div
      className="wf-unified"
      data-testid="wireframe-unified"
      data-project={props.project}
      data-screen={activeScreenId || undefined}
      data-artifact={activeArtifactId || undefined}
      data-view={view}
      data-mock-look={inMockFrame || undefined}
    >
      {inMockFrame ? (
        <>
          <StationSubbar>
            <div className="wf-mockbar">
              {viewTabs}
              <span className="wf-mockbar-note">Three views of the same screen</span>
              {screenPicker}
            </div>
          </StationSubbar>
          <nav className="wf-steps" aria-label="Wireframe steps">
            {LOOP_STEPS.map((s, idx) => (
              <button
                key={s.id}
                type="button"
                className="wf-step"
                data-testid={`wf-step-${s.id}`}
                data-done={idx <= activeStepIdx || undefined}
                aria-current={idx === activeStepIdx ? "step" : undefined}
                disabled={idx > 0 && !activeLoaded}
                onClick={() => { setStep(activeSlotKey, s.id); setView("mock"); }}
              >
                <b>{s.label}</b>
                <span>{s.hint}</span>
              </button>
            ))}
          </nav>
        </>
      ) : (
        <div className="wf-viewbar">
          {screenPicker}
          {viewTabs}
        </div>
      )}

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
          const slotArtifact = slot.kind === "screen" ? artifactForScreen(slot.screenId) : slot.kind === "unlinked" ? slot.artifactId : undefined;
          const slotScreen = slot.kind === "screen" ? slot.screenId : undefined;
          const slotHistory = slotScreen ? (screenHistories.get(slotScreen) ?? []) : [];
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
                uiPackScreens={uiPackScreens}
                uiPackLoading={uiPackLoading}
                uiPackError={uiPackError}
                mockHistory={slotHistory}
                existingArtifactForScreen={artifactForScreen}
                pendingCapture={slotScreen ? (pendingCaptures[slotScreen] ?? null) : null}
                onClearPendingCapture={slotScreen ? () => setPendingCaptures((prev) => ({ ...prev, [slotScreen]: null })) : undefined}
                onOpenExistingScreen={handleOpenExistingScreen}
                onSelectHistoryMock={slotScreen ? (aid) => handleSelectHistoryMock(slotScreen, aid) : undefined}
                onVersionMeta={slotScreen ? (meta) => {
                  const isSnap = meta.hasSnapshot ?? (meta.createdBy === "snapshot");
                  setSnapshotScreens((prev) => (Boolean(prev[slotScreen]) === isSnap ? prev : { ...prev, [slotScreen]: isSnap }));
                } : undefined}
                onArtifactId={handleArtifactId}
                onClearLink={() => handleClearLink(slotScreen)}
                finalMock={inMockFrame ? {
                  step: stepOf(slot.key),
                  screenName: slotScreen ? displayLabel(slotScreen) : undefined,
                  onStep: (step) => setStep(slot.key, step),
                  onLoaded: (on) => {
                    setSlotLoaded(slot.key, on);
                    // Opened by its link, or left over from before mocks had screens.
                    if (on && isCurrent && slot.kind === "unlinked") openOwnScreen(slot.artifactId, steps[loopKey(slot.key)] ?? "riff");
                  },
                  // "Blank boxes" on the start page is a new drawing; "Draw a change" stays on the open mock.
                  onOpenBoxes: () => openView("boxes", stepOf(slot.key) === "mock" && Boolean(loadedSlots[loopKey(slot.key)])),
                  onCompare: () => setView("diff"),
                  request: request?.slot === slot.key ? request : null,
                  onRequestTaken: () => { setRequest(null); if (loadedSlots[loopKey(slot.key)]) setStep(slot.key, "riff"); },
                  onContinue: (sid) => { handleScreenChange(sid); setStep(`screen:${sid}`, "riff"); },
                  captureVersion,
                } : undefined}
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
          const matchedCapture = uiPackScreens.find((s) => s.screenId === sid && s.theme === "dark") ?? uiPackScreens.find((s) => s.screenId === sid);
          const live = captures[sid];
          const hasCaptureMock = Boolean(live?.regions.length || (snapshotScreens[sid] && matchedCapture));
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
                screenLabel={displayLabel(sid)}
                artifactId={artifactForScreen(sid)}
                active={isGridActive}
                diffMode={view === "diff"}
                hideScreenPicker
                hideDiffToggle
                captureBgUrl={live ? undefined : matchedCapture?.pngUrl}
                captureRegions={live?.regions.length ? live.regions : matchedCapture?.regions}
                captureViewport={live?.regions.length ? live.viewport : matchedCapture?.viewport}
                hasCaptureMock={hasCaptureMock}
                onDiffModeChange={(on) => setView(on ? "diff" : "boxes")}
                onScreenChange={handleScreenChange}
                onPin={handlePin}
                onUseBoxes={inMockFrame ? (text) => handleUseBoxes(sid, text) : undefined}
                hasMock={Boolean(unlinkedArtifactId || (artifactForScreen(sid) && loadedSlots[loopKey(`screen:${sid}`)]))}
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
