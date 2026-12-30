import React, { useEffect, useMemo, useState } from "react";
import {
  ActionIcon,
  Badge,
  Button,
  Group,
  Modal,
  ScrollArea,
  SimpleGrid,
  Switch,
  Tabs,
  Text,
  Tooltip,
} from "@mantine/core";
import {
  IconAppWindow,
  IconDeviceDesktop,
  IconRefresh,
  IconScreenShare,
} from "@tabler/icons-react";
import type {
  DesktopCapturerSourceInfo,
  ScreenPickerRequest,
} from "../../utils/desktop";
import styles from "./ScreenPickerModal.module.css";

export const ScreenPickerModal = () => {
  const [requestId, setRequestId] = useState<string | null>(null);
  const [sources, setSources] = useState<DesktopCapturerSourceInfo[]>([]);
  const [activeTab, setActiveTab] = useState<string>("screen");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [includeAudio, setIncludeAudio] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    const api = window.electronAPI;
    if (!api) {
      return;
    }
    const unsubscribe = api.onScreenPickerRequest(
      (req: ScreenPickerRequest) => {
        setRequestId(req.requestId);
        setSources(req.sources);
        const firstScreen = req.sources.find((s) => s.kind === "screen");
        const firstWindow = req.sources.find((s) => s.kind === "window");
        if (firstScreen) {
          setActiveTab("screen");
          setSelectedId(firstScreen.id);
          setIncludeAudio(true);
        } else if (firstWindow) {
          setActiveTab("window");
          setSelectedId(firstWindow.id);
          setIncludeAudio(false);
        } else {
          setActiveTab("screen");
          setSelectedId(null);
          setIncludeAudio(Boolean(req.audioRequested));
        }
      },
    );
    return unsubscribe;
  }, []);

  const screens = useMemo(
    () => sources.filter((s) => s.kind === "screen"),
    [sources],
  );
  const windows = useMemo(
    () => sources.filter((s) => s.kind === "window"),
    [sources],
  );

  const visibleSources = activeTab === "screen" ? screens : windows;

  const handleTabChange = (value: string | null) => {
    const nextTab = value || "screen";
    setActiveTab(nextTab);
    const list = nextTab === "screen" ? screens : windows;
    if (!list.some((s) => s.id === selectedId)) {
      setSelectedId(list[0]?.id ?? null);
    }
    setIncludeAudio(nextTab === "screen");
  };

  const handleRefresh = async () => {
    const api = window.electronAPI;
    if (!api) {
      return;
    }
    setRefreshing(true);
    try {
      const next = await api.refreshScreenSources();
      setSources(next);
      if (selectedId && !next.some((s) => s.id === selectedId)) {
        const fallback =
          next.find((s) => s.kind === activeTab) ?? next[0] ?? null;
        setSelectedId(fallback?.id ?? null);
      }
    } finally {
      setRefreshing(false);
    }
  };

  const handleCancel = () => {
    if (requestId && window.electronAPI) {
      void window.electronAPI.submitScreenPickerResult({
        requestId,
        sourceId: null,
        includeAudio: false,
      });
    }
    setRequestId(null);
  };

  const handleConfirm = () => {
    if (!requestId || !selectedId || !window.electronAPI) {
      return;
    }
    void window.electronAPI.submitScreenPickerResult({
      requestId,
      sourceId: selectedId,
      includeAudio,
    });
    setRequestId(null);
  };

  return (
    <Modal
      opened={Boolean(requestId)}
      onClose={handleCancel}
      centered
      size="xl"
      radius="md"
      title={
        <Group gap="xs">
          <IconScreenShare size={18} color="#2185d0" />
          <Text fw={700} size="md">
            Choose What to Share
          </Text>
          <Tooltip label="Refresh sources">
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              loading={refreshing}
              onClick={() => void handleRefresh()}
              aria-label="Refresh sources"
            >
              <IconRefresh size={15} />
            </ActionIcon>
          </Tooltip>
        </Group>
      }
    >
      <Tabs value={activeTab} onChange={handleTabChange}>
        <Tabs.List mb="md">
          <Tabs.Tab
            value="screen"
            leftSection={<IconDeviceDesktop size={15} />}
            rightSection={
              <Badge size="xs" variant="light">
                {screens.length}
              </Badge>
            }
          >
            Screens
          </Tabs.Tab>
          <Tabs.Tab
            value="window"
            leftSection={<IconAppWindow size={15} />}
            rightSection={
              <Badge size="xs" variant="light">
                {windows.length}
              </Badge>
            }
          >
            Windows
          </Tabs.Tab>
        </Tabs.List>

        <ScrollArea.Autosize mah={380} offsetScrollbars>
          {visibleSources.length === 0 ? (
            <Text size="sm" c="dimmed" ta="center" py="xl">
              No {activeTab === "screen" ? "displays" : "windows"} found.
            </Text>
          ) : (
            <SimpleGrid cols={{ base: 2, sm: 3 }} spacing="sm">
              {visibleSources.map((source) => {
                const isSelected = source.id === selectedId;
                return (
                  <button
                    key={source.id}
                    type="button"
                    className={`${styles.sourceCard} ${isSelected ? styles.sourceCardSelected : ""}`}
                    onClick={() => setSelectedId(source.id)}
                    onDoubleClick={() => {
                      setSelectedId(source.id);
                      if (requestId && window.electronAPI) {
                        void window.electronAPI.submitScreenPickerResult({
                          requestId,
                          sourceId: source.id,
                          includeAudio,
                        });
                        setRequestId(null);
                      }
                    }}
                  >
                    <div className={styles.thumbnailWrapper}>
                      <img
                        src={source.thumbnailDataUrl}
                        alt={source.name}
                        className={styles.thumbnail}
                      />
                    </div>
                    <div className={styles.sourceMeta}>
                      {source.appIconDataUrl && (
                        <img
                          src={source.appIconDataUrl}
                          alt=""
                          className={styles.appIcon}
                        />
                      )}
                      <span className={styles.sourceName} title={source.name}>
                        {source.name}
                      </span>
                    </div>
                  </button>
                );
              })}
            </SimpleGrid>
          )}
        </ScrollArea.Autosize>
      </Tabs>

      <div className={styles.footer}>
        <Switch
          checked={includeAudio}
          onChange={(e) => setIncludeAudio(e.currentTarget.checked)}
          label="Share system audio (Windows loopback)"
          size="sm"
        />
        <Group gap="xs">
          <Button variant="default" onClick={handleCancel}>
            Cancel
          </Button>
          <Button disabled={!selectedId} onClick={handleConfirm}>
            Share
          </Button>
        </Group>
      </div>
    </Modal>
  );
};
