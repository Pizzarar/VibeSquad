import { useEffect, useRef, useState } from "react";
import type { PaseoAgent } from "./agentTypes";
import { updateAgent, upsertLocalAgent } from "./paseo";
import { DEMO } from "./demoFlag";
import { listProviderModels } from "./paseoProviders";
import { runnerSpawn } from "./runnerBridge";
import { providerSpec } from "./pixel";
import { kindOf } from "./teams";
import { openAgentInTab } from "./panes";
import { useProfiles } from "./profiles";
import { setLastBrainstormProfile } from "./pinActions";
import {
  providerSwitchOptions,
  buildProviderModelOptions,
  effectiveStagedSwitch,
  showProviderSwitchBtn,
  configNote,
  modesFor,
  nextModeInCycle,
  normalizeProviderId,
  nextProviderSwitchTarget,
  providerModelsCache,
  providerSwitchConfig,
  providerUsesThinkingSuffixes,
  resolveProviderSwitchTarget,
  resolveSuffixedModelId,
  setModeHelper,
  setModelHelper,
  setThinkingHelper,
  splitThinkingSuffix,
  thinkingLevelsFor,
  type ProviderSwitchTarget,
} from "./DrawerHeader";

/**
 * Shared provider / model / mode / thinking state for BOTH DrawerHeader (Psycho) and BoringAgentHeader (Normal).
 * Owns the staged provider switch, the Shift+Tab mode cycle, and the select/input elements, so the two headers
 * only differ in where they place them. (Extracted verbatim from DrawerHeader; the pure helpers stay exported there.)
 */
export type UseAgentConfigArgs = {
  agent: PaseoAgent;
  active: boolean;
  isBs: boolean;
  onSuccessor?: (profileName?: string) => void;
  doRestart: (reason: string, pendingPrompt?: string, profileName?: string, model?: string, modeId?: string, thinkingOptionId?: string | null) => Promise<unknown>;
  stagedSwitch?: ProviderSwitchTarget | null;
  onStageSwitch?: (target: ProviderSwitchTarget | null) => void;
  /** Default true. false = fully inert: no model-list fetch and no Shift+Tab listener (a lifted instance that only serves one layout). */
  enabled?: boolean;
  /** One Chat: why a provider switch cannot start now (it runs at once there, with no dialog). */
  switchBlocked?: string | null;
  /** One Chat: demo runs the real Lead handoff too. Elsewhere demo flips the provider in place. */
  demoHandoff?: boolean;
};

