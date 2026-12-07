import config from "../config.ts";
import { postgres as pg } from "../utils/postgres.ts";
import { redisCount } from "../utils/redis.ts";
import type { Client } from "pg";
import { VMManager, type AssignedVM, type VM } from "./base.ts";
import { imageName, type PoolConfig } from "./utils.ts";

const postgres = !pg ? (null as unknown as Client) : pg;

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
  pool?: string;
  createdAt?: string;
}

export interface HostNodeState {
  hostId: string;
  ip: string;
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
 * Best-fit (most-full-first) placement: pick the host with the fewest
 * remaining CPUs (then RAM) that still fits the requested container.
 */
export function selectBestFitHost(
  hosts: HostNodeState[],
  req: { cpus: number; memMb: number },
): HostNodeState | null {
  const candidates = hosts
    .filter((h) => Boolean(h.ip))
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
    return a.cap.freeMemMb - b.cap.freeMemMb;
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

/**
 * Stateless bin-packing VMManager for static host servers (e.g. Hetzner
 * Dedicated / Server Auction boxes running vbrowser-host-agent.py).
 *
 * Reads live CPU/RAM/container state directly from each host agent on demand,
 * and relies on the agent's allocation lock to prevent overcommit across
 * concurrent standard/large requests.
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
  }

  private fetchLiveHosts = async (): Promise<HostNodeState[]> => {
    const results = await Promise.allSettled(
      this.hostIps.map(async (ip): Promise<HostNodeState> => {
        const health = await fetchAgent(ip, "/health", {
          method: "GET",
          signal: AbortSignal.timeout(3000),
        });
        const containers: HostContainerInfo[] = health.containers || [];
        return {
          hostId: `static-${ip}`,
          ip,
          totalCpus: Number(health.totalCpus) || 0,
          totalMemMb: Number(health.totalMemMb) || 0,
          usedCpus: containers.reduce((sum, c) => sum + (c.cpus || 0), 0),
          usedMemMb: containers.reduce((sum, c) => sum + (c.memMb || 0), 0),
          activeContainers: containers.length,
          maxSlots: Number(health.maxSlots) || 64,
          quickSync: Boolean(health.quickSync),
        };
      }),
    );
    return results
      .filter(
        (r): r is PromiseFulfilledResult<HostNodeState> =>
          r.status === "fulfilled",
      )
      .map((r) => r.value);
  };

  public override getTargetBuffer = () => {
    return 0;
  };

  public override getAvailableVBrowsers = async (): Promise<string[]> => {
    const spec = getContainerSpec(this.isLarge);
    const hosts = await this.fetchLiveHosts();
    const slotIds: string[] = [];
    for (const host of hosts) {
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
    const hosts = await this.fetchLiveHosts();
    const host = selectBestFitHost(hosts, spec);
    if (!host) {
      return undefined;
    }

    let createdContainerId: string | null = null;
    try {
      const created = await fetchAgent(host.ip, "/containers", {
        method: "POST",
        body: JSON.stringify({
          cpus: spec.cpus,
          memMb: spec.memMb,
          resolution: spec.resolution,
          image: imageName,
          pool: poolName,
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
    const poolName = this.getPoolName();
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
    } catch (e) {
      console.warn("[BINPACK-RELEASE-ERROR]", poolName, vmid, e);
    }
  };

  private cleanupPool = async (): Promise<void> => {
    const poolName = this.getPoolName();

    // 1. Release stale sessions whose room heartbeat expired (> 5 minutes)
    const { rows: staleRows } = await postgres.query(
      `SELECT vmid FROM vbrowser
       WHERE pool = $1
       AND ("heartbeatTime" IS NULL OR "heartbeatTime" < NOW() - INTERVAL '5 minutes')`,
      [poolName],
    );
    for (const row of staleRows) {
      redisCount("vBrowserCleanup");
      console.log("[BINPACK-CLEANUP] stale session %s %s", poolName, row.vmid);
      await this.resetVM(row.vmid);
    }

    // 2. Remove orphaned containers for this pool that have no DB record
    const { rows: activeRows } = await postgres.query(
      `SELECT vmid FROM vbrowser WHERE pool = $1`,
      [poolName],
    );
    const activeVmids = new Set(activeRows.map((r: any) => String(r.vmid)));
    const now = Date.now();
    for (const ip of this.hostIps) {
      try {
        const { containers } = await fetchAgent(ip, "/containers", {
          method: "GET",
        });
        for (const c of (containers || []) as HostContainerInfo[]) {
          if (c.pool !== poolName) {
            continue;
          }
          const vmid = `static-${ip}:${c.id}`;
          const createdMs = c.createdAt ? new Date(c.createdAt).getTime() : 0;
          if (
            !activeVmids.has(vmid) &&
            now - createdMs > CONTAINER_ORPHAN_GRACE_MS
          ) {
            console.log(
              "[BINPACK-CLEANUP] removing orphaned container %s on host %s",
              c.id,
              ip,
            );
            await fetchAgent(ip, `/containers/${encodeURIComponent(c.id)}`, {
              method: "DELETE",
            });
          }
        }
      } catch (e) {
        console.warn("[BINPACK-CLEANUP-HOST-ERROR]", poolName, ip, e);
      }
    }
  };

  public override runBackgroundJobs = async () => {
    console.log("[BINPACK] starting cleanup job for %s", this.getPoolName());
    setImmediate(async () => {
      while (true) {
        try {
          await this.cleanupPool();
        } catch (e) {
          console.warn("[BINPACK-CLEANUP-ERROR]", this.getPoolName(), e);
        }
        await new Promise((resolve) =>
          setTimeout(resolve, HOST_CLEANUP_INTERVAL_MS),
        );
      }
    });
  };

  protected startVM = async (_name: string): Promise<string> => {
    throw new Error("BinPack allocates containers on demand via assignVM");
  };

  protected rebootVM = async (_id: string): Promise<void> => {};

  protected reimageVM = async (_id: string): Promise<void> => {};

  protected terminateVM = async (id: string): Promise<void> => {
    await this.resetVM(id);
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
