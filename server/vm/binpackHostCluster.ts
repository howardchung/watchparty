import fs from "node:fs";
import config from "../config.ts";
import { postgres as pg } from "../utils/postgres.ts";
import { redisCount } from "../utils/redis.ts";
import type { Client } from "pg";
import type { AssignedVM, VM } from "./base.ts";
import { imageName, type PoolRegion } from "./utils.ts";

const postgres = !pg ? (null as unknown as Client) : pg;

const HOST_POLL_INTERVAL_MS = 5 * 1000;
const HOST_AUTOSCALE_INTERVAL_MS = 5 * 1000;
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
  state: "staging" | "ready" | "draining";
  creationTime: number;
  totalCpus: number;
  totalMemMb: number;
  usedCpus: number;
  usedMemMb: number;
  activeContainers: number;
  maxSlots: number;
}

export interface HostProvider {
  id: string;
  imageId: string;
  defaultHostCpus: number;
  defaultHostMemMb: number;
  createHost: (
    name: string,
    tag: string,
    region: PoolRegion,
  ) => Promise<{ hostId: string; ip: string }>;
  getHost: (hostId: string) => Promise<{ hostId: string; ip: string } | null>;
  listHosts: (tag: string) => Promise<{ hostId: string; ip: string }[]>;
  terminateHost: (hostId: string) => Promise<void>;
  updateSnapshot: (region: PoolRegion) => Promise<string>;
}

export interface BinPackPoolDemand {
  poolName: string;
  isLarge: boolean;
  minSize: number;
  limitSize: number;
  getQueuedCount: () => number;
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
 * Packing onto fuller hosts lets lightly-loaded hosts drain to 0 and scale down.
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

/**
 * Pick an idle host eligible for scale-down while preserving cluster headroom,
 * minHosts floor, and hourly billing boundary (VM_MIN_UPTIME_MINUTES).
 */
export function selectHostToTerminate(
  hosts: HostNodeState[],
  opts: {
    minHosts: number;
    spareCpus: number;
    spareMemMb: number;
    minUptimeMinutes: number;
    nowMs?: number;
  },
): HostNodeState | null {
  const nowMs = opts.nowMs ?? Date.now();
  const activeHosts = hosts.filter((h) => h.state !== "draining");
  if (activeHosts.length <= opts.minHosts) {
    return null;
  }

  const readyHosts = hosts.filter((h) => h.state === "ready");
  let totalFreeCpus = 0;
  let totalFreeMemMb = 0;
  for (const h of readyHosts) {
    const cap = getAllocatableCapacity(h);
    totalFreeCpus += cap.freeCpus;
    totalFreeMemMb += cap.freeMemMb;
  }

  const minUptimeSec = opts.minUptimeMinutes * 60;
  const candidates = readyHosts.filter((h) => {
    if (h.activeContainers > 0) {
      return false;
    }
    const cap = getAllocatableCapacity(h);
    if (
      totalFreeCpus - cap.freeCpus < opts.spareCpus ||
      totalFreeMemMb - cap.freeMemMb < opts.spareMemMb
    ) {
      return false;
    }
    if (minUptimeSec > 0) {
      const ageSec = Math.max(0, Math.floor((nowMs - h.creationTime) / 1000));
      if (ageSec % 3600 <= minUptimeSec) {
        return false;
      }
    }
    return true;
  });

  if (candidates.length === 0) {
    return null;
  }

  // Prefer terminating the newest empty host so older hosts remain stable
  candidates.sort((a, b) => b.creationTime - a.creationTime);
  return candidates[0];
}

export class HetznerHostProvider implements HostProvider {
  id = "HetznerBinPack";
  imageId = config.HETZNER_HOST_IMAGE;
  // Defaults used while a host VM is still staging (before /health reports exact hardware)
  defaultHostCpus = 16;
  defaultHostMemMb = 32768;

  private getToken = () => config.HETZNER_TOKEN;
  private getSshKeys = () =>
    config.HETZNER_SSH_KEYS.split(",").filter(Boolean).map(Number);

