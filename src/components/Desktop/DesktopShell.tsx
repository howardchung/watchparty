import React, { useEffect, useState } from "react";
import { isElectron, parseRoomTarget } from "../../utils/desktop";
import { DesktopSettingsModal } from "./DesktopSettingsModal";
import { DesktopTitleBar } from "./DesktopTitleBar";
import { JoinRoomModal } from "./JoinRoomModal";
import { ScreenPickerModal } from "./ScreenPickerModal";

export const DesktopShell = () => {
  const [joinOpen, setJoinOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const electron = isElectron();

  useEffect(() => {
    if (!electron) {
      return;
    }
    document.documentElement.classList.add("electron-app");

    const api = window.electronAPI;
    const unsubscribeDeepLink = api?.onDeepLink((route) => {
      const parsed = parseRoomTarget(route);
      if (parsed) {
        window.location.assign(parsed.route);
      } else if (route.startsWith("/")) {
        window.location.assign(route);
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        const key = e.key.toLowerCase();
        if (key === "k" || key === "j") {
          e.preventDefault();
          setJoinOpen((prev) => !prev);
        } else if (key === ",") {
          e.preventDefault();
          setSettingsOpen((prev) => !prev);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      document.documentElement.classList.remove("electron-app");
      unsubscribeDeepLink?.();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [electron]);

  if (!electron) {
    return null;
  }

  return (
    <>
      <DesktopTitleBar
        onOpenJoinRoom={() => setJoinOpen(true)}
        onOpenDesktopSettings={() => setSettingsOpen(true)}
      />
      <JoinRoomModal opened={joinOpen} onClose={() => setJoinOpen(false)} />
      <DesktopSettingsModal
        opened={settingsOpen}
        onClose={() => setSettingsOpen(false)}
      />
      <ScreenPickerModal />
    </>
  );
};
