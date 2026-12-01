/**
 * 补笔去除后「原作缺损」的程序模拟:
 * 在补笔/填补 footprint 内生成暴露的画布经纬 + 底料层 + 粗糙缺损边缘,
 * 输出带 alpha 的 RGBA 图层,供 WebGL 叠加或报告导出。
 * 测试作品可直接使用生成真值 damage mask;真实导入作品则用用户编辑后的区域 mask。
 */
import type { Raster } from '../types';
import { WeaveTexture } from '../paint/texture';
import { clamp } from '../rng';
import { hash01 } from '../paint/generator';

export interface DamageOptions {
  seed: number;
  /** 缺损程度 0..1(影响边缘侵蚀与底料暴露比例) */
  severity?: number;
}

export function generateDamageLayer(mask: Uint8Array, w: number, h: number, opts: DamageOptions): Raster {
  const severity = opts.severity ?? 0.8;
  const weave = new WeaveTexture(opts.seed + 777, w, h);
  const data = new Uint8ClampedArray(w * h * 4);
  // 预计算 mask 的距离感(用简单邻域侵蚀制造不规则边缘)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      // 边缘判定:3x3 内是否有背景
      let edge = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h || !mask[yy * w + xx]) edge++;
        }
      }
      const isEdge = edge > 0;
      const n = hash01(i ^ opts.seed);
      // 底层画布/底料颜色:麻褐帆布 + 暖灰底料斑块
      const weaveShade = weave.shade(x, y);
      // 底料(primer)覆盖不均:大尺度斑块
      const primer = hash01((x >> 6) * 91 + (y >> 6) * 57 + opts.seed);
      let r: number, g: number, b: number;
      if (primer > 0.45) {
        // 露出的底料层(石膏/铅白基调,暖灰)
        const base = 176 + n * 26;
        r = base + 14; g = base + 4; b = base - 22;
      } else {
        // 裸露画布(麻色)
        const base = 196 + n * 22;
        r = base + 10; g = base - 6; b = base - 42;
      }
      const wa = 1 + (weaveShade - 1) * 1.5; // 缺损处织纹最强
      r *= wa; g *= wa; b *= wa;
      // 织物经纬线的明暗交替再加一道高频
      const thread = Math.sin((x % 4) / 4 * Math.PI) * 5 + Math.cos((y % 4) / 4 * Math.PI) * 4;
      r += thread; g += thread; b += thread;
      // 缺损边缘:深色积垢 + 侵蚀缺口
      let alpha = 235;
      if (isEdge) {
        const grime = 0.55 + 0.45 * hash01(i * 3 + opts.seed);
        r = r * (1 - 0.45 * grime) + 58 * 0.45 * grime;
        g = g * (1 - 0.45 * grime) + 44 * 0.45 * grime;
        b = b * (1 - 0.45 * grime) + 30 * 0.45 * grime;
        alpha = 200 + Math.round(30 * severity);
        // 边缘随机缺口( severity 越高越破碎)
        if (hash01(i * 13 + opts.seed) < 0.25 * severity) alpha = 0;
      }
      // 内部零星颜料残片(原 paint 残留小点)
      if (!isEdge && hash01(i * 17 + opts.seed) < 0.012 * severity) {
        r = 92 + n * 30; g = 74 + n * 24; b = 48 + n * 18;
      }
      const si = i * 4;
      data[si] = clamp(r, 0, 255);
      data[si + 1] = clamp(g, 0, 255);
      data[si + 2] = clamp(b, 0, 255);
      data[si + 3] = clamp(alpha, 0, 255);
    }
  }
  return { width: w, height: h, data, channels: 4 };
}
