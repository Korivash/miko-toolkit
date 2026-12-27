import { EventEmitter } from "node:events";
import type {
  MikoFilterOptions,
  MikoGatewayBridge,
  MikoLoopMode,
  MikoPlayOptions,
  MikoPlayerCreateOptions,
  MikoPlayerState,
  MikoTrack,
  MikoVoiceState,
} from "../types.js";
import { MikoFilter } from "./MikoFilter.js";
import { createMikoTrack, isCatalogueTrack } from "./MikoTrackFactory.js";
import type { MikoLavalinkNode } from "./MikoLavalinkNode.js";
import { MikoQueue } from "./MikoQueue.js";
import { isGoneForAll, playKind, within, type NodeCover } from "../link/NodeCover.js";

export interface MikoHeldTrack {
  readonly track: MikoTrack;
  readonly position: number;
  readonly paused: boolean;
}

export interface MikoPlaybackBreak {
  readonly round: number;
  readonly failures: number;
}

const HEARD_MS = 10_000;
const INSTANT_END_MS = 3_000;
const FAILURE_WAITS_MS = [5_000, 15_000, 45_000];
const FAILURES_BEFORE_WAIT = 3;
const FAILURES_BEFORE_BREAK = FAILURES_BEFORE_WAIT + FAILURE_WAITS_MS.length;
const NODE_NOT_READY_MS = 5_000;

const LET_GO_MS = 2_000;

interface MovedSong {
  readonly track: MikoTrack;
  readonly position?: number;
  readonly endTime?: number;
  readonly paused: () => boolean;
  readonly before: { token: string | null; userData: Record<string, unknown> };
  started?: boolean;
}

function isNodeTrouble(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    isAmbiguous(error) ||
    isUnreachable(error) ||
    /session changed|node unavailable|no lavalink nodes|node request failed|superseded|ownership changed/i.test(message)
  );
}

let playerInstance = 0;
class UnplayableTrackError extends Error {}

function isAmbiguous(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/failed: \d{3}\b/.test(message)) return false;
  return (
    isUnreachable(error) ||
    /timed out|socket hang up|other side closed|aborted|fetch failed/i.test(message) ||
    errorCodes(error).some((code) => /^(UND_ERR|ECONNRESET|EPIPE|ETIMEDOUT)/.test(code))
  );
}

function errorCodes(error: unknown): string[] {
  const own = (error as { code?: unknown } | null)?.code;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return [own, cause].filter((code) => code !== undefined && code !== null).map(String);
}

function isUnreachable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/failed: \d{3}\b/.test(message)) return false;
  if (/is offline|has no active session/i.test(message)) return true;
  const codes = errorCodes(error);
  if (
    codes.some((code) =>
      /^(ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT)$/.test(code),
    )
  )
    return true;
  return /fetch failed/i.test(message) && codes.length === 0;
}

export class MikoPlayer extends EventEmitter {
  readonly guildId: string;
  textChannelId: string;
  readonly shardId: number;
  readonly queue: MikoQueue;
  readonly filter = new MikoFilter(this);
  readonly data = new Map<string, unknown>();
  voiceChannelId: string | null;
  voice: MikoVoiceState = {};
  volume: number;
  paused = false;
  playing = false;
  position = 0;
  track: string | null = null;
  loop: MikoLoopMode = "none";
  state: MikoPlayerState = "connected";
  restoring = false;
  isOwner?: () => boolean;
  private destroyed = false;
  private destroyPromise: Promise<void> | null = null;
  private readonly pendingUpdates = new Set<Promise<unknown>>();
  private updateTail: Promise<void> | null = null;
  private playGeneration = 0;
  /** Changes with every play, pause, seek, skip or stop. */
  transportRevision = 0;
  /** Like `transportRevision`, but only for what a person asked for. */
  userRevision = 0;
  get playPending() {
    return this.preparing !== null;
  }
  private readonly instanceId = ++playerInstance;
  private playbackToken: string | null = null;
  private playbackUserData: Record<string, unknown> = {};
  private readonly retiredTracks: Array<{ token: string | null; track: MikoTrack }> = [];
  private voiceGeneration = 0;
  private positionUpdatedAt = Date.now();
  private positionFrozen = false;
  lastPlayerUpdateAt: number | null = null;
  lastPlayerUpdateConnected: boolean | null = null;
  private stopping = false;
  stopRevision = 0;
  get stopPending() {
    return this.stopping;
  }
  private stopAccepted = false;
  private preparing: {
    generation: number;
    track: MikoTrack | null | undefined;
    options: MikoPlayOptions;
    done: boolean;
  } | null = null;
  private readonly selfDeaf: boolean;
  private readonly selfMute: boolean;
  private voiceConnected = false;
  private voiceJoinTimer: NodeJS.Timeout | null = null;
  private voiceJoinAttempts = 0;
  private static readonly VOICE_JOIN_TIMEOUT_MS = 10_000;
  private static readonly VOICE_JOIN_MAX_ATTEMPTS = 3;
  private dropLoopGeneration: number | undefined;
  private heldTrack: MikoHeldTrack | null = null;
  private heldGeneration = -1;
  private playFrom = 0;
  private playStartedAt = 0;
  private failures = 0;
  private breakRound = 0;
  private restState: {
    track: MikoTrack;
    delay: number | null;
    timer: NodeJS.Timeout | null;
    onBreak: MikoPlaybackBreak | null;
  } | null = null;
  private tryNow = false;
  private readonly rescued = new WeakSet<MikoTrack>();
  private moving: { generation: number } | null = null;
  private rescuedFrom: MikoLavalinkNode | null = null;
  private playNoted: "heard" | "failed" | null = "failed";

  private get cover(): NodeCover | undefined {
    return this.node.manager?.options?.cover;
  }

  private get inMove(): boolean {
    return !this.destroyed && this.moving?.generation === this.playGeneration;
  }

  /** A song the node let go of. `resumeHeld()` or `resume()` continues it. */
  get held(): MikoHeldTrack | null {
    const held = this.heldTrack;
    return held && !this.destroyed && this.heldGeneration === this.playGeneration && this.queue.current === held.track
      ? held
      : null;
  }

  private get rest() {
    const rest = this.restState;
    return rest && this.held?.track === rest.track ? rest : null;
  }

  /** Waiting before the next try, because several songs in a row failed. */
  get resting(): boolean {
    return this.rest !== null;
  }

  /** Set when the player gave up. A play, resume or skip ends it, or `retryBreakAfter()`. */
  get onBreak(): MikoPlaybackBreak | null {
    return this.rest?.onBreak ?? null;
  }

  constructor(
    public node: MikoLavalinkNode,
    private readonly bridge: MikoGatewayBridge,
    options: MikoPlayerCreateOptions,
    private readonly events?: EventEmitter,
  ) {
    super();
    this.queue = new MikoQueue(this, events);
    this.guildId = options.guildId;
    this.voiceChannelId = options.voiceChannelId;
    this.textChannelId = options.textChannelId;
    this.shardId = options.shardId;
    this.volume = options.volume ?? 50;
    this.selfDeaf = options.deaf ?? true;
    this.selfMute = options.mute ?? false;
    this.requestVoiceJoin();
  }

