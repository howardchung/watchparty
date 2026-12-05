import React, { useState, useEffect, useCallback, useMemo } from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from "recharts";
import { serverPath } from "../../utils/utils";
import { useFetch } from "../../utils/useFetch.hook";
import CountUp from "react-countup";
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Code,
  Collapse,
  Container,
  Group,
  Paper,
  ScrollArea,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
  Tooltip as MantineTooltip,
} from "@mantine/core";
import {
  IconActivity,
  IconAlertCircle,
  IconChartLine,
  IconChevronDown,
  IconChevronRight,
  IconCpu,
  IconDatabase,
  IconRefresh,
  IconSearch,
  IconServer,
  IconStar,
  IconUsers,
  IconVideo,
} from "@tabler/icons-react";

const timeSeriesUrl = serverPath + `/timeSeries${window.location.search}`;
const statsUrl = serverPath + `/stats${window.location.search}`;

const CHART_COLORS = [
  "#4dabf7",
  "#69db7c",
  "#ffd43b",
  "#ff8787",
  "#da77f2",
  "#38d9a9",
  "#ffa94d",
  "#748ffc",
];

const KNOWN_TOP_LEVEL_KEYS = new Set([
  "counts",
  "currentRoomSizes",
  "vmManagerStats",
  "currentRoomData",
  "vBrowserStartMS",
  "vBrowserStageRetries",
  "vBrowserStageFails",
  "vBrowserSessionMS",
  "vBrowserClientIDs",
  "vBrowserClientIDMinutes",
  "vBrowserUIDs",
  "vBrowserUIDMinutes",
]);

