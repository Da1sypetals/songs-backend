import * as ort from 'onnxruntime-web';
import { FastMelExtractor } from './mel-dsp';
import {
  DEFAULT_THRESHOLD,
  HEATMAP_BINS,
  HOP_LENGTH,
  N_FFT,
  N_MELS,
  PITCH_BINS,
  decodeLogitsInto,
} from './pitch-math';

export interface StreamConfig {
  threshold: number;
  lookahead: number;
  showHeatmap: boolean;
}

export type WorkerRequest =
  | { type: 'init'; id: number }
  | { type: 'startStream'; id: number; baseFrame: number; config: StreamConfig }
  | { type: 'updateConfig'; config: StreamConfig }
  | { type: 'stopStream'; id: number };

export type WorkerResponse =
  | { type: 'loading'; id: number; text: string }
  | { type: 'ready'; id: number; modelBytes: number; loadMs: number }
  | {
      type: 'frame';
      frameIndex: number;
      hz: number;
      midi: number;
      confidence: number;
      heatmap: Uint8Array | null;
    }
  | { type: 'streamStopped'; id: number }
  | { type: 'error'; id: number; message: string };

const WASM_SIMD_PATH = '/pitch/ort/ort-wasm-simd.wasm';
const WASM_PLAIN_PATH = '/pitch/ort/ort-wasm.wasm';
const FALLBACK_MODEL_BYTES = 1686293;
const FALLBACK_WASM_SIMD_BYTES = 10595041;
const FALLBACK_WASM_PLAIN_BYTES = 9750000;

function detectWasmSimd(): boolean {
  try {
    return WebAssembly.validate(
      new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 30, 1, 28,
        0, 65, 0, 253, 15, 253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        253, 186, 1, 26, 11,
      ]),
    );
  } catch {
    return false;
  }
}

ort.env.wasm.wasmPaths = {
  'ort-wasm-simd.wasm': WASM_SIMD_PATH,
  'ort-wasm.wasm': WASM_PLAIN_PATH,
};
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;

const MODEL_PATH = '/pitch/models/astraf0-q8.onnx';

const PCM_RING_CAPACITY = 16384; // 1.024s @ 16kHz，2 的幂便于位掩码取模
const PCM_RING_MASK = PCM_RING_CAPACITY - 1;
const PAST_FRAMES = 100; // 1.0 秒历史上下文
const MAX_LOOKAHEAD_FRAMES = 12;
const MAX_HISTORY_FRAMES = 256;

const melExtractor = new FastMelExtractor();
const pcmRing = new Float32Array(PCM_RING_CAPACITY);
// 双缓冲 Mel 历史：每帧写入两份镜像槽位，窗口通过 subarray() 零拷贝读取
const melDoubleBuf = new Float32Array(MAX_HISTORY_FRAMES * 2 * N_MELS);
const tempHeatmap = new Uint8Array(HEATMAP_BINS);

let session: ort.InferenceSession | null = null;
let audioPort: MessagePort | null = null;
let streaming = false;
let processing = false;
let streamId = 0;
let baseFrame = 0;
let writeIdx = 0;
let framesExtracted = 0;
let framesEmitted = 0;

let config: StreamConfig = {
  threshold: DEFAULT_THRESHOLD,
  lookahead: 8,
  showHeatmap: true,
};

function post(msg: WorkerResponse, transfer: Transferable[] = []): void {
  self.postMessage(msg, { transfer });
}

async function fetchWithProgress(
  url: string,
  expectedBytes: number,
  onChunk: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`资源下载失败 (${url}): HTTP ${resp.status}`);
  }
  const totalHeader = Number(resp.headers.get('content-length') || 0);
  const total = totalHeader > 0 ? totalHeader : expectedBytes;

  if (!resp.body) {
    const buf = await resp.arrayBuffer();
    onChunk(buf.byteLength, buf.byteLength);
    return buf;
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onChunk(loaded, total);
  }

  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

async function initSession(id: number): Promise<void> {
  const t0 = performance.now();

  if (session) {
    await session.release();
    session = null;
  }

  const useSimd = detectWasmSimd();
  const wasmPath = useSimd ? WASM_SIMD_PATH : WASM_PLAIN_PATH;
  const fallbackWasmBytes = useSimd ? FALLBACK_WASM_SIMD_BYTES : FALLBACK_WASM_PLAIN_BYTES;
  ort.env.wasm.simd = useSimd;

  let modelLoaded = 0;
  let modelTotal = FALLBACK_MODEL_BYTES;
  let wasmLoaded = 0;
  let wasmTotal = fallbackWasmBytes;
  let lastPercent = -1;

  const emitProgress = () => {
    const pct = Math.min(99, Math.floor(((modelLoaded + wasmLoaded) / (modelTotal + wasmTotal)) * 100));
    if (pct !== lastPercent) {
      lastPercent = pct;
      post({ type: 'loading', id, text: `下载 Q8 ${pct}%` });
    }
  };

  post({ type: 'loading', id, text: '下载 Q8 0%' });

  // 并行下载 Q8 模型与匹配当前浏览器的 WASM 运行库（直接走真实 HTTPS URL，预热浏览器缓存）
  const [modelBytes] = await Promise.all([
    fetchWithProgress(MODEL_PATH, FALLBACK_MODEL_BYTES, (loaded, total) => {
      modelLoaded = loaded;
      modelTotal = total;
      emitProgress();
    }),
    fetchWithProgress(wasmPath, fallbackWasmBytes, (loaded, total) => {
      wasmLoaded = loaded;
      wasmTotal = total;
      emitProgress();
    }),
  ]);

  post({ type: 'loading', id, text: '初始化 Q8' });

  session = await ort.InferenceSession.create(new Uint8Array(modelBytes), {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });

  // 预热消除首次运行编译耗时
  const warmTensor = new ort.Tensor(
    'float32',
    melDoubleBuf.subarray(0, 108 * N_MELS).fill(-10),
    [108, N_MELS],
  );
  const warmOut = await session.run({ mel: warmTensor });
  warmOut.logits.dispose();
  warmTensor.dispose();

  post({
    type: 'ready',
    id,
    modelBytes: modelBytes.byteLength,
    loadMs: performance.now() - t0,
  });
}

