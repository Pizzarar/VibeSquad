import { useEffect, useRef, useState } from "react";
import { bustUrl, type BustRole } from "../boringBusts";
import { useTheme } from "../useBotFace";
import "./gallery.css";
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
  face?: PixelFaceId;
};

type BustManifest = {
  cell?: string;
  format?: string;
  build?: string;
  palettes?: { dark?: string; light?: string };
  roles?: BustManifestRole[];
};

type PixelFaceId = "frog" | "star" | "bot" | "blob" | "ant" | "tall";

type ProposedMascot = {
  id: string;
  name: string;
  color: string;
  face: PixelFaceId;
  role: string;
};

const CORE_ROLES: { id: BustRole; label: string; note: string; color: string }[] = [
  { id: "overlord", label: "Overlord", note: "Coordinator", color: "#5fe3c0" },
  { id: "riffbot", label: "RiffBot", note: "Ideas and riffs", color: "#b9a2ff" },
  { id: "bugs", label: "Bugs", note: "Hit catcher", color: "#ff8a9f" },
  { id: "buddy", label: "Buddy", note: "Lane brainstorm", color: "#6cc4ff" },
  { id: "lead", label: "Lead", note: "Lane lead", color: "#f5d76e" },
  { id: "worker", label: "Worker", note: "Builder", color: "#9be0d0" },
];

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

