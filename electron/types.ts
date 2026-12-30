export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

export interface DesktopConfig {
  developerMode: boolean;
  customServerUrl: string;
  windowBounds: WindowBounds;
  alwaysOnTop: boolean;
}

export interface DesktopSettingsSnapshot {
  serverUrl: string;
  defaultServerUrl: string;
  customServerUrl: string;
  developerMode: boolean;
  alwaysOnTop: boolean;
  appVersion: string;
  platform: NodeJS.Platform;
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
