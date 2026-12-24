import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BoardThumbnail, fetchBoardAssets } from "../DarkroomView";
import type { BoardAsset } from "../darkroomBoard";
import { assetKey, generatedMediaUrl, indexGeneratedMedia, indexMedia } from "../darkroomLogic";
import { DEMO } from "../paseo";
import { vsListProjectMedia } from "../vsFiles";
import { isViewOnly, pieceShelves, plainArtError, projectPieces, readProjectLook, type Piece, type ProjectLook } from "./galleryLook";

export type NewArt = { title: string; path: string };
type Verdict = "PASS" | "REJECTED" | "NEEDS_REVIEW";

/** The same saved mark Darkroom uses. Rejecting never deletes the file. */
async function saveVerdict(cwd: string, asset: BoardAsset, verdict: Verdict) {
  const project = new URLSearchParams(generatedMediaUrl(cwd).split("?")[1]).get("project");
  const response = await fetch("/__vibesquad/darkroom/status", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project, cwd, source: asset.manifest?.source ?? "project", path: asset.path, verdict }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(plainArtError(result?.error ?? "", "Could not save that. Try again."));
}

/** The project's own pictures, newest first, one entry per piece: what waits for a look and what is in use. */
export function useProjectArt(project: string, enabled: boolean) {
  const [loaded, setLoaded] = useState<{ project: string; cwd: string; assets: BoardAsset[]; verdicts: Record<string, string>; partial: boolean }>();
  const [failure, setFailure] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    setFailure("");
    vsListProjectMedia(project, abort.signal)
      .then(async ({ cwd, files, modifiedAt, truncated: moreFiles }) => {
        const { items, verdicts, truncated } = await fetchBoardAssets(cwd, abort.signal);
        const own = indexMedia(files).map((asset) => ({ ...asset, modifiedAt: modifiedAt?.[asset.path] }));
        if (!abort.signal.aborted) setLoaded({ project, cwd, assets: [...own, ...indexGeneratedMedia(items)], verdicts: { ...verdicts }, partial: Boolean(truncated || moreFiles) });
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setFailure(error instanceof Error && isViewOnly(error.message) ? "view-only" : "failed");
      });
    return () => abort.abort();
  }, [project, enabled, attempt]);
  const current = enabled && loaded?.project === project ? loaded : undefined;
  const pieces = useMemo(() => current ? projectPieces(current.assets, current.verdicts) : [], [current]);
  // Art made here comes first, newest first; the project's older picture files follow shelf by shelf.
  const waiting = useMemo(() => pieceShelves(pieces.filter((piece) => piece.state === "new")).flatMap((shelf) => shelf.pieces)
    .sort((a, b) => Number(b.asset.manifest?.source === "generated") - Number(a.asset.manifest?.source === "generated")
      || (a.asset.manifest?.source === "generated" ? pieces.indexOf(a) - pieces.indexOf(b) : 0)), [pieces]);
  const kept = useMemo(() => pieces.filter((piece) => piece.state === "good"), [pieces]);
  const mark = async (item: Piece, verdict: Verdict) => {
    if (!current) return;
    await saveVerdict(current.cwd, item.asset, verdict);
    setLoaded((latest) => latest?.project === current.project
      ? { ...latest, verdicts: { ...latest.verdicts, [assetKey(item.asset)]: verdict } } : latest);
  };
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { cwd: current?.cwd, pieces, waiting, kept, partial: current?.partial ?? false, failure, retry, mark };
}

/** Colours and rules the project wrote down in its own files. */
export function useProjectLook(cwd: string | undefined, enabled: boolean) {
  const [loaded, setLoaded] = useState<{ cwd: string; look?: ProjectLook }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled || !cwd) return;
    const abort = new AbortController();
    setLoaded(undefined);
    readProjectLook(cwd, abort.signal)
      .then((look) => { if (!abort.signal.aborted) setLoaded({ cwd, look }); })
      .catch(() => { if (!abort.signal.aborted) setLoaded({ cwd }); });
    return () => abort.abort();
  }, [cwd, enabled, attempt]);
  const current = loaded?.cwd === cwd ? loaded : undefined;
  return { look: current?.look, failed: Boolean(current && !current.look), retry: () => setAttempt((n) => n + 1) };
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

/** Why the pictures are not here, in plain words. Nothing when they are. */
export function ArtProblem({ art }: { art: ProjectArt }) {
  if (art.failure === "view-only") return <p className="sg-mock-note" role="alert">{plainArtError("read-only:", "")}</p>;
  if (art.failure) return <p className="sg-mock-note" role="alert">Could not load this project’s art.{" "}
    <button type="button" className="mock-t" onClick={art.retry}>Try again</button></p>;
  return art.cwd ? null : <p className="sg-mock-note" role="status">Loading this project’s art…</p>;
}