function closeAudioPort(): void {
  if (audioPort) {
    audioPort.onmessage = null;
    audioPort.close();
    audioPort = null;
  }
}

async function drainAudio(): Promise<void> {
  if (processing || !streaming || !session) return;
  const myStreamId = streamId;
  processing = true;

  try {
    while (streaming && myStreamId === streamId && session) {
      while (framesExtracted * HOP_LENGTH + N_FFT <= writeIdx) {
        const slot = framesExtracted % MAX_HISTORY_FRAMES;
        const offA = slot * N_MELS;
        const offB = (slot + MAX_HISTORY_FRAMES) * N_MELS;
        melExtractor.extractFromRing(pcmRing, PCM_RING_MASK, framesExtracted * HOP_LENGTH, melDoubleBuf, offA);
        melDoubleBuf.copyWithin(offB, offA, offA + N_MELS);
        framesExtracted++;
      }

      const lookahead = Math.min(MAX_LOOKAHEAD_FRAMES, Math.max(0, config.lookahead));
      const availableTarget = framesExtracted - lookahead;

      if (availableTarget <= framesEmitted) {
        break;
      }

      if (availableTarget - framesEmitted > 3) {
        framesEmitted = availableTarget - 1;
      }

      const targetFrame = framesEmitted;
      const winStartFrame = Math.max(0, targetFrame - PAST_FRAMES);
      const winEndFrame = Math.min(framesExtracted, targetFrame + 1 + lookahead);
      const winFrames = winEndFrame - winStartFrame;

      if (winFrames < 8) {
        break;
      }

      const startSlot = winStartFrame % MAX_HISTORY_FRAMES;
      const winView = melDoubleBuf.subarray(
        startSlot * N_MELS,
        (startSlot + winFrames) * N_MELS,
      );

      const input = new ort.Tensor('float32', winView, [winFrames, N_MELS]);
      const outputs = await session.run({ mel: input });

      if (!streaming || myStreamId !== streamId) {
        outputs.logits.dispose();
        input.dispose();
        break;
      }

      const logits = outputs.logits.data as Float32Array;
      const outLocalIdx = targetFrame - winStartFrame;
      const wantHeatmap = config.showHeatmap;

      const decoded = decodeLogitsInto(
        logits,
        outLocalIdx * PITCH_BINS,
        config.threshold,
        wantHeatmap ? tempHeatmap : null,
      );

      outputs.logits.dispose();
      input.dispose();

      let heatmapCopy: Uint8Array | null = null;
      const transfer: Transferable[] = [];
      if (wantHeatmap) {
        heatmapCopy = tempHeatmap.slice(0);
        transfer.push(heatmapCopy.buffer);
      }

      framesEmitted++;
      post(
        {
          type: 'frame',
          frameIndex: baseFrame + targetFrame,
          hz: decoded.hz,
          midi: decoded.midi,
          confidence: decoded.confidence,
          heatmap: heatmapCopy,
        },
        transfer,
      );
    }
  } catch (err) {
    post({
      type: 'error',
      id: myStreamId,
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    processing = false;
    if (streaming && myStreamId === streamId && framesExtracted - Math.min(MAX_LOOKAHEAD_FRAMES, Math.max(0, config.lookahead)) > framesEmitted) {
      void drainAudio();
    }
  }
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  try {
    if (req.type === 'init') {
      streaming = false;
      streamId++;
      closeAudioPort();
      await initSession(req.id);
    } else if (req.type === 'updateConfig') {
      config = req.config;
    } else if (req.type === 'startStream') {
      streaming = false;
      streamId++;
      closeAudioPort();

      const port = event.ports[0];
      if (!port) {
        throw new Error('缺少音频通道端口');
      }

      config = req.config;
      baseFrame = req.baseFrame;
      writeIdx = 0;
      framesExtracted = 0;
      framesEmitted = 0;
      pcmRing.fill(0);
      melDoubleBuf.fill(-10);
      streaming = true;
      audioPort = port;

      port.onmessage = (audioEvent: MessageEvent<Float32Array>) => {
        if (!streaming) return;
        const chunk = audioEvent.data;
        for (let i = 0; i < chunk.length; i++) {
          pcmRing[(writeIdx + i) & PCM_RING_MASK] = chunk[i];
        }
        writeIdx += chunk.length;
        void drainAudio();
      };
    } else if (req.type === 'stopStream') {
      streaming = false;
      streamId++;
      closeAudioPort();
      post({ type: 'streamStopped', id: req.id });
    }
  } catch (err) {
    post({
      type: 'error',
      id: 'id' in req ? req.id : 0,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
