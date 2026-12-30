import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  app,
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  Menu,
  session,
  shell,
  webContents as electronWebContents,
  type DesktopCapturerSource,
  type MenuItemConstructorOptions,
  type Streams,
} from "electron";
import { startStaticServer, type StaticServerHandle } from "./staticServer";
import { DesktopStore, normalizeServerUrl } from "./store";
import type {
  DesktopCapturerSourceInfo,
  DesktopWindowState,
  ScreenPickerRequest,
  ScreenPickerResult,
} from "./types";

const ALLOWED_PERMISSIONS = new Set([
  "media",
  "display-capture",
  "fullscreen",
  "clipboard-read",
  "clipboard-sanitized-write",
  "mediaKeySystem",
  "notifications",
  "pointerLock",
]);

const AUTH_POPUP_HOSTS = [
  "firebaseapp.com",
  "accounts.google.com",
  "facebook.com",
  "discord.com",
];

interface PendingScreenRequest {
  webContentsId: number;
  sources: DesktopCapturerSource[];
  callback: (streams: Streams) => void;
}

let store: DesktopStore;
let staticServer: StaticServerHandle | null = null;
let rendererOrigin = "";
let mainWindow: BrowserWindow | null = null;
let pendingInitialDeepLink: string | null = null;
let sessionConfigured = false;
const pendingScreenRequests = new Map<string, PendingScreenRequest>();

if (process.platform === "win32") {
  app.setAppUserModelId("com.catwatchparty.desktop");
}

function registerProtocol(): void {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient("watchparty", process.execPath, [
        path.resolve(process.argv[1]),
      ]);
    }
  } else {
    app.setAsDefaultProtocolClient("watchparty");
  }
}

