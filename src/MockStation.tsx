// @Dra M3b1: container for MockArtifactPane. Holds artifact state and wires the pane to /__vibesquad/mock-artifacts.
// @Dra M3b2: pasted HTML is stored as-is (fallback); any other text goes to a seat (spec -> v1, instruction -> next version).
import { useCallback, useEffect, useRef, useState } from "react";
import MockArtifactPane from "./MockArtifactPane";
import WireframeLoopPane from "./WireframeLoopPane";
import type { LoopStep } from "./stations/wireframeRoute";
import { resolveSelected, type MockVersion, type UiPackScreen } from "./mockArtifactView";
import { addMockVersion, createMock, createMockFromScreen, createMockFromSpec, getMock, listMockVersions, listUiPackScreens, pinMock, riffMock } from "./mockApi";
import { approveRun, loadMockVersion, looksLikeHtml, revokeRun, scriptsAllowed, startMockMountLoad } from "./mockStationLogic";
import { pinMockAsSpec } from "./mockPin";

export type MockStationProps = {
  project: string;
  screenId?: string;
  artifactId?: string;
  active?: boolean;
  embedded?: boolean;
  uiPackScreens?: readonly UiPackScreen[];
  uiPackLoading?: boolean;
  uiPackError?: string | null;
  mockHistory?: readonly string[];
  existingArtifactForScreen?: (screenId: string) => string | undefined;
  pendingCapture?: { screenEntryId: string; name: string; theme: "dark" | "light" } | null;
  onClearPendingCapture?: () => void;
  onOpenExistingScreen?: (screenId: string, capture: { screenEntryId: string; name: string; theme: "dark" | "light" }) => void;
  onSelectHistoryMock?: (artifactId: string) => void;
  onVersionMeta?: (meta: { createdBy?: string | null; hasSnapshot?: boolean }) => void;
  onArtifactId?: (artifactId: string, meta?: { screenId?: string; screenName?: string; createdBy?: string | null }) => void;
  onClearLink?: () => void;
  /** Final-mock look: the page owns the step and the step bar; this station draws the matching step. */
  finalMock?: {
    step: LoopStep;
    screenName?: string;
    onStep: (step: LoopStep) => void;
    onLoaded: (loaded: boolean) => void;
    onOpenBoxes: () => void;
    onCompare: () => void;
  };
};

const isMissingMockError = (msg: string) =>
  /unknown mock artifact|not found|404/i.test(msg);

