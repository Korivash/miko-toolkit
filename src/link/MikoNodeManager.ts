import type { MikoGatewayBridge, MikoLogger, MikoNodeOptions } from "../types.js";
import { MikoLavalinkNode, type MikoNodeHealth } from "../audio/MikoLavalinkNode.js";
import type { NodeCover } from "./NodeCover.js";

export interface MikoNodeSelectOptions {
  exclude?: string | string[];
}

export function rankAvailableNodes(
  nodes: Iterable<MikoLavalinkNode>,
  options?: MikoNodeSelectOptions,
): MikoLavalinkNode[] {
  const excluded = [options?.exclude ?? []].flat();
  return [...nodes]
    .filter(({ options: { name, reserved } }) => !reserved && !excluded.includes(name))
    .filter((node) => (node.online || node.state === "connected") && !!node.sessionId)
    .sort((a, b) => a.selectionLoad - b.selectionLoad);
}

export class MikoNodeManager {
  private readonly nodes = new Map<string, MikoLavalinkNode>();
  private onAdd?: (node: MikoLavalinkNode) => void;

  constructor(
    private readonly bridge: MikoGatewayBridge,
    private readonly logger: MikoLogger,
    private readonly retryOptions: { retryCount: number; retryDelayMs: number },
    private readonly cover?: NodeCover,
  ) {}

  get size(): number {
    return this.nodes.size;
  }

  get values(): MikoLavalinkNode[] {
    return [...this.nodes.values()];
  }

  add(options: MikoNodeOptions): MikoLavalinkNode {
    const existing = this.nodes.get(options.name);
    if (existing) return existing;
    const node = new MikoLavalinkNode(options, this.bridge, this.logger, this.retryOptions);
    this.nodes.set(options.name, node);
    this.onAdd?.(node);
    node.connect();
    return node;
  }

  onNodeAdd(listener: (node: MikoLavalinkNode) => void): this {
    this.onAdd = listener;
    for (const node of this.nodes.values()) listener(node);
    return this;
  }

  get(name: string): MikoLavalinkNode | undefined {
    return this.nodes.get(name);
  }

  has(name: string): boolean {
    return this.nodes.has(name);
  }

  remove(name: string): void {
    this.nodes.get(name)?.disconnect();
    this.nodes.delete(name);
  }

  forEach(callback: (node: MikoLavalinkNode, name: string) => void): void {
    this.nodes.forEach(callback);
  }

  async getLeastUsed(options?: MikoNodeSelectOptions): Promise<MikoLavalinkNode> {
    const online = rankAvailableNodes(this.nodes.values(), options);
    if (!online.length) throw new Error("No Lavalink nodes are available.");
    return (this.cover ? this.cover.prefer(online) : online)[0]!;
  }

  /** The best other node, or null. */
  getFailoverNode(from: MikoLavalinkNode | string): MikoLavalinkNode | null {
    const name = typeof from === "string" ? from : from.options.name;
    return rankAvailableNodes(this.nodes.values(), { exclude: name })[0] ?? null;
  }

  health(now = Date.now()): MikoNodeHealth[] {
    return this.values.map((node) => node.health(now));
  }

  clear(): void {
    for (const node of this.nodes.values()) node.disconnect();
    this.nodes.clear();
  }
}
