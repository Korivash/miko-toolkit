import assert from "node:assert/strict";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { fakeDiscord, GUILD } from "./helpers/fakeDiscord.js";
import { fakeLavalink, PASSWORD, until } from "./helpers/fakeLavalink.js";

test("two nodes cover for each other: a blocked song and a crashed node both go on", async () => {
  const a = await fakeLavalink("a");
  const b = await fakeLavalink("b");
  after(() => b.crash());
  Object.assign(process.env, {
    LAVALINK_PORT: String(a.port),
    LAVALINK_PASSWORD: PASSWORD,
    LAVALINK_B_PORT: String(b.port),
    LAVALINK_B_PASSWORD: PASSWORD,
  });
  const discord = fakeDiscord();
  await import(pathToFileURL("examples/two-nodes.js").href);
  after(() => process.emit("SIGTERM"));
  for (let tries = 0; tries < 50 && (await discord.command("nodes")).includes("down"); tries++);
  assert.match(await discord.command("nodes"), /^a: up, 0 .*\nb: up, 0 /);

  a.refuse((encoded) => encoded === "blocked");
  await discord.command("play", "blocked");
  await until(() => b.plays.length === 1, "node b to take the song that a refused");
  assert.equal(b.plays[0]?.encoded, "blocked");
  await discord.command("stop");

  assert.equal(await discord.command("play", "long song"), "Added long song, playing on node a.");
  a.report(GUILD, 83_000);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await a.crash();
  await until(() => b.plays.length === 2, "node b to take over after the crash");
  const taken = b.plays[1]!;
  assert.equal(taken.encoded, "long song");
  assert.ok(taken.position >= 83_000 && taken.position < 88_000, `continued at ${taken.position}`);
  assert.equal(taken.voice, true);
  assert.match(await discord.command("nodes"), /^a: down, 0 .*\nb: up, 1 /);
});
