import type { MikoRawTrack, MikoSearchOptions, MikoSearchResult, MikoTrack } from "../types.js";
import { findSameLength, findSameSong, isrcOf } from "./SameSong.js";

const CATALOGUES = ["spotify", "apple", "deezer", "tidal"];
const SEARCH_AGAIN_MS = 8_000;

type Search = { search(query: string, options?: MikoSearchOptions): Promise<MikoSearchResult> };

async function searchAgain(
  manager: Search,
  song: MikoTrack,
  text: string,
  options: MikoSearchOptions,
): Promise<MikoTrack | undefined> {
  const isrc = isrcOf(song);
  for (const query of [isrc && `"${isrc}"`, text]) {
    if (!query) continue;
    const { tracks } = await manager
      .search(query, { ...options, engine: "youtube" })
      .catch(() => ({ tracks: [] as MikoTrack[] }));
    const found =
      findSameSong(tracks, song) ?? (query !== text ? findSameLength(tracks.slice(0, 1), song) : undefined);
    if (found) return found;
  }
  return undefined;
}

function inTime<T>(work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<undefined>((done) => {
    timer = setTimeout(done, SEARCH_AGAIN_MS);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Spotify and friends describe songs, but a node usually plays them from somewhere else. */
export function isCatalogueTrack(track: Pick<MikoTrack, "sourceName">): boolean {
  const source = String(track.sourceName ?? "").toLowerCase();
  return CATALOGUES.some((name) => source.includes(name));
}

export function createMikoTrack(raw: MikoRawTrack, requester?: unknown): MikoTrack {
  const info = raw.info ?? {};
  const pluginInfo = raw.pluginInfo ?? {};
  const userData = raw.userData ?? {};
  return {
    encoded: raw.encoded ?? null,
    identifier: info.identifier ?? null,
    title: String(info.title || "Unknown"),
    author: String(info.author || "Unknown"),
    uri: info.uri ?? null,
    duration: Number(info.length ?? 0),
    position: Number(info.position ?? 0),
    artworkUrl: info.artworkUrl ?? null,
    sourceName: info.sourceName ?? null,
    isStream: info.isStream ?? false,
    isSeekable: info.isSeekable ?? true,
    isPlayable: Boolean(raw.encoded),
    requester,
    pluginInfo,
    raw: { ...raw, pluginInfo, userData },
    getUserData<T = unknown>() {
      return userData as T;
    },
    async resolver(manager, options = {}) {
      const catalogue = isCatalogueTrack(this);
      if (this.encoded && !catalogue) return this;

      const words = [this.author, this.title].filter((part) => part && part !== "Unknown").join(" ");
      const query = catalogue && words ? words : (this.uri ?? words);
      const engine = options.engine ?? (catalogue ? "youtube_music" : undefined);
      const { tracks } = await manager.search(query, engine ? { ...options, engine } : options);
      let playable = tracks[0];
      let same = true;
      if (catalogue && words && !options.engine) {
        const found = findSameSong(tracks, this) ?? (await inTime(searchAgain(manager, this, words, options)));
        same = Boolean(found);
        playable = found ?? playable;
      }
      if (!playable) return this;

      const { title, author, uri, duration, artworkUrl, getUserData } = this;
      // Another recording keeps its own name, so the bot shows what is heard.
      const label =
        catalogue && same
          ? { title, author, uri, duration, artworkUrl, isPlayable: Boolean(playable.encoded) }
          : {};
      return Object.assign(this, playable, label, {
        requester: this.requester,
        getUserData,
        raw: { ...playable.raw, userData },
      });
    },
  };
}
