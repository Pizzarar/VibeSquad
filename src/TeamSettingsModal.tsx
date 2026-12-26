import { studioCall } from "./storybook/studioApi";
import { defaultSpawnConfigFor } from "./antigravity";
// @ts-expect-error The shared JS module has no declarations.
import { DEFAULT_TIER_LADDER, ROLE_PROVIDER_CHAINS, TIER_PROVIDER_CHAINS } from "../server/provider-registry.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { roleRungs } from "../server/headroom-spill.mjs";
import { coordinatorChoices } from "./coordinatorChoices";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import "./teamSettings.css";
import { getUserName, loadDesktopStatus, loadUpdaterStatus, loadUserName, saveLanEnabled, saveRemoteEnabled, saveUpdateChannel, saveUserName, useConfigWarnings, useDesktopStatus, useExposedIpsStore, useLanEnabled, useRemoteEnabled, useUpdaterStatus } from "./userName";
import { isRemote } from "./remoteSession";
import { ModelModesSection } from "./ModelModesSection";
import { RunnerSettingsSection } from "./RunnerSettingsSection";
import { PairDeviceModal } from "./PairDeviceModal";
import { LadderEditorSection, RoleEditorSection } from "./RoleEditors";
import { getCurrentSquadId } from "./currentSquad";
import { useSkin } from "./useSkin";
import {
  BRAINSTORM_RESTART_DEFAULT,
  BRAINSTORM_WARN_DEFAULT,
  LEAD_AUTO_HANDOFF_DEFAULT,
  LEAD_FLAG_DEFAULT,
  LEAD_HARD_CAP_DEFAULT,
  getDiskTeams,
  resetTeamsToDisk,
  saveTeams,
  snapshotTeams,
  teamsErrorNow,
  teamsSettledNow,
  useTeams,
  type AgentType,
  type SaveTeamsResult,
  type TeamDef,
} from "./teams";
import {
  createProjectDef,
  prepareTeamsForSave,
  revealProjectSettingTarget,
  shiftIndexSetOnInsert,
  shiftIndexSetOnRemove,
} from "./projectsSettings";
import { flashSettingTarget } from "./prefs";
import { Field, Modal } from "./TeamActions";
import {
  SHARED_NOTE_PREFIX,
  defaultBriefFor,
  detectNoteWarnings,
  dismissSetupPrompt,
  fetchProfiles,
  saveProfile,
  seedDefaultPack,
  pickableProfiles,
  DEFAULT_PROFILES,
  profileRoleName,
  useProfiles,
  type Profile,
  type ProfilesState,
  type Role,
} from "./profiles";
import {
  UI_SCALE_PRESETS,
  resetAllScales,
  setChatScale,
  setUiScale,
  useChatScale,
  useChatScaleLinked,
  useUiScale,
} from "./uiScale";

export const ARCHETYPES: { type: AgentType; desc: string; role: string }[] = [
  { type: "lead", desc: "Big round grinning head, goofy mismatched eyes", role: "lead" },
  { type: "retired-lead", desc: "Bucket hat, shades up, hawaiian shirt & a drink", role: "lead" },
  { type: "brainstorm", desc: "Big headphones & starry eyes", role: "brainstorm" },
  { type: "implement", desc: "Bandana, tank top & taped fists", role: "implement" },
  { type: "mechanical", desc: "Ball cap, big mustache & coveralls with a tool", role: "mechanical" },
  { type: "review", desc: "Fedora investigator in a trench coat & tie", role: "review" },
  { type: "audit", desc: "Night-vision scouts: hood, goggles, backwards cap, helmet", role: "pre-check" },
  { type: "spec", desc: "CRT monitor head, suit & brick phone", role: "work-order" },
  { type: "art", desc: "Beret artists & people drenched in paint", role: "art-director" },
  { type: "unknown", desc: "Shadow silhouette, violet rim light & glowing eyes", role: "implement" },
];

export function settingsProviderFor(
  state: Pick<ProfilesState, "providers" | "installedProviders" | "roles" | "disabled">,
  role: string,
) {
  const chain: readonly string[] = role === "mechanical"
    ? TIER_PROVIDER_CHAINS.cheap
    : state.roles?.[role]?.providers ?? ROLE_PROVIDER_CHAINS[role] ?? [];
  const enabled = state.providers.filter(p => p.status === "active" && !p.disabled && !state.disabled?.includes(p.id));
  const installed = enabled.filter(p => state.installedProviders.includes(p.id));
  const choices = installed.length ? installed : enabled;
  return chain.map(id => choices.find(provider => provider.id === id)).find(Boolean) ?? choices[0];
}

export function newWorkerProfileDefaults(state: Pick<ProfilesState, "providers" | "installedProviders" | "roles" | "disabled" | "ladder">) {
  const choice = settingsProviderFor(state, "implement");
  if (!choice) return { provider: "", model: "" };
  const provider = choice.id;
  const role = state.roles?.implement;
  const tier = role?.tier ?? "mid";
  const [rung] = roleRungs(provider, tier, "implement", (state.ladder ?? DEFAULT_TIER_LADDER)[provider]?.[tier]);
  const mode = role?.modes?.[provider];
  return {
    provider,
    model: rung?.model ?? choice.model,
    modeId: mode?.modeId ?? defaultSpawnConfigFor(provider).modeId,
    thinkingOptionId: rung?.effort ?? mode?.effort ?? undefined,
  };
}


