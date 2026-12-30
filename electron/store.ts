import fs from "node:fs";
import path from "node:path";
import { app, screen } from "electron";
import type {
  DesktopConfig,
  DesktopSettingsSnapshot,
  WindowBounds,
} from "./types";

export const DEFAULT_SERVER_URL = "https://www.watchparty.me";
const DEFAULT_WIDTH = 1366;
const DEFAULT_HEIGHT = 840;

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

export function getDefaultServerUrl(): string {
  return DEFAULT_SERVER_URL;
}

function getDefaultConfig(): DesktopConfig {
  return {
    developerMode: false,
    customServerUrl: "",
    windowBounds: {
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      isMaximized: false,
    },
    alwaysOnTop: false,
  };
}

export class DesktopStore {
  private readonly filePath: string;
  private config: DesktopConfig;

  constructor() {
    this.filePath = path.join(app.getPath("userData"), "desktop-config.json");
    this.config = this.load();
  }

  private load(): DesktopConfig {
    const defaults = getDefaultConfig();
    try {
      if (!fs.existsSync(this.filePath)) {
        return defaults;
      }
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<DesktopConfig>;
      const developerMode = Boolean(parsed.developerMode);
      const rawCustom =
        typeof parsed.customServerUrl === "string"
          ? normalizeServerUrl(parsed.customServerUrl)
          : null;
      const customServerUrl =
        rawCustom && rawCustom !== DEFAULT_SERVER_URL ? rawCustom : "";
      const bounds = parsed.windowBounds;
      const windowBounds: WindowBounds = {
        width:
          typeof bounds?.width === "number" && bounds.width >= 900
            ? Math.round(bounds.width)
            : defaults.windowBounds.width,
        height:
          typeof bounds?.height === "number" && bounds.height >= 600
            ? Math.round(bounds.height)
            : defaults.windowBounds.height,
        x: typeof bounds?.x === "number" ? Math.round(bounds.x) : undefined,
        y: typeof bounds?.y === "number" ? Math.round(bounds.y) : undefined,
        isMaximized: Boolean(bounds?.isMaximized),
      };
      return {
        developerMode,
        customServerUrl,
        windowBounds,
        alwaysOnTop: Boolean(parsed.alwaysOnTop),
      };
    } catch {
      return defaults;
    }
  }

  private save(): void {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmpPath = `${this.filePath}.tmp`;
      const data = JSON.stringify(this.config, null, 2);
      fs.writeFileSync(tmpPath, data, "utf8");
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      try {
        fs.writeFileSync(
          this.filePath,
          JSON.stringify(this.config, null, 2),
          "utf8",
        );
      } catch {
        // Ignore persistence failures on read-only paths
      }
    }
  }

  getConfig(): DesktopConfig {
    return this.config;
  }

  getConfigPath(): string {
    return this.filePath;
  }

  getDeveloperMode(): boolean {
    return this.config.developerMode;
  }

  setDeveloperMode(enabled: boolean): {
    previousServerUrl: string;
    nextServerUrl: string;
    developerMode: boolean;
  } {
    const previousServerUrl = this.getServerUrl();
    this.config.developerMode = Boolean(enabled);
    this.save();
    return {
      previousServerUrl,
      nextServerUrl: this.getServerUrl(),
      developerMode: this.config.developerMode,
    };
  }

  getCustomServerUrl(): string {
    return this.config.customServerUrl;
  }

  getServerUrl(): string {
    if (!this.config.developerMode) {
      return DEFAULT_SERVER_URL;
    }
    const envUrl = process.env.WATCHPARTY_SERVER_URL
      ? normalizeServerUrl(process.env.WATCHPARTY_SERVER_URL)
      : null;
    return this.config.customServerUrl || envUrl || DEFAULT_SERVER_URL;
  }

  setServerUrl(input: string): string | null {
    const normalized = normalizeServerUrl(input);
    if (!normalized) {
      return null;
    }
    this.config.customServerUrl =
      normalized === DEFAULT_SERVER_URL ? "" : normalized;
    this.save();
    return this.getServerUrl();
  }

  resetServerUrl(): string {
    this.config.customServerUrl = "";
    this.save();
    return DEFAULT_SERVER_URL;
  }

  getAlwaysOnTop(): boolean {
    return this.config.alwaysOnTop;
  }

  setAlwaysOnTop(flag: boolean): void {
    this.config.alwaysOnTop = Boolean(flag);
    this.save();
  }

  setWindowBounds(bounds: WindowBounds): void {
    this.config.windowBounds = {
      width: Math.max(900, Math.round(bounds.width)),
      height: Math.max(600, Math.round(bounds.height)),
      x: typeof bounds.x === "number" ? Math.round(bounds.x) : undefined,
      y: typeof bounds.y === "number" ? Math.round(bounds.y) : undefined,
      isMaximized: Boolean(bounds.isMaximized),
    };
    this.save();
  }

  resetWindowBounds(): WindowBounds {
    const defaults: WindowBounds = {
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      isMaximized: false,
    };
    this.config.windowBounds = defaults;
    this.save();
    return defaults;
  }

  getSettingsSnapshot(): DesktopSettingsSnapshot {
    return {
      serverUrl: this.getServerUrl(),
      defaultServerUrl: DEFAULT_SERVER_URL,
      customServerUrl: this.config.customServerUrl,
      developerMode: this.config.developerMode,
      alwaysOnTop: this.config.alwaysOnTop,
      appVersion: app.getVersion(),
      platform: process.platform,
      configPath: this.filePath,
    };
  }

  getSafeWindowBounds(): WindowBounds {
    const saved = this.config.windowBounds;
    const width = Math.max(900, saved.width || DEFAULT_WIDTH);
    const height = Math.max(600, saved.height || DEFAULT_HEIGHT);

    if (typeof saved.x !== "number" || typeof saved.y !== "number") {
      return { width, height, isMaximized: Boolean(saved.isMaximized) };
    }

    const displays = screen.getAllDisplays();
    const isVisibleOnDisplay = displays.some((display) => {
      const { x, y, width: dw, height: dh } = display.workArea;
      const overlapX = Math.max(
        0,
        Math.min(saved.x! + width, x + dw) - Math.max(saved.x!, x),
      );
      const overlapY = Math.max(
        0,
        Math.min(saved.y! + height, y + dh) - Math.max(saved.y!, y),
      );
      return overlapX >= 100 && overlapY >= 100;
    });

    if (!isVisibleOnDisplay) {
      return { width, height, isMaximized: Boolean(saved.isMaximized) };
    }

    return {
      x: saved.x,
      y: saved.y,
      width,
      height,
      isMaximized: Boolean(saved.isMaximized),
    };
  }
}