  private requestVoiceJoin(): void {
    if (this.destroyed || !this.voiceChannelId) return;
    this.scheduleVoiceJoinTimeout();
    try {
      const result = this.bridge.sendVoiceStateUpdate({
        guildId: this.guildId,
        channelId: this.voiceChannelId,
        shardId: this.shardId,
        selfDeaf: this.selfDeaf,
        selfMute: this.selfMute,
      });
      void Promise.resolve(result).catch((error) => this.reportBackgroundError("voiceJoin", error));
    } catch (error) {
      this.reportBackgroundError("voiceJoin", error);
    }
  }

  private scheduleVoiceJoinTimeout(): void {
    this.clearVoiceJoinTimeout();
    if (this.destroyed) return;
    this.voiceJoinTimer = setTimeout(() => this.handleVoiceJoinTimeout(), MikoPlayer.VOICE_JOIN_TIMEOUT_MS);
    this.voiceJoinTimer.unref();
  }

  private clearVoiceJoinTimeout(): void {
    if (this.voiceJoinTimer) {
      clearTimeout(this.voiceJoinTimer);
      this.voiceJoinTimer = null;
    }
  }

  private handleVoiceJoinTimeout(): void {
    this.voiceJoinTimer = null;
    if (this.destroyed || this.voiceConnected || !this.voiceChannelId) return;

    this.voiceJoinAttempts += 1;
    if (this.voiceJoinAttempts > MikoPlayer.VOICE_JOIN_MAX_ATTEMPTS) {
      this.emitBackground("playerException", this, "Voice connection was never confirmed after repeated retries.", {
        op: "voiceJoinTimeout",
        guildId: this.guildId,
        attempts: this.voiceJoinAttempts,
      });
      return;
    }

    this.voice = {};
    this.voiceGeneration++;
    this.requestVoiceJoin();
  }

  async play(track?: MikoTrack | null, options: MikoPlayOptions = {}): Promise<void> {
    return this.startPlayback(track, options, false);
  }

  private async startPlayback(
    track: MikoTrack | null | undefined,
    options: MikoPlayOptions,
    automatic: boolean,
  ): Promise<void> {
    this.assertNotDestroyed("play");
    if (track === undefined && this.paused && this.track && this.queue.current) return;
    const queueStart = track === undefined;
    const held = this.held;
    if (queueStart && held) options = { ...options, position: options.position ?? this.heldStart(held) };
    if (queueStart) track = this.queue.current ?? this.queue.next();
    if (options.canStart && !options.canStart()) return;
    if (options.automatic && track && !this.track && this.mustRest()) {
      this.queue.current = track;
      this.enterRest(track);
      return;
    }
    if (!automatic && !options.canStart && !options.automatic) this.clearFailures("listener");
    this.clearRest();
    if (!automatic && !options.canStart) this.userRevision++;
    const revision = this.userRevision;
    if (!options.canStart) this.transportRevision++;
    const generation = ++this.playGeneration;
    const attempt = { generation, track, options, done: false };
    this.preparing = attempt;
    try {
      await this.playPrepared(track, options, generation);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const refusedStart = queueStart && !this.track && !isAmbiguous(error);
      if (
        !automatic &&
        !options.canStart &&
        track &&
        !this.destroyed &&
        generation === this.playGeneration &&
        revision === this.userRevision &&
        (refusedStart || error instanceof UnplayableTrackError)
      ) {
        this.emitBackground("trackResolveError", this, track, message);
        if (refusedStart && generation === this.playGeneration && revision === this.userRevision) {
          if (!isNodeTrouble(error)) this.failures++;
          this.playing = false;
          this.paused = true;
          this.queue.current = null;
          if (this.queue.length) this.autoplay();
          else this.emitBackground("queueEmpty", this, this.queue);
        }
      }
      throw error;
    } finally {
      attempt.done = true;
      if (this.preparing === attempt) this.preparing = null;
    }
  }

  private async playPrepared(
    track: MikoTrack | null | undefined,
    options: MikoPlayOptions,
    generation: number,
  ): Promise<void> {
    let playableTrack = track;
    const shouldResolve = !playableTrack?.encoded || isCatalogueTrack(playableTrack);
    if (playableTrack && this.node.manager?.options?.routePlayback) {
      const prepared = await this.node.manager.preparePlayback!(this.guildId, playableTrack, shouldResolve);
      if (this.destroyed || generation !== this.playGeneration) return;
      if (options.canStart && !options.canStart()) return;
      playableTrack = prepared.track;
      if (prepared.node !== this.node) {
        await this.moveToNode(prepared.node, () => generation === this.playGeneration);
      }
    } else if (playableTrack && shouldResolve && this.node.manager) {
      playableTrack = await playableTrack.resolver(this.node.manager, {
        requester: playableTrack.requester,
        nodeName: this.node.options.name,
      });
    }
    if (this.destroyed || generation !== this.playGeneration) return;
    if (options.canStart && !options.canStart()) return;
    if (!playableTrack?.encoded) {
      throw new UnplayableTrackError("No playable track is available.");
    }
    if (this.cover) {
      if (!options.canStart && !options.automatic) this.rescued.delete(playableTrack);
      if (!this.rescued.has(playableTrack) && !this.node.manager?.options?.routePlayback && this.node.manager?.nodes) {
        const node = this.cover.nodeForPlay(this.node, this.node.manager.nodes.values, playKind(playableTrack));
        if (node !== this.node)
          await this.moveToNode(node, () => generation === this.playGeneration).catch(() => undefined);
        if (this.destroyed || generation !== this.playGeneration) return;
        if (options.canStart && !options.canStart()) return;
      }
    }
    this.rescuedFrom = null;
    const before = { token: this.playbackToken, userData: this.playbackUserData };
    if (
      options.replaceCurrent !== true &&
      this.queue.current &&
      this.queue.current !== track &&
      this.queue.current !== playableTrack
    ) {
      this.queue.unshift(this.queue.current);
    }
    if (this.queue.current && this.track) {
      this.retiredTracks.push({ token: this.playbackToken, track: this.queue.current });
      if (this.retiredTracks.length > 25) this.retiredTracks.shift();
    }
    if (options.canStart) this.transportRevision++;
    this.playbackToken = `${this.instanceId}:${generation}`;
    this.playbackUserData = { ...playableTrack.raw?.userData };
    this.queue.current = playableTrack;
    await this.updatePlayer(
      {
        guildId: this.guildId,
        noReplace: options.noReplace,
        playerOptions: {
          track: {
            encoded: playableTrack.encoded,
            userData: { ...this.playbackUserData, __mikoPlaybackId: this.playbackToken },
          },
          volume: this.volume,
          paused: options.pause ?? false,
          position: options.position,
          endTime: options.endTime,
        },
      },
      () => generation === this.playGeneration,
    ).catch(async (error) => {
      if (this.destroyed || generation !== this.playGeneration) return;
      const asked = isAmbiguous(error) ? this.remoteTrack() : null;
      if (asked && (await (this.cover ? within(asked, LET_GO_MS) : asked)) === this.playbackToken) return;
      if (await this.startOnOtherNode(playableTrack, options, error, generation, before)) return;
      if (!this.destroyed && generation === this.playGeneration) throw error;
    });
    if (this.destroyed || generation !== this.playGeneration) return;
    this.paused = options.pause ?? false;
    this.playing = !this.paused;
    this.position = options.position ?? 0;
    this.playFrom = this.position;
    this.playStartedAt = Date.now();
    this.positionUpdatedAt = Date.now();
    this.positionFrozen = false;
    this.track = playableTrack.encoded;
    this.heldTrack = null;
    this.playNoted = null;
    this.emitTrackStart(playableTrack);
  }

