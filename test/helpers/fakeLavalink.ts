import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export const PASSWORD = "test-password";

export interface Play {
  encoded: string;
  position: number;
  voice: boolean;
}

/** Speaks enough of the Lavalink v4 protocol over real HTTP and websockets to run a bot against. */
export async function fakeLavalink(name: string, port = 0) {
  const sockets = new Set<WebSocket>();
  const players = new Map<string, any>();
  const plays: Play[] = [];
  const searches: string[] = [];
  let sessions = 0;
  let refuse: (encoded: string) => boolean = () => false;

  const send = (packet: object) => sockets.forEach((socket) => socket.send(JSON.stringify(packet)));
  const event = (type: string, guildId: string, track: unknown, extra: object) =>
    send({ op: "event", type, guildId, track, ...extra });

  const songs = (identifier: string) => {
    const words = identifier.slice(identifier.indexOf(":") + 1);
    if (words === "nothing") return { loadType: "empty", data: {} };
    const info = { identifier: words, title: words, author: "Test", length: 200_000, isSeekable: true };
    return {
      loadType: "search",
      data: [{ encoded: words, info: { ...info, isStream: false, position: 0, sourceName: "soundcloud" } }],
    };
  };

  const patch = (guildId: string, body: any) => {
    const player = players.get(guildId) ?? {};
    const before = player.track;
    if (body.voice) player.voice = body.voice;
    if (body.paused !== undefined) player.paused = body.paused;
    if (body.track) {
      const { encoded, userData } = body.track;
      player.track = encoded ? { encoded, userData } : null;
      if (encoded) plays.push({ encoded, position: body.position ?? 0, voice: !!player.voice });
      if (!encoded && before) event("TrackEndEvent", guildId, before, { reason: "stopped" });
      if (encoded && refuse(encoded)) {
        const { track } = player;
        player.track = null;
        setImmediate(() => {
          event("TrackExceptionEvent", guildId, track, { exception: { message: "This track is blocked here." } });
          event("TrackEndEvent", guildId, track, { reason: "loadFailed" });
        });
      }
    }
    players.set(guildId, player);
    return { guildId, track: player.track ?? null };
  };

  const http = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://fake");
    const json = (status: number, body?: unknown) => reply(response, status, body);
    if (request.headers.authorization !== PASSWORD) return json(401, { message: "wrong password" });
    if (url.pathname === "/v4/loadtracks") {
      const identifier = url.searchParams.get("identifier") ?? "";
      searches.push(identifier);
      return json(200, songs(identifier));
    }
    const [, session, guildId] = /^\/v4\/sessions\/([^/]+)\/players(?:\/([^/]+))?$/.exec(url.pathname) ?? [];
    if (session !== `${name}-${sessions}`) return json(404, { message: "Session not found" });
    if (!guildId)
      return json(
        200,
        [...players].map(([id, player]) => ({ guildId: id, track: player.track ?? null })),
      );
    if (request.method === "DELETE") {
      players.delete(guildId);
      return json(204);
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    return json(200, patch(guildId, JSON.parse(body)));
  });

  const websockets = new WebSocketServer({ noServer: true });
  http.on("upgrade", (request, socket, head) => {
    if (request.url !== "/v4/websocket" || request.headers.authorization !== PASSWORD) return socket.destroy();
    websockets.handleUpgrade(request, socket, head, (client) => {
      sockets.add(client);
      client.on("close", () => sockets.delete(client));
      players.clear();
      sessions++;
      client.send(JSON.stringify({ op: "ready", resumed: false, sessionId: `${name}-${sessions}` }));
    });
  });
  http.listen(port, "127.0.0.1");
  await once(http, "listening");

  return {
    port: (http.address() as AddressInfo).port,
    connected: () => sessions > 0,
    plays,
    players,
    searches,
    refuse(rule: (encoded: string) => boolean) {
      refuse = rule;
    },
    /** What a running node tells about a song every few seconds. */
    report(guildId: string, position: number) {
      send({ op: "playerUpdate", guildId, state: { time: Date.now(), position, connected: true, ping: 1 } });
    },
    finish(guildId: string) {
      const player = players.get(guildId);
      const { track } = player;
      player.track = null;
      event("TrackEndEvent", guildId, track, { reason: "finished" });
    },
    /** Gone without a goodbye. */
    async crash() {
      for (const socket of sockets) socket.terminate();
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}

function reply(response: ServerResponse, status: number, body?: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

export async function until(condition: () => unknown, what: string, ms = 5_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
