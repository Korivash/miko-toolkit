import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { MikoAudioModule } from "../src/audio/MikoAudioModule.js";
import { MikoLavalinkNode } from "../src/audio/MikoLavalinkNode.js";
import { MikoPlayer } from "../src/audio/MikoPlayer.js";
import { MikoPlayerManager } from "../src/link/MikoPlayerManager.js";
import { MikoNodeManager } from "../src/link/MikoNodeManager.js";
import type { MikoGatewayBridge, MikoLogger } from "../src/types.js";

const logger: MikoLogger = { debug() {}, info() {}, warn() {}, error() {} };
const options = { guildId: "guild", voiceChannelId: "voice", textChannelId: "text", shardId: 0 };
function fixture() {
  const joins: unknown[] = [];
  const bridge: MikoGatewayBridge = {
    botId: "bot",
    shardCount: 1,
    onRaw() {},
    onceReady() {},
    sendVoiceStateUpdate(payload) {
      joins.push(payload);
    },
  };
  const node = new MikoLavalinkNode({ name: "fake", host: "unused.invalid", port: 2333 }, bridge, logger, {
    retryCount: 0,
    retryDelayMs: 1,
  });
  node.rest.destroyPlayer = async () => {};
  node.rest.updatePlayer = async () => null;
  const events = new EventEmitter();
  const nodes = new MikoNodeManager(bridge, logger, { retryCount: 0, retryDelayMs: 1 });
  nodes.getLeastUsed = async () => node;
  const manager = new MikoPlayerManager(nodes, bridge, events);
  const audio = new MikoAudioModule({ bridge, nodes: [] });
  audio.getLeastUsedNode = async () => node;
  return { joins, bridge, node, manager, audio, events };
}

test("node errors are safe without observers and still reach subscribed observers", () => {
  const { node } = fixture();
  const error = new Error("connection refused");
  assert.doesNotThrow(() => node.emit("error", error));
  let received: unknown;
  node.once("error", (value) => {
    received = value;
  });
  node.emit("error", error);
  assert.equal(received, error);
});

for (const kind of ["manager", "audio"] as const) {
  test(`${kind}: a player created then destroyed during node selection is never returned`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture();
    const create = () => (kind === "manager" ? f.manager.create(options) : f.audio.createPlayer(options));
    const pending = create();
    const old = new MikoPlayer(f.node, f.bridge, options);
    if (kind === "manager") f.manager.set(options.guildId, old);
    else {
      f.audio.players.set(options.guildId, old);
      old.once("destroy", () => f.audio.players.delete(options.guildId));
    }
    const destroying = old.destroy();
    const replacement = await pending;
    await destroying;
    assert.notEqual(replacement, old);
    assert.equal(await create(), replacement);
    await replacement.destroy();
  });

  test(`${kind}: concurrent creates join once and return the same player`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture();
    const create = () => (kind === "manager" ? f.manager.create(options) : f.audio.createPlayer(options));
    const [first, second] = await Promise.all([create(), create()]);
    assert.equal(first, second);
    assert.equal(f.joins.length, 1);
  });

  test(`${kind}: pending selection cannot create after clear/stop`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture();
    const pending = kind === "manager" ? f.manager.create(options) : f.audio.createPlayer(options);
    if (kind === "manager") f.manager.clear();
    else f.audio.stop();
    await assert.rejects(pending, /cleared|stopped/i);
    assert.equal(f.joins.length, 0);
  });

  test(`${kind}: destroying an old player preserves its replacement`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture();
    const old = kind === "manager" ? await f.manager.create(options) : await f.audio.createPlayer(options);
    const replacement = new MikoPlayer(f.node, f.bridge, options);
    if (kind === "manager") f.manager.set(options.guildId, replacement);
    else f.audio.players.set(options.guildId, replacement);
    await old.destroy();
    assert.equal(
      kind === "manager" ? f.manager.get(options.guildId) : f.audio.players.get(options.guildId),
      replacement,
    );
  });
}

test("manager.destroy preserves a replacement installed during REST deletion", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  await f.manager.create(options);
  const pending = f.manager.destroy(options.guildId);
  const replacement = new MikoPlayer(f.node, f.bridge, options);
  f.manager.set(options.guildId, replacement);
  await pending;
  assert.equal(f.manager.get(options.guildId), replacement);
});

test("destroying player ignores late gateway and Lavalink packets", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  let updates = 0;
  f.node.rest.updatePlayer = async () => {
    updates++;
    return null;
  };
  const player = new MikoPlayer(f.node, f.bridge, options, f.events);
  const destroying = player.destroy();
  player.updateVoiceState({ sessionId: "s", token: "t", endpoint: "e", channelId: "voice" });
  player.handleLavalinkPacket({ op: "playerUpdate", state: { position: 123 } });
  await destroying;
  assert.equal(updates, 0);
  assert.equal(player.position, 0);
  player.updateVoiceState({ channelId: "voice" });
  assert.equal(player.voiceChannelId, null);
});