const FALLBACK_MANIFEST: BustManifest = {
  cell: "64x64",
  format: "RGBA PNG, transparent outside the character; render with image-rendering: pixelated",
  palettes: {
    dark: "art/palette/pc98-dark.gpl",
    light: "art/palette/pc98-light.gpl",
  },
  roles: CORE_ROLES.map(({ id, label, note, color }) => ({
    id,
    label,
    note,
    color,
    src: bustUrl(id, "dark"),
    light: bustUrl(id, "light"),
  })),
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

const ART_RULES = [
  "8 × 8 grid, one agent colour, white and dark for eyes.",
  "The face must read at 16 px on the dark and light themes.",
  "No outlines. The dark pixel only marks eyes and mouths.",
  "A mascot’s colour is its lane’s colour everywhere.",
] as const;

const INITIAL_PROPOSED: ProposedMascot[] = [
  { id: "p1", name: "Moth", color: "#ffd27a", face: "frog", role: "Night builds" },
  { id: "p2", name: "Quill", color: "#9be0d0", face: "star", role: "Docs lane" },
  { id: "p3", name: "Brick", color: "#ff9a7a", face: "bot", role: "Refactors" },
];

const RIFF_POOL: Omit<ProposedMascot, "id">[] = [
  { name: "Echo", color: "#a8e6ff", face: "blob", role: "Triage lane" },
  { name: "Bolt", color: "#ffd1a8", face: "ant", role: "Fast lane" },
  { name: "Moss", color: "#c9ffa8", face: "tall", role: "Perf lane" },
  { name: "Pip", color: "#b9a2ff", face: "star", role: "Smoke tests" },
  { name: "Cinder", color: "#ff8a9f", face: "bot", role: "Release checks" },
  { name: "Fern", color: "#5fe3c0", face: "frog", role: "Cleanup" },
];

// 8x8 pixel bitmaps: '.' transparent, '#' mascot colour, 'w' white, 'd' dark eyes/mouth
const PIXEL_FACES: Record<PixelFaceId, readonly string[]> = {
  frog: ["..#..#..", ".######.", "#w####w#", "#d####d#", "########", "#dddddd#", ".######.", "..####.."],
  star: ["...##...", "..####..", ".######.", "#w####w#", "#d####d#", ".##dd##.", "..####..", ".#....#."],
  bot: [".######.", "#w####w#", "#d####d#", "########", "#dddddd#", "########", ".######.", "..#..#.."],
  blob: ["..####..", ".######.", "#w####w#", "#d####d#", "########", "##dddd##", ".######.", "..####.."],
  ant: [".#....#.", "..####..", ".#w##w#.", ".#d##d#.", "########", ".##dd##.", "..####..", ".#....#."],
  tall: ["..####..", "..####..", ".#w##w#.", ".#d##d#.", ".######.", ".##dd##.", ".######.", "..####.."],
};

function PixelMascot({ face, color, size }: { face: PixelFaceId; color: string; size: number }) {
  const rows = PIXEL_FACES[face];
  return (
    <svg viewBox="0 0 8 8" width={size} height={size} className="sg-img" aria-hidden="true">
      {rows.map((row, y) =>
        Array.from(row).map((ch, x) => {
          if (ch === ".") return null;
          const fill = ch === "#" ? color : ch === "w" ? "#ffffff" : "#111322";
          return <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill={fill} />;
        }),
      )}
    </svg>
  );
}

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
  const [manifest, setManifest] = useState<BustManifest>(FALLBACK_MANIFEST);
  const appTheme = useTheme();
  const [overrideTheme, setOverrideTheme] = useState<"dark" | "light" | null>(null);
  const theme = overrideTheme ?? appTheme;

  const [defaults, setDefaults] = useState<Record<string, boolean>>(() => loadRoleDefaults(project));
  const [proposed, setProposed] = useState<ProposedMascot[]>(INITIAL_PROPOSED);
  const [joined, setJoined] = useState<BustManifestRole[]>([]);
  const [previewNote, setPreviewNote] = useState("Local preview");
  const riffBatchRef = useRef(0);

  useEffect(() => {
    setDefaults(loadRoleDefaults(project));
  }, [project]);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/ui/busts/busts.json", { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: unknown) => {
        if (!data || typeof data !== "object") return;
        const parsed = data as BustManifest;
        const validRoles = Array.isArray(parsed.roles) ? parsed.roles.filter(isValidRole) : [];
        if (validRoles.length > 0) setManifest({ ...parsed, roles: validRoles });
      })
      .catch(() => {
        /* keep fallback cast list */
      });
    return () => controller.abort();
  }, []);

  const baseRoles = manifest.roles ?? FALLBACK_MANIFEST.roles ?? [];
  const roles = [...baseRoles, ...joined];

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
    setPreviewNote(
      nextValue
        ? `Local preview: ${role.label} set as role default`
        : `Local preview: cleared ${role.label} role default`,
    );
  };

  const approveProposed = (mascot: ProposedMascot) => {
    setProposed((prev) => prev.filter((item) => item.id !== mascot.id));
    setJoined((prev) => [
      ...prev,
      {
        id: mascot.id,
        label: mascot.name,
        note: mascot.role,
        color: mascot.color,
        face: mascot.face,
      },
    ]);
    setPreviewNote(`Local preview: approved ${mascot.name}`);
  };

  const rejectProposed = (mascot: ProposedMascot) => {
    setProposed((prev) => prev.filter((item) => item.id !== mascot.id));
    setPreviewNote(`Local preview: dismissed ${mascot.name}`);
  };

  const riffMore = () => {
    const batchIndex = riffBatchRef.current;
    const nextBatch = batchIndex + 1;
    riffBatchRef.current = nextBatch;
    const items: ProposedMascot[] = [0, 1, 2].map((offset) => {
      const tpl = RIFF_POOL[(batchIndex * 3 + offset) % RIFF_POOL.length];
      return {
        id: `riff-${nextBatch}-${offset}`,
        name: tpl.name,
        color: tpl.color,
        face: tpl.face,
        role: tpl.role,
      };
    });
    setProposed((prev) => [...prev, ...items]);
    setPreviewNote("Local preview: added 3 riffs");
  };

  return (
    <div className="sg-root" data-testid="station-gallery-body">
      <div className="sg-toolbar">
        <div className="sg-toolbar-left">
          <strong>Mascot cast ({roles.length})</strong>
          <span className="sg-chip sg-chip-mint">{roles.length} in the cast</span>
          <span className="sg-chip sg-chip-wait">{proposed.length} proposed</span>
          <span className="sg-xs sg-dim" role="status" aria-live="polite">
            {previewNote}
          </span>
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
                      {role.face ? (
                        <PixelMascot face={role.face} color={accentColor} size={32} />
                      ) : (
                        <img className="sg-img" src={imgSrc} alt={role.label} width={36} height={36} />
                      )}
                    </span>
                    <span
                      className="sg-bust"
                      data-preview-theme={theme}
                      style={{ ["--bc" as string]: accentColor }}
                    >
                      {role.face ? (
                        <PixelMascot face={role.face} color={accentColor} size={24} />
                      ) : (
                        <span
                          className="sg-bust-img"
                          aria-hidden="true"
                          style={{ backgroundImage: `url(${imgSrc})` }}
                        />
                      )}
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

        <section className="sg-box sg-prop" aria-label="Proposed by RiffBot">
          <div className="sg-bh">
            <span>Proposed by RiffBot</span>
            <span className="sg-nb">{proposed.length}</span>
            <span className="sg-grow" />
            <button type="button" className="sg-btn sg-btn-go" onClick={riffMore}>
              Riff 3 more like this
            </button>
          </div>
          <div className="sg-bb sg-scr sg-prop-strip">
            {proposed.length > 0 ? (
              proposed.map((mascot) => (
                <div key={mascot.id} className="sg-prop-card" data-tag={`Proposed mascot: ${mascot.name}`}>
                  <span className="sg-av sg-prop-av" data-preview-theme={theme}>
                    <PixelMascot face={mascot.face} color={mascot.color} size={30} />
                  </span>
                  <span className="sg-meta">
                    <b className="sg-ell">{mascot.name}</b>
                    <span className="sg-xs sg-dim sg-ell">{mascot.role}</span>
                  </span>
                  <button
                    type="button"
                    className="sg-btn sg-btn-primary"
                    onClick={() => approveProposed(mascot)}
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    className="sg-btn"
                    aria-label={`Reject ${mascot.name}`}
                    onClick={() => rejectProposed(mascot)}
                  >
                    ✕
                  </button>
                </div>
              ))
            ) : (
              <div className="sg-empty">Nothing waiting. Riff 3 more if you want options.</div>
            )}
          </div>
        </section>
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
