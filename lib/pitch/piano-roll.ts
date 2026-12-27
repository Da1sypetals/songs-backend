import {
  FRAME_SECONDS,
  HEATMAP_BINS,
  HEATMAP_MIDI,
  IncrementalNoteTracker,
  isBlackKey,
  midiToNoteInfo,
} from './pitch-math';

const KEY_RAIL_WIDTH = 62;
const HISTORY_CAP = 1200; // 保留最近 12 秒实时轨迹
const MIN_MIDI = 36; // C2
const MAX_MIDI = 88; // E6

export class CutePianoRoll {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly noteTracker = new IncrementalNoteTracker(4, 180);

  private readonly hzBuf = new Float32Array(HISTORY_CAP);
  private readonly midiBuf = new Float32Array(HISTORY_CAP);
  private readonly confBuf = new Float32Array(HISTORY_CAP);
  private readonly heatmapBuf = new Uint8Array(HISTORY_CAP * HEATMAP_BINS);
  private readonly hasHeatBuf = new Uint8Array(HISTORY_CAP);
  private readonly breakBeforeBuf = new Uint8Array(HISTORY_CAP);

  private latestFrame = -1;
  private latestFrameWallMs = 0;
  private pendingBreak = false;
  private isLive = false;

  private threshold = 0.06;
  private showContour = true;
  private showNotes = true;
  private showHeatmap = true;

  private pxPerSec = 170;
  private rowHeight = 11;
  private centerMidi = 60;
  private targetCenterMidi = 60;
  private activeMidi = -1;

  private dpr = Math.min(2, window.devicePixelRatio || 1);
  private width = 900;
  private height = 475;
  private readonly resizeObserver: ResizeObserver;
  private rafId = 0;

