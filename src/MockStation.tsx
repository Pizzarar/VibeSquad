// @Dra M3b1: container for MockArtifactPane. Holds artifact state and wires the pane to /__vibesquad/mock-artifacts.
// @Dra M3b2: pasted HTML is stored as-is (fallback); any other text goes to a seat (spec -> v1, instruction -> next version).
import { useCallback, useEffect, useState } from "react";
import MockArtifactPane from "./MockArtifactPane";
import { resolveSelected, type MockVersion, type UiPackScreen } from "./mockArtifactView";
import { addMockVersion, createMock, createMockFromScreen, createMockFromSpec, getMock, listMockVersions, listUiPackScreens, pinMock, riffMock } from "./mockApi";
import { approveRun, looksLikeHtml, mergeLoadedVersion, scriptsAllowed, startMockMountLoad } from "./mockStationLogic";
import { pinMockAsSpec } from "./mockPin";

export type MockStationProps = {
  project: string;
  artifactId?: string;
  onArtifactId?: (artifactId: string) => void;
};

export default function MockStation({ project, artifactId: initialArtifactId, onArtifactId }: MockStationProps) {
  const [artifactId, setArtifactId] = useState<string | null>(initialArtifactId ?? null);
  const [versions, setVersions] = useState<MockVersion[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [spec, setSpec] = useState<string>("");
  const [note, setNote] = useState<string | null>(null);
  const [screens, setScreens] = useState<UiPackScreen[]>([]);
  const [screensLoading, setScreensLoading] = useState(false);
  const [screensError, setScreensError] = useState<string | null>(null);
  // @Dra seat fix H2: versions the owner chose to run ("Run it"). Seat versions render script-less until approved here.
  const [approved, setApproved] = useState<ReadonlySet<string>>(() => new Set());

  const run = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true); setError(null); setNote(null);
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }, []);

  // Refresh the version list and fetch html for the newly added one (list rows carry no html).
  const load = useCallback(async (id: string, pick: number) => {
    const [list, full] = await Promise.all([listMockVersions(project, id), getMock(project, id, pick)]);
    setVersions(mergeLoadedVersion(list, pick, full.html));
    setArtifactId(id); setSelected(pick);
  }, [project]);

  useEffect(() => {
    if (!initialArtifactId) return;
    return startMockMountLoad(project, initialArtifactId, { list: listMockVersions, get: getMock }, {
      onStart: () => { setBusy(true); setError(null); setNote(null); },
      onLoaded: (res) => {
        setArtifactId(res.artifactId);
        setVersions(res.versions);
        setSelected(res.selectedVersion);
      },
      onError: (id, message) => {
        setArtifactId(id);
        setVersions([]);
        setSelected(null);
        setError(message);
      },
      onDone: () => setBusy(false),
    });
  }, [project, initialArtifactId]);

  useEffect(() => {
    if (initialArtifactId) return;
    let cancelled = false;
    setScreensLoading(true);
    setScreensError(null);
    listUiPackScreens(project)
      .then((list) => { if (!cancelled) setScreens(list); })
      .catch((e) => { if (!cancelled) setScreensError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (!cancelled) setScreensLoading(false); });
    return () => { cancelled = true; };
  }, [project, initialArtifactId]);

  const onCreate = (text: string) => run(async () => {
    const pasted = looksLikeHtml(text);
    const made = pasted ? await createMock(project, text) : await createMockFromSpec(project, text);
    setSpec(pasted ? "" : text);
    await load(made.artifactId, made.version);
    onArtifactId?.(made.artifactId);
  });
  const onPickScreen = (screenEntryId: string) => run(async () => {
    const made = await createMockFromScreen(project, screenEntryId);
    setSpec("");
    await load(made.artifactId, made.version);
    onArtifactId?.(made.artifactId);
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
    setNote(`Pinned v${version} as layout spec: ${r.file}`);
  });

  const current = resolveSelected(versions, selected); // the version the pane shows
  const allowed = scriptsAllowed(current, artifactId, approved);
  const onRunScripts = (version: number) => { if (artifactId) setApproved(a => approveRun(a, artifactId, version)); };

  return (
    <div className="mock-station" data-testid="mock-station" style={{ padding: 12 }}>
      <h2>Mock station <small>({project})</small></h2>
      <MockArtifactPane versions={versions} selectedVersion={selected} busy={busy} error={error}
        screens={screens} screensLoading={screensLoading} screensError={screensError} onPickScreen={onPickScreen}
        onCreate={onCreate} onRiff={onRiff} onPin={onPin} onSelect={onSelect}
        scriptsAllowed={allowed} onRunScripts={onRunScripts} />
      {note ? <div role="status" data-testid="mock-note">{note}</div> : null}
    </div>
  );
}
