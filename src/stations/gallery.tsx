import { useEffect, useState } from "react";
import { bustUrl, type BustRole } from "../boringBusts";
import { useTheme } from "../useBotFace";
import "./gallery.css";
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
  const [manifest, setManifest] = useState<BustManifest | null>(null);
  const [loadError, setLoadError] = useState(false);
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
