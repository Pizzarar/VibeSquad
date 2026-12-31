import { useState } from "react";
import type { FloorModel } from "./floorLogic";
import "./floorSupervision.css";

const bands = [
  { state: "moving", label: "Moving", empty: "Nothing moving" },
  { state: "frozen", label: "Frozen", empty: "Nothing frozen" },
  { state: "coming", label: "Coming", empty: "Nothing queued" },
] as const;
type SupervisionState = typeof bands[number]["state"];

export type FloorSupervisionCard = {
  key: string;
  title: string;
  reason?: string | null;
  scope?: "Milestone" | "Feature" | "Project" | null;
  outcome?: string | null;
  part?: string | null;
  inspectorKey?: string | null;
};

export type FloorSupervisionData = Record<SupervisionState, readonly FloorSupervisionCard[]> & {
  landed: readonly FloorSupervisionCard[];
};

export type FloorSupervisionViewProps = {
  data: FloorSupervisionData;
  onOpenInspector?: (key: string) => void;
};

const CARD_CAP = 3;

function shortReason(text: string): string {
  const reason = text.trim().replace(/\s+/g, " ");
  return reason.length > 60 ? `${reason.slice(0, 59).trimEnd()}…` : reason;
}

/** F1 adapter. The supervision model can replace it without changing the view or Map entry. */
export function adaptFloorSupervision(model: FloorModel, todayStart: number, now: number): FloorSupervisionData {
  const data: Record<keyof FloorSupervisionData, FloorSupervisionCard[]> = {
    moving: [], frozen: [], coming: [], landed: [],
  };
  const seen = new Set<string>();
  const add = (
    state: keyof FloorSupervisionData,
    item: { key: string; title: string; rowKey: string | null },
    reason?: string,
  ) => {
    const identity = item.rowKey ?? item.key;
    if (seen.has(identity)) return;
    seen.add(identity);
    data[state].push({
      key: item.key,
      title: item.title,
      reason: reason ? shortReason(reason) : null,
      inspectorKey: model.inspectors[item.key] ? item.key : null,
    });
  };

  for (const item of model.unblock) {
    add("frozen", item, item.reason?.trim() || item.tag);
  }
  for (const item of model.moving) {
    const frozen = !model.cuesFrozen && (item.stalled || item.state === "stalled" || item.state === "rework");
    add(frozen ? "frozen" : "moving", item, frozen
      ? item.reason?.trim() || (item.state === "rework" ? "Rework needed" : "Activity stalled")
      : item.state === "checking" ? "Checks in progress" : "Work in progress");
  }
  for (const item of model.finished) {
    if (item.endedAt !== null && item.endedAt >= todayStart && item.endedAt <= now) add("landed", item);
  }
  for (const item of model.approved) {
    add("coming", item, item.waitsOnText || "Waiting for a lead");
  }
  for (const item of model.nextUp) {
    const frozen = item.waitKind === "you";
    add(frozen ? "frozen" : "coming", item,
      frozen ? "Waiting for you" : item.waitsOnText || item.waitLabel || "Waiting to start");
  }
  return data;
}

function Card({ card, onOpenInspector }: { card: FloorSupervisionCard; onOpenInspector?: FloorSupervisionViewProps["onOpenInspector"] }) {
  const inspectorKey = card.inspectorKey;
  return (
    <li className="floor-supervision-card" data-testid="floor-supervision-card">
      {card.scope && <span className="floor-supervision-scope">{card.scope}</span>}
      <strong className="floor-supervision-title" title={card.title}>{card.title}</strong>
      {card.reason && <p title={card.reason}>{card.reason}</p>}
      {card.outcome && <p className="floor-supervision-outcome" title={card.outcome}>{card.outcome}</p>}
      {card.part && <p title={`Part of ${card.part}`}>Part of {card.part}</p>}
      {onOpenInspector && inspectorKey && (
        <button type="button" className="floor-btn" aria-label={`Inspect ${card.title}`} onClick={() => onOpenInspector(inspectorKey)}>
          Inspect
        </button>
      )}
    </li>
  );
}

export function FloorSupervisionView({ data, onOpenInspector }: FloorSupervisionViewProps) {
  const [expanded, setExpanded] = useState<Partial<Record<SupervisionState, boolean>>>({});

  return (
    <div className="floor-supervision" data-testid="floor-supervision">
      <div className="floor-supervision-bands">
        {bands.map(({ state, label, empty }) => {
          const cards = data[state];
          const open = expanded[state] === true;
          const hidden = Math.max(0, cards.length - CARD_CAP);
          return (
            <section className="floor-supervision-band" key={state} data-state={state} aria-label={label}>
              <h2>{label}</h2>
              {cards.length === 0 ? <p className="floor-supervision-empty">{empty}</p> : (
                <ul className="floor-supervision-cards">
                  {cards.slice(0, open ? cards.length : CARD_CAP).map(card =>
                    <Card key={card.key} card={card} onOpenInspector={onOpenInspector} />
                  )}
                </ul>
              )}
              {hidden > 0 && (
                <button type="button" className="floor-btn" aria-expanded={open}
                  aria-label={open ? `Show fewer ${label.toLowerCase()} items` : `${hidden} more ${label.toLowerCase()} items`}
                  onClick={() => setExpanded(previous => ({ ...previous, [state]: !open }))}>
                  {open ? "Show fewer" : `${hidden} more`}
                </button>
              )}
            </section>
          );
        })}
      </div>
      <details className="floor-supervision-landed">
        <summary>{data.landed.length} landed today</summary>
        {data.landed.length === 0 ? <p className="floor-supervision-empty">Nothing landed today</p> : (
          <ul className="floor-supervision-cards">
            {data.landed.map(card => <Card key={card.key} card={card} onOpenInspector={onOpenInspector} />)}
          </ul>
        )}
      </details>
    </div>
  );
}