  private notePlay(ok: boolean, track = this.queue.current): void {
    if (this.playNoted === "failed" || (ok && this.playNoted) || !this.cover || !track) return;
    this.playNoted = ok ? "heard" : "failed";
    this.cover.notePlay(this.node, playKind(track), ok);
    if (ok && this.rescuedFrom) this.cover.noteSaved(this.rescuedFrom);
    this.rescuedFrom = null;
  }

  private rescueNode(track: MikoTrack): MikoLavalinkNode | null {
    if (this.rescued.has(track) || !this.voiceReady || this.isOwner?.() === false || !this.node.manager?.nodes)
      return null;
    return this.cover?.rescueNode(this.node, this.node.manager.nodes.values, playKind(track)) ?? null;
  }

  private get voiceReady(): boolean {
    return Boolean(this.voice.token && this.voice.endpoint && this.voice.sessionId && this.voiceChannelId);
  }

  private async startOnOtherNode(
    track: MikoTrack,
    options: MikoPlayOptions,
    error: unknown,
    generation: number,
    before: MovedSong["before"],
  ): Promise<boolean> {
    if (!this.cover || this.destroyed || generation !== this.playGeneration || options.noReplace) return false;
    const message = error instanceof Error ? error.message : String(error);
    if (!isAmbiguous(error) && !/failed: \d{3}\b|session changed/i.test(message)) return false;
    this.playNoted = null;
    this.notePlay(false, track);
    const target = this.rescueNode(track);
    if (!target) return false;
    this.rescued.add(track);
    const from = this.node;
    const song: MovedSong = {
      track,
      before,
      position: options.position,
      endTime: options.endTime,
      paused: () => options.pause ?? false,
    };
    const wanted = () => generation === this.playGeneration && options.canStart?.() !== false;
    await this.moveToNode(target, wanted, song).catch(() => undefined);
    if (!song.started) return false;
    this.rescuedFrom = from;
    return true;
  }

  /** Moves the current song to another node of the `NodeCover`, at the same position. Once per start. */
  async rescue(reason: string): Promise<"moved" | "failed" | null> {
    const track = this.queue.current;
    if (this.destroyed || !this.cover || !track?.encoded || !this.track || this.held || this.stopping || this.preparing)
      return null;
    if (isGoneForAll(reason)) return null;
    this.notePlay(false);
    const target = this.rescueNode(track);
    if (!target) return null;

    this.rescued.add(track);
    const from = this.node;
    const loaded = this.track;
    const before = { token: this.playbackToken, userData: this.playbackUserData };
    const reported = Math.max(this.position, this.playFrom);
    const fresh = this.position > this.playFrom && !/stuck|stall/i.test(reason);
    const heard =
      reported +
      (fresh && this.playing && !this.positionFrozen
        ? Math.min(5_000, Math.max(0, Date.now() - this.positionUpdatedAt))
        : 0);
    const position =
      track.isStream || track.isSeekable === false
        ? 0
        : Math.floor(track.duration > 0 ? Math.min(heard, Math.max(0, track.duration - 1_000)) : heard);

    const generation = ++this.playGeneration;
    this.transportRevision++;
    this.position = position;
    this.positionUpdatedAt = Date.now();
    this.positionFrozen = true;
    this.track = null;
    this.playbackToken = `${this.instanceId}:${generation}`;
    const attempt = { generation, track, options: { replaceCurrent: true, position, pause: this.paused }, done: false };
    this.preparing = attempt;
    this.moving = attempt;
    const wanted = () => !this.destroyed && generation === this.playGeneration;
    const song: MovedSong = { track, before, position, paused: () => this.paused };
    try {
      await this.moveToNode(target, wanted, song).catch(() => undefined);
      if (this.destroyed) return null;
      if (generation !== this.playGeneration) {
        if (song.started && !this.track && !this.queue.current && !this.stopping)
          await this.updatePlayer(
            { guildId: this.guildId, playerOptions: { track: { encoded: null } } },
            () => !this.queue.current,
          ).catch(() => undefined);
        return null;
      }
      this.track = song.started ? track.encoded : loaded;
      if (!song.started) return "failed";
      this.position = position;
      this.positionUpdatedAt = Date.now();
      this.positionFrozen = false;
      this.playFrom = position;
      this.playStartedAt = Date.now();
      this.playNoted = null;
      this.rescuedFrom = from;
      return "moved";
    } finally {
      attempt.done = true;
      if (this.preparing === attempt) this.preparing = null;
      if (this.moving === attempt) this.moving = null;
    }
  }

  private rescueFailed(message: string, packet: Record<string, unknown>): boolean {
    const track = this.queue.current;
    const generation = this.playGeneration;
    const result = this.rescue(message);
    if (this.playGeneration === generation || !track) return false;
    void result
      .then((outcome) => {
        if (outcome !== "failed" || this.destroyed || this.queue.current !== track) return;
        this.queue.remember(track);
        this.emitBackground("playerException", this, message, packet);
        if (this.destroyed || this.queue.current !== track) return;
        const dropFromLoop = this.dropLoopGeneration === generation;
        this.dropLoopGeneration = undefined;
        this.finishTrack(
          track,
          { type: "TrackEndEvent", guildId: this.guildId, track: packet.track, reason: "loadFailed" },
          dropFromLoop,
        );
      })
      .catch((error) => this.reportBackgroundError("rescue", error));
    return true;
  }

  async resumeHeld(options: Pick<MikoPlayOptions, "canStart"> = {}): Promise<void> {
    const held = this.held;
    if (!held) return;
    const generation = this.playGeneration + 1;
    try {
      await this.startPlayback(held.track, { ...options, replaceCurrent: true, position: this.heldStart(held) }, false);
    } finally {
      if (!this.destroyed && !this.playing && this.playGeneration === generation && this.queue.current) {
        this.hold(this.queue.current, held.position, held.paused);
      }
    }
  }

  private hold(track: MikoTrack, position: number, paused: boolean): void {
    this.heldTrack = { track, position, paused };
    this.heldGeneration = this.playGeneration;
    this.position = position;
    this.positionUpdatedAt = Date.now();
  }

  private heldStart(held: MikoHeldTrack): number | undefined {
    const { track, position } = held;
    if (track.isStream || track.isSeekable === false || !(position > 0) || position > track.duration - 5_000)
      return undefined;
    return position;
  }

  private heardMs(): number {
    if (this.queue.current?.isStream) return this.playing ? Date.now() - this.playStartedAt : 0;
    return Math.max(0, this.currentPosition() - this.playFrom);
  }

  private clearFailures(by: "played" | "listener"): void {
    const ended = this.breakRound > 0;
    this.failures = 0;
    this.breakRound = 0;
    this.tryNow = false;
    if (ended) this.emitBackground("playbackBreakEnd", this, by);
  }

