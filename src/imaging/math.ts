/**
 * 成像算法共用数学工具:确定性随机数、颜色空间、FFT、形态学、连通域与轮廓追踪
 * 全部为纯函数 / 无 DOM 依赖,可同时在 Worker 与 Node 测试中运行。
 */

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

export const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

export const clamp255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v | 0);

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** 确定性 PRNG(mulberry32),保证测试样本与真值可复现 */
export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** [0, 1) */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** [lo, hi) */
  range(lo: number, hi: number): number {
    return lo + this.next() * (hi - lo);
  }

  int(lo: number, hi: number): number {
    return Math.floor(this.range(lo, hi));
  }

  /** 高斯近似(Box-Muller) */
  gaussian(mean = 0, sd = 1): number {
    const u = Math.max(1e-9, this.next());
    const v = this.next();
    return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
}

/** 可种子化的二维值噪声,用于清漆厚度、颜料肌理等随机场 */
export class ValueNoise2D {
  private perm: Uint8Array;

  constructor(seed: number) {
    const rng = new Rng(seed);
    const p = new Uint8Array(512);
    const base = new Uint8Array(256);
    for (let i = 0; i < 256; i++) base[i] = i;
    for (let i = 255; i > 0; i--) {
      const j = rng.int(0, i + 1);
      const tmp = base[i];
      base[i] = base[j];
      base[j] = tmp;
    }
    for (let i = 0; i < 512; i++) p[i] = base[i & 255];
    this.perm = p;
  }

  private gradHash(ix: number, iy: number): number {
    const p = this.perm;
    return p[(p[ix & 255] + iy) & 255] / 255;
  }

  private static smooth(t: number): number {
    return t * t * (3 - 2 * t);
  }

  /** 返回 0..1 的平滑噪声 */
  sample(x: number, y: number): number {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = ValueNoise2D.smooth(x - ix);
    const fy = ValueNoise2D.smooth(y - iy);
    const v00 = this.gradHash(ix, iy);
    const v10 = this.gradHash(ix + 1, iy);
    const v01 = this.gradHash(ix, iy + 1);
    const v11 = this.gradHash(ix + 1, iy + 1);
    const top = lerp(v00, v10, fx);
    const bot = lerp(v01, v11, fx);
    return lerp(top, bot, fy);
  }

  /** 分形叠加 */
  fbm(x: number, y: number, octaves = 4, lacunarity = 2, gain = 0.5): number {
    let amp = 1;
    let freq = 1;
    let sum = 0;
    let norm = 0;
    for (let o = 0; o < octaves; o++) {
      sum += amp * this.sample(x * freq, y * freq);
      norm += amp;
      amp *= gain;
      freq *= lacunarity;
    }
    return sum / norm;
  }
}

// ---------------------------------------------------------------------------
// 颜色空间
// ---------------------------------------------------------------------------

export interface HSV {
  h: number; // 0..360
  s: number; // 0..1
  v: number; // 0..1
}

export function rgbToHsv(r: number, g: number, b: number): HSV {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = 60 * (((gn - bn) / d) % 6);
    else if (max === gn) h = 60 * ((bn - rn) / d + 2);
    else h = 60 * ((rn - gn) / d + 4);
  }
  if (h < 0) h += 360;
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max };
}

export function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const c = v * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = v - c;
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

// ---------------------------------------------------------------------------
// FFT(radix-2 迭代 Cooley–Tukey,Float64 精度,保证相位相关亚像素精度)
// ---------------------------------------------------------------------------

export class FFT {
  readonly size: number;
  private readonly bits: number;
  private readonly rev: Int32Array;
  private readonly cosT: Float64Array;
  private readonly sinT: Float64Array;

  constructor(size: number) {
    if ((size & (size - 1)) !== 0 || size < 2) {
      throw new Error('FFT 尺寸必须是 2 的幂');
    }
    this.size = size;
    let bits = 0;
    while ((1 << bits) < size) bits++;
    this.bits = bits;
    const rev = new Int32Array(size);
    for (let i = 0; i < size; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      rev[i] = r;
    }
    this.rev = rev;
    const cosT = new Float64Array(size / 2);
    const sinT = new Float64Array(size / 2);
    for (let k = 0; k < size / 2; k++) {
      cosT[k] = Math.cos((-2 * Math.PI * k) / size);
      sinT[k] = Math.sin((-2 * Math.PI * k) / size);
    }
    this.cosT = cosT;
    this.sinT = sinT;
  }

