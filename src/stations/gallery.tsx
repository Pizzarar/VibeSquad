import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { bustUrl, type BustRole } from "../boringBusts";
import {
  CAST_CELL,
  CAST_URL,
  CAST_VARIANTS,
  ROLE_LOOK_CHANGED_EVENT,
  ROLE_LOOK_PREF_KEY,
  ROLE_LOOK_PREFS_KEY,
  availableRoleLooks,
  castCellForVariant,
  castRoleForLook,
  getRoleLook,
  readRoleLooks,
  serializeRoleLooks,
  withRoleLook,
  type RoleLookMap,
} from "../cast";
import { setPref } from "../prefs";
import { prefillOverlordChat } from "../prefillOverlordChat";
import { useSkin } from "../useSkin";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "../ShellV2StationFrame";
import { useTheme } from "../useBotFace";
import { useStationProject } from "./project";
import "./gallery.css";
import { BoardThumbnail } from "../DarkroomView";
import { ArtProblem, GalleryNewArt, PieceBrowser, useProjectArt, useProjectLook, type NewArt } from "./GalleryNewArt";
import { pieceShelves } from "./galleryLook";
import { StationConceptCard } from "./StationConceptCard";
import type { StationDescriptor } from "./types";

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
  buddy: "Helps plan the work",
  lead: "Runs one feature",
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

const SWATCH_LIMIT = 27;
const RULE_LIMIT = 5;

function isValidRole(value: unknown): value is BustManifestRole {
  if (!value || typeof value !== "object") return false;
  const role = value as Record<string, unknown>;
  return typeof role.id === "string" && role.id.length > 0 && typeof role.label === "string" && role.label.length > 0;
}

const roleDefaultsStorageKey = (project: string) => `vs.gallery.roleDefaults.${project}`;

function defaultRoleSrc(role: BustManifestRole, theme: "dark" | "light"): string {
  return theme === "light"
    ? (role.light ?? bustUrl(role.id as BustRole, "light"))
    : (role.src ?? bustUrl(role.id as BustRole, "dark"));
}

/** Renders a role's default bust PNG or a picked column straight from public/cast.png at integer/pixelated scale. */
function RoleSprite({
  role,
  variant,
  theme,
  size,
  className,
  alt = "",
}: {
  role: BustManifestRole;
  variant: number;
  theme: "dark" | "light";
  size: number;
  className?: string;
  alt?: string;
}) {
  const castRole = castRoleForLook(role.id);
  if (variant > 0 && castRole) {
    const { x, y } = castCellForVariant(castRole, variant);
    const scale = size / CAST_CELL;
    return (
      <span
        className={className}
        role={alt ? "img" : undefined}
        aria-label={alt || undefined}
        aria-hidden={!alt || undefined}
        style={{
          width: size,
          height: size,
          backgroundImage: `url(${CAST_URL})`,
          backgroundSize: `${CAST_VARIANTS * size}px auto`,
          backgroundPosition: `${-x * scale}px ${-y * scale}px`,
          backgroundRepeat: "no-repeat",
          imageRendering: "pixelated",
          display: "block",
        }}
      />
    );
  }
  // Use the raw canon manifest URL when showing Default so preview always matches look 0 (not the active override).
  const src = variant === 0
    ? (theme === "light" ? (role.light ?? `/ui/busts/${role.id}-light.png`) : (role.src ?? `/ui/busts/${role.id}.png`))
    : defaultRoleSrc(role, theme);
  return <img className={className} src={src} alt={alt} width={size} height={size} />;
}

