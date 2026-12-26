import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { clearFocusedInboxCard, sendInboxCardClient, triageInbox, useFocusedInboxCard, useInboxCards } from "../IdeaInbox";
import { useDeviceRole, useLocalReadOnly } from "../userName";
import type { InboxCard } from "../types";
import { useStationProject } from "./project";
import "./inbox.css";

type ItemKind = "Proposal" | "Idea";
type FilterKind = "all" | "proposal" | "idea" | "parked";

interface InboxItem {
  id: string;
  lane: string;
  kind: ItemKind;
  title: string;
  age: string;
  body?: string;
  parked: boolean;
  approved: boolean;
  sentToLane?: string;
  liveCard?: InboxCard;
}

interface NoticeState {
  text: string;
  isError?: boolean;
}

function rollbackKey<T>(
  setter: Dispatch<SetStateAction<Record<string, T>>>,
  key: string,
  prevHad: boolean,
  prevVal: T,
) {
  setter((prev) => {
    const next = { ...prev };
    if (prevHad) next[key] = prevVal;
    else delete next[key];
    return next;
  });
}

function formatAge(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "now";
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

function mapLiveCard(card: InboxCard): InboxItem {
  const lane = card.laneId.startsWith("@") ? card.laneId : `@${card.laneId}`;
  const isProposal = card.cardType === "owner-confirm";
  return {
    id: card.id,
    lane,
    kind: isProposal ? "Proposal" : "Idea",
    title: card.title || card.text.slice(0, 60),
    age: formatAge(card.createdAt),
    body: card.text,
    parked: Boolean(card.parkedAt),
    approved: card.status === "accepted",
    sentToLane: card.deliveredLane ?? undefined,
    liveCard: card,
  };
}

export function InboxStationBody({ project }: { project: string; screenId?: string; artifactId?: string }) {
  const view = useStationProject(project);
  const liveCards = useInboxCards();

  const teamLiveCards = useMemo(() => {
    if (!view) return [];
    return liveCards.filter(
      (c) =>
        c.teamId.toLowerCase() === view.team.id.toLowerCase() &&
        c.status !== "archived" &&
        c.status !== "rejected",
    );
  }, [view, liveCards]);

  const [selectedId, setSelectedId] = useState<string>();
  const [filter, setFilter] = useState<FilterKind>("all");
  const [query, setQuery] = useState<string>("");
  const [parkedMap, setParkedMap] = useState<Record<string, boolean>>({});
  const [archivedMap, setArchivedMap] = useState<Record<string, boolean>>({});
  const [approvedMap, setApprovedMap] = useState<Record<string, boolean>>({});
  const [sentMap, setSentMap] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<NoticeState | null>(null);

  const allItems = useMemo<InboxItem[]>(() => {
    return teamLiveCards.map(mapLiveCard)
      .filter((item) => !archivedMap[item.id])
      .map((item) => ({
        ...item,
        parked: parkedMap[item.id] ?? item.parked,
        approved: approvedMap[item.id] ?? item.approved,
        sentToLane: sentMap[item.id] ?? item.sentToLane,
      }));
  }, [teamLiveCards, archivedMap, parkedMap, approvedMap, sentMap]);

  const visibleItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allItems.filter((item) => {
      if (filter === "proposal" && item.kind !== "Proposal") return false;
      if (filter === "idea" && item.kind !== "Idea") return false;
      if (filter === "parked" && !item.parked) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.lane.toLowerCase().includes(q) ||
        (item.body ?? "").toLowerCase().includes(q)
      );
    });
  }, [allItems, filter, query]);

  const selected = useMemo(() => {
    return visibleItems.find((item) => item.id === selectedId) ?? visibleItems[0] ?? null;
  }, [visibleItems, selectedId]);

  // "Open in Inbox" on an idea shows that idea here.
  const focusedCard = useFocusedInboxCard();
  useEffect(() => {
    if (!focusedCard || !allItems.some((item) => item.id === focusedCard)) return;
    setQuery("");
    setFilter("all");
    setSelectedId(focusedCard);
    clearFocusedInboxCard();
  }, [focusedCard, allItems]);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const canAct = role === "owner" && !readOnly;

  const proposalCount = allItems.filter((i) => i.kind === "Proposal").length;
  const ideaCount = allItems.filter((i) => i.kind === "Idea").length;
  const parkedCount = allItems.filter((i) => i.parked).length;

  const handleApprove = async (item: InboxItem) => {
    if (item.approved) return;
    const prevHad = item.id in approvedMap;
    const prevVal = approvedMap[item.id];
    setApprovedMap((prev) => ({ ...prev, [item.id]: true }));
    setNotice({ text: "Build approved. It goes to the lane as a Promise." });
    if (item.liveCard) {
      try {
        await triageInbox({ action: "update", cardId: item.id, patch: { status: "accepted" } });
      } catch (err) {
        rollbackKey(setApprovedMap, item.id, prevHad, prevVal);
        setNotice({
          text: `Failed to approve: ${err instanceof Error ? err.message : "request failed"}`,
          isError: true,
        });
      }
    }
  };

  const handleSendToLane = async (item: InboxItem) => {
    if (item.sentToLane) return;
    const prevParkedHad = item.id in parkedMap;
    const prevParkedVal = parkedMap[item.id];
    const prevSentHad = item.id in sentMap;
    const prevSentVal = sentMap[item.id];
    setParkedMap((prev) => ({ ...prev, [item.id]: false }));
    setSentMap((prev) => ({ ...prev, [item.id]: item.lane }));
    setNotice({ text: `Sent to ${item.lane}.` });
    if (item.liveCard) {
      try {
        await sendInboxCardClient({ cardId: item.id });
      } catch (err) {
        rollbackKey(setParkedMap, item.id, prevParkedHad, prevParkedVal);
        rollbackKey(setSentMap, item.id, prevSentHad, prevSentVal);
        setNotice({
          text: `Failed to send to ${item.lane}: ${err instanceof Error ? err.message : "request failed"}`,
          isError: true,
        });
      }
    }
  };

  const handlePark = async (item: InboxItem) => {
    const nextParked = !item.parked;
    const prevHad = item.id in parkedMap;
    const prevVal = parkedMap[item.id];
    setParkedMap((prev) => ({ ...prev, [item.id]: nextParked }));
    setNotice({ text: nextParked ? "Parked. It stays here without a nudge." : "Unparked." });
    if (item.liveCard) {
      try {
        await triageInbox({
          action: "update",
          cardId: item.id,
          // The server stamps a park itself. Unpark clears the stamp only: "accepted" would also approve the item.
          patch: nextParked ? { status: "parked" } : { status: "parked", parkedAt: null },
        });
      } catch (err) {
        rollbackKey(setParkedMap, item.id, prevHad, prevVal);
        setNotice({
          text: `Failed to ${nextParked ? "park" : "unpark"}: ${err instanceof Error ? err.message : "request failed"}`,
          isError: true,
        });
      }
    }
  };

  const handleArchive = async (item: InboxItem) => {
    const prevHad = item.id in archivedMap;
    const prevVal = archivedMap[item.id];
    setArchivedMap((prev) => ({ ...prev, [item.id]: true }));
    setNotice({ text: "Archived." });
    if (item.liveCard) {
      try {
        await triageInbox({ action: "archive", cardId: item.id });
      } catch (err) {
        rollbackKey(setArchivedMap, item.id, prevHad, prevVal);
        setNotice({
          text: `Failed to archive: ${err instanceof Error ? err.message : "request failed"}`,
          isError: true,
        });
      }
    }
  };

  return (
    <div className="ib-root" data-testid="station-inbox-body">
      <div className="ib-bar">
        <div className="ib-bar-counts">
          <span className="ib-chip c-wait">{proposalCount} proposals</span>
          <span className="ib-chip c-queued">{ideaCount} ideas</span>
          {parkedCount > 0 && <span className="ib-chip c-queued">{parkedCount} parked</span>}
        </div>
        <div className="ib-bar-filters">
          {(
            [
              ["all", "All"],
              ["proposal", "Proposals"],
              ["idea", "Ideas"],
              ["parked", "Parked"],
            ] as [FilterKind, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`ib-filter-pill${filter === key ? " on" : ""}`}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
          <input
            type="search"
            className="ib-search"
            placeholder="Filter by @lane or title..."
            aria-label="Filter inbox items"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      <div className="ibg">
        <div className="ib-box">
          <div className="ib-bh">
            <span>Waiting</span>
            {visibleItems.length !== allItems.length && (
              <span className="ib-xs ib-dim" style={{ marginLeft: "auto" }}>
                {visibleItems.length} of {allItems.length}
              </span>
            )}
          </div>
          <div className="ib-bb ib-scr">
            {visibleItems.length === 0 ? (
              <div className="ib-empty">
                {allItems.length === 0 ? "No items in inbox." : "No matching items."}
              </div>
            ) : (
              visibleItems.map((item) => {
                const isSelected = selected?.id === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`ib-item${isSelected ? " on" : ""}`}
                    aria-pressed={isSelected}
                    onClick={() => setSelectedId(item.id)}
                  >
                    <span className="ib-kind">{item.lane}</span>
                    <span className="ib-ell ib-sm" style={{ flex: 1 }}>
                      {item.title}
                    </span>
                    {item.kind === "Proposal" && !item.approved && (
                      <span className="ib-chip c-prop">proposal</span>
                    )}
                    {item.parked && <span className="ib-chip c-queued">parked</span>}
                    {item.approved && <span className="ib-chip c-landed">approved</span>}
                    <span className="ib-xs ib-dim">{item.age}</span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="ib-box">
          {selected ? (
            <>
              <div className="ib-bh">
                <span className="ib-ell">{selected.title}</span>
                <span className="ib-kind">
                  {selected.kind} · {selected.lane}
                </span>
                {selected.approved && <span className="ib-chip c-landed">Approved</span>}
                {selected.parked && <span className="ib-chip c-queued">Parked</span>}
              </div>

              <div className="ib-bb ib-scr">
                <div className="ib-sm ib-tx2">{selected.body || "No details provided."}</div>
              </div>

              {canAct && <div className="ib-acts">
                {selected.kind === "Proposal" && (
                  <button
                    type="button"
                    className="ib-btn sm primary"
                    disabled={selected.approved}
                    onClick={() => void handleApprove(selected)}
                  >
                    {selected.approved ? "Approved ✓" : "Approve the build"}
                  </button>
                )}
                <button
                  type="button"
                  className="ib-btn sm go"
                  disabled={!!selected.sentToLane}
                  onClick={() => void handleSendToLane(selected)}
                >
                  {selected.sentToLane ? `Sent to ${selected.sentToLane}` : "Send to lane"}
                </button>
                <button
                  type="button"
                  className="ib-btn sm"
                  onClick={() => void handlePark(selected)}
                >
                  {selected.parked ? "Unpark" : "Park"}
                </button>
                <button
                  type="button"
                  className="ib-btn sm"
                  onClick={() => void handleArchive(selected)}
                >
                  Archive
                </button>
                <span
                  className={`ib-notice${notice?.isError ? " is-error" : ""}`}
                  aria-live="polite"
                >
                  {notice?.text ?? ""}
                </span>
              </div>}
            </>
          ) : (
            <div className="ib-empty">Inbox is empty.</div>
          )}
        </div>
      </div>
    </div>
  );
}
