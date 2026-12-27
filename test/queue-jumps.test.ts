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
  const node = {
    options: { name: "node" },
    manager: undefined,
    sessionId: "session",
    rest: { updatePlayer: (payload: any) => (calls.push(payload.playerOptions), respond(payload)) },
  } as unknown as MikoLavalinkNode;
  const bridge = { shardCount: 1, botId: "bot", sendVoiceStateUpdate() {} } as unknown as MikoGatewayBridge;
  const events = new EventEmitter();
  const started: string[] = [];
  events.on("trackStart", (_player, track) => started.push(track.encoded));
  const player = new MikoPlayer(node, bridge, options, events);
  return { player, calls, started, setRespond: (next: typeof respond) => (respond = next) };
}
const titles = (player: MikoPlayer) => ({
  current: player.queue.current?.encoded ?? null,
  upcoming: Array.from(player.queue, (track) => track.encoded),
  previous: player.queue.previous.map((track) => track.encoded),
});
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function playing(f: ReturnType<typeof fixture>) {
  f.player.queue.add([song("a"), song("b"), song("c"), song("d")]);
  await f.player.play();
  await settle();
  f.started.length = 0;
  f.calls.length = 0;
}

test("jump: accepted by the node, the target becomes current once and one start is emitted", async () => {
  const f = fixture();
  await playing(f);
  await f.player.jumpTo(1);
  await settle();
  assert.deepEqual(titles(f.player), { current: "c", upcoming: ["b", "d"], previous: ["a"] });
  assert.deepEqual(f.started, ["c"]);
  assert.equal(f.player.track, "c");
  assert.equal(f.player.position, 0);
  assert.equal(f.calls.length, 1);
});

test("jump: a rejected update leaves current, upcoming, history and track identity untouched", async () => {
  const f = fixture();
  await playing(f);
  const before = titles(f.player);
  f.setRespond(async () => {
    throw new Error("node said no");
  });
  await assert.rejects(f.player.jumpTo(2), /node said no/);
  await settle();
  assert.deepEqual(titles(f.player), before);
  assert.equal(f.player.track, "a");
  assert.equal(f.player.playing, true);
  assert.deepEqual(f.started, []);
  f.setRespond(async () => ({}));
  await f.player.jumpTo(0);
  await settle();
  assert.deepEqual(titles(f.player), { current: "b", upcoming: ["c", "d"], previous: ["a"] });
});

test("jump: indices are validated and two jumps run one after the other", async () => {
  const f = fixture();
  await playing(f);
  for (const bad of [-1, 1.5, 3, Number.NaN]) await assert.rejects(f.player.jumpTo(bad), RangeError);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let active = 0;
  let overlap = false;
  f.setRespond(async () => {
    overlap ||= ++active > 1;
    await gate;
    active--;
    return {};
  });
  const first = f.player.jumpTo(0);
  const second = f.player.jumpTo(2);
  release();
  await Promise.all([first, second]);
  await settle();
  assert.equal(overlap, false);
  assert.deepEqual(titles(f.player), { current: "d", upcoming: ["c"], previous: ["a", "b"] });
  assert.deepEqual(f.started, ["b", "d"]);
});

test("jump: a skip that lands while the node is deciding wins without a half-applied queue", async () => {
  const f = fixture();
  await playing(f);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  f.setRespond(async (payload) => {
    if (payload.playerOptions.track?.encoded === "c") await gate;
    return {};
  });
  const jump = f.player.jumpTo(1);
  await settle();
  const skip = f.player.skip();
  release();
  await Promise.all([jump, skip]);
  await settle();
  const state = titles(f.player);
  assert.equal(state.current, "c", "the accepted track is the current one");
  assert.deepEqual(state.upcoming, ["b", "d"]);
  assert.equal(new Set([state.current, ...state.upcoming, ...state.previous]).size, 4, "no track lost or duplicated");
  assert.deepEqual(f.started, ["c"]);
});

test("skip-through: accepted, the passed songs join history in order behind the interrupted one", async () => {
  const f = fixture();
  await playing(f);
  await f.player.skipThrough(1);
  await settle();
  assert.deepEqual(titles(f.player), { current: "c", upcoming: ["d"], previous: ["a", "b"] });
  assert.deepEqual(f.started, ["c"]);
  assert.equal(f.calls.length, 1);
});

test("skip-through: a refused update restores current, upcoming, history and the playing identity", async () => {
  const f = fixture();
  await playing(f);
  const before = titles(f.player);
  f.setRespond(async () => {
    throw new Error("node said no");
  });
  await assert.rejects(f.player.skipThrough(2), /node said no/);
  await settle();
  assert.deepEqual(titles(f.player), before, "no song was lost and the old one is still current");
  assert.equal(f.player.track, "a");
  assert.equal(f.player.playing, true);
  assert.deepEqual(f.started, []);
  f.setRespond(async () => ({}));
  await f.player.skipThrough(2);
  await settle();
  assert.deepEqual(titles(f.player), { current: "d", upcoming: [], previous: ["a", "b", "c"] });
});

test("skip-through: a track that cannot be resolved loses nothing, and songs queued meanwhile stay behind", async () => {
  const f = fixture();
  await playing(f);
  const unresolvable = createMikoTrack({ encoded: "", info: { title: "x" } } as never);
  (unresolvable as any).resolver = async () => {
    f.player.queue.add(song("late"));
    throw new Error("search failed");
  };
  f.player.queue.splice(1, 0, unresolvable);
  (f.player.node as any).manager = {};
  await assert.rejects(f.player.skipThrough(1), /search failed/);
  await settle();
  const state = titles(f.player);
  assert.equal(state.current, "a");
  assert.deepEqual(state.upcoming, ["b", "", "c", "d", "late"]);
  assert.deepEqual(state.previous, []);
  assert.equal(f.calls.length, 0, "the node was never asked");
});

test("skip-through: a stop that overtakes it keeps the stop's state", async () => {
  const f = fixture();
  await playing(f);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let first = true;
  f.setRespond(async () => {
    if (first) {
      first = false;
      await held;
      throw new Error("too late");
    }
    return {};
  });
  const skipping = f.player.skipThrough(1).catch(() => undefined);
  await settle();
  const stopping = f.player.stop();
  release();
  await Promise.all([skipping, stopping]);
  await settle();
  assert.equal(f.player.queue.current, null, "the stop decided");
  assert.equal(f.player.queue.length, 0, "the refused skip did not put songs back after the stop");
});

test("skip-through: indices are validated", async () => {
  const f = fixture();
  await playing(f);
  await assert.rejects(f.player.skipThrough(3), RangeError);
  await assert.rejects(f.player.skipThrough(-1), RangeError);
});