  private clearRest(): void {
    if (this.restState?.timer) clearTimeout(this.restState.timer);
    this.restState = null;
  }

  private mustRest(): boolean {
    if (this.failures < FAILURES_BEFORE_WAIT) return false;
    if (!this.tryNow) return true;
    this.tryNow = false;
    return false;
  }

  private enterRest(track: MikoTrack): void {
    this.clearRest();
    this.playGeneration++;
    this.transportRevision++;
    this.playing = false;
    this.paused = true;
    this.track = null;
    this.playFrom = 0;
    this.hold(track, 0, true);
    const delay = FAILURE_WAITS_MS[this.failures - FAILURES_BEFORE_WAIT] ?? null;
    const onBreak = delay === null ? { round: ++this.breakRound, failures: this.failures } : null;
    this.restState = { track, delay, timer: null, onBreak };
    if (onBreak) this.emitBackground("playbackBreak", this, onBreak);
    else this.armRest();
  }

  private armRest(delay = this.restState?.delay ?? null): void {
    const rest = this.restState;
    if (!rest || delay === null) return;
    if (rest.timer) clearTimeout(rest.timer);
    rest.timer = setTimeout(() => {
      rest.timer = null;
      if (this.destroyed || this.rest !== rest || !this.voiceChannelId || this.isOwner?.() === false) return;
      if (this.restoring || !this.node.sessionId) return this.armRest(NODE_NOT_READY_MS);
      if (rest.onBreak) this.failures = FAILURES_BEFORE_BREAK - 2;
      this.releaseRest();
    }, delay);
    rest.timer.unref();
  }

  /** For bots that must come back without a listener pressing anything. */
  retryBreakAfter(ms: number): boolean {
    const rest = this.rest;
    if (this.destroyed || !rest?.onBreak) return false;
    rest.delay = ms;
    this.armRest();
    return true;
  }

  /** Plays this one now and keeps the waiting song next. */
  playWhileResting(track: MikoTrack): boolean {
    if (this.destroyed || !this.resting) return false;
    this.releaseRest(track);
    return true;
  }

  private releaseRest(first?: MikoTrack): void {
    const waiting = this.restState!.track;
    this.clearRest();
    this.heldTrack = null;
    this.queue.current = null;
    this.queue.unshift(waiting);
    if (first) this.queue.unshift(first);
    this.tryNow = true;
    this.autoplay();
  }

  setLoop(mode: MikoLoopMode): void {
    this.loop = mode;
  }

  async pause(paused = true): Promise<void> {
    this.assertNotDestroyed("pause");
    if (!paused && this.held) {
      await this.resumeHeld();
      if (this.playing) this.emitBackground("playerResume", this, this.queue.current);
      return;
    }
    this.userRevision++;
    if (this.resting) {
      this.clearFailures("listener");
      this.clearRest();
    }
    if (this.paused === paused && !this.updateTail) return;
    this.transportRevision++;
    await this.updatePlayer({
      guildId: this.guildId,
      playerOptions: { paused },
    });
    if (this.destroyed) return;
    this.position = this.currentPosition();
    this.positionUpdatedAt = Date.now();
    this.paused = paused;
    this.playing = !paused;
    this.emitBackground(paused ? "playerPause" : "playerResume", this, this.queue.current);
  }

  async setVolume(volume: number): Promise<void> {
    this.assertNotDestroyed("set volume");
    if (!Number.isFinite(volume) || volume < 0 || volume > 200) throw new Error("Volume must be 0-200.");
    await this.updatePlayer({
      guildId: this.guildId,
      playerOptions: { volume },
    });
    if (this.destroyed) return;
    this.volume = volume;
  }

  async seek(position: number): Promise<void> {
    this.assertNotDestroyed("seek");
    if (!Number.isFinite(position) || position < 0) throw new Error("Position must be a positive number.");
    this.userRevision++;
    this.transportRevision++;
    await this.updatePlayer({
      guildId: this.guildId,
      playerOptions: { position },
    });
    if (this.destroyed) return;
    this.position = position;
    this.playFrom = position;
    this.positionUpdatedAt = Date.now();
    if (this.held) this.hold(this.held.track, position, this.held.paused);
  }

  async skip(options: { dropFromLoop?: boolean; automatic?: boolean } = {}): Promise<void> {
    this.assertNotDestroyed("skip");
    if (!options.automatic) this.clearFailures("listener");
    this.userRevision++;
    this.transportRevision++;
    if (this.held) {
      this.clearRest();
      this.finishTrack(
        this.held.track,
        { type: "TrackEndEvent", reason: "stopped", guildId: this.guildId },
        options.dropFromLoop === true,
      );
      return;
    }
    if (this.inMove && this.queue.current) {
      this.finishTrack(
        this.queue.current,
        { type: "TrackEndEvent", reason: "stopped", guildId: this.guildId },
        options.dropFromLoop === true,
      );
      return;
    }
    const generation = this.playGeneration;
    if (options.dropFromLoop) this.dropLoopGeneration = generation;
    try {
      await this.updatePlayer({
        guildId: this.guildId,
        playerOptions: { track: { encoded: null } },
      });
    } catch (error) {
      if (options.dropFromLoop && this.dropLoopGeneration === generation) this.dropLoopGeneration = undefined;
      throw error;
    }
  }

  private jumpChain: Promise<unknown> = Promise.resolve();

  /** Plays an upcoming song now. The songs before it stay in the queue. */
  jumpTo(index: number): Promise<void> {
    this.assertNotDestroyed("jump to track");
    if (!Number.isInteger(index) || index < 0 || index >= this.queue.length) {
      return Promise.reject(new RangeError("Queue index is out of bounds."));
    }
    const target = this.queue[index];
    const run = async (): Promise<void> => {
      this.assertNotDestroyed("jump to track");
      const at = this.queue.indexOf(target);
      if (at < 0) throw new RangeError("That track is no longer in the queue.");
      const before = {
        current: this.queue.current,
        previous: [...this.queue.previous],
        token: this.playbackToken,
        userData: this.playbackUserData,
        retired: this.retiredTracks.length,
      };
      this.queue.remove(at);
      if (before.current) {
        this.queue.previous.push(before.current);
        this.queue.trimPrevious();
      }
      const generation = this.playGeneration + 1;
      try {
        await this.play(target, { replaceCurrent: true });
      } catch (error) {
        if (!this.destroyed && this.playGeneration === generation) {
          this.queue.current = before.current;
          this.playbackToken = before.token;
          this.playbackUserData = before.userData;
          if (this.retiredTracks.length > before.retired) this.retiredTracks.length = before.retired;
          this.queue.previous.splice(0, this.queue.previous.length, ...before.previous);
          if (!this.queue.includes(target)) this.queue.splice(Math.min(at, this.queue.length), 0, target);
        }
        throw error;
      }
    };
    const result = this.jumpChain.then(run, run);
    this.jumpChain = result.catch(() => undefined);
    return result;
  }

