import config from "../config.ts";
import { postgres as pg } from "../utils/postgres.ts";
import { redisCount } from "../utils/redis.ts";
import type { Client } from "pg";
import { VMManager, type AssignedVM, type VM } from "./base.ts";
import { imageName, type PoolConfig, type PoolRegion } from "./utils.ts";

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

class BinPackHostCluster {
  readonly clusterName: string;
  readonly region: PoolRegion;
  private hosts = new Map<string, HostNodeState>();
  private poolNames = new Set<string>();
  private started = false;

  constructor(region: PoolRegion) {
    this.region = region;
    this.clusterName = `BinPack${region}`;
  }

  public registerPool = (poolName: string) => {
    this.poolNames.add(poolName);
  };

  /**
   * Register static hosts (e.g. Hetzner Server Auction / dedicated boxes)
   * configured via the `hostname` field of VM_MANAGER_CONFIG.
   */
  public registerStaticHosts = (hostnames: string[]) => {
    for (const addr of hostnames) {
      const hostId = `static-${addr}`;
      if (!this.hosts.has(hostId)) {
        this.hosts.set(hostId, {
          hostId,
          ip: addr,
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
  };

  private getAgentPort = () => Number(config.BINPACK_HOST_AGENT_PORT) || 4000;

  private fetchAgent = async (
    ip: string,
    path: string,
    init?: RequestInit,
  ) => {
    const url = `http://${ip}:${this.getAgentPort()}${path}`;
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
  };

  private waitForContainerReady = async (hostAddr: string) => {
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
      await new Promise((resolve) =>
        setTimeout(resolve, CONTAINER_READY_POLL_MS),
      );
    }
    return false;
  };

  public getAvailableSlotIdsFor = (isLarge: boolean): string[] => {
    const spec = getContainerSpec(isLarge);
    const slotIds: string[] = [];
    for (const host of this.hosts.values()) {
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
    return slotIds;
  };

  public getAvailableSlotsFor = (isLarge: boolean): number => {
    return this.getAvailableSlotIdsFor(isLarge).length;
  };

  public getClusterStats = () => {
    let totalCpus = 0;
    let freeCpus = 0;
    let totalMemMb = 0;
    let freeMemMb = 0;
    let activeContainers = 0;
    const hosts = Array.from(this.hosts.values()).map((h) => {
      const cap = getAllocatableCapacity(h);
      if (h.state === "ready") {
        totalCpus += h.totalCpus;
        freeCpus += cap.freeCpus;
        totalMemMb += h.totalMemMb;
        freeMemMb += cap.freeMemMb;
      }
      activeContainers += h.activeContainers;
      return {
        hostId: h.hostId,
        ip: h.ip,
        quickSync: h.quickSync,
        state: h.state,
        activeContainers: h.activeContainers,
        usedCpus: h.usedCpus,
        totalCpus: h.totalCpus,
        usedMemMb: h.usedMemMb,
        totalMemMb: h.totalMemMb,
      };
    });
    return {
      cluster: this.clusterName,
      hostCount: hosts.length,
      activeContainers,
      totalCpus,
      freeCpus,
      totalMemMb,
      freeMemMb,
      hosts,
    };
  };

  public allocateContainer = async (opts: {
    poolName: string;
    roomId: string;
    uid: string;
    isLarge: boolean;
    providerId: string;
    limitSize: number;
  }): Promise<AssignedVM | undefined> => {
    const spec = getContainerSpec(opts.isLarge);

    if (opts.limitSize > 0) {
      const { rows } = await postgres.query(
        `SELECT count(1) FROM vbrowser WHERE pool = $1`,
        [opts.poolName],
      );
      if (Number(rows[0]?.count) >= opts.limitSize) {
        return undefined;
      }
    }

    const host = selectBestFitHost(Array.from(this.hosts.values()), spec);
    if (!host) {
      return undefined;
    }

    // Optimistically reserve resources on the chosen host
    host.usedCpus += spec.cpus;
    host.usedMemMb += spec.memMb;
    host.activeContainers += 1;

    let createdContainerId: string | null = null;
    try {
      const created = await this.fetchAgent(host.ip, "/containers", {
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

      const ready = await this.waitForContainerReady(hostAddr);
      if (!ready) {
        throw new Error(
          `container ${createdContainerId} on ${hostAddr} timed out`,
        );
      }

      const vmid = `${host.hostId}:${createdContainerId}`;
      const vm: VM = {
        id: vmid,
        host: hostAddr,
        provider: opts.providerId,
        large: opts.isLarge,
        region: this.region,
      };

      await postgres.query(
        `
        INSERT INTO vbrowser(pool, vmid, "creationTime", "heartbeatTime", "assignTime", state, "roomId", uid, data, pass, image)
        VALUES($1, $2, NOW(), NOW(), NOW(), 'used', $3, $4, $5, $6, $7)
        `,
        [opts.poolName, vmid, opts.roomId, opts.uid, vm, pass, imageName],
      );
      redisCount("vBrowserLaunches");

      return { ...vm, pass, assignTime: Date.now() };
    } catch (e) {
      console.warn("[BINPACK-ALLOC-ERROR]", this.clusterName, host.hostId, e);
      host.usedCpus = Math.max(0, host.usedCpus - spec.cpus);
      host.usedMemMb = Math.max(0, host.usedMemMb - spec.memMb);
      host.activeContainers = Math.max(0, host.activeContainers - 1);
      if (createdContainerId) {
        void this.fetchAgent(
          host.ip,
          `/containers/${encodeURIComponent(createdContainerId)}`,
          { method: "DELETE" },
        ).catch(() => {});
      }
      return undefined;
    }
  };

  public releaseContainer = async (
    poolName: string,
    vmid: string,
    roomId?: string,
  ): Promise<void> => {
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
    let ip = this.hosts.get(hostId)?.ip;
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
      await this.fetchAgent(
        ip,
        `/containers/${encodeURIComponent(containerId)}`,
        { method: "DELETE" },
      );
      await this.refreshHostHealth(hostId);
    } catch (e) {
      console.warn("[BINPACK-RELEASE-ERROR]", this.clusterName, vmid, e);
    }
  };

  private refreshHostHealth = async (hostId: string) => {
    const host = this.hosts.get(hostId);
    if (!host || !host.ip) {
      return;
    }

    try {
      const health = await this.fetchAgent(host.ip, "/health", {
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
          "[BINPACK-HOST] %s: host %s (%s) ready (%d vCPU, %d MB, quickSync=%s)",
          this.clusterName,
          hostId,
          host.ip,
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
  };

  private cleanupCluster = async () => {
    const poolNames = Array.from(this.poolNames);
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
      await this.releaseContainer(row.pool, row.vmid);
    }

    // 2. Remove orphaned containers running on ready hosts that have no DB record
    const { rows: activeRows } = await postgres.query(
      `SELECT vmid FROM vbrowser WHERE pool = ANY($1)`,
      [poolNames],
    );
    const activeVmids = new Set(activeRows.map((r: any) => String(r.vmid)));
    const now = Date.now();
    for (const host of this.hosts.values()) {
      if (host.state !== "ready" || !host.ip) {
        continue;
      }
      try {
        const { containers } = await this.fetchAgent(host.ip, "/containers", {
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
              host.hostId,
            );
            await this.fetchAgent(
              host.ip,
              `/containers/${encodeURIComponent(c.id)}`,
              { method: "DELETE" },
            );
          }
        }
      } catch (e) {
        console.warn(
          "[BINPACK-CLEANUP-HOST-ERROR]",
          this.clusterName,
          host.hostId,
          e,
        );
      }
    }
  };

  public start = () => {
    if (this.started) {
      return;
    }
    this.started = true;
    console.log("[BINPACK] starting host cluster %s", this.clusterName);

    setImmediate(async () => {
      while (true) {
        try {
          await Promise.allSettled(
            Array.from(this.hosts.keys()).map((id) =>
              this.refreshHostHealth(id),
            ),
          );
        } catch (e) {
          console.warn("[BINPACK-POLL-ERROR]", this.clusterName, e);
        }
        await new Promise((resolve) =>
          setTimeout(resolve, HOST_POLL_INTERVAL_MS),
        );
      }
    });

    setImmediate(async () => {
      while (true) {
        try {
          await this.cleanupCluster();
        } catch (e) {
          console.warn("[BINPACK-CLEANUP-ERROR]", this.clusterName, e);
        }
        await new Promise((resolve) =>
          setTimeout(resolve, HOST_CLEANUP_INTERVAL_MS),
        );
      }
    });
  };
}

const clusterRegistry = new Map<string, BinPackHostCluster>();

function getOrCreateBinPackCluster(region: PoolRegion): BinPackHostCluster {
  let cluster = clusterRegistry.get(region);
  if (!cluster) {
    cluster = new BinPackHostCluster(region);
    clusterRegistry.set(region, cluster);
  }
  return cluster;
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

  private cluster: BinPackHostCluster;

  constructor(poolConfig: PoolConfig) {
    super(poolConfig);
    this.cluster = getOrCreateBinPackCluster(poolConfig.region);
    this.cluster.registerStaticHosts(parseStaticHostList(poolConfig.hostname));
  }

  public getClusterStats = () => {
    return this.cluster.getClusterStats();
  };

  public override getTargetBuffer = () => {
    return 0;
  };

  public override getAvailableCount = async (): Promise<number> => {
    const clusterSlots = this.cluster.getAvailableSlotsFor(this.isLarge);
    const limit = this.getLimitSize();
    if (limit > 0) {
      const current = await this.getCurrentSize();
      return Math.max(0, Math.min(clusterSlots, limit - current));
    }
    return clusterSlots;
  };

  public override getStagingCount = async (): Promise<number> => {
    return 0;
  };

  public override getAvailableVBrowsers = async (): Promise<string[]> => {
    const slotIds = this.cluster.getAvailableSlotIdsFor(this.isLarge);
    const limit = this.getLimitSize();
    if (limit > 0) {
      const current = await this.getCurrentSize();
      return slotIds.slice(0, Math.max(0, limit - current));
    }
    return slotIds;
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
    return this.cluster.allocateContainer({
      poolName: this.getPoolName(),
      roomId,
      uid,
      isLarge: this.isLarge,
      providerId: this.id,
      limitSize: this.getLimitSize(),
    });
  };

  public override resetVM = async (
    vmid: string,
    roomId?: string,
  ): Promise<void> => {
    await this.cluster.releaseContainer(this.getPoolName(), vmid, roomId);
  };

  public override runBackgroundJobs = async () => {
    this.cluster.registerPool(this.getPoolName());
    this.cluster.start();
  };

  protected startVM = async (_name: string): Promise<string> => {
    throw new Error("BinPack allocates containers on demand via assignVM");
  };

  protected rebootVM = async (_id: string): Promise<void> => {};

  protected reimageVM = async (_id: string): Promise<void> => {};

  protected terminateVM = async (id: string): Promise<void> => {
    await this.cluster.releaseContainer(this.getPoolName(), id);
  };

  public getVM = async (_id: string): Promise<VM> => {
    throw new Error("BinPack manages containers via BinPackHostCluster");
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
