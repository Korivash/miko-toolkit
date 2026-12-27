import assert from "node:assert/strict";
import { test } from "node:test";
import { createMikoTrack } from "../src/audio/MikoTrackFactory.js";

const track = (sourceName: string, author: string, title: string, seconds: number, isrc?: string) =>
  createMikoTrack({
    encoded: `${author}-${title}`,
    info: { sourceName, author, title, length: seconds * 1000, isrc, uri: `https://x/${title}` },
  });

async function play(song: ReturnType<typeof track>, answers: Record<string, ReturnType<typeof track>[]>) {
  const asked: string[] = [];
  const played = await song.resolver({
    search: async (query, options) => {
      const key = `${options?.engine}:${query}`;
      asked.push(key);
      return { type: "SEARCH", tracks: answers[key] ?? [] } as never;
    },
  });
  return { played, asked };
}

test("the first hit is skipped when it is another song of the same artist and length", async () => {
  const { played, asked } = await play(track("spotify", "Excision", "Throwin' Elbows", 182), {
    "youtube_music:Excision Throwin' Elbows": [
      track("youtube", "Excision", "Bonebreaker", 181),
      track("youtube", "Excision", "Throwin Elbows (Official)", 183),
    ],
  });
  assert.equal(played.encoded, "Excision-Throwin Elbows (Official)");
  assert.equal(played.title, "Throwin' Elbows");
  assert.equal(asked.length, 1);
});

test("additions in brackets do not matter, a live version does", async () => {
  const { played } = await play(track("deezer", "ILLENIUM", "Good Things Fall Apart (with Jon Bellion)", 216), {
    "youtube_music:ILLENIUM Good Things Fall Apart (with Jon Bellion)": [
      track("youtube", "ILLENIUM", "Good Things Fall Apart (Live)", 217),
      track("youtube", "ILLENIUM", "Good Things Fall Apart", 217),
    ],
  });
  assert.equal(played.encoded, "ILLENIUM-Good Things Fall Apart");
});

test("a title in another script is found by its recording code", async () => {
  const kanji = track("youtube", "YOASOBI", "\u30a2\u30a4\u30c9\u30eb", 214);
  const { played } = await play(track("spotify", "YOASOBI", "Idol", 213, "JPP302300150"), {
    "youtube_music:YOASOBI Idol": [kanji],
    'youtube:"JPP302300150"': [kanji],
  });
  assert.equal(played.encoded, kanji.encoded);
  assert.equal(played.title, "Idol");
});

test("YouTube itself is asked when YouTube Music has only other songs", async () => {
  const { played } = await play(track("spotify", "Excision", "Throwin' Elbows", 182), {
    "youtube_music:Excision Throwin' Elbows": [track("youtube", "Excision", "Bonebreaker", 181)],
    "youtube:Excision Throwin' Elbows": [track("youtube", "ExcisionVEVO", "Excision - Throwin' Elbows", 184)],
  });
  assert.equal(played.encoded, "ExcisionVEVO-Excision - Throwin' Elbows");
});

test("with nothing better the first hit plays under its own name", async () => {
  const { played } = await play(track("spotify", "Excision", "Throwin' Elbows", 182), {
    "youtube_music:Excision Throwin' Elbows": [track("youtube", "Excision", "Bonebreaker", 181)],
  });
  assert.equal(played.title, "Bonebreaker");
});

test("no hit at all leaves the song unresolved", async () => {
  const { played } = await play(track("spotify", "A", "B", 100), {});
  assert.equal(played.title, "B");
  assert.equal(played.encoded, "A-B");
});
