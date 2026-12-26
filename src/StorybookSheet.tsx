// Entity sheets (PLAN_STORYBOOK_V2 V4): one rich sheet per map (location), character (trader/squad/speaker),
// enemy, and item. Shows text lines (linking into Review), navigable entity links, and findings.
// Line rows share the Review rows' live V6 mark state (useMarks via `marks`), clean chrome, and OK / Redo / Edit buttons.
import { useMemo, useState, type ReactNode } from "react";
import {
  checkLabel, cleanTodo, contractTitle, lineChipLabel, enemySheetData, entityFindings, fmtSource, fmtWindow, formatNeverSays, itemSheetData, locationView, plainText,
  type CharacterView, type EntityIndex, type SbEntity, type SbFinding,
} from "./storybookLogic";
import { AuthorAddLineForm, AuthorResultBanner, ConfirmRemoveButton, MarkButtons, type MarksApi } from "./StorybookMarks";
import { PROGRESS_BUCKET_LABEL, liveLineBucket } from "./storybookProgressLogic";
import { ProgressBarRow, type ProgressOpenHandler } from "./StorybookProgress";
import type { ProgressEntry } from "./storybookProgressLogic";

export type ChipRenderer = (e: SbEntity, label?: string) => ReactNode;

function SheetSection({ title, n, empty = "None.", children }: { title: string; n: number; empty?: string; children: ReactNode }) {
  return (
    <section className="sb-section">
      <h4 className="sb-h">{title} <span className="sb-count">{n}</span></h4>
      {n > 0 ? <ul className="sb-list">{children}</ul> : <p className="sb-empty sb-empty-sm">{empty}</p>}
    </section>
  );
}

function SheetFindings({ findings }: { findings: SbFinding[] }) {
  return (
    <SheetSection title="Findings" n={findings.length} empty="No findings on this entity.">
      {findings.map((f, i) => (
        <li key={`${f.check}:${i}`} className={`sb-sheet-finding sb-sev-${f.severity}`}>
          <span className="sb-tag sb-check" title={`Check ${f.check}`}>{f.check} {checkLabel(f.check)}</span>
          <span className="sb-tag">{f.severity}</span>
          <span className="sb-sheet-msg">{f.msg}</span>
          {f.source && <span className="sb-mono">{fmtSource(f.source)}</span>}
        </li>
      ))}
    </SheetSection>
  );
}

const BUCKET_CLASS = { ok: "owner-ok", draft: "draft", rewrite: "needs-rewrite", todo: "story-todo" } as const;

/** Chips for contracts read as the player sees them (V9 rendered title), never the raw id (x_fence_sealed_vault). */
const titled = (renderChip: ChipRenderer): ChipRenderer => (e, label) => renderChip(e, label ?? (e.kind === "contract" ? contractTitle(e) : undefined));

