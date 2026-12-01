/** 栅格图像处理原语:采样、warp、灰度/边缘、形态学、连通域、轮廓提取 */
import type { Affine, Raster } from './types';
import { invertAffine } from './affine';
import { clamp } from './rng';

export function createRaster(width: number, height: number, channels: 1 | 3 | 4 = 4): Raster {
  const len = width * height * channels;
  const data = channels === 4 ? new Uint8ClampedArray(len) : new Uint8Array(len);
  return { width, height, data, channels };
}

export function cloneRaster(r: Raster): Raster {
  const C = r.channels ?? 4;
  const data = (r.data as Uint8Array).slice() as Uint8ClampedArray | Uint8Array;
  return { width: r.width, height: r.height, data, channels: C };
}

/** 双线性采样 RGBA 栅格;越界返回 edge 钳制 */
export function sampleRGBA(r: Raster, x: number, y: number, out: [number, number, number, number]): void {
  const w = r.width, h = r.height;
  const cx = clamp(x, 0, w - 1.001);
  const cy = clamp(y, 0, h - 1.001);
  const x0 = Math.floor(cx), y0 = Math.floor(cy);
  const fx = cx - x0, fy = cy - y0;
  const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
  const d = r.data;
  const i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
  for (let c = 0; c < 4; c++) {
    const v0 = d[i00 + c] + (d[i10 + c] - d[i00 + c]) * fx;
    const v1 = d[i01 + c] + (d[i11 + c] - d[i01 + c]) * fx;
    out[c] = v0 + (v1 - v0) * fy;
  }
}

/** 双线性采样单通道 Uint8 栅格 */
export function sampleGray(r: { width: number; height: number; data: Uint8Array }, x: number, y: number): number {
  const w = r.width, h = r.height;
  const cx = clamp(x, 0, w - 1.001);
  const cy = clamp(y, 0, h - 1.001);
  const x0 = Math.floor(cx), y0 = Math.floor(cy);
  const fx = cx - x0, fy = cy - y0;
  const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
  const d = r.data;
  const v00 = d[y0 * w + x0], v10 = d[y0 * w + x1];
  const v01 = d[y1 * w + x0], v11 = d[y1 * w + x1];
  const a = v00 + (v10 - v00) * fx;
  const b = v01 + (v11 - v01) * fx;
  return a + (b - a) * fy;
}

/**
 * 把照片按 T(照片像素 -> canonical)warp 到 canonical 画布。
 * 目标像素 c 采样源坐标 T^{-1}·c(双线性)。输出与参考同尺寸。
 */
export function warpRasterToCanonical(src: Raster, T: Affine, outW: number, outH: number): Raster {
  const dst = createRaster(outW, outH, 4);
  const S = invertAffine(T); // canonical -> 照片
  const sd = src.data, dd = dst.data;
  const sw = src.width, sh = src.height;
  const px: [number, number, number, number] = [0, 0, 0, 0];
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const sx = S.a * x + S.c * y + S.e;
      const sy = S.b * x + S.d * y + S.f;
      // 快速越界判断:完全在源外 -> 透明黑
      if (sx < -1 || sy < -1 || sx > sw || sy > sh) {
        const oi = (y * outW + x) * 4;
        dd[oi + 3] = 0;
        continue;
      }
      sampleRGBA(src, sx, sy, px);
      const oi = (y * outW + x) * 4;
      dd[oi] = px[0]; dd[oi + 1] = px[1]; dd[oi + 2] = px[2];
      dd[oi + 3] = px[3] || 255;
      void sd;
    }
  }
  return dst;
}

/**
 * 边缘钳制版 warp:输出画布所有像素均有内容(越界用边缘像素填充,alpha=255)。
 * 用于程序生成「带相机错位的照片」,避免仿射后出现透明条带。
 */
export function warpRasterEdge(src: Raster, T: Affine, outW: number, outH: number): Raster {
  const dst = createRaster(outW, outH, 4);
  const S = invertAffine(T);
  const dd = dst.data;
  const px: [number, number, number, number] = [0, 0, 0, 0];
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const sx = S.a * x + S.c * y + S.e;
      const sy = S.b * x + S.d * y + S.f;
      sampleRGBA(src, sx, sy, px);
      const oi = (y * outW + x) * 4;
      dd[oi] = px[0]; dd[oi + 1] = px[1]; dd[oi + 2] = px[2]; dd[oi + 3] = 255;
    }
  }
  return dst;
}

