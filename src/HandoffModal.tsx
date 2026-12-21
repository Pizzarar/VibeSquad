import { createSuccessorSpawn, handoffSpawnOverrides, type HandoffDraft } from "./handoffDraft";
import { coordinatorProviderId, coordinatorProviderRows, coordinatorSwitchChoices, nextProviderChoice, selectCoordinator } from "./coordinatorChoices";
import { automaticPickLabels, inheritedCoordinatorProfile, ownerCoordinatorChoice } from "../server/coordinator-profiles.mjs";
import { useEffect, useMemo, useRef, useState } from "react";
import { defaultSpawnConfigFor } from "./antigravity";
import { useDraft } from "./drafts";
import { sendMessage, spawnTeamAgent, updateAgent } from "./paseo";
import { DEMO } from "./demoFlag";
import { getProfilesState, useProfiles } from "./profiles";
import { buildName, Field, Modal, TITLE_LIMIT } from "./TeamActions";
import { postLog } from "./TeamFeed";
import { fmtTok, isHubLaneId, ordOf, retiredLeadTitle, usedTokens, type Member, type TeamView } from "./teams";
import { agentDisplayName } from "./identity";
import { providerSwitchOptions, resolveProviderSwitchTarget } from "./DrawerHeader";
import { NO_ACTIVE_PROVIDERS, PhoneProviderList } from "./PhoneProviderList";

const PARENT = "vs.parent"; // the runner's one parent key (server/identity.mjs, lead-handoff repoint)
const labelsOf = (m: Member) => (m.agent.labels ?? {}) as Record<string, string>;

type Packet = { exists: boolean; path: string; running?: boolean; error?: string };

const HANDOFF_POLL_MS = 1000;
const HANDOFF_POLL_LIMIT_MS = 60_000;
// The remote proxy strips `path` from JSON responses, so fall back to the conventional packet location.
const packetPathFor = (team: string, lane: string) => `~/.vibesquad/teams/${team}/packet-${lane}.md`;

async function packetStatus(team: string, lane: string): Promise<Packet> {
  if (DEMO) return { exists: false, path: packetPathFor(team, lane) };
  const res = await fetch(`/__vibesquad/handoff?team=${encodeURIComponent(team)}&lane=${encodeURIComponent(lane)}`);
  if (!res.ok) throw new Error(`packet check failed (${res.status})`);
  const p = (await res.json()) as Partial<Packet>;
  return { ...p, exists: Boolean(p.exists), path: p.path ?? packetPathFor(team, lane) };
}

