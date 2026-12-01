/**
 * 程序生成的材质纹理:画布经纬织纹、油画龟裂网络、老清漆厚度/泛黄场。
 * 全部为确定性函数(种子驱动),放大后可见真实频率的细节。
 */
import { mulberry32, ValueNoise2D, clamp, smoothstep } from '../rng';

/** 画布经纬织纹:返回亮度乘子 ~0.93..1.07,周期约 4px(放大 4 倍后线程清晰可见) */
export class WeaveTexture {
  private threadVarX: Float32Array;
  private threadVarY: Float32Array;
  readonly period = 4;
  constructor(seed: number, w: number, h: number) {
    const rnd = mulberry32(seed ^ 0x57454156);
    this.threadVarX = new Float32Array(Math.ceil(w / this.period) + 2);
    this.threadVarY = new Float32Array(Math.ceil(h / this.period) + 2);
    for (let i = 0; i < this.threadVarX.length; i++) this.threadVarX[i] = (rnd() - 0.5) * 0.06;
    for (let i = 0; i < this.threadVarY.length; i++) this.threadVarY[i] = (rnd() - 0.5) * 0.06;
  }
  shade(x: number, y: number): number {
    const p = this.period;
    const fx = (x % p) / p;
    const fy = (y % p) / p;
    const wx = Math.cos((fx - 0.5) * Math.PI); // 经纱凸起剖面
    const wy = Math.cos((fy - 0.5) * Math.PI); // 纬纱凸起剖面
    const cell = ((Math.floor(x / p) + Math.floor(y / p)) & 1);
    // 一上一下的交织关系
    const h = cell ? 0.68 * wx + 0.32 * wy : 0.32 * wx + 0.68 * wy;
    const tx = this.threadVarX[Math.floor(x / p) % this.threadVarX.length];
    const ty = this.threadVarY[Math.floor(y / p) % this.threadVarY.length];
    return 0.955 + 0.075 * h + (tx + ty) * 0.5;
  }
}

export interface CrackSegment { x0: number; y0: number; x1: number; y1: number; w: number; a: number }

export interface CrackField {
  /** 龟裂覆盖强度 0..1(深色裂纹核心) */
  alpha: Float32Array;
  segments: CrackSegment[];
}

