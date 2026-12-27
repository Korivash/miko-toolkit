import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { MikoLavalinkNode } from "../src/audio/MikoLavalinkNode.js";
import { MikoAudioModule } from "../src/audio/MikoAudioModule.js";
import { MikoQueue } from "../src/audio/MikoQueue.js";
import { MikoNodeManager, rankAvailableNodes } from "../src/link/MikoNodeManager.js";
import type { MikoGatewayBridge, MikoLogger, MikoNodeOptions } from "../src/types.js";

const logger: MikoLogger = { debug() {}, info() {}, warn() {}, error() {} };
const bridge: MikoGatewayBridge = {
  botId: "bot",
  shardCount: 1,
  onRaw() {},
  onceReady() {},
  sendVoiceStateUpdate() {},
};
const retry = { retryCount: Infinity, retryDelayMs: 1000 };

function node(name: string, extra: Partial<MikoNodeOptions> = {}): MikoLavalinkNode {
  return new MikoLavalinkNode({ name, host: "unused.invalid", port: 2333, ...extra }, bridge, logger, retry);
}

function connected(n: MikoLavalinkNode, players: number, statsAt = Date.now()): MikoLavalinkNode {
  const x = n as any;
  x.state = "connected";
  x.online = true;
  x.sessionId = `session-${n.options.name}`;
  x.hasStats = true;
  x.statsUpdatedAt = statsAt;
  x.stats = {
    players,
    playingPlayers: players,
    uptime: 1000,
    memory: { used: 5 },
    cpu: { lavalinkLoad: 0.25 },
    frameStats: { sent: 1, deficit: 2, nulled: 3 },
  };
  return n;
}

function down(n: MikoLavalinkNode): MikoLavalinkNode {
  const x = n as any;
  x.state = "disconnected";
  x.online = false;
  x.sessionId = null;
  x.retry = 3;
  return n;
}

test("H01 health snapshot reports a fresh connected node without leaking host or password", () => {
  const n = connected(node("main", { password: "secret", host: "10.0.0.5" }), 7);
  const h = n.health();
  assert.equal(h.name, "main");
  assert.equal(h.state, "connected");
  assert.equal(h.online, true);
  assert.equal(h.hasSession, true);
  assert.equal(h.available, true);
  assert.equal(h.players, 7);
  assert.equal(h.playingPlayers, 7);
  assert.equal(h.lavalinkLoad, 0.25);
  assert.equal(h.memoryUsedBytes, 5);
  assert.equal(h.frameDeficit, 2);
  assert.equal(h.frameNulled, 3);
  assert.equal(h.statsStale, false);
  assert.equal(h.reserved, false);
  const text = JSON.stringify(h);
  assert.ok(!text.includes("secret"));
  assert.ok(!text.includes("10.0.0.5"));
});

test("H02 health marks a node with no stats yet as stale and falls back to tracked players", () => {
  const n = node("fresh");
  const x = n as any;
  x.state = "connected";
  x.online = true;
  x.sessionId = "s";
  x.trackedPlayers.add({} as any);
  const h = n.health();
  assert.equal(h.statsStale, true);
  assert.equal(h.players, 1);
  assert.equal(h.trackedPlayers, 1);
  assert.equal(h.lavalinkLoad, null);
  assert.equal(h.uptimeMs, 0);
});

test("H03 stats older than 90s are stale; a connected socket without a session is not available", () => {
  const n = connected(node("old"), 2, Date.now() - 120_000);
  assert.equal(n.health().statsStale, true);
  (n as any).sessionId = null;
  const h = n.health();
  assert.equal(h.online, true);
  assert.equal(h.hasSession, false);
  assert.equal(h.available, false);
});

test("H04 a disconnected node reports reconnect intent and attempt count", () => {
  const n = down(node("dead"));
  const h = n.health();
  assert.equal(h.available, false);
  assert.equal(h.willReconnect, true);
  assert.equal(h.reconnectAttempts, 3);
  n.disconnect();
  assert.equal(n.health().willReconnect, false);
});

