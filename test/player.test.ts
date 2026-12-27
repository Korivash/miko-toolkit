import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { MikoPlayer } from "../src/audio/MikoPlayer.js";
import type { MikoGatewayBridge, MikoPlayerCreateOptions, MikoTrack } from "../src/types.js";
import type { MikoLavalinkNode } from "../src/audio/MikoLavalinkNode.js";

function createFakeNode(updatePlayer: (...args: unknown[]) => Promise<unknown> = async () => ({})): MikoLavalinkNode {
  return {
    options: { name: "test-node" },
    manager: undefined,
    rest: { updatePlayer },
  } as unknown as MikoLavalinkNode;
}

type UpdatePlayerCall = { guildId: string; playerOptions: { voice?: Record<string, unknown> } };

function createRecordingNode(): { node: MikoLavalinkNode; calls: UpdatePlayerCall[] } {
  const calls: UpdatePlayerCall[] = [];
  const node = createFakeNode(async (payload) => {
    calls.push(payload as UpdatePlayerCall);
    return {};
  });
  return { node, calls };
}

function createFakeBridge() {
  const calls: Array<{ guildId: string; channelId: string | null }> = [];
  const bridge = {
    shardCount: 1,
    botId: "bot-1",
    sendVoiceStateUpdate(options: { guildId: string; channelId: string | null }) {
      calls.push({ guildId: options.guildId, channelId: options.channelId });
    },
  } as unknown as MikoGatewayBridge;
  return { bridge, calls };
}

const baseOptions: MikoPlayerCreateOptions = {
  guildId: "guild-1",
  voiceChannelId: "voice-1",
  textChannelId: "text-1",
  shardId: 0,
};

test("voice reflects live data instead of the constructor snapshot", () => {
  const node = createFakeNode();
  const { bridge } = createFakeBridge();
  const events = new EventEmitter();
  const player = new MikoPlayer(node, bridge, baseOptions, events);

  assert.deepEqual(player.voice, {});

  player.updateVoiceState({ sessionId: "session-1" });
  assert.equal(player.voice.sessionId, "session-1");
});

test("retries the voice join if Discord's gateway replies never arrive", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const node = createFakeNode();
  const { bridge, calls } = createFakeBridge();
  const events = new EventEmitter();
  new MikoPlayer(node, bridge, baseOptions, events);

  assert.equal(calls.length, 1, "initial join request");
  t.mock.timers.tick(10_000);
  assert.equal(calls.length, 2, "first retry after timeout");
  t.mock.timers.tick(10_000);
  assert.equal(calls.length, 3, "second retry after timeout");
});

test("gives up after the max retries and emits a diagnosable playerException", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const node = createFakeNode();
  const { bridge } = createFakeBridge();
  const events = new EventEmitter();
  new MikoPlayer(node, bridge, baseOptions, events);

  let exception: { message: string; data: Record<string, unknown> } | null = null;
  events.on("playerException", (_player, message, data) => {
    exception = { message, data };
  });

  for (let i = 0; i < 4; i++) t.mock.timers.tick(10_000);

  assert.ok(exception, "expected a playerException once retries are exhausted");
  assert.equal((exception as unknown as { data: Record<string, unknown> }).data.op, "voiceJoinTimeout");
});

test("stops retrying once all voice fields arrive and the Lavalink REST call succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const node = createFakeNode();
  const { bridge, calls } = createFakeBridge();
  const events = new EventEmitter();
  const player = new MikoPlayer(node, bridge, baseOptions, events);

  player.updateVoiceState({ sessionId: "session-1" });
  player.updateVoiceState({ token: "token-1", endpoint: "endpoint-1" });
  await Promise.resolve();
  await Promise.resolve();

  t.mock.timers.tick(10_000);
  t.mock.timers.tick(10_000);
  assert.equal(calls.length, 1, "no retry once voice connected");
});

test("sends channelId in the voice payload handed to Lavalink (required for Discord's DAVE E2EE voice)", async () => {
  const { node, calls } = createRecordingNode();
  const { bridge } = createFakeBridge();
  const events = new EventEmitter();
  const player = new MikoPlayer(node, bridge, baseOptions, events);

  player.updateVoiceState({ sessionId: "session-1" });
  player.updateVoiceState({ token: "token-1", endpoint: "endpoint-1" });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(calls.length, 1, "expected exactly one Lavalink voice update");
  assert.deepEqual(calls[0]!.playerOptions.voice, {
    token: "token-1",
    endpoint: "endpoint-1",
    sessionId: "session-1",
    channelId: baseOptions.voiceChannelId,
  });
});

