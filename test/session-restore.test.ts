import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import { MikoPlayer } from "../src/audio/MikoPlayer.js";
import { MikoLavalinkNode } from "../src/audio/MikoLavalinkNode.js";
import { createMikoTrack } from "../src/audio/MikoTrackFactory.js";
import type { MikoGatewayBridge, MikoLogger } from "../src/types.js";

const logged: Array<[string, string]> = [];
const logger: MikoLogger = {
  debug() {},
  info() {},
  warn() {},
  error: (_scope: string, message: string) => void logged.push(["error", message]),
};
const bridge = {
  botId: "bot",
  shardCount: 1,
  onRaw() {},
  onceReady() {},
  sendVoiceStateUpdate() {},
} as unknown as MikoGatewayBridge;
class Socket extends EventEmitter {
  readyState = 1;
  terminate() {}
  close() {}
  ping() {}
}
async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}
const song = (over: Record<string, unknown> = {}) =>
  createMikoTrack({ encoded: "song", info: { title: "song", length: 240_000, isSeekable: true, ...over } } as never);

function realNode(options: Record<string, unknown> = {}) {
  const node = new MikoLavalinkNode(
    { name: "n", host: "unused.invalid", port: 2333, ...options } as never,
    bridge,
    logger,
    { retryCount: Infinity, retryDelayMs: 1000 },
  );
  const x = node as any;
  x.connect = () => undefined;
  const calls: any[] = [];
  node.rest.updatePlayer = (async (payload: any) => {
    calls.push(payload.playerOptions);
    return {};
  }) as never;
  const open = (session: string) => {
    const socket = new Socket();
    x.socket = socket;
    x.bindSocket(socket);
    socket.emit("open");
    socket.emit("message", JSON.stringify({ op: "ready", sessionId: session }));
    return socket;
  };
  return { node, x, calls, open };
}
function playerOn(node: MikoLavalinkNode) {
  const player = new MikoPlayer(
    node,
    bridge,
    { guildId: "g", voiceChannelId: "v", textChannelId: "t", shardId: 0 },
    new EventEmitter(),
  );
  player.updateVoiceState({ token: "t", sessionId: "s", endpoint: "e" });
  (node as any).trackPlayer(player);
  return player;
}
function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
}

test("a long outage does not move the song forward: the restore resumes where the session was lost", async (t) => {
  clock(t);
  const { node, calls, open } = realNode();
  const first = open("one");
  const player = playerOn(node);
  await flush();
  await player.play(song(), { position: 10_000 });
  t.mock.timers.tick(20_000);
  first.emit("close", 1006, Buffer.alloc(0));
  t.mock.timers.tick(200_000);
  calls.length = 0;
  open("two");
  await flush();
  assert.equal(calls.length, 1, "restored once");
  assert.equal(calls[0].position, 30_000, "10 s start + 20 s heard, not the end of the song");
  t.mock.timers.tick(5_000);
  await player.pause(true);
  assert.equal(player.position, 35_000);
  node.disconnect();
});

test("a restore that waits behind other players does not count the wait either", async (t) => {
  clock(t);
  const { node, calls, open } = realNode({ restoreConcurrency: 1, restoreStartIntervalMs: 200 });
  const first = open("one");
  const players = [playerOn(node), playerOn(node), playerOn(node)];
  await flush();
  for (const player of players) await player.play(song(), { position: 1_000 });
  first.emit("close", 1006, Buffer.alloc(0));
  t.mock.timers.tick(60_000);
  calls.length = 0;
  open("two");
  for (let i = 0; i < 6; i++) {
    await flush();
    t.mock.timers.tick(250);
  }
  await flush();
  assert.deepEqual(
    calls.map((call) => call.position),
    [1_000, 1_000, 1_000],
  );
  node.disconnect();
});

test("seek and pause during the outage are kept, and a live stream restores at zero", async (t) => {
  clock(t);
  const { node, calls, open } = realNode();
  const first = open("one");
  const paused = playerOn(node);
  const stream = playerOn(node);
  await flush();
  await paused.play(song(), { position: 5_000 });
  await paused.pause(true);
  await stream.play(song({ isStream: true, isSeekable: false, length: 0 }));
  t.mock.timers.tick(9_000);
  first.emit("close", 1006, Buffer.alloc(0));
  t.mock.timers.tick(90_000);
  calls.length = 0;
  open("two");
  for (let i = 0; i < 4; i++) {
    await flush();
    t.mock.timers.tick(150);
  }
  await flush();
  assert.deepEqual(
    calls.map((call) => [call.position, call.paused]),
    [
      [5_000, true],
      [0, false],
    ],
  );
  node.disconnect();
});

