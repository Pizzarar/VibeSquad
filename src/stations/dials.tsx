import { useState } from "react";
import "./dials.css";
import type { StationDescriptor } from "./types";

type KnobId = "boost" | "grip" | "coin" | "lap";

type KnobDef = {
  id: KnobId;
  label: string;
  min: number;
  max: number;
  step: number;
  bandMin: number;
  bandMax: number;
  main: number;
};

type KnobValues = Record<KnobId, number>;

const KNOBS: KnobDef[] = [
  { id: "boost", label: "Boost strength", min: 1.0, max: 1.8, step: 0.05, bandMin: 1.2, bandMax: 1.5, main: 1.3 },
  { id: "grip", label: "Drift grip", min: 0.5, max: 1.0, step: 0.01, bandMin: 0.7, bandMax: 0.85, main: 0.78 },
  { id: "coin", label: "Coin rate / lap", min: 2, max: 12, step: 1, bandMin: 5, bandMax: 8, main: 6 },
  { id: "lap", label: "Lap target (s)", min: 36, max: 50, step: 1, bandMin: 40, bandMax: 45, main: 43 },
];

const MAIN_VALUES: KnobValues = { boost: 1.3, grip: 0.78, coin: 6, lap: 43 };
const INITIAL_VALUES: KnobValues = { boost: 1.35, grip: 0.66, coin: 6, lap: 43 };
const LAP_BAND: [number, number] = [40, 45];

const COIN_BAND: [number, number] = [7.5, 10];
const COIN_PLOT_TOP = 18;
const COIN_PLOT_BOTTOM = 120;

function lapMean(k: KnobValues): number {
  return 44.5 - (k.boost - 1.2) * 10 + (0.78 - k.grip) * 12;
}

function coinsPerMin(k: KnobValues): number {
  return (k.coin * 60) / lapMean(k) * (0.6 + k.boost * 0.3);
}

function coinValueToY(val: number, yMax: number): number {
  const raw = COIN_PLOT_BOTTOM - (val / yMax) * (COIN_PLOT_BOTTOM - COIN_PLOT_TOP);
  return Math.max(COIN_PLOT_TOP, Math.min(COIN_PLOT_BOTTOM, raw));
}

function incomePoints(k: KnobValues, yMax: number): [number, number][] {
  const rate = coinsPerMin(k);
  return Array.from({ length: 11 }, (_, i) => {
    const t = i / 2;
    const v = rate * Math.min(1, 0.45 + t * 0.22);
    return [30 + i * 36, coinValueToY(v, yMax)];
  });
}

function svgPolyline(points: [number, number][]): string {
  return "M" + points.map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join("L");
}

function formatKnobValue(k: KnobDef, val: number): string {
  if (k.step >= 1) return String(Math.round(val));
  return String(Number(val.toFixed(2)));
}

