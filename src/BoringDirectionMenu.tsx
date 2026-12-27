import { useEffect, useId, useRef, useState } from "react";
import { AUTONOMY_DESCRIPTIONS, AUTONOMY_MODES } from "../server/studio-autonomy-policy.mjs";
import { BoringDirectionChoices } from "./BoringDirectionChoices";
import type { TeamDef, TeamDirection, TeamReleaseFreeze } from "./teams";
import "./boringDirection.css";

type Props = {
  squadId: string;
  team: TeamDef;
  direction?: TeamDirection | null;
  ownerCanEdit: boolean;
  onChange: (next: TeamDirection) => void | Promise<void>;
};

/** The palette supplies the freeze details after collecting the commit and optional refs. */
export function directionPaletteActions(
  squadId: string, direction: Props["direction"], ownerCanEdit: boolean, onChange: Props["onChange"],
) {
  const common = { kind: "action" as const, hint: `Direction · ${squadId}`, disabled: !ownerCanEdit };
  const { releaseFreeze, ...unfrozen } = direction ?? {};
  return [
    {
      ...common, id: `direction:${squadId}:polish`, label: direction?.polishStopped ? "Resume polish" : "Stop polish",
      run: () => {
        if (ownerCanEdit) return onChange({ ...direction, polishStopped: !direction?.polishStopped });
      },
    },
    {
      ...common, id: `direction:${squadId}:freeze`, label: releaseFreeze ? "Unfreeze release scope" : "Freeze release scope",
      needsCommit: !releaseFreeze,
      run: (freeze?: TeamReleaseFreeze) => {
        if (!ownerCanEdit) return;
        if (releaseFreeze) return onChange(unfrozen);
        if (freeze) return onChange({ ...direction, releaseFreeze: freeze });
      },
    },
  ] as const;
}

const directionTimeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric",
  hour: "numeric", minute: "2-digit",
});

/** Hold and release-freeze times share one format: Eastern, always labelled "ET". Empty when the date is invalid. */
function directionTime(at: string) {
  const time = Date.parse(at);
  return Number.isFinite(time) ? `${directionTimeFormat.format(time)} ET` : "";
}

export function directionHoldLabel(hold: NonNullable<TeamDirection["hold"]>) {
  const time = directionTime(hold.at);
  return ["Held", hold.by && `by ${hold.by}`, time && `since ${time}`]
    .filter(Boolean).join(" ");
}

function DirectionOptions<T extends string>({ label, options, descriptions, value, disabled, readOnly, onSelect }: {
  label: string;
  options: readonly T[];
  descriptions?: Readonly<Record<T, string>>;
  value?: T;
  disabled: boolean;
  readOnly: boolean;
  onSelect: (next: T) => void;
}) {
  const id = useId();
  const name = (option: T) => option[0].toUpperCase() + option.slice(1);
  return (
    <fieldset className="boring-direction-options" disabled={disabled}>
      <legend>
        {label}
        {descriptions && !readOnly && !value && <span className="boring-direction-unset"> · Not set</span>}
      </legend>
      {readOnly && <span className="boring-direction-current">{value ? name(value) : "Not set"}</span>}
      {descriptions ? (
        <ul className="boring-direction-explanations">
          {options.map(option => (
            <li key={option}>
              {readOnly ? <strong>{name(option)}</strong> : (
                <button type="button" aria-pressed={value === option} aria-describedby={id + option}
                  onClick={() => { if (value !== option) onSelect(option); }}>
                  {name(option)}
                </button>
              )}
              <span id={id + option}>{descriptions[option]}</span>
            </li>
          ))}
        </ul>
      ) : !readOnly && options.map(option => (
        <button key={option} type="button" aria-pressed={value === option}
          onClick={() => { if (value !== option) onSelect(option); }}>
          {name(option)}
        </button>
      ))}
    </fieldset>
  );
}

