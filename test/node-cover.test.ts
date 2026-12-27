import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MikoLink } from "../src/link/MikoLink.js";
import { NodeCover } from "../src/link/NodeCover.js";
import { MikoAudioModule } from "../src/audio/MikoAudioModule.js";
import { MikoLavalinkNode } from "../src/audio/MikoLavalinkNode.js";
import { createMikoTrack } from "../src/audio/MikoTrackFactory.js";
import type { MikoPlayer } from "../src/audio/MikoPlayer.js";
import type { MikoTrack } from "../src/types.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const bridge: any = { shardCount: 1, botId: "bot", sendVoiceStateUpdate() {}, onRaw() {}, onceReady() {} };
const LOGIN = "This video requires login.";
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
};
const hang = () => new Promise<never>(() => undefined);

type Fake = MikoLavalinkNode & {
  calls: string[];
  patches: any[];
  answer: (identifier: string) => unknown;
  accept: (options: any) => unknown;
  loaded: any;
};

const found = (...names: string[]) => ({
  loadType: "search",
  data: names.map((name) => ({
    encoded: name,
    info: {
      identifier: name,
      title: name,
      author: "x",
      length: 200_000,
      sourceName: "youtube",
      uri: `https://youtu.be/${name}`,
    },
  })),
});
const empty = { loadType: "empty" };
const failed = () => {
  throw new Error("Lavalink request timed out after 15000ms.");
};

function fakeNode(name: string, players = 0): Fake {
  const node = new MikoLavalinkNode({ name, host: "unused.invalid", port: 1 }, bridge, quiet, {
    retryCount: 0,
    retryDelayMs: 1,
  }) as Fake;
  const raw = node as any;
  raw.state = "connected";
  raw.online = true;
  raw.sessionId = `s-${name}`;
  raw.stats = { players };
  node.calls = [];
  node.patches = [];
  node.loaded = null;
  node.answer = () => found(`${name}-song`);
  node.accept = () => ({});
  Object.assign(node.rest, {
    loadTracks: async (id: string) => {
      node.calls.push(`load ${id}`);
      return node.answer(id);
    },
    destroyPlayer: async () => {
      node.calls.push("delete");
      node.loaded = null;
    },
    players: async () => [{ guildId: "g", track: node.loaded }],
    updatePlayer: async ({ playerOptions }: any) => {
      if (!node.sessionId) throw new Error(`Lavalink node '${name}' has no active session.`);
      const track = playerOptions.track;
      node.patches.push(playerOptions);
      node.calls.push(
        !track
          ? playerOptions.voice
            ? "voice"
            : "set"
          : track.encoded === null
            ? "stop"
            : `play ${track.encoded}@${playerOptions.position ?? 0}`,
      );
      const result = await node.accept(playerOptions);
      if (track) node.loaded = track.encoded === null ? null : track;
      return result;
    },
  });
  return node;
}