  /** Skips to an upcoming song. The ones before it move to history. */
  skipThrough(index: number): Promise<void> {
    this.assertNotDestroyed("skip to track");
    if (!Number.isInteger(index) || index < 0 || index >= this.queue.length) {
      return Promise.reject(new RangeError("Queue index is out of bounds."));
    }
    const target = this.queue[index];
    const run = async (): Promise<void> => {
      this.assertNotDestroyed("skip to track");
      const at = this.queue.indexOf(target);
      if (at < 0) throw new RangeError("That track is no longer in the queue.");
      const before = {
        current: this.queue.current,
        previous: [...this.queue.previous],
        token: this.playbackToken,
        userData: this.playbackUserData,
        retired: this.retiredTracks.length,
      };
      const passed: MikoTrack[] = [];
      for (let i = 0; i < at; i++) passed.push(this.queue[i]);
      for (let i = 0; i <= at; i++) this.queue.remove(0);
      if (before.current) this.queue.previous.push(before.current);
      this.queue.previous.push(...passed);
      this.queue.trimPrevious();
      const generation = this.playGeneration + 1;
      try {
        await this.play(target, { replaceCurrent: true });
      } catch (error) {
        if (!this.destroyed && this.playGeneration === generation) {
          this.queue.current = before.current;
          this.playbackToken = before.token;
          this.playbackUserData = before.userData;
          if (this.retiredTracks.length > before.retired) this.retiredTracks.length = before.retired;
          this.queue.previous.splice(0, this.queue.previous.length, ...before.previous);
          const back = [...passed, target].filter((track) => !this.queue.includes(track));
          for (let i = back.length - 1; i >= 0; i--) this.queue.unshift(back[i]);
        }
        throw error;
      }
    };
    const result = this.jumpChain.then(run, run);
    this.jumpChain = result.catch(() => undefined);
    return result;
  }

  previous(): Promise<void> {
    this.assertNotDestroyed("play previous track");
    const run = async (): Promise<void> => {
      this.assertNotDestroyed("play previous track");
      const target = this.queue.previous.at(-1);
      if (!target) throw new Error("No previous track is available.");
      const before = {
        current: this.queue.current,
        token: this.playbackToken,
        userData: this.playbackUserData,
        retired: this.retiredTracks.length,
      };
      this.queue.previous.pop();
      if (before.current) this.queue.unshift(before.current);
      const generation = this.playGeneration + 1;
      try {
        await this.play(target, { replaceCurrent: true });
      } catch (error) {
        if (!this.destroyed && this.playGeneration === generation) {
          this.queue.current = before.current;
          this.playbackToken = before.token;
          this.playbackUserData = before.userData;
          if (this.retiredTracks.length > before.retired) this.retiredTracks.length = before.retired;
          if (before.current && this.queue[0] === before.current) this.queue.shift();
          if (this.queue.previous.at(-1) !== target) this.queue.previous.push(target);
        }
        throw error;
      }
    };
    const result = this.jumpChain.then(run, run);
    this.jumpChain = result.catch(() => undefined);
    return result;
  }

  async stop(destroy = false): Promise<void> {
    this.userRevision++;
    this.transportRevision++;
    if (this.destroyed) return;
    if (destroy) {
      await this.destroy();
      return;
    }
    if (this.stopping) return;
    this.stopping = true;
    this.stopRevision++;
    this.stopAccepted = false;
    const stoppedTrack = this.queue.current;
    const upcoming = [...this.queue];
    const history = [...this.queue.previous];
    const interrupted = this.preparing;
    const generation = ++this.playGeneration;
    try {
      await this.updatePlayer({
        guildId: this.guildId,
        playerOptions: { track: { encoded: null } },
      });
    } catch (error) {
      if (this.destroyed) return;
      let accepted = this.stopAccepted;
      if (!accepted && isAmbiguous(error)) {
        const remote = await this.remoteTrack();
        accepted = this.stopAccepted || remote === null || (remote === undefined && isUnreachable(error));
      }
      if (this.destroyed) return;
      if (!accepted) {
        if (this.playGeneration === generation) {
          this.playGeneration = generation - 1;
          if (interrupted?.done && interrupted.generation === generation - 1) {
            void this.play(interrupted.track, interrupted.options).catch((failure) =>
              this.reportBackgroundError("playAfterFailedStop", failure),
            );
          }
        }
        throw error;
      }
    } finally {
      this.stopping = false;
    }
    if (this.destroyed) return;
    if (this.playGeneration === generation) {
      this.clearRest();
      this.clearFailures("listener");
      this.queue.clearAll(false);
      this.playing = false;
      this.track = null;
    } else {
      for (const track of upcoming) {
        const at = this.queue.indexOf(track);
        if (at >= 0 && track !== this.queue.current) this.queue.splice(at, 1);
      }
      for (const track of history) {
        const at = this.queue.previous.indexOf(track);
        if (at >= 0) this.queue.previous.splice(at, 1);
      }
    }
    this.emitTrackEnd(stoppedTrack, { reason: "stopped", type: "TrackEndEvent", guildId: this.guildId });
    this.emitBackground("playerStop", this);
  }

  private async remoteTrack(): Promise<string | null | undefined> {
    try {
      const players = await this.node.rest.players();
      const mine = players.find((player) => String(player.guildId) === this.guildId);
      const track = mine?.track as { encoded?: string | null; userData?: Record<string, unknown> } | null | undefined;
      if (!track?.encoded) return null;
      const token = track.userData?.__mikoPlaybackId;
      return typeof token === "string" ? token : track.encoded;
    } catch {
      return undefined;
    }
  }

  destroy(): Promise<void> {
    if (this.destroyPromise) return this.destroyPromise;
    if (this.destroyed) return Promise.resolve();
    this.destroyed = true;
    const node = this.node;
    const session = node.sessionId;
    this.playGeneration++;
    this.voiceGeneration++;
    this.clearVoiceJoinTimeout();
    this.clearRest();
    this.queue.clearAll(false);
    this.retiredTracks.length = 0;
    this.voiceChannelId = null;
    this.playing = false;
    this.paused = true;
    this.voice = {};
    this.voiceConnected = false;
    this.track = null;
    this.state = "destroyed";
    this.destroyPromise = (async () => {
      try {
        if (this.isOwner?.() !== false) {
          await this.bridge.sendVoiceStateUpdate({ guildId: this.guildId, channelId: null, shardId: this.shardId });
        }
      } catch (error) {
        this.reportBackgroundError("voiceLeave", error);
      }
      await Promise.allSettled([...this.pendingUpdates]);
      try {
        if (this.isOwner?.() !== false && session === node.sessionId) await node.rest.destroyPlayer(this.guildId);
      } catch (error) {
        this.reportBackgroundError("destroyPlayer", error);
      }
      this.emitBackgroundOn(this, "destroy");
      this.emitBackground("playerDestroy", this);
    })();
    return this.destroyPromise;
  }

