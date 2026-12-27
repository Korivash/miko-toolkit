import { request } from "undici";
import { CLIENT_NAME } from "../clientName.js";
import type { MikoNodeOptions } from "../types.js";

export interface LavalinkUpdatePlayerPayload {
  guildId: string;
  noReplace?: boolean;
  playerOptions: Record<string, unknown>;
}

class MissingPlayerError extends Error {}

interface PlaybackState {
  guildId: string;
  paused: boolean;
  track: { encoded: string; info?: { isStream?: boolean } } | null;
  state: { connected: boolean; position: number };
}

export class MikoRest {
  constructor(
    private readonly options: MikoNodeOptions,
    private readonly getSessionId: () => string | null,
    private readonly onSessionInvalid?: () => void,
  ) {}

  async loadTracks(identifier: string): Promise<Record<string, unknown>> {
    const response = await this.call("GET", "/v4/loadtracks", { identifier });
    if (!response) throw new Error("Lavalink returned an empty loadtracks response.");
    return response;
  }

  async decodeTrack(encodedTrack: string): Promise<Record<string, unknown> | null> {
    return this.call("GET", "/v4/decodetrack", { encodedTrack });
  }

  async players(): Promise<Record<string, unknown>[]> {
    const sessionId = this.requireSession();
    const response = await this.call<Record<string, unknown>[]>(
      "GET",
      `/v4/sessions/${encodeURIComponent(sessionId)}/players`,
    );
    return Array.isArray(response) ? response : [];
  }

  /** Null when the node has no such player. Throws when the node could not be asked. */
  async getPlayer(guildId: string): Promise<PlaybackState | null> {
    const sessionId = this.requireSession();
    const player = await this.call<PlaybackState>(
      "GET",
      `/v4/sessions/${encodeURIComponent(sessionId)}/players/${encodeURIComponent(guildId)}`,
    ).catch((error) => {
      if (error instanceof MissingPlayerError) return undefined;
      throw error;
    });
    if (player === undefined) return null;
    if (
      !player ||
      player.guildId !== guildId ||
      typeof player.paused !== "boolean" ||
      typeof player.state?.connected !== "boolean" ||
      !Number.isFinite(player.state.position) ||
      (player.track !== null && !player.track?.encoded)
    ) {
      throw new Error("Incomplete Lavalink player state.");
    }
    const { paused, track, state } = player;
    return { guildId, paused, track, state };
  }

  async updatePlayer(payload: LavalinkUpdatePlayerPayload): Promise<Record<string, unknown> | null> {
    const sessionId = this.requireSession();
    return this.call(
      "PATCH",
      `/v4/sessions/${encodeURIComponent(sessionId)}/players/${encodeURIComponent(payload.guildId)}`,
      { noReplace: String(payload.noReplace ?? false) },
      payload.playerOptions,
    );
  }

  async destroyPlayer(guildId: string): Promise<void> {
    const sessionId = this.requireSession();
    await this.call("DELETE", `/v4/sessions/${encodeURIComponent(sessionId)}/players/${encodeURIComponent(guildId)}`);
  }

  async stats(): Promise<Record<string, unknown> | null> {
    return this.call("GET", "/v4/stats");
  }

  async info(): Promise<Record<string, unknown> | null> {
    return this.call("GET", "/v4/info");
  }

  async routePlannerStatus(): Promise<Record<string, unknown> | null> {
    return this.call("GET", "/v4/routeplanner/status");
  }

  async freeRoutePlannerAddress(address: string): Promise<void> {
    await this.call("POST", "/v4/routeplanner/free/address", {}, { address });
  }

  private requireSession(): string {
    const sessionId = this.getSessionId();
    if (!sessionId) throw new Error(`Lavalink node '${this.options.name}' has no active session.`);
    return sessionId;
  }

  private async call<T = Record<string, unknown>>(
    method: "GET" | "PATCH" | "DELETE" | "POST",
    route: string,
    params: Record<string, string> = {},
    body?: Record<string, unknown>,
  ): Promise<T | null> {
    const protocol = this.options.secure ? "https" : "http";
    const url = new URL(`${protocol}://${this.options.host}:${this.options.port}${route}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

    const configuredTimeout = this.options.requestTimeoutMs;
    const timeoutMs =
      typeof configuredTimeout === "number" && Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? Math.min(configuredTimeout, 2_147_483_647)
        : 10_000;
    const controller = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => {
        const error = new Error(`Lavalink request timed out after ${timeoutMs}ms.`);
        controller.abort(error);
        reject(error);
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        timedOut,
        (async () => {
          const response = await request(url, {
            method,
            signal: controller.signal,
            headers: {
              Authorization: this.options.password ?? "youshallnotpass",
              "Content-Type": "application/json",
              "User-Agent": this.options.userAgent ?? CLIENT_NAME,
            },
            body: body ? JSON.stringify(body) : undefined,
          });

          const text = await response.body.text();
          controller.signal.throwIfAborted();
          if (response.statusCode === 204) return null;
          if (response.statusCode < 200 || response.statusCode >= 300) {
            if (
              method === "GET" &&
              response.statusCode === 404 &&
              route.includes("/players/") &&
              /player not found/i.test(text) &&
              !/session not found/i.test(text)
            )
              throw new MissingPlayerError();
            if (response.statusCode === 404 && route.startsWith("/v4/sessions/") && /session not found/i.test(text)) {
              const activeSession = this.getSessionId();
              if (activeSession && route.startsWith(`/v4/sessions/${encodeURIComponent(activeSession)}/`)) {
                this.onSessionInvalid?.();
              }
            }
            if (route.startsWith("/v4/sessions/")) {
              const reason = /session not found/i.test(text) ? " Session not found" : "";
              throw new Error(`Lavalink ${method} player failed: ${response.statusCode}${reason}`);
            }
            const excerpt = text.length > 300 ? `${text.slice(0, 297)}...` : text;
            throw new Error(`Lavalink ${method} ${route} failed: ${response.statusCode} ${excerpt}`);
          }
          return text ? (JSON.parse(text) as T) : null;
        })(),
      ]);
    } catch (error) {
      if (this.options.reserved && !(error instanceof MissingPlayerError))
        throw new Error("Reserved Lavalink node request failed.");
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }
}
