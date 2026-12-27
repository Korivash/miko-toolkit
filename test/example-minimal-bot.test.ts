import assert from "node:assert/strict";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { fakeDiscord, GUILD, VOICE } from "./helpers/fakeDiscord.js";
import { fakeLavalink, PASSWORD, until } from "./helpers/fakeLavalink.js";

test("the minimal bot plays, pauses, lists, skips and stops against a node on the wire", async () => {
  const node = await fakeLavalink("main");
  after(() => node.crash());
  Object.assign(process.env, { LAVALINK_PORT: String(node.port), LAVALINK_PASSWORD: PASSWORD });
  const discord = fakeDiscord();
  await import(pathToFileURL("examples/minimal-bot.js").href);
  after(() => process.emit("SIGTERM"));
  assert.deepEqual(discord.registered, ["play", "pause", "skip", "queue", "stop"]);
  assert.equal(await discord.command("skip"), "Nothing is playing.");

  await until(node.connected, "the bot to connect");
  await new Promise((resolve) => setTimeout(resolve, 50));
  let answer = "";
  for (let tries = 0; tries < 50 && answer !== "Added first."; tries++) answer = await discord.command("play", "first");
  assert.equal(answer, "Added first.");
  assert.equal(node.searches[0], "scsearch:first");
  assert.equal(node.plays[0]?.encoded, "first");
  await until(() => discord.messages.length === 1, "the now playing message");
  assert.equal(discord.messages[0], "Now playing **first** by Test");
  assert.equal(await discord.command("play", "nothing"), "Nothing found.");

  assert.equal(await discord.command("play", "second"), "Added second.");
  assert.equal(await discord.command("play", "third"), "Added third.");
  assert.equal(node.plays.length, 1, "queued songs do not interrupt");
  assert.equal(await discord.command("queue"), "Now: first\n1. second\n2. third");

  assert.equal(await discord.command("pause"), "Paused.");
  assert.equal(node.players.get(GUILD).paused, true);
  assert.equal(await discord.command("pause"), "Playing again.");

  assert.equal(await discord.command("skip"), "Skipped first.");
  await until(() => node.plays.length === 2, "the second song");
  node.finish(GUILD);
  await until(() => node.plays.length === 3, "the third song after a natural end");
  assert.deepEqual(
    node.plays.map((play) => play.encoded),
    ["first", "second", "third"],
  );

  assert.equal(node.players.get(GUILD).voice.channelId, VOICE);

  assert.equal(await discord.command("stop"), "Bye.");
  assert.equal(node.players.has(GUILD), false);
  assert.equal(await discord.command("queue"), "Nothing is playing.");
});
