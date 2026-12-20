import { useState } from "react";
import "./release.css";
import type { StationDescriptor } from "./types";

type Channel = "stable" | "beta";
type AgentId = "hub38" | "stu11" | "mochi9";

type AgentMeta = {
  name: string;
  color: string;
  face: readonly string[];
};

const AGENTS: Record<AgentId, AgentMeta> = {
  hub38: {
    name: "Hub38",
    color: "#ffb86b",
    face: ["..aaaa..", ".aaaaaa.", "aawaawaa", "aadaadaa", "aaaaaaaa", ".adddda.", ".aaaaaa.", "..a..a.."],
  },
  stu11: {
    name: "Stu11",
    color: "#ff9ad5",
    face: ["........", "..aaaa..", ".aaaaaa.", "awdaawda", "aaaaaaaa", "aaaddaaa", ".aaaaaa.", "a.a..a.a"],
  },
  mochi9: {
    name: "Mochi9",
    color: "#9be07a",
    face: ["a......a", "aa....aa", "aaaaaaaa", "awdaawda", "aaaaaaaa", "aaaddaaa", ".aaaaaa.", "..a..a.."],
  },
};

const CHANGES: readonly { title: string; agent: AgentId }[] = [
  { title: "Undo toast 8s", agent: "hub38" },
  { title: "Fix-forward loop", agent: "stu11" },
  { title: "Promise cards", agent: "mochi9" },
  { title: "Preview port", agent: "hub38" },
  { title: "Lane isolation", agent: "mochi9" },
];

function PixelAvatar({ agentId }: { agentId: AgentId }) {
  const agent = AGENTS[agentId];
  return (
    <span className="sr-av" title={agent.name}>
      <svg width={14} height={14} viewBox="0 0 8 8" shapeRendering="crispEdges" aria-hidden="true">
        {agent.face.map((row, y) =>
          Array.from(row).map((ch, x) => {
            if (ch === ".") return null;
            const fill = ch === "w" ? "#ffffff" : ch === "d" ? "#12101f" : agent.color;
            return <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill={fill} />;
          })
        )}
      </svg>
    </span>
  );
}