  updateVoiceState(state: Partial<MikoVoiceState>): void {
    if (this.destroyed) return;
    const generation = ++this.voiceGeneration;
    this.voiceConnected = false;
    if ("channelId" in state) {
      const previous = this.voiceChannelId;
      const next = state.channelId ?? null;
      this.voiceChannelId = next;
      this.state = next ? "connected" : "disconnected";
      if (previous !== next) {
        this.userRevision++;
        this.voiceJoinAttempts = 0;
        if (next && this.rest && !this.rest.timer) this.armRest();
        this.emitBackground("playerMoved", this, previous, next);
      }
    }
    this.voice = { ...this.voice, ...state };
    if (state.channelId === null) {
      this.voice = {};
      this.voiceConnected = false;
      this.clearVoiceJoinTimeout();
      return;
    }
    if (this.voice.endpoint && this.voice.sessionId && this.voice.token && this.voiceChannelId) {
      this.clearVoiceJoinTimeout();
      if (this.voiceJoinAttempts > MikoPlayer.VOICE_JOIN_MAX_ATTEMPTS) return;
      void this.updatePlayer(
        {
          guildId: this.guildId,
          playerOptions: {
            voice: {
              token: this.voice.token,
              endpoint: this.voice.endpoint,
              sessionId: this.voice.sessionId,
              channelId: this.voiceChannelId,
            },
          },
        },
        () => generation === this.voiceGeneration,
      )
        .then(() => {
          if (this.destroyed || generation !== this.voiceGeneration) return;
          this.voiceConnected = true;
          this.voiceJoinAttempts = 0;
        })
        .catch((error) => {
          if (this.destroyed || generation !== this.voiceGeneration) return;
          const err = error instanceof Error ? error : new Error(String(error));
          this.emitBackground("playerException", this, err.message, {
            op: "voiceUpdate",
            guildId: this.guildId,
            error: err.message,
          });
          this.scheduleVoiceJoinTimeout();
        });
    } else if (this.voiceChannelId) {
      this.scheduleVoiceJoinTimeout();
    }
  }

  handleLavalinkPacket(packet: Record<string, unknown>): void {
    if (this.destroyed) return;
    if (packet.op === "playerUpdate") {
      const state = packet.state as { position?: number; connected?: boolean } | undefined;
      this.lastPlayerUpdateAt = Date.now();
      this.lastPlayerUpdateConnected = typeof state?.connected === "boolean" ? state.connected : null;
      if (typeof state?.position === "number" && !this.held) {
        this.position = state.position;
        this.positionUpdatedAt = Date.now();
        this.positionFrozen = false;
      }
      if ((this.failures || !this.playNoted) && this.track && this.heardMs() >= HEARD_MS) {
        this.notePlay(true);
        if (this.failures) this.clearFailures("played");
      }
      this.emitBackground("playerUpdate", this, packet);
      return;
    }
    if (packet.type === "TrackEndEvent") {
      const reason = String(packet.reason ?? "").toLowerCase();
      if (reason === "replaced") {
        const payload = packet.track as { encoded?: string; userData?: Record<string, unknown> } | undefined;
        const token = payload?.userData?.__mikoPlaybackId;
        const index = this.retiredTracks.findIndex((item) =>
          typeof token === "string" ? item.token === token : item.track.encoded === payload?.encoded,
        );
        if (index !== -1) {
          this.emitTrackEnd(this.retiredTracks.splice(index, 1)[0]!.track, packet);
          return;
        }
      }
      if (this.isStaleTrackEvent(packet)) return;
      if (this.stopping && reason === "stopped") {
        this.stopAccepted = true;
        return;
      }
      const ended = this.queue.current;
      if (reason === "replaced") {
        this.emitTrackEnd(ended, packet);
        return;
      }
      if (!ended) return;
      // Lavalink sends "cleanup" when nobody pulled audio for a while, for instance in an empty channel.
      // The next song would be dropped the same way, so the queue must not advance.
      if (reason === "cleanup") {
        if (this.held || this.playPending) return;
        const paused = this.paused;
        const position = Math.max(this.position, this.playFrom);
        this.playGeneration++;
        this.transportRevision++;
        this.playing = false;
        this.paused = true;
        if (!paused) this.track = null;
        this.hold(ended, position, paused);
        this.emitBackground("trackHeld", this, ended, packet);
        return;
      }
      const dropFromLoop = this.dropLoopGeneration === this.playGeneration;
      this.dropLoopGeneration = undefined;
      this.finishTrack(ended, packet, dropFromLoop);
      return;
    }
    if (packet.type === "TrackExceptionEvent") {
      if (this.isStaleTrackEvent(packet)) return;
      const exception = packet.exception as { message?: string } | undefined;
      const message = exception?.message ?? "Lavalink track exception";
      if (this.rescueFailed(message, packet)) return;
      if (this.queue.current) this.queue.remember(this.queue.current);
      this.emitBackground("playerException", this, message, packet);
      return;
    }
    if (packet.type === "TrackStuckEvent") {
      if (this.isStaleTrackEvent(packet)) return;
      if (this.rescueFailed("Track stuck", packet)) return;
      if (this.queue.current) this.queue.remember(this.queue.current);
      this.emitBackground("trackStuck", this, packet);
      return;
    }
    if (packet.type === "WebSocketClosedEvent") {
      this.emitBackground("playerWebsocketClosed", this, packet);
    }
  }

  private finishTrack(ended: MikoTrack, packet: Record<string, unknown>, dropFromLoop: boolean): void {
    const reason = String(packet.reason ?? "").toLowerCase();
    const heard = this.track ? this.heardMs() : 0;
    if (heard >= HEARD_MS || (reason === "finished" && heard >= INSTANT_END_MS)) this.notePlay(true, ended);
    if (heard >= HEARD_MS) this.clearFailures("played");
    else if (
      reason === "loadfailed" ||
      (reason === "finished" && heard < INSTANT_END_MS && (ended.isStream || ended.duration > HEARD_MS))
    )
      this.failures++;
    this.playGeneration++;
    this.playing = false;
    this.transportRevision++;
    this.paused = true;
    this.track = null;

    if (reason === "loadfailed") {
      this.queue.remember(ended);
      this.queue.current = null;
      if (this.queue.length) this.autoplay();
      else this.emitBackground("queueEmpty", this, this.queue, reason);
      return;
    }

    // Our own skip arrives as "stopped". Looping it would replay the song somebody just skipped.
    const wasExplicitlyStopped = reason === "stopped";

    if (!dropFromLoop && !wasExplicitlyStopped && this.loop === "track" && ended) this.queue.unshift(ended);
    if (!dropFromLoop && this.loop === "queue" && ended) this.queue.push(ended);

    this.queue.remember(ended);

    const endedTrack = ended;
    this.queue.current = null;

    if (this.queue.length) {
      this.emitTrackEnd(endedTrack, packet);
      this.autoplay();
    } else {
      this.emitBackground("queueEmpty", this, this.queue, reason);
    }
  }

  async resume(): Promise<void> {
    await this.pause(false);
  }

  async disconnect(): Promise<void> {
    if (this.destroyed) return;
    this.userRevision++;
    const previous = this.voiceChannelId;
    this.clearVoiceJoinTimeout();
    this.voiceConnected = false;
    this.voiceGeneration++;
    this.clearRest();
    this.voice = {};
    this.voiceChannelId = null;
    this.state = "disconnected";
    await this.bridge.sendVoiceStateUpdate({ guildId: this.guildId, channelId: null, shardId: this.shardId });
    if (previous) this.emitBackground("playerMoved", this, previous, null);
  }