function parseDeepLinkRoute(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "watchparty:") {
      return null;
    }
    const hostPart = parsed.hostname ? `/${parsed.hostname}` : "";
    const pathPart = parsed.pathname || "";
    const combined = `${hostPart}${pathPart}`.replace(/\/{2,}/g, "/");
    if (!combined || combined === "/") {
      return "/";
    }
    const normalized = combined.startsWith("/") ? combined : `/${combined}`;
    return `${normalized}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

function findDeepLinkArg(argv: string[]): string | null {
  for (const arg of argv) {
    if (arg.startsWith("watchparty://")) {
      return parseDeepLinkRoute(arg);
    }
  }
  return null;
}

function resolveAppIcon(): string | undefined {
  const candidates = [
    path.join(app.getAppPath(), "public", "favicon.ico"),
    path.join(app.getAppPath(), "build", "favicon.ico"),
    path.join(__dirname, "..", "public", "favicon.ico"),
    path.join(__dirname, "..", "build", "favicon.ico"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function resolveBuildDir(): string {
  const candidates = [
    path.join(app.getAppPath(), "build"),
    path.join(__dirname, "..", "build"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "index.html"))) {
      return candidate;
    }
  }
  return candidates[0];
}

function isTrustedOrigin(originOrUrl?: string | null): boolean {
  if (!originOrUrl) {
    return false;
  }
  try {
    const parsed = new URL(originOrUrl);
    if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
      return true;
    }
    if (rendererOrigin && parsed.origin === rendererOrigin) {
      return true;
    }
    const configured = normalizeServerUrl(store.getServerUrl());
    if (configured && parsed.origin === new URL(configured).origin) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isSameOriginAppRoute(urlString: string): string | null {
  if (!rendererOrigin) {
    return null;
  }
  try {
    const parsed = new URL(urlString);
    if (parsed.origin !== rendererOrigin) {
      return null;
    }
    if (
      parsed.pathname.startsWith("/watch/") ||
      parsed.pathname.startsWith("/r/") ||
      parsed.pathname === "/create"
    ) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return null;
  } catch {
    return null;
  }
}

function isAuthPopupUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return AUTH_POPUP_HOSTS.some((domain) => {
      if (host !== domain && !host.endsWith(`.${domain}`)) {
        return false;
      }
      if (domain === "discord.com") {
        return parsed.pathname.startsWith("/api/oauth2");
      }
      return true;
    });
  } catch {
    return false;
  }
}

function getWindowState(win: BrowserWindow): DesktopWindowState {
  const wc = win.webContents;
  const navHistory = wc.navigationHistory;
  return {
    isMaximized: win.isMaximized(),
    isFullScreen: win.isFullScreen(),
    isAlwaysOnTop: win.isAlwaysOnTop(),
    canGoBack: navHistory ? navHistory.canGoBack() : false,
    canGoForward: navHistory ? navHistory.canGoForward() : false,
  };
}

function sendWindowState(win: BrowserWindow): void {
  if (!win.isDestroyed()) {
    win.webContents.send("desktop:window-state", getWindowState(win));
  }
}

function serializeSources(
  sources: DesktopCapturerSource[],
): DesktopCapturerSourceInfo[] {
  return sources.map((source) => {
    const kind: "screen" | "window" = source.id.startsWith("screen:")
      ? "screen"
      : "window";
    const appIconDataUrl =
      source.appIcon && !source.appIcon.isEmpty()
        ? source.appIcon.toDataURL()
        : undefined;
    return {
      id: source.id,
      name: source.name || (kind === "screen" ? "Display" : "Window"),
      displayId: source.display_id,
      kind,
      thumbnailDataUrl: source.thumbnail.toDataURL(),
      appIconDataUrl,
    };
  });
}

async function captureDesktopSources(): Promise<DesktopCapturerSource[]> {
  return desktopCapturer.getSources({
    types: ["screen", "window"],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowIcons: true,
  });
}

function cancelPendingRequestsForWebContents(webContentsId: number): void {
  for (const [requestId, pending] of pendingScreenRequests.entries()) {
    if (pending.webContentsId === webContentsId) {
      pendingScreenRequests.delete(requestId);
      try {
        pending.callback({});
      } catch {
        // Ignore if callback already settled
      }
    }
  }
}

function configureSession(): void {
  if (sessionConfigured) {
    return;
  }
  sessionConfigured = true;
  const defaultSession = session.defaultSession;

  defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      const origin = details.requestingUrl || webContents.getURL();
      if (ALLOWED_PERMISSIONS.has(permission) && isTrustedOrigin(origin)) {
        callback(true);
        return;
      }
      callback(false);
    },
  );

  defaultSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin) => {
      const origin = requestingOrigin || webContents?.getURL() || "";
      return ALLOWED_PERMISSIONS.has(permission) && isTrustedOrigin(origin);
    },
  );

  defaultSession.webRequest.onBeforeSendHeaders(
    {
      urls: ["*://*.youtube.com/*", "*://*.youtube-nocookie.com/*"],
    },
    (details, callback) => {
      const headers = { ...details.requestHeaders };
      const existingReferer = headers.Referer || headers.referer || "";
      const needsReferer =
        !existingReferer ||
        existingReferer.startsWith("http://127.0.0.1") ||
        existingReferer.startsWith("http://localhost");
      if (needsReferer) {
        let referer = "https://www.watchparty.me/";
        const configured = normalizeServerUrl(store.getServerUrl());
        if (configured && configured.startsWith("https://")) {
          referer = `${new URL(configured).origin}/`;
        } else if (
          rendererOrigin &&
          rendererOrigin.startsWith("https://")
        ) {
          referer = `${rendererOrigin}/`;
        }
        delete headers.referer;
        headers.Referer = referer;
      }
      callback({ requestHeaders: headers });
    },
  );

  defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    let targetWindow: BrowserWindow | null = null;
    if (request.frame) {
      const senderWc = electronWebContents.fromFrame(request.frame);
      if (senderWc) {
        targetWindow = BrowserWindow.fromWebContents(senderWc);
      }
    }
    if (!targetWindow || targetWindow.isDestroyed()) {
      const focused = BrowserWindow.getFocusedWindow();
      targetWindow =
        focused && !focused.isDestroyed() ? focused : mainWindow;
    }
    if (!targetWindow || targetWindow.isDestroyed()) {
      callback({});
      return;
    }

    try {
      const sources = await captureDesktopSources();
      if (sources.length === 0) {
        callback({});
        return;
      }
      const requestId = crypto.randomUUID();
      pendingScreenRequests.set(requestId, {
        webContentsId: targetWindow.webContents.id,
        sources,
        callback,
      });
      const payload: ScreenPickerRequest = {
        requestId,
        sources: serializeSources(sources),
        audioRequested: Boolean(request.audioRequested),
      };
      targetWindow.webContents.send("desktop:open-screen-picker", payload);
    } catch {
      callback({});
    }
  });
}

function handleDeepLink(route: string): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
    mainWindow.webContents.send("desktop:deep-link", route);
  } else {
    pendingInitialDeepLink = route;
  }
}

function createAppWindow(
  initialRoute = "/",
  options: { isPrimary?: boolean } = {},
): BrowserWindow {
  const isPrimary = Boolean(options.isPrimary);
  const safeBounds = store.getSafeWindowBounds();
  const icon = resolveAppIcon();

  const win = new BrowserWindow({
    x: isPrimary ? safeBounds.x : undefined,
    y: isPrimary ? safeBounds.y : undefined,
    width: safeBounds.width,
    height: safeBounds.height,
    minWidth: 900,
    minHeight: 600,
    frame: false,
    backgroundColor: "#222222",
    show: false,
    autoHideMenuBar: true,
    icon,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  if (isPrimary) {
    mainWindow = win;
    win.setAlwaysOnTop(store.getAlwaysOnTop());
    if (safeBounds.isMaximized) {
      win.maximize();
    }
  }

  let boundsTimer: NodeJS.Timeout | null = null;
  const scheduleSaveBounds = () => {
    if (!isPrimary || win.isDestroyed() || win.isFullScreen()) {
      return;
    }
    if (boundsTimer) {
      clearTimeout(boundsTimer);
    }
    boundsTimer = setTimeout(() => {
      if (win.isDestroyed() || win.isFullScreen()) {
        return;
      }
      const isMaximized = win.isMaximized();
      const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
      store.setWindowBounds({ ...bounds, isMaximized });
    }, 300);
  };

  win.on("resize", scheduleSaveBounds);
  win.on("move", scheduleSaveBounds);
  win.on("maximize", () => {
    scheduleSaveBounds();
    sendWindowState(win);
  });
  win.on("unmaximize", () => {
    scheduleSaveBounds();
    sendWindowState(win);
  });
  win.on("enter-full-screen", () => sendWindowState(win));
  win.on("leave-full-screen", () => sendWindowState(win));
  win.on("enter-html-full-screen", () => sendWindowState(win));
  win.on("leave-html-full-screen", () => sendWindowState(win));
  win.on("always-on-top-changed", () => sendWindowState(win));

  win.on("close", () => {
    if (boundsTimer) {
      clearTimeout(boundsTimer);
      boundsTimer = null;
    }
    if (isPrimary && !win.isFullScreen()) {
      const isMaximized = win.isMaximized();
      const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
      store.setWindowBounds({ ...bounds, isMaximized });
    }
    cancelPendingRequestsForWebContents(win.webContents.id);
  });

  win.on("closed", () => {
    cancelPendingRequestsForWebContents(win.webContents.id);
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  win.once("ready-to-show", () => {
    win.show();
    sendWindowState(win);
  });

  const wc = win.webContents;
  wc.on("did-navigate", () => sendWindowState(win));
  wc.on("did-navigate-in-page", () => sendWindowState(win));
  wc.on("did-start-navigation", (event) => {
    if (event.isMainFrame && !event.isSameDocument) {
      cancelPendingRequestsForWebContents(wc.id);
    }
  });

  wc.setWindowOpenHandler(({ url }) => {
    const appRoute = isSameOriginAppRoute(url);
    if (appRoute) {
      createAppWindow(appRoute, { isPrimary: false });
      return { action: "deny" };
    }
    if (isAuthPopupUrl(url)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          backgroundColor: "#222222",
          width: 500,
          height: 760,
        },
      };
    }
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        void shell.openExternal(url);
      }
    } catch {
      // Ignore invalid URLs
    }
    return { action: "deny" };
  });

  wc.on("context-menu", (_event, params) => {
    const template: MenuItemConstructorOptions[] = [];
    if (params.isEditable) {
      template.push(
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { type: "separator" },
        { role: "selectAll" },
      );
    } else if (params.selectionText.trim()) {
      template.push({ role: "copy" });
    }
    if (store.getDeveloperMode()) {
      if (template.length > 0) {
        template.push({ type: "separator" });
      }
      template.push(
        { role: "reload" },
        {
          label: "Inspect Element",
          click: () => wc.inspectElement(params.x, params.y),
        },
      );
    }
    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup({ window: win });
    }
  });

  wc.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") {
      return;
    }
    if (input.key === "F11") {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
      return;
    }
    if (input.alt && input.key === "ArrowLeft") {
      if (wc.navigationHistory?.canGoBack()) {
        event.preventDefault();
        wc.navigationHistory.goBack();
      }
      return;
    }
    if (input.alt && input.key === "ArrowRight") {
      if (wc.navigationHistory?.canGoForward()) {
        event.preventDefault();
        wc.navigationHistory.goForward();
      }
      return;
    }
    if (
      input.control &&
      input.shift &&
      input.key.toLowerCase() === "i"
    ) {
      event.preventDefault();
      if (!store.getDeveloperMode()) {
        return;
      }
      if (wc.isDevToolsOpened()) {
        wc.closeDevTools();
      } else {
        wc.openDevTools({ mode: "detach" });
      }
    }
  });

  const normalizedRoute = initialRoute.startsWith("/")
    ? initialRoute
    : `/${initialRoute}`;
  const targetUrl = `${rendererOrigin}${normalizedRoute}`;
  void win.loadURL(targetUrl);

  return win;
}

function broadcastSettings(): void {
  const snapshot = store.getSettingsSnapshot();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("desktop:settings-changed", snapshot);
    }
  }
}

function registerIpcHandlers(): void {
  ipcMain.on("desktop:get-initial-config-sync", (event) => {
    event.returnValue = store.getSettingsSnapshot();
  });

  ipcMain.on("desktop:get-server-url-sync", (event) => {
    event.returnValue = store.getServerUrl();
  });

  ipcMain.handle("desktop:get-settings", () => {
    return store.getSettingsSnapshot();
  });

  ipcMain.handle("desktop:set-developer-mode", (_event, enabled: boolean) => {
    const result = store.setDeveloperMode(Boolean(enabled));
    const settings = store.getSettingsSnapshot();
    broadcastSettings();
    return {
      ok: true,
      settings,
      needsReload: result.previousServerUrl !== result.nextServerUrl,
    };
  });

  ipcMain.handle("desktop:set-server-url", (_event, rawUrl: string) => {
    if (!store.getDeveloperMode()) {
      return {
        ok: false,
        error: "Enable Developer Mode to configure a custom server URL.",
      };
    }
    if (typeof rawUrl !== "string") {
      return { ok: false, error: "Invalid server URL." };
    }
    const updated = store.setServerUrl(rawUrl);
    if (!updated) {
      return {
        ok: false,
        error: "Server URL must start with http:// or https://",
      };
    }
    broadcastSettings();
    return { ok: true, serverUrl: updated };
  });

  ipcMain.handle("desktop:reset-server-url", () => {
    if (!store.getDeveloperMode()) {
      return {
        ok: false,
        error: "Enable Developer Mode to modify server settings.",
      };
    }
    const serverUrl = store.resetServerUrl();
    broadcastSettings();
    return { ok: true, serverUrl };
  });

  ipcMain.handle("desktop:get-window-state", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) {
      return {
        isMaximized: false,
        isFullScreen: false,
        isAlwaysOnTop: false,
        canGoBack: false,
        canGoForward: false,
      } satisfies DesktopWindowState;
    }
    return getWindowState(win);
  });

  ipcMain.handle("desktop:minimize", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  ipcMain.handle("desktop:toggle-maximize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) {
      return;
    }
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  });

  ipcMain.handle("desktop:close", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  ipcMain.handle("desktop:set-always-on-top", (event, flag: boolean) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const next = Boolean(flag);
    if (win && !win.isDestroyed()) {
      win.setAlwaysOnTop(next);
      if (win === mainWindow) {
        store.setAlwaysOnTop(next);
        broadcastSettings();
      }
      sendWindowState(win);
    }
    return next;
  });

  ipcMain.handle("desktop:reset-window-bounds", (event) => {
    const bounds = store.resetWindowBounds();
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      if (win.isFullScreen()) {
        win.setFullScreen(false);
      }
      if (win.isMaximized()) {
        win.unmaximize();
      }
      win.setSize(bounds.width, bounds.height);
      win.center();
      sendWindowState(win);
    }
  });

  ipcMain.handle("desktop:go-back", (event) => {
    const wc = event.sender;
    if (wc.navigationHistory?.canGoBack()) {
      wc.navigationHistory.goBack();
    }
  });

  ipcMain.handle("desktop:go-forward", (event) => {
    const wc = event.sender;
    if (wc.navigationHistory?.canGoForward()) {
      wc.navigationHistory.goForward();
    }
  });

  ipcMain.handle("desktop:reload", (event) => {
    event.sender.reload();
  });

  ipcMain.handle("desktop:hard-reload", (event) => {
    if (!store.getDeveloperMode()) {
      return;
    }
    event.sender.reloadIgnoringCache();
  });

  ipcMain.handle("desktop:clear-cache", async () => {
    if (!store.getDeveloperMode()) {
      return { ok: false, error: "Developer Mode is disabled." };
    }
    await session.defaultSession.clearCache();
    return { ok: true };
  });

  ipcMain.handle("desktop:open-config-folder", () => {
    if (!store.getDeveloperMode()) {
      return;
    }
    shell.showItemInFolder(store.getConfigPath());
  });

  ipcMain.handle("desktop:open-devtools", (event) => {
    if (!store.getDeveloperMode()) {
      return;
    }
    const wc = event.sender;
    if (wc.isDevToolsOpened()) {
      wc.closeDevTools();
    } else {
      wc.openDevTools({ mode: "detach" });
    }
  });

  ipcMain.handle("desktop:open-external", async (_event, rawUrl: string) => {
    if (typeof rawUrl !== "string") {
      return;
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        await shell.openExternal(parsed.toString());
      }
    } catch {
      // Ignore invalid URL
    }
  });

  ipcMain.handle("desktop:get-screen-sources", async (event) => {
    try {
      const sources = await captureDesktopSources();
      for (const pending of pendingScreenRequests.values()) {
        if (pending.webContentsId === event.sender.id) {
          pending.sources = sources;
        }
      }
      return serializeSources(sources);
    } catch {
      return [];
    }
  });

  ipcMain.handle(
    "desktop:screen-picker-result",
    (_event, result: ScreenPickerResult) => {
      if (!result || typeof result.requestId !== "string") {
        return;
      }
      const pending = pendingScreenRequests.get(result.requestId);
      if (!pending) {
        return;
      }
      pendingScreenRequests.delete(result.requestId);
      if (!result.sourceId) {
        pending.callback({});
        return;
      }
      const selected = pending.sources.find((s) => s.id === result.sourceId);
      if (!selected) {
        pending.callback({});
        return;
      }
      const streams: Streams = { video: selected };
      if (result.includeAudio && process.platform === "win32") {
        streams.audio = "loopback";
      }
      pending.callback(streams);
    },
  );
}

async function resolveRendererOrigin(): Promise<string> {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    const normalized = normalizeServerUrl(devUrl);
    if (normalized) {
      return normalized;
    }
  }
  const buildDir = resolveBuildDir();
  staticServer = await startStaticServer(buildDir, 45780);
  return staticServer.url;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  pendingInitialDeepLink = findDeepLinkArg(process.argv);

  app.on("second-instance", (_event, argv) => {
    const route = findDeepLinkArg(argv);
    if (route) {
      handleDeepLink(route);
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.focus();
    }
  });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    const route = parseDeepLinkRoute(url);
    if (route) {
      handleDeepLink(route);
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    registerProtocol();
    store = new DesktopStore();
    rendererOrigin = await resolveRendererOrigin();
    configureSession();
    registerIpcHandlers();
    createAppWindow(pendingInitialDeepLink || "/", { isPrimary: true });
    pendingInitialDeepLink = null;
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 && rendererOrigin) {
      createAppWindow("/", { isPrimary: true });
    }
  });

  app.on("will-quit", () => {
    if (staticServer) {
      void staticServer.close();
      staticServer = null;
    }
  });
}
