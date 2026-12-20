import { useMemo, useState, type FormEvent } from "react";
import { agentDisplayName } from "../identity";
import { gridPinsForSquad, isLive, type Pin } from "../pins";
import type { Member } from "../teams";
import { useStationProject } from "./project";
import "./squad.css";

type WorkerRole = "Buddy" | "Lead" | "Worker";

type SquadWorker = {
  id: string;
  avatarId: string;
  name: string;
  role: WorkerRole;
  status: string;
};

type SquadTeam = {
  code: string;
  avatarId: string;
  goal: string;
  spend: number;
  defaultAsleep?: boolean;
  defaultShipped?: boolean;
  workers: SquadWorker[];
};

const FACES: Record<string, string[]> = {
  eye: ["..aaaa..", ".awwwwa.", "awwddwwa", "awddddwa", "awwddwwa", ".awwwwa.", "..aaaa..", "...aa..."],
  riff: ["...aa...", "...a....", ".aaaaaa.", ".awaawa.", ".aaaaaa.", ".adddda.", ".aaaaaa.", "..a..a.."],
  bug: ["a......a", ".a....a.", "..aaaa..", "aawaawaa", ".aaaaaa.", "aadaadaa", ".aaaaaa.", "a.a..a.a"],
  bot: ["..aaaa..", ".aaaaaa.", "aawaawaa", "aadaadaa", "aaaaaaaa", ".adddda.", ".aaaaaa.", "..a..a.."],
  blob: ["........", "..aaaa..", ".aaaaaa.", "awdaawda", "aaaaaaaa", "aaaddaaa", ".aaaaaa.", "a.a..a.a"],
  cat: ["a......a", "aa....aa", "aaaaaaaa", "awdaawda", "aaaaaaaa", "aaaddaaa", ".aaaaaa.", "..a..a.."],
  ant: ["...a....", "..aaaa..", ".aaaaaa.", ".wdaawd.", ".aaaaaa.", "..dddd..", ".aaaaaa.", ".a....a."],
  tall: [".aaaaaa.", ".awaawa.", ".adaada.", ".aaaaaa.", "..adda..", ".aaaaaa.", ".a.aa.a.", "..a..a.."],
};

const KNOWN_AGENTS: Record<string, { name: string; color: string; face: keyof typeof FACES }> = {
  overlord: { name: "Overlord", color: "#5fe3c0", face: "eye" },
  riff: { name: "RiffBot", color: "#b9a2ff", face: "riff" },
  bugs: { name: "Bugs", color: "#ff8a9f", face: "bug" },
  hub38: { name: "Hub38", color: "#ffb86b", face: "bot" },
  stu11: { name: "Stu11", color: "#ff9ad5", face: "blob" },
  mochi9: { name: "Mochi9", color: "#9be07a", face: "cat" },
  pax07: { name: "Pax07", color: "#f5d76e", face: "ant" },
  lin19: { name: "Lin19", color: "#8fb8ff", face: "tall" },
};

const FALLBACK_COLORS = ["#5fe3c0", "#ffb86b", "#ff9ad5", "#9be07a", "#f5d76e", "#8fb8ff", "#b9a2ff"];
const FALLBACK_FACES: (keyof typeof FACES)[] = ["bot", "blob", "cat", "ant", "tall", "eye", "riff"];

function resolveAvatar(id: string, role?: WorkerRole) {
  const known = KNOWN_AGENTS[id.toLowerCase()];
  if (known) return known;
  if (role === "Buddy") return { name: id, color: "#b9a2ff", face: "riff" as const };
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return {
    name: id,
    color: FALLBACK_COLORS[hash % FALLBACK_COLORS.length],
    face: role === "Lead" ? ("bot" as const) : FALLBACK_FACES[hash % FALLBACK_FACES.length],
  };
}

