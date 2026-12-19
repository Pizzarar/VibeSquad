// @Dra M3b1: container for MockArtifactPane. Holds artifact state and wires the pane to /__vibesquad/mock-artifacts.
// No seat dispatch yet (M3b2): create/riff accept pasted HTML only.
import { useCallback, useEffect, useState } from "react";
import MockArtifactPane from "./MockArtifactPane";
import type { MockVersion } from "./mockArtifactView";
import { addMockVersion, createMock, getMock, listMockVersions, pinMock } from "./mockApi";
import { loadMockLatest, looksLikeHtml, mergeLoadedVersion, SEAT_NOT_READY } from "./mockStationLogic";
import { pinMockAsSpec } from "./mockPin";

export type MockStationProps = {
  project: string;
  artifactId?: string;
};

export default function MockStation({ project, artifactId: initialArtifactId }: MockStationProps) {
  const [artifactId, setArtifactId] = useState<string | null>(initialArtifactId ?? null);
  const [versions, setVersions] = useState<MockVersion[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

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
    let cancelled = false;
    setBusy(true); setError(null); setNote(null);
    loadMockLatest(project, initialArtifactId, { list: listMockVersions, get: getMock })
      .then(res => {
        if (cancelled) return;
        setArtifactId(res.artifactId);
        setVersions(res.versions);
        setSelected(res.selectedVersion);
      })
      .catch(e => {
        if (cancelled) return;
        setArtifactId(initialArtifactId);
        setVersions([]);
        setSelected(null);
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [project, initialArtifactId]);

  const onCreate = (spec: string) => run(async () => {
    if (!looksLikeHtml(spec)) throw new Error(SEAT_NOT_READY);
    const made = await createMock(project, spec);
    await load(made.artifactId, made.version);
  });
  const onRiff = (text: string) => run(async () => {
    if (!artifactId) return;
    if (!looksLikeHtml(text)) throw new Error(SEAT_NOT_READY);
    const added = await addMockVersion(project, artifactId, text);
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

  return (
    <div className="mock-station" data-testid="mock-station" style={{ padding: 12 }}>
      <h2>Mock station <small>({project})</small></h2>
      <MockArtifactPane versions={versions} selectedVersion={selected} busy={busy} error={error}
        onCreate={onCreate} onRiff={onRiff} onPin={onPin} onSelect={onSelect} />
      {note ? <div role="status" data-testid="mock-note">{note}</div> : null}
    </div>
  );
}
