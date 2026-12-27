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
import {
  CTRL_HEATMAP_ENABLED,
  CTRL_LOOKAHEAD_FRAMES,
  CTRL_READ_IDX,
  CTRL_SIGNAL,
  CTRL_STOP,
  CTRL_THRESHOLD_MILLE,
  CTRL_WRITE_IDX,
  RING_MASK,
  SharedAudioRing,
  wrapSharedAudioRing,
} from './shared-ring';

export type WorkerRequest =
  | { type: 'init'; id: number }
  | { type: 'startStream'; id: number; sab: SharedArrayBuffer; baseFrame: number }
  | { type: 'stopStream'; id: number };

export type WorkerResponse =
  | {
      type: 'loading';
      id: number;
      text: string;
    }
  | {
      type: 'ready';
      id: number;
      modelBytes: number;
      loadMs: number;
    }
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

ort.env.wasm.wasmPaths = '/pitch/ort/';
ort.env.wasm.proxy = false;

const MODEL_PATH = '/pitch/models/astraf0-q8.onnx';
const WASM_PATH = '/pitch/ort/ort-wasm-simd-threaded.wasm';
const FALLBACK_MODEL_BYTES = 1686293;
const FALLBACK_WASM_BYTES = 14848852;

const PAST_FRAMES = 100; // 1.0 秒历史上下文
const MAX_LOOKAHEAD_FRAMES = 12;
const MAX_HISTORY_FRAMES = 256;

const melExtractor = new FastMelExtractor();
// 双缓冲 Mel 历史：每帧写入两份镜像槽位，窗口通过 subarray() 零拷贝读取
const melDoubleBuf = new Float32Array(MAX_HISTORY_FRAMES * 2 * N_MELS);
const tempHeatmap = new Uint8Array(HEATMAP_BINS);

let session: ort.InferenceSession | null = null;
let streaming = false;
let streamLoopToken = 0;
let activeLoopPromise: Promise<void> | null = null;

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
  ort.env.wasm.numThreads = 1;

  if (session) {
    await session.release();
    session = null;
  }

  let modelLoaded = 0;
  let modelTotal = FALLBACK_MODEL_BYTES;
  let wasmLoaded = 0;
  let wasmTotal = FALLBACK_WASM_BYTES;
  let lastPercent = -1;

  const emitProgress = () => {
    const pct = Math.min(99, Math.floor(((modelLoaded + wasmLoaded) / (modelTotal + wasmTotal)) * 100));
    if (pct !== lastPercent) {
      lastPercent = pct;
      post({ type: 'loading', id, text: `下载 Q8 ${pct}%` });
    }
  };

  post({ type: 'loading', id, text: '下载 Q8 0%' });

  // 并行下载 Q8 模型（1.61 MB）与 WASM 运行库（14.2 MB），避免串行等待
  const [modelBytes, wasmBytes] = await Promise.all([
    fetchWithProgress(MODEL_PATH, FALLBACK_MODEL_BYTES, (loaded, total) => {
      modelLoaded = loaded;
      modelTotal = total;
      emitProgress();
    }),
    fetchWithProgress(WASM_PATH, FALLBACK_WASM_BYTES, (loaded, total) => {
      wasmLoaded = loaded;
      wasmTotal = total;
      emitProgress();
    }),
  ]);

  ort.env.wasm.wasmBinary = wasmBytes;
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

