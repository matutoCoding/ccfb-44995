/** 页面 3:紫外荧光分析 —— 分类/热力视图、参数重跑、类别与聚类统计、真值 IoU */
import { h, toast } from '../dom';
import { Stage, drawContour } from '../stage';
import { segmentProject, ensureAligned, persistProject } from '../pipeline';
import { labelToRaster } from '../imageio';
import { evaluateAgainstGT } from '../../core/analysis/segment';
import { maskIoU } from '../../core/raster';
import { DEFAULT_SEG_PARAMS, type Project, type SegParams } from '../../core/types';
import type { App, PageHandle } from '../app';

const CLASS_META = [
  { key: 'other', label: '原作/其它', color: '#1a1c26' },
  { key: 'retouch', label: '新补笔', color: '#36dc78' },
  { key: 'fill', label: '填补层', color: '#ff9e30' },
  { key: 'varnish', label: '老清漆(强荧光)', color: '#d6e060' },
] as const;

function pearson(a: Float32Array | Uint8Array, b: Float32Array): number {
  const n = a.length; let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let cov = 0, va = 0, vb = 0;
  for (let i = 0; i < n; i++) { const da = a[i] - ma, db = b[i] - mb; cov += da * db; va += da * da; vb += db * db; }
  return cov / Math.sqrt(va * vb + 1e-9);
}

