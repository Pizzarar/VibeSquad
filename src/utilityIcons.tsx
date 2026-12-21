import { blockCIconSrc, type BlockCIconKey } from "./utilityIconsLogic";

export { BLOCK_C_ICON_KEYS, blockCIconSrc, type BlockCIconKey, type IconTheme } from "./utilityIconsLogic";

/** Crisp 16x16 Normal-mode utility icon backed by @art Block C dark/light PNGs. */
export function UtilityIcon({ kind, className }: { kind: BlockCIconKey; className?: string }) {
  return (
    <span className={className ? `utility-icon ${className}` : "utility-icon"} data-utility-icon={kind} aria-hidden="true">
      {(["dark", "light"] as const).map((theme) => {
        const src = blockCIconSrc(kind, theme, 1);
        const src2x = blockCIconSrc(kind, theme, 2);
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
