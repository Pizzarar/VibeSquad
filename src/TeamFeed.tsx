import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { DEMO } from "./demoFlag";
import { demoLog, type FeedEntry } from "./demo";
import type { TeamDef } from "./teams";
import { Ago } from "./ui";
import { getDraft, setDraft as storeDraft, useDraft } from "./drafts";
import { shouldComposerSubmit } from "./IdeaInbox";
import { oneChatFoldOn } from "./oneChatPrefill";
import { getPaseoState } from "./paseo";
import { focusOneChat } from "./prefillOverlordChat";
import { LEGACY_NEEDS_LABEL, LEGACY_USER_TYPE, useUserName } from "./userName";

/** Legacy owner/needs types read as the canonical ones. */
const canonType = (t: string) => (t === LEGACY_USER_TYPE ? "you" : t === LEGACY_NEEDS_LABEL ? "needs-you" : t);

export const LOG_LIMIT = 240;
/** What a person may log from the app (server UI_LOG_TYPES, minus the legacy names). */
export const UI_LOG_TYPES = ["you", "needs-you", "handoff", "metric", "decision"] as const;
export type UiLogType = (typeof UI_LOG_TYPES)[number];
const TYPES = ["you", "done", "decision", "blocker", "needs-you", "handoff", "metric"] as const;

// Lines posted from this app show in an open feed right away, wherever they were typed (the feed itself or /log in One Chat).
const posted = new Set<(team: string, entry: FeedEntry) => void>();
const announce = (team: string, entry: FeedEntry): FeedEntry => {
  posted.forEach((l) => l(team, entry));
  return entry;
};

export async function postLog(team: string, entry: { type: UiLogType; text: string; agent?: string; lane?: string; refs?: string[] }): Promise<FeedEntry> {
  if (DEMO) return announce(team, { ts: new Date().toISOString(), agent: entry.agent ?? "you", lane: entry.lane ?? "", refs: [], ...entry });
  const res = await fetch("/__vibesquad/log", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ team, ...entry }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `log post failed (${res.status})`);
  return announce(team, body as FeedEntry);
}

export async function fetchLog(team: string): Promise<FeedEntry[]> {
  if (DEMO) return demoLog();
  const res = await fetch(`/__vibesquad/log?team=${encodeURIComponent(team)}`);
  if (!res.ok) throw new Error(`log fetch failed (${res.status})`);
  const entries: unknown = await res.json();
  if (!Array.isArray(entries)) throw new Error("Invalid log response: expected an array");
  return entries;
}

// Owner's entries first (pinned), then everything else newest-first.
function ordered(entries: FeedEntry[]): FeedEntry[] {
  const newest = (a: FeedEntry, b: FeedEntry) => b.ts.localeCompare(a.ts);
  const owner = entries.filter((e) => canonType(e.type) === "you").sort(newest).slice(0, 3);
  const pinned = new Set(owner);
  return [...owner, ...entries.filter((e) => !pinned.has(e)).sort(newest)].slice(0, 40);
}