export function renderAnalyzePage(app: App, p: Project): PageHandle {
  const root = h('div', { class: 'page analyze-page' });
  let stage: Stage | null = null;
  let view: 'uv' | 'class' | 'heat' | 'vis' | 'ir' = 'uv';
  let showContours = true;
  const params: SegParams = { ...DEFAULT_SEG_PARAMS };
  let running = false;

  const statsHost = h('div', { class: 'stats-host' });
  const clusterHost = h('div', { class: 'cluster-host' });
  const metricHost = h('div', { class: 'metric-host' });
  const runStatus = h('div', { class: 'run-status' });

  function refreshStats(): void {
    const seg = p.seg;
    statsHost.replaceChildren();
    clusterHost.replaceChildren();
    metricHost.replaceChildren();
    if (!seg) return;
    const total = seg.width * seg.height;
    const counts = [seg.classPixels.other, seg.classPixels.retouch, seg.classPixels.fill, seg.classPixels.varnish];
    const table = h('div', { class: 'class-table' },
      ...CLASS_META.map((c, i) => h('div', { class: 'class-row' },
        h('span', { class: 'swatch', style: { background: c.color } }),
        h('span', { class: 'class-name' }, c.label),
        h('span', { class: 'class-count' }, `${(counts[i]! / total * 100).toFixed(1)}%`),
        h('span', { class: 'class-px' }, counts[i]!.toLocaleString()),
      )),
    );
    statsHost.append(h('h4', { class: 'sub-title' }, '像素分类统计'), table);

    // 面积统计(补笔/填补)
    const retArea = seg.regions.filter((r) => r.kind === 'retouch').reduce((s, r) => s + r.areaPx, 0);
    const fillArea = seg.regions.filter((r) => r.kind === 'fill').reduce((s, r) => s + r.areaPx, 0);
    statsHost.append(h('div', { class: 'area-cards' },
      h('div', { class: 'area-card' }, h('span', { class: 'area-num' }, (retArea * p.artwork.mmPerPx ** 2).toFixed(0)), h('span', { class: 'area-unit' }, 'mm² 补笔总面积')),
      h('div', { class: 'area-card' }, h('span', { class: 'area-num' }, (fillArea * p.artwork.mmPerPx ** 2).toFixed(0)), h('span', { class: 'area-unit' }, 'mm² 填补总面积')),
      h('div', { class: 'area-card' }, h('span', { class: 'area-num' }, String(seg.regions.length)), h('span', { class: 'area-unit' }, '检出区域数')),
    ));

    // 聚类依据
    const cRows = seg.clusters.map((c) => h('tr', null,
      h('td', null, `C${c.index}`),
      h('td', null, `${c.h.toFixed(0)}°`),
      h('td', null, c.s.toFixed(2)),
      h('td', null, c.v.toFixed(2)),
      h('td', null, h('span', { class: `cluster-tag cluster-${c.assignment}` },
        c.assignment === 'retouch' ? '新补笔' : c.assignment === 'fill' ? '填补层' : c.assignment === 'varnish' ? '老清漆' : '其它')),
    ));
    clusterHost.append(h('h4', { class: 'sub-title' }, `k-means 聚类依据(k=${seg.clusters.length},子采样)`),
      h('div', { class: 'table-wrap' }, h('table', { class: 'data-table' },
        h('thead', null, h('tr', null, h('th', null, '簇'), h('th', null, '色相 H'), h('th', null, '饱和 S'), h('th', null, '明度 V'), h('th', null, '归属'))),
        h('tbody', null, ...cRows))));

    // 真值指标(仅测试作品)
    if (p.gt) {
      const m = seg.metrics ?? maskIoU(seg.retouchMask, p.gt.retouch);
      const iou = m.iou;
      const pass = iou > 0.85;
      const fillM = maskIoU(seg.fillMask, p.gt.fill);
      const heatR = seg.heatCorr ?? pearson(seg.heat, p.gt.yellowing);
      metricHost.append(h('h4', { class: 'sub-title' }, '与生成真值对比(精度验证)'),
        h('div', { class: `metric-hero ${pass ? 'pass' : 'fail'}` },
          h('div', { class: 'metric-hero-num' }, iou.toFixed(4)),
          h('div', { class: 'metric-hero-label' }, `补笔分割 IoU ${pass ? '✓ > 0.85 达标' : '✗ 未达标'}`)),
        h('div', { class: 'metric-grid' },
          metricItem('精确率 P', m.precision.toFixed(3)),
          metricItem('召回率 R', m.recall.toFixed(3)),
          metricItem('填补层 IoU', fillM.iou.toFixed(3)),
          metricItem('热力图相关 r', heatR.toFixed(3)),
          metricItem('配准 UV 误差', `${p.alignment?.uvMeanErr?.toFixed(2) ?? '—'} px`),
          metricItem('配准 IR 误差', `${p.alignment?.irMeanErr?.toFixed(2) ?? '—'} px`),
        ));
    } else {
      metricHost.append(h('div', { class: 'panel-hint' }, '当前为用户导入作品,无生成真值;可在「补笔标注」页人工校正,系统会统计区域面积与位置。'));
    }
  }

  function metricItem(label: string, value: string): HTMLElement {
    return h('div', { class: 'metric-item' }, h('span', { class: 'metric-val' }, value), h('span', { class: 'metric-label' }, label));
  }

  function uploadAll(): void {
    if (!stage || !p.seg) return;
    if (p.aligned.uv) stage.viewer.uploadRGBA(1, p.aligned.uv);
    if (p.photos.visible) stage.viewer.uploadRGBA(0, p.photos.visible);
    if (p.aligned.ir) stage.viewer.uploadRGBA(2, p.aligned.ir);
    stage.viewer.uploadR8(3, p.seg.heat, p.seg.width, p.seg.height);
    stage.viewer.uploadR8(4, p.seg.label, p.seg.width, p.seg.height, true);
    stage.viewer.uploadRGBA(7, labelToRaster(p.seg.label, p.seg.width, p.seg.height));
    applyView();
  }

  function applyView(): void {
    if (!stage || !p.seg) return;
    const st = stage.state;
    st.regMode = false;
    st.labelTint = 0;
    st.heatAlpha = 0;
    st.cleanEnabled = false;
    if (view === 'uv') { st.base = 1; }
    else if (view === 'class') { st.base = 7; }
    else if (view === 'heat') { st.base = 1; st.heatAlpha = 0.9; }
    else if (view === 'vis') { st.base = 0; }
    else if (view === 'ir') { st.base = 2; }
    stage.redraw();
  }

  function drawOverlay(ctx: CanvasRenderingContext2D, cam: import('../../gl/camera').Camera): void {
    if (!showContours || !p.seg) return;
    for (const r of p.seg.regions) {
      drawContour(ctx, cam, r.contour, {
        stroke: r.kind === 'retouch' ? 'rgba(70,224,120,0.95)' : 'rgba(255,158,48,0.95)',
        lineWidth: 1.6,
      });
    }
  }

  function slider(label: string, key: keyof SegParams, min: number, max: number, step: number, fmt: (v: number) => string): HTMLElement {
    const val = h('span', { class: 'slider-val' }, fmt(params[key] as number));
    const input = h('input', {
      type: 'range', class: 'slider', min: String(min), max: String(max), step: String(step),
      value: String(params[key] as number),
      oninput: (e: Event): void => {
        params[key] = Number((e.target as HTMLInputElement).value) as never;
        val.textContent = fmt(params[key] as number);
      },
    });
    return h('div', { class: 'slider-row' },
      h('div', { class: 'slider-label' }, h('span', null, label), val), input);
  }

  async function runSeg(): Promise<void> {
    if (running) return;
    running = true;
    runStatus.textContent = '正在 Worker 中运行分割…';
    try {
      await ensureAligned(p);
      await segmentProject(p, params, (m) => { runStatus.textContent = m; });
      if (p.gt && p.seg) {
        const ev = evaluateAgainstGT(p.seg, p.gt.retouch, p.gt.fill);
        p.seg.metrics = ev;
        p.seg.heatCorr = pearson(p.seg.heat, p.gt.yellowing);
        await persistProject(p);
      }
      refreshStats();
      uploadAll();
      toast('荧光分割完成', 'ok');
    } catch (e) {
      runStatus.textContent = `分割失败:${String(e)}`;
      toast(`分割失败:${String(e)}`, 'err');
    } finally { running = false; }
  }

  function build(): void {
    root.replaceChildren();
    if (stage) { stage.destroy(); stage = null; }

    const viewBtn = (key: typeof view, label: string): HTMLElement =>
      h('button', { class: `tool-btn ${view === key ? 'active' : ''}`, onclick: (): void => { view = key; build(); } }, label);

    const toolbar = h('div', { class: 'stage-toolbar' },
      h('div', { class: 'toolbar-group' },
        viewBtn('uv', '紫外荧光'), viewBtn('class', '分类着色'), viewBtn('heat', '泛黄热力'),
        viewBtn('vis', '可见光'), viewBtn('ir', '红外')),
      h('div', { class: 'toolbar-group' },
        h('label', { class: 'toggle-chip' },
          h('input', { type: 'checkbox', checked: showContours, onchange: (e: Event): void => { showContours = (e.target as HTMLInputElement).checked; stage?.redraw(); } }),
          '区域轮廓')),
      h('div', { class: 'toolbar-group zoom-group' },
        h('button', { class: 'tool-btn', onclick: (): void => stage?.zoomBy(1 / 1.25) }, '－'),
        h('button', { class: 'tool-btn', onclick: (): void => stage?.resetView() }, '适配'),
        h('button', { class: 'tool-btn', onclick: (): void => stage?.zoomBy(1.25) }, '＋')),
    );

    const stageHost = h('div', { class: 'stage-host' });
    const stagePanel = h('div', { class: 'stage-panel' }, toolbar, stageHost);

    const controlPanel = h('aside', { class: 'side-panel analyze-side' },
      h('section', { class: 'panel' },
        h('h3', { class: 'panel-title' }, '分割参数'),
        slider('亮度/色相灵敏度', 'sensitivity', 0, 1, 0.01, (v) => v.toFixed(2)),
        slider('聚类数 k', 'kClusters', 3, 8, 1, (v) => String(v)),
        slider('最小区域面积', 'minComponentArea', 60, 800, 20, (v) => `${v}px`),
        slider('形态学半径', 'morphRadius', 0, 4, 1, (v) => `${v}px`),
        h('button', { class: 'btn btn-primary btn-block', onclick: (): void => { void runSeg(); } }, '重新运行荧光分割'),
        runStatus),
      metricHost,
      statsHost,
      clusterHost,
      h('div', { class: 'panel nav-next' },
        h('a', { class: 'btn btn-primary btn-block', href: `#/retouch/${p.artwork.id}` }, '前往补笔标注与校正 →'),
        h('a', { class: 'btn btn-ghost btn-block', href: `#/clean/${p.artwork.id}` }, '查看清洗模拟')),
    );

    root.append(h('div', { class: 'analyze-layout' }, controlPanel, stagePanel));

    if (!p.alignment) {
      stageHost.append(h('div', { class: 'stage-empty' },
        h('h3', null, '尚未完成配准'),
        h('p', null, '请先在「图像导入与配准」页导入三张照片并完成自动配准。'),
        h('a', { class: 'btn btn-primary', href: `#/import/${p.artwork.id}` }, '去配准 →')));
      return;
    }

    try {
      stage = new Stage();
      stage.container.classList.add('stage-fill');
      stageHost.append(stage.container);
      stage.onOverlayDraw = drawOverlay;
      void (async (): Promise<void> => {
        await ensureAligned(p);
        if (!p.seg) await runSeg();
        refreshStats();
        uploadAll();
      })();
    } catch (e) {
      stageHost.append(h('div', { class: 'stage-empty error' }, `WebGL2 初始化失败:${String(e)}`));
    }
  }

  build();
  return { el: root, cleanup: (): void => { stage?.destroy(); stage = null; } };
}