export function DialsStationBody(_props: { project: string; screenId?: string; artifactId?: string }) {
  const [knobs, setKnobs] = useState<KnobValues>(INITIAL_VALUES);
  const [locked, setLocked] = useState<Partial<Record<KnobId, boolean>>>({ lap: true });
  const [cmp, setCmp] = useState(true);
  const [status, setStatus] = useState<string | null>(null);

  const mean = lapMean(knobs);
  const spread = 1.2 + Math.max(0, 0.78 - knobs.grip) * 22;
  const bins = Array.from({ length: 9 }, (_, i) => {
    const x = mean - 4 + i;
    const h = Math.exp(-((x - mean) ** 2) / (2 * spread * spread));
    return [x, h] as const;
  });

  const outOfBandKnobs = KNOBS.filter((n) => knobs[n.id] < n.bandMin || knobs[n.id] > n.bandMax);
  const meanOutOfBand = mean < LAP_BAND[0] || mean > LAP_BAND[1];
  const currentCpm = coinsPerMin(knobs);
  const mainCpm = coinsPerMin(MAIN_VALUES);
  const coinYMax = Math.max(12, COIN_BAND[1] * 1.3, currentCpm * 1.15, mainCpm * 1.15);
  const coinAriaLabel = cmp
    ? `Coin income per minute over 5 minutes: branch ${currentCpm.toFixed(1)}/min vs main ${mainCpm.toFixed(1)}/min (target band ${COIN_BAND[0]}–${COIN_BAND[1]}/min)`
    : `Coin income per minute over 5 minutes: branch ${currentCpm.toFixed(1)}/min (target band ${COIN_BAND[0]}–${COIN_BAND[1]}/min)`;
  const lapAriaLabel = `Lap time spread: mean ${mean.toFixed(1)} s, target ${LAP_BAND[0]}–${LAP_BAND[1]} s, bins ${bins
    .map(([x, h]) => `${x.toFixed(0)}s ${Math.round(h * 100)}%`)
    .join(", ")}`;

  const handleKnobChange = (id: KnobId, raw: string) => {
    const next = Number(Number(raw).toFixed(2));
    setKnobs((prev) => ({ ...prev, [id]: next }));
    setStatus(null);
  };

  const handleResetKnob = (n: KnobDef) => {
    setKnobs((prev) => ({ ...prev, [n.id]: n.main }));
    setStatus(`Put ${n.id} back to ${n.main}.`);
  };

  const handleToggleLock = (id: KnobId) => {
    const nextLocked = !locked[id];
    setLocked((prev) => ({ ...prev, [id]: nextLocked }));
    setStatus(nextLocked ? "Band locked. Any branch that leaves it gets flagged." : "Band unlocked.");
  };

  const handleSendToLane = () => {
    setStatus(`Staged locally for @tally (preview only): boost ${knobs.boost}, grip ${knobs.grip}, coins ${knobs.coin}`);
  };

  return (
    <div className="dl-root" data-testid="station-dials-body">
      <div className="dl-head">
        <span className="dl-kind">feat/drift-tune vs main</span>
        <div className="dl-bar">
          <button
            type="button"
            className={`dl-btn dl-btn-sm ${cmp ? "go" : ""}`}
            aria-pressed={cmp}
            onClick={() => setCmp((prev) => !prev)}
          >
            {cmp ? "Comparing with main" : "Compare branch vs main"}
          </button>
          <button type="button" className="dl-btn dl-btn-sm primary" onClick={handleSendToLane}>
            Send tuning to lane
          </button>
        </div>
        {status && (
          <span className="dl-toast" role="status">
            {status}
          </span>
        )}
      </div>

      <div className="dl-box">
        <div className="dl-bh">
          <span>Knobs</span>
          <span className="dl-grow" />
          <span className="dl-dim dl-xs">green band = target · drag to see the plots move</span>
        </div>
        <div className="dl-bb">
          {KNOBS.map((n) => {
            const v = knobs[n.id];
            const out = v < n.bandMin || v > n.bandMax;
            const isLocked = !!locked[n.id];
            const pct = (x: number) => ((x - n.min) / (n.max - n.min)) * 100;
            const bandLeft = pct(n.bandMin);
            const bandWidth = pct(n.bandMax) - bandLeft;
            return (
              <div key={n.id} className="dl-knob">
                <span>{n.label}</span>
                <span className="dl-band">
                  <span
                    className={`dl-bz ${isLocked ? "lk" : ""}`}
                    style={{ left: `${bandLeft}%`, width: `${bandWidth}%` }}
                  />
                  <input
                    type="range"
                    min={n.min}
                    max={n.max}
                    step={n.step}
                    value={v}
                    aria-label={n.label}
                    onChange={(e) => handleKnobChange(n.id, e.target.value)}
                  />
                </span>
                <b className={`dl-knob-val ${out ? "dl-ccoral" : ""}`}>{formatKnobValue(n, v)}</b>
                <button
                  type="button"
                  className="dl-btn dl-btn-sm dl-lock-btn"
                  aria-label={`${isLocked ? "Unlock" : "Lock"} ${n.label}`}
                  aria-pressed={isLocked}
                  title={isLocked ? "Band locked" : "Lock band"}
                  onClick={() => handleToggleLock(n.id)}
                >
                  {isLocked ? "Locked" : "Lock"}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      <div className="dl-live">
        {outOfBandKnobs.map((n) => (
          <div key={n.id} className="dl-drift">
            <b className="dl-ccoral">Drift</b>
            <span>
              feat/drift-tune moves {n.label.toLowerCase()} to {formatKnobValue(n, knobs[n.id])}, outside the{" "}
              {n.bandMin}–{n.bandMax} band.
            </span>
            <span className="dl-grow" />
            <button type="button" className="dl-btn dl-btn-sm" onClick={() => handleResetKnob(n)}>
              Put back {n.main}
            </button>
          </div>
        ))}

        {meanOutOfBand && (
          <div className="dl-drift">
            <b className="dl-ccoral">Drift</b>
            <span>Mean lap {mean.toFixed(1)} s is outside 40–45 s.</span>
          </div>
        )}

        {outOfBandKnobs.length === 0 && !meanOutOfBand && (
          <div className="dl-ans">
            <b>✓</b>
            <span>Every knob is inside its band. Nothing drifts on this branch.</span>
          </div>
        )}

        <div className="dl-g2 dl-dlch">
          <div className="dl-box">
            <div className="dl-bh">
              <span>Coin income per minute</span>
              <span className="dl-grow" />
              <span className="dl-dim dl-xs">band 7.5–10</span>
            </div>
            <div className="dl-bb">
              <svg
                className="dl-chart"
                viewBox="0 0 420 140"
                role="img"
                aria-label={coinAriaLabel}
              >
                <rect
                  className="bnd"
                  x="30"
                  y={coinValueToY(COIN_BAND[1], coinYMax)}
                  width="370"
                  height={Math.max(0, coinValueToY(COIN_BAND[0], coinYMax) - coinValueToY(COIN_BAND[1], coinYMax))}
                />
                <line className="ax" x1="30" y1="120" x2="400" y2="120" />
                <text x="30" y="136">0 min</text>
                <text x="370" y="136">5 min</text>
                {cmp && <path className="l0" d={svgPolyline(incomePoints(MAIN_VALUES, coinYMax))} />}
                <path className="l1" d={svgPolyline(incomePoints(knobs, coinYMax))} />
                <text x={404 - 60} y={Math.max(14, Math.min(COIN_PLOT_BOTTOM - 4, coinValueToY(currentCpm, coinYMax) - 6))}>
                  {currentCpm.toFixed(1)}/min
                </text>
              </svg>
            </div>
          </div>

          <div className="dl-box">
            <div className="dl-bh">
              <span>Lap time spread</span>
              <span className="dl-grow" />
              <span className="dl-dim dl-xs">target 40–45 s · mean {mean.toFixed(1)} s</span>
            </div>
            <div className="dl-bb">
              <svg className="dl-chart" viewBox="0 0 420 140" role="img" aria-label={lapAriaLabel}>
                <line className="ax" x1="20" y1="120" x2="410" y2="120" />
                {bins.map((b, i) => {
                  const out = b[0] < LAP_BAND[0] || b[0] > LAP_BAND[1];
                  return (
                    <g key={i}>
                      <rect
                        className={`br ${out ? "out" : ""}`}
                        x={24 + i * 43}
                        y={120 - b[1] * 100}
                        width="36"
                        height={b[1] * 100}
                      />
                      <text x={28 + i * 43} y="136">
                        {b[0].toFixed(0)}s
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export const dialsStation: StationDescriptor = {
  id: "dials",
  n: 11,
  label: "Dial Room",
  forLine: "Tune knobs against target bands and catch balance drift.",
  Body: DialsStationBody,
};
