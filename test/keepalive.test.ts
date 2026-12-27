import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { MikoLavalinkNode } from "../src/audio/MikoLavalinkNode.js";
import type { MikoGatewayBridge, MikoLogger } from "../src/types.js";

const INTERVAL_MS = 30_000;

class FakeSocket extends EventEmitter {
  readyState = 1;
  pings = 0;
  terminations = 0;
  ping() {
    this.pings += 1;
  }
  terminate() {
    this.terminations += 1;
  }
}

function createNode() {
  const warnings: string[] = [];
  const logger = {
    debug() {},
    info() {},
    error() {},
    warn(_scope: string, message: string) {
      warnings.push(message);
    },
  } as unknown as MikoLogger;
  const bridge = { shardCount: 1, botId: "bot-1" } as unknown as MikoGatewayBridge;
  const node = new MikoLavalinkNode(
    { name: "test-node", host: "127.0.0.1", port: 2333, password: "x" } as never,
    bridge,
    logger,
    { retryCount: 0, retryDelayMs: 1 },
  );
  const internals = node as unknown as {
    startKeepAlive(socket: FakeSocket): void;
    stopKeepAlive(): void;
    runKeepAliveTick(socket: FakeSocket, now: number): void;
    lastKeepAliveTickAt: number;
  };
  const socket = new FakeSocket();
  internals.startKeepAlive(socket);
  const start = internals.lastKeepAliveTickAt;
  return { internals, socket, warnings, start, cleanup: () => internals.stopKeepAlive() };
}

test("keepalive pings on schedule and stays connected while pongs arrive", () => {
  const { internals, socket, start, cleanup } = createNode();
  internals.runKeepAliveTick(socket, start + INTERVAL_MS);
  socket.emit("pong");
  internals.runKeepAliveTick(socket, start + 2 * INTERVAL_MS);
  socket.emit("pong");
  internals.runKeepAliveTick(socket, start + 3 * INTERVAL_MS);
  assert.equal(socket.pings, 3);
  assert.equal(socket.terminations, 0);
  cleanup();
});

test("keepalive terminates a socket whose pong never arrives on an on-time check", () => {
  const { internals, socket, warnings, start, cleanup } = createNode();
  internals.runKeepAliveTick(socket, start + INTERVAL_MS);
  internals.runKeepAliveTick(socket, start + 2 * INTERVAL_MS);
  assert.equal(socket.terminations, 1);
  assert.match(warnings[0] ?? "", /missed a keepalive pong/);
  cleanup();
});

test("keepalive does not blame the socket when its own check ran late (process stall)", () => {
  const { internals, socket, warnings, start, cleanup } = createNode();
  internals.runKeepAliveTick(socket, start + INTERVAL_MS);
  internals.runKeepAliveTick(socket, start + INTERVAL_MS + 90_000);
  assert.equal(socket.terminations, 0, "a stalled process must not kill a healthy socket");
  assert.equal(socket.pings, 2, "the socket gets a fresh ping instead");
  assert.match(warnings[0] ?? "", /ran 60000ms late/);
  cleanup();
});

test("keepalive still catches a genuinely dead socket after a stall was forgiven", () => {
  const { internals, socket, start, cleanup } = createNode();
  const stalledAt = start + INTERVAL_MS + 90_000;
  internals.runKeepAliveTick(socket, start + INTERVAL_MS);
  internals.runKeepAliveTick(socket, stalledAt);
  internals.runKeepAliveTick(socket, stalledAt + INTERVAL_MS);
  assert.equal(socket.terminations, 1);
  cleanup();
});
