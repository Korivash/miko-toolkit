import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test } from "node:test";
import { Events } from "discord.js";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import { MikoRest } from "../src/audio/MikoRest.js";
import { DiscordJsGatewayBridge } from "../src/discord/DiscordJsGatewayBridge.js";
import { ConsoleMikoLogger } from "../src/logger.js";
import type { MikoLogger } from "../src/types.js";

for (const [phase, timeoutMs] of [
  ["headers", undefined],
  ["body", undefined],
  ["headers", 50],
] as const) {
  test(`REST deadline includes slow ${phase} (${timeoutMs ?? "default"})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const previous = getGlobalDispatcher();
    const agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    try {
      const pool = agent.get("http://unused.invalid:2333");
      const reply = pool.intercept({ path: "/v4/stats" }).reply(200, { players: 1 });
      if (phase === "headers") reply.delay(20_000);
      else {
        const dispatch = pool.dispatch.bind(pool);
        t.mock.method(pool, "dispatch", (options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) =>
          dispatch(
            options,
            new Proxy(handler, {
              get(target, key) {
                if (key === "onComplete") return () => {};
                const value = Reflect.get(target, key);
                return typeof value === "function" ? value.bind(target) : value;
              },
            }),
          ),
        );
      }
      const rest = new MikoRest(
        { name: "fake", host: "unused.invalid", port: 2333, requestTimeoutMs: timeoutMs },
        () => null,
      );
      let outcome: unknown;
      void rest.stats().then(
        () => {
          outcome = "resolved";
        },
        (error) => {
          outcome = error;
        },
      );
      await nextTurn();
      t.mock.timers.tick(timeoutMs ?? 10_000);
      await nextTurn();
      assert.ok(outcome instanceof Error, "request must reject at its configured/default deadline");
      assert.match(outcome.message, /timeout|timed out|aborted/i);
    } finally {
      t.mock.timers.tick(30_000);
      await nextTurn();
      setGlobalDispatcher(previous);
      await agent.close();
    }
  });
}

test("REST error response excerpt is bounded", async () => {
  const previous = getGlobalDispatcher();
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  try {
    agent.get("http://unused.invalid:2333").intercept({ path: "/v4/stats" }).reply(500, "x".repeat(20_000));
    const rest = new MikoRest({ name: "fake", host: "unused.invalid", port: 2333 }, () => null);
    await assert.rejects(rest.stats(), (error: Error) => {
      assert.ok(error.message.length < 400);
      assert.match(error.message, /500/);
      return true;
    });
  } finally {
    setGlobalDispatcher(previous);
    await agent.close();
  }
});

test("logger safely bounds circular and BigInt metadata", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "warn", (line: string) => {
    lines.push(line);
  });
  const meta: Record<string, unknown> = { count: 1n, text: "x".repeat(20_000) };
  meta.self = meta;
  assert.doesNotThrow(() => new ConsoleMikoLogger().warn("test", "message", meta));
  assert.ok(lines[0].length < 5_000);
  assert.match(lines[0], /count/);
});

test("logger snapshots bounded metadata without executing accessors or toJSON", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "warn", (line: string) => {
    lines.push(line);
  });
  let executions = 0;
  const meta = {
    large: new Array(1_000_000).fill("value"),
    get dangerous() {
      executions++;
      throw new Error("getter must not run");
    },
    toJSON() {
      executions++;
      throw new Error("toJSON must not run");
    },
  };
  assert.doesNotThrow(() => new ConsoleMikoLogger().warn("test", "message", meta));
  assert.equal(executions, 0);
  assert.match(lines[0], /Truncated/);
  assert.ok(lines[0].length < 5_000);
});

test("detaching an already-ready subscription cancels its queued callback", async () => {
  const { bridge } = bridgeFixture(undefined, true);
  let calls = 0;
  const cleanup = bridge.onceReady(() => {
    calls++;
  });
  cleanup();
  await nextTurn();
  assert.equal(calls, 0);
});

function bridgeFixture(send: () => unknown = () => {}, ready = false) {
  const client = Object.assign(new EventEmitter(), {
    ws: { shards: new Map([[0, { send }]]) },
    user: { id: "bot" },
    isReady: () => ready,
  });
  const warnings: unknown[][] = [];
  const logger: MikoLogger = {
    debug() {},
    info() {},
    error() {},
    warn(...args) {
      warnings.push(args);
    },
  };
  const Bridge = DiscordJsGatewayBridge as unknown as new (
    client: unknown,
    logger: MikoLogger,
  ) => DiscordJsGatewayBridge;
  return { client, warnings, bridge: new Bridge(client, logger) };
}
const voice = { guildId: "guild", channelId: "voice", shardId: 0 };

test("rejected shard sends are observed and diagnosed", async () => {
  let caught = false;
  const thenable = {
    then(resolve: unknown, reject: (error: Error) => void) {
      caught = typeof reject === "function";
      reject(new Error("gateway rejected"));
    },
  };
  const { bridge, warnings } = bridgeFixture(() => thenable);
  bridge.sendVoiceStateUpdate(voice);
  await nextTurn();
  assert.ok(caught, "bridge must consume the rejected send result");
  assert.equal(warnings.length, 1);
});

test("already-ready client invokes onceReady asynchronously exactly once", async () => {
  const { client, bridge } = bridgeFixture(undefined, true);
  let calls = 0;
  bridge.onceReady(() => {
    calls++;
  });
  assert.equal(calls, 0, "construction must finish before the ready callback");
  await nextTurn();
  assert.equal(calls, 1, "an already-ready client needs no future ready event");
  client.emit(Events.ClientReady);
  assert.equal(calls, 1);
  assert.equal(client.listenerCount(Events.ClientReady), 0);
});

test("bridge subscriptions detach raw and pending ready listeners", () => {
  const { client, bridge } = bridgeFixture();
  const rawCleanup = bridge.onRaw(() => {}) as unknown;
  const readyCleanup = bridge.onceReady(() => {}) as unknown;
  assert.equal(typeof rawCleanup, "function");
  assert.equal(typeof readyCleanup, "function");
  (rawCleanup as () => void)();
  (readyCleanup as () => void)();
  assert.equal(client.listenerCount("raw"), 0);
  assert.equal(client.listenerCount(Events.ClientReady), 0);
});

test("missing shard warnings use configured logger and rate limit retries", () => {
  const { bridge, warnings } = bridgeFixture();
  for (let i = 0; i < 100; i++) bridge.sendVoiceStateUpdate({ ...voice, shardId: 9, guildId: String(i) });
  assert.equal(warnings.length, 1);
});