/** 生成龟裂纹网络:主裂纹随机游走 + 分支 + 细密网状细纹 */
export function generateCracks(seed: number, w: number, h: number): CrackField {
  const rnd = mulberry32(seed ^ 0x4352414b);
  const segments: CrackSegment[] = [];

  const grow = (x: number, y: number, ang: number, steps: number, width: number, depth: number): void => {
    let cx = x, cy = y, a = ang;
    for (let i = 0; i < steps; i++) {
      const stepLen = 6 + rnd() * 11;
      a += (rnd() - 0.5) * 0.7;
      const nx = cx + Math.cos(a) * stepLen;
      const ny = cy + Math.sin(a) * stepLen;
      if (nx < -10 || ny < -10 || nx > w + 10 || ny > h + 10) break;
      segments.push({ x0: cx, y0: cy, x1: nx, y1: ny, w: width * (0.75 + rnd() * 0.5), a: 0.5 + rnd() * 0.35 });
      // 分支
      if (depth < 2 && rnd() < 0.16) {
        grow(nx, ny, a + (rnd() < 0.5 ? -1 : 1) * (0.5 + rnd() * 0.9), 4 + Math.floor(rnd() * 7), width * 0.6, depth + 1);
      }
      cx = nx; cy = ny;
    }
  };

  // 主裂纹
  for (let i = 0; i < 26; i++) {
    const edgeBias = rnd();
    let sx: number, sy: number;
    if (edgeBias < 0.4) {
      // 从边缘开始的裂纹
      const edge = Math.floor(rnd() * 4);
      if (edge === 0) { sx = rnd() * w; sy = -4; }
      else if (edge === 1) { sx = w + 4; sy = rnd() * h; }
      else if (edge === 2) { sx = rnd() * w; sy = h + 4; }
      else { sx = -4; sy = rnd() * h; }
    } else {
      sx = rnd() * w; sy = rnd() * h;
    }
    grow(sx, sy, rnd() * Math.PI * 2, 12 + Math.floor(rnd() * 22), 0.9 + rnd() * 0.9, 0);
  }
  // 细密网状细纹(龟裂缝网的基底)
  for (let i = 0; i < 90; i++) {
    const x = rnd() * w, y = rnd() * h;
    const a = rnd() * Math.PI * 2;
    const len = 5 + rnd() * 16;
    segments.push({
      x0: x, y0: y,
      x1: x + Math.cos(a) * len, y1: y + Math.sin(a) * len,
      w: 0.45 + rnd() * 0.5, a: 0.25 + rnd() * 0.3,
    });
  }

  // 栅格化到 Float alpha(带抗锯齿覆盖)
  const alpha = new Float32Array(w * h);
  const stamp = (seg: CrackSegment): void => {
    const r = seg.w / 2;
    const minX = Math.max(0, Math.floor(Math.min(seg.x0, seg.x1) - r - 1));
    const maxX = Math.min(w - 1, Math.ceil(Math.max(seg.x0, seg.x1) + r + 1));
    const minY = Math.max(0, Math.floor(Math.min(seg.y0, seg.y1) - r - 1));
    const maxY = Math.min(h - 1, Math.ceil(Math.max(seg.y0, seg.y1) + r + 1));
    const dx = seg.x1 - seg.x0, dy = seg.y1 - seg.y0;
    const lenSq = dx * dx + dy * dy || 1;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5, py = y + 0.5;
        let t = ((px - seg.x0) * dx + (py - seg.y0) * dy) / lenSq;
        t = clamp(t, 0, 1);
        const dist = Math.hypot(px - (seg.x0 + t * dx), py - (seg.y0 + t * dy));
        if (dist > r + 0.6) continue;
        const cov = clamp(r + 0.55 - dist, 0, 1) * seg.a;
        const idx = y * w + x;
        if (cov > alpha[idx]) alpha[idx] = cov;
      }
    }
  };
  for (const s of segments) stamp(s);
  return { alpha, segments };
}

export interface VarnishField {
  /** 清漆厚度 0..1 */
  thickness: Float32Array;
  /** 泛黄程度真值 0..1(与 UV 荧光强度对应) */
  yellowing: Float32Array;
}

/** 老清漆厚度场:大尺度斑驳 + 局部积漆 + 边缘堆积 + 刷痕条纹 */
export function buildVarnishField(seed: number, w: number, h: number): VarnishField {
  const noise = new ValueNoise2D(seed ^ 0x5641524e);
  const rnd = mulberry32(seed ^ 0x59454c4c);
  const thickness = new Float32Array(w * h);
  // 积漆池(局部厚涂)
  const pools: Array<{ x: number; y: number; r: number; amp: number }> = [];
  for (let i = 0; i < 7; i++) pools.push({ x: rnd() * w, y: rnd() * h, r: 60 + rnd() * 150, amp: 0.18 + rnd() * 0.22 });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const broad = noise.fbm(x / 210, y / 210, 4); // 0..1 大斑驳
      const mid = noise.fbm(x / 46 + 11.3, y / 46 + 7.7, 3);
      // 竖向刷痕
      const streak = noise.fbm(x / 26 + 3.1, y / 260, 2) - 0.5;
      // 边缘堆积
      const dEdge = Math.min(x, w - 1 - x, y, h - 1 - y);
      const edge = 0.16 * (1 - smoothstep(0, 70, dEdge));
      let pool = 0;
      for (const p of pools) {
        const d = Math.hypot(x - p.x, y - p.y) / p.r;
        if (d < 1) pool += p.amp * (1 - d * d);
      }
      const t = clamp(0.34 + 0.42 * broad + 0.16 * mid + 0.10 * streak + edge + pool, 0.18, 1);
      thickness[y * w + x] = t;
    }
  }
  const yellowing = new Float32Array(w * h);
  for (let i = 0; i < thickness.length; i++) {
    // 氧化泛黄与厚度、年代(全局老化系数)正相关
    yellowing[i] = clamp(thickness[i] * 0.92 + 0.06 + (rnd() - 0.5) * 0.02, 0.15, 1);
  }
  return { thickness, yellowing };
}
