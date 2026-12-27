import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { MikoPlayer } from "../src/audio/MikoPlayer.js";
import { createMikoTrack } from "../src/audio/MikoTrackFactory.js";
import type { MikoGatewayBridge, MikoPlayerCreateOptions } from "../src/types.js";
import type { MikoLavalinkNode } from "../src/audio/MikoLavalinkNode.js";

const song = (encoded: string) => createMikoTrack({ encoded, info: { title: encoded } });
const options: MikoPlayerCreateOptions = {
  guildId: "guild",
  voiceChannelId: "voice",
  textChannelId: "text",
  shardId: 0,
};

function fixture() {
  const calls: any[] = [];
  let respond: (payload: any) => Promise<unknown> = async () => ({});
  const remote: { track: any } = { track: null };
  const apply = (payload: any) => {
    const track = payload.playerOptions?.track;
    if (track && "encoded" in track) remote.track = track.encoded === null ? null : track;
  };
  const node = {
    options: { name: "node" },
    manager: undefined,
    sessionId: "session",
    rest: {
      updatePlayer: (payload: any) => (calls.push(payload.playerOptions), respond(payload)),
      players: async () => [{ guildId: "guild", track: remote.track }],
    },
  } as unknown as MikoLavalinkNode;
  const bridge = { shardCount: 1, botId: "bot", sendVoiceStateUpdate() {} } as unknown as MikoGatewayBridge;
  const events = new EventEmitter();
  const started: string[] = [];
  const ended: string[] = [];
  events.on("trackStart", (_player, track) => started.push(track.encoded));
  events.on("trackEnd", (_player, track) => ended.push(track?.encoded ?? "none"));
  const player = new MikoPlayer(node, bridge, options, events);
  const accept = async (payload: any) => (apply(payload), {});
  respond = accept;
  return {
    player,
    calls,
    started,
    ended,
    remote,
    apply,
    accept,
    setRespond: (next: typeof respond) => (respond = next),
  };
}
const state = (player: MikoPlayer) => ({
  current: player.queue.current?.encoded ?? null,
  upcoming: Array.from(player.queue, (track) => track.encoded),
  previous: player.queue.previous.map((track) => track.encoded),
});
const settle = () => new Promise((resolve) => setImmediate(resolve));
const finish = (player: MikoPlayer, reason = "finished") =>
  player.handleLavalinkPacket({
    type: "TrackEndEvent",
    reason,
    guildId: "guild",
    track: (player as any).queue.current && {
      encoded: player.queue.current!.encoded,
      userData: { __mikoPlaybackId: (player as any).playbackToken },
    },
  });

async function playingAfterB(f: ReturnType<typeof fixture>) {
  f.player.queue.add([song("b"), song("a"), song("c")]);
  await f.player.play();
  await settle();
  finish(f.player);
  await settle();
  await settle();
  assert.deepEqual(state(f.player), { current: "a", upcoming: ["c"], previous: ["b"] });
  f.started.length = 0;
  f.ended.length = 0;
  f.calls.length = 0;
}
const timeout = () => Object.assign(new Error("Lavalink request timed out after 10000ms."));

test("previous: accepted, the earlier track plays and the interrupted one is next", async () => {
  const f = fixture();
  await playingAfterB(f);
  await f.player.previous();
  await settle();
  assert.deepEqual(state(f.player), { current: "b", upcoming: ["a", "c"], previous: [] });
  assert.deepEqual(f.started, ["b"]);
  assert.equal(f.player.track, "b");
});

test("previous: a refusal leaves A current and B in history, and A's end advances exactly once", async () => {
  const f = fixture();
  await playingAfterB(f);
  const token = (f.player as any).playbackToken;
  f.setRespond(async () => {
    throw new Error("Lavalink PATCH /v4/sessions/s/players/guild failed: 400 bad track");
  });
  await assert.rejects(f.player.previous(), /failed: 400/);
  assert.deepEqual(state(f.player), { current: "a", upcoming: ["c"], previous: ["b"] });
  assert.equal((f.player as any).playbackToken, token, "A keeps the identity the node knows it by");
  assert.equal(f.player.track, "a");
  assert.deepEqual(f.started, []);
  f.setRespond(f.accept);
  finish(f.player);
  await settle();
  await settle();
  assert.deepEqual(state(f.player), { current: "c", upcoming: [], previous: ["b", "a"] });
  assert.deepEqual(f.started, ["c"]);
  assert.deepEqual(f.ended, ["a"]);
});

