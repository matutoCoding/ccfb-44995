/**
 * 紫外荧光图像分析:
 *  1) RGB->HSV,按「亮度 + 色相」规则把像素分为 老清漆(暖黄绿荧光)/ 新补笔(高亮度冷蓝白)/
 *     填补层(低亮度低饱和紫灰)/ 其它;
 *  2) 确定性 k-means(子采样)聚类,用簇心签名自适应校正规则阈值并输出聚类依据;
 *  3) 形态学开闭 + 填孔 + 连通域面积过滤 + 轮廓追踪,得到补笔/填补区域与统计;
 *  4) 由荧光强度+暖色相估计清漆泛黄热力图。
 *
 * 输入必须是已配准到 canonical 空间的紫外图。纯 TS,Worker/Node 共用。
 */
import type { ClusterInfo, Region, SegParams, SegResult } from '../types';
import { DEFAULT_MM_PER_PX } from '../paint/generator';
import { rgbToHsv } from '../color';
import { clamp, smoothstep, mulberry32 } from '../rng';
import {
  openMask, closeMask, fillHoles, connectedComponents, traceOuterLoops,
  maskIoU, zoneName,
} from '../raster';

const CLASS_OTHER = 0;
const CLASS_RETOUCH = 1;
const CLASS_FILL = 2;
const CLASS_VARNISH = 3;

interface HSVArrays { h: Float32Array; s: Float32Array; v: Float32Array; br: Float32Array; valid: Uint8Array }

function computeHSV(img: { width: number; height: number; data: Uint8ClampedArray | Uint8Array }): HSVArrays {
  const n = img.width * img.height;
  const h = new Float32Array(n), s = new Float32Array(n), v = new Float32Array(n), br = new Float32Array(n);
  const valid = new Uint8Array(n);
  const d = img.data;
  const hasAlpha = d.length === n * 4;
  for (let i = 0; i < n; i++) {
    const si = i * 4;
    // 配准 warp 未覆盖区域为 (0,0,0,0):alpha 感知,标记无效且不参与分类
    if (hasAlpha && (d[si + 3] ?? 255) < 128) { valid[i] = 0; continue; }
    valid[i] = 1;
    const [hh, ss, vv] = rgbToHsv(d[si] ?? 0, d[si + 1] ?? 0, d[si + 2] ?? 0);
    h[i] = hh; s[i] = ss; v[i] = vv;
    br[i] = ((d[si + 2] ?? 0) - (d[si] ?? 0)) / 255;
  }
  return { h, s, v, br, valid };
}

/** 像素级规则分类(阈值随灵敏度微调) */
function ruleClass(h: number, s: number, v: number, br: number, sens: number): number {
  // sens 越大阈值越宽松
  const retouchV = 0.68 - 0.16 * sens;          // 默认 sens=.55 -> 0.592
  const retouchBR = 0.10 - 0.05 * sens;         // B-R 归一化差
  const retouchH0 = 182 - 8 * sens;             // 色相下界放宽
  const retouchH1 = 278 + 6 * sens;
  // 新补笔:冷色相 + 高亮度 + 蓝通道显著高于红
  if (h >= retouchH0 && h <= retouchH1 && v >= retouchV && br >= retouchBR && s >= 0.16) {
    return CLASS_RETOUCH;
  }
  // 高亮冷白补笔(饱和度很低时)
  if (h >= 185 && h <= 285 && v >= 0.82 && br >= 0.08) return CLASS_RETOUCH;
  // 填补层:冷紫灰、中低亮度、低饱和
  const fillV = 0.60 + 0.08 * sens;
  if (h >= 222 - 6 * sens && h <= 305 && v <= fillV && s <= 0.52 + 0.1 * sens && br >= -0.06) {
    return CLASS_FILL;
  }
  // 老清漆:暖黄绿荧光
  if (h >= 36 - 6 * sens && h <= 122 + 8 * sens && s >= 0.16 && v >= 0.2) {
    return CLASS_VARNISH;
  }
  return CLASS_OTHER;
}

interface KCenter { f: number[]; count: number; sumHx: number; sumHy: number; sumS: number; sumV: number; sumBR: number }

