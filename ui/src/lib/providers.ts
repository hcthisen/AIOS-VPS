import { useEffect, useState } from "react";
import { api } from "../api";

export type ProviderId = "claude-code" | "codex";

export interface ProviderState {
  loaded: boolean;
  claudeAuthorized: boolean;
  codexAuthorized: boolean;
  hasAuthorizedProvider: boolean;
  isAuthorized: (provider: "" | ProviderId) => boolean;
}

// Provider auth comes from /api/controls/status, which re-checks credential files.
export function useProviders(): ProviderState {
  const [providers, setProviders] = useState<any>(null);
  useEffect(() => {
    api("/api/controls/status")
      .then((r: any) => setProviders(r.providers || {}))
      .catch(() => setProviders({}));
  }, []);
  const claudeAuthorized = !!providers?.claudeCode?.authorized;
  const codexAuthorized = !!providers?.codex?.authorized;
  const hasAuthorizedProvider = claudeAuthorized || codexAuthorized;
  return {
    loaded: providers != null,
    claudeAuthorized,
    codexAuthorized,
    hasAuthorizedProvider,
    isAuthorized: (provider) => !provider
      ? hasAuthorizedProvider
      : provider === "claude-code" ? claudeAuthorized : codexAuthorized,
  };
}

export function firstAuthorizedProvider(state: ProviderState): "" | ProviderId {
  if (state.claudeAuthorized) return "claude-code";
  if (state.codexAuthorized) return "codex";
  return "";
}
