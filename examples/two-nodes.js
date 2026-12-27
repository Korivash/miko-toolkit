import { Client, Events, GatewayIntentBits, SlashCommandBuilder } from "discord.js";
import { createMikoLink, NodeCover } from "@mikoradio/miko";

const { env } = process;
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  allowedMentions: { parse: [] },
});

const link = createMikoLink({
  client,
  nodes: [
    {
      name: "a",
      host: env.LAVALINK_HOST ?? "127.0.0.1",
      port: Number(env.LAVALINK_PORT ?? 2333),
      password: env.LAVALINK_PASSWORD,
    },
    {
      name: "b",
      host: env.LAVALINK_B_HOST ?? "127.0.0.1",
      port: Number(env.LAVALINK_B_PORT ?? 2334),
      password: env.LAVALINK_B_PASSWORD,
    },
  ],
  cover: new NodeCover({ names: ["a", "b"], log: console.log }),
  defaultSearchEngine: env.SEARCH_ENGINE ?? "soundcloud",
});

// The cover handles songs a node refuses. When a whole node goes away, its players are moved here.
link.on("nodeDisconnect", async (node) => {
  for (const player of link.players.values.filter((player) => player.node === node)) {
    const outcome = await player.rescue("node lost");
    console.log(`Guild ${player.guildId}: ${outcome ?? "nothing to move"}`);
  }
});

const commands = [
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Play a song")
    .addStringOption((option) => option.setName("song").setDescription("Name or link").setRequired(true)),
  new SlashCommandBuilder().setName("nodes").setDescription("How the nodes are doing"),
  new SlashCommandBuilder().setName("stop").setDescription("Stop and leave"),
];

/** @param {import("discord.js").ChatInputCommandInteraction<"cached">} interaction */
async function play(interaction) {
  const voiceChannelId = interaction.member.voice.channelId;
  if (!voiceChannelId) return "Join a voice channel first.";
  const { tracks } = await link.search(interaction.options.getString("song", true));
  if (!tracks.length) return "Nothing found.";
  const player = await link.create({
    guildId: interaction.guildId,
    voiceChannelId,
    textChannelId: interaction.channelId,
    shardId: interaction.guild.shardId,
  });
  player.queue.add(tracks[0]);
  if (!player.playing && !player.playPending) await player.play();
  return `Added ${tracks[0].title}, playing on node ${player.node.options.name}.`;
}

function nodes() {
  return link.nodes
    .health()
    .map((node) => `${node.name}: ${node.available ? "up" : "down"}, ${node.trackedPlayers} players of this bot`)
    .join("\n");
}

client.once(Events.ClientReady, async (ready) => {
  await ready.application.commands.set(commands);
  console.log(`${ready.user.tag} is ready.`);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.inCachedGuild()) return;
  try {
    await interaction.deferReply();
    if (interaction.commandName === "play") await interaction.editReply(await play(interaction));
    else if (interaction.commandName === "nodes") await interaction.editReply(nodes());
    else {
      await link.destroy(interaction.guildId);
      await interaction.editReply("Bye.");
    }
  } catch (error) {
    console.error(error);
    await interaction.editReply("That did not work.").catch(() => {});
  }
});

link.on("queueEmpty", (player) => void player.destroy());
link.on("trackHeld", (player) => void player.destroy());
link.on("playerException", (_player, message) => console.warn(message));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    await link.dispose();
    await client.destroy();
  });
}

await client.login(env.DISCORD_TOKEN);
