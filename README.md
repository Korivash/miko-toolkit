<p align="center"><img src="docs/img/header.svg" alt="A fallen radio mast, a mast on air, and a cat plugging the cable over" width="100%"></p>

<p align="center">
  <a href="https://github.com/Korivash/miko-toolkit/actions/workflows/ci.yml"><img src="https://github.com/Korivash/miko-toolkit/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-ff8a4c" alt="GPL-3.0 license"></a>
</p>

A [Lavalink](https://lavalink.dev) v4 client for Discord music bots, in TypeScript. It has the queue, the filters and the player you expect. What it really cares about is the other part: what your bot does when a node crashes, a song is blocked, an answer never arrives, or somebody presses skip at exactly the wrong moment.

It grew out of the player behind [Miko Radio](https://mikoradio.com), and most of what is in here was learned by getting it wrong there first.

**[Quick start](#quick-start) · [When a node dies](#when-a-node-dies) · [API](#api) · [Recipes](#recipes) · [Troubleshooting](#troubleshooting) · [FAQ](#faq)**

## Five minutes of your time

If you have run a music bot, you know these evenings:

- One song fails, then the next, and the bot races through a playlist of two hundred songs in three minutes without playing one. **Here** it waits 5, 15 and 45 seconds between tries after repeated failures, then stops, and the queue is still there.
- Lavalink restarts and every server goes quiet. **Here** the players come back where they were, one after the other, faster only while the node keeps up.
- You press stop, the request times out, and now the bot shows an empty queue while the song plays on. **Here** a request without an answer is followed by a question to the node, and the queue changes only when the node agrees.
- Somebody jumps to song twelve, the node refuses it, and eleven songs are gone. **Here** the queue goes back to exactly what it was.

## Is this the right one for you?

There are good Lavalink clients already. This is how they differ, checked in December 2026 against Shoukaku 4.3 and lavalink-client 2.11.

|                                          | miko-toolkit                                            | [Shoukaku](https://github.com/shipgirlproject/Shoukaku)             | [lavalink-client](https://github.com/tomato6966/lavalink-client)     |
| ---------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Queue included                           | yes                                                     | no, by design ([Kazagumo](https://github.com/Takiyo0/Kazagumo) adds one) | yes, with stores such as Redis                                  |
| Discord libraries                        | discord.js, others through a small interface            | discord.js, Eris, Oceanic.js, Seyfert                               | any, you pass a send function                                        |
| Moves players when a node goes away      | yes, one call in your handler                           | yes, as an option                                                   | yes                                                                  |
| Second node for one blocked song or slow search | yes, with a record of which node fails more      | no                                                                  | no                                                                   |
| Lavalink session resuming                | **no**, players are rebuilt in a new session            | yes                                                                 | yes                                                                  |
| NodeLink extras                          | no                                                      | no                                                                  | yes                                                                  |
| Age                                      | new, version 0.1                                        | years of use in many bots                                           | years of use in many bots                                            |

Take Shoukaku for a small, proven base you build on. Take lavalink-client for the widest feature list. Take this one if you run two nodes, or one that has bad days, and want the bot to stay calm about it.

**What it does not do:** no Lavalink v3, no session resuming, no saving of queues to a database, no recording of voice, no lyrics, no starting of shard processes. It cannot make a song playable that no node can play.

## Quick start

You need Node.js 20.18.1 or newer, Docker for Lavalink, and a [bot token](https://discord.com/developers/applications). Invite the bot with the scopes `bot` and `applications.commands` and the permissions to connect, speak and send messages.

```bash
git clone https://github.com/Korivash/miko-toolkit.git
cd miko-toolkit
npm install

cp examples/.env.example examples/.env      # put your token in there
docker compose -f examples/compose.yml up -d
node --env-file=examples/.env examples/minimal-bot.js
```

Join a voice channel and type `/play`. The example searches SoundCloud, because a plain Lavalink can do that without plugins.

[`examples/minimal-bot.js`](examples/minimal-bot.js) is the whole bot in one file: play, pause, skip, queue, stop. [`examples/two-nodes.js`](examples/two-nodes.js) is the one that survives a crash.

### In your own bot

The package is not on npm yet. Install it from GitHub, which builds it on the way:

```bash
npm install github:Korivash/miko-toolkit discord.js
```

The import name is `@mikoradio/miko`:

```js
import { Client, GatewayIntentBits } from "discord.js";
import { createMikoLink } from "@mikoradio/miko";

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });

const link = createMikoLink({
  client,
  nodes: [{ name: "main", host: "127.0.0.1", port: 2333, password: "youshallnotpass" }],
  defaultSearchEngine: "soundcloud",
});

link.on("trackStart", (player, track) => console.log(`${track.title} in ${player.guildId}`));

await client.login(process.env.DISCORD_TOKEN);
```

And in a command:

```js
const player = await link.create({ guildId, voiceChannelId, textChannelId, shardId: guild.shardId });
const { tracks } = await link.search("never gonna give you up", { requester: user.id });

if (tracks.length) player.queue.add(tracks[0]);
if (!player.playing && !player.playPending) await player.play();
```

## When a node dies

<p align="center"><img src="docs/img/node-dies.svg" alt="Timeline: node a stops at 1:23, the player keeps the position, node b goes on at 1:23" width="100%"></p>

Give the nodes a `NodeCover` and tell the players to leave when their node does:

```js
import { NodeCover, createMikoLink } from "@mikoradio/miko";

const link = createMikoLink({
  client,
  nodes: [
    { name: "a", host: "10.0.0.1", port: 2333, password: "secret" },
    { name: "b", host: "10.0.0.2", port: 2333, password: "secret" },
  ],
  cover: new NodeCover({ names: ["a", "b"], log: console.log }),
});

link.on("nodeDisconnect", async (node) => {
  for (const player of link.players.values) {
    if (player.node === node) await player.rescue("node lost");
  }
});
```

The handler is yours on purpose. With one healthy node left you may want to move only the guilds that matter most, or wait a few seconds for a restart. Without it, the players wait for their own node and are restored there.

The cover also does things you never see:

- **A song that one node refuses** starts on the other one, or continues there at the same place. One move per start, so a broken song does not play ping-pong.
- **A search that stays silent** for 3.5 seconds (5 for links) is asked on the other node too. The first good answer wins.
- **A node that fails clearly more than the other** gets no new work of that kind, YouTube searches for instance, until three careful tries in a row succeed.

The exact rules, and what happens with only one node, are in [docs/when-things-break.md](docs/when-things-break.md).

## How it fits together

```mermaid
flowchart LR
  subgraph bot [Your bot]
    D[discord.js client] <--> B[Gateway bridge]
    B <--> L[MikoLink]
    L --> P[Players<br/>queue, filters, position]
    L --> C[NodeCover]
  end
  L <-->|websocket and REST| A[(Lavalink a)]
  L <-->|websocket and REST| E[(Lavalink b)]
  A -->|audio| V((Voice channel))
  E -.->|audio, if a fails| V
```

One `MikoLink` per process, one player per guild. Audio never passes through your bot: Lavalink sends it to Discord. The bridge is the only part that knows discord.js.

## API

The tables list what is meant for you. Everything is typed, so your editor knows the rest. What is not listed here may change without notice.

### `createMikoLink(options)`

| Option                | Default      | What it does                                                                                   |
| --------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| `client`              | required     | Your discord.js client                                                                         |
| `nodes`               | required     | Lavalink servers, see below                                                                    |
| `defaultSearchEngine` | `"deezer"`   | Used when a query is no link. Deezer needs a Lavalink plugin, `"soundcloud"` works without one |
| `cover`               | none         | A `NodeCover` that lets nodes stand in for each other                                          |
| `plugins`             | none         | Own search sources, see [recipes](#your-own-search-source)                                     |
| `retryCount`          | `Infinity`   | Reconnect tries before `nodeClosed`                                                            |
| `retryDelayMs`        | `3000`       | First reconnect delay. It doubles up to `reconnectMaxDelayMs`, with some randomness            |
| `logger`              | console      | Anything with `debug`, `info`, `warn` and `error`                                              |
| `routePlayback`       | none         | Chooses the node per guild, see [recipes](#a-better-node-for-some-guilds)                      |
| `onRoutingFallback`   | none         | Called when that choice failed and the fallback was used                                       |

`new MikoLink({ bridge, ...options })` is the same without discord.js. Write a `MikoGatewayBridge` for your library: five members, [`DiscordJsGatewayBridge`](src/discord/DiscordJsGatewayBridge.ts) is the example.

### Node options

| Option                  | Default             | What it does                                                         |
| ----------------------- | ------------------- | -------------------------------------------------------------------- |
| `name`, `host`, `port`  | required            |                                                                      |
| `password`              | `"youshallnotpass"` | The password in Lavalink's `application.yml`                         |
| `secure`                | `false`             | `https` and `wss`                                                    |
| `reserved`              | `false`             | Only used when named, never picked automatically                     |
| `requestTimeoutMs`      | `10000`             | Deadline for a whole REST request, body included                     |
| `handshakeTimeoutMs`    | `15000`             | From connecting until Lavalink says "ready"                          |
| `reconnectMaxDelayMs`   | `60000`             | Longest wait between two tries                                       |
| `restorePlayers`        | `true`              | Rebuild the players after a reconnect                                |
| `restoreMaxConcurrency` | `4`                 | How many may be rebuilt at once while the node answers fast          |
| `restoreConcurrency`    | automatic           | A fixed number instead                                               |

There are a few more for fine tuning in [`MikoNodeOptions`](src/types.ts).

### `MikoLink`

| Member                           | What it does                                                                                              |
| -------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `create(options)`                | Joins and returns the player. Beside the ids: `volume`, `deaf`, `mute`, `nodeName`. Returns the existing one if the guild has one                               |
| `search(query, options?)`        | Links, plain words, or a Lavalink identifier like `ytsearch:words`. Options: `engine`, `requester`, `nodeName`, `coverAfterMs` |
| `destroy(guildId)`               | Leaves and forgets the queue                                                                              |
| `dispose()`                      | Leaves everywhere and closes the nodes. For a clean shutdown                                              |
| `players`                        | `get(guildId)`, `values`, `size`, `forEach`                                                               |
| `nodes`                          | `get(name)`, `values`, `add(options)`, `remove(name)`, `health()`, `getLeastUsed()`, `getFailoverNode(from)` |

`search` resolves to `{ type, tracks, playlistName }` with `type` being `"track"`, `"playlist"` or `"search"`.

### `MikoPlayer`

| Method                          | What it does                                                                                     |
| ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `play(track?, options?)`        | Without a track: whatever is next. With one: that song now, and the interrupted one goes back to the front unless `replaceCurrent` is set. More options: `position`, `endTime`, `pause`, `noReplace`, `automatic`, `canStart` |
| `pause(paused = true)`, `resume()` |                                                                                               |
| `skip()`                        | Next song. In a queue loop the skipped one goes to the back                                      |
| `previous()`                    | The last played song, and the current one after it                                               |
| `jumpTo(index)`                 | An upcoming song now, the others keep their place                                                |
| `skipThrough(index)`            | An upcoming song now, the ones before it count as played                                         |
| `seek(ms)`, `setVolume(0 to 200)` | The volume starts at 50                                                                        |
| `setLoop(mode)`                 | `"none"`, `"track"` or `"queue"`                                                                 |
| `stop()`                        | Ends the song, clears the queue and stays in the channel                                         |
| `destroy()`                     | All of that, and leaves                                                                          |
| `setVoiceChannel(id)`, `setTextChannel(id)`, `disconnect()`, `connect()` |                                                         |
| `rescue(reason)`                | Moves the song to the other node. Resolves to `"moved"`, `"failed"`, or `null` if there was nothing to do |
| `resumeHeld()`, `retryBreakAfter(ms)`, `playWhileResting(track)` | For [bots that never leave](#stay-in-the-channel-247)           |

| Property                              | What it says                                                          |
| ------------------------------------- | --------------------------------------------------------------------- |
| `queue`                               | See below                                                             |
| `filter`                              | See below                                                             |
| `playing`, `paused`, `playPending`    | `playPending`: a song is being looked up or sent right now            |
| `position`, `volume`, `loop`, `state` | `position` in ms, as last confirmed                                   |
| `held`, `resting`, `onBreak`          | The current song waits, and why                                       |
| `node`, `guildId`, `shardId`, `voiceChannelId`, `textChannelId` |                                             |
| `data`                                | A `Map` for your own things                                           |

### `player.queue`

The queue is an array of the upcoming songs, so `map`, `slice` and `length` just work. The song that is playing is `queue.current`, the last 25 are in `queue.previous`.

`add(track or tracks)`, `remove(index)`, `move(from, to)`, `shuffle()`, `clear()`, `peek()`, `duration`, `isEmpty`, `snapshot()`

### `player.filter`

`set(preset or filters)` replaces, `update(filters)` changes only what you name, `clear()` turns everything off, `value` is what is on.

Presets: `bassboost`, `treble`, `vocal`, `loudness`, `nightcore`, `slowed`, `lofi`, `8d`, `karaoke`, `tremolo`, `vibrato`, `mono`. The values are in [`filterPresets.ts`](src/audio/filterPresets.ts). Tune them to your taste.

### Events on `link`

| Event                                      | Arguments                           | When                                                                   |
| ------------------------------------------ | ----------------------------------- | ---------------------------------------------------------------------- |
| `trackStart`                               | `player, track`                     |                                                                        |
| `trackEnd`                                 | `player, track, data`               | A song ended and another one follows, or `stop()` was called. Failed songs report `playerException` instead              |
| `queueEmpty`                               | `player, queue, reason`             | The last song ended. There is no `trackEnd` for that one               |
| `trackResolveError`                        | `player, track, message`            | A song could not be started and was left out                           |
| `trackStuck`                               | `player, data`                      | The node reports no audio                                              |
| `trackHeld`                                | `player, track, data`               | The node dropped the song because nobody was there to hear it          |
| `playbackBreak`                            | `player, { round, failures }`       | Too many failures in a row, the player stopped trying                  |
| `playbackBreakEnd`                         | `player, "played"` or `"listener"`  | A song was heard again, or a person took over                          |
| `playerException`                          | `player, message, data`             | Something about this player went wrong. Log this one                   |
| `playerCreate`, `playerDestroy`, `playerStop`, `playerUpdate`, `playerWebsocketClosed` | `player` and data |                                             |
| `playerPause`, `playerResume`              | `player, track`                     |                                                                        |
| `playerMoved`                              | `player, oldChannel, newChannel`    | Also when somebody drags or kicks the bot, then `newChannel` is `null` |
| `playerRestored`, `playerRestoreFailed`    | `player`, and the error             | After a reconnect                                                      |
| `nodeConnect`, `nodeDisconnect`, `nodeError`, `nodeClosed` | `node` and data     | `nodeClosed`: gave up reconnecting                                     |
| `queueAdd`, `queueRemove`, `queueMove`, `queueShuffle`, `queueClear` | `player, queue`, and the track |                                                   |

## Recipes

### Stay in the channel, 24/7

Discord encrypts voice end to end, and with nobody else in the channel Lavalink has nobody to send to. After a while it lets go of the song. The player keeps it as `player.held` and you continue when somebody comes back:

```js
import { Events } from "discord.js";

client.on(Events.VoiceStateUpdate, async (_before, now) => {
  const player = link.players.get(now.guild.id);
  if (!player?.held || player.held.paused || now.member?.user.bot) return;
  if (now.channelId === player.voiceChannelId) await player.resumeHeld();
});

link.on("playbackBreak", (player) => {
  player.retryBreakAfter(15 * 60_000);
});
```

Queues live in memory. To survive a restart of the bot itself, save `queue.snapshot()` where you like and build the player again on start.

### Autoplay when the queue runs out

```js
link.on("queueEmpty", async (player) => {
  const last = player.queue.previous.at(-1);
  if (!last) return;
  const { tracks } = await link.search(`${last.author} radio`, { engine: "soundcloud" });
  const next = tracks.find((track) => track.identifier !== last.identifier);
  if (!next) return;
  player.queue.add(next);
  await player.play(undefined, { automatic: true });
});
```

`automatic` tells the player that no person chose this song. If everything fails tonight, autoplay then waits as well instead of asking for a new song every second.

### Filters

```js
await player.filter.set("nightcore");
await player.filter.update({ rotation: { rotationHz: 0.1 } });
await player.filter.set({ equalizer: [{ band: 0, gain: 0.25 }, { band: 1, gain: 0.15 }] });
await player.filter.clear();
```

### A better node for some guilds

```js
import { createMikoLink } from "@mikoradio/miko";

const supporters = new Set(["100000000000000001"]);

const link = createMikoLink({
  client,
  nodes: [
    { name: "everyone", host: "10.0.0.1", port: 2333 },
    { name: "supporters", host: "10.0.0.2", port: 2333, reserved: true },
  ],
  routePlayback: async (guildId) =>
    supporters.has(guildId) ? { primary: "supporters", fallback: "everyone" } : { primary: "everyone" },
});
```

The song is looked up on the new node before the old one is touched. If the move fails, the old song is put back.

### Several processes

`MikoClusterPlanner` does the arithmetic. Starting the processes, and Discord's limit for logins, stay with you.

```js
import { Client, GatewayIntentBits } from "discord.js";
import { MikoClusterPlanner } from "@mikoradio/miko";

const plan = MikoClusterPlanner.fixed({ totalClusters: 4, shardsPerCluster: 8 });
const clusterId = Number(process.env.CLUSTER_ID); // counted from 1

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  shards: [...plan.shardsForCluster(clusterId)],
  shardCount: plan.totalShards,
});

console.log(`Guild 100000000000000001 lives in cluster ${plan.clusterForGuild("100000000000000001")}`);
```

Each process has its own `MikoLink`. They can share the same Lavalink nodes.

### Your own search source

```js
link.use({
  id: "jingles",
  searchPrefix: "scsearch",
  async search(query, { requester }) {
    const url = `https://example.com/jingles/${encodeURIComponent(query)}.mp3`;
    return link.search(url, { requester });
  },
});

const { tracks } = await link.search("good-morning", { engine: "jingles" });
```

Return `null` or no tracks, and `searchPrefix` is tried on Lavalink instead.

### A health page

```js
import { createServer } from "node:http";

createServer((_request, response) => {
  const nodes = link.nodes.health();
  response.writeHead(nodes.some((node) => node.available) ? 200 : 503, { "content-type": "application/json" });
  response.end(JSON.stringify(nodes));
}).listen(8080, "127.0.0.1");
```

The answer has names, load and player counts. No hosts, no passwords.

## Troubleshooting

| You see                                                              | Look here                                                                                                                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `No Lavalink nodes are available.`                                   | The node is not ready yet, or the password is wrong. Listen to `nodeError`. A new Lavalink needs some seconds to start                                  |
| `Unexpected server response: 401`                                    | The password                                                                                                                                           |
| `Unexpected server response: 404`                                    | Probably Lavalink v3. This needs v4                                                                                                                             |
| `Voice connection was never confirmed after repeated retries.`       | The intent `GuildVoiceStates` is missing, the bot may not connect to that channel, or `shardId` is wrong                                                |
| Everything looks right, but no sound                                 | Lavalink older than 4.2.0. Since March 2026 Discord accepts only end-to-end encrypted voice, and 4.2.0 is the first version that can do it              |
| Searches find nothing                                                | The default engine is `deezer`, which needs a plugin such as [LavaSrc](https://github.com/topi314/LavaSrc). Set `defaultSearchEngine`                   |
| YouTube does not work                                                | Lavalink moved it to a [plugin](https://github.com/lavalink-devs/youtube-source)                                                                       |
| A Spotify, Apple Music, Deezer or Tidal song plays another recording | These tracks are looked up on YouTube Music, then on YouTube, and compared by title, artist and length. If nothing matches, the first hit plays under its own name |
| The song stops when the last person leaves                           | That is `trackHeld`, see [24/7](#stay-in-the-channel-247)                                                                                              |

Still stuck? Open an issue with your Lavalink version and the log around the problem. Take tokens and passwords out first.

## FAQ

**Is it on npm?** Not yet. Install from GitHub as shown above.

**Does it work with JavaScript and CommonJS?** JavaScript, yes. It is an ES module, so in CommonJS use `await import("@mikoradio/miko")`.

**Does it work with NodeLink or Lavalink v3?** v3, no. NodeLink is not tested.

**Why no session resuming?** Resuming helps when the bot restarts and the node stays. This library was built for the opposite case. It may come. Until then a bot restart ends the music, unless you save the queue.

**`MikoModuleKit` and `MikoAudioModule`, do I need them?** Probably not. They are the same audio engine for bots that start and stop their services as modules with dependencies, through `createMikoModules()`. That path has no events on a shared object and no moving of songs between nodes. Take `MikoLink`.

**May I play whatever I want with this?** This is a remote control for a Lavalink server. It hosts nothing, downloads nothing and brings no music. Which sources you connect, and whether you are allowed to use them under their terms and the law where you live, is your responsibility.

## Development

```bash
npm install
npm test            # builds, then runs everything against fake nodes and mocked clocks
npm run typecheck
npm run check:docs  # every code sample on this page goes through the compiler
```

The tests need no token and no Lavalink. Both example bots run in them against a small server that speaks the Lavalink protocol, crash included. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[GPL-3.0](LICENSE): use it, change it, and if you share what you build with it, share the source too. It stands on the shoulders of others, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
