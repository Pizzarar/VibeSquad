import { useEffect, useState } from "react";
import { bustUrl, type BustRole } from "../boringBusts";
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

export function GalleryStationBody(_props: { project: string; screenId?: string; artifactId?: string }) {
  const [manifest, setManifest] = useState<BustManifest>(FALLBACK_MANIFEST);
  const [theme, setTheme] = useState<"dark" | "light">("dark");

  useEffect(() => {
    const controller = new AbortController();
    fetch("/ui/busts/busts.json", { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: unknown) => {
        if (!data || typeof data !== "object") return;
        const parsed = data as BustManifest;
        if (Array.isArray(parsed.roles) && parsed.roles.length > 0) setManifest(parsed);
      })
      .catch(() => {
        /* keep fallback cast list */
      });
    return () => controller.abort();
  }, []);

  const roles = manifest.roles ?? FALLBACK_MANIFEST.roles ?? [];
  const paletteEntries = Object.entries(manifest.palettes ?? {}).filter(([, value]) => Boolean(value));

  return (
    <div data-testid="station-gallery-body" style={{ padding: "12px", display: "grid", gap: "16px" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
        <strong>Mascot cast ({roles.length})</strong>
        <div role="group" aria-label="Gallery bust theme" style={{ display: "inline-flex", gap: "4px" }}>
          {(["dark", "light"] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={theme === option}
              onClick={() => setTheme(option)}
              style={{
                padding: "4px 8px",
                border: `1px solid ${theme === option ? "var(--accent)" : "var(--border-strong)"}`,
                borderRadius: "4px",
                background: theme === option ? "var(--surface-3)" : "var(--surface-2)",
                color: "var(--text-1)",
                cursor: "pointer",
              }}
            >
              {option === "dark" ? "Dark" : "Light"}
            </button>
          ))}
        </div>
      </div>

      <div
        role="list"
        aria-label="Agent mascot cast"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))",
          gap: "10px",
        }}
      >
        {roles.map((role) => {
          const imgSrc = theme === "light" ? (role.light ?? bustUrl(role.id as BustRole, "light")) : (role.src ?? bustUrl(role.id as BustRole, "dark"));
          return (
            <article
              key={role.id}
              role="listitem"
              data-tag={`Mascot ${role.label}`}
              style={{
                border: "1px solid var(--border)",
                borderRadius: "6px",
                padding: "10px",
                background: "var(--surface-2)",
                display: "grid",
                gap: "6px",
              }}
            >
              <div
                style={{
                  display: "grid",
                  placeItems: "center",
                  padding: "8px",
                  borderRadius: "4px",
                  border: "1px solid var(--border)",
                  background: theme === "light" ? "#f4efe6" : "#12151e",
                }}
              >
                <img
                  src={imgSrc}
                  alt={role.label}
                  width={64}
                  height={64}
                  style={{ imageRendering: "pixelated", display: "block" }}
                />
              </div>
              <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "6px" }}>
                <strong>{role.label}</strong>
                <code style={{ color: "var(--text-2)", fontSize: "var(--t-small)" }}>{role.id}</code>
              </div>
              {role.note && <span style={{ color: "var(--text-2)", fontSize: "var(--t-small)" }}>{role.note}</span>}
              {role.source && (
                <code style={{ color: "var(--text-2)", fontSize: "var(--t-small)", overflowWrap: "anywhere" }}>
                  {role.source}
                </code>
              )}
            </article>
          );
        })}
      </div>

      <section
        aria-label="Palettes and art rules"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: "12px",
          borderTop: "1px solid var(--border)",
          paddingTop: "12px",
        }}
      >
        <div>
          <strong>Palettes</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: "18px", color: "var(--text-2)", fontSize: "var(--t-small)" }}>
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
          <ul style={{ margin: "6px 0 0", paddingLeft: "18px", color: "var(--text-2)", fontSize: "var(--t-small)" }}>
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
