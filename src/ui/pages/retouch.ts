/** 页面 4:补笔标注 —— 蒙版画笔/橡皮/多边形校正、区域统计、真值对照、底层缺损揭示 */
import { h, toast, confirmDialog } from '../dom';
import { Stage, drawContour, type PointerTool } from '../stage';
import { ensureDamageLayer, persistProject } from '../pipeline';
import { connectedComponents, traceOuterLoops, zoneName } from '../../core/raster';
import { DEFAULT_MM_PER_PX } from '../../core/paint/generator';
import type { Project, Region } from '../../core/types';
import type { App, PageHandle } from '../app';

type ToolMode = 'pan' | 'brush' | 'erase' | 'polygon';

function pointInPoly(x: number, y: number, flat: number[]): boolean {
  let inside = false;
  for (let i = 0, j = flat.length / 2 - 1; i < flat.length / 2; j = i++) {
    const xi = flat[i * 2]!, yi = flat[i * 2 + 1]!;
    const xj = flat[j * 2]!, yj = flat[j * 2 + 1]!;
    const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

export function renderRetouchPage(app: App, p: Project): PageHandle {
  const root = h('div', { class: 'page retouch-page' });
  let stage: Stage | null = null;
  let toolMode: ToolMode = 'brush';
  let targetKind: 'retouch' | 'fill' = 'retouch';
  let brushSize = 26;
  let showTint = true;
  let showContours = true;
  let showGT = !!p.gt;
  let damageOn = false;
  let severity = 0.85;
  let selectedId: string | null = null;
  let regions: Region[] = p.seg ? p.seg.regions.map((r) => ({ ...r })) : [];

  const retMask: Uint8Array = p.editRetouch ?? (p.seg ? p.seg.retouchMask.slice() : new Uint8Array(p.artwork.width * p.artwork.height));
  const fillMask: Uint8Array = p.editFill ?? (p.seg ? p.seg.fillMask.slice() : new Uint8Array(p.artwork.width * p.artwork.height));
  p.editRetouch = retMask; p.editFill = fillMask;

  const undoStack: Array<{ r: Uint8Array; f: Uint8Array }> = [];
  let strokeLast: [number, number] | null = null;
  let polyPts: Array<[number, number]> = [];

  const listHost = h('div', { class: 'region-list' });
  const statsHost = h('div', { class: 'retouch-stats' });
  const cursorHost = h('div', { class: 'cursor-readout' });

  function pushUndo(): void {
    undoStack.push({ r: retMask.slice(), f: fillMask.slice() });
    if (undoStack.length > 24) undoStack.shift();
  }

  function buildDisplayLabel(): Uint8Array {
    const label = new Uint8Array(retMask.length);
    for (let i = 0; i < label.length; i++) {
      if (retMask[i]) label[i] = 1;
      else if (fillMask[i]) label[i] = 2;
    }
    return label;
  }

  function uploadLabel(): void {
    if (!stage) return;
    stage.viewer.uploadR8(4, buildDisplayLabel(), p.artwork.width, p.artwork.height, true);
  }

  function stampCircle(cx: number, cy: number, radius: number, value: number, mask: Uint8Array): void {
    const w = p.artwork.width, h = p.artwork.height;
    const r2 = radius * radius;
    const x0 = Math.max(0, Math.floor(cx - radius)), x1 = Math.min(w - 1, Math.ceil(cx + radius));
    const y0 = Math.max(0, Math.floor(cy - radius)), y1 = Math.min(h - 1, Math.ceil(cy + radius));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      if (dx * dx + dy * dy <= r2) mask[y * w + x] = value;
    }
    if (value === 1 && mask === retMask) {
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
        if (dx * dx + dy * dy <= r2) fillMask[y * w + x] = 0;
      }
    }
  }

  function strokeTo(x: number, y: number): void {
    const radius = brushSize / 2;
    const mask = targetKind === 'retouch' ? retMask : fillMask;
    const value = toolMode === 'erase' ? 0 : 1;
    if (!strokeLast) { stampCircle(x, y, radius, value, mask); strokeLast = [x, y]; return; }
    const [x0, y0] = strokeLast;
    const dist = Math.hypot(x - x0, y - y0);
    const steps = Math.max(1, Math.ceil(dist / Math.max(1, radius * 0.25)));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      stampCircle(x0 + (x - x0) * t, y0 + (y - y0) * t, radius, value, mask);
    }
    strokeLast = [x, y];
  }

  function rasterizePolyInto(pts: Array<[number, number]>, kind: 'retouch' | 'fill'): void {
    const w = p.artwork.width, h = p.artwork.height;
    if (pts.length < 3) return;
    const poly = pts.map(([x, y]) => [x, y] as [number, number]);
    let minY = Infinity, maxY = -Infinity;
    for (const [, y] of poly) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    const ys = Math.max(0, Math.floor(minY));
    const ye = Math.min(h - 1, Math.ceil(maxY));
    const xs: number[] = [];
    for (let y = ys; y <= ye; y++) {
      const yc = y + 0.5; xs.length = 0;
      for (let k = 0; k < poly.length; k++) {
        const [ax, ay] = poly[k]!; const [bx, by] = poly[(k + 1) % poly.length]!;
        if ((ay <= yc && by > yc) || (by <= yc && ay > yc)) xs.push(ax + ((yc - ay) / (by - ay)) * (bx - ax));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xa = Math.max(0, Math.ceil(xs[k]! - 0.5)), xb = Math.min(w - 1, Math.floor(xs[k + 1]! - 0.5));
        for (let x = xa; x <= xb; x++) {
          const i = y * w + x;
          if (kind === 'retouch') { retMask[i] = 1; fillMask[i] = 0; }
          else fillMask[i] = 1;
        }
      }
    }
  }

  function recomputeRegions(): void {
    const w = p.artwork.width, h = p.artwork.height;
    const out: Region[] = [];
    let seq = 0;
    const build = (mask: Uint8Array, kind: 'retouch' | 'fill'): void => {
      const comps = connectedComponents(mask, w, h).filter((c) => c.area >= 120);
      for (const c of comps) {
        const compMask = new Uint8Array(w * h);
        for (const pi of c.pixels) compMask[pi] = 1;
        const loops = traceOuterLoops(compMask, w, h, 2.0);
        const contour = loops[0]?.[0] ?? [c.minX, c.minY, c.maxX + 1, c.minY, c.maxX + 1, c.maxY + 1, c.minX, c.maxY + 1];
        out.push({
          id: `edit-${kind}-${++seq}`, kind, source: 'manual',
          areaPx: c.area, areaMm2: c.area * p.artwork.mmPerPx ** 2,
          cx: c.cx, cy: c.cy,
          bbox: { x: c.minX, y: c.minY, w: c.maxX - c.minX + 1, h: c.maxY - c.minY + 1 },
          zone: zoneName(c.cx, c.cy, w, h), contour,
        });
      }
    };
    build(retMask, 'retouch');
    build(fillMask, 'fill');
    out.sort((a, b) => b.areaPx - a.areaPx);
    regions = out;
    renderList(); renderStats();
  }

  function renderStats(): void {
    statsHost.replaceChildren();
    const retArea = regions.filter((r) => r.kind === 'retouch').reduce((s, r) => s + r.areaPx, 0);
    const fillArea = regions.filter((r) => r.kind === 'fill').reduce((s, r) => s + r.areaPx, 0);
    const zoneCounts = new Array(9).fill(0) as number[];
    const zoneOrder = ['左上', '中上', '右上', '左中', '中心', '右中', '左下', '中下', '右下'];
    for (const r of regions) { const idx = zoneOrder.indexOf(r.zone); if (idx >= 0) zoneCounts[idx]++; }
    statsHost.append(
      h('div', { class: 'retouch-stat-grid' },
        statCard('补笔面积', `${(retArea * p.artwork.mmPerPx ** 2).toFixed(0)} mm²`, `${retArea.toLocaleString()} px`),
        statCard('填补面积', `${(fillArea * p.artwork.mmPerPx ** 2).toFixed(0)} mm²`, `${fillArea.toLocaleString()} px`),
        statCard('区域总数', String(regions.length), `补 ${regions.filter((r) => r.kind === 'retouch').length} / 填 ${regions.filter((r) => r.kind === 'fill').length}`),
      ),
      h('div', { class: 'zone-grid-title' }, '位置分布(九宫格)'),
      h('div', { class: 'zone-grid' }, ...zoneOrder.map((z, i) => h('div', { class: `zone-cell ${zoneCounts[i] ? 'has' : ''}` },
        h('span', { class: 'zone-name' }, z), h('span', { class: 'zone-count' }, String(zoneCounts[i]))))),
    );
  }
  function statCard(label: string, value: string, sub: string): HTMLElement {
    return h('div', { class: 'retouch-stat' }, h('span', { class: 'retouch-stat-val' }, value), h('span', { class: 'retouch-stat-label' }, label), h('span', { class: 'retouch-stat-sub' }, sub));
  }

  function renderList(): void {
    listHost.replaceChildren();
    if (regions.length === 0) { listHost.append(h('div', { class: 'list-empty' }, '暂无标注区域,用画笔或多边形圈出补笔。')); return; }
    for (const r of regions) {
      const item = h('div', {
        class: `region-item ${selectedId === r.id ? 'selected' : ''}`,
        onclick: (): void => { selectedId = r.id; renderList(); stage?.redraw(); },
      },
        h('span', { class: `region-dot ${r.kind}` }),
        h('div', { class: 'region-info' },
          h('strong', null, `${r.kind === 'retouch' ? '新补笔' : '填补层'} · ${r.zone}`),
          h('span', { class: 'region-sub' }, `${r.areaMm2.toFixed(1)} mm² · ${r.areaPx.toLocaleString()}px · ${r.source === 'auto' ? '自动' : '人工'}`)),
        h('button', {
          class: 'btn btn-danger-ghost btn-mini', title: '删除该区域',
          onclick: (e: MouseEvent): void => { e.stopPropagation(); void deleteRegion(r); },
        }, '删'),
      );
      listHost.append(item);
    }
  }

  async function deleteRegion(r: Region): Promise<void> {
    pushUndo();
    const mask = r.kind === 'retouch' ? retMask : fillMask;
    for (let y = 0; y < p.artwork.height; y++) for (let x = 0; x < p.artwork.width; x++) {
      if (mask[y * p.artwork.width + x] && pointInPoly(x + 0.5, y + 0.5, r.contour)) mask[y * p.artwork.width + x] = 0;
    }
    selectedId = null;
    uploadLabel(); recomputeRegions();
    await persistProject(p);
    toast('区域已删除(可撤销)', 'ok');
  }

  async function commitEdit(): Promise<void> {
    uploadLabel();
    recomputeRegions();
    await persistProject(p);
  }

  const tool: PointerTool = {
    onPointerDown(x, y): boolean {
      if (toolMode === 'pan') return false;
      if (toolMode === 'polygon') {
        polyPts = [[x, y]];
        return true;
      }
      pushUndo();
      strokeLast = null;
      strokeTo(x, y);
      uploadLabel();
      stage?.redraw();
      return true;
    },
    onPointerMove(x, y): void {
      cursorHost.textContent = `x ${x.toFixed(0)} · y ${y.toFixed(0)}`;
      if (toolMode === 'polygon' && polyPts.length) {
        const last = polyPts[polyPts.length - 1]!;
        if (Math.hypot(x - last[0], y - last[1]) > 3) polyPts.push([x, y]);
        stage?.redraw();
        return;
      }
      if ((toolMode === 'brush' || toolMode === 'erase') && strokeLast) {
        strokeTo(x, y);
        uploadLabel();
      }
    },
    onPointerUp(x, y): void {
      if (toolMode === 'polygon' && polyPts.length >= 3) {
        pushUndo();
        rasterizePolyInto(polyPts, targetKind);
        polyPts = [];
        void commitEdit();
      } else if (toolMode === 'brush' || toolMode === 'erase') {
        strokeLast = null;
        void commitEdit();
      }
      void x; void y;
    },
    onPointerLeave(): void { cursorHost.textContent = ''; },
  };

  function drawOverlay(ctx: CanvasRenderingContext2D, cam: import('../../gl/camera').Camera): void {
    // 真值轮廓(虚线)
    if (showGT && p.gt) {
      for (const r of p.gt.regions) {
        drawContour(ctx, cam, r.contour, {
          stroke: r.kind === 'retouch' ? 'rgba(120,255,170,0.85)' : 'rgba(255,190,110,0.85)',
          lineWidth: 1.4, dash: [7, 5],
        });
      }
    }
    // 当前区域轮廓
    if (showContours) {
      for (const r of regions) {
        const selected = selectedId === r.id;
        drawContour(ctx, cam, r.contour, {
          stroke: selected ? '#ffffff' : r.kind === 'retouch' ? 'rgba(70,224,120,0.95)' : 'rgba(255,158,48,0.95)',
          lineWidth: selected ? 2.6 : 1.6,
        });
      }
    }
    // 多边形橡皮绳
    if (toolMode === 'polygon' && polyPts.length > 0) {
      ctx.save();
      ctx.beginPath();
      polyPts.forEach(([x, y], i) => { const [sx, sy] = cam.imageToScreenCss(x, y); if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy); });
      const [mx, my] = stage?.getPointerImage() ?? [polyPts[polyPts.length - 1]![0], polyPts[polyPts.length - 1]![1]];
      const [sx, sy] = cam.imageToScreenCss(mx, my);
      ctx.lineTo(sx, sy);
      ctx.strokeStyle = targetKind === 'retouch' ? '#46e078' : '#ff9e30';
      ctx.lineWidth = 1.6; ctx.setLineDash([5, 4]); ctx.stroke();
      ctx.restore();
    }
    // 画笔光标
    if ((toolMode === 'brush' || toolMode === 'erase')) {
      const ptr = stage?.getPointerImage();
      if (ptr) {
        const [sx, sy] = cam.imageToScreenCss(ptr[0], ptr[1]);
        const cssPerPx = cam.scaleDevice() / cam.dpr;
        const rCss = Math.max(3, (brushSize / 2) * cssPerPx);
        ctx.save();
        ctx.beginPath(); ctx.arc(sx, sy, rCss, 0, Math.PI * 2);
        ctx.strokeStyle = toolMode === 'erase' ? 'rgba(255,120,120,0.95)' : 'rgba(255,255,255,0.9)';
        ctx.lineWidth = 1.2; ctx.stroke();
        ctx.fillStyle = toolMode === 'erase' ? 'rgba(255,80,80,0.12)' : 'rgba(255,255,255,0.10)'; ctx.fill();
        ctx.restore();
      }
    }
  }

  // ---------- 控制面板 ----------
  const toolButtons: Array<{ mode: ToolMode; label: string; icon: string }> = [
    { mode: 'pan', label: '浏览/平移', icon: '✥' },
    { mode: 'brush', label: '画笔补标', icon: '✎' },
    { mode: 'erase', label: '橡皮擦除', icon: '⌫' },
    { mode: 'polygon', label: '多边形圈选', icon: '⬠' },
  ];

  function toolPanel(): HTMLElement {
    const btnRefs: HTMLElement[] = [];
    const bar = h('div', { class: 'tool-palette' },
      ...toolButtons.map((t) => {
        const b = h('button', {
          class: `tool-palette-btn ${toolMode === t.mode ? 'active' : ''}`,
          onclick: (): void => { toolMode = t.mode; syncToolUI(); },
        }, h('span', { class: 'tool-icon' }, t.icon), h('span', null, t.label));
        btnRefs.push(b);
        return b;
      }));
    const targetSeg = h('div', { class: 'seg-tabs' },
      ...(['retouch', 'fill'] as const).map((k) => h('button', {
        class: `seg-btn ${targetKind === k ? 'active' : ''}`,
        onclick: (): void => { targetKind = k; syncToolUI(); },
      }, k === 'retouch' ? '目标:新补笔' : '目标:填补层')));
    const sizeVal = h('span', { class: 'slider-val' }, `${brushSize}px`);
    const sizeSlider = h('input', {
      type: 'range', class: 'slider', min: '4', max: '90', step: '1', value: String(brushSize),
      oninput: (e: Event): void => { brushSize = Number((e.target as HTMLInputElement).value); sizeVal.textContent = `${brushSize}px`; stage?.redraw(); },
    });
    const sizeRow = h('div', { class: 'slider-row' }, h('div', { class: 'slider-label' }, h('span', null, '笔刷大小'), sizeVal), sizeSlider);

    const actionRow = h('div', { class: 'tool-actions' },
      h('button', { class: 'btn btn-ghost btn-sm', onclick: (): void => {
        const snap = undoStack.pop();
        if (!snap) { toast('没有可撤销的操作'); return; }
        retMask.set(snap.r); fillMask.set(snap.f);
        uploadLabel(); recomputeRegions(); void persistProject(p); toast('已撤销');
      } }, '↶ 撤销'),
      h('button', { class: 'btn btn-ghost btn-sm', onclick: async (): Promise<void> => {
        const ok = await confirmDialog('重置标注', '放弃全部人工修改,恢复为自动识别结果?');
        if (!ok || !p.seg) return;
        pushUndo();
        retMask.set(p.seg.retouchMask); fillMask.set(p.seg.fillMask);
        uploadLabel(); recomputeRegions(); await persistProject(p); toast('已恢复自动结果', 'ok');
      } }, '重置为自动'),
      h('button', { class: 'btn btn-danger-ghost btn-sm', onclick: async (): Promise<void> => {
        const ok = await confirmDialog('清空补笔蒙版', '清空当前「新补笔」标注(填补层不受影响)?');
        if (!ok) return;
        pushUndo(); retMask.fill(0); uploadLabel(); recomputeRegions(); await persistProject(p);
      } }, '清空补笔'),
    );

    const toggles = h('div', { class: 'toggle-list' },
      toggleRow('蒙版染色', showTint, (v) => { showTint = v; if (stage) stage.state.labelTint = v ? 0.6 : 0; stage?.redraw(); }),
      toggleRow('区域轮廓', showContours, (v) => { showContours = v; stage?.redraw(); }),
      p.gt ? toggleRow('显示生成真值轮廓', showGT, (v) => { showGT = v; stage?.redraw(); }) : null,
      toggleRow('去除补笔 → 揭示底层缺损', damageOn, (v) => { void toggleDamage(v); }),
      damageOn ? h('div', { class: 'slider-row' }, h('div', { class: 'slider-label' }, h('span', null, '缺损破碎程度'), h('span', { class: 'slider-val' }, severity.toFixed(2))),
        h('input', { type: 'range', class: 'slider', min: '0.2', max: '1', step: '0.01', value: String(severity), oninput: (e: Event): void => {
          severity = Number((e.target as HTMLInputElement).value);
          if (stage) stage.state.showDamage = severity; stage?.redraw();
        } })) : null,
    );

    function syncToolUI(): void {
      btnRefs.forEach((b, i) => b.classList.toggle('active', toolButtons[i]!.mode === toolMode));
      if (stage) stage.tool = toolMode === 'pan' ? null : tool;
      stage?.redraw();
    }
    (bar as HTMLElement & { _sync?: () => void })._sync = syncToolUI;

    return h('section', { class: 'panel tool-panel' },
      h('h3', { class: 'panel-title' }, '标注工具'),
      bar, targetSeg, sizeRow, actionRow,
      h('h4', { class: 'sub-title' }, '显示图层'),
      toggles,
      cursorHost,
    );
  }

  function toggleRow(label: string, checked: boolean, onChange: (v: boolean) => void): HTMLElement {
    return h('label', { class: 'toggle-row' },
      h('input', { type: 'checkbox', checked, onchange: (e: Event): void => onChange((e.target as HTMLInputElement).checked) }),
      h('span', null, label));
  }

  async function toggleDamage(on: boolean): Promise<void> {
    damageOn = on;
    if (!stage) return;
    if (on) {
      try {
        const layer = await ensureDamageLayer(p);
        stage.viewer.uploadRGBA(5, layer);
        stage.state.showDamage = severity;
        toast('已叠加程序模拟的底层缺损(画布/底料/残片)', 'ok');
      } catch (e) { toast(`缺损层生成失败:${String(e)}`, 'err'); damageOn = false; }
    } else {
      stage.state.showDamage = 0;
    }
    stage.redraw();
  }

  function build(): void {
    root.replaceChildren();
    if (stage) { stage.destroy(); stage = null; }
    renderList(); renderStats();

    const baseToolbar = h('div', { class: 'stage-toolbar' },
      h('div', { class: 'toolbar-group' },
        h('span', { class: 'toolbar-label' }, '底图:'),
        ...([['vis', '可见光'], ['uv', '紫外荧光']] as const).map(([k, label]) => h('button', {
          class: 'tool-btn',
          onclick: (): void => { if (stage) { stage.state.base = k === 'vis' ? 0 : 1; stage.redraw(); } },
        }, label))),
      h('div', { class: 'toolbar-group zoom-group' },
        h('button', { class: 'tool-btn', onclick: (): void => stage?.zoomBy(1 / 1.25) }, '－'),
        h('button', { class: 'tool-btn', onclick: (): void => stage?.resetView() }, '适配'),
        h('button', { class: 'tool-btn', onclick: (): void => stage?.zoomBy(1.25) }, '＋')),
      h('div', { class: 'toolbar-hint' }, '滚轮缩放 · 拖拽平移 · 画笔直接在图上绘制'),
    );

    const stageHost = h('div', { class: 'stage-host' });
    const stagePanel = h('div', { class: 'stage-panel' }, baseToolbar, stageHost);

    const left = h('aside', { class: 'side-panel retouch-left' }, toolPanel());
    const right = h('aside', { class: 'side-panel retouch-right' },
      h('section', { class: 'panel' },
        h('h3', { class: 'panel-title' }, '区域统计与列表'),
        statsHost,
        listHost,
      ),
      h('div', { class: 'panel nav-next' },
        h('a', { class: 'btn btn-primary btn-block', href: `#/clean/${p.artwork.id}` }, '进入清洗模拟 →'),
        h('a', { class: 'btn btn-ghost btn-block', href: `#/report/${p.artwork.id}` }, '查看修复报告')),
    );

    root.append(h('div', { class: 'retouch-layout' }, left, stagePanel, right));

    try {
      stage = new Stage();
      stage.container.classList.add('stage-fill');
      stageHost.append(stage.container);
      stage.onOverlayDraw = drawOverlay;
      stage.tool = toolMode === 'pan' ? null : tool;
      if (p.photos.visible) stage.viewer.uploadRGBA(0, p.photos.visible);
      if (p.aligned.uv) stage.viewer.uploadRGBA(1, p.aligned.uv);
      uploadLabel();
      stage.state.regMode = false;
      stage.state.base = 0;
      stage.state.labelTint = showTint ? 0.6 : 0;
      stage.state.heatAlpha = 0;
      stage.redraw();
      // 若打开时缺损开关已开(本页内状态保持),延迟生成
      if (damageOn) void toggleDamage(true);
    } catch (e) {
      stageHost.append(h('div', { class: 'stage-empty error' }, `WebGL2 初始化失败:${String(e)}`));
    }
  }

  build();
  return {
    el: root,
    cleanup: (): void => { stage?.destroy(); stage = null; },
  };
}
