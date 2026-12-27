import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePhoneBackLayer } from "./phoneBack";
import {
  onShellStorage, PLAIN_EVENT, readPlain, readShell, revertConfirmText, revertLabel, revertNote, revertProjectToClassic,
  revertState, SHELL_EVENT, writePlain, writeShell,
} from "./shellV2Logic";
import { isAndroidUserAgent, isPhoneShell } from "./phoneShell";
import { writeSkin } from "./skin";
import { useSkin, useSkinChoice } from "./useSkin";
import { getCurrentSquadId } from "./currentSquad";
import { applyControllerRevert, refreshTeams, snapshotTeams, TEAMS, useTeams } from "./teams";
import { Modal } from "./TeamActions";
import { InPageConfirm, ResetConfirm } from "./ResetConfirm";
import { TeamSettingsModal, type TeamEditorHandle, type TeamSettingsPart } from "./TeamSettingsModal";
import "./teamSettings.css";
import { PushNotificationControls, playAlertChime } from "./notifications";
import { checkForUpdates, updateLabel, type UpdateCheck } from "./DiagnosticsModal";
import { rolePickRows, useProfiles } from "./profiles";
import { triggerUpdateInstall, useUpdaterStatus } from "./userName";
import { clearSession, isRemote } from "./remoteSession";
import { KeybindingsEditor } from "./KeybindingsEditor";
import { requestFailureText } from "./requestFailureCopy.ts";
import {
  allSettings,
  exportPrefs,
  flashSettingTarget,
  getPref,
  importPrefs,
  normalizeHomeSection,
  PREF_DEFAULTS,
  PREF_DEFS,
  prefDef,
  resetPref,
  resetSection,
  searchSettings,
  usePref,
  usePrefsVersion,
  visiblePrefDefs,
  type HomeSection,
  type HomeSectionInput,
  type PrefKey,
  type PrefSection,
  type SettingHit,
} from "./prefs";

const NAV: { id: HomeSection; label: string }[] = [
  { id: "app", label: "App" },
  { id: "chat", label: "Chat" },
  { id: "notifications", label: "Notifications" },
  { id: "newAgent", label: "New Agent defaults" },
  { id: "keys", label: "Keybindings" },
  { id: "projects", label: "Projects" },
  { id: "remote", label: "Remote Control" },
  { id: "runner", label: "Models & Providers" },
  { id: "profiles", label: "Specialists" },
  { id: "about", label: "About" },
];
const navLabel = (s: HomeSection) => NAV.find((n) => n.id === s)!.label;
const PREF_SECTIONS = new Set<HomeSection>(["app", "chat", "notifications", "newAgent"]);
const REHOUSED: Partial<Record<HomeSection, TeamSettingsPart[]>> = { projects: ["teams"], runner: ["runner"], profiles: ["profiles"], remote: ["remote"] };

// The palette ("Settings: <name>") asks for a setting before the home mounts; the home picks it up on open.
let pendingTarget: string | null = null;
export function requestSettingsTarget(id: string): void {
  pendingTarget = id;
  window.dispatchEvent(new CustomEvent("vs:settings-target", { detail: id }));
}

