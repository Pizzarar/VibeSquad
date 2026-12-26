// Storybook V5 (docs/PLAN_STORYBOOK_V2.md): per-trader story column + one play-order list, inside the Quests tab.
// Data is snap.arc from server/storybook/unlocks.mjs; this file only renders it. No Mermaid timeline (apostrophes, tall).
import { useEffect, useMemo, useRef, useState } from "react";
import { cleanTodo, partitionPlayOrder, playItemLabel, type EntityIndex, type SbArc, type SbArcGate, type SbEntity, type SbPlayItem } from "./storybookLogic";
import { AuthorResultBanner, ConfirmRemoveButton, type MarksApi } from "./StorybookMarks";
import { deriveStepId, type AuthorTask } from "./storybookMarksLogic";
import { BreakFixPanel, BreakFixResultBanner, type ResolvedFixState } from "./StorybookBreakFix";
import { breakMatchKey, type BreakLike } from "./storybookBreakFixLogic";

export type ArcProps = {
  arc: SbArc | undefined;
  idx: EntityIndex;
  /** Chip for an entity (the host owns card/hover behaviour). */
  chip: (e: SbEntity, label?: string) => React.ReactNode;
  /** Open a dialogue line's row in Review. */
  openLine: (e: SbEntity) => void;
  /** V6: OK / Redo / Edit on a step title or story line. */
  actions?: (e: SbEntity) => React.ReactNode;
  /** V6: progress + batch marks on an arc card (its step + reaction lines). */
  batch?: (lines: SbEntity[], label: string) => React.ReactNode;
  /** Authoring API on the linked review branch. */
  marks?: MarksApi;
  /** All real breaks (for step/row badges and inline fixing). */
  breaks?: readonly BreakLike[];
  /** Current snapshot commit SHA (sent with break-fix saves to reject stale edits). */
  snapSha?: string;
  /** Draft a code-level break to Overlord chat / lane. */
  onSendToLane?: (b: BreakLike) => void;
};

const KIND_LABEL: Record<string, string> = { map: "Map", reveal: "Reveal", quest_step: "Quest", contract: "Contract" };

export function gateText(g: SbArcGate, idx: EntityIndex): string {
  const nm = (k: string, id?: string | null) => (id ? cleanTodo(idx.get(k, id)?.display ?? id) : "?");
  switch (g.type) {
    case "prev_step": return `after ${nm("quest_step", g.id)}`;
    case "map": return `needs map ${nm("location", g.id)} (#${g.unlock_order})`;
    case "map_order": return `map #${g.unlock_order}`;
    case "key": return `key ${nm("item", g.id)}`;
    case "room": return `room ${nm("room", g.id)}${g.level ? ` lvl ${g.level}` : ""}`;
    case "skill": return `${nm("skill", g.id)}${g.level ? ` lvl ${g.level}` : ""}`;
    case "rep": return `${nm("trader", g.trader)} rep ${g.rep}`;
    case "trader_unlock": return `${nm("trader", g.id)} unlocked (rule not in data)`;
    default: return g.type;
  }
}

