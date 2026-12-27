import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { MikoLavalinkNode } from "../src/audio/MikoLavalinkNode.js";
import { MikoAudioModule } from "../src/audio/MikoAudioModule.js";
import { normalizeSearch } from "../src/audio/MikoSearchNormalizer.js";
import { MikoNodeManager } from "../src/link/MikoNodeManager.js";
import { MikoModuleKit } from "../src/core/MikoModuleKit.js";
import { MikoClusterPlanner } from "../src/cluster/MikoClusterPlanner.js";
import type { MikoGatewayBridge, MikoLogger } from "../src/types.js";
const logger: MikoLogger = { debug() {}, info() {}, warn() {}, error() {} };
const bridge: MikoGatewayBridge = {
  botId: "bot",
  shardCount: 1,
  onRaw() {},
  onceReady() {},
  sendVoiceStateUpdate() {},
};
function node() {
  return new MikoLavalinkNode({ name: "fake", host: "unused.invalid", port: 2333 }, bridge, logger, {
    retryCount: Infinity,
    retryDelayMs: 1000,
  });
}
class Socket extends EventEmitter {
  readyState = 1;
  terminate() {}
  close() {}
  ping() {}
}
test("each fresh session can be invalidated immediately, once per session", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const n = node();
  const x = n as any;
  for (const id of ["first", "second"]) {
    const socket = new Socket();
    let kills = 0;
    socket.terminate = () => {
      kills++;
    };
    x.socket = socket;
    x.bindSocket(socket);
    socket.emit("open");
    socket.emit("message", JSON.stringify({ op: "ready", sessionId: id }));
    x.handleSessionInvalidated();
    x.handleSessionInvalidated();
    assert.equal(kills, 1);
    assert.equal(n.available, false);
    socket.emit("close", 1006, Buffer.alloc(0));
  }
  n.disconnect();
});
test("superseded socket close cannot invalidate current session", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const n = node();
  const a = new Socket(),
    b = new Socket();
  const x = n as any;
  x.socket = a;
  x.bindSocket(a);
  x.socket = b;
  x.bindSocket(b);
  n.sessionId = "new";
  n.state = "connected";
  a.emit("close", 1006, Buffer.alloc(0));
  assert.equal(n.sessionId, "new");
  assert.equal(n.state, "connected");
  n.disconnect();
  assert.equal(n.sessionId, null);
});
test("handshake deadline terminates a socket that never opens", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const n = node();
  const s = new Socket();
  let killed = 0;
  s.terminate = () => {
    killed++;
  };
  const x = n as any;
  x.socket = s;
  x.bindSocket(s);
  t.mock.timers.tick(15000);
  assert.equal(killed, 1);
  n.disconnect();
});
test("reconnect delay is capped and retry resets only after stable ready", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const n = node();
  const x = n as any;
  const s = new Socket();
  x.socket = s;
  x.bindSocket(s);
  x.retry = 20;
  s.emit("open");
  assert.equal(x.retry, 20);
  s.emit("message", JSON.stringify({ op: "ready", sessionId: "fresh" }));
  assert.equal(x.retry, 20);
  t.mock.timers.tick(30000);
  assert.equal(x.retry, 0);
  assert.ok(x.reconnectDelay(1000) <= 60000);
  n.disconnect();
});
test("restore is staggered and cancelled when the session changes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0);
  const n = node();
  Object.assign(n.options, { restoreConcurrency: 1, restoreStartIntervalMs: 200 });
  const x = n as any;
  const restored: string[] = [];
  const players = Array.from({ length: 7 }, (_, i) => ({
    guildId: String(i),
    restoring: false,
    restore: async () => {
      restored.push(String(i));
    },
    emit() {},
  }));
  for (const p of players) x.trackPlayer(p);
  n.sessionId = "fresh";
  x.restorePlayers();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(restored.length, 1);
  t.mock.timers.tick(199);
  assert.equal(restored.length, 1);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(restored.length, 2);
  n.disconnect();
  t.mock.timers.tick(2000);
  await Promise.resolve();
  assert.equal(restored.length, 2);
});
test("repeated audio start subscribes once and stop removes subscription", async () => {
  let subscriptions = 0,
    detaches = 0;
  const audio = new MikoAudioModule({
    bridge: {
      ...bridge,
      onRaw() {
        subscriptions++;
        return () => {
          detaches++;
        };
      },
    },
    nodes: [],
  });
  audio.start({ logger });
  audio.start({ logger });
  assert.equal(subscriptions, 1);
  await audio.stopAsync();
  assert.equal(detaches, 1);
});
test("node selection uses cached stats without REST and excludes offline nodes", async () => {
  const m = new MikoNodeManager(bridge, logger, { retryCount: 0, retryDelayMs: 1 });
  const n = node();
  n.state = "connected";
  n.online = true;
  n.sessionId = "session";
  let polls = 0;
  n.rest.stats = async () => {
    polls++;
    return {};
  };
  (m as any).nodes.set("fake", n);
  assert.equal(await m.getLeastUsed(), n);
  assert.equal(polls, 0);
  n.state = "disconnected";
  n.online = false;
  await assert.rejects(m.getLeastUsed());
});
test("lifecycle serializes starts and cleans all modules after failures", async () => {
  const kit = new MikoModuleKit({ logger });
  let starts = 0,
    stops = 0;
  kit.register({
    id: "one",
    async start() {
      starts++;
    },
    async stop() {
      stops++;
      throw Error("stop");
    },
  });
  await Promise.all([kit.start(), kit.start()]);
  assert.equal(starts, 1);
  kit.register({
    id: "two",
    start() {},
    stop() {
      stops++;
    },
  });
  await kit.start();
  await assert.rejects(kit.stop());
  assert.equal(stops, 2);
  await kit.stop();
  assert.equal(stops, 2);
  const bad = new MikoModuleKit({ logger });
  let rolled = 0;
  bad.register({
    id: "ok",
    start() {},
    stop() {
      rolled++;
    },
  });
  bad.register({
    id: "bad",
    start() {
      throw Error("start");
    },
    stop() {
      rolled++;
    },
  });
  await assert.rejects(bad.start());
  assert.equal(rolled, 2);
});
test("malformed and error load results cannot produce unknown tracks", () => {
  assert.throws(
    () => normalizeSearch({ loadType: "error", data: { message: "upstream failure" } }, {}),
    /upstream failure/,
  );
  assert.deepEqual(
    normalizeSearch({ loadType: "playlist", data: { tracks: [null, {}, 7], info: { name: "bad" } } }, {}).tracks,
    [],
  );
});
test("invalid identify concurrency and gateway recommendations are rejected", () => {
  const p = MikoClusterPlanner.fixed({ totalClusters: 2, shardsPerCluster: 2 });
  for (const bad of [NaN, Infinity, 0, -1, 1.5]) {
    assert.throws(() => p.identifyBuckets(bad));
    assert.throws(() => p.clusterStartGroups(bad));
  }
  assert.throws(() => MikoClusterPlanner.fromGatewayRecommendation({ gateway: { shards: Infinity } }));
});

