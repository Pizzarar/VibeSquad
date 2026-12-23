// @Dra M3b1: container for MockArtifactPane. Holds artifact state and wires the pane to /__vibesquad/mock-artifacts.
// @Dra M3b2: pasted HTML is stored as-is (fallback); any other text goes to a seat (spec -> v1, instruction -> next version).
import { useCallback, useEffect, useRef, useState } from "react";
import MockArtifactPane from "./MockArtifactPane";
import { resolveSelected, type MockVersion, type UiPackScreen } from "./mockArtifactView";
import { addMockVersion, createMock, createMockFromScreen, createMockFromSpec, getMock, listMockVersions, listUiPackScreens, pinMock, riffMock } from "./mockApi";
import { approveRun, looksLikeHtml, mergeLoadedVersion, revokeRun, scriptsAllowed, startMockMountLoad } from "./mockStationLogic";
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
  onVersionMeta?: (meta: { createdBy?: string | null }) => void;
  onArtifactId?: (artifactId: string, meta?: { screenId?: string; screenName?: string; createdBy?: string | null }) => void;
  onClearLink?: () => void;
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
}: MockStationProps) {
  const [artifactId, setArtifactId] = useState<string | null>(initialArtifactId ?? null);
  const [versions, setVersions] = useState<MockVersion[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [missingLink, setMissingLink] = useState(false);
  const [spec, setSpec] = useState<string>("");
  const [note, setNote] = useState<string | null>(null);
  const [screens, setScreens] = useState<UiPackScreen[]>([]);
  const [screensLoading, setScreensLoading] = useState(false);
  const [screensError, setScreensError] = useState<string | null>(null);
  // @Dra seat fix H2 + L2: versions the owner chose to run ("Run scripts"). Every version renders script-less until approved here.
  const [approved, setApproved] = useState<ReadonlySet<string>>(() => new Set());

  const run = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true); setError(null); setNote(null);
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }, []);

  // Refresh the version list and fetch html for the newly added one (list rows carry no html).
  const load = useCallback(async (id: string, pick: number) => {
    const [list, full] = await Promise.all([listMockVersions(project, id), getMock(project, id, pick)]);
    setVersions(mergeLoadedVersion(list, pick, full.html));
    setArtifactId(id); setSelected(pick); setMissingLink(false);
  }, [project]);

  const prevInitialArtifact = useRef<string | undefined>(initialArtifactId);
  useEffect(() => {
    const hadArtifact = prevInitialArtifact.current;
    prevInitialArtifact.current = initialArtifactId;
    if (!initialArtifactId) {
      if (missingLink || hadArtifact) {
        setArtifactId(null);
        setVersions([]);
        setSelected(null);
        setMissingLink(false);
        setError(null);
      }
      return;
    }
    if (initialArtifactId === artifactId && versions.length > 0 && !missingLink) return;
    return startMockMountLoad(project, initialArtifactId, { list: listMockVersions, get: getMock }, {
      onStart: () => { setBusy(true); setError(null); setNote(null); setMissingLink(false); },
      onLoaded: (res) => {
        setArtifactId(res.artifactId);
        setVersions(res.versions);
        setSelected(res.selectedVersion);
        setMissingLink(false);
      },
      onError: (id, message) => {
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

  const onCreate = (text: string) => run(async () => {
    const pasted = looksLikeHtml(text);
    const made = pasted ? await createMock(project, text) : await createMockFromSpec(project, text);
    setSpec(pasted ? "" : text);
    await load(made.artifactId, made.version);
    onArtifactId?.(made.artifactId);
  });

  const createFromCapture = async (screenEntryId: string) => {
    const matched = effectiveScreens.find(s => s.id === screenEntryId);
    const made = await createMockFromScreen(project, screenEntryId);
    const pickedScreenId = made.screenId ?? matched?.screenId;
    const pickedScreenName = matched?.name;
    setSpec("");
    if (pickedScreenId && screenId && pickedScreenId !== screenId && onArtifactId) {
      // Switching to another screen's tab: let WireframeBody link & open that screen without attaching it to this screen.
      onArtifactId(made.artifactId, { screenId: pickedScreenId, screenName: pickedScreenName, createdBy: "snapshot" });
      return;
    }
    await load(made.artifactId, made.version);
    onArtifactId?.(made.artifactId, pickedScreenId ? { screenId: pickedScreenId, screenName: pickedScreenName, createdBy: "snapshot" } : undefined);
  };

  const onPickScreen = (screenEntryId: string) => run(async () => {
    const matched = effectiveScreens.find(s => s.id === screenEntryId);
    const existingId = matched?.screenId ? existingArtifactForScreen?.(matched.screenId) : undefined;
    if (existingId && matched && onOpenExistingScreen) {
      onOpenExistingScreen(matched.screenId, { screenEntryId, name: matched.name, theme: matched.theme });
      return;
    }
    await createFromCapture(screenEntryId);
  });

  const onStartFreshCapture = (screenEntryId: string) => run(async () => {
    await createFromCapture(screenEntryId);
  });

  const onRiff = (text: string) => run(async () => {
    if (!artifactId) return;
    const added = looksLikeHtml(text)
      ? await addMockVersion(project, artifactId, text)
      : await riffMock(project, artifactId, text, spec || undefined, selected ?? undefined);
    await load(artifactId, added.version);
  });

  const onSelect = (version: number) => run(async () => {
    if (!artifactId) return;
    const have = versions.find(v => v.version === version);
    if (have?.html === undefined) {
      const full = await getMock(project, artifactId, version);
      setVersions(vs => vs.map(v => (v.version === version ? { ...v, html: full.html } : v)));
    }
    setSelected(version);
  });

  const onPin = (version: number) => run(async () => {
    if (!artifactId) return;
    const v = versions.find(x => x.version === version);
    const r = await pinMock(project, artifactId, version, pinMockAsSpec({ artifactId, version, title: v?.title }));
    setNote(`Saved v${version} as layout: ${r.file}`);
  });

  const handleClearMissingLink = () => {
    setMissingLink(false);
    setArtifactId(null);
    setError(null);
    onClearLink?.();
  };

  const current = resolveSelected(versions, selected); // the version the pane shows
  useEffect(() => {
    if (current) onVersionMeta?.({ createdBy: current.createdBy });
  }, [current?.version, current?.createdBy]);
  const allowed = scriptsAllowed(current, artifactId, approved);
  const onRunScripts = (version: number) => { if (artifactId) setApproved(a => approveRun(a, artifactId, version)); };
  const onPauseScripts = (version: number) => { if (artifactId) setApproved(a => revokeRun(a, artifactId, version)); };

  return (
    <div className="mock-station" data-testid="mock-station">
      {!embedded ? <h2 className="mock-station-title">Mock</h2> : null}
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
      {note ? <div className="mock-note" role="status" data-testid="mock-note">{note}</div> : null}
    </div>
  );
}
