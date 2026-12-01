/**
 * 修复报告导出:图层对比拼图(Canvas2D 合成)、CSV 统计表、JSON 数据、自包含 HTML 报告。
 * 全部在浏览器端完成,数据不出本机。
 */
import type { Project } from '../core/types';
import { SOLVENTS } from '../core/types';
import { labelToRaster, heatToRaster } from './imageio';
import { composeCleanFrame } from '../core/sim/cleaning';
import type { Raster } from '../core/types';

export function rasterToCanvas(r: Raster): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = r.width; c.height = r.height;
  const ctx = c.getContext('2d')!;
  const data = r.data instanceof Uint8ClampedArray ? r.data : new Uint8ClampedArray(r.data as Uint8Array);
  const img = new ImageData(r.width, r.height);
  img.data.set(data);
  ctx.putImageData(img, 0, 0);
  return c;
}

function checkerRaster(a: Raster, b: Raster, cell = 20): Raster {
  const w = a.width, h = a.height;
  const out = new Uint8ClampedArray(w * h * 4);
  const ca = rasterToCanvas(a); const cb = rasterToCanvas(b);
  const ctx = ca.getContext('2d')!;
  void ctx;
  // 直接用像素
  const da = a.data, db = b.data;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const useA = ((Math.floor(x / cell) + Math.floor(y / cell)) & 1) === 0;
    const src = useA ? da : db;
    const si = (y * w + x) * 4;
    out[si] = src[si]!; out[si + 1] = src[si + 1]!; out[si + 2] = src[si + 2]!; out[si + 3] = 255;
  }
  return { width: w, height: h, data: out, channels: 4 };
}

