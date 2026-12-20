import { useEffect, useMemo, useRef, useState } from "react";
import type { StationDescriptor } from "./types";
import "./sound.css";

type SoundId = "boost" | "coin" | "engine";
type MixId = "A" | "B" | "C";

type SoundSpec = {
  id: SoundId;
  name: string;
  len: number;
  loop?: boolean;
  env: (t: number) => number;
};

type SoundRange = {
  a: number;
  b: number;
  t: string;
};

const SOUNDS: Record<SoundId, SoundSpec> = {
  boost: {
    id: "boost",
    name: "kart_boost.wav",
    len: 2.4,
    env: (t) => (t < 0.1 ? t * 10 : Math.exp(-t * 0.9)),
  },
  coin: {
    id: "coin",
    name: "coin_pickup.wav",
    len: 0.6,
    env: (t) => Math.exp(-t * 5),
  },
  engine: {
    id: "engine",
    name: "engine_loop.wav",
    len: 4.0,
    loop: true,
    env: (t) => 0.7 + 0.15 * Math.sin(t * 9),
  },
};

const SOUND_KEYS: SoundId[] = ["boost", "coin", "engine"];
const MIX_IDS: MixId[] = ["A", "B", "C"];
const MIX_LUFS: Record<MixId, number> = { A: -13.8, B: -11.2, C: -15.1 };
const MIN_RANGE_SPAN = 0.05;

function snapToStep(t: number, max: number): number {
  const snapped = Math.round(t / MIN_RANGE_SPAN) * MIN_RANGE_SPAN;
  return Number(Math.max(0, Math.min(max, snapped)).toFixed(2));
}

const INITIAL_RANGES: Record<SoundId, SoundRange[]> = {
  boost: [{ a: 1.2, b: 1.8, t: "Cut metallic ring" }],
  engine: [{ a: 3.6, b: 4.0, t: "Click at the loop seam" }],
  coin: [],
};

function buildWaveBars(spec: SoundSpec): { x: number; y: number; h: number }[] {
  const n = 160;
  const bars: { x: number; y: number; h: number }[] = [];
  for (let i = 0; i < n; i++) {
    const t = (i / n) * spec.len;
    const hash = Math.abs((Math.sin(i * 12.9898 + spec.id.length * 7) * 43758.5453) % 1);
    const a = spec.env(t) * (0.55 + 0.45 * hash);
    const h = Math.max(1.5, a * 46);
    bars.push({ x: i * 3.75, y: 55 - h, h: h * 2 });
  }
  return bars;
}

function HumBadge() {
  return (
    <span className="so-av" aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 14 14">
        <rect x="3" y="2" width="8" height="9" rx="3" fill="#6cc4ff" />
        <rect x="4.5" y="4.5" width="1.8" height="2" fill="#0e0f1d" />
        <rect x="7.7" y="4.5" width="1.8" height="2" fill="#0e0f1d" />
        <rect x="5" y="8" width="4" height="1.2" fill="#0e0f1d" />
      </svg>
    </span>
  );
}

