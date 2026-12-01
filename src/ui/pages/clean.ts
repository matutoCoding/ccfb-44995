/** 页面 5:清洗模拟 —— 溶剂/时间动力学去清漆,WebGL 实时颜色恢复 + wipe 对比 + 帧导出 */
import { h, toast, downloadBlob } from '../dom';
import { Stage } from '../stage';
import { ensureAligned, segmentProject } from '../pipeline';
import { composeCleanFrame, removalProgress, meanRemoval } from '../../core/sim/cleaning';
import { rasterToPNGBlob } from '../imageio';
import { rgbToLab, deltaE76 } from '../../core/color';
import { SOLVENTS, DEFAULT_SEG_PARAMS, type Project, type Solvent, type Raster } from '../../core/types';
import type { App, PageHandle } from '../app';

function meanDeltaE(a: Raster, b: Raster, label: Uint8Array | null, w: number, h: number): number {
  let sum = 0, cnt = 0;
  for (let y = 48; y < h - 48; y += 3) for (let x = 48; x < w - 48; x += 3) {
    const i = y * w + x;
    if (label && label[i] !== 0) continue;
    const si = i * 4;
    const ad = a.data, bd = b.data;
    const la = rgbToLab(ad[si] ?? 0, ad[si + 1] ?? 0, ad[si + 2] ?? 0);
    const lb = rgbToLab(bd[si] ?? 0, bd[si + 1] ?? 0, bd[si + 2] ?? 0);
    sum += deltaE76(la, lb); cnt++;
  }
  return sum / Math.max(1, cnt);
}

