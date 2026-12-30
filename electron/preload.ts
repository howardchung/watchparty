import { contextBridge, ipcRenderer } from "electron";
import type {
  DesktopCapturerSourceInfo,
  DesktopSettingsSnapshot,
  DesktopWindowState,
  InitialDesktopConfig,
  ScreenPickerRequest,
  ScreenPickerResult,
} from "./types";

const electronAPI = {
  isElectron: true as const,
  platform: process.platform,
  getInitialConfigSync: (): InitialDesktopConfig =>
    ipcRenderer.sendSync("desktop:get-initial-config-sync"),
  getServerUrlSync: (): string =>
    ipcRenderer.sendSync("desktop:get-server-url-sync"),
  getSettings: (): Promise<DesktopSettingsSnapshot> =>
    ipcRenderer.invoke("desktop:get-settings"),
  setDeveloperMode: (
    enabled: boolean,
  ): Promise<{
    ok: boolean;
    settings: DesktopSettingsSnapshot;
    needsReload: boolean;
  }> => ipcRenderer.invoke("desktop:set-developer-mode", enabled),
  setServerUrl: (
    url: string,
  ): Promise<{ ok: boolean; serverUrl?: string; error?: string }> =>
    ipcRenderer.invoke("desktop:set-server-url", url),
  resetServerUrl: (): Promise<{
    ok: boolean;
    serverUrl?: string;
    error?: string;
  }> => ipcRenderer.invoke("desktop:reset-server-url"),
  getWindowState: (): Promise<DesktopWindowState> =>
    ipcRenderer.invoke("desktop:get-window-state"),
  minimize: (): Promise<void> => ipcRenderer.invoke("desktop:minimize"),
  toggleMaximize: (): Promise<void> =>
    ipcRenderer.invoke("desktop:toggle-maximize"),
  close: (): Promise<void> => ipcRenderer.invoke("desktop:close"),
  setAlwaysOnTop: (flag: boolean): Promise<boolean> =>
    ipcRenderer.invoke("desktop:set-always-on-top", flag),
  resetWindowBounds: (): Promise<void> =>
    ipcRenderer.invoke("desktop:reset-window-bounds"),
  goBack: (): Promise<void> => ipcRenderer.invoke("desktop:go-back"),
  goForward: (): Promise<void> => ipcRenderer.invoke("desktop:go-forward"),
  reload: (): Promise<void> => ipcRenderer.invoke("desktop:reload"),
  hardReload: (): Promise<void> => ipcRenderer.invoke("desktop:hard-reload"),
  clearCache: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("desktop:clear-cache"),
  openConfigFolder: (): Promise<void> =>
    ipcRenderer.invoke("desktop:open-config-folder"),
  openDevTools: (): Promise<void> =>
    ipcRenderer.invoke("desktop:open-devtools"),
  openExternal: (url: string): Promise<void> =>
    ipcRenderer.invoke("desktop:open-external", url),
  refreshScreenSources: (): Promise<DesktopCapturerSourceInfo[]> =>
    ipcRenderer.invoke("desktop:get-screen-sources"),
  submitScreenPickerResult: (result: ScreenPickerResult): Promise<void> =>
    ipcRenderer.invoke("desktop:screen-picker-result", result),
  onWindowStateChange: (
    callback: (state: DesktopWindowState) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      state: DesktopWindowState,
    ) => {
      callback(state);
    };
    ipcRenderer.on("desktop:window-state", listener);
    return () => {
      ipcRenderer.removeListener("desktop:window-state", listener);
    };
  },
  onSettingsChange: (
    callback: (settings: DesktopSettingsSnapshot) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      settings: DesktopSettingsSnapshot,
    ) => {
      callback(settings);
    };
    ipcRenderer.on("desktop:settings-changed", listener);
    return () => {
      ipcRenderer.removeListener("desktop:settings-changed", listener);
    };
  },
  onDeepLink: (callback: (route: string) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, route: string) => {
      callback(route);
    };
    ipcRenderer.on("desktop:deep-link", listener);
    return () => {
      ipcRenderer.removeListener("desktop:deep-link", listener);
    };
  },
  onScreenPickerRequest: (
    callback: (request: ScreenPickerRequest) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      request: ScreenPickerRequest,
    ) => {
      callback(request);
    };
    ipcRenderer.on("desktop:open-screen-picker", listener);
    return () => {
      ipcRenderer.removeListener("desktop:open-screen-picker", listener);
    };
  },
};

contextBridge.exposeInMainWorld("electronAPI", electronAPI);