  /** 原地一维 FFT,inverse=true 时为逆变换 */
  fft1d(re: Float64Array, im: Float64Array, inverse = false): void {
    const n = this.size;
    const { rev, cosT, sinT } = this;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        let k = 0;
        for (let j = i; j < i + half; j++) {
          const c = cosT[k * step];
          const s = sinT[k * step] * (inverse ? -1 : 1);
          const ar = re[j + half];
          const ai = im[j + half];
          const tr = ar * c - ai * s;
          const ti = ar * s + ai * c;
          re[j + half] = re[j] - tr;
          im[j + half] = im[j] - ti;
          re[j] += tr;
          im[j] += ti;
          k++;
        }
      }
    }
    if (inverse) {
      for (let i = 0; i < n; i++) {
        re[i] /= n;
        im[i] /= n;
      }
    }
  }
}

/** 二维 FFT,输入/输出为紧凑复数数组(每像素 2 个 Float64) */
export function fft2d(
  re: Float64Array,
  im: Float64Array,
  w: number,
  h: number,
  inverse = false,
): void {
  const fftW = new FFT(w);
  const fftH = new FFT(h);
  const rowRe = new Float64Array(w);
  const rowIm = new Float64Array(w);
  // 行变换
  for (let y = 0; y < h; y++) {
    const off = y * w;
    for (let x = 0; x < w; x++) {
      rowRe[x] = re[off + x];
      rowIm[x] = im[off + x];
    }
    fftW.fft1d(rowRe, rowIm, inverse);
    for (let x = 0; x < w; x++) {
      re[off + x] = rowRe[x];
      im[off + x] = rowIm[x];
    }
  }
  const colRe = new Float64Array(h);
  const colIm = new Float64Array(h);
  // 列变换
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      colRe[y] = re[y * w + x];
      colIm[y] = im[y * w + x];
    }
    fftH.fft1d(colRe, colIm, inverse);
    for (let y = 0; y < h; y++) {
      re[y * w + x] = colRe[y];
      im[y * w + x] = colIm[y];
    }
  }
}

// ---------------------------------------------------------------------------
// 滤波
// ---------------------------------------------------------------------------

/** 可分离盒式模糊(半径 r),O(n) */
export function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  if (r <= 0) return src.slice();
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const win = 2 * r + 1;
  // 水平
  for (let y = 0; y < h; y++) {
    const off = y * w;
    let sum = 0;
    for (let x = -r; x <= r; x++) sum += src[off + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[off + x] = sum / win;
      const xAdd = Math.min(x + r + 1, w - 1);
      const xSub = Math.max(x - r, 0);
      sum += src[off + xAdd] - src[off + xSub];
    }
  }
  // 垂直
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -r; y <= r; y++) sum += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / win;
      const yAdd = Math.min(y + r + 1, h - 1);
      const ySub = Math.max(y - r, 0);
      sum += tmp[yAdd * w + x] - tmp[ySub * w + x];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 二值形态学(方形结构元,基于行列极值的 O(n) 实现)
// ---------------------------------------------------------------------------

function morphPass(
  mask: Uint8Array,
  w: number,
  h: number,
  r: number,
  dilate: boolean,
): Uint8Array {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  // 水平滑动窗口
  for (let y = 0; y < h; y++) {
    const off = y * w;
    let count = 0;
    for (let x = -r; x <= r; x++) if (mask[off + clamp(x, 0, w - 1)]) count++;
    for (let x = 0; x < w; x++) {
      const hit = dilate ? count > 0 : count === 2 * r + 1;
      tmp[off + x] = hit ? 1 : 0;
      const xAdd = Math.min(x + r + 1, w - 1);
      const xSub = Math.max(x - r, 0);
      count += (mask[off + xAdd] ? 1 : 0) - (mask[off + xSub] ? 1 : 0);
    }
  }
  // 垂直
  for (let x = 0; x < w; x++) {
    let count = 0;
    for (let y = -r; y <= r; y++) if (tmp[clamp(y, 0, h - 1) * w + x]) count++;
    for (let y = 0; y < h; y++) {
      const hit = dilate ? count > 0 : count === 2 * r + 1;
      out[y * w + x] = hit ? 1 : 0;
      const yAdd = Math.min(y + r + 1, h - 1);
      const ySub = Math.max(y - r, 0);
      count += (tmp[yAdd * w + x] ? 1 : 0) - (tmp[ySub * w + x] ? 1 : 0);
    }
  }
  return out;
}

export function dilate(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  return morphPass(mask, w, h, r, true);
}

export function erode(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  return morphPass(mask, w, h, r, false);
}

export function openMask(
  mask: Uint8Array,
  w: number,
  h: number,
  r: number,
): Uint8Array {
  return dilate(erode(mask, w, h, r), w, h, r);
}

export function closeMask(
  mask: Uint8Array,
  w: number,
  h: number,
  r: number,
): Uint8Array {
  return erode(dilate(mask, w, h, r), w, h, r);
}

