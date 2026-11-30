/**
 * 清洗模拟 / 补笔去除缺损模拟 / 程序化肌理
 *
 * 物理模型(alpha-over):
 *   观测色 C_obs = α·C_varnish + (1-α)·C_clean
 * 已知清漆色与 α(由黄化热力图标定)即可反演清洗后的颜色:
 *   C_clean = (C_obs − α·C_varnish) / (1−α)
 * 去除比例 removal 对应 α → α·(1−removal),按溶剂/时间推进。
 */

import { Contour, ImageBuffer, SegClass, SolventType, SOLVENT_META } from './types';
import { Rng, ValueNoise2D, clamp, clamp255 } from './math';
import { VARNISH_VIS } from './fluorescence';

export interface CleaningInput {
  vis: ImageBuffer;
  /** 黄化/清漆厚度平面 0..1(分割输出或生成器厚度) */
  yellowing: Float32Array;
  solvent: SolventType;
  minutes: number;
}

/** 溶剂作用 t 分钟后的清漆去除比例 0..1 */
export function removalFraction(solvent: SolventType, minutes: number): number {
  const meta = SOLVENT_META[solvent];
  // 指数趋近型:r = maxStrength · (1 − exp(−k·t)),k 由 ratePerMin 标定
  const k = -Math.log(1 - meta.ratePerMin / meta.maxStrength);
  return clamp(meta.maxStrength * (1 - Math.exp(-k * minutes)), 0, meta.maxStrength);
}

/** 清洗模拟:返回当前溶剂/时间下的可见光外观 */
export function simulateCleaning(input: CleaningInput): {
  image: ImageBuffer;
  removal: number;
} {
  const { vis, yellowing, solvent, minutes } = input;
  const removal = removalFraction(solvent, minutes);
  const { width: w, height: h, data } = vis;
  const out = new Uint8ClampedArray(data.length);
  const [vr, vg, vb] = VARNISH_VIS.color;

  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    const y = clamp(yellowing[i], 0.05, 1);
    const alpha0 =
      VARNISH_VIS.alphaMin +
      (VARNISH_VIS.alphaMax - VARNISH_VIS.alphaMin) * y;
    const alpha = alpha0 * (1 - removal);
    const inv = 1 / Math.max(0.12, 1 - alpha);
    // 反演:先从当前观测(可能已部分清洗)解算 clean,再用残余 α 叠加
    const r0 = data[o];
    const g0 = data[o + 1];
    const b0 = data[o + 2];
    const cleanR = clamp((r0 - alpha * vr) * inv, 0, 255);
    const cleanG = clamp((g0 - alpha * vg) * inv, 0, 255);
    const cleanB = clamp((b0 - alpha * vb) * inv, 0, 255);
    out[o] = clamp255(cleanR * (1 - alpha) + vr * alpha);
    out[o + 1] = clamp255(cleanG * (1 - alpha) + vg * alpha);
    out[o + 2] = clamp255(cleanB * (1 - alpha) + vb * alpha);
    out[o + 3] = data[o + 3];
  }
  return { image: { width: w, height: h, data: out }, removal };
}

export interface DamageInput {
  vis: ImageBuffer;
  /** 补笔轮廓(手工标注或自动分割) */
  retouchContours: Contour[];
  /** 可选:合成数据的真实缺损掩膜 */
  trueDamage?: Uint8Array;
  seed?: number;
}

export interface DamageResult {
  image: ImageBuffer;
  damageMask: Uint8Array;
  /** 缺损面积统计(像素) */
  areaPx: number;
}

/**
 * 补笔去除后底层原作缺损模拟:
 *  - 有真值掩膜时直接使用(合成测试样本)
 *  - 否则在每个补笔轮廓内做侵蚀 + 噪声破碎化,程序生成缺损形状
 * 缺损处显示画布底料 + 经纬纹理 + 不规则边缘。
 */
