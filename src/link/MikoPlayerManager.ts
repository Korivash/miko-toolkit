import type { EventEmitter } from "node:events";
import type { MikoGatewayBridge, MikoPlayerCreateOptions } from "../types.js";
import type { MikoNodeManager } from "./MikoNodeManager.js";
import { MikoPlayer } from "../audio/MikoPlayer.js";

export class MikoPlayerManager {
  private readonly players = new Map<string, MikoPlayer>();
  private generation = 0;

  constructor(
    private readonly nodes: MikoNodeManager,
    private readonly bridge: MikoGatewayBridge,
    private readonly events?: EventEmitter,
  ) {}

  get size(): number {
    return this.players.size;
  }

  get values(): MikoPlayer[] {
    return [...this.players.values()];
  }

  get(guildId: string): MikoPlayer | undefined {
    return this.players.get(guildId);
  }

  set(guildId: string, player: MikoPlayer): this {
    const previous = this.players.get(guildId);
    if (previous && previous !== player) previous.node.untrackPlayer(previous);
    this.players.set(guildId, player);
    player.node.trackPlayer(player);
    player.isOwner = () => !this.players.has(guildId) || this.players.get(guildId) === player;
    player.once("destroy", () => {
      player.node.untrackPlayer(player);
      if (this.players.get(guildId) === player) this.players.delete(guildId);
    });
    return this;
  }

  delete(guildId: string): boolean {
    const player = this.players.get(guildId);
    if (player) player.node.untrackPlayer(player);
    return this.players.delete(guildId);
  }

  forEach(callback: (player: MikoPlayer, guildId: string) => void): void {
    this.players.forEach(callback);
  }

  async create(options: MikoPlayerCreateOptions): Promise<MikoPlayer> {
    const guildId = options.guildId;
    const generation = this.generation;
    const existing = this.players.get(guildId);
    if (existing) {
      if (existing.state !== "destroyed") return existing;
      await existing.destroy();
      if (generation !== this.generation) throw new Error("Player manager was cleared during player creation.");
      return this.create(options);
    }
    const node = options.nodeName ? this.nodes.get(options.nodeName) : await this.nodes.getLeastUsed();
    if (generation !== this.generation) throw new Error("Player manager was cleared during player creation.");
    if (this.players.has(guildId)) return this.create(options);
    if (!node) throw new Error("No Lavalink nodes are available.");
    const player = new MikoPlayer(node, this.bridge, options, this.events);
    this.set(guildId, player);
    this.events?.emit("playerCreate", player);
    return player;
  }

  async destroy(guildId: string): Promise<void> {
    const leaving = this.players.get(guildId);
    await leaving?.destroy();
    if (this.players.get(guildId) === leaving) this.players.delete(guildId);
  }

  clear(): void {
    this.generation += 1;
    for (const player of this.players.values()) {
      player.node.untrackPlayer(player);
      void player.destroy().catch(() => undefined);
    }
    this.players.clear();
  }
}
