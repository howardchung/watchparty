import React, { useEffect, useMemo, useState } from "react";
import {
  Alert,
  Button,
  Checkbox,
  Group,
  Modal,
  Stack,
  Text,
  TextInput,
} from "@mantine/core";
import { IconDoorEnter, IconLink, IconX } from "@tabler/icons-react";
import { serverPath } from "../../utils/utils";
import { isDeveloperModeSync, parseRoomTarget } from "../../utils/desktop";

interface JoinRoomModalProps {
  opened: boolean;
  onClose: () => void;
}

export const JoinRoomModal = ({ opened, onClose }: JoinRoomModalProps) => {
  const [input, setInput] = useState("");
  const [developerMode, setDeveloperMode] = useState(isDeveloperModeSync);
  const [switchServer, setSwitchServer] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const api = window.electronAPI;
    if (!api) {
      return;
    }
    return api.onSettingsChange((settings) => {
      setDeveloperMode(settings.developerMode);
    });
  }, []);

  useEffect(() => {
    if (opened) {
      setError("");
      setSwitchServer(true);
    }
  }, [opened]);

  const parsed = useMemo(() => parseRoomTarget(input), [input]);
  const currentOrigin = useMemo(() => {
    try {
      return new URL(serverPath).origin;
    } catch {
      return "";
    }
  }, []);
  const hasDifferentServer = Boolean(
    developerMode &&
      parsed?.serverOrigin &&
      currentOrigin &&
      parsed.serverOrigin !== currentOrigin,
  );

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!parsed) {
      setError("Enter a valid WatchParty room link, /watch/... path, or room ID.");
      return;
    }
    if (developerMode && hasDifferentServer && switchServer && parsed.serverOrigin) {
      const api = window.electronAPI;
      if (api) {
        const res = await api.setServerUrl(parsed.serverOrigin);
        if (!res.ok) {
          setError(res.error || "Failed to switch server.");
          return;
        }
      }
    }
    onClose();
    setInput("");
    window.location.assign(parsed.route);
  };

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      centered
      size="md"
      radius="md"
      title={
        <Group gap="xs">
          <IconDoorEnter size={18} color="#2185d0" />
          <Text fw={700} size="md">
            Join a Room
          </Text>
        </Group>
      }
    >
      <form onSubmit={handleJoin}>
        <Stack gap="sm">
          <TextInput
            data-autofocus
            label="Room link or ID"
            description="Paste a WatchParty URL, watchparty:// link, /r/vanity, or room ID"
            placeholder="https://www.watchparty.me/watch/..."
            leftSection={<IconLink size={16} />}
            value={input}
            onChange={(e) => {
              setInput(e.currentTarget.value);
              setError("");
            }}
          />

          {hasDifferentServer && parsed?.serverOrigin && (
            <Checkbox
              checked={switchServer}
              onChange={(e) => setSwitchServer(e.currentTarget.checked)}
              label={`Switch server to ${parsed.serverOrigin} and join`}
            />
          )}

          {error && (
            <Alert color="red" icon={<IconX size={16} />} py="xs">
              {error}
            </Alert>
          )}

          <Group justify="flex-end" gap="xs" mt="xs">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!input.trim()}>
              Join Room
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
};
