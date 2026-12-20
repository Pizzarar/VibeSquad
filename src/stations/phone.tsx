import { useState, type MouseEvent } from "react";
import "./phone.css";
import type { StationDescriptor } from "./types";

type DeviceKind = "emu" | "mine";

const BRANCHES = ["main", "feat/drift-tune", "feat/lap-hud"] as const;

const SLIMEDRIFT_ROWS = [
  "........",
  "...aa...",
  "..aaaa..",
  ".aawaaa.",
  ".aaaaaa.",
  "aadaadaa",
  "aaaaaaaa",
  "a.aa.aa.",
] as const;

function SlimeSprite({ color = "#7be06a", size = 40 }: { color?: string; size?: number }) {
  const rects: { x: number; y: number; w: number; fill: string }[] = [];
  SLIMEDRIFT_ROWS.forEach((row, y) => {
    let x = 0;
    while (x < 8) {
      const ch = row[x];
      if (ch === ".") {
        x++;
        continue;
      }
      let w = 1;
      while (x + w < 8 && row[x + w] === ch) w++;
      const fill = ch === "a" ? color : ch === "w" ? "#f4f0ff" : "#12101f";
      rects.push({ x, y, w, fill });
      x += w;
    }
  });
  return (
    <svg width={size} height={size} viewBox="0 0 8 8" shapeRendering="crispEdges" aria-hidden="true">
      {rects.map((r, i) => (
        <rect key={i} x={r.x} y={r.y} width={r.w} height={1} fill={r.fill} />
      ))}
    </svg>
  );
}

