import { createSuccessorSpawn, handoffSpawnOverrides, type HandoffDraft } from "./handoffDraft";
import { coordinatorProviderId, coordinatorProviderRows, nextProviderChoice, successorCoordinatorChoice, successorPreferredProfile } from "./coordinatorChoices";
import { LEAD_PROFILE_OWNER_LABEL, automaticPickLabels } from "../server/coordinator-profiles.mjs";
import { useEffect, useMemo, useRef, useState } from "react";
import { defaultSpawnConfigFor } from "./antigravity";
import { useDraft } from "./drafts";
import { oneChatFoldOn } from "./oneChatPrefill";
import { leadSuccessorPlan, packetPathFor, packetStatus, runLeadSuccessor, type Packet } from "./leadSuccessor";
import { useProfiles } from "./profiles";
import { Field, Modal, TITLE_LIMIT } from "./TeamActions";
import { fmtTok, isHubLaneId, ordOf, usedTokens, type Member, type TeamView } from "./teams";
import { agentDisplayName } from "./identity";
import { providerSwitchOptions, resolveProviderSwitchTarget } from "./DrawerHeader";
import { NO_ACTIVE_PROVIDERS, PhoneProviderList } from "./PhoneProviderList";

const labelsOf = (m: Member) => (m.agent.labels ?? {}) as Record<string, string>;

