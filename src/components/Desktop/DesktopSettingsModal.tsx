import React, { useEffect, useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Group,
  Modal,
  Stack,
  Switch,
  Text,
  TextInput,
} from "@mantine/core";
import {
  IconBug,
  IconCheck,
  IconCode,
  IconDeviceDesktop,
  IconFolderOpen,
  IconRefresh,
  IconRotateClockwise,
  IconServer,
  IconSettings,
  IconTrash,
  IconX,
} from "@tabler/icons-react";
import { serverPath } from "../../utils/utils";
import {
  normalizeServerUrl,
  type DesktopSettingsSnapshot,
} from "../../utils/desktop";
import settingsStyles from "../Settings/Settings.module.css";

interface DesktopSettingsModalProps {
  opened: boolean;
  onClose: () => void;
}

const DEFAULT_PRESETS = [
  {
    label: "WatchParty.me (Default)",
    url: "https://www.watchparty.me",
    color: "blue",
  },
  {
    label: "Local Server",
    url: "http://localhost:8080",
    color: "green",
  },
];

export const DesktopSettingsModal = ({
  opened,
  onClose,
}: DesktopSettingsModalProps) => {
  const api = window.electronAPI;
  const [settings, setSettings] = useState<DesktopSettingsSnapshot | null>(
    () => api?.getInitialConfigSync?.() ?? null,
  );
  const [urlInput, setUrlInput] = useState(serverPath);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [togglingDev, setTogglingDev] = useState(false);
  const [cacheMessage, setCacheMessage] = useState("");
  const [error, setError] = useState("");
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  useEffect(() => {
    if (!api) {
      return;
    }
    const sync = (snapshot: DesktopSettingsSnapshot) => {
      setSettings(snapshot);
      setUrlInput(snapshot.serverUrl);
    };
    if (opened) {
      setError("");
      setTestResult(null);
      setCacheMessage("");
      void api.getSettings().then(sync);
    }
    const unsubscribe = api.onSettingsChange(sync);
    return unsubscribe;
  }, [api, opened]);

  if (!api || !settings) {
    return null;
  }

  const handleToggleAlwaysOnTop = async (checked: boolean) => {
    await api.setAlwaysOnTop(checked);
  };

  const handleToggleDeveloperMode = async (enabled: boolean) => {
    setTogglingDev(true);
    setError("");
    setTestResult(null);
    setCacheMessage("");
    try {
      const result = await api.setDeveloperMode(enabled);
      setSettings(result.settings);
      setUrlInput(result.settings.serverUrl);
      if (result.needsReload) {
        window.location.assign("/");
      }
    } finally {
      setTogglingDev(false);
    }
  };

  const handleTest = async (targetUrl?: string) => {
    const normalized = normalizeServerUrl(targetUrl ?? urlInput);
    if (!normalized) {
      setTestResult({
        ok: false,
        message: "Enter a valid http:// or https:// server URL.",
      });
      return;
    }
    setTesting(true);
    setTestResult(null);
    setError("");
    const start = performance.now();
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5000);
    try {
      const resp = await fetch(`${normalized}/ping`, {
        signal: controller.signal,
        cache: "no-store",
      });
      const elapsed = Math.round(performance.now() - start);
      if (resp.ok) {
        setTestResult({
          ok: true,
          message: `Connected (${elapsed} ms)`,
        });
      } else {
        setTestResult({
          ok: false,
          message: `Server responded with HTTP ${resp.status}`,
        });
      }
    } catch {
      setTestResult({
        ok: false,
        message: `Could not reach ${normalized}`,
      });
    } finally {
      window.clearTimeout(timer);
      setTesting(false);
    }
  };

  const handleSaveServerUrl = async () => {
    const normalized = normalizeServerUrl(urlInput);
    if (!normalized) {
      setError("Server URL must start with http:// or https://");
      return;
    }
    setSaving(true);
    setError("");
    const result = await api.setServerUrl(normalized);
    if (!result.ok) {
      setError(result.error || "Failed to save server URL.");
      setSaving(false);
      return;
    }
    window.location.assign("/");
  };

  const handleResetServerUrl = async () => {
    setSaving(true);
    setError("");
    const result = await api.resetServerUrl();
    if (!result.ok) {
      setError(result.error || "Failed to reset server URL.");
      setSaving(false);
      return;
    }
    window.location.assign("/");
  };

  const handleClearCache = async () => {
    setCacheMessage("");
    const result = await api.clearCache();
    if (result.ok) {
      setCacheMessage("Browser cache cleared.");
    } else {
      setError(result.error || "Failed to clear cache.");
    }
  };

  const isCustomServer = settings.serverUrl !== settings.defaultServerUrl;

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      centered
      size="lg"
      radius="md"
      title={
        <Group gap="xs">
          <IconSettings size={18} color="#2185d0" />
          <Text fw={700} size="md">
            Desktop Settings
          </Text>
        </Group>
      }
    >
      <Stack gap="md">
        <div>
          <div className={settingsStyles.sectionTitle}>
            <IconDeviceDesktop size={13} />
            <span>Desktop Client</span>
          </div>
          <div className={settingsStyles.sectionCard}>
            <div className={settingsStyles.row}>
              <div className={settingsStyles.rowInfo}>
                <Text size="sm" fw={500}>
                  Always on Top
                </Text>
                <Text size="xs" c="dimmed">
                  Keep the WatchParty window above other applications.
                </Text>
              </div>
              <Switch
                checked={settings.alwaysOnTop}
                onChange={(e) =>
                  void handleToggleAlwaysOnTop(e.currentTarget.checked)
                }
              />
            </div>

            <div className={`${settingsStyles.row} ${settingsStyles.rowDivider}`}>
              <div className={settingsStyles.rowInfo}>
                <Text size="sm" fw={500}>
                  Server
                </Text>
                <Text size="xs" c="dimmed" style={{ wordBreak: "break-all" }}>
                  {settings.serverUrl}
                </Text>
              </div>
              <Badge
                variant="light"
                color={isCustomServer ? "orange" : "green"}
              >
                {isCustomServer ? "Custom" : "Official"}
              </Badge>
            </div>

            <div className={`${settingsStyles.row} ${settingsStyles.rowDivider}`}>
              <div className={settingsStyles.rowInfo}>
                <Text size="sm" fw={500}>
                  Window Layout
                </Text>
                <Text size="xs" c="dimmed">
                  Reset window size to 1366×840 and re-center on screen.
                </Text>
              </div>
              <Button
                size="xs"
                variant="default"
                onClick={() => void api.resetWindowBounds()}
              >
                Reset
              </Button>
            </div>

            <div className={`${settingsStyles.row} ${settingsStyles.rowDivider}`}>
              <div className={settingsStyles.rowInfo}>
                <Text size="sm" fw={500}>
                  About
                </Text>
                <Text size="xs" c="dimmed">
                  WatchParty Desktop v{settings.appVersion} ({settings.platform})
                </Text>
              </div>
            </div>
          </div>
        </div>

        <div>
          <div className={settingsStyles.sectionTitle}>
            <IconCode size={13} />
            <span>Developer Mode</span>
          </div>
          <div className={settingsStyles.sectionCard}>
            <div className={settingsStyles.row}>
              <div className={settingsStyles.rowInfo}>
                <Group gap={6}>
                  <Text size="sm" fw={500}>
                    Enable Developer Mode
                  </Text>
                  {settings.developerMode && (
                    <Badge size="xs" color="orange" variant="light">
                      Active
                    </Badge>
                  )}
                </Group>
                <Text size="xs" c="dimmed">
                  Unlock custom server configuration, DevTools, and desktop
                  client diagnostics. Disabling reverts to{" "}
                  {settings.defaultServerUrl}.
                </Text>
              </div>
              <Switch
                color="orange"
                checked={settings.developerMode}
                disabled={togglingDev}
                onChange={(e) =>
                  void handleToggleDeveloperMode(e.currentTarget.checked)
                }
              />
            </div>
          </div>
        </div>

        {settings.developerMode && (
          <div>
            <div className={settingsStyles.sectionTitle}>
              <IconServer size={13} />
              <span>Developer Settings</span>
              <Badge size="xs" color="orange" variant="filled">
                DEV
              </Badge>
            </div>
            <div className={settingsStyles.sectionCard}>
              <Stack gap="sm">
                <TextInput
                  label="Custom Server URL"
                  description={`Defaults to ${settings.defaultServerUrl}`}
                  placeholder={settings.defaultServerUrl}
                  value={urlInput}
                  onChange={(e) => {
                    setUrlInput(e.currentTarget.value);
                    setTestResult(null);
                    setError("");
                  }}
                />
                <Group gap="xs">
                  {DEFAULT_PRESETS.map((preset) => (
                    <Button
                      key={preset.url}
                      size="xs"
                      variant="light"
                      color={preset.color}
                      onClick={() => {
                        setUrlInput(preset.url);
                        setTestResult(null);
                        setError("");
                        void handleTest(preset.url);
                      }}
                    >
                      {preset.label}
                    </Button>
                  ))}
                  <Button
                    size="xs"
                    variant="default"
                    loading={testing}
                    onClick={() => void handleTest()}
                    style={{ marginLeft: "auto" }}
                  >
                    Test Connection
                  </Button>
                </Group>

                {testResult && (
                  <Alert
                    color={testResult.ok ? "green" : "red"}
                    icon={
                      testResult.ok ? (
                        <IconCheck size={16} />
                      ) : (
                        <IconX size={16} />
                      )
                    }
                    py="xs"
                  >
                    {testResult.message}
                  </Alert>
                )}

                {error && (
                  <Alert color="red" icon={<IconX size={16} />} py="xs">
                    {error}
                  </Alert>
                )}

                <Group justify="flex-end" gap="xs">
                  <Button
                    size="xs"
                    variant="default"
                    disabled={saving || !isCustomServer}
                    leftSection={<IconRotateClockwise size={14} />}
                    onClick={() => void handleResetServerUrl()}
                  >
                    Reset to Default
                  </Button>
                  <Button
                    size="xs"
                    color="orange"
                    loading={saving}
                    onClick={() => void handleSaveServerUrl()}
                  >
                    Save &amp; Reconnect
                  </Button>
                </Group>
              </Stack>

              <div
                className={settingsStyles.inputBlock}
                style={{
                  borderTop: "1px solid var(--mantine-color-dark-5)",
                  marginTop: 12,
                  paddingTop: 12,
                }}
              >
                <Text size="xs" fw={600} c="dimmed" mb={8}>
                  Tools &amp; Diagnostics
                </Text>
                <Group gap="xs" wrap="wrap">
                  <Button
                    size="xs"
                    variant="default"
                    leftSection={<IconBug size={14} />}
                    onClick={() => void api.openDevTools()}
                  >
                    Toggle DevTools
                  </Button>
                  <Button
                    size="xs"
                    variant="default"
                    leftSection={<IconRefresh size={14} />}
                    onClick={() => void api.hardReload()}
                  >
                    Hard Reload
                  </Button>
                  <Button
                    size="xs"
                    variant="default"
                    leftSection={<IconTrash size={14} />}
                    onClick={() => void handleClearCache()}
                  >
                    Clear Cache
                  </Button>
                  <Button
                    size="xs"
                    variant="default"
                    leftSection={<IconFolderOpen size={14} />}
                    onClick={() => void api.openConfigFolder()}
                  >
                    Open Config Folder
                  </Button>
                </Group>
                {cacheMessage && (
                  <Text size="xs" c="green" mt={6}>
                    {cacheMessage}
                  </Text>
                )}
                <Text
                  size="xs"
                  c="dimmed"
                  mt={8}
                  style={{ fontFamily: "monospace", wordBreak: "break-all" }}
                >
                  {settings.configPath}
                </Text>
              </div>
            </div>
          </div>
        )}

        <div className={settingsStyles.footer} style={{ marginTop: 0 }}>
          <Text size="xs" c="dimmed">
            {settings.developerMode
              ? "Developer Mode enabled — Ctrl+Shift+I opens DevTools."
              : "Connected to official WatchParty server."}
          </Text>
          <Button variant="default" onClick={onClose}>
            Close
          </Button>
        </div>
      </Stack>
    </Modal>
  );
};
