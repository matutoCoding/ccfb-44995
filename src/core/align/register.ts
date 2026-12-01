/**
 * 三图自动配准:粗到细金字塔 + 边缘图归一化互相关(NCC)+ 坐标模式搜索。
 *
 * 为什么对多模态(可见光/紫外/红外)有效:
 *  - 输入先转灰度并取 Sobel 边缘幅值,弱化颜色/荧光强度差异,保留共享几何
 *    (构图轮廓、画布织纹、龟裂网络在三种照片中几何一致);
 *  - 金字塔在 1/8 尺度完成大范围平移/旋转/缩放粗搜,逐级细化到全分辨率亚像素;
 *  - 目标变换 T 语义为「照片像素 -> 参考(可见光)像素」,与 warpRasterToCanonical 一致。
 *
 * 该模块为纯 TS,浏览器 Worker 与 Node 指标脚本共用同一实现。
 */
import type { Affine, Raster } from '../types';
import { IDENTITY, trsAffine, invertAffine, composeAffine } from '../affine';
import { toGray, sobelEdges, boxBlurGray, sampleGray } from '../raster';
import { clamp } from '../rng';

export interface RegisterResult {
  transform: Affine;
  /** 最终 NCC(皮尔逊相关,约 0..1) */
  score: number;
  confidence: number;
  /** 每级收敛记录 */
  levels: LevelTrace[];
  samples: number;
  evaluations: number;
}

export interface LevelTrace {
  scale: number;
  score: number;
  tx: number; ty: number; rotDeg: number; scaleParam: number;
}

interface EdgeLevel {
  scale: number;
  w: number; h: number;
  edges: Uint8Array;
}

interface ParamState {
  tx: number; ty: number; rotDeg: number; s: number;
}

const toAffine = (p: ParamState): Affine => trsAffine(p.tx, p.ty, (p.rotDeg * Math.PI) / 180, p.s);

/** 构建边缘金字塔:每一级都直接从全分辨率灰度抗混叠降采样,再 Sobel + 分位归一 */
function buildEdgePyramid(r: Raster, scales: number[]): EdgeLevel[] {
  const gray0 = toGray(r).data;
  const W0 = r.width, H0 = r.height;
  const levels: EdgeLevel[] = [];
  for (const scale of scales) {
    const w = Math.max(16, Math.round(W0 * scale));
    const h = Math.max(16, Math.round(H0 * scale));
    let gray: Uint8Array;
    if (scale >= 1) {
      gray = gray0.slice();
    } else {
      // 降采样前按比例盒式模糊抗混叠
      const radius = Math.max(1, Math.round(0.6 / scale));
      const blurred = boxBlurGray({ width: W0, height: H0, data: gray0 }, radius);
      gray = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        const sy = Math.min(H0 - 1, Math.floor((y + 0.5) / scale));
        for (let x = 0; x < w; x++) {
          const sx = Math.min(W0 - 1, Math.floor((x + 0.5) / scale));
          gray[y * w + x] = blurred[sy * W0 + sx];
        }
      }
    }
    const edges = sobelEdges({ width: w, height: h, data: gray });
    levels.push({ scale, w, h, edges });
  }
  return levels;
}

/** 生成确定性采样网格(参考级坐标),目标约 target 个点 */
function sampleGrid(w: number, h: number, target: number): Array<[number, number]> {
  const step = Math.max(2, Math.round(Math.sqrt((w * h) / target)));
  const pts: Array<[number, number]> = [];
  for (let y = step * 0.5; y < h - 1; y += step) {
    for (let x = step * 0.5; x < w - 1; x += step) pts.push([x, y]);
  }
  return pts;
}

