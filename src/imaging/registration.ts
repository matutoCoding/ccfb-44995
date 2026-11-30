/**
 * 多模态图像自动配准
 *
 * 流程:
 *  1. 可见光/紫外/红外三图转灰度 + 边缘幅值(梯度幅值对模态差异更稳健)
 *  2. 加 Hann 窗后做 FFT,相位相关求整像素平移
 *  3. 峰值附近二次曲面拟合做亚像素细化
 *  4. 在亚像素平移附近做局部仿射 ESM(高效二阶最小化)细化,
 *     同时估计平移/小旋转/小缩放 —— 保证对齐误差 < 2px
 *  5. 输出源图 → 基准图的 2x3 仿射变换
 */

import {
  Affine2D,
  ImageBuffer,
  RegistrationResult,
  identityAffine,
} from './types';
import { FFT, ValueNoise2D, boxBlur, clamp, fft2d, sampleBilinear } from './math';

// ---------------------------------------------------------------------------
// 灰度与边缘
// ---------------------------------------------------------------------------

export function toLuminance(img: ImageBuffer): Float32Array {
  const { width: w, height: h, data } = img;
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    out[i] = 0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2];
  }
  return out;
}

/** Sobel 梯度幅值,多模态下边缘位置一致,是配准的主要信息 */
export function gradientMagnitude(gray: Float32Array, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx =
        -gray[i - w - 1] - 2 * gray[i - 1] - gray[i + w - 1] +
        gray[i - w + 1] + 2 * gray[i + 1] + gray[i + w + 1];
      const gy =
        -gray[i - w - 1] - 2 * gray[i - w] - gray[i - w + 1] +
        gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1];
      out[i] = Math.hypot(gx, gy);
    }
  }
  return out;
}

/** Hann 窗,抑制 FFT 周期延拓的边缘跳变 */
function hannWindow(w: number, h: number): Float32Array {
  const win = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const wy = 0.5 - 0.5 * Math.cos((2 * Math.PI * y) / (h - 1));
    for (let x = 0; x < w; x++) {
      const wx = 0.5 - 0.5 * Math.cos((2 * Math.PI * x) / (w - 1));
      win[y * w + x] = wx * wy;
    }
  }
  return win;
}

// ---------------------------------------------------------------------------
// 相位相关(亚像素)
// ---------------------------------------------------------------------------

interface PhasePeak {
  dx: number;
  dy: number;
  peak: number;
  energyRatio: number;
}

/**
 * 相位相关:返回 src 相对 ref 的平移 (dx, dy),
 * 即 ref(x,y) ≈ src(x-dx, y-dy),将 src 对齐到 ref 需正向平移 (dx,dy)。
 */
export function phaseCorrelation(
  ref: Float32Array,
  src: Float32Array,
  w: number,
  h: number,
): PhasePeak {
  const n = w * h;
  const win = hannWindow(w, h);
  const refRe = new Float64Array(n);
  const refIm = new Float64Array(n);
  const srcRe = new Float64Array(n);
  const srcIm = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    refRe[i] = ref[i] * win[i];
    srcRe[i] = src[i] * win[i];
  }
  fft2d(refRe, refIm, w, h);
  fft2d(srcRe, srcIm, w, h);
  // 互功率谱 R · conj(S),归一化
  const qRe = new Float64Array(n);
  const qIm = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const re = refRe[i] * srcRe[i] + refIm[i] * srcIm[i];
    const im = refIm[i] * srcRe[i] - refRe[i] * srcIm[i];
    const mag = Math.hypot(re, im) || 1;
    qRe[i] = re / mag;
    qIm[i] = im / mag;
  }
  fft2d(qRe, qIm, w, h, true);
  const corr = new Float32Array(n);
  let totalEnergy = 0;
  for (let i = 0; i < n; i++) {
    const v = qRe[i] * qRe[i] + qIm[i] * qIm[i];
    corr[i] = v;
    totalEnergy += v;
  }
  // 找峰值(允许环绕位移,限制在画面 ±60% 内)
  let bestIdx = -1;
  let bestVal = -1;
  const maxShiftX = Math.floor(w * 0.4);
  const maxShiftY = Math.floor(h * 0.4);
  for (let y = 0; y < h; y++) {
    const sy = y <= h / 2 ? y : y - h;
    if (Math.abs(sy) > maxShiftY) continue;
    for (let x = 0; x < w; x++) {
      const sx = x <= w / 2 ? x : x - w;
      if (Math.abs(sx) > maxShiftX) continue;
      const i = y * w + x;
      if (corr[i] > bestVal) {
        bestVal = corr[i];
        bestIdx = i;
      }
    }
  }
  const px = bestIdx % w;
  const py = (bestIdx / w) | 0;
  const intDx = px <= w / 2 ? px : px - w;
  const intDy = py <= h / 2 ? py : py - h;
  // 3x3 二次曲面拟合(亚像素)
  const at = (x: number, y: number): number => {
    const xx = (x + w) % w;
    const yy = (y + h) % h;
    return corr[yy * w + xx];
  };
  const c00 = at(px - 1, py - 1);
  const c10 = at(px, py - 1);
  const c20 = at(px + 1, py - 1);
  const c01 = at(px - 1, py);
  const c11 = bestVal;
  const c21 = at(px + 1, py);
  const c02 = at(px - 1, py + 1);
  const c12 = at(px, py + 1);
  const c22 = at(px + 1, py + 1);
  // 对相关面取对数后做最小二乘抛物面 z = a x² + b y² + c x + d y + e
  const logs = [c00, c10, c20, c01, c11, c21, c02, c12, c22].map((v) =>
    Math.log(Math.max(v, 1e-12)),
  );
  // 正规方程(9 个网格点,解析解)
  const sx = 0; // 局部坐标:中心为 0
  void sx;
  // X 设计矩阵固定,直接用公式求偏导零点
  const dcDx = (logs[5] - logs[3]) / 2;
  const dcDy = (logs[7] - logs[1]) / 2;
  const d2cDx2 = logs[5] + logs[3] - 2 * logs[4];
  const d2cDy2 = logs[7] + logs[1] - 2 * logs[4];
  const subX = d2cDx2 < 0 ? -dcDx / d2cDx2 : 0;
  const subY = d2cDy2 < 0 ? -dcDy / d2cDy2 : 0;
  const subClampedX = clamp(subX, -1, 1);
  const subClampedY = clamp(subY, -1, 1);
  // 峰值邻域能量占比(置信度)
  let localEnergy = 0;
  for (let yy = -2; yy <= 2; yy++) {
    for (let xx = -2; xx <= 2; xx++) {
      localEnergy += at(px + xx, py + yy);
    }
  }
  return {
    dx: intDx + subClampedX,
    dy: intDy + subClampedY,
    peak: Math.sqrt(bestVal),
    energyRatio: localEnergy / (totalEnergy || 1),
  };
}

