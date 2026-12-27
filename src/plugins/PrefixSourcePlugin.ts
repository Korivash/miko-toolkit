import type { MikoSourcePlugin } from "../types.js";

export class PrefixSourcePlugin implements MikoSourcePlugin {
  constructor(
    readonly id: string,
    readonly searchPrefix: string,
  ) {}
}

const PREFIXES = {
  youtube: "ytsearch",
  youtube_music: "ytmsearch",
  soundcloud: "scsearch",
  deezer: "dzsearch",
  apple: "amsearch",
  spotify: "spsearch",
  tidal: "tdsearch",
};

export function defaultSourcePlugins(): MikoSourcePlugin[] {
  return Object.entries(PREFIXES).map(([id, prefix]) => new PrefixSourcePlugin(id, prefix));
}
