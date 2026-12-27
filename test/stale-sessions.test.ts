import assert from "node:assert/strict";
import { test } from "node:test";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { MikoRest } from "../src/audio/MikoRest.js";

test("one-player probe separates missing, disconnected, malformed and unavailable responses", async () => {
  const previous = getGlobalDispatcher();
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  try {
    const rest = new MikoRest({ name: "fake", host: "unused.invalid", port: 2333 }, () => "fixture");
    const pool = agent.get("http://unused.invalid:2333");
    const path = "/v4/sessions/fixture/players/guild";
    const playback = {
      guildId: "guild",
      track: { encoded: "track" },
      paused: false,
      state: { connected: false, position: 0 },
    };
    pool.intercept({ path }).reply(200, { ...playback, voice: { private: true } });
    assert.deepEqual(await rest.getPlayer("guild"), playback);
    pool.intercept({ path }).reply(404, { message: "Player not found" });
    assert.equal(await rest.getPlayer("guild"), null);
    for (const body of [{}, { ...playback, guildId: "other" }, ""]) {
      pool.intercept({ path }).reply(200, body);
      await assert.rejects(rest.getPlayer("guild"), /Incomplete/);
    }
    pool.intercept({ path }).reply(502, "proxy details");
    await assert.rejects(rest.getPlayer("guild"), { message: "Lavalink GET player failed: 502" });
    pool.intercept({ path: path + "?noReplace=false", method: "PATCH" }).reply(502, "proxy details");
    await assert.rejects(rest.updatePlayer({ guildId: "guild", playerOptions: {} }), {
      message: "Lavalink PATCH player failed: 502",
    });
    agent.assertNoPendingInterceptors();
  } finally {
    setGlobalDispatcher(previous);
    await agent.close();
  }
});

for (const sessionAfterResponse of ["old/id", "new/id", null]) {
  test(`session 404 only invalidates its own active session (${sessionAfterResponse})`, async () => {
    const previous = getGlobalDispatcher();
    const agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    try {
      let session: string | null = "old/id";
      let invalidations = 0;
      const rest = new MikoRest(
        { name: "fake", host: "unused.invalid", port: 2333 },
        () => session,
        () => {
          invalidations++;
        },
      );
      agent
        .get("http://unused.invalid:2333")
        .intercept({ path: "/v4/sessions/old%2Fid/players/guild", method: "DELETE" })
        .reply(() => {
          session = sessionAfterResponse;
          return { statusCode: 404, data: { message: "Session not found" } };
        });
      await assert.rejects(rest.destroyPlayer("guild"), /404/);
      assert.equal(invalidations, sessionAfterResponse === "old/id" ? 1 : 0);
      agent.assertNoPendingInterceptors();
    } finally {
      setGlobalDispatcher(previous);
      await agent.close();
    }
  });
}
