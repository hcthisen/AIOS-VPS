import React from "react";
import type { ProviderId, ProviderState } from "../lib/providers";

export function ProviderSelect({
  value,
  onChange,
  providers,
  allowDefault,
  className,
  ariaLabel = "Provider",
}: {
  value: "" | ProviderId;
  onChange: (next: "" | ProviderId) => void;
  providers: ProviderState;
  allowDefault?: boolean;
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <select
      className={className}
      value={value}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.value as "" | ProviderId)}
    >
      {allowDefault ? <option value="">Default provider</option> : <option value="">-- select provider --</option>}
      <option value="claude-code" disabled={!providers.claudeAuthorized}>
        Claude Code{providers.claudeAuthorized ? "" : " (not connected)"}
      </option>
      <option value="codex" disabled={!providers.codexAuthorized}>
        Codex{providers.codexAuthorized ? "" : " (not connected)"}
      </option>
    </select>
  );
}
