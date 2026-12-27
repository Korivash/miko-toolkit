import type { MikoSearchResult, MikoTrack } from "../types.js";
import type { MikoLavalinkNode } from "../audio/MikoLavalinkNode.js";
import { normalizeSearch } from "../audio/MikoSearchNormalizer.js";
import { findSameSong } from "../audio/SameSong.js";

export type CoverKind = "youtubeSearch" | "youtubePlay" | "other";

export interface NodeCoverOptions {
  /** Equal partners. Leave out reserved nodes. */
  names: Iterable<string>;
  /** Gets a line when a node is benched or returns, and a summary every ten minutes. */
  log?: (line: string) => void;
  now?: () => number;
}

export const COVER_AFTER_MS = 3_500;
export const COVER_LINK_AFTER_MS = 5_000;
const PROBE_COVER_AFTER_MS = 1_000;
const WINDOW_MS = 10 * 60_000;
const MIN_TRIES = 8;
const MAX_FAIL_RATE = 0.3;
const CLEAR_GAP = 0.2;
const TRIES_TO_RETURN = 3;
const FIRST_PROBE_MS = 60_000;
const MAX_PROBE_MS = 10 * 60_000;
const NEXT_GOOD_PROBE_MS = 30_000;
const REPORT_MS = 10 * 60_000;

const WORDS: Record<CoverKind, string> = {
  youtubeSearch: "YouTube searches",
  youtubePlay: "YouTube songs",
  other: "other sources",
};

type Entry = { at: number; ok: boolean };
type Bench = { next: number; wait: number; good: number };
type Counts = {
  plays: number;
  playFails: number;
  playSaved: number;
  lookups: number;
  lookupFails: number;
  lookupSaved: number;
};
type Answer = { result?: MikoSearchResult; error?: unknown };

const good = (answer: Answer) => (answer.result?.tracks.length ?? 0) > 0;
const usable = (node: MikoLavalinkNode) => (node.online || node.state === "connected") && !!node.sessionId;

export function isYouTube(track: Pick<MikoTrack, "sourceName"> | null | undefined): boolean {
  return /^youtube/i.test(String(track?.sourceName ?? ""));
}
export const playKind = (track: MikoTrack): CoverKind => (isYouTube(track) ? "youtubePlay" : "other");
export const lookupKind = (identifier: string): CoverKind =>
  /^ytm?search:|^https?:\/\/(?:[\w-]+\.)*(?:youtube\.com|youtu\.be)\//i.test(identifier) ? "youtubeSearch" : "other";

export const patience = (identifier: string) =>
  /^https?:\/\//i.test(identifier) ? COVER_LINK_AFTER_MS : COVER_AFTER_MS;

export function isGoneForAll(reason: unknown): boolean {
  return /private video|video is private|been removed|removed by|been deleted|terminated|copyright|does not exist|premieres in|event will begin/i.test(
    String(reason ?? ""),
  );
}

function sameSong(tracks: MikoTrack[], { title, author, duration, raw }: MikoTrack): MikoTrack | undefined {
  const artist = author === "Unknown" ? "" : author;
  const found = findSameSong(tracks, { title, author: artist, duration, raw });
  // Uploads are often called "Artist - Title", with the channel as the author.
  return found ?? (/ [-–] /.test(title) ? findSameSong(tracks, { title, duration }) : undefined);
}

export class NodeCover {
  private readonly names: Set<string>;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly history = new Map<string, Entry[]>();
  private readonly benches = new Map<string, Bench>();
  private readonly counts = new Map<string, Counts>();
  private readonly timer: NodeJS.Timeout;