  async connect(): Promise<void> {
    this.assertNotDestroyed("connect");
    if (!this.voiceChannelId) throw new Error("Cannot connect a player without a voice channel.");
    this.voiceJoinAttempts = 0;
    this.voiceGeneration++;
    this.voiceConnected = false;
    this.requestVoiceJoin();
    this.state = "connected";
  }

  setTextChannel(textChannelId: string): void {
    this.textChannelId = textChannelId;
  }

  async setVoiceChannel(voiceChannelId: string): Promise<void> {
    this.userRevision++;
    this.transportRevision++;
    this.assertNotDestroyed("move voice channel");
    const previous = this.voiceChannelId;
    this.voiceChannelId = voiceChannelId;
    this.voiceConnected = false;
    this.voiceGeneration++;
    this.voiceJoinAttempts = 0;
    this.requestVoiceJoin();
    if (previous && previous !== voiceChannelId) this.emitBackground("playerMoved", this, previous, voiceChannelId);
  }

  async setFilter(filter: MikoFilterOptions): Promise<void> {
    this.assertNotDestroyed("set filter");
    await this.filter.set(filter);
  }

  /** Raw player update for anything this class has no method for. */
  async send(payload: Record<string, unknown>): Promise<void> {
    this.assertNotDestroyed("send player update");
    const source =
      "playerOptions" in payload && typeof payload.playerOptions === "object" && payload.playerOptions !== null
        ? (payload.playerOptions as Record<string, unknown>)
        : payload;
    const playerOptions = { ...source };
    const filters = playerOptions.filters;
    if (filters && typeof filters === "object") playerOptions.filters = structuredClone(filters);
    const track = playerOptions.track as { encoded?: string | null; userData?: Record<string, unknown> } | undefined;
    const changesTrack = Boolean(track && "encoded" in track);
    if (changesTrack || "paused" in playerOptions || "position" in playerOptions) {
      this.transportRevision++;
      this.userRevision++;
    }
    const generation = changesTrack ? ++this.playGeneration : this.playGeneration;
    if (typeof track?.encoded === "string") {
      if (this.queue.current && this.track) {
        this.retiredTracks.push({ token: this.playbackToken, track: this.queue.current });
        if (this.retiredTracks.length > 25) this.retiredTracks.shift();
      }
      this.playbackToken = `${this.instanceId}:${generation}`;
      this.playbackUserData = { ...(track.userData ?? this.queue.current?.raw?.userData) };
      playerOptions.track = {
        ...track,
        userData: { ...this.playbackUserData, __mikoPlaybackId: this.playbackToken },
      };
    }
    await this.updatePlayer(
      { guildId: this.guildId, playerOptions },
      changesTrack ? () => generation === this.playGeneration : undefined,
    );
    if (this.destroyed) return;
    if (playerOptions.filters && typeof playerOptions.filters === "object") this.filter.commit(playerOptions.filters);
    if (typeof playerOptions.volume === "number") this.volume = playerOptions.volume;
    if (typeof playerOptions.paused === "boolean") {
      this.position = this.currentPosition();
      this.positionUpdatedAt = Date.now();
      this.paused = playerOptions.paused;
      this.playing = Boolean(this.track) && !this.paused;
    }
    if (changesTrack && generation === this.playGeneration) {
      this.track = track?.encoded ?? null;
      this.position = 0;
      this.positionUpdatedAt = Date.now();
      this.playing = Boolean(this.track) && !this.paused;
      if (this.track && this.queue.current?.encoded !== this.track) {
        this.queue.current = createMikoTrack({ encoded: this.track, userData: this.playbackUserData });
      }
    }
    if (typeof playerOptions.position === "number") {
      this.position = playerOptions.position;
      this.positionUpdatedAt = Date.now();
    }
  }

  async clear(emitEmpty = true): Promise<void> {
    this.userRevision++;
    this.transportRevision++;
    this.playGeneration++;
    this.queue.clearAll(false);
    this.playing = false;
    this.track = null;
    if (emitEmpty) this.emitBackground("queueEmpty", this, this.queue);
  }

  search(query: string, options: { engine?: string; requester?: unknown } = {}) {
    if (!this.node.manager) throw new Error("This player does not belong to a MikoLink.");
    return this.node.manager.search(query, { ...options, guildId: this.guildId, nodeName: this.node.options.name });
  }

  private emitTrackStart(track: MikoTrack): void {
    this.emitBackgroundOn(this, "trackStart", track);
    this.emitBackground("trackStart", this, track);
  }

  private emitTrackEnd(track: MikoTrack | null, packet: Record<string, unknown>): void {
    this.emitBackgroundOn(this, "trackEnd", track);
    this.emitBackground("trackEnd", this, track, packet);
  }

  private isStaleTrackEvent(packet: Record<string, unknown>): boolean {
    const track = packet.track as { encoded?: unknown; userData?: Record<string, unknown> } | undefined;
    const token = track?.userData?.__mikoPlaybackId;
    if (typeof token === "string") return token !== this.playbackToken;
    if (this.inMove) return true;
    const encoded = typeof track?.encoded === "string" ? track.encoded : null;
    const current = this.queue.current?.encoded ?? this.track;
    return Boolean(encoded && encoded !== current);
  }

  private autoplay(): void {
    const budget = this.queue.length;
    void (async () => {
      for (let attempt = 0; attempt < budget && !this.destroyed; attempt++) {
        const next = this.queue.next();
        if (!next) break;
        if (this.mustRest()) return this.enterRest(next);
        const generation = this.playGeneration + 1;
        const revision = this.userRevision;
        try {
          await this.startPlayback(next, { replaceCurrent: true }, true);
          return;
        } catch (error) {
          if (this.destroyed || this.playGeneration !== generation || this.userRevision !== revision) return;
          if (!isNodeTrouble(error)) this.failures++;
          this.emitBackground("trackResolveError", this, next, error instanceof Error ? error.message : String(error));
          this.queue.current = null;
        }
      }
      if (this.destroyed) return;
      this.playing = false;
      this.track = null;
      this.emitBackground("queueEmpty", this, this.queue);
    })().catch((error) => this.reportBackgroundError("autoplayNext", error));
  }

  updatePlayer(
    options: Parameters<MikoLavalinkNode["rest"]["updatePlayer"]>[0],
    isCurrent?: () => boolean,
  ): Promise<void> {
    this.assertNotDestroyed("update player");
    const node = this.node;
    const session = node.sessionId;
    const submit = async () => {
      this.assertNotDestroyed("update player");
      if (isCurrent?.() === false) throw new Error("Player update was superseded.");
      if (this.isOwner?.() === false) throw new Error("Player ownership changed before update.");
      if (this.node !== node || node.sessionId !== session)
        throw new Error("Lavalink session changed before player update (node or session replaced).");
      await node.rest.updatePlayer(options);
      if (this.node !== node || node.sessionId !== session)
        throw new Error("Lavalink session changed during player update (node or session replaced).");
    };
    return this.enqueueUpdate(submit);
  }

