import { type AssignedVM, VMManager } from "./base.ts";
import config from "../config.ts";
import { Scaleway } from "./scaleway.ts";
import { Hetzner } from "./hetzner.ts";
import { DigitalOcean } from "./digitalocean.ts";
import { Docker } from "./docker.ts";
import { BinPackVMManager } from "./binpack.ts";

// Chromium on ARM: ghcr.io/howardchung/vbrowser/arm-chromium
export const imageName = "howardc93/vbrowser";

export type PoolRegion = "US" | "USW" | "EU";
export type PoolConfig = {
  provider: string;
  isLarge: boolean;
  region: PoolRegion;
  limitSize: number | undefined;
  minSize: number | undefined;
  hostname: string | undefined;
};

function createVMManager(poolConfig: PoolConfig): VMManager {
  let vmManager: VMManager | null = null;
  if (
    config.SCW_SECRET_KEY &&
    config.SCW_ORGANIZATION_ID &&
    config.SCW_IMAGE &&
    poolConfig.provider === "Scaleway"
  ) {
    vmManager = new Scaleway(poolConfig);
  } else if (
    config.HETZNER_TOKEN &&
    config.HETZNER_IMAGE &&
    poolConfig.provider === "Hetzner"
  ) {
    vmManager = new Hetzner(poolConfig);
  } else if (
    config.DO_TOKEN &&
    config.DO_IMAGE &&
    poolConfig.provider === "DO"
  ) {
    vmManager = new DigitalOcean(poolConfig);
  } else if (
    poolConfig.provider === "BinPack" &&
    poolConfig.hostname
  ) {
    vmManager = new BinPackVMManager(poolConfig);
  } else if (
    config.HETZNER_TOKEN &&
    config.HETZNER_HOST_IMAGE &&
    poolConfig.provider === "HetznerBinPack"
  ) {
    vmManager = new BinPackVMManager(poolConfig);
  } else if (poolConfig.provider === "Docker") {
    vmManager = new Docker(poolConfig);
  }
  if (!vmManager) {
    throw new Error("failed to create vmManager");
  }
  return vmManager;
}

export function getVMManagerConfig(): PoolConfig[] {
  return config.VM_MANAGER_CONFIG.split(",")
    .filter(Boolean)
    .map((c) => {
      const split = c.split(":");
      return {
        provider: split[0],
        isLarge: split[1] === "large",
        region: split[2] as PoolRegion,
        minSize: Number(split[3]),
        limitSize: Number(split[4]),
        hostname: split[5],
      };
    });
}

export function getBgVMManagers(): { [key: string]: VMManager } {
  const result: { [key: string]: VMManager } = {};
  const conf = getVMManagerConfig();
  conf.forEach((c) => {
    const mgr = createVMManager(c);
    if (mgr) {
      result[mgr.getPoolName()] = mgr;
    }
  });
  return result;
}

export function getSessionLimitSeconds(isLarge: boolean) {
  return isLarge
    ? config.VBROWSER_SESSION_SECONDS_LARGE
    : config.VBROWSER_SESSION_SECONDS;
}
