import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import { MikoPlayer } from "../src/audio/MikoPlayer.js";
import { createMikoTrack } from "../src/audio/MikoTrackFactory.js";
import { MikoFilterPresets } from "../src/audio/filterPresets.js";
import type { MikoGatewayBridge } from "../src/types.js";
import type { MikoLavalinkNode } from "../src/audio/MikoLavalinkNode.js";

function deferred() {
  let resolve!: (value?: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const calls: any[] = [];
  const leaves: any[] = [];
  const events = new EventEmitter();
  const rest = {
    updatePlayer: async (value: any): Promise<any> => {
      calls.push(value);
      return {};
    },
    destroyPlayer: async (_id: string) => {},
  };
  const bridge = {
    sendVoiceStateUpdate: (value: any) => {
      leaves.push(value);
    },
  } as unknown as MikoGatewayBridge;
  const node = { options: { name: "test" }, rest, manager: undefined } as unknown as MikoLavalinkNode;
  const player = new MikoPlayer(
    node,
    bridge,
    { guildId: "g", voiceChannelId: "v", textChannelId: "t", shardId: 0 },
    events,
  );
  return { player, rest, bridge, events, calls, leaves, node };
}
const track = (encoded: string | null) => createMikoTrack({ encoded: encoded ?? undefined, info: { title: "song" } });

test("resolving the queue head in place never enqueues the unresolved song again", async (t) => {
  const { player, node } = fixture(t);
  node.manager = {} as NonNullable<typeof node.manager>;
  const head = track(null);
  const next = track("next");
  head.resolver = async () => track("resolved");
  player.queue.add([head, next]);
  await player.play();
  assert.equal(player.track, "resolved");
  assert.deepEqual([...player.queue], [next]);
  const current = player.queue.current;
  await player.play(track("interrupt"));
  assert.deepEqual([...player.queue], [current, next]);
});

test("a rejected recovery skip cannot disable looping on a later natural end", async (t) => {
  const { player, rest } = fixture(t);
  const current = track("one");
  await player.play(current);
  player.setLoop("queue");
  const update = rest.updatePlayer;
  rest.updatePlayer = async () => {
    throw new Error("offline");
  };
  await assert.rejects(player.skip({ dropFromLoop: true }), /offline/);
  rest.updatePlayer = update;
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "finished" });
  await flush();
  assert.equal(player.queue.current, current);
});

test("timed gateway failures remain bounded even when diagnostic listeners throw", async (t) => {
  const { bridge, events, leaves } = fixture(t);
  let attempts = 0;
  bridge.sendVoiceStateUpdate = () => {
    attempts++;
    throw new Error("gateway failed");
  };
  events.on("playerException", () => {
    throw new Error("host failed");
  });
  for (let i = 0; i < 8; i++) assert.doesNotThrow(() => t.mock.timers.tick(10000));
  assert.equal(attempts, 3);
  assert.equal(leaves.length, 1);
});

test("resolver completion cannot submit play after destroy", async (t) => {
  const { player, node, calls } = fixture(t);
  const pending = deferred();
  node.manager = {} as any;
  const item = track(null);
  item.resolver = async () => {
    await pending.promise;
    return track("resolved");
  };
  const playing = player.play(item);
  await player.destroy();
  pending.resolve();
  await playing;
  assert.equal(calls.length, 0);
  assert.equal(player.playing, false);
});

test("destroy cleans immediately and orders DELETE after pending PATCH", async (t) => {
  const { player, rest, bridge } = fixture(t);
  const pending = deferred();
  const order: string[] = [];
  rest.updatePlayer = async () => {
    await pending.promise;
    order.push("patch");
    return {};
  };
  rest.destroyPlayer = async () => {
    order.push("delete");
  };
  bridge.sendVoiceStateUpdate = () => {
    throw new Error("leave failed");
  };
  const playing = player.play(track("a"));
  const destroying = player.destroy();
  assert.equal(player.queue.current, null);
  assert.equal(player.voiceChannelId, null);
  pending.resolve();
  await Promise.all([playing, destroying]);
  assert.deepEqual(order, ["patch", "delete"]);
  assert.equal(player.playing, false);
});

test("old voice completion does not confirm the moved connection", async (t) => {
  const { player, rest, leaves } = fixture(t);
  const pending = deferred();
  rest.updatePlayer = async () => pending.promise;
  player.updateVoiceState({ token: "t", sessionId: "s", endpoint: "e" });
  await player.setVoiceChannel("new");
  pending.resolve();
  await flush();
  t.mock.timers.tick(10000);
  assert.equal(leaves.length, 3);
});

test("rejected voice PATCH retries exhaust a finite budget", async (t) => {
  const { player, rest, leaves } = fixture(t);
  rest.updatePlayer = async () => {
    throw new Error("offline");
  };
  for (let i = 0; i < 7; i++) {
    player.updateVoiceState({ token: "t", sessionId: "s", endpoint: "e" });
    await flush();
    t.mock.timers.tick(10000);
  }
  assert.equal(leaves.length, 4);
});

