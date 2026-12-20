import { useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import type { StationDescriptor } from "./types";
import "./playtest.css";

type HitStatus = "open" | "fixed" | "broken";

type PlaytestHit = {
  id: string;
  scene: string;
  ts: string;
  sha: string;
  t: string;
  st: HitStatus;
  box: { x: number; y: number };
};

type AnnotBox = {
  x: number;
  y: number;
  w: number;
  h: number;
};

const BOX_W = 22;
const BOX_H = 26;
const MAX_BOX_X = 100 - BOX_W;
const MAX_BOX_Y = 100 - BOX_H;

function clampBoxCoords(x: number, y: number): { x: number; y: number } {
  return {
    x: Math.max(0, Math.min(MAX_BOX_X, x)),
    y: Math.max(0, Math.min(MAX_BOX_Y, y)),
  };
}

const STATUS_META: Record<HitStatus, { chipClass: string; label: string }> = {
  open: { chipClass: "c-hit", label: "Open" },
  fixed: { chipClass: "c-landed", label: "Fixed" },
  broken: { chipClass: "c-wait", label: "Still broken" },
};

const INITIAL_HITS: PlaytestHit[] = [
  { id: "h1", scene: "track_bog.tscn", ts: "00:42.18", sha: "a3f9c21", t: "Kart clips through the reed wall", st: "open", box: { x: 52, y: 52 } },
  { id: "h2", scene: "lap_hud.tscn", ts: "01:58.40", sha: "a3f9c21", t: "Lap counter shows 4 of 3", st: "fixed", box: { x: 6, y: 8 } },
  { id: "h3", scene: "track_bog.tscn", ts: "02:31.07", sha: "9e0b7d2", t: "Coin sparkle stays after pickup", st: "broken", box: { x: 34, y: 58 } },
];

const SLIMEDRIFT_SPRITE = [
  "........",
  "...aa...",
  "..aaaa..",
  ".aawaaa.",
  ".aaaaaa.",
  "aadaadaa",
  "aaaaaaaa",
  "a.aa.aa.",
];

function GameSceneSvg() {
  return (
    <svg className="pt-svg-bg" viewBox="0 0 320 180" preserveAspectRatio="none" aria-hidden="true">
      <rect width="320" height="34" fill="#241552" />
      <rect y="34" width="320" height="26" fill="#4a2278" />
      <rect y="60" width="320" height="22" fill="#7d3391" />
      <rect y="82" width="320" height="18" fill="#b3478f" />
      <circle cx="160" cy="92" r="30" fill="#ffd36b" />
      <rect y="100" width="320" height="80" fill="#17233f" />
      <polygon points="132,100 188,100 304,180 16,180" fill="#2b2f55" />
      <polygon points="158,100 162,100 172,180 148,180" fill="#f4f1fb" />
      <rect x="0" y="100" width="320" height="2" fill="#6ee7c8" />
      <rect x="236" y="118" width="18" height="48" fill="#3f7a3a" />
      <rect x="250" y="126" width="14" height="40" fill="#2f5e2c" />
    </svg>
  );
}

function SlimeKartSprite({ size }: { size: number }) {
  const rects: { x: number; y: number; w: number; fill: string }[] = [];
  SLIMEDRIFT_SPRITE.forEach((row, y) => {
    let x = 0;
    while (x < 8) {
      const ch = row[x];
      if (ch === ".") {
        x += 1;
        continue;
      }
      let w = 1;
      while (x + w < 8 && row[x + w] === ch) w += 1;
      const fill = ch === "a" ? "#7be06a" : ch === "w" ? "#f4f0ff" : "#12101f";
      rects.push({ x, y, w, fill });
      x += w;
    }
  });
  return (
    <svg width={size} height={size} viewBox="0 0 8 8" shapeRendering="crispEdges" aria-hidden="true">
      {rects.map((r) => (
        <rect key={`${r.x}-${r.y}`} x={r.x} y={r.y} width={r.w} height={1} fill={r.fill} />
      ))}
    </svg>
  );
}

/** Playtest station body: interactive Godot frame annotation + hit triage list. */
export function PlaytestStationBody(_props: { project: string; screenId?: string; artifactId?: string }) {
  const [hits, setHits] = useState<PlaytestHit[]>(INITIAL_HITS);
  const [selectedId, setSelectedId] = useState<string>("h1");
  const [box, setBox] = useState<AnnotBox>({ x: INITIAL_HITS[0].box.x, y: INITIAL_HITS[0].box.y, w: BOX_W, h: BOX_H });
  const [note, setNote] = useState("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const noteInputRef = useRef<HTMLInputElement>(null);

  const selectedHit = hits.find((h) => h.id === selectedId) ?? hits[0];
  const openCount = hits.filter((h) => h.st !== "fixed").length;

  function handleFrameClick(e: MouseEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xPct = ((e.clientX - rect.left) / rect.width) * 100;
    const yPct = ((e.clientY - rect.top) / rect.height) * 100;
    const clamped = clampBoxCoords(xPct - BOX_W / 2, yPct - BOX_H / 2);
    setBox({
      ...clamped,
      w: BOX_W,
      h: BOX_H,
    });
    noteInputRef.current?.focus();
  }

  function handleFrameKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? 8 : 2;
    let dx = 0;
    let dy = 0;
    if (e.key === "ArrowLeft") dx = -step;
    else if (e.key === "ArrowRight") dx = step;
    else if (e.key === "ArrowUp") dy = -step;
    else if (e.key === "ArrowDown") dy = step;
    else return;

    e.preventDefault();
    setBox((prev) => ({
      ...prev,
      ...clampBoxCoords(prev.x + dx, prev.y + dy),
    }));
  }

  function handleSelectHit(hit: PlaytestHit) {
    setSelectedId(hit.id);
    setBox((prev) => ({
      ...prev,
      ...clampBoxCoords(hit.box.x, hit.box.y),
    }));
  }

  function handleSubmitHit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmed = note.trim();
    const id = `h${hits.length + 1}-${Date.now().toString(36)}`;
    const nextHit: PlaytestHit = {
      id,
      scene: "track_bog.tscn",
      ts: "00:42.18",
      sha: "a3f9c21",
      t: trimmed || "Something looks off in the box",
      st: "open",
      box: { x: box.x, y: box.y },
    };
    setHits((prev) => [nextHit, ...prev]);
    setSelectedId(id);
    setNote("");
    setStatusMsg("Playtest hit sent to Bugs with a screenshot.");
  }

  function handleMarkStatus(nextStatus: HitStatus) {
    if (!selectedHit) return;
    setHits((prev) => prev.map((h) => (h.id === selectedHit.id ? { ...h, st: nextStatus } : h)));
    setStatusMsg(`Marked "${selectedHit.t}" ${nextStatus === "fixed" ? "fixed" : "still broken"}.`);
  }

  function handleJumpToBuild() {
    if (!selectedHit) return;
    setStatusMsg(`Opening ${selectedHit.scene} at ${selectedHit.ts} in build ${selectedHit.sha}.`);
  }

  return (
    <div className="pt-root" data-testid="station-playtest-body">
      <div className="pt-topbar">
        <span className="pt-kind">build a3f9c21</span>
        <span className="pt-hint">In game, F8 opens the hit overlay. Click the frame to move the box.</span>
        {statusMsg && (
          <span className="pt-toast" role="status">
            {statusMsg}
          </span>
        )}
      </div>

      <div className="ptg">
        <div className="pt-box">
          <div className="pt-bh">
            <span>In-game overlay</span>
            <span className="pt-grow" />
            <span className="pt-kind">track_bog.tscn · 00:42.18</span>
          </div>
          <div className="pt-bb">
            <div
              className="ptgame"
              data-tag="Playtest frame"
              tabIndex={0}
              aria-label="Playtest frame: use arrow keys to move the annotation box, Shift plus arrow keys for larger steps, or click to place"
              onClick={handleFrameClick}
              onKeyDown={handleFrameKeyDown}
            >
              <GameSceneSvg />
              <span className="pt-hud pt-hud-left">Lap 2 of 3 · 00:42.18</span>
              <span className="pt-kart">
                <SlimeKartSprite size={52} />
              </span>
              <span
                className="pt-annot"
                style={{ left: `${box.x}%`, top: `${box.y}%`, width: `${box.w}%`, height: `${box.h}%` }}
              >
                <b>!</b>
              </span>
              <span className="pt-hud pt-hud-right">● Hit · F8</span>
            </div>

            <form className="pt-form" autoComplete="off" onSubmit={handleSubmitHit}>
              <input
                ref={noteInputRef}
                id="ptNote"
                className="pt-in"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="One line: what’s wrong in the box?"
                aria-label="Hit note"
              />
              <button type="submit" className="pt-btn danger">
                Send hit
              </button>
            </form>
          </div>
        </div>

        <div className="pt-box">
          <div className="pt-bh">
            <span>Playtest hits</span>
            <span className="pt-nb">{openCount}</span>
          </div>
          <div className="pt-bb pt-scr">
            {hits.map((h) => {
              const meta = STATUS_META[h.st];
              const isSelected = selectedHit?.id === h.id;
              return (
                <button
                  key={h.id}
                  type="button"
                  className={`pt-item${isSelected ? " on" : ""}`}
                  data-tag={`Playtest hit: ${h.t}`}
                  aria-pressed={isSelected}
                  onClick={() => handleSelectHit(h)}
                >
                  <span className="pt-thumb">
                    <GameSceneSvg />
                    <span className="pt-thumb-annot" style={{ left: `${h.box.x}%`, top: `${h.box.y}%` }} />
                  </span>
                  <span className="pt-hit-meta">
                    <b className="pt-hit-title pt-ell">{h.t}</b>
                    <span className="pt-hit-sub pt-ell">
                      {h.scene} · {h.ts} · {h.sha}
                    </span>
                  </span>
                  <span className={`pt-chip ${meta.chipClass}`}>{meta.label}</span>
                </button>
              );
            })}
          </div>
          <div className="pt-actions">
            <span className="pt-sel-label pt-ell">{selectedHit?.t}</span>
            <button type="button" className="pt-btn sm primary" onClick={() => handleMarkStatus("fixed")}>
              Fixed
            </button>
            <button type="button" className="pt-btn sm warn" onClick={() => handleMarkStatus("broken")}>
              Still broken
            </button>
            <button type="button" className="pt-btn sm" onClick={handleJumpToBuild}>
              Jump to build
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export const playtestStation: StationDescriptor = {
  id: "playtest",
  n: 9,
  label: "Playtest",
  forLine: "Play the running Godot build and show Bugs where it goes wrong.",
  Body: PlaytestStationBody,
};
