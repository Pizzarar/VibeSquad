import { useEffect, useMemo, useRef, useState } from "react";
import { BoardThumbnail, fetchBoardAssets, mutateBoardAssets } from "../DarkroomView";
import { assetStatus, buildSubjects, type BoardAsset } from "../darkroomBoard";
import { assetKey, indexGeneratedMedia } from "../darkroomLogic";
import { DEMO } from "../paseo";
import { vsListProjectMedia } from "../vsFiles";

export type NewArt = { title: string; path: string; place?: string };
type Waiting = NewArt & { asset: BoardAsset };

/** The project's own art still waiting for a look, newest first, one entry per piece. Nothing recorded = an empty list. */
export function useNewArt(project: string, enabled: boolean) {
  const [loaded, setLoaded] = useState<{ project: string; cwd: string; assets: BoardAsset[]; verdicts: Record<string, string> }>();
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    vsListProjectMedia(project, abort.signal)
      .then(async ({ cwd }) => {
        const { items, verdicts } = await fetchBoardAssets(cwd, abort.signal);
        if (!abort.signal.aborted) setLoaded({ project, cwd, assets: indexGeneratedMedia(items), verdicts: { ...verdicts } });
      })
      .catch(() => { /* No art list: the section stays out. */ });
    return () => abort.abort();
  }, [project, enabled]);
  const current = enabled && loaded?.project === project ? loaded : undefined;
  const waiting = useMemo<Waiting[]>(() => !current ? [] : buildSubjects(
    current.assets.filter((asset) => asset.kind === "image" && asset.manifest?.source === "generated"), current.verdicts,
  ).flatMap((card) => {
    const asset = card.buckets["Needs Review"]?.find((item) => assetStatus(item, current.verdicts) === "Needs Review");
    return asset ? [{ title: card.title, path: asset.path, place: asset.manifest?.unit, asset }] : [];
  }), [current]);
  const keep = async (item: Waiting) => {
    if (!current) return;
    await mutateBoardAssets(current.cwd, "status", [item.asset]);
    setLoaded((latest) => latest?.project === current.project
      ? { ...latest, verdicts: { ...latest.verdicts, [assetKey(item.asset)]: "PASS" } } : latest);
  };
  return { cwd: current?.cwd, waiting, keep };
}

/** Real art waiting for a look. It never says whether a rule is broken: nothing checks that yet. */
export function GalleryNewArt({ cwd, waiting, keep, onRedraw }: Omit<ReturnType<typeof useNewArt>, "cwd"> & {
  cwd: string;
  onRedraw: (art: NewArt) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const item = waiting[0];
  if (!item) return null;
  const rest = waiting.length - 1;
  const allow = async () => {
    if (busy.current || DEMO) return;
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      await keep(item);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not keep this art.");
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };
  return (
    <section className="sg-mock-section" aria-label="New art to check" data-testid="gallery-new-art">
      <h2 className="sg-mock-heading">
        <span className="mock-px">New art to check</span>
        <span className="mock-rule" aria-hidden="true" />
      </h2>
      <div className="sg-mock-new">
        <BoardThumbnail key={assetKey(item.asset)} cwd={cwd} asset={item.asset} />
        <div className="sg-mock-new-copy">
          <strong>{item.title}</strong>
          <span>{item.place ? `Made for ${item.place}. ` : ""}Not looked at yet.</span>
          {rest > 0 && <span>{rest} more waiting in Darkroom.</span>}
        </div>
      </div>
      <div className="sg-mock-new-actions">
        <button type="button" className="mock-b2" onClick={() => onRedraw(item)}>Ask for a redraw</button>
        <button type="button" className="mock-t" disabled={saving || DEMO} onClick={() => void allow()}>{saving ? "Saving…" : "Keep it"}</button>
      </div>
      {error && <p className="sg-mock-ask-note" role="alert">{error}</p>}
    </section>
  );
}
