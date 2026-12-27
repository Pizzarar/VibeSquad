// Conference B2: "Ask a second model" (docs/PLAN_CONFERENCE_ASK2_1213.md). Owner picks a guest seat, edits the question, ticks the
// thread messages that go in the packet, watches the char/token meter, and sends. The server (council-ask.mjs) is the authority
// on who may run; this modal only mirrors its limits so a refusal is explained before the wait.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePhoneBackLayer } from "./phoneBack";
import { createPortal } from "react-dom";
import "./CouncilAsk.css";
import {
  COUNCIL_ASK_EVENT, buildPacket, contextMessages, fetchCouncilSeats, lastOwnerMessage, packetMeter, postCouncilAsk, sendBlocker, hasWebSearch, WEB_SEARCH_LABEL,
  type ContextMsg, type CouncilAsk, type CouncilSeatsReply,
} from "./councilAsk";
import { demoTimeline } from "./demo";
import { DEMO } from "./demoFlag";
import { getDraft, setDraft } from "./drafts";
import { openOneChat } from "./openOneChat";
import { oneChatFoldOn } from "./oneChatPrefill";
import { councilRiffBot, parseOneChatVerb, registerVerbUi } from "./oneChatVerbs";
import { getPaseoState } from "./paseo";
import { oneChatOnScreen } from "./paletteOneChat";
import { focusOneChat } from "./prefillOverlordChat";
import { runnerHandle } from "./runnerBridge";
import { watchSeats } from "./seatWatch";
import { stripBootPreamble } from "./Timeline";
import { coalesceReplies } from "./timelineFilter";

