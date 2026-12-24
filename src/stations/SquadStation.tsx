import { useMemo, useState } from "react";
import { agentDisplayName } from "../identity";
import { gridPinsForSquad, isLive, type Pin } from "../pins";
import type { Member } from "../teams";
import { useStationProject } from "./project";
import { StationConceptCard } from "./StationConceptCard";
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
  spend: number | null;
  asleep: boolean;
  shipped: boolean;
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

const HUB_AVATARS: Record<string, { color: string; face: keyof typeof FACES }> = {
  overlord: { color: "#5fe3c0", face: "eye" },
  riff: { color: "#b9a2ff", face: "riff" },
  bugs: { color: "#ff8a9f", face: "bug" },
};

const FALLBACK_COLORS = ["#5fe3c0", "#ffb86b", "#ff9ad5", "#9be07a", "#f5d76e", "#8fb8ff", "#b9a2ff"];
const FALLBACK_FACES: (keyof typeof FACES)[] = ["bot", "blob", "cat", "ant", "tall", "eye", "riff"];

function resolveAvatar(id: string, role?: WorkerRole) {
  const known = HUB_AVATARS[id.toLowerCase()];
  if (known) return known;
  if (role === "Buddy") return { color: "#b9a2ff", face: "riff" as const };
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return {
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
    <span className="sq-av" title={title} style={{ width: size, height: size }}>
      <svg width={innerSize} height={innerSize} viewBox="0 0 8 8" shapeRendering="crispEdges" aria-hidden="true">
        {rects.map((r, i) => (
          <rect key={i} x={r.x} y={r.y} width={r.w} height={1} fill={r.fill} />
        ))}
      </svg>
    </span>
  );
}

function memberStatusText(member: Member): string {
  if (!isLive(member)) return "Asleep";
  if (member.attention?.reason) return member.attention.reason;
  if (member.agent.status === "running") return "Working";
  return "Idle";
}

function memberCost(member: Member): number | null {
  const agent = member.agent as { usage?: { costUsd?: number }; lastUsage?: { costUsd?: number } };
  const cost = agent.usage?.costUsd ?? agent.lastUsage?.costUsd;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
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
  const costs = allMembers.map(memberCost).filter((cost): cost is number => cost !== null);
  const avatarId = pin.lead?.agent.id ?? pin.brainstorm?.agent.id ?? code;

  return {
    code,
    avatarId,
    goal: pin.lane.name,
    spend: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) : null,
    asleep: !anyLive,
    shipped: pin.state === "done",
    workers,
  };
}

const formatMoney = (n: number) => `$${n.toFixed(2)}`;

export function SquadStationBody({ project }: { project: string }) {
  const view = useStationProject(project);
  const teams = useMemo(() => {
    if (!view) return [];
    const { pinned, done } = gridPinsForSquad(view);
    const all = [...pinned, ...done];
    return all.map(pinToSquadTeam);
  }, [view]);

  const [openMap, setOpenMap] = useState<Record<string, boolean>>({});

  return (
    <div className="sq-station" data-testid="squad-station-body">
      <div className="sq-box">
        <div className="sq-bh">
          <span>{teams.length} teams</span>
        </div>
        <div className="sq-bb">
          {teams.length === 0 ? (
            <div className="sq-empty">No teams pinned yet.</div>
          ) : (
            teams.map((team, index) => {
              const { asleep, shipped } = team;
              const open = openMap[team.code] ?? index === 0;

              return (
                <div key={team.code} className="sq-team" data-tag={`Team @${team.code}`}>
                  <div className="sq-rw sq-team-row">
                    <button
                      type="button"
                      className="sq-rw sq-toggle"
                      aria-expanded={open}
                      onClick={() => setOpenMap((prev) => ({ ...prev, [team.code]: !open }))}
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
                    ) : team.workers.length === 0 ? (
                      <span className="sq-chip sq-c-queued">Unassigned</span>
                    ) : asleep ? (
                      <span className="sq-chip sq-c-queued">Asleep</span>
                    ) : (
                      <span className="sq-chip sq-c-landed">Live</span>
                    )}
                    {team.spend !== null && <span className="sq-spend">{formatMoney(team.spend)}</span>}
                  </div>

                  {open && (
                    <>
                      {team.workers.length === 0 && <p className="sq-empty">No agents assigned.</p>}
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
      <StationConceptCard description="Manage pinned projects, wake sleeping ones, merge teams, and mark goals done here." />
    </div>
  );
}