  private getRandomDatacenter = (region: PoolRegion) => {
    let datacenters = ["ash"];
    if (region === "USW") {
      datacenters = ["hil"];
    } else if (region === "EU") {
      datacenters = ["nbg1", "fsn1", "hel1"];
    }
    return datacenters[Math.floor(Math.random() * datacenters.length)];
  };

  createHost = async (name: string, tag: string, region: PoolRegion) => {
    const response = await fetch("https://api.hetzner.cloud/v1/servers", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + this.getToken(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name,
        server_type: config.HETZNER_HOST_SERVER_TYPE || "cpx51",
        start_after_create: true,
        image: Number(this.imageId),
        ssh_keys: this.getSshKeys(),
        public_net: {
          enable_ipv4: true,
          enable_ipv6: false,
        },
        labels: {
          [tag]: "1",
        },
        location: this.getRandomDatacenter(region),
      }),
    });
    if (!response.ok) {
      throw Object.assign(
        new Error(`HTTP ${response.status}: ${await response.text()}`),
        { status: response.status },
      );
    }
    const data = await response.json();
    return {
      hostId: String(data.server.id),
      ip: String(data.server.public_net?.ipv4?.ip || ""),
    };
  };

  getHost = async (hostId: string) => {
    const response = await fetch(
      `https://api.hetzner.cloud/v1/servers/${hostId}`,
      {
        method: "GET",
        headers: {
          Authorization: "Bearer " + this.getToken(),
        },
      },
    );
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw Object.assign(
        new Error(`HTTP ${response.status}: ${await response.text()}`),
        { status: response.status },
      );
    }
    const data = await response.json();
    return {
      hostId: String(data.server.id),
      ip: String(data.server.public_net?.ipv4?.ip || ""),
    };
  };

  listHosts = async (tag: string) => {
    const params = new URLSearchParams({
      sort: "id:asc",
      per_page: "50",
      label_selector: tag,
    });
    const response = await fetch(
      `https://api.hetzner.cloud/v1/servers?${params}`,
      {
        method: "GET",
        headers: {
          Authorization: "Bearer " + this.getToken(),
        },
      },
    );
    if (!response.ok) {
      throw Object.assign(
        new Error(`HTTP ${response.status}: ${await response.text()}`),
        { status: response.status },
      );
    }
    const data = await response.json();
    return (data.servers || []).map((s: any) => ({
      hostId: String(s.id),
      ip: String(s.public_net?.ipv4?.ip || ""),
    }));
  };

  terminateHost = async (hostId: string) => {
    const response = await fetch(
      `https://api.hetzner.cloud/v1/servers/${hostId}`,
      {
        method: "DELETE",
        headers: {
          Authorization: "Bearer " + this.getToken(),
        },
      },
    );
    if (!response.ok && response.status !== 404) {
      throw Object.assign(
        new Error(`HTTP ${response.status}: ${await response.text()}`),
        { status: response.status },
      );
    }
  };

  updateSnapshot = async (region: PoolRegion) => {
    const agentSource = fs.readFileSync(
      import.meta.dirname + "/../../dev/vbrowser-host-agent.mjs",
      "utf8",
    );
    const userData = fs
      .readFileSync(import.meta.dirname + "/../../dev/vbrowser-host.sh", "utf8")
      .replace("{VBROWSER_ADMIN_KEY}", config.VBROWSER_ADMIN_KEY)
      .replace("{VBROWSER_HOST_AGENT_SOURCE}", agentSource);

    const response = await fetch("https://api.hetzner.cloud/v1/servers", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + this.getToken(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "vBrowserHostSnapshot",
        server_type: "cpx21",
        start_after_create: true,
        image: "docker-ce",
        ssh_keys: this.getSshKeys(),
        user_data: userData,
        location: this.getRandomDatacenter(region),
      }),
    });
    if (!response.ok) {
      throw Object.assign(
        new Error(`HTTP ${response.status}: ${await response.text()}`),
        { status: response.status },
      );
    }
    const data = await response.json();
    const id = String(data.server.id);
    const ip = String(data.server.public_net?.ipv4?.ip || "");
    const agentPort = Number(config.BINPACK_HOST_AGENT_PORT) || 4000;

    try {
      const deadline = Date.now() + 10 * 60 * 1000;
      let ready = false;
      while (Date.now() < deadline) {
        if (ip) {
          try {
            const check = await fetch(`http://${ip}:${agentPort}/health`, {
              headers: { "x-admin-key": config.VBROWSER_ADMIN_KEY },
              signal: AbortSignal.timeout(5000),
            });
            if (check.ok) {
              ready = true;
              break;
            }
          } catch {
            // Still installing / pulling image
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      if (!ready) {
        throw new Error(
          `Host snapshot server ${id} (${ip}) did not become ready on :${agentPort} within 10 minutes`,
        );
      }
      const snapResp = await fetch(
        `https://api.hetzner.cloud/v1/servers/${id}/actions/create_image`,
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + this.getToken(),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            type: "snapshot",
            description: `vBrowserHostSnapshot-${new Date().toISOString().slice(0, 10)}`,
          }),
        },
      );
      if (!snapResp.ok) {
        throw Object.assign(
          new Error(`HTTP ${snapResp.status}: ${await snapResp.text()}`),
          { status: snapResp.status },
        );
      }
      const snapData = await snapResp.json();
      const imageId = String(snapData.image.id);
      const actionId = snapData.action?.id;
      if (actionId) {
        const actionDeadline = Date.now() + 5 * 60 * 1000;
        while (Date.now() < actionDeadline) {
          const actionResp = await fetch(
            `https://api.hetzner.cloud/v1/actions/${actionId}`,
            {
              headers: { Authorization: "Bearer " + this.getToken() },
            },
          );
          if (actionResp.ok) {
            const actionData = await actionResp.json();
            if (actionData.action?.status === "success") {
              break;
            }
            if (actionData.action?.status === "error") {
              throw new Error(
                `Hetzner host snapshot action failed: ${JSON.stringify(actionData.action.error)}`,
              );
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 3000));
        }
      }
      return imageId;
    } finally {
      await this.terminateHost(id);
    }
  };
}

