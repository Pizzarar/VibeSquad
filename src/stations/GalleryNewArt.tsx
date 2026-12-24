import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BoardThumbnail, fetchBoardAssets } from "../DarkroomView";
import { assetStatus, buildSubjects, type BoardAsset } from "../darkroomBoard";
import { assetKey, generatedMediaUrl, indexGeneratedMedia } from "../darkroomLogic";
import { DEMO } from "../paseo";
import { vsListProjectMedia } from "../vsFiles";

export type NewArt = { title: string; path: string; place?: string };
type Piece = NewArt & { asset: BoardAsset };
type Verdict = "PASS" | "REJECTED" | "NEEDS_REVIEW";

/** The same saved mark Darkroom uses. Rejecting never deletes the file. */
async function saveVerdict(cwd: string, asset: BoardAsset, verdict: Verdict) {
  const project = new URLSearchParams(generatedMediaUrl(cwd).split("?")[1]).get("project");
  const response = await fetch("/__vibesquad/darkroom/status", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project, cwd, source: asset.manifest?.source ?? "project", path: asset.path, verdict }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(result?.error || "Could not save that. Try again.");
}

/** The project's own art, newest first, one entry per piece: what waits for a look and what was kept. */
export function useProjectArt(project: string, enabled: boolean) {
  const [loaded, setLoaded] = useState<{ project: string; cwd: string; assets: BoardAsset[]; verdicts: Record<string, string>; partial: boolean }>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    setFailed(false);
    vsListProjectMedia(project, abort.signal)
      .then(async ({ cwd }) => {
        const { items, verdicts, truncated } = await fetchBoardAssets(cwd, abort.signal);
        if (!abort.signal.aborted) setLoaded({ project, cwd, assets: indexGeneratedMedia(items), verdicts: { ...verdicts }, partial: Boolean(truncated) });
      })
      .catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [project, enabled, attempt]);
  const current = enabled && loaded?.project === project ? loaded : undefined;
  const [waiting, kept] = useMemo<[Piece[], Piece[]]>(() => {
    const cards = !current ? [] : buildSubjects(
      current.assets.filter((asset) => asset.kind === "image" && asset.manifest?.source === "generated" && !asset.manifest.pruned), current.verdicts,
    );
    const pick = (status: "Needs Review" | "Good") => cards.flatMap((card): Piece[] => {
      const asset = card.buckets[status]?.[0];
      return asset ? [{ title: card.title, path: asset.path, place: asset.manifest?.unit?.replace(/[-_]+/g, " "), asset }] : [];
    });
    return [pick("Needs Review"), pick("Good")];
  }, [current]);
  const mark = async (item: Piece, verdict: Verdict) => {
    if (!current) return;
    await saveVerdict(current.cwd, item.asset, verdict);
    setLoaded((latest) => latest?.project === current.project
      ? { ...latest, verdicts: { ...latest.verdicts, [assetKey(item.asset)]: verdict } } : latest);
  };
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { cwd: current?.cwd, waiting, kept, partial: current?.partial ?? false, failed, retry, mark };
}
type ProjectArt = ReturnType<typeof useProjectArt>;

/** One piece at full size. The browser gives focus back to the button that opened it. */
function CloserLook({ cwd, piece, onClose }: { cwd: string; piece: Piece; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  const close = () => ref.current?.close();
  return <dialog ref={ref} className="sg-mock-look" aria-label={piece.title} data-owns-escape="" onClose={onClose}
    onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.preventDefault(); // This Esc closes the picture, not the station.
      event.stopPropagation();
      close();
    }}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <header><strong>{piece.title}</strong><button type="button" className="mock-t" onClick={close}>Close</button></header>
    <BoardThumbnail cwd={cwd} asset={piece.asset} />
  </dialog>;
}

