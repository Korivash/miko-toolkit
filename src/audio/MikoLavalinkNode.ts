import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { CLIENT_NAME } from "../clientName.js";
import type { MikoLink } from "../link/MikoLink.js";
import type { MikoGatewayBridge, MikoLogger, MikoNodeOptions } from "../types.js";
import type { MikoPlayer } from "./MikoPlayer.js";
import { MikoRest } from "./MikoRest.js";

export type MikoNodeState = "idle" | "connecting" | "connected" | "disconnected";
export interface MikoNodeStats {
  players: number;
  playingPlayers: number;
  uptime: number;
  memory: Record<string, number>;
  cpu: Record<string, number>;
  frameStats: Record<string, number> | null;
}

export interface MikoNodeHealth {
  name: string;
  reserved: boolean;
  state: MikoNodeState;
  online: boolean;
  hasSession: boolean;
  available: boolean;
  willReconnect: boolean;
  reconnectAttempts: number;
  trackedPlayers: number;
  restoring?: { total: number; pending: number; failed: number; ageMs: number } | null;
  lastRestoration?: { total: number; failed: number; durationMs: number; at: number } | null;
  players: number;
  playingPlayers: number;
  uptimeMs: number;
  lavalinkLoad: number | null;
  memoryUsedBytes: number | null;
  statsAgeMs: number;
  statsStale: boolean;
  frameDeficit: number | null;
  frameNulled: number | null;
}

function isUnanswered(error: Error): boolean {
  if (/failed: \d{3}\b/.test(error.message)) return false;
  const codes = [(error as { code?: unknown }).code, (error as { cause?: { code?: unknown } }).cause?.code].filter(
    (code): code is string => typeof code === "string",
  );
  return (
    /timed out|timeout|socket hang up|other side closed|aborted|fetch failed/i.test(error.message) ||
    codes.some((code) => /^(UND_ERR|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT)/.test(code))
  );
}

export class MikoLavalinkNode extends EventEmitter {
  readonly rest: MikoRest;
  state: MikoNodeState = "idle";
  online = false;
  sessionId: string | null = null;
  stats: MikoNodeStats = {
    players: 0,
    playingPlayers: 0,
    uptime: 0,
    memory: {},
    cpu: {},
    frameStats: null,
  };
  manager?: Pick<MikoLink, "search"> & Partial<Pick<MikoLink, "options" | "preparePlayback" | "nodes">>;
  private socket: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private retry = 0;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  private restoreTimer: NodeJS.Timeout | null = null;
  private restoreAlarmTimer: NodeJS.Timeout | null = null;
  private restorePass: { total: number; failed: number; startedAt: number; pending(): number } | null = null;
  private readonly trackedPlayers = new Set<MikoPlayer>();
  private hasReady = false;
  private statsUpdatedAt = Date.now();
  private hasStats = false;
  private reconnecting = true;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private awaitingPong = false;
  private lastKeepAliveTickAt = 0;
  private lastPongAt = 0;
  private static readonly KEEPALIVE_INTERVAL_MS = 30_000;
  private static readonly KEEPALIVE_STALL_TOLERANCE_MS = 5_000;

  constructor(
    readonly options: MikoNodeOptions,
    private readonly bridge: MikoGatewayBridge,
    private readonly logger: MikoLogger,
    private readonly retryOptions: { retryCount: number; retryDelayMs: number },
  ) {
    super({ captureRejections: true });
    this.on("error", (error: Error) =>
      this.logger.error("MikoLavalinkNode", "Node error.", { message: error.message }),
    );
    this.rest = new MikoRest(
      options,
      () => this.sessionId,
      () => this.handleSessionInvalidated(),
    );
  }

  get selectionLoad(): number {
    return Date.now() - this.statsUpdatedAt <= 90_000 && Number.isFinite(this.stats.players)
      ? Math.max(0, this.stats.players)
      : this.trackedPlayers.size;
  }

  get willReconnect(): boolean {
    return (
      this.reconnecting && (this.retryOptions.retryCount === Infinity || this.retry < this.retryOptions.retryCount)
    );
  }

