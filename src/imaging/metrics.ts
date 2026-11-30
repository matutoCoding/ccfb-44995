/**
 * 精度评估:配准对齐误差 + 分割 IoU(对生成数据的真值)
 */

import {
  AccuracyMetrics,
  Affine2D,
  GroundTruth,
  RegistrationResult,
  SegClass,
  SegmentationResult,
  applyAffine,
} from './types';
import { maskIoU } from './math';

/**
 * 配准误差:
 * 真值 T:canonical → observed;配准 M:observed → canonical(理想 M=T⁻¹)。
 * 对 canonical 网格点 p,观测位置 q=T(p),经 M 映回 canonical 得 M(q),
 * 实际错位即 |M(T(p)) − p|(图像每个像素的真实对齐误差)。
 */
export function registrationError(
  trueWarp: Affine2D,
  estimated: Affine2D,
  w: number,
  h: number,
): { mean: number; max: number } {
  let sum = 0;
  let max = 0;
  let count = 0;
  const step = Math.max(8, Math.round(Math.min(w, h) / 40));
  const margin = Math.round(Math.min(w, h) * 0.08);
  for (let y = margin; y < h - margin; y += step) {
    for (let x = margin; x < w - margin; x += step) {
      const q = applyAffine(trueWarp, x, y);
      const back = applyAffine(estimated, q[0], q[1]);
      const e = Math.hypot(back[0] - x, back[1] - y);
      sum += e;
      if (e > max) max = e;
      count++;
    }
  }
  return { mean: sum / count, max };
}

export function evaluateAccuracy(
  gt: GroundTruth,
  segmentation: SegmentationResult,
  uvRegistration: RegistrationResult | undefined,
  irRegistration: RegistrationResult | undefined,
  trueUvWarp: Affine2D,
  trueIrWarp: Affine2D,
): AccuracyMetrics {
  const { width: w, height: h } = gt;
  const errs: number[] = [];
  let maxErr = 0;
  if (uvRegistration) {
    const e = registrationError(trueUvWarp, uvRegistration.transform, w, h);
    errs.push(e.mean);
    maxErr = Math.max(maxErr, e.max);
  }
  if (irRegistration) {
    const e = registrationError(trueIrWarp, irRegistration.transform, w, h);
    errs.push(e.mean);
    maxErr = Math.max(maxErr, e.max);
  }
  const meanErr = errs.length ? errs.reduce((a, b) => a + b, 0) / errs.length : 0;

  const classIoU = [SegClass.Varnish, SegClass.Retouch, SegClass.Filling].map((classId) => {
    const a = new Uint8Array(gt.labels.length);
    const b = new Uint8Array(gt.labels.length);
    for (let i = 0; i < gt.labels.length; i++) {
      a[i] = gt.labels[i] === classId ? 1 : 0;
      b[i] = segmentation.labels[i] === classId ? 1 : 0;
    }
    return { classId, iou: maskIoU(a, b) };
  });
  const retouch = classIoU.find((c) => c.classId === SegClass.Retouch)!;
  const meanIoU = classIoU.reduce((s, c) => s + c.iou, 0) / classIoU.length;

  return {
    registrationMeanErrorPx: meanErr,
    registrationMaxErrorPx: maxErr,
    // 硬指标以平均对齐误差 <2px 为准;max 放宽到 3.5px 以容纳画面边角的旋转残差
    registrationPass: meanErr < 2 && maxErr < 3.5,
    retouchIoU: retouch.iou,
    classIoU,
    meanIoU,
    iouPass: retouch.iou > 0.85,
  };
}
