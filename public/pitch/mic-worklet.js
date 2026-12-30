// 将麦克风每个 render quantum（48kHz 下 128 采样 / 2.67ms）重采样为 16kHz 单声道，
// 通过独立 MessageChannel 端口直接发送给推理 Worker（无需 SharedArrayBuffer，兼容手机浏览器）
class MicStreamProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate;
    this.phase = 0;
    this.prevSample = 0;
    this.workerPort = null;
    this.temp = new Float32Array(256);

    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'setPort' && event.ports && event.ports[0]) {
        this.workerPort = event.ports[0];
      } else if (event.data && event.data.type === 'close') {
        if (this.workerPort) {
          this.workerPort.close();
          this.workerPort = null;
        }
      }
    };
  }

  process(inputs) {
    const port = this.workerPort;
    if (!port) return true;
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch0 = input[0];
    const len = ch0.length;
    if (len === 0) return true;

    let written = 0;
    let pos = this.phase;
    while (pos < len) {
      const idx = pos | 0;
      const frac = pos - idx;
      const s0 = idx === 0 ? this.prevSample : ch0[idx - 1];
      const s1 = ch0[idx];
      if (written >= this.temp.length) {
        const grown = new Float32Array(this.temp.length * 2);
        grown.set(this.temp);
        this.temp = grown;
      }
      this.temp[written++] = s0 + (s1 - s0) * frac;
      pos += this.ratio;
    }

    this.phase = pos - len;
    this.prevSample = ch0[len - 1];

    if (written > 0) {
      const chunk = this.temp.slice(0, written);
      port.postMessage(chunk, [chunk.buffer]);
    }
    return true;
  }
}

registerProcessor('mic-stream-processor', MicStreamProcessor);