  /** Connected and past "ready": can take a player now. */
  get available(): boolean {
    return this.state === "connected" && !!this.sessionId;
  }

  health(now = Date.now()): MikoNodeHealth {
    const statsAgeMs = Math.max(0, now - this.statsUpdatedAt);
    const hasStats = this.hasStats;
    const cpu = this.stats.cpu ?? {};
    const memory = this.stats.memory ?? {};
    const frames = this.stats.frameStats;
    return {
      name: this.options.name,
      reserved: this.options.reserved === true,
      state: this.state,
      online: this.online,
      hasSession: !!this.sessionId,
      available: this.available,
      willReconnect: this.willReconnect,
      reconnectAttempts: this.retry,
      trackedPlayers: this.trackedPlayers.size,
      players: hasStats ? this.stats.players : this.trackedPlayers.size,
      playingPlayers: hasStats ? this.stats.playingPlayers : 0,
      uptimeMs: hasStats ? this.stats.uptime : 0,
      lavalinkLoad: hasStats && Number.isFinite(cpu.lavalinkLoad) ? cpu.lavalinkLoad! : null,
      memoryUsedBytes: hasStats && Number.isFinite(memory.used) ? memory.used! : null,
      statsAgeMs,
      statsStale: !hasStats || statsAgeMs > 90_000,
      frameDeficit: frames && Number.isFinite(frames.deficit) ? frames.deficit! : null,
      frameNulled: frames && Number.isFinite(frames.nulled) ? frames.nulled! : null,
      restoring: this.restoration,
      lastRestoration: this.lastRestoration,
    };
  }

  connect(): void {
    if (this.state === "connecting" || this.state === "connected") return;
    this.reconnecting = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const protocol = this.options.secure ? "wss" : "ws";
    const url = `${protocol}://${this.options.host}:${this.options.port}/v4/websocket`;
    this.state = "connecting";
    this.socket = new WebSocket(url, {
      headers: {
        Authorization: this.options.password ?? "youshallnotpass",
        "User-Id": this.bridge.botId ?? "",
        "Client-Name": this.options.userAgent ?? CLIENT_NAME,
      },
    });

    this.bindSocket(this.socket);
  }