// ---------------------------------------------------------------------------
// 连通域(8 邻接,并查集)+ Moore 边界追踪 + Douglas–Peucker 简化
// ---------------------------------------------------------------------------

export interface Component {
  id: number;
  pixels: Int32Array;
  area: number;
  cx: number;
  cy: number;
  boundary: number[]; // 像素索引,有序闭合轮廓
}

class UnionFind {
  parent: Int32Array;

  constructor(n: number) {
    this.parent = new Int32Array(n);
    for (let i = 0; i < n; i++) this.parent[i] = i;
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) root = this.parent[root];
    while (this.parent[x] !== x) {
      const next = this.parent[x];
      this.parent[x] = root;
      x = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

const MOORE_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
];

/**
 * 对二值掩膜做连通域分析并追踪外轮廓。
 * @param minArea 小于该面积的组件将被丢弃(返回前过滤)
 */
export function connectedComponents(
  mask: Uint8Array,
  w: number,
  h: number,
  minArea = 16,
): Component[] {
  const n = w * h;
  const labels = new Int32Array(n);
  const uf = new UnionFind(n + 1);
  let nextLabel = 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      // 已扫描的 4 个 8 邻接邻居
      const neighbors: number[] = [];
      if (x > 0 && labels[i - 1]) neighbors.push(labels[i - 1]);
      if (y > 0 && labels[i - w]) neighbors.push(labels[i - w]);
      if (x > 0 && y > 0 && labels[i - w - 1]) neighbors.push(labels[i - w - 1]);
      if (x < w - 1 && y > 0 && labels[i - w + 1])
        neighbors.push(labels[i - w + 1]);
      if (neighbors.length === 0) {
        labels[i] = nextLabel++;
      } else {
        let min = neighbors[0];
        for (const lab of neighbors) if (lab < min) min = lab;
        labels[i] = min;
        for (const lab of neighbors) uf.union(min, lab);
      }
    }
  }
  // 汇总
  const rootMap = new Map<number, number>();
  const comps = new Map<number, { idx: number[]; sx: number; sy: number }>();
  for (let i = 0; i < n; i++) {
    if (!labels[i]) continue;
    const root = uf.find(labels[i]);
    let cid = rootMap.get(root);
    if (cid === undefined) {
      cid = rootMap.size;
      rootMap.set(root, cid);
      comps.set(cid, { idx: [], sx: 0, sy: 0 });
    }
    const c = comps.get(cid)!;
    c.idx.push(i);
    c.sx += i % w;
    c.sy += Math.floor(i / w);
  }
  const result: Component[] = [];
  for (const [cid, c] of comps) {
    if (c.idx.length < minArea) continue;
    const memberSet = new Set(c.idx);
    // 找最左上的起点
    let start = c.idx[0];
    for (const i of c.idx) if (i < start) start = i;
    const boundary = traceBoundary(memberSet, start, w, h);
    result.push({
      id: cid,
      pixels: Int32Array.from(c.idx),
      area: c.idx.length,
      cx: c.sx / c.idx.length,
      cy: c.sy / c.idx.length,
      boundary,
    });
  }
  result.sort((a, b) => b.area - a.area);
  return result;
}

function traceBoundary(
  member: Set<number>,
  start: number,
  w: number,
  h: number,
): number[] {
  const boundary: number[] = [start];
  let p = start;
  // 起点为最左像素,西侧为背景 → 初始回溯方向 = 西(4)
  let backDir = 4;
  const startBack = backDir;
  const isMember = (idx: number, x: number, y: number) =>
    x >= 0 && y >= 0 && x < w && y < h && member.has(idx);
  // 安全上限,防止异常输入死循环
  const maxSteps = member.size * 4 + 8;
  let steps = 0;
  while (steps++ < maxSteps) {
    let found = -1;
    let nextIdx = -1;
    const px = p % w;
    const py = (p / w) | 0;
    for (let k = 1; k <= 8; k++) {
      const dir = (backDir + k) % 8;
      const [dx, dy] = MOORE_DIRS[dir];
      const nx = px + dx;
      const ny = py + dy;
      const ni = ny * w + nx;
      if (isMember(ni, nx, ny)) {
        found = dir;
        nextIdx = ni;
        break;
      }
    }
    if (found === -1) break; // 孤立点
    backDir = (found + 4) % 8;
    p = nextIdx;
    if (p === start && backDir === startBack) break;
    boundary.push(p);
  }
  return boundary;
}