/** RGBA -> 灰度 Uint8(Rec.601) */
export function toGray(r: Raster): { width: number; height: number; data: Uint8Array } {
  const w = r.width, h = r.height;
  const g = new Uint8Array(w * h);
  const d = r.data;
  const ch = r.channels ?? 4;
  for (let i = 0, p = 0; i < d.length; i += ch, p++) {
    if (ch === 4) {
      g[p] = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
    } else {
      g[p] = d[i];
    }
  }
  return { width: w, height: h, data: g };
}

/** 盒式模糊(可分离,半径 radius 像素,两次迭代近似高斯) */
export function boxBlurGray(src: { width: number; height: number; data: Uint8Array }, radius: number): Uint8Array {
  if (radius <= 0) return src.data.slice();
  const w = src.width, h = src.height;
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  const k = radius * 2 + 1;
  // 水平
  for (let y = 0; y < h; y++) {
    let sum = 0;
    const row = y * w;
    for (let x = -radius; x <= radius; x++) sum += src.data[row + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = Math.round(sum / k);
      const xOut = clamp(x - radius, 0, w - 1);
      const xIn = clamp(x + radius + 1, 0, w - 1);
      sum += src.data[row + xIn] - src.data[row + xOut];
    }
  }
  // 垂直
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) sum += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = Math.round(sum / k);
      const yOut = clamp(y - radius, 0, h - 1);
      const yIn = clamp(y + radius + 1, 0, h - 1);
      sum += tmp[yIn * w + x] - tmp[yOut * w + x];
    }
  }
  return out;
}

/** Sobel 边缘强度图,输出归一化到 0..255(按 98 分位缩放) */
export function sobelEdges(gray: { width: number; height: number; data: Uint8Array }): Uint8Array {
  const w = gray.width, h = gray.height, d = gray.data;
  const mag = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx =
        -d[i - w - 1] + d[i - w + 1] - 2 * d[i - 1] + 2 * d[i + 1] - d[i + w - 1] + d[i + w + 1];
      const gy =
        -d[i - w - 1] - 2 * d[i - w] - d[i - w + 1] + d[i + w - 1] + 2 * d[i + w] + d[i + w + 1];
      mag[i] = Math.hypot(gx, gy);
    }
  }
  const sorted = Array.from(mag).sort((a, b) => a - b);
  const p98 = sorted[Math.floor(sorted.length * 0.98)] || 1;
  const scale = 255 / Math.max(1, p98 * 1.1);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < mag.length; i++) out[i] = clamp(Math.round(mag[i] * scale), 0, 255);
  return out;
}

/** 最近邻下采样(金字塔用),返回新灰度 */
export function downsampleGray(src: { width: number; height: number; data: Uint8Array }, scale: number): { width: number; height: number; data: Uint8Array } {
  const nw = Math.max(8, Math.round(src.width * scale));
  const nh = Math.max(8, Math.round(src.height * scale));
  const out = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const sy = Math.min(src.height - 1, Math.floor(y / scale));
    for (let x = 0; x < nw; x++) {
      const sx = Math.min(src.width - 1, Math.floor(x / scale));
      out[y * nw + x] = src.data[sy * src.width + sx];
    }
  }
  return { width: nw, height: nh, data: out };
}

/** 二值 mask 形态学膨胀(半径 r,方形核) */
export function dilateMask(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return mask.slice();
  let cur = mask;
  for (let iter = 0; iter < r; iter++) {
    const next = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (cur[i]) { next[i] = 1; continue; }
        let hit = 0;
        for (let dy = -1; dy <= 1 && !hit; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            if (cur[yy * w + xx]) { hit = 1; break; }
          }
        }
        next[i] = hit;
      }
    }
    cur = next;
  }
  return cur;
}

/** 二值 mask 腐蚀(半径 r) */
export function erodeMask(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return mask.slice();
  let cur = mask;
  for (let iter = 0; iter < r; iter++) {
    const next = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (!cur[i]) continue;
        let keep = 1;
        for (let dy = -1; dy <= 1 && keep; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) { keep = 0; break; }
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w || !cur[yy * w + xx]) { keep = 0; break; }
          }
        }
        next[i] = keep;
      }
    }
    cur = next;
  }
  return cur;
}

/** 开运算(先腐蚀后膨胀)去椒盐 */
export function openMask(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  return dilateMask(erodeMask(mask, w, h, r), w, h, r);
}

/** 闭运算(先膨胀后腐蚀)补孔洞/连接笔痕 */
export function closeMask(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  return erodeMask(dilateMask(mask, w, h, r), w, h, r);
}

