import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MikoLavalinkNode } from "../src/audio/MikoLavalinkNode.js";
import { MikoAudioModule } from "../src/audio/MikoAudioModule.js";
import { MikoLink } from "../src/link/MikoLink.js";
import { createMikoTrack } from "../src/audio/MikoTrackFactory.js";
import type { MikoGatewayBridge, MikoLogger } from "../src/types.js";
import { EventEmitter } from "node:events";
import { createMikoLink, createMikoModules } from "../src/create.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}
const options = { guildId: "guild", voiceChannelId: "voice", textChannelId: "text", shardId: 0 };
const song = (encoded: string) => createMikoTrack({ encoded, info: { title: encoded } });
function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logger: MikoLogger = { debug() {}, info() {}, warn() {}, error() {} };
  const bridge: MikoGatewayBridge = {
    botId: "bot",
    shardCount: 1,
    onceReady() {},
    onRaw() {},
    sendVoiceStateUpdate() {},
  };
  t.mock.method(MikoLavalinkNode.prototype, "connect", function (this: MikoLavalinkNode) {
    this.online = true;
    this.state = "connected";
    this.sessionId = "same-session";
  });
  const link = new MikoLink({ bridge, nodes: [], logger });
  const normal = link.nodes.add({ name: "normal", host: "unused.invalid", port: 2333 });
  const premium = link.nodes.add({ name: "premium", host: "unused.invalid", port: 2333, reserved: true });
  const calls: Array<{ node: string; payload: Record<string, unknown> }> = [];
  for (const node of [normal, premium]) {
    node.rest.updatePlayer = async (payload) => {
      calls.push({ node: node.options.name, payload: payload.playerOptions });
      return null;
    };
    node.rest.destroyPlayer = async () => {};
  }
  t.after(() => link.dispose());
  return { link, normal, premium, calls, bridge, logger };
}

test("pause followed immediately by resume preserves the final requested state", async (t) => {
  const { link, normal, calls } = fixture(t);
  const player = await link.create(options);
  await player.play(song("a"));
  const gate = deferred();
  const update = normal.rest.updatePlayer;
  normal.rest.updatePlayer = async (payload) => {
    await gate.promise;
    return update(payload);
  };
  const pausing = player.pause(true);
  const resuming = player.pause(false);
  gate.resolve();
  await Promise.all([pausing, resuming]);
  assert.equal(player.paused, false);
  assert.equal(calls.at(-1)?.payload.paused, false);
});

for (const kind of ["link", "audio"] as const)
  test(`${kind}: create waits for an in-progress destroy before joining again`, async (t) => {
    const f = fixture(t);
    const audio = new MikoAudioModule({ bridge: f.bridge, nodes: [] });
    audio.nodes.set("normal", f.normal);
    const create = () => (kind === "link" ? f.link.create(options) : audio.createPlayer(options));
    const old = await create();
    const gate = deferred();
    f.normal.rest.destroyPlayer = async () => gate.promise;
    const destroying = old.destroy();
    let completed = false;
    const creating = create().then((player) => {
      completed = true;
      return player;
    });
    await flush();
    const completedBeforeDelete = completed;
    gate.resolve();
    await destroying;
    const replacement = await creating;
    assert.equal(completedBeforeDelete, false);
    assert.notEqual(replacement, old);
    await replacement.play(song("new"));
    await replacement.destroy();
  });

test("audio default selection excludes reserved nodes and ignores foreign node packets", async (t) => {
  const f = fixture(t);
  const audio = new MikoAudioModule({ bridge: f.bridge, nodes: [f.normal.options, f.premium.options] });
  audio.start({ logger: f.logger });
  t.after(() => audio.stopAsync());
  const normal = audio.nodes.get("normal")!;
  const premium = audio.nodes.get("premium")!;
  normal.stats.players = 10;
  for (const node of [normal, premium]) {
    node.rest.updatePlayer = async () => null;
    node.rest.destroyPlayer = async () => {};
  }
  assert.equal(await audio.getLeastUsedNode(), normal);
  const player = await audio.createPlayer({ ...options, nodeName: "normal" });
  await player.play(song("a"));
  premium.emit("playerPacket", {
    guildId: options.guildId,
    type: "TrackEndEvent",
    reason: "finished",
    track: { encoded: "a" },
  });
  assert.equal(player.track, "a");
});

