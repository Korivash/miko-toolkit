import { Events, type Client } from "discord.js";
import type { MikoGatewayBridge, MikoLogger } from "../types.js";
import { ConsoleMikoLogger } from "../logger.js";

type DiscordLikeClient = Client & {
  ws: {
    shards: Map<number, { send(payload: unknown, important?: boolean): unknown }>;
  };
  shard?: { count?: number | null } | null;
};

export class DiscordJsGatewayBridge implements MikoGatewayBridge {
  private readonly diagnostics = {
    missing: { lastAt: -Infinity, suppressed: 0 },
    failed: { lastAt: -Infinity, suppressed: 0 },
  };

  constructor(
    private readonly client: DiscordLikeClient,
    private readonly logger: MikoLogger = new ConsoleMikoLogger(),
  ) {}

  get shardCount(): number {
    return this.client.shard?.count || this.client.ws.shards.size || 1;
  }

  get botId(): string | null {
    return this.client.user?.id ?? null;
  }

  sendVoiceStateUpdate(options: {
    guildId: string;
    channelId: string | null;
    shardId: number;
    selfDeaf?: boolean;
    selfMute?: boolean;
  }): void {
    const payload = {
      op: 4,
      d: {
        guild_id: options.guildId,
        channel_id: options.channelId,
        self_deaf: options.selfDeaf ?? true,
        self_mute: options.selfMute ?? false,
      },
    };
    const shard = this.client.ws.shards.get(options.shardId);
    if (!shard) {
      this.warn("missing", "No local shard connection; voice state update was dropped.", options);
      return;
    }
    void Promise.resolve(shard.send(payload, false)).catch((error: unknown) => {
      this.warn("failed", "Gateway voice state update failed.", options, error);
    });
  }

  onRaw(listener: (packet: Record<string, unknown>) => void): () => void {
    this.client.on("raw", listener as never);
    return () => {
      this.client.off("raw", listener as never);
    };
  }

  onceReady(listener: () => void): () => void {
    let active = true;
    const cleanup = () => {
      active = false;
      this.client.off(Events.ClientReady, ready);
    };
    const ready = () => {
      if (!active) return;
      cleanup();
      listener();
    };
    this.client.once(Events.ClientReady, ready);
    if (this.client.isReady()) queueMicrotask(ready);
    return cleanup;
  }

  private warn(
    kind: "missing" | "failed",
    message: string,
    options: { shardId: number; guildId: string },
    error?: unknown,
  ): void {
    const state = this.diagnostics[kind];
    const now = Date.now();
    if (now - state.lastAt < 30_000) {
      state.suppressed++;
      return;
    }
    const suppressed = state.suppressed;
    state.lastAt = now;
    state.suppressed = 0;
    try {
      this.logger.warn("DiscordJsGatewayBridge", message, {
        shardId: options.shardId,
        guildId: options.guildId,
        suppressed,
        ...(error === undefined
          ? {}
          : { error: (error instanceof Error ? error.message : String(error)).slice(0, 300) }),
      });
    } catch {}
  }
}