/** 填充 mask 内部孔洞(背景洪水填充后取反) */
export function fillHoles(mask: Uint8Array, w: number, h: number): Uint8Array {
  const bg = new Uint8Array(w * h);
  const stack: number[] = [];
  const push = (x: number, y: number): void => {
    const i = y * w + x;
    if (bg[i] || mask[i]) return;
    bg[i] = 1; stack.push(i);
  };
  for (let x = 0; x < w; x++) { push(x, 0); push(x, h - 1); }
  for (let y = 0; y < h; y++) { push(0, y); push(w - 1, y); }
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % w, y = (i / w) | 0;
    if (x > 0) { const j = i - 1; if (!bg[j] && !mask[j]) { bg[j] = 1; stack.push(j); } }
    if (x < w - 1) { const j = i + 1; if (!bg[j] && !mask[j]) { bg[j] = 1; stack.push(j); } }
    if (y > 0) { const j = i - w; if (!bg[j] && !mask[j]) { bg[j] = 1; stack.push(j); } }
    if (y < h - 1) { const j = i + w; if (!bg[j] && !mask[j]) { bg[j] = 1; stack.push(j); } }
  }
  const out = mask.slice();
  for (let i = 0; i < out.length; i++) if (!mask[i] && !bg[i]) out[i] = 1;
  return out;
}

export interface Component {
  id: number;
  pixels: number[]; // 像素索引
  area: number;
  cx: number; cy: number;
  minX: number; minY: number; maxX: number; maxY: number;
}

/** 8 连通域标记(迭代栈,避免递归溢出) */
export function connectedComponents(mask: Uint8Array, w: number, h: number): Component[] {
  const labels = new Int32Array(w * h);
  const comps: Component[] = [];
  const stack: number[] = [];
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || labels[i]) continue;
    const id = comps.length + 1;
    const comp: Component = { id, pixels: [], area: 0, cx: 0, cy: 0, minX: w, minY: h, maxX: 0, maxY: 0 };
    labels[i] = id;
    stack.push(i);
    while (stack.length) {
      const p = stack.pop()!;
      comp.pixels.push(p);
      comp.area++;
      const x = p % w, y = (p / w) | 0;
      comp.cx += x; comp.cy += y;
      if (x < comp.minX) comp.minX = x;
      if (x > comp.maxX) comp.maxX = x;
      if (y < comp.minY) comp.minY = y;
      if (y > comp.maxY) comp.maxY = y;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const q = yy * w + xx;
          if (mask[q] && !labels[q]) { labels[q] = id; stack.push(q); }
        }
      }
    }
    comp.cx /= comp.area; comp.cy /= comp.area;
    comps.push(comp);
  }
  return comps;
}

/** Marching squares 提取单个二值 mask 的外轮廓,返回扁平 [x,y,...](像素中心坐标) */
export function extractContour(mask: Uint8Array, w: number, h: number, componentOnly?: Set<number>): number[] {
  // 简化实现:对每个 2x2 单元按 marching squares 找边交点,串成环
  // 为稳健与简洁,采用「边界像素 + Douglas-Peucker 简化」路线:
  const boundary: number[] = [];
  const inComp = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    const i = y * w + x;
    if (!mask[i]) return false;
    if (componentOnly) {
      // componentOnly 存像素索引集合
      return componentOnly.has(i);
    }
    return true;
  };
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      if (!inComp(x, y)) continue;
      // 若四邻有背景则该像素是边界点
      if (!inComp(x - 1, y) || !inComp(x + 1, y) || !inComp(x, y - 1) || !inComp(x, y + 1)) {
        boundary.push(x + 0.5, y + 0.5);
      }
    }
  }
  if (boundary.length < 8) return boundary;
  // 边界点按扫描顺序收集已大致沿行;用 DP 简化(对带状边界点序列足够)
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < boundary.length; i += 2) pts.push([boundary[i], boundary[i + 1]]);
  const simplified = douglasPeucker(pts, 2.2);
  const out: number[] = [];
  for (const [x, y] of simplified) out.push(Math.round(x * 2) / 2, Math.round(y * 2) / 2);
  return out;
}

/**
 * 边界边链追踪:把 mask 前景像素方格与背景之间的单位边链成闭合环。
 * 返回若干环,每环为扁平角点坐标 [x0,y0,x1,y1,...](坐标为像素方格角点系,
 * 像素 (x,y) 占据 [x,x+1]×[y,y+1])。
 */