const PAGE = 12;
const SHELF_LIMIT = 8;
/** The project's pictures, one shelf at a time and a page at a time: a real project has a thousand of them. */
export function PieceBrowser({ cwd, pieces }: { cwd: string; pieces: readonly Piece[] }) {
  const shelves = useMemo(() => pieceShelves(pieces), [pieces]);
  const [picked, setPicked] = useState("");
  const [allShelves, setAllShelves] = useState(false);
  const [shown, setShown] = useState(PAGE);
  const [look, setLook] = useState<Piece>();
  const shelf = shelves.find(({ name }) => name === picked) ?? shelves[0];
  if (!shelf) return null;
  const left = shelf.pieces.length - shown;
  return <>
    {shelves.length > 1 && <div className="sg-mock-shelves" role="group" aria-label="Kinds of pictures">
      {shelves.filter((entry, index) => allShelves || index < SHELF_LIMIT || entry === shelf).map(({ name, pieces: items }) => <button key={name} type="button" className="mock-t" aria-pressed={name === shelf.name}
        onClick={() => { setPicked(name); setShown(PAGE); }}>{name} <span>{items.length.toLocaleString()}</span></button>)}
      {shelves.length > SHELF_LIMIT && <button type="button" className="mock-t" aria-expanded={allShelves} onClick={() => setAllShelves(!allShelves)}>
        {allShelves ? "Fewer kinds" : `All ${shelves.length} kinds`}</button>}
    </div>}
    <ul className="sg-mock-kept-grid">{shelf.pieces.slice(0, shown).map((piece) => <li key={assetKey(piece.asset)}>
      <button type="button" className="sg-mock-open" aria-label={`Look closer at ${piece.title}`} title={piece.title} onClick={() => setLook(piece)}>
        <BoardThumbnail cwd={cwd} asset={piece.asset} />
        <span>{piece.title}</span>
      </button>
    </li>)}</ul>
    {left > 0 && <p className="sg-mock-note">{left.toLocaleString()} more on this shelf.{" "}
      <button type="button" className="mock-t" onClick={() => setShown((n) => n + PAGE * 2)}>Show more</button></p>}
    {look && <CloserLook cwd={cwd} piece={look} onClose={() => setLook(undefined)} />}
  </>;
}

/** Real art waiting for a look. It never says whether a rule is broken: nothing checks that yet. */
export function GalleryNewArt({ art, ownCast, onRedraw }: { art: ProjectArt; ownCast: boolean; onRedraw: (art: NewArt) => void }) {
  const { cwd, waiting, kept, partial, mark } = art;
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
    {cwd && item && <section className="sg-mock-section" aria-label="Art to check" data-testid="gallery-new-art">
      <h2 className="sg-mock-heading">
        <span className="mock-px">{item.asset.manifest?.source === "generated" ? "New art to check" : "Art to check"}</span>
        <span className="mock-rule" aria-hidden="true" />
        {waiting.length > 1 && <span className="sg-mock-step">
          <button type="button" className="mock-t" aria-label="Previous piece" disabled={saving} onClick={() => move(-1)}>‹</button>
          <span>{at + 1} of {waiting.length.toLocaleString()}</span>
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
    {(ownCast || last || error) && <section className="sg-mock-section sg-mock-kept" aria-label="Project art" data-testid="gallery-project-art">
      <h2 className="sg-mock-heading">
        <span className="mock-px">{ownCast ? "Project art" : "Your last pick"}</span>
        <span className="mock-rule" aria-hidden="true" />
        {ownCast && kept.length > 0 && <span className="sg-mock-tiny-meta">{kept.length.toLocaleString()} in the project</span>}
      </h2>
      {last && <p className="sg-mock-note" role="status">
        {last.verdict === "PASS" ? "Kept" : "Rejected"} {last.item.title}.{" "}
        <button type="button" className="mock-t" disabled={saving} onClick={() => void save(last.item, "NEEDS_REVIEW")}>Undo</button>
      </p>}
      {error && <p className="sg-mock-note" role="alert">{error}</p>}
      {ownCast && <ArtProblem art={art} />}
      {ownCast && cwd && !art.failure && <>
        {!item && <p className="sg-mock-note">{kept.length ? "Nothing new to look at." : "No art in this project yet. New pieces show up here first."}</p>}
        {item && !kept.length && <p className="sg-mock-note">Nothing kept yet. Pieces you keep show up here.</p>}
        {partial && <p className="sg-mock-note">There is more art than this page can list.</p>}
        <PieceBrowser cwd={cwd} pieces={kept} />
      </>}
    </section>}
    {cwd && look && <CloserLook cwd={cwd} piece={look} onClose={() => setLook(undefined)} />}
  </>;
}