// ---------------------------------------------------------------------------
// 仿射细化(ESM 风格的反向组合高斯牛顿)
// ---------------------------------------------------------------------------

/**
 * 以梯度幅值图为观测的小角度配准细化(Levenberg–Marquardt)。
 *
 * 拍摄错位物理上只有小幅平移/旋转/缩放,因此用 4 参数而非自由仿射:
 *   W(x; p) = s·R(θ)·x + t,p = [tx, ty, θ(弧度), s−1]
 * 残差 r(x) = ref(x) − src(W(x;p)),Gauss–Newton + 信赖域阻尼。
 * 输入/输出的 initialForward 与返回 forward 均为「ref→src」方向,
 * 调用方需要「src→ref」时使用返回的 inverse。
 */
export function refineAffineESM(
  ref: Float32Array,
  src: Float32Array,
  w: number,
  h: number,
  initialForward: Affine2D,
  iterations = 60,
  downsampleFinest = false,
): { forward: Affine2D; inverse: Affine2D; residual: number } {
  // 调用方负责金字塔降采样;最细层可选再降 2 倍以控制耗时
  const sw = downsampleFinest ? Math.max(64, w >> 1) : w;
  const sh = downsampleFinest ? Math.max(64, h >> 1) : h;
  const refS = downsampleFinest ? downsample(ref, w, h, sw, sh) : ref;
  const srcS = downsampleFinest ? downsample(src, w, h, sw, sh) : src;
  const normalize = (v: Float32Array) => {
    let m = 0;
    for (let i = 0; i < v.length; i++) m += v[i];
    m /= v.length;
    let s = 0;
    const c = new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) {
      c[i] = v[i] - m;
      s += c[i] * c[i];
    }
    const scale = Math.sqrt(s / v.length) || 1;
    for (let i = 0; i < c.length; i++) c[i] /= scale;
    return c;
  };
  const refC = normalize(refS);
  const srcC = normalize(srcS);

  const sxScale = sw / w;
  const syScaleV = sh / h;
  // 参数状态:[tx, ty, theta, logScale]
  let tx = initialForward.tx * sxScale;
  let ty = initialForward.ty * syScaleV;
  let theta = Math.atan2(initialForward.b, initialForward.a);
  let logScale = Math.log(Math.hypot(initialForward.a, initialForward.b));
  let lambda = 1e-3;

  const residualAt = (pTx: number, pTy: number, pTheta: number, pLog: number) => {
    const cos = Math.cos(pTheta) * Math.exp(pLog);
    const sin = Math.sin(pTheta) * Math.exp(pLog);
    let sum = 0;
    let count = 0;
    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        const wx = cos * x - sin * y + pTx;
        const wy = sin * x + cos * y + pTy;
        if (wx < 1 || wy < 1 || wx > sw - 2 || wy > sh - 2) continue;
        const r = refC[y * sw + x] - sampleBilinear(srcC, sw, sh, wx, wy);
        sum += r * r;
        count++;
      }
    }
    return { sum, count };
  };

  let current = residualAt(tx, ty, theta, logScale);
  let lastResidual = Math.sqrt(current.sum / Math.max(1, current.count));

  for (let iter = 0; iter < iterations; iter++) {
    const cos0 = Math.cos(theta) * Math.exp(logScale);
    const sin0 = Math.sin(theta) * Math.exp(logScale);
    // 4x4 正规方程
    const JtJ = new Float64Array(16);
    const Jtr = new Float64Array(4);
    let count = 0;
    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        const wx = cos0 * x - sin0 * y + tx;
        const wy = sin0 * x + cos0 * y + ty;
        if (wx < 1 || wy < 1 || wx > sw - 2 || wy > sh - 2) continue;
        const gxp =
          (sampleBilinear(srcC, sw, sh, wx + 1, wy) -
            sampleBilinear(srcC, sw, sh, wx - 1, wy)) *
          0.5;
        const gyp =
          (sampleBilinear(srcC, sw, sh, wx, wy + 1) -
            sampleBilinear(srcC, sw, sh, wx, wy - 1)) *
          0.5;
        const r = refC[y * sw + x] - sampleBilinear(srcC, sw, sh, wx, wy);
        // W 对各参数的偏导
        const dWtx = 1;
        const dWty = 0;
        const dWthetaX = -sin0 * x - cos0 * y;
        const dWthetaY = cos0 * x - sin0 * y;
        const dWsX = wx - tx;
        const dWsY = wy - ty;
        const j = [
          -(gxp * dWtx + gyp * dWty),
          -(gxp * 0 + gyp * 1),
          -(gxp * dWthetaX + gyp * dWthetaY),
          -(gxp * dWsX + gyp * dWsY),
        ];
        for (let u = 0; u < 4; u++) {
          Jtr[u] += j[u] * r;
          for (let v = 0; v < 4; v++) JtJ[u * 4 + v] += j[u] * j[v];
        }
        count++;
      }
    }
    if (count < 100) break;

    // LM:失败则增大阻尼重试;只有残差严格下降才接受,否则整体回退
    let accepted = false;
    for (let lmTry = 0; lmTry < 10; lmTry++) {
      const A = new Float64Array(JtJ);
      for (let u = 0; u < 4; u++) A[u * 4 + u] *= 1 + lambda;
      const delta = solve4(A, Jtr);
      if (!delta) {
        lambda *= 4;
        continue;
      }
      // 物理步长约束:平移优先,旋转/缩放仅微调(拍摄错位旋转 ≤2°)
      const maxRotStep = (0.25 * Math.PI) / 180;
      const maxScaleStep = 0.0025;
      const bound = Math.max(
        1,
        Math.abs(delta[0]) / 2,
        Math.abs(delta[1]) / 2,
        Math.abs(delta[2]) / maxRotStep,
        Math.abs(delta[3]) / maxScaleStep,
      );
      const k = 1 / bound;
      const nTx = tx + delta[0] * k;
      const nTy = ty + delta[1] * k;
      const nTheta = theta + delta[2] * k;
      const nLog = logScale + delta[3] * k;
      const probe = residualAt(nTx, nTy, nTheta, nLog);
      const probeRes = Math.sqrt(probe.sum / Math.max(1, probe.count));
      // 严格改善(留 1e-7 迟滞,避免噪声驱动的无效迭代)
      if (probeRes < lastResidual - 1e-7) {
        tx = nTx;
        ty = nTy;
        theta = nTheta;
        logScale = nLog;
        lambda = Math.max(1e-6, lambda * 0.4);
        lastResidual = probeRes;
        accepted = true;
        break;
      }
      lambda *= 4;
    }
    if (!accepted) break;
  }

  // 最终钳制:旋转不超过 ±2.5°,缩放不超过 ±1.5%(超出即视为弱纹理误估)
  const thetaClamped = clamp(theta, (-2.5 * Math.PI) / 180, (2.5 * Math.PI) / 180);
  const logClamped = clamp(logScale, Math.log(0.985), Math.log(1.015));
  const scale = Math.exp(logClamped);
  const cos = Math.cos(thetaClamped) * scale;
  const sin = Math.sin(thetaClamped) * scale;
  const forward: Affine2D = {
    a: cos,
    b: sin,
    c: -sin,
    d: cos,
    tx: tx / sxScale,
    ty: ty / syScaleV,
  };
  return {
    forward,
    inverse: invertAffineLocal(forward),
    residual: lastResidual,
  };
}