export function traceOuterLoops(mask: Uint8Array, w: number, h: number, simplifyEps = 1.8): number[][][] {
  type Pt = [number, number];
  interface Edge { a: Pt; b: Pt; used: boolean }
  const edges: Edge[] = [];
  const incident = new Map<string, number[]>();
  const key = (x: number, y: number): string => `${x},${y}`;
  const addEdge = (ax: number, ay: number, bx: number, by: number): void => {
    const idx = edges.length;
    edges.push({ a: [ax, ay], b: [bx, by], used: false });
    for (const [px, py] of [[ax, ay], [bx, by]] as Pt[]) {
      const k = key(px, py);
      let arr = incident.get(k);
      if (!arr) { arr = []; incident.set(k, arr); }
      arr.push(idx);
    }
  };
  const fg = (x: number, y: number): boolean => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x] === 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (!fg(x, y - 1)) addEdge(x, y, x + 1, y);
      if (!fg(x, y + 1)) addEdge(x, y + 1, x + 1, y + 1);
      if (!fg(x - 1, y)) addEdge(x, y, x, y + 1);
      if (!fg(x + 1, y)) addEdge(x + 1, y, x + 1, y + 1);
    }
  }
  const loops: number[][][] = [];
  for (let i = 0; i < edges.length; i++) {
    if (edges[i].used) continue;
    const startPt: Pt = edges[i].a;
    let curPt: Pt = edges[i].a;
    let curEdge = i;
    const pts: Pt[] = [];
    let guard = 0;
    while (curEdge >= 0 && guard++ < edges.length * 2 + 16) {
      const e = edges[curEdge];
      e.used = true;
      const nextPt: Pt = e.a[0] === curPt[0] && e.a[1] === curPt[1] ? e.b : e.a;
      pts.push(nextPt);
      curPt = nextPt;
      if (curPt[0] === startPt[0] && curPt[1] === startPt[1]) break;
      const cands = incident.get(key(curPt[0], curPt[1])) ?? [];
      let nextEdge = -1;
      for (const ci of cands) if (!edges[ci].used) { nextEdge = ci; break; }
      curEdge = nextEdge;
    }
    if (pts.length >= 4) {
      const simp = douglasPeucker(pts, simplifyEps);
      const flat: number[] = [];
      for (const [x, y] of simp) flat.push(x, y);
      loops.push([flat]);
    }
  }
  return loops;
}

/** Douglas–Peucker 折线简化 */
export function douglasPeucker(points: Array<[number, number]>, epsilon: number): Array<[number, number]> {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = 1; keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop()!;
    let maxDist = 0, index = -1;
    const [x1, y1] = points[first], [x2, y2] = points[last];
    const dx = x2 - x1, dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    for (let i = first + 1; i < last; i++) {
      const [px, py] = points[i];
      let dist: number;
      if (lenSq === 0) dist = Math.hypot(px - x1, py - y1);
      else {
        const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
        dist = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
      }
      if (dist > maxDist) { maxDist = dist; index = i; }
    }
    if (maxDist > epsilon && index > 0) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }
  const out: Array<[number, number]> = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
  return out;
}

/** 九宫格位置名称 */
export function zoneName(cx: number, cy: number, w: number, h: number): string {
  const col = cx < w / 3 ? 0 : cx < (2 * w) / 3 ? 1 : 2;
  const row = cy < h / 3 ? 0 : cy < (2 * h) / 3 ? 1 : 2;
  const rows = ['上', '中', '下'];
  const cols = ['左', '中', '右'];
  if (row === 1 && col === 1) return '中心';
  return `${rows[row]}${cols[col]}`;
}

/** 两个二值 mask 的 IoU / 精确率 / 召回率 */
export function maskIoU(pred: Uint8Array, gt: Uint8Array): { iou: number; precision: number; recall: number; tp: number; fp: number; fn: number } {
  let tp = 0, fp = 0, fn = 0;
  for (let i = 0; i < pred.length; i++) {
    const p = pred[i] ? 1 : 0, g = gt[i] ? 1 : 0;
    if (p && g) tp++;
    else if (p && !g) fp++;
    else if (!p && g) fn++;
  }
  const union = tp + fp + fn;
  return {
    iou: union === 0 ? 1 : tp / union,
    precision: tp + fp === 0 ? 1 : tp / (tp + fp),
    recall: tp + fn === 0 ? 1 : tp / (tp + fn),
    tp, fp, fn,
  };
}