/** 确定性 k-means(在有效像素的等距子采样上运行) */
function kmeansFeatures(hsv: HSVArrays, k: number, seed = 20261202): KCenter[] {
  const n = hsv.h.length;
  const stride = Math.max(1, Math.floor(n / 4200));
  const idx: number[] = [];
  for (let i = 0; i < n; i += stride) if (hsv.valid[i]) idx.push(i);
  if (idx.length < k * 4) {
    // 极端情况下退化为全量有效像素
    idx.length = 0;
    for (let i = 0; i < n; i++) if (hsv.valid[i]) idx.push(i);
  }
  const rnd = mulberry32(seed);
  const feat = (i: number): number[] => [
    Math.sin((hsv.h[i] * Math.PI) / 180),
    Math.cos((hsv.h[i] * Math.PI) / 180),
    hsv.s[i],
    hsv.v[i],
    hsv.br[i],
  ];
  // k-means++ 初始化(确定性 rnd)
  const centers: KCenter[] = [];
  const first = idx[Math.floor(rnd() * idx.length)];
  centers.push(makeCenter(feat(first)));
  while (centers.length < k) {
    const dists = idx.map((i) => {
      const f = feat(i);
      let best = Infinity;
      for (const c of centers) best = Math.min(best, dist2(f, c.f));
      return best;
    });
    const sum = dists.reduce((a, b) => a + b, 0);
    let r = rnd() * sum;
    let pick = idx[0];
    for (let j = 0; j < idx.length; j++) { r -= dists[j]; if (r <= 0) { pick = idx[j]; break; } }
    centers.push(makeCenter(feat(pick)));
  }
  const assign = new Int32Array(idx.length);
  for (let iter = 0; iter < 14; iter++) {
    for (let j = 0; j < idx.length; j++) {
      const f = feat(idx[j]);
      let best = 0, bd = Infinity;
      for (let c = 0; c < k; c++) { const d = dist2(f, centers[c].f); if (d < bd) { bd = d; best = c; } }
      assign[j] = best;
    }
    const sums = centers.map(() => ({ f: new Array(5).fill(0), count: 0, hx: 0, hy: 0, s: 0, v: 0, br: 0 }));
    for (let j = 0; j < idx.length; j++) {
      const c = assign[j], i = idx[j];
      const f = feat(i);
      for (let d = 0; d < 5; d++) sums[c].f[d] += f[d];
      sums[c].count++;
      sums[c].hx += Math.sin((hsv.h[i] * Math.PI) / 180);
      sums[c].hy += Math.cos((hsv.h[i] * Math.PI) / 180);
      sums[c].s += hsv.s[i]; sums[c].v += hsv.v[i]; sums[c].br += hsv.br[i];
    }
    for (let c = 0; c < k; c++) {
      const sm = sums[c];
      if (sm.count === 0) continue;
      centers[c] = {
        f: sm.f.map((x) => x / sm.count),
        count: sm.count * stride,
        sumHx: sm.hx / sm.count, sumHy: sm.hy / sm.count,
        sumS: sm.s / sm.count, sumV: sm.v / sm.count, sumBR: sm.br / sm.count,
      };
    }
  }
  return centers;
}

function makeCenter(f: number[]): KCenter {
  return { f: f.slice(), count: 0, sumHx: f[0], sumHy: f[1], sumS: f[2], sumV: f[3], sumBR: f[4] };
}
function dist2(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; }
  return s;
}

function clusterSignature(c: KCenter): { assignment: ClusterInfo['assignment']; score: Record<string, number>; h: number } {
  const h = ((Math.atan2(c.sumHx, c.sumHy) * 180) / Math.PI + 360) % 360;
  const s = c.sumS, v = c.sumV, br = c.sumBR;
  // 各类签名得分(色相项必须为正,防止纯黑/暗角簇靠亮度项误判)
  const retouchHue = h >= 185 && h <= 270;
  const fillHue = h >= 225 && h <= 305;
  const varnishHue = h >= 38 && h <= 120;
  const retouch =
    (retouchHue ? 1.6 : 0) +
    smoothstep(0.55, 0.85, v) * 1.4 +
    smoothstep(0.05, 0.25, br) * 1.2 +
    (s >= 0.15 && s <= 0.7 ? 0.4 : 0);
  const fill =
    (fillHue ? 1.5 : 0) +
    (v <= 0.55 && v > 0.12 ? 1.0 : 0) +
    (s <= 0.5 && s > 0.05 ? 0.8 : 0) +
    (br >= -0.05 && br <= 0.2 ? 0.5 : 0);
  const varnish =
    (varnishHue ? 1.7 : 0) +
    (s >= 0.2 ? 0.8 : 0) +
    smoothstep(0.25, 0.6, v) * 0.8;
  let assignment: ClusterInfo['assignment'] = 'other';
  let best = 1.6; // 置信门槛(需色相支撑)
  if (retouchHue && retouch > best) { assignment = 'retouch'; best = retouch; }
  if (fillHue && fill > best) { assignment = 'fill'; best = fill; }
  if (varnishHue && varnish > best) { assignment = 'varnish'; best = varnish; }
  return { assignment, score: { retouch, fill, varnish }, h };
}

