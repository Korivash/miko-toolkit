import type { MikoFilterOptions } from "../types.js";
import type { MikoPlayer } from "./MikoPlayer.js";
import { MikoFilterPresets, type MikoFilterPreset } from "./filterPresets.js";

export class MikoFilter {
  private active: MikoFilterOptions = {};

  constructor(private readonly player: MikoPlayer) {}

  get value(): Readonly<MikoFilterOptions> {
    return structuredClone(this.active);
  }

  /** Replaces all filters, with your own settings or a preset by name. */
  async set(filters: MikoFilterOptions | MikoFilterPreset | "clear"): Promise<void> {
    const next = structuredClone(typeof filters === "string" ? preset(filters) : filters);
    await this.player.updatePlayer({ guildId: this.player.guildId, playerOptions: { filters: next } });
    this.commit(next);
  }

  /** Changes the named filters and leaves the others on. */
  async update(filters: MikoFilterOptions): Promise<void> {
    await this.set({ ...this.active, ...filters });
  }

  async clear(): Promise<void> {
    await this.set({});
  }

  /** @internal */
  commit(filters: MikoFilterOptions): void {
    if (this.player.state !== "destroyed") this.active = structuredClone(filters);
  }
}

function preset(name: string): MikoFilterOptions {
  const wanted = name.toLowerCase();
  if (wanted === "clear") return {};
  if (!Object.hasOwn(MikoFilterPresets, wanted)) throw new Error(`Unknown filter preset '${name}'.`);
  return MikoFilterPresets[wanted as MikoFilterPreset];
}
