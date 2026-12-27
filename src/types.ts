import type { MikoLavalinkNode } from "./audio/MikoLavalinkNode.js";
import type { MikoPlayer } from "./audio/MikoPlayer.js";
import type { MikoQueue } from "./audio/MikoQueue.js";

export type MaybePromise<T> = T | Promise<T>;

export type MikoLogLevel = "debug" | "info" | "warn" | "error";

export interface MikoLogger {
  debug(scope: string, message: string, meta?: Record<string, unknown>): void;
  info(scope: string, message: string, meta?: Record<string, unknown>): void;
  warn(scope: string, message: string, meta?: Record<string, unknown>): void;
  error(scope: string, message: string, meta?: Record<string, unknown>): void;
}

export interface MikoModuleContext {
  logger: MikoLogger;
  signal?: AbortSignal;
  data?: Record<string, unknown>;
}

export interface MikoModule {
  readonly id: string;
  readonly dependencies?: readonly string[];
  start(context: MikoModuleContext): MaybePromise<void>;
  stop?(context: MikoModuleContext): MaybePromise<void>;
  stopAsync?(context: MikoModuleContext): MaybePromise<void>;
}

export interface MikoNodeOptions {
  name: string;
  host: string;
  port: number;
  /** Default: "youshallnotpass", the one in Lavalink's example config. */
  password?: string;
  secure?: boolean;
  /** Only used when named explicitly (`nodeName`, `routePlayback`). */
  reserved?: boolean;
  userAgent?: string;
  /** Default: 10,000. Covers headers and body. */
  requestTimeoutMs?: number;
  /** Default: 15,000. Counted until Lavalink says "ready". */
  handshakeTimeoutMs?: number;
  /** Default: 60,000. */
  reconnectMaxDelayMs?: number;
  /** How long a connection must hold before the backoff starts over. Default: 30,000. */
  reconnectStableMs?: number;
  /** Default: true. Put players back after the node lost its session. */
  restorePlayers?: boolean;
  /** Restore exactly this many at once. Unset: start with one, step up while the node is fast. */
  restoreConcurrency?: number;
  /** Ceiling for the automatic step-up. Default: 4. */
  restoreMaxConcurrency?: number;
  /** Default: 200. */
  restoreStartIntervalMs?: number;
  /** An answer within this time counts as fast. Default: 250. */
  restoreFastMs?: number;
  /** Extra tries when the node gave no answer. Default: 2. */
  restoreRetries?: number;
  /** Report a restore pass that is still running after this long. Default: 120,000. */
  restoreAlarmMs?: number;
}

export interface MikoRawTrackInfo {
  identifier?: string;
  isSeekable?: boolean;
  author?: string;
  length?: number;
  isStream?: boolean;
  position?: number;
  title?: string;
  uri?: string;
  artworkUrl?: string;
  isrc?: string;
  sourceName?: string;
}

export interface MikoRawTrack {
  encoded?: string;
  info?: MikoRawTrackInfo;
  pluginInfo?: Record<string, unknown>;
  userData?: Record<string, unknown>;
}

export interface MikoTrack {
  encoded: string | null;
  identifier: string | null;
  title: string;
  author: string;
  uri: string | null;
  /** Milliseconds. */
  duration: number;
  position: number;
  artworkUrl: string | null;
  sourceName: string | null;
  isStream: boolean;
  isSeekable: boolean;
  isPlayable: boolean;
  requester?: unknown;
  pluginInfo: Record<string, unknown>;
  raw: MikoRawTrack;
  getUserData<T = unknown>(): T | undefined;
  resolver(manager: MikoSearcher, options?: MikoSearchOptions): Promise<MikoTrack>;
}

export interface MikoSearcher {
  search(query: string, options?: MikoSearchOptions): Promise<MikoSearchResult>;
}

export type MikoSearchResultType = "track" | "playlist" | "search";

export interface MikoSearchResult {
  type: MikoSearchResultType;
  playlistName?: string;
  tracks: MikoTrack[];
}

export interface MikoSearchOptions {
  guildId?: string;
  engine?: string;
  nodeName?: string;
  requester?: unknown;
  /** With a `NodeCover`: patience with the first node before the second one is asked. */
  coverAfterMs?: number;
}

export type MikoPlayerState = "connected" | "disconnected" | "destroyed";