export class BinPackHostCluster {
  readonly clusterName: string;
  readonly region: PoolRegion;
  readonly provider: HostProvider;
  private hosts = new Map<string, HostNodeState>();
  private pools = new Map<string, BinPackPoolDemand>();
  private started = false;
  private scalingHost = false;

  constructor(provider: HostProvider, region: PoolRegion) {
    this.provider = provider;
    this.region = region;
    this.clusterName = `${provider.id}${region}`;
  }

  public getTag = () => {
    return `${config.VBROWSER_TAG || "vbrowser"}Host${this.region}`;
  };

  public registerPool = (pool: BinPackPoolDemand) => {
    this.pools.set(pool.poolName, pool);
  };

  private getAgentPort = () => Number(config.BINPACK_HOST_AGENT_PORT) || 4000;

  private getMinHosts = () => {
    let minCpus = 0;
    let minMemMb = 0;
    for (const pool of this.pools.values()) {
      const spec = getContainerSpec(pool.isLarge);
      minCpus += pool.minSize * spec.cpus;
      minMemMb += pool.minSize * spec.memMb;
    }
    if (minCpus === 0 && minMemMb === 0) {
      return 0;
    }
    const usableCpusPerHost = Math.max(
      1,
      this.provider.defaultHostCpus - (Number(config.BINPACK_RESERVED_CPUS) || 1),
    );
    const usableMemPerHost = Math.max(
      1,
      this.provider.defaultHostMemMb -
        (Number(config.BINPACK_RESERVED_MEM_MB) || 1024),
    );
    return Math.max(
      Math.ceil(minCpus / usableCpusPerHost),
      Math.ceil(minMemMb / usableMemPerHost),
    );
  };

