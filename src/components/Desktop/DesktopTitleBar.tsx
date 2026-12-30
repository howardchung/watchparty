import React, { useCallback, useEffect, useState } from "react";
import { ActionIcon, Tooltip } from "@mantine/core";
import {
  IconArrowLeft,
  IconArrowRight,
  IconCopy,
  IconDoorEnter,
  IconHome,
  IconMinus,
  IconPin,
  IconPinnedFilled,
  IconRefresh,
  IconSettings,
  IconSquare,
  IconX,
} from "@tabler/icons-react";
import { serverPath } from "../../utils/utils";
import {
  isDeveloperModeSync,
  type DesktopWindowState,
} from "../../utils/desktop";
import styles from "./DesktopTitleBar.module.css";

interface DesktopTitleBarProps {
  onOpenJoinRoom: () => void;
  onOpenDesktopSettings: () => void;
}

type ServerStatus = "checking" | "ok" | "error";

function getServerLabel(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export const DesktopTitleBar = ({
  onOpenJoinRoom,
  onOpenDesktopSettings,
}: DesktopTitleBarProps) => {
  const api = window.electronAPI;
  const [developerMode, setDeveloperMode] = useState(isDeveloperModeSync);
  const [windowState, setWindowState] = useState<DesktopWindowState>({
    isMaximized: false,
    isFullScreen: false,
    isAlwaysOnTop: false,
    canGoBack: false,
    canGoForward: false,
  });
  const [htmlFullscreen, setHtmlFullscreen] = useState(
    Boolean(document.fullscreenElement),
  );
  const [serverStatus, setServerStatus] = useState<ServerStatus>("checking");

  const isHidden = windowState.isFullScreen || htmlFullscreen;

  useEffect(() => {
    document.documentElement.style.setProperty(
      "--desktop-titlebar-height",
      isHidden ? "0px" : "36px",
    );
    return () => {
      document.documentElement.style.setProperty(
        "--desktop-titlebar-height",
        "0px",
      );
    };
  }, [isHidden]);

  useEffect(() => {
    if (!api) {
      return;
    }
    let mounted = true;
    api.getWindowState().then((state) => {
      if (mounted) {
        setWindowState(state);
      }
    });
    const unsubscribe = api.onWindowStateChange((state) => {
      setWindowState(state);
    });
    const unsubscribeSettings = api.onSettingsChange((settings) => {
      setDeveloperMode(settings.developerMode);
    });
    const onFullscreenChange = () => {
      setHtmlFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      mounted = false;
      unsubscribe();
      unsubscribeSettings();
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, [api]);

  const checkServerHealth = useCallback(async () => {
    setServerStatus("checking");
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`${serverPath}/ping`, {
        signal: controller.signal,
        cache: "no-store",
      });
      setServerStatus(response.ok ? "ok" : "error");
    } catch {
      setServerStatus("error");
    } finally {
      window.clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    void checkServerHealth();
    const interval = window.setInterval(() => {
      void checkServerHealth();
    }, 30_000);
    return () => window.clearInterval(interval);
  }, [checkServerHealth]);

  if (!api || isHidden) {
    return null;
  }

  const statusClass =
    serverStatus === "ok"
      ? styles.statusOk
      : serverStatus === "checking"
        ? styles.statusChecking
        : styles.statusError;

  const statusTooltip =
    serverStatus === "ok"
      ? `Connected to ${serverPath}`
      : serverStatus === "checking"
        ? `Checking ${serverPath}...`
        : developerMode
          ? `Cannot reach ${serverPath} — click to configure`
          : `Cannot reach ${serverPath}`;

  return (
    <header className={styles.titleBar} role="banner">
      <div className={styles.leftSection}>
        <button
          type="button"
          className={`${styles.brandButton} ${styles.noDrag}`}
          onClick={() => window.location.assign("/")}
          title="WatchParty Home"
        >
          <img
            src="/logo192.png"
            alt="WatchParty"
            className={styles.brandLogo}
            draggable={false}
          />
          <span className={styles.brandText}>
            <span className={styles.brandWatch}>Watch</span>
            <span className={styles.brandParty}>Party</span>
          </span>
        </button>

        <div className={styles.divider} />

        <div className={styles.noDrag} style={{ display: "flex", gap: 2 }}>
          <Tooltip label="Back (Alt+Left)">
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              disabled={!windowState.canGoBack}
              onClick={() => api.goBack()}
              aria-label="Go back"
            >
              <IconArrowLeft size={15} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Forward (Alt+Right)">
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              disabled={!windowState.canGoForward}
              onClick={() => api.goForward()}
              aria-label="Go forward"
            >
              <IconArrowRight size={15} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Home">
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              onClick={() => window.location.assign("/")}
              aria-label="Home"
            >
              <IconHome size={15} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Reload">
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              onClick={() => api.reload()}
              aria-label="Reload"
            >
              <IconRefresh size={15} />
            </ActionIcon>
          </Tooltip>
        </div>
      </div>

      <div className={styles.centerSection}>
        <button
          type="button"
          className={`${styles.pillButton} ${styles.noDrag}`}
          onClick={onOpenJoinRoom}
          title="Join a room by link or ID (Ctrl+K)"
        >
          <IconDoorEnter size={14} color="#2185d0" />
          <span>Join Room</span>
          <span className={styles.shortcutHint}>Ctrl+K</span>
        </button>

        <Tooltip label={statusTooltip}>
          {developerMode ? (
            <button
              type="button"
              className={`${styles.pillButton} ${styles.noDrag}`}
              onClick={onOpenDesktopSettings}
            >
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  color: "#fd7e14",
                  letterSpacing: "0.04em",
                }}
              >
                DEV
              </span>
              <span className={`${styles.statusDot} ${statusClass}`} />
              <span className={styles.serverHost}>
                {getServerLabel(serverPath)}
              </span>
            </button>
          ) : (
            <div
              className={`${styles.pillButton} ${styles.noDrag}`}
              style={{ cursor: "default" }}
            >
              <span className={`${styles.statusDot} ${statusClass}`} />
              <span className={styles.serverHost}>
                {getServerLabel(serverPath)}
              </span>
            </div>
          )}
        </Tooltip>
      </div>

      <div className={`${styles.rightSection} ${styles.noDrag}`}>
        <Tooltip label="Desktop Settings (Ctrl+,)">
          <ActionIcon
            variant="subtle"
            size="sm"
            color="gray"
            onClick={onOpenDesktopSettings}
            aria-label="Desktop Settings"
          >
            <IconSettings size={15} />
          </ActionIcon>
        </Tooltip>
        <Tooltip
          label={
            windowState.isAlwaysOnTop
              ? "Unpin from top"
              : "Keep window always on top"
          }
        >
          <ActionIcon
            variant="subtle"
            size="sm"
            color={windowState.isAlwaysOnTop ? "blue" : "gray"}
            onClick={() => api.setAlwaysOnTop(!windowState.isAlwaysOnTop)}
            aria-label="Toggle always on top"
            style={{
              color: windowState.isAlwaysOnTop ? "#2185d0" : undefined,
            }}
          >
            {windowState.isAlwaysOnTop ? (
              <IconPinnedFilled size={15} />
            ) : (
              <IconPin size={15} />
            )}
          </ActionIcon>
        </Tooltip>

        <div className={styles.windowControls}>
          <button
            type="button"
            className={styles.captionButton}
            onClick={() => api.minimize()}
            aria-label="Minimize"
            title="Minimize"
          >
            <IconMinus size={14} />
          </button>
          <button
            type="button"
            className={styles.captionButton}
            onClick={() => api.toggleMaximize()}
            aria-label={windowState.isMaximized ? "Restore" : "Maximize"}
            title={windowState.isMaximized ? "Restore" : "Maximize"}
          >
            {windowState.isMaximized ? (
              <IconCopy size={12} style={{ transform: "scaleX(-1)" }} />
            ) : (
              <IconSquare size={12} />
            )}
          </button>
          <button
            type="button"
            className={`${styles.captionButton} ${styles.closeButton}`}
            onClick={() => api.close()}
            aria-label="Close"
            title="Close"
          >
            <IconX size={15} />
          </button>
        </div>
      </div>
    </header>
  );
};
