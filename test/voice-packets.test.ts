import assert from "node:assert/strict";
import { test } from "node:test";
import { routeRawVoicePacket } from "../src/audio/VoiceGatewayRouter.js";
import type { MikoPlayer } from "../src/audio/MikoPlayer.js";

function fakePlayer() {
  const calls: Array<Record<string, unknown>> = [];
  const player = {
    updateVoiceState(state: Record<string, unknown>) {
      calls.push(state);
    },
  } as unknown as MikoPlayer;
  return { player, calls };
}

test("extracts channelId from Discord's raw VOICE_STATE_UPDATE packet", () => {
  const { player, calls } = fakePlayer();

  routeRawVoicePacket(
    {
      t: "VOICE_STATE_UPDATE",
      d: { guild_id: "guild-1", user_id: "bot-1", session_id: "session-1", channel_id: "channel-1" },
    },
    "bot-1",
    (guildId) => (guildId === "guild-1" ? player : undefined),
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.channelId, "channel-1");
  assert.equal(calls[0]!.sessionId, "session-1");
});

test("passes channelId: null through when Discord reports the bot has left voice", () => {
  const { player, calls } = fakePlayer();

  routeRawVoicePacket(
    {
      t: "VOICE_STATE_UPDATE",
      d: { guild_id: "guild-1", user_id: "bot-1", session_id: "session-1", channel_id: null },
    },
    "bot-1",
    () => player,
  );

  assert.equal(calls[0]!.channelId, null);
});

test("ignores VOICE_STATE_UPDATE packets for other users", () => {
  const { player, calls } = fakePlayer();

  routeRawVoicePacket(
    { t: "VOICE_STATE_UPDATE", d: { guild_id: "guild-1", user_id: "someone-else", channel_id: "channel-1" } },
    "bot-1",
    () => player,
  );

  assert.equal(calls.length, 0);
});

test("VOICE_SERVER_UPDATE carries token/endpoint but not channelId", () => {
  const { player, calls } = fakePlayer();

  routeRawVoicePacket(
    { t: "VOICE_SERVER_UPDATE", d: { guild_id: "guild-1", token: "token-1", endpoint: "endpoint-1" } },
    "bot-1",
    () => player,
  );

  assert.equal(calls[0]!.token, "token-1");
  assert.equal(calls[0]!.endpoint, "endpoint-1");
  assert.ok(!("channelId" in calls[0]!));
});