function RoleLookPicker({
  role,
  theme,
  savedVariant,
  subtitle,
  onChoose,
  onClose,
}: {
  role: BustManifestRole;
  theme: "dark" | "light";
  savedVariant: number;
  subtitle: string;
  onChoose: (variant: number) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const radioRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const looks = useMemo(() => availableRoleLooks(role.id), [role.id]);
  const [previewVariant, setPreviewVariant] = useState(savedVariant);
  const hasMany = looks.length > 1;
  const previewLook = looks.find((l) => l.variant === previewVariant) ?? looks[0];
  const isCurrent = previewVariant === savedVariant;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    if (hasMany) {
      const idx = Math.max(0, looks.findIndex((l) => l.variant === savedVariant));
      radioRefs.current[idx]?.focus();
    }
  }, [hasMany, looks, savedVariant]);

  const close = () => dialogRef.current?.close();

  const onRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIdx = (idx + 1) % looks.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") nextIdx = (idx - 1 + looks.length) % looks.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = looks.length - 1;
    if (nextIdx === null) return;
    event.preventDefault();
    setPreviewVariant(looks[nextIdx].variant);
    radioRefs.current[nextIdx]?.focus();
  };

  return (
    <dialog
      ref={dialogRef}
      className="sg-mock-look sg-mock-picker"
      aria-labelledby={titleId}
      data-owns-escape=""
      data-testid="gallery-role-picker"
      onClose={onClose}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault(); // Close only the look picker, not the Gallery station.
        event.stopPropagation();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <header className="sg-mock-picker-head">
        <div>
          <strong id={titleId} className="sg-mock-cast-name">{role.label}</strong>
          <span className="sg-mock-cast-note">{subtitle}</span>
        </div>
        <button type="button" className="mock-t" onClick={close}>Close</button>
      </header>

      {!hasMany ? (
        <div className="sg-mock-picker-single">
          <div className="sg-mock-picker-stage" data-preview-theme={theme}>
            <RoleSprite role={role} variant={0} theme={theme} size={128} className="sg-img sg-mock-sprite" alt={role.label} />
          </div>
          <p className="sg-mock-picker-only" role="status">Only one look for {role.label} right now.</p>
          <div className="sg-mock-picker-actions">
            <button type="button" className="mock-t" onClick={close}>Done</button>
          </div>
        </div>
      ) : (
        <div className="sg-mock-picker-body">
          <div className="sg-mock-picker-preview">
            <div className="sg-mock-picker-stage" data-preview-theme={theme}>
              <RoleSprite
                role={role}
                variant={previewVariant}
                theme={theme}
                size={128}
                className="sg-img sg-mock-sprite"
                alt={`${role.label} ${previewLook.label} preview`}
              />
            </div>
            <div className="sg-mock-picker-meta">
              <strong className="sg-mock-picker-label">{previewLook.label}</strong>
              <span className="sg-mock-picker-state" data-in-use={isCurrent || undefined}>
                {isCurrent ? "In use now" : "Preview — not saved yet"}
              </span>
              <span className="sg-mock-tiny-pair" aria-label="Tiny size preview">
                <RoleSprite role={role} variant={previewVariant} theme={theme} size={32} className="sg-img" alt={`${role.label} at 32 pixels`} />
                <RoleSprite role={role} variant={previewVariant} theme={theme} size={16} className="sg-img" alt={`${role.label} at 16 pixels`} />
              </span>
            </div>
          </div>

          <div className="sg-mock-picker-grid" role="radiogroup" aria-label={`Available looks for ${role.label}`}>
            {looks.map((look, idx) => {
              const checked = previewVariant === look.variant;
              const inUse = savedVariant === look.variant;
              return (
                <button
                  key={look.variant}
                  ref={(el) => { radioRefs.current[idx] = el; }}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  tabIndex={checked ? 0 : -1}
                  className="sg-mock-picker-option"
                  data-in-use={inUse || undefined}
                  data-variant={look.variant}
                  onClick={() => setPreviewVariant(look.variant)}
                  onKeyDown={(event) => onRadioKeyDown(event, idx)}
                >
                  <span className="sg-mock-picker-thumb" data-preview-theme={theme}>
                    <RoleSprite role={role} variant={look.variant} theme={theme} size={64} className="sg-img" />
                  </span>
                  <span className="sg-mock-picker-opt-label">{look.label}</span>
                  {inUse && <span className="sg-mock-picker-opt-tag">In use</span>}
                </button>
              );
            })}
          </div>

          <div className="sg-mock-picker-actions">
            <button
              type="button"
              className="mock-b2"
              disabled={isCurrent}
              onClick={() => {
                onChoose(previewVariant);
                close();
              }}
            >
              {isCurrent ? "Using this look" : "Use this look"}
            </button>
            {savedVariant > 0 && (
              <button
                type="button"
                className="mock-t"
                onClick={() => {
                  onChoose(0);
                  close();
                }}
              >
                Reset to default
              </button>
            )}
            <button type="button" className="mock-t" onClick={close}>Cancel</button>
          </div>
        </div>
      )}
    </dialog>
  );
}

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
  const skinOn = useSkin();
  const inMockFrame = useStationMockFrame();
  const view = useStationProject(project);
  const projectName = view?.team.name;
  useStationFrameTitle(skinOn && inMockFrame ? (projectName ? `Gallery: how ${projectName} looks` : "Gallery") : null);
  const [manifest, setManifest] = useState<BustManifest | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [askNote, setAskNote] = useState<{ text: string; error?: boolean } | null>(null);
  const appTheme = useTheme();
  const [overrideTheme, setOverrideTheme] = useState<"dark" | "light" | null>(null);
  const theme = overrideTheme ?? appTheme;

  const [defaults, setDefaults] = useState<Record<string, boolean>>(() => loadRoleDefaults(project));
  useEffect(() => {
    setDefaults(loadRoleDefaults(project));
  }, [project]);

  const [roleLooks, setRoleLooks] = useState<RoleLookMap>(() => readRoleLooks());
  const [pickingRole, setPickingRole] = useState<BustManifestRole | null>(null);
  const [lookNote, setLookNote] = useState<{ text: string; error?: boolean } | null>(null);

  useEffect(() => {
    const syncLooks = () => setRoleLooks(readRoleLooks());
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === ROLE_LOOK_PREFS_KEY) syncLooks();
    };
    window.addEventListener(ROLE_LOOK_CHANGED_EVENT, syncLooks);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(ROLE_LOOK_CHANGED_EVENT, syncLooks);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const chooseRoleLook = (role: BustManifestRole, variant: number) => {
    const next = withRoleLook(roleLooks, role.id, variant);
    setPref(ROLE_LOOK_PREF_KEY, serializeRoleLooks(next));
    window.dispatchEvent(new Event(ROLE_LOOK_CHANGED_EVENT));
    const savedLooks = readRoleLooks();
    setRoleLooks(savedLooks);
    if (getRoleLook(role.id, savedLooks) !== variant) {
      setLookNote({
        text: variant === 0
          ? `Could not reset ${role.label} to default. Browser storage may be full.`
          : `Could not save ${role.label}’s look. Browser storage may be full.`,
        error: true,
      });
      return;
    }
    if (variant === 0) {
      setLookNote({ text: `${role.label} is back to default.` });
    } else {
      const label = availableRoleLooks(role.id).find((l) => l.variant === variant)?.label ?? `Look ${variant + 1}`;
      setLookNote({ text: `${role.label} now uses ${label}.` });
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(false);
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
  }, [attempt]);

  const roles = manifest?.roles ?? [];
  const newArt = useProjectArt(project, skinOn);
  // The mascots, colours and rules in this file are VibeSquad's own. Any other project shows what its files hold.
  const ownCast = project.toLowerCase() === "vibesquad";
  const own = useProjectLook(newArt.cwd, skinOn && !ownCast);
  const [allRules, setAllRules] = useState(false);
  const colours = ownCast ? MOCK_PALETTES[theme].map(([name, hex]) => ({ name, hex })) : own.look?.colours?.swatches ?? [];
  const rules = ownCast ? MOCK_ART_RULES.map((text) => ({ name: "", text })) : own.look?.rules?.rules ?? [];
  const tinyPieces = useMemo(() => ownCast ? [] : pieceShelves(newArt.pieces)[0]?.pieces.slice(0, 8) ?? [], [ownCast, newArt.pieces]);
  const rulesText = () => [
    rules.length ? "Gallery rules:" : "This project has no written art rules yet.",
    ...rules.map(({ name, text }, index) => `${index + 1}. ${name ? `${name}: ` : ""}${text}`),
    own.look?.rules && `(from ${own.look.rules.from})`,
    colours.length > 0 && `Colours: ${colours.map(({ name, hex }) => name === hex ? hex : `${name} ${hex}`).join(", ")}`,
  ].filter(Boolean).join("\n");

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
  const addToCast = () => draftForOverlord(!ownCast ? [
    "Make a new picture for this project. Show me the art before it goes in.",
    rulesText(),
    "What it shows and where it is used: ",
  ].join("\n") : [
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
      ? `Art to check${newArt.waiting.length > 10 ? ` (the first 10 of ${newArt.waiting.length})` : ""}:\n${newArt.waiting.slice(0, 10).map(({ title, path }) => `- ${title} (${path})`).join("\n")}\n`
      : "Art to check: ",
  ].join("\n"));
  const askRedraw = ({ title, path }: NewArt) => draftForOverlord(`Ask for a redraw of ${title} (${path}).\n${rulesText()}\nWhat is off: `);

  if (skinOn) {
    const unread = own.failed || own.look?.unread ? <>Could not read this project’s files.{" "}<button type="button" className="mock-t" onClick={own.retry}>Try again</button></>
      : newArt.failure ? "Not loaded." : "Loading…";
    const mockToolbar = (
      <div className="sg-toolbar sg-mock-toolbar">
        <div className="sg-mock-toolbar-left">
          <button type="button" className="mock-t" onClick={addToCast}>{ownCast ? "Add to the cast" : "Ask for a new picture"}</button>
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
        {ownCast && <span className="sg-mock-toolbar-right">Approved art only</span>}
      </div>
    );
    return (
      <div className="sg-root sg-mock-root" data-testid="station-gallery-body">
        {inMockFrame ? <StationSubbar ownActions>{mockToolbar}</StationSubbar> : mockToolbar}

        <div className="sg-mock-scroll">
          {!ownCast ? <section className="sg-mock-cast-wrap sg-mock-own" aria-label="Project pictures" data-testid="gallery-own-pictures" data-preview-theme={theme}>
            <ArtProblem art={newArt} />
            {newArt.cwd && !newArt.failure && (newArt.pieces.length
              ? <PieceBrowser key={project} cwd={newArt.cwd} pieces={newArt.pieces} />
              : <p className="sg-mock-note">No pictures in this project yet. They show up here as soon as the project has some.</p>)}
            {newArt.partial && <p className="sg-mock-note">There are more pictures than this page can list.</p>}
          </section> : <section className="sg-mock-cast-wrap" aria-label="Agent mascot cast">
            {roles.length === 0 && (
              <p className="sg-empty sg-mock-empty" role="status">
                {loadError ? "Could not load the mascot cast." : manifest ? "No mascots in the cast yet." : "Loading mascots…"}
                {loadError && <>{" "}<button type="button" className="mock-t" onClick={() => setAttempt((n) => n + 1)}>Try again</button></>}
              </p>
            )}
            <div className="sg-mock-cast-grid" role="list" aria-label="Agent mascot cast">
              {roles.map((role) => {
                const meta = ROLE_META[role.id];
                const subtitle = MOCK_ROLE_DESCRIPTIONS[role.id] ?? meta?.note ?? role.id;
                const looks = availableRoleLooks(role.id);
                const hasMany = looks.length > 1;
                const activeVariant = getRoleLook(role.id, roleLooks);
                const activeLook = looks.find((l) => l.variant === activeVariant) ?? looks[0];
                const looksLabel = activeVariant > 0
                  ? `${activeLook.label} chosen`
                  : hasMany
                    ? `${looks.length} looks`
                    : "1 look";
                return (
                  <article
                    key={role.id}
                    className="sg-mock-cast-item"
                    role="listitem"
                    data-tag={`Mascot: ${role.label}`}
                    data-role-look={activeVariant}
                  >
                    <button
                      type="button"
                      className="sg-mock-cast-btn"
                      aria-haspopup="dialog"
                      aria-label={`${role.label}. ${subtitle}. ${looksLabel}. ${hasMany ? "Pick a look" : "See details"}`}
                      onClick={() => {
                        setLookNote(null);
                        setPickingRole(role);
                      }}
                    >
                      <span className="sg-mock-sprite-box" data-preview-theme={theme}>
                        <RoleSprite role={role} variant={activeVariant} theme={theme} size={128} className="sg-img sg-mock-sprite" alt={role.label} />
                      </span>
                      <strong className="sg-mock-cast-name">{role.label}</strong>
                      <span className="sg-mock-cast-note">{subtitle}</span>
                      <span className="sg-mock-cast-looks" data-custom={activeVariant > 0 || undefined}>
                        {activeVariant > 0 ? activeLook.label : hasMany ? `${looks.length} looks` : "1 look"}
                      </span>
                    </button>
                  </article>
                );
              })}
            </div>
            {lookNote && <p className="sg-mock-note sg-mock-look-note" role={lookNote.error ? "alert" : "status"}>{lookNote.text}</p>}
          </section>}

          <div className="sg-mock-lower">
            <section className="sg-mock-section" aria-label="Colours">
              <h2 className="sg-mock-heading">
                <span className="mock-px">Colours</span>
                <span className="mock-rule" aria-hidden="true" />
              </h2>
              {colours.length ? <div className="sg-mock-swatches" data-many={colours.length > 9 || undefined} role="list" aria-label={ownCast ? `${theme === "dark" ? "Dark" : "Light"} theme colours` : "Project colours"}>
                {colours.slice(0, SWATCH_LIMIT).map(({ name, hex }) => (
                  <div key={`${theme}-${hex}`} className="sg-mock-swatch" role="listitem" title={name === hex ? hex : `${name} ${hex}`}>
                    <span className="sg-mock-swatch-chip" style={{ backgroundColor: hex }} />
                    {colours.length <= 9 && <span className="sg-mock-swatch-label">{name}</span>}
                  </div>
                ))}
              </div> : <p className="sg-mock-note">{own.look && !own.look.unread?.colours ? "None yet. This project has no saved colour list." : unread}</p>}
              {own.look?.colours && <p className="sg-mock-note">{colours.length} colours, from {own.look.colours.from.split("/").pop()}{colours.length > SWATCH_LIMIT ? `. The first ${SWATCH_LIMIT} are shown.` : ""}</p>}
            </section>

            <section className="sg-mock-section" aria-label="Art rules">
              <h2 className="sg-mock-heading">
                <span className="mock-px">Rules</span>
                <span className="mock-rule" aria-hidden="true" />
              </h2>
              {rules.length ? <ol className="sg-mock-rules">
                {rules.slice(0, allRules ? undefined : RULE_LIMIT).map(({ name, text }, index) => (
                  <li key={index} className="sg-mock-rule-item">
                    <span className="sg-mock-rule-num">{index + 1}</span>
                    <span>{name && <b>{name}: </b>}{text}</span>
                  </li>
                ))}
              </ol> : <p className="sg-mock-note">{own.look && !own.look.unread?.rules ? "None yet. This project has no written art rules." : unread}</p>}
              {own.look?.rules && <p className="sg-mock-note">From {own.look.rules.from.split("/").pop()}.{" "}
                {rules.length > RULE_LIMIT && <button type="button" className="mock-t" onClick={() => setAllRules(!allRules)}>{allRules ? "Show fewer" : `Show all ${rules.length}`}</button>}</p>}
            </section>

            {(ownCast || tinyPieces.length > 0) && <section className="sg-mock-section sg-mock-tiny-section" data-wide={!newArt.waiting.length || undefined} aria-label="16px tiny-read preview" data-testid="gallery-tiny-read-preview">
              <h2 className="sg-mock-heading">
                <span className="mock-px">Does it still read tiny?</span>
                <span className="mock-rule" aria-hidden="true" />
                <span className="sg-mock-tiny-meta">32 px / 16 px preview</span>
              </h2>
              {!ownCast ? <div className="sg-mock-tiny-grid">
                {tinyPieces.map((piece) => <div key={piece.path} className="sg-mock-tiny-item" data-preview-theme={theme}>
                  <span className="sg-mock-tiny-pair" aria-hidden="true">
                    <span data-size="32"><BoardThumbnail cwd={newArt.cwd!} asset={piece.asset} /></span>
                    <span data-size="16"><BoardThumbnail cwd={newArt.cwd!} asset={piece.asset} /></span>
                  </span>
                  <span className="sg-mock-tiny-name">{piece.title}</span>
                </div>)}
              </div> : roles.length === 0 ? (
                <p className="sg-empty sg-mock-empty">No mascots loaded to preview.</p>
              ) : (
                <div className="sg-mock-tiny-grid">
                  {roles.map((role) => {
                    const activeVariant = getRoleLook(role.id, roleLooks);
                    return (
                      <div key={role.id} className="sg-mock-tiny-item" data-preview-theme={theme}>
                        <span className="sg-mock-tiny-pair">
                          <RoleSprite role={role} variant={activeVariant} theme={theme} size={32} className="sg-img" alt={`${role.label} at 32 pixels`} />
                          <RoleSprite role={role} variant={activeVariant} theme={theme} size={16} className="sg-img" alt={`${role.label} at 16 pixels`} />
                        </span>
                        <span className="sg-mock-tiny-name">{role.label}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>}
            <GalleryNewArt key={project} art={newArt} ownCast={ownCast} onRedraw={askRedraw} />
          </div>
        </div>
        {pickingRole && (
          <RoleLookPicker
            key={pickingRole.id}
            role={pickingRole}
            theme={theme}
            savedVariant={getRoleLook(pickingRole.id, roleLooks)}
            subtitle={MOCK_ROLE_DESCRIPTIONS[pickingRole.id] ?? ROLE_META[pickingRole.id]?.note ?? pickingRole.id}
            onChoose={(variant) => chooseRoleLook(pickingRole, variant)}
            onClose={() => setPickingRole(null)}
          />
        )}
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
              const activeVariant = getRoleLook(role.id, roleLooks);
              const looks = availableRoleLooks(role.id);
              const hasMany = looks.length > 1;

              return (
                <article
                  key={role.id}
                  className="sg-item"
                  role="listitem"
                  data-tag={`Mascot: ${role.label}`}
                  data-role-look={activeVariant}
                >
                  <div className="sg-rw">
                    <span className="sg-av" data-preview-theme={theme}>
                      <RoleSprite role={role} variant={activeVariant} theme={theme} size={36} className="sg-img" alt={role.label} />
                    </span>
                    <span
                      className="sg-bust"
                      data-preview-theme={theme}
                      style={{ ["--bc" as string]: accentColor }}
                    >
                      <RoleSprite role={role} variant={activeVariant} theme={theme} size={24} className="sg-bust-img" />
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
                  <button
                    type="button"
                    className="sg-btn"
                    aria-haspopup="dialog"
                    onClick={() => setPickingRole(role)}
                  >
                    {hasMany ? (activeVariant > 0 ? `Look ${activeVariant + 1} · Change` : "Pick look") : "1 look"}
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
      {pickingRole && (
        <RoleLookPicker
          key={pickingRole.id}
          role={pickingRole}
          theme={theme}
          savedVariant={getRoleLook(pickingRole.id, roleLooks)}
          subtitle={pickingRole.note ?? ROLE_META[pickingRole.id]?.note ?? pickingRole.id}
          onChoose={(variant) => chooseRoleLook(pickingRole, variant)}
          onClose={() => setPickingRole(null)}
        />
      )}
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