test("stale finished and replaced events preserve the new track", async (t) => {
  const { player } = fixture(t);
  const current = track("new");
  await player.play(current);
  for (const reason of ["finished", "replaced"])
    player.handleLavalinkPacket({ type: "TrackEndEvent", reason, track: { encoded: "old" } });
  assert.equal(player.queue.current, current);
  assert.equal(player.track, "new");
  assert.equal(player.playing, true);
});

test("autoplay advances failed resolution without waiting for an end event", async (t) => {
  const { player, node } = fixture(t);
  node.manager = {} as any;
  const bad = track(null);
  bad.resolver = async () => {
    throw new Error("unresolved");
  };
  await player.play(track("old"));
  player.queue.push(bad, track("good"));
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "finished", track: { encoded: "old" } });
  await flush();
  assert.equal(player.track, "good");
});

test("failed filter update preserves committed state and presets are isolated", async (t) => {
  const { player, rest } = fixture(t);
  await player.filter.set({ timescale: { speed: 1 } });
  rest.updatePlayer = async () => {
    throw new Error("failed");
  };
  await assert.rejects(player.filter.set({ timescale: { speed: 2 } }));
  assert.deepEqual(player.filter.value, { timescale: { speed: 1 } });
  rest.updatePlayer = async () => ({});
  await player.filter.set("nightcore");
  const snapshot = player.filter.value;
  if (snapshot.timescale) snapshot.timescale.speed = 99;
  assert.notEqual(MikoFilterPresets.nightcore.timescale.speed, 99);
  assert.notEqual(player.filter.value.timescale?.speed, 99);
});

test("resolver preserves requester and original user metadata", async () => {
  const requester = { id: "owner" };
  const item = createMikoTrack({ info: { title: "song" }, userData: { original: true } }, requester);
  await item.resolver({ search: async () => ({ tracks: [track("resolved")] }) } as any);
  assert.equal(item.requester, requester);
  assert.equal(item.requester, requester);
  assert.deepEqual(item.getUserData(), { original: true });
});

test("an old owner cannot disconnect or delete its replacement", async (t) => {
  const { player, rest, leaves } = fixture(t);
  let deleted = false;
  rest.destroyPlayer = async () => {
    deleted = true;
  };
  (player as any).isOwner = () => false;
  await player.destroy();
  assert.equal(deleted, false);
  assert.equal(leaves.length, 1);
});

test("destroy cannot delete a newly established Lavalink session", async (t) => {
  const { player, rest, node } = fixture(t);
  node.sessionId = "old";
  const pending = deferred();
  let deleted = false;
  rest.updatePlayer = async () => pending.promise;
  rest.destroyPlayer = async () => {
    deleted = true;
  };
  const playing = player.play(track("a"));
  const destroying = player.destroy();
  node.sessionId = "new";
  pending.resolve();
  await Promise.all([playing, destroying]);
  assert.equal(deleted, false);
});

test("restore replays elapsed position and the committed voice and filter state", async (t) => {
  const { player, calls } = fixture(t);
  player.updateVoiceState({ token: "t", sessionId: "s", endpoint: "e" });
  await flush();
  await player.play(track("song"), { position: 100 });
  const playbackUserData = calls.at(-1).playerOptions.track.userData;
  await player.filter.set({ timescale: { speed: 1.1 } });
  await player.setVolume(80);
  t.mock.timers.tick(500);
  await player.restore();
  assert.deepEqual(calls.at(-1).playerOptions, {
    voice: { token: "t", sessionId: "s", endpoint: "e", channelId: "v" },
    track: { encoded: "song", userData: playbackUserData },
    position: 600,
    paused: false,
    volume: 80,
    filters: { timescale: { speed: 1.1 } },
  });
});

test("background async listener rejections are contained and reported", async (t) => {
  const { player, events } = fixture(t);
  const diagnostics: string[] = [];
  events.on("playerException", (_player, _message, data) => diagnostics.push(data.op));
  events.on("queueEmpty", async () => {
    throw new Error("async host error");
  });
  await player.play(track("last"));
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "finished" });
  await flush();
  assert.deepEqual(diagnostics, ["listener:queueEmpty"]);
});

test("restoration waits for a pending seek and captures its committed position", async (t) => {
  const { player, rest, calls } = fixture(t);
  player.updateVoiceState({ token: "t", sessionId: "s", endpoint: "e" });
  await flush();
  await player.play(track("a"), { pause: true });
  const pending = deferred();
  const original = rest.updatePlayer;
  rest.updatePlayer = async (payload) => {
    if (payload.playerOptions.position === 123) await pending.promise;
    return original(payload);
  };
  const seeking = player.seek(123);
  const restoring = player.restore();
  await flush();
  assert.equal(calls.length, 2, "restore must not overtake the pending seek");
  pending.resolve();
  await Promise.all([seeking, restoring]);
  assert.equal(calls.at(-1).playerOptions.position, 123);
  assert.equal(calls.at(-1).playerOptions.track.encoded, "a");
});

