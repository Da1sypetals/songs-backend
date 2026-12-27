export const RING_CAPACITY = 16384; // 1.024s @ 16kHz，2 的幂便于位掩码取模
export const RING_MASK = RING_CAPACITY - 1;

// SharedArrayBuffer 头部布局（Int32 索引）
export const CTRL_WRITE_IDX = 0; // AudioWorklet 写入的单调递增采样点计数
export const CTRL_SIGNAL = 1; // 每次 render quantum 递增，用于 Atomics.notify / wait
export const CTRL_STOP = 2; // 0 = 运行中，1 = 请求停止
export const CTRL_THRESHOLD_MILLE = 3; // 置信度阈值 * 1000
export const CTRL_LOOKAHEAD_FRAMES = 4; // 双向推理前瞻帧数（0 / 4 / 8 / 12）
export const CTRL_HEATMAP_ENABLED = 5; // 0 = 跳过热力图计算，1 = 开启
export const CTRL_LAST_QUANTUM_SAMPLES = 6; // 最近一次 quantum 写入的 16kHz 采样数
export const CTRL_LAST_WORKLET_US = 7; // 最近一次 Worklet 重采样耗时（微秒）
export const CTRL_READ_IDX = 8; // Worker 已消费的采样点位置
export const CTRL_INT32_COUNT = 16; // 64 字节

// 共享 Float64 区域（字节偏移 64..96）
export const F64_OFFSET_BYTES = CTRL_INT32_COUNT * 4;
export const F64_COUNT = 4;

export const PCM_OFFSET_BYTES = F64_OFFSET_BYTES + F64_COUNT * 8; // 96 字节对齐
export const SHARED_RING_BYTES = PCM_OFFSET_BYTES + RING_CAPACITY * 4;

export interface SharedAudioRing {
  sab: SharedArrayBuffer;
  ctrl: Int32Array;
  meta: Float64Array;
  pcm: Float32Array;
}

export function createSharedAudioRing(): SharedAudioRing {
  const sab = new SharedArrayBuffer(SHARED_RING_BYTES);
  return wrapSharedAudioRing(sab);
}

export function wrapSharedAudioRing(sab: SharedArrayBuffer): SharedAudioRing {
  return {
    sab,
    ctrl: new Int32Array(sab, 0, CTRL_INT32_COUNT),
    meta: new Float64Array(sab, F64_OFFSET_BYTES, F64_COUNT),
    pcm: new Float32Array(sab, PCM_OFFSET_BYTES, RING_CAPACITY),
  };
}