function GameBackdrop() {
  return (
    <svg
      viewBox="0 0 320 180"
      preserveAspectRatio="none"
      style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}
      aria-hidden="true"
    >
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

export function PhoneStationBody(_props: { project: string; screenId?: string; artifactId?: string }) {
  const [device, setDevice] = useState<DeviceKind>("emu");
  const [branch, setBranch] = useState<string>("feat/drift-tune");
  const [installed, setInstalled] = useState<string>("main");
  const [rot, setRot] = useState<boolean>(false);
  const [rec, setRec] = useState<boolean>(false);
  const [logs, setLogs] = useState<boolean>(false);
  const [restarts, setRestarts] = useState<number>(0);
  const [pinMode, setPinMode] = useState<boolean>(false);
  const [pins, setPins] = useState<{ x: number; y: number; n: number }[]>([]);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const w = rot ? 380 : 196;
  const ht = rot ? 196 : 380;

  const selectDevice = (next: DeviceKind) => {
    if (next === device) return;
    setDevice(next);
    setStatusNote(next === "emu" ? "Streaming the emulator." : "Connected to your phone over wireless adb.");
  };

  const handleInstall = () => {
    setInstalled(branch);
    setStatusNote(`Installed ${branch} on the ${device === "emu" ? "emulator" : "phone"}.`);
  };

  const handleRestart = () => {
    setRestarts((n) => n + 1);
    setStatusNote("App restarted.");
  };

  const handleRecord = () => {
    setRec((prev) => {
      const next = !prev;
      setStatusNote(next ? "Recording a clip." : "Clip saved: 0:14, attached to Bugs.");
      return next;
    });
  };

  const handleStreamClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!pinMode) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(8, Math.min(92, ((e.clientX - rect.left) / rect.width) * 100));
    const y = Math.max(8, Math.min(92, ((e.clientY - rect.top) / rect.height) * 100));
    const nextN = pins.length + 1;
    setPins((prev) => [...prev, { x, y, n: nextN }]);
    setPinMode(false);
    setStatusNote(`Hit #${nextN} pinned on stream.`);
  };

  return (
    <div className="st-phone" data-testid="station-phone-body">
      <div className="st-phone-bar">
        <span className="st-phone-segc" role="group" aria-label="Target device">
          <button
            type="button"
            className={device === "emu" ? "on" : undefined}
            aria-pressed={device === "emu"}
            onClick={() => selectDevice("emu")}
          >
            Emulator · Pixel 8
          </button>
          <button
            type="button"
            className={device === "mine" ? "on" : undefined}
            aria-pressed={device === "mine"}
            onClick={() => selectDevice("mine")}
          >
            My phone · wireless adb
          </button>
        </span>

        <select
          className="st-phone-select"
          aria-label="Branch"
          value={branch}
          onChange={(e) => setBranch(e.target.value)}
        >
          {BRANCHES.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </select>

        {rec && (
          <div className="st-phone-bar-right">
            <span className="st-phone-chip" role="status">
              <span className="st-phone-rec" />
              Recording
            </span>
          </div>
        )}
      </div>

      {pinMode && (
        <div className="st-phone-pinbar">
          <span>Click anywhere on the phone stream to pin a hit</span>
          <button type="button" className="st-phone-btn" onClick={() => setPinMode(false)}>
            Cancel
          </button>
        </div>
      )}

      <div className="st-phone-sbody">
        <div className="phg">
          <div className="st-phone-stage">
            <div
              className={`phonef${pinMode ? " pin-active" : ""}`}
              style={{ width: `${w}px`, height: `${ht}px` }}
              data-tag="Phone stream"
              onClick={handleStreamClick}
            >
              <GameBackdrop />
              <span className="st-phone-hud st-phone-hud-tl">Lap 2 · 00:42</span>
              <span className="st-phone-sprite">
                <SlimeSprite color="#7be06a" size={40} />
              </span>
              <span className="st-phone-hud st-phone-hud-br">{installed}</span>
              {pins.map((p) => (
                <span
                  key={p.n}
                  className="st-phone-pin"
                  style={{ left: `${p.x}%`, top: `${p.y}%` }}
                  aria-label={`Pinned hit ${p.n}`}
                >
                  {p.n}
                </span>
              ))}
            </div>
          </div>

          <div className="st-phone-box">
            <div className="st-phone-bh">
              {device === "emu"
                ? "Emulator · Pixel 8 · Android 15"
                : "Your phone · 192.168.1.42 · wireless adb"}
            </div>
            <div className="st-phone-bb">
              <div className="st-phone-rw">
                <button type="button" className="st-phone-btn primary" onClick={handleInstall}>
                  Install {branch}
                </button>
                <button type="button" className="st-phone-btn" onClick={handleRestart}>
                  Restart app
                </button>
                <button type="button" className="st-phone-btn" onClick={() => setRot((r) => !r)}>
                  Rotate
                </button>
                <button
                  type="button"
                  className={`st-phone-btn${rec ? " danger" : ""}`}
                  onClick={handleRecord}
                >
                  {rec ? "Stop clip" : "Record clip"}
                </button>
                <button
                  type="button"
                  className="st-phone-btn danger"
                  aria-pressed={pinMode}
                  onClick={() => setPinMode((p) => !p)}
                >
                  Pin a hit on the stream
                </button>
              </div>

              <div className="st-phone-facts">
                <div className="st-phone-tile">
                  <i>Installed</i>
                  <b>{installed}</b>
                </div>
                <div className="st-phone-tile">
                  <i>FPS</i>
                  <b>58</b>
                </div>
                <div className="st-phone-tile">
                  <i>Restarts</i>
                  <b>{restarts}</b>
                </div>
                <div className="st-phone-tile">
                  <i>Latency</i>
                  <b>{device === "emu" ? "18 ms" : "64 ms"}</b>
                </div>
              </div>

              <button
                type="button"
                className="st-phone-log-toggle"
                aria-expanded={logs}
                onClick={() => setLogs((l) => !l)}
              >
                <span>{logs ? "▾" : "▸"} Log tail · 3 warnings</span>
              </button>

              {logs && (
                <div className="st-phone-log">
                  {"I/godot: Scene track_bog loaded in 412 ms\n"}
                  <span className="w">{"W/godot: Texture kart_v4.png is not power of two\n"}</span>
                  {"I/godot: Boost 1.35, grip 0.66\n"}
                  <span className="w">{"W/audio: engine_loop seam click at 4.00 s\n"}</span>
                  <span className="w">{"W/godot: Physics step took 21 ms"}</span>
                </div>
              )}

              {statusNote && (
                <div className="st-phone-note" role="status">
                  {statusNote}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export const phoneStation: StationDescriptor = {
  id: "phone",
  n: 10,
  label: "Phone play",
  forLine: "Play the app on an emulator or a phone streamed into VibeSquad.",
  Body: PhoneStationBody,
};