  private getMaxHosts = () => {
    let maxCpus = 0;
    let maxMemMb = 0;
    for (const pool of this.pools.values()) {
      if (!pool.limitSize) {
        return Infinity;
      }
      const spec = getContainerSpec(pool.isLarge);
      maxCpus += pool.limitSize * spec.cpus;
      maxMemMb += pool.limitSize * spec.memMb;
    }
    const usableCpusPerHost = Math.max(
      1,
      this.provider.defaultHostCpus - (Number(config.BINPACK_RESERVED_CPUS) || 1),
    );
    const usableMemPerHost = Math.max(
      1,
      this.provider.defaultHostMemMb -
        (Number(config.BINPACK_RESERVED_MEM_MB) || 1024),
    );
    return Math.max(
      1,
      Math.ceil(maxCpus / usableCpusPerHost),
      Math.ceil(maxMemMb / usableMemPerHost),
    );
  };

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
      await new Promise((resolve) => setTimeout(resolve, CONTAINER_READY_POLL_MS));
    }
    return false;
  };

  public getAvailableSlotsFor = (isLarge: boolean): number => {
    const spec = getContainerSpec(isLarge);
    let slots = 0;
    for (const host of this.hosts.values()) {
      if (host.state !== "ready") {
        continue;
      }
      const cap = getAllocatableCapacity(host);
      const fit = Math.min(
        Math.floor(cap.freeCpus / spec.cpus),
        Math.floor(cap.freeMemMb / spec.memMb),
        cap.freeSlots,
      );
      slots += Math.max(0, fit);
    }
    return slots;
  };

  public getStagingSlotsFor = (isLarge: boolean): number => {
    const spec = getContainerSpec(isLarge);
    const usableCpus = Math.max(
      0,
      this.provider.defaultHostCpus - (Number(config.BINPACK_RESERVED_CPUS) || 1),
    );
    const usableMem = Math.max(
      0,
      this.provider.defaultHostMemMb -
        (Number(config.BINPACK_RESERVED_MEM_MB) || 1024),
    );
    const perHost = Math.min(
      Math.floor(usableCpus / spec.cpus),
      Math.floor(usableMem / spec.memMb),
    );
    let stagingCount = 0;
    for (const host of this.hosts.values()) {
      if (host.state === "staging") {
        stagingCount += 1;
      }
    }
    return stagingCount * Math.max(0, perHost);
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
      void this.reconcileAutoscale();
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
        throw new Error(`container ${createdContainerId} on ${hostAddr} timed out`);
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

    await postgres.query(
      `DELETE FROM vbrowser WHERE pool = $1 AND vmid = $2`,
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
      const { rows } = await postgres.query(
        `SELECT ip FROM vbrowser_host WHERE cluster = $1 AND "hostId" = $2`,
        [this.clusterName, hostId],
      );
      ip = rows[0]?.ip;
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

  private loadHostsFromDb = async () => {
    const { rows } = await postgres.query(
      `SELECT "hostId", ip, state, "creationTime", "totalCpus", "totalMemMb"
       FROM vbrowser_host
       WHERE cluster = $1`,
      [this.clusterName],
    );
    const seen = new Set<string>();
    for (const row of rows) {
      const hostId = String(row.hostId);
      seen.add(hostId);
      const existing = this.hosts.get(hostId);
      if (!existing) {
        this.hosts.set(hostId, {
          hostId,
          ip: row.ip || "",
          state: row.state,
          creationTime: new Date(row.creationTime).getTime(),
          totalCpus: Number(row.totalCpus) || this.provider.defaultHostCpus,
          totalMemMb: Number(row.totalMemMb) || this.provider.defaultHostMemMb,
          usedCpus: 0,
          usedMemMb: 0,
          activeContainers: 0,
          maxSlots: 64,
        });
      } else {
        existing.state = row.state;
        if (row.ip) {
          existing.ip = row.ip;
        }
      }
    }
    for (const hostId of this.hosts.keys()) {
      if (!seen.has(hostId)) {
        this.hosts.delete(hostId);
      }
    }
  };

  private refreshHostHealth = async (hostId: string) => {
    const host = this.hosts.get(hostId);
    if (!host || host.state === "draining") {
      return;
    }

    if (!host.ip) {
      const remote = await this.provider.getHost(hostId);
      if (!remote) {
        await postgres.query(
          `DELETE FROM vbrowser_host WHERE cluster = $1 AND "hostId" = $2`,
          [this.clusterName, hostId],
        );
        this.hosts.delete(hostId);
        return;
      }
      if (remote.ip) {
        host.ip = remote.ip;
        await postgres.query(
          `UPDATE vbrowser_host SET ip = $3 WHERE cluster = $1 AND "hostId" = $2`,
          [this.clusterName, hostId, remote.ip],
        );
      }
    }

    if (!host.ip) {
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
      host.activeContainers = containers.length;
      host.usedCpus = containers.reduce((sum, c) => sum + (c.cpus || 0), 0);
      host.usedMemMb = containers.reduce((sum, c) => sum + (c.memMb || 0), 0);

      if (host.state === "staging") {
        host.state = "ready";
        await postgres.query(
          `UPDATE vbrowser_host SET state = 'ready', "totalCpus" = $3, "totalMemMb" = $4
           WHERE cluster = $1 AND "hostId" = $2`,
          [this.clusterName, hostId, host.totalCpus, host.totalMemMb],
        );
        console.log(
          "[BINPACK-HOST] %s: host %s (%s) ready (%d vCPU, %d MB)",
          this.clusterName,
          hostId,
          host.ip,
          host.totalCpus,
          host.totalMemMb,
        );
      }
    } catch {
      // Host still booting or temporarily unreachable
    }
  };

  private launchHost = async () => {
    if (this.scalingHost) {
      return;
    }
    this.scalingHost = true;
    try {
      const name = `vbrowser-host-${this.region.toLowerCase()}-${Date.now().toString(36)}`;
      const { hostId, ip } = await this.provider.createHost(
        name,
        this.getTag(),
        this.region,
      );
      await postgres.query(
        `INSERT INTO vbrowser_host(cluster, "hostId", ip, state, "creationTime", "totalCpus", "totalMemMb", image)
         VALUES($1, $2, $3, 'staging', NOW(), $4, $5, $6)
         ON CONFLICT(cluster, "hostId") DO NOTHING`,
        [
          this.clusterName,
          hostId,
          ip || null,
          this.provider.defaultHostCpus,
          this.provider.defaultHostMemMb,
          this.provider.imageId,
        ],
      );
      this.hosts.set(hostId, {
        hostId,
        ip,
        state: "staging",
        creationTime: Date.now(),
        totalCpus: this.provider.defaultHostCpus,
        totalMemMb: this.provider.defaultHostMemMb,
        usedCpus: 0,
        usedMemMb: 0,
        activeContainers: 0,
        maxSlots: 64,
      });
      console.log(
        "[BINPACK-SCALE-UP] %s: launched host %s (%s)",
        this.clusterName,
        hostId,
        ip || "pending-ip",
      );
    } catch (e) {
      console.warn("[BINPACK-SCALE-UP-ERROR]", this.clusterName, e);
    } finally {
      this.scalingHost = false;
    }
  };

  public reconcileAutoscale = async () => {
    const allHosts = Array.from(this.hosts.values());
    const activeHosts = allHosts.filter((h) => h.state !== "draining");
    const minHosts = this.getMinHosts();
    const maxHosts = this.getMaxHosts();

    // Calculate required headroom: configured spare + queued demand across all attached pools
    let queuedCpus = 0;
    let queuedMemMb = 0;
    for (const pool of this.pools.values()) {
      const q = pool.getQueuedCount();
      if (q > 0) {
        const spec = getContainerSpec(pool.isLarge);
        queuedCpus += q * spec.cpus;
        queuedMemMb += q * spec.memMb;
      }
    }
    const spareCpus = Number(config.BINPACK_SPARE_CPUS) || 4;
    const spareMemMb = Number(config.BINPACK_SPARE_MEM_MB) || 4096;
    const requiredFreeCpus = spareCpus + queuedCpus;
    const requiredFreeMemMb = spareMemMb + queuedMemMb;

    let availableCpus = 0;
    let availableMemMb = 0;
    for (const h of allHosts) {
      if (h.state === "ready" || h.state === "staging") {
        const cap = getAllocatableCapacity(h);
        availableCpus += cap.freeCpus;
        availableMemMb += cap.freeMemMb;
      }
    }

    const needsHost =
      activeHosts.length < maxHosts &&
      (activeHosts.length < minHosts ||
        availableCpus < requiredFreeCpus ||
        availableMemMb < requiredFreeMemMb);

    if (needsHost) {
      await this.launchHost();
      return;
    }

    // Scale down an empty host if we have excess headroom and it's near its hourly boundary
    const toTerminate = selectHostToTerminate(allHosts, {
      minHosts,
      spareCpus: requiredFreeCpus,
      spareMemMb: requiredFreeMemMb,
      minUptimeMinutes: Number(config.VM_MIN_UPTIME_MINUTES) || 0,
    });
    if (toTerminate) {
      toTerminate.state = "draining";
      console.log(
        "[BINPACK-SCALE-DOWN] %s: terminating idle host %s (%s)",
        this.clusterName,
        toTerminate.hostId,
        toTerminate.ip,
      );
      await postgres.query(
        `DELETE FROM vbrowser_host WHERE cluster = $1 AND "hostId" = $2`,
        [this.clusterName, toTerminate.hostId],
      );
      this.hosts.delete(toTerminate.hostId);
      try {
        await this.provider.terminateHost(toTerminate.hostId);
      } catch (e) {
        console.warn(
          "[BINPACK-SCALE-DOWN-ERROR]",
          this.clusterName,
          toTerminate.hostId,
          e,
        );
      }
    }
  };

  private cleanupCluster = async () => {
    const poolNames = Array.from(this.pools.keys());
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

    // 3. Reconcile cloud host VMs against vbrowser_host
    try {
      const cloudHosts = await this.provider.listHosts(this.getTag());
      const knownHostIds = new Set(this.hosts.keys());
      for (const ch of cloudHosts) {
        if (!knownHostIds.has(ch.hostId)) {
          console.log(
            "[BINPACK-CLEANUP] adopting untracked cloud host %s (%s)",
            ch.hostId,
            ch.ip,
          );
          await postgres.query(
            `INSERT INTO vbrowser_host(cluster, "hostId", ip, state, "creationTime", "totalCpus", "totalMemMb", image)
             VALUES($1, $2, $3, 'staging', NOW(), $4, $5, $6)
             ON CONFLICT(cluster, "hostId") DO NOTHING`,
            [
              this.clusterName,
              ch.hostId,
              ch.ip || null,
              this.provider.defaultHostCpus,
              this.provider.defaultHostMemMb,
              this.provider.imageId,
            ],
          );
        }
      }
    } catch (e) {
      console.warn("[BINPACK-CLEANUP-CLOUD-ERROR]", this.clusterName, e);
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
          await this.loadHostsFromDb();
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
      // Wait one poll cycle so initial host state is loaded before autoscaling
      await new Promise((resolve) => setTimeout(resolve, HOST_POLL_INTERVAL_MS));
      while (true) {
        try {
          await this.reconcileAutoscale();
        } catch (e) {
          console.warn("[BINPACK-AUTOSCALE-ERROR]", this.clusterName, e);
        }
        await new Promise((resolve) =>
          setTimeout(resolve, HOST_AUTOSCALE_INTERVAL_MS),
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

export function getOrCreateHetznerBinPackCluster(
  region: PoolRegion,
): BinPackHostCluster {
  const key = `HetznerBinPack:${region}`;
  let cluster = clusterRegistry.get(key);
  if (!cluster) {
    cluster = new BinPackHostCluster(new HetznerHostProvider(), region);
    clusterRegistry.set(key, cluster);
  }
  return cluster;
}
