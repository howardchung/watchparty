import config from "../config.ts";
import { postgres as pg } from "../utils/postgres.ts";
import { redisCount } from "../utils/redis.ts";
import type { Client } from "pg";
import { VMManager, type AssignedVM, type VM } from "./base.ts";
import { imageName, type PoolConfig } from "./utils.ts";

const postgres = !pg ? (null as unknown as Client) : pg;

const HOST_POLL_INTERVAL_MS = 5 * 1000;
const HOST_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const CONTAINER_READY_TIMEOUT_MS = 20 * 1000;
const CONTAINER_READY_POLL_MS = 500;
const CONTAINER_ORPHAN_GRACE_MS = 60 * 1000;

export interface ContainerSpec {
  cpus: number;
  memMb: number;
  resolution: string;
}

export interface HostContainerInfo {
  id: string;
  index: number;
  port: number;
  cpus: number;
  memMb: number;
  createdAt?: string;
}

export interface HostNodeState {
  hostId: string;
  ip: string;
  state: "staging" | "ready";
  creationTime: number;
  totalCpus: number;
  totalMemMb: number;
  usedCpus: number;
  usedMemMb: number;
  activeContainers: number;
  maxSlots: number;
  quickSync: boolean;
}

// Shared across standard & large BinPackVMManager instances pointing at the same hosts
const hostsByIp = new Map<string, HostNodeState>();
const registeredPools = new Set<string>();
let backgroundLoopsStarted = false;

export function parseStaticHostList(hostname?: string): string[] {
  if (!hostname) {
    return [];
  }
  return hostname
    .split(";")
    .map((h) => h.trim())
    .filter(Boolean);
}

export function getContainerSpec(isLarge: boolean): ContainerSpec {
  if (isLarge) {
    return {
      cpus: Number(config.BINPACK_LARGE_CPUS) || 4,
      memMb: Number(config.BINPACK_LARGE_MEM_MB) || 8192,
      resolution: "1920x1080@30",
    };
  }
  return {
    cpus: Number(config.BINPACK_STD_CPUS) || 2,
    memMb: Number(config.BINPACK_STD_MEM_MB) || 2048,
    resolution: "1280x720@30",
  };
}

export function getAllocatableCapacity(host: HostNodeState): {
  freeCpus: number;
  freeMemMb: number;
  freeSlots: number;
} {
  const reservedCpus = Number(config.BINPACK_RESERVED_CPUS) || 1;
  const reservedMemMb = Number(config.BINPACK_RESERVED_MEM_MB) || 1024;
  const usableCpus = Math.max(0, host.totalCpus - reservedCpus);
  const usableMemMb = Math.max(0, host.totalMemMb - reservedMemMb);
  return {
    freeCpus: Math.max(0, usableCpus - host.usedCpus),
    freeMemMb: Math.max(0, usableMemMb - host.usedMemMb),
    freeSlots: Math.max(0, host.maxSlots - host.activeContainers),
  };
}

/**
 * Best-fit (most-full-first) placement: pick the ready host with the fewest
 * remaining CPUs (then RAM, then oldest) that still fits the requested container.
 */
export function selectBestFitHost(
  hosts: HostNodeState[],
  req: { cpus: number; memMb: number },
): HostNodeState | null {
  const candidates = hosts
    .filter((h) => h.state === "ready" && Boolean(h.ip))
    .map((h) => ({ host: h, cap: getAllocatableCapacity(h) }))
    .filter(
      ({ cap }) =>
        cap.freeCpus >= req.cpus &&
        cap.freeMemMb >= req.memMb &&
        cap.freeSlots >= 1,
    );

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => {
    const cpuDiff = a.cap.freeCpus - b.cap.freeCpus;
    if (cpuDiff !== 0) {
      return cpuDiff;
    }
    const memDiff = a.cap.freeMemMb - b.cap.freeMemMb;
    if (memDiff !== 0) {
      return memDiff;
    }
    return a.host.creationTime - b.host.creationTime;
  });

  return candidates[0].host;
}

function getAgentPort(): number {
  return Number(config.BINPACK_HOST_AGENT_PORT) || 4000;
}

