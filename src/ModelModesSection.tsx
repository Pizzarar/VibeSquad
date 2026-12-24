import { useEffect, useState } from "react";
import {
  fetchProviderModes, updateProviderMode,
  type ProviderRoutingModes, type RoutingMode, type RoutingModeUpdate,
} from "./paseoProviders";

const MODES: RoutingMode[] = ["active", "manual-only", "off"];
const LABELS: Record<RoutingMode, string> = { active: "Active", "manual-only": "Manual", off: "Off" };

// The ref survives closing Settings while a write is in flight. The next mount
// reads after those writes settle, so reopening Settings cannot start a race.
const writeQueue = { current: Promise.resolve() };

function ModePill({ label, mode, ceiling = "active", constrained = false, onChange }: {
  label: string;
  mode: RoutingMode;
  ceiling?: RoutingMode;
  constrained?: boolean;
  onChange: (mode: RoutingMode) => void;
}) {
  const ceilingIndex = MODES.indexOf(ceiling);
  const selected = MODES[Math.max(MODES.indexOf(mode), ceilingIndex)];
  return (
    <div className="model-mode-pill" role="group" aria-label={label} data-constrained={constrained || undefined}>
      {MODES.map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={option === selected}
          disabled={MODES.indexOf(option) < ceilingIndex}
          onClick={() => { if (option !== selected) onChange(option); }}
        >
          {LABELS[option]}
        </button>
      ))}
    </div>
  );
}

export function ModelModesSection({ showHeading = true }: { showHeading?: boolean }) {
  const [server, setServer] = useState<ProviderRoutingModes | null>(null);
  const [pending, setPending] = useState<RoutingModeUpdate[]>([]);
  const [error, setError] = useState<{ summary: string; detail: string } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    void writeQueue.current.then(fetchProviderModes).then(
      (payload) => { if (live) setServer(payload); },
      (err) => {
        if (live) {
          setError({
            summary: "Could not load model settings. Check that VibeSquad is running, then try again.",
            detail: String(err?.message ?? err),
          });
        }
      },
    );
    return () => { live = false; };
  }, [loadAttempt]);

  const change = (update: RoutingModeUpdate) => {
    setError(null);
    setPending((changes) => [...changes, update]);
    const removePending = () => setPending((changes) => changes.filter((change) => change !== update));
    writeQueue.current = writeQueue.current.then(async () => {
      try {
        setServer(await updateProviderMode(update));
      } catch (err) {
        setError({
          summary: "Could not save that change. Wait a moment and try again.",
          detail: err instanceof Error ? err.message : String(err),
        });
        removePending();
        // A lost response may follow a successful write. Read back before
        // applying the next edit, and keep the last confirmed view if offline.
        await fetchProviderModes().then(setServer, () => {});
        return;
      }
      removePending();
    });
  };

  const optimistic = { provider: new Map<string, RoutingMode>(), model: new Map<string, RoutingMode>() };
  for (const { target, id, mode } of pending) optimistic[target].set(id, mode);

  return (
    <section className="model-modes" data-testid="model-modes-section" data-setting-id="runner-providers" aria-label="Models & Providers">
      {showHeading && <h3>Models &amp; Providers</h3>}
      <p className="model-mode-hint">Active lets VibeSquad pick it automatically. Manual lets you choose it yourself. Off turns it off.</p>
      {error && (
        <div className="stat-alert" role="alert">
          <span>{error.summary}</span>
          {error.detail && (
            <details className="small">
              <summary>Details</summary>
              <code>{error.detail}</code>
            </details>
          )}
          {!server && <button type="button" className="btn" onClick={() => { setError(null); setLoadAttempt((n) => n + 1); }}>Retry</button>}
        </div>
      )}
      {!server && !error && <p role="status">Loading models…</p>}
      {server?.providers.length === 0 && <p>No providers are registered.</p>}
      {server?.providers.map((provider) => {
        const saving = optimistic.provider.has(provider.id) || provider.models.some((model) => optimistic.model.has(model.id));
        return (
          <article key={provider.id} className="model-mode-card" aria-busy={saving}>
            <div className="model-mode-row">
              <div>
                <h4>{provider.label}</h4>
                <div className="model-mode-hint">
                  {provider.kind === "pool" ? ["Route pool", provider.runner, provider.family].filter(Boolean).join(" · ") : "Provider"}
                </div>
                {saving && <div className="model-mode-hint">Saving…</div>}
                {provider.effectiveMode !== provider.mode && (
                  <div className="model-mode-constraint">Using: {LABELS[provider.effectiveMode]}</div>
                )}
              </div>
              <ModePill label={`${provider.label} routing mode`} mode={optimistic.provider.get(provider.id) ?? provider.mode}
                onChange={(mode) => change({ target: "provider", id: provider.id, mode })} />
            </div>
            {provider.models.length > 0 && (
              <details>
                <summary>{provider.models.length} {provider.models.length === 1 ? "model" : "models"}</summary>
                {provider.models.map((model) => {
                  const roles = [...new Set(model.bestRoles.map(({ role }) => role === "*" ? "all roles" : role))];
                  const registryLimited = model.registryCeiling !== "active";
                  const effective = MODES.indexOf(model.effectiveMode);
                  const routingLimited = effective > Math.max(MODES.indexOf(model.configuredMode), MODES.indexOf(model.registryCeiling));
                  const constraint = routingLimited
                    ? (provider.effectiveMode === model.effectiveMode ? "from provider" : "from rules")
                    : "from model list";
                  return (
                    <div key={model.id} className="model-mode-row model-mode-model">
                      <div>
                        <strong>{model.label}</strong>
                        {model.guestCapable && <span className="model-mode-badge">Conference</span>}
                        <div className="model-mode-hint">
                          {[model.tiers.join(", "), roles.join(", ")].filter(Boolean).join(" · ") || "No automatic use set"}
                        </div>
                        {registryLimited && <div className="model-mode-constraint">Model list: {model.registryStatus}</div>}
                        {model.effectiveMode !== model.configuredMode && (
                          <div className="model-mode-constraint">Using: {LABELS[model.effectiveMode]} ({constraint})</div>
                        )}
                      </div>
                      <ModePill label={`${model.label} routing mode`} mode={optimistic.model.get(model.id) ?? model.configuredMode}
                        ceiling={model.registryCeiling} constrained={routingLimited} onChange={(mode) => change({ target: "model", id: model.id, mode })} />
                    </div>
                  );
                })}
              </details>
            )}
          </article>
        );
      })}
    </section>
  );
}