export function BoringDirectionMenu({ squadId, team, direction, ownerCanEdit, onChange }: Props) {
  const popoverId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const freeze = direction?.releaseFreeze;
  const [polish, scope] = directionPaletteActions(squadId, direction, ownerCanEdit, onChange);

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  async function save(action: () => void | Promise<void>) {
    if (!ownerCanEdit || busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save direction.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="boring-direction-menu" ref={root} onKeyDown={e => {
      if (open && e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }
    }}>
      <button type="button" ref={trigger} className="boring-direction-btn" data-testid="boring-direction-menu-btn"
        aria-haspopup="dialog" aria-controls={open ? popoverId : undefined} aria-expanded={open}
        onClick={() => setOpen(!open)}>
        Direction{!ownerCanEdit && " · Owner only"} <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div id={popoverId} className="boring-direction-popover" data-testid="boring-direction-popover"
          role="dialog" aria-label="Project direction" tabIndex={ownerCanEdit ? undefined : 0}>
          {!ownerCanEdit && <span role="status">Only the owner can change direction.</span>}
          <DirectionOptions label="Priority" options={["push", "maintain", "park"] as const}
            value={direction?.priority} disabled={busy} readOnly={!ownerCanEdit}
            onSelect={priority => void save(() => onChange({ ...direction, priority }))} />
          <DirectionOptions label="Autonomy" options={AUTONOMY_MODES} descriptions={AUTONOMY_DESCRIPTIONS}
            value={direction?.autonomy} disabled={busy} readOnly={!ownerCanEdit}
            onSelect={autonomy => void save(() => onChange({ ...direction, autonomy }))} />
          {ownerCanEdit && <BoringDirectionChoices team={team} />}
          <div className="boring-direction-policy-notes">
            <p>These modes apply whether you’re here or away.</p>
            <p>Direction Hold and Park pause work whether or not an autonomy mode is set. Scheduler holds, sleep, parked posture, spend caps, and quiet hours apply separately.</p>
            <p>Health allows work on bug, health, or maintenance lanes, or work the owner marks as maintenance. A deadline alone does not qualify.</p>
            <p>Release controls are separate from autonomy.</p>
          </div>
          {ownerCanEdit ? (
            <>
              <button className="boring-direction-hold" type="button" disabled={busy}
                aria-pressed={!!direction?.hold} onClick={() => void save(() => onChange({
                  ...direction, hold: direction?.hold ? null : { at: new Date().toISOString(), by: "owner" },
                }))}>
                {direction?.hold ? "Release hold" : "Hold here"}
              </button>
              <label>
                <input type="checkbox" disabled={busy} checked={!!direction?.polishStopped}
                  onChange={() => void save(polish.run)} /> Stop polish
              </label>
            </>
          ) : (
            <>
              <span>{direction?.hold ? directionHoldLabel(direction.hold) : "No hold"}</span>
              <span>{direction?.polishStopped ? "Polish stopped" : "Polish allowed"}</span>
            </>
          )}
          {freeze ? (
            <>
              <strong>{ownerCanEdit
                ? `Release scope frozen${freeze.release ? ` · ${freeze.release}` : ""}`
                : `Frozen${freeze.release ? ` ${freeze.release}` : ""}`}</strong>
              <span>Commit <code>{freeze.commit}</code></span>
              <time dateTime={freeze.at}>{directionTime(freeze.at)}</time>
              {!!freeze.items?.length && <span>{freeze.items.join(", ")}</span>}
              {ownerCanEdit && <button type="button" disabled={busy} onClick={() => void save(scope.run)}>Unfreeze</button>}
            </>
          ) : ownerCanEdit ? (
            <form onSubmit={e => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              const commit = String(data.get("commit") ?? "").trim();
              const release = String(data.get("release") ?? "").trim();
              const items = String(data.get("items") ?? "").split(/[,\n]/).map(s => s.trim()).filter(Boolean);
              if (!commit) return setError("Enter a commit to freeze.");
              void save(() => scope.run({ commit, at: new Date().toISOString(), ...(release && { release }), ...(items.length && { items }) }));
            }}>
              <strong>Freeze release scope</strong>
              <label>Commit<input name="commit" required placeholder="Commit hash" disabled={busy} /></label>
              <label>Release version (optional)<input name="release" placeholder="0.4.1" disabled={busy} /></label>
              <label>Items (optional)<textarea name="items" rows={2} placeholder="idea-12, plan:docs/PLAN.md, decision:34" disabled={busy} /></label>
              <button disabled={busy}>Freeze release scope</button>
            </form>
          ) : <span>Release scope open</span>}
          {error && <span role="alert">{error}</span>}
        </div>
      )}
    </div>
  );
}
