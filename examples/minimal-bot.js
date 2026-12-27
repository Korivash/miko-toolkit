import { Client, Events, GatewayIntentBits, SlashCommandBuilder } from "discord.js";
import { createMikoLink } from "@mikoradio/miko";

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  allowedMentions: { parse: [] },
});

const link = createMikoLink({
  client,
  nodes: [
    {
      name: "main",
      host: process.env.LAVALINK_HOST ?? "127.0.0.1",
      port: Number(process.env.LAVALINK_PORT ?? 2333),
      password: process.env.LAVALINK_PASSWORD,
    },
  ],
  defaultSearchEngine: process.env.SEARCH_ENGINE ?? "soundcloud",
});

const commands = [
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Play a song or a playlist")
    .addStringOption((option) => option.setName("song").setDescription("Name or link").setRequired(true)),
  new SlashCommandBuilder().setName("pause").setDescription("Pause, or go on"),
  new SlashCommandBuilder().setName("skip").setDescription("Next song"),
  new SlashCommandBuilder().setName("queue").setDescription("What is coming up"),
  new SlashCommandBuilder().setName("stop").setDescription("Stop and leave"),
];

/** @param {import("discord.js").ChatInputCommandInteraction<"cached">} interaction */
async function play(interaction) {
  const voiceChannelId = interaction.member.voice.channelId;
  if (!voiceChannelId) return interaction.reply("Join a voice channel first.");
  await interaction.deferReply();

  const found = await link.search(interaction.options.getString("song", true), { requester: interaction.user.id });
  if (!found.tracks.length) return interaction.editReply("Nothing found.");

  const player = await link.create({
    guildId: interaction.guildId,
    voiceChannelId,
    textChannelId: interaction.channelId,
    shardId: interaction.guild.shardId,
  });
  const picked = found.type === "playlist" ? found.tracks : found.tracks.slice(0, 1);
  player.queue.add(picked);
  if (!player.playing && !player.playPending) await player.play();
  return interaction.editReply(`Added ${found.playlistName ?? picked[0].title}.`);
}

/** @param {import("discord.js").ChatInputCommandInteraction<"cached">} interaction */
async function control(interaction) {
  const player = link.players.get(interaction.guildId);
  const current = player?.queue.current;
  if (!player || !current) return interaction.reply("Nothing is playing.");

  switch (interaction.commandName) {
    case "pause":
      await player.pause(!player.paused);
      return interaction.reply(player.paused ? "Paused." : "Playing again.");
    case "skip":
      await player.skip();
      return interaction.reply(`Skipped ${current.title}.`);
    case "queue": {
      const upcoming = player.queue.slice(0, 10).map((track, index) => `${index + 1}. ${track.title}`);
      return interaction.reply([`Now: ${current.title}`, ...upcoming].join("\n").slice(0, 2000));
    }
    default:
      await player.destroy();
      return interaction.reply("Bye.");
  }
}

client.once(Events.ClientReady, async (ready) => {
  await ready.application.commands.set(commands);
  console.log(`${ready.user.tag} is ready.`);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.inCachedGuild()) return;
  try {
    await (interaction.commandName === "play" ? play(interaction) : control(interaction));
  } catch (error) {
    console.error(error);
    const sorry = "That did not work.";
    await (interaction.deferred ? interaction.editReply(sorry) : interaction.reply(sorry)).catch(() => {});
  }
});

link.on("trackStart", (player, track) => {
  const channel = client.channels.cache.get(player.textChannelId);
  if (channel?.isSendable()) channel.send(`Now playing **${track.title}** by ${track.author}`).catch(console.error);
});
link.on("queueEmpty", (player) => void player.destroy());
link.on("trackHeld", (player) => void player.destroy());
link.on("trackResolveError", (_player, track, message) => console.warn(`Could not load ${track.title}: ${message}`));
link.on("playerException", (_player, message) => console.warn(message));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    await link.dispose();
    await client.destroy();
  });
}

await client.login(process.env.DISCORD_TOKEN);