async function fetchAgent(ip: string, path: string, init?: RequestInit) {
  const url = `http://${ip}:${getAgentPort()}${path}`;
  const resp = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "x-admin-key": config.VBROWSER_ADMIN_KEY,
      ...(init?.headers || {}),
    },
    signal: init?.signal ?? AbortSignal.timeout(10_000),
  });
  if (!resp.ok) {
    throw Object.assign(
      new Error(`Agent ${path} HTTP ${resp.status}: ${await resp.text()}`),
      { status: resp.status },
    );
  }
  return resp.json();
}

async function waitForContainerReady(hostAddr: string): Promise<boolean> {
  const deadline = Date.now() + CONTAINER_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://${hostAddr}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (resp.ok) {
        return true;
      }
    } catch {
      // Container still starting Chromium/Neko
    }
    await new Promise((resolve) => setTimeout(resolve, CONTAINER_READY_POLL_MS));
  }
  return false;
}

async function refreshHostHealth(ip: string): Promise<void> {
  const host = hostsByIp.get(ip);
  if (!host) {
    return;
  }
  try {
    const health = await fetchAgent(ip, "/health", {
      method: "GET",
      signal: AbortSignal.timeout(3000),
    });
    const containers: HostContainerInfo[] = health.containers || [];
    host.totalCpus = Number(health.totalCpus) || host.totalCpus;
    host.totalMemMb = Number(health.totalMemMb) || host.totalMemMb;
    host.maxSlots = Number(health.maxSlots) || 64;
    host.quickSync = Boolean(health.quickSync);
    host.activeContainers = containers.length;
    host.usedCpus = containers.reduce((sum, c) => sum + (c.cpus || 0), 0);
    host.usedMemMb = containers.reduce((sum, c) => sum + (c.memMb || 0), 0);

    if (host.state === "staging") {
      host.state = "ready";
      console.log(
        "[BINPACK-HOST] %s ready (%d vCPU, %d MB, quickSync=%s)",
        ip,
        host.totalCpus,
        host.totalMemMb,
        host.quickSync,
      );
    }
  } catch {
    if (host.state === "ready") {
      host.state = "staging";
    }
  }
}

async function releaseContainer(
  poolName: string,
  vmid: string,
  roomId?: string,
): Promise<void> {
  if (roomId !== undefined) {
    const { rows } = await postgres.query(
      `SELECT "roomId" FROM vbrowser WHERE pool = $1 AND vmid = $2`,
      [poolName, vmid],
    );
    if (rows[0]?.roomId && rows[0]?.roomId !== roomId) {
      console.log(
        "[BINPACK-RELEASE] %s: roomId mismatch on %s, expected %s, got %s",
        poolName,
        vmid,
        rows[0]?.roomId,
        roomId,
      );
      return;
    }
  }

  const { rows: deletedRows } = await postgres.query(
    `DELETE FROM vbrowser WHERE pool = $1 AND vmid = $2 RETURNING data`,
    [poolName, vmid],
  );

  const sepIdx = vmid.indexOf(":");
  if (sepIdx <= 0) {
    return;
  }
  const hostId = vmid.slice(0, sepIdx);
  const containerId = vmid.slice(sepIdx + 1);
  let ip = hostId.startsWith("static-") ? hostId.slice("static-".length) : "";
  if (!ip) {
    const savedHost: string | undefined = deletedRows[0]?.data?.host;
    if (savedHost) {
      ip = savedHost.split(":")[0];
    }
  }
  if (!ip) {
    return;
  }
  try {
    await fetchAgent(ip, `/containers/${encodeURIComponent(containerId)}`, {
      method: "DELETE",
    });
    await refreshHostHealth(ip);
  } catch (e) {
    console.warn("[BINPACK-RELEASE-ERROR]", poolName, vmid, e);
  }
}