test("previous: no answer is settled against what the node has loaded", async () => {
  const took = fixture();
  await playingAfterB(took);
  took.setRespond(async (payload) => {
    took.apply(payload);
    throw timeout();
  });
  await took.player.previous();
  assert.deepEqual(state(took.player), { current: "b", upcoming: ["a", "c"], previous: [] });
  assert.deepEqual(took.started, ["b"]);

  const lost = fixture();
  await playingAfterB(lost);
  lost.setRespond(async () => {
    throw timeout();
  });
  await assert.rejects(lost.player.previous(), /timed out/);
  assert.deepEqual(state(lost.player), { current: "a", upcoming: ["c"], previous: ["b"] });
  assert.deepEqual(lost.started, []);
});

test("previous: a newer stop that overtakes a failing previous keeps its own result", async () => {
  const f = fixture();
  await playingAfterB(f);
  let failFirst = true;
  f.setRespond(async (payload) => {
    if (failFirst) {
      failFirst = false;
      await settle();
      throw new Error("Lavalink PATCH x failed: 500 busy");
    }
    return f.accept(payload);
  });
  const back = f.player.previous().catch(() => "rejected");
  await Promise.resolve();
  const stop = f.player.stop();
  await Promise.all([back, stop]);
  assert.deepEqual(
    state(f.player),
    { current: null, upcoming: [], previous: [] },
    "the stop's empty queue is not refilled by the rollback",
  );
  assert.equal(f.remote.track, null);
});

test("stop: a refusal clears nothing, so the queue still matches the node", async () => {
  const f = fixture();
  await playingAfterB(f);
  f.setRespond(async () => {
    throw new Error("Lavalink PATCH x failed: 500 busy");
  });
  await assert.rejects(f.player.stop(), /failed: 500/);
  assert.deepEqual(state(f.player), { current: "a", upcoming: ["c"], previous: ["b"] });
  assert.equal(f.player.playing, true);
  assert.equal(f.remote.track.encoded, "a");
  assert.deepEqual(f.ended, []);
  f.setRespond(f.accept);
  await f.player.stop();
  assert.deepEqual(state(f.player), { current: null, upcoming: [], previous: [] });
  assert.deepEqual(f.ended, ["a"]);
});

test("stop: accepted with a lost reply is finished, by the node's event or by asking the node", async () => {
  const byEvent = fixture();
  await playingAfterB(byEvent);
  byEvent.setRespond(async (payload) => {
    byEvent.apply(payload);
    finish(byEvent.player, "stopped");
    throw new Error("socket hang up");
  });
  await byEvent.player.stop();
  await settle();
  assert.deepEqual(state(byEvent.player), { current: null, upcoming: [], previous: [] });
  assert.deepEqual(byEvent.started, [], "the stop's own event does not start the next track");
  assert.deepEqual(byEvent.ended, ["a"]);

  const byLookup = fixture();
  await playingAfterB(byLookup);
  byLookup.setRespond(async (payload) => {
    byLookup.apply(payload);
    throw timeout();
  });
  await byLookup.player.stop();
  assert.deepEqual(state(byLookup.player), { current: null, upcoming: [], previous: [] });

  const not = fixture();
  await playingAfterB(not);
  not.setRespond(async () => {
    throw timeout();
  });
  await assert.rejects(not.player.stop(), /timed out/);
  assert.deepEqual(state(not.player), { current: "a", upcoming: ["c"], previous: ["b"] });
});

test("stop: a play that overlaps it keeps its track, and what the stop cleared stays cleared", async () => {
  const f = fixture();
  await playingAfterB(f);
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  let first = true;
  f.setRespond(async (payload) => {
    if (first) {
      first = false;
      await held;
    }
    return f.accept(payload);
  });
  const stop = f.player.stop();
  await Promise.resolve();
  const play = f.player.play(song("x"), { replaceCurrent: true });
  release();
  await Promise.all([stop, play]);
  await settle();
  assert.deepEqual(state(f.player), { current: "x", upcoming: [], previous: [] });
  assert.equal(f.remote.track.encoded, "x", "local queue and node agree");
  assert.equal(f.player.track, "x");
});