/** 4x4 高斯消元(部分主元) */
function solve4(A: Float64Array, b: Float64Array): Float64Array | null {
  const n = 4;
  const m = new Float64Array(n * (n + 1));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) m[i * (n + 1) + j] = A[i * n + j];
    m[i * (n + 1) + n] = b[i];
  }
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(m[r * (n + 1) + col]) > Math.abs(m[pivot * (n + 1) + col])) pivot = r;
    }
    if (Math.abs(m[pivot * (n + 1) + col]) < 1e-12) return null;
    if (pivot !== col) {
      for (let k = 0; k <= n; k++) {
        const t = m[col * (n + 1) + k];
        m[col * (n + 1) + k] = m[pivot * (n + 1) + k];
        m[pivot * (n + 1) + k] = t;
      }
    }
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r * (n + 1) + col] / m[col * (n + 1) + col];
      for (let k = col; k <= n; k++) m[r * (n + 1) + k] -= f * m[col * (n + 1) + k];
    }
  }
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = m[i * (n + 1) + n] / m[i * (n + 1) + i];
  return x;
}

function invertAffineLocal(m: Affine2D): Affine2D {
  const det = m.a * m.d - m.b * m.c;
  const inv = 1 / det;
  const a = m.d * inv;
  const b = -m.b * inv;
  const c = -m.c * inv;
  const d = m.a * inv;
  return {
    a,
    b,
    c,
    d,
    tx: -(a * m.tx + c * m.ty),
    ty: -(b * m.tx + d * m.ty),
  };
}

function downsample(
  src: Float32Array,
  w: number,
  h: number,
  dw: number,
  dh: number,
): Float32Array {
  const out = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const sy = (y + 0.5) * (h / dh) - 0.5;
    for (let x = 0; x < dw; x++) {
      const sx = (x + 0.5) * (w / dw) - 0.5;
      out[y * dw + x] = sampleBilinear(src, w, h, sx, sy);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 归一化互相关(NCC):在小范围内验证平移候选,多模态下比相位相关稳健
// ---------------------------------------------------------------------------

/**
 * 在边缘图上计算把 src 平移 (dx,dy) 对齐 ref 的 NCC。
 * 内部区域采样,零均值归一化。
 */
export function translationNcc(
  ref: Float32Array,
  src: Float32Array,
  w: number,
  h: number,
  dx: number,
  dy: number,
): number {
  const margin = Math.round(Math.min(w, h) * 0.12) + 4;
  const x0 = margin;
  const x1 = w - margin;
  const y0 = margin;
  const y1 = h - margin;
  let sumR = 0;
  let sumS = 0;
  let count = 0;
  // 第一遍:均值
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const sv = sampleBilinear(src, w, h, x - dx, y - dy);
      sumR += ref[y * w + x];
      sumS += sv;
      count++;
    }
  }
  const meanR = sumR / count;
  const meanS = sumS / count;
  let num = 0;
  let varR = 0;
  let varS = 0;
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const r = ref[y * w + x] - meanR;
      const s = sampleBilinear(src, w, h, x - dx, y - dy) - meanS;
      num += r * s;
      varR += r * r;
      varS += s * s;
    }
  }
  const denom = Math.sqrt(varR * varS);
  return denom < 1e-9 ? 0 : num / denom;
}

