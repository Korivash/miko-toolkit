import type {
  MikoGatewayBridge,
  MikoLogger,
  MikoModule,
  MikoModuleContext,
  MikoNodeOptions,
  MikoPlayerCreateOptions,
  MikoSearchOptions,
  MikoSearchResult,
  MikoSourcePlugin,
} from "../types.js";
import { normalizeSearch } from "./MikoSearchNormalizer.js";
import { MikoLavalinkNode, type MikoNodeHealth } from "./MikoLavalinkNode.js";
import { rankAvailableNodes, type MikoNodeSelectOptions } from "../link/MikoNodeManager.js";
import { lookupKind, patience, type NodeCover } from "../link/NodeCover.js";
import { MikoPlayer } from "./MikoPlayer.js";
import { routeRawVoicePacket } from "./VoiceGatewayRouter.js";

export interface MikoAudioModuleOptions {
  bridge: MikoGatewayBridge;
  nodes: MikoNodeOptions[];
  plugins?: MikoSourcePlugin[];
  defaultSearchEngine?: string;
  retryCount?: number;
  retryDelayMs?: number;
  cover?: NodeCover;
}

export class MikoAudioModule implements MikoModule {
  readonly id = "audio";
  readonly nodes = new Map<string, MikoLavalinkNode>();
  readonly players = new Map<string, MikoPlayer>();
  readonly plugins = new Map<string, MikoSourcePlugin>();
  private logger!: MikoLogger;
  private generation = 0;
  private started = false;
  private stopping: Promise<void> | null = null;
  private detachRaw?: () => void;
  private rawSubscribed = false;

  constructor(private readonly options: MikoAudioModuleOptions) {
    for (const plugin of options.plugins ?? []) this.plugins.set(plugin.id, plugin);
  }

  start(context: MikoModuleContext): void {
    if (this.started) return;
    if (this.stopping) throw new Error("Audio module is stopping.");
    this.started = true;
    this.logger = context.logger;
    for (const nodeOptions of this.options.nodes) {
      const node = new MikoLavalinkNode(nodeOptions, this.options.bridge, context.logger, {
        retryCount: this.options.retryCount ?? Infinity,
        retryDelayMs: this.options.retryDelayMs ?? 3000,
      });
      node.on("playerPacket", (packet) => {
        const guildId = String((packet as { guildId?: string }).guildId ?? "");
        const player = this.players.get(guildId);
        if (player?.node === node) player.handleLavalinkPacket(packet as Record<string, unknown>);
      });
      this.nodes.set(nodeOptions.name, node);
      node.connect();
    }

    if (!this.rawSubscribed) {
      const detach = this.options.bridge.onRaw((packet) => {
        if (this.started) this.handleRawGateway(packet);
      });
      this.rawSubscribed = true;
      if (typeof detach === "function")
        this.detachRaw = () => {
          detach();
          this.rawSubscribed = false;
        };
    }
  }

  stop(): void {
    void this.stopAsync().catch((error) =>
      this.logger?.error("MikoAudioModule", "Audio shutdown failed.", { message: String(error) }),
    );
  }

  stopAsync(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.generation += 1;
    this.started = false;
    this.detachRaw?.();
    this.detachRaw = undefined;
    const players = [...this.players.values()];
    const nodes = [...this.nodes.values()];
    for (const player of players) player.node.untrackPlayer(player);
    this.players.clear();
    this.nodes.clear();
    this.stopping = Promise.allSettled(players.map((player) => player.destroy()))
      .then(() => {
        for (const node of nodes) node.disconnect();
      })
      .finally(() => {
        this.stopping = null;
      });
    return this.stopping;
  }

  async createPlayer(options: MikoPlayerCreateOptions): Promise<MikoPlayer> {
    if (this.stopping) throw new Error("Audio module is stopping.");
    const generation = this.generation;
    const existing = this.players.get(options.guildId);
    if (existing) {
      if (existing.state !== "destroyed") return existing;
      await existing.destroy();
      if (generation !== this.generation) throw new Error("Audio module was stopped during player creation.");
      return this.createPlayer(options);
    }
    const node = options.nodeName ? this.nodes.get(options.nodeName) : await this.getLeastUsedNode();
    if (generation !== this.generation) throw new Error("Audio module was stopped during player creation.");
    if (this.players.has(options.guildId)) return this.createPlayer(options);
    if (!node) throw new Error("No Lavalink nodes are available.");
    const player = new MikoPlayer(node, this.options.bridge, options);
    this.players.set(options.guildId, player);
    node.trackPlayer(player);
    player.isOwner = () => !this.players.has(options.guildId) || this.players.get(options.guildId) === player;
    player.once("destroy", () => {
      player.node.untrackPlayer(player);
      if (this.players.get(options.guildId) === player) this.players.delete(options.guildId);
    });
    return player;
  }

  async search(query: string, options: MikoSearchOptions = {}): Promise<MikoSearchResult> {
    const plugin = options.engine ? this.plugins.get(options.engine) : null;
    if (plugin?.search) {
      const result = await plugin.search(query, options);
      if (result?.tracks.length) return result;
    }

    const node = options.nodeName ? this.nodes.get(options.nodeName) : await this.getLeastUsedNode();
    if (!node) throw new Error("No Lavalink nodes are available.");

    const engine = options.engine ?? this.options.defaultSearchEngine ?? "ytsearch";
    const prefix = this.plugins.get(engine)?.searchPrefix ?? engine;
    const identifier = /^https?:\/\//i.test(query) ? query : `${prefix}:${query}`;
    const load = async (from: MikoLavalinkNode) => normalizeSearch(await from.rest.loadTracks(identifier), options);
    return this.options.cover?.covers(node)
      ? this.options.cover.search(
          lookupKind(identifier),
          node,
          this.nodes.values(),
          load,
          options.coverAfterMs ?? patience(identifier),
        )
      : load(node);
  }

  async getLeastUsedNode(options?: MikoNodeSelectOptions): Promise<MikoLavalinkNode | null> {
    const ranked = rankAvailableNodes(this.nodes.values(), options);
    return (this.options.cover ? this.options.cover.prefer(ranked) : ranked)[0] ?? null;
  }

  getFailoverNode(from: MikoLavalinkNode | string): MikoLavalinkNode | null {
    const name = typeof from === "string" ? from : from.options.name;
    return rankAvailableNodes(this.nodes.values(), { exclude: name })[0] ?? null;
  }

  getNodeHealth(now = Date.now()): MikoNodeHealth[] {
    return [...this.nodes.values()].map((node) => node.health(now));
  }

  private handleRawGateway(packet: Record<string, unknown>): void {
    routeRawVoicePacket(packet, this.options.bridge.botId, (guildId) => this.players.get(guildId));
  }
}