export function SoundStationBody(_props: { project: string; screenId?: string; artifactId?: string }) {
  const [selectedSound, setSelectedSound] = useState<SoundId>("engine");
  const [mix, setMix] = useState<MixId>("B");
  const [loop, setLoop] = useState(false);
  const [ranges, setRanges] = useState<Record<SoundId, SoundRange[]>>(INITIAL_RANGES);
  const [draft, setDraft] = useState<{ a: number; b: number } | null>(null);
  const [dragPreview, setDragPreview] = useState<{ a: number; b: number } | null>(null);
  const [noteText, setNoteText] = useState("");
  const [playheadX, setPlayheadX] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const noteInputRef = useRef<HTMLInputElement | null>(null);
  const dragStartRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const playheadTimeRef = useRef(0);

  const spec = SOUNDS[selectedSound];
  const currentRanges = ranges[selectedSound];
  const loopRange = loop ? currentRanges[0] : undefined;
  const activeStart = loopRange ? loopRange.a : 0;
  const activeEnd = loopRange ? loopRange.b : spec.len;
  const playbackBoundsRef = useRef<{ start: number; end: number; loop: boolean }>({
    start: activeStart,
    end: activeEnd,
    loop,
  });

  useEffect(() => {
    playbackBoundsRef.current = { start: activeStart, end: activeEnd, loop };
  }, [activeStart, activeEnd, loop]);
  const loud = MIX_LUFS[mix];
  const loudOutOfTarget = Math.abs(loud + 14) > 1.5;
  const meterPct = Math.max(0, Math.min(100, ((loud + 24) / 18) * 100));
  const targetPct = (10 / 18) * 100;

  const bars = useMemo(() => buildWaveBars(spec), [spec]);

  const toX = (t: number) => (t / spec.len) * 600;

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  useEffect(() => {
    if (!statusMsg) return;
    const timer = window.setTimeout(() => setStatusMsg(null), 3500);
    return () => window.clearTimeout(timer);
  }, [statusMsg]);

  const timeAtPointer = (clientX: number) => {
    const svg = svgRef.current;
    if (!svg) return 0;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(spec.len, ((clientX - rect.left) / rect.width) * spec.len));
  };

  const handleSelectSound = (id: SoundId) => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    dragStartRef.current = null;
    playheadTimeRef.current = 0;
    setIsPlaying(false);
    setSelectedSound(id);
    setDraft(null);
    setDragPreview(null);
    setNoteText("");
    setPlayheadX(0);
  };

  const stopPlayback = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    setIsPlaying(false);
  };

  const startPlayback = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const initialBounds = playbackBoundsRef.current;
    let currentT = playheadTimeRef.current;
    if (currentT < initialBounds.start || currentT >= initialBounds.end) {
      currentT = initialBounds.start;
    }
    playheadTimeRef.current = currentT;
    setPlayheadX(toX(currentT));
    let lastNow = performance.now();
    setIsPlaying(true);

    const step = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - lastNow) / 1000));
      lastNow = now;
      const { start, end, loop: isLoop } = playbackBoundsRef.current;
      const span = Math.max(MIN_RANGE_SPAN, end - start);
      let nextT = playheadTimeRef.current + dt;

      if (isLoop) {
        if (nextT < start) {
          nextT = start;
        } else if (nextT >= end) {
          nextT = start + ((nextT - start) % span);
        }
        playheadTimeRef.current = nextT;
        setPlayheadX(toX(nextT));
        rafRef.current = requestAnimationFrame(step);
      } else {
        if (nextT >= end) {
          playheadTimeRef.current = end;
          setPlayheadX(toX(end));
          rafRef.current = null;
          setIsPlaying(false);
        } else {
          playheadTimeRef.current = nextT;
          setPlayheadX(toX(nextT));
          rafRef.current = requestAnimationFrame(step);
        }
      }
    };
    rafRef.current = requestAnimationFrame(step);
  };

  const handlePlay = () => {
    if (isPlaying) {
      stopPlayback();
    } else {
      startPlayback();
    }
  };

  const handleToggleLoop = () => {
    const next = !loop;
    const nextRange = next ? currentRanges[0] : undefined;
    playbackBoundsRef.current = {
      start: nextRange ? nextRange.a : 0,
      end: nextRange ? nextRange.b : spec.len,
      loop: next,
    };
    setLoop(next);
    if (next) {
      setStatusMsg(
        currentRanges.length > 0
          ? `Looping range 1 (${currentRanges[0].a.toFixed(2)}–${currentRanges[0].b.toFixed(2)} s).`
          : `Looping full ${spec.name} (0.00–${spec.len.toFixed(2)} s).`
      );
    } else {
      setStatusMsg("Loop off.");
    }
  };

  const handleSendToAudioLane = () => {
    setStatusMsg(`Sent ${currentRanges.length} ranges in ${spec.name} to @audio.`);
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    const t = timeAtPointer(e.clientX);
    dragStartRef.current = t;
    setDragPreview({ a: t, b: t });
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (dragStartRef.current === null) return;
    const b = timeAtPointer(e.clientX);
    setDragPreview({
      a: Math.min(dragStartRef.current, b),
      b: Math.max(dragStartRef.current, b),
    });
  };

  const handlePointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (dragStartRef.current === null) return;
    const b = timeAtPointer(e.clientX);
    const lo = snapToStep(Math.min(dragStartRef.current, b), spec.len);
    const hi = snapToStep(Math.max(dragStartRef.current, b), spec.len);
    dragStartRef.current = null;
    setDragPreview(null);
    if (Number((hi - lo).toFixed(2)) >= MIN_RANGE_SPAN) {
      setDraft({ a: lo, b: hi });
      setNoteText("");
      window.requestAnimationFrame(() => noteInputRef.current?.focus());
    }
  };

  const handlePointerCancel = () => {
    dragStartRef.current = null;
    setDragPreview(null);
  };

  const openKeyboardRangeDraft = () => {
    const defaultEnd = snapToStep(Math.min(spec.len, Math.max(0.2, spec.len * 0.25)), spec.len);
    setDraft({ a: 0, b: defaultEnd });
    setNoteText("");
    window.requestAnimationFrame(() => noteInputRef.current?.focus());
  };

  const handleWaveformKeyDown = (e: React.KeyboardEvent<SVGSVGElement>) => {
    if (e.key === "Enter" || e.key === " " || e.key === "m" || e.key === "M") {
      e.preventDefault();
      openKeyboardRangeDraft();
    }
  };

  const handleSubmitNote = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    const lo = Number(Math.max(0, Math.min(spec.len, Math.min(draft.a, draft.b))).toFixed(2));
    const hi = Number(Math.max(0, Math.min(spec.len, Math.max(draft.a, draft.b))).toFixed(2));
    if (Number((hi - lo).toFixed(2)) < MIN_RANGE_SPAN) {
      setStatusMsg(`Range must be at least ${MIN_RANGE_SPAN.toFixed(2)} s.`);
      return;
    }
    const label = noteText.trim() || "Fix this range";
    setRanges((prev) => ({
      ...prev,
      [selectedSound]: [...prev[selectedSound], { a: lo, b: hi, t: label }],
    }));
    setDraft(null);
    setNoteText("");
    setStatusMsg(`Range marked on ${spec.name}.`);
  };

  return (
    <div className="sound-station so-root" data-testid="station-sound-body">
      <div className="so-bar">
        <span className="so-segc" role="group" aria-label="Mix toggle">
          {MIX_IDS.map((m) => (
            <button
              key={m}
              type="button"
              className={mix === m ? "on" : undefined}
              aria-pressed={mix === m}
              onClick={() => setMix(m)}
            >
              {m}
            </button>
          ))}
        </span>
        <span className="so-dim">mix</span>
        <button type="button" className="so-btn primary" aria-pressed={isPlaying} onClick={handlePlay}>
          {isPlaying ? "⏸ Pause" : "▶ Play"}
        </button>
        <button
          type="button"
          className={`so-btn${loop ? " go" : ""}`}
          aria-pressed={loop}
          onClick={handleToggleLoop}
        >
          {loop ? (currentRanges.length > 0 ? "Looping range" : "Looping full") : "Loop a range"}
        </button>
        <button type="button" className="so-btn go" onClick={handleSendToAudioLane}>
          Send to audio lane
        </button>
        {statusMsg && <span className="so-status" role="status">{statusMsg}</span>}
      </div>

      <div className="so-body">
        <div className="sog">
          <div className="so-box">
            <div className="so-bh">Sounds</div>
            <div className="so-bb">
              {SOUND_KEYS.map((key) => {
                const item = SOUNDS[key];
                const active = selectedSound === key;
                return (
                  <button
                    key={key}
                    type="button"
                    className={`so-item${active ? " on" : ""}`}
                    aria-pressed={active}
                    data-tag={`Sound ${item.name}`}
                    onClick={() => handleSelectSound(key)}
                  >
                    <HumBadge />
                    <span className="so-ell so-sm">{item.name}</span>
                    <span className="so-grow" />
                    <span className="so-xs so-dim">{item.len}s</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="so-box">
            <div className="so-bh">
              <span>{spec.name} · mix {mix}</span>
              <span className="so-grow" />
              <span className="so-dim so-xs">drag across the wave or press Enter to mark</span>
              <button type="button" className="so-btn" onClick={openKeyboardRangeDraft}>
                + Mark range
              </button>
            </div>
            <div className="so-bb so-center-bb">
              <div className="so-stage2">
                <svg
                  ref={svgRef}
                  className="so-wv"
                  viewBox="0 0 600 110"
                  preserveAspectRatio="none"
                  style={{ height: 120 }}
                  tabIndex={0}
                  role="region"
                  aria-label={`Waveform for ${spec.name}. Drag or press Enter to mark a range.`}
                  data-tag={`Waveform ${spec.name}`}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerCancel}
                  onKeyDown={handleWaveformKeyDown}
                >
                  {bars.map((b, i) => (
                    <rect key={i} className="w" x={b.x} y={b.y} width={2.4} height={b.h} />
                  ))}
                  {currentRanges.map((r, i) => (
                    <g key={`${r.a}-${r.b}-${i}`}>
                      <rect className="rg" x={toX(r.a)} y={2} width={Math.max(1, toX(r.b) - toX(r.a))} height={106} />
                      <text className="rgt" x={toX(r.a) + 3} y={14}>{i + 1}</text>
                    </g>
                  ))}
                  {(dragPreview ?? draft) && (() => {
                    const activeRange = dragPreview ?? draft!;
                    return (
                      <rect
                        className="rg draft"
                        x={toX(activeRange.a)}
                        y={2}
                        width={Math.max(1, toX(activeRange.b) - toX(activeRange.a))}
                        height={106}
                      />
                    );
                  })()}
                  <line className="ph2" x1={playheadX} x2={playheadX} y1={0} y2={110} />
                </svg>
              </div>

              {draft && (
                <form className="so-rw" onSubmit={handleSubmitNote} autoComplete="off">
                  <span className="so-kind so-range-inputs">
                    <input
                      type="number"
                      className="so-num"
                      aria-label="Range start in seconds"
                      min={0}
                      max={spec.len}
                      step={MIN_RANGE_SPAN}
                      value={Number(draft.a.toFixed(2))}
                      onChange={(e) => {
                        const val = Number.parseFloat(e.target.value);
                        if (!Number.isNaN(val)) {
                          const clamped = Math.max(0, Math.min(spec.len, val));
                          setDraft((prev) => (prev ? { ...prev, a: clamped } : prev));
                        }
                      }}
                    />
                    <span>–</span>
                    <input
                      type="number"
                      className="so-num"
                      aria-label="Range end in seconds"
                      min={0}
                      max={spec.len}
                      step={MIN_RANGE_SPAN}
                      value={Number(draft.b.toFixed(2))}
                      onChange={(e) => {
                        const val = Number.parseFloat(e.target.value);
                        if (!Number.isNaN(val)) {
                          const clamped = Math.max(0, Math.min(spec.len, val));
                          setDraft((prev) => (prev ? { ...prev, b: clamped } : prev));
                        }
                      }}
                    />
                    <span>s</span>
                  </span>
                  <input
                    ref={noteInputRef}
                    className="so-in"
                    value={noteText}
                    onChange={(e) => setNoteText(e.target.value)}
                    placeholder="e.g. cut the metallic ring"
                    aria-label="Note for the range"
                  />
                  <button type="submit" className="so-btn primary">Mark range</button>
                  <button
                    type="button"
                    className="so-btn"
                    onClick={() => {
                      setDraft(null);
                      setNoteText("");
                    }}
                  >
                    Cancel
                  </button>
                </form>
              )}

              {currentRanges.map((r, i) => (
                <div key={`${r.a}-${r.b}-${i}`} className="so-rw so-sm" data-tag={`Range ${i + 1}: ${r.t}`}>
                  <span className="so-nb">{i + 1}</span>
                  <b>{r.a.toFixed(2)}–{r.b.toFixed(2)} s</b>
                  <span className="so-ell so-tx2">{r.t}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="so-box">
            <div className="so-bh">Checks</div>
            <div className="so-bb">
              <div className="so-lab">
                <span>Loudness · target −14 LUFS</span>
                <span className={loudOutOfTarget ? "so-ccoral" : "so-cmint"}>{loud} LUFS</span>
              </div>
              <div className="so-mtr" data-tag="Loudness meter">
                <i style={{ width: `${meterPct}%` }} />
                <b style={{ left: `${targetPct}%` }} />
              </div>

              <div className="so-lab" style={{ marginTop: 6 }}>
                <span>Loop seam</span>
                <span className={spec.loop ? "so-ccoral" : "so-dim"}>
                  {spec.loop ? "2.1 dB step" : "not a loop"}
                </span>
              </div>
              {spec.loop ? (
                <>
                  <svg className="so-seam-svg" viewBox="0 0 200 50" data-tag="Loop seam check">
                    <path className="so-seam-wave" d="M0 25 Q25 5 50 25 T100 22" />
                    <path className="so-seam-wave" d="M100 30 Q125 48 150 28 T200 25" />
                    <line className="so-seam-cut" x1="100" x2="100" y1="0" y2="50" />
                  </svg>
                  <span className="so-xs so-tx2">The end doesn’t meet the start, so it clicks every 4 s.</span>
                </>
              ) : (
                <span className="so-xs so-dim">Pick engine_loop.wav to check its seam.</span>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export const soundStation: StationDescriptor = {
  id: "sound",
  n: 12,
  label: "Soundboard",
  forLine: "Audition sounds, note time ranges and check loops and loudness.",
  Body: SoundStationBody,
};