function setup(t: TestContext, options: { cover?: boolean } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000 });
  const lines: string[] = [];
  const cover =
    options.cover === false ? undefined : new NodeCover({ names: ["A", "B"], log: (line) => lines.push(line) });
  const link = new MikoLink({ bridge, nodes: [], cover, logger: quiet });
  const a = fakeNode("A", 1),
    b = fakeNode("B", 5);
  for (const node of [a, b]) {
    (link.nodes as any).nodes.set(node.options.name, node);
    (link as any).wireNode(node);
  }
  const events: string[] = [];
  link.on("trackStart", (_p, track) => events.push(`start ${track.encoded}`));
  link.on("trackEnd", (_p, track, data) => events.push(`end ${track?.encoded} ${data.reason}`));
  link.on("playerException", (_p, message) => events.push(`error ${message}`));
  link.on("trackStuck", () => events.push("stuck"));
  link.on("trackResolveError", (_p, track) => events.push(`unresolved ${track.encoded}`));
  link.on("queueEmpty", () => events.push("empty"));
  const tick = async (ms: number) => {
    await settle();
    for (let left = ms; left > 0; left -= 500) {
      t.mock.timers.tick(Math.min(500, left));
      await settle();
    }
  };
  const songOf = (node: Fake) => node.loaded && { encoded: node.loaded.encoded, userData: node.loaded.userData };
  const fail = async (node: Fake, message = LOGIN, end = true) => {
    const track = songOf(node);
    node.emit("playerPacket", {
      op: "event",
      guildId: "g",
      type: "TrackExceptionEvent",
      track,
      exception: { message },
    });
    if (end)
      node.emit("playerPacket", { op: "event", guildId: "g", type: "TrackEndEvent", track, reason: "loadFailed" });
    node.loaded = null;
    await settle();
  };
  const hear = async (node: Fake, player: MikoPlayer, ms: number) => {
    for (let spent = 0; spent < ms; spent += 5_000) {
      t.mock.timers.tick(5_000);
      node.emit("playerPacket", {
        op: "playerUpdate",
        guildId: "g",
        state: { connected: true, position: player.position + 5_000 },
      });
    }
    await settle();
  };
  const join = async (nodeName = "A") => {
    const player = await link.create({
      guildId: "g",
      voiceChannelId: "v",
      textChannelId: "t",
      shardId: 0,
      volume: 70,
      nodeName,
    });
    player.updateVoiceState({ channelId: "v", endpoint: "e", token: "k", sessionId: "s" });
    await settle();
    a.calls.length = b.calls.length = 0;
    a.patches.length = b.patches.length = 0;
    return player;
  };
  t.after(() => cover?.close());
  return { link, a, b, cover, lines, events, tick, fail, hear, join };
}
const track = (encoded: string, extra: Partial<MikoTrack> = {}, source = "youtube") =>
  Object.assign(
    createMikoTrack({
      encoded,
      info: {
        identifier: encoded,
        title: encoded,
        author: "x",
        length: 200_000,
        sourceName: source,
        uri: `https://youtu.be/${encoded}`,
      },
    }),
    extra,
  );
const names = (result: { tracks: MikoTrack[] }) => result.tracks.map((item) => item.encoded);

test("search: a good first answer never bothers the other server", async (t) => {
  const s = setup(t);
  assert.deepEqual(names(await s.link.search("hello", { engine: "youtube" })), ["A-song"]);
  assert.equal(s.b.calls.length, 0);
});

test("search: an error or an empty answer asks the other server at once", async (t) => {
  const s = setup(t);
  s.a.answer = failed;
  assert.deepEqual(names(await s.link.search("hello", { engine: "youtube" })), ["B-song"]);
  s.a.answer = () => empty;
  assert.deepEqual(names(await s.link.search("hello", { engine: "youtube" })), ["B-song"]);
  assert.deepEqual(s.b.calls, ["load ytsearch:hello", "load ytsearch:hello"]);
});

test("search: a silent server is covered after 3.5 seconds, not before", async (t) => {
  const s = setup(t);
  s.a.answer = hang;
  const search = s.link.search("hello", { engine: "youtube" });
  await s.tick(3_000);
  assert.equal(s.b.calls.length, 0);
  await s.tick(500);
  assert.deepEqual(names(await search), ["B-song"]);
});

test("search: a link normally takes four seconds, so its server gets five", async (t) => {
  const s = setup(t);
  s.a.answer = hang;
  const search = s.link.search("https://youtu.be/abc");
  await s.tick(4_500);
  assert.equal(s.b.calls.length, 0);
  await s.tick(500);
  assert.deepEqual(names(await search), ["B-song"]);
});

test("search: a late answer of the first server still wins when it is the first good one", async (t) => {
  const s = setup(t);
  let answer!: (value: unknown) => void;
  s.a.answer = () => new Promise((resolve) => (answer = resolve));
  s.b.answer = hang;
  const search = s.link.search("hello", { engine: "youtube" });
  await s.tick(4_000);
  answer(found("late"));
  assert.deepEqual(names(await search), ["late"]);
});

test("search: both fail, the caller gets the first server's error as before; both empty is empty", async (t) => {
  const s = setup(t);
  s.a.answer = () => {
    throw new Error("first");
  };
  s.b.answer = () => {
    throw new Error("second");
  };
  await assert.rejects(s.link.search("hello", { engine: "youtube" }), /first/);
  s.a.answer = s.b.answer = () => empty;
  assert.deepEqual(names(await s.link.search("hello", { engine: "youtube" })), []);
  assert.equal(s.a.calls.length + s.b.calls.length, 4, "one try on each server, no loop");
});

test("search: a player's lookup is covered too, and the short patience of autocomplete is used", async (t) => {
  const s = setup(t);
  const player = await s.join("A");
  s.a.answer = failed;
  assert.deepEqual(names(await player.search("dzsearch:x")), ["B-song"]);
  s.a.answer = hang;
  const search = s.link.search("hello", { engine: "youtube", coverAfterMs: 900 });
  await s.tick(1_000);
  assert.deepEqual(names(await search), ["B-song"]);
});

