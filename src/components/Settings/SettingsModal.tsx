import React, { useState, useCallback, useContext } from "react";
import {
  Button,
  Modal,
  Alert,
  ActionIcon,
  Popover,
  TextInput,
  Badge,
  Switch,
  Loader,
  Text,
  Stack,
  Group,
  Tooltip,
} from "@mantine/core";
import { getCurrentSettings, updateSettings } from "./LocalSettings";
import { serverPath } from "../../utils/utils";
import { PermanentRoomModal } from "../Modal/PermanentRoomModal";
import { Socket } from "socket.io-client";
import { HexColorPicker, HexColorInput } from "react-colorful";
import { MetadataContext } from "../../MetadataContext";
import {
  IconBell,
  IconCheck,
  IconCrown,
  IconDeviceFloppy,
  IconHelpCircle,
  IconInfoCircle,
  IconLock,
  IconSettings,
  IconTrash,
  IconX,
} from "@tabler/icons-react";
import styles from "./Settings.module.css";

const defaultRoomTitleColor = "#FFFFFF";
const roomTitleMaxCharLength = 50;
const roomDescriptionMaxCharLength = 120;

interface SettingsModalProps {
  modalOpen: boolean;
  setModalOpen: (open: boolean) => void;
  roomLock: string;
  setRoomLock: (lock: boolean) => Promise<void>;
  socket: Socket;
  roomId: string;
  owner: string | undefined;
  setOwner: (owner: string) => void;
  vanity: string | undefined;
  setVanity: (vanity: string) => void;
  inviteLink: string;
  password: string | undefined;
  setPassword: (password: string) => void;
  isChatDisabled: boolean;
  setIsChatDisabled: (disabled: boolean) => void;
  clearChat: () => void;
  roomTitle: string | undefined;
  setRoomTitle: (title: string) => void;
  roomDescription: string | undefined;
  setRoomDescription: (desc: string) => void;
  roomTitleColor: string | undefined;
  setRoomTitleColor: (color: string) => void;
  mediaPath: string | undefined;
  setMediaPath: (path: string) => void;
}

