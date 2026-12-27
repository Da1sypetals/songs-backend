export const SAMPLE_RATE = 16000;
export const HOP_LENGTH = 160; // 10 ms/帧
export const N_FFT = 1024;
export const N_MELS = 128;
export const PITCH_BINS = 360;
export const DEFAULT_THRESHOLD = 0.06;
export const FRAME_SECONDS = HOP_LENGTH / SAMPLE_RATE;
export const HEATMAP_BINS = 180;

// 与 libastraf0 src/astraf0.cpp 一致的 360 维音分表
export const BIN_CENTS = (() => {
  const bins = new Float32Array(PITCH_BINS);
  const lo = 1200 * Math.log2(32.7 / 10.0);
  const hi = 1200 * Math.log2(1975.5 / 10.0);
  for (let i = 0; i < PITCH_BINS; i++) {
    bins[i] = lo + ((hi - lo) * i) / (PITCH_BINS - 1);
  }
  return bins;
})();

export function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

// 预计算每个热力图频带对应的 MIDI 音高
export const HEATMAP_MIDI = (() => {
  const arr = new Float32Array(HEATMAP_BINS);
  const groupSize = PITCH_BINS / HEATMAP_BINS; // 2
  for (let g = 0; g < HEATMAP_BINS; g++) {
    const centerCents = (BIN_CENTS[g * groupSize] + BIN_CENTS[g * groupSize + groupSize - 1]) * 0.5;
    const hz = 10 * Math.pow(2, centerCents / 1200);
    arr[g] = 69 + 12 * Math.log2(hz / 440);
  }
  return arr;
})();

export interface DecodedPitch {
  hz: number;
  midi: number;
  confidence: number;
}

// 零分配解码：跳过 logit <= -3.5（sigmoid <= 0.029）的不可见热力图频带
export function decodeLogitsInto(
  logits: Float32Array,
  rowOffset: number,
  threshold: number,
  heatmapOut: Uint8Array | null,
): DecodedPitch {
  let peak = 0;
  let peakVal = logits[rowOffset];
  for (let i = 1; i < PITCH_BINS; i++) {
    const v = logits[rowOffset + i];
    if (v > peakVal) {
      peakVal = v;
      peak = i;
    }
  }

  const confidence = sigmoid(peakVal);
  let hz = 0;
  let midi = 0;

  if (confidence > threshold) {
    let sum = 0;
    let weights = 0;
    const start = peak > 4 ? peak - 4 : 0;
    const end = peak < PITCH_BINS - 5 ? peak + 4 : PITCH_BINS - 1;
    for (let i = start; i <= end; i++) {
      const w = i === peak ? confidence : sigmoid(logits[rowOffset + i]);
      sum += BIN_CENTS[i] * w;
      weights += w;
    }
    hz = 10 * Math.pow(2, sum / (weights > 1e-8 ? weights : 1e-8) / 1200);
    midi = 69 + 12 * Math.log2(hz / 440);
  }

  if (heatmapOut !== null) {
    for (let g = 0; g < HEATMAP_BINS; g++) {
      const idx = rowOffset + (g << 1);
      const a = logits[idx];
      const b = logits[idx + 1];
      const m = a > b ? a : b;
      if (m <= -3.5) {
        heatmapOut[g] = 0;
      } else {
        const p = 1 / (1 + Math.exp(-m));
        heatmapOut[g] = (p * 255 + 0.5) | 0;
      }
    }
  }

  return { hz, midi, confidence };
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function midiToNoteInfo(midi: number): { name: string; octave: number; cents: number; label: string } {
  const nearest = Math.round(midi);
  const cents = Math.round((midi - nearest) * 100);
  const noteIdx = ((nearest % 12) + 12) % 12;
  const octave = Math.floor(nearest / 12) - 1;
  const name = NOTE_NAMES[noteIdx];
  return { name, octave, cents, label: `${name}${octave}` };
}

export function isBlackKey(midi: number): boolean {
  const n = ((midi % 12) + 12) % 12;
  return n === 1 || n === 3 || n === 6 || n === 8 || n === 10;
}

export interface NoteBlock {
  midi: number;
  startFrame: number;
  endFrame: number;
  confSum: number;
  count: number;
}

// O(1) 增量音符切分器：每来一帧仅更新当前活跃音符
export class IncrementalNoteTracker {
  readonly notes: NoteBlock[] = [];
  private active: NoteBlock | null = null;
  private readonly minFrames: number;
  private readonly maxNotes: number;

  constructor(minFrames = 4, maxNotes = 240) {
    this.minFrames = minFrames;
    this.maxNotes = maxNotes;
  }

  reset(): void {
    this.notes.length = 0;
    this.active = null;
  }

  getActive(): NoteBlock | null {
    return this.active;
  }

  finalize(): void {
    this.finalizeActive();
  }

  private finalizeActive(): void {
    const a = this.active;
    if (a !== null && a.endFrame - a.startFrame >= this.minFrames) {
      this.notes.push(a);
      if (this.notes.length > this.maxNotes) {
        this.notes.shift();
      }
    }
    this.active = null;
  }

  push(frameIndex: number, midi: number, confidence: number, threshold: number): void {
    if (midi <= 0 || confidence <= threshold) {
      this.finalizeActive();
      return;
    }

    const rounded = Math.round(midi);
    const a = this.active;
    if (a === null) {
      this.active = {
        midi: rounded,
        startFrame: frameIndex,
        endFrame: frameIndex + 1,
        confSum: confidence,
        count: 1,
      };
    } else if (rounded === a.midi || Math.abs(midi - a.midi) <= 0.65) {
      a.endFrame = frameIndex + 1;
      a.confSum += confidence;
      a.count++;
    } else {
      this.finalizeActive();
      this.active = {
        midi: rounded,
        startFrame: frameIndex,
        endFrame: frameIndex + 1,
        confSum: confidence,
        count: 1,
      };
    }
  }
}
