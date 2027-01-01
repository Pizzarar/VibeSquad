// Crunch mode toggle (PLAN_CRUNCH_MODE C3, PLAN_LANE_CRUNCH L2). Squad source of truth: `vibeMode` in the teams registry;
// individual lanes may override it via `lane.crunch: true | false` (absent = inherit).
// Normal topbar pill, Psycho toolbar chip, phone drawer row, palette command and Team Settings checkbox all read/write it
// through these helpers, so one click flips it and the others update via useTeams().
import { useCallback, useEffect, useRef, useState } from "react";
import { createCrunchSetter, createLaneCrunchSetter, createTeamWriteQueue, crunchOverrideCount, crunchOverrideSuffix, patchLaneCrunch } from "./crunchMode";
import { useSkin } from "./useSkin";
import { getTeams, resetTeamsToDisk, saveTeams, useTeams } from "./teams";

export const CRUNCH_LABEL = "Crunch all lanes";
export const CRUNCH_COPY =
  "Lanes act on their leans until there's a tryable build; stops only for deletes, releases, money, outward actions.";
export const CRUNCH_TOOLTIP = `${CRUNCH_LABEL}: ${CRUNCH_COPY}`;

const crunchQueue = createTeamWriteQueue();

/** Subscribes to the registry and returns whether Squad-level Crunch is on for this Squad. */
export function useCrunchMode(teamId: string | null | undefined): boolean {
  useTeams();
  return !!teamId && getTeams().find((t) => t.id === teamId)?.vibeMode === true;
}

/** Serialized per Squad; resolves false (after rolling the pill back) when the registry write failed. */
export const setCrunchMode = createCrunchSetter({
  save: (teamId, on) => saveTeams((cur) => cur.map((t) => (t.id === teamId ? { ...t, vibeMode: on } : t))),
  rollback: resetTeamsToDisk,
}, crunchQueue);

/** Per-lane Crunch override writer (`true` = On, `false` = Off, `undefined` = Inherit); shares the Squad's write queue. */
export const setLaneCrunchMode = createLaneCrunchSetter({
  save: (teamId, laneId, value, fallbackName) => saveTeams((cur) => patchLaneCrunch(cur, teamId, laneId, value, fallbackName)),
  rollback: resetTeamsToDisk,
}, crunchQueue);

/** State + flip handler shared by every Crunch control: busy while saving, `failed` for a few seconds after a rolled-back save. */
export function useCrunchFlip(teamId: string) {
  const on = useCrunchMode(teamId);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => { setBusy(false); setFailed(false); }, [teamId]); // a Squad switch never carries busy/failed over
  useEffect(() => {
    if (!failed) return;
    const t = setTimeout(() => setFailed(false), 4000);
    return () => clearTimeout(t);
  }, [failed]);
  const flip = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    const ok = await setCrunchMode(teamId, !on);
    if (!alive.current) return;
    setBusy(false);
    if (!ok) setFailed(true);
  }, [busy, on, teamId]);
  return { on, busy, failed, flip };
}

export function CrunchToggle({ teamId, variant, showSquad = false }: { teamId: string; variant: "boring" | "psycho" | "phone"; showSquad?: boolean }) {
  const { on, busy, failed, flip } = useCrunchFlip(teamId);
  const skinOn = useSkin();
  const team = getTeams().find((t) => t.id === teamId);
  if (!team) return null; // Unassigned/hub pseudo-teams have no registry row to save to
  const state = on ? "on" : "off";
  const overCount = crunchOverrideCount(team);
  const over = crunchOverrideSuffix(overCount);
  const overPart = over ? ` ${over}` : "";
  const plain = (skinOn && variant === "boring") || team.controller === "one-chat";
  const name = plain ? "Crunch mode" : CRUNCH_LABEL;
  const copy = plain
    ? "Agents go with their best choice until there is a build to try. They still stop for deletes, releases, money and anything sent outside."
      + (overCount ? ` ${overCount === 1 ? "1 area has its" : `${overCount} areas have their`} own setting.` : "")
    : CRUNCH_COPY;
  const label = `${name} ${state}${plain ? "" : overPart}`;
  const title = failed
    ? `Couldn't save ${name}, try again.`
    : `${name}${plain ? "" : overPart} · ${team.name}: ${copy} Click to turn ${on ? "off" : "on"} for ${team.name}.`;
  const common = { "data-testid": "crunch-toggle", "aria-pressed": on, "aria-busy": busy, "data-failed": failed || undefined, disabled: busy, title, "aria-label": failed ? title : `${label} · ${team.name}`, onClick: () => void flip() } as const;
  if (variant === "psycho") {
    return <button {...common} className={`tchip${on ? " on" : ""}`}>{failed ? "Crunch: save failed" : label}</button>;
  }
  if (variant === "phone") {
    return (
      <button {...common} type="button" className={`btn ghost phone-crunch-btn${on ? " on" : ""}`} data-testid="phone-crunch-btn">
        <span className="phone-crunch-label">{failed ? "Couldn't save · try again" : `${label} · `}</span>
        {!failed && <span className="phone-crunch-name">{team.name}</span>}
      </button>
    );
  }
  return (
    <button {...common} type="button" className={`boring-switch-pill boring-crunch-pill${on ? " on" : ""}`}>
      {failed ? (
        "Save failed"
      ) : showSquad ? (
        <>
          <span className="boring-crunch-label">{`${label} · `}</span>
          <span className="boring-crunch-squad" data-testid="crunch-toggle-squad">{team.name}</span>
        </>
      ) : (
        label
      )}
    </button>
  );
}
