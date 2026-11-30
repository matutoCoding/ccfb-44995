/**
 * 程序生成测试画作与三模态照片(可见光 / 紫外荧光 / 红外)
 *
 * 生成内容:
 *  - 一幅带构图(天空/丘陵/前景/器物)的 19 世纪风格油画
 *  - 老化清漆:厚度随机场 + 可见光黄化 + 紫外黄绿荧光
 *  - 新补笔:肉眼与原作接近(颜色取自局部原作 + 微小偏差),紫外呈高亮淡蓝白荧光
 *  - 填补层:缺损处的腻子填补,紫外呈暖橙荧光
 *  - 颜料龟裂:Voronoi 裂纹网络 + 画布经纬纹理
 *  - 真值:像素级类别标签、UV/IR 错位变换、底层缺损掩膜、清漆厚度、清洗前原作
 *
 * 所有随机性来自种子化 Rng,结果完全可复现。
 */

import {
  Affine2D,
  GroundTruth,
  ImageBuffer,
  PlaneBuffer,
  SegClass,
} from './types';
import {
  Rng,
  ValueNoise2D,
  boxBlur,
  clamp,
  clamp255,
  hsvToRgb,
  warpImageRGBA,
} from './math';
import { makeAffineFromShift } from './registration';
import { FLUORO, VARNISH_VIS } from './fluorescence';

export interface RegionDef {
  kind: SegClass.Retouch | SegClass.Filling;
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  angleDeg: number;
  /** 边界噪声谐波 a_k sin(kθ+φ) */
  harmonics: { k: number; amp: number; phase: number }[];
  /** 该区域覆盖的底层缺损(相对区域半径的侵蚀比例) */
  lossInset: number;
}

export interface SyntheticDataset {
  size: number;
  seed: number;
  vis: ImageBuffer;
  uv: ImageBuffer;
  ir: ImageBuffer;
  /** 清洗后(无清漆、无补笔)的原作可见光 */
  cleanVis: ImageBuffer;
  gt: GroundTruth;
  /** 清漆厚度 0..1 */
  varnishThickness: Float32Array;
  /** 龟裂掩膜 */
  craquelure: PlaneBuffer;
  /** 补笔/填补下方的原作缺损真值 */
  damageMask: PlaneBuffer;
  regions: RegionDef[];
  /** 生成时施加的正向错位(canonical → observed) */
  uvWarp: Affine2D;
  irWarp: Affine2D;
}

export interface GenerateOptions {
  size?: number;
  seed?: number;
  retouchCount?: number;
  fillingCount?: number;
  yellowing?: number;
  uvShift?: { dx: number; dy: number; rotationDeg: number };
  irShift?: { dx: number; dy: number; rotationDeg: number };
}

// 油画调色板(沉稳的 19 世纪色调)
const PALETTE = {
  sky: [118, 138, 158],
  skyLow: [176, 158, 132],
  hillFar: [96, 112, 88],
  hillNear: [72, 88, 58],
  ground: [104, 84, 56],
  groundDark: [70, 54, 38],
  object: [148, 72, 52],
  objectShadow: [96, 48, 38],
  highlight: [206, 178, 128],
  canvas: [196, 182, 156],
};