test("the node's own position report starts the clock again", async (t) => {
  clock(t);
  const { node, open } = realNode({ restorePlayers: false });
  const first = open("one");
  const player = playerOn(node);
  await flush();
  await player.play(song(), { position: 0 });
  first.emit("close", 1006, Buffer.alloc(0));
  t.mock.timers.tick(50_000);
  player.handleLavalinkPacket({ op: "playerUpdate", state: { position: 7_000, connected: true } });
  t.mock.timers.tick(1_000);
  await player.pause(true).catch(() => undefined);
  assert.equal(player.position, 8_000);
  node.disconnect();
});

function fakes(count: number, restore: (index: number) => Promise<void>) {
  return Array.from({ length: count }, (_unused, index) => ({
    guildId: "g" + index,
    restoring: false,
    restore: () => restore(index),
    emit() {},
    freezePosition() {},
  }));
}

test("restores run a few at a time with spaced starts: 500 players start within a bounded time", async (t) => {
  clock(t);
  const { node, x } = realNode({ restoreConcurrency: 4, restoreStartIntervalMs: 100 });
  node.sessionId = "s";
  let active = 0,
    peak = 0,
    done = 0;
  const startedAt: number[] = [];
  for (const player of fakes(500, async () => {
    startedAt.push(Date.now());
    active++;
    peak = Math.max(peak, active);
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    active--;
    done++;
  }))
    x.trackPlayer(player);
  const began = Date.now();
  x.restorePlayers();
  for (let i = 0; i < 1500 && done < 500; i++) {
    await flush();
    t.mock.timers.tick(50);
  }
  assert.equal(done, 500);
  assert.ok(peak <= 4, "never more than four at once, saw " + peak);
  assert.ok(peak >= 2, "more than one at a time");
  for (let i = 1; i < startedAt.length; i++) assert.ok(startedAt[i] - startedAt[i - 1] >= 100, "starts are spaced");
  const lastWait = startedAt.at(-1)! - began;
  assert.ok(lastWait < 80_000, "last player started after " + lastWait + " ms");
  assert.equal(node.restoration, null);
  assert.equal(node.lastRestoration?.total, 500);
  assert.equal(node.lastRestoration?.failed, 0);
  node.disconnect();
});

test("a restore that got no answer is tried again a bounded number of times; a refusal is not", async (t) => {
  clock(t);
  const { node, x } = realNode();
  node.sessionId = "s";
  const attempts = [0, 0, 0];
  const failed: string[] = [],
    restored: string[] = [];
  node.on("playerRestoreFailed", (player: any) => failed.push(player.guildId));
  node.on("playerRestored", (player: any) => restored.push(player.guildId));
  for (const player of fakes(3, async (index) => {
    attempts[index]++;
    if (index === 0 && attempts[0] < 3) throw new Error("Lavalink REST request timed out");
    if (index === 1) throw new Error("Lavalink REST request timed out");
    if (index === 2) throw new Error("Lavalink REST PATCH failed: 400 bad request");
  }))
    x.trackPlayer(player);
  x.restorePlayers();
  for (let i = 0; i < 200; i++) {
    await flush();
    t.mock.timers.tick(100);
  }
  assert.deepEqual(attempts, [3, 3, 1], "two extra tries for no answer, none for a refusal");
  assert.deepEqual(restored, ["g0"]);
  assert.deepEqual(failed.sort(), ["g1", "g2"]);
  assert.equal(node.lastRestoration?.failed, 2);
  node.disconnect();
});

