import config from "./config.ts";
import { getBgVMManagers } from "./vm/utils.ts";
import type { VMManager } from "./vm/base.ts";
import { BinPackVMManager } from "./vm/binpack.ts";
import express from "express";

const QUEUE_HEARTBEAT_TTL_MS = 10_000;

interface QueueEntry {
  roomId: string;
  uid: string;
  isLarge: boolean;
  region: string;
  enqueuedAt: number;
  lastSeen: number;
}

const app = express();
const vmManagers = getBgVMManagers();
const queues = new Map<string, QueueEntry[]>();

app.use(express.json());

function queueKey(isLarge: boolean, region: string): string {
  return `${isLarge ? "large" : "std"}:${region || "any"}`;
}

function pruneQueues(now = Date.now()): void {
  for (const [key, list] of queues.entries()) {
    const active = list.filter(
      (entry) => now - entry.lastSeen <= QUEUE_HEARTBEAT_TTL_MS,
    );
    if (active.length === 0) {
      queues.delete(key);
    } else if (active.length !== list.length) {
      queues.set(key, active);
    }
  }
}

function removeRoomFromQueues(roomId: string): void {
  if (!roomId) {
    return;
  }
  for (const [key, list] of queues.entries()) {
    const next = list.filter((entry) => entry.roomId !== roomId);
    if (next.length === 0) {
      queues.delete(key);
    } else if (next.length !== list.length) {
      queues.set(key, next);
    }
  }
}

function getQueueCountForPool(mgr: VMManager): number {
  pruneQueues();
  let count = 0;
  for (const list of queues.values()) {
    for (const entry of list) {
      if (
        entry.isLarge === mgr.getIsLarge() &&
        (!entry.region || entry.region === mgr.getRegion())
      ) {
        count += 1;
      }
    }
  }
  return count;
}

Object.values(vmManagers).forEach((manager) => {
  if (manager) {
    manager.setQueueCountProvider(() => getQueueCountForPool(manager));
    manager.runBackgroundJobs();
  }
});

app.post("/assignVM", async (req, res) => {
  try {
    const isLarge = Boolean(req.body.isLarge);
    const region = String(req.body.region || "");
    const roomId = String(req.body.roomId || "");
    const uid = String(req.body.uid || "");

    const now = Date.now();
    pruneQueues(now);

    const key = queueKey(isLarge, region);
    let queue = queues.get(key);
    if (!queue) {
      queue = [];
      queues.set(key, queue);
    }

    let entryIndex = queue.findIndex((e) => e.roomId === roomId);
    if (entryIndex >= 0) {
      queue[entryIndex].lastSeen = now;
    } else {
      queue.push({
        roomId,
        uid,
        isLarge,
        region,
        enqueuedAt: now,
        lastSeen: now,
      });
      entryIndex = queue.length - 1;
    }

    const position = entryIndex + 1;
    const queueLength = queue.length;

    // Strict FIFO: only the head of the queue attempts to claim a VM
    if (position === 1) {
      const pools = Object.values(vmManagers).filter((mgr) => {
        return (
          mgr.getIsLarge() === isLarge &&
          (mgr.getRegion() === region || !region)
        );
      });
      for (const pool of pools) {
        console.log(
          "try assignVM from pool:",
          pool.getPoolName(),
          roomId,
          uid,
        );
        const vm = await pool.assignVM(roomId, uid);
        if (vm) {
          removeRoomFromQueues(roomId);
          const remaining = queues.get(key)?.length ?? 0;
          res.json({ vm, position: 0, queueLength: remaining });
          return;
        }
      }
    }

    res.json({ vm: null, position, queueLength });
  } catch (e) {
    console.warn(e);
    res.status(500).end();
  }
});

app.post("/cancelVM", (req, res) => {
  const roomId = String(req.body?.roomId || "");
  if (roomId) {
    removeRoomFromQueues(roomId);
  }
  res.status(204).end();
});

app.post("/releaseVM", async (req, res) => {
  try {
    const pool =
      vmManagers[
        req.body.provider + (req.body.isLarge ? "Large" : "") + req.body.region
      ];
    if (req.body.id) {
      await pool?.resetVM(req.body.id, req.body.roomId);
    }
    res.end();
  } catch (e) {
    console.warn(e);
    res.status(500).end();
  }
});

app.get("/stats", async (_req, res) => {
  const vmManagerStats: AnyDict = {};
  for (const [key, vmManager] of Object.entries(vmManagers)) {
    const availableVBrowsers = await vmManager?.getAvailableVBrowsers();
    const stagingVBrowsers = await vmManager?.getStagingVBrowsers();
    const size = await vmManager?.getCurrentSize();
    if (key && vmManager) {
      vmManagerStats[key] = {
        availableVBrowsers,
        stagingVBrowsers,
        availableCount: await vmManager.getAvailableCount(),
        stagingCount: await vmManager.getStagingCount(),
        bufferSize: vmManager.getTargetBuffer(),
        arrivalRatePerMin: Number(vmManager.getArrivalRatePerMin().toFixed(2)),
        avgBootTimeMs: vmManager.getAvgBootTimeMs(),
        queuedCount: vmManager.getQueuedCount(),
        size,
        ...(vmManager instanceof BinPackVMManager
          ? { cluster: vmManager.getClusterStats() }
          : {}),
      };
    }
  }
  res.json(vmManagerStats);
});

app.get("/isFreePoolFull", async (_req, res) => {
  const freePools = Object.values(vmManagers).filter((mgr) => {
    return mgr?.getIsLarge() === false && mgr?.getLimitSize() > 0;
  });
  const fullResult = await Promise.all<boolean>(
    freePools.map(async (freePool) => {
      let isFull = false;
      if (freePool) {
        const availableCount = await freePool.getAvailableCount();
        const limitSize = freePool?.getLimitSize() ?? 0;
        const currentSize = await freePool.getCurrentSize();
        isFull = Boolean(
          limitSize > 0 &&
            (Number(availableCount) === 0 ||
              Number(currentSize) - Number(availableCount) > limitSize * 0.95),
        );
      }
      return isFull;
    }),
  );
  const isFull = Boolean(freePools.length && fullResult.every(Boolean));
  res.json({ isFull });
});

app.post("/updateSnapshot", async (req, res) => {
  const pool = vmManagers[req.body.provider + req.body.region];
  const result = await pool?.updateSnapshot();
  res.send(result?.toString() + "\n");
});

app.listen(config.VMWORKER_PORT, () => {
  console.log("vmWorker listening on %s", config.VMWORKER_PORT);
});