test("restoration emits success/failure, respects opt-out and rechecks ownership before dispatch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const n = node();
  const x = n as any;
  n.sessionId = "new";
  const success: string[] = [];
  const failed: string[] = [];
  n.on("playerRestored", (p) => success.push(p.guildId));
  n.on("playerRestoreFailed", (p) => failed.push(p.guildId));
  const first = { guildId: "ok", restoring: false, restore: async () => {}, emit() {} };
  const second = {
    guildId: "bad",
    restoring: false,
    restore: async () => {
      throw Error("unavailable");
    },
    emit() {},
  };
  x.trackPlayer(first);
  x.trackPlayer(second);
  x.restorePlayers();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.deepEqual(success, ["ok"]);
  t.mock.timers.tick(200);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.deepEqual(failed, ["bad"]);
  assert.equal(second.restoring, false);
  n.options.restorePlayers = false;
  x.restorePlayers();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.deepEqual(success, ["ok"]);
  n.options.restorePlayers = true;
  let calls = 0;
  first.restore = async () => {
    calls++;
  };
  x.restorePlayers();
  n.disconnect();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(calls, 0);
});
test("a bridge without unsubscribe keeps one raw subscription across restart", async () => {
  let subscriptions = 0;
  const audio = new MikoAudioModule({
    bridge: {
      ...bridge,
      onRaw() {
        subscriptions++;
      },
    },
    nodes: [],
  });
  audio.start({ logger });
  await audio.stopAsync();
  audio.start({ logger });
  assert.equal(subscriptions, 1);
  await audio.stopAsync();
});
test("shutdown leaves voice and deletes players before disconnecting nodes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const order: string[] = [];
  const n = node();
  n.sessionId = "live";
  n.rest.updatePlayer = async () => null;
  n.rest.destroyPlayer = async () => {
    order.push("delete");
  };
  n.disconnect = () => {
    order.push("disconnect");
  };
  const audio = new MikoAudioModule({
    bridge: {
      ...bridge,
      sendVoiceStateUpdate(p) {
        if (p.channelId === null) order.push("leave");
      },
    },
    nodes: [],
  });
  audio.nodes.set("fake", n);
  await audio.createPlayer({
    guildId: "guild",
    voiceChannelId: "voice",
    textChannelId: "text",
    shardId: 0,
    nodeName: "fake",
  });
  await audio.stopAsync();
  assert.ok(order.includes("delete"));
  assert.ok(order.includes("leave"));
  assert.equal(order.at(-1), "disconnect");
});