const refused = () => Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:2333"), { code: "ECONNREFUSED" });
const downErrors: Array<[string, () => Error]> = [
  ["connection refused", refused],
  ["fetch failed with the cause inside", () => Object.assign(new TypeError("fetch failed"), { cause: refused() })],
  ["a bare fetch failed", () => new TypeError("fetch failed")],
  ["no session", () => new Error("Lavalink node 'node' has no active session.")],
  ["node offline", () => new Error("Node is offline")],
];

test("stop: with the node down the queue is cleared here, so Stop still works on a server that stays connected", async () => {
  for (const [name, make] of downErrors) {
    const f = fixture();
    await playingAfterB(f);
    f.setRespond(async () => {
      throw make();
    });
    (f.player as any).node.rest.players = async () => {
      throw make();
    };
    await f.player.stop();
    assert.deepEqual(state(f.player), { current: null, upcoming: [], previous: [] }, name);
    assert.equal(f.player.playing, false, name);
    assert.deepEqual(f.ended, ["a"], name);
    assert.equal((f.player as any).destroyed, false, `${name}: it stays in voice`);
  }
});

test("stop: a timeout is not a node that is down, and a node that answers the question is believed", async () => {
  const hung = fixture();
  await playingAfterB(hung);
  hung.setRespond(async () => {
    throw new Error("Lavalink request timed out");
  });
  (hung.player as any).node.rest.players = async () => {
    throw new Error("Lavalink request timed out");
  };
  await assert.rejects(hung.player.stop(), /timed out/);
  assert.deepEqual(state(hung.player), { current: "a", upcoming: ["c"], previous: ["b"] });
  const up = fixture();
  await playingAfterB(up);
  up.setRespond(async () => {
    throw refused();
  });
  await assert.rejects(up.player.stop(), /ECONNREFUSED/);
  assert.deepEqual(state(up.player), { current: "a", upcoming: ["c"], previous: ["b"] });
  assert.equal(up.player.playing, true);
});

const sent = (f: ReturnType<typeof fixture>) =>
  f.calls.filter((call) => call?.track && "encoded" in call.track).map((call) => call.track.encoded);

async function loadingNext(releaseDuringStop: boolean) {
  const f = fixture();
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  let held = false;
  const node = (f.player as any).node;
  node.manager = {
    options: { routePlayback: true },
    preparePlayback: async (_guild: string, track: any) => {
      if (track.encoded === "c") {
        held = true;
        await gate;
      }
      return { track, node };
    },
  };
  await playingAfterB(f);
  finish(f.player);
  await settle();
  assert.equal(held, true, "the next track is being prepared");
  assert.deepEqual(sent(f), [], "nothing was sent for it yet");
  let fail!: (error: Error) => void;
  f.setRespond((payload: any) =>
    payload.playerOptions?.track?.encoded === null
      ? new Promise((_resolve, reject) => (fail = reject))
      : f.accept(payload),
  );
  const stopping = f.player.stop();
  await settle();
  if (releaseDuringStop) {
    open();
    await settle();
    await settle();
  }
  fail(new Error("Lavalink PATCH x failed: 500 busy"));
  await assert.rejects(stopping, /failed: 500/);
  if (!releaseDuringStop) open();
  for (let i = 0; i < 6; i++) await settle();
  return f;
}

test("stop: refused while the next track loads, that track still starts", async () => {
  for (const releaseDuringStop of [false, true]) {
    const f = await loadingNext(releaseDuringStop);
    const when = releaseDuringStop ? "prepared during the stop" : "prepared after the stop failed";
    assert.deepEqual(sent(f), [null, "c"], when);
    assert.deepEqual(f.started, ["c"], when);
    assert.equal(state(f.player).current, "c", when);
    assert.equal(f.player.playing, true, when);
    assert.equal(f.remote.track.encoded, "c", when);
    finish(f.player);
    await settle();
    await settle();
    assert.equal(f.player.playing, false, when);
    assert.equal(state(f.player).current, null, when);
  }
});

test("stop: accepted while the next track loads, that track does not start", async () => {
  const f = fixture();
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const node = (f.player as any).node;
  node.manager = {
    options: { routePlayback: true },
    preparePlayback: async (_guild: string, track: any) => {
      if (track.encoded === "c") await gate;
      return { track, node };
    },
  };
  await playingAfterB(f);
  finish(f.player);
  await settle();
  await f.player.stop();
  open();
  for (let i = 0; i < 6; i++) await settle();
  assert.deepEqual(sent(f), [null]);
  assert.deepEqual(f.started, []);
  assert.equal(f.player.playing, false);
  assert.equal(f.remote.track, null);
});