function formatBytes(bytes: number | undefined): string {
  if (bytes == null || Number.isNaN(bytes)) return "—";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(
    Math.floor(Math.log(Math.abs(bytes)) / Math.log(1024)),
    units.length - 1,
  );
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDuration(seconds: number | undefined): string {
  if (seconds == null || Number.isNaN(seconds)) return "—";
  const s = Math.floor(seconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

function formatChartTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatFullTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

function StatCard({
  label,
  value,
  prevValue,
  formatted,
  sub,
  color = "blue",
  icon,
}: {
  label: string;
  value?: number;
  prevValue?: number;
  formatted?: string;
  sub?: string;
  color?: string;
  icon?: React.ReactNode;
}) {
  return (
    <Paper withBorder p="sm" radius="md" bg="dark.7">
      <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs">
        <Text size="xs" c="dimmed" fw={600} tt="uppercase" truncate>
          {label}
        </Text>
        {icon && (
          <Box c={`${color}.4`} style={{ lineHeight: 1 }}>
            {icon}
          </Box>
        )}
      </Group>
      <Text size="xl" fw={700} mt={4} style={{ fontVariantNumeric: "tabular-nums" }}>
        {formatted !== undefined ? (
          formatted
        ) : typeof value === "number" && !Number.isNaN(value) ? (
          <CountUp
            start={prevValue ?? value}
            end={value}
            duration={1.5}
            separator=","
            useEasing={false}
          />
        ) : (
          "—"
        )}
      </Text>
      {sub && (
        <Text size="xs" c="dimmed" mt={2} truncate>
          {sub}
        </Text>
      )}
    </Paper>
  );
}

function KeyValueTableCard({
  title,
  data,
  lastData,
  filterText,
  maxHeight = 420,
}: {
  title: string;
  data: Record<string, any>;
  lastData?: Record<string, any>;
  filterText?: string;
  maxHeight?: number;
}) {
  const entries = Object.entries(data ?? {}).filter(([k]) =>
    filterText ? k.toLowerCase().includes(filterText.toLowerCase()) : true,
  );

  return (
    <Card withBorder radius="md" p="sm" bg="dark.7">
      <Group justify="space-between" mb="xs">
        <Text fw={600} size="sm">
          {title}
        </Text>
        <Badge size="xs" variant="light" color="gray">
          {entries.length}
        </Badge>
      </Group>
      <ScrollArea.Autosize mah={maxHeight} type="auto">
        <Table striped highlightOnHover stickyHeader fz="xs" verticalSpacing={4}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Key</Table.Th>
              <Table.Th ta="right">Value</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {entries.map(([key, val]) => (
              <Table.Tr key={key}>
                <Table.Td style={{ wordBreak: "break-all" }}>{key}</Table.Td>
                <Table.Td
                  ta="right"
                  style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}
                >
                  {typeof val === "number" && !Number.isNaN(val) ? (
                    <CountUp
                      start={lastData?.[key] ?? val}
                      end={val}
                      duration={2}
                      separator=","
                      useEasing={false}
                    />
                  ) : (
                    String(val ?? "—")
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
            {entries.length === 0 && (
              <Table.Tr>
                <Table.Td colSpan={2} ta="center" c="dimmed">
                  No entries
                </Table.Td>
              </Table.Tr>
            )}
          </Table.Tbody>
        </Table>
      </ScrollArea.Autosize>
    </Card>
  );
}

function ArraySamplesCard({
  title,
  values,
}: {
  title: string;
  values: any[];
}) {
  const nums = values.map(Number).filter((n) => !Number.isNaN(n));
  const avg =
    nums.length > 0
      ? Math.round(nums.reduce((a, b) => a + b, 0) / nums.length)
      : null;
  const max = nums.length > 0 ? Math.max(...nums) : null;

  return (
    <Card withBorder radius="md" p="sm" bg="dark.7">
      <Group justify="space-between" mb="xs" gap="xs">
        <Text fw={600} size="sm" truncate>
          {title}
        </Text>
        <Group gap={4}>
          <Badge size="xs" variant="light" color="gray">
            n={values.length}
          </Badge>
          {avg !== null && (
            <Badge size="xs" variant="light" color="blue">
              avg {avg.toLocaleString()}
            </Badge>
          )}
          {max !== null && (
            <Badge size="xs" variant="light" color="orange">
              max {max.toLocaleString()}
            </Badge>
          )}
        </Group>
      </Group>
      <ScrollArea.Autosize mah={260} type="auto">
        <Table striped highlightOnHover fz="xs" verticalSpacing={3}>
          <Table.Tbody>
            {values.map((row, idx) => (
              <Table.Tr key={idx}>
                <Table.Td c="dimmed" w={40}>
                  #{idx + 1}
                </Table.Td>
                <Table.Td
                  ta="right"
                  style={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {typeof row === "object" ? JSON.stringify(row) : String(row)}
                </Table.Td>
              </Table.Tr>
            ))}
            {values.length === 0 && (
              <Table.Tr>
                <Table.Td colSpan={2} ta="center" c="dimmed">
                  Empty
                </Table.Td>
              </Table.Tr>
            )}
          </Table.Tbody>
        </Table>
      </ScrollArea.Autosize>
    </Card>
  );
}

const Debug = () => {
  const timeSeries: any[] = useFetch(timeSeriesUrl) ?? [];
  const rev = useMemo(() => [...timeSeries].reverse(), [timeSeries]);

  const [state, setState] = useState({
    current: {} as Record<string, any>,
    last: {} as Record<string, any>,
  });
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [chartFilter, setChartFilter] = useState("");
  const [metricFilter, setMetricFilter] = useState("");
  const [roomFilter, setRoomFilter] = useState("");
  const [onlyActiveRooms, setOnlyActiveRooms] = useState(true);
  const [expandedRooms, setExpandedRooms] = useState<Record<string, boolean>>(
    {},
  );
  const [showRawVmJson, setShowRawVmJson] = useState(false);

  const update = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await fetch(statsUrl);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const json = await resp.json();
      setState((prev) => ({ current: json, last: prev.current }));
      setLastUpdated(new Date());
      setError(null);
    } catch (e: any) {
      setError(e?.message ?? "Failed to fetch stats");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    update();
    const timer = setInterval(update, 10000);
    return () => clearInterval(timer);
  }, [update]);

  const current = state.current;
  const last = state.last;
  const counts = current.counts ?? {};
  const lastCounts = last.counts ?? {};

  const shardEntries = Object.entries(current).filter(([k]) =>
    k.startsWith("shardMetrics:"),
  );

  const chartKeys = useMemo(
    () =>
      Object.keys(timeSeries.slice(-1)[0] ?? {}).filter(
        (k) =>
          k !== "time" &&
          (!chartFilter ||
            k.toLowerCase().includes(chartFilter.toLowerCase())),
      ),
    [timeSeries, chartFilter],
  );

  const rooms: any[] = Array.isArray(current.currentRoomData)
    ? current.currentRoomData
    : [];

  const filteredRooms = useMemo(() => {
    const q = roomFilter.trim().toLowerCase();
    return rooms
      .filter((r) => (onlyActiveRooms ? (r.rosterLength ?? 0) > 0 : true))
      .filter((r) => {
        if (!q) return true;
        return (
          r.roomId?.toLowerCase().includes(q) ||
          r.video?.toLowerCase().includes(q) ||
          r.vanity?.toLowerCase().includes(q) ||
          r.roomTitle?.toLowerCase().includes(q) ||
          r.owner?.toLowerCase().includes(q)
        );
      });
  }, [rooms, onlyActiveRooms, roomFilter]);

  const unknownKeys = Object.keys(current).filter(
    (k) => !KNOWN_TOP_LEVEL_KEYS.has(k) && !k.startsWith("shardMetrics:"),
  );

  const toggleRoomJson = (roomId: string) => {
    setExpandedRooms((prev) => ({ ...prev, [roomId]: !prev[roomId] }));
  };

  return (
    <Container fluid px="md" py="md" style={{ maxWidth: 1800 }}>
      <Stack gap="md">
        {/* Header */}
        <Group justify="space-between" align="center" wrap="wrap" gap="sm">
          <Group gap="sm">
            <IconActivity size={24} />
            <Title order={3}>WatchParty Debug</Title>
            <Badge color="green" variant="dot" size="sm">
              Auto-refresh 10s
            </Badge>
            {lastUpdated && (
              <Text size="xs" c="dimmed">
                Updated {lastUpdated.toLocaleTimeString()}
              </Text>
            )}
          </Group>
          <Button
            size="xs"
            variant="light"
            leftSection={<IconRefresh size={14} />}
            loading={loading}
            onClick={update}
          >
            Refresh
          </Button>
        </Group>

        {error && (
          <Alert
            icon={<IconAlertCircle size={16} />}
            color="red"
            title="Stats fetch error"
          >
            {error}
          </Alert>
        )}

        {/* Top KPI Strip */}
        <SimpleGrid cols={{ base: 2, sm: 3, md: 6 }} spacing="sm">
          <StatCard
            label="Users"
            value={counts.currentUsers}
            prevValue={lastCounts.currentUsers}
            sub={`${counts.connectStartsDistinct ?? 0} distinct today`}
            color="blue"
            icon={<IconUsers size={16} />}
          />
          <StatCard
            label="Subscribers"
            value={counts.numSubs}
            prevValue={lastCounts.numSubs}
            sub={`${counts.numPermaRooms ?? 0} perma rooms`}
            color="yellow"
            icon={<IconStar size={16} />}
          />
          <StatCard
            label="Video Chat"
            value={counts.currentVideoChat}
            prevValue={lastCounts.currentVideoChat}
            sub={`${counts.videoChatStarts ?? 0} starts today`}
            color="teal"
            icon={<IconVideo size={16} />}
          />
          <StatCard
            label="VBrowsers"
            value={counts.currentVBrowser}
            prevValue={lastCounts.currentVBrowser}
            sub={`Large: ${counts.currentVBrowserLarge ?? 0} · Fails: ${counts.vBrowserFails ?? 0}`}
            color="violet"
            icon={<IconServer size={16} />}
          />
          <StatCard
            label="Media Streams"
            value={
              (counts.currentHttp ?? 0) +
              (counts.currentScreenShare ?? 0) +
              (counts.currentFileShare ?? 0)
            }
            sub={`HTTP ${counts.currentHttp ?? 0} · Screen ${counts.currentScreenShare ?? 0} · File ${counts.currentFileShare ?? 0}`}
            color="cyan"
            icon={<IconChartLine size={16} />}
          />
          <StatCard
            label="CPU / Storage"
            formatted={
              counts.cpuUsage != null
                ? `${Math.round(counts.cpuUsage)}% CPU`
                : "—"
            }
            sub={`Redis ${formatBytes(counts.redisUsage)} · PG ${formatBytes(counts.postgresUsage)}`}
            color="orange"
            icon={<IconCpu size={16} />}
          />
        </SimpleGrid>

        {/* Tabs */}
        <Tabs defaultValue="overview" variant="outline" keepMounted={false}>
          <Tabs.List mb="md">
            <Tabs.Tab value="overview" leftSection={<IconChartLine size={14} />}>
              Overview &amp; Charts
            </Tabs.Tab>
            <Tabs.Tab value="metrics" leftSection={<IconDatabase size={14} />}>
              Counts &amp; VBrowser
            </Tabs.Tab>
            <Tabs.Tab value="rooms" leftSection={<IconUsers size={14} />}>
              Active Rooms ({rooms.filter((r) => (r.rosterLength ?? 0) > 0).length}/
              {rooms.length})
            </Tabs.Tab>
            <Tabs.Tab value="vm" leftSection={<IconServer size={14} />}>
              VM Manager ({Object.keys(current.vmManagerStats ?? {}).length})
            </Tabs.Tab>
          </Tabs.List>

          {/* OVERVIEW & CHARTS */}
          <Tabs.Panel value="overview">
            <Stack gap="md">
              {/* Shards */}
              {shardEntries.length > 0 && (
                <div>
                  <Text size="xs" fw={700} tt="uppercase" c="dimmed" mb="xs">
                    Shards
                  </Text>
                  <SimpleGrid
                    cols={{ base: 1, sm: 2, md: Math.min(shardEntries.length, 4) }}
                    spacing="sm"
                  >
                    {shardEntries.map(([shardKey, metric]) => (
                      <Card key={shardKey} withBorder radius="md" p="sm" bg="dark.7">
                        <Group justify="space-between" mb="xs">
                          <Text fw={600} size="sm">
                            {shardKey}
                          </Text>
                          <Badge size="xs" variant="light" color="green">
                            up {formatDuration(metric.uptime)}
                          </Badge>
                        </Group>
                        <SimpleGrid cols={3} spacing="xs">
                          <Box>
                            <Text size="xs" c="dimmed">
                              Users
                            </Text>
                            <Text fw={600} size="sm">
                              {metric.users ?? 0}
                            </Text>
                          </Box>
                          <Box>
                            <Text size="xs" c="dimmed">
                              Rooms
                            </Text>
                            <Text fw={600} size="sm">
                              {metric.roomCount ?? 0}
                            </Text>
                          </Box>
                          <Box>
                            <Text size="xs" c="dimmed">
                              Memory
                            </Text>
                            <Text fw={600} size="sm">
                              {formatBytes(metric.mem)}
                            </Text>
                          </Box>
                          <Box>
                            <Text size="xs" c="dimmed">
                              Video Chat
                            </Text>
                            <Text fw={600} size="sm">
                              {metric.videoChat ?? 0}
                            </Text>
                          </Box>
                          <Box>
                            <Text size="xs" c="dimmed">
                              VB Waiting
                            </Text>
                            <Text fw={600} size="sm">
                              {metric.vbWaiting ?? 0}
                            </Text>
                          </Box>
                        </SimpleGrid>
                      </Card>
                    ))}
                  </SimpleGrid>
                </div>
              )}

              {/* Time Series Charts */}
              <div>
                <Group justify="space-between" align="center" mb="xs" wrap="wrap">
                  <Text size="xs" fw={700} tt="uppercase" c="dimmed">
                    Time Series ({chartKeys.length})
                  </Text>
                  <TextInput
                    size="xs"
                    placeholder="Filter charts..."
                    leftSection={<IconSearch size={14} />}
                    value={chartFilter}
                    onChange={(e) => setChartFilter(e.currentTarget.value)}
                    w={240}
                  />
                </Group>
                <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="sm">
                  {chartKeys.map((key, idx) => {
                    const color = CHART_COLORS[idx % CHART_COLORS.length];
                    const latestVal = rev[rev.length - 1]?.[key];
                    return (
                      <Card key={key} withBorder radius="md" p="sm" bg="dark.7">
                        <Group justify="space-between" mb="xs">
                          <Text fw={600} size="sm">
                            {key}
                          </Text>
                          {latestVal !== undefined && (
                            <Badge size="xs" variant="light" color="gray">
                              latest:{" "}
                              {typeof latestVal === "number"
                                ? Number.isInteger(latestVal)
                                  ? latestVal.toLocaleString()
                                  : latestVal.toFixed(1)
                                : String(latestVal)}
                            </Badge>
                          )}
                        </Group>
                        <Box h={220}>
                          <ResponsiveContainer width="100%" height="100%">
                            <LineChart
                              data={rev}
                              margin={{ top: 5, right: 12, left: 0, bottom: 0 }}
                            >
                              <CartesianGrid
                                strokeDasharray="3 3"
                                stroke="#373A40"
                              />
                              <XAxis
                                dataKey="time"
                                tickFormatter={formatChartTime}
                                stroke="#909296"
                                tick={{ fontSize: 11 }}
                                minTickGap={40}
                              />
                              <YAxis
                                stroke="#909296"
                                tick={{ fontSize: 11 }}
                                width={55}
                              />
                              <Tooltip
                                labelFormatter={formatFullTime}
                                contentStyle={{
                                  backgroundColor: "#1A1B1E",
                                  border: "1px solid #373A40",
                                  borderRadius: 6,
                                  fontSize: 12,
                                }}
                              />
                              <Line
                                type="monotone"
                                dataKey={key}
                                stroke={color}
                                strokeWidth={2}
                                dot={false}
                                activeDot={{ r: 4 }}
                                isAnimationActive={false}
                              />
                            </LineChart>
                          </ResponsiveContainer>
                        </Box>
                      </Card>
                    );
                  })}
                </SimpleGrid>
              </div>
            </Stack>
          </Tabs.Panel>

          {/* COUNTS & VBROWSER */}
          <Tabs.Panel value="metrics">
            <Stack gap="md">
              <TextInput
                size="xs"
                placeholder="Filter counts..."
                leftSection={<IconSearch size={14} />}
                value={metricFilter}
                onChange={(e) => setMetricFilter(e.currentTarget.value)}
                maw={300}
              />

              <SimpleGrid cols={{ base: 1, md: 2 }} spacing="sm">
                <KeyValueTableCard
                  title="Counts"
                  data={counts}
                  lastData={lastCounts}
                  filterText={metricFilter}
                  maxHeight={480}
                />
                <KeyValueTableCard
                  title="Current Room Sizes"
                  data={current.currentRoomSizes ?? {}}
                  lastData={last.currentRoomSizes}
                  maxHeight={480}
                />
              </SimpleGrid>

              <Text size="xs" fw={700} tt="uppercase" c="dimmed">
                VBrowser Top Users
              </Text>
              <SimpleGrid cols={{ base: 1, md: 2 }} spacing="sm">
                <KeyValueTableCard
                  title="vBrowserClientIDs"
                  data={current.vBrowserClientIDs ?? {}}
                  lastData={last.vBrowserClientIDs}
                  maxHeight={300}
                />
                <KeyValueTableCard
                  title="vBrowserClientIDMinutes"
                  data={current.vBrowserClientIDMinutes ?? {}}
                  lastData={last.vBrowserClientIDMinutes}
                  maxHeight={300}
                />
                <KeyValueTableCard
                  title="vBrowserUIDs"
                  data={current.vBrowserUIDs ?? {}}
                  lastData={last.vBrowserUIDs}
                  maxHeight={300}
                />
                <KeyValueTableCard
                  title="vBrowserUIDMinutes"
                  data={current.vBrowserUIDMinutes ?? {}}
                  lastData={last.vBrowserUIDMinutes}
                  maxHeight={300}
                />
              </SimpleGrid>

              <Text size="xs" fw={700} tt="uppercase" c="dimmed">
                VBrowser Recent Samples
              </Text>
              <SimpleGrid cols={{ base: 1, sm: 2, lg: 4 }} spacing="sm">
                {[
                  "vBrowserStartMS",
                  "vBrowserStageRetries",
                  "vBrowserStageFails",
                  "vBrowserSessionMS",
                ].map((key) => (
                  <ArraySamplesCard
                    key={key}
                    title={key}
                    values={Array.isArray(current[key]) ? current[key] : []}
                  />
                ))}
              </SimpleGrid>

              {/* Any future/uncategorized keys from /stats */}
              {unknownKeys.length > 0 && (
                <>
                  <Text size="xs" fw={700} tt="uppercase" c="dimmed">
                    Other Metrics
                  </Text>
                  <SimpleGrid cols={{ base: 1, md: 2 }} spacing="sm">
                    {unknownKeys.map((k) => {
                      const val = current[k];
                      if (Array.isArray(val)) {
                        return (
                          <ArraySamplesCard key={k} title={k} values={val} />
                        );
                      }
                      if (val && typeof val === "object") {
                        return (
                          <KeyValueTableCard
                            key={k}
                            title={k}
                            data={val}
                            lastData={last[k]}
                          />
                        );
                      }
                      return (
                        <StatCard key={k} label={k} formatted={String(val)} />
                      );
                    })}
                  </SimpleGrid>
                </>
              )}
            </Stack>
          </Tabs.Panel>

          {/* ACTIVE ROOMS */}
          <Tabs.Panel value="rooms">
            <Stack gap="sm">
              <Group justify="space-between" wrap="wrap" gap="sm">
                <TextInput
                  size="xs"
                  placeholder="Filter by room ID, video, vanity, owner..."
                  leftSection={<IconSearch size={14} />}
                  value={roomFilter}
                  onChange={(e) => setRoomFilter(e.currentTarget.value)}
                  w={320}
                />
                <Group gap="md">
                  <Switch
                    size="xs"
                    label="Only rooms with users"
                    checked={onlyActiveRooms}
                    onChange={(e) =>
                      setOnlyActiveRooms(e.currentTarget.checked)
                    }
                  />
                  <Text size="xs" c="dimmed">
                    Showing {filteredRooms.length} of {rooms.length}
                  </Text>
                </Group>
              </Group>

              <Card withBorder radius="md" p={0} bg="dark.7">
                <ScrollArea.Autosize mah={680} type="auto">
                  <Table
                    striped
                    highlightOnHover
                    stickyHeader
                    fz="xs"
                    verticalSpacing={6}
                  >
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th w={32} />
                        <Table.Th>Room</Table.Th>
                        <Table.Th w={80}>Users</Table.Th>
                        <Table.Th>Video</Table.Th>
                        <Table.Th w={110}>VBrowser</Table.Th>
                        <Table.Th w={160}>Last Updated</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {filteredRooms.map((room) => {
                        const isExpanded = !!expandedRooms[room.roomId];
                        return (
                          <React.Fragment key={room.roomId}>
                            <Table.Tr>
                              <Table.Td>
                                <ActionIcon
                                  size="xs"
                                  variant="subtle"
                                  color="gray"
                                  onClick={() => toggleRoomJson(room.roomId)}
                                >
                                  {isExpanded ? (
                                    <IconChevronDown size={14} />
                                  ) : (
                                    <IconChevronRight size={14} />
                                  )}
                                </ActionIcon>
                              </Table.Td>
                              <Table.Td>
                                <Group gap={6} wrap="nowrap">
                                  <Text
                                    component="a"
                                    href={`/watch${room.roomId}`}
                                    target="_blank"
                                    rel="noreferrer"
                                    size="xs"
                                    c="blue.4"
                                    fw={500}
                                  >
                                    {room.roomId}
                                  </Text>
                                  {room.vanity && (
                                    <Badge size="xs" variant="outline">
                                      {room.vanity}
                                    </Badge>
                                  )}
                                  {room.password && (
                                    <Badge size="xs" color="yellow" variant="light">
                                      pw
                                    </Badge>
                                  )}
                                </Group>
                              </Table.Td>
                              <Table.Td>
                                <MantineTooltip
                                  disabled={!room.roster?.length}
                                  label={(room.roster ?? [])
                                    .map((u: any) => u.name || u.id)
                                    .join(", ")}
                                >
                                  <Badge
                                    size="xs"
                                    color={
                                      (room.rosterLength ?? 0) > 0
                                        ? "blue"
                                        : "gray"
                                    }
                                    variant="light"
                                  >
                                    {room.rosterLength ?? 0}
                                  </Badge>
                                </MantineTooltip>
                              </Table.Td>
                              <Table.Td style={{ maxWidth: 420 }}>
                                <Text size="xs" truncate title={room.video}>
                                  {room.video || "—"}
                                </Text>
                              </Table.Td>
                              <Table.Td>
                                {room.vBrowser ? (
                                  <Badge
                                    size="xs"
                                    color={
                                      room.vBrowser.large ? "violet" : "teal"
                                    }
                                    variant="light"
                                  >
                                    {room.vBrowser.provider || "VB"}
                                    {room.vBrowser.large ? " (L)" : ""}
                                  </Badge>
                                ) : (
                                  <Text size="xs" c="dimmed">
                                    —
                                  </Text>
                                )}
                              </Table.Td>
                              <Table.Td>
                                <Text size="xs" c="dimmed">
                                  {room.lastUpdateTime
                                    ? formatFullTime(room.lastUpdateTime)
                                    : "—"}
                                </Text>
                              </Table.Td>
                            </Table.Tr>
                            {isExpanded && (
                              <Table.Tr>
                                <Table.Td colSpan={6} p="xs" bg="dark.8">
                                  <Code block fz={11}>
                                    {JSON.stringify(room, null, 2)}
                                  </Code>
                                </Table.Td>
                              </Table.Tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                      {filteredRooms.length === 0 && (
                        <Table.Tr>
                          <Table.Td colSpan={6} ta="center" c="dimmed" py="md">
                            No matching rooms
                          </Table.Td>
                        </Table.Tr>
                      )}
                    </Table.Tbody>
                  </Table>
                </ScrollArea.Autosize>
              </Card>
            </Stack>
          </Tabs.Panel>

          {/* VM MANAGER */}
          <Tabs.Panel value="vm">
            <Stack gap="md">
              <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="sm">
                {Object.entries(current.vmManagerStats ?? {}).map(
                  ([poolKey, pool]: [string, any]) => (
                    <Card
                      key={poolKey}
                      withBorder
                      radius="md"
                      p="sm"
                      bg="dark.7"
                    >
                      <Group justify="space-between" mb="xs">
                        <Text fw={600} size="sm">
                          {poolKey}
                        </Text>
                        <Badge
                          size="xs"
                          color={
                            (pool?.availableVBrowsers?.length ?? 0) > 0
                              ? "green"
                              : "red"
                          }
                          variant="light"
                        >
                          {pool?.availableVBrowsers?.length ?? 0} avail
                        </Badge>
                      </Group>
                      <SimpleGrid cols={4} spacing="xs">
                        <Box>
                          <Text size="xs" c="dimmed">
                            Size
                          </Text>
                          <Text fw={600} size="sm">
                            {pool?.size ?? 0}
                          </Text>
                        </Box>
                        <Box>
                          <Text size="xs" c="dimmed">
                            Staging
                          </Text>
                          <Text fw={600} size="sm">
                            {pool?.stagingVBrowsers?.length ?? 0}
                          </Text>
                        </Box>
                        <Box>
                          <Text size="xs" c="dimmed">
                            Buffer
                          </Text>
                          <Text fw={600} size="sm">
                            {pool?.bufferSize ?? 0}
                          </Text>
                        </Box>
                        <Box>
                          <Text size="xs" c="dimmed">
                            Queued
                          </Text>
                          <Text fw={600} size="sm">
                            {pool?.queuedCount ?? 0}
                          </Text>
                        </Box>
                      </SimpleGrid>
                    </Card>
                  ),
                )}
              </SimpleGrid>

              <Card withBorder radius="md" p="sm" bg="dark.7">
                <Group justify="space-between" mb={showRawVmJson ? "xs" : 0}>
                  <Text fw={600} size="sm">
                    Raw vmManagerStats JSON
                  </Text>
                  <Button
                    size="xs"
                    variant="subtle"
                    onClick={() => setShowRawVmJson((v) => !v)}
                  >
                    {showRawVmJson ? "Hide" : "Show"}
                  </Button>
                </Group>
                <Collapse in={showRawVmJson}>
                  <ScrollArea.Autosize mah={500} type="auto">
                    <Code block fz={11}>
                      {JSON.stringify(current.vmManagerStats ?? {}, null, 2)}
                    </Code>
                  </ScrollArea.Autosize>
                </Collapse>
              </Card>
            </Stack>
          </Tabs.Panel>
        </Tabs>
      </Stack>
    </Container>
  );
};

export default Debug;
