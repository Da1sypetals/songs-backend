// 零缓冲 AudioWorkletProcessor：每个 128 采样 render quantum（48kHz 下 2.67ms）
// 直接重采样为 16kHz 写入 SharedArrayBuffer SPSC 环形缓冲并立即 Atomics.notify 唤醒推理线程
const RING_CAPACITY = 16384;
const RING_MASK = RING_CAPACITY - 1;
const CTRL_WRITE_IDX = 0;
const CTRL_SIGNAL = 1;
const CTRL_LAST_QUANTUM_SAMPLES = 6;
const CTRL_LAST_WORKLET_US = 7;
const F64_OFFSET_BYTES = 16 * 4;
const PCM_OFFSET_BYTES = F64_OFFSET_BYTES + 4 * 8;

class MicRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate;
    this.phase = 0;
    this.prevSample = 0;
    this.ctrl = null;
    this.meta = null;
    this.pcm = null;

    this.port.onmessage = (event) => {
      const sab = event.data;
      this.ctrl = new Int32Array(sab, 0, 16);
      this.meta = new Float64Array(sab, F64_OFFSET_BYTES, 4);
      this.pcm = new Float32Array(sab, PCM_OFFSET_BYTES, RING_CAPACITY);
    };
  }

  process(inputs) {
    if (this.ctrl === null) return true;
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch0 = input[0];
    const len = ch0.length;
    if (len === 0) return true;

    const pcm = this.pcm;
    const ctrl = this.ctrl;
    let writeIdx = Atomics.load(ctrl, CTRL_WRITE_IDX);
    let written = 0;

    let pos = this.phase;
    while (pos < len) {
      const idx = pos | 0;
      const frac = pos - idx;
      const s0 = idx === 0 ? this.prevSample : ch0[idx - 1];
      const s1 = ch0[idx];
      pcm[(writeIdx + written) & RING_MASK] = s0 + (s1 - s0) * frac;
      written++;
      pos += this.ratio;
    }

    this.phase = pos - len;
    this.prevSample = ch0[len - 1];

    if (written > 0) {
      this.meta[0] = currentTime;
      Atomics.store(ctrl, CTRL_LAST_QUANTUM_SAMPLES, written);
      Atomics.store(ctrl, CTRL_LAST_WORKLET_US, Math.round(written * 0.2));
      Atomics.store(ctrl, CTRL_WRITE_IDX, writeIdx + written);
      Atomics.add(ctrl, CTRL_SIGNAL, 1);
      Atomics.notify(ctrl, CTRL_SIGNAL, 1);
    }
    return true;
  }
}

registerProcessor('mic-ring-processor', MicRingProcessor);
