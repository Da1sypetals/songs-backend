import { N_FFT, N_MELS, SAMPLE_RATE } from './pitch-math';

const F_MIN = 20.0;
const F_MAX = 8000.0;
const SPEC_BINS = N_FFT / 2 + 1; // 513
const HALF_FFT = N_FFT / 2; // 512

function hzToMelSlaney(f: number): number {
  const fSp = 200.0 / 3.0;
  const minLogHz = 1000.0;
  const minLogMel = minLogHz / fSp;
  const logStep = Math.log(6.4) / 27.0;
  return f >= minLogHz ? minLogMel + Math.log(f / minLogHz) / logStep : f / fSp;
}

function melToHzSlaney(m: number): number {
  const fSp = 200.0 / 3.0;
  const minLogHz = 1000.0;
  const minLogMel = minLogHz / fSp;
  const logStep = Math.log(6.4) / 27.0;
  return m >= minLogMel ? minLogHz * Math.exp(logStep * (m - minLogMel)) : fSp * m;
}

// 零分配优化版 Mel 提取器：512 点复数打包实数 FFT + 扁平化稀疏 CSR Mel 滤波表
export class FastMelExtractor {
  private readonly window: Float32Array;
  private readonly bitRev: Uint16Array;
  private readonly cosTable: Float32Array;
  private readonly sinTable: Float32Array;
  private readonly packCos: Float32Array;
  private readonly packSin: Float32Array;

  private readonly re = new Float32Array(HALF_FFT);
  private readonly im = new Float32Array(HALF_FFT);
  private readonly mag = new Float32Array(SPEC_BINS);

  private readonly rowOffsets = new Int32Array(N_MELS + 1);
  private readonly colStart = new Int32Array(N_MELS);
  private readonly weights: Float32Array;

  constructor() {
    this.window = new Float32Array(N_FFT);
    for (let i = 0; i < N_FFT; i++) {
      this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT);
    }

