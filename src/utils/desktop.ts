export interface DesktopSettingsSnapshot {
  serverUrl: string;
  defaultServerUrl: string;
  customServerUrl: string;
  developerMode: boolean;
  alwaysOnTop: boolean;
  appVersion: string;
  platform: string;
  configPath: string;
}

export interface InitialDesktopConfig extends DesktopSettingsSnapshot {}

export interface DesktopWindowState {
  isMaximized: boolean;
  isFullScreen: boolean;
  isAlwaysOnTop: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface DesktopCapturerSourceInfo {
  id: string;
  name: string;
  displayId: string;
  kind: "screen" | "window";
  thumbnailDataUrl: string;
  appIconDataUrl?: string;
}

export interface ScreenPickerRequest {
  requestId: string;
  sources: DesktopCapturerSourceInfo[];
  audioRequested: boolean;
}

export interface ScreenPickerResult {
  requestId: string;
  sourceId: string | null;
  includeAudio: boolean;
}

export interface ElectronAPI {
  isElectron: true;
  platform: string;
  getInitialConfigSync: () => InitialDesktopConfig;
  getServerUrlSync: () => string;
  getSettings: () => Promise<DesktopSettingsSnapshot>;
  setDeveloperMode: (enabled: boolean) => Promise<{
    ok: boolean;
    settings: DesktopSettingsSnapshot;
    needsReload: boolean;
  }>;
  setServerUrl: (
    url: string,
  ) => Promise<{ ok: boolean; serverUrl?: string; error?: string }>;
  resetServerUrl: () => Promise<{
    ok: boolean;
    serverUrl?: string;
    error?: string;
  }>;
  getWindowState: () => Promise<DesktopWindowState>;
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  close: () => Promise<void>;
  setAlwaysOnTop: (flag: boolean) => Promise<boolean>;
  resetWindowBounds: () => Promise<void>;
  goBack: () => Promise<void>;
  goForward: () => Promise<void>;
  reload: () => Promise<void>;
  hardReload: () => Promise<void>;
  clearCache: () => Promise<{ ok: boolean; error?: string }>;
  openConfigFolder: () => Promise<void>;
  openDevTools: () => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  refreshScreenSources: () => Promise<DesktopCapturerSourceInfo[]>;
  submitScreenPickerResult: (result: ScreenPickerResult) => Promise<void>;
  onWindowStateChange: (
    callback: (state: DesktopWindowState) => void,
  ) => () => void;
  onSettingsChange: (
    callback: (settings: DesktopSettingsSnapshot) => void,
  ) => () => void;
  onDeepLink: (callback: (route: string) => void) => () => void;
  onScreenPickerRequest: (
    callback: (request: ScreenPickerRequest) => void,
  ) => () => void;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}

export function isElectron(): boolean {
  return typeof window !== "undefined" && Boolean(window.electronAPI?.isElectron);
}

export function isDeveloperModeSync(): boolean {
  if (!isElectron()) {
    return false;
  }
  return Boolean(window.electronAPI?.getInitialConfigSync?.()?.developerMode);
}

export function normalizeServerUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

export function getConfiguredServerOrigin(): string {
  const fromElectron =
    typeof window !== "undefined"
      ? window.electronAPI?.getServerUrlSync?.()
      : undefined;
  const normalized = fromElectron ? normalizeServerUrl(fromElectron) : null;
  if (normalized) {
    return normalized;
  }
  return window.location.origin;
}

export function getShareableOrigin(): string {
  if (isElectron()) {
    return getConfiguredServerOrigin();
  }
  return window.location.origin;
}

export function getShareableUrl(): string {
  if (isElectron()) {
    return `${getShareableOrigin()}${window.location.pathname}${window.location.search}`;
  }
  return window.location.href;
}

export interface ParsedRoomTarget {
  route: string;
  serverOrigin?: string;
}

export function parseRoomTarget(rawInput: string): ParsedRoomTarget | null {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return null;
  }

  // Handle watchparty:// deep links
  if (trimmed.startsWith("watchparty://")) {
    try {
      const parsed = new URL(trimmed);
      const hostPart = parsed.hostname ? `/${parsed.hostname}` : "";
      const combined = `${hostPart}${parsed.pathname}`.replace(/\/{2,}/g, "/");
      if (
        combined.startsWith("/watch/") ||
        combined.startsWith("/r/") ||
        combined === "/create"
      ) {
        return { route: `${combined}${parsed.search}` };
      }
      if (parsed.hostname) {
        return {
          route: `/watch/${parsed.hostname}${parsed.pathname}${parsed.search}`,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  // Handle full HTTP(S) WatchParty URLs
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.pathname.startsWith("/watch/") ||
        parsed.pathname.startsWith("/r/") ||
        parsed.pathname === "/create"
      ) {
        return {
          route: `${parsed.pathname}${parsed.search}`,
          serverOrigin: parsed.origin,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  // Handle relative routes like /watch/foo or /r/bar
  if (trimmed.startsWith("/")) {
    if (
      trimmed.startsWith("/watch/") ||
      trimmed.startsWith("/r/") ||
      trimmed.startsWith("/create")
    ) {
      return { route: trimmed };
    }
    return { route: `/watch${trimmed}` };
  }

  // Handle routes missing leading slash
  if (trimmed.startsWith("watch/") || trimmed.startsWith("r/")) {
    return { route: `/${trimmed}` };
  }

  // Bare room ID
  return { route: `/watch/${encodeURIComponent(trimmed)}` };
}
