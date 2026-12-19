import { useEffect, useState } from "react";
import { bustUrl, type BustRole } from "../boringBusts";
import { useTheme } from "../useBotFace";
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
};

type BustManifest = {
  cell?: string;
  format?: string;
  build?: string;
  palettes?: { dark?: string; light?: string };
  roles?: BustManifestRole[];
};

const CORE_ROLES: { id: BustRole; label: string }[] = [
  { id: "overlord", label: "Overlord" },
  { id: "riffbot", label: "RiffBot" },
  { id: "bugs", label: "Bugs" },
  { id: "buddy", label: "Buddy" },
  { id: "lead", label: "Lead" },
  { id: "worker", label: "Worker" },
];

const FALLBACK_MANIFEST: BustManifest = {
  cell: "64x64",
  format: "RGBA PNG, transparent outside the character; render with image-rendering: pixelated",
  palettes: {
    dark: "art/palette/pc98-dark.gpl",
    light: "art/palette/pc98-light.gpl",
  },
  roles: CORE_ROLES.map(({ id, label }) => ({
    id,
    label,
    src: bustUrl(id, "dark"),
    light: bustUrl(id, "light"),
  })),
};

function isValidRole(value: unknown): value is BustManifestRole {
  if (!value || typeof value !== "object") return false;
  const role = value as Record<string, unknown>;
  return typeof role.id === "string" && role.id.length > 0 && typeof role.label === "string" && role.label.length > 0;
}

export function GalleryStationBody(_props: { project: string; screenId?: string; artifactId?: string }) {
  const [manifest, setManifest] = useState<BustManifest>(FALLBACK_MANIFEST);
  const appTheme = useTheme();
  const [overrideTheme, setOverrideTheme] = useState<"dark" | "light" | null>(null);
  const theme = overrideTheme ?? appTheme;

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

  const roles = manifest.roles ?? FALLBACK_MANIFEST.roles ?? [];
  const paletteEntries = Object.entries(manifest.palettes ?? {}).filter(([, value]) => Boolean(value));

  return (
    <div className="station-gallery" data-testid="station-gallery-body">
      <div className="station-gallery-toolbar">
        <strong>Mascot cast ({roles.length})</strong>
        <div className="station-gallery-themes" role="group" aria-label="Gallery bust theme">
          {(["dark", "light"] as const).map((option) => (
            <button
              key={option}
              type="button"
              className="station-gallery-theme-btn"
              aria-pressed={theme === option}
              onClick={() => setOverrideTheme(option)}
            >
              {option === "dark" ? "Dark" : "Light"}
            </button>
          ))}
        </div>
      </div>

      <div className="station-gallery-grid" role="list" aria-label="Agent mascot cast">
        {roles.map((role) => {
          const imgSrc = theme === "light"
            ? (role.light ?? bustUrl(role.id as BustRole, "light"))
            : (role.src ?? bustUrl(role.id as BustRole, "dark"));
          return (
            <article key={role.id} className="station-gallery-card" role="listitem" data-tag={`Mascot ${role.label}`}>
              <div className="station-gallery-swatch" data-preview-theme={theme}>
                <img className="station-gallery-img" src={imgSrc} alt={role.label} width={64} height={64} />
              </div>
              <div className="station-gallery-meta">
                <strong>{role.label}</strong>
                <code className="station-gallery-code">{role.id}</code>
              </div>
              {role.note && <span className="station-gallery-note">{role.note}</span>}
              {role.source && <code className="station-gallery-source">{role.source}</code>}
            </article>
          );
        })}
      </div>

      <section className="station-gallery-rules" aria-label="Palettes and art rules">
        <div>
          <strong>Palettes</strong>
          <ul className="station-gallery-list">
            {paletteEntries.map(([name, file]) => (
              <li key={name}>
                <span>{name}: </span>
                <code>{file}</code>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <strong>Art rules</strong>
          <ul className="station-gallery-list">
            {manifest.cell && <li>Cell size: <code>{manifest.cell}</code></li>}
            {manifest.format && <li>{manifest.format}</li>}
            {manifest.build && <li>Build: <code>{manifest.build}</code></li>}
          </ul>
        </div>
      </section>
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
