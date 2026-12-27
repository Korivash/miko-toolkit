import { Client, Events } from "discord.js";

export const GUILD = "100000000000000001";
export const VOICE = "100000000000000002";
export const TEXT = "100000000000000003";
const BOT = "100000000000000004";

/** Lets a real discord.js client "log in" without Discord. The examples then run exactly as written. */
export function fakeDiscord() {
  const messages: string[] = [];
  const registered: string[] = [];
  let client: any;

  Client.prototype.login = async function (this: any) {
    client = this;
    client.user = { id: BOT, tag: "test-bot" };
    client.application = {
      commands: { set: async (list: Array<{ name: string }>) => registered.push(...list.map(({ name }) => name)) },
    };
    client.isReady = () => true;
    client.channels.cache.set(TEXT, {
      isSendable: () => true,
      send: async (text: string) => messages.push(text),
    });
    client.ws.shards.set(0, {
      send({ d }: { d: { guild_id: string; channel_id: string | null } }) {
        const state = { guild_id: d.guild_id, channel_id: d.channel_id, user_id: BOT, session_id: "voice-session" };
        const server = { guild_id: d.guild_id, token: "voice-token", endpoint: "voice.invalid" };
        setImmediate(() => {
          client.emit("raw", { t: "VOICE_STATE_UPDATE", d: state });
          if (d.channel_id) client.emit("raw", { t: "VOICE_SERVER_UPDATE", d: server });
        });
      },
    });
    client.destroy = async () => {};
    client.emit(Events.ClientReady, client);
    return "";
  };

  /** Runs a slash command and returns the last thing the bot answered. */
  async function command(name: string, song?: string): Promise<string> {
    let answer: string | undefined;
    const say = async (text: string) => void (answer = text);
    const interaction = {
      commandName: name,
      guildId: GUILD,
      channelId: TEXT,
      guild: { shardId: 0 },
      member: { voice: { channelId: VOICE } },
      user: { id: "100000000000000005" },
      options: { getString: () => song },
      deferred: false,
      isChatInputCommand: () => true,
      inCachedGuild: () => true,
      deferReply: async () => void (interaction.deferred = true),
      reply: say,
      editReply: say,
    };
    client.emit(Events.InteractionCreate, interaction);
    const end = Date.now() + 5_000;
    while (answer === undefined) {
      if (Date.now() > end) throw new Error(`No answer to /${name}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return answer;
  }

  return { command, messages, registered };
}
