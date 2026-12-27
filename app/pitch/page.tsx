'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import styles from './pitch.module.css';
import type { ModelKey, WorkerRequest, WorkerResponse } from '@/lib/pitch/inference.worker';
import { CutePianoRoll } from '@/lib/pitch/piano-roll';
import { DEFAULT_THRESHOLD, midiToNoteInfo } from '@/lib/pitch/pitch-math';
import {
  CTRL_HEATMAP_ENABLED,
  CTRL_LOOKAHEAD_FRAMES,
  CTRL_READ_IDX,
  CTRL_SIGNAL,
  CTRL_STOP,
  CTRL_THRESHOLD_MILLE,
  CTRL_WRITE_IDX,
  SharedAudioRing,
  createSharedAudioRing,
} from '@/lib/pitch/shared-ring';

type StatusMode = 'loading' | 'ready' | 'live' | 'error';

const LOOKAHEAD_OPTIONS = [0, 4, 8, 12] as const;

export default function PitchPage() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pianoRollRef = useRef<CutePianoRoll | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const sharedRingRef = useRef<SharedAudioRing | null>(null);
  const reqSeqRef = useRef(1);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micWorkletRef = useRef<AudioWorkletNode | null>(null);

  const micActiveRef = useRef(false);
  const modelReadyRef = useRef(false);
  const currentModelRef = useRef<ModelKey>('fp32');
  const thresholdRef = useRef(DEFAULT_THRESHOLD);

  // 直接更新音高读数 DOM，避免高频 100Hz 触发 React 重渲染
  const liveNoteRef = useRef<HTMLDivElement | null>(null);
  const liveHzRef = useRef<HTMLElement | null>(null);
  const liveCentsRef = useRef<HTMLSpanElement | null>(null);
  const liveConfRef = useRef<HTMLSpanElement | null>(null);
  const tunerDotRef = useRef<HTMLDivElement | null>(null);

  const [statusText, setStatusText] = useState('准备模型中');
  const [statusMode, setStatusMode] = useState<StatusMode>('loading');
  const [modelReady, setModelReady] = useState(false);
  const [micActive, setMicActive] = useState(false);
  const [hasContent, setHasContent] = useState(false);
  const [modelKey, setModelKey] = useState<ModelKey>('fp32');
  const [lookahead, setLookahead] = useState<number>(8);
  const [threshold, setThreshold] = useState<number>(DEFAULT_THRESHOLD);
  const [showContour, setShowContour] = useState(true);
  const [showNotes, setShowNotes] = useState(true);
  const [showHeatmap, setShowHeatmap] = useState(true);

  const sendWorker = useCallback((msg: WorkerRequest) => {
    workerRef.current?.postMessage(msg);
  }, []);

  const syncSharedConfig = useCallback(
    (nextThreshold: number, nextLookahead: number, nextHeatmap: boolean) => {
      const ring = sharedRingRef.current;
      if (!ring) return;
      Atomics.store(ring.ctrl, CTRL_THRESHOLD_MILLE, Math.round(nextThreshold * 1000));
      Atomics.store(ring.ctrl, CTRL_LOOKAHEAD_FRAMES, nextLookahead);
      Atomics.store(ring.ctrl, CTRL_HEATMAP_ENABLED, nextHeatmap ? 1 : 0);
    },
    [],
  );

  const updatePitchCard = useCallback((hz: number, midi: number, confidence: number) => {
    const noteEl = liveNoteRef.current;
    const hzEl = liveHzRef.current;
    const centsEl = liveCentsRef.current;
    const confEl = liveConfRef.current;
    const dotEl = tunerDotRef.current;
    if (!noteEl || !hzEl || !centsEl || !confEl || !dotEl) return;

    if (hz > 0 && confidence > thresholdRef.current) {
      const info = midiToNoteInfo(midi);
      const sign = info.cents >= 0 ? '+' : '';
      noteEl.textContent = info.label;
      hzEl.textContent = `${hz.toFixed(1)} Hz`;
      centsEl.textContent = `${sign}${info.cents}¢`;
      confEl.textContent = `conf ${confidence.toFixed(2)}`;

      const clamped = Math.max(-50, Math.min(50, info.cents));
      dotEl.style.left = `${50 + clamped}%`;
      dotEl.classList.toggle(styles.tunerDotInTune, Math.abs(info.cents) <= 10);
    } else {
      noteEl.textContent = '♪';
      hzEl.textContent = '-- Hz';
      centsEl.textContent = '0¢';
      confEl.textContent = `conf ${confidence.toFixed(2)}`;
      dotEl.style.left = '50%';
      dotEl.classList.remove(styles.tunerDotInTune);
    }
  }, []);

  const stopMic = useCallback(() => {
    if (!micActiveRef.current) return;
    micActiveRef.current = false;
    setMicActive(false);

    const ring = sharedRingRef.current;
    if (ring) {
      Atomics.store(ring.ctrl, CTRL_STOP, 1);
      Atomics.add(ring.ctrl, CTRL_SIGNAL, 1);
      Atomics.notify(ring.ctrl, CTRL_SIGNAL, 1);
    }
    sendWorker({ type: 'stopStream', id: reqSeqRef.current++ });

    if (micSourceRef.current) {
      micSourceRef.current.disconnect();
      micSourceRef.current = null;
    }
    if (micWorkletRef.current) {
      micWorkletRef.current.disconnect();
      micWorkletRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close();
      audioCtxRef.current = null;
    }

    const roll = pianoRollRef.current;
    if (roll) {
      roll.setLive(false);
      const paused = roll.hasContent();
      setHasContent(paused);
      if (modelReadyRef.current) {
        setStatusText(`${paused ? '已暂停' : '就绪'} · ${currentModelRef.current.toUpperCase()}`);
        setStatusMode('ready');
      }
    }
  }, [sendWorker]);

  const startMic = useCallback(async () => {
    const ring = sharedRingRef.current;
    const roll = pianoRollRef.current;
    if (!modelReadyRef.current || micActiveRef.current || !ring || !roll) return;

    Atomics.store(ring.ctrl, CTRL_STOP, 0);
    Atomics.store(ring.ctrl, CTRL_WRITE_IDX, 0);
    Atomics.store(ring.ctrl, CTRL_READ_IDX, 0);

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });

    const ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule('/pitch/mic-worklet.js');
    const source = ctx.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(ctx, 'mic-ring-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
    });
    worklet.port.postMessage(ring.sab);
    source.connect(worklet);

    micStreamRef.current = stream;
    audioCtxRef.current = ctx;
    micSourceRef.current = source;
    micWorkletRef.current = worklet;
    micActiveRef.current = true;
    setMicActive(true);

    const baseFrame = roll.getNextFrameIndex();
    roll.setLive(true);
    setStatusText(`运行中 · ${currentModelRef.current.toUpperCase()}`);
    setStatusMode('live');

    sendWorker({ type: 'startStream', id: reqSeqRef.current++, sab: ring.sab, baseFrame });
  }, [sendWorker]);

  const toggleMic = useCallback(() => {
    if (!modelReadyRef.current) return;
    if (micActiveRef.current) {
      stopMic();
    } else {
      startMic().catch((err) => {
        setStatusText('麦克风未开启');
        setStatusMode('error');
        console.error('Microphone error:', err);
      });
    }
  }, [startMic, stopMic]);

  const loadModel = useCallback(
    (nextKey: ModelKey) => {
      if (micActiveRef.current) stopMic();
      currentModelRef.current = nextKey;
      modelReadyRef.current = false;
      setModelKey(nextKey);
      setModelReady(false);
      setStatusText(`加载 ${nextKey.toUpperCase()}`);
      setStatusMode('loading');
      sendWorker({ type: 'init', id: reqSeqRef.current++, modelKey: nextKey });
    },
    [sendWorker, stopMic],
  );

  // 初始化 Canvas、SharedArrayBuffer 与推理 Worker
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const roll = new CutePianoRoll(canvas);
    pianoRollRef.current = roll;

    if (typeof SharedArrayBuffer === 'undefined') {
      setStatusText('环境不支持共享内存');
      setStatusMode('error');
      return () => {
        roll.dispose();
        pianoRollRef.current = null;
      };
    }

    const ring = createSharedAudioRing();
    sharedRingRef.current = ring;
    syncSharedConfig(DEFAULT_THRESHOLD, 8, true);

    const worker = new Worker(new URL('@/lib/pitch/inference.worker.ts', import.meta.url));
    workerRef.current = worker;

    worker.onerror = (event: ErrorEvent) => {
      const message = event.message || 'Worker 加载失败';
      setStatusText(`出错: ${message}`);
      setStatusMode('error');
      console.error('Inference worker error:', event);
    };

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if (msg.type === 'ready') {
        modelReadyRef.current = true;
        setModelReady(true);
        const paused = roll.hasContent();
        setHasContent(paused);
        setStatusText(`${paused ? '已暂停' : '就绪'} · ${msg.modelKey.toUpperCase()}`);
        setStatusMode('ready');
      } else if (msg.type === 'frame') {
        if (!micActiveRef.current) return;
        roll.pushFrame(msg.frameIndex, msg.hz, msg.midi, msg.confidence, msg.heatmap);
        updatePitchCard(msg.hz, msg.midi, msg.confidence);
      } else if (msg.type === 'error') {
        setStatusText(`出错: ${msg.message}`);
        setStatusMode('error');
        console.error('Inference worker error:', msg.message);
      }
    };

    worker.postMessage({
      type: 'init',
      id: reqSeqRef.current++,
      modelKey: 'fp32',
    } satisfies WorkerRequest);

    return () => {
      stopMic();
      worker.terminate();
      workerRef.current = null;
      sharedRingRef.current = null;
      roll.dispose();
      pianoRollRef.current = null;
    };
  }, [stopMic, syncSharedConfig, updatePitchCard]);

  // 空格键开始 / 暂停 / 继续
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'TEXTAREA' || tag === 'SELECT') return;
      e.preventDefault();
      toggleMic();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleMic]);

  const handleLookaheadChange = (nextFrames: number) => {
    setLookahead(nextFrames);
    syncSharedConfig(threshold, nextFrames, showHeatmap);
  };

  const handleThresholdChange = (nextThreshold: number) => {
    thresholdRef.current = nextThreshold;
    setThreshold(nextThreshold);
    pianoRollRef.current?.setOptions({ threshold: nextThreshold });
    syncSharedConfig(nextThreshold, lookahead, showHeatmap);
  };

  const handleContourChange = (checked: boolean) => {
    setShowContour(checked);
    pianoRollRef.current?.setOptions({ showContour: checked });
  };

  const handleNotesChange = (checked: boolean) => {
    setShowNotes(checked);
    pianoRollRef.current?.setOptions({ showNotes: checked });
  };

  const handleHeatmapChange = (checked: boolean) => {
    setShowHeatmap(checked);
    pianoRollRef.current?.setOptions({ showHeatmap: checked });
    syncSharedConfig(threshold, lookahead, checked);
  };

  const statusDotClass = [
    styles.statusDot,
    statusMode === 'ready'
      ? styles.statusDotReady
      : statusMode === 'live'
        ? styles.statusDotLive
        : statusMode === 'error'
          ? styles.statusDotError
          : '',
  ]
    .filter(Boolean)
    .join(' ');

  const micBtnLabel = micActive ? '暂停' : hasContent ? '继续' : '开始';

  return (
    <div className={styles.page}>
      <div className={styles.bgDots} aria-hidden="true" />

      <header className={styles.zoneTop}>
        <div className={styles.heroGrid}>
          <div className={styles.heroLeft}>
            <div className={styles.statusPill}>
              <span className={statusDotClass} id="statusDot" />
              <span id="statusText">{statusText}</span>
            </div>
          </div>

          <button
            id="micBtn"
            type="button"
            className={`${styles.micPill} ${micActive ? styles.micPillActive : ''}`}
            title="按 Space 键开始或暂停"
            disabled={!modelReady}
            onClick={toggleMic}
          >
            <span className={styles.micRing} />
            <span id="micBtnLabel">{micBtnLabel}</span>
          </button>

          <div className={styles.heroRight}>
            <div className={styles.pitchCard}>
              <div className={styles.noteBubble} id="liveNote" ref={liveNoteRef}>
                ♪
              </div>
              <div className={styles.pitchMeta}>
                <div className={styles.pitchHz}>
                  <strong id="liveHz" ref={liveHzRef}>
                    -- Hz
                  </strong>
                  <span className={styles.centsVal} id="liveCents" ref={liveCentsRef}>
                    0¢
                  </span>
                  <span className={styles.confTag} id="liveConf" ref={liveConfRef}>
                    conf --
                  </span>
                </div>
                <div className={styles.tunerTrack}>
                  <div className={styles.tunerCenter} />
                  <div className={styles.tunerDot} id="tunerDot" ref={tunerDotRef} />
                </div>
              </div>
            </div>
          </div>
        </div>
      </header>

      <main className={styles.zoneRoll}>
        <div className={styles.rollCard}>
          <canvas id="pianoRollCanvas" ref={canvasRef} />
        </div>
      </main>

      <footer className={styles.zoneBottom}>
        <div className={styles.controlsStrip}>
          <div className={styles.pillGroup} role="group" aria-label="模型选择">
            <span className={styles.groupLabel}>模型</span>
            {(['fp32', 'q8'] as const).map((key) => (
              <button
                key={key}
                type="button"
                data-model={key}
                className={`${styles.seg} ${modelKey === key ? styles.segActive : ''}`}
                onClick={() => {
                  if (key !== modelKey) loadModel(key);
                }}
              >
                {key.toUpperCase()}
              </button>
            ))}
          </div>

          <div className={styles.pillGroup} role="group" aria-label="双向输入前瞻">
            <span className={styles.groupLabel}>前瞻</span>
            {LOOKAHEAD_OPTIONS.map((frames) => (
              <button
                key={frames}
                type="button"
                data-lookahead={frames}
                className={`${styles.seg} ${lookahead === frames ? styles.segActive : ''}`}
                onClick={() => handleLookaheadChange(frames)}
              >
                {frames * 10}ms
              </button>
            ))}
          </div>

          <label
            className={styles.sliderPill}
            title="模型输出的音高置信度低于该值时，当前帧判定为无声，不绘制音高曲线和音符"
          >
            <span>置信度阈值</span>
            <strong className={styles.sliderVal} id="threshValue">
              {threshold.toFixed(2)}
            </strong>
            <input
              type="range"
              id="threshSlider"
              min="0.01"
              max="0.50"
              step="0.01"
              value={threshold}
              onChange={(e) => handleThresholdChange(parseFloat(e.target.value))}
            />
            <span className={styles.sliderHint}>低于判定无声</span>
          </label>

          <div className={styles.toggleGroup}>
            <label className={`${styles.chip} ${showContour ? styles.chipChecked : ''}`}>
              <input
                type="checkbox"
                id="chkContour"
                checked={showContour}
                onChange={(e) => handleContourChange(e.target.checked)}
              />
              <span>曲线</span>
            </label>
            <label className={`${styles.chip} ${showNotes ? styles.chipChecked : ''}`}>
              <input
                type="checkbox"
                id="chkNotes"
                checked={showNotes}
                onChange={(e) => handleNotesChange(e.target.checked)}
              />
              <span>音符</span>
            </label>
            <label className={`${styles.chip} ${showHeatmap ? styles.chipChecked : ''}`}>
              <input
                type="checkbox"
                id="chkHeatmap"
                checked={showHeatmap}
                onChange={(e) => handleHeatmapChange(e.target.checked)}
              />
              <span>热力</span>
            </label>
          </div>
        </div>
      </footer>
    </div>
  );
}