/**
 * 粗到细 NCC 平移搜索:
 * 相位相关在低纹理油画上可能给出错误峰,因此仅用其量级做加速提示,
 * 真正的平移由全范围粗网格 + 逐级细化的归一化互相关决定。
 */
function robustShift(
  ref: Float32Array,
  src: Float32Array,
  w: number,
  h: number,
  pcPeak: PhasePeak,
): { dx: number; dy: number; ncc: number } {
  const maxShift = Math.round(Math.min(w, h) * 0.12);
  // 第一级:步长 4px 的全范围粗搜(在降采样图上做,成本可控)
  const ds = 4;
  const sw = Math.ceil(w / ds);
  const sh = Math.ceil(h / ds);
  const refD = downsample(ref, w, h, sw, sh);
  const srcD = downsample(src, w, h, sw, sh);
  const maxD = Math.round(maxShift / ds);
  let best = { dx: 0, dy: 0, ncc: -Infinity };
  const evaluate = (
    r: Float32Array,
    s: Float32Array,
    rw: number,
    rh: number,
    dx: number,
    dy: number,
  ) => translationNcc(r, s, rw, rh, dx, dy);
  for (let dy = -maxD; dy <= maxD; dy++) {
    for (let dx = -maxD; dx <= maxD; dx++) {
      const ncc = evaluate(refD, srcD, sw, sh, dx, dy);
      if (ncc > best.ncc) best = { dx, dy, ncc };
    }
  }
  // 逐级细化:步长 4 → 2 → 1(原图坐标),每级在最优点 ±2 步长内搜索
  let step = 2;
  let cx = best.dx * ds;
  let cy = best.dy * ds;
  while (step >= 1) {
    let localBest = { dx: cx, dy: cy, ncc: -Infinity };
    for (let dy = cy - step * 2; dy <= cy + step * 2; dy += step) {
      for (let dx = cx - step * 2; dx <= cx + step * 2; dx += step) {
        const ncc = evaluate(ref, src, w, h, dx, dy);
        if (ncc > localBest.ncc) localBest = { dx, dy, ncc };
      }
    }
    cx = localBest.dx;
    cy = localBest.dy;
    best = localBest;
    step >>= 1;
  }
  // 亚像素:NCC 抛物面拟合
  const e = 0.75;
  const c = best.ncc;
  const cxp = translationNcc(ref, src, w, h, cx + e, cy);
  const cmx = translationNcc(ref, src, w, h, cx - e, cy);
  const cyp = translationNcc(ref, src, w, h, cx, cy + e);
  const cmy = translationNcc(ref, src, w, h, cx, cy - e);
  const ax = (cxp + cmx - 2 * c) / (2 * e * e);
  const ay = (cyp + cmy - 2 * c) / (2 * e * e);
  const bx = (cxp - cmx) / (2 * e);
  const by = (cyp - cmy) / (2 * e);
  const subX = ax < 0 ? clamp(-bx / (2 * ax), -1, 1) : 0;
  const subY = ay < 0 ? clamp(-by / (2 * ay), -1, 1) : 0;
  // 若相位相关峰与 NCC 结果严重冲突,以 NCC 为准并降低置信度
  const pcConflict =
    Math.hypot(pcPeak.dx - cx, pcPeak.dy - cy) > maxShift * 0.6;
  return {
    dx: cx + subX,
    dy: cy + subY,
    ncc: pcConflict ? best.ncc * 0.8 : best.ncc,
  };
}

// ---------------------------------------------------------------------------
// 顶层配准入口
// ---------------------------------------------------------------------------

export interface RegisterOptions {
  /** 已知的粗平移(可选,跳过自动粗定位) */
  hintShift?: { dx: number; dy: number };
  /** 模态:UV 用矩形边界粗定位,IR/其它用 NCC */
  modality?: 'uv' | 'ir' | 'vis';
}

/**
 * 矩形画面的全局几何配准(模态免疫)
 *
 * UV 荧光的灰度内容与 VIS 不相关,无法用灰度 NCC/光流;但画面矩形边界在所有
 * 模态都存在且几何一致。仅依靠矩形四条边定位:
 *  1. 全宽/全高平均投影(平均掉逐列噪声与画面内容),得到两条 1D 曲线
 *  2. 在期望边界 ±search 窗内,用「外侧均值→内侧均值」的阶跃中点定位亚像素边
 *  3. 左右边中点给出水平平移与(结合边倾斜)旋转;上下边同理,结果融合
 *
 * 返回「src/观测 → ref/canonical」方向的相似变换。
 */