function PixelAvatar({ id, size, title, role }: { id: string; size: number; title?: string; role?: WorkerRole }) {
  const spec = resolveAvatar(id, role);
  const rows = FACES[spec.face] ?? FACES.eye;
  const innerSize = Math.max(8, size - 4);
  const rects: { x: number; y: number; w: number; fill: string }[] = [];

  rows.forEach((row, y) => {
    let x = 0;
    while (x < 8) {
      const ch = row[x];
      if (ch === ".") {
        x += 1;
        continue;
      }
      let w = 1;
      while (x + w < 8 && row[x + w] === ch) w += 1;
      const fill = ch === "a" ? spec.color : ch === "w" ? "#f4f0ff" : "#12101f";
      rects.push({ x, y, w, fill });
      x += w;
    }
  });

  return (
    <span className="sq-av" title={title ?? spec.name} style={{ width: size, height: size }}>
      <svg width={innerSize} height={innerSize} viewBox="0 0 8 8" shapeRendering="crispEdges" aria-hidden="true">
        {rects.map((r, i) => (
          <rect key={i} x={r.x} y={r.y} width={r.w} height={1} fill={r.fill} />
        ))}
      </svg>
    </span>
  );
}

const FALLBACK_TEAMS: SquadTeam[] = [
  {
    code: "ui",
    avatarId: "hub38",
    goal: "Station shell and tabs",
    spend: 4.6,
    workers: [
      { id: "hub38", avatarId: "hub38", name: "Hub38", role: "Lead", status: "Wiring the tab strip to Esc" },
      { id: "pax07", avatarId: "pax07", name: "Pax07", role: "Worker", status: "Reviewing tab order" },
    ],
  },
  {
    code: "core",
    avatarId: "stu11",
    goal: "Blueprint flags on the nodes",
    spend: 3.9,
    workers: [
      { id: "stu11", avatarId: "stu11", name: "Stu11", role: "Lead", status: "Moving flags onto nodes" },
      { id: "lin19", avatarId: "lin19", name: "Lin19", role: "Worker", status: "Fixing your hit on the badge" },
    ],
  },
  {
    code: "story",
    avatarId: "ore4",
    goal: "SlimeDrift act 2 scenes",
    spend: 1.2,
    workers: [{ id: "ore4", avatarId: "ore4", name: "Overlord", role: "Lead", status: "Rewriting scene 6" }],
  },
  {
    code: "art",
    avatarId: "pix",
    goal: "Kart sprite variants",
    spend: 0.8,
    workers: [{ id: "pix", avatarId: "pix", name: "Overlord", role: "Lead", status: "Waiting on your notes for v4" }],
  },
  {
    code: "audio",
    avatarId: "hum",
    goal: "Boost and coin sounds",
    spend: 0.3,
    defaultAsleep: true,
    workers: [{ id: "hum", avatarId: "hum", name: "Overlord", role: "Lead", status: "Asleep" }],
  },
  {
    code: "tune",
    avatarId: "tally",
    goal: "Lap time band 40–45 s",
    spend: 0.6,
    workers: [{ id: "tally", avatarId: "tally", name: "Overlord", role: "Lead", status: "Watching feat/drift-tune" }],
  },
];

function memberStatusText(member: Member): string {
  if (!isLive(member)) return "Asleep";
  if (member.attention?.reason) return member.attention.reason;
  if (member.agent.status === "running") return "Working";
  return "Idle";
}

function memberCost(member: Member | null): number {
  if (!member) return 0;
  const agent = member.agent as { usage?: { costUsd?: number }; lastUsage?: { costUsd?: number } };
  const cost = agent.usage?.costUsd ?? agent.lastUsage?.costUsd ?? 0;
  return typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : 0;
}

function toSquadWorker(member: Member, role: WorkerRole): SquadWorker {
  const name = agentDisplayName(member.agent);
  return {
    id: member.agent.id,
    avatarId: member.agent.id,
    name,
    role,
    status: memberStatusText(member),
  };
}