/** First-run profile setup: seed the project-neutral default pack into ~/.vibesquad/profiles.json. */
export function ProfileImportModal({ onClose }: { onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  useEffect(() => {
    void fetchProfiles();
  }, []);

  const onSeedDefault = async () => {
    setBusy(true);
    setStatus("");
    try {
      await seedDefaultPack();
      onClose();
    } catch (e) {
      setStatus(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="SETUP · AGENT PROFILES"
      onClose={() => {
        dismissSetupPrompt();
        onClose();
      }}
      footer={
        <>
          {status && <span className="stat-alert small">{status}</span>}
          <button
            type="button"
            className="btn ghost"
            disabled={busy}
            onClick={() => {
              dismissSetupPrompt();
              onClose();
            }}
          >
            Later
          </button>
          <button type="button" className="btn ok" disabled={busy} data-testid="profiles-seed-default-btn" onClick={onSeedDefault}>
            {busy ? "Seeding…" : `Seed Default Pack (${DEFAULT_PROFILES.length})`}
          </button>
        </>
      }
    >
      <div className="muted small">
        VibeSquad stores profiles in <code>~/.vibesquad/profiles.json</code>. Seed the project-neutral default pack to get started; you can edit or add profiles in Settings → Profiles.
      </div>
    </Modal>
  );
}

/** The groups of this editor. The Settings home renders them in separate sections; the modal shows all. */
/** Desktop-only: the Windows login entry that starts the server + runner with no window. Default on; this is the off-switch. */
/** P5d C2: after migration the legacy profile list is a collapsed, read-only reference; on v1 it renders as before. */
function LegacyWrap({ readOnly, count, children }: { readOnly: boolean; count: number; children: ReactNode }) {
  if (!readOnly) return <>{children}</>;
  return (
    <details className="re-legacy" data-testid="legacy-profiles-details">
      <summary data-testid="legacy-profiles-summary">
        <span className="field-label">LEGACY AGENT PROFILES · read-only · {count} profiles</span>
        <span className="muted small re-legacy-copy" data-testid="legacy-profiles-subtitle">
          Kept for older profile names until they&apos;re retired. Edit Roles and Tier Ladder above.
        </span>
      </summary>
      {children}
    </details>
  );
}

function StartAtLoginRow() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    void fetch("/__desktop/start-at-login", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => alive && d && setEnabled(Boolean(d.enabled)))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  if (enabled === null) return null; // not the desktop app (browser / phone): nothing to toggle
  return (
    <label className="ts-scale-head" data-testid="start-at-login-row" data-setting-id="start-at-login" style={{ cursor: "pointer" }}>
      <div>
        <div className="field-label">START AT LOGIN</div>
        <div className="muted small">Start VibeSquad agents at login (no window). Your agents keep running without opening the app.</div>
        {error && <div className="small" role="alert" data-testid="start-at-login-error" style={{ color: "var(--danger, #e5484d)" }}>{error}</div>}
      </div>
      <input
        type="checkbox"
        data-testid="start-at-login-toggle"
        checked={enabled}
        onChange={(e) => {
          const next = e.target.checked;
          setEnabled(next);
          setError("");
          void fetch("/__desktop/start-at-login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ enabled: next }),
          })
            .then(async (r) => {
              const d = await r.json().catch(() => ({}));
              if (!r.ok || d.ok === false) {
                setEnabled(!next);
                setError(String(d.error || "Could not change the login entry."));
              }
            })
            .catch(() => {
              setEnabled(!next);
              setError("Could not reach the desktop app.");
            });
        }}
      />
    </label>
  );
}

export type TeamSettingsPart = "account" | "remote" | "update" | "scale" | "runner" | "profiles" | "teams";

function StudioSetting({ projectId, name, enabled, onChange, "data-setting-id": settingId }: {
  projectId: string; name: string; enabled: boolean; onChange: (enabled: boolean) => void; "data-setting-id"?: string;
}) {
  const [detected, setDetected] = useState<string | null>(null);
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    void studioCall<{ present: boolean }>(projectId, "status", { signal: controller.signal })
      .then(({ present }) => {
        if (!controller.signal.aborted) setDetected(present ? projectId : null);
      }).catch(() => {});
    return () => controller.abort();
  }, [projectId]);
  return (
    <label className="muted small ts-project-check" data-setting-id={settingId}>
      <input type="checkbox" checked={enabled} aria-label={`Enable Storybook Studio for ${name}`} data-setting-focus={settingId ? "" : undefined}
        onChange={event => onChange(event.target.checked)} />{" "}
      <span>
        Enable Storybook Studio: this project&apos;s Storybook opens Studio. Turn it off to go back to the older Storybook view.
        {!enabled && detected === projectId && <span> · Recommended because this project has a studio/ folder.</span>}
      </span>
    </label>
  );
}

export type RevealSettingRequest = { id: string; seq: number };

export type TeamEditorHandle = {
  isDirty: () => boolean;
  save: () => Promise<boolean>;
  discard: () => void;
  scrollToError: () => void;
};

function describeTeamSaveShortError(r: SaveTeamsResult): string {
  if (r.status === 409) return "Not saved — changed elsewhere";
  if (r.status === 401 || r.status === 403) return "Not saved — not allowed";
  if (r.status === 400 || r.status === 422) return "Not saved — check settings";
  if (r.status && r.status >= 500) return "Not saved — server problem";
  return "Not saved — can't reach VibeSquad";
}

function describeTeamSaveError(r: SaveTeamsResult): string {
  const detail = r.error?.trim();
  const suffix = detail ? ` (${detail})` : "";
  if (r.status === 409) {
    return `Could not save: these settings changed somewhere else while you were editing${suffix}. Your edits are still on screen. Click Go back to saved settings to load the latest version, or try Save again.`;
  }
  if (r.status === 401 || r.status === 403) {
    return `Could not save: VibeSquad did not allow this change${suffix}. Your edits are still on screen. Make sure you are signed in as the owner and try again.`;
  }
  if (r.status === 400 || r.status === 422) {
    return `Could not save: VibeSquad rejected these settings${suffix}. Your edits are still on screen. Check the fields above and try again.`;
  }
  if (r.status && r.status >= 500) {
    return `Could not save: VibeSquad ran into a problem${suffix}. Your edits are still on screen. Try again in a moment, or check Diagnostics & Logs.`;
  }
  return `Could not save: ${detail || "VibeSquad could not be reached"}. Your edits are still on screen. Make sure VibeSquad is running and try again.`;
}

