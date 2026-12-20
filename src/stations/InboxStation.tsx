import { useMemo, useState, type FormEvent } from "react";
import { bustUrl } from "../boringBusts";
import { sendInboxCardClient, triageInbox, useInboxCards } from "../IdeaInbox";
import type { InboxCard } from "../types";
import { useTheme } from "../useBotFace";
import { useStationProject } from "./project";
import "./inbox.css";

type ItemKind = "Proposal" | "Idea";
type FilterKind = "all" | "proposal" | "idea" | "parked";

interface ProposalDetail {
  today: string[];
  proposed: string[];
  assumptions: string[];
  dissents: { id: string; name: string; text: string }[];
  changedIndex?: number;
}

interface InboxItem {
  id: string;
  lane: string;
  kind: ItemKind;
  title: string;
  age: string;
  body?: string;
  proposal?: ProposalDetail;
  parked: boolean;
  approved: boolean;
  sentToLane?: string;
  liveCard?: InboxCard;
}

const FALLBACK_ITEMS: InboxItem[] = [
  {
    id: "p1",
    lane: "@ui",
    kind: "Proposal",
    title: "Stations open full-width by default",
    age: "2h",
    parked: false,
    approved: false,
    proposal: {
      today: [
        "Stations take over the middle area.",
        "Needs you and Overlord stay visible.",
        "Blueprint gets about 516 px at 1280 wide.",
      ],
      proposed: [
        "Stations open full-width.",
        "Needs you and Overlord fold into badges on the right.",
        "Blueprint gets about 1,140 px at 1280 wide.",
      ],
      assumptions: [
        "You mostly open one station at a time.",
        "Badges with counts are enough to notice new needs.",
      ],
      dissents: [
        {
          id: "lin19",
          name: "Lin19",
          text: "Agrees for Blueprint, not for Storybook: the review queue wants Overlord in view.",
        },
      ],
      changedIndex: 1,
    },
  },
  {
    id: "p2",
    lane: "@tune",
    kind: "Proposal",
    title: "Coin rate scales with lap number",
    age: "1d",
    parked: false,
    approved: false,
    proposal: {
      today: ["Every lap pays 6 coins."],
      proposed: ["Lap 1 pays 4, lap 2 pays 6, lap 3 pays 9."],
      assumptions: ["Players finish 3 laps 80% of the time."],
      dissents: [
        {
          id: "tally",
          name: "Tally",
          text: "Pushes coin income past 10 a minute on lap 3.",
        },
      ],
    },
  },
  {
    id: "i1",
    lane: "@story",
    kind: "Idea",
    title: "Marsh King gets a redemption lap",
    age: "3d",
    parked: false,
    approved: false,
  },
  {
    id: "i2",
    lane: "@art",
    kind: "Idea",
    title: "Night track with firefly lights",
    age: "5d",
    parked: false,
    approved: false,
  },
  {
    id: "i3",
    lane: "@core",
    kind: "Idea",
    title: "Blueprint auto-wires obvious Back buttons",
    age: "6d",
    parked: false,
    approved: false,
  },
  {
    id: "i4",
    lane: "@audio",
    kind: "Idea",
    title: "Engine pitch follows drift angle",
    age: "1w",
    parked: false,
    approved: false,
  },
];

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
  const theme = useTheme();

  const teamLiveCards = useMemo(() => {
    if (!view) return [];
    return liveCards.filter(
      (c) =>
        c.teamId.toLowerCase() === view.team.id.toLowerCase() &&
        c.status !== "archived" &&
        c.status !== "rejected",
    );
  }, [view, liveCards]);

  const useLive = Boolean(view && teamLiveCards.length > 0);

  const [selectedId, setSelectedId] = useState<string>("p1");
  const [filter, setFilter] = useState<FilterKind>("all");
  const [query, setQuery] = useState<string>("");
  const [parkedMap, setParkedMap] = useState<Record<string, boolean>>({});
  const [archivedMap, setArchivedMap] = useState<Record<string, boolean>>({});
  const [approvedMap, setApprovedMap] = useState<Record<string, boolean>>({});
  const [sentMap, setSentMap] = useState<Record<string, string>>({});
  const [commentsMap, setCommentsMap] = useState<Record<string, string[]>>({});
  const [draftComment, setDraftComment] = useState<string>("");
  const [notice, setNotice] = useState<string>("");

  const allItems = useMemo<InboxItem[]>(() => {
    const base = useLive ? teamLiveCards.map(mapLiveCard) : FALLBACK_ITEMS;
    return base
      .filter((item) => !archivedMap[item.id])
      .map((item) => ({
        ...item,
        parked: parkedMap[item.id] ?? item.parked,
        approved: approvedMap[item.id] ?? item.approved,
        sentToLane: sentMap[item.id] ?? item.sentToLane,
      }));
  }, [useLive, teamLiveCards, archivedMap, parkedMap, approvedMap, sentMap]);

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

  const proposalCount = allItems.filter((i) => i.kind === "Proposal").length;
  const ideaCount = allItems.filter((i) => i.kind === "Idea").length;
  const parkedCount = allItems.filter((i) => i.parked).length;

  const handleApprove = async (item: InboxItem) => {
    setApprovedMap((prev) => ({ ...prev, [item.id]: true }));
    setNotice("Build approved. It goes to the lane as a Promise.");
    if (item.liveCard) {
      try {
        await triageInbox({ action: "update", cardId: item.id, patch: { status: "accepted" } });
      } catch {
        /* keep optimistic local state */
      }
    }
  };

  const handleSendToLane = async (item: InboxItem) => {
    setParkedMap((prev) => ({ ...prev, [item.id]: false }));
    setSentMap((prev) => ({ ...prev, [item.id]: item.lane }));
    setNotice(`Sent to ${item.lane}.`);
    if (item.liveCard) {
      try {
        await sendInboxCardClient({ cardId: item.id });
      } catch {
        /* keep optimistic local state */
      }
    }
  };

  const handlePark = async (item: InboxItem) => {
    const nextParked = !item.parked;
    setParkedMap((prev) => ({ ...prev, [item.id]: nextParked }));
    setNotice(nextParked ? "Parked. It stays here without a nudge." : "Unparked.");
    if (item.liveCard) {
      try {
        await triageInbox({
          action: "update",
          cardId: item.id,
          patch: { parkedAt: nextParked ? new Date().toISOString() : undefined },
        });
      } catch {
        /* keep optimistic local state */
      }
    }
  };

  const handleArchive = async (item: InboxItem) => {
    setArchivedMap((prev) => ({ ...prev, [item.id]: true }));
    setNotice("Archived.");
    if (item.liveCard) {
      try {
        await triageInbox({ action: "archive", cardId: item.id });
      } catch {
        /* keep optimistic local state */
      }
    }
  };

  const handleCommentSubmit = (e: FormEvent) => {
    e.preventDefault();
    const text = draftComment.trim();
    if (!text || !selected) return;
    setCommentsMap((prev) => ({
      ...prev,
      [selected.id]: [...(prev[selected.id] ?? []), text],
    }));
    setDraftComment("");
    setNotice("Comment added.");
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
            <span>Waiting · across lanes</span>
            {visibleItems.length !== allItems.length && (
              <span className="ib-xs ib-dim" style={{ marginLeft: "auto" }}>
                {visibleItems.length} of {allItems.length}
              </span>
            )}
          </div>
          <div className="ib-bb ib-scr">
            {visibleItems.length === 0 ? (
              <div className="ib-empty">No matching items.</div>
            ) : (
              visibleItems.map((item) => {
                const isSelected = selected?.id === item.id;
                const hasChanged = item.proposal?.changedIndex !== undefined && !item.approved;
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
                    {item.kind === "Proposal" && !hasChanged && !item.approved && (
                      <span className="ib-chip c-prop">proposal</span>
                    )}
                    {item.parked && <span className="ib-chip c-queued">parked</span>}
                    {hasChanged && <span className="ib-chip c-wait">changed</span>}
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
                {selected.proposal ? (
                  <>
                    <div className="ib-tdf">
                      <div>
                        <span className="ib-lab">
                          <span>Today</span>
                        </span>
                        {selected.proposal.today.map((line, i) => (
                          <span key={i}>{line}</span>
                        ))}
                      </div>
                      <div>
                        <span className="ib-lab">
                          <span>Proposed</span>
                        </span>
                        {selected.proposal.proposed.map((line, i) => (
                          <span
                            key={i}
                            className={selected.proposal?.changedIndex === i ? "ib-chg" : undefined}
                          >
                            {line}
                          </span>
                        ))}
                        {selected.proposal.changedIndex !== undefined && (
                          <span className="ib-xs ib-camber">
                            Highlighted: changed since you last read
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="ib-lab">
                      <span>Assumptions</span>
                    </div>
                    {selected.proposal.assumptions.map((a, i) => (
                      <div key={i} className="ib-sm ib-tx2">
                        • {a}
                      </div>
                    ))}

                    <div className="ib-lab">
                      <span>Dissents</span>
                    </div>
                    {selected.proposal.dissents.map((d) => (
                      <div key={d.id} className="ib-rw ib-sm">
                        <span className="ib-av" aria-hidden="true">
                          <img src={bustUrl("worker", theme)} alt="" />
                        </span>
                        <b>{d.name}</b>
                        <span className="ib-tx2">{d.text}</span>
                      </div>
                    ))}
                  </>
                ) : (
                  <div className="ib-sm ib-tx2">
                    {selected.body
                      ? selected.body
                      : `Parked idea from the ${selected.lane} lane. Send it to a lane to turn it into a Promise, or archive it.`}
                  </div>
                )}

                {(commentsMap[selected.id] ?? []).map((comment, idx) => (
                  <div key={idx} className="ib-msg o">
                    {comment}
                    <time>You</time>
                  </div>
                ))}
              </div>

              <div className="ib-acts">
                {selected.proposal && (
                  <button
                    type="button"
                    className="ib-btn sm primary"
                    onClick={() => void handleApprove(selected)}
                  >
                    {selected.approved ? "Approved ✓" : "Approve the build"}
                  </button>
                )}
                <button
                  type="button"
                  className="ib-btn sm go"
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
                {notice && <span className="ib-notice">{notice}</span>}
              </div>

              <form className="ib-chatrow" onSubmit={handleCommentSubmit} autoComplete="off">
                <input
                  className="ib-in"
                  placeholder="Comment"
                  aria-label="Comment"
                  value={draftComment}
                  onChange={(e) => setDraftComment(e.target.value)}
                />
                <button type="submit" className="ib-btn sm">
                  Comment
                </button>
              </form>
            </>
          ) : (
            <div className="ib-empty">Inbox is empty.</div>
          )}
        </div>
      </div>
    </div>
  );
}