export function useAgentConfig({ agent, active, isBs, onSuccessor, doRestart, stagedSwitch, onStageSwitch, enabled = true, switchBlocked = null, demoHandoff = false }: UseAgentConfigArgs) {
  const profilesState = useProfiles();
  const agentLabels = (agent.labels ?? {}) as Record<string, string>;
  const laneId = agentLabels.lane || agentLabels.lead;
  const kind = kindOf(agent);
  const role = kind === "lead" ? "lead" : isBs ? "brainstorm" : undefined;
  const providerOptions = providerSwitchOptions(profilesState, agentLabels.profile, role, laneId);
  const [modeBusy, setModeBusy] = useState(false);
  const [modelValue, setModelValue] = useState(agent.model ?? "");
  const [customModelMode, setCustomModelMode] = useState(false);
  const [liveModelsState, setLiveModelsState] = useState<{ provider: string; models: Array<{ id: string }> }>(
    () => ({ provider: agent.provider, models: providerModelsCache.get(agent.provider) ?? [] }),
  );
  const modelSubmittedRef = useRef<string | null>(null);
  const [modelError, setModelError] = useState("");
  const [reloadError, setReloadError] = useState("");
  const [modelBusy, setModelBusy] = useState(false);
  const [internalStagedSwitch, setInternalStagedSwitch] = useState<ProviderSwitchTarget | null>(null);
  const pendingSwitch = effectiveStagedSwitch(stagedSwitch !== undefined ? stagedSwitch : internalStagedSwitch, agent.provider);
  const staged = providerOptions.some(option => option.provider === pendingSwitch?.provider) ? pendingSwitch : null;
  const stageSwitch = (target: ProviderSwitchTarget | null) => {
    if (onStageSwitch) onStageSwitch(target);
    else setInternalStagedSwitch(target);
  };
  const effectiveProvider = staged ? staged.provider : agent.provider;
  const effectiveProv = providerSpec(effectiveProvider);
  const liveModels = liveModelsState.provider === effectiveProvider
    ? liveModelsState.models
    : (providerModelsCache.get(effectiveProvider) ?? []);
  const hasKnownThinkingLevels = (
    models: ReadonlyArray<{ id: string; thinkingOptions?: ReadonlyArray<{ id: string }> }>,
    modelId: string,
  ) => {
    const want = String(modelId ?? "").trim();
    return Boolean(want) && models.some((m) => m?.id === want && Array.isArray(m.thinkingOptions) && m.thinkingOptions.length > 0);
  };
  const submitModel = (next: string) => {
    modelSubmittedRef.current = next;
    setModelError("");
    if (staged) {
      // Staging: pick the model for the *target* provider without touching the old agent.
      setModelValue(next);
      const nextLevels = thinkingLevelsFor(agent, !DEMO, effectiveProvider, next, liveModels);
      const nextDefault = nextLevels.includes("medium") ? "medium" : (nextLevels[0] ?? "");
      const currentThinking = staged.thinkingOptionId ?? agent.thinkingOptionId ?? "";
      const clampThinking = !providerUsesThinkingSuffixes(normalizeProviderId(effectiveProvider)) &&
        hasKnownThinkingLevels(liveModels, next) &&
        Boolean(currentThinking) &&
        nextLevels.length > 0 &&
        !nextLevels.includes(currentThinking);
      stageSwitch({
        ...staged,
        model: next,
        modelPicked: true, // idea-3109 r17 H4: an owner pick, not the prefilled model
        ...(clampThinking ? { thinkingOptionId: nextDefault || null } : {}),
      });
      return;
    }
    setModelBusy(true);
    setModelHelper(agent, next).then((r) => setReloadError(configNote(r))).catch((e) => {
      modelSubmittedRef.current = null;
      setModelValue(agent.model ?? "");
      setModelError(`Model change failed: ${e instanceof Error ? e.message : e}`);
    }).finally(() => setModelBusy(false));
  };
  const [thinkingBusy, setThinkingBusy] = useState(false);
  const [switchBusy, setSwitchBusy] = useState(false);

  useEffect(() => {
    if (modelBusy) return; // an in-flight pick wins over stream ticks; the helper rolls back itself on failure
    setModelValue(agent.model ?? "");
    modelSubmittedRef.current = null;
  }, [agent.model, modelBusy]);


  // The internal fallback staging state must not leak into the next agent when this drawer re-renders for a new id.
  useEffect(() => {
    setInternalStagedSwitch(null);
  }, [agent.id]);

  useEffect(() => {
    if (!enabled) return;
    const cacheKey = effectiveProvider;
    const cached = providerModelsCache.get(cacheKey);
    if (cached && cached.length > 0) {
      setLiveModelsState({ provider: cacheKey, models: cached });
      return;
    }
    setLiveModelsState({ provider: cacheKey, models: [] });
    if (DEMO || !effectiveProvider) return;
    let cancelled = false;
    listProviderModels(effectiveProvider)
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res?.models)
          ? res.models.filter((m) => typeof m?.id === "string" && m.id.trim().length > 0)
          : [];
        if (list.length > 0) {
          providerModelsCache.set(cacheKey, list);
        }
        setLiveModelsState({ provider: cacheKey, models: list });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [effectiveProvider, agent.id, enabled]);

  const offeredModels = staged ? null : (agent as unknown as { offered?: { models?: Array<string | { id: string }> } }).offered?.models;
  const modelOptions = buildProviderModelOptions(
    effectiveProvider,
    staged?.model ?? (modelValue || agent.model),
    liveModels,
    offeredModels,
  );
  const modelListId = `drawer-model-list-${agent.id}`;

  const switchTarget = nextProviderSwitchTarget(providerOptions, agent.provider);
  const switchToProvider = async (targetProviderId: string) => {
    const target = resolveProviderSwitchTarget(providerOptions, agent.provider, targetProviderId);
    if (!target) return;
    const nextProfile = target.profile;
    setSwitchBusy(true);
    setReloadError("");
    try {
      const nextLabels = {
        ...agentLabels,
        ...(nextProfile ? { profile: nextProfile } : {}),
      };
      if (DEMO && !(demoHandoff && kindOf(agent) === "lead" && onSuccessor)) {
        upsertLocalAgent({
          ...agent,
          provider: target.provider,
          model: target.model,
          currentModeId: target.modeId ?? null,
          labels: nextLabels,
        });
        return;
      }
      if (isBs && nextProfile) setLastBrainstormProfile(nextProfile);
      // A Lead's live labels.profile must stay intact: the successor is spawned, this agent isn't flipped in place.
      if (kindOf(agent) !== "lead") await updateAgent(agent.id, { labels: nextLabels });
      if (kindOf(agent) === "lead" && onSuccessor) {
        onSuccessor(nextProfile);
      } else if (isBs) {
        await doRestart("provider-switch", undefined, nextProfile);
      } else {
        const baseLabels = { ...nextLabels } as Record<string, string>;
        delete baseLabels["vs.profile-derived"];
        const derivedModel = Boolean(target.model && !target.modelPicked);
        const spawned = await runnerSpawn({
          config: {
            ...providerSwitchConfig(target),
            cwd: agent.cwd,
            title: agent.title ?? agent.id,
          },
          labels: {
            ...baseLabels,
            "profile-override": "1",
            ...(derivedModel ? { "vs.profile-derived": "model" } : {}),
          },
          env: {
            VS_PROFILE_OVERRIDE: "1",
            ...(derivedModel ? { VS_PROFILE_DERIVED: "model" } : {}),
          },
        });
        const newId = spawned?.id;
        if (spawned) upsertLocalAgent(spawned);
        if (newId) openAgentInTab(newId);
      }
    } catch (e) {
      setReloadError(`Switch provider failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      setSwitchBusy(false);
    }
  };
  const providerSwitchBtn = showProviderSwitchBtn(switchTarget, staged, effectiveProvider, !!agent.archivedAt) && switchTarget ? (
    <button
      data-testid="drawer-switch-provider-btn"
      className="btn ghost small"
      title={switchBlocked ?? `Switch this ${kindOf(agent) || "agent"} from ${effectiveProv.name} to ${switchTarget.label}`}
      aria-label={`Switch to ${switchTarget.label}`}
      disabled={switchBusy || !!switchBlocked}
      onClick={() => void switchToProvider(switchTarget.provider)}
    >
      {switchBusy ? "…" : <>⇄ <span className="drawer-switch-verb">Switch to </span>{switchTarget.label}</>}
    </button>
  ) : null;
  const effectiveProviderId = normalizeProviderId(effectiveProvider);
  const providerKnown = providerOptions.some(option => option.provider === effectiveProviderId);
  const currentProviderKnown = providerOptions.some(option => option.provider === normalizeProviderId(agent.provider));
  const providerSelect = (
    <select
      data-testid="drawer-provider-select"
      className="drawer-provider-select"
      style={{ "--prov-color": effectiveProv.color } as React.CSSProperties}
      value={providerKnown ? effectiveProviderId : ""}
      disabled={switchBusy || (!!switchBlocked && !staged) || !!agent.archivedAt || (providerOptions.length === 0 && !staged)}
      aria-label="Provider"
      title={switchBlocked ?? `Provider: ${effectiveProv.name}`}
      onChange={(e) => {
        const val = e.target.value;
        // Choosing the current provider again just clears any pending staged switch.
        if (!val || normalizeProviderId(val) === normalizeProviderId(agent.provider)) {
          stageSwitch(null);
          setModelValue(agent.model ?? "");
          return;
        }
        // Stage the switch in the top bar only; the actual restart/creation happens on the next send.
        const target = resolveProviderSwitchTarget(providerOptions, agent.provider, val);
        if (!target) return;
        stageSwitch(target);
        setModelValue(target.model);
        if (isBs && target.profile) setLastBrainstormProfile(target.profile);
      }}
    >
      {!currentProviderKnown && <option value="" disabled={!staged}>{staged ? "Cancel staged switch" : `${effectiveProv.symbol} ${effectiveProv.name} (off)`}</option>}
      {providerOptions.map(({ provider, label }) => (
        <option key={provider} value={provider}>
          {providerSpec(provider, label).symbol} {label}
        </option>
      ))}
    </select>
  );

  useEffect(() => {
    if (!active || !enabled) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.shiftKey && e.key === "Tab") {
        e.preventDefault();
        const modes = modesFor(agent, DEMO || !!staged);
        if (!modes.length) return;
        const currentMode = staged ? staged.modeId ?? agent.currentModeId ?? null : agent.currentModeId ?? null;
        const next = nextModeInCycle(modes, currentMode);
        if (staged) {
          // Cycle the staged switch's mode, never the old provider's daemon session.
          stageSwitch({ ...staged, modeId: next });
        } else if (!modeBusy) {
          setModeBusy(true);
          setModeHelper(agent, next).then((r) => setReloadError(configNote(r))).catch((e) => setReloadError(String(e instanceof Error ? e.message : e))).finally(() => setModeBusy(false));
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [active, enabled, agent, modeBusy, staged]);

  const modeSelect = (() => {
              const modes = modesFor(agent, DEMO || !!staged);
              const stagedModeId = staged ? staged.modeId ?? agent.currentModeId ?? "" : agent.currentModeId ?? "";
              if (!modes.length) return null;
              return (
                <select
                  data-testid="drawer-mode-select"
                  className="drawer-mode-select drawer-cfg-ctl"
                  aria-label="Mode"
                  title="Mode (Shift+Tab cycles)"
                  value={stagedModeId}
                  disabled={modeBusy}
                  onChange={(e) => {
                    if (staged) {
                      stageSwitch({ ...staged, modeId: e.target.value });
                      return;
                    }
                    setModeBusy(true);
                    setModeHelper(agent, e.target.value).then((r) => setReloadError(configNote(r))).catch((e2) => setReloadError(String(e2 instanceof Error ? e2.message : e2))).finally(() => setModeBusy(false));
                  }}
                >
                  {modes.map((m) => (
                    <option key={m.id} value={m.id}>
                      {(m as any).label || (m as any).name || m.id}
                    </option>
                  ))}
                </select>
              );
            })();
  const modes = modesFor(agent, DEMO || !!staged);
  const stagedModeId = staged ? staged.modeId ?? agent.currentModeId ?? "" : agent.currentModeId ?? "";
  const activeModeObj = modes.find((m) => m.id === stagedModeId) ?? modes[0];
  const activeModeLabel = activeModeObj ? ((activeModeObj as any).label || (activeModeObj as any).name || activeModeObj.id) : (stagedModeId || "default");
  const usesThinkingSuffixes = providerUsesThinkingSuffixes(effectiveProviderId);
  const hasOfferedModels = Array.isArray(offeredModels) && offeredModels.length > 0;
  const rawAvailableModels = hasOfferedModels ? offeredModels : liveModels;
  const rawSelectedModel = staged?.model ?? (modelValue || agent.model || "");
  const parsedModel = usesThinkingSuffixes ? splitThinkingSuffix(rawSelectedModel) : { base: rawSelectedModel, effort: null };
  const selectedModelValue = usesThinkingSuffixes
    ? (parsedModel.base || modelOptions[0] || "")
    : (staged?.model ?? (modelValue || modelOptions[0] || ""));
  const thinkingLevels = thinkingLevelsFor(agent, !DEMO && !!staged, effectiveProvider, selectedModelValue, liveModels);
  const defaultThinking = thinkingLevels.includes("medium") ? "medium" : (thinkingLevels[0] ?? "");
  const rawStagedThinking = usesThinkingSuffixes
    ? (staged
      ? (staged.thinkingOptionId ?? parsedModel.effort ?? defaultThinking)
      : (parsedModel.effort ?? agent.thinkingOptionId ?? defaultThinking))
    : (staged ? staged.thinkingOptionId ?? agent.thinkingOptionId ?? "" : agent.thinkingOptionId ?? "");
  const thinkingLevelsKnown = hasKnownThinkingLevels(liveModels, selectedModelValue);
  const stagedThinking = staged && !usesThinkingSuffixes && thinkingLevelsKnown && rawStagedThinking && thinkingLevels.length > 0 && !thinkingLevels.includes(rawStagedThinking)
    ? defaultThinking
    : rawStagedThinking;
  const thinkingLevelsKey = thinkingLevels.join(",");
  useEffect(() => {
    if (!staged || usesThinkingSuffixes || !thinkingLevelsKnown) return;
    const current = staged.thinkingOptionId;
    if (!current || !thinkingLevels.length || thinkingLevels.includes(current)) return;
    stageSwitch({ ...staged, thinkingOptionId: defaultThinking || null });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only re-clamp when staged target/effort or available levels change
  }, [staged?.provider, staged?.model, staged?.thinkingOptionId, usesThinkingSuffixes, thinkingLevelsKnown, thinkingLevelsKey, defaultThinking]);
  const thinkingSelect = !thinkingLevels.length ? null : (
            <select
              data-testid="drawer-thinking-select"
              className="drawer-thinking-select drawer-cfg-ctl"
              aria-label="Thinking"
              title="Thinking level"
              value={stagedThinking}
              disabled={thinkingBusy || (usesThinkingSuffixes && modelBusy)}
              onChange={(e) => {
                const nextEffort = e.target.value;
                if (usesThinkingSuffixes) {
                  const base = selectedModelValue || modelOptions[0] || "";
                  const resolved = resolveSuffixedModelId(base, nextEffort, rawAvailableModels);
                  const resolvedEffort = splitThinkingSuffix(resolved).effort ?? (nextEffort || null);
                  setModelValue(resolved);
                  if (staged) {
                    stageSwitch({ ...staged, model: resolved, thinkingOptionId: resolvedEffort, modelPicked: true });
                    return;
                  }
                  if (resolved && resolved !== (agent.model ?? "") && resolved !== modelSubmittedRef.current) {
                    submitModel(resolved);
                  }
                  return;
                }
                if (staged) {
                  stageSwitch({ ...staged, thinkingOptionId: e.target.value || null });
                  return;
                }
                setThinkingBusy(true);
                setThinkingHelper(agent, e.target.value || null).then((r) => setReloadError(configNote(r))).catch((e2) => setReloadError(String(e2 instanceof Error ? e2.message : e2))).finally(() => setThinkingBusy(false));
              }}
            >
              {thinkingLevels.map((opt) => (
                <option key={opt} value={opt}>{opt}</option>
              ))}
              {!thinkingLevels.includes(stagedThinking) && stagedThinking && (
                <option value={stagedThinking}>{stagedThinking}</option>
              )}
            </select>
  );
  const modelControl = customModelMode ? (
    <>
            <input
              data-testid="drawer-model-input"
              className="drawer-model-input drawer-cfg-ctl drawer-cfg-w120 drawer-cfg-h18"
              aria-label="Model"
              title={`Custom model (${effectiveProv.name})`}
              list={modelListId}
              value={modelValue}
              autoFocus
              onChange={(e) => setModelValue(e.target.value)}
              onBlur={(e) => {
                const next = e.target.value.trim();
                if (next && (staged || (next !== (agent.model ?? "") && next !== modelSubmittedRef.current))) {
                  submitModel(next);
                } else if (!next) {
                  setModelValue(staged ? (staged.model ?? "") : (agent.model ?? ""));
                }
                setCustomModelMode(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const next = (e.target as HTMLInputElement).value.trim();
                  if (next && (staged || (next !== (agent.model ?? "") && next !== modelSubmittedRef.current))) {
                    submitModel(next);
                  }
                  setCustomModelMode(false);
                } else if (e.key === "Escape") {
                  setModelValue(staged ? (staged.model ?? "") : (agent.model ?? ""));
                  setCustomModelMode(false);
                }
              }}
            />
            <datalist id={modelListId}>
              {modelOptions.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
    </>
  ) : (
            <select
              data-testid="drawer-model-select"
              className="drawer-model-input drawer-cfg-ctl drawer-cfg-w120"
              aria-label="Model"
              title={`Model (${effectiveProv.name})`}
              value={selectedModelValue}
              onChange={(e) => {
                const val = e.target.value;
                if (val === "__custom__") {
                  setCustomModelMode(true);
                  return;
                }
                const next = val.trim();
                if (usesThinkingSuffixes) {
                  const resolved = resolveSuffixedModelId(next, stagedThinking, rawAvailableModels);
                  const resolvedEffort = splitThinkingSuffix(resolved).effort ?? (stagedThinking || null);
                  setModelValue(resolved);
                  if (staged) {
                    stageSwitch({ ...staged, model: resolved, thinkingOptionId: resolvedEffort, modelPicked: true });
                    return;
                  }
                  if (resolved && resolved !== (agent.model ?? "") && resolved !== modelSubmittedRef.current) {
                    submitModel(resolved);
                  }
                  return;
                }
                setModelValue(next);
                if (staged || (next && next !== (agent.model ?? "") && next !== modelSubmittedRef.current)) {
                  submitModel(next);
                }
              }}
            >
              {staged && !staged.model && <option value="">Session default</option>}
              {modelOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
              <option value="__custom__">Custom model…</option>
            </select>
  );
  return {
    staged,
    stageSwitch,
    effectiveProvider,
    effectiveProv,
    providerSelect,
    providerSwitchBtn,
    modeSelect,
    thinkingSelect,
    modelControl,
    activeModeLabel,
    stagedThinking,
    modelError,
    reloadError,
    setReloadError,
    switchBusy,
  };
}