/** Real art waiting for a look. It never says whether a rule is broken: nothing checks that yet. */
export function GalleryNewArt({ art, onRedraw }: { art: ProjectArt; onRedraw: (art: NewArt) => void }) {
  const { cwd, waiting, kept, partial, failed, retry, mark } = art;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [place, setPlace] = useState(0);
  const [last, setLast] = useState<{ item: Piece; verdict: Verdict }>();
  const [look, setLook] = useState<Piece>();
  const busy = useRef(false);
  const at = Math.min(place, Math.max(0, waiting.length - 1));
  const item = waiting[at];
  const save = async (target: Piece, verdict: Verdict) => {
    if (busy.current || DEMO) return;
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      await mark(target, verdict);
      setLast(verdict === "NEEDS_REVIEW" ? undefined : { item: target, verdict });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save that. Try again.");
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };
  const move = (step: number) => {
    setError("");
    setPlace((at + step + waiting.length) % waiting.length);
  };
  return <>
    {cwd && item && <section className="sg-mock-section" aria-label="New art to check" data-testid="gallery-new-art">
      <h2 className="sg-mock-heading">
        <span className="mock-px">New art to check</span>
        <span className="mock-rule" aria-hidden="true" />
        {waiting.length > 1 && <span className="sg-mock-step">
          <button type="button" className="mock-t" aria-label="Previous piece" disabled={saving} onClick={() => move(-1)}>‹</button>
          <span>{at + 1} of {waiting.length}</span>
          <button type="button" className="mock-t" aria-label="Next piece" disabled={saving} onClick={() => move(1)}>›</button>
        </span>}
      </h2>
      <div className="sg-mock-new">
        <button type="button" className="sg-mock-open" aria-label={`Look closer at ${item.title}`} onClick={() => setLook(item)}>
          <BoardThumbnail key={assetKey(item.asset)} cwd={cwd} asset={item.asset} />
        </button>
        <div className="sg-mock-new-copy">
          <strong>{item.title}</strong>
          <span>{item.place ? `Made for ${item.place}. ` : ""}Not looked at yet.</span>
        </div>
      </div>
      <div className="sg-mock-new-actions">
        <button type="button" className="mock-b2" onClick={() => onRedraw(item)}>Ask for a redraw</button>
        <button type="button" className="mock-t" disabled={saving || DEMO} onClick={() => void save(item, "PASS")}>{saving ? "Saving…" : "Keep it"}</button>
        <button type="button" className="mock-t" disabled={saving || DEMO} title="Moves it to Old / Cleanup in Darkroom. The file stays."
          onClick={() => void save(item, "REJECTED")}>Reject</button>
      </div>
    </section>}
    <section className="sg-mock-section sg-mock-kept" aria-label="Project art" data-testid="gallery-project-art">
      <h2 className="sg-mock-heading">
        <span className="mock-px">Project art</span>
        <span className="mock-rule" aria-hidden="true" />
        {kept.length > 0 && <span className="sg-mock-tiny-meta">{kept.length} kept</span>}
      </h2>
      {last && <p className="sg-mock-note" role="status">
        {last.verdict === "PASS" ? "Kept" : "Rejected"} {last.item.title}.{" "}
        <button type="button" className="mock-t" disabled={saving} onClick={() => void save(last.item, "NEEDS_REVIEW")}>Undo</button>
      </p>}
      {error && <p className="sg-mock-note" role="alert">{error}</p>}
      {failed ? <p className="sg-mock-note" role="alert">Could not load this project’s art.{" "}
          <button type="button" className="mock-t" onClick={retry}>Try again</button></p>
        : !cwd ? <p className="sg-mock-note" role="status">Loading this project’s art…</p>
        : <>
          {!item && <p className="sg-mock-note">{kept.length ? "Nothing new to look at." : "No art made for this project yet. New pieces show up here first."}</p>}
          {item && !kept.length && <p className="sg-mock-note">Nothing kept yet. Pieces you keep show up here.</p>}
          {partial && <p className="sg-mock-note">There is more art than this page can list. Darkroom has the older pieces.</p>}
          {kept.length > 0 && <ul className="sg-mock-kept-grid">{kept.slice(0, 12).map((piece) => <li key={assetKey(piece.asset)}>
            <button type="button" className="sg-mock-open" aria-label={`Look closer at ${piece.title}`} onClick={() => setLook(piece)}>
              <BoardThumbnail cwd={cwd} asset={piece.asset} />
              <span>{piece.title}</span>
            </button>
          </li>)}</ul>}
          {kept.length > 12 && <p className="sg-mock-note">{kept.length - 12} more in Darkroom.</p>}
        </>}
    </section>
    {cwd && look && <CloserLook cwd={cwd} piece={look} onClose={() => setLook(undefined)} />}
  </>;
}
