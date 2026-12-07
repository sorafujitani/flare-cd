import { FlareCdApiError, FlareCdClient } from "@flare-cd/client";
import { useCallback, useEffect, useRef, useState } from "react";

const TOKEN_KEY = "flarecd.token";

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? "";
}

export function setToken(token: string): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export function apiClient(): FlareCdClient {
  return new FlareCdClient({ server: "", token: getToken() || undefined });
}

export function describeError(error: unknown): string {
  if (error instanceof FlareCdApiError) {
    if (error.status === 401) return "Authentication required: set an API token (top right).";
    if (error.status === 403) return `Forbidden: ${error.message}`;
    return `${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface Polled<T> {
  data?: T;
  error?: string;
  loading: boolean;
  reload: () => void;
}

/** Fetches `load` immediately and every `intervalMs` while the tab is visible. */
export function usePolling<T>(
  load: () => Promise<T>,
  deps: readonly unknown[],
  intervalMs = 5000,
): Polled<T> {
  // Results are tagged with the dependency key so stale data from a previous key is never shown.
  const key = JSON.stringify(deps);
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>({ key });
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });

  const reload = useCallback(() => {
    loadRef.current().then(
      (data) => setState({ key, data }),
      (error: unknown) =>
        setState((s) => ({ ...(s.key === key ? s : {}), key, error: describeError(error) })),
    );
  }, [key]);

  useEffect(() => {
    reload();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") reload();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [reload, intervalMs]);

  const current = state.key === key ? state : { key };
  return {
    data: current.data,
    error: current.error,
    loading: current.data === undefined && current.error === undefined,
    reload,
  };
}

/** Hash-based routing: `#/` and `#/apps/<name>`. */
export function useRoute(): { app?: string } {
  const parse = () => {
    const match = /^#\/apps\/([^/?]+)/.exec(window.location.hash);
    return match ? { app: decodeURIComponent(match[1] as string) } : {};
  };
  const [route, setRoute] = useState(parse);
  useEffect(() => {
    const onChange = () => setRoute(parse());
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

export function timeAgo(iso: string | undefined): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}