async function runStreamLoop(
  ring: SharedAudioRing,
  token: number,
  baseFrame: number,
): Promise<void> {
  if (!session) throw new Error('模型尚未初始化');

  const ctrl = ring.ctrl;
  const pcm = ring.pcm;

  // 每次采集段独立从 0 提取新音频，输出帧号接续 baseFrame
  melDoubleBuf.fill(-10);
  let framesExtracted = 0;
  let framesEmitted = 0;
  let seenSignal = Atomics.load(ctrl, CTRL_SIGNAL);

  while (streaming && token === streamLoopToken && Atomics.load(ctrl, CTRL_STOP) === 0) {
    const writeIdx = Atomics.load(ctrl, CTRL_WRITE_IDX);

    let extractedNow = 0;
    while (framesExtracted * HOP_LENGTH + N_FFT <= writeIdx) {
      const slot = framesExtracted % MAX_HISTORY_FRAMES;
      const offA = slot * N_MELS;
      const offB = (slot + MAX_HISTORY_FRAMES) * N_MELS;
      melExtractor.extractFromRing(pcm, RING_MASK, framesExtracted * HOP_LENGTH, melDoubleBuf, offA);
      melDoubleBuf.copyWithin(offB, offA, offA + N_MELS);
      framesExtracted++;
      extractedNow++;
    }
    if (extractedNow > 0) {
      Atomics.store(ctrl, CTRL_READ_IDX, Math.max(0, framesExtracted * HOP_LENGTH));
    }

    const lookahead = Math.min(
      MAX_LOOKAHEAD_FRAMES,
      Math.max(0, Atomics.load(ctrl, CTRL_LOOKAHEAD_FRAMES)),
    );
    const availableTarget = framesExtracted - lookahead;

    if (availableTarget > framesEmitted && session) {
      if (availableTarget - framesEmitted > 3) {
        framesEmitted = availableTarget - 1;
      }

      const targetFrame = framesEmitted;
      const winStartFrame = Math.max(0, targetFrame - PAST_FRAMES);
      const winEndFrame = Math.min(framesExtracted, targetFrame + 1 + lookahead);
      const winFrames = winEndFrame - winStartFrame;

      if (winFrames >= 8) {
        const startSlot = winStartFrame % MAX_HISTORY_FRAMES;
        const winView = melDoubleBuf.subarray(
          startSlot * N_MELS,
          (startSlot + winFrames) * N_MELS,
        );

        const input = new ort.Tensor('float32', winView, [winFrames, N_MELS]);
        const outputs = await session.run({ mel: input });

        const logits = outputs.logits.data as Float32Array;
        const outLocalIdx = targetFrame - winStartFrame;
        const threshMille = Atomics.load(ctrl, CTRL_THRESHOLD_MILLE);
        const threshold = threshMille > 0 ? threshMille / 1000 : DEFAULT_THRESHOLD;
        const wantHeatmap = Atomics.load(ctrl, CTRL_HEATMAP_ENABLED) === 1;

        const decoded = decodeLogitsInto(
          logits,
          outLocalIdx * PITCH_BINS,
          threshold,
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
        continue;
      }
    }

    const waitResult = Atomics.waitAsync(ctrl, CTRL_SIGNAL, seenSignal, 20);
    if (waitResult.async) {
      await waitResult.value;
    }
    seenSignal = Atomics.load(ctrl, CTRL_SIGNAL);
  }
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  try {
    if (req.type === 'init') {
      streaming = false;
      streamLoopToken++;
      if (activeLoopPromise) {
        await activeLoopPromise;
        activeLoopPromise = null;
      }
      await initSession(req.id);
    } else if (req.type === 'startStream') {
      streaming = false;
      streamLoopToken++;
      if (activeLoopPromise) {
        await activeLoopPromise;
        activeLoopPromise = null;
      }
      streaming = true;
      const myToken = ++streamLoopToken;
      const ring = wrapSharedAudioRing(req.sab);
      const p = runStreamLoop(ring, myToken, req.baseFrame).catch((err) => {
        post({
          type: 'error',
          id: req.id,
          message: err instanceof Error ? err.message : String(err),
        });
      });
      activeLoopPromise = p;
      void p.finally(() => {
        if (activeLoopPromise === p) activeLoopPromise = null;
      });
    } else if (req.type === 'stopStream') {
      streaming = false;
      streamLoopToken++;
      if (activeLoopPromise) {
        await activeLoopPromise;
        activeLoopPromise = null;
      }
      post({ type: 'streamStopped', id: req.id });
    }
  } catch (err) {
    post({
      type: 'error',
      id: req.id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