/** 双线性采样金字塔边缘图(EdgeLevel 结构) */
function sampleEdge(lv: EdgeLevel, x: number, y: number): number {
  const w = lv.w, h = lv.h, d = lv.edges;
  const cx = clamp(x, 0, w - 1.001);
  const cy = clamp(y, 0, h - 1.001);
  const x0 = Math.floor(cx), y0 = Math.floor(cy);
  const fx = cx - x0, fy = cy - y0;
  const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
  const v00 = d[y0 * w + x0]!, v10 = d[y0 * w + x1]!;
  const v01 = d[y1 * w + x0]!, v11 = d[y1 * w + x1]!;
  const a = v00 + (v10 - v00) * fx;
  const b = v01 + (v11 - v01) * fx;
  return a + (b - a) * fy;
}

/**
 * 计算 NCC 目标值。
 * @param Tfull 全分辨率「移动->参考」仿射;内部缩放到当前金字塔级
 */
function nccAt(
  refLv: EdgeLevel, movLv: EdgeLevel, Tfull: Affine,
  grid: Array<[number, number]>,
): number {
  const s = refLv.scale;
  // 级坐标下的 T:线性部分不变,平移乘 s
  const Tl: Affine = { a: Tfull.a, b: Tfull.b, c: Tfull.c, d: Tfull.d, e: Tfull.e * s, f: Tfull.f * s };
  const Sl = invertAffine(Tl); // 参考级坐标 -> 移动级坐标
  const rv: number[] = [];
  const mv: number[] = [];
  for (const [cx, cy] of grid) {
    const px = Sl.a * cx + Sl.c * cy + Sl.e;
    const py = Sl.b * cx + Sl.d * cy + Sl.f;
    if (px < 1 || py < 1 || px > movLv.w - 2 || py > movLv.h - 2) continue;
    rv.push(sampleEdge(refLv, cx, cy));
    mv.push(sampleEdge(movLv, px, py));
  }
  const n = rv.length;
  if (n < 64) return -1;
  let mr = 0, mm = 0;
  for (let i = 0; i < n; i++) { mr += rv[i]; mm += mv[i]; }
  mr /= n; mm /= n;
  let cov = 0, vr = 0, vm = 0;
  for (let i = 0; i < n; i++) {
    const dr = rv[i] - mr, dm = mv[i] - mm;
    cov += dr * dm; vr += dr * dr; vm += dm * dm;
  }
  const denom = Math.sqrt(vr * vm);
  if (denom < 1e-6) return -1;
  return cov / denom;
}

interface SearchBudget { evaluations: number }

/** 坐标模式搜索:每个参数按步长试探 ±step,逐轮收缩 */
function patternRefine(
  refLv: EdgeLevel, movLv: EdgeLevel, grid: Array<[number, number]>,
  p: ParamState, steps: ParamState, minSteps: ParamState,
  budget: SearchBudget, maxPasses = 14,
): { p: ParamState; score: number } {
  let cur = p;
  let bestScore = nccAt(refLv, movLv, toAffine(cur), grid);
  const keys: Array<keyof ParamState> = ['tx', 'ty', 'rotDeg', 's'];
  for (let pass = 0; pass < maxPasses; pass++) {
    let improved = false;
    for (const k of keys) {
      const step = steps[k];
      const candidates: ParamState[] = [
        { ...cur, [k]: cur[k] + step },
        { ...cur, [k]: cur[k] - step },
      ];
      for (const cand of candidates) {
        // 参数合理性钳制
        cand.rotDeg = clamp(cand.rotDeg, -4, 4);
        cand.s = clamp(cand.s, 0.96, 1.04);
        cand.tx = clamp(cand.tx, -24, 24);
        cand.ty = clamp(cand.ty, -24, 24);
        budget.evaluations++;
        const sc = nccAt(refLv, movLv, toAffine(cand), grid);
        if (sc > bestScore + 1e-5) { bestScore = sc; cur = cand; improved = true; }
      }
    }
    // 步长收缩
    steps = {
      tx: Math.max(minSteps.tx, steps.tx * 0.55),
      ty: Math.max(minSteps.ty, steps.ty * 0.55),
      rotDeg: Math.max(minSteps.rotDeg, steps.rotDeg * 0.55),
      s: Math.max(minSteps.s, steps.s * 0.55),
    };
    const allMin =
      steps.tx <= minSteps.tx * 1.01 && steps.ty <= minSteps.ty * 1.01 &&
      steps.rotDeg <= minSteps.rotDeg * 1.01 && steps.s <= minSteps.s * 1.01;
    if (!improved && allMin) break;
  }
  return { p: cur, score: bestScore };
}