export default function MockStation({
  project,
  screenId,
  artifactId: initialArtifactId,
  active = true,
  embedded = false,
  uiPackScreens,
  uiPackLoading,
  uiPackError,
  mockHistory,
  existingArtifactForScreen,
  pendingCapture = null,
  onClearPendingCapture,
  onOpenExistingScreen,
  onSelectHistoryMock,
  onVersionMeta,
  onArtifactId,
  onClearLink,
  finalMock,
}: MockStationProps) {
  const [artifactId, setArtifactId] = useState<string | null>(initialArtifactId ?? null);
  const [versions, setVersions] = useState<MockVersion[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [missingLink, setMissingLink] = useState(false);
  const [spec, setSpec] = useState<string>("");
  const [working, setWorking] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [screens, setScreens] = useState<UiPackScreen[]>([]);
  const [screensLoading, setScreensLoading] = useState(false);
  const [screensError, setScreensError] = useState<string | null>(null);
  // @Dra seat fix H2 + L2: versions the owner chose to run ("Run scripts"). Every version renders script-less until approved here.
  const [approved, setApproved] = useState<ReadonlySet<string>>(() => new Set());

  const activeArtifactRef = useRef<string | null>(initialArtifactId ?? null);
  const artifactSwitchRef = useRef(0);
  const prevProjectRef = useRef(project);

  const run = useCallback(async (fn: (isStale: () => boolean) => Promise<void>) => {
    const startedSwitch = artifactSwitchRef.current;
    const isStale = () => artifactSwitchRef.current !== startedSwitch;
    setBusy(true); setError(null); setNote(null); setWorking(null);
    try { await fn(isStale); } catch (e) { if (!isStale()) setError(e instanceof Error ? e.message : String(e)); } finally { if (!isStale()) setBusy(false); }
  }, []);

  // Refresh the version list and fetch html for the newly added one (list rows carry no html).
  const load = useCallback(async (id: string, pick: number, isStale?: () => boolean) => {
    const res = await loadMockVersion(
      project,
      id,
      pick,
      { list: listMockVersions, get: getMock },
      () => !(isStale?.()),
    );
    if (!res) return false;
    activeArtifactRef.current = res.artifactId;
    setVersions(res.versions);
    setArtifactId(res.artifactId); setSelected(res.selectedVersion); setMissingLink(false);
    return true;
  }, [project]);

  const prevInitialArtifact = useRef<string | undefined>(initialArtifactId);
  useEffect(() => {
    const hadArtifact = prevInitialArtifact.current;
    const hadProject = prevProjectRef.current;
    prevInitialArtifact.current = initialArtifactId;
    prevProjectRef.current = project;
    if (!initialArtifactId) {
      if (missingLink || hadArtifact) {
        artifactSwitchRef.current += 1;
        activeArtifactRef.current = null;
        setArtifactId(null);
        setVersions([]);
        setSelected(null);
        setMissingLink(false);
        setError(null);
      }
      return;
    }
    if (project === hadProject && initialArtifactId === artifactId && versions.length > 0 && !missingLink) {
      activeArtifactRef.current = initialArtifactId;
      return;
    }
    if (project !== hadProject || initialArtifactId !== hadArtifact) {
      artifactSwitchRef.current += 1;
      activeArtifactRef.current = initialArtifactId;
    }
    return startMockMountLoad(project, initialArtifactId, { list: listMockVersions, get: getMock }, {
      onStart: () => { setBusy(true); setError(null); setNote(null); setMissingLink(false); },
      onLoaded: (res) => {
        activeArtifactRef.current = res.artifactId;
        setArtifactId(res.artifactId);
        setVersions(res.versions);
        setSelected(res.selectedVersion);
        setMissingLink(false);
      },
      onError: (id, message) => {
        activeArtifactRef.current = id;
        setArtifactId(id);
        setVersions([]);
        setSelected(null);
        if (isMissingMockError(message)) {
          setMissingLink(true);
          setError(null);
        } else {
          setMissingLink(false);
          setError(message);
        }
      },
      onDone: () => setBusy(false),
    });
  }, [project, initialArtifactId]);

  const needScreens = uiPackScreens === undefined && active && (!initialArtifactId || missingLink) && versions.length === 0;
  useEffect(() => {
    if (!needScreens) return;
    let cancelled = false;
    setScreensLoading(true);
    setScreensError(null);
    listUiPackScreens(project)
      .then((list) => { if (!cancelled) setScreens(list); })
      .catch((e) => { if (!cancelled) setScreensError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (!cancelled) setScreensLoading(false); });
    return () => { cancelled = true; };
  }, [project, needScreens]);

  const effectiveScreens = uiPackScreens ?? screens;
  const effectiveScreensLoading = uiPackScreens !== undefined ? (uiPackLoading ?? false) : screensLoading;
  const effectiveScreensError = uiPackScreens !== undefined ? (uiPackError ?? null) : screensError;

  const onCreate = (text: string) => run(async (isRunStale) => {
    const pasted = looksLikeHtml(text);
    if (!pasted) setWorking("Drawing the first version. This can take a few minutes.");
    const made = pasted ? await createMock(project, text) : await createMockFromSpec(project, text);
    if (isRunStale()) return;
    setSpec(pasted ? "" : text);
    if (!(await load(made.artifactId, made.version, isRunStale))) return;
    onArtifactId?.(made.artifactId);
  });

  const createFromCapture = async (screenEntryId: string, isRunStale: () => boolean) => {
    const matched = effectiveScreens.find(s => s.id === screenEntryId);
    const made = await createMockFromScreen(project, screenEntryId);
    if (isRunStale()) return;
    const pickedScreenId = made.screenId ?? matched?.screenId;
    const pickedScreenName = matched?.name;
    setSpec("");
    if (pickedScreenId && screenId && pickedScreenId !== screenId && onArtifactId) {
      // Switching to another screen's tab: let WireframeBody link & open that screen without attaching it to this screen.
      onArtifactId(made.artifactId, { screenId: pickedScreenId, screenName: pickedScreenName, createdBy: "snapshot" });
      return;
    }
    if (!(await load(made.artifactId, made.version, isRunStale))) return;
    onArtifactId?.(made.artifactId, pickedScreenId ? { screenId: pickedScreenId, screenName: pickedScreenName, createdBy: "snapshot" } : undefined);
  };

  const onPickScreen = (screenEntryId: string) => run(async (isRunStale) => {
    const matched = effectiveScreens.find(s => s.id === screenEntryId);
    const existingId = matched?.screenId ? existingArtifactForScreen?.(matched.screenId) : undefined;
    if (existingId && matched && onOpenExistingScreen) {
      onOpenExistingScreen(matched.screenId, { screenEntryId, name: matched.name, theme: matched.theme });
      return;
    }
    await createFromCapture(screenEntryId, isRunStale);
  });

  const onStartFreshCapture = (screenEntryId: string) => run(async (isRunStale) => {
    await createFromCapture(screenEntryId, isRunStale);
  });

  const onRiff = (text: string) => run(async (isRunStale) => {
    if (!artifactId) return;
    const startedId = artifactId;
    const isStale = () => isRunStale() || activeArtifactRef.current !== startedId;
    setWorking("Making the next version. This can take a few minutes.");
    const added = looksLikeHtml(text)
      ? await addMockVersion(project, startedId, text)
      : await riffMock(project, startedId, text, spec || undefined, selected ?? undefined);
    if (isStale()) return;
    if (await load(startedId, added.version, isStale)) finalMock?.onStep("riff");
  });

  const onSelect = (version: number) => run(async (isRunStale) => {
    if (!artifactId) return;
    const startedId = artifactId;
    const isStale = () => isRunStale() || activeArtifactRef.current !== startedId;
    const have = versions.find(v => v.version === version);
    if (have?.html === undefined) {
      const full = await getMock(project, startedId, version);
      if (isStale()) return;
      setVersions(vs => vs.map(v => (v.version === version ? { ...v, html: full.html } : v)));
    }
    if (isStale()) return;
    setSelected(version);
  });

  const onPin = (version: number) => run(async (isRunStale) => {
    if (!artifactId) return;
    const v = versions.find(x => x.version === version);
    const r = await pinMock(project, artifactId, version, pinMockAsSpec({ artifactId, version, title: v?.title }));
    if (isRunStale()) return;
    setNote(`Saved v${version} as layout: ${r.file}`);
  });

  const handleClearMissingLink = () => {
    artifactSwitchRef.current += 1;
    activeArtifactRef.current = null;
    setMissingLink(false);
    setArtifactId(null);
    setError(null);
    onClearLink?.();
  };

  const current = resolveSelected(versions, selected); // the version the pane shows
  const hasSnapshot = versions.some((v) => v.createdBy === "snapshot");
  useEffect(() => {
    if (current) onVersionMeta?.({ createdBy: current.createdBy, hasSnapshot });
  }, [artifactId, current?.version, current?.createdBy, hasSnapshot]);
  const loaded = current !== null;
  useEffect(() => { finalMock?.onLoaded(loaded); }, [loaded, project]);
  const allowed = scriptsAllowed(current, artifactId, approved);
  const onRunScripts = (version: number) => { if (artifactId) setApproved(a => approveRun(a, artifactId, version)); };
  const onPauseScripts = (version: number) => { if (artifactId) setApproved(a => revokeRun(a, artifactId, version)); };

  return (
    <div className="mock-station" data-testid="mock-station">
      {!embedded ? <h2 className="mock-station-title">Mock</h2> : null}
      {finalMock ? (
        <WireframeLoopPane
          project={project}
          screenId={screenId}
          screenName={finalMock.screenName}
          step={finalMock.step}
          onStep={finalMock.onStep}
          onOpenBoxes={finalMock.onOpenBoxes}
          onCompare={finalMock.onCompare}
          working={busy ? working : null}
            versions={versions}
            selectedVersion={selected}
            busy={busy}
            error={error}
            missingLink={missingLink}
            onClearMissingLink={missingLink ? handleClearMissingLink : undefined}
            active={active}
            screens={effectiveScreens}
            screensLoading={effectiveScreensLoading}
            screensError={effectiveScreensError}
            currentArtifactId={artifactId}
            mockHistory={mockHistory}
            onSelectHistoryMock={onSelectHistoryMock}
            pendingCapture={pendingCapture}
            onStartFreshCapture={onStartFreshCapture}
            onDismissPendingCapture={onClearPendingCapture}
            onPickScreen={onPickScreen}
            onCreate={onCreate}
            onRiff={onRiff}
            onPin={onPin}
            onSelect={onSelect}
            scriptsAllowed={allowed}
            onRunScripts={onRunScripts}
            onPauseScripts={onPauseScripts}
        />
      ) : (
        <MockArtifactPane
          versions={versions}
          selectedVersion={selected}
          busy={busy}
          error={error}
          missingLink={missingLink}
          onClearMissingLink={missingLink ? handleClearMissingLink : undefined}
          active={active}
          screens={effectiveScreens}
          screensLoading={effectiveScreensLoading}
          screensError={effectiveScreensError}
          currentArtifactId={artifactId}
          mockHistory={mockHistory}
          onSelectHistoryMock={onSelectHistoryMock}
          pendingCapture={pendingCapture}
          onStartFreshCapture={onStartFreshCapture}
          onDismissPendingCapture={onClearPendingCapture}
          onPickScreen={onPickScreen}
          onCreate={onCreate}
          onRiff={onRiff}
          onPin={onPin}
          onSelect={onSelect}
          scriptsAllowed={allowed}
          onRunScripts={onRunScripts}
          onPauseScripts={onPauseScripts}
        />
      )}
      {note ? <div className="mock-note" role="status" data-testid="mock-note">{note}</div> : null}
    </div>
  );
}
