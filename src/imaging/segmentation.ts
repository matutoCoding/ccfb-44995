/**
 * 紫外荧光分割
 *
 * 对已配准到 VIS 坐标系的 UV 图逐像素分类:
 *  1. 计算 HSV 与亮度
 *  2. 按 FLUORO 标定的亮度/色相阈值分四类,边界像素回退到最近波段
 *  3. 形态学开/闭运算抑制传感器噪声、填补区域内小孔
 *  4. 连通域 + Moore 边界追踪 + RDP 简化,得到可手工编辑的轮廓
 *  5. 输出类别图、强度/色相平面、面积统计、黄化热力图
 */

import {
  Contour,
  ImageBuffer,
  SegClass,
  SegStats,
  SegmentationResult,
} from './types';
import {
  boxBlur,
  clamp,
  closeMask,
  connectedComponents,
  openMask,
  rgbToHsv,
  simplifyPolygon,
} from './math';
import { FLUORO } from './fluorescence';

export interface SegmentOptions {
  /** 强度阈值微调(UI 滑块) */
  intensityGain?: number;
  minComponentArea?: number;
}

export function segmentFluorescence(
  uv: ImageBuffer,
  opts: SegmentOptions = {},
): SegmentationResult {
  const t0 = performance.now();
  const { width: w, height: h, data } = uv;
  const n = w * h;
  const gain = opts.intensityGain ?? 1;
  const minArea = opts.minComponentArea ?? Math.max(24, Math.round(n * 0.00012));

  const labels = new Uint8Array(n);
  const intensity = new Float32Array(n);
  const hue = new Float32Array(n);
  const T = FLUORO;

  const bandCenter = (cls: SegClass): [number, number] => {
    switch (cls) {
      case SegClass.Varnish:
        return [T.bands.varnish.i, T.bands.varnish.h];
      case SegClass.Filling:
        return [T.bands.filling.i, T.bands.filling.h];
      case SegClass.Retouch:
        return [T.bands.retouch.i, T.bands.retouch.h];
      default:
        return [T.bands.background.i, 210];
    }
  };

  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    const hsv = rgbToHsv(r, g, b);
    const I = hsv.v * 255 * gain;
    intensity[i] = clamp(I / 255, 0, 1);
    hue[i] = hsv.h;

    let cls = SegClass.Background;
    // 规则优先(亮度 + 色相)
    if (I >= T.intensity.retouchMin && (hsv.h >= T.hue.retouchMin || hsv.s < 0.45)) {
      cls = SegClass.Retouch;
    } else if (
      I >= T.intensity.fillingMin &&
      I <= T.intensity.fillingMax &&
      hsv.h <= T.hue.fillingMax
    ) {
      cls = SegClass.Filling;
    } else if (
      I >= T.intensity.varnishMin &&
      hsv.h >= T.hue.varnishMin &&
      hsv.h <= T.hue.varnishMax &&
      hsv.s >= T.saturation.classMin
    ) {
      cls = SegClass.Varnish;
    } else if (I < T.intensity.bgMax) {
      cls = SegClass.Background;
    } else {
      // 过渡/抗锯齿像素:按归一化亮度+色相距离归到最近波段
      let bestD = Infinity;
      const candidates = [SegClass.Varnish, SegClass.Filling, SegClass.Retouch];
      for (const c of candidates) {
        const [bi, bh] = bandCenter(c);
        let dh = Math.abs(hsv.h - bh);
        dh = Math.min(dh, 360 - dh);
        const d = ((I - bi) / 70) ** 2 + (dh / 60) ** 2;
        if (d < bestD) {
          bestD = d;
          cls = c;
        }
      }
    }
    labels[i] = cls;
  }

  // 形态学清理:先闭后开,补小孔、去散点
  for (const cls of [SegClass.Retouch, SegClass.Filling]) {
    let m = new Uint8Array(n);
    for (let i = 0; i < n; i++) m[i] = labels[i] === cls ? 1 : 0;
    m = closeMask(m, w, h, 2);
    m = openMask(m, w, h, 1);
    for (let i = 0; i < n; i++) if (m[i]) labels[i] = cls;
  }

  // 连通域 → 轮廓
  const contours: Contour[] = [];
  const keepLabels = new Uint8Array(n);
  for (const cls of [SegClass.Retouch, SegClass.Filling]) {
    const m = new Uint8Array(n);
    for (let i = 0; i < n; i++) m[i] = labels[i] === cls ? 1 : 0;
    const comps = connectedComponents(m, w, h, minArea);
    comps.forEach((comp, idx) => {
      const flat: number[] = [];
      for (const pi of comp.boundary) flat.push(pi % w, (pi / w) | 0);
      const epsilon = Math.max(1.2, Math.sqrt(comp.area) * 0.04);
      const points = simplifyPolygon(flat, epsilon);
      contours.push({
        id: `c-${cls}-${idx}-${comp.area}`,
        classId: cls,
        points,
        areaPx: comp.area,
        cx: comp.cx,
        cy: comp.cy,
      });
      for (const pi of comp.pixels) keepLabels[pi] = cls;
    });
    // 用连通域结果回写(去除小碎屑)
    for (let i = 0; i < n; i++) {
      if (labels[i] === cls) labels[i] = keepLabels[i] || SegClass.Varnish;
    }
    keepLabels.fill(0);
  }

  // 统计
  const counts = new Map<SegClass, number>([
    [SegClass.Background, 0],
    [SegClass.Varnish, 0],
    [SegClass.Retouch, 0],
    [SegClass.Filling, 0],
  ]);
  for (let i = 0; i < n; i++) counts.set(labels[i], (counts.get(labels[i]) ?? 0) + 1);
  const labelOf: Record<number, string> = {
    [SegClass.Background]: '背景',
    [SegClass.Varnish]: '老化清漆',
    [SegClass.Retouch]: '新补笔',
    [SegClass.Filling]: '填补层',
  };
  const stats: SegStats[] = [
    SegClass.Varnish,
    SegClass.Retouch,
    SegClass.Filling,
    SegClass.Background,
  ].map((classId) => ({
    classId,
    label: labelOf[classId],
    areaPx: counts.get(classId) ?? 0,
    percent: ((counts.get(classId) ?? 0) / n) * 100,
  }));

  // 黄化热力图:清漆带荧光强度 → 黄化程度,平滑后输出
  const rawYellow = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const I = intensity[i] * 255;
    if (labels[i] === SegClass.Varnish || labels[i] === SegClass.Background) {
      rawYellow[i] = clamp((I - T.intensity.varnishMin) / (T.bands.varnish.i + 26 - T.intensity.varnishMin), 0, 1);
    } else {
      rawYellow[i] = 0.55; // 补笔/填补区域用邻域估计(后续平滑覆盖)
    }
  }
  const yellowing = boxBlur(rawYellow, w, h, 6);

  return {
    width: w,
    height: h,
    labels,
    contours,
    stats,
    intensity,
    hue,
    yellowing,
    elapsedMs: performance.now() - t0,
  };
}