test("a channel move re-sends the new channelId to Lavalink once voice fields catch up", async () => {
  const { node, calls } = createRecordingNode();
  const { bridge } = createFakeBridge();
  const events = new EventEmitter();
  const player = new MikoPlayer(node, bridge, baseOptions, events);

  player.updateVoiceState({ sessionId: "session-1", token: "token-1", endpoint: "endpoint-1" });
  await Promise.resolve();
  await Promise.resolve();

  player.updateVoiceState({ channelId: "voice-2", sessionId: "session-2" });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.playerOptions.voice?.channelId, "voice-2");
});

test("skip({ dropFromLoop: true }) prevents the loop from silently re-queuing a given-up track", () => {
  const node = createFakeNode();
  const { bridge } = createFakeBridge();
  const events = new EventEmitter();
  const player = new MikoPlayer(node, bridge, baseOptions, events);
  player.loop = "queue";
  const badTrack = { encoded: "bad-track" } as unknown as MikoTrack;
  player.queue.current = badTrack;

  void player.skip({ dropFromLoop: true });
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "stopped", guildId: baseOptions.guildId });

  assert.notEqual(player.queue.current, badTrack, "a dropped track must not come back around as current");
  assert.equal(player.queue.includes(badTrack), false, "a dropped track must not sit in the upcoming queue either");
});

test("a normal skip still re-queues under loop mode (loop semantics preserved for user-initiated skips)", () => {
  const node = createFakeNode();
  const { bridge } = createFakeBridge();
  const events = new EventEmitter();
  const player = new MikoPlayer(node, bridge, baseOptions, events);
  player.loop = "queue";
  const track = { encoded: "normal-track" } as unknown as MikoTrack;
  player.queue.current = track;

  void player.skip();
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "stopped", guildId: baseOptions.guildId });

  assert.equal(player.queue.current, track, "a plain skip must still bring the track back around under loop=queue");
});

test("disconnect clears the join timer instead of leaving it armed against a null channel", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const node = createFakeNode();
  const { bridge, calls } = createFakeBridge();
  const events = new EventEmitter();
  const player = new MikoPlayer(node, bridge, baseOptions, events);

  void player.disconnect();
  t.mock.timers.tick(10_000);
  t.mock.timers.tick(10_000);
  assert.equal(calls.length, 2, "disconnect itself sends one more sendVoiceStateUpdate(null)");
});

test("a cleanup end holds the song; skip, resume and other ends keep their meaning", async () => {
  const sent: Array<Record<string, any>> = [];
  const node = createFakeNode(async (payload) => {
    sent.push((payload as { playerOptions: Record<string, any> }).playerOptions);
  });
  const { bridge } = createFakeBridge();
  const events = new EventEmitter();
  const seen: string[] = [];
  events.on("trackHeld", (_player, track, packet) => seen.push(`held ${track.encoded} ${packet.reason}`));
  events.on("trackEnd", (_player, track, packet) => seen.push(`end ${track.encoded} ${packet.reason}`));
  events.on("queueEmpty", (_player, _queue, reason) => seen.push(`empty ${reason}`));
  const track = (encoded: string) => ({ encoded, title: encoded, duration: 300_000, isSeekable: true }) as MikoTrack;
  const player = new MikoPlayer(node, bridge, baseOptions, events);
  const [one, two] = [track("one"), track("two")];
  await player.play(one, { replaceCurrent: true });
  player.queue.add(two);

  player.handleLavalinkPacket({ op: "playerUpdate", state: { position: 20_000, connected: true } });
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "cleanup" });
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "cleanup" });
  assert.deepEqual(seen, ["held one cleanup"], "neither an end, nor the next queued song");
  assert.equal(player.held?.position, 20_000);
  player.handleLavalinkPacket({ op: "playerUpdate", state: { position: 0, connected: true } });
  await player.pause(false);
  assert.equal(sent.at(-1)?.position, 20_000);
  assert.equal(player.held, null);

  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "cleanup" });
  await player.skip();
  await new Promise(setImmediate);
  assert.equal(sent.at(-1)?.track.encoded, "two");
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "finished" });
  assert.deepEqual(seen.slice(1), ["held one cleanup", "end one stopped", "empty finished"]);
});
