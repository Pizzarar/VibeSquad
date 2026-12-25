// E3 + Android redesign (unit-and-redesign-p4-bug-draw): phone fast bug capture with in-page screenshot
// and finger-drawing annotation. Captures the screen without getDisplayMedia (Android WebView safe), lets
// the user draw on any attached screenshot/photo, and delivers the annotated image to the Squad's bug lane.
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useBugPill } from "./BugButton";
import { usePhoneBackLayer } from "./phoneBack";
import type { TeamView } from "./teams";
import {
  PHONE_BUG_DRAW_COLORS,
  PHONE_BUG_MAX_BYTES,
  PHONE_BUG_MAX_SHOTS,
  PHONE_BUG_MIMES,
  capturePageScreenshot,
  loadBugImage,
  mapBugPointerToImage,
  paintBugStrokes,
  renderAnnotatedBugImage,
  scaleDownBugImage,
  strokeWidthForImage,
  submitPhoneBug,
  type BugSize,
  type BugStroke,
  type LoadedBugImage,
  type PhoneBugContext,
} from "./phoneBugCapture";
import { appendSaid, useDictation } from "./useDictation";

type BugShot = { id: string; file: File; previewUrl: string };

let nextShotSeq = 1;
function makeShot(file: File): BugShot {
  return { id: `shot-${nextShotSeq++}`, file, previewUrl: URL.createObjectURL(file) };
}

function fitContain(container: BugSize, natural: BugSize): BugSize {
  if (container.width <= 0 || container.height <= 0 || natural.width <= 0 || natural.height <= 0) {
    return { width: 0, height: 0 };
  }
  const scale = Math.min(container.width / natural.width, container.height / natural.height);
  return {
    width: Math.max(1, Math.floor(natural.width * scale)),
    height: Math.max(1, Math.floor(natural.height * scale)),
  };
}

function waitFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    let left = count;
    const step = () => {
      if (--left <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

function BugDrawDialog({
  shot,
  onCancel,
  onDone,
}: {
  shot: BugShot;
  onCancel: () => void;
  onDone: (updatedFile: File) => void;
}) {
  const [color, setColor] = useState<string>(PHONE_BUG_DRAW_COLORS[0].hex);
  const [strokes, setStrokes] = useState<BugStroke[]>([]);
  const [loaded, setLoaded] = useState<LoadedBugImage | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  savingRef.current = saving;
  usePhoneBackLayer(true, () => {
    if (savingRef.current) return false;
    onCancel();
  });
  const [stageSize, setStageSize] = useState<BugSize>({ width: 0, height: 0 });
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const activePointer = useRef<number | null>(null);
  const liveStroke = useRef<BugStroke | null>(null);
  const strokesRef = useRef<BugStroke[]>([]);
  strokesRef.current = strokes;

  useEffect(() => {
    let dead = false;
    let current: LoadedBugImage | null = null;
    setLoadErr("");
    setStrokes([]);
    liveStroke.current = null;
    activePointer.current = null;
    loadBugImage(shot.file)
      .then((img) => {
        if (dead) {
          img.dispose();
          return;
        }
        current = img;
        setLoaded(img);
      })
      .catch((e) => {
        if (!dead) setLoadErr(String((e as Error)?.message || "Couldn't open that image."));
      });
    return () => {
      dead = true;
      current?.dispose();
      setLoaded(null);
    };
  }, [shot.file]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setStageSize((prev) =>
        Math.abs(prev.width - r.width) < 0.5 && Math.abs(prev.height - r.height) < 0.5
          ? prev
          : { width: r.width, height: r.height },
      );
    };
    measure();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    window.addEventListener("resize", measure);
    window.addEventListener("orientationchange", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("orientationchange", measure);
    };
  }, []);

  const naturalSize: BugSize = loaded ? { width: loaded.width, height: loaded.height } : { width: 0, height: 0 };
  const displaySize = fitContain(stageSize, naturalSize);

  const redraw = useCallback((extraStroke?: BugStroke | null) => {
    const canvas = canvasRef.current;
    if (!canvas || !loaded || displaySize.width <= 0 || displaySize.height <= 0) return;
    const dpr = Math.min(Math.max(1, window.devicePixelRatio || 1), 3);
    const targetW = Math.max(1, Math.round(displaySize.width * dpr));
    const targetH = Math.max(1, Math.round(displaySize.height * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, targetW, targetH);
    ctx.scale(targetW / loaded.width, targetH / loaded.height);
    paintBugStrokes(ctx, extraStroke ? [...strokesRef.current, extraStroke] : strokesRef.current);
  }, [displaySize.height, displaySize.width, loaded]);

  useEffect(() => {
    redraw(liveStroke.current);
  }, [strokes, redraw]);

  const toImagePoint = (e: ReactPointerEvent<HTMLCanvasElement>, clamp: boolean) => {
    const canvas = canvasRef.current;
    if (!canvas || !loaded) return null;
    return mapBugPointerToImage(
      { x: e.clientX, y: e.clientY },
      canvas.getBoundingClientRect(),
      { width: loaded.width, height: loaded.height },
      { clamp },
    );
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!loaded || saving) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // Only one finger draws at a time; ignore a second finger while one is active.
    if (activePointer.current !== null) return;
    const pt = toImagePoint(e, false);
    if (!pt) return;
    e.preventDefault();
    activePointer.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic events or older WebViews may not allow pointer capture.
    }
    const width = strokeWidthForImage({ width: loaded.width, height: loaded.height }, displaySize.width);
    const stroke: BugStroke = { color, width, points: [pt] };
    liveStroke.current = stroke;
    redraw(stroke);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointer.current !== e.pointerId || !liveStroke.current) return;
    const pt = toImagePoint(e, true);
    if (!pt) return;
    e.preventDefault();
    const pts = liveStroke.current.points;
    const last = pts[pts.length - 1];
    if (last && Math.hypot(pt.x - last.x, pt.y - last.y) < 0.75) return;
    pts.push(pt);
    redraw(liveStroke.current);
  };

  const endStroke = (e: ReactPointerEvent<HTMLCanvasElement>, commit: boolean) => {
    if (activePointer.current !== e.pointerId) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore release errors.
    }
    const finished = liveStroke.current;
    liveStroke.current = null;
    activePointer.current = null;
    if (commit && finished && finished.points.length > 0) {
      setStrokes((prev) => [...prev, finished]);
    } else {
      redraw(null);
    }
  };

  const handleUndo = () => {
    if (activePointer.current !== null) return;
    setStrokes((prev) => prev.slice(0, -1));
  };

  const handleClear = () => {
    liveStroke.current = null;
    activePointer.current = null;
    setStrokes([]);
  };

  const handleDone = async () => {
    if (!loaded || saving) return;
    if (strokes.length === 0) {
      onDone(shot.file);
      return;
    }
    setSaving(true);
    setLoadErr("");
    try {
      const updated = await renderAnnotatedBugImage(loaded, strokes, shot.file.name || "bug-shot");
      onDone(updated);
    } catch (e) {
      setLoadErr(String((e as Error)?.message || "Couldn't save your drawing."));
      setSaving(false);
    }
  };

  return (
    <div
      className="phone-bug-draw"
      role="dialog"
      aria-modal="true"
      aria-label="Draw on screenshot"
      data-testid="phone-bug-draw-modal"
    >
      <div className="phone-bug-draw-bar">
        <span className="phone-bug-draw-title">Draw with your finger</span>
      </div>

      <div className="phone-bug-draw-stage" ref={stageRef}>
        {loadErr && (
          <div role="alert" className="phone-bug-error" data-testid="phone-bug-draw-error">
            {loadErr}
          </div>
        )}
        {loaded && displaySize.width > 0 && displaySize.height > 0 && (
          <div
            className="phone-bug-draw-frame"
            data-testid="phone-bug-draw-frame"
            style={{ width: displaySize.width, height: displaySize.height }}
          >
            <img
              src={shot.previewUrl}
              alt="Screenshot to annotate"
              className="phone-bug-draw-img"
              draggable={false}
            />
            <canvas
              ref={canvasRef}
              className="phone-bug-draw-canvas"
              data-testid="phone-bug-draw-canvas"
              aria-label="Drawing surface"
              data-stroke-count={strokes.length}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={(e) => endStroke(e, true)}
              onPointerCancel={(e) => endStroke(e, false)}
            />
          </div>
        )}
      </div>

      <div className="phone-bug-draw-foot">
        <div className="phone-bug-draw-tools">
          <div className="phone-bug-colors" role="radiogroup" aria-label="Drawing colour">
            {PHONE_BUG_DRAW_COLORS.map((c) => {
              const active = color === c.hex;
              return (
                <button
                  key={c.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={`${c.label} colour`}
                  data-testid={`phone-bug-color-${c.id}`}
                  className={`phone-bug-swatch${active ? " active" : ""}`}
                  style={{ backgroundColor: c.hex }}
                  onClick={() => setColor(c.hex)}
                />
              );
            })}
          </div>
          <div className="phone-bug-draw-bar-actions">
            <button
              type="button"
              className="btn phone-bug-btn"
              data-testid="phone-bug-draw-undo"
              aria-label="Undo last stroke"
              disabled={strokes.length === 0 || saving}
              onClick={handleUndo}
            >
              Undo
            </button>
            <button
              type="button"
              className="btn phone-bug-btn"
              data-testid="phone-bug-draw-clear"
              aria-label="Clear drawing"
              disabled={strokes.length === 0 || saving}
              onClick={handleClear}
            >
              Clear
            </button>
          </div>
        </div>
        <div className="phone-bug-draw-actions">
          <button
            type="button"
            className="btn phone-bug-btn"
            data-testid="phone-bug-draw-cancel"
            disabled={saving}
            onClick={onCancel}
          >
            Discard drawing
          </button>
          <button
            type="button"
            className="btn phone-bug-btn phone-bug-primary"
            data-testid="phone-bug-draw-done"
            disabled={saving || !loaded}
            onClick={() => void handleDone()}
          >
            {saving ? "Saving…" : "Done"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function PhoneBugSheet({
  teamId,
  bugLaneId,
  ctx,
  onClose,
  onSent,
}: {
  teamId: string;
  bugLaneId: string;
  ctx: PhoneBugContext;
  onClose: () => void;
  onSent?: (cardId: string) => void;
}) {
  const [text, setText] = useState("");
  const [shots, setShots] = useState<BugShot[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const capturingRef = useRef(false);
  capturingRef.current = capturing;
  usePhoneBackLayer(true, () => {
    if (busyRef.current || capturingRef.current) return false;
    onClose();
  });
  const [err, setErr] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  const shotsRef = useRef<BugShot[]>([]);
  const captureAbortRef = useRef<AbortController | null>(null);
  shotsRef.current = shots;
  const { supported: canSpeak, listening, toggle: toggleMic } = useDictation((said) => setText((t) => appendSaid(t, said)), setErr);

  useEffect(() => {
    area.current?.focus();
    return () => {
      captureAbortRef.current?.abort();
      captureAbortRef.current = null;
      for (const s of shotsRef.current) URL.revokeObjectURL(s.previewUrl);
    };
  }, []);

  const roomLeft = PHONE_BUG_MAX_SHOTS - shots.length;
  const editingShot = editingId ? shots.find((s) => s.id === editingId) ?? null : null;

  const addFiles = async (list: FileList | null) => {
    const all = Array.from(list ?? []);
    if (!all.length) return;
    if (shotsRef.current.length >= PHONE_BUG_MAX_SHOTS) {
      setErr(`You can attach up to ${PHONE_BUG_MAX_SHOTS} pictures.`);
      return;
    }
    setErr("");
    const accepted = all.filter((f) => PHONE_BUG_MIMES.includes(f.type));
    const droppedMime = accepted.length < all.length;
    const slots = Math.max(0, PHONE_BUG_MAX_SHOTS - shotsRef.current.length);
    const toProcess = accepted.slice(0, slots);
    const prepared: BugShot[] = [];
    const errors: string[] = [];
    for (const raw of toProcess) {
      try {
        const scaled = await scaleDownBugImage(raw);
        if (scaled.size > PHONE_BUG_MAX_BYTES) {
          errors.push("Pictures must be under 8 MB.");
          continue;
        }
        prepared.push(makeShot(scaled));
      } catch (e) {
        errors.push(String((e as Error)?.message || "Couldn't open that picture."));
      }
    }
    if (prepared.length > 0) {
      setShots((prev) => [...prev, ...prepared].slice(0, PHONE_BUG_MAX_SHOTS));
      setEditingId(prepared[0].id);
    }
    if (droppedMime) errors.unshift("Pictures must be PNG, JPEG, or WebP.");
    if (errors.length > 0) setErr(errors[0]);
  };

  const takeScreenshot = async () => {
    if (capturing || busy) return;
    if (shotsRef.current.length >= PHONE_BUG_MAX_SHOTS) {
      setErr(`You can attach up to ${PHONE_BUG_MAX_SHOTS} pictures.`);
      return;
    }
    setErr("");
    setCapturing(true);
    const controller = new AbortController();
    captureAbortRef.current = controller;
    try {
      await waitFrames(2);
      if (controller.signal.aborted) return;
      const file = await capturePageScreenshot({ signal: controller.signal });
      if (controller.signal.aborted) return;
      const shot = makeShot(file);
      setShots((prev) => [...prev, shot].slice(0, PHONE_BUG_MAX_SHOTS));
      setEditingId(shot.id);
    } catch (e) {
      if (!controller.signal.aborted) {
        setErr(String((e as Error)?.message || "Couldn't capture the screen. Use Camera or Gallery instead."));
      }
    } finally {
      if (captureAbortRef.current === controller) {
        captureAbortRef.current = null;
        setCapturing(false);
      }
    }
  };

  const removeShot = (id: string) => {
    const target = shotsRef.current.find((s) => s.id === id);
    if (target) URL.revokeObjectURL(target.previewUrl);
    setShots((prev) => prev.filter((s) => s.id !== id));
    setEditingId((cur) => (cur === id ? null : cur));
  };

  const replaceShotFile = (id: string, file: File) => {
    if (file === shotsRef.current.find((s) => s.id === id)?.file) {
      setEditingId(null);
      return;
    }
    setShots((prev) =>
      prev.map((s) => {
        if (s.id !== id) return s;
        URL.revokeObjectURL(s.previewUrl);
        return { id: s.id, file, previewUrl: URL.createObjectURL(file) };
      }),
    );
    setEditingId(null);
  };

  const send = async () => {
    setBusy(true);
    setErr("");
    try {
      const out = await submitPhoneBug({ text, teamId, bugLaneId, ctx, shots: shots.map((s) => s.file) });
      if (out.error) setErr(`Parked as #${out.cardId}, not delivered: ${out.error}`);
      else {
        onSent?.(out.cardId);
        onClose();
      }
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div
        className={`phone-bug-scrim${capturing ? " is-capturing" : ""}`}
        data-testid="phone-bug-sheet"
        onClick={editingShot || capturing ? undefined : onClose}
      >
        <div
          className="phone-bug-sheet"
          role="dialog"
          aria-label="Report a bug"
          aria-hidden={capturing || Boolean(editingShot)}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="phone-bug-head">
            <h2 className="phone-bug-title">Report a bug</h2>
            <button
              type="button"
              className="btn phone-bug-btn phone-bug-close"
              aria-label="Close report a bug"
              onClick={onClose}
            >
              ×
            </button>
          </div>
          <textarea
            ref={area}
            className="phone-bug-textarea"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={4}
            placeholder="What went wrong?"
            aria-label="Bug description"
          />
          {shots.length > 0 && (
            <div className="phone-bug-thumbs" aria-label="Attached pictures">
              {shots.map((s, idx) => (
                <div className="phone-bug-thumb-wrap" key={s.id}>
                  <button
                    type="button"
                    className="phone-bug-thumb"
                    data-testid={`phone-bug-thumb-${idx}`}
                    aria-label={`Draw on picture ${idx + 1}`}
                    onClick={() => setEditingId(s.id)}
                  >
                    <img src={s.previewUrl} alt={`Attached picture ${idx + 1}`} />
                    <span className="phone-bug-thumb-badge">Draw</span>
                  </button>
                  <button
                    type="button"
                    className="phone-bug-thumb-rm"
                    data-testid={`phone-bug-remove-${idx}`}
                    aria-label={`Remove picture ${idx + 1}`}
                    onClick={() => removeShot(s.id)}
                  >
                    <span className="phone-bug-thumb-x" aria-hidden="true">×</span>
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="phone-bug-tools">
            <button
              type="button"
              className="btn phone-bug-btn"
              data-testid="phone-bug-screenshot"
              aria-label="Take a screenshot"
              disabled={capturing || busy || roomLeft <= 0}
              onClick={() => void takeScreenshot()}
            >
              {capturing ? "Capturing…" : "Screenshot"}
            </button>
            <label
              className={`btn phone-bug-btn${roomLeft <= 0 ? " is-disabled" : ""}`}
              data-testid="phone-bug-attach"
              aria-disabled={roomLeft <= 0}
            >
              Camera
              <input
                type="file"
                accept="image/*"
                capture="environment"
                disabled={roomLeft <= 0}
                hidden
                onChange={(e) => {
                  void addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
            <label
              className={`btn phone-bug-btn${roomLeft <= 0 ? " is-disabled" : ""}`}
              data-testid="phone-bug-gallery"
              aria-disabled={roomLeft <= 0}
            >
              Gallery
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                disabled={roomLeft <= 0}
                hidden
                onChange={(e) => {
                  void addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
            {canSpeak && (
              <button
                type="button"
                className="btn phone-bug-btn"
                data-testid="phone-bug-mic"
                aria-pressed={listening}
                onClick={toggleMic}
              >
                {listening ? "Stop" : "Dictate"}
              </button>
            )}
          </div>
          <div className="phone-bug-meta">
            <span>{`${ctx.squad}${ctx.lane ? ` · ${ctx.lane}` : ""} · Android APK`}</span>
            {shots.length > 0 && <span data-testid="phone-bug-shots">{`${shots.length} attached`}</span>}
          </div>
          {err && (
            <div role="alert" className="phone-bug-error" data-testid="phone-bug-error">
              {err}
            </div>
          )}
          <div className="phone-bug-footer">
            <button type="button" className="btn phone-bug-btn" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn phone-bug-btn phone-bug-primary"
              data-testid="phone-bug-send"
              disabled={busy || capturing || !text.trim()}
              onClick={() => void send()}
            >
              {busy ? "Sending…" : "Send"}
            </button>
          </div>
        </div>
      </div>

      {editingShot && (
        <BugDrawDialog
          shot={editingShot}
          onCancel={() => setEditingId(null)}
          onDone={(updatedFile) => replaceShotFile(editingShot.id, updatedFile)}
        />
      )}
    </>
  );
}

/** Drop-in bug pill for PhoneCockpit: unread count + pulse from BugButton, tap opens the capture sheet. */
export function PhoneBugPill({ view, activeLane, hostId }: { view: TeamView; activeLane?: string; hostId?: string }) {
  const { pin, teamId, counts, pulse, markSeen } = useBugPill(view);
  const [open, setOpen] = useState(false);
  if (!pin) return null;
  return (
    <>
      <button
        type="button"
        className={`bug-btn${counts.unseen > 0 ? " has-new" : ""}${pulse ? " pulse" : ""}`}
        data-testid={`phone-bug-pill-${teamId}`}
        aria-label={`Report a bug, ${counts.total} open, ${counts.unseen} new`}
        onClick={() => {
          markSeen();
          setOpen(true);
        }}
      >
        🪲{counts.total > 0 && <span className="bug-btn-n">{counts.total}</span>}
      </button>
      {open && (
        <PhoneBugSheet
          teamId={teamId}
          bugLaneId={pin.lane.id}
          ctx={{ squad: teamId, lane: activeLane, hostId }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