/** Ramer–Douglas–Peucker 折线简化,输入/输出为 [x0,y0,...] 扁平数组 */
export function simplifyPolygon(points: number[], epsilon: number): number[] {
  if (points.length <= 6) return points.slice();
  const keep = new Uint8Array(points.length / 2);
  keep[0] = 1;
  keep[keep.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, keep.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop()!;
    let maxD = 0;
    let index = -1;
    const ax = points[first * 2];
    const ay = points[first * 2 + 1];
    const bx = points[last * 2];
    const by = points[last * 2 + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-9;
    for (let i = first + 1; i < last; i++) {
      const px = points[i * 2];
      const py = points[i * 2 + 1];
      const t = ((px - ax) * dx + (py - ay) * dy) / len2;
      const tc = clamp(t, 0, 1);
      const projX = ax + tc * dx;
      const projY = ay + tc * dy;
      const d = (px - projX) ** 2 + (py - projY) ** 2;
      if (d > maxD) {
        maxD = d;
        index = i;
      }
    }
    if (maxD > epsilon * epsilon && index > 0) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < keep.length; i++) {
    if (keep[i]) out.push(points[i * 2], points[i * 2 + 1]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 图像重采样
// ---------------------------------------------------------------------------

/** 双线性采样单通道浮点图(越界返回 0) */
export function sampleBilinear(
  src: Float32Array | Float64Array,
  w: number,
  h: number,
  x: number,
  y: number,
): number {
  if (x < 0 || y < 0 || x > w - 1 || y > h - 1) return 0;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, w - 1);
  const y1 = Math.min(y0 + 1, h - 1);
  const fx = x - x0;
  const fy = y - y0;
  const v00 = src[y0 * w + x0];
  const v10 = src[y0 * w + x1];
  const v01 = src[y1 * w + x0];
  const v11 = src[y1 * w + x1];
  return (
    v00 * (1 - fx) * (1 - fy) +
    v10 * fx * (1 - fy) +
    v01 * (1 - fx) * fy +
    v11 * fx * fy
  );
}

/** 交集 / 并集(IoU),用于分割精度评估 */
export function maskIoU(a: Uint8Array, b: Uint8Array): number {
  let inter = 0;
  let union = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ? 1 : 0;
    const vb = b[i] ? 1 : 0;
    inter += va & vb;
    union += va | vb;
  }
  return union === 0 ? 0 : inter / union;
}

// ---------------------------------------------------------------------------
// RGBA 图像仿射重采样(放在本文件以避免模块循环依赖)
// ---------------------------------------------------------------------------

export interface AffineLike {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

export interface RGBAImageLike {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

function invertAffineLocal(m: AffineLike): AffineLike {
  const det = m.a * m.d - m.b * m.c;
  const inv = 1 / det;
  const a = m.d * inv;
  const b = -m.b * inv;
  const c = -m.c * inv;
  const d = m.a * inv;
  const tx = -(a * m.tx + c * m.ty);
  const ty = -(b * m.tx + d * m.ty);
  return { a, b, c, d, tx, ty };
}

/**
 * 按 src→ref 仿射变换将 RGBA 源图重采样到同尺寸网格(双线性)。
 * 越界像素用 fill 颜色填充(默认黑),保证画面矩形边界之外是均匀背景,
 * 不破坏 margin 矩形的阶跃结构。
 */
export function warpImageRGBA<T extends RGBAImageLike, A extends AffineLike>(
  img: T,
  transform: A,
  fill: [number, number, number, number] = [0, 0, 0, 255],
): T {
  const { width: w, height: h, data } = img;
  const out = new Uint8ClampedArray(w * h * 4);
  const inv = invertAffineLocal(transform);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = inv.a * x + inv.c * y + inv.tx;
      const sy = inv.b * x + inv.d * y + inv.ty;
      const o = (y * w + x) * 4;
      if (sx < 0 || sy < 0 || sx > w - 1 || sy > h - 1) {
        out[o] = fill[0];
        out[o + 1] = fill[1];
        out[o + 2] = fill[2];
        out[o + 3] = fill[3];
        continue;
      }
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = Math.min(x0 + 1, w - 1);
      const y1 = Math.min(y0 + 1, h - 1);
      const fx = sx - x0;
      const fy = sy - y0;
      for (let c = 0; c < 4; c++) {
        const v00 = data[(y0 * w + x0) * 4 + c];
        const v10 = data[(y0 * w + x1) * 4 + c];
        const v01 = data[(y1 * w + x0) * 4 + c];
        const v11 = data[(y1 * w + x1) * 4 + c];
        out[o + c] =
          v00 * (1 - fx) * (1 - fy) +
          v10 * fx * (1 - fy) +
          v01 * (1 - fx) * fy +
          v11 * fx * fy;
      }
      out[o + 3] = 255;
    }
  }
  return { ...img, data: out };
}
