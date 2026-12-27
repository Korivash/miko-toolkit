import type { MikoFilterOptions } from "../types.js";

const curve = (...gains: number[]) => gains.map((gain, band) => ({ band, gain }));

export const MikoFilterPresets = {
  bassboost: { equalizer: curve(0.28, 0.24, 0.18, 0.1, 0.04) },
  treble: { equalizer: curve(0, 0, 0, 0, 0, 0, 0, 0, 0.04, 0.08, 0.13, 0.17, 0.2, 0.2, 0.18) },
  vocal: { equalizer: curve(-0.12, -0.1, -0.06, 0, 0.06, 0.12, 0.15, 0.15, 0.1, 0.05) },
  loudness: {
    equalizer: curve(0.16, 0.12, 0.06, 0, -0.03, -0.05, -0.05, -0.03, 0, 0.03, 0.06, 0.09, 0.12, 0.14, 0.14),
  },
  nightcore: { timescale: { speed: 1.16, pitch: 1.19 } },
  slowed: { timescale: { speed: 0.86, pitch: 0.92 } },
  lofi: { lowPass: { smoothing: 12 }, timescale: { speed: 0.94, pitch: 0.96 } },
  "8d": { rotation: { rotationHz: 0.12 } },
  karaoke: { karaoke: { level: 1, monoLevel: 1, filterBand: 220, filterWidth: 100 } },
  tremolo: { tremolo: { frequency: 5, depth: 0.45 } },
  vibrato: { vibrato: { frequency: 6, depth: 0.35 } },
  mono: { channelMix: { leftToLeft: 0.5, leftToRight: 0.5, rightToLeft: 0.5, rightToRight: 0.5 } },
} satisfies Record<string, MikoFilterOptions>;

export type MikoFilterPreset = keyof typeof MikoFilterPresets;