function LineRow({
  line,
  renderChip,
  onReview,
  marks,
  ownerSlot,
  relIndex,
  relCount,
  speakerOptions,
}: {
  line: SbEntity;
  renderChip: ChipRenderer;
  onReview: (e: SbEntity) => void;
  marks?: MarksApi;
  ownerSlot?: string;
  relIndex?: number;
  relCount?: number;
  speakerOptions?: { id: string; label: string }[];
}) {
  const [editOpen, setEditOpen] = useState(false);
  const [editMode, setEditMode] = useState<"rename" | "move">("rename");
  const raw = typeof line.data?.status === "string" && line.data.status ? line.data.status : null;
  const bucket = liveLineBucket(marks ? marks.stateOf(line).kind : "none", raw, line.production);
  const text = cleanTodo(String(line.data?.text ?? line.display));
  const relSpeaker = line.data?.origin === "trader_relations" && typeof line.data?.speaker === "string" ? line.data.speaker : null;
  const relKey = line.data?.origin === "trader_relations" && typeof line.data?.band === "string" ? line.data.band : null;
  const canMoveOrder = Boolean(marks?.author && relSpeaker && relKey && relIndex !== undefined && relCount !== undefined && relCount > 1);
  const otherSpeakers = useMemo(
    () => (speakerOptions ?? []).filter((s) => s.id !== relSpeaker),
    [speakerOptions, relSpeaker],
  );
  const authorDisabled = Boolean(marks?.authorBusy || marks?.authorStale);
  const shortText = text.slice(0, 40);
  return (
    <li className="sb-sheet-line" data-testid="sb-sheet-line" data-status={bucket}>
      <div className="sb-sheet-line-top">
        {renderChip(line, lineChipLabel(line))}
        <span className={`sb-status sb-st-${BUCKET_CLASS[bucket]}`} data-testid="sb-sheet-line-status">{PROGRESS_BUCKET_LABEL[bucket]}</span>
        {marks && <span className="sb-row-actions" data-slot="row-actions"><MarkButtons e={line} m={marks} /></span>}
        {marks?.author && relSpeaker && relKey && (
          <span className="sb-author-row-btns sb-sheet-line-actions" data-testid={`sb-author-line-controls-${line.id}`}>
            {canMoveOrder && (
              <>
                <button
                  type="button"
                  className="sb-mbtn sb-author-btn sb-author-move-btn"
                  data-testid={`sb-author-move-line-up-${line.id}`}
                  aria-label={`Move line ${relKey} up`}
                  title={`Move line ${relSpeaker}.${relKey} up`}
                  disabled={authorDisabled || relIndex === 0}
                  onClick={() => void marks.author!(
                    { action: "line-move", speaker: relSpeaker, key: relKey, direction: "up" },
                    ownerSlot,
                    { label: relKey, id: `${relSpeaker}.${relKey}`, direction: "up", target: "relation" },
                  )}
                >↑</button>
                <button
                  type="button"
                  className="sb-mbtn sb-author-btn sb-author-move-btn"
                  data-testid={`sb-author-move-line-down-${line.id}`}
                  aria-label={`Move line ${relKey} down`}
                  title={`Move line ${relSpeaker}.${relKey} down`}
                  disabled={authorDisabled || relIndex! >= relCount! - 1}
                  onClick={() => void marks.author!(
                    { action: "line-move", speaker: relSpeaker, key: relKey, direction: "down" },
                    ownerSlot,
                    { label: relKey, id: `${relSpeaker}.${relKey}`, direction: "down", target: "relation" },
                  )}
                >↓</button>
              </>
            )}
            <button
              type="button"
              className="sb-mbtn sb-author-btn"
              data-testid={`sb-author-rename-line-${line.id}`}
              aria-expanded={editOpen && editMode === "rename"}
              disabled={authorDisabled}
              onClick={() => {
                if (editOpen && editMode === "rename") setEditOpen(false);
                else { setEditMode("rename"); setEditOpen(true); }
              }}
            >Rename</button>
            {otherSpeakers.length > 0 && (
              <button
                type="button"
                className="sb-mbtn sb-author-btn"
                data-testid={`sb-author-transfer-line-${line.id}`}
                aria-expanded={editOpen && editMode === "move"}
                disabled={authorDisabled}
                onClick={() => {
                  if (editOpen && editMode === "move") setEditOpen(false);
                  else { setEditMode("move"); setEditOpen(true); }
                }}
              >Move…</button>
            )}
            <ConfirmRemoveButton
              label="Remove"
              confirmText={`Remove "${text.slice(0, 36)}${text.length > 36 ? "…" : ""}"?`}
              title={`Remove line ${relSpeaker}.${relKey} on the review branch`}
              disabled={authorDisabled}
              testId={`sb-author-remove-line-${line.id}`}
              onConfirm={() => void marks.author!(
                { action: "line-remove", target: "relation", speaker: relSpeaker, key: relKey },
                ownerSlot,
                { label: shortText, id: `${relSpeaker}.${relKey}`, target: "relation" },
              )}
            />
          </span>
        )}
        <button type="button" className="sb-link sb-review-jump" data-testid={`sb-line-review-${line.id}`} onClick={() => onReview(line)}>Review row →</button>
      </div>
      {editOpen && marks?.author && relSpeaker && relKey && (
        editMode === "rename" ? (
          <RenameLineForm
            speaker={relSpeaker}
            lineKey={relKey}
            busy={authorDisabled}
            testId={`sb-author-rename-line-form-${line.id}`}
            onSave={async (newKey) => Boolean(await marks.author!(
              { action: "line-rename", speaker: relSpeaker, key: relKey, newKey },
              ownerSlot,
              { label: relKey, id: `${relSpeaker}.${relKey}`, newKey, target: "relation" },
            ))}
            onCancel={() => setEditOpen(false)}
          />
        ) : (
          <MoveLineForm
            speaker={relSpeaker}
            lineKey={relKey}
            options={otherSpeakers}
            busy={authorDisabled}
            testId={`sb-author-move-line-form-${line.id}`}
            onSave={async (toSpeaker, toKey, toSpeakerName) => Boolean(await marks.author!(
              { action: "line-move", speaker: relSpeaker, key: relKey, toSpeaker, ...(toKey && toKey !== relKey ? { toKey } : {}) },
              ownerSlot,
              { label: relKey, id: `${relSpeaker}.${relKey}`, toSpeaker, toSpeakerName, ...(toKey && toKey !== relKey ? { toKey } : {}), target: "relation" },
            ))}
            onCancel={() => setEditOpen(false)}
          />
        )
      )}
      <p className="sb-quote">{text}</p>
    </li>
  );
}