export interface MikoEventMap {
  nodeConnect: [node: MikoLavalinkNode];
  nodeDisconnect: [node: MikoLavalinkNode, code: number, reason: Buffer];
  nodeError: [node: MikoLavalinkNode, error: Error];
  /** Gave up reconnecting. */
  nodeClosed: [node: MikoLavalinkNode];

  playerCreate: [player: MikoPlayer];
  playerDestroy: [player: MikoPlayer];
  playerMoved: [player: MikoPlayer, oldChannelId: string | null, newChannelId: string | null];
  playerPause: [player: MikoPlayer, track: MikoTrack | null];
  playerResume: [player: MikoPlayer, track: MikoTrack | null];
  playerStop: [player: MikoPlayer];
  playerUpdate: [player: MikoPlayer, data: Record<string, unknown>];
  playerException: [player: MikoPlayer, message: string, data: Record<string, unknown>];
  playerWebsocketClosed: [player: MikoPlayer, data: Record<string, unknown>];
  playerRestored: [player: MikoPlayer];
  playerRestoreFailed: [player: MikoPlayer, error: Error];

  trackStart: [player: MikoPlayer, track: MikoTrack];
  /** Not sent for the last song: that is `queueEmpty`. */
  trackEnd: [player: MikoPlayer, track: MikoTrack | null, data: Record<string, unknown>];
  trackStuck: [player: MikoPlayer, data: Record<string, unknown>];
  trackResolveError: [player: MikoPlayer, track: MikoTrack, message: string];
  /** The node let go of a song nobody was listening to. It waits in `player.held`. */
  trackHeld: [player: MikoPlayer, track: MikoTrack, data: Record<string, unknown>];
  /** Too many songs in a row failed: the player stopped trying and kept the queue. */
  playbackBreak: [player: MikoPlayer, info: { round: number; failures: number }];
  playbackBreakEnd: [player: MikoPlayer, by: "played" | "listener"];

  queueAdd: [player: MikoPlayer, queue: MikoQueue, track: MikoTrack];
  queueRemove: [player: MikoPlayer, queue: MikoQueue, track: MikoTrack];
  queueShuffle: [player: MikoPlayer, queue: MikoQueue];
  queueMove: [player: MikoPlayer, queue: MikoQueue];
  queueClear: [player: MikoPlayer, queue: MikoQueue];
  queueEmpty: [player: MikoPlayer, queue: MikoQueue, endReason?: string];
}

export type MikoEventName = keyof MikoEventMap;

export interface MikoVoiceState {
  token?: string;
  endpoint?: string;
  sessionId?: string;
  channelId?: string | null;
}

export interface MikoPlayerCreateOptions {
  guildId: string;
  voiceChannelId: string;
  textChannelId: string;
  shardId: number;
  volume?: number;
  deaf?: boolean;
  mute?: boolean;
  nodeName?: string;
}

export type MikoLoopMode = "none" | "track" | "queue";

export interface MikoPlayOptions {
  /** Asked again after every wait: return false to call the start off. */
  canStart?: () => boolean;
  /** Your code picked this song, no person did. It then respects the failure waits. */
  automatic?: boolean;
  noReplace?: boolean;
  pause?: boolean;
  position?: number;
  endTime?: number;
  /** Drop the current song instead of putting it back at the front of the queue. */
  replaceCurrent?: boolean;
}

export interface MikoFilterOptions {
  volume?: number;
  equalizer?: ReadonlyArray<{ band: number; gain: number }>;
  karaoke?: Record<string, unknown> | null;
  timescale?: Record<string, unknown> | null;
  tremolo?: Record<string, unknown> | null;
  vibrato?: Record<string, unknown> | null;
  rotation?: Record<string, unknown> | null;
  distortion?: Record<string, unknown> | null;
  channelMix?: Record<string, unknown> | null;
  lowPass?: Record<string, unknown> | null;
}

export interface MikoGatewayBridge {
  readonly shardCount: number;
  readonly botId: string | null;
  sendVoiceStateUpdate(options: {
    guildId: string;
    channelId: string | null;
    shardId: number;
    selfDeaf?: boolean;
    selfMute?: boolean;
  }): void;
  onRaw(listener: (packet: Record<string, unknown>) => void): void | (() => void);
  onceReady(listener: () => void): void | (() => void);
}

export interface MikoSourcePlugin {
  readonly id: string;
  readonly searchPrefix: string;
  search?(query: string, options: MikoSearchOptions): MaybePromise<MikoSearchResult | null>;
}
