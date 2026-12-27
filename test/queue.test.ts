import assert from "node:assert/strict";
import { test } from "node:test";
import { MikoQueue } from "../src/audio/MikoQueue.js";
import type { MikoTrack } from "../src/types.js";

const tracks = (count: number) => Array.from({ length: count }, (_, i) => ({ title: `t${i}` }) as unknown as MikoTrack);

test("add() accepts arrays too large to spread into push() as call arguments", () => {
  const queue = new MikoQueue();
  queue.add(tracks(200_000));
  assert.equal(queue.current?.title, "t0");
  assert.equal(queue.length, 199_999);

  queue.add(tracks(200_000));
  assert.equal(queue.length, 399_999);
});