function RenameLineForm({
  speaker,
  lineKey,
  busy,
  testId,
  onSave,
  onCancel,
}: {
  speaker: string;
  lineKey: string;
  busy?: boolean;
  testId: string;
  onSave: (newKey: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [newKey, setNewKey] = useState(lineKey);
  const [localErr, setLocalErr] = useState<string | null>(null);
  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const k = newKey.trim().toLowerCase();
    if (!CHAR_ID_RE.test(k)) { setLocalErr("Line ID must use lowercase letters, digits, _ or -."); return; }
    if (k === lineKey) { setLocalErr("Enter a different line ID."); return; }
    setLocalErr(null);
    if (await onSave(k)) onCancel();
  };
  return (
    <form className="sb-author-form" data-testid={testId} onSubmit={(ev) => void submit(ev)} onKeyDown={(ev) => ev.stopPropagation()}>
      <div className="sb-author-fields">
        <label className="sb-author-field">
          <span className="sb-author-label">New line ID <span className="sb-author-hint">for {speaker} · a-z, 0-9, _ or -</span></span>
          <input className="sb-mark-input sb-author-input" aria-label="New line id" value={newKey} onChange={(ev) => setNewKey(ev.target.value)} disabled={busy} autoFocus />
        </label>
      </div>
      {localErr && <span className="sb-marksbar-err" role="alert">{localErr}</span>}
      <div className="sb-author-row-btns">
        <button type="submit" className="sb-mbtn sb-mbtn-save sb-author-btn" disabled={busy}>{busy ? "Saving…" : "Save ID"}</button>
        <button type="button" className="sb-mbtn sb-author-btn" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function MoveLineForm({
  speaker,
  lineKey,
  options,
  busy,
  testId,
  onSave,
  onCancel,
}: {
  speaker: string;
  lineKey: string;
  options: { id: string; label: string }[];
  busy?: boolean;
  testId: string;
  onSave: (toSpeaker: string, toKey: string, toSpeakerName: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [toSpeaker, setToSpeaker] = useState(options[0]?.id ?? "");
  const [toKey, setToKey] = useState(lineKey);
  const [localErr, setLocalErr] = useState<string | null>(null);
  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const sp = toSpeaker.trim().toLowerCase();
    const k = toKey.trim().toLowerCase();
    if (!CHAR_ID_RE.test(sp) || sp === speaker) { setLocalErr("Choose a different speaker."); return; }
    if (!CHAR_ID_RE.test(k)) { setLocalErr("Line ID must use lowercase letters, digits, _ or -."); return; }
    setLocalErr(null);
    const label = options.find((o) => o.id === sp)?.label ?? sp;
    if (await onSave(sp, k, label)) onCancel();
  };
  return (
    <form className="sb-author-form" data-testid={testId} onSubmit={(ev) => void submit(ev)} onKeyDown={(ev) => ev.stopPropagation()}>
      <div className="sb-author-fields">
        <label className="sb-author-field">
          <span className="sb-author-label">Move to speaker</span>
          <select className="sb-mark-input sb-author-input" aria-label="Target speaker" value={toSpeaker} onChange={(ev) => setToSpeaker(ev.target.value)} disabled={busy}>
            {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </label>
        <label className="sb-author-field">
          <span className="sb-author-label">Line ID <span className="sb-author-hint">keep or change</span></span>
          <input className="sb-mark-input sb-author-input" aria-label="Destination line id" value={toKey} onChange={(ev) => setToKey(ev.target.value)} disabled={busy} />
        </label>
      </div>
      {localErr && <span className="sb-marksbar-err" role="alert">{localErr}</span>}
      <div className="sb-author-row-btns">
        <button type="submit" className="sb-mbtn sb-mbtn-save sb-author-btn" disabled={busy}>{busy ? "Moving…" : "Move line"}</button>
        <button type="button" className="sb-mbtn sb-author-btn" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** Map sheet (World tab): lore/vibe, roster, boss, containers, quests, contracts, lines, findings. */
export function MapSheet({ loc, idx, findings, renderChip, onReview, progress, onProgress, marks }: {
  loc: SbEntity; idx: EntityIndex; findings: SbFinding[]; renderChip: ChipRenderer; onReview: (e: SbEntity) => void;
  progress?: ProgressEntry | null; onProgress?: ProgressOpenHandler; marks?: MarksApi;
}) {
  renderChip = titled(renderChip);
  const v = useMemo(() => locationView(loc, idx), [loc, idx]);
  const ownFindings = useMemo(() => entityFindings(loc, findings), [loc, findings]);
  const boss = v.enemies.find((e) => e.boss) ?? null;
  const roster = v.enemies.filter((e) => !e.boss);
  const containers: { id: string; name: string; weight: number | null; rows: { item_id: string; quantity: number; chance_bp: number | null }[] }[] =
    Array.isArray(loc.data?.containers) ? loc.data.containers : [];
  const d = loc.data ?? {};

  return (
    <article className="sb-sheet" data-testid={`sb-sheet-location-${loc.id}`}>
      <header className="sb-sheet-head">
        <h3>{loc.display} <span className="sb-kind">location</span></h3>
        <div className="sb-sheet-meta">
          {d.threat_tier && <span className="sb-tag">{String(d.threat_tier)} threat</span>}
          {d.default_raid_seconds != null && <span className="sb-tag">raid {String(d.default_raid_seconds)}s</span>}
          <span className="sb-mono">{fmtSource(loc.source)}</span>
        </div>
      </header>
      {progress && <ProgressBarRow entry={progress} onOpen={onProgress} compact testId={`sb-sheet-progress-location-${loc.id}`} />}

      <SheetSection title="Lore & vibe" n={v.lore.length} empty="No lore/vibe entry for this map.">
        {v.lore.map((l) => (
          <li key={l.id}>
            {renderChip(l)}
            <p className="sb-quote">{plainText(String(l.data?.text ?? ""))}</p>
          </li>
        ))}
      </SheetSection>

      <SheetSection title="Boss" n={boss ? 1 : 0} empty="No boss assigned.">
        {boss && (
          <li>
            {boss.entity ? renderChip(boss.entity) : <span className="sb-dangling">{boss.id} (no such enemy)</span>}
            <span className="sb-win">boss at {boss.minS ?? "?"}s</span>
          </li>
        )}
      </SheetSection>

      <SheetSection title="Roster (enemies & spawn windows)" n={roster.length}>
        {roster.map((en, i) => (
          <li key={`${i}:${en.id}`}>
            {en.entity ? renderChip(en.entity) : <span className="sb-dangling">{en.id} (no such enemy)</span>}
            <span className="sb-win">{fmtWindow(en.minS, en.maxS)}</span>
          </li>
        ))}
      </SheetSection>

      <SheetSection title="Containers" n={containers.length} empty="No containers defined.">
        {containers.map((c, i) => (
          <li key={`${c.id || i}`} className="sb-container-row">
            <strong>{c.name}</strong>
            {c.weight != null && <span className="sb-win">wt {c.weight}</span>}
            <div className="sb-chip-row">
              {c.rows.map((r, j) => {
                const it = idx.get("item", r.item_id);
                return it ? <span key={`${j}:${r.item_id}`}>{renderChip(it)}</span> : <span key={`${j}:${r.item_id}`} className="sb-dangling">{r.item_id}</span>;
              })}
            </div>
          </li>
        ))}
      </SheetSection>

      <SheetSection title="Quests" n={v.quests.length}>
        {v.quests.map((q) => (
          <li key={q.id}>{renderChip(q, `${idx.get("trader", String(q.data?.trader ?? ""))?.display ?? q.data?.trader ?? ""} #${q.data?.index ?? ""} ${cleanTodo(q.display)}`)}</li>
        ))}
      </SheetSection>

      <SheetSection title="Contracts" n={v.contracts.length}>
        {v.contracts.map((c) => <li key={c.id}>{renderChip(c)}</li>)}
      </SheetSection>

      <SheetSection title="Text lines" n={v.lines.length}>
        {v.lines.map((l) => <LineRow key={l.id} line={l} renderChip={renderChip} onReview={onReview} marks={marks} ownerSlot={`loc:${loc.id}`} />)}
      </SheetSection>
      <AuthorResultBanner m={marks} match={(s) => s === `loc:${loc.id}`} />

      <SheetFindings findings={ownFindings} />
    </article>
  );
}

const CHAR_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function AddCharacterForm({ busy, onSave, onCancel }: {
  busy?: boolean;
  onSave: (p: { action: "character-add"; kind: "trader" | "squad"; id: string; displayName: string; description?: string }) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<"trader" | "squad">("trader");
  const [id, setId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [description, setDescription] = useState("");
  const [localErr, setLocalErr] = useState<string | null>(null);
  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const cid = id.trim().toLowerCase();
    const nm = displayName.trim();
    if (!CHAR_ID_RE.test(cid)) { setLocalErr("Character id must use lowercase letters, digits, _ or -."); return; }
    if (!nm) { setLocalErr("Display name cannot be empty."); return; }
    setLocalErr(null);
    if (await onSave({ action: "character-add", kind, id: cid, displayName: nm, description: description.trim() })) {
      setId(""); setDisplayName(""); setDescription("");
      onCancel();
    }
  };
  return (
    <form className="sb-author-form" data-testid="sb-author-add-char-form" onSubmit={(ev) => void submit(ev)} onKeyDown={(ev) => ev.stopPropagation()}>
      <div className="sb-author-fields">
        <label className="sb-author-field">
          <span className="sb-author-label">Character type</span>
          <select className="sb-mark-input sb-author-input" aria-label="Character kind" value={kind} onChange={(ev) => setKind(ev.target.value as "trader" | "squad")} disabled={busy}>
            <option value="trader">Trader</option>
            <option value="squad">Squad member</option>
          </select>
        </label>
        <label className="sb-author-field">
          <span className="sb-author-label">Character ID <span className="sb-author-hint">a-z, 0-9, _ or -</span></span>
          <input className="sb-mark-input sb-author-input" aria-label="Character id" placeholder="e.g. scout" value={id} onChange={(ev) => setId(ev.target.value)} disabled={busy} autoFocus />
        </label>
        <label className="sb-author-field">
          <span className="sb-author-label">Display name</span>
          <input className="sb-mark-input sb-author-input" aria-label="Display name" placeholder="Shown in the game" value={displayName} onChange={(ev) => setDisplayName(ev.target.value)} disabled={busy} />
        </label>
      </div>
      <label className="sb-author-field">
        <span className="sb-author-label">Description <span className="sb-author-hint">optional</span></span>
        <textarea className="sb-mark-input sb-author-textarea" aria-label="Short description" placeholder="Short bio or role" rows={2} value={description} onChange={(ev) => setDescription(ev.target.value)} disabled={busy} />
      </label>
      {localErr && <span className="sb-marksbar-err" role="alert">{localErr}</span>}
      <div className="sb-author-row-btns">
        <button type="submit" className="sb-mbtn sb-mbtn-save sb-author-btn" disabled={busy}>{busy ? "Saving…" : "Save character"}</button>
        <button type="button" className="sb-mbtn sb-author-btn" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function RenameCharacterForm({
  kind,
  id,
  initialName,
  initialDesc,
  busy,
  onSave,
  onCancel,
}: {
  kind: "trader" | "squad";
  id: string;
  initialName: string;
  initialDesc: string;
  busy?: boolean;
  onSave: (p: { action: "character-rename"; kind: "trader" | "squad"; id: string; newId?: string; displayName?: string; description?: string }) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [displayName, setDisplayName] = useState(initialName);
  const [description, setDescription] = useState(initialDesc);
  const [newId, setNewId] = useState(id);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [localErr, setLocalErr] = useState<string | null>(null);
  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const nm = displayName.trim();
    const desc = description.trim();
    const nid = newId.trim().toLowerCase();
    if (!nm) { setLocalErr("Display name cannot be empty."); return; }
    if (advancedOpen && !CHAR_ID_RE.test(nid)) {
      setLocalErr("Character ID must use lowercase letters, digits, _ or -.");
      return;
    }
    const idChanged = nid !== id;
    const nameChanged = nm !== initialName;
    const descChanged = desc !== initialDesc.trim();
    if (!idChanged && !nameChanged && !descChanged) {
      setLocalErr("Make a change before saving.");
      return;
    }
    setLocalErr(null);
    const payload: { action: "character-rename"; kind: "trader" | "squad"; id: string; newId?: string; displayName?: string; description?: string } = {
      action: "character-rename",
      kind,
      id,
      ...(idChanged ? { newId: nid } : {}),
      ...(nameChanged ? { displayName: nm } : {}),
      ...(descChanged ? { description: desc } : {}),
    };
    if (await onSave(payload)) onCancel();
  };
  return (
    <form className="sb-author-form" data-testid="sb-author-rename-char-form" onSubmit={(ev) => void submit(ev)} onKeyDown={(ev) => ev.stopPropagation()}>
      <div className="sb-author-fields">
        <label className="sb-author-field">
          <span className="sb-author-label">Display name</span>
          <input className="sb-mark-input sb-author-input" aria-label="New display name" value={displayName} onChange={(ev) => setDisplayName(ev.target.value)} disabled={busy} autoFocus />
        </label>
      </div>
      <label className="sb-author-field">
        <span className="sb-author-label">Description <span className="sb-author-hint">optional</span></span>
        <textarea className="sb-mark-input sb-author-textarea" aria-label="New description" rows={2} value={description} onChange={(ev) => setDescription(ev.target.value)} disabled={busy} />
      </label>
      <div className="sb-author-adv-wrap">
        <button
          type="button"
          className="sb-author-adv-toggle"
          data-testid="sb-author-rename-char-advanced"
          aria-expanded={advancedOpen}
          disabled={busy}
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          {advancedOpen ? "▾ Advanced" : "▸ Advanced"}
        </button>
        {advancedOpen && (
          <div className="sb-author-adv">
            <label className="sb-author-field">
              <span className="sb-author-label">Character ID <span className="sb-author-hint">a-z, 0-9, _ or -</span></span>
              <input className="sb-mark-input sb-author-input" aria-label="New character id" value={newId} onChange={(ev) => setNewId(ev.target.value)} disabled={busy} />
            </label>
          </div>
        )}
      </div>
      {localErr && <span className="sb-marksbar-err" role="alert">{localErr}</span>}
      <div className="sb-author-row-btns">
        <button type="submit" className="sb-mbtn sb-mbtn-save sb-author-btn" disabled={busy}>{busy ? "Saving…" : "Save changes"}</button>
        <button type="button" className="sb-mbtn sb-author-btn" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** Character sheet (Cast tab): voice card, rivals, links, every line (linking to Review), findings. */
export function CharacterSheet({ ch, idx, findings, renderChip, onReview, progress, onProgress, marks }: {
  ch: CharacterView; idx: EntityIndex; findings: SbFinding[]; renderChip: ChipRenderer; onReview: (e: SbEntity) => void;
  progress?: ProgressEntry | null; onProgress?: ProgressOpenHandler; marks?: MarksApi;
}) {
  renderChip = titled(renderChip);
  const [addCharOpen, setAddCharOpen] = useState(false);
  const [renameCharOpen, setRenameCharOpen] = useState(false);
  const [addLineOpen, setAddLineOpen] = useState(false);
  const charKind = ch.kind === "trader" || ch.kind === "squad" ? ch.kind : null;
  const charEntity = charKind ? ch.entity : null;
  const speakerId = ch.kind === "trader" ? (ch.entity?.id ?? ch.id.replace(/^trader:/, "")) : null;
  const groupList = useMemo(() => (charKind ? idx.byKind(charKind) : []), [idx, charKind]);
  const charIndex = charEntity ? groupList.findIndex((e) => e.id === charEntity.id) : -1;
  const traderOptions = useMemo(
    () => idx.byKind("trader").map((t) => ({ id: t.id, label: t.display })),
    [idx],
  );
  const relLines = useMemo(
    () => ch.lines.filter((l) => l.data?.origin === "trader_relations" && typeof l.data?.speaker === "string" && typeof l.data?.band === "string"),
    [ch.lines],
  );
  const relIndexById = useMemo(() => {
    const m = new Map<string, number>();
    relLines.forEach((l, i) => m.set(l.id, i));
    return m;
  }, [relLines]);
  const initialDesc = charKind === "trader"
    ? String(charEntity?.data?.description ?? "")
    : String(charEntity?.data?.bio ?? "");
  const d = ch.card?.data ?? {};
  const neverSays = useMemo(() => formatNeverSays(d.neverSays), [d.neverSays]);
  const rivalIds: string[] = Array.isArray(d.rivals) ? d.rivals : Array.isArray(ch.entity?.data?.rivals) ? ch.entity.data.rivals : [];
  const ownFindings = useMemo(() => {
    const out: SbFinding[] = [];
    if (ch.entity) out.push(...entityFindings(ch.entity, findings));
    if (ch.card) out.push(...entityFindings(ch.card, findings));
    return out;
  }, [ch, findings]);
  const linkedTargets = useMemo(() => {
    if (!ch.entity) return [];
    return ch.entity.links
      .filter((l) => l.rel !== "rival")
      .map((l) => ({ rel: l.rel, ent: idx.get(l.kind, l.id), raw: `${l.kind}:${l.id}` }));
  }, [ch.entity, idx]);
  const authorDisabled = Boolean(marks?.authorBusy || marks?.authorStale);

  return (
    <article className="sb-sheet" data-testid={`sb-sheet-character-${ch.id}`}>
      <header className="sb-sheet-head">
        <h3>{ch.speaker} <span className="sb-kind">{ch.kind}</span></h3>
        <div className="sb-author-row-btns">
          {marks?.author && charKind && charEntity && charIndex >= 0 && groupList.length > 1 && (
            <>
              <button
                type="button"
                className="sb-mbtn sb-author-btn sb-author-move-btn"
                data-testid="sb-author-char-move-up"
                aria-label={`Move ${ch.speaker} up`}
                title={`Move "${ch.speaker}" up in ${charKind} order`}
                disabled={authorDisabled || charIndex === 0}
                onClick={() => void marks.author!(
                  { action: "character-move", kind: charKind, id: charEntity.id, direction: "up" },
                  `char:${ch.id}`,
                  { label: ch.speaker, kind: charKind, id: charEntity.id, direction: "up" },
                )}
              >↑</button>
              <button
                type="button"
                className="sb-mbtn sb-author-btn sb-author-move-btn"
                data-testid="sb-author-char-move-down"
                aria-label={`Move ${ch.speaker} down`}
                title={`Move "${ch.speaker}" down in ${charKind} order`}
                disabled={authorDisabled || charIndex >= groupList.length - 1}
                onClick={() => void marks.author!(
                  { action: "character-move", kind: charKind, id: charEntity.id, direction: "down" },
                  `char:${ch.id}`,
                  { label: ch.speaker, kind: charKind, id: charEntity.id, direction: "down" },
                )}
              >↓</button>
            </>
          )}
          {marks?.author && charKind && charEntity && (
            <button
              type="button"
              className="sb-mbtn sb-author-btn"
              data-testid="sb-author-rename-char-toggle"
              aria-expanded={renameCharOpen}
              disabled={authorDisabled}
              onClick={() => { setRenameCharOpen((v) => !v); setAddCharOpen(false); setAddLineOpen(false); }}
            >
              Rename
            </button>
          )}
          {marks?.author && charKind && charEntity && (
            <ConfirmRemoveButton
              label="Remove"
              confirmText={`Remove "${ch.speaker}"?`}
              title={`Remove ${ch.speaker} on the review branch`}
              disabled={authorDisabled}
              testId="sb-author-remove-char"
              onConfirm={() => void marks.author!(
                { action: "character-remove", kind: charKind, id: charEntity.id },
                `char:${ch.id}`,
                { label: ch.speaker, kind: charKind, id: charEntity.id },
              )}
            />
          )}
          {marks?.author && (
            <button type="button" className="sb-mbtn sb-author-btn" data-testid="sb-author-add-char-toggle"
              aria-expanded={addCharOpen} disabled={authorDisabled} onClick={() => { setAddCharOpen((v) => !v); setRenameCharOpen(false); setAddLineOpen(false); }}>
              + Add character
            </button>
          )}
          {marks?.author && speakerId && (
            <button type="button" className="sb-mbtn sb-author-btn" data-testid="sb-author-add-char-line-toggle"
              aria-expanded={addLineOpen} disabled={authorDisabled} onClick={() => { setAddLineOpen((v) => !v); setAddCharOpen(false); setRenameCharOpen(false); }}>
              + Add line
            </button>
          )}
          {ch.entity && <span className="sb-mono">{fmtSource(ch.entity.source)}</span>}
        </div>
      </header>
      {renameCharOpen && marks?.author && charKind && charEntity && (
        <RenameCharacterForm
          kind={charKind}
          id={charEntity.id}
          initialName={ch.speaker}
          initialDesc={initialDesc}
          busy={authorDisabled}
          onSave={async (p) => Boolean(await marks.author!(p, `char:${ch.id}`, {
            label: p.displayName ?? ch.speaker,
            kind: p.kind,
            id: p.id,
            ...(p.newId ? { newId: p.newId } : {}),
          }))}
          onCancel={() => setRenameCharOpen(false)}
        />
      )}
      {addCharOpen && marks?.author && (
        <AddCharacterForm
          busy={authorDisabled}
          onSave={async (p) => Boolean(await marks.author!(p, `char:${ch.id}`, { label: p.displayName, kind: p.kind, id: p.id }))}
          onCancel={() => setAddCharOpen(false)}
        />
      )}
      {addLineOpen && marks?.author && speakerId && (
        <AuthorAddLineForm
          defaultSpeaker={speakerId}
          lockSpeaker
          busy={authorDisabled}
          onSave={async (p) => Boolean(await marks.author!(p, `char:${ch.id}`, { label: p.text.slice(0, 40), speakerName: ch.speaker, id: `${p.speaker}.${p.key}` }))}
          onCancel={() => setAddLineOpen(false)}
        />
      )}
      <AuthorResultBanner m={marks} match={(s) => s === `char:${ch.id}`} />
      {progress && <ProgressBarRow entry={progress} onOpen={onProgress} compact testId={`sb-sheet-progress-${ch.id}`} />}

      {ch.card ? (
        <section className="sb-voice" data-testid="sb-voice-card">
          <h4 className="sb-h">Voice card <span className="sb-mono">{fmtSource(ch.card.source)}</span></h4>
          <dl className="sb-card-meta">
            {d.who && <><dt>Who</dt><dd>{plainText(String(d.who))}</dd></>}
            {d.pronoun && <><dt>Pronoun</dt><dd>{String(d.pronoun)}</dd></>}
            {d.playerWord && <><dt>Calls player</dt><dd>{[d.playerWord, ...(d.callsPlayer ?? [])].join(", ")}</dd></>}
            {neverSays.length > 0 && <><dt>Never says</dt><dd>{neverSays.join(", ")}</dd></>}
            {Array.isArray(d.samples) && d.samples.length > 0 && <><dt>Samples</dt><dd>{d.samples.map((x: unknown) => plainText(String(x))).join(" / ")}</dd></>}
          </dl>
        </section>
      ) : <p className="sb-empty sb-empty-sm">No voice card for {ch.speaker}.</p>}

      {rivalIds.length > 0 && (
        <SheetSection title="Rivals" n={rivalIds.length}>
          {rivalIds.map((rid) => {
            const tr = idx.get("trader", rid);
            return <li key={rid}>{tr ? renderChip(tr) : <span className="sb-dangling">{rid}</span>}</li>;
          })}
        </SheetSection>
      )}

      {linkedTargets.length > 0 && (
        <SheetSection title="Links" n={linkedTargets.length}>
          {linkedTargets.map((lk, i) => (
            <li key={`${lk.rel}:${lk.raw}:${i}`}>
              <span className="sb-rel-name">{lk.rel.replace(/_/g, " ")}</span>
              {lk.ent ? renderChip(lk.ent) : <span className="sb-dangling">{lk.raw}</span>}
            </li>
          ))}
        </SheetSection>
      )}

      <SheetSection title="Lines" n={ch.lines.length}>
        {ch.lines.map((l) => (
          <LineRow
            key={l.id}
            line={l}
            renderChip={renderChip}
            onReview={onReview}
            marks={marks}
            ownerSlot={`char:${ch.id}`}
            relIndex={relIndexById.get(l.id)}
            relCount={relLines.length}
            speakerOptions={traderOptions}
          />
        ))}
      </SheetSection>

      <SheetFindings findings={ownFindings} />
    </article>
  );
}

/** Enemy sheet (Cast tab): name + CONTENT_BREADTH look line, missing-description flag, spawns, drops, quests, findings. */
export function EnemySheet({ enemy, idx, findings, renderChip, onReview, progress, onProgress, marks }: {
  enemy: SbEntity; idx: EntityIndex; findings: SbFinding[]; renderChip: ChipRenderer; onReview: (e: SbEntity) => void;
  progress?: ProgressEntry | null; onProgress?: ProgressOpenHandler; marks?: MarksApi;
}) {
  renderChip = titled(renderChip);
  const s = useMemo(() => enemySheetData(enemy, idx, findings), [enemy, idx, findings]);
  const d = enemy.data ?? {};

  return (
    <article className="sb-sheet" data-testid={`sb-sheet-enemy-${enemy.id}`}>
      <header className="sb-sheet-head">
        <h3>{enemy.display} <span className="sb-kind">{d.boss ? "boss enemy" : "enemy"}</span></h3>
        <div className="sb-sheet-meta">
          <span className="sb-tag">HP {d.hp ?? "?"}</span>
          <span className="sb-tag">ATK {d.attack ?? "?"}</span>
          <span className="sb-tag">DEF {d.defense ?? "?"}</span>
          {d.xp != null && <span className="sb-tag">XP {d.xp}</span>}
          <span className="sb-mono">{fmtSource(enemy.source)}</span>
        </div>
      </header>
      {progress && <ProgressBarRow entry={progress} onOpen={onProgress} compact testId={`sb-sheet-progress-enemy-${enemy.id}`} />}

      <section className="sb-section">
        <h4 className="sb-h">Description &amp; look</h4>
        {s.missingDescription ? (
          <p className="sb-flag-warn" data-testid="sb-enemy-no-desc">Missing description in enemies.json (only name + look line exist).</p>
        ) : (
          <p className="sb-quote">{String(d.description)}</p>
        )}
        {s.look ? (
          <div className="sb-sheet-look">
            <span className="sb-rel-name">CONTENT_BREADTH look</span>
            <p className="sb-quote">{String(s.look.data?.text ?? "")}</p>
          </div>
        ) : <p className="sb-empty sb-empty-sm">No CONTENT_BREADTH look line.</p>}
      </section>

      <SheetSection title="Spawns at" n={s.spawns.length}>
        {s.spawns.map((sp, i) => (
          <li key={`${sp.location.id}:${i}`}>
            {renderChip(sp.location)}
            <span className="sb-win">{sp.boss ? `boss at ${sp.minS ?? "?"}s` : fmtWindow(sp.minS, sp.maxS)}</span>
          </li>
        ))}
      </SheetSection>

      <SheetSection title="Drops" n={s.drops.length}>
        {s.drops.map((it) => <li key={it.id}>{renderChip(it)}</li>)}
      </SheetSection>

      <SheetSection title="Quests &amp; contracts" n={s.quests.length + s.contracts.length}>
        {s.quests.map((q) => <li key={q.id}>{renderChip(q)}</li>)}
        {s.contracts.map((c) => <li key={c.id}>{renderChip(c)}</li>)}
      </SheetSection>

      {s.lines.length > 0 && (
        <SheetSection title="Text lines" n={s.lines.length}>
          {s.lines.map((l) => <LineRow key={l.id} line={l} renderChip={renderChip} onReview={onReview} marks={marks} ownerSlot={`enemy:${enemy.id}`} />)}
        </SheetSection>
      )}
      <AuthorResultBanner m={marks} match={(slot) => slot === `enemy:${enemy.id}`} />

      <SheetFindings findings={s.findings} />
    </article>
  );
}

/** Item sheet (Items tab): description y/n, sources (loot/trader/recipe/node), uses (quests/contracts/recipes/rooms), lines, findings. */
export function ItemSheet({ item, idx, findings, renderChip, onReview, progress, onProgress, marks }: {
  item: SbEntity; idx: EntityIndex; findings: SbFinding[]; renderChip: ChipRenderer; onReview: (e: SbEntity) => void;
  progress?: ProgressEntry | null; onProgress?: ProgressOpenHandler; marks?: MarksApi;
}) {
  renderChip = titled(renderChip);
  const s = useMemo(() => itemSheetData(item, idx, findings), [item, idx, findings]);
  const d = item.data ?? {};

  return (
    <article className="sb-sheet" data-testid={`sb-sheet-item-${item.id}`}>
      <header className="sb-sheet-head">
        <h3>{item.display} <span className="sb-kind">item · {item.id}</span></h3>
        <div className="sb-sheet-meta">
          {d.category && <span className="sb-tag">{String(d.category)}</span>}
          {d.tier != null && <span className="sb-tag">tier {String(d.tier)}</span>}
          {d.base_value != null && <span className="sb-tag">val {String(d.base_value)}</span>}
          <span className={`sb-tag ${s.hasDescription ? "sb-st-owner-ok" : "sb-cat-missing"}`} data-testid="sb-item-desc-yn">
            description: {s.hasDescription ? "yes" : "no"}
          </span>
          {s.isUnobtainable && <span className="sb-tag sb-cat-broken">#13 unobtainable</span>}
          {s.isOrphan && <span className="sb-tag sb-cat-inconsistent">#14 orphan</span>}
          {s.isNoStory && <span className="sb-tag sb-cat-missing">#15 no story</span>}
          <span className="sb-mono">{fmtSource(item.source)}</span>
        </div>
      </header>
      {progress && <ProgressBarRow entry={progress} onOpen={onProgress} compact testId={`sb-sheet-progress-item-${item.id}`} />}

      <section className="sb-section">
        <h4 className="sb-h">Description</h4>
        {s.hasDescription ? <p className="sb-quote">{String(d.description)}</p> : <p className="sb-empty sb-empty-sm">No description in items.json.</p>}
      </section>

      <SheetSection title="Sources (loot, trader stock, recipe, node)" n={s.sources.length} empty="No source found (not in loot, trader stock, recipes, or nodes).">
        {s.sources.map((src, i) => (
          <li key={`${src.kind}:${src.id}:${src.rel}:${i}`}>
            <span className="sb-rel-name">{src.rel.replace(/_/g, " ")}</span>
            {src.entity ? renderChip(src.entity) : <span className="sb-tag">{src.kind}: {src.label}</span>}
          </li>
        ))}
      </SheetSection>

      <SheetSection title="Uses (quests, contracts, recipes, upgrades)" n={s.uses.length} empty="Not used by any quest, contract, recipe, or upgrade.">
        {s.uses.map((u, i) => (
          <li key={`${u.kind}:${u.id}:${u.rel}:${i}`}>
            <span className="sb-rel-name">{u.rel.replace(/_/g, " ")}</span>
            {u.entity ? renderChip(u.entity) : <span className="sb-tag">{u.kind}: {u.label}</span>}
          </li>
        ))}
      </SheetSection>

      {s.lines.length > 0 && (
        <SheetSection title="Text lines" n={s.lines.length}>
          {s.lines.map((l) => <LineRow key={l.id} line={l} renderChip={renderChip} onReview={onReview} marks={marks} ownerSlot={`item:${item.id}`} />)}
        </SheetSection>
      )}
      <AuthorResultBanner m={marks} match={(slot) => slot === `item:${item.id}`} />

      <SheetFindings findings={s.findings} />
    </article>
  );
}