async function cleanupSharedHosts(): Promise<void> {
  const poolNames = Array.from(registeredPools);
  if (poolNames.length === 0) {
    return;
  }

  // 1. Release stale sessions whose room heartbeat expired (> 5 minutes)
  const { rows: staleRows } = await postgres.query(
    `SELECT pool, vmid FROM vbrowser
     WHERE pool = ANY($1)
     AND ("heartbeatTime" IS NULL OR "heartbeatTime" < NOW() - INTERVAL '5 minutes')`,
    [poolNames],
  );
  for (const row of staleRows) {
    redisCount("vBrowserCleanup");
    console.log("[BINPACK-CLEANUP] stale session %s %s", row.pool, row.vmid);
    await releaseContainer(row.pool, row.vmid);
  }

  // 2. Remove orphaned containers running on ready hosts that have no DB record
  const { rows: activeRows } = await postgres.query(
    `SELECT vmid FROM vbrowser WHERE pool = ANY($1)`,
    [poolNames],
  );
  const activeVmids = new Set(activeRows.map((r: any) => String(r.vmid)));
  const now = Date.now();
  for (const host of hostsByIp.values()) {
    if (host.state !== "ready") {
      continue;
    }
    try {
      const { containers } = await fetchAgent(host.ip, "/containers", {
        method: "GET",
      });
      for (const c of (containers || []) as HostContainerInfo[]) {
        const vmid = `${host.hostId}:${c.id}`;
        const createdMs = c.createdAt ? new Date(c.createdAt).getTime() : 0;
        if (
          !activeVmids.has(vmid) &&
          now - createdMs > CONTAINER_ORPHAN_GRACE_MS
        ) {
          console.log(
            "[BINPACK-CLEANUP] removing orphaned container %s on host %s",
            c.id,
            host.ip,
          );
          await fetchAgent(host.ip, `/containers/${encodeURIComponent(c.id)}`, {
            method: "DELETE",
          });
        }
      }
    } catch (e) {
      console.warn("[BINPACK-CLEANUP-HOST-ERROR]", host.ip, e);
    }
  }
}

function ensureBackgroundLoops(): void {
  if (backgroundLoopsStarted) {
    return;
  }
  backgroundLoopsStarted = true;
  console.log("[BINPACK] starting host health & cleanup loops");

  setImmediate(async () => {
    while (true) {
      try {
        await Promise.allSettled(
          Array.from(hostsByIp.keys()).map((ip) => refreshHostHealth(ip)),
        );
      } catch (e) {
        console.warn("[BINPACK-POLL-ERROR]", e);
      }
      await new Promise((resolve) => setTimeout(resolve, HOST_POLL_INTERVAL_MS));
    }
  });

  setImmediate(async () => {
    while (true) {
      try {
        await cleanupSharedHosts();
      } catch (e) {
        console.warn("[BINPACK-CLEANUP-ERROR]", e);
      }
      await new Promise((resolve) =>
        setTimeout(resolve, HOST_CLEANUP_INTERVAL_MS),
      );
    }
  });
}

/**
 * Bin-packing VMManager for static host servers (e.g. Hetzner Dedicated /
 * Server Auction boxes running vbrowser-host-agent.py).
 *
 * Configure in VM_MANAGER_CONFIG before your existing cloud VM pools so
 * static hosts absorb baseline demand and cloud pools absorb overflow:
 *   BinPack:standard:EU:0:32:1.2.3.4;5.6.7.8,Hetzner:standard:EU:0:100
 */
export class BinPackVMManager extends VMManager {
  id = "BinPack";
  size = "";
  largeSize = "";
  minRetries = 0;
  reuseVMs = false;
  imageId = imageName;

  private hostIps: string[];

  constructor(poolConfig: PoolConfig) {
    super(poolConfig);
    this.hostIps = parseStaticHostList(poolConfig.hostname);
    for (const ip of this.hostIps) {
      if (!hostsByIp.has(ip)) {
        hostsByIp.set(ip, {
          hostId: `static-${ip}`,
          ip,
          state: "staging",
          creationTime: Date.now(),
          totalCpus: 0,
          totalMemMb: 0,
          usedCpus: 0,
          usedMemMb: 0,
          activeContainers: 0,
          maxSlots: 64,
          quickSync: false,
        });
      }
    }
  }

  private getHosts = (): HostNodeState[] => {
    return this.hostIps
      .map((ip) => hostsByIp.get(ip))
      .filter((h): h is HostNodeState => Boolean(h));
  };

  public override getTargetBuffer = () => {
    return 0;
  };

  public override getAvailableVBrowsers = async (): Promise<string[]> => {
    const spec = getContainerSpec(this.isLarge);
    const slotIds: string[] = [];
    for (const host of this.getHosts()) {
      if (host.state !== "ready") {
        continue;
      }
      const cap = getAllocatableCapacity(host);
      const fit = Math.max(
        0,
        Math.min(
          Math.floor(cap.freeCpus / spec.cpus),
          Math.floor(cap.freeMemMb / spec.memMb),
          cap.freeSlots,
        ),
      );
      for (let i = 0; i < fit; i++) {
        slotIds.push(`${host.ip}:slot-${i}`);
      }
    }
    const limit = this.getLimitSize();
    if (limit > 0) {
      const current = await this.getCurrentSize();
      return slotIds.slice(0, Math.max(0, limit - current));
    }
    return slotIds;
  };

