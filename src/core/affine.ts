/** 仿射变换数学:组合、求逆、TRS 构造、误差评估 */
import type { Affine } from './types';

export const IDENTITY: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

export function applyAffine(m: Affine, x: number, y: number): [number, number] {
  return [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
}

/** 返回 m 的逆矩阵(对仿射恒可逆;退化时返回单位阵) */
export function invertAffine(m: Affine): Affine {
  const det = m.a * m.d - m.b * m.c;
  if (Math.abs(det) < 1e-12) return { ...IDENTITY };
  const ia = m.d / det;
  const ib = -m.b / det;
  const ic = -m.c / det;
  const id = m.a / det;
  const ie = ic * m.f - id * m.e;
  const iff = ib * m.e - ia * m.f;
  return { a: ia, b: ib, c: ic, d: id, e: ie, f: iff };
}

/** 组合:返回 applying outer after inner 的矩阵 outer ∘ inner(点先经 inner 再经 outer) */
export function composeAffine(outer: Affine, inner: Affine): Affine {
  return {
    a: outer.a * inner.a + outer.c * inner.b,
    b: outer.b * inner.a + outer.d * inner.b,
    c: outer.a * inner.c + outer.c * inner.d,
    d: outer.b * inner.c + outer.d * inner.d,
    e: outer.a * inner.e + outer.c * inner.f + outer.e,
    f: outer.b * inner.e + outer.d * inner.f + outer.f,
  };
}

/** 由 平移(tx,ty) + 旋转(弧度) + 均匀缩放 s 构造「源->目标」矩阵: p' = T · R · S · p */
export function trsAffine(tx: number, ty: number, rotRad: number, scale: number): Affine {
  const co = Math.cos(rotRad) * scale;
  const si = Math.sin(rotRad) * scale;
  // [a c e]   [cos -sin tx]
  // [b d f] = [sin  cos ty]  * scale
  return { a: co, b: si, c: -si, d: co, e: tx, f: ty };
}

export function translationAffine(tx: number, ty: number): Affine {
  return { ...IDENTITY, e: tx, f: ty };
}

/** 从矩阵提取参数(用于 UI 显示与微调) */
export function decomposeAffine(m: Affine): { tx: number; ty: number; rotDeg: number; scale: number } {
  // 线性部分列向量长度给出缩放;用 a,d 近似均匀缩放
  const sx = Math.hypot(m.a, m.b);
  const sy = Math.hypot(m.c, m.d);
  const scale = (sx + sy) / 2;
  const rotDeg = (Math.atan2(m.b, m.a) * 180) / Math.PI;
  return { tx: m.e, ty: m.f, rotDeg, scale };
}

/**
 * 评估两个「照片->canonical」仿射在照片网格点上的对齐误差(像素)。
 * 返回 mean / max / p95。
 */
export function affineError(
  est: Affine,
  gt: Affine,
  width: number,
  height: number,
  step = 48,
): { mean: number; max: number; p95: number; n: number } {
  const errs: number[] = [];
  for (let y = step / 2; y < height; y += step) {
    for (let x = step / 2; x < width; x += step) {
      const [ex, ey] = applyAffine(est, x, y);
      const [gx, gy] = applyAffine(gt, x, y);
      errs.push(Math.hypot(ex - gx, ey - gy));
    }
  }
  errs.sort((p, q) => p - q);
  if (errs.length === 0) return { mean: 0, max: 0, p95: 0, n: 0 };
  const mean = errs.reduce((s, v) => s + v, 0) / errs.length;
  const max = errs[errs.length - 1];
  const p95 = errs[Math.min(errs.length - 1, Math.floor(errs.length * 0.95))];
  return { mean, max, p95, n: errs.length };
}

/** 转成 WebGL 列优先 mat3(用于着色器 uScale/uOffset 之外的采样矩阵时备用) */
export function affineToMat3ColumnMajor(m: Affine): Float32Array {
  // GLSL mat3 列主序:列0=(a,b,0) 列1=(c,d,0) 列2=(e,f,1)
  return new Float32Array([m.a, m.b, 0, m.c, m.d, 0, m.e, m.f, 1]);
}
