import config from "../config.ts";
import { VMManager, type AssignedVM, type VM } from "./base.ts";
import { imageName, type PoolConfig } from "./utils.ts";
import {
  BinPackHostCluster,
  getContainerSpec,
  getOrCreateHetznerBinPackCluster,
} from "./binpackHostCluster.ts";

/**
 * 2-tier bin-packing VMManager.
 *
 * Instead of provisioning 1 cloud VM per session and maintaining warm idle VM
 * buffers, this manager shares a region-wide BinPackHostCluster of larger host
 * VMs and starts/stops isolated vbrowser Docker containers on demand.
 */
export class HetznerBinPack extends VMManager {
  id = "HetznerBinPack";
  size = config.HETZNER_HOST_SERVER_TYPE || "cpx51";
  largeSize = config.HETZNER_HOST_SERVER_TYPE || "cpx51";
  minRetries = 0;
  reuseVMs = false;
  imageId = imageName;

  private cluster: BinPackHostCluster;

  constructor(poolConfig: PoolConfig) {
    super(poolConfig);
    this.cluster = getOrCreateHetznerBinPackCluster(poolConfig.region);
  }

  public getClusterStats = () => {
    return this.cluster.getClusterStats();
  };

  public override getTargetBuffer = () => {
    if (this.getLimitSize() <= 0) {
      return 0;
    }
    const spec = getContainerSpec(this.isLarge);
    const spareCpus = Number(config.BINPACK_SPARE_CPUS) || 4;
    const spareMemMb = Number(config.BINPACK_SPARE_MEM_MB) || 4096;
    return Math.max(
      1,
      Math.min(
        Math.floor(spareCpus / spec.cpus),
        Math.floor(spareMemMb / spec.memMb),
      ),
    );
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
    return this.cluster.getStagingSlotsFor(this.isLarge);
  };

  public override getAvailableVBrowsers = async (): Promise<string[]> => {
    // On-demand containers are created at assignment time rather than pre-staged
    return [];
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
    this.cluster.registerPool({
      poolName: this.getPoolName(),
      isLarge: this.isLarge,
      minSize: this.getMinSize(),
      limitSize: this.getLimitSize(),
      getQueuedCount: () => this.getQueuedCount(),
    });
    this.cluster.start();
  };

  protected startVM = async (_name: string): Promise<string> => {
    throw new Error("HetznerBinPack allocates containers on demand via assignVM");
  };

  protected rebootVM = async (_id: string): Promise<void> => {};

  protected reimageVM = async (_id: string): Promise<void> => {};

  protected terminateVM = async (id: string): Promise<void> => {
    await this.cluster.releaseContainer(this.getPoolName(), id);
  };

  public getVM = async (_id: string): Promise<VM> => {
    throw new Error("HetznerBinPack manages containers via BinPackHostCluster");
  };

  protected listVMs = async (_filter: string): Promise<VM[]> => {
    return [];
  };

  protected powerOn = async (_id: string): Promise<void> => {};

  protected attachToNetwork = async (_id: string): Promise<void> => {};

  protected mapServerObject = (server: any): VM => server;

  public updateSnapshot = async (): Promise<string> => {
    return this.cluster.provider.updateSnapshot(this.region);
  };
}