export function SettingsHome(props: { onClose: () => void; onDiagnostics: () => void; onLicenses: () => void; onChecklist: () => void; initialSection?: HomeSectionInput; autoFocusSearch?: boolean }) {
  const isPhone = useIsPhone();
  const initialSection = normalizeHomeSection(props.initialSection);
  const [section, setSection] = useState<HomeSection>(initialSection);
  const [visited, setVisited] = useState<Set<HomeSection>>(() => new Set([initialSection]));
  const [q, setQ] = useState("");
  const searching = q.trim().length > 0;
  const [msg, setMsg] = useState("");
  const [askClose, setAskClose] = useState(false);
  const [savingClose, setSavingClose] = useState(false);
  const savingCloseRef = useRef(false);
  savingCloseRef.current = savingClose;
  usePhoneBackLayer(askClose, () => {
    if (savingCloseRef.current) return false;
    setAskClose(false);
  });
  const fileRef = useRef<HTMLInputElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const navItemsRef = useRef<HTMLDivElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const [navAtEnd, setNavAtEnd] = useState(true);
  const teamEditorRef = useRef<TeamEditorHandle | null>(null);
  const jumpingRef = useRef(false);
  const jumpSeqRef = useRef(0);
  const [jumpTarget, setJumpTarget] = useState<{ id: string; section: HomeSection; seq: number } | null>(null);

  const go = (s: HomeSection, fromJump = false) => {
    if (!fromJump) {
      jumpingRef.current = false;
      setJumpTarget(null);
    }
    setSection(s);
    setVisited((v) => (v.has(s) ? v : new Set(v).add(s)));
    if (!jumpingRef.current && paneRef.current) paneRef.current.scrollTop = 0;
  };

  useEffect(() => {
    if (!jumpingRef.current && paneRef.current) paneRef.current.scrollTop = 0;
  }, [section]);

  const syncNavAtEnd = () => {
    const el = navItemsRef.current;
    if (!el) return;
    setNavAtEnd(el.scrollWidth - el.clientWidth - el.scrollLeft <= 1);
  };

  useEffect(() => {
    const el = navItemsRef.current;
    if (!el) return;
    if (!searching) {
      const active = el.querySelector<HTMLElement>(".settings-nav-item.on");
      active?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
    }
    syncNavAtEnd();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncNavAtEnd) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [section, searching]);

  const requestClose = (): boolean => {
    if (savingClose) return false;
    if (teamEditorRef.current?.isDirty()) {
      setAskClose(true);
      return false;
    }
    props.onClose();
    return true;
  };

  const discardAndClose = () => {
    teamEditorRef.current?.discard();
    setAskClose(false);
    props.onClose();
  };

  const saveAndClose = async () => {
    const editor = teamEditorRef.current;
    if (!editor) {
      setAskClose(false);
      props.onClose();
      return;
    }
    setSavingClose(true);
    try {
      const ok = await editor.save();
      setAskClose(false);
      if (ok) props.onClose();
      else {
        go("projects");
        requestAnimationFrame(() => editor.scrollToError());
      }
    } finally {
      setSavingClose(false);
    }
  };

  const jumpTo = (id: string) => {
    const hit = allSettings().find((s) => s.id === id);
    if (!hit) return;
    jumpingRef.current = true;
    setQ("");
    go(hit.section, true);
    jumpSeqRef.current += 1;
    setJumpTarget({ id, section: hit.section, seq: jumpSeqRef.current });
  };

  const finishJump = (seq: number) => {
    if (jumpSeqRef.current === seq) jumpingRef.current = false;
    setJumpTarget((cur) => (cur?.seq === seq ? null : cur));
  };

  useEffect(() => {
    if (!jumpTarget || searching || section !== jumpTarget.section) return;
    if (jumpTarget.section === "projects") return; // Handled by TeamSettingsModal once mounted and loaded.
    if (paneRef.current) {
      flashSettingTarget(paneRef.current, jumpTarget.id);
      finishJump(jumpTarget.seq);
    }
  }, [jumpTarget, searching, section, visited]);

  useEffect(() => {
    if (pendingTarget) jumpTo(pendingTarget);
    pendingTarget = null;
    const on = (e: Event) => {
      pendingTarget = null;
      jumpTo((e as CustomEvent<string>).detail);
    };
    window.addEventListener("vs:settings-target", on);
    return () => window.removeEventListener("vs:settings-target", on);
  }, []);

  const doExport = () => {
    const url = URL.createObjectURL(new Blob([exportPrefs()], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `vibesquad-prefs-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setMsg("Exported app settings");
  };

  const doImport = async (f: File | undefined) => {
    if (!f) return;
    const r = importPrefs(await f.text());
    setMsg(r.ok ? `Imported ${r.applied.length} setting(s)${r.skipped.length ? `, skipped ${r.skipped.length} unknown or invalid` : ""}` : `Import failed: ${r.error}`);
    if (fileRef.current) fileRef.current.value = "";
  };

  const hits = searchSettings(q);

  return (
    <Modal
      title="Settings"
      onClose={requestClose}
      onBack={requestClose}
      wide
      className="settings-home"
      footer={
        <>
          {askClose && (
            <InPageConfirm
              title="You have unsaved project changes."
              yes={savingClose ? "Saving…" : "Save and close"}
              trigger={doneRef}
              className="settings-unsaved-confirm"
              testId="settings-unsaved-confirm"
              onConfirm={() => void saveAndClose()}
              onClose={() => setAskClose(false)}
            >
              Choose Cancel to keep editing, or{" "}
              <button
                type="button"
                className="btn ghost small settings-unsaved-discard"
                data-testid="settings-unsaved-discard"
                disabled={savingClose}
                onClick={discardAndClose}
              >
                Discard changes
              </button>
            </InPageConfirm>
          )}
          <span className="muted small" data-testid="settings-home-msg">
            {msg}
          </span>
          <button className="btn ghost" data-testid="settings-export" onClick={doExport} title="Save app settings (this device) to a .json file">
            Export…
          </button>
          <button className="btn ghost" data-testid="settings-import" onClick={() => fileRef.current?.click()} title="Load app settings from a .json file">
            Import…
          </button>
          <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={(e) => void doImport(e.target.files?.[0])} />
          <button ref={doneRef} className="btn ok" onClick={requestClose}>
            Done
          </button>
        </>
      }
    >
      <nav className="settings-nav" aria-label="Settings sections">
        <input data-testid="settings-search" autoFocus={!props.initialSection && props.autoFocusSearch !== false} placeholder="Search settings…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search settings" />
        <div className={`settings-nav-items${navAtEnd ? " is-end" : ""}`} ref={navItemsRef} onScroll={syncNavAtEnd}>
          {NAV.map((n) => (
            <button
              key={n.id}
              className={`settings-nav-item ${!searching && section === n.id ? "on" : ""}`}
              data-testid={`settings-nav-${n.id}`}
              onClick={() => {
                setQ("");
                go(n.id);
              }}
            >
              {n.label}
            </button>
          ))}
        </div>
      </nav>
      <div className="settings-pane" ref={paneRef} data-testid="settings-pane">
        {searching && <SearchResults hits={hits} q={q} onOpen={jumpTo} />}
        {NAV.filter((n) => visited.has(n.id)).map((n) => (
          <div key={n.id} hidden={searching || section !== n.id} data-testid={`settings-section-${n.id}`}>
            {PREF_SECTIONS.has(n.id) ? <ResettableHeading section={n.id as PrefSection} active={!searching && section === n.id} onDone={setMsg} /> : <h2>{n.label}</h2>}
            {n.id === "app" && (
              <p className="settings-note" data-testid="settings-agents-keep-running">
                Agents keep running when you close this window — they live in the VibeSquad runner.
              </p>
            )}
            {n.id === "app" && isPhone && <LookToggle />}
            {PREF_SECTIONS.has(n.id) && visiblePrefDefs().filter((d) => d.section === n.id).map((d) => <PrefRow key={d.key} k={d.key} />)}
            {n.id === "notifications" && <SoundTest />}
            {n.id === "profiles" && (
              <p className="muted small settings-section-lead" data-testid="specialists-lead">
                Who does what, and which model does it.
              </p>
            )}
            {n.id === "app" && (
              <>
                {!isPhone && <LookToggle />}
                <DesktopShellModeToggle />
                <PlainModeToggle />
                <RevertOneChatSetting />
                <div data-setting-id="ui-scale">
                  <TeamSettingsModal embedded parts={["scale"]} onClose={props.onClose} />
                </div>
                <TeamSettingsModal embedded parts={["account"]} onClose={props.onClose} />
              </>
            )}
            {REHOUSED[n.id] && (
              <TeamSettingsModal
                embedded
                parts={REHOUSED[n.id]}
                onClose={requestClose}
                onJumpToProfiles={() => go("profiles")}
                editorRef={n.id === "projects" ? teamEditorRef : undefined}
                revealSetting={n.id === "projects" && !searching && jumpTarget?.section === "projects" ? jumpTarget : null}
                onRevealSettingDone={n.id === "projects" ? finishJump : undefined}
              />
            )}
            {n.id === "keys" && (
              <div data-setting-id="keybindings">
                <KeybindingsEditor />
              </div>
            )}
            {n.id === "about" && <About {...props} />}
          </div>
        ))}
      </div>
    </Modal>
  );
}

function SearchResults({ hits, q, onOpen }: { hits: SettingHit[]; q: string; onOpen: (id: string) => void }) {
  if (!hits.length) return <div className="muted" data-testid="settings-search-empty">No settings match “{q.trim()}”.</div>;
  return (
    <div data-testid="settings-search-results">
      {hits.map((h) =>
        h.pref ? (
          <PrefRow key={h.id} k={h.pref} sectionTag={navLabel(h.section)} />
        ) : (
          <div key={h.id} className="settings-row" data-testid="settings-search-hit">
            <div className="settings-row-text">
              <div className="settings-row-label">{h.label}</div>
              <div className="muted small">{navLabel(h.section)}</div>
            </div>
            <button className="btn ghost small" onClick={() => onOpen(h.id)}>
              Open →
            </button>
          </div>
        ),
      )}
    </div>
  );
}

function ResettableHeading({ section, active, onDone }: { section: PrefSection; active: boolean; onDone: (m: string) => void }) {
  usePrefsVersion();
  const inPage = useSkin();
  const [asking, setAsking] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = navLabel(section as HomeSection);
  const changed = PREF_DEFS.filter((d) => d.section === section && !d.readonly && !d.hidden && JSON.stringify(PREF_DEFAULTS[d.key]) !== JSON.stringify(getPref(d.key)));
  // Putting the last change back by its own arrow answers the question; leaving the section closes it too.
  const dirty = changed.length > 0;
  useEffect(() => { if (!dirty || !active) setAsking(false); }, [dirty, active]);
  const reset = () => {
    resetSection(section);
    onDone(`${label} settings reset to defaults`);
  };
  return (<>
    <h2>
    {label}
    <button
      ref={trigger}
      className="btn ghost small"
      data-testid={`settings-reset-${section}`}
      disabled={!dirty}
      aria-expanded={inPage ? asking : undefined}
      onClick={() => {
        if (inPage) return setAsking((v) => !v);
        if (window.confirm(`Reset all ${label} settings to their defaults?`)) reset();
      }}
    >
      Reset section
    </button>
    </h2>
    {inPage && asking && dirty && (
      <ResetConfirm title={`Reset the ${label} settings?`} names={changed.map((d) => d.label)} trigger={trigger} onConfirm={reset} onClose={() => setAsking(false)} />
    )}
  </>);
}

function PrefRow({ k, sectionTag }: { k: PrefKey; sectionTag?: string }) {
  const d = prefDef(k);
  const [value, set] = usePref(k);
  const isDefault = value === PREF_DEFAULTS[k];
  return (
    <div className="settings-row" data-setting-id={k} data-testid={`pref-row-${k}`}>
      <div className="settings-row-text">
        <label className="settings-row-label" htmlFor={`pref-${k}`}>
          {d.label}
        </label>
        {sectionTag && <span className="muted small"> · {sectionTag}</span>}
        {d.hint && <div className="muted small">{d.hint}</div>}
      </div>
      <div className="settings-row-control">
        {k === "notify.push" ? <PushNotificationControls /> : <PrefControl k={k} value={value} set={set} />}
        {!d.readonly && (
          <button
            className="btn ghost small"
            data-testid={`pref-reset-${k}`}
            disabled={isDefault}
            title={`Reset to default (${String(PREF_DEFAULTS[k]) || "empty"})`}
            onClick={() => resetPref(k)}
          >
            ↺
          </button>
        )}
      </div>
    </div>
  );
}

function PrefControl({ k, value, set }: { k: PrefKey; value: any; set: (v: any) => void }) {
  const d = prefDef(k);
  const { profiles } = useProfiles();
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const id = `pref-${k}`;
  if (d.kind === "bool") return <input id={id} type="checkbox" checked={!!value} onChange={(e) => set(e.target.checked)} />;
  if (d.kind === "enum")
    return (
      <select id={id} value={value} onChange={(e) => set(e.target.value)}>
        {d.options!.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    );
  if (d.kind === "number")
    return (
      <input
        id={id}
        type="number"
        min={d.min}
        max={d.max}
        step={d.step}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const n = Number(e.target.value);
          if (e.target.value !== "" && Number.isFinite(n) && n >= (d.min ?? -Infinity) && n <= (d.max ?? Infinity)) set(n);
        }}
        onBlur={() => setText(String(value))}
      />
    );
  if (k === "newAgent.profile")
    return (
      <select id={id} value={value} onChange={(e) => set(e.target.value)}>
        <option value="">Built-in default</option>
        {rolePickRows(profiles, value).map((r) => (
          <option key={r.value} value={r.value} title={r.value}>
            {r.label}
          </option>
        ))}
      </select>
    );
  return <input id={id} value={value} placeholder={k === "newAgent.folder" ? "e.g. C:\\Users\\you\\projects\\app" : ""} onChange={(e) => set(e.target.value)} />;
}

function SoundTest() {
  return (
    <div className="settings-row">
      <div className="settings-row-text muted small">The events turned on above alert in this window and in push notifications (phone / lock screen). Push follows the device that changed them last.</div>
      <button className="btn ghost small" data-testid="settings-test-sound" onClick={playAlertChime}>
        ▶ Test sound
      </button>
    </div>
  );
}

type UnstickProgram = { pid: number; startedMs: number | null; sig: string; name: string; folder: string | null };
type UnstickResult = {
  ok: boolean;
  killed?: { pid: number; name: string }[];
  skipped?: { pid: number; why: "changed" | "failed" }[];
  found?: { ours: UnstickProgram[]; others: UnstickProgram[] };
  runner?: { healthy: boolean; restarted: boolean; needsRestart?: boolean };
  error?: string;
  /** The server answered with a page, not a list: it is from before this feature. */
  old?: boolean;
};

const programs = (n: number) => `${n} program${n === 1 ? "" : "s"}`;

function UnstickRow({ p }: { p: UnstickProgram }) {
  return (
    <span className="unstick-program">
      <b>{p.name}</b> <span className="muted">process {p.pid}</span>
      {p.folder && <span className="unstick-folder muted">{p.folder}</span>}
    </span>
  );
}

function UnstickButton() {
  const [busy, setBusy] = useState(false);
  const plain = useSkin();
  const [res, setRes] = useState<UnstickResult | null>(null);
  // Never pre-filled, and emptied by every new list, so a tick always belongs to the list on screen.
  const [ticked, setTicked] = useState<number[]>([]);
  const [asked, setAsked] = useState(false);
  const run = async (ask: { close?: UnstickProgram[]; confirmRestart?: boolean } = {}) => {
    setBusy(true);
    try {
      const close = ask.close?.map(({ pid, startedMs, sig }) => ({ pid, startedMs, sig }));
      const r = await fetch("/__vibesquad/unstick/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ close, confirmRestart: ask.confirmRestart === true }) });
      const reply = (await r.json().catch(() => null)) as UnstickResult | null;
      setRes(r.ok && reply && (reply.found || !reply.ok) ? reply : { ok: false, old: !reply && (r.ok || r.status === 404), error: reply?.error ?? requestFailureText(r.status) });
    } catch (e) {
      setRes({ ok: false, error: String((e as Error)?.message ?? e) });
    } finally {
      setTicked([]);
      setAsked(!!ask.close);
      setBusy(false);
    }
  };
  const ours = res?.found?.ours ?? [];
  const others = res?.found?.others ?? [];
  const closed = res?.killed?.length ?? 0;
  const changed = res?.skipped?.filter((s) => s.why === "changed").length ?? 0;
  const failed = res?.skipped?.filter((s) => s.why === "failed").length ?? 0;
  const service = plain ? "Agent service" : "Runner";
  return (
    <div data-setting-id="unstick" data-testid="settings-unstick" className="unstick">
      <p className="muted small">Messages not sending? This looks for leftover programs and shows you what it finds. Nothing closes until you choose. If the {plain ? "agent service" : "runner"} is down, it starts again.</p>
      <button className="btn ghost small" disabled={busy} onClick={() => void run()}>
        {busy ? "Working…" : res ? "Check again" : "Unstick VibeSquad"}
      </button>
      {res && (
        <div className="small" data-testid="settings-unstick-result" aria-live="polite">
          {res.ok ? (
            <>
              {(asked || closed > 0) && <p>Closed {programs(closed)}.</p>}
              {changed > 0 && <p>Left {programs(changed)} alone: already closed, or changed since the list was made.</p>}
              {failed > 0 && <p>Could not close {programs(failed)}.</p>}
              {res.runner && !res.runner.needsRestart && <p>{service} {res.runner.healthy ? (res.runner.restarted ? "restarted and working" : "working") : "not working"}.</p>}
              {res.runner?.needsRestart && (
                <div className="unstick-group">
                  <p>{plain ? "The part that runs your agents is not answering. Restart it? Working agents stop; Spin Up picks them up where they were." : "Runner not responding. Restart it? Running agents stop; Spin Up resumes them in place."}</p>
                  <button className="btn small" disabled={busy} data-testid="settings-unstick-confirm" onClick={() => void run({ confirmRestart: true })}>
                    {plain ? "Restart agent service" : "Restart runner"}
                  </button>
                </div>
              )}
              {!ours.length && !others.length && <p data-testid="settings-unstick-none">{asked ? "Nothing else to close." : "Nothing to close."}</p>}
              {ours.length > 0 && (
                <div className="unstick-group" data-testid="settings-unstick-ours">
                  <p><b>Left over from VibeSquad</b></p>
                  <ul>{ours.map((p) => <li key={p.pid}><UnstickRow p={p} /></li>)}</ul>
                  <button className="btn small" disabled={busy} data-testid="settings-unstick-close-ours" onClick={() => void run({ close: ours })}>
                    Close {ours.length === 1 ? "this leftover" : `these ${ours.length} leftovers`}
                  </button>
                </div>
              )}
              {others.length > 0 && (
                <div className="unstick-group" data-testid="settings-unstick-others">
                  <p><b>Other programs on this computer</b></p>
                  <p className="muted">{ours.length ? "" : "No VibeSquad leftovers found. "}These may belong to your other projects. Tick only what you want to close.</p>
                  <ul>
                    {others.map((p) => (
                      <li key={p.pid}>
                        <label>
                          <input
                            type="checkbox"
                            disabled={busy}
                            checked={ticked.includes(p.pid)}
                            onChange={(e) => { const on = e.target.checked; setTicked((t) => (on ? [...t, p.pid] : t.filter((x) => x !== p.pid))); }}
                          />
                          <UnstickRow p={p} />
                        </label>
                      </li>
                    ))}
                  </ul>
                  <button className="btn ghost small" disabled={busy || !ticked.length} data-testid="settings-unstick-close-ticked" onClick={() => void run({ close: others.filter((p) => ticked.includes(p.pid)) })}>
                    {ticked.length ? `Close ${ticked.length} ticked` : "Close ticked"}
                  </button>
                </div>
              )}
            </>
          ) : (
            <p>{res.old ? "This needs the latest VibeSquad. Restart VibeSquad, then try again. Nothing was closed." : `That did not work: ${res.error}`}</p>
          )}
        </div>
      )}
    </div>
  );
}

type RestartRunnerResult = { ok: boolean; cancelled?: string[]; restarted?: boolean; deferred?: boolean; busy?: string[]; error?: string };

function RestartRunnerButton() {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const plain = useSkin();
  const [res, setRes] = useState<RestartRunnerResult | null>(null);
  const run = async () => {
    setBusy(true);
    setConfirming(false);
    try {
      const r = await fetch("/__vibesquad/restart-runner", { method: "POST" });
      setRes((await r.json().catch(() => ({ ok: false, error: requestFailureText(r.status) }))) as RestartRunnerResult);
    } catch (e) {
      setRes({ ok: false, error: String((e as Error)?.message ?? e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-setting-id="restart-runner" data-testid="settings-restart-runner">
      <p className="muted small">{plain ? "The agent service is the part of VibeSquad that runs your agents. Restart it to load its latest version." : "Runner fixes not going live? Restarts the runner so the latest runner code loads."}</p>
      {confirming ? (
        <div data-testid="settings-restart-runner-confirm">
          <p className="muted small">{plain ? "Restart the agent service? Nothing is cancelled: it restarts now if no agent is busy, or as soon as they finish." : "Restart runner? Nothing is cancelled: it restarts now if no agent is busy, else once they finish."}</p>
          <button className="btn small" disabled={busy} onClick={() => void run()}>Restart now</button>{" "}
          <button className="btn ghost small" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
        </div>
      ) : (
        <button className="btn ghost small" disabled={busy} onClick={() => setConfirming(true)}>
          {busy ? "Restarting…" : plain ? "Restart agent service" : "Restart runner"}
        </button>
      )}
      {res && (
        <div className="muted small" data-testid="settings-restart-runner-result">
          {res.ok ? (
            res.deferred ? (
              <>{plain ? "It restarts" : "Runner restarts"} once {res.busy?.length || "the"} busy agent(s) finish</>
            ) : (
              <>{plain ? "Agent service restarted" : "Runner restarted"}</>
            )
          ) : (
            <>Failed: {res.error}</>
          )}
        </div>
      )}
    </div>
  );
}

const subscribeIsPhone = (notify: () => void) => {
  window.addEventListener("resize", notify);
  return () => window.removeEventListener("resize", notify);
};
const readIsPhone = () => typeof window !== "undefined" && isPhoneShell(isAndroidUserAgent(), window.innerWidth);
const useIsPhone = () => useSyncExternalStore(subscribeIsPhone, readIsPhone, () => false);

const subscribeShell = (notify: () => void) => {
  const onStorage = (event: StorageEvent) => { onShellStorage(event); notify(); };
  window.addEventListener(SHELL_EVENT, notify);
  window.addEventListener("storage", onStorage);
  window.addEventListener("resize", notify);
  return () => {
    window.removeEventListener(SHELL_EVENT, notify);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("resize", notify);
  };
};

function LookToggle() {
  const on = useSkinChoice();
  const isPhone = useIsPhone();
  const shell = useSyncExternalStore(subscribeShell, readShell, () => "classic" as const);
  // On phones one Look switch controls both vs.skin and vs.shell so the owner never faces two separate settings.
  const newLookOn = isPhone ? on && shell === "v2" : on;
  const pick = (next: boolean) => {
    writeSkin(next);
    if (isPhone) writeShell(next ? "v2" : "classic");
  };
  return (
    <div className="settings-row" data-setting-id="final-mock-skin">
      <div className="settings-row-text">
        <div className="settings-row-label">Look</div>
        <div className="muted small">
          {isPhone
            ? "Choose the new look or go back to the old one. You can switch at any time."
            : "Choose the new look or go back to the old one. You can switch at any time. Psycho mode keeps its own look."}
        </div>
      </div>
      <div className="settings-row-control" data-testid="settings-final-mock-skin-toggle" role="group" aria-label="Look" style={{ display: "flex", gap: 6 }}>
        <button type="button" className={`btn small ${!newLookOn ? "on" : "ghost"}`} aria-pressed={!newLookOn} data-testid="settings-final-mock-skin-off" onClick={() => pick(false)}>
          Old look
        </button>
        <button type="button" className={`btn small ${newLookOn ? "on" : "ghost"}`} aria-pressed={newLookOn} data-testid="settings-final-mock-skin-on" onClick={() => pick(true)}>
          New look
        </button>
      </div>
    </div>
  );
}

function DesktopShellModeToggle() {
  const isPhone = useIsPhone();
  if (isPhone) return null;
  return <ShellModeToggle />;
}

function ShellModeToggle() {
  const plain = useSkin();
  const shell = useSyncExternalStore(subscribeShell, readShell, () => "classic" as const);
  return (
    <div className="settings-row" data-setting-id="shell-mode">
      <div className="settings-row-text">
        <div className="settings-row-label">{plain ? "Old look layout" : "Shell frame"}</div>
        <div className="muted small">{plain ? "Only changes the old look. You will see it after you switch back to the old look." : "Switch the old look between Shell v2 and Classic. The new look has its own single top bar, so this has no effect there."}</div>
      </div>
      <div className="settings-row-control" data-testid="settings-shell-toggle" role="group" aria-label={plain ? "Old look layout" : "Shell frame"} style={{ display: "flex", gap: 6 }}>
        <button type="button" className={`btn small ${shell === "classic" ? "on" : "ghost"}`} aria-pressed={shell === "classic"} data-testid="settings-shell-back-classic" onClick={() => writeShell("classic")}>
          Back to Classic
        </button>
        <button type="button" className={`btn small ${shell === "v2" ? "on" : "ghost"}`} aria-pressed={shell === "v2"} data-testid="settings-shell-v2" onClick={() => writeShell("v2")}>
          Shell v2
        </button>
      </div>
    </div>
  );
}

function PlainModeToggle() {
  const plain = useSyncExternalStore(
    (notify) => {
      window.addEventListener(PLAIN_EVENT, notify);
      window.addEventListener("storage", notify);
      return () => {
        window.removeEventListener(PLAIN_EVENT, notify);
        window.removeEventListener("storage", notify);
      };
    },
    readPlain,
    () => false,
  );
  return (
    <div className="settings-row" data-setting-id="plain-mode">
      <div className="settings-row-text">
        <div className="settings-row-label">Plain mode</div>
        <div className="muted small">Hides decorative pixel chrome and starfield without shifting layout.</div>
      </div>
      <div className="settings-row-control" data-testid="settings-plain-toggle" role="group" aria-label="Plain mode" style={{ display: "flex", gap: 6 }}>
        <button type="button" className={`btn small ${!plain ? "on" : "ghost"}`} aria-pressed={!plain} data-testid="settings-plain-off" onClick={() => writePlain(false)}>
          Off
        </button>
        <button type="button" className={`btn small ${plain ? "on" : "ghost"}`} aria-pressed={plain} data-testid="settings-plain-on" onClick={() => writePlain(true)}>
          On
        </button>
      </div>
    </div>
  );
}

function RevertOneChatSetting() {
  const plain = useSkin();
  useTeams();
  const [selectedId, setSelectedId] = useState(() => {
    const cur = getCurrentSquadId();
    if (cur && TEAMS.some(t => t.id.toLowerCase() === cur.toLowerCase())) return cur;
    return TEAMS[0]?.id ?? "";
  });
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const team = TEAMS.find(t => t.id.toLowerCase() === selectedId.toLowerCase()) ?? TEAMS[0];
  if (!team) return null;
  const projectName = team.name || team.id;
  const { count, enabled, title } = revertState(team, projectName, plain);
  const run = async () => {
    setConfirming(false);
    setBusy(true);
    setNote(null);
    try {
      const result = await revertProjectToClassic(team.id, { revision: () => snapshotTeams().revision, refresh: refreshTeams });
      if (result.ok) {
        if (result.revision) applyControllerRevert(team.id, result.revision);
        setNote({ text: revertNote(result, plain), error: false });
      } else {
        setNote({ text: `Revert failed: ${result.error}`, error: true });
      }
      try { await refreshTeams(); } catch { /* keep note */ }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="settings-row" data-setting-id="revert-one-chat" data-testid="settings-revert-one-chat">
      <div className="settings-row-text">
        <div className="settings-row-label">Revert One Chat</div>
        <div className="muted small">{plain ? "Send a project back to the older chat, with a separate chat for each area of work." : "Switch every lane of a project back to the classic lane chat controller."}</div>
        {confirming && (
          <div className="small" style={{ marginTop: 6, display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }} role="alertdialog" aria-label={plain ? `Send ${projectName} back to the older chat` : `Revert ${projectName} to the classic controller`} data-testid="settings-revert-one-chat-confirm">
            <span>{revertConfirmText(projectName, count, plain)}</span>
            <button type="button" className="btn small" data-testid="settings-revert-one-chat-yes" onClick={() => void run()}>{plain ? "Use the older chat" : "Revert to classic"}</button>
            <button type="button" className="btn ghost small" data-testid="settings-revert-one-chat-no" onClick={() => setConfirming(false)}>Keep as is</button>
          </div>
        )}
        {note && <div className="muted small" style={{ marginTop: 4 }} role={note.error ? "alert" : "status"}>{note.text}</div>}
      </div>
      <div className="settings-row-control" style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        {TEAMS.length > 1 && (
          <select aria-label="Project" className="btn ghost small" value={team.id} onChange={e => { setSelectedId(e.target.value); setConfirming(false); setNote(null); }}>
            {TEAMS.map(t => <option key={t.id} value={t.id}>{t.name || t.id}</option>)}
          </select>
        )}
        <button type="button" className="btn ghost small" data-testid="settings-revert-one-chat-btn" disabled={busy || !enabled} title={title} onClick={() => { setNote(null); setConfirming(v => !v); }}>
          {busy ? "Reverting…" : revertLabel(count)}
        </button>
      </div>
    </div>
  );
}

function LegacyPsychoToggle() {
  const [vibe, setVibe] = usePref("app.vibe");
  return (
    <div className="settings-row" data-setting-id="legacy-psycho">
      <div className="settings-row-text">
        <div className="settings-row-label">Legacy: Psycho mode</div>
        <div className="muted small">Normal is the default. Turn off here anytime to return.</div>
      </div>
      <div className="settings-row-control" data-testid="settings-legacy-psycho-toggle" role="group" aria-label="Legacy: Psycho mode" style={{ display: "flex", gap: 6 }}>
        <button type="button" className={`btn small ${vibe !== "fun" ? "on" : "ghost"}`} aria-pressed={vibe !== "fun"} data-testid="settings-legacy-psycho-off" onClick={() => setVibe("boring")}>
          Off
        </button>
        <button type="button" className={`btn small ${vibe === "fun" ? "on" : "ghost"}`} aria-pressed={vibe === "fun"} data-testid="settings-legacy-psycho-on" onClick={() => setVibe("fun")}>
          On
        </button>
      </div>
    </div>
  );
}

function About(props: { onDiagnostics: () => void; onLicenses: () => void; onChecklist: () => void; onClose: () => void }) {
  const updaterStatus = useUpdaterStatus();
  const [upd, setUpd] = useState<UpdateCheck["state"]>("idle");
  return (
    <div data-testid="settings-about">
      <p data-testid="settings-about-version">
        <b>VibeSquad v{updaterStatus.currentVersion}</b> · Channel: <code>{updaterStatus.channel}</code>
      </p>
      <div data-setting-id="update-channel">
        <TeamSettingsModal embedded parts={["update"]} onClose={props.onClose} />
      </div>
      <LegacyPsychoToggle />
      {!isRemote() && <UnstickButton />}
      {!isRemote() && <RestartRunnerButton />}
      <p style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          className="btn ghost small"
          data-setting-id="check-updates"
          disabled={upd === "checking"}
          onClick={() => {
            if (updaterStatus.updateAvailable) {
              void triggerUpdateInstall();
              return;
            }
            setUpd("checking");
            void checkForUpdates().then((ok) => setUpd(ok ? "ok" : "error"));
          }}
        >
          {updateLabel(upd, updaterStatus.currentVersion, updaterStatus.updateAvailable ? updaterStatus.availableVersion : undefined)}
        </button>
        <button className="btn ghost small" data-setting-id="diagnostics" data-testid="settings-open-diagnostics" onClick={props.onDiagnostics}>
          🩺 Diagnostics &amp; Logs
        </button>
        <button className="btn ghost small" data-setting-id="licenses" onClick={props.onLicenses}>
          About &amp; Licenses
        </button>
        <button className="btn ghost small" onClick={props.onChecklist}>
          Setup Checklist
        </button>
        {isRemote() && (
          <button
            className="btn ghost small"
            data-testid="settings-unpair-btn"
            onClick={() => {
              clearSession();
              location.reload();
            }}
          >
            Unpair / Forget this device
          </button>
        )}
      </p>
    </div>
  );
}