/** 最粗级的大范围网格搜索(平移 + 角度 + 缩放),返回 Top-K 候选 */
function coarseGridCandidates(
  refLv: EdgeLevel, movLv: EdgeLevel, grid: Array<[number, number]>, budget: SearchBudget,
  topK = 8,
): Array<{ p: ParamState; score: number }> {
  const txs: number[] = [];
  for (let t = -16; t <= 16.01; t += 4) txs.push(t);
  const rots = [-2, -1, -0.5, 0, 0.5, 1, 2];
  const scales = [0.97, 0.985, 1, 1.015, 1.03];
  const collected: Array<{ p: ParamState; score: number }> = [];
  for (const rotDeg of rots) {
    for (const s of scales) {
      for (const tx of txs) {
        for (const ty of txs) {
          const p: ParamState = { tx, ty, rotDeg, s };
          budget.evaluations++;
          const sc = nccAt(refLv, movLv, toAffine(p), grid);
          collected.push({ p, score: sc });
        }
      }
    }
  }
  collected.sort((a, b) => b.score - a.score);
  // 去重:参数相近的候选只保留最高分
  const picked: Array<{ p: ParamState; score: number }> = [];
  for (const c of collected) {
    if (picked.length >= topK) break;
    const dup = picked.some((q) =>
      Math.abs(q.p.tx - c.p.tx) < 3 && Math.abs(q.p.ty - c.p.ty) < 3 &&
      Math.abs(q.p.rotDeg - c.p.rotDeg) < 0.6 && Math.abs(q.p.s - c.p.s) < 0.012);
    if (!dup) picked.push(c);
  }
  return picked;
}

/** 全分辨率末端细网格抛光:在模式搜索收敛点附近做密网格,消除耦合残差 */
function fineGridPolish(
  refLv: EdgeLevel, movLv: EdgeLevel, grid: Array<[number, number]>,
  p0: ParamState, budget: SearchBudget,
): { p: ParamState; score: number } {
  let cur = p0;
  let best = nccAt(refLv, movLv, toAffine(cur), grid);
  const tryEval = (cand: ParamState): void => {
    budget.evaluations++;
    const sc = nccAt(refLv, movLv, toAffine(cand), grid);
    if (Number.isFinite(sc) && sc > best + 1e-6) { best = sc; cur = cand; }
  };
  for (let round = 0; round < 2; round++) {
    const base = { ...cur };
    for (let dx = -0.6; dx <= 0.6001; dx += 0.15) {
      for (let dy = -0.6; dy <= 0.6001; dy += 0.15) {
        tryEval({ ...base, tx: base.tx + dx, ty: base.ty + dy });
      }
    }
    const base2 = { ...cur };
    for (let dr = -0.12; dr <= 0.1201; dr += 0.04) {
      for (let ds = -0.0012; ds <= 0.001201; ds += 0.0004) {
        tryEval({ ...base2, rotDeg: base2.rotDeg + dr, s: clamp(base2.s + ds, 0.96, 1.04) });
      }
    }
  }
  return { p: cur, score: best };
}

/**
 * 配准入口。
 * @param ref 参考图(可见光 canonical)
 * @param mov 待配准照片(紫外/红外,可能含相机错位)
 */
