import { useState } from "react";
import type { FloorSupervisionCard, FloorSupervisionLandedCard, FloorSupervisionModel, FloorSupervisionState } from "./floorSupervision";
import "./floorSupervision.css";

const bands = [
  { state: "moving", label: "Moving", empty: "Nothing moving" },
  { state: "frozen", label: "Frozen", empty: "Nothing frozen" },
  { state: "coming", label: "Coming", empty: "Nothing queued" },
] as const;
type FloorSupervisionViewProps = {
  data: FloorSupervisionModel;
  onOpenInspector: (key: string) => void;
};

const CARD_CAP = 3;

function Card({ card, onOpenInspector }: {
  card: FloorSupervisionCard | FloorSupervisionLandedCard;
  onOpenInspector: FloorSupervisionViewProps["onOpenInspector"];
}) {
  const inspectKey = card.inspectKey;
  return (
    <li className="floor-supervision-card" data-testid="floor-supervision-card">
      <div className="floor-supervision-card-head">
        <strong className="floor-supervision-title" title={card.title}>{card.title}</strong>
        {inspectKey && (
          <button type="button" className="floor-btn" aria-label={`Inspect ${card.title}`} onClick={() => onOpenInspector(inspectKey)}>
            Inspect
          </button>
        )}
      </div>
      {(card.scope || card.part) && (
        <div className="floor-supervision-meta">
          {card.scope && <span className="floor-supervision-scope">{card.scope}</span>}
          {card.part && <p title={`Part of ${card.part.title}`}>Part of {card.part.title}</p>}
        </div>
      )}
      {"reason" in card && <p className="floor-supervision-reason" title={card.reason}>{card.reason}</p>}
      {card.outcome && <p className="floor-supervision-outcome" title={card.outcome}>{card.outcome}</p>}
    </li>
  );
}

export function FloorSupervisionView({ data, onOpenInspector }: FloorSupervisionViewProps) {
  const [expanded, setExpanded] = useState<Partial<Record<FloorSupervisionState, boolean>>>({});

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
        <summary>{data.landed.todayCount} landed today</summary>
        {data.landed.todayCount === 0 ? <p className="floor-supervision-empty">Nothing landed today</p> : (
          <ul className="floor-supervision-cards">
            {data.landed.todayItems.map(card => <Card key={card.key} card={card} onOpenInspector={onOpenInspector} />)}
          </ul>
        )}
      </details>
    </div>
  );
}
