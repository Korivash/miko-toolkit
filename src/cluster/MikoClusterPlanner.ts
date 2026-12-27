export interface MikoClusterPlanOptions {
  totalClusters: number;
  shardsPerCluster: number;
}

export interface DiscordGatewayBotInfo {
  shards: number;
  session_start_limit?: {
    max_concurrency?: number;
    remaining?: number;
    reset_after?: number;
    total?: number;
  };
}

export class MikoClusterPlanner {
  readonly totalClusters: number;
  readonly shardsPerCluster: number;
  readonly totalShards: number;
  readonly clusterShardMap: ReadonlyMap<number, readonly number[]>;

  private constructor(options: MikoClusterPlanOptions) {
    if (!Number.isSafeInteger(options.totalClusters) || options.totalClusters < 1) {
      throw new Error("totalClusters must be a positive integer.");
    }
    if (!Number.isSafeInteger(options.shardsPerCluster) || options.shardsPerCluster < 1) {
      throw new Error("shardsPerCluster must be a positive integer.");
    }

    this.totalClusters = options.totalClusters;
    this.shardsPerCluster = options.shardsPerCluster;
    this.totalShards = options.totalClusters * options.shardsPerCluster;
    positiveInteger(this.totalShards, "totalShards");

    const map = new Map<number, readonly number[]>();
    for (let clusterId = 1; clusterId <= this.totalClusters; clusterId += 1) {
      const start = (clusterId - 1) * this.shardsPerCluster;
      map.set(
        clusterId,
        Array.from({ length: this.shardsPerCluster }, (_, index) => start + index),
      );
    }
    this.clusterShardMap = map;
  }

  static fixed(options: MikoClusterPlanOptions): MikoClusterPlanner {
    return new MikoClusterPlanner(options);
  }

  static fromGatewayRecommendation(input: {
    gateway: DiscordGatewayBotInfo;
    shardsPerCluster?: number;
    maxClusters?: number;
  }): MikoClusterPlanner {
    const recommendedShards = positiveInteger(input.gateway.shards, "gateway.shards");
    const shardsPerCluster = positiveInteger(input.shardsPerCluster ?? 10, "shardsPerCluster");
    if (input.maxClusters !== undefined) positiveInteger(input.maxClusters, "maxClusters");
    const totalClusters = Math.ceil(recommendedShards / shardsPerCluster);
    const cappedClusters = input.maxClusters ? Math.min(totalClusters, input.maxClusters) : totalClusters;
    const adjustedShardsPerCluster = Math.ceil(recommendedShards / cappedClusters);
    return new MikoClusterPlanner({
      totalClusters: cappedClusters,
      shardsPerCluster: adjustedShardsPerCluster,
    });
  }

  shardsForCluster(clusterId: number): readonly number[] {
    const shards = this.clusterShardMap.get(clusterId);
    if (!shards) throw new Error(`Unknown cluster ${clusterId}.`);
    return shards;
  }

  shardForGuild(guildId: string): number {
    return Number((BigInt(guildId) >> 22n) % BigInt(this.totalShards));
  }

  clusterForGuild(guildId: string): number {
    return Math.floor(this.shardForGuild(guildId) / this.shardsPerCluster) + 1;
  }

  identifyBuckets(maxConcurrency: number): Map<number, number[]> {
    const safeMax = positiveInteger(maxConcurrency, "maxConcurrency");
    const buckets = new Map<number, number[]>();
    for (let shardId = 0; shardId < this.totalShards; shardId += 1) {
      const bucket = shardId % safeMax;
      const current = buckets.get(bucket) ?? [];
      current.push(shardId);
      buckets.set(bucket, current);
    }
    return buckets;
  }

  clusterStartGroups(maxConcurrency: number): number[][] {
    const safeMax = positiveInteger(maxConcurrency, "maxConcurrency");
    const groups: number[][] = [];
    for (let start = 0; start < this.totalShards; start += safeMax) {
      const shardWindow = new Set<number>();
      for (let shardId = start; shardId < Math.min(start + safeMax, this.totalShards); shardId += 1) {
        shardWindow.add(Math.floor(shardId / this.shardsPerCluster) + 1);
      }
      groups.push([...shardWindow].sort((a, b) => a - b));
    }
    return groups;
  }
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive safe integer.`);
  return value;
}