export function ReleaseStationBody(_props: { project: string; screenId?: string; artifactId?: string }) {
  const [channel, setChannel] = useState<Channel>("beta");
  const [requested, setRequested] = useState(false);
  const [hold, setHold] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [rolled, setRolled] = useState(false);
  const [fixed, setFixed] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const stages = [
    { name: "Audit", state: "ok" as const, detail: "passed 11:52" },
    { name: "Build", state: "ok" as const, detail: "win, mac, linux" },
    {
      name: "Sign",
      state: fixed ? ("ok" as const) : ("bad" as const),
      detail: fixed ? "signed 15:02" : "blocked by 1 gate",
    },
    {
      name: "Publish",
      state: "wait" as const,
      detail: hold ? "on hold" : requested ? "requested" : "waiting",
    },
  ];

  const gates: readonly { label: string; status: 0 | 1 | 2 }[] = [
    { label: "Unit tests", status: 1 },
    { label: "Try smoke test on Windows at 125% scale", status: fixed ? 2 : 0 },
    { label: "Changelog written", status: 1 },
    { label: "Spend under the wave cap", status: 1 },
    { label: "No open hits on shipped cards", status: 1 },
  ];

  return (
    <div className="station-release" data-testid="station-release-body">
      <div className="sr-bar">
        <span className="sr-chip sr-chip-wait" data-tag="Release stage">
          0.5.0 · stage {fixed ? 4 : 3} of 4
        </span>

        <div className="sr-segc" role="group" aria-label="Release channel">
          {(["stable", "beta"] as const).map((option) => (
            <button
              key={option}
              type="button"
              className={channel === option ? "on" : ""}
              aria-pressed={channel === option}
              onClick={() => {
                if (channel === option) return;
                setChannel(option);
                setStatusMessage(`Channel set to ${option}.`);
              }}
            >
              {option === "stable" ? "Stable" : "Beta"}
            </button>
          ))}
        </div>

        <button
          type="button"
          className={`sr-btn ${requested ? "go" : "primary"}`}
          aria-pressed={requested}
          onClick={() => {
            const next = !requested;
            setRequested(next);
            setStatusMessage(
              next
                ? "Release requested. The desk publishes once the failing gate passes."
                : "Release request withdrawn."
            );
          }}
        >
          {requested ? "Requested ✓" : "Request release"}
        </button>

        <button
          type="button"
          className={`sr-btn ${hold ? "primary" : "warn"}`}
          aria-pressed={hold}
          onClick={() => {
            const next = !hold;
            setHold(next);
            setStatusMessage(
              next ? "Release on hold. Nothing gets signed or published." : "Release desk resumed."
            );
          }}
        >
          {hold ? "▶ Resume" : "❚❚ Hold"}
        </button>

        <button
          type="button"
          className="sr-btn"
          aria-expanded={showLog}
          onClick={() => setShowLog((prev) => !prev)}
        >
          Open the failing check
        </button>

        <button
          type="button"
          className="sr-btn danger"
          aria-pressed={rolled}
          onClick={() => {
            const next = !rolled;
            setRolled(next);
            setStatusMessage(next ? "Rolled back to 0.4.2 on beta." : "Rollback undone.");
          }}
        >
          {rolled ? "Rolled back to 0.4.2" : "Rollback last"}
        </button>
      </div>

      {statusMessage && (
        <div className="sr-status" role="status">
          {statusMessage}
        </div>
      )}

      <div className="sr-pipe">
        {stages.map((stage, index) => (
          <div key={stage.name} className={`sr-stg ${stage.state}`} data-tag={`Stage ${index + 1}: ${stage.name}`}>
            <span className="sr-xs sr-dim">Stage {index + 1}</span>
            <b>
              {stage.name}{" "}
              {stage.state === "ok" ? (
                <span className="sr-cmint">✓</span>
              ) : stage.state === "bad" ? (
                <span className="sr-ccoral">✕</span>
              ) : null}
            </b>
            <span className="sr-xs sr-tx2">{stage.detail}</span>
          </div>
        ))}
      </div>

      <div className="sr-rlg">
        <div className="sr-box">
          <div className="sr-bh">
            <span>Gates</span>
            <span className="sr-grow" />
            <span className={`sr-chip ${fixed ? "sr-chip-landed" : "sr-chip-hit"}`}>
              {fixed ? "all pass" : "1 failing"}
            </span>
          </div>
          <div className="sr-bb">
            {gates.map((gate) => (
              <div key={gate.label} className="sr-gate" data-tag={`Gate: ${gate.label}`}>
                <span className={`sr-ck ${gate.status ? "ok" : "bad"}`}>{gate.status ? "✓" : "✕"}</span>
                <span className={gate.status ? "sr-tx2" : ""}>
                  {gate.label}
                  {gate.status === 2 ? <span className="sr-dim sr-xs"> (fixed by Lin19)</span> : null}
                </span>
              </div>
            ))}
            {showLog && (
              <>
                <div className="sr-log">
                  {"Try smoke test · win11 · 125% scale\n"}
                  <span className="e">FAIL</span>
                  {" Try badge overlaps the port number (2 px)\n"}
                  <span className="w">WARN</span>
                  {" Tooltip clipped at the right edge\nscreenshot: smoke/try-125.png"}
                </div>
                <div className="sr-rw">
                  <button
                    type="button"
                    className="sr-btn go"
                    onClick={() => {
                      setFixed(true);
                      setStatusMessage("Sent to Lin19. Windows 125% smoke test marked fixed.");
                    }}
                  >
                    Send to Lin19
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        <div className="sr-box">
          <div className="sr-bh">Changes · credits</div>
          <div className="sr-bb sr-scr">
            {CHANGES.map((change) => (
              <div key={change.title} className="sr-rw sr-sm" data-tag={`Change: ${change.title}`}>
                <PixelAvatar agentId={change.agent} />
                <span className="sr-ell">{change.title}</span>
                <span className="sr-grow" />
                <span className="sr-dim sr-xs">{AGENTS[change.agent].name}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="sr-box sr-rlnotes">
          <div className="sr-bh">
            <span>Release notes preview</span>
            <span className="sr-grow" />
            <span className="sr-kind">0.5.0 {channel}</span>
          </div>
          <div className="sr-bb sr-scr sr-notes" data-tag="Release notes">
            <h4>VibeSquad 0.5.0 ({channel})</h4>
            <ul>
              <li>Undo works for 8 seconds after any action.</li>
              <li>Hits you send are fixed in place, on the same card.</li>
              <li>Promise cards lock the spend cap and deadline in one tap.</li>
              <li>The preview runs on its own port.</li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}

export const releaseStation: StationDescriptor = {
  id: "release",
  n: 7,
  label: "Release",
  forLine: "Request or hold a release. The Release Desk signs and publishes.",
  Body: ReleaseStationBody,
};