    this.bitRev = new Uint16Array(HALF_FFT);
    const bits = Math.log2(HALF_FFT);
    for (let i = 0; i < HALF_FFT; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | ((i >> b) & 1);
      }
      this.bitRev[i] = r;
    }
    this.cosTable = new Float32Array(HALF_FFT / 2);
    this.sinTable = new Float32Array(HALF_FFT / 2);
    for (let i = 0; i < HALF_FFT / 2; i++) {
      const angle = (-2 * Math.PI * i) / HALF_FFT;
      this.cosTable[i] = Math.cos(angle);
      this.sinTable[i] = Math.sin(angle);
    }

    this.packCos = new Float32Array(HALF_FFT / 2 + 1);
    this.packSin = new Float32Array(HALF_FFT / 2 + 1);
    for (let k = 0; k <= HALF_FFT / 2; k++) {
      const angle = (-2 * Math.PI * k) / N_FFT;
      this.packCos[k] = Math.cos(angle);
      this.packSin[k] = Math.sin(angle);
    }

    const melPts = new Float64Array(N_MELS + 2);
    const mMin = hzToMelSlaney(F_MIN);
    const mMax = hzToMelSlaney(F_MAX);
    for (let i = 0; i < N_MELS + 2; i++) {
      melPts[i] = melToHzSlaney(mMin + ((mMax - mMin) * i) / (N_MELS + 1));
    }

    const fftFreqs = new Float64Array(SPEC_BINS);
    for (let k = 0; k < SPEC_BINS; k++) {
      fftFreqs[k] = (k * (SAMPLE_RATE / 2)) / (SPEC_BINS - 1);
    }

    const flatWeights: number[] = [];
    for (let i = 0; i < N_MELS; i++) {
      const f0 = melPts[i];
      const f1 = melPts[i + 1];
      const f2 = melPts[i + 2];
      const invL = 1.0 / (f1 - f0);
      const invU = 1.0 / (f2 - f1);
      const enorm = 2.0 / (f2 - f0);

      let start = SPEC_BINS;
      let end = 0;
      const row = new Float32Array(SPEC_BINS);
      for (let k = 0; k < SPEC_BINS; k++) {
        const lower = (fftFreqs[k] - f0) * invL;
        const upper = (f2 - fftFreqs[k]) * invU;
        const w = Math.max(0, Math.min(lower, upper)) * enorm;
        if (w > 0) {
          row[k] = w;
          if (k < start) start = k;
          if (k + 1 > end) end = k + 1;
        }
      }
      this.rowOffsets[i] = flatWeights.length;
      if (end > start) {
        this.colStart[i] = start;
        for (let k = start; k < end; k++) {
          flatWeights.push(row[k]);
        }
      } else {
        this.colStart[i] = 0;
      }
    }
    this.rowOffsets[N_MELS] = flatWeights.length;
    this.weights = Float32Array.from(flatWeights);
  }

  private fft512InPlace(): void {
    const re = this.re;
    const im = this.im;
    const bitRev = this.bitRev;
    for (let i = 0; i < HALF_FFT; i++) {
      const j = bitRev[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }

    const cosT = this.cosTable;
    const sinT = this.sinTable;
    for (let size = 2; size <= HALF_FFT; size <<= 1) {
      const half = size >> 1;
      const step = HALF_FFT / size;
      for (let i = 0; i < HALF_FFT; i += size) {
        let tw = 0;
        for (let k = 0; k < half; k++) {
          const wr = cosT[tw];
          const wi = sinT[tw];
          const i1 = i + k;
          const i2 = i1 + half;
          const r2 = re[i2];
          const m2 = im[i2];
          const tr = wr * r2 - wi * m2;
          const ti = wr * m2 + wi * r2;
          re[i2] = re[i1] - tr;
          im[i2] = im[i1] - ti;
          re[i1] += tr;
          im[i1] += ti;
          tw += step;
        }
      }
    }
  }

  private computeSpectrumAndMel(out: Float32Array, outOffset: number): void {
    this.fft512InPlace();

    const re = this.re;
    const im = this.im;
    const mag = this.mag;
    const pc = this.packCos;
    const ps = this.packSin;

    const dc = re[0] + im[0];
    const nyq = re[0] - im[0];
    mag[0] = Math.sqrt(dc * dc + 1e-6);
    mag[HALF_FFT] = Math.sqrt(nyq * nyq + 1e-6);

    for (let k = 1; k < HALF_FFT / 2; k++) {
      const nk = HALF_FFT - k;
      const rk = re[k];
      const ik = im[k];
      const rnk = re[nk];
      const ink = im[nk];

      const er = 0.5 * (rk + rnk);
      const ei = 0.5 * (ik - ink);
      const or = 0.5 * (ik + ink);
      const oi = 0.5 * (rnk - rk);

      const wr = pc[k];
      const wi = ps[k];
      const tr = wr * or - wi * oi;
      const ti = wr * oi + wi * or;

      const xr = er + tr;
      const xi = ei + ti;
      mag[k] = Math.sqrt(xr * xr + xi * xi + 1e-6);

      const xr2 = er - tr;
      const xi2 = -(ei - ti);
      mag[nk] = Math.sqrt(xr2 * xr2 + xi2 * xi2 + 1e-6);
    }

    const mid = HALF_FFT / 2;
    const mr = re[mid];
    const mi = im[mid];
    mag[mid] = Math.sqrt(mr * mr + mi * mi + 1e-6);

    const rowOffsets = this.rowOffsets;
    const colStart = this.colStart;
    const weights = this.weights;
    for (let m = 0; m < N_MELS; m++) {
      const p0 = rowOffsets[m];
      const p1 = rowOffsets[m + 1];
      let c = colStart[m];
      let sum = 0;
      for (let p = p0; p < p1; p++) {
        sum += mag[c++] * weights[p];
      }
      out[outOffset + m] = Math.log(sum > 1e-5 ? sum : 1e-5);
    }
  }

  extractFromRing(
    ring: Float32Array,
    ringMask: number,
    startSample: number,
    out: Float32Array,
    outOffset: number,
  ): void {
    const re = this.re;
    const im = this.im;
    const win = this.window;
    for (let i = 0; i < HALF_FFT; i++) {
      const i0 = i << 1;
      re[i] = ring[(startSample + i0) & ringMask] * win[i0];
      im[i] = ring[(startSample + i0 + 1) & ringMask] * win[i0 + 1];
    }
    this.computeSpectrumAndMel(out, outOffset);
  }
}
