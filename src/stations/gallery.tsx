import { useEffect, useState } from "react";
import { bustUrl, type BustRole } from "../boringBusts";
import { prefillOverlordChat } from "../prefillOverlordChat";
import { SKIN_EVENT, SKIN_VALUE } from "../shellV2Logic";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "../ShellV2StationFrame";
import { useTheme } from "../useBotFace";
import { useStationProject } from "./project";
import "./gallery.css";
import { GalleryNewArt, useNewArt, type NewArt } from "./GalleryNewArt";
import { StationConceptCard } from "./StationConceptCard";
import type { StationDescriptor } from "./types";

function isFinalMockActive(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement?.dataset?.skin === SKIN_VALUE;
}

function useFinalMockSkin(): boolean {
  const [on, setOn] = useState(isFinalMockActive);
  useEffect(() => {
    const sync = () => setOn(isFinalMockActive());
    sync();
    window.addEventListener(SKIN_EVENT, sync);
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-skin"] });
    return () => {
      window.removeEventListener(SKIN_EVENT, sync);
      observer.disconnect();
    };
  }, []);
  return on;
}

type BustManifestRole = {
  id: string;
  label: string;
  src?: string;
  light?: string;
  source?: string;
  note?: string;
  guest?: boolean;
  family?: string;
  color?: string;
};

type BustManifest = {
  cell?: string;
  format?: string;
  build?: string;
  palettes?: { dark?: string; light?: string };
  roles?: BustManifestRole[];
};

const ROLE_META: Record<string, { note: string; color: string }> = {
  overlord: { note: "Coordinator", color: "#5fe3c0" },
  riffbot: { note: "Ideas and riffs", color: "#b9a2ff" },
  bugs: { note: "Hit catcher", color: "#ff8a9f" },
  buddy: { note: "Lane brainstorm", color: "#6cc4ff" },
  lead: { note: "Lane lead", color: "#f5d76e" },
  worker: { note: "Builder", color: "#9be0d0" },
  "guest-claude": { note: "Council guest", color: "#f5d76e" },
  "guest-other": { note: "Council guest", color: "#b9a2ff" },
};

const MOCK_ROLE_DESCRIPTIONS: Record<string, string> = {
  overlord: "Runs the squad",
  riffbot: "Riffs on ideas",
  bugs: "Catches what’s broken",
  buddy: "Helps plan the lane",
  lead: "Runs a feature lane",
  worker: "Does one job and leaves",
  "guest-claude": "Sits in Conference",
  "guest-other": "Sits in Conference",
};

const PALETTES: Record<"Dark" | "Light", readonly [string, string][]> = {
  Dark: [
    ["bg", "#0e0f1d"],
    ["panel", "#171a2c"],
    ["mint", "#5fe3c0"],
    ["lilac", "#b9a2ff"],
    ["sky", "#6cc4ff"],
    ["coral", "#ff8a9f"],
    ["amber", "#f5d76e"],
  ],
  Light: [
    ["bg", "#e4e1f1"],
    ["panel", "#f7f6fc"],
    ["mint", "#0a7a63"],
    ["lilac", "#5b3fc4"],
    ["sky", "#0b6aa8"],
    ["coral", "#b8234a"],
    ["amber", "#8a5a00"],
  ],
};

const MOCK_PALETTES: Record<"dark" | "light", readonly [string, string][]> = {
  dark: [
    ["Night", "#140c26"],
    ["Panel", "#21163d"],
    ["Plum", "#54428a"],
    ["Violet", "#9b72e8"],
    ["Teal", "#4fd6cf"],
    ["Mint", "#79dfa8"],
    ["Pink", "#ff68a8"],
    ["Amber", "#ffc46c"],
    ["Paper", "#d9cde9"],
  ],
  light: [
    ["Bg", "#e0d1dc"],
    ["Panel", "#ebe0e8"],
    ["Plum", "#d6c2d0"],
    ["Violet", "#9a7fe0"],
    ["Teal", "#3fa3a6"],
    ["Mint", "#2e9462"],
    ["Pink", "#d63f88"],
    ["Amber", "#f7bf5c"],
    ["Ink", "#2b1840"],
  ],
};

