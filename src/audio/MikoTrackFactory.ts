import type { MikoRawTrack, MikoTrack } from "../types.js";

const CATALOGUES = ["spotify", "apple", "deezer", "tidal"];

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
      const playable = tracks[0];
      if (!playable) return this;

      const { title, author, uri, duration, artworkUrl, getUserData } = this;
      const label = catalogue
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
