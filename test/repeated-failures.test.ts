import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import { MikoPlayer } from "../src/audio/MikoPlayer.js";
import type { MikoTrack } from "../src/types.js";

const MINUTE = 60_000;
const track = (encoded: string, extra: Partial<MikoTrack> = {}) =>
  ({
    encoded,
    title: encoded,
    sourceName: "youtube",
    duration: 200_000,
    isSeekable: true,
    isStream: false,
    ...extra,
  }) as MikoTrack;

async function setup(t: TestContext, songs: number, refused: (name: string) => boolean = () => true) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const starts: string[] = [],
    seen: string[] = [],
    sent: any[] = [];
  const events = new EventEmitter();
  const node: any = {
    options: { name: "n" },
    sessionId: "s",
    online: true,
    rest: {
      destroyPlayer: async () => {},
      updatePlayer: async ({ playerOptions }: any) => {
        sent.push(playerOptions);
        const name = playerOptions.track?.encoded;
        if (!name) return;
        starts.push(name);
        if (refused(name))
          setTimeout(() => {
            const payload = { encoded: name, userData: playerOptions.track.userData };
            player.handleLavalinkPacket({
              type: "TrackExceptionEvent",
              track: payload,
              exception: { message: "This video requires login." },
            });
            player.handleLavalinkPacket({ type: "TrackEndEvent", track: payload, reason: "loadFailed" });
          }, 700);
      },
    },
  };
  const player = new MikoPlayer(
    node,
    { shardCount: 1, botId: null, sendVoiceStateUpdate() {}, onRaw() {}, onceReady() {} } as any,
    { guildId: "g", voiceChannelId: "v", textChannelId: "t", shardId: 0 },
    events,
  );
  player.updateVoiceState({ channelId: "v", endpoint: "e", token: "t", sessionId: "s" });
  events.on("playbackBreak", (_p, info) => seen.push(`break ${info.round}`));
  events.on("playbackBreakEnd", (_p, by) => seen.push(`end ${by}`));
  events.on("queueEmpty", () => seen.push("empty"));
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise(setImmediate);
  };
  const pass = async (ms: number) => {
    for (let spent = 0; spent < ms; spent += 100) {
      t.mock.timers.tick(100);
      await settle();
    }
  };
  const heard = async (ms: number) => {
    for (let spent = 0; spent < ms; spent += 5_000) {
      t.mock.timers.tick(5_000);
      player.handleLavalinkPacket({
        op: "playerUpdate",
        state: { connected: true, position: player.position + 5_000 },
      });
      await settle();
    }
  };
  player.queue.add(Array.from({ length: songs }, (_, i) => track(`s${i + 1}`)));
  if (songs) await player.play();
  return { player, starts, seen, sent, pass, heard, settle, node, events };
}

test("a playlist of refused songs slows down, stops after six and keeps the rest", async (t) => {
  const r = await setup(t, 100);
  await r.pass(4_000);
  assert.equal(r.starts.length, 3, "the third failure in a row brings the first wait");
  assert.equal(r.player.resting, true);
  assert.equal(r.player.onBreak, null);
  await r.pass(5 * MINUTE);
  assert.deepEqual(r.starts, ["s1", "s2", "s3", "s4", "s5", "s6"]);
  assert.deepEqual(r.seen, ["break 1"]);
  assert.deepEqual(r.player.onBreak, { round: 1, failures: 6 });
  assert.equal(r.player.queue.current?.encoded, "s7");
  assert.equal(r.player.queue.length, 93);
  assert.equal(r.player.voiceChannelId, "v");
  assert.equal(r.player.paused, true);
  await r.pass(60 * MINUTE);
  assert.equal(r.starts.length, 6, "without a listener nothing is tried again");
});

for (const [name, act] of [
  ["resume", (p: MikoPlayer) => p.pause(false)],
  ["play", (p: MikoPlayer) => p.play()],
  ["skip", (p: MikoPlayer) => p.skip()],
] as const) {
  test(`${name} by a person tries at once and starts the count over`, async (t) => {
    let refuse = true;
    const r = await setup(t, 100, () => refuse);
    await r.pass(2 * MINUTE);
    refuse = false;
    await act(r.player);
    await r.settle();
    assert.equal(r.starts.at(-1), name === "skip" ? "s8" : "s7");
    assert.equal(r.player.playing, true);
    assert.equal(r.player.onBreak, null);
    assert.deepEqual(r.seen, ["break 1", "end listener"]);
    refuse = true;
    await r.player.skip();
    await r.settle();
    const encoded = r.player.queue.current!.encoded;
    r.player.handleLavalinkPacket({ type: "TrackEndEvent", track: { encoded }, reason: "stopped" });
    const before = r.starts.length - 1;
    await r.pass(4_000);
    assert.equal(r.starts.length - before, 3, "three quick tries again");
  });
}

test("the host can bring a player back: two songs per retry, then the next break", async (t) => {
  let refuse = true;
  const r = await setup(t, 100, () => refuse);
  await r.pass(2 * MINUTE);
  assert.equal(r.player.retryBreakAfter(10 * MINUTE), true);
  await r.pass(9 * MINUTE);
  assert.equal(r.starts.length, 6);
  await r.pass(3 * MINUTE);
  assert.equal(r.starts.length, 8);
  assert.deepEqual(r.seen, ["break 1", "break 2"]);
  refuse = false;
  r.player.retryBreakAfter(10 * MINUTE);
  await r.pass(10 * MINUTE + 1_000);
  assert.equal(r.player.playing, true);
  assert.equal(r.seen.length, 2, "started is not heard yet");
  await r.heard(15_000);
  assert.deepEqual(r.seen, ["break 1", "break 2", "end played"]);
});