const ART_RULES = [
  "8 × 8 grid, one agent colour, white and dark for eyes.",
  "The face must read at 16 px on the dark and light themes.",
  "No outlines. The dark pixel only marks eyes and mouths.",
  "A mascot’s colour is its lane’s colour everywhere.",
] as const;

const MOCK_ART_RULES = [
  "A face has to read at 16 pixels.",
  "No outlines. Dark pixels only mark eyes and mouths.",
  "A mascot keeps its own colour everywhere.",
  "Pixels stay square: scale by whole steps only.",
] as const;

const rulesText = () => [
  "Gallery rules:",
  ...MOCK_ART_RULES.map((rule, index) => `${index + 1}. ${rule}`),
  `Colours: ${MOCK_PALETTES.dark.map(([name, hex]) => `${name} ${hex}`).join(", ")}`,
].join("\n");

function isValidRole(value: unknown): value is BustManifestRole {
  if (!value || typeof value !== "object") return false;
  const role = value as Record<string, unknown>;
  return typeof role.id === "string" && role.id.length > 0 && typeof role.label === "string" && role.label.length > 0;
}

const roleDefaultsStorageKey = (project: string) => `vs.gallery.roleDefaults.${project}`;

function loadRoleDefaults(project: string): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(roleDefaultsStorageKey(project));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, boolean> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (val === true) result[key] = true;
    }
    return result;
  } catch {
    return {};
  }
}

function saveRoleDefaults(project: string, defaults: Record<string, boolean>): void {
  try {
    localStorage.setItem(roleDefaultsStorageKey(project), JSON.stringify(defaults));
  } catch {
    /* ignore storage quota / privacy mode errors */
  }
}