async function runHandoff(team: string, lane: string, agentId: string): Promise<Packet & { ran?: boolean; note?: string }> {
  if (DEMO) return { exists: true, path: packetPathFor(team, lane), ran: true };
  const res = await fetch("/__vibesquad/handoff", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ team, lane, agentId }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `vs handoff failed (${res.status})`);
  // 202: `vs handoff` is still running server-side (it can take up to 60 s); poll until the packet lands.
  if (res.status === 202 || body.accepted || body.running) {
    const deadline = Date.now() + HANDOFF_POLL_LIMIT_MS;
    let status: Packet = { exists: false, path: packetPathFor(team, lane), running: true };
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, HANDOFF_POLL_MS));
      status = await packetStatus(team, lane);
      if (status.exists || !status.running) break;
    }
    if (status.error && !status.exists) throw new Error(`vs handoff failed: ${status.error}`);
    return { ...status, ran: !status.running };
  }
  return { ...body, path: body.path ?? packetPathFor(team, lane) };
}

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
  const ownerChoice = ownerCoordinatorChoice(oldLabels);
  const inherited = ownerChoice ? inheritedCoordinatorProfile("lead", laneId, ownerChoice) : "";
  const [preferred, setPreferred] = useState(initialProfileName ?? inherited);
  const [stagedProvider, setStagedProvider] = useState("");
  const choices = coordinatorSwitchChoices(profilesState, "lead", laneId, preferred);
  const currentProvider = coordinatorProviderId(lead.agent.provider);
  const stagedTarget = pickProvider && stagedProvider
    ? resolveProviderSwitchTarget(providerSwitchOptions(profilesState, preferred, "lead", laneId), lead.agent.provider, stagedProvider)
    : null;
  const profile = pickProvider
    ? choices.find(choice => choice.name === stagedTarget?.profile)?.profile
    : selectCoordinator(choices, preferred, preferred ? currentProvider : undefined)?.profile;
  const hasDestination = choices.some(choice => choice.profile.provider !== currentProvider);
  const nextChoice = nextProviderChoice(choices, profile?.provider ?? "", choice => choice.profile.provider);
  const defaults = profile && defaultSpawnConfigFor(profile.provider);
  const effectiveSpawn = profile ? handoffSpawnOverrides(profile, defaults?.modeId, draft, initialProfileName) : null;
  const next = buildName({
    team: team.id,
    laneId,
    laneName,
    role: "lead",
    profile: profile?.name ?? "",
    ord: String(ord + 1),
    topic: "",
    task: "",
    job: "",
  });
  // A staged provider pick (pickProvider) is the owner's choice; otherwise a profile other than the preferred one is automatic.
  const pickLabels = pickProvider || !profile ? {} : automaticPickLabels(profile.name, preferred);
  const oldTitle = retiredLeadTitle(laneName || laneId, laneId, ord, labelsOf(lead).job);

  const workers = useMemo(
    () =>
      view.members.filter(
        (m) => m.kind === "worker" && m.laneId === lead.laneId && !m.agent.archivedAt && m.agent.status !== "closed" && labelsOf(m)[PARENT] === lead.agent.id,
      ),
    [view, lead],
  );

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
  const defaultPrompt = `You are the successor lead for the ${laneName} lane (ord${ord + 1}). Read the handoff packet at ${packetPath} first, then continue the lane. The previous lead is now "${oldTitle}"; its live workers have been re-parented to you. Reply confirming takeover so the previous lead can be retired.`;
  const prompt = promptDraft || defaultPrompt;

  const go = async () => {
    if (!profile || !defaults || handoffInFlight.current) return;
    handoffInFlight.current = true;
    setBusy(true);
    setErr("");
    try {
      let p = packet;
      if (!p?.exists) {
        setStep("Running vs handoff…");
        p = await runHandoff(team.id, laneId, lead.agent.id);
        if (!p.exists) throw new Error(`Packet not found at ${p.path}. Run \`vs handoff\` from the lead first.`);
      }
      const available = coordinatorSwitchChoices(getProfilesState(), "lead", laneId, profile.name);
      if (!available.some(choice => choice.name === profile.name && choice.profile.provider === profile.provider)) {
        throw new Error("The selected Lead provider is unavailable.");
      }
      setStep("Spawning successor…");
      const r = await spawnOnce((prompt) => spawnTeamAgent({
        provider: profile.provider,
        model: effectiveSpawn?.model,
        modeId: effectiveSpawn?.modeId,
        thinkingOptionId: effectiveSpawn?.thinkingOptionId,
        featureValues: profile.featureValues,
        notes: profile.notes,
        approvalPolicy: defaults.approvalPolicy,
        sandbox: defaults.sandbox,
        shareMcp: defaults.shareMcp,
        title,
        labels: { ...next.labels, ...pickLabels },
        prompt,
        cwd: lead.agent.cwd,
      }), prompt, draft);
      setStep("Retiring old lead…");
      await updateAgent(lead.agent.id, { name: oldTitle, labels: { ...labelsOf(lead), role: "former-lead", ord: String(ord) } });
      setStep(`Re-parenting ${workers.length} worker(s)…`);
      for (const w of workers) {
        await updateAgent(w.agent.id, { labels: { ...labelsOf(w), [PARENT]: r.id } });
        await sendMessage(w.agent.id, `Report to ${title} (${r.id}).`).catch(() => {});
      }
      await postLog(team.id, {
        type: "handoff",
        agent: title,
        lane: laneId,
        text: `ord${ord} -> ord${ord + 1}: successor spawned (trigger=self), ${workers.length} worker(s) re-parented.`.slice(0, 240),
        refs: [packetPath],
      }).catch(() => {});
      clearPrompt();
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
          <Field label="Initial prompt">
            <textarea rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </Field>
        </>
      )}
    </Modal>
  );
}
