// PR22 B7: desktop Simulator + Flag ledger. Runs the same path model as `vs story path` and GET /path
// (server/storybook/path.mjs) on the index the workspace already polls, so a Jump to lists the CLI's steps.
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  actionsFor, applyAction, buildPathModel, describeBlocker, describeMissing, describeStep, findPath, flagFindings, flagLedger,
  initialState, ledgerSources, parseFlagPreset, PathError, resolveStart,
  type FlagPreset, type PathIndex, type PathModel, type PathResult, type PathStep, type WalkAction, type WalkState,
} from "../../server/storybook/path.mjs";
import type { StudioFinding, StudioIndexData } from "./studioTypes";

const show = (value: unknown) => JSON.stringify(value) ?? "—";
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The simulator action a path step took (steps carry kind plus choice index / outcome / talk target). */
function actionFor(actions: WalkAction[], step: PathStep) {
  return actions.find(action => action.available && action.kind === step.kind && (
    step.kind === "choice" ? action.index === step.index :
    step.kind === "outcome" ? action.outcome === step.outcome :
    step.kind === "talk" ? action.to === step.to && action.quest === step.quest : true));
}

type StartInfo = { ok: true; label: string } | { ok: false; code: string; message: string; candidates: string[] };

/** Start picker groups: any dialogue (at its start), dialogue node or quest, the same IDs `vs story path --from` takes. */
const START_GROUPS = [["dialogue", "Dialogues"], ["dialogue-node", "Dialogue nodes"], ["quest", "Quests"]] as const;