test("restoration reports missing voice instead of claiming success", async (t) => {
  const { player, calls } = fixture(t);
  await assert.rejects(player.restore(), /voice credentials/);
  assert.equal(calls.length, 0);
});

test("replaced notification reports the old track without stopping the new one", async (t) => {
  const { player, events } = fixture(t);
  const old = track("old");
  const current = track("new");
  const ended: unknown[] = [];
  events.on("trackEnd", (_player, item) => ended.push(item));
  await player.play(old);
  await player.play(current, { replaceCurrent: true });
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "replaced", track: { encoded: "old" } });
  assert.deepEqual(ended, [old]);
  assert.equal(player.queue.current, current);
  assert.equal(player.playing, true);
});

test("two occurrences of the same encoded track have distinct event ownership", async (t) => {
  const { player, calls } = fixture(t);
  const first = track("same");
  first.raw.userData = { caller: "retained" };
  await player.play(first);
  const oldPayload = calls.at(-1).playerOptions.track;
  const second = track("same");
  await player.play(second, { replaceCurrent: true });
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "finished", track: oldPayload });
  assert.equal(player.queue.current, second);
  assert.equal(player.playing, true);
  assert.deepEqual(first.raw.userData, { caller: "retained" });
  assert.equal(oldPayload.userData.caller, "retained");
});

test("restore does not seek a live or nonseekable track", async (t) => {
  const { player, calls } = fixture(t);
  player.updateVoiceState({ token: "t", sessionId: "s", endpoint: "e" });
  await flush();
  const live = track("radio");
  live.isStream = true;
  live.isSeekable = false;
  await player.play(live);
  t.mock.timers.tick(500);
  await player.restore();
  assert.equal(calls.at(-1).playerOptions.position, 0);
});

test("send commits cloned filter, volume and pause state for restoration", async (t) => {
  const { player, calls } = fixture(t);
  player.updateVoiceState({ token: "t", sessionId: "s", endpoint: "e" });
  await flush();
  await player.play(track("song"));
  const filters = { timescale: { speed: 1.25 } };
  await player.send({ playerOptions: { filters, volume: 71, paused: true } });
  filters.timescale.speed = 99;
  assert.equal(calls.length, 3, "send must issue exactly one PATCH");
  await player.restore();
  assert.deepEqual(calls.at(-1).playerOptions.filters, { timescale: { speed: 1.25 } });
  assert.equal(calls.at(-1).playerOptions.volume, 71);
  assert.equal(calls.at(-1).playerOptions.paused, true);
});

test("send encoded track assigns fresh ownership and cancels an older resolver", async (t) => {
  const { player, calls, node } = fixture(t);
  player.updateVoiceState({ token: "t", sessionId: "s", endpoint: "e" });
  await flush();
  await player.play(track("same"), { position: 700 });
  const oldPayload = calls.at(-1).playerOptions.track;
  node.manager = {} as any;
  const pending = deferred();
  const unresolved = track(null);
  unresolved.resolver = async () => {
    await pending.promise;
    return track("late");
  };
  const resolving = player.play(unresolved);
  const payload = { track: { encoded: "same", userData: { caller: true } } };
  await player.send({ playerOptions: payload });
  const sent = calls.at(-1).playerOptions.track;
  pending.resolve();
  await resolving;
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "finished", track: oldPayload });
  assert.equal(player.track, "same");
  assert.equal(player.position, 0);
  assert.equal(player.playing, true);
  assert.notDeepEqual(sent.userData, oldPayload.userData);
  assert.deepEqual(payload.track.userData, { caller: true });
  await player.restore();
  assert.equal(calls.at(-1).playerOptions.track.userData.__mikoPlaybackId, sent.userData.__mikoPlaybackId);
});

test("a fresh session track end during a pending restore advances the queue", async (t) => {
  const { player, rest, calls } = fixture(t);
  player.updateVoiceState({ token: "t", sessionId: "s", endpoint: "e" });
  await flush();
  await player.play(track("ending"));
  const payload = calls.at(-1).playerOptions.track;
  player.queue.push(track("next"));
  const pending = deferred();
  const original = rest.updatePlayer;
  rest.updatePlayer = async (update) => {
    if (update.playerOptions.track?.encoded === "ending") await pending.promise;
    return original(update);
  };
  player.restoring = true;
  const restoring = player.restore().catch(() => undefined);
  await flush();
  player.handleLavalinkPacket({ type: "TrackEndEvent", reason: "finished", track: payload });
  pending.resolve();
  await restoring;
  await flush();
  assert.equal(player.track, "next");
});