export function renderCleanPage(app: App, p: Project): PageHandle {
  const root = h('div', { class: 'page clean-page' });
  let stage: Stage | null = null;
  let solvent: Solvent = SOLVENTS[1]!;
  let timeSec = 0;
  let playing = false;
  let raf = 0;
  let lastTs = 0;
  let wipeOn = false;
  let wipeX = 0.5;
  let initDone = false;
  let deBefore = 0, deAfter = 0;

  const timeVal = h('span', { class: 'slider-val' }, '0 s');
  const timeSlider = h('input', { type: 'range', class: 'slider', min: '0', max: '180', step: '1', value: '0' }) as HTMLInputElement;
  const playBtn = h('button', { class: 'btn btn-primary btn-block' }, '▶ 开始清洗');
  const progressVal = h('div', { class: 'clean-progress' });
  const deHost = h('div', { class: 'de-host' });
  const curveHost = h('div', { class: 'curve-host' });
  const statusLine = h('div', { class: 'run-status' }, '准备中…');

  function drawCurve(): void {
    const W = 260, H = 70, pad = 4;
    const yMean = p.seg ? p.seg.heat.reduce((s, v) => s + v, 0) / p.seg.heat.length : 0.6;
    const pts: string[] = [];
    for (let t = 0; t <= 180; t += 3) {
      const prog = removalProgress(t, solvent.k, yMean);
      const x = pad + (t / 180) * (W - pad * 2);
      const y = H - pad - prog * (H - pad * 2);
      pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }
    const markerX = pad + (timeSec / 180) * (W - pad * 2);
    const markerP = removalProgress(timeSec, solvent.k, yMean);
    const markerY = H - pad - markerP * (H - pad * 2);
    curveHost.replaceChildren();
    curveHost.append(h('svg', { viewBox: `0 0 ${W} ${H}`, class: 'kinetics-curve' },
      h('polyline', { points: pts.join(' '), fill: 'none', stroke: '#d9a441', 'stroke-width': '2' }),
      h('line', { x1: pad, y1: H - pad, x2: W - pad, y2: H - pad, stroke: '#4a4030', 'stroke-width': '1' }),
      h('circle', { cx: String(markerX), cy: String(markerY), r: '4', fill: '#7fd4c1', stroke: '#0e0c08', 'stroke-width': '1' }),
      h('text', { x: String(pad), y: '12', fill: '#a99878', 'font-size': '9' }, '去除率'),
      h('text', { x: String(W - 46), y: H - 6, fill: '#a99878', 'font-size': '9' }, '180s')));
  }

  function updateReadouts(): void {
    timeVal.textContent = `${timeSec.toFixed(0)} s`;
    if (timeSlider.value !== String(timeSec)) timeSlider.value = String(timeSec);
    const yMap = p.seg?.heat;
    const meanP = yMap ? meanRemoval(yMap, timeSec, solvent.k) : 0;
    progressVal.textContent = `平均清漆去除率 ${(meanP * 100).toFixed(1)}%`;
    playBtn.textContent = playing ? '⏸ 暂停' : timeSec >= 180 ? '↺ 重新播放' : '▶ 开始清洗';
    // ΔE 评估(防抖由调用方控制)
    if (p.gt && p.seg && p.photos.visible) {
      const frame = composeCleanFrame(p.photos.visible, p.seg.heat, timeSec, solvent.k);
      deAfter = meanDeltaE(frame, p.gt.cleanTruth, p.gt.label, p.artwork.width, p.artwork.height);
      deHost.replaceChildren(
        h('div', { class: 'de-row' }, h('span', null, '清洗前与原作真值色差 ΔE'), h('strong', null, deBefore.toFixed(1))),
        h('div', { class: 'de-row good' }, h('span', null, `当前时刻 ΔE(t=${timeSec}s)`), h('strong', null, deAfter.toFixed(1))),
        h('div', { class: 'de-note' }, 'ΔE76 越小越接近去除清漆后的原作;数值基于程序生成真值在原作区域抽样计算。'),
      );
    } else {
      deHost.replaceChildren(h('div', { class: 'de-note' }, '用户导入作品无真值对照;可通过 wipe 分割滑块直观比较清洗前后颜色。'));
    }
    drawCurve();
  }

  let deTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleStats(): void {
    if (deTimer) clearTimeout(deTimer);
    deTimer = setTimeout(() => updateReadouts(), 250);
  }

  function applyShader(): void {
    if (!stage) return;
    const st = stage.state;
    st.regMode = false;
    st.base = 0;
    st.cleanEnabled = true;
    st.cleanTime = timeSec;
    st.cleanK = solvent.k;
    st.wipeX = wipeOn ? wipeX : -1;
    st.heatAlpha = 0; st.labelTint = 0; st.showDamage = 0;
    stage.redraw();
  }

  function tick(ts: number): void {
    if (!playing) return;
    if (!lastTs) lastTs = ts;
    const dt = (ts - lastTs) / 1000;
    lastTs = ts;
    timeSec = Math.min(180, timeSec + dt * 12); // 12 模拟秒/真实秒,15s 播完
    applyShader();
    timeVal.textContent = `${timeSec.toFixed(0)} s`;
    const yMap = p.seg?.heat;
    if (yMap) progressVal.textContent = `平均清漆去除率 ${(meanRemoval(yMap, timeSec, solvent.k) * 100).toFixed(1)}%`;
    drawCurve();
    if (timeSec >= 180) { playing = false; playBtn.textContent = '↺ 重新播放'; scheduleStats(); return; }
    raf = requestAnimationFrame(tick);
  }

  playBtn.addEventListener('click', (): void => {
    if (timeSec >= 180) timeSec = 0;
    playing = !playing;
    lastTs = 0;
    if (playing) raf = requestAnimationFrame(tick);
    else cancelAnimationFrame(raf);
    playBtn.textContent = playing ? '⏸ 暂停' : '▶ 继续';
  });
  timeSlider.addEventListener('input', (): void => {
    timeSec = Number(timeSlider.value);
    applyShader();
    scheduleStats();
  });

  function solventPanel(): HTMLElement {
    const cards = SOLVENTS.map((s) => {
      const card = h('button', {
        class: `solvent-card ${solvent.id === s.id ? 'active' : ''}`,
        onclick: (): void => {
          solvent = s;
          root.querySelectorAll('.solvent-card').forEach((el) => el.classList.remove('active'));
          card.classList.add('active');
          applyShader(); drawCurve(); scheduleStats();
        },
      },
        h('div', { class: 'solvent-head' }, h('strong', null, s.name), h('span', { class: `risk risk-${s.risk}` }, `风险:${s.risk}`)),
        h('div', { class: 'solvent-k' }, `动力学常数 k=${s.k.toFixed(2)}`),
        h('p', { class: 'solvent-desc' }, s.desc));
      return card;
    });
    return h('div', { class: 'solvent-list' }, ...cards);
  }

  function build(): void {
    root.replaceChildren();
    if (stage) { stage.destroy(); stage = null; }

    const wipeSlider = h('input', { type: 'range', class: 'slider', min: '0.05', max: '0.95', step: '0.01', value: String(wipeX) }) as HTMLInputElement;
    const wipeToggle = h('label', { class: 'toggle-row' },
      h('input', { type: 'checkbox', checked: wipeOn, onchange: (e: Event): void => {
        wipeOn = (e.target as HTMLInputElement).checked;
        wipeSlider.disabled = !wipeOn;
        applyShader();
      } }),
      h('span', null, '启用前后对比分割线'));
    wipeSlider.addEventListener('input', () => { wipeX = Number(wipeSlider.value); applyShader(); });
    wipeSlider.disabled = !wipeOn;

    const exportBtn = h('button', {
      class: 'btn btn-ghost btn-block',
      onclick: async (): Promise<void> => {
        if (!p.seg || !p.photos.visible) { toast('缺少图像数据'); return; }
        const frame = composeCleanFrame(p.photos.visible, p.seg.heat, timeSec, solvent.k);
        const blob = await rasterToPNGBlob(frame);
        downloadBlob(blob, `清洗模拟_${solvent.id}_t${Math.round(timeSec)}s.png`);
        toast('当前清洗帧已导出 PNG', 'ok');
      },
    }, '⬇ 导出当前清洗帧 PNG');

    const left = h('aside', { class: 'side-panel clean-side' },
      h('section', { class: 'panel' },
        h('h3', { class: 'panel-title' }, '溶剂选择'),
        solventPanel()),
      h('section', { class: 'panel' },
        h('h3', { class: 'panel-title' }, '清洗时间'),
        h('div', { class: 'slider-row' }, h('div', { class: 'slider-label' }, h('span', null, '模拟清洗时长'), timeVal)),
        timeSlider,
        h('div', { class: 'play-row' }, playBtn, h('button', {
          class: 'btn btn-ghost', onclick: (): void => {
            playing = false; cancelAnimationFrame(raf); timeSec = 0;
            timeSlider.value = '0'; applyShader(); updateReadouts();
          },
        }, '重置')),
        progressVal,
        curveHost,
        statusLine),
      h('section', { class: 'panel' },
        h('h3', { class: 'panel-title' }, '对比与导出'),
        wipeToggle,
        h('div', { class: 'slider-row' }, h('div', { class: 'slider-label' }, h('span', null, '分割线位置'), h('span', { class: 'slider-val' }, `${(wipeX * 100).toFixed(0)}%`))),
        wipeSlider,
        exportBtn),
      h('section', { class: 'panel' }, h('h3', { class: 'panel-title' }, '恢复效果评估'), deHost),
    );

    const toolbar = h('div', { class: 'stage-toolbar' },
      h('div', { class: 'toolbar-group' }, h('span', { class: 'toolbar-label' }, '清洗模拟(Shader 实时)')),
      h('div', { class: 'toolbar-group zoom-group' },
        h('button', { class: 'tool-btn', onclick: (): void => stage?.zoomBy(1 / 1.25) }, '－'),
        h('button', { class: 'tool-btn', onclick: (): void => stage?.resetView() }, '适配'),
        h('button', { class: 'tool-btn', onclick: (): void => stage?.zoomBy(1.25) }, '＋')),
      h('a', { class: 'btn btn-primary btn-sm', href: `#/report/${p.artwork.id}` }, '生成修复报告 →'),
    );
    const stageHost = h('div', { class: 'stage-host' });
    const stagePanel = h('div', { class: 'stage-panel' }, toolbar, stageHost);
    root.append(h('div', { class: 'clean-layout' }, left, stagePanel));

    try {
      stage = new Stage();
      stage.container.classList.add('stage-fill');
      stageHost.append(stage.container);
      stage.onOverlayDraw = (ctx, cam): void => {
        if (wipeOn) {
          const [sx] = cam.imageToScreenCss(wipeX * p.artwork.width, 0);
          ctx.save();
          ctx.strokeStyle = 'rgba(127,212,193,0.95)'; ctx.lineWidth = 2; ctx.setLineDash([8, 5]);
          ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, cam.cssH); ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = 'rgba(127,212,193,0.9)';
          ctx.font = '12px sans-serif';
          ctx.fillText('清洗后', sx + 6, 18);
          ctx.fillText('清洗前', sx - 44, 18);
          ctx.restore();
        }
      };
      void (async (): Promise<void> => {
        await ensureAligned(p);
        if (!p.seg) { statusLine.textContent = '首次进入,正在运行荧光分割…'; await segmentProject(p, DEFAULT_SEG_PARAMS); }
        if (p.photos.visible) stage!.viewer.uploadRGBA(0, p.photos.visible);
        if (p.seg) stage!.viewer.uploadR8(6, p.seg.heat, p.seg.width, p.seg.height);
        if (p.gt && p.seg && p.photos.visible) deBefore = meanDeltaE(p.photos.visible, p.gt.cleanTruth, p.gt.label, p.artwork.width, p.artwork.height);
        initDone = true;
        statusLine.textContent = '清洗模拟就绪:选择溶剂、拖动时间或点击播放';
        applyShader(); updateReadouts();
      })();
    } catch (e) {
      stageHost.append(h('div', { class: 'stage-empty error' }, `WebGL2 初始化失败:${String(e)}`));
    }
  }

  build();
  return {
    el: root,
    cleanup: (): void => { playing = false; cancelAnimationFrame(raf); if (deTimer) clearTimeout(deTimer); stage?.destroy(); stage = null; },
  };
}