function Gates({ gates, idx, chip }: { gates: SbArcGate[]; idx: EntityIndex; chip?: (e: SbEntity, label?: string) => React.ReactNode }) {
  const g = gates.filter((x) => x.type !== "map_order");
  if (!g.length) return null;
  return (
    <span className="sb-arc-gates">
      {g.map((x, i) => {
        const sep = i > 0 ? " · " : "";
        if (chip && x.type === "map" && x.id) {
          const loc = idx.get("location", x.id);
          if (loc) return <span key={`g${i}`} className="sb-arc-gate">{sep}needs map {chip(loc)} (#{x.unlock_order})</span>;
        }
        return <span key={`g${i}`} className="sb-arc-gate">{sep}{gateText(x, idx)}</span>;
      })}
    </span>
  );
}

function StepTask({ e, idx, chip }: { e: SbEntity | null; idx: EntityIndex; chip: (e: SbEntity, label?: string) => React.ReactNode }) {
  const t = e?.data?.task;
  if (!t) return null;
  const item = t.item_id ? idx.get("item", String(t.item_id)) : null;
  const enemy = t.enemy_id ? idx.get("enemy", String(t.enemy_id)) : null;
  const loc = t.location ? idx.get("location", String(t.location)) : null;
  const room = t.room ? idx.get("room", String(t.room)) : null;
  const skill = t.skill ? idx.get("skill", String(t.skill)) : null;
  const verb = [t.type, t.qty ? `×${t.qty}` : ""].filter(Boolean).join(" ").replace(/_/g, " ");
  const hasPrimary = Boolean(t.item_id || t.enemy_id);
  return (
    <span className="sb-arc-task" data-testid="sb-arc-task">
      {verb && <span>{verb}</span>}
      {t.item_id && (item ? chip(item) : <span>{String(t.item_id).replace(/_/g, " ")}</span>)}
      {t.enemy_id && (enemy ? chip(enemy) : <span>{String(t.enemy_id).replace(/_/g, " ")}</span>)}
      {t.location && <>{hasPrimary ? " @ " : ""}{loc ? chip(loc) : <span>{String(t.location).replace(/_/g, " ")}</span>}</>}
      {t.room && <>{room ? chip(room) : <span>{String(t.room).replace(/_/g, " ")}</span>}{t.level ? ` lvl ${t.level}` : ""}</>}
      {t.skill && <>{skill ? chip(skill) : <span>{String(t.skill).replace(/_/g, " ")}</span>}{t.level ? ` lvl ${t.level}` : ""}</>}
    </span>
  );
}

const STEP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function AddStepForm({ trader, existingIds, busy, onSave, onCancel }: {
  trader: string; existingIds: string[]; busy?: boolean;
  onSave: (p: { action: "quest-step-add"; trader: string; id: string; title: string; story?: string; task?: AuthorTask }) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState("");
  const [customId, setCustomId] = useState("");
  const [idEdited, setIdEdited] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [story, setStory] = useState("");
  const [taskType, setTaskType] = useState<"" | AuthorTask["type"]>("");
  const [qty, setQty] = useState("");
  const [localErr, setLocalErr] = useState<string | null>(null);
  const derivedId = useMemo(() => deriveStepId(title, trader, existingIds), [title, trader, existingIds]);
  const effectiveId = idEdited ? customId.trim().toLowerCase() : derivedId;
  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const st = title.trim();
    if (!st) { setLocalErr("Step title cannot be empty."); return; }
    if (!STEP_ID_RE.test(effectiveId)) {
      setAdvancedOpen(true);
      setLocalErr("Step id must use lowercase letters, digits, _ or -.");
      return;
    }
    const qtyNum = qty.trim() ? Number(qty.trim()) : undefined;
    if (qtyNum !== undefined && (!Number.isInteger(qtyNum) || qtyNum < 1 || qtyNum > 1_000_000)) {
      setLocalErr("Quantity must be a positive whole number."); return;
    }
    const task: AuthorTask | undefined = taskType ? { type: taskType, ...(qtyNum ? { qty: qtyNum } : {}) } : undefined;
    setLocalErr(null);
    if (await onSave({ action: "quest-step-add", trader, id: effectiveId, title: st, story: story.trim(), ...(task ? { task } : {}) })) {
      setTitle(""); setCustomId(""); setIdEdited(false); setAdvancedOpen(false); setStory(""); setTaskType(""); setQty("");
      onCancel();
    }
  };
  return (
    <form className="sb-author-form" data-testid={`sb-author-add-step-form-${trader}`} onSubmit={(ev) => void submit(ev)} onKeyDown={(ev) => ev.stopPropagation()}>
      <label className="sb-author-field">
        <span className="sb-author-label">Title</span>
        <input className="sb-mark-input sb-author-input" aria-label="Step title" placeholder="Short quest step title" value={title} onChange={(ev) => setTitle(ev.target.value)} disabled={busy} autoFocus />
      </label>
      <label className="sb-author-field">
        <span className="sb-author-label">Story line <span className="sb-author-hint">optional</span></span>
        <textarea className="sb-mark-input sb-author-textarea" aria-label="Step story text" placeholder="Optional dialogue spoken for this step" rows={2} value={story} onChange={(ev) => setStory(ev.target.value)} disabled={busy} />
      </label>
      <div className="sb-author-fields">
        <label className="sb-author-field">
          <span className="sb-author-label">Task type</span>
          <select className="sb-mark-input sb-author-input" aria-label="Task type" value={taskType} onChange={(ev) => setTaskType(ev.target.value as "" | AuthorTask["type"])} disabled={busy}>
            <option value="">No task</option>
            <option value="deliver">Deliver item</option>
            <option value="kill">Defeat enemy</option>
            <option value="extract">Extract safely</option>
            <option value="reach">Reach location</option>
            <option value="other">Other objective</option>
          </select>
        </label>
        {taskType && (
          <label className="sb-author-field sb-author-qty">
            <span className="sb-author-label">Quantity</span>
            <input className="sb-mark-input sb-author-input" aria-label="Task quantity" type="number" min={1} max={1000000} placeholder="1" value={qty} onChange={(ev) => setQty(ev.target.value)} disabled={busy} />
          </label>
        )}
      </div>
      <div className="sb-author-adv-wrap">
        <button
          type="button"
          className="sb-author-adv-toggle"
          data-testid={`sb-author-add-step-advanced-${trader}`}
          aria-expanded={advancedOpen}
          disabled={busy}
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          {advancedOpen ? "▾ Advanced" : "▸ Advanced"}
        </button>
        {advancedOpen && (
          <div className="sb-author-adv">
            <label className="sb-author-field">
              <span className="sb-author-label">Step ID <span className="sb-author-hint">auto from title · a-z, 0-9, _ or -</span></span>
              <input
                className="sb-mark-input sb-author-input"
                aria-label="Step id"
                placeholder={derivedId}
                value={idEdited ? customId : derivedId}
                onChange={(ev) => { setIdEdited(true); setCustomId(ev.target.value); }}
                disabled={busy}
              />
            </label>
            {idEdited && (
              <button type="button" className="sb-mbtn sb-author-btn" disabled={busy} onClick={() => { setIdEdited(false); setCustomId(""); }}>
                Reset to auto
              </button>
            )}
          </div>
        )}
      </div>
      {localErr && <span className="sb-marksbar-err" role="alert">{localErr}</span>}
      <div className="sb-author-row-btns">
        <button type="submit" className="sb-mbtn sb-mbtn-save sb-author-btn" disabled={busy}>{busy ? "Saving…" : "Save step"}</button>
        <button type="button" className="sb-mbtn sb-author-btn" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

export function StorybookArc({ arc, idx, chip, openLine, mode, actions, batch, marks, breaks = [], snapSha = "", onSendToLane }: ArcProps & { mode: "arcs" | "order" }) {
  const byTrader = useMemo(() => (arc?.arcs ?? []).filter((a) => a.steps.length || a.reactions.length), [arc]);
  const allStepIds = useMemo(() => (arc?.arcs ?? []).flatMap((a) => a.steps.map((s) => s.id)), [arc]);
  const sectionRefs = useRef<Record<string, HTMLElement | null>>({});
  const stepRefs = useRef<Record<string, HTMLLIElement | null>>({});
  const removedBannerRef = useRef<HTMLLIElement | null>(null);
  const lastAddRef = useRef<{ trader: string; slot: string } | null>(null);
  const playPart = useMemo(() => (arc ? partitionPlayOrder(arc, idx) : null), [arc, idx]);
  const [addingFor, setAddingFor] = useState<string | null>(null);
  const [movedStep, setMovedStep] = useState<{ id: string; n: number } | null>(null);
  const [removedSlot, setRemovedSlot] = useState<{ trader: string; slot: string; afterStepId: string | null; n: number } | null>(null);
  const [focusStepBanner, setFocusStepBanner] = useState<{ id: string; n: number } | null>(null);
  const [openBreakRow, setOpenBreakRow] = useState<string | null>(null);
  const [pendingFix, setPendingFix] = useState<{ rowKey: string; fixKey: string; title: string; committed: string; branch: string; matchKey: string; preSha: string } | null>(null);
  const [resolvedByRow, setResolvedByRow] = useState<Record<string, ResolvedFixState>>({});
  const breaksByEntity = useMemo(() => {
    const map = new Map<string, BreakLike[]>();
    for (const b of breaks) {
      const k = b.entity ? `${b.entity.kind}:${b.entity.id}` : (b.nodeId ? `quest_step:${b.nodeId}` : "");
      if (!k) continue;
      const list = map.get(k);
      if (list) list.push(b);
      else map.set(k, [b]);
    }
    return map;
  }, [breaks]);
  useEffect(() => {
    if (!pendingFix || !snapSha || snapSha === pendingFix.preSha) return;
    const still = breaks.find((b) => breakMatchKey(b) === pendingFix.matchKey);
    setResolvedByRow((prev) => ({
      ...prev,
      [pendingFix.rowKey]: {
        fixKey: pendingFix.fixKey,
        title: pendingFix.title,
        committed: pendingFix.committed,
        stillBrokenDesc: still ? still.desc : null,
        branch: pendingFix.branch,
      },
    }));
    setPendingFix(null);
  }, [pendingFix, snapSha, breaks]);
  useEffect(() => {
    if (!movedStep) return;
    const el = stepRefs.current[movedStep.id];
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    el.classList.remove("sb-flash");
    void el.offsetWidth;
    el.classList.add("sb-flash");
    const timer = setTimeout(() => el.classList.remove("sb-flash"), 1800);
    return () => clearTimeout(timer);
  }, [movedStep, arc]);
  useEffect(() => {
    if (!removedSlot) return;
    const el = removedBannerRef.current;
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    el.focus({ preventScroll: true });
  }, [removedSlot, arc]);
  useEffect(() => {
    const pending = lastAddRef.current;
    if (!pending) return;
    if (!marks?.lastAuthor && !marks?.authorError && !marks?.authorBusy) {
      lastAddRef.current = null;
      return;
    }
    if (marks?.authorSlot && marks.authorSlot !== pending.slot) {
      lastAddRef.current = null;
      return;
    }
    if (byTrader.some((a) => a.steps.some((st) => `step:${st.id}` === pending.slot))) {
      lastAddRef.current = null;
    }
  }, [marks?.lastAuthor, marks?.authorError, marks?.authorBusy, marks?.authorSlot, byTrader]);
  useEffect(() => {
    if (!focusStepBanner) return;
    const el = stepRefs.current[focusStepBanner.id]?.querySelector<HTMLElement>('[data-testid="sb-author-result"]');
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
  }, [focusStepBanner, arc]);
  const canAuthor = Boolean(marks?.author);
  const authorDisabled = Boolean(marks?.authorBusy || marks?.authorStale);
  if (!arc) return <p className="sb-empty">No arc data in this snapshot.</p>;
  const lineRow = (id: string, field?: string, stepMeta?: { trader: string; stepId: string; stepTitle: string }) => {
    const l = idx.get("line", id);
    if (!l) return null;
    const text = cleanTodo(String(l.data?.text ?? l.data?.current_text ?? l.display));
    return (
      <div key={id} className="sb-arc-line" data-testid="sb-arc-line">
        {field && <span className="sb-arc-field">{field}</span>}
        <span className="sb-arc-text">{text}</span>
        <button type="button" className="sb-arc-open" onClick={() => openLine(l)} aria-label="Open this line in Review">Review row →</button>
        {canAuthor && field === "story" && stepMeta && (
          <ConfirmRemoveButton
            label="Clear story"
            confirmText={`Clear story line from "${stepMeta.stepTitle}"?`}
            title={`Clear story line from ${stepMeta.stepTitle} (${stepMeta.stepId}) on the review branch`}
            disabled={authorDisabled}
            testId={`sb-author-remove-story-${stepMeta.stepId}`}
            onConfirm={() => {
              lastAddRef.current = null;
              void marks!.author!(
                { action: "line-remove", target: "quest-story", trader: stepMeta.trader, id: stepMeta.stepId },
                `step:${stepMeta.stepId}`,
                { label: stepMeta.stepTitle, id: stepMeta.stepId, target: "quest-story" },
              ).then((res) => { if (res) setFocusStepBanner((prev) => ({ id: stepMeta.stepId, n: (prev?.n ?? 0) + 1 })); });
            }}
          />
        )}
        {actions && <div className="sb-arc-actions">{actions(l)}</div>}
      </div>
    );
  };
  const renderBreakDrawer = (rowKey: string, rowBreaks: BreakLike[], extraClass = "") => {
    const resolved = resolvedByRow[rowKey] ?? null;
    if (!rowBreaks.length && !resolved) return null;
    const isOpen = openBreakRow === rowKey;
    return (
      <>
        {resolved && marks && (
          <div className={extraClass}>
            <BreakFixResultBanner
              m={marks}
              resolved={resolved}
              onDismiss={() => setResolvedByRow((prev) => { const n = { ...prev }; delete n[rowKey]; return n; })}
              onUndoDone={() => setResolvedByRow((prev) => { const n = { ...prev }; delete n[rowKey]; return n; })}
            />
          </div>
        )}
        {isOpen && rowBreaks.length > 0 && (
          <div className={`sb-arc-break-drawer${extraClass ? ` ${extraClass}` : ""}`} data-testid={`sb-break-drawer-${rowKey}`}>
            {rowBreaks.map((b) => (
              <div key={b.id} className="sb-break-item">
                <div className="sb-break-item-head">
                  <b className="sb-mock-break-title">{b.title}</b>
                </div>
                <p className="sb-break-reason-inline">{b.desc}</p>
                {marks ? (
                  <BreakFixPanel
                    item={b}
                    marks={marks}
                    snapSha={snapSha}
                    onSendToLane={(br) => onSendToLane?.(br)}
                    onCancel={() => setOpenBreakRow(null)}
                    onSaved={(meta) => {
                      setPendingFix({ ...meta, rowKey });
                      if (meta.refreshFailed) {
                        setResolvedByRow((prev) => ({
                          ...prev,
                          [rowKey]: {
                            fixKey: meta.fixKey,
                            title: meta.title,
                            committed: meta.committed,
                            stillBrokenDesc: null,
                            branch: meta.branch,
                            refreshPending: true,
                          },
                        }));
                      }
                      setOpenBreakRow(null);
                    }}
                  />
                ) : (
                  <p className="sb-break-reason-inline">{b.fix?.kind === "code" ? b.fix.reason : ""}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </>
    );
  };
  const renderPlayRow = (p: SbPlayItem, showPos: boolean) => {
    const e = p.kind === "reveal" ? idx.get("quest_step", p.ref ?? "") : idx.get(p.kind === "map" ? "location" : p.kind, p.id);
    const lbl = playItemLabel(p, idx);
    const entKey = e ? `${e.kind}:${e.id}` : "";
    const rowBreaks = entKey ? (breaksByEntity.get(entKey) ?? []) : [];
    const rowKey = `order:${p.id}`;
    const hasError = rowBreaks.some((b) => b.severity === "error");
    return (
      <li key={p.id} className={`sb-order-item sb-order-${p.kind}${rowBreaks.length ? " sb-order-item-broken" : ""}`}>
        {showPos && <span className="sb-order-pos">{p.pos}</span>}
        <span className="sb-order-kind">{KIND_LABEL[p.kind]}</span>
        {e ? chip(e, lbl) : <span>{lbl ?? p.label}</span>}
        {p.trader && <span className="sb-order-who">{idx.get("trader", p.trader)?.display ?? p.trader}</span>}
        {rowBreaks.length > 0 && (
          <button
            type="button"
            className="sb-break-badge"
            data-sev={hasError ? "error" : "warn"}
            data-testid={`sb-order-break-badge-${p.id}`}
            aria-expanded={openBreakRow === rowKey}
            onClick={() => setOpenBreakRow((cur) => (cur === rowKey ? null : rowKey))}
          >
            {rowBreaks.length} break{rowBreaks.length === 1 ? "" : "s"}
          </button>
        )}
        <Gates gates={p.gates} idx={idx} />
        {renderBreakDrawer(rowKey, rowBreaks, "sb-order-break-drawer")}
      </li>
    );
  };
  if (mode === "order") {
    const { ordered, unordered, unorderedCount } = playPart!;
    let stage = -1;
    return (
      <div>
        <p className="sb-arc-note" data-testid="sb-arc-order-note">
          {ordered.length} items in player order, derived from map unlock order, questline chains and contract rep gates.{" "}
          {unorderedCount > 0 ? `${unorderedCount} grouped below under "Unlock rule not in EFI data" (${unordered.length} traders).` : "All items ordered."}
        </p>
        <ol className="sb-order" data-testid="sb-play-order">
          {ordered.map((p: SbPlayItem) => {
            const head = p.stage !== stage ? (stage = p.stage, <li key={`s${p.stage}`} className="sb-order-stage" role="presentation">{p.stage === 0 ? "From the start" : `Stage ${p.stage}`}</li>) : null;
            return [head, renderPlayRow(p, true)];
          })}
        </ol>
        {unorderedCount > 0 && (
          <section className="sb-order-unordered" data-testid="sb-play-order-unordered">
            <h3 className="sb-h">Unlock rule not in EFI data <span className="sb-count">{unorderedCount}</span></h3>
            {unordered.map((g) => (
              <details key={g.trader || "_other"} className="sb-order-ugroup" data-testid={`sb-order-ugroup-${g.trader || "other"}`}>
                <summary>{g.display} <span className="sb-count">{g.items.length}</span></summary>
                <ul className="sb-order">
                  {g.items.map((p) => renderPlayRow(p, false))}
                </ul>
              </details>
            ))}
          </section>
        )}
        <GapList arc={arc} idx={idx} />
      </div>
    );
  }
  const jumpToTrader = (tid: string) => {
    const el = sectionRefs.current[tid];
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    el.classList.add("sb-flash");
    setTimeout(() => el.classList.remove("sb-flash"), 1400);
  };
  return (
    <div>
      <p className="sb-arc-note">Each trader&apos;s quest steps in the order the player meets them, with the dialogue inline. {arc.arcs.length} traders, {byTrader.reduce((n, a) => n + a.steps.length, 0)} steps.</p>
      {byTrader.length > 1 && (
        <nav className="sb-arc-index" aria-label="Jump to trader arc" data-testid="sb-arc-index">
          {byTrader.map((a) => (
            <button key={a.trader} type="button" className="sb-seg-btn" data-testid={`sb-arc-jump-${a.trader}`} onClick={() => jumpToTrader(a.trader)}>
              {a.display} <span className="sb-count">{a.steps.length}</span>
            </button>
          ))}
        </nav>
      )}
      <div className="sb-arcs" data-testid="sb-arcs">
        {byTrader.map((a) => {
          const t = idx.get("trader", a.trader);
          return (
            <section key={a.trader} ref={(el) => { sectionRefs.current[a.trader] = el; }} className="sb-arc" data-testid={`sb-arc-${a.trader}`}>
              <h3 className="sb-arc-h">
                {t ? chip(t, a.display) : a.display}
                <span className="sb-count">{a.steps.length} steps · rep {a.chain_rep}</span>
                {canAuthor && (
                  <button
                    type="button"
                    className="sb-mbtn sb-author-btn"
                    data-testid={`sb-author-add-step-${a.trader}`}
                    aria-expanded={addingFor === a.trader}
                    disabled={authorDisabled}
                    onClick={() => setAddingFor(addingFor === a.trader ? null : a.trader)}
                  >
                    + Add step
                  </button>
                )}
              </h3>
              {canAuthor && addingFor === a.trader && (
                <AddStepForm
                  trader={a.trader}
                  existingIds={allStepIds}
                  busy={authorDisabled}
                  onSave={async (p) => {
                    const slot = `step:${p.id}`;
                    lastAddRef.current = { trader: a.trader, slot };
                    const res = await marks!.author!(p, slot, { label: p.title, traderName: a.display, id: p.id });
                    if (res && !res.refreshFailed) {
                      setMovedStep((prev) => ({ id: p.id, n: (prev?.n ?? 0) + 1 }));
                    }
                    return Boolean(res);
                  }}
                  onCancel={() => setAddingFor(null)}
                />
              )}
              <AuthorResultBanner
                m={marks}
                match={(s) =>
                  s === `arc:${a.trader}` ||
                  Boolean(
                    s &&
                    lastAddRef.current?.trader === a.trader &&
                    lastAddRef.current.slot === s &&
                    !a.steps.some((st) => `step:${st.id}` === s) &&
                    !byTrader.some((other) => other.trader !== a.trader && other.steps.some((st) => `step:${st.id}` === s)),
                  )
                }
              />
              {batch && batch([...a.steps.flatMap((s) => s.lines.map((l) => l.id)), ...a.reactions].map((id) => idx.get("line", id)).filter((x): x is SbEntity => Boolean(x)), a.display)}
              {!a.level_0 && <div className="sb-arc-gates">Not available at the start (unlock rule not in data).</div>}
              <ol className="sb-arc-steps">
                {(() => {
                  const showRemovedForArc = Boolean(
                    removedSlot &&
                    removedSlot.trader === a.trader &&
                    !marks?.authorError &&
                    marks?.authorSlot === removedSlot.slot &&
                    marks?.lastAuthor,
                  );
                  const removedNode = showRemovedForArc ? (
                    <li
                      key={`removed:${removedSlot!.slot}`}
                      ref={removedBannerRef}
                      tabIndex={-1}
                      className="sb-arc-removed-slot"
                      data-testid="sb-arc-removed-slot"
                    >
                      <AuthorResultBanner m={marks} match={(slot) => slot === removedSlot!.slot} />
                    </li>
                  ) : null;
                  const anchorInSteps = showRemovedForArc && removedSlot!.afterStepId !== null
                    ? a.steps.some((st) => st.id === removedSlot!.afterStepId)
                    : false;
                  const nodes: React.ReactNode[] = [];
                  if (showRemovedForArc && removedSlot!.afterStepId === null) {
                    nodes.push(removedNode);
                  }
                  a.steps.forEach((s, stepIdx) => {
                    const e = idx.get("quest_step", s.id);
                    const stepTitle = e ? cleanTodo(e.display) : s.id;
                    const lineCount = s.lines.length;
                    const removeStepConfirm = lineCount > 0
                      ? `Remove "${stepTitle}" and its ${lineCount} line${lineCount === 1 ? "" : "s"}?`
                      : `Remove "${stepTitle}"?`;
                    const prevId = stepIdx > 0 ? a.steps[stepIdx - 1].id : null;
                    const remSlot = `removed:${a.trader}:${s.id}`;
                    const stepBreaks = breaksByEntity.get(`quest_step:${s.id}`) ?? [];
                    const stepRowKey = `step:${s.id}`;
                    const stepHasError = stepBreaks.some((b) => b.severity === "error");
                    nodes.push(
                      <li key={s.id} ref={(el) => { stepRefs.current[s.id] = el; }} className="sb-arc-step" data-testid={`sb-arc-step-${s.id}`}>
                        <div className="sb-arc-stephead">
                          <span className="sb-order-pos">{s.index}</span>
                          {e ? chip(e, stepTitle) : s.id}
                          {stepBreaks.length > 0 && (
                            <button
                              type="button"
                              className="sb-break-badge"
                              data-sev={stepHasError ? "error" : "warn"}
                              data-testid={`sb-arc-break-badge-${s.id}`}
                              aria-expanded={openBreakRow === stepRowKey}
                              onClick={() => setOpenBreakRow((cur) => (cur === stepRowKey ? null : stepRowKey))}
                            >
                              {stepBreaks.length} break{stepBreaks.length === 1 ? "" : "s"}
                            </button>
                          )}
                          <StepTask e={e} idx={idx} chip={chip} />
                          {canAuthor && (
                            <span className="sb-author-row-btns" data-testid={`sb-author-step-controls-${s.id}`}>
                              <button type="button" className="sb-mbtn sb-author-btn sb-author-move-btn" data-step-id={s.id}
                                aria-label={`Move ${stepTitle} up`} title={`Move "${stepTitle}" (${s.id}) up`}
                                disabled={authorDisabled || stepIdx === 0}
                                onClick={() => {
                                  lastAddRef.current = null;
                                  void marks!.author!(
                                    { action: "quest-step-reorder", trader: a.trader, id: s.id, direction: "up" },
                                    `step:${s.id}`,
                                    { label: stepTitle, traderName: a.display, id: s.id, direction: "up" },
                                  ).then((res) => { if (res && !res.refreshFailed) setMovedStep((prev) => ({ id: s.id, n: (prev?.n ?? 0) + 1 })); });
                                }}>↑</button>
                              <button type="button" className="sb-mbtn sb-author-btn sb-author-move-btn" data-step-id={s.id}
                                aria-label={`Move ${stepTitle} down`} title={`Move "${stepTitle}" (${s.id}) down`}
                                disabled={authorDisabled || stepIdx === a.steps.length - 1}
                                onClick={() => {
                                  lastAddRef.current = null;
                                  void marks!.author!(
                                    { action: "quest-step-reorder", trader: a.trader, id: s.id, direction: "down" },
                                    `step:${s.id}`,
                                    { label: stepTitle, traderName: a.display, id: s.id, direction: "down" },
                                  ).then((res) => { if (res && !res.refreshFailed) setMovedStep((prev) => ({ id: s.id, n: (prev?.n ?? 0) + 1 })); });
                                }}>↓</button>
                              <ConfirmRemoveButton
                                label="Remove"
                                confirmText={removeStepConfirm}
                                title={`Remove "${stepTitle}" (${s.id}) on the review branch`}
                                disabled={authorDisabled}
                                testId={`sb-author-remove-step-${s.id}`}
                                onConfirm={() => {
                                  lastAddRef.current = null;
                                  void marks!.author!(
                                    { action: "quest-step-remove", trader: a.trader, id: s.id },
                                    remSlot,
                                    { label: stepTitle, traderName: a.display, id: s.id },
                                  ).then((res) => {
                                    if (res) {
                                      setRemovedSlot((prev) => ({ trader: a.trader, slot: remSlot, afterStepId: prevId, n: (prev?.n ?? 0) + 1 }));
                                    }
                                  });
                                }}
                              />
                            </span>
                          )}
                        </div>
                        <AuthorResultBanner
                          m={marks}
                          match={(slot) => slot === `step:${s.id}` || (Boolean(marks?.authorError) && slot === remSlot)}
                        />
                        {renderBreakDrawer(stepRowKey, stepBreaks)}
                        <Gates gates={s.gates} idx={idx} chip={chip} />
                        {s.lines.map((l) => lineRow(l.id, l.field, { trader: a.trader, stepId: s.id, stepTitle }))}
                      </li>,
                    );
                    if (showRemovedForArc && anchorInSteps && s.id === removedSlot!.afterStepId) {
                      nodes.push(removedNode);
                    }
                  });
                  if (showRemovedForArc && removedSlot!.afterStepId !== null && !anchorInSteps) {
                    nodes.push(removedNode);
                  }
                  return nodes;
                })()}
              </ol>
              {a.reactions.length > 0 && (
                <details className="sb-arc-react">
                  <summary>Reactions &amp; encouragement ({a.reactions.length})</summary>
                  {a.reactions.map((id) => lineRow(id))}
                </details>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function GapList({ arc, idx }: { arc: SbArc; idx: EntityIndex }) {
  if (!arc.gaps.length && !arc.notDerivable.length) return null;
  return (
    <details className="sb-arc-gaps" data-testid="sb-arc-gaps">
      <summary>What could not be ordered ({arc.gaps.length}) and what is not in the data ({arc.notDerivable.length})</summary>
      <ul>
        {arc.gaps.map((g, i) => <li key={`${g.kind}:${g.id}:${i}`}><b>{g.kind} {cleanTodo(idx.get(g.kind === "map" ? "location" : g.kind, g.id)?.display ?? g.id)}</b>: {g.why}</li>)}
        {arc.notDerivable.map((n, i) => <li key={`n${i}`}>{n}</li>)}
      </ul>
    </details>
  );
}