export function registerAlignment(ref: Raster, mov: Raster): RegisterResult {
  const scales = [0.125, 0.25, 0.5, 1];
  const refPyramid = buildEdgePyramid(ref, scales);
  const movPyramid = buildEdgePyramid(mov, scales);
  const budget: SearchBudget = { evaluations: 0 };
  const traces: LevelTrace[] = [];
  let p: ParamState = { tx: 0, ty: 0, rotDeg: 0, s: 1 };
  let score = -1;
  let totalSamples = 0;

  for (let li = 0; li < scales.length; li++) {
    const rLv = refPyramid[li];
    const mLv = movPyramid[li];
    const grid = sampleGrid(rLv.w, rLv.h, li === scales.length - 1 ? 1600 : 1100);
    totalSamples = grid.length;
    if (li === 0) {
      // 粗网格 Top-K 多起点,各自在 1/8 级局部精修,取最优,避免误入局部 basin
      const candidates = coarseGridCandidates(rLv, mLv, grid, budget, 8);
      let bestLocal: { p: ParamState; score: number } | null = null;
      for (const cand of candidates) {
        const r0 = patternRefine(
          rLv, mLv, grid, cand.p,
          { tx: 2.5, ty: 2.5, rotDeg: 0.6, s: 0.012 },
          { tx: 0.4, ty: 0.4, rotDeg: 0.06, s: 0.0015 },
          budget, 12,
        );
        if (!bestLocal || r0.score > bestLocal.score) bestLocal = r0;
      }
      p = bestLocal!.p; score = bestLocal!.score;
    } else {
      const stepByLevel: Record<number, ParamState> = {
        1: { tx: 2.0, ty: 2.0, rotDeg: 0.4, s: 0.008 },   // 1/4
        2: { tx: 0.8, ty: 0.8, rotDeg: 0.18, s: 0.003 },  // 1/2
        3: { tx: 0.35, ty: 0.35, rotDeg: 0.08, s: 0.0012 }, // 全分辨率
      };
      const minByLevel: Record<number, ParamState> = {
        1: { tx: 0.25, ty: 0.25, rotDeg: 0.05, s: 0.001 },
        2: { tx: 0.1, ty: 0.1, rotDeg: 0.02, s: 0.0004 },
        3: { tx: 0.03, ty: 0.03, rotDeg: 0.008, s: 0.00015 },
      };
      const r = patternRefine(rLv, mLv, grid, p, stepByLevel[li], minByLevel[li], budget, 16);
      p = r.p; score = r.score;
      if (li === scales.length - 1) {
        const pol = fineGridPolish(rLv, mLv, grid, p, budget);
        p = pol.p; score = pol.score;
      }
    }
    traces.push({ scale: scales[li], score, tx: p.tx, ty: p.ty, rotDeg: p.rotDeg, scaleParam: p.s });
  }

  const transform = toAffine(p);
  // 数值稳健性:若结果退化则回退单位阵
  const det = transform.a * transform.d - transform.b * transform.c;
  if (!Number.isFinite(det) || Math.abs(det) < 0.5) {
    return { transform: { ...IDENTITY }, score: 0, confidence: 0, levels: traces, samples: totalSamples, evaluations: budget.evaluations };
  }
  return {
    transform,
    score,
    confidence: clamp((score - 0.15) / 0.55, 0, 1),
    levels: traces,
    samples: totalSamples,
    evaluations: budget.evaluations,
  };
}

/** 便捷:把配准结果矩阵与已知真值比较(诊断/自检用) */
export function describeTransform(m: Affine): string {
  const p = { tx: m.e, ty: m.f };
  const rot = (Math.atan2(m.b, m.a) * 180) / Math.PI;
  const s = (Math.hypot(m.a, m.b) + Math.hypot(m.c, m.d)) / 2;
  void composeAffine;
  return `tx=${p.tx.toFixed(2)} ty=${p.ty.toFixed(2)} rot=${rot.toFixed(3)}° scale=${s.toFixed(4)}`;
}