test("single broken songs in a good playlist never wait", async (t) => {
  const r = await setup(t, 40, (name) => Number(name.slice(1)) % 3 !== 0);
  for (let i = 0; i < 6; i++) {
    await r.pass(2_000);
    assert.equal(r.player.playing, true);
    assert.equal(r.player.resting, false);
    await r.heard(20_000);
    r.player.handleLavalinkPacket({
      type: "TrackEndEvent",
      track: { encoded: r.player.queue.current!.encoded },
      reason: "finished",
    });
    await r.settle();
  }
  assert.deepEqual(r.seen, []);
});

test("songs reported finished without being heard count too, also under loop", async (t) => {
  const r = await setup(t, 1, () => false);
  r.player.setLoop("track");
  for (let i = 0; i < 3; i++) {
    r.player.handleLavalinkPacket({ type: "TrackEndEvent", track: { encoded: "s1" }, reason: "finished" });
    await r.settle();
  }
  assert.equal(r.starts.length, 3);
  assert.equal(r.player.resting, true);
  await r.pass(5_000);
  assert.equal(r.starts.length, 4);
});

test("quick skips by a person are no failures", async (t) => {
  const r = await setup(t, 20, () => false);
  for (let i = 0; i < 10; i++) {
    const encoded = r.player.queue.current!.encoded;
    await r.player.skip();
    r.player.handleLavalinkPacket({ type: "TrackEndEvent", track: { encoded }, reason: "stopped" });
    await r.settle();
  }
  assert.equal(r.starts.length, 11);
  assert.equal(r.player.playing, true);
});

test("a song that failed halfway was heard: the next one starts at once", async (t) => {
  const r = await setup(t, 20, (name) => name === "s1" || name === "s2");
  await r.pass(2_000);
  assert.equal(r.player.queue.current?.encoded, "s3");
  await r.heard(30_000);
  r.player.handleLavalinkPacket({ type: "TrackEndEvent", track: { encoded: "s3" }, reason: "loadFailed" });
  await r.settle();
  assert.equal(r.player.queue.current?.encoded, "s4");
  assert.equal(r.player.playing, true);
});

test("a lost node is not a refused song", async (t) => {
  const r = await setup(t, 6, () => false);
  r.node.rest.updatePlayer = async () => {
    throw new Error("Lavalink node 'n' has no active session.");
  };
  r.player.handleLavalinkPacket({ type: "TrackEndEvent", track: { encoded: "s1" }, reason: "finished" });
  await r.settle();
  assert.equal(r.player.resting, false);
  assert.ok(!r.seen.some((line) => line.startsWith("break")));
});

test("songs that cannot be resolved do not empty the queue", async (t) => {
  const r = await setup(t, 0, () => false);
  r.node.manager = { search: async () => ({ tracks: [] }) };
  const broken = (name: string) =>
    track(name, {
      encoded: null,
      resolver: async () => {
        throw new Error("Something went wrong while looking up the track.");
      },
    });
  r.player.queue.add(Array.from({ length: 50 }, (_, i) => broken(`x${i + 1}`)));
  await r.player.play().catch(() => {});
  await r.settle();
  assert.equal(r.player.resting, true);
  await r.pass(2 * MINUTE);
  assert.equal(r.player.onBreak?.round, 1);
  assert.equal(r.player.queue.length + 1, 44);
});

for (const [name, end] of [
  ["destroy", (p: MikoPlayer) => p.destroy()],
  ["stop", (p: MikoPlayer) => p.stop()],
  ["disconnect", (p: MikoPlayer) => p.disconnect()],
  [
    "another owner",
    async (p: MikoPlayer) => {
      p.isOwner = () => false;
    },
  ],
] as const) {
  test(`${name} ends the waiting try and the retry after a break`, async (t) => {
    const r = await setup(t, 100);
    await r.pass(3_000);
    assert.equal(r.player.resting, true);
    await end(r.player);
    await r.pass(MINUTE);
    assert.equal(r.starts.length, 3);
  });
}

test("a stand-in found while the queue waits plays at once and keeps the waiting song", async (t) => {
  const r = await setup(t, 100, (name) => name !== "standin");
  await r.pass(2 * MINUTE);
  assert.equal(r.player.playWhileResting(track("standin")), true);
  await r.settle();
  assert.equal(r.starts.at(-1), "standin");
  assert.equal(r.player.queue[0]?.encoded, "s7");
  await r.heard(15_000);
  assert.equal(r.seen.at(-1), "end played");
  assert.equal(r.player.playWhileResting(track("other")), false);
});

test("the host's own next pick waits as well", async (t) => {
  const r = await setup(t, 3);
  await r.pass(3_000);
  assert.deepEqual(r.seen, ["empty"]);
  await r.player.play(track("pick"), { replaceCurrent: true, automatic: true });
  assert.equal(r.starts.length, 3);
  assert.equal(r.player.queue.current?.encoded, "pick");
  await r.pass(5_000);
  assert.equal(r.starts.at(-1), "pick");
});

test("a reconnected node is not told to load the waiting song", async (t) => {
  const r = await setup(t, 100);
  await r.pass(2 * MINUTE);
  await r.player.restore();
  assert.equal(r.sent.at(-1).track.encoded, null);
  assert.equal(r.player.onBreak?.round, 1);
});