test("search: an offline second server is not asked", async (t) => {
  const s = setup(t);
  (s.b as any).online = false;
  (s.b as any).state = "disconnected";
  s.b.sessionId = null;
  s.a.answer = failed;
  await assert.rejects(s.link.search("hello", { engine: "youtube" }), /timed out/);
  assert.equal(s.b.calls.length, 0);
});

test("the audio module's own search is covered the same way", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"], now: 0 });
  const cover = new NodeCover({ names: ["A", "B"] });
  t.after(() => cover.close());
  const audio = new MikoAudioModule({ bridge, nodes: [], cover });
  const a = fakeNode("A", 1),
    b = fakeNode("B", 5);
  audio.nodes.set("A", a).set("B", b);
  a.answer = failed;
  assert.deepEqual(names(await audio.search("hello")), ["B-song"]);
});

test("a song blocked in the middle goes on at the same place on the other server, unnoticed", async (t) => {
  const s = setup(t);
  const player = await s.join();
  player.loop = "queue";
  await player.setFilter({ timescale: { speed: 1.2 } });
  player.queue.add([track("one"), track("two")]);
  await player.play();
  await s.hear(s.a, player, 30_000);
  await s.fail(s.a);
  assert.deepEqual(s.events, ["start one"], "no second start, no error, no end");
  assert.equal(player.node, s.b);
  assert.deepEqual(s.b.calls, ["play one@30000"], "voice and song in one request");
  const [sent] = s.b.patches;
  assert.equal(sent.volume, 70);
  assert.deepEqual(sent.filters.timescale, { speed: 1.2 });
  assert.equal(sent.paused, false);
  assert.equal(sent.voice.token, "k");
  assert.equal(s.a.calls.at(-1), "delete");
  assert.equal(player.playing, true);
  assert.equal(player.playPending, false);
  assert.equal(player.queue.current?.encoded, "one");
  assert.equal(player.queue.length, 1);
  assert.equal(player.queue.previous.length, 0);
  assert.equal(player.loop, "queue");
  await s.hear(s.b, player, 15_000);
  s.b.emit("playerPacket", { op: "event", guildId: "g", type: "TrackEndEvent", track: s.b.loaded, reason: "finished" });
  await settle();
  assert.deepEqual(s.events, ["start one", "end one finished", "start two"]);
  s.cover!.report();
  assert.match(s.lines.at(-1)!, /'A' 2 songs, 1 failed, 1 saved by the other.*'B' 1 songs, 0 failed/);
});

test("a song that never played starts from its beginning on the other server", async (t) => {
  const s = setup(t);
  const player = await s.join();
  player.queue.add(track("one"));
  await player.play();
  t.mock.timers.tick(3_000);
  await s.fail(s.a);
  assert.deepEqual(s.b.calls, ["play one@0"]);
});

test("both servers refuse: one move, then exactly the failure of before", async (t) => {
  const s = setup(t);
  const player = await s.join();
  player.queue.add([track("one"), track("two")]);
  await player.play();
  await s.fail(s.a);
  await s.fail(s.b);
  assert.deepEqual(s.events, ["start one", `error ${LOGIN}`, "start two"]);
  assert.equal(s.a.calls.filter((call) => call.startsWith("play one")).length, 1);
  assert.equal(s.b.calls.filter((call) => call.startsWith("play one")).length, 1);
  assert.deepEqual(
    player.queue.previous.map((item) => item.encoded),
    ["one"],
  );
});

test("the other server does not take the song: the failure is reported once and the queue goes on", async (t) => {
  const s = setup(t);
  const player = await s.join();
  player.queue.add([track("one"), track("two")]);
  await player.play();
  let down = true;
  s.b.accept = () => {
    if (down) {
      down = false;
      throw new Error("Lavalink PATCH player failed: 503");
    }
    return {};
  };
  s.b.answer = () => empty;
  await s.fail(s.a);
  await settle();
  assert.deepEqual(s.events, ["start one", `error ${LOGIN}`, "start two"]);
  assert.equal(player.node, s.a, "put back on its own server");
  assert.equal(player.queue.current?.encoded, "two");
});

