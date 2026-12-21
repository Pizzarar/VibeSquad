import { utilityIconSrc, type UtilityIconKey } from "./utilityIconsLogic";

export {
  BLOCK_B_ICON_KEYS,
  BLOCK_C_ICON_KEYS,
  BLOCK_D_ICON_KEYS,
  STATION_ICON_KEYS,
  blockBIconSrc,
  blockCIconSrc,
  blockDIconSrc,
  stationIconSrc,
  utilityIconSrc,
  type BlockBIconKey,
  type BlockCIconKey,
  type BlockDIconKey,
  type IconTheme,
  type StationIconKey,
  type UtilityIconKey,
} from "./utilityIconsLogic";

/** Crisp 16x16 Normal-mode utility icon backed by @art station and Block B/C/D dark/light PNGs. */
export function UtilityIcon({ kind, className }: { kind: UtilityIconKey; className?: string }) {
  return (
    <span className={className ? `utility-icon ${className}` : "utility-icon"} data-utility-icon={kind} aria-hidden="true">
      {(["dark", "light"] as const).map((theme) => {
        const src = utilityIconSrc(kind, theme, 1);
        const src2x = utilityIconSrc(kind, theme, 2);
        return (
          <img
            key={theme}
            className={`utility-icon-img utility-icon-${theme}`}
            src={src}
            srcSet={`${src} 1x, ${src2x} 2x`}
            alt=""
            width={16}
            height={16}
            draggable={false}
            onError={(e) => {
              const img = e.currentTarget;
              if (img.hasAttribute("srcset")) {
                img.removeAttribute("srcset");
                img.src = src;
              } else {
                img.style.display = "none";
              }
            }}
          />
        );
      })}
    </span>
  );
}