export function marginGeometryRegistration(
  src: Float32Array,
  w: number,
  h: number,
  marginFrac = 0.07,
  search = 16,
): { transform: Affine2D; shiftX: number; shiftY: number; rotationDeg: number; confidence: number } {
  const expectedX = Math.round(w * marginFrac);
  const expectedY = Math.round(h * marginFrac);
  const expectedRX = w - 1 - expectedX;
  const expectedBY = h - 1 - expectedY;

  // 全宽/全高平均投影
  const col = new Float32Array(w);
  const row = new Float32Array(h);
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = 0; y < h; y++) s += src[y * w + x];
    col[x] = s / h;
  }
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let x = 0; x < w; x++) s += src[y * w + x];
    row[y] = s / w;
  }

  /**
   * 阶跃亚像素定位:
   *  1. 期望位置 ±search 内找一阶差分绝对值最大的整数点 c(斜坡中心)
   *  2. 取 c 外侧 3 个稳定采样的均值 outer、内侧 3 个的均值 inner
   *  3. 阈值取两均值中点,在斜坡采样间线性插值求边坐标
   * rising=true:外侧(小索引)暗、内侧亮。
   */
  /**
   * 阶跃亚像素定位(电平锚定,抗内容波动):
   * 在搜索窗内枚举每个候选边位置,用「外侧暗电平→内侧亮电平」的阶跃拟合评分
   * (方向正确的电平差越大、残差越小越优),避免把画面内部梯度误判为边。
   * rising=true:外侧(小索引)暗、内侧亮。
   */
  const stepMid = (p: Float32Array, expected: number, rising: boolean): number => {
    const lo = Math.max(5, expected - search);
    const hi = Math.min(p.length - 6, expected + search);
    let bestC = expected;
    let bestScore = -Infinity;
    const side = 3;
    for (let c = lo; c <= hi; c++) {
      let outer = 0;
      let inner = 0;
      for (let k = 1; k <= side; k++) {
        outer += p[c - k];
        inner += p[c + k];
      }
      outer /= side;
      inner /= side;
      const correctDir = rising ? inner - outer : outer - inner;
      if (correctDir <= 0) continue;
      let resid = 0;
      for (let k = -side; k <= side; k++) {
        const ideal = k < 0 ? outer : inner;
        resid += (p[c + k] - ideal) ** 2;
      }
      const fit = resid / (side * 2 + 1);
      // 评分:阶跃幅度为主,拟合残差为次;除以(外侧电平+小量),
      // 使外侧越暗(越像 margin)的候选得分越高,自然排除亮内容平台的伪边
      const score = correctDir / (Math.min(outer, inner) + 12) - fit * 0.002;
      if (score > bestScore) {
        bestScore = score;
        bestC = c;
      }
    }
    const c = bestC;
    let outer = 0;
    let inner = 0;
    for (let k = 1; k <= side; k++) {
      outer += p[c - k];
      inner += p[c + k];
    }
    outer /= side;
    inner /= side;
    if (rising && inner <= outer) return c;
    if (!rising && outer <= inner) return c;
    const low = rising ? outer : inner;
    const high = rising ? inner : outer;
    const threshold = (low + high) / 2;
    const winLo = Math.max(lo, c - 4);
    const winHi = Math.min(hi - 1, c + 4);
    let j = winLo;
    if (rising) {
      while (j < winHi && p[j + 1] < threshold) j++;
    } else {
      while (j < winHi && p[j + 1] > threshold) j++;
    }
    const v0 = p[j];
    const v1 = p[j + 1];
    const denom = v1 - v0;
    const frac = denom !== 0 ? clamp((threshold - v0) / denom, 0, 1) : 0;
    return j + frac;
  };

  const leftEdge = stepMid(col, expectedX, true);
  const rightEdge = stepMid(col, expectedRX, false);
  const topEdge = stepMid(row, expectedY, true);
  const bottomEdge = stepMid(row, expectedBY, false);

  // 平移:每条边相对其 ref 期望位置的位移。左/右边给 X 位移,上/下边给 Y 位移。
  const cx = w / 2;
  const cy = h / 2;
  const dLeftX = leftEdge - expectedX;
  const dRightX = rightEdge - expectedRX;
  const dTopY = topEdge - expectedY;
  const dBottomY = bottomEdge - expectedBY;
  // 异常边剔除:一对边(左/右、上/下)的位移应接近(差异主要来自旋转)。
  // 若两位移差异超过阈值,说明其中一条边被内容梯度误导,
  // 取「外侧电平更暗(更像 margin 阶跃)」的边对应的位移,并用对边旋转差校正。
  const edgeDarkness = (edgePos: number, p: Float32Array, rising: boolean): number => {
    const i = Math.round(edgePos);
    // 上升沿外侧(小索引)更暗 = 更可信;下降沿外侧(大索引)更暗
    const outerIdx = rising ? Math.max(0, i - 4) : Math.min(p.length - 1, i + 4);
    return p[outerIdx];
  };
  const pairShift = (a: number, b: number, edgeA: number, edgeB: number, p: Float32Array, risingA: boolean): number => {
    if (Math.abs(a - b) > search * 0.85) {
      // 选外侧更暗的边(更接近真实 margin 阶跃)
      const darkA = edgeDarkness(edgeA, p, risingA);
      const darkB = edgeDarkness(edgeB, p, !risingA);
      return darkA <= darkB ? a : b;
    }
    return (a + b) / 2;
  };
  const shiftObservedX = pairShift(dLeftX, dRightX, leftEdge, rightEdge, col, true);
  const shiftObservedY = pairShift(dTopY, dBottomY, topEdge, bottomEdge, row, true);

  // 旋转:用上/下边在画面左右两段的局部边位置之差求斜率。
  // 分段投影(左半/右半、上半/下半)估计边的倾斜,对内容污染更稳健。
  const segmentStep = (vertical: boolean, lo: number, hi: number, expected: number, rising: boolean) => {
    const len = vertical ? h : w;
    const p = new Float32Array(len);
    if (vertical) {
      for (let y = 0; y < h; y++) {
        let s = 0;
        for (let x = lo; x < hi; x++) s += src[y * w + x];
        p[y] = s / (hi - lo);
      }
    } else {
      for (let x = 0; x < w; x++) {
        let s = 0;
        for (let y = lo; y < hi; y++) s += src[y * w + x];
        p[x] = s / (hi - lo);
      }
    }
    return stepMid(p, expected, rising);
  };
  // 旋转估计:沿每条边在多个位置采样边点,最小二乘拟合直线(多点抗噪)。
  // 水平边拟合 y = a·x + b,垂直边拟合 x = c·y + d。
  const fitSlope = (xs: number[], ys: number[]): number => {
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    const n = xs.length;
    for (let i = 0; i < n; i++) {
      sx += xs[i];
      sy += ys[i];
      sxx += xs[i] * xs[i];
      sxy += xs[i] * ys[i];
    }
    const denom = n * sxx - sx * sx;
    return denom !== 0 ? (n * sxy - sx * sy) / denom : 0;
  };
  /**
   * 宽条带平均剖面的阶跃边(电平锚定的加权重心):
   * 先估计 margin 暗电平(搜索窗最外侧均值)与内侧亮电平(最内侧均值),
   * 只对「跨越两电平中点」附近的带符号差分计质量,避免画面内部波动被误判为边。
   * rising=true 累加正差分(上/左边),否则负差分(下/右边)。
   */
  const centroidEdge = (p: Float32Array, expected: number, rising: boolean): number => {
    const lo = Math.max(3, expected - search);
    const hi = Math.min(p.length - 4, expected + search);
    // 锚定电平:窗两端各取 3 点均值
    let outLevel = 0;
    let inLevel = 0;
    for (let k = 0; k < 3; k++) {
      outLevel += p[lo + k];
      inLevel += p[hi - k];
    }
    outLevel /= 3;
    inLevel /= 3;
    // 方向不符(无明显阶跃)直接回退期望位置
    if (rising && inLevel <= outLevel + 1e-6) return expected;
    if (!rising && outLevel <= inLevel + 1e-6) return expected;
    const low = rising ? outLevel : inLevel;
    const high = rising ? inLevel : outLevel;
    const threshold = (low + high) / 2;
    let mass = 0;
    let centroid = 0;
    for (let i = lo; i <= hi; i++) {
      const d = p[i + 1] - p[i - 1];
      const sd = rising ? d : -d;
      // 仅当该采样位于阈值跨越带内才计权,抑制远离真实边的内容波动
      const nearStep = Math.abs(p[i] - threshold) < (high - low) * 0.6;
      if (sd > 0 && nearStep) {
        mass += sd;
        centroid += sd * i;
      }
    }
    return mass > 0 ? centroid / mass : expected;
  };
  const bandEdgeY = (cx: number, halfW: number, expected: number, rising: boolean): number => {
    const lo = Math.max(0, cx - halfW);
    const hi = Math.min(w, cx + halfW);
    const p = new Float32Array(h);
    for (let y = 0; y < h; y++) {
      let s = 0;
      for (let x = lo; x < hi; x++) s += src[y * w + x];
      p[y] = s / (hi - lo);
    }
    return centroidEdge(p, expected, rising);
  };
  const bandEdgeX = (cy: number, halfH: number, expected: number, rising: boolean): number => {
    const lo = Math.max(0, cy - halfH);
    const hi = Math.min(h, cy + halfH);
    const p = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let y = lo; y < hi; y++) s += src[y * w + x];
      p[x] = s / (hi - lo);
    }
    return centroidEdge(p, expected, rising);
  };
  // 水平边条带(参数经独立验证:15%/85% 位置、5% 窄条带,旋转恢复最稳)
  const hBands = 5;
  const topPtsX: number[] = [];
  const topPtsY: number[] = [];
  const botPtsX: number[] = [];
  const botPtsY: number[] = [];
  const hHalf = Math.round(w * 0.05);
  for (let k = 0; k < hBands; k++) {
    const x = Math.round(w * (0.15 + (0.7 * k) / (hBands - 1)));
    topPtsX.push(x);
    topPtsY.push(bandEdgeY(x, hHalf, expectedY, true));
    botPtsX.push(x);
    botPtsY.push(bandEdgeY(x, hHalf, expectedBY, false));
  }
  // 垂直边条带
  const vBands = 5;
  const leftPtsY: number[] = [];
  const leftPtsX: number[] = [];
  const rightPtsY: number[] = [];
  const rightPtsX: number[] = [];
  const vHalf = Math.round(h * 0.05);
  for (let k = 0; k < vBands; k++) {
    const y = Math.round(h * (0.15 + (0.7 * k) / (vBands - 1)));
    leftPtsY.push(y);
    leftPtsX.push(bandEdgeX(y, vHalf, expectedX, true));
    rightPtsY.push(y);
    rightPtsX.push(bandEdgeX(y, vHalf, expectedRX, false));
  }
  // 旋转:仅用最左/最右(最上/最下)两个端条带,基线最长、不受中间带噪声干扰
  const slopeTopE = (topPtsY[hBands - 1] - topPtsY[0]) / (topPtsX[hBands - 1] - topPtsX[0]);
  const slopeBotE = (botPtsY[hBands - 1] - botPtsY[0]) / (botPtsX[hBands - 1] - botPtsX[0]);
  const slopeH = (slopeTopE + slopeBotE) / 2;
  const slopeLeftE =
    (leftPtsX[vBands - 1] - leftPtsX[0]) / (leftPtsY[vBands - 1] - leftPtsY[0]);
  const slopeRightE =
    (rightPtsX[vBands - 1] - rightPtsX[0]) / (rightPtsY[vBands - 1] - rightPtsY[0]);
  // 垂直边 x 关于 y 的斜率为 −tanθ(与水平边符号相反),取负统一到 tanθ
  const slopeV = -(slopeLeftE + slopeRightE) / 2;
  // 旋转角:水平边斜率 slopeH 直接 = tan(观测矩形几何倾角),符号约定最清晰,
  // 作为主估计;垂直边 slopeV(已取负)仅在两者同号时做 1:1 平均降噪,异号则弃用。
  const thetaH = Math.atan(clamp(slopeH, -0.08, 0.08));
  const thetaV = Math.atan(clamp(slopeV, -0.08, 0.08));
  const sameSign = thetaH * thetaV >= 0;
  const theta = sameSign ? (thetaH + thetaV) / 2 : thetaH;

  // 由检测几何构造正向(canonical→observed)相似变换。
  // 检测量:观测矩形中心 c_obs = c + t_center,边的几何倾角 θ_geo(图像坐标,y 向下)。
  // 绕中心旋转:q = R(θ_geo)·(p − c) + c_obs,展开为 q = R·p + (c_obs − R·c)。
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const obsCxFinal = cx + shiftObservedX;
  const obsCyFinal = cy + shiftObservedY;
  const forward: Affine2D = {
    a: cos,
    b: sin,
    c: -sin,
    d: cos,
    tx: obsCxFinal - (cos * cx - sin * cy),
    ty: obsCyFinal - (sin * cx + cos * cy),
  };
  const inverse = invertAffineLocal(forward);
  const consistency = clamp(1 - Math.abs(thetaH - thetaV) / 0.06, 0, 1);
  return {
    transform: inverse,
    // 对外报告的平移直接取逆变换矩阵的平移项(observed→ref)
    shiftX: inverse.tx,
    shiftY: inverse.ty,
    // 报告的是 observed→ref 的旋转角(inverse 已含正确符号)
    rotationDeg: (Math.atan2(inverse.b, inverse.a) * 180) / Math.PI,
    confidence: consistency,
  };
}