test("the good server goes offline during the move: the song fails once, nothing loops", async (t) => {
  const s = setup(t);
  const player = await s.join();
  player.queue.add([track("one"), track("two")]);
  await player.play();
  (s.a.rest as any).destroyPlayer = async () => {
    (s.b as any).online = false;
    (s.b as any).state = "disconnected";
    s.b.sessionId = null;
  };
  await s.fail(s.a);
  await settle();
  assert.deepEqual(s.events, ["start one", `error ${LOGIN}`, "start two"]);
  assert.equal(player.node, s.a);
  assert.equal(s.b.loaded, null);
});

test("a song that is gone for everybody is not carried around", async (t) => {
  const s = setup(t);
  const player = await s.join();
  player.queue.add([track("one"), track("two")]);
  await player.play();
  await s.fail(s.a, "This video has been removed by the uploader");
  assert.equal(s.b.calls.length, 0);
  assert.equal(s.events[1], "error This video has been removed by the uploader");
});

test("a stuck song moves; when that fails too it ends like a failed song", async (t) => {
  const s = setup(t);
  const player = await s.join();
  player.queue.add([track("one"), track("two")]);
  await player.play();
  await s.hear(s.a, player, 20_000);
  t.mock.timers.tick(10_000);
  s.a.emit("playerPacket", {
    op: "event",
    guildId: "g",
    type: "TrackStuckEvent",
    track: s.a.loaded,
    thresholdMs: 10_000,
  });
  await settle();
  assert.deepEqual(s.b.calls, ["play one@20000"]);
  assert.deepEqual(s.events, ["start one"]);
  s.b.emit("playerPacket", {
    op: "event",
    guildId: "g",
    type: "TrackStuckEvent",
    track: s.b.loaded,
    thresholdMs: 10_000,
  });
  await settle();
  assert.deepEqual(s.events, ["start one", "stuck"]);
});

for (const [name, act, current] of [
  ["skip", (p: MikoPlayer) => p.skip(), "two"],
  ["stop", (p: MikoPlayer) => p.stop(), null],
  ["another song", (p: MikoPlayer) => p.play(track("three"), { replaceCurrent: true }), "three"],
  ["destroy", (p: MikoPlayer) => p.destroy(), null],
] as const) {
  test(`${name} during the move wins over the move`, async (t) => {
    const s = setup(t);
    const player = await s.join();
    player.queue.add([track("one"), track("two")]);
    await player.play();
    let go!: () => void;
    (s.a.rest as any).destroyPlayer = () => new Promise<void>((resolve) => (go = resolve));
    await s.fail(s.a);
    assert.equal(player.playPending, true);
    const action = act(player);
    await settle();
    go();
    await action;
    await settle();
    assert.equal(player.queue.current?.encoded ?? null, current);
    assert.equal(s.b.loaded?.encoded ?? null, current, "the old song never sounds on the new server");
    assert.equal(
      s.events.some((event) => event.startsWith("error")),
      false,
    );
    if (current) assert.equal(player.playing, true);
  });

  test(`${name} while the new server is starting the song also wins`, async (t) => {
    const s = setup(t);
    const player = await s.join();
    player.queue.add(name === "skip" ? track("one") : [track("one"), track("two")]);
    await player.play();
    let go!: (value: unknown) => void;
    s.b.accept = () => {
      s.b.accept = () => ({});
      return new Promise((resolve) => (go = resolve));
    };
    await s.fail(s.a);
    const action = act(player);
    await settle();
    go({});
    await action;
    await settle();
    const expected = name === "skip" ? null : current;
    assert.equal(player.queue.current?.encoded ?? null, expected);
    assert.equal(s.b.loaded?.encoded ?? null, expected);
    assert.equal(
      s.events.some((event) => event.startsWith("error")),
      false,
    );
  });
}

test("a pause during the move is kept", async (t) => {
  const s = setup(t);
  const player = await s.join();
  player.queue.add(track("one"));
  await player.play();
  let go!: () => void;
  (s.a.rest as any).destroyPlayer = () => new Promise<void>((resolve) => (go = resolve));
  await s.fail(s.a);
  const pause = player.pause(true);
  go();
  await pause;
  await settle();
  assert.equal(player.paused, true);
  assert.equal(s.b.patches.at(-1).paused, true);
  assert.equal(player.queue.current?.encoded, "one");
});

test("a failing server that does not even answer the goodbye costs two seconds at most", async (t) => {
  const s = setup(t);
  const player = await s.join();
  player.queue.add(track("one"));
  await player.play();
  (s.a.rest as any).destroyPlayer = hang;
  await s.fail(s.a);
  await s.tick(2_000);
  assert.deepEqual(s.b.calls, ["play one@0"]);
  assert.equal(player.playing, true);
});