/** Spawn the ord+1 lead, retitle the old lead, re-parent its live lane workers, and log the handoff. */
export function HandoffModal({ view, lead, initialProfileName, draft, pickProvider = false, onClose, onCreated }: {
  view: TeamView;
  lead: Member;
  initialProfileName?: string;
  draft?: HandoffDraft;
  pickProvider?: boolean;
  onClose: () => void;
  onCreated: (id: string, provider: string) => void;
}) {
  const profilesState = useProfiles();
  const team = view.team;
  const laneId = lead.laneId ?? "";
  const lane = view.lanes.find((l) => l.lane.id === laneId)?.lane;
  const laneName = lane?.name ?? laneId;
  const ord = ordOf(lead.agent);
  const oldLabels = labelsOf(lead);
  // idea-3109 r16 H3: only an owner choice is sticky (same rule as Resume Overlord, overlordProfile): an automatic pick
  // (vs.profile-auto) re-resolves the default chain, or the owner choice it stood in for (vs.failover-from).
  const inherited = successorPreferredProfile(laneId, oldLabels);
  const [preferred, setPreferred] = useState(initialProfileName ?? inherited);
  const [stagedProvider, setStagedProvider] = useState("");
  // idea-3109 r17 H3: the same pick as Resume Overlord (successorCoordinatorChoice); the predecessor's provider never steers it.
  const { choices, picked: chainPick } = successorCoordinatorChoice(profilesState, laneId, preferred);
  const currentProvider = coordinatorProviderId(lead.agent.provider);
  const stagedTarget = pickProvider && stagedProvider
    ? resolveProviderSwitchTarget(providerSwitchOptions(profilesState, preferred, "lead", laneId), lead.agent.provider, stagedProvider)
    : null;
  const profile = pickProvider
    ? choices.find(choice => choice.name === stagedTarget?.profile)?.profile
    : chainPick;
  const hasDestination = choices.some(choice => choice.profile.provider !== currentProvider);
  const nextChoice = nextProviderChoice(choices, profile?.provider ?? "", choice => choice.profile.provider);
  const defaults = profile && defaultSpawnConfigFor(profile.provider);
  const effectiveSpawn = profile ? handoffSpawnOverrides(profile, defaults?.modeId, draft, initialProfileName) : null;
  const plan = useMemo(() => leadSuccessorPlan(view, lead, profile?.name ?? ""), [view, lead, profile?.name]);
  const { next, oldTitle, workers } = plan;
  // A staged provider pick (pickProvider) is the owner's choice (r18 H2: marked positively); otherwise a profile other than
  // the preferred one is automatic and the preferred one carries the owner marker forward.
  const pickLabels: Record<string, string> = !profile ? {} : pickProvider ? { [LEAD_PROFILE_OWNER_LABEL]: "1" } : automaticPickLabels(profile.name, preferred);

  const [title, setTitle] = useState(next.title);
  const [packet, setPacket] = useState<Packet | null>(null);
  const [promptDraft, setPrompt, clearPrompt] = useDraft(`handoff:${lead.agent.id}:prompt`);
  const [busy, setBusy] = useState(false);
  const [spawnOnce] = useState(createSuccessorSpawn);
  const handoffInFlight = useRef(false);
  const [step, setStep] = useState("");
  const [err, setErr] = useState("");

  useEffect(() => {
    packetStatus(team.id, laneId)
      .then(setPacket)
      .catch((e) => setErr(String(e)));
  }, [team.id, laneId]);

  const packetPath = packet?.path ?? packetPathFor(team.id, laneId);
  const defaultPrompt = plan.promptFor(packetPath);
  // One Chat fold F9 (idea-3240, flag vs.onechat.fold.f9, default ON; also needs f0): with One Chat on screen the first prompt is typed there as
  // `/spawn lead <prompt>` (it arrives as `draft.text`), so the modal keeps only the provider/model choice. The phone provider
  // picker and any screen without One Chat keep the textbox; flag off = base.
  const promptInOneChat = oneChatFoldOn("f0") && oneChatFoldOn("f9") && !pickProvider && typeof document !== "undefined" && !!document.getElementById("shell-v2-overlord-chat");
  // Folded: the hidden box must not leak a stale draft (left from flag-off) into the first prompt; the draft itself is kept (flag-off undo).
  const prompt = promptInOneChat ? defaultPrompt : promptDraft || defaultPrompt;

  const go = async () => {
    if (!profile || !defaults || handoffInFlight.current) return;
    handoffInFlight.current = true;
    setBusy(true);
    setErr("");
    try {
      const r = await runLeadSuccessor({
        plan, lead, profile, defaults, draft, initialProfileName, title, prompt, packet, spawnOnce, onStep: setStep,
        labels: { ...next.labels, ...pickLabels },
      });
      if (!promptInOneChat) clearPrompt();
      onCreated(r.id, profile.provider);
      onClose();
    } catch (e) {
      setErr(String(e));
    } finally {
      handoffInFlight.current = false;
      setBusy(false);
      setStep("");
    }
  };

  return (
    <Modal
      title={pickProvider ? "Switch provider" : `SPAWN SUCCESSOR · ${laneName}`}
      className={pickProvider ? "phone-provider-dialog" : undefined}
      onClose={() => { if (!handoffInFlight.current) onClose(); }}
      footer={
        <>
          {err ? <span className="stat-alert small">{err}</span> : step ? <span className="muted small">{step}</span> : null}
          <button className="btn ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          {(!pickProvider || hasDestination) && (
            <button className="btn hot" disabled={busy || !profile || !title.trim() || title.length > TITLE_LIMIT || !prompt.trim()} onClick={go}>
              {busy ? "Working…" : pickProvider ? "Apply" : `Spawn ord${ord + 1}`}
            </button>
          )}
        </>
      }
    >
      <div className="muted small" style={{ marginBottom: 8 }}>
        Current lead {agentDisplayName(lead.agent, { isHubLaneId })} · {fmtTok(usedTokens(lead))} context
      </div>
      {pickProvider && (
        <>
          {!hasDestination && <p className="muted small">{choices.length ? "No other active providers" : NO_ACTIVE_PROVIDERS}</p>}
          <PhoneProviderList
            rows={coordinatorProviderRows(profilesState, "lead", laneId, preferred)}
            current={currentProvider}
            staged={stagedTarget?.provider}
            busy={busy}
            onPick={setStagedProvider}
          />
        </>
      )}
      {(!pickProvider || hasDestination) && (
        <>
          <Field label="New title">
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <div className="pills" style={{ margin: "8px 0", display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {(!pickProvider || profile) && <span className="chip">
              {profile ? `${(effectiveSpawn?.model ?? profile.model) ? `${profile.provider}/${effectiveSpawn?.model ?? profile.model}` : profile.provider}${effectiveSpawn?.thinkingOptionId ? ` · ${effectiveSpawn.thinkingOptionId}` : ""} (${profile.name})` : "No active Lead provider"}
            </span>}
            {!pickProvider && profile && nextChoice && (
              <button
                type="button"
                className="btn ghost small"
                data-testid="handoff-switch-provider-btn"
                disabled={busy}
                onClick={() => setPreferred(nextChoice.name)}
              >
                ⇄ Switch to {nextChoice.label}
              </button>
            )}
            <span className="chip">role=lead ord={ord + 1}</span>
            <span className="chip">old → {oldTitle} (role=former-lead)</span>
            <span className="chip">{workers.length} worker(s) re-parented</span>
          </div>
          <div className={`handoff-packet ${packet?.exists ? "ok" : "warn"}`}>
            {packet?.exists ? "Packet ready" : "No packet yet · confirming runs `vs handoff`"}
            <code>{packetPath}</code>
          </div>
          {promptInOneChat ? (
            <div className="muted small" data-testid="handoff-prompt-in-onechat">
              First prompt: the handoff brief{draft?.text ? " plus your message" : ""}. To say more, close this and type <code>/spawn lead &lt;prompt&gt;</code> in One Chat.
            </div>
          ) : (
            <Field label="Initial prompt">
              <textarea rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
            </Field>
          )}
        </>
      )}
    </Modal>
  );
}