export function simulateRetouchRemoval(input: DamageInput): DamageResult {
  const { vis, retouchContours, trueDamage, seed } = input;
  const { width: w, height: h, data } = vis;
  const n = w * h;
  const rng = new Rng((seed ?? 777) >>> 0);
  const noise = new ValueNoise2D((seed ?? 777) ^ 0x51f15);
  const damage = trueDamage ? trueDamage.slice() : new Uint8Array(n);

  if (!trueDamage) {
    for (const c of retouchContours) {
      if (c.classId !== SegClass.Retouch) continue;
      // 轮廓质心 + 平均半径,侵蚀到 55–75%
      const inset = 0.3 + rng.next() * 0.2;
      const pts = c.points;
      let minX = w;
      let maxX = 0;
      let minY = h;
      let maxY = 0;
      for (let k = 0; k < pts.length; k += 2) {
        minX = Math.min(minX, pts[k]);
        maxX = Math.max(maxX, pts[k]);
        minY = Math.min(minY, pts[k + 1]);
        maxY = Math.max(maxY, pts[k + 1]);
      }
      for (let y = Math.max(0, minY | 0); y <= Math.min(h - 1, maxY | 0); y++) {
        for (let x = Math.max(0, minX | 0); x <= Math.min(w - 1, maxX | 0); x++) {
          if (!pointInPolygon(x, y, pts)) continue;
          const nx = (x - c.cx) / Math.max(1, (maxX - minX) * 0.5);
          const ny = (y - c.cy) / Math.max(1, (maxY - minY) * 0.5);
          const r = Math.hypot(nx, ny);
          const edgeNoise = noise.fbm(x / 9, y / 9, 3);
          if (r < (1 - inset) + (edgeNoise - 0.5) * 0.35) damage[y * w + x] = 1;
        }
      }
    }
  }

  let areaPx = 0;
  const out = new Uint8ClampedArray(data);
  for (let i = 0; i < n; i++) {
    if (!damage[i]) continue;
    areaPx++;
    const o = i * 4;
    const x = i % w;
    const y = (i / w) | 0;
    // 画布底料 + 经纬 + 颗粒
    const weaveX = Math.sin((2 * Math.PI * x) / 4.2);
    const weaveY = Math.sin((2 * Math.PI * y) / 4.6);
    const grain = noise.sample(x / 2.5, y / 2.5) - 0.5;
    const base = 192 + weaveX * 9 + weaveY * 7 + grain * 16;
    out[o] = clamp255(base + 10);
    out[o + 1] = clamp255(base + 2);
    out[o + 2] = clamp255(base - 14);
    out[o + 3] = 255;
  }
  return { image: { width: w, height: h, data: out }, damageMask: damage, areaPx };
}

/**
 * 程序化肌理增强(放大观察用):
 * 在画布分辨率之上叠加连续定义的经纬织理与龟裂暗线,
 * 放大到任意倍数都有细节,不受原图分辨率限制。
 */
export function proceduralTextureAt(
  x: number,
  y: number,
  zoom: number,
  craquelureMask: Uint8Array | null,
  w: number,
  h: number,
): { weave: number; crack: number } {
  const periodX = Math.max(2.2, 5.2 / Math.min(zoom, 4));
  const periodY = Math.max(2.2, 5.8 / Math.min(zoom, 4));
  const weave =
    Math.sin((2 * Math.PI * x) / periodX) * 0.5 +
    Math.sin((2 * Math.PI * y) / periodY) * 0.5;
  let crack = 0;
  if (craquelureMask) {
    const ix = clamp(Math.round(x), 0, w - 1);
    const iy = clamp(Math.round(y), 0, h - 1);
    crack = craquelureMask[iy * w + ix] ? 1 : 0;
  }
  return { weave, crack };
}

function pointInPolygon(x: number, y: number, pts: number[]): boolean {
  let inside = false;
  const count = pts.length / 2;
  for (let i = 0, j = count - 1; i < count; j = i++) {
    const xi = pts[i * 2];
    const yi = pts[i * 2 + 1];
    const xj = pts[j * 2];
    const yj = pts[j * 2 + 1];
    const intersect =
      yi > y !== yj > y &&
      x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}
