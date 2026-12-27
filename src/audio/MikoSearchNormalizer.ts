import { createMikoTrack } from "./MikoTrackFactory.js";
import type { MikoSearchOptions, MikoSearchResult } from "../types.js";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function track(value: unknown): value is Record<string, unknown> {
  return record(value) && typeof value.encoded === "string" && !!value.encoded && record(value.info);
}

export function normalizeSearch(raw: unknown, options: MikoSearchOptions): MikoSearchResult {
  if (!record(raw)) throw new Error("Invalid Lavalink load response.");
  const type = String(raw.loadType ?? "empty").toLowerCase();
  const data = raw.data;
  if (type === "error" || type === "load_failed") {
    const message = record(data) && typeof data.message === "string" ? data.message : "Lavalink track loading failed.";
    throw new Error(message.slice(0, 300));
  }
  if (type === "playlist" && record(data)) {
    return {
      type: "playlist",
      playlistName: record(data.info) && typeof data.info.name === "string" ? data.info.name : undefined,
      tracks: (Array.isArray(data.tracks) ? data.tracks : [])
        .filter(track)
        .map((value) => createMikoTrack(value, options.requester)),
    };
  }
  if (type === "track" && track(data)) return { type: "track", tracks: [createMikoTrack(data, options.requester)] };
  return {
    type: "search",
    tracks:
      type === "search" && Array.isArray(data)
        ? data.filter(track).map((value) => createMikoTrack(value, options.requester))
        : [],
  };
}
