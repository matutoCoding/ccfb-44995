/**
 * 清洗模拟:溶剂 + 时间逐步去除老清漆,恢复下层颜色。
 * 正向清漆滤镜见 generator.varnishForward(常量一致),这里给出其逆模型与
 * 动力学进度;WebGL 着色器中的同名 GLSL 函数必须与本文件公式保持一致。
 */
import type { Raster } from '../types';
import { VARNISH_TINT, varnishForward } from '../paint/generator';
import { clamp } from '../rng';

/** 逆清漆滤镜:给定观测色与泛黄强度 y(0..1),估计清漆去除后的颜色 */
export function deYellowPixel(r: number, g: number, b: number, y: number): [number, number, number] {
  const a = 0.05 + 0.30 * y;
  // 先反混合琥珀色调
  let rr = (r - VARNISH_TINT[0] * a) / Math.max(1e-3, 1 - a);
  let gg = (g - VARNISH_TINT[1] * a) / Math.max(1e-3, 1 - a);
  let bb = (b - VARNISH_TINT[2] * a) / Math.max(1e-3, 1 - a);
  // 再反通道增益
  rr /= 1 + 0.10 * y;
  gg /= 1 + 0.035 * y;
  bb /= 1 - 0.17 * y;
  return [clamp(rr, 0, 255), clamp(gg, 0, 255), clamp(bb, 0, 255)];
}

/** 动力学去除进度(0..1):p = 1 - exp(-k·t/60·速率因子),速率随清漆厚度略降 */
export function removalProgress(timeSec: number, k: number, y: number): number {
  const rateFactor = 0.72 + 0.55 * y; // 厚清漆(y 大)反而... 这里让厚处溶剂作用略强(孔隙/积漆表面)
  return 1 - Math.exp(-k * (timeSec / 60) * rateFactor);
}

/**
 * 合成某一清洗时刻的帧:
 *  recovered = 全量去黄估计;out = mix(原观测, recovered, 局部进度 prog)。
 * @param yMap 泛黄/清漆强度图 0..1(可用分割热力图或真值)
 */
export function composeCleanFrame(
  vis: Raster,
  yMap: Float32Array,
  timeSec: number,
  k: number,
): Raster {
  const w = vis.width, h = vis.height;
  const src = vis.data;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const si = i * 4;
    const y = clamp(yMap[i] ?? 0, 0, 1);
    const [rr, gg, bb] = deYellowPixel(src[si], src[si + 1], src[si + 2], y);
    const p = clamp(removalProgress(timeSec, k, y), 0, 1);
    out[si] = src[si] + (rr - src[si]) * p;
    out[si + 1] = src[si + 1] + (gg - src[si + 1]) * p;
    out[si + 2] = src[si + 2] + (bb - src[si + 2]) * p;
    out[si + 3] = src[si + 3];
  }
  return { width: w, height: h, data: out, channels: 4 };
}

/** 仅计算全局平均去除率(UI 读数) */
export function meanRemoval(yMap: Float32Array, timeSec: number, k: number): number {
  let s = 0;
  for (let i = 0; i < yMap.length; i++) s += removalProgress(timeSec, k, clamp(yMap[i], 0, 1));
  return s / yMap.length;
}

/** 供 WebGL 使用的 GLSL 去黄函数(与 deYellowPixel 同公式) */
export const CLEAN_GLSL = /* glsl */ `
vec3 deYellow(vec3 c, float y) {
  float a = 0.05 + 0.30 * y;
  vec3 tint = vec3(178.0/255.0, 132.0/255.0, 52.0/255.0);
  vec3 inv = (c - tint * a) / max(1e-3, 1.0 - a);
  inv.r /= (1.0 + 0.10 * y);
  inv.g /= (1.0 + 0.035 * y);
  inv.b /= (1.0 - 0.17 * y);
  return clamp(inv, 0.0, 1.0);
}
float removalProg(float tSec, float k, float y) {
  float rateFactor = 0.72 + 0.55 * y;
  return 1.0 - exp(-k * (tSec / 60.0) * rateFactor);
}
`;

/** 热力图配色 GLSL(与 color.heatColor 一致的分段序列) */
export const HEATMAP_GLSL = /* glsl */ `
vec3 heatColor(float t) {
  t = clamp(t, 0.0, 1.0);
  vec3 c0 = vec3(12.0/255.0, 8.0/255.0, 24.0/255.0);
  vec3 c1 = vec3(88.0/255.0, 24.0/255.0, 96.0/255.0);
  vec3 c2 = vec3(190.0/255.0, 52.0/255.0, 48.0/255.0);
  vec3 c3 = vec3(238.0/255.0, 132.0/255.0, 38.0/255.0);
  vec3 c4 = vec3(248.0/255.0, 214.0/255.0, 74.0/255.0);
  vec3 c5 = vec3(255.0/255.0, 252.0/255.0, 214.0/255.0);
  if (t < 0.25) return mix(c0, c1, t/0.25);
  if (t < 0.50) return mix(c1, c2, (t-0.25)/0.25);
  if (t < 0.72) return mix(c2, c3, (t-0.50)/0.22);
  if (t < 0.88) return mix(c3, c4, (t-0.72)/0.16);
  return mix(c4, c5, (t-0.88)/0.12);
}
`;

/** 供自检:正向滤镜后的图(与 generator 内一致,便于对照) */
export function applyVarnishCPU(vis: Raster, yMap: Float32Array): Raster {
  const out = new Uint8ClampedArray(vis.data.length);
  for (let i = 0; i < vis.width * vis.height; i++) {
    const si = i * 4;
    const [r, g, b] = varnishForward(vis.data[si], vis.data[si + 1], vis.data[si + 2], yMap[i]);
    out[si] = r; out[si + 1] = g; out[si + 2] = b; out[si + 3] = vis.data[si + 3];
  }
  return { width: vis.width, height: vis.height, data: out, channels: 4 };
}
