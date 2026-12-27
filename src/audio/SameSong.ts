type Song = {
  title?: string | null;
  author?: string | null;
  duration?: number;
  encoded?: string | null;
  isStream?: boolean;
  raw?: { info?: { isrc?: unknown } };
};

const VERSIONS =
  /\b(instrumental|karaoke|off ?vocal|acapella|cover|remix|live|sped ?up|slowed|nightcore|8d|piano version|tribute|mashup|extended|acoustic|demo)\b/gi;

function versions(title: string): Set<string> {
  return new Set((title.match(VERSIONS) ?? []).map((word) => word.toLowerCase().replace(/\s+/g, "")));
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f'\u2019]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function baseTitle(title: string): string[] {
  const bare = title
    .replace(/[([{][^)\]}]*[)\]}]/g, " ")
    .replace(/\b(feat|ft|featuring)\b.*$/i, " ")
    .split(/\s[-|]\s(?=.*\b(remaster(ed)?|version|edit|mix|mono|stereo|from)\b)/i)[0]!;
  const found = words(bare);
  return found.length ? found : words(title);
}

function share(wanted: string[], have: string[]): number {
  if (!wanted.length) return 0;
  const set = new Set(have);
  return wanted.filter((word) => set.has(word)).length / wanted.length;
}

export function isrcOf(song: Song): string {
  const value = String(song.raw?.info?.isrc ?? "")
    .toUpperCase()
    .replace(/-/g, "");
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(value) ? value : "";
}

function gap(a: Song, b: Song): number | null {
  return a.duration && b.duration ? Math.abs(a.duration - b.duration) : null;
}

/** The first result that is the wanted song: same title, artist and length, and no added "live" or "cover". */
export function findSameSong<T extends Song>(results: T[], wanted: Song): T | undefined {
  const title = String(wanted.title ?? "");
  const wantTitle = baseTitle(title);
  const wantAuthor = words(String(wanted.author ?? ""));
  const wantVersions = versions(title);
  const isrc = isrcOf(wanted);
  return results.find((result) => {
    if (!result.encoded || result.isStream) return false;
    if (isrc && isrcOf(result) === isrc) return true;
    const apart = gap(result, wanted);
    if (apart !== null && apart > Math.max(10_000, wanted.duration! * 0.06)) return false;
    const found = String(result.title ?? "");
    if ([...versions(found)].some((word) => !wantVersions.has(word))) return false;
    const all = [...words(found), ...words(String(result.author ?? ""))];
    if (share(wantTitle, all) < 0.75) return false;
    return !wantAuthor.length || wantAuthor.some((word) => all.includes(word));
  });
}

/** For a search by ISRC, where the title may be in another script: only the length can disagree. */
export function findSameLength<T extends Song>(results: T[], wanted: Song): T | undefined {
  return results.find((result) => {
    const apart = gap(result, wanted);
    return Boolean(result.encoded) && !result.isStream && apart !== null && apart <= 3_000;
  });
}