  constructor(options: NodeCoverOptions) {
    this.names = new Set(options.names);
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => undefined);
    this.timer = setInterval(() => this.report(), REPORT_MS);
    this.timer.unref();
  }

  close(): void {
    clearInterval(this.timer);
  }

  covers(node: MikoLavalinkNode): boolean {
    return this.names.has(node.options.name);
  }

  /** True while this node gets no new work of that kind. */
  benched(node: MikoLavalinkNode, kind: CoverKind): boolean {
    return this.benches.has(key(node.options.name, kind));
  }

  prefer(ranked: MikoLavalinkNode[], kind: CoverKind = "youtubePlay"): MikoLavalinkNode[] {
    return [
      ...ranked.filter((node) => !this.benched(node, kind)),
      ...ranked.filter((node) => this.benched(node, kind)),
    ];
  }

  private others(from: MikoLavalinkNode, nodes: Iterable<MikoLavalinkNode>, kind: CoverKind): MikoLavalinkNode[] {
    const rest = [...nodes].filter((node) => node !== from && this.covers(node) && usable(node));
    return this.prefer(
      rest.sort((a, b) => a.selectionLoad - b.selectionLoad),
      kind,
    );
  }

  rescueNode(from: MikoLavalinkNode, nodes: Iterable<MikoLavalinkNode>, kind: CoverKind): MikoLavalinkNode | null {
    if (!this.covers(from)) return null;
    const node = this.others(from, nodes, kind)[0];
    return node && !this.benched(node, kind) ? node : null;
  }

  nodeForPlay(current: MikoLavalinkNode, nodes: Iterable<MikoLavalinkNode>, kind: CoverKind): MikoLavalinkNode {
    if (!this.covers(current)) return current;
    const others = this.others(current, nodes, kind);
    const probe = [current, ...others].find((node) => usable(node) && this.takeProbe(node, kind));
    if (probe) return probe;
    if (usable(current) && !this.benched(current, kind)) return current;
    const other = others[0];
    return other && (!usable(current) || !this.benched(other, kind)) ? other : current;
  }

  async search(
    kind: CoverKind,
    first: MikoLavalinkNode,
    nodes: Iterable<MikoLavalinkNode>,
    load: (node: MikoLavalinkNode) => Promise<MikoSearchResult>,
    coverAfterMs = COVER_AFTER_MS,
  ): Promise<MikoSearchResult> {
    const others = this.others(first, nodes, kind);
    if (!others.length) return load(first);
    const all = [first, ...others];
    const probe = all.find((node) => usable(node) && this.takeProbe(node, kind));
    const a =
      probe ??
      (usable(first) && !this.benched(first, kind)
        ? first
        : (all.find((node) => usable(node) && !this.benched(node, kind)) ?? first));
    const b = this.prefer(
      all.filter((node) => node !== a && (usable(node) || node === first)),
      kind,
    )[0]!;

    const askedAt = this.now();
    const ask = (node: MikoLavalinkNode): Promise<Answer> =>
      load(node).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
    const askA = ask(a);
    const early = await within(askA, probe ? Math.min(coverAfterMs, PROBE_COVER_AFTER_MS) : coverAfterMs);
    if (early && good(early)) {
      this.note(a, kind, true);
      return early.result!;
    }
    const askB = ask(b);
    const winner = await new Promise<"a" | "b" | null>((resolve) => {
      let left = 2;
      for (const [name, asked] of [
        ["a", askA],
        ["b", askB],
      ] as const)
        void asked.then((answer) => (good(answer) ? resolve(name) : --left || resolve(null)));
    });
    if (winner) {
      const [loser, asked] = winner === "a" ? [b, askB] : [a, askA];
      this.note(winner === "a" ? a : b, kind, true);
      if (winner === "b") this.count(a).lookupSaved++;
      if (winner === "b")
        void within(asked, Math.max(COVER_AFTER_MS, coverAfterMs) - (this.now() - askedAt)).then((answer) =>
          this.note(loser, kind, !!answer && good(answer)),
        );
      else void asked.then((answer) => answer.error !== undefined && this.note(loser, kind, false));
      return (await (winner === "a" ? askA : askB)).result!;
    }
    const [answerA, answerB] = await Promise.all([askA, askB]);
    if (answerA.error !== undefined) this.note(a, kind, false);
    if (answerB.error !== undefined) this.note(b, kind, false);
    const answered = answerA.result ?? answerB.result;
    if (answered) return answered;
    throw answerA.error;
  }

  async findOn(node: MikoLavalinkNode, track: MikoTrack): Promise<MikoTrack | null> {
    const link = [track.raw?.info?.uri, track.uri].find((uri) => /^https?:\/\//i.test(uri ?? ""));
    const words = [track.author, track.title].filter((part) => part && part !== "Unknown").join(" ");
    const wanted = Number(track.duration) || 0;
    for (const identifier of [link, !track.isStream && words ? `ytmsearch:${words}` : undefined]) {
      if (!identifier) continue;
      try {
        const { tracks } = normalizeSearch(await node.rest.loadTracks(identifier), { requester: track.requester });
        const near = tracks.filter((item) => !wanted || !item.duration || Math.abs(item.duration - wanted) <= 7_000);
        const found = identifier === link ? tracks[0] : sameSong(near, track);
        if (found?.encoded) return found;
      } catch {}
    }
    return null;
  }

  notePlay(node: MikoLavalinkNode, kind: CoverKind, ok: boolean): void {
    this.note(node, kind, ok, true);
  }

  noteSaved(from: MikoLavalinkNode): void {
    if (this.covers(from)) this.count(from).playSaved++;
  }

  report(): void {
    const parts: string[] = [];
    for (const [name, c] of this.counts)
      if (c.plays || c.lookups)
        parts.push(
          `'${name}' ${c.plays} songs, ${c.playFails} failed, ${c.playSaved} saved by the other; ` +
            `${c.lookups} lookups, ${c.lookupFails} failed, ${c.lookupSaved} saved by the other`,
        );
    this.counts.clear();
    if (parts.length) this.log(`Last 10 min: ${parts.join(" | ")}.`);
  }

  private count(node: MikoLavalinkNode): Counts {
    const name = node.options.name;
    let counts = this.counts.get(name);
    if (!counts)
      this.counts.set(
        name,
        (counts = { plays: 0, playFails: 0, playSaved: 0, lookups: 0, lookupFails: 0, lookupSaved: 0 }),
      );
    return counts;
  }

  private note(node: MikoLavalinkNode, kind: CoverKind, ok: boolean, play = false): void {
    if (!this.covers(node)) return;
    const counts = this.count(node);
    if (play) {
      counts.plays++;
      if (!ok) counts.playFails++;
    } else {
      counts.lookups++;
      if (!ok) counts.lookupFails++;
    }

    const name = node.options.name;
    const entries = this.recent(name, kind);
    entries.push({ at: this.now(), ok });
    if (entries.length > 500) entries.shift();

    const bench = this.benches.get(key(name, kind));
    if (!bench) return ok ? undefined : this.judge(name, kind);
    if (!ok) {
      bench.good = 0;
      bench.wait = Math.min(MAX_PROBE_MS, bench.wait * 2);
      bench.next = this.now() + bench.wait;
    } else if (++bench.good >= TRIES_TO_RETURN) this.unbench(name, kind, `${TRIES_TO_RETURN} tries in a row worked`);
    else bench.next = Math.min(bench.next, this.now() + NEXT_GOOD_PROBE_MS);
  }

  private recent(name: string, kind: CoverKind): Entry[] {
    const id = key(name, kind);
    const since = this.now() - WINDOW_MS;
    const entries = (this.history.get(id) ?? []).filter((entry) => entry.at > since);
    this.history.set(id, entries);
    return entries;
  }

  private judge(name: string, kind: CoverKind): void {
    const own = tally(this.recent(name, kind));
    if (own.tries < MIN_TRIES || own.rate <= MAX_FAIL_RATE) return;
    const rest = [...this.names]
      .filter((other) => other !== name)
      .map((other) => ({ other, ...tally(this.recent(other, kind)) }));
    const open = rest.filter(({ other }) => !this.benches.has(key(other, kind)));
    if (open.length) {
      const best = open.reduce((a, b) => (known(a) <= known(b) ? a : b));
      if (own.rate <= known(best) + CLEAR_GAP) return;
      this.benches.set(key(name, kind), { next: this.now() + FIRST_PROBE_MS, wait: FIRST_PROBE_MS, good: 0 });
      this.log(
        `'${name}' gets no new ${WORDS[kind]} for now: ${own.fails} of ${own.tries} failed in 10 min` +
          ` (other server ${best.fails} of ${best.tries}).`,
      );
      return;
    }
    for (const { other, tries, rate } of rest)
      if (tries < 3 || own.rate + CLEAR_GAP >= rate)
        this.unbench(other, kind, `the other server fails too, ${own.fails} of ${own.tries}`);
  }

  private unbench(name: string, kind: CoverKind, why: string): void {
    if (!this.benches.delete(key(name, kind))) return;
    this.history.delete(key(name, kind));
    this.log(`'${name}' gets ${WORDS[kind]} again: ${why}.`);
  }

  private takeProbe(node: MikoLavalinkNode, kind: CoverKind): boolean {
    const bench = this.benches.get(key(node.options.name, kind));
    if (!bench || this.now() < bench.next) return false;
    bench.next = this.now() + bench.wait;
    return true;
  }
}

const key = (name: string, kind: CoverKind) => `${kind}|${name}`;
const known = (side: { tries: number; rate: number }) => (side.tries < 3 ? 0 : side.rate);

function tally(entries: Entry[]) {
  const fails = entries.filter((entry) => !entry.ok).length;
  return { tries: entries.length, fails, rate: entries.length ? fails / entries.length : 0 };
}

export function within<T>(asked: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), Math.max(0, ms));
    asked.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