  private moveToNode(node: MikoLavalinkNode, isCurrent: () => boolean, song?: MovedSong): Promise<void> {
    return this.enqueueUpdate(async () => {
      if (this.destroyed || !isCurrent() || this.node === node) return;
      if (this.isOwner?.() === false) throw new Error("Player ownership changed before node move.");
      const previous = this.node;
      const previousSession = previous.sessionId;
      const destinationSession = node.sessionId;
      const position =
        this.queue.current?.isStream || this.queue.current?.isSeekable === false ? 0 : this.currentPosition();
      const known = song?.before ?? { token: this.playbackToken, userData: this.playbackUserData };
      const playback = {
        track: { encoded: this.track, userData: { ...known.userData, __mikoPlaybackId: known.token } },
        position,
        paused: this.paused,
        volume: this.volume,
        filters: this.filter.value,
      };
      let sourceDeleted = false;
      let destinationAttempted = false;
      previous.untrackPlayer(this);
      this.node = node;
      node.trackPlayer(this);
      try {
        if (previous.online && previousSession) {
          if (this.cover) {
            sourceDeleted = true;
            await within(
              previous.rest.destroyPlayer(this.guildId).catch(() => undefined),
              LET_GO_MS,
            );
          } else {
            await previous.rest.destroyPlayer(this.guildId);
            sourceDeleted = true;
          }
        }
        if (this.destroyed) return;
        if (this.isOwner?.() === false || this.node !== node || node.sessionId !== destinationSession) {
          throw new Error("Lavalink node or player ownership changed during node move.");
        }
        destinationAttempted = true;
        const connection = {
          ...(!this.cover || this.voiceReady ? { voice: { ...this.voice, channelId: this.voiceChannelId } } : {}),
          filters: this.filter.value,
          volume: this.volume,
        };
        if (song && isCurrent()) await this.startMoved(node, connection, song, isCurrent);
        else await node.rest.updatePlayer({ guildId: this.guildId, playerOptions: connection });
        if (node.sessionId !== destinationSession) throw new Error("Lavalink session changed during node move.");
      } catch (error) {
        if (destinationAttempted && this.isOwner?.() !== false && node.sessionId === destinationSession) {
          await node.rest
            .destroyPlayer(this.guildId)
            .catch((cleanup) => this.reportBackgroundError("moveCleanup", cleanup));
        }
        node.untrackPlayer(this);
        if (this.destroyed || this.isOwner?.() === false) throw error;
        this.node = previous;
        previous.trackPlayer(this);
        if (sourceDeleted && previous.online && previous.sessionId === previousSession) {
          try {
            await previous.rest.updatePlayer({
              guildId: this.guildId,
              playerOptions: {
                ...playback,
                voice: { ...this.voice, channelId: this.voiceChannelId },
              },
            });
          } catch (restoreError) {
            this.reportBackgroundError("moveRollback", restoreError);
          }
        }
        throw error;
      }
    });
  }

  private async startMoved(
    node: MikoLavalinkNode,
    connection: Record<string, unknown>,
    song: MovedSong,
    isCurrent: () => boolean,
  ): Promise<void> {
    const { track } = song;
    const token = this.playbackToken;
    const send = (encoded: string | null) =>
      node.rest.updatePlayer({
        guildId: this.guildId,
        playerOptions: {
          ...connection,
          track: { encoded, userData: { ...this.playbackUserData, __mikoPlaybackId: token } },
          paused: song.paused(),
          position: song.position,
          endTime: song.endTime,
        },
      });
    try {
      await send(track.encoded);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isAmbiguous(error)) {
        if ((await within(this.remoteTrack(), LET_GO_MS)) !== token) throw error;
      } else {
        const found =
          /failed: \d{3}\b/.test(message) && !/session not found/i.test(message)
            ? await this.cover?.findOn(node, track)
            : null;
        if (!isCurrent())
          return void (await node.rest.updatePlayer({ guildId: this.guildId, playerOptions: connection }));
        if (!found) throw error;
        await send(found.encoded);
        track.encoded = found.encoded;
      }
    }
    song.started = true;
  }

  private enqueueUpdate(submit: () => Promise<void>): Promise<void> {
    const pending = this.updateTail ? this.updateTail.catch(() => undefined).then(submit) : submit();
    this.updateTail = pending;
    this.pendingUpdates.add(pending);
    const cleanup = () => {
      this.pendingUpdates.delete(pending);
      if (this.updateTail === pending) this.updateTail = null;
    };
    void pending.then(cleanup, cleanup);
    return pending;
  }

  freezePosition(): void {
    if (this.destroyed || this.positionFrozen) return;
    this.position = this.currentPosition();
    this.positionUpdatedAt = Date.now();
    this.positionFrozen = true;
  }

  private currentPosition(): number {
    const elapsed =
      this.playing && !this.paused && !this.positionFrozen ? Math.max(0, Date.now() - this.positionUpdatedAt) : 0;
    const position = this.position + elapsed;
    const duration = this.queue.current?.duration;
    return duration && !this.queue.current?.isStream ? Math.min(position, duration) : position;
  }

  async restore(): Promise<void> {
    this.transportRevision++;
    if (this.updateTail) await this.updateTail.catch(() => undefined);
    if (this.destroyed) return;
    const generation = this.voiceGeneration;
    const playGeneration = this.playGeneration;
    const current = this.queue.current;
    const position = current?.isStream || current?.isSeekable === false ? 0 : this.currentPosition();
    const { token, endpoint, sessionId } = this.voice;
    const voice =
      token && endpoint && sessionId && this.voiceChannelId
        ? { token, endpoint, sessionId, channelId: this.voiceChannelId }
        : undefined;
    if (!voice) throw new Error("Cannot restore player without complete voice credentials.");
    await this.updatePlayer({
      guildId: this.guildId,
      playerOptions: {
        ...(voice ? { voice } : {}),
        track: {
          encoded: this.resting ? null : (this.track ?? this.queue.current?.encoded ?? null),
          ...(this.playbackToken
            ? { userData: { ...this.playbackUserData, __mikoPlaybackId: this.playbackToken } }
            : {}),
        },
        position,
        paused: this.paused,
        volume: this.volume,
        filters: this.filter.value,
      },
    });
    if (this.destroyed) return;
    if (generation !== this.voiceGeneration || playGeneration !== this.playGeneration) {
      throw new Error("Player state changed during restoration.");
    }
    this.position = position;
    this.positionUpdatedAt = Date.now();
    this.positionFrozen = false;
    if (voice) {
      this.voiceConnected = true;
      this.voiceJoinAttempts = 0;
      this.clearVoiceJoinTimeout();
    }
  }

  private reportBackgroundError(op: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.emitBackground("playerException", this, message, { op, guildId: this.guildId, error: message });
  }

  private emitBackground(event: string, ...args: unknown[]): void {
    if (this.events) this.emitBackgroundOn(this.events, event, ...args);
  }

  private emitBackgroundOn(emitter: EventEmitter, event: string, ...args: unknown[]): void {
    const failed = (error: unknown) => {
      if (event !== "playerException") this.reportBackgroundError(`listener:${event}`, error);
    };
    for (const listener of emitter.rawListeners(event)) {
      try {
        void Promise.resolve(listener.apply(emitter, args)).catch(failed);
      } catch (error) {
        failed(error);
      }
    }
  }

  private assertNotDestroyed(action: string): void {
    if (this.destroyed || this.state === "destroyed") {
      throw new Error(`Cannot ${action}; player '${this.guildId}' is destroyed.`);
    }
  }
}
