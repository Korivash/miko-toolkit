import { EventEmitter } from "node:events";
import type { MikoLavalinkNode } from "../audio/MikoLavalinkNode.js";
import type { MikoPlayer } from "../audio/MikoPlayer.js";
import { normalizeSearch } from "../audio/MikoSearchNormalizer.js";
import { routeRawVoicePacket } from "../audio/VoiceGatewayRouter.js";
import { ConsoleMikoLogger } from "../logger.js";
import { defaultSourcePlugins } from "../plugins/PrefixSourcePlugin.js";
import type {
  MikoEventMap,
  MikoEventName,
  MikoGatewayBridge,
  MikoLogger,
  MikoNodeOptions,
  MikoPlayerCreateOptions,
  MikoSearchOptions,
  MikoSearchResult,
  MikoSourcePlugin,
  MikoTrack,
} from "../types.js";
import { MikoNodeManager } from "./MikoNodeManager.js";
import { MikoPlayerManager } from "./MikoPlayerManager.js";
import { isYouTube, lookupKind, patience, type NodeCover } from "./NodeCover.js";

export interface MikoRoute {
  primary: string;
  fallback?: string;
  /** `primary` is already the second choice: its search results stay on `fallback ?? primary`. */
  fallbackUsed?: boolean;
}

export interface MikoLinkOptions {
  bridge: MikoGatewayBridge;
  nodes: MikoNodeOptions[];
  /** Default: "deezer", which needs a Lavalink source plugin. */
  defaultSearchEngine?: string;
  /** Added to the built-in search prefixes. */
  plugins?: MikoSourcePlugin[];
  /** Lets nodes stand in for each other. */
  cover?: NodeCover;
  /** Default: Infinity. */
  retryCount?: number;
  /** Default: 3,000. First step of the reconnect backoff. */
  retryDelayMs?: number;
  logger?: MikoLogger;
  /** Decides per guild which node searches and plays, e.g. a reserved one. */
  routePlayback?: (guildId: string, requester: unknown) => Promise<MikoRoute>;
  onRoutingFallback?: () => void;
}

export class MikoLink extends EventEmitter {
  readonly nodes: MikoNodeManager;
  readonly players: MikoPlayerManager;
  readonly plugins = new Map<string, MikoSourcePlugin>();
  readonly logger: MikoLogger;
  private readonly bridge: MikoGatewayBridge;
  private readonly fallbackTracks = new WeakSet<MikoTrack>();
  private readonly detach: Array<() => void> = [];
  private disposed = false;
  private disposing: Promise<void> | null = null;

  constructor(readonly options: MikoLinkOptions) {
    super({ captureRejections: true });
    this.bridge = options.bridge;
    this.logger = options.logger ?? new ConsoleMikoLogger();
    super.on("error", (error: Error) =>
      this.logger.error("MikoLink", "An event listener failed.", { message: error.message }),
    );
    this.nodes = new MikoNodeManager(
      this.bridge,
      this.logger,
      { retryCount: options.retryCount ?? Infinity, retryDelayMs: options.retryDelayMs ?? 3_000 },
      options.cover,
    );
    this.nodes.onNodeAdd((node) => this.wireNode(node));
    this.players = new MikoPlayerManager(this.nodes, this.bridge, this);
    for (const plugin of [...defaultSourcePlugins(), ...(options.plugins ?? [])]) this.use(plugin);

    // A bridge without unsubscribe functions must not keep a forgotten link alive.
    const self = new WeakRef<MikoLink>(this);
    const live = () => {
      const link = self.deref();
      return link?.disposed ? undefined : link;
    };
    const subscriptions = [
      this.bridge.onceReady(() => options.nodes.forEach((node) => live()?.nodes.add(node))),
      this.bridge.onRaw((packet) => {
        const link = live();
        if (link) routeRawVoicePacket(packet, link.bridge.botId, (guildId) => link.players.get(guildId));
      }),
    ];
    for (const unsubscribe of subscriptions) if (unsubscribe) this.detach.push(unsubscribe);
  }

