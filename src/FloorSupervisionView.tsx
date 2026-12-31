import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { fitMeasuredSupervisionRows, fitSupervisionRows, groupSupervisionRows } from "./floorSupervision";
import type { FloorSupervisionCard, FloorSupervisionLandedCard, FloorSupervisionModel } from "./floorSupervision";
import type { TimelinePromise } from "./timelinePromiseLogic";
import "./floorSupervision.css";

const bands = [
  { state: "moving", label: "Moving", empty: "Nothing moving" },
  { state: "frozen", label: "Frozen", empty: "Nothing frozen" },
  { state: "coming", label: "Coming", empty: "Nothing queued" },
] as const;

type FloorSupervisionViewProps = {
  data: FloorSupervisionModel;
  promises?: readonly TimelinePromise[];
  onOpenInspector: (key: string) => void;
};

const PHONE_CAP = 3;

function Card({ card, onOpenInspector, compact = false }: {
  card: FloorSupervisionCard | FloorSupervisionLandedCard;
  onOpenInspector: FloorSupervisionViewProps["onOpenInspector"];
  compact?: boolean;
}) {
  const inspectKey = card.inspectKey;
  return (
    <li className="floor-supervision-card" data-compact={compact || undefined} data-testid="floor-supervision-card">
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
      {"reason" in card && (card.fullReason ? (
        <details className="floor-supervision-reason">
          <summary aria-label={`Reason for ${card.title}: ${card.fullReason}`}>{card.reason}</summary>
          <p>{card.fullReason}</p>
        </details>
      ) : (
        <p className="floor-supervision-reason" title={card.reason}>{card.reason}</p>
      ))}
      {card.outcome && <p className="floor-supervision-outcome" title={card.outcome}>{card.outcome}</p>}
    </li>
  );
}

function Band({ band, rows, count, onOpenInspector }: {
  band: typeof bands[number];
  rows: ReturnType<typeof groupSupervisionRows>;
  count: number;
  onOpenInspector: FloorSupervisionViewProps["onOpenInspector"];
}) {
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [cap, setCap] = useState(PHONE_CAP);
  const expandedRef = useRef(false);
  expandedRef.current = expanded;
  const lastLayoutKey = useRef("");
  const { state, label, empty } = band;
  const total = rows.length;
  const rowsKey = useMemo(() => rows.map(row => row.key).join("\0"), [rows]);
  const hidden = Math.max(0, total - cap);

  useLayoutEffect(() => {
    const bandEl = section.current!;
    const headingEl = heading.current!;
    const floor = bandEl.closest<HTMLElement>(".floor-supervision")!;
    const body = floor.parentElement!;
    const landed = floor.querySelector<HTMLElement>(".floor-supervision-landed")!;
    const summary = landed.querySelector("summary")!;
    const pixels = (value: string) => Number.parseFloat(value) || 0;

    const measure = () => {
      if (expandedRef.current || bandEl.querySelector("details[open]")) return;
      const floorStyle = getComputedStyle(floor);
      const rowHeight = pixels(floorStyle.getPropertyValue("--supervision-row-height"));
      if (!rowHeight) {
        setCap(PHONE_CAP);
        return;
      }
      const bodyStyle = getComputedStyle(body);
      const landedStyle = getComputedStyle(landed);
      const bandStyle = getComputedStyle(bandEl);
      const cardGap = pixels(floorStyle.getPropertyValue("--supervision-card-gap"));
      const bandGap = pixels(bandStyle.rowGap);
      // These inputs exclude the rendered row count and open disclosures.
      const height = body.clientHeight - pixels(bodyStyle.paddingTop) - pixels(bodyStyle.paddingBottom)
        - pixels(floorStyle.rowGap) - summary.offsetHeight - pixels(landedStyle.paddingTop)
        - pixels(landedStyle.paddingBottom) - pixels(landedStyle.borderTopWidth) - pixels(landedStyle.borderBottomWidth)
        - (headingEl.getBoundingClientRect().bottom - bandEl.getBoundingClientRect().top) - bandGap
        - pixels(bandStyle.paddingBottom) - pixels(bandStyle.borderBottomWidth);
      const moreHeight = pixels(floorStyle.getPropertyValue("--supervision-more-height")) + bandGap;
      const estimate = fitSupervisionRows(total, height, rowHeight, cardGap, moreHeight);
      const list = bandEl.querySelector<HTMLUListElement>(":scope > ul.floor-supervision-cards");
      const layoutKey = `${Math.round(height)}:${rowsKey}`;
      if (lastLayoutKey.current !== layoutKey) {
        lastLayoutKey.current = layoutKey;
        setCap(current => {
          if (!list || current !== estimate) return estimate;
          const heights = [...list.children].map(item => item.getBoundingClientRect().height);
          return Math.min(estimate, fitMeasuredSupervisionRows(heights, total, height, cardGap, moreHeight));
        });
        return;
      }
      if (!list) return;
      const heights = [...list.children].map(item => item.getBoundingClientRect().height);
      const measuredCap = fitMeasuredSupervisionRows(heights, total, height, cardGap, moreHeight);
      setCap(current => (measuredCap < current ? measuredCap : current));
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const element of [body, headingEl, summary]) observer.observe(element);
    return () => observer.disconnect();
  }, [total, rowsKey, cap]);

  const open = expanded && hidden > 0;
  const visibleRows = rows.slice(0, open ? total : cap);
  return (
    <section ref={section} className="floor-supervision-band" data-state={state} aria-label={label}>
      <h2 ref={heading}>{label} <span className="floor-supervision-count">{count}</span></h2>
      {total === 0 && <p className="floor-supervision-empty">{empty}</p>}
      {visibleRows.length > 0 && (
        <ul className="floor-supervision-cards">
          {visibleRows.map(row => "card" in row
            ? <Card key={`card:${row.key}`} card={row.card} compact onOpenInspector={onOpenInspector} />
            : (
              <li key={row.key}>
                <details className="floor-supervision-group">
                  <summary className="floor-supervision-card">
                    <strong className="floor-supervision-title" title={row.title}>{row.title}</strong>
                    <span className="floor-supervision-group-summary">{row.summary}</span>
                  </summary>
                  <ul className="floor-supervision-cards">
                    {row.cards.map(card => <Card key={card.key} card={card} onOpenInspector={onOpenInspector} />)}
                  </ul>
                </details>
              </li>
            ))}
        </ul>
      )}
      {hidden > 0 && (
        <button type="button" className="floor-btn floor-supervision-more" aria-expanded={open}
          aria-label={open ? `Show fewer ${label.toLowerCase()} rows` : `${hidden} more ${label.toLowerCase()} rows`}
          onClick={() => setExpanded(!open)}>
          {open ? "Show fewer" : `${hidden} more`}
        </button>
      )}
    </section>
  );
}

export function FloorSupervisionView({ data, promises, onOpenInspector }: FloorSupervisionViewProps) {
  const columns = useMemo(() => bands.map(({ state }) => groupSupervisionRows(data[state], promises ?? [])), [data, promises]);
  return (
    <div className="floor-supervision" data-testid="floor-supervision">
      <div className="floor-supervision-bands">
        {bands.map((band, index) => (
          <Band key={band.state} band={band} rows={columns[index]} count={data[band.state].length} onOpenInspector={onOpenInspector} />
        ))}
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