/** 由荧光强度+暖色相估计泛黄热力(并做轻模糊) */
function buildHeat(hsv: HSVArrays, w: number, h: number): Float32Array {
  const n = w * h;
  const heat = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!hsv.valid[i]) { heat[i] = 0; continue; }
    const warm = smoothstep(34, 58, hsv.h[i]) * (1 - smoothstep(112, 138, hsv.h[i]));
    const fi = clamp((hsv.v[i] - 0.22) / 0.62, 0, 1);
    heat[i] = clamp(warm * (0.22 + 0.78 * fi) * (0.55 + 0.45 * hsv.s[i]), 0, 1);
  }
  // 3x3 两次近似平滑
  let cur = heat;
  for (let pass = 0; pass < 2; pass++) {
    const next = new Float32Array(n);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0, cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx; if (xx < 0 || xx >= w) continue;
            sum += cur[yy * w + xx]; cnt++;
          }
        }
        next[y * w + x] = sum / cnt;
      }
    }
    cur = next;
  }
  // 百分位归一,增强热力对比
  const sorted = Array.from(cur).sort((a, b) => a - b);
  const lo = sorted[Math.floor(n * 0.15)] ?? 0;
  const hi = sorted[Math.floor(n * 0.97)] ?? 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = clamp((cur[i] - lo) / Math.max(1e-4, hi - lo), 0, 1);
  return out;
}

function buildRegionFromComponent(
  comp: { pixels: number[]; area: number; cx: number; cy: number; minX: number; minY: number; maxX: number; maxY: number },
  mask: Uint8Array, w: number, h: number, kind: Region['kind'], id: string,
): Region {
  const compMask = new Uint8Array(w * h);
  for (const p of comp.pixels) compMask[p] = 1;
  const loops = traceOuterLoops(compMask, w, h, 2.0);
  let contour: number[] = [];
  if (loops.length > 0) contour = loops[0][0];
  if (contour.length < 6) {
    // 兜底:用 bbox 矩形
    contour = [comp.minX, comp.minY, comp.maxX + 1, comp.minY, comp.maxX + 1, comp.maxY + 1, comp.minX, comp.maxY + 1];
  }
  return {
    id, kind, source: 'auto',
    areaPx: comp.area,
    areaMm2: comp.area * DEFAULT_MM_PER_PX * DEFAULT_MM_PER_PX,
    cx: comp.cx, cy: comp.cy,
    bbox: { x: comp.minX, y: comp.minY, w: comp.maxX - comp.minX + 1, h: comp.maxY - comp.minY + 1 },
    zone: zoneName(comp.cx, comp.cy, w, h),
    contour,
  };
}

export interface SegmentOutput extends SegResult {
  /** 供调用方计算指标的原始预测 mask(= retouchMask) */
}