  public override getAvailableCount = async (): Promise<number> => {
    return (await this.getAvailableVBrowsers()).length;
  };

  public override getStagingCount = async (): Promise<number> => {
    return 0;
  };

  public override getStagingVBrowsers = async (): Promise<string[]> => {
    return [];
  };

  public override assignVM = async (
    roomId: string,
    uid: string,
  ): Promise<AssignedVM | undefined> => {
    if (!roomId || !uid) {
      return undefined;
    }

    const poolName = this.getPoolName();
    const limit = this.getLimitSize();
    if (limit > 0) {
      const current = await this.getCurrentSize();
      if (current >= limit) {
        return undefined;
      }
    }

    const spec = getContainerSpec(this.isLarge);
    const host = selectBestFitHost(this.getHosts(), spec);
    if (!host) {
      return undefined;
    }

    // Optimistically reserve resources on the chosen host
    host.usedCpus += spec.cpus;
    host.usedMemMb += spec.memMb;
    host.activeContainers += 1;

    let createdContainerId: string | null = null;
    try {
      const created = await fetchAgent(host.ip, "/containers", {
        method: "POST",
        body: JSON.stringify({
          cpus: spec.cpus,
          memMb: spec.memMb,
          resolution: spec.resolution,
          image: imageName,
        }),
      });
      createdContainerId = String(created.id);
      const port = Number(created.port);
      const pass = String(created.pass);
      const hostAddr = `${host.ip}:${port}`;

      const ready = await waitForContainerReady(hostAddr);
      if (!ready) {
        throw new Error(
          `container ${createdContainerId} on ${hostAddr} timed out`,
        );
      }

      const vmid = `${host.hostId}:${createdContainerId}`;
      const vm: VM = {
        id: vmid,
        host: hostAddr,
        provider: this.id,
        large: this.isLarge,
        region: this.region,
      };

      await postgres.query(
        `
        INSERT INTO vbrowser(pool, vmid, "creationTime", "heartbeatTime", "assignTime", state, "roomId", uid, data, pass, image)
        VALUES($1, $2, NOW(), NOW(), NOW(), 'used', $3, $4, $5, $6, $7)
        `,
        [poolName, vmid, roomId, uid, vm, pass, imageName],
      );
      redisCount("vBrowserLaunches");

      return { ...vm, pass, assignTime: Date.now() };
    } catch (e) {
      console.warn("[BINPACK-ALLOC-ERROR]", poolName, host.ip, e);
      host.usedCpus = Math.max(0, host.usedCpus - spec.cpus);
      host.usedMemMb = Math.max(0, host.usedMemMb - spec.memMb);
      host.activeContainers = Math.max(0, host.activeContainers - 1);
      if (createdContainerId) {
        void fetchAgent(
          host.ip,
          `/containers/${encodeURIComponent(createdContainerId)}`,
          { method: "DELETE" },
        ).catch(() => {});
      }
      return undefined;
    }
  };

  public override resetVM = async (
    vmid: string,
    roomId?: string,
  ): Promise<void> => {
    await releaseContainer(this.getPoolName(), vmid, roomId);
  };

  public override runBackgroundJobs = async () => {
    registeredPools.add(this.getPoolName());
    ensureBackgroundLoops();
  };

  protected startVM = async (_name: string): Promise<string> => {
    throw new Error("BinPack allocates containers on demand via assignVM");
  };

  protected rebootVM = async (_id: string): Promise<void> => {};

  protected reimageVM = async (_id: string): Promise<void> => {};

  protected terminateVM = async (id: string): Promise<void> => {
    await releaseContainer(this.getPoolName(), id);
  };

  public getVM = async (_id: string): Promise<VM> => {
    throw new Error("BinPack manages containers directly via host agent");
  };

  protected listVMs = async (_filter: string): Promise<VM[]> => {
    return [];
  };

  protected powerOn = async (_id: string): Promise<void> => {};

  protected attachToNetwork = async (_id: string): Promise<void> => {};

  protected mapServerObject = (server: any): VM => server;

  public updateSnapshot = async (): Promise<string> => {
    return "";
  };
}