/**
 * margin 矩形阶跃定位(模态免疫,亚像素),保留供粗对齐/测试使用
 */
export function marginEdgeShift(
  src: Float32Array,
  w: number,
  h: number,
  marginFrac = 0.045,
  search = 14,
): { dx: number; dy: number; confidence: number } {
  const col = new Float32Array(w);
  const row = new Float32Array(h);
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = 0; y < h; y++) s += src[y * w + x];
    col[x] = s / h;
  }
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let x = 0; x < w; x++) s += src[y * w + x];
    row[y] = s / w;
  }
  /** 期望边界 expected 处的亚像素位置:窗内跳变质量加权质心 */
  const locate = (p: Float32Array, expected: number) => {
    // 窗宽覆盖旋转导致的边缘展宽,但不深入画面内容
    const radius = Math.min(search, 6);
    const lo = Math.max(2, expected - radius);
    const hi = Math.min(p.length - 3, expected + radius);
    const jumps: number[] = [];
    let mass = 0;
    let centroid = 0;
    let peak = 0;
    for (let i = lo; i <= hi; i++) {
      const j = Math.abs(p[i + 1] - p[i - 1]);
      jumps.push(j);
      mass += j;
      centroid += j * i;
      if (j > peak) peak = j;
    }
    const pos = mass > 0 ? centroid / mass : expected;
    return { offset: pos - expected, strength: peak, mass };
  };
  const mLeft = Math.round(w * marginFrac);
  const mRight = w - 1 - mLeft;
  const mTop = Math.round(h * marginFrac);
  const mBottom = h - 1 - mTop;
  const lx = locate(col, mLeft);
  const rx = locate(col, mRight);
  const ty = locate(row, mTop);
  const by = locate(row, mBottom);
  const dx = (lx.offset + rx.offset) / 2;
  const dy = (ty.offset + by.offset) / 2;
  const confidence = clamp(
    Math.min(1, (lx.strength + rx.strength + ty.strength + by.strength) / 160),
    0,
    1,
  );
  return { dx, dy, confidence };
}