  private dragging = false;
  private dragStartY = 0;
  private dragStartCenter = 60;
  private userLockedVertical = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('无法创建 Canvas 2D 上下文');
    this.ctx = ctx;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas.parentElement ?? canvas);
    this.bindEvents();
    this.resize();
    this.startLoop();
  }

  private bindEvents(): void {
    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
          const factor = e.deltaY < 0 ? 1.12 : 0.89;
          this.pxPerSec = Math.min(360, Math.max(85, this.pxPerSec * factor));
        } else {
          this.userLockedVertical = true;
          this.targetCenterMidi = this.clampCenter(
            this.targetCenterMidi - e.deltaY / (this.rowHeight * 2),
          );
        }
      },
      { passive: false },
    );

    this.canvas.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.dragStartY = e.clientY;
      this.dragStartCenter = this.targetCenterMidi;
      this.canvas.setPointerCapture(e.pointerId);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      this.userLockedVertical = true;
      const dy = e.clientY - this.dragStartY;
      this.targetCenterMidi = this.clampCenter(this.dragStartCenter + dy / this.rowHeight);
    });

    this.canvas.addEventListener('pointerup', (e) => {
      if (!this.dragging) return;
      this.dragging = false;
      this.canvas.releasePointerCapture(e.pointerId);
    });

    this.canvas.addEventListener('dblclick', () => {
      this.userLockedVertical = false;
    });
  }

  private clampCenter(m: number): number {
    return Math.min(MAX_MIDI - 5, Math.max(MIN_MIDI + 5, m));
  }

  private resize(): void {
    const parent = this.canvas.parentElement;
    const rect = (parent ?? this.canvas).getBoundingClientRect();
    this.width = Math.max(300, Math.floor(rect.width));
    this.height = Math.max(200, Math.floor(rect.height));
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.floor(this.width * this.dpr);
    this.canvas.height = Math.floor(this.height * this.dpr);
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    this.rowHeight = Math.max(9, Math.min(12, this.height / 42));
  }

  setOptions(opts: {
    threshold?: number;
    showContour?: boolean;
    showNotes?: boolean;
    showHeatmap?: boolean;
  }): void {
    if (opts.threshold !== undefined) this.threshold = opts.threshold;
    if (opts.showContour !== undefined) this.showContour = opts.showContour;
    if (opts.showNotes !== undefined) this.showNotes = opts.showNotes;
    if (opts.showHeatmap !== undefined) this.showHeatmap = opts.showHeatmap;
  }

  getNextFrameIndex(): number {
    return this.latestFrame + 1;
  }

  hasContent(): boolean {
    return this.latestFrame >= 0;
  }

  setLive(live: boolean): void {
    if (this.isLive && !live) {
      // 暂停时结束当前音符块并标记断点，继续时不与暂停前的音符连线
      this.noteTracker.finalize();
      if (this.latestFrame >= 0) {
        this.pendingBreak = true;
      }
      this.activeMidi = -1;
    } else if (!this.isLive && live) {
      // 继续时重置子帧插值时钟，避免时间轴跳过暂停时长
      this.latestFrameWallMs = performance.now();
    }
    this.isLive = live;
  }

  pushFrame(
    frameIndex: number,
    hz: number,
    midi: number,
    confidence: number,
    heatmap: Uint8Array | null,
  ): void {
    const slot = frameIndex % HISTORY_CAP;
    this.hzBuf[slot] = hz;
    this.midiBuf[slot] = midi;
    this.confBuf[slot] = confidence;
    this.breakBeforeBuf[slot] = this.pendingBreak ? 1 : 0;
    this.pendingBreak = false;
    if (heatmap !== null) {
      this.heatmapBuf.set(heatmap, slot * HEATMAP_BINS);
      this.hasHeatBuf[slot] = 1;
    } else {
      this.hasHeatBuf[slot] = 0;
    }

    this.noteTracker.push(frameIndex, midi, confidence, this.threshold);
    this.latestFrame = frameIndex;
    this.latestFrameWallMs = performance.now();

    if (confidence > this.threshold && midi > 0) {
      this.activeMidi = Math.round(midi);
      // 死区滞回跟随：仅当音高接近上下边缘（不足 4 个半音）时才平滑调整镜头
      if (!this.userLockedVertical) {
        const halfVisibleSemitones = this.height / (2 * this.rowHeight);
        const edgeMargin = 4;
        const safeTop = this.targetCenterMidi + halfVisibleSemitones - edgeMargin;
        const safeBottom = this.targetCenterMidi - halfVisibleSemitones + edgeMargin;
        if (midi > safeTop) {
          this.targetCenterMidi = this.clampCenter(midi - (halfVisibleSemitones - edgeMargin - 4));
        } else if (midi < safeBottom) {
          this.targetCenterMidi = this.clampCenter(midi + (halfVisibleSemitones - edgeMargin - 4));
        }
      }
    } else {
      this.activeMidi = -1;
    }
  }

  private startLoop(): void {
    const tick = (nowMs: number) => {
      const diff = this.targetCenterMidi - this.centerMidi;
      if (Math.abs(diff) < 0.01) {
        this.centerMidi = this.targetCenterMidi;
      } else {
        this.centerMidi += diff * 0.14;
      }
      this.draw(nowMs);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private midiToY(midiVal: number): number {
    return this.height * 0.5 - (midiVal - this.centerMidi) * this.rowHeight;
  }

  private draw(nowMs: number): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    const w = this.width;
    const h = this.height;
    const plotX = KEY_RAIL_WIDTH;
    const plotW = w - plotX;
    const centerBarX = plotX + plotW * 0.5;

    let headTimeSec = Math.max(0, this.latestFrame) * FRAME_SECONDS;
    if (this.isLive && this.latestFrame >= 0) {
      const subOffsetSec = Math.min(0.03, (nowMs - this.latestFrameWallMs) / 1000);
      headTimeSec += subOffsetSec;
    }

    ctx.fillStyle = '#fffdfe';
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.beginPath();
    ctx.rect(plotX, 0, plotW, h);
    ctx.clip();

    const halfRows = h / (2 * this.rowHeight) + 2;
    const lowMidi = Math.max(MIN_MIDI - 6, Math.floor(this.centerMidi - halfRows));
    const highMidi = Math.min(MAX_MIDI + 6, Math.ceil(this.centerMidi + halfRows));

    for (let m = lowMidi; m <= highMidi; m++) {
      const yTop = this.midiToY(m + 0.5);
      const black = isBlackKey(m);
      if (this.activeMidi === m) {
        ctx.fillStyle = 'rgba(249, 168, 212, 0.28)';
      } else {
        ctx.fillStyle = black ? '#fff4f9' : '#fffdfe';
      }
      ctx.fillRect(plotX, yTop, plotW, this.rowHeight);

      ctx.strokeStyle =
        m % 12 === 0 ? 'rgba(236, 72, 153, 0.22)' : 'rgba(244, 114, 182, 0.08)';
      ctx.lineWidth = m % 12 === 0 ? 1.2 : 1;
      const lineY = Math.round(yTop + this.rowHeight) + 0.5;
      ctx.beginPath();
      ctx.moveTo(plotX, lineY);
      ctx.lineTo(w, lineY);
      ctx.stroke();
    }

    // 右侧（未来方向）叠加浅粉色渐变，区分左侧已采集区域
    const futureGrad = ctx.createLinearGradient(centerBarX, 0, w, 0);
    futureGrad.addColorStop(0, 'rgba(255, 241, 247, 0.06)');
    futureGrad.addColorStop(1, 'rgba(255, 232, 242, 0.42)');
    ctx.fillStyle = futureGrad;
    ctx.fillRect(centerBarX, 0, w - centerBarX, h);

    // 随时间向左移动的虚线网格（每 0.5 秒一条）
    const gridStepSec = 0.5;
    const minVisibleSec = headTimeSec - (centerBarX - plotX) / this.pxPerSec - 0.5;
    const maxVisibleSec = headTimeSec + (w - centerBarX) / this.pxPerSec + 0.5;
    const firstTick = Math.floor(minVisibleSec / gridStepSec) * gridStepSec;

    ctx.setLineDash([4, 6]);
    for (let t = firstTick; t <= maxVisibleSec; t += gridStepSec) {
      const x = centerBarX + (t - headTimeSec) * this.pxPerSec;
      if (x < plotX) continue;
      const isWhole = Math.abs(t - Math.round(t)) < 1e-4;
      ctx.strokeStyle = isWhole
        ? 'rgba(244, 114, 182, 0.24)'
        : 'rgba(244, 114, 182, 0.11)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    if (this.latestFrame >= 0) {
      const visiblePastFrames = Math.ceil((centerBarX - plotX) / this.pxPerSec / FRAME_SECONDS) + 4;
      const startFrame = Math.max(0, this.latestFrame - Math.min(HISTORY_CAP - 1, visiblePastFrames));
      const endFrame = this.latestFrame;

      // 粉色概率热力图
      if (this.showHeatmap) {
        const cellW = Math.max(2, FRAME_SECONDS * this.pxPerSec + 0.8);
        const cellH = Math.max(3, this.rowHeight * 0.52);
        for (let f = startFrame; f <= endFrame; f++) {
          const slot = f % HISTORY_CAP;
          if (this.hasHeatBuf[slot] === 0) continue;
          const x = centerBarX + (f * FRAME_SECONDS - headTimeSec) * this.pxPerSec;
          if (x < plotX - cellW || x > centerBarX + cellW) continue;
          const off = slot * HEATMAP_BINS;
          for (let g = 0; g < HEATMAP_BINS; g++) {
            const val = this.heatmapBuf[off + g];
            if (val < 22) continue;
            const y = this.midiToY(HEATMAP_MIDI[g]);
            if (y < -cellH || y > h + cellH) continue;
            const alpha = (val / 255) * 0.34;
            ctx.fillStyle = `rgba(244, 114, 182, ${alpha.toFixed(3)})`;
            ctx.fillRect(x, y - cellH * 0.5, cellW, cellH);
          }
        }
      }

      // 圆角粉色音符块
      if (this.showNotes) {
        const active = this.noteTracker.getActive();
        const drawNote = (midi: number, sf: number, ef: number, meanConf: number) => {
          if (ef < startFrame || sf > endFrame) return;
          const x1 = centerBarX + (sf * FRAME_SECONDS - headTimeSec) * this.pxPerSec;
          const x2 = centerBarX + (ef * FRAME_SECONDS - headTimeSec) * this.pxPerSec;
          const nw = Math.max(8, x2 - x1 - 1);
          const nh = Math.max(10, this.rowHeight * 0.86);
          const ny = this.midiToY(midi + 0.43);

          const grad = ctx.createLinearGradient(0, ny, 0, ny + nh);
          const a = Math.min(0.92, 0.58 + meanConf * 0.34);
          grad.addColorStop(0, `rgba(255, 224, 238, ${a.toFixed(2)})`);
          grad.addColorStop(1, `rgba(249, 168, 212, ${a.toFixed(2)})`);

          ctx.fillStyle = grad;
          ctx.strokeStyle = 'rgba(236, 72, 153, 0.48)';
          ctx.lineWidth = 1.2;
          this.roundRect(ctx, x1, ny, nw, nh, Math.min(7, nh * 0.45));
          ctx.fill();
          ctx.stroke();

          if (nw > 14 && nh > 10) {
            ctx.fillStyle = 'rgba(255, 255, 255, 0.52)';
            this.roundRect(ctx, x1 + 3, ny + 2, nw - 6, Math.max(2, nh * 0.25), 3);
            ctx.fill();
          }
        };

        for (const n of this.noteTracker.notes) {
          drawNote(n.midi, n.startFrame, n.endFrame, n.confSum / Math.max(1, n.count));
        }
        if (active && active.endFrame - active.startFrame >= 2) {
          drawNote(
            active.midi,
            active.startFrame,
            active.endFrame,
            active.confSum / Math.max(1, active.count),
          );
        }
      }

      // 连续 F0 音高曲线（白色描边 + 粉色主线）
      if (this.showContour) {
        const strokeContour = (halo: boolean) => {
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';
          ctx.lineWidth = halo ? 5.2 : 2.6;
          let drawing = false;
          let prevMidi = 0;

          for (let f = startFrame; f <= endFrame; f++) {
            const slot = f % HISTORY_CAP;
            const conf = this.confBuf[slot];
            const m = this.midiBuf[slot];
            const valid = conf > this.threshold && m > 0;
            const x = centerBarX + (f * FRAME_SECONDS - headTimeSec) * this.pxPerSec;
            const y = this.midiToY(m);

            if (!valid || x < plotX - 10) {
              if (drawing) {
                ctx.stroke();
                drawing = false;
              }
              continue;
            }
            if (!drawing || this.breakBeforeBuf[slot] === 1 || Math.abs(m - prevMidi) > 3.5) {
              if (drawing) ctx.stroke();
              ctx.beginPath();
              ctx.strokeStyle = halo
                ? 'rgba(255, 255, 255, 0.85)'
                : conf > 0.35
                  ? '#ec4899'
                  : '#fb923c';
              ctx.moveTo(x, y);
              drawing = true;
            } else {
              ctx.lineTo(x, y);
            }
            prevMidi = m;
          }
          if (drawing) ctx.stroke();
        };

        strokeContour(true);
        strokeContour(false);
      }

      if (this.showNotes) {
        const active = this.noteTracker.getActive();
        const drawLabel = (midi: number, sf: number, ef: number) => {
          if (ef < startFrame || sf > endFrame) return;
          const x1 = centerBarX + (sf * FRAME_SECONDS - headTimeSec) * this.pxPerSec;
          const x2 = centerBarX + (ef * FRAME_SECONDS - headTimeSec) * this.pxPerSec;
          const nw = x2 - x1 - 1;
          const nh = Math.max(10, this.rowHeight * 0.86);
          if (nw < 30 || nh < 12) return;
          const ny = this.midiToY(midi + 0.43);
          const label = midiToNoteInfo(midi).label;
          ctx.font = '800 10px "SF Pro Rounded", ui-rounded, system-ui, sans-serif';
          const tw = ctx.measureText(label).width;
          const pw = tw + 10;
          const ph = Math.min(nh - 2, 15);
          const px = x1 + 4;
          const py = ny + (nh - ph) * 0.5;
          ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
          this.roundRect(ctx, px, py, pw, ph, ph * 0.5);
          ctx.fill();
          ctx.fillStyle = '#be185d';
          ctx.textBaseline = 'middle';
          ctx.fillText(label, px + 5, py + ph * 0.54);
        };
        for (const n of this.noteTracker.notes) {
          drawLabel(n.midi, n.startFrame, n.endFrame);
        }
        if (active && active.endFrame - active.startFrame >= 2) {
          drawLabel(active.midi, active.startFrame, active.endFrame);
        }
      }

      if (this.isLive && this.activeMidi > 0) {
        const curSlot = this.latestFrame % HISTORY_CAP;
        const curMidi = this.midiBuf[curSlot];
        if (curMidi > 0) {
          const beadY = this.midiToY(curMidi);
          const pulse = 1 + 0.14 * Math.sin(nowMs * 0.012);
          ctx.beginPath();
          ctx.arc(centerBarX, beadY, 11 * pulse, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(244, 114, 182, 0.25)';
          ctx.fill();

          ctx.beginPath();
          ctx.arc(centerBarX, beadY, 6, 0, Math.PI * 2);
          ctx.fillStyle = '#ec4899';
          ctx.fill();
          ctx.lineWidth = 2.2;
          ctx.strokeStyle = '#ffffff';
          ctx.stroke();
        }
      }
    }

    // 中央粉色竖条（固定在 50% 宽度）
    const ribbonGlow = ctx.createLinearGradient(centerBarX - 10, 0, centerBarX + 10, 0);
    ribbonGlow.addColorStop(0, 'rgba(244, 114, 182, 0)');
    ribbonGlow.addColorStop(0.5, this.isLive ? 'rgba(244, 114, 182, 0.22)' : 'rgba(244, 114, 182, 0.1)');
    ribbonGlow.addColorStop(1, 'rgba(244, 114, 182, 0)');
    ctx.fillStyle = ribbonGlow;
    ctx.fillRect(centerBarX - 10, 0, 20, h);

    ctx.strokeStyle = this.isLive ? '#ec4899' : '#f472b6';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(centerBarX, 8);
    ctx.lineTo(centerBarX, h - 8);
    ctx.stroke();

    // 竖条上下端点装饰
    this.drawHeartBead(ctx, centerBarX, 11, this.isLive ? '#ec4899' : '#f9a8d4');
    ctx.beginPath();
    ctx.arc(centerBarX, h - 9, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = this.isLive ? '#ec4899' : '#f9a8d4';
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();

    ctx.restore();

    // 左侧粉白钢琴键盘栏
    ctx.fillStyle = '#fff9fc';
    ctx.fillRect(0, 0, KEY_RAIL_WIDTH, h);

    for (let m = lowMidi; m <= highMidi; m++) {
      const yTop = this.midiToY(m + 0.5);
      const black = isBlackKey(m);
      const active = this.activeMidi === m;
      if (yTop > h || yTop + this.rowHeight < 0) continue;

      if (black) {
        ctx.fillStyle = '#fff4f9';
        ctx.fillRect(0, yTop, KEY_RAIL_WIDTH, this.rowHeight);
        ctx.fillStyle = active ? '#ec4899' : '#f9a8d4';
        this.roundRect(ctx, 2, yTop + 1, KEY_RAIL_WIDTH * 0.62, Math.max(4, this.rowHeight - 2), 3);
        ctx.fill();
      } else {
        ctx.fillStyle = active ? '#fce7f3' : '#ffffff';
        ctx.fillRect(0, yTop, KEY_RAIL_WIDTH, this.rowHeight);
        ctx.strokeStyle = 'rgba(244, 114, 182, 0.16)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, yTop + this.rowHeight + 0.5);
        ctx.lineTo(KEY_RAIL_WIDTH, yTop + this.rowHeight + 0.5);
        ctx.stroke();
      }

      if (m % 12 === 0 || active) {
        ctx.fillStyle = active ? '#be185d' : '#db2777';
        ctx.font = '700 9.5px "SF Pro Rounded", ui-rounded, ui-monospace, monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(midiToNoteInfo(m).label, KEY_RAIL_WIDTH - 6, yTop + this.rowHeight * 0.52);
        ctx.textAlign = 'left';
      }
    }

    ctx.strokeStyle = 'rgba(244, 114, 182, 0.35)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(KEY_RAIL_WIDTH + 0.5, 0);
    ctx.lineTo(KEY_RAIL_WIDTH + 0.5, h);
    ctx.stroke();

    ctx.restore();
  }

  private drawHeartBead(ctx: CanvasRenderingContext2D, x: number, y: number, color: string): void {
    ctx.save();
    ctx.translate(x, y);
    ctx.beginPath();
    ctx.moveTo(0, 5.5);
    ctx.bezierCurveTo(-7, 1, -7.5, -5.5, -3.5, -5.5);
    ctx.bezierCurveTo(-1.2, -5.5, 0, -3.6, 0, -2.8);
    ctx.bezierCurveTo(0, -3.6, 1.2, -5.5, 3.5, -5.5);
    ctx.bezierCurveTo(7.5, -5.5, 7, 1, 0, 5.5);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.restore();
  }

  private roundRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
  ): void {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
  }
}