const seatKey = (s: { provider: string; model: string }) => `${s.provider}/${s.model}`;
const clip = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Default packet: the last owner message and the RiffBot reply before it (a riff's last exchange). */
const lastExchange = (messages: ContextMsg[]) => new Set(messages.slice(-3).map((m) => m.id));

type ModalProps = {
  agentId: string;
  laneLabel: string;
  /** null = still loading. */
  messages: ContextMsg[] | null;
  /** The question typed as `/council <question>` in One Chat: shown, not editable here. Without it the modal has its own box. */
  asked?: string;
  /** `ask` is set when it went out (its status may be timeout or error); a cancel passes nothing. */
  onClose: (ask?: CouncilAsk) => void;
};

export function CouncilAskModal({ agentId, laneLabel, messages: loadedMessages, asked, onClose }: ModalProps) {
  const messages = useMemo(() => loadedMessages ?? [], [loadedMessages]);
  const loading = !loadedMessages;
  const [reply, setReply] = useState<CouncilSeatsReply | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [seatSel, setSeatSel] = useState<string | null>(null);
  const [question, setQuestion] = useState(() => asked ?? lastOwnerMessage(messages));
  const [picked, setPicked] = useState<Set<string>>(() => lastExchange(messages));
  const questionEdited = useRef(false);
  const wasLoading = useRef(loading);
  useLayoutEffect(() => {
    if (!wasLoading.current || loading) return;
    wasLoading.current = false;
    setPicked(lastExchange(messages));
    if (asked === undefined && !questionEdited.current) setQuestion((cur) => cur || lastOwnerMessage(messages));
  }, [loading, messages, asked]);
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => { if (asked !== undefined) dialog.current?.focus({ preventScroll: true }); }, [asked]);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  usePhoneBackLayer(true, () => {
    if (busyRef.current) return false;
    onClose();
  });
  const [sendErr, setSendErr] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  // idea-2923 round 4 M1: re-fetch while a seat's availability check is pending; Send stays held on a pending seat.
  useEffect(() => watchSeats((signal) => fetchCouncilSeats(signal), {
    onReply: (r) => {
      setReply(r);
      setLoadErr(null);
      setSeatSel((cur) => cur ?? (r.seats.find((s) => s.available) ? seatKey(r.seats.find((s) => s.available)!) : null));
    },
    onError: (e) => setLoadErr(e instanceof Error ? e.message : String(e)),
    onGiveUp: () => setLoadErr("Some guest seats are still being checked: close and reopen to retry"),
  }), []);

  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) { e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", esc, true);
    return () => window.removeEventListener("keydown", esc, true);
  }, [busy, onClose]);

  const limits = reply?.limits ?? { maxPacketChars: 16_000, maxOutputChars: 2_500, maxQuestionChars: 2_000 };
  const seat = reply?.seats.find((s) => seatKey(s) === seatSel) ?? null;
  // From One Chat the question can stand alone: with nothing ticked, it is the whole packet (the server needs one).
  const packet = useMemo(() => buildPacket(messages, picked) || (asked ? buildPacket([{ id: "q", who: "owner", text: asked }], new Set(["q"])) : ""), [messages, picked, asked]);
  const meter = packetMeter(packet, limits);
  const blocker = loading ? "Loading RiffBot's messages…" : reply ? sendBlocker({ seat, packet, question, limits, busy }) : "Loading guest seats…";

  const toggle = (id: string) => setPicked((cur) => { const n = new Set(cur); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const send = async () => {
    if (!seat || blocker) return;
    setBusy(true);
    setSendErr(null);
    const r = await postCouncilAsk({ agentId, guest: { provider: seat.provider, model: seat.model }, packet, question: question.trim(), lane: laneLabel });
    if (!mounted.current) {
      if (r.ask) window.dispatchEvent(new CustomEvent(COUNCIL_ASK_EVENT, { detail: { agentId, ask: r.ask } }));
      return;
    }
    setBusy(false);
    if (r.ask) {
      // timeout / error also return a record: the thread shows it as a card ("no answer (timed out)" / the error).
      window.dispatchEvent(new CustomEvent(COUNCIL_ASK_EVENT, { detail: { agentId, ask: r.ask } }));
      onClose(r.ask);
    } else {
      setSendErr(r.error ?? "The ask failed");
    }
  };

  return (
    <div className="modal-back" onMouseDown={() => !busy && onClose()}>
      <div ref={dialog} tabIndex={-1} className="modal council-ask-modal" data-testid="council-ask-modal" role="dialog" aria-modal="true" aria-labelledby="council-ask-title" onMouseDown={(e) => e.stopPropagation()}>
        <div className="council-head">
          <h3 id="council-ask-title" style={{ margin: 0 }}>Ask a second model</h3>
          <span className="chip council-lane-chip" data-testid="council-lane-chip" title="The lane this ask belongs to">{laneLabel}</span>
        </div>
        <div className="muted small council-sub">One read-only answer from a guest model, shown in {asked === undefined ? "this thread" : "RiffBot's chat"}. The guest can't take actions. RiffBot sees the answer as untrusted text.</div>

        <div className="council-body">
          <section aria-label="Guest">
            <div className="council-k">Guest</div>
            {!reply && !loadErr && <div className="muted small" data-testid="council-seats-loading">Loading guest seats…</div>}
            {loadErr && <div role="alert" className="council-err" data-testid="council-seats-error">{loadErr}</div>}
            <div className="council-seats" role="radiogroup" aria-label="Guest model">
              {reply?.seats.map((s) => {
                const on = seatKey(s) === seatSel;
                return (
                  <button
                    key={seatKey(s)}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    disabled={(!s.available && !s.pending) || busy}
                    className={`council-seat${on ? " on" : ""}${s.available ? "" : " off"}`}
                    data-testid="council-seat"
                    data-provider={s.provider}
                    data-model={s.model}
                    data-available={s.available ? "true" : "false"}
                    data-pending={s.pending ? "true" : undefined}
                    title={s.available ? `${s.label} (${s.provider})` : s.pending ? `${s.label}: checking…` : `${s.label}: ${s.reason ?? "unavailable"}`}
                    onClick={() => setSeatSel(seatKey(s))}
                  >
                    <span className="council-seat-name">{s.label}</span>
                    <span className="council-seat-meta">{hasWebSearch(s.toolsAllowed) ? WEB_SEARCH_LABEL : s.toolsAllowed?.includes("read_file") ? "Read-only (ask mode)" : "No tools"}</span>
                    <span className="council-seat-meta">{s.available ? (s.almostUsedUp ? <span data-testid="council-seat-almost-used-up">almost used up</span> : s.provider) : s.pending ? <span data-testid="council-seat-reason" role="status">Checking…</span> : <span data-testid="council-seat-reason">{s.reason ?? "unavailable"}</span>}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {asked !== undefined ? <section aria-label="Question">
            <div className="council-k">Question <span className="muted">(cancel to edit it in One Chat)</span></div>
            <p className="council-asked" data-testid="council-asked">{asked}</p>
          </section> : <section aria-label="Question">
            <label className="council-k" htmlFor="council-question">Question</label>
            <textarea
              id="council-question"
              className="council-question"
              data-testid="council-question"
              rows={3}
              value={question}
              disabled={busy}
              onChange={(e) => { questionEdited.current = true; setQuestion(e.target.value); }}
            />
            <div className={`council-count${question.length > limits.maxQuestionChars ? " over" : ""}`}>{question.length.toLocaleString()} / {limits.maxQuestionChars.toLocaleString()} chars</div>
          </section>}

          <section aria-label="Context">
            <div className="council-k">Context from {asked === undefined ? "this thread" : "RiffBot's chat"} <span className="muted">(only ticked messages are sent)</span></div>
            {messages.length === 0 && <div className="muted small">{loading ? "Loading messages…" : asked === undefined ? "No messages yet in this thread." : "No messages to add. Only the question is sent."}</div>}
            <ul className="council-msgs" data-testid="council-msgs">
              {messages.map((m) => (
                <li key={m.id}>
                  <label className="council-msg">
                    <input type="checkbox" data-testid="council-msg-check" checked={picked.has(m.id)} disabled={busy} onChange={() => toggle(m.id)} />
                    <span className="council-msg-who">{m.who === "owner" ? "You" : "RiffBot"}</span>
                    <span className="council-msg-text">{clip(m.text)}</span>
                    <span className="council-msg-n">{m.text.length.toLocaleString()}</span>
                  </label>
                </li>
              ))}
            </ul>
          </section>

          {busy && <div className="council-busy" data-testid="council-busy" role="status"><span className="council-spin" aria-hidden="true" />Asking {seat?.label ?? "the guest"}… this can take up to 90 seconds.</div>}
          {sendErr && <div role="alert" className="council-err" data-testid="council-send-error">{sendErr}</div>}
        </div>

        <div className={`council-meter${meter.over ? " over" : ""}`} data-testid="council-meter" data-over={meter.over ? "true" : "false"} role="status">
          <div className="council-meter-bar" aria-hidden="true"><i style={{ width: `${meter.pct}%` }} /></div>
          <span data-testid="council-meter-text">
            {meter.chars.toLocaleString()} / {meter.cap.toLocaleString()} chars · ~{meter.tokens.toLocaleString()} / ~{meter.capTokens.toLocaleString()} tokens{meter.over ? " · over the cap" : ""}
          </span>
        </div>

        <div className="council-foot">
          {blocker && !busy && reply && <span className="muted small council-why" data-testid="council-blocker">{blocker}</span>}
          <span style={{ flex: 1 }} />
          <button type="button" className="btn ghost" data-testid="council-cancel" disabled={busy} onClick={() => onClose()}>Cancel</button>
          <button type="button" className="btn" data-testid="council-send" disabled={!!blocker} onClick={() => void send()}>{busy ? "Asking…" : "Ask guest"}</button>
        </div>
      </div>
    </div>
  );
}

// ── One Chat fold F8 (idea-3240, flag vs.onechat.fold.f8, default ON): the question is typed as `/council <question>` ──

/** A snapshot of RiffBot's recent messages: read once, so what the owner ticks cannot shift under them. */
export async function riffBotMessages(agentId: string): Promise<ContextMsg[]> {
  const entries = DEMO ? demoTimeline(agentId)
    : coalesceReplies((await runnerHandle(agentId).timeline.refetch({ limit: 60 })).entries as Parameters<typeof coalesceReplies>[0]);
  return contextMessages(entries, stripBootPreamble);
}

type VerbAsk = { agentId: string; question: string; messages: ContextMsg[] | null; close: (ask?: CouncilAsk) => void };

/** Mounted with the One Chat composer: answers `/council` with the guest picker. A cancel puts the typed line back. */
export function CouncilVerbHost() {
  const [open, setOpen] = useState<VerbAsk | null>(null);
  useEffect(() => {
    if (!oneChatFoldOn("f8")) return;
    let cancel: (() => void) | null = null;
    const off = registerVerbUi("council", async (question, ctx) => {
      const agentId = councilRiffBot(question, ctx.teamId).id;
      const ask = await new Promise<CouncilAsk | undefined>((resolve) => {
        const close = (sent?: CouncilAsk) => { cancel = null; setOpen(null); resolve(sent); };
        cancel = close;
        setOpen({ agentId, question, messages: null, close });
        const show = (messages: ContextMsg[]) => setOpen((cur) => (cur?.close === close ? { ...cur, messages } : cur));
        riffBotMessages(agentId).then(show, () => show([]));
      });
      focusOneChat();
      if (!ask) return "keep";
      if (ask.status === "ok") ctx.note(`${ask.guest.label} answered "${question}". Read it in RiffBot's chat.`);
      else ctx.note(`${ask.guest.label} ${ask.status === "timeout" ? "did not answer in time" : ask.quotaExhausted ? "usage limit reached" : `failed: ${ask.error || "the ask failed"}`}. You asked: ${question}`, "err");
    });
    return () => { off(); cancel?.(); };
  }, []);
  // Out of the chat column, which clips and stacks below the rest of the cockpit.
  return open && createPortal(
    <CouncilAskModal agentId={open.agentId} laneLabel="RiffBot" messages={open.messages} asked={open.question} onClose={open.close} />, document.body);
}

/** "Ask a second model" with One Chat on screen: start `/council ` there. False = no One Chat for this project, so open the dialog itself. */
export async function draftCouncilVerb(teamId: string): Promise<boolean> {
  if (!oneChatFoldOn("f8") || !oneChatFoldOn("f0") || !oneChatOnScreen()) return false;
  const targetId = await openOneChat();
  // Another project's chat (the hub's, when this one has no Overlord) would ask that project's RiffBot.
  if (!targetId || getPaseoState().agents.get(targetId)?.labels?.team !== teamId) return false;
  const key = `${targetId}:draft`;
  const draft = getDraft(key);
  // A verb only runs at the start of the message, so text already in the box becomes the question.
  if (parseOneChatVerb(draft)?.verb !== "council") setDraft(key, `/council ${draft.trimStart()}`);
  focusOneChat(targetId);
  return true;
}