export function generateSyntheticPainting(opts: GenerateOptions = {}): SyntheticDataset {
  const size = opts.size ?? 512;
  const seed = opts.seed ?? 20261201;
  const rng = new Rng(seed);
  const noise = new ValueNoise2D(seed ^ 0x9e3779b9);
  const n = size * size;

  // -------------------------------------------------------------------------
  // 1. 构图区域(大块有机形状)+ 画布边缘
  // -------------------------------------------------------------------------
  // 画面外 margin:所有模态共有的强矩形边界,配准的基准标志(需足够宽以稳定检测)
  const margin = Math.round(size * 0.07);
  const inMargin = (x: number, y: number) =>
    x < margin || y < margin || x >= size - margin || y >= size - margin;

  // 几条大色带的分界高度(带噪声扰动)
  const horizon = size * 0.42;
  const hillLine = (x: number) =>
    horizon + (noise.fbm(x / size / 0.25 + 3.1, 7.7, 3) - 0.5) * size * 0.12;
  const groundLine = (x: number) =>
    size * 0.62 + (noise.fbm(x / size / 0.2 + 9.2, 2.4, 3) - 0.5) * size * 0.1;

  // 器物(画面中下方的静物轮廓)
  const objCx = size * (0.62 + rng.range(-0.04, 0.04));
  const objCy = size * 0.55;
  const objRx = size * 0.13;
  const objRy = size * 0.17;

  // -------------------------------------------------------------------------
  // 2. 补笔 / 填补区域(拒绝采样避免重叠)
  // -------------------------------------------------------------------------
  const regions: RegionDef[] = [];
  const tryPlace = (kind: SegClass.Retouch | SegClass.Filling) => {
    for (let attempt = 0; attempt < 80; attempt++) {
      const cx = rng.range(size * 0.14, size * 0.86);
      const cy = rng.range(size * 0.18, size * 0.84);
      const baseR = kind === SegClass.Retouch ? size * 0.055 : size * 0.045;
      const rx = baseR * rng.range(0.8, 1.7);
      const ry = baseR * rng.range(0.6, 1.2);
      const ok = regions.every(
        (r) => Math.hypot(r.cx - cx, r.cy - cy) > (Math.max(r.rx, rx) + Math.max(r.ry, ry)) * 0.9,
      );
      if (!ok) continue;
      const harmonics = [2, 3, 4, 5].map((k) => ({
        k,
        amp: rng.range(0.05, 0.14),
        phase: rng.range(0, Math.PI * 2),
      }));
      regions.push({
        kind,
        cx,
        cy,
        rx,
        ry,
        angleDeg: rng.range(0, 180),
        harmonics,
        lossInset: rng.range(0.25, 0.5),
      });
      return;
    }
  };
  const retouchCount = opts.retouchCount ?? 5;
  const fillingCount = opts.fillingCount ?? 4;
  for (let i = 0; i < fillingCount; i++) tryPlace(SegClass.Filling);
  for (let i = 0; i < retouchCount; i++) tryPlace(SegClass.Retouch);

  /** 区域在像素 (x,y) 的覆盖率 0..1(抗锯齿) */
  const regionCoverage = (reg: RegionDef, x: number, y: number): number => {
    const ang = (reg.angleDeg * Math.PI) / 180;
    const dx = x - reg.cx;
    const dy = y - reg.cy;
    const lx = (dx * Math.cos(ang) + dy * Math.sin(ang)) / reg.rx;
    const ly = (-dx * Math.sin(ang) + dy * Math.cos(ang)) / reg.ry;
    const r = Math.hypot(lx, ly);
    const theta = Math.atan2(ly, lx);
    let boundary = 1;
    for (const h of reg.harmonics) boundary += h.amp * Math.sin(h.k * theta + h.phase);
    const aa = 1.4 / Math.max(reg.rx, reg.ry);
    return clamp((boundary - r) / aa + 0.5, 0, 1);
  };

  // -------------------------------------------------------------------------
  // 3. 龟裂网络(抖动网格 Voronoi 边界)
  // -------------------------------------------------------------------------
  const crackSpacing = size * 0.066;
  const cols = Math.ceil(size / crackSpacing) + 2;
  const rows = cols;
  const seeds: { x: number; y: number; cellCol: number; cellRow: number }[] = [];
  const cellW = size / (cols - 2);
  const cellH = size / (rows - 2);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      seeds.push({
        x: (i - 0.5) * cellW + rng.range(-0.32, 0.32) * cellW,
        y: (j - 0.5) * cellH + rng.range(-0.32, 0.32) * cellH,
        cellCol: i,
        cellRow: j,
      });
    }
  }
  const crackWidth = size > 400 ? 2.3 : 2.0;
  const craquelure = new Uint8Array(n);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (inMargin(x, y)) continue;
      const cc = Math.floor(x / cellW) + 1;
      const cr = Math.floor(y / cellH) + 1;
      let d1 = Infinity;
      let d2 = Infinity;
      for (let j = cr - 1; j <= cr + 1; j++) {
        for (let i = cc - 1; i <= cc + 1; i++) {
          const s = seeds[j * cols + i];
          // 椭圆度量 → 拉长的龟裂格子
          const ddx = (x - s.x) * 1.15;
          const ddy = (y - s.y) * 0.88;
          const d = ddx * ddx + ddy * ddy;
          if (d < d1) {
            d2 = d1;
            d1 = d;
          } else if (d < d2) {
            d2 = d;
          }
        }
      }
      // Voronoi 边界处 d1≈d2,差值小即裂纹
      if (Math.sqrt(d2) - Math.sqrt(d1) < crackWidth) craquelure[y * size + x] = 1;
    }
  }

  // -------------------------------------------------------------------------
  // 4. 清漆厚度随机场 + 画布织理
  // -------------------------------------------------------------------------
  const thickness = new Float32Array(n);
  const yellowingBase = opts.yellowing ?? 0.72;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const f = noise.fbm(x / (size * 0.22), y / (size * 0.22), 4);
      thickness[i] = clamp(0.35 + f * 0.75, 0, 1);
    }
  }

  const weaveAt = (x: number, y: number, amp: number): number => {
    const wx = Math.sin((2 * Math.PI * x) / (size * 0.012));
    const wy = Math.sin((2 * Math.PI * y) / (size * 0.012));
    return amp * (0.5 * wx + 0.5 * wy) * (0.6 + 0.4 * wx * wy);
  };

  /** 原作「干净」颜料色(无清漆/补笔),同时决定局部补笔的取色 */
  const cleanColor = (x: number, y: number): [number, number, number] => {
    let base: [number, number, number];
    if (y < hillLine(x)) {
      const t = clamp(y / hillLine(x), 0, 1);
      base = [
        PALETTE.sky[0] + (PALETTE.skyLow[0] - PALETTE.sky[0]) * t,
        PALETTE.sky[1] + (PALETTE.skyLow[1] - PALETTE.sky[1]) * t,
        PALETTE.sky[2] + (PALETTE.skyLow[2] - PALETTE.sky[2]) * t,
      ];
    } else if (y < groundLine(x)) {
      const t = (y - hillLine(x)) / Math.max(1, groundLine(x) - hillLine(x));
      base = [
        PALETTE.hillFar[0] + (PALETTE.hillNear[0] - PALETTE.hillFar[0]) * t,
        PALETTE.hillFar[1] + (PALETTE.hillNear[1] - PALETTE.hillFar[1]) * t,
        PALETTE.hillFar[2] + (PALETTE.hillNear[2] - PALETTE.hillFar[2]) * t,
      ];
    } else {
      const t = (y - groundLine(x)) / Math.max(1, size - groundLine(x));
      base = [
        PALETTE.ground[0] + (PALETTE.groundDark[0] - PALETTE.ground[0]) * t,
        PALETTE.ground[1] + (PALETTE.groundDark[1] - PALETTE.ground[1]) * t,
        PALETTE.ground[2] + (PALETTE.groundDark[2] - PALETTE.ground[2]) * t,
      ];
    }
    // 静物
    const odx = (x - objCx) / objRx;
    const ody = (y - objCy) / objRy;
    const or = odx * odx + ody * ody;
    if (or < 1) {
      const shade = clamp(1 - or * 0.55, 0, 1);
      const lit = clamp(1 - Math.hypot(odx + 0.35, ody + 0.4), 0, 1);
      base = [
        PALETTE.objectShadow[0] * shade + PALETTE.object[0] * (1 - shade) * 0.6 +
          PALETTE.highlight[0] * lit * 0.45,
        PALETTE.objectShadow[1] * shade + PALETTE.object[1] * (1 - shade) * 0.6 +
          PALETTE.highlight[1] * lit * 0.45,
        PALETTE.objectShadow[2] * shade + PALETTE.object[2] * (1 - shade) * 0.6 +
          PALETTE.highlight[2] * lit * 0.45,
      ];
    }
    // 笔触感:方向性条纹 + 细粒度噪声
    const streak = noise.fbm(x / (size * 0.02), y / (size * 0.09), 3) - 0.5;
    const grain = noise.sample(x / 2.2, y / 2.2) - 0.5;
    const mod = streak * 22 + grain * 10;
    return [base[0] + mod, base[1] + mod * 0.92, base[2] + mod * 0.8];
  };

  // -------------------------------------------------------------------------
  // 5. 真值标签 + 缺损掩膜
  // -------------------------------------------------------------------------
  const labels = new Uint8Array(n);
  const damage = new Uint8Array(n);
  // 先算各区域覆盖率(逐像素最多 9 个区域,512 下可接受)
  const fillCov = new Float32Array(n);
  const retouchCov = new Float32Array(n);
  const fillRegions = regions.filter((r) => r.kind === SegClass.Filling);
  const retouchRegions = regions.filter((r) => r.kind === SegClass.Retouch);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      for (const reg of fillRegions) {
        const c = regionCoverage(reg, x, y);
        if (c > fillCov[i]) fillCov[i] = c;
      }
      for (const reg of retouchRegions) {
        const c = regionCoverage(reg, x, y);
        if (c > retouchCov[i]) retouchCov[i] = c;
      }
    }
  }

  // 局部干净色均值缓存(补笔取色用,按区域中心小块平均)
  const regionMatchColor = new Map<RegionDef, [number, number, number]>();
  for (const reg of regions) {
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let cnt = 0;
    const R = Math.round(reg.rx * 0.5);
    for (let dy = -R; dy <= R; dy += 2) {
      for (let dx = -R; dx <= R; dx += 2) {
        const x = Math.round(reg.cx + dx);
        const y = Math.round(reg.cy + dy);
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const c = cleanColor(x, y);
        sr += c[0];
        sg += c[1];
        sb += c[2];
        cnt++;
      }
    }
    regionMatchColor.set(reg, [sr / cnt, sg / cnt, sb / cnt]);
  }

  for (let i = 0; i < n; i++) {
    const x = i % size;
    const y = (i / size) | 0;
    if (inMargin(x, y)) {
      labels[i] = SegClass.Background;
      continue;
    }
    labels[i] = SegClass.Varnish;
    if (fillCov[i] > 0.5) labels[i] = SegClass.Filling;
    if (retouchCov[i] > 0.5) labels[i] = SegClass.Retouch;
  }
  // 缺损:区域内部侵蚀后的不规则子形状
  for (const reg of regions) {
    const insetReg: RegionDef = {
      ...reg,
      rx: reg.rx * (1 - reg.lossInset),
      ry: reg.ry * (1 - reg.lossInset),
    };
    for (let y = Math.max(0, Math.floor(reg.cy - reg.ry - 2)); y < Math.min(size, reg.cy + reg.ry + 2); y++) {
      for (let x = Math.max(0, Math.floor(reg.cx - reg.rx - 2)); x < Math.min(size, reg.cx + reg.rx + 2); x++) {
        if (regionCoverage(insetReg, x, y) > 0.5) damage[y * size + x] = 1;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 6. 三张 canonical 图像
  // -------------------------------------------------------------------------
  const cleanVis = new Uint8ClampedArray(n * 4);
  const visCanon = new Uint8ClampedArray(n * 4);
  const uvCanon = new Uint8ClampedArray(n * 4);
  const irCanon = new Uint8ClampedArray(n * 4);

  const puttyColor: [number, number, number] = [188, 176, 150];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const o = i * 4;
      const marginPx = inMargin(x, y);
      const crack = craquelure[i] === 1;

      // ---- cleanVis:原作(画布 + 颜料 + 龟裂 + 织理) ----
      let cc: [number, number, number];
      if (marginPx) {
        const wv = weaveAt(x, y, 14);
        cc = [PALETTE.canvas[0] + wv, PALETTE.canvas[1] + wv, PALETTE.canvas[2] + wv];
      } else {
        const pc = cleanColor(x, y);
        const wv = weaveAt(x, y, 5);
        cc = [pc[0] + wv, pc[1] + wv, pc[2] + wv];
        if (crack) {
          cc = [cc[0] * 0.42, cc[1] * 0.4, cc[2] * 0.36];
        }
      }
      cleanVis[o] = clamp255(cc[0]);
      cleanVis[o + 1] = clamp255(cc[1]);
      cleanVis[o + 2] = clamp255(cc[2]);
      cleanVis[o + 3] = 255;

      // ---- VIS:在原作上叠加填补、补笔、清漆 ----
      let vr = cc[0];
      let vg = cc[1];
      let vb = cc[2];
      if (fillCov[i] > 0) {
        const a = fillCov[i] * 0.96;
        const tex = (noise.sample(x / 3, y / 3) - 0.5) * 16;
        vr = vr * (1 - a) + (puttyColor[0] + tex) * a;
        vg = vg * (1 - a) + (puttyColor[1] + tex) * a;
        vb = vb * (1 - a) + (puttyColor[2] + tex) * a;
      }
      if (retouchCov[i] > 0) {
        // 肉眼难以分辨:取局部原作均值 + 小幅偏差 + 自有笔纹
        let reg: RegionDef | undefined;
        let best = 0;
        for (const r of retouchRegions) {
          const c = regionCoverage(r, x, y);
          if (c > best) {
            best = c;
            reg = r;
          }
        }
        const match = regionMatchColor.get(reg!)!;
        const delta = (noise.fbm(x / 7 + reg!.cx, y / 7 + reg!.cy, 2) - 0.5) * 20;
        const target: [number, number, number] = [
          match[0] + delta + 6,
          match[1] + delta * 0.95 + 4,
          match[2] + delta * 0.9 + 2,
        ];
        const a = retouchCov[i] * 0.94;
        vr = vr * (1 - a) + target[0] * a;
        vg = vg * (1 - a) + target[1] * a;
        vb = vb * (1 - a) + target[2] * a;
      }
      // 清漆黄化(alpha 随厚度)
      if (!marginPx) {
        const t = thickness[i];
        const alpha =
          VARNISH_VIS.alphaMin +
          (VARNISH_VIS.alphaMax - VARNISH_VIS.alphaMin) * t * yellowingBase;
        vr = vr * (1 - alpha) + VARNISH_VIS.color[0] * alpha;
        vg = vg * (1 - alpha) + VARNISH_VIS.color[1] * alpha;
        vb = vb * (1 - alpha) + VARNISH_VIS.color[2] * alpha;
      }
      // 暗角 + 传感器噪声
      const vx = (x / size - 0.5) * 2;
      const vy = (y / size - 0.5) * 2;
      const vignette = 1 - 0.16 * clamp(vx * vx + vy * vy, 0, 1);
      const nz = rng.gaussian(0, 2.2);
      visCanon[o] = clamp255(vr * vignette + nz);
      visCanon[o + 1] = clamp255(vg * vignette + nz);
      visCanon[o + 2] = clamp255(vb * vignette + nz);
      visCanon[o + 3] = 255;

      // ---- UV 荧光 ----
      const B = FLUORO.bands;
      let hH: number;
      let sS: number;
      let iI: number;
      if (marginPx) {
        // 画布无荧光:很暗,与画面形成强烈矩形边界(所有模态共有的配准标志)
        hH = 220;
        sS = 0.08;
        iI = 16 + noise.sample(x / 5, y / 5) * 10;
      } else {
        const t = thickness[i];
        hH = B.varnish.h + (noise.fbm(x / 40, y / 40, 2) - 0.5) * 2 * B.varnish.hSpread;
        sS = B.varnish.s + (noise.sample(x / 9, y / 9) - 0.5) * 2 * B.varnish.sSpread;
        // 荧光亮度受底层颜料调制:亮颜料区荧光略强(真实 UV 成像的低频构图信号),
        // 为跨模态配准提供共有大尺度结构
        const lum = 0.2126 * cc[0] + 0.7152 * cc[1] + 0.0722 * cc[2];
        const lumMod = (lum - 100) * 0.22;
        iI = B.varnish.i + (t - 0.5) * 2 * B.varnish.iSpread + lumMod;
      }
      let ur: number;
      let ug: number;
      let ub: number;
      let uvRgb = hsvToRgb(hH, clamp(sS, 0, 1), clamp(iI / 255, 0, 1));
      ur = uvRgb[0];
      ug = uvRgb[1];
      ub = uvRgb[2];
      if (fillCov[i] > 0) {
        const h2 = B.filling.h + (noise.sample(x / 6 + 4, y / 6) - 0.5) * 2 * B.filling.hSpread;
        const s2 = clamp(
          B.filling.s + (noise.sample(x / 8, y / 8) - 0.5) * 2 * B.filling.sSpread,
          0,
          1,
        );
        const i2 = B.filling.i + (noise.fbm(x / 30, y / 30, 2) - 0.5) * 2 * B.filling.iSpread;
        const f = hsvToRgb(h2, s2, clamp(i2 / 255, 0, 1));
        const a = fillCov[i];
        ur = ur * (1 - a) + f[0] * a;
        ug = ug * (1 - a) + f[1] * a;
        ub = ub * (1 - a) + f[2] * a;
      }
      if (retouchCov[i] > 0) {
        const h3 = B.retouch.h + (noise.sample(x / 7 + 9, y / 7) - 0.5) * 2 * B.retouch.hSpread;
        const s3 = clamp(
          B.retouch.s + (noise.sample(x / 11, y / 11) - 0.5) * 2 * B.retouch.sSpread,
          0,
          1,
        );
        const i3 =
          B.retouch.i + (noise.fbm(x / 24 + 2, y / 24, 2) - 0.5) * 2 * B.retouch.iSpread;
        const f = hsvToRgb(h3, s3, clamp(i3 / 255, 0, 1));
        const a = retouchCov[i];
        ur = ur * (1 - a) + f[0] * a;
        ug = ug * (1 - a) + f[1] * a;
        ub = ub * (1 - a) + f[2] * a;
      }
      if (crack) {
        // 龟裂在荧光下呈清晰暗线,是跨模态共有几何标志
        ur *= 0.28;
        ug *= 0.28;
        ub *= 0.28;
      }
      const unz = rng.gaussian(0, FLUORO.sensorNoiseSigma);
      uvCanon[o] = clamp255(ur + unz);
      uvCanon[o + 1] = clamp255(ug + unz);
      uvCanon[o + 2] = clamp255(ub + unz);
      uvCanon[o + 3] = 255;

      // ---- IR:清漆近乎透明,现代补笔呈浅灰斑,底层素描可见 ----
      let ir: number;
      if (marginPx) {
        // 未打底画布在 IR 下明显偏暗,形成强矩形边界(配准标志)
        ir = 58 + weaveAt(x, y, 8);
      } else {
        const lum = 0.2126 * cc[0] + 0.7152 * cc[1] + 0.0722 * cc[2];
        ir = 60 + lum * 0.55;
        // 底层素描线
        const sketch = noise.fbm(x / 18 + 20, y / 18 + 20, 2);
        if (sketch > 0.62) ir -= 26 * ((sketch - 0.62) / 0.38);
      }
      if (!marginPx) {
        if (fillCov[i] > 0) ir += 14 * fillCov[i];
        if (retouchCov[i] > 0) ir += 30 * retouchCov[i];
      }
      if (crack && !marginPx) ir -= 42;
      irCanon[o] = clamp255(ir + rng.gaussian(0, 3));
      irCanon[o + 1] = clamp255(ir + rng.gaussian(0, 3));
      irCanon[o + 2] = clamp255(ir + rng.gaussian(0, 3));
      irCanon[o + 3] = 255;
    }
  }

  // -------------------------------------------------------------------------
  // 7. 相机仿真:轻微光学模糊 + 空间相关噪声(独立像素噪声经 Sobel 后会淹没有效边缘)
  // -------------------------------------------------------------------------
  const cameraSimulation = (
    canon: Uint8ClampedArray,
    blurR: number,
    noiseSigma: number,
    rng: Rng,
  ): Uint8ClampedArray => {
    const channels = [0, 1, 2].map((c) => {
      const plane = new Float32Array(n);
      for (let i = 0; i < n; i++) plane[i] = canon[i * 4 + c];
      const blurred = boxBlur(plane, size, size, blurR);
      // 相关噪声:低频随机场 + 少量像素噪声
      const correlated = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const x = i % size;
        const y = (i / size) | 0;
        correlated[i] =
          (noise.fbm(x / (size * 0.05), y / (size * 0.05), 2) - 0.5) *
          noiseSigma *
          2.2;
      }
      const cNoise = boxBlur(correlated, size, size, 1);
      const out = new Uint8ClampedArray(n);
      for (let i = 0; i < n; i++) {
        out[i] = clamp255(blurred[i] + cNoise[i] + rng.gaussian(0, noiseSigma * 0.35));
      }
      return out;
    });
    const out = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) {
      out[i * 4] = channels[0][i];
      out[i * 4 + 1] = channels[1][i];
      out[i * 4 + 2] = channels[2][i];
      out[i * 4 + 3] = 255;
    }
    return out;
  };

  const visCamera = cameraSimulation(visCanon, 1, 2.0, new Rng(seed ^ 0x1111));
  const uvCamera = cameraSimulation(uvCanon, 1, FLUORO.sensorNoiseSigma, new Rng(seed ^ 0x2222));
  const irCamera = cameraSimulation(irCanon, 2, 3.0, new Rng(seed ^ 0x3333));

  // -------------------------------------------------------------------------
  // 8. 施加错位(canonical → observed)
  // -------------------------------------------------------------------------
  const uvShift =
    opts.uvShift ?? { dx: rng.range(4, 9) * (rng.next() > 0.5 ? 1 : -1), dy: rng.range(3, 8) * (rng.next() > 0.5 ? 1 : -1), rotationDeg: rng.range(0.7, 1.6) * (rng.next() > 0.5 ? 1 : -1) };
  const irShift =
    opts.irShift ?? { dx: rng.range(4, 9) * (rng.next() > 0.5 ? 1 : -1), dy: rng.range(3, 8) * (rng.next() > 0.5 ? 1 : -1), rotationDeg: rng.range(0.7, 1.6) * (rng.next() > 0.5 ? 1 : -1) };
  const uvWarp = makeAffineFromShift(uvShift.dx, uvShift.dy, uvShift.rotationDeg);
  const irWarp = makeAffineFromShift(irShift.dx, irShift.dy, irShift.rotationDeg);

  const toBuffer = (data: Uint8ClampedArray): ImageBuffer => ({ width: size, height: size, data });
  const vis = toBuffer(visCamera);
  // 越界填各模态 margin 背景色,保持矩形边界阶跃完整(供几何配准)
  const uvWarped = warpImageRGBA(toBuffer(uvCamera), uvWarp, [15, 16, 18, 255]);
  const irWarped = warpImageRGBA(toBuffer(irCamera), irWarp, [56, 56, 56, 255]);

  const gt: GroundTruth = {
    width: size,
    height: size,
    labels,
    uvShift,
    irShift,
    retouchRegionCount: retouchRegions.length,
    fillingRegionCount: fillRegions.length,
    varnishYellowing: yellowingBase,
    seed,
  };

  return {
    size,
    seed,
    vis,
    uv: uvWarped,
    ir: irWarped,
    cleanVis: toBuffer(cleanVis),
    gt,
    varnishThickness: thickness,
    craquelure: { width: size, height: size, data: craquelure },
    damageMask: { width: size, height: size, data: damage },
    regions,
    uvWarp,
    irWarp,
  };
}