test("queued updates cannot cross node identity even with equal session IDs", async (t) => {
  const { link, normal, premium, calls } = fixture(t);
  const player = await link.create(options);
  const gate = deferred();
  normal.rest.destroyPlayer = async () => gate.promise;
  link.options.routePlayback = async () => ({ primary: "premium" });
  const playing = player.play(song("a"));
  await flush();
  const updating = player.setVolume(99);
  const rejection = assert.rejects(updating, /node|session/i);
  premium.rest.updatePlayer = async () => {
    throw new Error("setup failed");
  };
  gate.resolve();
  await rejection;
  await playing.catch(() => undefined);
  assert.equal(
    calls.some((call) => call.node === "normal" && call.payload.volume === 99),
    false,
  );
});

test("failed destination setup restores source playback and keeps the queue", async (t) => {
  const { link, normal, premium, calls } = fixture(t);
  const player = await link.create(options);
  player.updateVoiceState({ token: "fake", endpoint: "unused.invalid", sessionId: "voice-session" });
  await flush();
  await player.play(song("old"), { pause: true, position: 123 });
  player.queue.push(song("later"));
  link.options.routePlayback = async () => ({ primary: "premium" });
  premium.rest.updatePlayer = async () => {
    throw new Error("destination failed");
  };
  const before = calls.length;
  await assert.rejects(player.play(song("new")), /destination failed/);
  assert.equal(player.node, normal);
  assert.equal(player.queue.current?.encoded, "old");
  assert.equal(player.queue[0]?.encoded, "later");
  assert.ok(calls.length > before, "source playback must be recreated after its DELETE");
  assert.equal((calls.at(-1)?.payload.track as { encoded: string })?.encoded, "old");
  assert.equal(calls.at(-1)?.payload.position, 123);
});

test("destroy during failed node setup cleans the destination without resurrecting source", async (t) => {
  const { link, normal, premium, calls } = fixture(t);
  const player = await link.create(options);
  await player.play(song("old"));
  const gate = deferred();
  const deleted: string[] = [];
  normal.sessionId = "source-session";
  for (const node of [normal, premium])
    node.rest.destroyPlayer = async () => {
      deleted.push(node.options.name);
    };
  premium.rest.updatePlayer = async () => {
    await gate.promise;
    throw new Error("setup failed");
  };
  link.options.routePlayback = async () => ({ primary: "premium" });
  const playing = player.play(song("new")).catch(() => undefined);
  await flush();
  const destroying = player.destroy();
  gate.resolve();
  await Promise.all([playing, destroying]);
  assert.equal(player.queue.current, null);
  assert.equal(calls.length, 1, "destroy must not recreate source playback");
  assert.equal(deleted[0], "normal");
  assert.ok(deleted.slice(1).every((name) => name === "premium"));
  assert.ok(deleted.length >= 2);
});

test("the factories keep reserved, recovery and timeout node options", async (t) => {
  const f = fixture(t);
  const client = Object.assign(new EventEmitter(), {
    user: { id: "bot" },
    ws: { shards: new Map() },
    isReady: () => false,
  }) as unknown as Parameters<typeof createMikoLink>[0]["client"];
  const node = { ...f.premium.options, restorePlayers: false, requestTimeoutMs: 1234, handshakeTimeoutMs: 5678 };
  const options = { client, nodes: [node], logger: f.logger };
  const link = createMikoLink(options);
  assert.deepEqual(link.options.nodes[0], node);
  await link.dispose();
  const kit = createMikoModules(options);
  await kit.start();
  const audio = kit.get<MikoAudioModule>("audio");
  assert.equal(audio.nodes.get("premium")?.options.reserved, true);
  assert.equal(audio.nodes.get("premium")?.options.restorePlayers, false);
  assert.equal(audio.nodes.get("premium")?.options.requestTimeoutMs, 1234);
  assert.equal(audio.nodes.get("premium")?.options.handshakeTimeoutMs, 5678);
  assert.equal(await audio.getLeastUsedNode(), null);
  await kit.stop();
});