  /** Leaves every channel, then closes the nodes. */
  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.disposed = true;
    for (const unsubscribe of this.detach.splice(0)) unsubscribe();
    const players = this.players.values;
    this.players.clear();
    this.disposing = Promise.allSettled(players.map((player) => player.destroy())).then(() => this.nodes.clear());
    return this.disposing;
  }

  use(plugin: MikoSourcePlugin): this {
    this.plugins.set(plugin.id, plugin);
    return this;
  }

  async create(options: MikoPlayerCreateOptions): Promise<MikoPlayer> {
    if (this.disposed) throw new Error("MikoLink is disposed.");
    return this.players.create(options);
  }

  async destroy(guildId: string): Promise<void> {
    await this.players.destroy(guildId);
  }

  async search(query: string, options: MikoSearchOptions = {}): Promise<MikoSearchResult> {
    if (options.guildId && this.options.routePlayback) return this.searchRouted(options.guildId, query, options);

    const engine = options.engine ?? this.options.defaultSearchEngine ?? "deezer";
    const custom = options.engine ? await this.plugins.get(engine)?.search?.(query, options) : null;
    if (custom?.tracks.length) return custom;

    const node = options.nodeName ? this.nodes.get(options.nodeName) : await this.nodes.getLeastUsed();
    if (!node) throw new Error("No Lavalink nodes are available.");
    const complete = /^https?:\/\/|^[a-z0-9_]+(?:search|rec):/i.test(query);
    const identifier = complete ? query : `${this.plugins.get(engine)?.searchPrefix ?? engine}:${query}`;
    const load = async (from: MikoLavalinkNode) => normalizeSearch(await from.rest.loadTracks(identifier), options);
    const { cover } = this.options;
    if (!cover?.covers(node)) return load(node);
    return cover.search(
      lookupKind(identifier),
      node,
      this.nodes.values,
      load,
      options.coverAfterMs ?? patience(identifier),
    );
  }

  private async searchRouted(guildId: string, query: string, options: MikoSearchOptions): Promise<MikoSearchResult> {
    const route = await this.options.routePlayback!(guildId, options.requester);
    const searchOn = (nodeName: string) => this.search(query, { ...options, guildId: undefined, nodeName });
    try {
      const result = await searchOn(route.primary);
      if (route.fallbackUsed) for (const track of result.tracks) this.fallbackTracks.add(track);
      if (result.tracks.length || !route.fallback) return result;
    } catch (error) {
      if (!route.fallback) throw error;
    }
    this.options.onRoutingFallback?.();
    const result = await searchOn(route.fallback);
    for (const track of result.tracks) this.fallbackTracks.add(track);
    return result;
  }

  /** @internal Picks the node and a playable copy before the current song is touched. */
  async preparePlayback(guildId: string, track: MikoTrack, shouldResolve: boolean) {
    const route = await this.options.routePlayback!(guildId, track.requester);
    const searchOrFail = async (query: string, options?: MikoSearchOptions) => {
      const result = await this.search(query, options);
      if (!result.tracks.length) throw new Error("Track did not resolve.");
      return result;
    };
    const resolve = async (nodeName: string) => {
      const node = this.nodes.get(nodeName);
      if (!node?.online || !node.sessionId) throw new Error("Playback node unavailable.");
      const playable = shouldResolve
        ? await track.resolver({ search: searchOrFail }, { requester: track.requester, nodeName })
        : track;
      if (!playable.encoded) throw new Error("Track did not resolve.");
      return { node, track: playable };
    };
    if (this.fallbackTracks.delete(track)) return resolve(route.fallback ?? route.primary);
    const chosen = this.nodes.get(route.primary);
    const kind = shouldResolve || isYouTube(track) ? "youtubePlay" : "other";
    const primary = chosen && this.options.cover?.nodeForPlay(chosen, this.nodes.values, kind).options.name;
    try {
      return await resolve(primary ?? route.primary);
    } catch (error) {
      if (!route.fallback) throw error;
      this.options.onRoutingFallback?.();
      return resolve(route.fallback);
    }
  }

  private wireNode(node: MikoLavalinkNode): void {
    node.manager = this;
    node.on("connect", () => this.emit("nodeConnect", node));
    node.on("disconnect", (_node, code: number, reason: Buffer) => this.emit("nodeDisconnect", node, code, reason));
    node.on("closed", () => this.emit("nodeClosed", node));
    node.on("error", (error: Error) => this.emit("nodeError", node, error));
    node.on("playerRestored", (player: MikoPlayer) => this.emit("playerRestored", player));
    node.on("playerRestoreFailed", (player: MikoPlayer, error: Error) =>
      this.emit("playerRestoreFailed", player, error),
    );
    node.on("playerPacket", (packet: Record<string, unknown>) => {
      const player = this.players.get(String(packet.guildId ?? ""));
      if (player?.node === node) player.handleLavalinkPacket(packet);
    });
  }

  override on<K extends MikoEventName>(event: K, listener: (...args: MikoEventMap[K]) => void): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  override once<K extends MikoEventName>(event: K, listener: (...args: MikoEventMap[K]) => void): this {
    return super.once(event, listener as (...args: unknown[]) => void);
  }

  override off<K extends MikoEventName>(event: K, listener: (...args: MikoEventMap[K]) => void): this {
    return super.off(event, listener as (...args: unknown[]) => void);
  }

  override emit<K extends MikoEventName>(event: K, ...args: MikoEventMap[K]): boolean {
    return super.emit(event, ...args);
  }
}
