import type { coordinatorProviderRows } from "./coordinatorChoices";
import { providerSpec } from "./pixel";

export const NO_ACTIVE_PROVIDERS = "No active providers — enable one in Settings";

export function PhoneProviderList({ rows, current, staged, busy, onPick }: {
  rows: ReturnType<typeof coordinatorProviderRows>;
  current?: string;
  staged?: string;
  busy?: boolean;
  onPick: (provider: string) => void;
}) {
  return (
    <div className="phone-provider-list" role="group" aria-label="Providers">
      {rows.map(({ provider, label, reason }) => (
        <button
          key={provider}
          type="button"
          className="phone-provider-row"
          data-testid={`phone-provider-${provider}`}
          aria-pressed={provider === (staged ?? current)}
          disabled={busy || !!reason || provider === current}
          onClick={() => onPick(provider)}
        >
          <span className="phone-provider-row-label" title={label}>{providerSpec(provider, label).symbol} {label}</span>
          {(reason || provider === current) && <span className="small">{reason ?? "Current"}</span>}
        </button>
      ))}
    </div>
  );
}
