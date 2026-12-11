import { useCallback, useEffect, useRef, useState } from "react";
import { Field } from "./TeamActions";
import { listAvailableProviders, loadOfferedModels, type OfferedModels, loadRunnerSettings, saveRunnerSettings, loadRunnerUsage, loadDisabledProviders, saveDisabledProviders, type RunnerProviderSettings, type RunnerUsage } from "./paseoProviders";
import { sortProviders, providerState, type CatalogProvider } from "./paseoProvidersLogic";

/** Runner & Providers: edits the `runner` block of ~/.vibesquad/settings.json (merged server-side, other keys untouched) and shows usage rollups. */
const csv = (v?: string[]) => (v ?? []).join(", ");
const splitCsv = (v: string) => v.split(",").map((x) => x.trim()).filter(Boolean);
export function RunnerSettingsSection() {
  const [rows, setRows] = useState<(CatalogProvider & { version?: string })[]>([]);
  const [draft, setDraft] = useState<Record<string, RunnerProviderSettings>>({});
  const [path, setPath] = useState("");
  const [usage, setUsage] = useState<RunnerUsage | null>(null);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [disabled, setDisabled] = useState<string[]>([]);
  const [offered, setOffered] = useState<Record<string, OfferedModels>>({});
  const [probing, setProbing] = useState(false);
  const refreshOffered = useCallback(async (refresh: boolean) => {
    setProbing(true);
    try {
      setOffered((await loadOfferedModels(refresh)).providers ?? {});
    } catch {
      /* keep the last list; the probe is best-effort */
    } finally {
      setProbing(false);
    }
  }, []);
  useEffect(() => {
    void refreshOffered(false);
  }, [refreshOffered]);

  const load = useCallback(async (force = false) => {
    setErr("");
    try {
      const [prov, set, use] = await Promise.all([listAvailableProviders(), loadRunnerSettings(), loadRunnerUsage(force)]);
      setRows(sortProviders((prov.providers ?? []) as (CatalogProvider & { version?: string })[]));
      setDraft(set.runner.providers);
      setPath(set.path);
      setUsage(use);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    void loadDisabledProviders().then(setDisabled).catch(() => {});
  }, []);
  const disabledRef = useRef<string[]>([]);
  disabledRef.current = disabled;
  const toggleDisabled = async (id: string, off: boolean) => {
    setErr("");
    // Compute from the latest list (a ref, updated at once), not the render's closure: two quick toggles must both stick.
    const next = off ? [...new Set([...disabledRef.current, id])] : disabledRef.current.filter((x) => x !== id);
    disabledRef.current = next;
    setDisabled(next);
    try {
      setDisabled(await saveDisabledProviders(next));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => {
    void load();
  }, [load]);

  const patch = (id: string, p: RunnerProviderSettings) => setDraft((d) => ({ ...d, [id]: { ...d[id], ...p } }));
  const save = async () => {
    setBusy(true);
    setErr("");
    setMsg("");
    try {
      const saved = await saveRunnerSettings({ providers: draft });
      setDraft(saved.providers);
      setMsg("Saved runner settings.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="paseo-panel-runner" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="muted small">
        Providers the VS runner can start, found by probing the installed CLIs. Extra models and modes are saved to <code>{path || "~/.vibesquad/settings.json"}</code> (other keys are kept).
      </div>
      {err && <div className="stat-alert small" data-testid="runner-settings-error">{err}</div>}
      {msg && <div className="small" data-testid="runner-settings-notice" style={{ color: "var(--cyan-t)" }}>✓ {msg}</div>}
      {rows.map((p) => {
        const st = providerState(p);
        const d = draft[p.provider] ?? {};
        return (
          <div key={p.provider} className="ts-team" data-testid={`runner-provider-${p.provider}`} style={{ padding: "8px 10px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <b>{p.provider}</b>
              <span className={`pill diag ${st.tone}`} title={p.error ?? ""}>{st.label}</span>
              {p.version && <span className="muted small">{p.version}</span>}
              <label style={{ display: "flex", alignItems: "center", gap: 4, marginLeft: "auto" }}>
                <input type="checkbox" data-testid={`runner-enabled-${p.provider}`} checked={d.enabled !== false} onChange={(e) => patch(p.provider, { enabled: e.target.checked })} />
                <span className="small">Enabled</span>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 4 }} title="Never route a Lead, Buddy or worker here (providers.disabled in profiles.json); applies like a permanent cap, clear to restore the usual order">
                <input type="checkbox" data-testid={`provider-disabled-${p.provider}`} checked={disabled.includes(p.provider)} onChange={(e) => void toggleDisabled(p.provider, e.target.checked)} />
                <span className="small">Never route here</span>
              </label>
            </div>
            <div data-testid={`runner-offered-${p.provider}`} style={{ marginTop: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span className="field-label">OFFERED MODELS ({offered[p.provider]?.models.length ?? 0})</span>
                {offered[p.provider]?.probed && (
                  <>
                    <span className="muted small" data-testid={`runner-offered-source-${p.provider}`} title={offered[p.provider]?.error ?? ""}>
                      {offered[p.provider]?.source === "probe" ? "from CLI" : offered[p.provider]?.source === "cache" ? "last good list" : "built-in list"}
                      {offered[p.provider]?.error ? ` · probe failed: ${offered[p.provider]?.error}` : ""}
                    </span>
                    <button type="button" className="btn ghost small" data-testid={`runner-offered-refresh-${p.provider}`} disabled={probing} onClick={() => void refreshOffered(true)}>
                      {probing ? "Refreshing…" : "Refresh"}
                    </button>
                  </>
                )}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 4 }}>
                {(offered[p.provider]?.models ?? []).map((m) => (
                  <span key={m.id} className="def-badge" title={m.id}>{m.label === m.id ? m.id : `${m.label} · ${m.id}`}</span>
                ))}
                {!(offered[p.provider]?.models.length) && <span className="muted small">none reported</span>}
              </div>
            </div>
            <div className="row2" style={{ marginTop: 6 }}>
              <Field label="EXTRA MODELS (comma-separated)">
                <input data-testid={`runner-models-${p.provider}`} value={csv(d.models)} onChange={(e) => patch(p.provider, { models: splitCsv(e.target.value) })} />
              </Field>
              <Field label="EXTRA MODES (comma-separated)">
                <input data-testid={`runner-modes-${p.provider}`} value={csv(d.modes)} onChange={(e) => patch(p.provider, { modes: splitCsv(e.target.value) })} />
              </Field>
              <Field label="DEFAULT MODEL">
                <input data-testid={`runner-default-model-${p.provider}`} value={d.defaultModel ?? ""} onChange={(e) => patch(p.provider, { defaultModel: e.target.value })} />
              </Field>
            </div>
          </div>
        );
      })}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" className="btn ok small" data-testid="runner-settings-save" disabled={busy} onClick={() => void save()}>
          {busy ? "Saving…" : "Save runner settings"}
        </button>
        <button type="button" className="btn ghost small" onClick={() => void load(true)}>Reload</button>
      </div>
      <div className="ts-team" data-testid="runner-usage" style={{ padding: "8px 10px" }}>
        <div className="field-label">RUNNER USAGE ({usage?.files ?? 0} agent logs · {usage?.totals.turns ?? 0} turns · ${(usage?.totals.costUsd ?? 0).toFixed(2)})</div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
          {(usage?.byModel ?? []).map((m) => (
            <span key={m.model} className="def-badge"><b>{m.model}</b> {m.turns} turns · ${m.costUsd.toFixed(2)}</span>
          ))}
          {(usage?.byLane ?? []).map((l) => (
            <span key={"l" + l.lane} className="def-badge"><b>{l.lane || "(no lane)"}</b> ${l.costUsd.toFixed(2)}</span>
          ))}
        </div>
        {usage && <div className="muted small" style={{ marginTop: 4 }}>{usage.note}</div>}
      </div>
    </div>
  );
}

/** Header usage chip: spend per provider from the runner usage rollup (/__vibesquad/providers/usage). */
export function RunnerUsageHeaderChip({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const [rows, setRows] = useState<{ provider: string; costUsd: number }[]>([]);

  useEffect(() => {
    let alive = true;
    loadRunnerUsage()
      .then((u) => {
        if (alive) setRows((u.byProvider ?? []).filter((r) => r.costUsd > 0).sort((a, b) => b.costUsd - a.costUsd));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  if (rows.length === 0) return null;

  return (
    <button
      type="button"
      className="tchip"
      data-testid="header-usage-chip"
      onClick={onOpenSettings}
      title="Runner spend by provider (click to open Settings)"
      style={{ display: "inline-flex", alignItems: "center", gap: 8 }}
    >
      {rows.slice(0, 3).map((r) => (
        <span key={r.provider} style={{ color: "var(--cyan-t)", fontWeight: 700 }}>
          {r.provider}: ${r.costUsd.toFixed(2)}
        </span>
      ))}
    </button>
  );
}