test("F01 rankAvailableNodes skips reserved, down and excluded nodes and sorts by load", () => {
  const busy = connected(node("busy"), 40);
  const quiet = connected(node("quiet"), 3);
  const reserved = connected(node("premium", { reserved: true }), 0);
  const dead = down(node("dead"));
  const ranked = rankAvailableNodes([busy, reserved, dead, quiet]);
  assert.deepEqual(
    ranked.map((n) => n.options.name),
    ["quiet", "busy"],
  );
  assert.deepEqual(
    rankAvailableNodes([busy, quiet], { exclude: "quiet" }).map((n) => n.options.name),
    ["busy"],
  );
  assert.deepEqual(rankAvailableNodes([busy, quiet], { exclude: ["quiet", "busy"] }), []);
});

test("F02 node manager failover never returns the failing node nor a reserved node", () => {
  const manager = new MikoNodeManager(bridge, logger, retry);
  const m = manager as any;
  const primary = connected(node("primary"), 10);
  const backup = connected(node("backup"), 12);
  const reserved = connected(node("premium", { reserved: true }), 0);
  for (const n of [primary, backup, reserved]) m.nodes.set(n.options.name, n);

  assert.equal(manager.getFailoverNode(primary)?.options.name, "backup");
  assert.equal(manager.getFailoverNode("backup")?.options.name, "primary");
  down(backup);
  assert.equal(manager.getFailoverNode(primary), null, "only the failing node and a reserved node remain");
  assert.equal(manager.getFailoverNode(reserved)?.options.name, "primary");
});

test("F03 getLeastUsed honours exclude and still throws when nothing is left", async () => {
  const manager = new MikoNodeManager(bridge, logger, retry);
  const m = manager as any;
  const a = connected(node("a"), 1);
  const b = connected(node("b"), 2);
  m.nodes.set("a", a);
  m.nodes.set("b", b);
  assert.equal((await manager.getLeastUsed()).options.name, "a");
  assert.equal((await manager.getLeastUsed({ exclude: "a" })).options.name, "b");
  await assert.rejects(manager.getLeastUsed({ exclude: ["a", "b"] }), /No Lavalink nodes are available/);
  const health = manager.health();
  assert.deepEqual(health.map((h) => h.name).sort(), ["a", "b"]);
});

test("F04 audio module exposes the same failover and health view", async () => {
  const module = new MikoAudioModule({ bridge, nodes: [] });
  const primary = connected(node("primary"), 5);
  const backup = connected(node("backup"), 6);
  module.nodes.set("primary", primary);
  module.nodes.set("backup", backup);
  assert.equal((await module.getLeastUsedNode())?.options.name, "primary");
  assert.equal((await module.getLeastUsedNode({ exclude: "primary" }))?.options.name, "backup");
  assert.equal(module.getFailoverNode(primary)?.options.name, "backup");
  down(backup);
  assert.equal(module.getFailoverNode("primary"), null);
  assert.equal(module.getNodeHealth().length, 2);
  assert.equal(module.getNodeHealth().find((h) => h.name === "backup")?.available, false);
});

test("Q01 queue.move reorders upcoming tracks, rejects bad indexes and emits queueMove", () => {
  const events: string[] = [];
  const emitter = new EventEmitter();
  emitter.on("queueMove", () => events.push("queueMove"));
  const queue = new MikoQueue({ guildId: "g" }, emitter);
  const t = (title: string) => ({ title, isPlayable: true }) as any;
  queue.push(t("a"), t("b"), t("c"), t("d"));
  assert.equal(queue.move(3, 0), true);
  assert.deepEqual(
    [...queue].map((x) => x.title),
    ["d", "a", "b", "c"],
  );
  assert.equal(queue.move(0, 2), true);
  assert.deepEqual(
    [...queue].map((x) => x.title),
    ["a", "b", "d", "c"],
  );
  assert.equal(queue.move(1, 1), true);
  assert.equal(queue.move(-1, 0), false);
  assert.equal(queue.move(0, 4), false);
  assert.equal(queue.move(1.5, 0), false);
  assert.deepEqual(
    [...queue].map((x) => x.title),
    ["a", "b", "d", "c"],
  );
  assert.ok(events.filter((e) => e === "queueMove").length >= 2);
});