export const SettingsModal = ({
  modalOpen,
  setModalOpen,
  roomLock,
  setRoomLock,
  socket,
  owner,
  vanity,
  setVanity,
  inviteLink: roomLink,
  password,
  setPassword,
  isChatDisabled,
  setIsChatDisabled,
  clearChat,
  roomTitle,
  roomDescription,
  roomTitleColor,
  mediaPath,
  setMediaPath,
}: SettingsModalProps) => {
  const { user, isSubscriber } = useContext(MetadataContext);
  const [, setUpdateTS] = useState(0);
  const [permModalOpen, setPermModalOpen] = useState(false);
  const [validVanity, setValidVanity] = useState(true);
  const [validVanityLoading, setValidVanityLoading] = useState(false);
  const [adminSettingsChanged, setAdminSettingsChanged] = useState(false);
  const [roomTitleInput, setRoomTitleInput] = useState<string | undefined>(
    undefined,
  );
  const [roomDescriptionInput, setRoomDescriptionInput] = useState<
    string | undefined
  >(undefined);
  const [roomTitleColorInput, setRoomTitleColorInput] = useState<
    string | undefined
  >("");

  const setRoomState = useCallback(
    async (data: any) => {
      socket.emit("CMD:setRoomState", {
        ...data,
      });
    },
    [socket],
  );
  const setRoomOwner = useCallback(
    async (data: any) => {
      socket.emit("CMD:setRoomOwner", {
        ...data,
      });
    },
    [socket],
  );
  const checkValidVanity = useCallback(
    async (input: string) => {
      if (!input) {
        setValidVanity(true);
        return;
      }
      setValidVanity(false);
      setValidVanityLoading(true);
      const response = await fetch(serverPath + "/resolveRoom/" + input);
      const data = await response.json();
      setValidVanityLoading(false);
      if (
        data &&
        data.vanity &&
        data.vanity !== roomLink.split("/").slice(-1)[0]
      ) {
        // Already exists and doesn't match current room
        setValidVanity(false);
      } else {
        setValidVanity(true);
      }
    },
    [setValidVanity, roomLink],
  );

  const disableLocking =
    !Boolean(user) || Boolean(roomLock && roomLock !== user?.uid);
  const disableOwning = !Boolean(user) || Boolean(owner && owner !== user?.uid);
  const isOwner = Boolean(owner && owner === user?.uid);
  const activeTitleColor =
    roomTitleColorInput || roomTitleColor || defaultRoomTitleColor;

  return (
    <>
      {permModalOpen && (
        <PermanentRoomModal
          closeModal={() => setPermModalOpen(false)}
        ></PermanentRoomModal>
      )}
      <Modal
        opened={modalOpen}
        onClose={() => setModalOpen(false)}
        centered
        size="lg"
        radius="md"
        title={
          <Group gap="xs">
            <IconSettings size={18} />
            <Text fw={700} size="md">
              Settings
            </Text>
          </Group>
        }
      >
        <Stack gap="md">
          {/* Room Settings */}
          <div>
            <div className={styles.sectionTitle}>
              <IconLock size={13} />
              <span>Room Settings</span>
            </div>
            <div className={styles.sectionCard}>
              <ToggleSettingRow
                name="Lock Room"
                description="Only the person who locked the room can control the video."
                checked={Boolean(roomLock)}
                disabled={disableLocking && disableOwning}
                onChange={(e) => setRoomLock(Boolean(e.currentTarget.checked))}
                badge={!user ? "Requires login" : undefined}
              />
              <ToggleSettingRow
                withDivider
                name="Make Room Permanent"
                description="Prevent this room from expiring and unlock additional room features."
                helpIcon={
                  <Tooltip label="Learn about permanent rooms">
                    <ActionIcon
                      size="xs"
                      variant="subtle"
                      color="gray"
                      onClick={() => setPermModalOpen(true)}
                    >
                      <IconHelpCircle size={15} />
                    </ActionIcon>
                  </Tooltip>
                }
                checked={Boolean(owner)}
                disabled={disableOwning}
                onChange={(e) =>
                  setRoomOwner({ undo: !e.currentTarget.checked })
                }
                badge={!user ? "Requires login" : undefined}
              />
            </div>
          </div>

          {/* Local Settings */}
          <div>
            <div className={styles.sectionTitle}>
              <IconBell size={13} />
              <span>Local Settings</span>
            </div>
            <div className={styles.sectionCard}>
              <ToggleSettingRow
                name="Disable chat notification sound"
                description="Don't play a sound when a chat message is sent while you're on another tab."
                checked={Boolean(getCurrentSettings().disableChatSound)}
                disabled={false}
                onChange={(e) => {
                  updateSettings(
                    JSON.stringify({
                      ...getCurrentSettings(),
                      disableChatSound: e.currentTarget.checked,
                    }),
                  );
                  setUpdateTS(Date.now());
                }}
              />
            </div>
          </div>

          {/* Permanent Room Settings */}
          <div>
            <div className={styles.sectionTitle}>
              <IconCrown size={13} />
              <span>Permanent Room Settings</span>
            </div>
            {!owner && (
              <Alert
                color="yellow"
                variant="light"
                radius="md"
                icon={<IconInfoCircle size={16} />}
              >
                Make this room permanent above to unlock password protection,
                chat moderation, and custom room branding.
              </Alert>
            )}
            {owner && !isOwner && (
              <Alert
                color="yellow"
                variant="light"
                radius="md"
                icon={<IconInfoCircle size={16} />}
              >
                Only the room owner can change permanent room settings.
              </Alert>
            )}
            {isOwner && (
              <div className={styles.sectionCard}>
                <div className={styles.inputBlock}>
                  <TextInput
                    label="Room Password"
                    description="Users must know this password in order to join the room."
                    value={password ?? ""}
                    placeholder="Optional password"
                    onChange={(e) => {
                      setAdminSettingsChanged(true);
                      setPassword(e.target.value);
                    }}
                  />
                </div>

                <div className={`${styles.inputBlock} ${styles.rowDivider}`}>
                  <TextInput
                    label="Room Media Source"
                    description="Set a media source URL to replace the default examples."
                    placeholder="YouTube playlist or link to text list of URLs"
                    value={mediaPath ?? ""}
                    onChange={(e) => {
                      setAdminSettingsChanged(true);
                      setMediaPath(e.target.value);
                    }}
                  />
                </div>

                <ToggleSettingRow
                  withDivider
                  name="Disable Chat"
                  description="Prevent users from sending messages in chat."
                  checked={Boolean(isChatDisabled)}
                  disabled={false}
                  onChange={(e) => {
                    setAdminSettingsChanged(true);
                    setIsChatDisabled(Boolean(e.currentTarget.checked));
                  }}
                />

                <div className={`${styles.row} ${styles.rowDivider}`}>
                  <div className={styles.rowInfo}>
                    <Text size="sm" fw={500}>
                      Clear Chat
                    </Text>
                    <Text size="xs" c="dimmed">
                      Delete all existing chat messages in this room.
                    </Text>
                  </div>
                  <Button
                    color="red"
                    variant="light"
                    size="xs"
                    leftSection={<IconTrash size={14} />}
                    onClick={() => clearChat()}
                  >
                    Clear
                  </Button>
                </div>

                <div className={`${styles.inputBlock} ${styles.rowDivider}`}>
                  <div className={styles.inputHeader}>
                    <Text size="sm" fw={500}>
                      Custom Room URL
                    </Text>
                    <Badge size="xs" color="orange" variant="light">
                      Subscriber only
                    </Badge>
                  </div>
                  <Text size="xs" c="dimmed" mb={6}>
                    Set a custom URL for this room. Inappropriate names may be
                    revoked.
                  </Text>
                  <TextInput
                    value={vanity ?? ""}
                    disabled={!isSubscriber}
                    placeholder="my-room"
                    onChange={(e) => {
                      setAdminSettingsChanged(true);
                      checkValidVanity(e.target.value);
                      setVanity(e.target.value);
                    }}
                    leftSection={
                      <Text size="xs" c="dimmed">
                        /r/
                      </Text>
                    }
                    rightSection={
                      validVanityLoading ? (
                        <Loader size={14} />
                      ) : vanity ? (
                        validVanity ? (
                          <IconCheck size={16} color="var(--mantine-color-green-5)" />
                        ) : (
                          <IconX size={16} color="var(--mantine-color-red-5)" />
                        )
                      ) : null
                    }
                  />
                </div>

                <div className={`${styles.inputBlock} ${styles.rowDivider}`}>
                  <div className={styles.inputHeader}>
                    <Text size="sm" fw={500}>
                      Room Title, Description &amp; Color
                    </Text>
                    <Badge size="xs" color="orange" variant="light">
                      Subscriber only
                    </Badge>
                  </div>
                  <Text size="xs" c="dimmed" mb={6}>
                    Displayed in the top bar for everyone in the room.
                  </Text>
                  <Stack gap="xs">
                    <TextInput
                      value={roomTitleInput ?? roomTitle ?? ""}
                      disabled={!isSubscriber}
                      maxLength={roomTitleMaxCharLength}
                      onChange={(e) => {
                        setAdminSettingsChanged(true);
                        setRoomTitleInput(e.target.value);
                      }}
                      placeholder={`Title (max. ${roomTitleMaxCharLength} characters)`}
                      styles={{
                        input: { color: activeTitleColor },
                      }}
                      rightSection={
                        <Popover position="bottom-end" withArrow shadow="md">
                          <Popover.Target>
                            <Tooltip label="Edit title color">
                              <ActionIcon
                                variant="subtle"
                                disabled={!isSubscriber}
                                aria-label="Edit title color"
                              >
                                <span
                                  className={styles.colorSwatch}
                                  style={{ backgroundColor: activeTitleColor }}
                                />
                              </ActionIcon>
                            </Tooltip>
                          </Popover.Target>
                          <Popover.Dropdown>
                            <Text size="xs" fw={600} mb={6}>
                              Title Color
                            </Text>
                            <HexColorPicker
                              color={activeTitleColor}
                              onChange={(e) => {
                                setAdminSettingsChanged(true);
                                setRoomTitleColorInput(e);
                              }}
                            />
                            <HexColorInput
                              className={styles.hexInput}
                              placeholder="#FFFFFF"
                              color={activeTitleColor}
                              onChange={(e) => {
                                setAdminSettingsChanged(true);
                                setRoomTitleColorInput(e);
                              }}
                              prefixed
                            />
                          </Popover.Dropdown>
                        </Popover>
                      }
                    />
                    <TextInput
                      value={roomDescriptionInput ?? roomDescription ?? ""}
                      disabled={!isSubscriber}
                      maxLength={roomDescriptionMaxCharLength}
                      onChange={(e) => {
                        setAdminSettingsChanged(true);
                        setRoomDescriptionInput(e.target.value);
                      }}
                      placeholder={`Description (max. ${roomDescriptionMaxCharLength} characters)`}
                    />
                  </Stack>
                </div>

                <div className={styles.footer}>
                  <Text size="xs" c="dimmed">
                    {adminSettingsChanged
                      ? "You have unsaved changes."
                      : "All changes saved."}
                  </Text>
                  <Button
                    disabled={!validVanity || !adminSettingsChanged}
                    onClick={() => {
                      setRoomState({
                        vanity: vanity,
                        password: password,
                        isChatDisabled: isChatDisabled,
                        roomTitle: roomTitleInput ?? roomTitle,
                        roomDescription:
                          roomDescriptionInput ?? roomDescription,
                        roomTitleColor: activeTitleColor,
                        mediaPath: mediaPath,
                      });
                      setAdminSettingsChanged(false);
                    }}
                    leftSection={<IconDeviceFloppy size={16} />}
                  >
                    Save Settings
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Stack>
      </Modal>
    </>
  );
};

const ToggleSettingRow = ({
  name,
  description,
  checked,
  disabled,
  onChange,
  badge,
  helpIcon,
  withDivider,
}: {
  name: string;
  description?: React.ReactNode;
  checked: boolean;
  disabled: boolean;
  onChange: React.ChangeEventHandler<HTMLInputElement>;
  badge?: string;
  helpIcon?: React.ReactNode;
  withDivider?: boolean;
}) => {
  return (
    <div className={`${styles.row} ${withDivider ? styles.rowDivider : ""}`}>
      <div className={styles.rowInfo}>
        <div className={styles.rowHeader}>
          <Text size="sm" fw={500}>
            {name}
          </Text>
          {helpIcon}
          {badge && (
            <Badge size="xs" color="red" variant="light">
              {badge}
            </Badge>
          )}
        </div>
        {description && (
          <Text size="xs" c="dimmed" mt={2}>
            {description}
          </Text>
        )}
      </div>
      <Switch checked={checked} disabled={disabled} onChange={onChange} />
    </div>
  );
};