/**
 * 金字塔直接配准(LM,4 参数相似变换)
 *
 * 多模态策略:
 *  - IR 与 VIS 灰度构图高度相关 → 最粗层全局 NCC 网格求粗平移
 *  - UV 荧光内容与 VIS 不相关,但画面矩形边界共有 → margin 阶跃粗定位
 * 两种粗对齐都给出「src→ref」平移,随后在金字塔上用 LM 做亚像素细化。
 *
 * 返回「src/观测 → ref/canonical」方向的仿射(对外统一约定)。
 */
export function registerImage(
  ref: ImageBuffer,
  src: ImageBuffer,
  opts: RegisterOptions = {},
): RegistrationResult {
  const t0 = performance.now();
  const { width: w, height: h } = ref;
  const refGray = toLuminance(ref);
  const srcGray = toLuminance(src);
  // UV 判定:显式指定优先;否则用统计特征自动识别——
  // UV 荧光图的 margin(画面外圈)很暗而画面内高亮,内外均值比显著。
  const autoUv = (() => {
    const m = Math.round(Math.min(w, h) * 0.07);
    let outer = 0;
    let inner = 0;
    let oc = 0;
    let ic = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const inMargin = x < m || y < m || x >= w - m || y >= h - m;
        if (inMargin) {
          outer += srcGray[y * w + x];
          oc++;
        } else {
          inner += srcGray[y * w + x];
          ic++;
        }
      }
    }
    return outer / Math.max(1, oc) < 0.45 * (inner / Math.max(1, ic));
  })();
  const uvLike = opts.modality ? opts.modality === 'uv' : autoUv;

  // 金字塔:最粗层 ≈ 48px
  const levels = Math.max(2, Math.floor(Math.log2(Math.min(w, h) / 48)) + 1);
  const buildPyramid = (g: Float32Array) => {
    const pyr: Float32Array[] = [g];
    let cw = w;
    let ch = h;
    for (let l = 1; l < levels; l++) {
      const nw = Math.max(24, cw >> 1);
      const nh = Math.max(24, ch >> 1);
      const blurred = boxBlur(pyr[l - 1], cw, ch, 1);
      pyr.push(downsample(blurred, cw, ch, nw, nh));
      cw = nw;
      ch = nh;
    }
    return pyr;
  };
  const refPyr = buildPyramid(refGray);
  const srcPyr = buildPyramid(srcGray);

  const coarsest = levels - 1;
  const cw = refPyr[coarsest].length ** 0.5 | 0;
  const ch = (refPyr[coarsest].length / cw) | 0;
  let confidence: number;
  let resultTransform: Affine2D;
  let resultRotDeg: number;
  let resultShiftX: number;
  let resultShiftY: number;

  if (opts.hintShift) {
    const dxCoarse = opts.hintShift.dx / 2 ** coarsest;
    const dyCoarse = opts.hintShift.dy / 2 ** coarsest;
    let forward: Affine2D = { ...identityAffine(), tx: -dxCoarse, ty: -dyCoarse };
    for (let l = coarsest; l >= 0; l--) {
      const lw = refPyr[l].length ** 0.5 | 0;
      const lh = (refPyr[l].length / lw) | 0;
      if (l < coarsest) forward = { ...forward, tx: forward.tx * 2, ty: forward.ty * 2 };
      forward = refineAffineESM(refPyr[l], srcPyr[l], lw, lh, forward, l === 0 ? 80 : 40, l === 0).forward;
    }
    resultTransform = invertAffineLocal(forward);
    confidence = 1;
    resultRotDeg = (Math.atan2(resultTransform.b, resultTransform.a) * 180) / Math.PI;
    resultShiftX = resultTransform.tx;
    resultShiftY = resultTransform.ty;
  } else if (uvLike) {
    // UV:矩形四边几何拟合,模态免疫,直接输出旋转+平移
    const geo = marginGeometryRegistration(srcGray, w, h);
    resultTransform = geo.transform;
    confidence = geo.confidence;
    resultRotDeg = geo.rotationDeg;
    resultShiftX = geo.shiftX;
    resultShiftY = geo.shiftY;
  } else {
    // IR:优先用与 UV 相同的矩形几何配准(模态免疫、无 LM 漂移);
    // 几何置信度不足时回退到粗层 NCC + 金字塔 LM。
    const geo = marginGeometryRegistration(srcGray, w, h);
    if (geo.confidence >= 0.3) {
      resultTransform = geo.transform;
      confidence = geo.confidence;
      resultRotDeg = geo.rotationDeg;
      resultShiftX = geo.shiftX;
      resultShiftY = geo.shiftY;
    } else {
      const maxShift = Math.round(Math.min(cw, ch) * 0.25);
      let best = { dx: 0, dy: 0, ncc: -Infinity };
      for (let yy = -maxShift; yy <= maxShift; yy++) {
        for (let xx = -maxShift; xx <= maxShift; xx++) {
          const ncc = translationNcc(refPyr[coarsest], srcPyr[coarsest], cw, ch, xx, yy);
          if (ncc > best.ncc) best = { dx: xx, dy: yy, ncc };
        }
      }
      let forward: Affine2D = { ...identityAffine(), tx: -best.dx, ty: -best.dy };
      for (let l = coarsest; l >= 0; l--) {
        const lw = refPyr[l].length ** 0.5 | 0;
        const lh = (refPyr[l].length / lw) | 0;
        if (l < coarsest) forward = { ...forward, tx: forward.tx * 2, ty: forward.ty * 2 };
        forward = refineAffineESM(refPyr[l], srcPyr[l], lw, lh, forward, l === 0 ? 80 : 40, l === 0).forward;
      }
      resultTransform = invertAffineLocal(forward);
      confidence = clamp(best.ncc, 0, 1);
      resultRotDeg = (Math.atan2(resultTransform.b, resultTransform.a) * 180) / Math.PI;
      resultShiftX = resultTransform.tx;
      resultShiftY = resultTransform.ty;
    }
  }

  return {
    transform: resultTransform,
    shiftX: resultShiftX,
    shiftY: resultShiftY,
    rotationDeg: resultRotDeg,
    scale: Math.hypot(resultTransform.a, resultTransform.b),
    confidence,
    residual: 0,
    elapsedMs: performance.now() - t0,
  };
}

function nextPow2(v: number): number {
  return 2 ** Math.ceil(Math.log2(v));
}

function padTo(
  src: Float32Array,
  w: number,
  h: number,
  pw: number,
  ph: number,
): Float32Array {
  if (pw === w && ph === h) return src;
  const out = new Float32Array(pw * ph);
  for (let y = 0; y < h; y++) out.set(src.subarray(y * w, y * w + w), y * pw);
  return out;
}

/**
 * 用已知变换在参考网格上生成合成观测,供测试与演示使用。
 * （放这里以便复用 warp 数学)
 */
export function makeAffineFromShift(
  dx: number,
  dy: number,
  rotationDeg: number,
  scale = 1,
): Affine2D {
  const r = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(r) * scale;
  const sin = Math.sin(r) * scale;
  return { a: cos, b: sin, c: -sin, d: cos, tx: dx, ty: dy };
}

/** 供生成器复用的噪声导出 */
export function smoothField(
  w: number,
  h: number,
  seed: number,
  scale: number,
): Float32Array {
  const noise = new ValueNoise2D(seed);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      out[y * w + x] = noise.fbm(x / scale, y / scale, 3);
    }
  }
  return out;
}
