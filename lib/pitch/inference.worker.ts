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

export type ModelKey = 'fp32' | 'q8';

export type WorkerRequest =
  | { type: 'init'; id: number; modelKey: ModelKey }
  | { type: 'startStream'; id: number; sab: SharedArrayBuffer; baseFrame: number }
  | { type: 'stopStream'; id: number };

export type WorkerResponse =
  | {
      type: 'ready';
      id: number;
      modelKey: ModelKey;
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

const MODEL_PATHS: Record<ModelKey, string> = {
  fp32: '/pitch/models/astraf0.onnx',
  q8: '/pitch/models/astraf0-q8.onnx',
};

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

async function initSession(id: number, modelKey: ModelKey): Promise<void> {
  const t0 = performance.now();
  ort.env.wasm.numThreads = 1;

  if (session) {
    await session.release();
    session = null;
  }

  const resp = await fetch(MODEL_PATHS[modelKey]);
  if (!resp.ok) {
    throw new Error(`模型下载失败: HTTP ${resp.status}`);
  }
  const modelBytes = await resp.arrayBuffer();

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
    modelKey,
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
      await initSession(req.id, req.modelKey);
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