function Ref({ r }: { r: string }) {
  if (/^https?:\/\//.test(r))
    return (
      <a className="feed-ref" href={r} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
        {r.replace(/^https?:\/\/(www\.)?/, "")}
      </a>
    );
  return (
    <button className="feed-ref" title="Copy to clipboard" onClick={() => navigator.clipboard?.writeText(r).catch(() => {})}>
      {r}
    </button>
  );
}

// One Chat fold F10 (idea-3240, docs/PLAN_DESK_ONECHAT_FOLD.md): `/log` in One Chat replaces the feed's own input.
/** The agent One Chat is addressed to, when its composer is on screen and `/log` there writes to this team's log; else null. */
function oneChatFor(teamId: string): string | null {
  const panel = document.getElementById("shell-v2-overlord-chat");
  const id = panel?.querySelector(".composer textarea") && panel.querySelector<HTMLElement>("[data-target-id]")?.dataset.targetId;
  // A project without an Overlord shows the hub's chat, where /log would write to the hub's log.
  return id && getPaseoState().agents.get(id)?.labels?.team === teamId ? id : null;
}
// The chat comes and goes with the layout (drawer, lane chat, window width), outside this component's tree.
function watchOneChat(onChange: () => void): () => void {
  const seen = new MutationObserver(onChange);
  seen.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-target-id"] });
  return () => seen.disconnect();
}

/** Start a `/log` line in One Chat. Text already typed there is left alone. */
function startLog(chatId: string) {
  const key = `${chatId}:draft`;
  if (!getDraft(key).trim()) storeDraft(key, "/log you ");
  focusOneChat(chatId);
}

export const TeamFeed = memo(function TeamFeed({ team }: { team: TeamDef }) {
  const userName = useUserName();
  const [open, setOpen] = useState(true);
  const [entries, setEntries] = useState<FeedEntry[]>([]);
  const [error, setError] = useState("");
  const [draft, setDraft, clearDraft] = useDraft(`feed:${team.id}:draft`);
  const [busy, setBusy] = useState(false);
  const chatId = useSyncExternalStore(watchOneChat, () => oneChatFor(team.id));
  // `/log` itself is part of F0. Text left in the old input keeps it until that text is posted or cleared.
  const foldedTo = !draft && oneChatFoldOn("f10") && oneChatFoldOn("f0") ? chatId : null;

  // Polls return the whole log; only re-render when it actually changed.
  const lastRaw = useRef("");
  const load = useCallback(() => {
    fetchLog(team.id)
      .then((e) => {
        const raw = JSON.stringify(e);
        if (raw !== lastRaw.current) {
          lastRaw.current = raw;
          setEntries(e);
        }
        setError("");
      })
      .catch((e) => setError(String(e)));
  }, [team.id]);

  useEffect(() => {
    lastRaw.current = "";
    load();
    if (DEMO) return;
    // No polling while the tab is hidden; catch up as soon as it is visible again.
    const t = setInterval(() => document.hidden || load(), 10_000);
    const onVisible = () => document.hidden || load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  useEffect(() => {
    const add = (to: string, e: FeedEntry) => {
      if (to === team.id) setEntries((cur) => (cur.some((x) => x.ts === e.ts && x.text === e.text) ? cur : [...cur, e]));
    };
    posted.add(add);
    return () => void posted.delete(add);
  }, [team.id]);

  const over = draft.length > LOG_LIMIT;
  const post = async () => {
    const text = draft.trim();
    if (!text || over) return;
    setBusy(true);
    try {
      await postLog(team.id, { type: "you", text });
      clearDraft();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  // Typing in the composer must not rebuild the entry list.
  const listItems = useMemo(
    () =>
      ordered(entries).map((e, i) => (
        <div key={`${e.ts}-${i}`} className={`feed-entry ${canonType(e.type)}`}>
          <span className={`feed-type ${canonType(e.type)}`}>{canonType(e.type) === "you" ? `★ ${(userName || "you").toUpperCase()}` : canonType(e.type)}</span>
          {e.lane && <span className="lane-tag">{e.lane}</span>}
          <span className="feed-text">
            {e.text}
            {e.refs?.map((r) => <Ref key={r} r={r} />)}
          </span>
          <span className="muted small feed-meta" title={`${e.agent} · ${e.ts}`}>
            {canonType(e.type) === "you" ? "" : `${e.agent.startsWith("★ LEAD · ") ? `★ ${e.agent.slice(9)}` : e.agent} · `}
            <Ago iso={e.ts} /> ago
          </span>
        </div>
      )),
    [entries, userName],
  );
  return (
    <section className="team-feed">
      <button className="cast-toggle feed-toggle" onClick={() => setOpen(!open)}>
        <span>{open ? "▾" : "▸"} TEAM STANDUP FEED</span>
        <span className="cast-summary">
          {TYPES.map((t) => {
            const n = entries.filter((e) => e.type === t).length;
            return (
              n > 0 && (
                <span key={t} className={`feed-type ${t}`}>
                  {t} {n}
                </span>
              )
            );
          })}
        </span>
      </button>
      {open && (
        <>
          <div className="feed-list">
            {error && <div className="stat-alert small">{error}</div>}
            {listItems.length === 0 && !error && <div className="muted small">No log entries yet. Leads write with `vs log`.</div>}
            {listItems}
          </div>
          {foldedTo ? (
            <div className="feed-composer" data-testid="feed-log-hint">
              <span className="muted small" style={{ flex: 1 }}>To add a line, type <code>/log &lt;type&gt; &lt;text&gt;</code> in One Chat.</span>
              <button type="button" className="btn" onClick={() => startLog(foldedTo)}>Open /log</button>
            </div>
          ) : (
            <div className="feed-composer">
              <textarea
                className="inbox-input"
                rows={draft.includes("\n") ? Math.min(3, draft.split(/\r?\n/).length) : 1}
                style={{ flex: 1, background: "var(--navy)", color: "var(--text)", border: "1px solid var(--line)", padding: "5px 8px", font: "inherit", resize: "vertical" }}
                value={draft}
                placeholder="Post as owner (type=you), pinned for leads…"
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (shouldComposerSubmit(e)) {
                    e.preventDefault();
                    void post();
                  }
                }}
              />
              <span className={`feed-count ${over ? "over" : ""}`}>
                {draft.length}/{LOG_LIMIT}
              </span>
              <button className="btn ok" disabled={busy || !draft.trim() || over} onClick={post}>
                Post as owner
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
});