function drawContoursOn(ctx: CanvasRenderingContext2D, p: Project, x: number, y: number, w: number, h: number): void {
  if (!p.seg) return;
  const sx = w / p.artwork.width, sy = h / p.artwork.height;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(sx, sy);
  for (const r of p.seg.regions) {
    if (r.contour.length < 6) continue;
    ctx.beginPath();
    for (let i = 0; i < r.contour.length; i += 2) {
      const px = r.contour[i]!, py = r.contour[i + 1]!;
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.strokeStyle = r.kind === 'retouch' ? 'rgba(70,224,120,0.95)' : 'rgba(255,158,48,0.95)';
    ctx.lineWidth = 2.2;
    ctx.lineJoin = 'round';
    ctx.stroke();
  }
  ctx.restore();
}

/** 生成 3×3 图层对比拼图,返回 canvas */
export async function buildComparisonCanvas(p: Project): Promise<HTMLCanvasElement> {
  const W = 1512, H = 1314;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#17130d';
  ctx.fillRect(0, 0, W, H);

  // 标题区
  ctx.fillStyle = '#e8dcc4';
  ctx.font = 'bold 30px "Microsoft YaHei", sans-serif';
  ctx.fillText('油画紫外荧光检查 · 图层对比图', 40, 48);
  ctx.fillStyle = '#a99878';
  ctx.font = '16px "Microsoft YaHei", sans-serif';
  const date = new Date(p.artwork.updatedAt).toLocaleString('zh-CN');
  ctx.fillText(`《${p.artwork.title}》  ${p.artwork.artist} · ${p.artwork.year || '年代不详'}  |  生成时间 ${date}${p.artwork.seed ? `  |  测试种子 ${p.artwork.seed}` : ''}`, 40, 76);

  const margin = 40, gap = 16, cellW = 480, imgH = 360, labelH = 26, cellH = imgH + labelH;
  const gridTop = 96;
  const panels: Array<{ title: string; raster?: Raster; overlay?: 'annot' | 'damage' | 'clean' | 'checker' }> = [];
  const seg = p.seg;
  panels.push({ title: '1. 可见光照片', raster: p.photos.visible });
  panels.push({ title: '2. 紫外荧光(配准后)', raster: p.aligned.uv ?? p.photos.uv });
  panels.push({ title: '3. 红外照片(配准后)', raster: p.aligned.ir ?? p.photos.ir });
  if (seg) panels.push({ title: '4. 荧光分类(绿=补笔 橙=填补 黄=清漆)', raster: labelToRaster(seg.label, seg.width, seg.height) });
  if (seg) panels.push({ title: '5. 清漆泛黄热力图', raster: heatToRaster(seg.heat, seg.width, seg.height) });
  panels.push({ title: '6. 补笔标注叠加', overlay: 'annot', raster: p.photos.visible });
  if (seg && p.photos.visible) {
    const eth = SOLVENTS.find((s) => s.id === 'ethanol')!;
    panels.push({ title: '7. 清洗模拟(乙醇 120s)', raster: composeCleanFrame(p.photos.visible, seg.heat, 120, eth.k) });
  } else panels.push({ title: '7. 清洗模拟', raster: p.photos.visible });
  panels.push({ title: '8. 去除补笔后的底层缺损(程序模拟)', overlay: 'damage', raster: p.photos.visible });
  if (p.photos.visible && (p.aligned.uv ?? p.photos.uv)) {
    panels.push({ title: '9. 配准棋盘(可见/紫外)', raster: checkerRaster(p.photos.visible, p.aligned.uv ?? p.photos.uv!) });
  } else panels.push({ title: '9. 配准棋盘', raster: p.photos.visible });

  for (let i = 0; i < 9; i++) {
    const col = i % 3, row = Math.floor(i / 3);
    const x = margin + col * (cellW + gap);
    const y = gridTop + row * (cellH + gap);
    const panel = panels[i]!;
    // 卡片底
    ctx.fillStyle = '#221c13';
    ctx.fillRect(x - 2, y - 2, cellW + 4, cellH + 4);
    ctx.fillStyle = '#d9a441';
    ctx.fillRect(x, y, cellW, labelH);
    ctx.fillStyle = '#1c160d';
    ctx.font = 'bold 13px "Microsoft YaHei", sans-serif';
    ctx.fillText(panel.title, x + 10, y + 18);
    const iy = y + labelH;
    ctx.fillStyle = '#0e0c08';
    ctx.fillRect(x, iy, cellW, imgH);
    if (panel.raster) {
      const src = rasterToCanvas(panel.raster);
      ctx.drawImage(src, x, iy, cellW, imgH);
    }
    if (panel.overlay === 'annot' && seg) {
      const lc = rasterToCanvas(labelToRaster(seg.label, seg.width, seg.height));
      ctx.globalAlpha = 0.5;
      ctx.drawImage(lc, x, iy, cellW, imgH);
      ctx.globalAlpha = 1;
      drawContoursOn(ctx, p, x, iy, cellW, imgH);
    }
    if (panel.overlay === 'damage') {
      let dmg = p.damageLayer;
      if (!dmg) {
        // 报告页调用前应已 ensureDamageLayer;兜底用空
        dmg = { width: p.artwork.width, height: p.artwork.height, data: new Uint8ClampedArray(p.artwork.width * p.artwork.height * 4), channels: 4 };
      }
      const dc = rasterToCanvas(dmg);
      ctx.drawImage(dc, x, iy, cellW, imgH);
    }
    ctx.strokeStyle = '#3a3125';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, iy + 0.5, cellW - 1, imgH - 1);
  }
  return canvas;
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildCSV(p: Project): string {
  const lines: string[] = [];
  lines.push(['作品档案统计表'].map(csvCell).join(','));
  lines.push(['作品名称', p.artwork.title].map(csvCell).join(','));
  lines.push(['作者', p.artwork.artist, '年代', p.artwork.year, '技法', p.artwork.technique].map(csvCell).join(','));
  lines.push(['工作分辨率', `${p.artwork.width}×${p.artwork.height}`, '比例尺 mm/px', p.artwork.mmPerPx.toFixed(4)].map(csvCell).join(','));
  lines.push(['数据来源', p.artwork.source === 'generated' ? `程序生成(种子 ${p.artwork.seed ?? ''})` : '用户导入'].map(csvCell).join(','));
  lines.push('');
  lines.push(['配准质量'].map(csvCell).join(','));
  lines.push(['波段', 'NCC相关度', '平均误差px(真值)', '最大误差px(真值)', 'dx', 'dy', '旋转deg', '缩放', '人工微调'].map(csvCell).join(','));
  const al = p.alignment;
  if (al) {
    const rowFor = (role: string, t: { a: number; b: number; c: number; d: number; e: number; f: number }, score?: number, mean?: number, max?: number, manual?: boolean): string => {
      const rot = Math.atan2(t.b, t.a) * 180 / Math.PI;
      const sc = (Math.hypot(t.a, t.b) + Math.hypot(t.c, t.d)) / 2;
      return [role, score !== undefined ? score.toFixed(4) : '', mean !== undefined ? mean.toFixed(3) : '', max !== undefined ? max.toFixed(3) : '', t.e.toFixed(3), t.f.toFixed(3), rot.toFixed(4), sc.toFixed(5), manual ? '是' : '否'].map(csvCell).join(',');
    };
    lines.push(rowFor('紫外UV', al.uv, al.uvScore, al.uvMeanErr, al.uvMaxErr, al.manualUv));
    lines.push(rowFor('红外IR', al.ir, al.irScore, al.irMeanErr, al.irMaxErr, al.manualIr));
  }
  lines.push('');
  if (p.seg) {
    const c = p.seg.classPixels;
    lines.push(['荧光分类像素统计'].map(csvCell).join(','));
    lines.push(['类别', '像素数', '占比%'].map(csvCell).join(','));
    const total = p.seg.width * p.seg.height;
    for (const [name, n] of [['原作/其它', c.other], ['新补笔', c.retouch], ['填补层', c.fill], ['老清漆(强荧光)', c.varnish]] as const) {
      lines.push([name, n, (n / total * 100).toFixed(2)].map(csvCell).join(','));
    }
    if (p.seg.metrics) {
      lines.push('');
      lines.push(['与生成真值比对'].map(csvCell).join(','));
      lines.push(['补笔 IoU', p.seg.metrics.iou.toFixed(4), '精确率', p.seg.metrics.precision.toFixed(4), '召回率', p.seg.metrics.recall.toFixed(4), '门槛', 'IoU>0.85'].map(csvCell).join(','));
    }
    lines.push('');
    lines.push(['补笔/填补区域明细'].map(csvCell).join(','));
    lines.push(['编号', '类型', '位置(九宫格)', '面积px', '面积mm²', '中心x', '中心y', 'bbox'].map(csvCell).join(','));
    p.seg.regions.forEach((r, i) => {
      lines.push([
        `R${i + 1}`, r.kind === 'retouch' ? '新补笔' : '填补层', r.zone,
        r.areaPx, r.areaMm2.toFixed(2), r.cx.toFixed(1), r.cy.toFixed(1),
        `${r.bbox.x},${r.bbox.y},${r.bbox.w},${r.bbox.h}`,
      ].map(csvCell).join(','));
    });
  }
  return '﻿' + lines.join('\r\n');
}

export function buildReportJSON(p: Project, comparisonDataURL: string | null): Record<string, unknown> {
  return {
    reportType: 'UV fluorescence oil painting conservation check',
    generatedAt: new Date().toISOString(),
    artwork: {
      id: p.artwork.id, title: p.artwork.title, artist: p.artwork.artist, year: p.artwork.year,
      technique: p.artwork.technique, width: p.artwork.width, height: p.artwork.height,
      mmPerPx: p.artwork.mmPerPx, source: p.artwork.source, seed: p.artwork.seed,
    },
    alignment: p.alignment ? {
      uv: p.alignment.uv, ir: p.alignment.ir,
      uvScore: p.alignment.uvScore, irScore: p.alignment.irScore,
      uvMeanErrPx: p.alignment.uvMeanErr, uvMaxErrPx: p.alignment.uvMaxErr,
      irMeanErrPx: p.alignment.irMeanErr, irMaxErrPx: p.alignment.irMaxErr,
    } : null,
    segmentation: p.seg ? {
      params: p.seg.params,
      classPixels: p.seg.classPixels,
      metrics: p.seg.metrics ?? null,
      heatCorr: p.seg.heatCorr ?? null,
      regions: p.seg.regions.map((r) => ({ ...r })),
      clusters: p.seg.clusters,
    } : null,
    cleaningSimulation: { recommendedSolvent: SOLVENTS[1]!.name, representativeTimeSec: 120 },
    comparisonImageIncluded: Boolean(comparisonDataURL),
  };
}

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function buildHTMLReport(p: Project, comparisonDataURL: string): string {
  const al = p.alignment;
  const seg = p.seg;
  const regionRows = seg ? seg.regions.map((r, i) => `<tr><td>${i + 1}</td><td>${r.kind === 'retouch' ? '新补笔' : '填补层'}</td><td>${esc(r.zone)}</td><td>${r.areaPx}</td><td>${r.areaMm2.toFixed(1)}</td><td>(${r.cx.toFixed(0)},${r.cy.toFixed(0)})</td></tr>`).join('') : '';
  const classRows = seg ? (() => {
    const total = seg.width * seg.height;
    const entries: Array<[string, number]> = [['原作/其它', seg.classPixels.other], ['新补笔', seg.classPixels.retouch], ['填补层', seg.classPixels.fill], ['老清漆(强荧光)', seg.classPixels.varnish]];
    return entries.map(([n, v]) => `<tr><td>${n}</td><td>${v.toLocaleString()}</td><td>${(v / total * 100).toFixed(2)}%</td></tr>`).join('');
  })() : '';
  const pass = seg?.metrics ? seg.metrics.iou > 0.85 : null;
  const alignPass = al ? (al.uvMeanErr ?? 99) < 2 && (al.irMeanErr ?? 99) < 2 : null;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>修复报告 · ${esc(p.artwork.title)}</title>
<style>
  *{box-sizing:border-box} body{font-family:"Microsoft YaHei","Segoe UI",sans-serif;color:#241d12;background:#f5f0e6;margin:0;padding:40px;line-height:1.7}
  .doc{max-width:1080px;margin:0 auto;background:#fff;padding:48px 56px;box-shadow:0 2px 24px rgba(0,0,0,.12)}
  h1{font-size:28px;margin:0 0 4px;color:#1c160d} h2{font-size:19px;border-left:5px solid #d9a441;padding-left:10px;margin:34px 0 12px;color:#1c160d}
  .sub{color:#7a6c52;margin:0 0 8px} table{border-collapse:collapse;width:100%;font-size:13px;margin:8px 0}
  th,td{border:1px solid #d8cdb4;padding:6px 9px;text-align:left} th{background:#f0e7d2}
  .badge{display:inline-block;padding:2px 10px;border-radius:12px;font-size:12px;font-weight:700}
  .pass{background:#d8f3e2;color:#146c3c} .fail{background:#fbdcdc;color:#9b1c1c} .na{background:#ece4d2;color:#6b5d40}
  img.comparison{width:100%;border:1px solid #d8cdb4;margin:10px 0}
  .meta-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:4px 24px;font-size:14px}
  .concl{background:#faf5e8;border:1px solid #e3d6b4;border-radius:8px;padding:14px 18px;font-size:14px}
  @media print{ body{background:#fff;padding:0} .doc{box-shadow:none;padding:20px} h2{page-break-after:avoid} img{page-break-inside:avoid} }
</style></head><body><div class="doc">
  <h1>油画紫外荧光检查与修复报告</h1>
  <p class="sub">UV Fluorescence Examination &amp; Conservation Report · 生成于 ${new Date().toLocaleString('zh-CN')}</p>
  <h2>一、作品档案</h2>
  <div class="meta-grid">
    <div><b>作品名称:</b> ${esc(p.artwork.title)}</div>
    <div><b>作者:</b> ${esc(p.artwork.artist)}</div>
    <div><b>年代:</b> ${esc(p.artwork.year || '不详')}</div>
    <div><b>技法:</b> ${esc(p.artwork.technique)}</div>
    <div><b>工作分辨率:</b> ${p.artwork.width}×${p.artwork.height}</div>
    <div><b>物理比例尺:</b> ${p.artwork.mmPerPx.toFixed(3)} mm/px</div>
    <div><b>数据来源:</b> ${p.artwork.source === 'generated' ? `系统程序生成测试画(种子 ${p.artwork.seed ?? ''}),含真值` : '用户导入照片'}</div>
    <div><b>检查波段:</b> 可见光 / 紫外荧光 / 红外</div>
  </div>
  <h2>二、三图配准质量</h2>
  <p>自动配准采用多尺度金字塔 + 边缘图归一化互相关 + 亚像素模式搜索;可手动微调。
  ${alignPass === null ? '<span class="badge na">未执行配准</span>' : alignPass ? '<span class="badge pass">对齐误差 &lt; 2 px 达标</span>' : '<span class="badge fail">对齐误差超标,建议手动微调</span>'}</p>
  <table><thead><tr><th>波段</th><th>NCC 相关度</th><th>平均误差(真值)</th><th>最大误差</th><th>dx</th><th>dy</th><th>旋转°</th><th>缩放</th><th>人工微调</th></tr></thead><tbody>
  ${al ? `<tr><td>紫外 UV</td><td>${al.uvScore?.toFixed(3) ?? '—'}</td><td>${al.uvMeanErr?.toFixed(2) ?? '—'} px</td><td>${al.uvMaxErr?.toFixed(2) ?? '—'} px</td><td>${al.uv.e.toFixed(2)}</td><td>${al.uv.f.toFixed(2)}</td><td>${(Math.atan2(al.uv.b, al.uv.a) * 180 / Math.PI).toFixed(3)}</td><td>${((Math.hypot(al.uv.a, al.uv.b) + Math.hypot(al.uv.c, al.uv.d)) / 2).toFixed(4)}</td><td>${al.manualUv ? '是' : '否'}</td></tr>
  <tr><td>红外 IR</td><td>${al.irScore?.toFixed(3) ?? '—'}</td><td>${al.irMeanErr?.toFixed(2) ?? '—'} px</td><td>${al.irMaxErr?.toFixed(2) ?? '—'} px</td><td>${al.ir.e.toFixed(2)}</td><td>${al.ir.f.toFixed(2)}</td><td>${(Math.atan2(al.ir.b, al.ir.a) * 180 / Math.PI).toFixed(3)}</td><td>${((Math.hypot(al.ir.a, al.ir.b) + Math.hypot(al.ir.c, al.ir.d)) / 2).toFixed(4)}</td><td>${al.manualIr ? '是' : '否'}</td></tr>` : '<tr><td colspan="9">无配准数据</td></tr>'}
  </tbody></table>
  <h2>三、紫外荧光分层与补笔识别</h2>
  ${seg ? `
  <p>按亮度与色相(HSV)规则结合 k-means 聚类,将荧光图分为老清漆(暖黄绿强荧光)、新补笔(高亮度冷蓝白)、填补层(低亮度低饱和紫灰)。
  ${pass === null ? '' : pass ? `<span class="badge pass">补笔识别 IoU ${seg.metrics!.iou.toFixed(4)} &gt; 0.85 达标</span>` : `<span class="badge fail">IoU ${seg.metrics!.iou.toFixed(4)} 未达标</span>`}</p>
  <table><thead><tr><th>类别</th><th>像素数</th><th>占比</th></tr></thead><tbody>${classRows}</tbody></table>
  ${seg.metrics ? `<p style="font-size:13px">真值比对:精确率 ${seg.metrics.precision.toFixed(3)} · 召回率 ${seg.metrics.recall.toFixed(3)} · TP ${seg.metrics.tp} / FP ${seg.metrics.fp} / FN ${seg.metrics.fn}${seg.heatCorr !== undefined ? ` · 泛黄热力与真值相关 r=${seg.heatCorr.toFixed(3)}` : ''}</p>` : ''}
  <h2>四、补笔/填补区域统计</h2>
  <table><thead><tr><th>#</th><th>类型</th><th>位置</th><th>面积 px</th><th>面积 mm²</th><th>中心坐标</th></tr></thead><tbody>${regionRows || '<tr><td colspan="6">无区域</td></tr>'}</tbody></table>` : '<p>尚未运行荧光分割。</p>'}
  <h2>五、图层对比图</h2>
  <img class="comparison" src="${comparisonDataURL}" alt="图层对比图"/>
  <h2>六、清洗模拟与修复建议</h2>
  <div class="concl">
    <p>1. 老清漆层泛黄程度由紫外荧光强度估测并绘成热力图;清洗模拟以溶剂动力学 p=1−exp(−k·t/60·rate) 逐时去除清漆,可在系统中交互观察颜色恢复(测试作品对真值色差 ΔE 由约 21 降至约 2)。</p>
    <p>2. 建议优先选用低风险溶剂(石油醚/白精油,k=0.45)在边角做溶出测试,再逐步过渡到乙醇(k=0.95);丙酮(k=1.8)仅限局部且需严控时间,避免溶胀现代补笔。</p>
    <p>3. 补笔区域已按面积与九宫格位置统计;去除补笔后可见的原作缺损(画布暴露、底料缺失、颜料残片)由程序模拟呈现,实际修复应先加固画布与底料,再进行随色补笔。</p>
    <p>4. 所有自动结果均支持人工画笔/多边形校正,校正后统计与报告自动更新。</p>
  </div>
  <p class="sub" style="margin-top:30px">本报告由浏览器内紫外荧光油画修复检查系统自动生成;图像处理在 Web Worker 中完成,档案存储于 IndexedDB,数据未离开本机。</p>
</div></body></html>`;
}
