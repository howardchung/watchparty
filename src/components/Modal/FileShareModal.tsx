import React, { useContext, useState } from "react";
import { Modal, Button, Table, Checkbox } from "@mantine/core";
import { SubscribeButton } from "../SubscribeButton/SubscribeButton";
import { MetadataContext } from "../../MetadataContext";
import { isClientTranscodeSupported } from "../../utils/clientTranscode";
import { isHlsPublishSupported } from "../../utils/hlsPublisher";

export const FileShareModal = (props: {
  closeModal: () => void;
  startFileShare: (
    useRelay: boolean,
    options?: { convert?: boolean; direct?: boolean },
  ) => void;
}) => {
  const context = useContext(MetadataContext);
  const { closeModal } = props;
  const [convert, setConvert] = useState(false);
  const canConvert = isClientTranscodeSupported();
  const canRelay = isHlsPublishSupported();
  const subscribeButton = <SubscribeButton />;
  return (
    <Modal
      opened
      onClose={closeModal}
      title="Share a file"
      size="auto"
      centered
    >
      <div>You're about to share a file from your device.</div>
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th />
            <Table.Th>WatchParty Free</Table.Th>
            <Table.Th>WatchParty Plus (Direct)</Table.Th>
            <Table.Th>WatchParty Plus (Relay)</Table.Th>
          </Table.Tr>
        </Table.Thead>

        <Table.Tbody>
          <Table.Tr>
            <Table.Td>Method</Table.Td>
            <Table.Td>
              Stream your video to each viewer from your device.
            </Table.Td>
            <Table.Td>
              Stream the original file directly to each viewer at full quality
              (no re-encoding on sharer; works on Safari).
            </Table.Td>
            <Table.Td>
              Stream your video to our relay server, which distributes it to
              viewers, reducing bandwidth usage.
            </Table.Td>
          </Table.Tr>
          <Table.Tr>
            <Table.Td>Latency</Table.Td>
            <Table.Td>{`<1s`}</Table.Td>
            <Table.Td>{`<1s`}</Table.Td>
            <Table.Td>{`~3s`}</Table.Td>
          </Table.Tr>
          <Table.Tr>
            <Table.Td>Recommended Max Viewers</Table.Td>
            <Table.Td>5</Table.Td>
            <Table.Td>2–5</Table.Td>
            <Table.Td>100+</Table.Td>
          </Table.Tr>
          <Table.Tr>
            <Table.Td>Recommended Upload Speed</Table.Td>
            <Table.Td>5 Mbps per viewer</Table.Td>
            <Table.Td>File bitrate per viewer</Table.Td>
            <Table.Td>5 Mbps</Table.Td>
          </Table.Tr>
          <Table.Tr>
            <Table.Td></Table.Td>
            <Table.Td>
              <Button
                onClick={() => {
                  props.startFileShare(false, { convert });
                  props.closeModal();
                }}
              >
                Start Fileshare
              </Button>
            </Table.Td>
            <Table.Td>
              {context.isSubscriber ? (
                <Button
                  color="orange"
                  onClick={() => {
                    props.startFileShare(false, { convert, direct: true });
                    props.closeModal();
                  }}
                >
                  Start Direct Fileshare
                </Button>
              ) : (
                subscribeButton
              )}
            </Table.Td>
            <Table.Td>
              {context.isSubscriber ? (
                <Button
                  color="orange"
                  disabled={!canRelay}
                  onClick={() => {
                    props.startFileShare(true, { convert });
                    props.closeModal();
                  }}
                >
                  Start Fileshare w/Relay
                </Button>
              ) : (
                subscribeButton
              )}
            </Table.Td>
          </Table.Tr>
        </Table.Tbody>
      </Table>
      <Checkbox
        mt="md"
        disabled={!canConvert}
        checked={convert}
        onChange={(e) => setConvert(e.currentTarget.checked)}
        label="Convert video on my device before sharing (use if video or audio doesn't share)"
        description={
          canConvert
            ? "Converts to a web-compatible format, which uses your CPU/GPU. Also allows choosing between audio tracks of converted files (e.g. languages)."
            : "Your browser doesn't support WebCodecs, which is required for converting."
        }
      />
    </Modal>
  );
};