export function GalleryStationBody({ project }: { project: string; screenId?: string; artifactId?: string }) {
  const skinOn = useFinalMockSkin();
  const inMockFrame = useStationMockFrame();
  const view = useStationProject(project);
  const projectName = view?.team.name;
  useStationFrameTitle(skinOn && inMockFrame ? (projectName ? `Gallery: how ${projectName} looks` : "Gallery") : null);
  const [manifest, setManifest] = useState<BustManifest | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [askNote, setAskNote] = useState<{ text: string; error?: boolean } | null>(null);
  const appTheme = useTheme();
  const [overrideTheme, setOverrideTheme] = useState<"dark" | "light" | null>(null);
  const theme = overrideTheme ?? appTheme;

  const [defaults, setDefaults] = useState<Record<string, boolean>>(() => loadRoleDefaults(project));
  useEffect(() => {
    setDefaults(loadRoleDefaults(project));
  }, [project]);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/ui/busts/busts.json", { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error("Mascot manifest unavailable");
        return res.json();
      })
      .then((data: unknown) => {
        if (!data || typeof data !== "object") throw new Error("Invalid mascot manifest");
        const parsed = data as BustManifest;
        const validRoles = Array.isArray(parsed.roles) ? parsed.roles.filter(isValidRole) : [];
        if (!controller.signal.aborted) setManifest({ ...parsed, roles: validRoles });
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError(true);
      });
    return () => controller.abort();
  }, []);

  const roles = manifest?.roles ?? [];
  const newArt = useNewArt(project, skinOn);

  const toggleDefault = (role: BustManifestRole) => {
    const nextValue = !defaults[role.id];
    const next = { ...defaults };
    if (nextValue) {
      next[role.id] = true;
    } else {
      delete next[role.id];
    }
    setDefaults(next);
    saveRoleDefaults(project, next);
  };

  // Every toolbar ask only fills the chat draft; the owner reads it and presses Send.
  const draftForOverlord = (text: string) => {
    const id = document.querySelector<HTMLElement>("#shell-v2-overlord-chat [data-target-id]")?.dataset.targetId;
    if (!id) {
      setAskNote({ text: "No Overlord chat is open to add this to.", error: true });
      return;
    }
    const label = project ? `Project: ${project}\n` : "";
    prefillOverlordChat(id, `${label}Station: Gallery\n${text}`);
    setAskNote({ text: "Added to the Overlord chat draft. Nothing was sent." });
  };
  const askOverlord = () => draftForOverlord("");
  const addToCast = () => draftForOverlord([
    "Add a new mascot to the cast. Show me the art before it goes in.",
    roles.length && `Already in the cast: ${roles.map((role) => role.label).join(", ")}`,
    manifest?.cell && `Size: ${manifest.cell} pixels, with a dark and a light version`,
    rulesText(),
    "Who it is and what it does: ",
  ].filter(Boolean).join("\n"));
  const checkNewArt = () => draftForOverlord([
    "Check new art against the Gallery. For each piece, say which rule it breaks, if any.",
    rulesText(),
    newArt.waiting.length
      ? `Art to check:\n${newArt.waiting.slice(0, 10).map(({ title, path }) => `- ${title} (${path})`).join("\n")}\n`
      : "Art to check: ",
  ].join("\n"));
  const askRedraw = ({ title, path }: NewArt) => draftForOverlord(`Ask for a redraw of ${title} (${path}).\n${rulesText()}\nWhat is off: `);

  if (skinOn) {
    const swatches = MOCK_PALETTES[theme];
    const mockToolbar = (
      <div className="sg-toolbar sg-mock-toolbar">
        <div className="sg-mock-toolbar-left">
          <button type="button" className="mock-t" onClick={addToCast}>Add to the cast</button>
          <button type="button" className="mock-t" onClick={checkNewArt}>Check new art against this</button>
          <button type="button" className="mock-t" onClick={askOverlord}>Ask Overlord</button>
          {askNote && (
            <span className="sg-mock-ask-note" role={askNote.error ? "alert" : "status"}>{askNote.text}</span>
          )}
        </div>
        <div className="sg-mock-themes" role="group" aria-label="Gallery bust theme">
          {(["dark", "light"] as const).map((option) => (
            <button
              key={option}
              type="button"
              className="mock-t"
              aria-pressed={theme === option}
              onClick={() => setOverrideTheme(option)}
            >
              {option === "dark" ? "Dark" : "Light"}
            </button>
          ))}
        </div>
        <span className="sg-mock-toolbar-right">Approved art only</span>
      </div>
    );
    return (
      <div className="sg-root sg-mock-root" data-testid="station-gallery-body">
        {inMockFrame ? <StationSubbar ownActions>{mockToolbar}</StationSubbar> : mockToolbar}

        <div className="sg-mock-scroll">
          <section className="sg-mock-cast-wrap" aria-label="Agent mascot cast">
            {roles.length === 0 && (
              <p className="sg-empty sg-mock-empty" role="status">
                {loadError ? "Could not load the mascot cast." : manifest ? "No mascots in the cast yet." : "Loading mascots…"}
              </p>
            )}
            <div className="sg-mock-cast-grid" role="list" aria-label="Agent mascot cast">
              {roles.map((role) => {
                const meta = ROLE_META[role.id];
                const subtitle = MOCK_ROLE_DESCRIPTIONS[role.id] ?? meta?.note ?? role.id;
                const isDefault = Boolean(defaults[role.id]);
                const imgSrc = theme === "light"
                  ? (role.light ?? bustUrl(role.id as BustRole, "light"))
                  : (role.src ?? bustUrl(role.id as BustRole, "dark"));
                return (
                  <article
                    key={role.id}
                    className="sg-mock-cast-item"
                    role="listitem"
                    data-tag={`Mascot: ${role.label}`}
                  >
                    <div className="sg-mock-sprite-box" data-preview-theme={theme}>
                      <img className="sg-img sg-mock-sprite" src={imgSrc} alt={role.label} width={128} height={128} />
                    </div>
                    <strong className="sg-mock-cast-name">{role.label}</strong>
                    <span className="sg-mock-cast-note">{subtitle}</span>
                    <button
                      type="button"
                      className={`sg-mock-default-btn${isDefault ? " is-default" : ""}`}
                      aria-pressed={isDefault}
                      onClick={() => toggleDefault(role)}
                    >
                      {isDefault ? "Default (local)" : "Set as role default"}
                    </button>
                  </article>
                );
              })}
            </div>
          </section>

          <div className="sg-mock-lower">
            <section className="sg-mock-section" aria-label="Colours">
              <h2 className="sg-mock-heading">
                <span className="mock-px">Colours</span>
                <span className="mock-rule" aria-hidden="true" />
              </h2>
              <div className="sg-mock-swatches" role="list" aria-label={`${theme === "dark" ? "Dark" : "Light"} theme colours`}>
                {swatches.map(([name, hex]) => (
                  <div key={`${theme}-${name}`} className="sg-mock-swatch" role="listitem" title={`${name} ${hex}`}>
                    <span className="sg-mock-swatch-chip" style={{ backgroundColor: hex }} />
                    <span className="sg-mock-swatch-label">{name}</span>
                  </div>
                ))}
              </div>
            </section>

            <section className="sg-mock-section" aria-label="Art rules">
              <h2 className="sg-mock-heading">
                <span className="mock-px">Rules</span>
                <span className="mock-rule" aria-hidden="true" />
              </h2>
              <ol className="sg-mock-rules">
                {MOCK_ART_RULES.map((rule, index) => (
                  <li key={index} className="sg-mock-rule-item">
                    <span className="sg-mock-rule-num">{index + 1}</span>
                    <span>{rule}</span>
                  </li>
                ))}
              </ol>
            </section>

            <section className="sg-mock-section sg-mock-tiny-section" data-wide={!newArt.waiting.length || undefined} aria-label="16px tiny-read preview" data-testid="gallery-tiny-read-preview">
              <h2 className="sg-mock-heading">
                <span className="mock-px">Does it still read tiny?</span>
                <span className="mock-rule" aria-hidden="true" />
                <span className="sg-mock-tiny-meta">32 px / 16 px preview</span>
              </h2>
              {roles.length === 0 ? (
                <p className="sg-empty sg-mock-empty">No mascots loaded to preview.</p>
              ) : (
                <div className="sg-mock-tiny-grid">
                  {roles.map((role) => {
                    const imgSrc = theme === "light"
                      ? (role.light ?? bustUrl(role.id as BustRole, "light"))
                      : (role.src ?? bustUrl(role.id as BustRole, "dark"));
                    return (
                      <div key={role.id} className="sg-mock-tiny-item" data-preview-theme={theme}>
                        <span className="sg-mock-tiny-pair">
                          <img className="sg-img" src={imgSrc} alt={`${role.label} at 32 pixels`} width={32} height={32} />
                          <img className="sg-img" src={imgSrc} alt={`${role.label} at 16 pixels`} width={16} height={16} />
                        </span>
                        <span className="sg-mock-tiny-name">{role.label}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
            {newArt.cwd && <GalleryNewArt key={project} cwd={newArt.cwd} waiting={newArt.waiting} keep={newArt.keep} onRedraw={askRedraw} />}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="sg-root" data-testid="station-gallery-body">
      <div className="sg-toolbar">
        <div className="sg-toolbar-left">
          <strong>Mascot cast ({roles.length})</strong>
        </div>
        <div className="sg-themes" role="group" aria-label="Gallery bust theme">
          {(["dark", "light"] as const).map((option) => (
            <button
              key={option}
              type="button"
              className="sg-btn"
              aria-pressed={theme === option}
              onClick={() => setOverrideTheme(option)}
            >
              {option === "dark" ? "Dark" : "Light"}
            </button>
          ))}
        </div>
      </div>

      <div className="sg-gag">
        <section className="sg-box sg-cast" aria-label="Agent mascot cast">
          <div className="sg-bh">Mascots · front and bust</div>
          {roles.length === 0 && <p className="sg-empty" role="status">
            {loadError ? "Could not load the mascot cast." : manifest ? "No mascots in the cast yet." : "Loading mascots…"}
          </p>}
          <div className="sg-bb sg-scr sg-cast-grid" role="list" aria-label="Agent mascot cast">
            {roles.map((role) => {
              const meta = ROLE_META[role.id];
              const subtitle = role.note ?? meta?.note ?? role.id;
              const accentColor = role.color ?? meta?.color ?? "#b9a2ff";
              const isDefault = Boolean(defaults[role.id]);
              const imgSrc = theme === "light"
                ? (role.light ?? bustUrl(role.id as BustRole, "light"))
                : (role.src ?? bustUrl(role.id as BustRole, "dark"));

              return (
                <article
                  key={role.id}
                  className="sg-item"
                  role="listitem"
                  data-tag={`Mascot: ${role.label}`}
                >
                  <div className="sg-rw">
                    <span className="sg-av" data-preview-theme={theme}>
                      <img className="sg-img" src={imgSrc} alt={role.label} width={36} height={36} />
                    </span>
                    <span
                      className="sg-bust"
                      data-preview-theme={theme}
                      style={{ ["--bc" as string]: accentColor }}
                    >
                      <span className="sg-bust-img" aria-hidden="true" style={{ backgroundImage: `url(${imgSrc})` }} />
                    </span>
                    <span className="sg-meta">
                      <b className="sg-ell">{role.label}</b>
                      <span className="sg-xs sg-dim sg-ell">{subtitle}</span>
                    </span>
                  </div>
                  <button
                    type="button"
                    className={`sg-btn ${isDefault ? "sg-btn-go" : ""}`}
                    aria-pressed={isDefault}
                    onClick={() => toggleDefault(role)}
                  >
                    {isDefault ? "Default (local)" : "Set as role default"}
                  </button>
                </article>
              );
            })}
          </div>
        </section>

        <aside className="sg-box sg-side" aria-label="Palettes and art rules">
          <div className="sg-bh">Palettes</div>
          <div className="sg-bb sg-side-pal">
            {(Object.entries(PALETTES) as ["Dark" | "Light", readonly [string, string][]][]).map(([group, swatches]) => (
              <div key={group} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div className="sg-lab">
                  <span>{group} theme</span>
                </div>
                <div className="sg-rw sg-rw-wrap">
                  {swatches.map(([name, hex]) => (
                    <span key={`${group}-${name}`} className="sg-swatch-item" title={`${name} ${hex}`}>
                      <span className="sg-sw2" style={{ background: hex }} />
                      <span className="sg-xs sg-dim">{name}</span>
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>

          <div className="sg-bh sg-bh-sub">Art rules</div>
          <div className="sg-bb">
            {ART_RULES.map((rule, index) => (
              <div key={index} className="sg-rule">
                <span className="sg-nb sg-nb-lilac">{index + 1}</span>
                <span>{rule}</span>
              </div>
            ))}
          </div>
        </aside>

        <div className="sg-prop">
          <StationConceptCard description="Review and approve mascot proposals from RiffBot here." />
        </div>
      </div>
    </div>
  );
}

export const galleryStation: StationDescriptor = {
  id: "gallery",
  n: 4,
  label: "Gallery",
  forLine: "The agent mascot cast, palettes and art rules.",
  Body: GalleryStationBody,
};