export function StudioSimulator({ index, findings, seq, canOpen, onSelect, ledgerFlag, onLedgerFlag }: {
  index: StudioIndexData; findings: StudioFinding[]; seq: string; canOpen: (id: string) => boolean; onSelect: (id: string) => void;
  ledgerFlag: string; onLedgerFlag: (id: string) => void;
}) {
  const data = index as unknown as PathIndex;
  const model = useMemo<PathModel>(() => buildPathModel(data), [data]);
  const ledger = useMemo(() => flagLedger(data).map(row => ({
    row, setBy: ledgerSources(row.sets), readBy: ledgerSources(row.reads), findings: flagFindings(row, findings),
  })), [data, findings]);
  const starts = useMemo(() => START_GROUPS.map(([kind, label]) => ({
    kind, label, ids: Object.values(data.symbols).filter(symbol => symbol.kind === kind && !symbol.deleted).map(symbol => symbol.id).sort(),
  })).filter(group => group.ids.length), [data]);
  const targets = useMemo(() => {
    const ids = new Set<string>();
    for (const symbol of Object.values(data.symbols)) {
      if (symbol.deleted || !["quest", "dialogue", "dialogue-node"].includes(symbol.kind)) continue;
      ids.add(symbol.id);
      if (symbol.kind === "quest") for (const outcome of symbol.data.outcomes ?? []) ids.add(`${symbol.id}#${outcome.id}`);
    }
    return [...ids].sort();
  }, [data]);

  const [startChoice, setStartChoice] = useState("");
  const [raw, setRaw] = useState<Record<string, string>>({});
  const [target, setTarget] = useState("");
  const [path, setPath] = useState<{ result?: PathResult; error?: string; to: string } | null>(null);
  const [history, setHistory] = useState<WalkState[]>([]);
  const [playError, setPlayError] = useState("");

  // Auto start (gameStart, else the single un-entered dialogue). Ambiguous or broken: the owner must pick.
  const auto = useMemo<StartInfo>(() => {
    try {
      const start = resolveStart(model);
      return { ok: true, label: `${start.node ?? start.id} (${start.source})` };
    } catch (error) {
      const failure = error instanceof PathError ? error : null;
      return { ok: false, code: failure?.code ?? "error", message: messageOf(error), candidates: failure?.candidates ?? [] };
    }
  }, [model]);
  // A picked start that a live edit deleted falls back to the auto start (or the explicit-pick prompt).
  const from = startChoice && starts.some(group => group.ids.includes(startChoice)) ? startChoice : undefined;
  const couldStart = (id: string) => !auto.ok && (auto.candidates.includes(id) ||
    auto.candidates.includes(`${id}#${String(data.symbols[id]?.data.start)}`));
  const preset = useMemo<{ value?: FlagPreset; error?: string }>(() => {
    const entries = Object.entries(raw).filter(([, value]) => value !== "");
    try {
      return { value: parseFlagPreset(data, Object.fromEntries(entries)) };
    } catch (error) {
      return { error: messageOf(error) };
    }
  }, [data, raw]);
  const presetKey = show(preset.value ?? null);
  const fresh = useMemo<{ state?: WalkState; error?: string }>(() => {
    if (!preset.value) return { error: preset.error };
    if (!from && !auto.ok) return {};
    try {
      return { state: initialState(model, resolveStart(model, from), preset.value) };
    } catch (error) {
      return { error: messageOf(error) };
    }
    // presetKey stands in for preset.value (a new object on every parse).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, from, auto.ok, presetKey]);
  // A new index, start or preset restarts the walk; the shown Jump to result belongs to the old inputs.
  useEffect(() => { setHistory([]); setPlayError(""); }, [fresh]);
  useEffect(() => { setPath(null); }, [model, from, presetKey]);
  const state = history.at(-1) ?? fresh.state;
  const node = state?.node ? model.nodes.get(state.node) : null;
  const actions = useMemo(() => state ? actionsFor(model, state) : [], [model, state]);

  const take = (action: WalkAction) => {
    if (!state) return;
    try {
      setHistory(current => [...current, applyAction(model, state, action)]);
      setPlayError("");
    } catch (error) {
      setPlayError(messageOf(error));
    }
  };
  function jump(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const to = target.trim();
    if (!to) return;
    try {
      setPath({ to, result: findPath(data, { to, from, flags: preset.value ?? {}, model }) });
    } catch (error) {
      setPath({ to, error: messageOf(error) });
    }
  }
  /** Walk the found steps in the simulator from the start, one state per step (Back undoes them one by one). */
  function play(result: PathResult) {
    if (!fresh.state) return;
    const walked: WalkState[] = [];
    let current = fresh.state;
    for (const step of result.steps) {
      const action = actionFor(actionsFor(model, current), step);
      if (!action) { setPlayError(`Could not replay "${describeStep(step)}".`); return; }
      current = applyAction(model, current, action);
      walked.push(current);
    }
    setHistory(walked);
    setPlayError("");
  }
  const flagLocked = (action: WalkAction) => action.broken ? `Missing target ${action.ref}` : `Needs ${describeMissing(action.missing)}`;

  const pick = (id: string) => canOpen(id)
    ? <button type="button" className="sb-btn studio-ledger-id" onClick={() => onSelect(id)}>{id}</button>
    : <span className="sb-mono">{id}</span>;
  const ids = (list: string[]) => list.length ? <ul className="studio-ledger-ids">{list.map(id => <li key={id}>{pick(id)}</li>)}</ul> : <small>—</small>;

  return <section className="studio-panel studio-sim" aria-labelledby="studio-sim-title" data-testid="studio-simulator" data-seq={seq}>
    <div className="studio-sim-col">
      <h3 id="studio-sim-title">Simulator</h3>
      <div className="studio-sim-controls">
        <label>Start
          <select data-testid="studio-sim-start" value={from ?? ""} onChange={event => setStartChoice(event.target.value)}
            aria-invalid={!from && !auto.ok || undefined}>
            {auto.ok ? <option value="">Game start: {auto.label}</option> : <option value="" disabled>Choose a start…</option>}
            {starts.map(group => <optgroup key={group.kind} label={group.label}>
              {group.ids.map(id => <option key={id} value={id}>{id}{couldStart(id) ? " (could start)" : ""}</option>)}
            </optgroup>)}
          </select>
        </label>
        {!from && !auto.ok && <p className="sb-err" role="alert" data-testid="studio-sim-start-needed">{auto.message}</p>}
      </div>
      {fresh.error && <p className="sb-err" role="alert">{fresh.error}</p>}
      {state && <div className="studio-sim-walk" data-testid="studio-sim-walk">
        <div className="studio-sim-node">
          {node
            ? <>
              <p className="sb-mono">
                {canOpen(node.id) ? <button type="button" className="sb-btn" onClick={() => onSelect(node.id)}>{node.id}</button> : node.id}
                {node.speaker && <> · {node.speaker}</>}
              </p>
              <blockquote className="sb-quote" data-testid="studio-sim-text">{node.text || "…"}</blockquote>
            </>
            : <p data-testid="studio-sim-text">Between conversations.</p>}
        </div>
        <ul className="studio-sim-actions" aria-label="Actions">
          {actions.map((action, i) => <li key={i} className={action.available ? "" : "is-locked"}>
            <button type="button" className="sb-btn" disabled={!action.available} onClick={() => take(action)}
              data-locked={action.available ? undefined : "true"}>{action.text}</button>
            {!action.available && <small className="studio-sim-lock" data-testid="studio-sim-lock">🔒 {flagLocked(action)}</small>}
          </li>)}
          {!actions.length && <li><small>No actions from here.</small></li>}
        </ul>
        <div className="studio-actions">
          <button type="button" className="sb-btn" disabled={!history.length} onClick={() => setHistory(current => current.slice(0, -1))}>Back a step</button>
          <button type="button" className="sb-btn" disabled={!history.length} onClick={() => setHistory([])}>Restart</button>
          {state.done.length > 0 && <small className="sb-mono">Done: {state.done.join(", ")}</small>}
        </div>
        {playError && <p className="sb-err" role="alert">{playError}</p>}
      </div>}
    </div>
    <div className="studio-sim-col">
      <h3 id="studio-jump-title">Jump to</h3>
      <form className="studio-sim-jump" onSubmit={jump} aria-labelledby="studio-jump-title">
        <label>Target
          <input type="search" list="studio-sim-targets" data-testid="studio-sim-target" placeholder="quest.id#outcome or dlg.id#node"
            value={target} onChange={event => setTarget(event.target.value)} />
        </label>
        <datalist id="studio-sim-targets">{targets.map(id => <option key={id} value={id} />)}</datalist>
        <button type="submit" className="sb-btn" disabled={!target.trim() || (!from && !auto.ok) || !preset.value}>Find path</button>
      </form>
      {path && <div className="studio-sim-path" data-testid="studio-sim-path" role="status">
        {path.error && <p className="sb-err">{path.error}</p>}
        {path.result?.found && <>
          <ol data-testid="studio-sim-steps">{path.result.steps.map((step, i) => <li key={i}>{describeStep(step)}</li>)}</ol>
          {!path.result.steps.length && <p>Already there at the start.</p>}
          <p className="sb-mono" data-testid="studio-sim-needs">Needs: {Object.entries(path.result.needs ?? {}).map(([id, value]) => `${id}=${show(value)}`).join(", ") || "no flags"}</p>
          <button type="button" className="sb-btn" onClick={() => play(path.result!)}>Play this path</button>
        </>}
        {path.result && !path.result.found && <>
          <p>No path to {path.to}{path.result.limited ? " within the search limit" : ""}.</p>
          <ul data-testid="studio-sim-blockers">{(path.result.blockers ?? []).map((item, i) => <li key={i} className="sb-err">{describeBlocker(item)}</li>)}</ul>
        </>}
      </div>}
    </div>
    <div className="studio-sim-col studio-sim-ledger">
      <h3 id="studio-ledger-title">Flag ledger</h3>
      {preset.error && <p className="sb-err" role="alert">{preset.error}</p>}
      {!ledger.length && <p>No flags declared.</p>}
      {ledger.length > 0 && <table className="studio-ledger" aria-labelledby="studio-ledger-title" data-testid="studio-ledger">
        <thead><tr>
          <th scope="col">Flag</th><th scope="col">Type</th><th scope="col">Default</th><th scope="col">Preset</th><th scope="col">Now</th>
          <th scope="col">Set by</th><th scope="col">Read by</th><th scope="col">Findings</th>
        </tr></thead>
        <tbody>{ledger.map(({ row, setBy, readBy, findings: rowFindings }) => {
          const now = state?.flags[row.id];
          const changed = state && now !== row.default;
          const value = raw[row.id] ?? "";
          const setRaw_ = (next: string) => setRaw(current => ({ ...current, [row.id]: next }));
          return <tr key={row.id} data-flag={row.id} aria-selected={ledgerFlag === row.id} className={ledgerFlag === row.id ? "is-highlighted" : ""}>
            <th scope="row">
              <button type="button" className="sb-btn studio-ledger-flag" aria-pressed={ledgerFlag === row.id}
                title="Highlight setters and readers in the graph" onClick={() => onLedgerFlag(ledgerFlag === row.id ? "" : row.id)}>{row.id}</button>
            </th>
            <td className="sb-mono" data-testid="studio-ledger-type">{row.type ?? "?"}</td>
            <td className="sb-mono" data-testid="studio-ledger-default">{show(row.default)}</td>
            <td>{row.type === "bool"
              ? <select aria-label={`Preset ${row.id}`} value={value} onChange={event => setRaw_(event.target.value)}>
                <option value="">default</option><option value="true">true</option><option value="false">false</option>
              </select>
              : <input aria-label={`Preset ${row.id}`} type={row.type === "int" ? "number" : "text"} step={1} placeholder="default"
                value={value} onChange={event => setRaw_(event.target.value)} />}</td>
            <td className={`sb-mono${changed ? " is-changed" : ""}`} data-testid="studio-ledger-now">{state ? show(now) : "—"}</td>
            <td data-testid="studio-ledger-set-by">{ids(setBy)}</td>
            <td data-testid="studio-ledger-read-by">{ids(readBy)}</td>
            <td data-testid="studio-ledger-findings">{rowFindings.length
              ? <ul className="studio-ledger-findings">{rowFindings.map(finding =>
                <li key={finding.id} className={`sb-sev-${finding.severity}`} data-rule={finding.rule} title={finding.message}>
                  <strong>{finding.rule}</strong> <span className="sb-mono">{finding.subject.id}</span>
                  <small>{finding.message}</small>
                </li>)}</ul>
              : <small>—</small>}</td>
          </tr>;
        })}</tbody>
      </table>}
    </div>
  </section>;
}