export function TeamSettingsModal({
  onClose,
  embedded = false,
  parts,
  onJumpToProfiles,
  editorRef,
  revealSetting,
  onRevealSettingDone,
}: {
  onClose: () => void;
  /** Render inline (inside the Settings home) instead of as its own modal. */
  embedded?: boolean;
  parts?: TeamSettingsPart[];
  onJumpToProfiles?: () => void;
  editorRef?: RefObject<TeamEditorHandle | null>;
  revealSetting?: RevealSettingRequest | null;
  onRevealSettingDone?: (seq: number) => void;
}) {
  const plain = useSkin();
  const teamsVersion = useTeams();
  const show = (p: TeamSettingsPart) => !parts || parts.includes(p);
  const rootRef = useRef<HTMLDivElement>(null);
  // The registry this editor started from (and its file revision). Saving merges against it, so a lane the
  // CLI added while the modal was open isn't mistaken for one the user deleted.
  const [base, setBase] = useState(snapshotTeams);
  const [teams, setTeams] = useState<TeamDef[]>(() => JSON.parse(JSON.stringify(base.teams)));
  const [openProjects, setOpenProjects] = useState<Set<number>>(() => new Set());
  const [openAdvanced, setOpenAdvanced] = useState<Set<number>>(() => new Set());
  const [addingProject, setAddingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectFolder, setNewProjectFolder] = useState("");
  const [removedUndo, setRemovedUndo] = useState<{ team: TeamDef; index: number } | null>(null);
  const [saveError, setSaveError] = useState<{ short: string; full: string; seq: number } | null>(null);
  const saveErrorRef = useRef<HTMLDivElement>(null);
  const saveErrorSeqRef = useRef(0);
  const teamDirty = useMemo(() => JSON.stringify(teams) !== JSON.stringify(base.teams), [teams, base.teams]);
  // Settings search "Crunch mode" lands on the current Squad's checkbox (first Squad when the current one is not listed).
  const crunchTargetId = (teams.some((x) => x.id === getCurrentSquadId()) ? getCurrentSquadId() : teams[0]?.id) ?? null;
  const [msg, setMsg] = useState("");
  const profileState = useProfiles();
  const { profiles, providers, installedProviders, schemaVersion } = profileState;
  // P5d C2: once profiles.json is v2 (a role was saved), the legacy editor is read-only: the server 409s role-changing writes.
  const legacyReadOnly = (schemaVersion ?? 0) >= 2;
  const [profileSaveError, setProfileSaveError] = useState<string | null>(null);
  const [editName, setSelectedProfileName] = useState("");
  const selectedProfileName = editName || coordinatorChoices({ profiles, providers }, "lead").selectedProfile || profiles[0]?.name || "";
  const activeProfile = profiles.find((p) => p.name === selectedProfileName) ?? profiles[0];
  const [draftProfile, setDraftProfile] = useState<Profile | null>(() => (activeProfile ? { ...activeProfile } : null));
  const [featuresJson, setFeaturesJson] = useState<string>(() =>
    activeProfile?.featureValues ? JSON.stringify(activeProfile.featureValues) : "{}",
  );
  const [profileDirty, setProfileDirty] = useState(false);

  const handleSelectProfile = (name: string) => {
    setSelectedProfileName(name);
    setProfileDirty(false);
    setProfileSaveError(null);
    const found = profiles.find((p) => p.name === name);
    if (found) {
      setDraftProfile({ ...found });
      setFeaturesJson(found.featureValues ? JSON.stringify(found.featureValues) : "{}");
    }
  };
  const selectProfileForEdit = handleSelectProfile;

  useEffect(() => {
    if (!profiles.length) return;
    const found = profiles.find((p) => p.name === selectedProfileName);
    if (!found) {
      if (profileDirty && draftProfile) return;
      const first = profiles[0];
      setSelectedProfileName(first.name);
      setDraftProfile({ ...first });
      setFeaturesJson(first.featureValues ? JSON.stringify(first.featureValues) : "{}");
      setProfileDirty(false);
    } else if (!draftProfile || !profileDirty) {
      setDraftProfile({ ...found });
      setFeaturesJson(found.featureValues ? JSON.stringify(found.featureValues) : "{}");
    }
  }, [profiles, selectedProfileName, profileDirty]);

  const onSeedDefaultPackInSettings = async () => {
    try {
      const res = await seedDefaultPack();
      setProfileDirty(false);
      if (res.profiles.length > 0) {
        const next = res.profiles.find((p) => p.name === selectedProfileName) ?? res.profiles[0];
        setSelectedProfileName(next.name);
        setDraftProfile({ ...next });
        setFeaturesJson(next.featureValues ? JSON.stringify(next.featureValues) : "{}");
      }
      setMsg(`Seeded ${res.profiles.length} default pack profiles to ~/.vibesquad/profiles.json`);
      setProfileSaveError(null);
    } catch (e) {
      const text = String((e as Error)?.message ?? e);
      setMsg("");
      setProfileSaveError(text);
    }
  };

  const onNewProfile = () => {
    let idx = 1;
    let candidateName = "Custom - Worker";
    while (profiles.some((p) => p.name === candidateName)) {
      idx += 1;
      candidateName = `Custom - Worker ${idx}`;
    }
    const fresh: Profile = {
      name: candidateName,
      role: "worker",
      ...newWorkerProfileDefaults(profileState),
      notes: `${SHARED_NOTE_PREFIX}\n\nCustom worker profile.`,
      brief: defaultBriefFor(candidateName, "worker"),
    };
    setSelectedProfileName(candidateName);
    setDraftProfile(fresh);
    setFeaturesJson("{}");
    setProfileDirty(true);
  };

  const onSaveProfile = async () => {
    if (!draftProfile) return;
    let parsedFv: Record<string, unknown> | undefined;
    if (featuresJson.trim()) {
      try {
        const val = JSON.parse(featuresJson);
        if (!val || typeof val !== "object" || Array.isArray(val)) throw new Error("must be an object");
        parsedFv = val as Record<string, unknown>;
      } catch {
        setMsg("");
        setProfileSaveError("Extra values (JSON) is not valid JSON. Use an object such as {} and try again.");
        return;
      }
    }
    try {
      const cleanFv = parsedFv && Object.keys(parsedFv).length > 0 ? parsedFv : undefined;
      await saveProfile({
        ...draftProfile,
        featureValues: cleanFv,
      });
      setSelectedProfileName(draftProfile.name);
      setProfileDirty(false);
      setProfileSaveError(null);
      setMsg(`Saved profile "${draftProfile.name}"`);
    } catch (e) {
      // P5d C2: a 409 (profiles.json migrated by a role save, maybe in another tab) says which role and where to edit it.
      const text = String((e as Error)?.message ?? e);
      setMsg("");
      setProfileSaveError(text);
    }
  };

  const [nameDraft, setNameDraft] = useState(() => (getUserName() === "you" ? "" : getUserName()));
  const lanEnabled = useLanEnabled();
  const remoteEnabled = useRemoteEnabled();
  const [showPairModal, setShowPairModal] = useState(false);
  const exposedIps = useExposedIpsStore();
  const updaterStatus = useUpdaterStatus();
  const desktopStatus = useDesktopStatus();
  const configWarnings = useConfigWarnings();
  useEffect(() => {
    void loadUserName();
    void fetchProfiles();
    void loadUpdaterStatus();
    void loadDesktopStatus();
  }, []);
  const isHostMode = !isRemote() && desktopStatus.loaded && desktopStatus.serverMode !== "remote";
  const uiScale = useUiScale();
  const uiScalePct = Math.round(uiScale * 100);
  const chatScale = useChatScale();
  const chatLinked = useChatScaleLinked();
  const chatScalePct = Math.round(chatScale * 100);
  const editTeams = (updater: TeamDef[] | ((ts: TeamDef[]) => TeamDef[])) => {
    setTeams(updater);
    setMsg("");
    setSaveError(null);
  };
  const patch = (i: number, p: Partial<TeamDef>) => editTeams((ts) => ts.map((t, j) => (j === i ? { ...t, ...p } : t)));
  const patchLane = (i: number, k: number, p: Partial<TeamDef["lanes"][number]>) =>
    patch(i, { lanes: teams[i].lanes.map((x, j) => (j === k ? { ...x, ...p } : x)) });

  const discardTeamEdits = () => {
    const nextTeams = JSON.parse(JSON.stringify(base.teams)) as TeamDef[];
    setTeams(nextTeams);
    setOpenProjects((prev) => new Set([...prev].filter((idx) => idx < nextTeams.length)));
    setOpenAdvanced((prev) => new Set([...prev].filter((idx) => idx < nextTeams.length)));
    setAddingProject(false);
    setNewProjectName("");
    setNewProjectFolder("");
    setRemovedUndo(null);
    setSaveError(null);
    setMsg("");
  };

  const toggleProjectOpen = (idx: number) => {
    setOpenProjects((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const setProjectAdvancedOpen = (idx: number, isOpen: boolean) => {
    setOpenAdvanced((prev) => {
      if (prev.has(idx) === isOpen) return prev;
      const next = new Set(prev);
      if (isOpen) next.add(idx);
      else next.delete(idx);
      return next;
    });
  };

  const submitNewProject = () => {
    if (!newProjectName.trim()) return;
    const created = createProjectDef(newProjectName, newProjectFolder, teams);
    const nextIndex = teams.length;
    editTeams([...teams, created]);
    setOpenProjects((prev) => new Set(prev).add(nextIndex));
    setAddingProject(false);
    setNewProjectName("");
    setNewProjectFolder("");
  };

  const save = async (): Promise<boolean> => {
    setMsg("Saving…"); // a repeat save must not leave the previous Saved notice standing while in flight
    setSaveError(null);
    const clean = prepareTeamsForSave(teams, base.teams);
    const r = await saveTeams(clean, { base, optimistic: false });
    if (!r.disk) {
      saveErrorSeqRef.current += 1;
      setMsg("");
      setSaveError({
        short: describeTeamSaveShortError(r),
        full: describeTeamSaveError(r),
        seq: saveErrorSeqRef.current,
      });
      return false;
    }
    // Keep editing from what was saved (including anything merged in), not the old snapshot.
    const saved = snapshotTeams();
    setBase(saved);
    setTeams(JSON.parse(JSON.stringify(saved.teams)));
    setRemovedUndo(null);
    setSaveError(null);
    setMsg("Saved");
    return true;
  };

  const scrollToError = () => {
    saveErrorRef.current?.scrollIntoView({ block: "nearest" });
  };

  const onRevealSettingDoneRef = useRef(onRevealSettingDone);
  onRevealSettingDoneRef.current = onRevealSettingDone;

  // Hydrate teams if the Projects page mounted before GET /api/teams settled.
  useEffect(() => {
    if (!show("teams") || teamDirty) return;
    if (base.teams.length > 0 && base.revision !== "unknown") return;
    const snap = snapshotTeams();
    if (!snap.teams.length) return;
    if (base.teams.length === 0 || (base.revision === "unknown" && snap.revision !== "unknown")) {
      setBase(snap);
      setTeams(JSON.parse(JSON.stringify(snap.teams)));
    }
  }, [teamsVersion, teamDirty, base.teams.length, base.revision]);

  // Deep-link jump: open the target row (and Advanced when needed), wait for commit, then scroll/flash/focus.
  useEffect(() => {
    if (!show("teams") || !revealSetting) return;
    if (!teams.length) {
      if (teamsSettledNow() || teamsErrorNow()) onRevealSettingDoneRef.current?.(revealSetting.seq);
      return;
    }
    const target = revealProjectSettingTarget(revealSetting.id, teams, crunchTargetId);
    if (target) {
      const needOpen = !openProjects.has(target.index);
      const needAdv = target.openAdvanced && !openAdvanced.has(target.index);
      if (needOpen || needAdv) {
        if (needOpen) setOpenProjects((prev) => (prev.has(target.index) ? prev : new Set(prev).add(target.index)));
        if (needAdv) setOpenAdvanced((prev) => (prev.has(target.index) ? prev : new Set(prev).add(target.index)));
        return;
      }
    }
    const root = rootRef.current;
    if (root && flashSettingTarget(root, revealSetting.id)) {
      onRevealSettingDoneRef.current?.(revealSetting.seq);
    } else if (teamsSettledNow() || teamsErrorNow()) {
      onRevealSettingDoneRef.current?.(revealSetting.seq);
    }
  }, [revealSetting, teams, crunchTargetId, openProjects, openAdvanced, teamsVersion]);

  useEffect(() => {
    if (!saveError) return;
    scrollToError();
  }, [saveError?.seq]);

  const dirtyRef = useRef(teamDirty);
  const saveRef = useRef(save);
  const discardRef = useRef(discardTeamEdits);
  const scrollToErrorRef = useRef(scrollToError);
  dirtyRef.current = teamDirty;
  saveRef.current = save;
  discardRef.current = discardTeamEdits;
  scrollToErrorRef.current = scrollToError;
  useEffect(() => {
    if (!editorRef || !show("teams")) return;
    const handle: TeamEditorHandle = {
      isDirty: () => dirtyRef.current,
      save: () => saveRef.current(),
      discard: () => discardRef.current(),
      scrollToError: () => scrollToErrorRef.current(),
    };
    editorRef.current = handle;
    return () => {
      if (editorRef.current === handle) editorRef.current = null;
    };
  }, [editorRef]);

  const footer = (
        <>
          <span
            className={saveError && !msg ? "team-save-footer-error small" : "muted small"}
            role={saveError && !msg ? "alert" : undefined}
            data-testid="team-save-msg"
          >
            {msg || (saveError ? saveError.short : teamDirty ? "Unsaved changes" : "")}
          </span>
          <button
            className="btn ghost"
            onClick={() => {
              resetTeamsToDisk();
              const disk = getDiskTeams();
              setBase(snapshotTeams());
              setTeams(disk);
              setOpenProjects((prev) => new Set([...prev].filter((idx) => idx < disk.length)));
              setOpenAdvanced((prev) => new Set([...prev].filter((idx) => idx < disk.length)));
              setAddingProject(false);
              setNewProjectName("");
              setNewProjectFolder("");
              setRemovedUndo(null);
              setSaveError(null);
              setMsg("Back to the last saved settings");
            }}
          >
            Go back to saved settings
          </button>
          <button
            className="btn ghost"
            onClick={() => navigator.clipboard?.writeText(JSON.stringify({ teams }, null, 2)).then(() => setMsg("Settings copied"))}
          >
            Copy settings as text
          </button>
          <button className="btn ok" data-testid="team-save-btn" onClick={() => void save()}>
            Save
          </button>
        </>
  );

  const body = (
    <>
      {show("account") && configWarnings.length > 0 && (
        <section className="ts-team" data-testid="settings-config-warnings" style={{ borderLeftColor: "#ffb000" }}>
          <div className="field-label" style={{ color: "var(--amber-t)" }}>⚠ CONFIG WARNING</div>
          {configWarnings.map((w, idx) => (
            <div key={idx} className="stat-alert small">
              {w}
            </div>
          ))}
        </section>
      )}
      {show("account") && <section className="ts-team" data-testid="user-name-section" data-setting-id="user-name">
        <div className="field-label">YOUR NAME</div>
        <div className="muted small">Shown on items that need you, in the feed, and in alerts.</div>
        <input
          data-testid="settings-user-name-input"
          value={nameDraft}
          placeholder="you"
          maxLength={40}
          onChange={(e) => {
            setNameDraft(e.target.value);
            saveUserName(e.target.value);
          }}
        />
      </section>}
      {show("remote") && (
        <>
          <section className="ts-team" data-testid="remote-control-section" data-setting-id="remote-control">
            <div className="ts-scale-head">
              <div>
                <div className="field-label">REMOTE CONTROL &amp; REMOTE ACCESS</div>
                <div className="muted small">
                  {plain
                    ? "Allow paired phones, tablets, and laptops to open VibeSquad over your home network or NordVPN Meshnet."
                    : <>Allow paired phones, tablets, and laptops to open VibeSquad over Home LAN or NordVPN Meshnet (<code>~/.vibesquad/settings.json</code> → <code>remote.enabled</code>). Fixes &quot;VibeSquad remote access is off on the PC&quot;.</>}
                </div>
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontWeight: 700 }}>
                <input
                  type="checkbox"
                  data-testid="settings-remote-enabled-toggle"
                  checked={remoteEnabled}
                  onChange={(e) => {
                    void saveRemoteEnabled(e.target.checked);
                  }}
                />
                <span>{remoteEnabled ? "Enabled" : "Off"}</span>
              </label>
            </div>
          </section>
          <section className="ts-team" data-testid="lan-access-section" data-setting-id="lan">
            <div className="ts-scale-head">
              <div>
                <div className="field-label">ALLOW OTHER DEVICES (HOME LAN / MESHNET)</div>
                <div className="muted small">
                  Expose HTTPS on port <code>4180</code> over your Home Wi-Fi / LAN or NordVPN Meshnet. Saved so restarts keep your choice. Pairing with a 6-digit code is still required.
                  {lanEnabled && exposedIps.length > 0 ? ` Active on: ${exposedIps.join(", ")}.` : ""}
                </div>
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontWeight: 700 }}>
                <input
                  type="checkbox"
                  data-testid="settings-lan-enabled-toggle"
                  checked={lanEnabled}
                  onChange={(e) => {
                    void saveLanEnabled(e.target.checked);
                  }}
                />
                <span>{lanEnabled ? "Enabled" : "Off (this computer only)"}</span>
              </label>
            </div>
          </section>
          <section className="ts-team" data-testid="settings-remote-pair-card">
            <div className="ts-scale-head">
              <div>
                <div className="field-label">LINK / PAIR A DEVICE</div>
                <div className="muted small">
                  Generate a QR code or 6-digit pairing code to connect another PC, phone, or tablet in seconds.
                </div>
              </div>
              <button
                type="button"
                className="btn ok small"
                data-testid="settings-open-pair-device-btn"
                onClick={() => setShowPairModal(true)}
              >
                📱 Link / Pair a Device (QR &amp; 6-Digit Code)
              </button>
            </div>
          </section>
        </>
      )}
      {showPairModal && <PairDeviceModal onClose={() => setShowPairModal(false)} />}
      {show("update") && <section className="ts-team" data-testid="update-channel-section">
        <div className="ts-scale-head">
          <div>
            <div className="field-label">UPDATE CHANNEL (v{updaterStatus.currentVersion})</div>
            <div className="muted small">
              <b>Stable</b> prompts before restarting on new releases. <b>Beta</b> installs rolling pre-releases automatically when no agent turn is mid-flight.
            </div>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className={`btn small ${updaterStatus.channel === "stable" ? "on" : "ghost"}`}
              data-testid="update-channel-stable"
              onClick={() => void saveUpdateChannel("stable")}
            >
              Stable
            </button>
            <button
              type="button"
              className={`btn small ${updaterStatus.channel === "beta" ? "on" : "ghost"}`}
              data-testid="update-channel-beta"
              onClick={() => void saveUpdateChannel("beta")}
            >
              Beta
            </button>
          </div>
        </div>
        <StartAtLoginRow />
      </section>}
      {show("scale") && <section className="ts-team ts-scale-section" data-testid="ui-scale-section">
        <div className="ts-scale-head">
          <div>
            <div className="field-label">DISPLAY &amp; 4K UI SCALE</div>
            <div className="muted small">
              Per-device interface scale ({uiScalePct}%). Keyboard:{" "}
              <kbd className="kbd">Ctrl + =</kbd> / <kbd className="kbd">Ctrl + -</kbd> / <kbd className="kbd">Ctrl + 0</kbd>
            </div>
          </div>
          <span className="ui-scale-readout" data-testid="ui-scale-value">
            {uiScalePct}%
          </span>
        </div>
        <div className="ts-scale-controls">
          <input
            type="range"
            min={80}
            max={200}
            step={5}
            value={uiScalePct}
            aria-label="Display & 4K UI Scale"
            data-testid="ui-scale-slider"
            className="ui-scale-slider"
            onChange={(e) => setUiScale(Number(e.target.value) / 100)}
          />
          <div className="ts-scale-presets">
            {UI_SCALE_PRESETS.map((preset) => {
              const pct = Math.round(preset * 100);
              const active = Math.abs(uiScale - preset) < 0.01;
              return (
                <button
                  key={pct}
                  type="button"
                  className={`btn small ${active ? "on" : "ghost"}`}
                  data-testid={`ui-scale-preset-${pct}`}
                  onClick={() => setUiScale(preset)}
                >
                  {pct}%
                </button>
              );
            })}
            <button
              type="button"
              className="btn ghost small"
              data-testid="ui-scale-reset"
              onClick={() => resetAllScales(false)}
            >
              Reset (100%)
            </button>
          </div>
          <div className="ts-chat-scale-row" data-testid="chat-scale-row">
            <label className="field-label" htmlFor="chat-scale-slider">Chat text</label>
            <input
              id="chat-scale-slider"
              type="range"
              min={80}
              max={200}
              step={5}
              value={chatScalePct}
              aria-label="Chat text scale"
              data-testid="chat-scale-slider"
              className="ui-scale-slider"
              onChange={(e) => setChatScale(Number(e.target.value) / 100)}
            />
            <span className="ui-scale-readout" data-testid="chat-scale-value">{chatScalePct}%</span>
            <label className="small muted ts-chat-scale-link">
              <input
                type="checkbox"
                checked={chatLinked}
                data-testid="chat-scale-follow"
                onChange={(e) => setChatScale(e.target.checked ? null : chatScale)}
              />{" "}
              Follow UI scale
            </label>
          </div>
        </div>
      </section>}
      {show("runner") && <ModelModesSection showHeading={!embedded} />}
      {show("runner") && isHostMode && (
        <section className="ts-team" data-testid="runner-settings-section">
          <h3>Local runner CLI settings</h3>
          <RunnerSettingsSection />
        </section>
      )}
      {show("profiles") && <RoleEditorSection />}
      {show("profiles") && <LadderEditorSection />}
      {show("profiles") && <section
        className={`ts-team${legacyReadOnly ? " re-legacy-ro" : ""}`}
        data-testid="profiles-settings-section"
        data-setting-id="profiles"
        data-readonly={legacyReadOnly ? "true" : undefined}
      >
        <LegacyWrap readOnly={legacyReadOnly} count={pickableProfiles(profiles, selectedProfileName).length}>
        {!legacyReadOnly && <div className="ts-scale-head" style={{ marginBottom: 8 }}>
          <div>
            <div className="field-label">{plain ? `Older agent profiles (${pickableProfiles(profiles, selectedProfileName).length})` : `LEGACY AGENT PROFILES (~/.vibesquad/profiles.json · ${pickableProfiles(profiles, selectedProfileName).length} profiles)`}</div>
            <div className="muted small" data-testid="legacy-profiles-subtitle">
              Spawns that ask for an old profile name (like &quot;Implement - Sonnet&quot;) use these. Until you save a role above,
              the Roles editor shows roles built from these profiles; the first role save makes this list read-only.
            </div>
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn small"
              data-testid="settings-seed-default-pack-btn"
              onClick={() => void onSeedDefaultPackInSettings()}
            >
              {plain ? `Add default profiles (${DEFAULT_PROFILES.length})` : <>Seed Default Pack ({DEFAULT_PROFILES.length})</>}
            </button>
            <button
              type="button"
              className="btn ghost small"
              data-testid="settings-new-profile-btn"
              onClick={onNewProfile}
            >
              + New Profile
            </button>
          </div>
        </div>}
        <div
          data-testid="settings-profile-roster"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 4,
            maxHeight: 280,
            overflowY: "auto",
            marginBottom: 12,
            padding: 6,
            border: "1px solid var(--line)",
            background: "var(--well)",
          }}
        >
          {pickableProfiles(profiles, selectedProfileName).map((p) => {
            const isSelected = p.name === selectedProfileName;
            const inst = installedProviders.includes(p.provider);
            return (
              <button
                key={p.name}
                type="button"
                data-testid={`roster-profile-row-${p.name}`}
                onClick={() => handleSelectProfile(p.name)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  flexWrap: "wrap",
                  padding: "6px 10px",
                  textAlign: "left",
                  cursor: "pointer",
                  fontFamily: "inherit",
                  color: "inherit",
                  background: isSelected ? "var(--cyan-dim)" : "var(--well)",
                  border: isSelected ? "1px solid var(--cyan)" : "1px solid var(--line)",
                  opacity: inst ? 1 : 0.7,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span className="chip">{p.role.toUpperCase()}</span>
                  <b title={p.name}>{p.name}</b>
                  {profileRoleName(p.name) && <span className="muted small">→ {profileRoleName(p.name)}</span>}
                  <span className="def-badge">
                    {p.provider} / {p.model}
                  </span>
                  {p.modeId && (
                    <span className="def-badge">
                      <b>mode</b> {p.modeId}
                    </span>
                  )}
                  {p.thinkingOptionId && (
                    <span className="def-badge">
                      <b>think</b> {p.thinkingOptionId}
                    </span>
                  )}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  {!inst && <span className="pill diag warn">install {p.provider}</span>}
                </div>
              </button>
            );
          })}
        </div>
        {draftProfile && (
          <fieldset
            className="re-legacy-form"
            disabled={legacyReadOnly}
            data-testid="settings-profile-form"
            style={{ display: "flex", flexDirection: "column", gap: 8 }}
          >
            <div className="row2">
              <Field label="PROFILE">
                <select
                  value={profiles.some((p) => p.name === selectedProfileName) ? selectedProfileName : ""}
                  data-testid="settings-profile-select"
                  onChange={(e) => selectProfileForEdit(e.target.value)}
                >
                  {!profiles.some((p) => p.name === selectedProfileName) && (
                    <option value="">{draftProfile.name} (unsaved)</option>
                  )}
                  {pickableProfiles(profiles, selectedProfileName).map((p) => {
                    const inst = installedProviders.includes(p.provider);
                    const label = p.name;
                    return (
                      <option key={p.name} value={p.name} title={p.name}>
                        {inst ? label : `${label} (install ${p.provider})`}
                      </option>
                    );
                  })}
                </select>
              </Field>
              <Field label="NAME">
                <input
                  value={draftProfile.name}
                  data-testid="settings-profile-name"
                  onChange={(e) => {
                    setProfileDirty(true);
                    setDraftProfile({ ...draftProfile, name: e.target.value });
                  }}
                />
              </Field>
              <Field label="ROLE">
                <select
                  value={draftProfile.role}
                  data-testid="settings-profile-role"
                  onChange={(e) => {
                    setProfileDirty(true);
                    setDraftProfile({ ...draftProfile, role: e.target.value as Role });
                  }}
                >
                  <option value="lead">LEAD</option>
                  <option value="brainstorm">BRAINSTORM</option>
                  <option value="worker">WORKER</option>
                </select>
              </Field>
            </div>
            <div className="row2">
              <Field label="PROVIDER">
                <input
                  value={draftProfile.provider}
                  data-testid="settings-profile-provider"
                  onChange={(e) => {
                    setProfileDirty(true);
                    setDraftProfile({ ...draftProfile, provider: e.target.value });
                  }}
                />
              </Field>
              <Field label="MODEL">
                <input
                  value={draftProfile.model}
                  data-testid="settings-profile-model"
                  onChange={(e) => {
                    setProfileDirty(true);
                    setDraftProfile({ ...draftProfile, model: e.target.value });
                  }}
                />
              </Field>
            </div>
            <div className="row2">
              <Field label={plain ? "Mode" : "MODE ID"}>
                <input
                  value={draftProfile.modeId ?? ""}
                  placeholder="auto / accept-edits / build / plan / default"
                  data-testid="settings-profile-mode"
                  onChange={(e) => {
                    setProfileDirty(true);
                    setDraftProfile({ ...draftProfile, modeId: e.target.value || undefined });
                  }}
                />
              </Field>
              <Field label="THINKING">
                <input
                  value={draftProfile.thinkingOptionId ?? ""}
                  placeholder="low / medium / high / default"
                  data-testid="settings-profile-thinking"
                  onChange={(e) => {
                    setProfileDirty(true);
                    setDraftProfile({ ...draftProfile, thinkingOptionId: e.target.value || undefined });
                  }}
                />
              </Field>
              <Field label={plain ? "Extra values (JSON)" : "FEATURE VALUES (JSON)"}>
                <input
                  value={featuresJson}
                  data-testid="settings-profile-features"
                  onChange={(e) => {
                    setProfileDirty(true);
                    setFeaturesJson(e.target.value);
                  }}
                />
              </Field>
            </div>
            <Field label="NOTES (added to the prompt, shared across projects)">
              <textarea
                rows={4}
                value={draftProfile.notes}
                data-testid="settings-profile-notes"
                onChange={(e) => {
                  setProfileDirty(true);
                  setDraftProfile({ ...draftProfile, notes: e.target.value });
                }}
              />
            </Field>
            {detectNoteWarnings(draftProfile.notes).map((w, idx) => (
              <div key={idx} className="stat-alert small" data-testid="settings-profile-note-warning">
                ⚠ {w}
              </div>
            ))}
            {!legacyReadOnly && (
              <div>
                <button type="button" className="btn ok small" data-testid="save-profile-btn" onClick={onSaveProfile}>
                  Save profile ({draftProfile.name})
                </button>
              </div>
            )}
          </fieldset>
        )}
        {profileSaveError && (
          <div className="stat-alert small" role="alert" data-testid="settings-profile-save-error">
            {profileSaveError}
          </div>
        )}
        </LegacyWrap>
      </section>}
      {show("teams") && <>
      {saveError && (
        <div ref={saveErrorRef} className="team-save-error small" role="alert" data-testid="team-save-error">
          {saveError.full}
        </div>
      )}
      {teams.map((t, i) => {
        const isOpen = openProjects.has(i);
        const swatchColor = /^#[0-9a-f]{6}$/i.test(t.color) ? t.color : "#777777";
        const displayName = t.name || t.id || "Untitled project";
        // Settings-home jump anchors go on the first project (or crunchTargetId) so each id stays unique.
        return (
          <section
            key={i}
            className={`ts-project${isOpen ? " is-open" : ""}`}
            style={{ borderLeftColor: t.color }}
            data-testid={`project-row-${i}`}
            data-setting-id={i === 0 ? "teams" : undefined}
          >
            <button
              type="button"
              className="ts-project-head"
              aria-expanded={isOpen}
              data-testid={`project-toggle-${i}`}
              data-setting-focus={i === 0 ? "" : undefined}
              onClick={() => toggleProjectOpen(i)}
            >
              <span className="ts-project-swatch" style={{ background: swatchColor }} aria-hidden="true" />
              <span className="ts-project-name">{displayName}</span>
              <span className="ts-project-chevron" aria-hidden="true">{isOpen ? "▾" : "▸"}</span>
            </button>
            {isOpen && (
              <div className="ts-project-body" data-testid={`project-body-${i}`}>
                <div className="ts-project-fields">
                  <Field label="NAME">
                    <input
                      aria-label="Project name"
                      value={t.name}
                      onChange={(e) => patch(i, { name: e.target.value })}
                    />
                  </Field>
                  <Field label="COLOR">
                    <span className="color-row">
                      <input
                        type="color"
                        aria-label="Project color picker"
                        value={swatchColor}
                        onChange={(e) => patch(i, { color: e.target.value })}
                      />
                      <input
                        aria-label="Project color"
                        value={t.color}
                        onChange={(e) => patch(i, { color: e.target.value })}
                      />
                    </span>
                  </Field>
                </div>
                <div className="ts-project-subsection" data-setting-id={i === 0 ? "path-matchers" : undefined}>
                  <div className="field-label">FOLDERS</div>
                  <div className="muted small">
                    A folder with this name belongs to this project. End it with - to match every name that starts that way.
                  </div>
                  {t.paths.map((p, k) => (
                    <div key={k} className="row-lane paths">
                      <input
                        aria-label={`Folder ${k + 1}`}
                        data-setting-focus={i === 0 && k === 0 ? "" : undefined}
                        value={p}
                        onChange={(e) => patch(i, { paths: t.paths.map((x, j) => (j === k ? e.target.value : x)) })}
                      />
                      <button
                        type="button"
                        className="btn ghost small"
                        aria-label="Remove folder"
                        onClick={() => patch(i, { paths: t.paths.filter((_, j) => j !== k) })}
                      >
                        −
                      </button>
                    </div>
                  ))}
                  <button
                    type="button"
                    className="btn ghost small"
                    data-setting-focus={i === 0 && t.paths.length === 0 ? "" : undefined}
                    onClick={() => patch(i, { paths: [...t.paths, ""] })}
                  >
                    Add a folder
                  </button>
                </div>
                <label className="muted small ts-project-check" data-setting-id={t.id === crunchTargetId ? "crunch-mode" : undefined}>
                  <input
                    type="checkbox"
                    data-setting-focus={t.id === crunchTargetId ? "" : undefined}
                    aria-label="Crunch mode"
                    checked={t.vibeMode === true}
                    onChange={(e) => patch(i, { vibeMode: e.target.checked })}
                  />{" "}
                  <span>
                    Crunch mode: agents go with their best choice until there is a build to try. They still stop for deletes, releases, money and anything sent outside.
                  </span>
                </label>
                <StudioSetting
                  projectId={base.teams.find((team) => team.id === t.id)?.id ?? ""}
                  name={displayName}
                  enabled={t.studioEnabled === true}
                  onChange={(studioEnabled) => patch(i, { studioEnabled })}
                  data-setting-id={t.id === crunchTargetId ? "storybook-studio" : undefined}
                />
                <div className="ts-project-actions">
                  <button
                    type="button"
                    className="btn ghost small bad-btn"
                    onClick={() => {
                      setRemovedUndo({ team: teams[i], index: i });
                      setOpenProjects((prev) => shiftIndexSetOnRemove(prev, i));
                      setOpenAdvanced((prev) => shiftIndexSetOnRemove(prev, i));
                      editTeams((ts) => ts.filter((_, j) => j !== i));
                    }}
                  >
                    Remove project
                  </button>
                </div>
                <details
                  className="ts-project-advanced"
                  open={openAdvanced.has(i)}
                  onToggle={(e) => setProjectAdvancedOpen(i, e.currentTarget.open)}
                  data-testid={`project-advanced-${i}`}
                >
                  <summary className="ts-project-advanced-toggle">Advanced</summary>
                  <div className="ts-project-advanced-body">
                    <p className="muted small ts-project-advanced-note">
                      VibeSquad looks after these by itself. Chat size limits are in tokens (about ¾ of a word each).
                    </p>
                    <div className="ts-token-grid" data-setting-id={i === 0 ? "token-thresholds" : undefined}>
                      <Field label="Buddy (planning chat): warn at (tokens)">
                        <input
                          type="number"
                          aria-label="Buddy (planning chat): warn at (tokens)"
                          data-setting-focus={i === 0 ? "" : undefined}
                          value={t.brainstormWarnTokens ?? BRAINSTORM_WARN_DEFAULT}
                          onChange={(e) => patch(i, { brainstormWarnTokens: Number(e.target.value) || BRAINSTORM_WARN_DEFAULT })}
                        />
                      </Field>
                      <Field label="Buddy (planning chat): restart at (tokens)">
                        <input
                          type="number"
                          aria-label="Buddy (planning chat): restart at (tokens)"
                          value={t.brainstormRestartTokens ?? BRAINSTORM_RESTART_DEFAULT}
                          onChange={(e) => patch(i, { brainstormRestartTokens: Number(e.target.value) || BRAINSTORM_RESTART_DEFAULT })}
                        />
                      </Field>
                      <Field label="Lead (work coordinator): shorten chat at (tokens)">
                        <input
                          type="number"
                          aria-label="Lead (work coordinator): shorten chat at (tokens)"
                          data-testid="lead-flag-tokens"
                          value={t.leadFlagTokens ?? LEAD_FLAG_DEFAULT}
                          onChange={(e) => patch(i, { leadFlagTokens: Number(e.target.value) || LEAD_FLAG_DEFAULT })}
                        />
                      </Field>
                      <Field label="Lead (work coordinator): start fresh at (tokens)">
                        <input
                          type="number"
                          aria-label="Lead (work coordinator): start fresh at (tokens)"
                          data-testid="lead-auto-handoff-tokens"
                          value={t.leadAutoHandoffTokens ?? LEAD_AUTO_HANDOFF_DEFAULT}
                          onChange={(e) => patch(i, { leadAutoHandoffTokens: Number(e.target.value) || LEAD_AUTO_HANDOFF_DEFAULT })}
                        />
                      </Field>
                      <Field label="Lead (work coordinator): force fresh start at (tokens)">
                        <input
                          type="number"
                          aria-label="Lead (work coordinator): force fresh start at (tokens)"
                          data-testid="lead-hard-cap-tokens"
                          value={t.leadHardCapTokens ?? LEAD_HARD_CAP_DEFAULT}
                          onChange={(e) => patch(i, { leadHardCapTokens: Number(e.target.value) || LEAD_HARD_CAP_DEFAULT })}
                        />
                      </Field>
                    </div>
                    <div className="ts-project-subsection">
                      <div className="field-label">AREAS OF WORK</div>
                      <div className="muted small">
                        Separate parts of this project, each with a short name, a display name, and any nicknames separated by commas.
                      </div>
                      {t.lanes.map((l, k) => (
                        <div key={k} className="row-lane">
                          <input
                            value={l.id}
                            aria-label="Area short name"
                            placeholder="short name"
                            onChange={(e) => patchLane(i, k, { id: e.target.value })}
                          />
                          <input
                            value={l.name}
                            aria-label="Area display name"
                            placeholder="display name"
                            onChange={(e) => patchLane(i, k, { name: e.target.value })}
                          />
                          <input
                            value={(l.aliases ?? []).join(", ")}
                            aria-label="Area nicknames"
                            placeholder="nicknames, with commas between"
                            onChange={(e) => patchLane(i, k, { aliases: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })}
                          />
                          <button
                            type="button"
                            className="btn ghost small"
                            aria-label="Remove area"
                            onClick={() => patch(i, { lanes: t.lanes.filter((_, j) => j !== k) })}
                          >
                            −
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        className="btn ghost small"
                        onClick={() => patch(i, { lanes: [...t.lanes, { id: "", name: "" }] })}
                      >
                        Add an area
                      </button>
                    </div>
                  </div>
                </details>
              </div>
            )}
          </section>
        );
      })}
      {addingProject ? (
        <form
          className="ts-project-add-form"
          data-testid="add-project-form"
          onSubmit={(e) => {
            e.preventDefault();
            submitNewProject();
          }}
        >
          <div className="field-label">ADD A PROJECT</div>
          <div className="ts-project-fields">
            <Field label="NAME">
              <input
                autoFocus
                data-testid="add-project-name"
                aria-label="New project name"
                placeholder="My project"
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
              />
            </Field>
            <Field label="FOLDER">
              <input
                data-testid="add-project-folder"
                aria-label="New project folder"
                placeholder="my-project"
                value={newProjectFolder}
                onChange={(e) => setNewProjectFolder(e.target.value)}
              />
            </Field>
          </div>
          <div className="ts-add-project-actions">
            <button
              type="submit"
              className="btn ok small"
              data-testid="add-project-submit"
              disabled={!newProjectName.trim()}
            >
              Add
            </button>
            <button
              type="button"
              className="btn ghost small"
              data-testid="add-project-cancel"
              onClick={() => {
                setAddingProject(false);
                setNewProjectName("");
                setNewProjectFolder("");
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          className="btn"
          data-testid="add-project-btn"
          onClick={() => setAddingProject(true)}
        >
          Add a project
        </button>
      )}
      {removedUndo && (
        <div className="team-removed-undo small" role="status" data-testid="team-removed-undo">
          <span>
            Removed <b>{removedUndo.team.name || removedUndo.team.id}</b>. Not saved yet.
          </span>
          <button
            type="button"
            className="btn ghost small"
            data-testid="team-removed-undo-btn"
            onClick={() => {
              const { team, index } = removedUndo;
              setRemovedUndo(null);
              const insertAt = Math.min(index, teams.length);
              setOpenProjects((prev) => shiftIndexSetOnInsert(prev, insertAt));
              setOpenAdvanced((prev) => shiftIndexSetOnInsert(prev, insertAt));
              editTeams((ts) => {
                const next = [...ts];
                next.splice(Math.min(index, next.length), 0, team);
                return next;
              });
            }}
          >
            Undo
          </button>
        </div>
      )}
      </>}
    </>
  );

  if (embedded) {
    return (
      <div className="settings-embedded" ref={rootRef}>
        {body}
        {show("teams") ? <div className="modal-foot">{footer}</div> : msg && <div className="muted small">{msg}</div>}
      </div>
    );
  }
  return (
    <Modal title="Settings" onClose={onClose} wide footer={footer}>
      {body}
    </Modal>
  );
}
