// Unified Wireframe station Body (L4): one tab per screen with a Mock / Boxes / Diff switch.
// Mock and grid are keyed by the same screenId; both stay mounted so switching views keeps unsaved edits and selected version.
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import MockStation from "../MockStation";
import WireframeStation from "../WireframeStation";
import { linkScreenMock, linkedArtifactForScreen, linkedScreenForArtifact, screenLabel } from "../wireframeStationLogic";
import { resolveWireframeRoute, type WireframeView } from "./wireframeRoute";

const VIEWS: readonly { id: WireframeView; label: string }[] = [
  { id: "mock", label: "Mock" },
  { id: "boxes", label: "Boxes" },
  { id: "diff", label: "Diff" },
];

export default function WireframeBody(props: { project: string; screenId?: string; artifactId?: string }) {
  const route = resolveWireframeRoute({
    screenId: props.screenId,
    artifactId: props.artifactId,
    linkedArtifactForScreen: (s) => linkedArtifactForScreen(props.project, s),
    linkedScreenForArtifact: (a) => linkedScreenForArtifact(props.project, a),
  });

  const [activeScreenId, setActiveScreenId] = useState<string>(route.screenId);
  const [view, setView] = useState<WireframeView>(route.defaultView);
  const [linkedOverrides, setLinkedOverrides] = useState<Record<string, string>>({});
  const tabRefs = useRef<Record<WireframeView, HTMLButtonElement | null>>({ mock: null, boxes: null, diff: null });
  const baseId = useId();

  useEffect(() => {
    setActiveScreenId(route.screenId);
    setView(route.defaultView);
  }, [props.project, route.screenId, route.artifactId, route.defaultView]);

  const activeArtifactId =
    linkedOverrides[activeScreenId] ??
    (activeScreenId === route.screenId
      ? route.artifactId
      : linkedArtifactForScreen(props.project, activeScreenId));

  const handleArtifactId = (id: string) => {
    linkScreenMock(props.project, activeScreenId, id);
    setLinkedOverrides((prev) => ({ ...prev, [activeScreenId]: id }));
  };

  useEffect(() => {
    if (activeArtifactId) {
      linkScreenMock(props.project, activeScreenId, activeArtifactId);
    }
  }, [props.project, activeScreenId, activeArtifactId]);

  const handleScreenChange = (nextScreenId: string) => {
    setActiveScreenId(nextScreenId);
    const linked = linkedArtifactForScreen(props.project, nextScreenId);
    setView(linked ? "mock" : "boxes");
  };

  const handlePin = (pinned: boolean) => {
    if (pinned && activeArtifactId) {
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

  const mockTabId = `${baseId}-tab-mock`;
  const boxesTabId = `${baseId}-tab-boxes`;
  const diffTabId = `${baseId}-tab-diff`;
  const tabIdOf = (v: WireframeView) => (v === "mock" ? mockTabId : v === "boxes" ? boxesTabId : diffTabId);
  const mockPanelId = `${baseId}-panel-mock`;
  const gridPanelId = `${baseId}-panel-grid`;

  return (
    <div
      className="wf-unified"
      data-testid="wireframe-unified"
      data-project={props.project}
      data-screen={activeScreenId}
      data-artifact={activeArtifactId || undefined}
      data-view={view}
    >
      <div className="wf-viewbar">
        <span className="wf-viewtitle">{screenLabel(activeScreenId)}</span>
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
                aria-controls={item.id === "mock" ? mockPanelId : gridPanelId}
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
        className="wf-viewpanel"
        hidden={view !== "mock"}
        style={{ display: view === "mock" ? undefined : "none" }}
        data-testid="wf-panel-mock"
      >
        <MockStation
          key={`${props.project}\u0000${activeScreenId}\u0000${activeArtifactId ?? ""}`}
          project={props.project}
          artifactId={activeArtifactId}
          onArtifactId={handleArtifactId}
        />
      </div>

      <div
        id={gridPanelId}
        role="tabpanel"
        aria-labelledby={view === "diff" ? diffTabId : boxesTabId}
        className="wf-viewpanel"
        hidden={view === "mock"}
        style={{ display: view === "mock" ? "none" : undefined }}
        data-testid="wf-panel-boxes"
      >
        <WireframeStation
          project={props.project}
          screenId={activeScreenId}
          artifactId={activeArtifactId}
          diffMode={view === "diff"}
          onDiffModeChange={(on) => setView(on ? "diff" : "boxes")}
          onScreenChange={handleScreenChange}
          onPin={handlePin}
        />
      </div>
    </div>
  );
}
