import type { MikoPlayer } from "./MikoPlayer.js";

export function routeRawVoicePacket(
  packet: Record<string, unknown>,
  botId: string | null,
  getPlayer: (guildId: string) => MikoPlayer | undefined,
): void {
  const type = packet.t;
  const data = packet.d as Record<string, unknown> | undefined;
  if (!data) return;

  if (type === "VOICE_STATE_UPDATE") {
    const guildId = String(data.guild_id ?? "");
    const userId = String(data.user_id ?? "");
    if (userId !== botId) return;
    getPlayer(guildId)?.updateVoiceState({
      sessionId: String(data.session_id ?? ""),
      channelId: data.channel_id ? String(data.channel_id) : null,
    });
  } else if (type === "VOICE_SERVER_UPDATE") {
    const guildId = String(data.guild_id ?? "");
    getPlayer(guildId)?.updateVoiceState({
      token: String(data.token ?? ""),
      endpoint: data.endpoint ? String(data.endpoint) : undefined,
    });
  }
}
