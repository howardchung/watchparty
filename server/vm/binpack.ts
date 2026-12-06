import { VMManager, type AssignedVM, type VM } from "./base.ts";
import { imageName, type PoolConfig } from "./utils.ts";
import {
  BinPackHostCluster,
  getOrCreateBinPackCluster,
  parseStaticHostList,
} from "./binpackHostCluster.ts";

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
