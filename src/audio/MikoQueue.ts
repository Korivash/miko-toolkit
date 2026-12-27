import type { EventEmitter } from "node:events";
import type { MikoTrack } from "../types.js";

type QueueEvent = "queueAdd" | "queueRemove" | "queueShuffle" | "queueMove" | "queueClear";

/** The upcoming songs as an array. The one being played is `current`, the ones before it are `previous`. */
export class MikoQueue extends Array<MikoTrack> {
  current: MikoTrack | null = null;
  readonly previous: MikoTrack[] = [];
  maxPrevious = 25;

  constructor(
    private readonly player?: { guildId: string; userRevision?: number },
    private readonly events?: EventEmitter,
  ) {
    super();
  }

  get isEmpty(): boolean {
    return !this.current && this.length === 0;
  }

  get duration(): number {
    let total = 0;
    for (const track of this) total += track.duration || 0;
    return total;
  }

  add(input: MikoTrack | MikoTrack[]): this {
    const tracks = Array.isArray(input) ? [...input] : [input];
    for (const track of tracks) {
      if (this.current) this.push(track);
      else this.current = track;
    }
    for (const track of tracks) this.announce("queueAdd", track);
    return this;
  }

  next(): MikoTrack | null {
    if (this.current) this.remember(this.current);
    this.current = this.shift() ?? null;
    return this.current;
  }

  peek(index = 0): MikoTrack | null {
    return this[index] ?? null;
  }

  back(): MikoTrack | null {
    const track = this.previous.pop();
    if (!track) return null;
    if (this.current) this.unshift(this.current);
    return (this.current = track);
  }

  remove(index: number): MikoTrack | null {
    if (!this.has(index)) return null;
    const [removed] = this.splice(index, 1);
    this.announce("queueRemove", removed);
    return removed!;
  }

  move(from: number, to: number): boolean {
    if (!this.has(from) || !this.has(to)) return false;
    if (from === to) return true;
    this.touch();
    const [track] = this.splice(from, 1);
    this.splice(to, 0, track!);
    this.announce("queueMove");
    return true;
  }

  shuffle(): this {
    for (let left = this.length; left > 1; left--) {
      const pick = Math.floor(Math.random() * left);
      const picked = this[pick]!;
      this[pick] = this[left - 1]!;
      this[left - 1] = picked;
    }
    this.announce("queueShuffle");
    return this;
  }

  /** Empties the upcoming songs. The current one plays on. */
  clear(): void {
    this.touch();
    if (!this.length) return;
    this.length = 0;
    this.announce("queueClear");
  }

  clearAll(emit = true): void {
    if (emit) this.touch();
    this.length = 0;
    this.previous.length = 0;
    this.current = null;
    if (emit) this.announce("queueClear");
  }

  snapshot(): { current: MikoTrack | null; upcoming: MikoTrack[]; previous: MikoTrack[] } {
    return { current: this.current, upcoming: [...this], previous: [...this.previous] };
  }

  /** Puts a song into `previous`, once, and drops the oldest ones beyond `maxPrevious`. */
  remember(track: MikoTrack): void {
    if (!this.previous.includes(track)) this.previous.push(track);
    this.trimPrevious();
  }

  trimPrevious(): void {
    const surplus = this.previous.length - this.maxPrevious;
    if (surplus > 0) this.previous.splice(0, surplus);
  }

  private has(index: number): boolean {
    return Number.isInteger(index) && index >= 0 && index < this.length;
  }

  private touch(): void {
    if (this.player?.userRevision !== undefined) this.player.userRevision++;
  }

  private announce(event: QueueEvent, track?: MikoTrack): void {
    if (this.player) this.events?.emit(event, this.player, this, ...(track ? [track] : []));
  }
}