function pinToSquadTeam(pin: Pin): SquadTeam {
  const code = (pin.lane.code || pin.lane.id).replace(/^@/, "");
  const workers: SquadWorker[] = [];
  if (pin.brainstorm) workers.push(toSquadWorker(pin.brainstorm, "Buddy"));
  if (pin.lead) workers.push(toSquadWorker(pin.lead, "Lead"));
  for (const w of pin.workers) workers.push(toSquadWorker(w, "Worker"));

  const allMembers = [pin.brainstorm, pin.lead, ...pin.workers].filter((m): m is Member => Boolean(m));
  const anyLive = allMembers.some(isLive);
  const spend = allMembers.reduce((sum, m) => sum + memberCost(m), 0);
  const avatarId = pin.lead?.agent.id ?? pin.brainstorm?.agent.id ?? code;

  return {
    code,
    avatarId,
    goal: pin.lane.name,
    spend,
    defaultAsleep: !anyLive,
    defaultShipped: pin.state === "done",
    workers: workers.length > 0 ? workers : [{ id: code, avatarId: "riff", name: "RiffBot", role: "Buddy", status: "Asleep" }],
  };
}

const formatMoney = (n: number) => `$${n.toFixed(2)}`;

export function SquadStationBody({ project }: { project: string }) {
  const view = useStationProject(project);
  const liveTeams = useMemo(() => {
    if (!view) return [];
    const { pinned, done } = gridPinsForSquad(view);
    const all = [...pinned, ...done];
    return all.map(pinToSquadTeam);
  }, [view]);

  const isSample = view == null;
  const baseTeams = isSample ? FALLBACK_TEAMS : liveTeams;

  const [extraTeams, setExtraTeams] = useState<SquadTeam[]>([]);
  const [mergedCodes, setMergedCodes] = useState<string[]>([]);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [openMap, setOpenMap] = useState<Record<string, boolean> | null>(null);
  const [asleepOverrides, setAsleepOverrides] = useState<Record<string, boolean>>({});
  const [shippedOverrides, setShippedOverrides] = useState<Record<string, boolean>>({});
  const [codeInput, setCodeInput] = useState("");
  const [goalInput, setGoalInput] = useState("");

  const visibleTeams = useMemo(
    () => [...baseTeams, ...extraTeams].filter((t) => !mergedCodes.includes(t.code)),
    [baseTeams, extraTeams, mergedCodes],
  );

  const pickedCodes = useMemo(
    () => visibleTeams.map((t) => t.code).filter((code) => picked[code]),
    [visibleTeams, picked],
  );

  function handlePinTeam(event: FormEvent) {
    event.preventDefault();
    const trimmed = codeInput.trim();
    if (!trimmed) return;
    const normalized = trimmed.replace(/^@/, "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10) || "new";
    const goal = goalInput.trim() || "New goal";
    setExtraTeams((prev) => {
      if (prev.some((t) => t.code === normalized) || baseTeams.some((t) => t.code === normalized)) {
        return prev;
      }
      return [
        ...prev,
        {
          code: normalized,
          avatarId: "riff",
          goal,
          spend: 0,
          workers: [{ id: `riff-${normalized}`, avatarId: "riff", name: "RiffBot", role: "Buddy", status: "Picking a lead" }],
        },
      ];
    });
    setCodeInput("");
    setGoalInput("");
  }

  function handleMerge() {
    if (pickedCodes.length !== 2) return;
    const [, second] = pickedCodes;
    setMergedCodes((prev) => [...prev, second]);
    setPicked({});
  }

  return (
    <div className="sq-station" data-testid="squad-station-body">
      <div className="sq-bar">
        <form className="sq-rw" onSubmit={handlePinTeam} autoComplete="off">
          <input
            className="sq-in sq-in-code"
            placeholder="@code"
            aria-label="Team code"
            value={codeInput}
            onChange={(e) => setCodeInput(e.target.value)}
          />
          <input
            className="sq-in sq-in-goal"
            placeholder="Goal"
            aria-label="Team goal"
            value={goalInput}
            onChange={(e) => setGoalInput(e.target.value)}
          />
          <button type="submit" className="sq-btn">
            Pin a new team
          </button>
        </form>
        <button
          type="button"
          className="sq-btn sq-btn-go"
          disabled={pickedCodes.length !== 2}
          onClick={handleMerge}
        >
          Merge {pickedCodes.length === 2 ? pickedCodes.map((c) => `@${c}`).join(" + ") : "two teams"}
        </button>
      </div>

      <div className="sq-box">
        <div className="sq-bh">
          <span>{visibleTeams.length} teams</span>
          {isSample && <span className="sq-chip sq-c-queued">Sample</span>}
          <span className="sq-grow" />
          <span className="sq-dim sq-xs">tick two to merge · click a row to see its workers</span>
        </div>
        <div className="sq-bb">
          {visibleTeams.length === 0 ? (
            <div className="sq-empty">No teams pinned yet — use @code + Goal above to pin one</div>
          ) : (
            visibleTeams.map((team, index) => {
            const asleep = asleepOverrides[team.code] ?? Boolean(team.defaultAsleep);
            const shipped = shippedOverrides[team.code] ?? Boolean(team.defaultShipped);
            const open = openMap ? Boolean(openMap[team.code]) : index === 0;

            return (
              <div key={team.code} className="sq-team" data-tag={`Team @${team.code}`}>
                <div className="sq-rw sq-team-row">
                  <input
                    type="checkbox"
                    className="sq-check"
                    checked={Boolean(picked[team.code])}
                    onChange={(e) => setPicked((prev) => ({ ...prev, [team.code]: e.target.checked }))}
                    aria-label={`Pick @${team.code} to merge`}
                  />
                  <button
                    type="button"
                    className="sq-rw sq-toggle"
                    aria-expanded={open}
                    onClick={() =>
                      setOpenMap((prev) => {
                        const base = prev ?? (visibleTeams[0] ? { [visibleTeams[0].code]: true } : {});
                        return { ...base, [team.code]: !base[team.code] };
                      })
                    }
                  >
                    <span className="sq-chev" style={{ transform: `rotate(${open ? 90 : 0}deg)` }}>
                      ▸
                    </span>
                    <PixelAvatar id={team.avatarId} size={26} />
                    <b>@{team.code}</b>
                    <span className="sq-ell sq-sm sq-tx2">{team.goal}</span>
                  </button>
                  {shipped ? (
                    <span className="sq-chip sq-c-review">Goal shipped</span>
                  ) : asleep ? (
                    <span className="sq-chip sq-c-queued">Asleep</span>
                  ) : (
                    <span className="sq-chip sq-c-landed">Live</span>
                  )}
                  <span className="sq-spend">{formatMoney(team.spend)}</span>
                  {asleep ? (
                    <button
                      type="button"
                      className="sq-btn sq-btn-primary"
                      onClick={() => setAsleepOverrides((prev) => ({ ...prev, [team.code]: false }))}
                    >
                      Wake
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="sq-btn"
                      disabled={shipped}
                      onClick={() => setShippedOverrides((prev) => ({ ...prev, [team.code]: true }))}
                    >
                      Mark goal shipped
                    </button>
                  )}
                </div>

                {open && (
                  <>
                    {team.workers.map((w) => (
                      <div key={w.id} className="sq-wk">
                        <PixelAvatar id={w.avatarId} size={18} title={w.name} role={w.role} />
                        <b>{w.name}</b>
                        <span className="sq-ell">{asleep ? "Asleep" : w.status}</span>
                        <span className="sq-xs sq-dim">{w.role}</span>
                      </div>
                    ))}
                    <div className="sq-wk-pad" />
                  </>
                )}
              </div>
            );
            })
          )}
        </div>
      </div>
    </div>
  );
}