  private bindSocket(socket: WebSocket): void {
    this.clearConnectionTimers();
    this.handshakeTimer = setTimeout(
      () => {
        if (this.socket === socket) socket.terminate();
      },
      this.positiveOption(this.options.handshakeTimeoutMs, 15_000),
    );
    this.handshakeTimer.unref();
    socket.on("open", () => {
      if (this.socket !== socket) return;
      this.state = "connected";
      this.online = true;
      this.startKeepAlive(socket);
      this.logger.info("MikoLavalinkNode", `Node '${this.options.name}' connected.`);
      this.emitSafely("connect", this);
    });

    socket.on("message", (data) => {
      if (this.socket !== socket) return;
      try {
        this.handleMessage(String(data));
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        this.logger.error("MikoLavalinkNode", `Node '${this.options.name}' sent an invalid websocket packet.`, {
          message: err.message,
        });
        this.emitSafely("error", err);
      }
    });
    socket.on("error", (error) => {
      if (this.socket !== socket) return;
      if (this.options.reserved) error = new Error("Reserved node connection error.");
      this.logger.error("MikoLavalinkNode", `Node '${this.options.name}' websocket error.`, {
        message: error.message,
      });
      this.emitSafely("error", error);
    });
    socket.on("close", (code, reason) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearConnectionTimers();
      this.stopKeepAlive();
      for (const player of this.trackedPlayers) player.freezePosition?.();
      this.cancelRestoration(this.willReconnect);
      this.sessionId = null;
      this.state = "disconnected";
      this.online = false;
      this.emitSafely("disconnect", this, code, Buffer.from(reason));
      if (this.reconnecting) this.scheduleReconnect();
    });
  }

  disconnect(): void {
    this.reconnecting = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.clearConnectionTimers();
    if (this.sessionId) for (const player of this.trackedPlayers) player.freezePosition?.();
    this.cancelRestoration(false);
    this.stopKeepAlive();
    const socket = this.socket;
    this.socket = null;
    this.sessionId = null;
    this.state = "disconnected";
    this.online = false;
    socket?.close(1000, "Client shutdown");
    if (socket) this.emitSafely("disconnect", this, 1000, Buffer.from("Client shutdown"));
  }

  trackPlayer(player: MikoPlayer): void {
    this.trackedPlayers.add(player);
  }

  untrackPlayer(player: MikoPlayer): void {
    this.trackedPlayers.delete(player);
    player.restoring = false;
  }

  private cancelRestoration(pending: boolean): void {
    if (this.restoreTimer) clearTimeout(this.restoreTimer);
    this.restoreTimer = null;
    if (this.restoreAlarmTimer) clearTimeout(this.restoreAlarmTimer);
    this.restoreAlarmTimer = null;
    this.restorePass = null;
    for (const player of this.trackedPlayers) player.restoring = pending && this.options.restorePlayers !== false;
  }

  get restoration(): { total: number; pending: number; failed: number; ageMs: number } | null {
    const pass = this.restorePass;
    return pass
      ? { total: pass.total, pending: pass.pending(), failed: pass.failed, ageMs: Date.now() - pass.startedAt }
      : null;
  }

  lastRestoration: { total: number; failed: number; durationMs: number; at: number } | null = null;

  private restorePlayers(): void {
    if (this.options.restorePlayers === false) return;
    this.cancelRestoration(true);
    const session = this.sessionId;
    const queue = [...this.trackedPlayers];
    for (const player of queue) player.restoring = true;
    if (!session || !queue.length) return;
    const named = this.options.restoreConcurrency;
    const fixed = typeof named === "number" && Number.isFinite(named) && named > 0;
    const ceiling = Math.min(
      16,
      Math.max(1, Math.floor(fixed ? named : this.positiveOption(this.options.restoreMaxConcurrency, 4))),
    );
    const baseInterval = this.positiveOption(this.options.restoreStartIntervalMs, 200);
    const fastMs = this.positiveOption(this.options.restoreFastMs, 250);
    let level = fixed ? ceiling : 1;
    let fastStreak = 0;
    const interval = () => (fixed ? baseInterval : Math.max(50, Math.floor(baseInterval / level)));
    const adapt = (ok: boolean | undefined, tookMs: number) => {
      if (fixed) return;
      if (ok === true && tookMs <= fastMs) {
        if (++fastStreak >= 5 && level < ceiling) {
          level += 1;
          fastStreak = 0;
        }
      } else if (ok !== undefined) {
        level = 1;
        fastStreak = 0;
      }
    };
    const alarmMs = this.positiveOption(this.options.restoreAlarmMs, 120_000);
    const live = () => this.sessionId === session;
    let active = 0;
    const pass = { total: queue.length, failed: 0, startedAt: Date.now(), pending: () => queue.length + active };
    this.restorePass = pass;
    this.restoreAlarmTimer = setTimeout(() => {
      this.restoreAlarmTimer = null;
      if (!live() || this.restorePass !== pass || pass.pending() === 0) return;
      const detail = { pending: pass.pending(), total: pass.total, ageMs: Date.now() - pass.startedAt };
      this.logger.error("MikoLavalinkNode", "Player restoration is taking too long.", detail);
      this.emitSafely("restoreSlow", this, detail);
    }, alarmMs);
    this.restoreAlarmTimer.unref();
    const finish = () => {
      if (this.restorePass !== pass) return;
      this.restorePass = null;
      if (this.restoreAlarmTimer) clearTimeout(this.restoreAlarmTimer);
      this.restoreAlarmTimer = null;
      this.lastRestoration = {
        total: pass.total,
        failed: pass.failed,
        durationMs: Date.now() - pass.startedAt,
        at: Date.now(),
      };
      this.logger.info("MikoLavalinkNode", "Player restoration finished.", {
        total: pass.total,
        failed: pass.failed,
        durationMs: this.lastRestoration.durationMs,
      });
      this.emitSafely("restoreFinished", this, this.lastRestoration);
    };
    let gate = true;
    const openGateIn = (ms: number, jitter = true) => {
      gate = false;
      if (this.restoreTimer) clearTimeout(this.restoreTimer);
      this.restoreTimer = setTimeout(
        () => {
          this.restoreTimer = null;
          gate = true;
          pump();
        },
        ms + (jitter ? Math.floor(Math.random() * Math.max(1, ms / 4)) : 0),
      );
      this.restoreTimer.unref();
    };
    const pump = () => {
      if (!live() || this.restorePass !== pass) return;
      while (gate && active < level && queue.length) {
        const player = queue.shift()!;
        if (!this.trackedPlayers.has(player)) continue;
        active += 1;
        const serial = level === 1;
        if (queue.length) {
          if (serial) gate = false;
          else openGateIn(interval());
        }
        const startedAt = Date.now();
        let outcome: boolean | undefined;
        void this.restoreOne(player, live)
          .then((ok) => {
            outcome = ok;
            if (ok === false) pass.failed += 1;
          })
          .catch((error: unknown) =>
            this.logger.error("MikoLavalinkNode", "Restoration observer failed.", { message: String(error) }),
          )
          .finally(() => {
            active -= 1;
            if (!live() || this.restorePass !== pass) return;
            adapt(outcome, Date.now() - startedAt);
            if (serial && queue.length) openGateIn(interval(), false);
            else pump();
          });
      }
      if (!queue.length && active === 0) finish();
    };
    pump();
  }

  private async restoreOne(player: MikoPlayer, live: () => boolean): Promise<boolean | undefined> {
    const retries = Math.min(5, Math.max(0, Math.floor(this.options.restoreRetries ?? 2)));
    const mine = () => live() && this.trackedPlayers.has(player);
    await Promise.resolve();
    for (let attempt = 0; ; attempt++) {
      if (!mine()) return undefined;
      try {
        await player.restore();
        if (!mine()) return undefined;
        player.restoring = false;
        this.emitPlayerRecovery(player, "restored", player);
        this.emitSafely("playerRestored", player);
        return true;
      } catch (error) {
        if (!mine()) return undefined;
        const err = error instanceof Error ? error : new Error(String(error));
        if (attempt < retries && isUnanswered(err)) {
          await new Promise<void>((resolve) =>
            setTimeout(resolve, 1_000 * (attempt + 1) + Math.floor(Math.random() * 250)).unref(),
          );
          continue;
        }
        player.restoring = false;
        this.logger.warn("MikoLavalinkNode", "Player restoration failed.", {
          guildId: player.guildId,
          message: err.message,
          attempts: attempt + 1,
        });
        this.emitPlayerRecovery(player, "restoreFailed", player, err);
        this.emitSafely("playerRestoreFailed", player, err);
        return false;
      }
    }
  }

  private emitPlayerRecovery(player: MikoPlayer, event: string, ...args: unknown[]): void {
    for (const listener of player.rawListeners?.(event) ?? []) {
      try {
        void Promise.resolve(listener.apply(player, args)).catch((error) => {
          this.logger.error("MikoLavalinkNode", "Player restoration observer failed.", { message: String(error) });
        });
      } catch (error) {
        this.logger.error("MikoLavalinkNode", "Player restoration observer failed.", { message: String(error) });
      }
    }
  }

  private emitSafely(event: string, ...args: unknown[]): void {
    try {
      this.emit(event, ...args);
    } catch (error) {
      this.logger.error("MikoLavalinkNode", "Node observer failed.", { event, message: String(error) });
    }
  }

  private clearConnectionTimers(): void {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.handshakeTimer = this.stableTimer = null;
  }

  private positiveOption(value: number | undefined, fallback: number): number {
    return value !== undefined && Number.isFinite(value) && value > 0 ? Math.min(value, 2_147_483_647) : fallback;
  }

  private handleMessage(raw: string): void {
    const packet = JSON.parse(raw) as Record<string, unknown>;
    if (packet.op === "ready") {
      if (typeof packet.sessionId !== "string" || !packet.sessionId) throw new Error("Missing ready sessionId.");
      const previousSession = this.sessionId;
      this.sessionId = packet.sessionId;
      this.clearConnectionTimers();
      this.stableTimer = setTimeout(
        () => {
          this.retry = 0;
        },
        this.positiveOption(this.options.reconnectStableMs, 30_000),
      );
      this.stableTimer.unref();
      if (this.hasReady && previousSession !== this.sessionId) this.restorePlayers();
      this.hasReady = true;
      this.emitSafely("ready", this);
    } else if (packet.op === "stats") {
      this.statsUpdatedAt = Date.now();
      this.hasStats = true;
      this.stats = {
        players: Number(packet.players ?? 0),
        playingPlayers: Number(packet.playingPlayers ?? 0),
        uptime: Number(packet.uptime ?? 0),
        memory: (packet.memory as Record<string, number> | undefined) ?? {},
        cpu: (packet.cpu as Record<string, number> | undefined) ?? {},
        frameStats: (packet.frameStats as Record<string, number> | null | undefined) ?? null,
      };
      this.emitSafely("stats", this, packet);
    } else if (packet.op === "event" || packet.op === "playerUpdate") {
      this.emitSafely("playerPacket", packet);
    }
  }

  private startKeepAlive(socket: WebSocket): void {
    this.stopKeepAlive();
    this.awaitingPong = false;
    this.lastKeepAliveTickAt = Date.now();
    this.lastPongAt = this.lastKeepAliveTickAt;
    socket.on("pong", () => {
      if (this.socket && this.socket !== socket) return;
      this.awaitingPong = false;
      this.lastPongAt = Date.now();
    });
    this.keepAliveTimer = setInterval(() => this.runKeepAliveTick(socket), MikoLavalinkNode.KEEPALIVE_INTERVAL_MS);
    this.keepAliveTimer.unref();
  }

  private runKeepAliveTick(socket: WebSocket, now = Date.now()): void {
    if (this.socket && this.socket !== socket) return;
    const lateByMs = now - this.lastKeepAliveTickAt - MikoLavalinkNode.KEEPALIVE_INTERVAL_MS;
    this.lastKeepAliveTickAt = now;
    if (socket.readyState !== WebSocket.OPEN) return;

    if (this.awaitingPong) {
      // After a stall Node runs overdue timers before it reads sockets: the pong may be here, unread.
      if (lateByMs > MikoLavalinkNode.KEEPALIVE_STALL_TOLERANCE_MS) {
        this.logger.warn(
          "MikoLavalinkNode",
          `Node '${this.options.name}' keepalive check ran ${lateByMs}ms late (this process was stalled); not counting the unanswered ping against the socket.`,
        );
      } else {
        this.logger.warn(
          "MikoLavalinkNode",
          `Node '${this.options.name}' missed a keepalive pong (${now - this.lastPongAt}ms since the last one, check ran ${Math.max(0, lateByMs)}ms late); terminating the zombie websocket to force a reconnect.`,
        );
        socket.terminate();
        return;
      }
    }

    this.awaitingPong = true;
    try {
      socket.ping();
    } catch {
      socket.terminate();
    }
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = null;
    this.awaitingPong = false;
  }

  private handleSessionInvalidated(): void {
    if (!this.sessionId) return;
    this.sessionId = null;
    this.logger.warn(
      "MikoLavalinkNode",
      `Node '${this.options.name}' session was rejected by Lavalink (404 Session not found); reconnecting for a fresh session.`,
    );
    if (this.state === "connected" && this.socket) {
      this.socket.terminate();
    }
  }

  private reconnectDelay(attempt: number): number {
    const cap = this.positiveOption(this.options.reconnectMaxDelayMs, 60_000);
    const base = this.positiveOption(this.retryOptions.retryDelayMs, 3_000);
    const ceiling = Math.min(cap, base * 2 ** Math.min(30, Math.max(0, attempt - 1)));
    return Math.max(1, Math.floor(ceiling * (0.5 + Math.random() * 0.5)));
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.retryOptions.retryCount !== Infinity && this.retry >= this.retryOptions.retryCount) {
      this.emitSafely("closed", this);
      return;
    }
    this.retry += 1;
    const delay = this.reconnectDelay(this.retry);
    this.logger.warn("MikoLavalinkNode", `Node '${this.options.name}' disconnected. Reconnecting in ${delay}ms.`);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
    this.reconnectTimer.unref();
  }
}