/** 主分割入口 */
export function segmentFluorescence(
  uvAligned: { width: number; height: number; data: Uint8ClampedArray | Uint8Array },
  params: SegParams,
): SegResult {
  const w = uvAligned.width, h = uvAligned.height, n = w * h;
  const hsv = computeHSV(uvAligned);

  // k-means 聚类(自适应依据)
  const k = clamp(Math.round(params.kClusters), 3, 8);
  const centers = kmeansFeatures(hsv, k);
  const clusterInfo: ClusterInfo[] = centers.map((c, i) => {
    const sig = clusterSignature(c);
    return {
      index: i, count: c.count, h: sig.h, s: c.sumS, v: c.sumV,
      assignment: sig.assignment,
    };
  });
  // 每个像素到簇心的最近分配(用于规则漏判时的保守补全)
  const centerFeat = centers.map((c) => c.f);
  const centerAssign = centers.map((c) => clusterSignature(c).assignment);
  const centerStrong = centers.map((c) => {
    const sig = clusterSignature(c);
    const a = sig.assignment;
    return a === 'retouch' ? sig.score.retouch - Math.max(sig.score.fill, sig.score.varnish) :
      a === 'fill' ? sig.score.fill - Math.max(sig.score.retouch, sig.score.varnish) :
        sig.score.varnish - Math.max(sig.score.retouch, sig.score.fill);
  });

  const cls = new Uint8Array(n);
  const retouchRaw = new Uint8Array(n);
  const fillRaw = new Uint8Array(n);
  const varnishRaw = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!hsv.valid[i]) continue; // warp 未覆盖/无数据像素
    const rc = ruleClass(hsv.h[i], hsv.s[i], hsv.v[i], hsv.br[i], params.sensitivity);
    let c = rc;
    if (rc === CLASS_OTHER) {
      // 聚类保守补全:仅当最近簇是强签名的 minority 类
      const f = [Math.sin((hsv.h[i] * Math.PI) / 180), Math.cos((hsv.h[i] * Math.PI) / 180), hsv.s[i], hsv.v[i], hsv.br[i]];
      let bestC = 0, bd = Infinity;
      for (let c2 = 0; c2 < k; c2++) { const d = dist2(f, centerFeat[c2]); if (d < bd) { bd = d; bestC = c2; } }
      const asg = centerAssign[bestC];
      if ((asg === 'retouch' || asg === 'fill') && centerStrong[bestC] > 1.1 && bd < 0.22) {
        c = asg === 'retouch' ? CLASS_RETOUCH : CLASS_FILL;
      } else if (asg === 'varnish' && centerStrong[bestC] > 0.8 && bd < 0.18) {
        c = CLASS_VARNISH;
      }
    }
    cls[i] = c;
    if (c === CLASS_RETOUCH) retouchRaw[i] = 1;
    else if (c === CLASS_FILL) fillRaw[i] = 1;
    else if (c === CLASS_VARNISH) varnishRaw[i] = 1;
  }

  // 形态学清理
  const mr = clamp(Math.round(params.morphRadius), 0, 4);
  let retouchMask = openMask(retouchRaw, w, h, Math.max(1, mr - 1));
  retouchMask = closeMask(retouchMask, w, h, mr + 1);
  retouchMask = fillHoles(retouchMask, w, h);
  let fillMask = openMask(fillRaw, w, h, Math.max(1, mr - 1));
  fillMask = closeMask(fillMask, w, h, mr + 1);
  fillMask = fillHoles(fillMask, w, h);
  // 两类重叠时补笔优先
  for (let i = 0; i < n; i++) if (retouchMask[i]) fillMask[i] = 0;

  // 连通域过滤 + 区域
  const minArea = Math.round(params.minComponentArea);
  const regions: Region[] = [];
  let seq = 0;
  const rComps = connectedComponents(retouchMask, w, h).filter((c) => c.area >= minArea);
  for (const comp of rComps) {
    regions.push(buildRegionFromComponent(comp, retouchMask, w, h, 'retouch', `auto-r-${++seq}`));
  }
  const fComps = connectedComponents(fillMask, w, h).filter((c) => c.area >= minArea);
  for (const comp of fComps) {
    regions.push(buildRegionFromComponent(comp, fillMask, w, h, 'fill', `auto-f-${++seq}`));
  }
  // 区域按面积降序
  regions.sort((a, b) => b.areaPx - a.areaPx);

  // 最终 label / 计数 / varnish mask
  const label = new Uint8Array(n);
  const varnishMask = new Uint8Array(n);
  const counts = { other: 0, varnish: 0, retouch: 0, fill: 0 };
  for (let i = 0; i < n; i++) {
    if (retouchMask[i]) { label[i] = CLASS_RETOUCH; counts.retouch++; }
    else if (fillMask[i]) { label[i] = CLASS_FILL; counts.fill++; }
    else if (varnishRaw[i]) { label[i] = CLASS_VARNISH; varnishMask[i] = 1; counts.varnish++; }
    else { label[i] = CLASS_OTHER; counts.other++; }
  }

  const heat = buildHeat(hsv, w, h);

  return {
    width: w, height: h,
    label, retouchMask, fillMask, varnishMask, heat,
    regions,
    classPixels: counts,
    clusters: clusterInfo,
    params: { ...params },
    createdAt: Date.now(),
  };
}

/** 计算分割结果相对真值的指标(自检/演示用) */
export function evaluateAgainstGT(seg: SegResult, gtRetouch: Uint8Array, gtFill?: Uint8Array): SegResult['metrics'] & { fillIoU?: number } {
  const m = maskIoU(seg.retouchMask, gtRetouch);
  const out: SegResult['metrics'] = { iou: m.iou, precision: m.precision, recall: m.recall, tp: m.tp, fp: m.fp, fn: m.fn };
  if (gtFill) {
    const fm = maskIoU(seg.fillMask, gtFill);
    return { ...out, fillIoU: fm.iou } as SegResult['metrics'] & { fillIoU?: number };
  }
  return out;
}