test("failover does not DELETE a source whose socket opened but session is unavailable", async (t) => {
  const { link, normal, premium } = fixture(t);
  const player = await link.create(options);
  normal.sessionId = null;
  normal.rest.destroyPlayer = async () => {
    throw new Error("no active session");
  };
  link.options.routePlayback = async () => ({ primary: "premium" });
  await player.play(song("a"));
  assert.equal(player.node, premium);
  assert.equal(player.track, "a");
});

test("audio destruction untracks the current node after a move", async (t) => {
  const { bridge, normal, premium } = fixture(t);
  const audio = new MikoAudioModule({ bridge, nodes: [] });
  audio.nodes.set("normal", normal);
  const player = await audio.createPlayer(options);
  normal.untrackPlayer(player);
  player.node = premium;
  premium.trackPlayer(player);
  const untrack = t.mock.method(premium, "untrackPlayer");
  await player.destroy();
  assert.equal(untrack.mock.callCount(), 1);
  assert.equal(audio.players.size, 0);
});

test("node move rollback never deletes a newly established destination session", async (t) => {
  const { link, normal, premium } = fixture(t);
  const player = await link.create(options);
  await player.play(song("old"));
  let deletes = 0;
  premium.rest.destroyPlayer = async () => {
    deletes++;
  };
  premium.rest.updatePlayer = async () => {
    premium.sessionId = "new-session";
    return null;
  };
  link.options.routePlayback = async () => ({ primary: "premium" });
  await assert.rejects(player.play(song("new")), /session changed/);
  assert.equal(deletes, 0);
  assert.equal(player.node, normal);
  assert.equal(player.queue.current?.encoded, "old");
});

test("adding a song while paused does not restart or unpause the current one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { link, calls } = fixture(t);
  const player = await link.create(options);
  await player.play(song("a"));
  player.handleLavalinkPacket({ op: "playerUpdate", state: { position: 61_000, connected: true } });
  await player.pause(true);
  const before = calls.length;
  const starts: unknown[] = [];
  (link as unknown as EventEmitter).on("trackStart", (_p: unknown, track: unknown) => starts.push(track));

  player.queue.add(song("b"));
  await player.play();
  await flush();
  assert.equal(calls.length, before, "no player update was sent");
  assert.deepEqual(
    [player.paused, player.playing, player.position, player.queue.current?.encoded],
    [true, false, 61_000, "a"],
  );
  assert.equal(player.queue.length, 1, "the request stays queued behind the paused song");
  assert.equal(starts.length, 0);

  await player.pause(false);
  assert.deepEqual([player.paused, player.playing], [false, true]);
  await player.pause(true);
  await player.play(song("c"), { replaceCurrent: true });
  assert.equal(player.queue.current?.encoded, "c");
});

test("player updates record when the node last reported and its voice link", async (t) => {
  const { link } = fixture(t);
  const player = await link.create(options);
  assert.deepEqual([player.lastPlayerUpdateAt, player.lastPlayerUpdateConnected], [null, null]);
  player.handleLavalinkPacket({ op: "playerUpdate", state: { position: 0, connected: false } });
  assert.equal(typeof player.lastPlayerUpdateAt, "number");
  assert.equal(player.lastPlayerUpdateConnected, false);
  player.handleLavalinkPacket({ op: "playerUpdate", state: { time: 1 } });
  assert.equal(player.lastPlayerUpdateConnected, null);
});

test("a seek and a pause round trip retire prepared recovery before queue mutation", async (t) => {
  const { link, normal, calls } = fixture(t);
  const player = await link.create(options);
  await player.play(song("a"));
  const initial = player.transportRevision;
  await player.seek(30_000);
  assert.ok(player.transportRevision > initial);
  const revision = player.transportRevision;
  const gate = deferred();
  const target = song("b");
  target.encoded = "";
  target.resolver = async () => {
    await gate.promise;
    return song("resolved");
  };
  const run = player.play(target, { canStart: () => player.transportRevision === revision });
  await player.pause(true);
  await player.pause(false);
  gate.resolve();
  await run;
  assert.equal(player.queue.current?.encoded, "a");
  assert.equal(player.node, normal);
  assert.equal(calls.filter((c) => c.payload.track).length, 1);
});