test("a 24/7 radio stream moves without a position and may move again only after a new start", async (t) => {
  const s = setup(t);
  const player = await s.join();
  const radio = track("radio", { isStream: true, isSeekable: false, duration: 0 }, "http");
  player.queue.add(radio);
  await player.play();
  await s.hear(s.a, player, 60_000);
  assert.equal(await player.rescue("stalled: voice disconnected"), "moved");
  assert.deepEqual(s.b.calls, ["play radio@0"]);
  assert.equal(player.playing, true);
  assert.equal(await player.rescue("stalled: voice disconnected"), null, "no ping-pong");
  await player.play(radio, { replaceCurrent: true });
  assert.equal(await player.rescue("stalled: voice disconnected"), "moved");
  assert.equal(player.node, s.a);
});

test("a start that one server refuses is taken by the other: one start event", async (t) => {
  const s = setup(t);
  const player = await s.join();
  s.a.accept = (options) => {
    if (options.track?.encoded) throw new Error("Lavalink PATCH player failed: 400");
    return {};
  };
  player.queue.add(track("one"));
  await player.play();
  assert.deepEqual(s.events, ["start one"]);
  assert.equal(player.node, s.b);
  assert.equal(player.playing, true);
});

test("a copy the other server cannot read is looked up there by its link", async (t) => {
  const s = setup(t);
  const player = await s.join();
  const refuse = (options: any) => {
    if (options.track?.encoded === "one") throw new Error("Lavalink PATCH player failed: 400");
    return {};
  };
  s.a.accept = s.b.accept = refuse;
  s.b.answer = (id) => (id === "https://youtu.be/one" ? { loadType: "track", data: found("fresh").data[0] } : empty);
  player.queue.add(track("one"));
  await player.play();
  assert.deepEqual(s.b.calls, ["play one@0", "load https://youtu.be/one", "play fresh@0"]);
  assert.equal(player.queue.current?.title, "one", "the listener's title stays");
  assert.equal(player.track, "fresh");
});

test("a start refused by both is refused once, and a song still playing keeps its identity", async (t) => {
  const s = setup(t);
  const player = await s.join();
  player.queue.add([track("one"), track("two")]);
  await player.play();
  const token = (player as any).playbackToken;
  const refuse = (options: any) => {
    if (options.track?.encoded === "two") throw new Error("Lavalink PATCH player failed: 400");
    return {};
  };
  s.a.accept = s.b.accept = refuse;
  s.b.answer = () => empty;
  await assert.rejects(player.jumpTo(0), /failed: 400/);
  assert.equal(player.node, s.a);
  assert.equal(player.queue.current?.encoded, "one");
  assert.equal(s.a.loaded.encoded, "one", "put back on its server");
  assert.equal(s.a.loaded.userData.__mikoPlaybackId, token);
  assert.equal((player as any).playbackToken, token);
});

test("a server that fails clearly more gets no new songs until three careful tries work", async (t) => {
  const s = setup(t);
  for (let i = 0; i < 8; i++) {
    s.cover!.notePlay(s.b, "youtubePlay", true);
    s.cover!.notePlay(s.a, "youtubePlay", i < 5);
  }
  assert.equal(s.lines.length, 1);
  assert.match(s.lines[0], /'A' gets no new YouTube songs for now: 3 of 8 failed in 10 min \(other server 0 of 8\)/);
  assert.equal((await s.link.nodes.getLeastUsed()).options.name, "B", "new players go to the other server");
  assert.equal(s.cover!.benched(s.a, "other"), false, "other sources are not affected");

  const player = await s.join("A");
  await player.play(track("one"));
  assert.equal(player.node, s.b, "a player on it changes with its next song");
  assert.deepEqual(s.b.calls, ["voice", "play one@0"]);

  t.mock.timers.tick(61_000);
  await player.play(track("two"), { replaceCurrent: true });
  assert.equal(player.node, s.a);
  await s.fail(s.a);
  assert.equal(player.node, s.b);
  assert.equal(player.queue.current?.encoded, "two");
  await player.play(track("three"), { replaceCurrent: true });
  assert.equal(player.node, s.b, "no second try right away");

  t.mock.timers.tick(121_000);
  for (let i = 0; i < 3; i++) {
    await player.play(track(`good${i}`), { replaceCurrent: true });
    assert.equal(player.node, s.a);
    await s.hear(s.a, player, 15_000);
    t.mock.timers.tick(31_000);
  }
  assert.equal(s.cover!.benched(s.a, "youtubePlay"), false);
  assert.match(s.lines.at(-1)!, /'A' gets YouTube songs again: 3 tries in a row worked/);
  assert.equal(s.lines.length, 2, "one line when it goes, one when it returns");
});