test("a pass that takes too long is reported once, and a new session abandons the old pass", async (t) => {
  clock(t);
  logged.length = 0;
  const { node, x } = realNode({ restoreAlarmMs: 30_000, restoreConcurrency: 4, restoreStartIntervalMs: 100 });
  node.sessionId = "s";
  const slow: any[] = [];
  node.on("restoreSlow", (_node: unknown, detail: unknown) => slow.push(detail));
  let started = 0;
  for (const player of fakes(6, () => {
    started++;
    return new Promise<void>(() => undefined);
  }))
    x.trackPlayer(player);
  x.restorePlayers();
  for (let i = 0; i < 10; i++) {
    await flush();
    t.mock.timers.tick(150);
  }
  await flush();
  assert.equal(started, 4, "the stuck four hold their places, nothing else starts");
  assert.deepEqual(node.restoration && [node.restoration.total, node.restoration.pending], [6, 6]);
  t.mock.timers.tick(29_000);
  assert.equal(slow.length, 1);
  assert.equal((slow[0] as any).pending, 6);
  assert.ok(logged.some(([, message]) => /taking too long/.test(message)));
  t.mock.timers.tick(120_000);
  assert.equal(slow.length, 1, "reported once");
  node.sessionId = "next";
  x.restorePlayers();
  for (let i = 0; i < 10; i++) {
    await flush();
    t.mock.timers.tick(150);
  }
  assert.equal(started, 8, "the new session starts its own pass");
  node.disconnect();
});

async function runPass(
  t: TestContext,
  x: any,
  count: number,
  answerMs: (index: number) => number,
  fail: (index: number) => boolean = () => false,
) {
  let active = 0,
    peak = 0,
    done = 0;
  const starts: number[] = [];
  const ends: number[] = [];
  const peaks: number[] = [];
  for (const player of fakes(count, async (index) => {
    starts.push(Date.now());
    active++;
    peak = Math.max(peak, active);
    peaks.push(active);
    await new Promise<void>((resolve) => setTimeout(resolve, answerMs(index)));
    active--;
    done++;
    ends.push(Date.now());
    if (fail(index)) throw new Error("PATCH failed: 500");
  }))
    x.trackPlayer(player);
  x.restorePlayers();
  for (let i = 0; i < 20_000 && done < count; i++) {
    await flush();
    t.mock.timers.tick(10);
  }
  await flush();
  assert.equal(done, count);
  return { starts, ends, peaks, peak };
}

test("default schedule on a slow node: one at a time, each started 200 ms after the previous answer", async (t) => {
  clock(t);
  const { node, x } = realNode();
  node.sessionId = "s";
  const { starts, ends, peak } = await runPass(t, x, 30, () => 400);
  assert.equal(peak, 1, "a node that answers slowly is never asked for two at once");
  for (let i = 1; i < starts.length; i++)
    assert.ok(starts[i] - ends[i - 1] >= 200, "the next start waits for the answer and the gap");
  node.disconnect();
});

test("default schedule on a fast node: steps up one level per five fast answers, to four at most", async (t) => {
  clock(t);
  const { node, x } = realNode();
  node.sessionId = "s";
  const { starts, peaks, peak } = await runPass(t, x, 80, () => 120);
  assert.deepEqual(peaks.slice(0, 5), [1, 1, 1, 1, 1], "the first five run alone");
  assert.ok(peak >= 2 && peak <= 4, "then more than one, never more than four: " + peak);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 50, "starts never closer than 50 ms");
  const slowest = 80 * (120 + 200);
  assert.ok(starts.at(-1)! - starts[0] < slowest / 2, "and the pass is clearly faster than one after the other");
  node.disconnect();
});

test("one slow or failed restore puts the pass back to one at a time", async (t) => {
  clock(t);
  const { node, x } = realNode();
  node.sessionId = "s";
  const { starts, ends, peaks } = await runPass(t, x, 60, (index) => (index < 30 ? 100 : 600));
  assert.ok(Math.max(...peaks.slice(0, 30)) >= 2, "it had stepped up");
  const tail = peaks.slice(40);
  assert.ok(
    tail.every((count) => count === 1),
    "after the slow answers it is one at a time again",
  );
  for (let i = 45; i < starts.length; i++) assert.ok(starts[i] - ends[i - 1] >= 200);
  node.disconnect();

  const second = realNode();
  second.node.sessionId = "s";
  const failing = await runPass(
    t,
    second.x,
    40,
    () => 100,
    (index) => index >= 10 && index % 3 === 0,
  );
  assert.ok(Math.max(...failing.peaks.slice(12)) <= 2, "refusals keep it from stepping up");
  second.node.disconnect();
});

test("a named concurrency of one never steps up, however fast the node answers", async (t) => {
  clock(t);
  const { node, x } = realNode({ restoreConcurrency: 1, restoreStartIntervalMs: 200 });
  node.sessionId = "s";
  const { peak, starts, ends } = await runPass(t, x, 40, () => 20);
  assert.equal(peak, 1);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - ends[i - 1] >= 200);
  node.disconnect();
});