/**
 * 手工编辑后重建:用修改后的轮廓栅格化回 labels,并刷新统计。
 * 多边形使用整数扫描线栅格化。
 */
export function rasterizeContours(
  contours: Contour[],
  w: number,
  h: number,
  base: Uint8Array,
): Uint8Array {
  const labels = base.slice();
  // 清掉旧的补笔/填补标注
  for (let i = 0; i < labels.length; i++) {
    if (labels[i] === SegClass.Retouch || labels[i] === SegClass.Filling) {
      labels[i] = SegClass.Varnish;
    }
  }
  for (const c of contours) {
    rasterizePolygon(c.points, w, h, (idx) => {
      labels[idx] = c.classId;
    });
  }
  return labels;
}

function rasterizePolygon(
  pts: number[],
  w: number,
  h: number,
  mark: (idx: number) => void,
): void {
  const count = pts.length / 2;
  if (count < 3) return;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < count; i++) {
    const y = pts[i * 2 + 1];
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const y0 = Math.max(0, Math.ceil(minY));
  const y1 = Math.min(h - 1, Math.floor(maxY));
  const xs: number[] = [];
  for (let y = y0; y <= y1; y++) {
    xs.length = 0;
    for (let i = 0; i < count; i++) {
      const ax = pts[i * 2];
      const ay = pts[i * 2 + 1];
      const bx = pts[((i + 1) % count) * 2];
      const by = pts[((i + 1) % count) * 2 + 1];
      if ((ay <= y && by > y) || (by <= y && ay > y)) {
        const t = (y - ay) / (by - ay);
        xs.push(ax + t * (bx - ax));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = Math.max(0, Math.ceil(xs[k] - 0.5));
      const xb = Math.min(w - 1, Math.floor(xs[k + 1] + 0.5));
      for (let x = xa; x <= xb; x++) mark(y * w + x);
    }
  }
}