test("two servers that fail alike are both kept, and a benched one returns when the other gets as bad", async (t) => {
  const s = setup(t);
  for (let i = 0; i < 20; i++) {
    s.cover!.notePlay(s.a, "youtubePlay", false);
    s.cover!.notePlay(s.b, "youtubePlay", false);
  }
  assert.equal(s.cover!.benched(s.a, "youtubePlay") || s.cover!.benched(s.b, "youtubePlay"), false);
  assert.deepEqual(s.lines, []);

  for (let i = 0; i < 8; i++) {
    s.cover!.notePlay(s.b, "other", true);
    s.cover!.notePlay(s.a, "other", false);
  }
  assert.equal(s.cover!.benched(s.a, "other"), true);
  t.mock.timers.tick(11 * 60_000);
  for (let i = 0; i < 8; i++) s.cover!.notePlay(s.b, "other", false);
  assert.equal(s.cover!.benched(s.a, "other"), false);
  assert.equal(s.cover!.benched(s.b, "other"), false);
});

test("a benched search server is asked second, and every failed search is saved meanwhile", async (t) => {
  const s = setup(t);
  s.a.answer = failed;
  for (let i = 0; i < 8; i++) assert.deepEqual(names(await s.link.search("x", { engine: "youtube" })), ["B-song"]);
  await settle();
  const before = s.a.calls.length;
  await s.link.search("x", { engine: "youtube" });
  assert.equal(s.a.calls.length, before, "not asked any more");
  t.mock.timers.tick(61_000);
  assert.deepEqual(names(await s.link.search("x", { engine: "youtube" })), ["B-song"]);
  assert.equal(s.a.calls.length, before + 1, "one careful try");
});

test("the count line comes every ten minutes and only when something happened", async (t) => {
  const s = setup(t);
  t.mock.timers.tick(10 * 60_000);
  assert.deepEqual(s.lines, []);
  s.a.answer = failed;
  await s.link.search("x", { engine: "youtube" });
  await settle();
  t.mock.timers.tick(10 * 60_000);
  assert.deepEqual(s.lines, [
    "Last 10 min: 'B' 0 songs, 0 failed, 0 saved by the other; 1 lookups, 0 failed, 0 saved by the other | " +
      "'A' 0 songs, 0 failed, 0 saved by the other; 1 lookups, 1 failed, 1 saved by the other.",
  ]);
});

test("switched off: one server per request, a failed song is reported at once and nobody moves", async (t) => {
  const s = setup(t, { cover: false });
  const player = await s.join();
  s.a.answer = failed;
  await assert.rejects(player.search("x"), /timed out/);
  player.queue.add([track("one"), track("two")]);
  await player.play();
  await s.hear(s.a, player, 20_000);
  assert.equal(await player.rescue("stalled"), null);
  await s.fail(s.a);
  assert.deepEqual(s.events, ["start one", `error ${LOGIN}`, "start two"]);
  assert.equal(player.node, s.a);
  assert.deepEqual(s.b.calls, []);
});

test("the other node plays the song that was asked for, never another one of the same length", async () => {
  const wanted = (title: string, author?: string) =>
    createMikoTrack({ encoded: "w", info: { title, author, length: 200_000, sourceName: "youtube" } });
  const find = (titles: string[], track: MikoTrack) => {
    const node = fakeNode("b");
    node.answer = () => found(...titles);
    return new NodeCover({ names: ["a", "b"] }).findOn(node, track);
  };
  const upload = wanted("Excision - Throwin' Elbows (Official Video)", "Some Channel");
  assert.equal(await find(["Bonebreaker", "Robo Kitty"], upload), null);
  assert.equal((await find(["Bonebreaker", "Excision Throwin' Elbows"], upload))?.title, "Excision Throwin' Elbows");
  assert.equal((await find(["Bonebreaker", "Throwin' Elbows"], wanted("Throwin' Elbows")))?.title, "Throwin' Elbows");
});
