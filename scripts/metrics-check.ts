/**
 * 硬指标验证脚本(无需浏览器):
 *   npm run metrics
 * 对多个随机种子执行与浏览器完全相同的管线:
 *   程序生成三照片+真值 -> 自动配准 -> warp -> 荧光分割 -> 与真值比对
 * 验收门槛:
 *   1) 三种图配准平均误差 < 2 px(逐种子 UV/IR 均需满足)
 *   2) 补笔分割 IoU > 0.85(逐种子)
 * 同时输出诊断 PNG 与 test-output/metrics.json。
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { generateDataset, GEN_W, GEN_H } from '../src/core/paint/generator';
import { registerAlignment } from '../src/core/align/register';
import { segmentFluorescence } from '../src/core/analysis/segment';
import { warpRasterToCanonical, maskIoU } from '../src/core/raster';
import { affineError } from '../src/core/affine';
import { composeCleanFrame } from '../src/core/sim/cleaning';
import { rgbToLab, deltaE76, heatColor } from '../src/core/color';
import { DEFAULT_SEG_PARAMS } from '../src/core/types';
import { writePNG, labelToRGBA } from './png';

const SEEDS = [1871, 2024, 7, 42, 99, 314, 2718, 1618];
const OUT = join(process.cwd(), 'test-output');

interface SeedRow {
  seed: number;
  uvMeanErr: number; uvMaxErr: number; uvP95: number; uvScore: number;
  irMeanErr: number; irMaxErr: number; irP95: number; irScore: number;
  retouchIoU: number; retouchPrecision: number; retouchRecall: number;
  fillIoU: number;
  heatCorr: number;
  dEBefore: number; dEAfter: number;
  msGenerate: number; msAlignUV: number; msAlignIR: number; msSeg: number;
  passAlign: boolean; passIoU: boolean;
}

function pearson(a: Float32Array | Uint8Array, b: Float32Array): number {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let cov = 0, va = 0, vb = 0;
  for (let i = 0; i < n; i++) { const da = a[i] - ma, db = b[i] - mb; cov += da * db; va += da * da; vb += db * db; }
  return cov / Math.sqrt(va * vb + 1e-9);
}

function meanDeltaE(a: { data: Uint8ClampedArray }, b: { data: Uint8ClampedArray }, label: Uint8Array, margin: number): number {
  let sum = 0, cnt = 0;
  for (let y = margin; y < GEN_H - margin; y += 2) {
    for (let x = margin; x < GEN_W - margin; x += 2) {
      const i = y * GEN_W + x;
      if (label[i] !== 0) continue; // 只评估原作+老清漆区域(逆模型严格成立处)
      const si = i * 4;
      const la = rgbToLab(a.data[si], a.data[si + 1], a.data[si + 2]);
      const lb = rgbToLab(b.data[si], b.data[si + 1], b.data[si + 2]);
      sum += deltaE76(la, lb); cnt++;
    }
  }
  return sum / Math.max(1, cnt);
}

function overlayIoU(alignedUV: { data: Uint8ClampedArray }, pred: Uint8Array, gt: Uint8Array): Uint8ClampedArray {
  const out = new Uint8ClampedArray(GEN_W * GEN_H * 4);
  for (let i = 0; i < GEN_W * GEN_H; i++) {
    const si = i * 4;
    const p = pred[i] === 1, g = gt[i] === 1;
    let r = alignedUV.data[si] * 0.45;
    let gg = alignedUV.data[si + 1] * 0.45;
    let b = alignedUV.data[si + 2] * 0.45;
    if (p && g) { r = 255; gg = 255; b = 255; }
    else if (g) { r = 70; gg = 255; b = 110; }
    else if (p) { r = 255; gg = 80; b = 80; }
    out[si] = r; out[si + 1] = gg; out[si + 2] = b; out[si + 3] = 255;
  }
  return out;
}

function checker(vis: { data: Uint8ClampedArray }, uv: { data: Uint8ClampedArray }, cell = 18): Uint8ClampedArray {
  const out = new Uint8ClampedArray(GEN_W * GEN_H * 4);
  for (let y = 0; y < GEN_H; y++) {
    for (let x = 0; x < GEN_W; x++) {
      const useVis = ((Math.floor(x / cell) + Math.floor(y / cell)) & 1) === 0;
      const src = useVis ? vis.data : uv.data;
      const si = (y * GEN_W + x) * 4;
      out[si] = src[si]; out[si + 1] = src[si + 1]; out[si + 2] = src[si + 2]; out[si + 3] = 255;
    }
  }
  return out;
}

function heatRGBA(heat: Float32Array): Uint8ClampedArray {
  const out = new Uint8ClampedArray(GEN_W * GEN_H * 4);
  for (let i = 0; i < heat.length; i++) {
    const [r, g, b] = heatColor(heat[i]);
    out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = b; out[i * 4 + 3] = 255;
  }
  return out;
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const rows: SeedRow[] = [];
  let allPass = true;

  for (const seed of SEEDS) {
    const dir = join(OUT, `seed-${seed}`);
    const tGen0 = performance.now();
    const ds = generateDataset(seed);
    const msGenerate = performance.now() - tGen0;

    const tUv0 = performance.now();
    const regUV = registerAlignment(ds.visible, ds.uv);
    const msAlignUV = performance.now() - tUv0;
    const errUV = affineError(regUV.transform, ds.gt.align.uv, GEN_W, GEN_H, 48);

    const tIr0 = performance.now();
    const regIR = registerAlignment(ds.visible, ds.ir);
    const msAlignIR = performance.now() - tIr0;
    const errIR = affineError(regIR.transform, ds.gt.align.ir, GEN_W, GEN_H, 48);

    const alignedUV = warpRasterToCanonical(ds.uv, regUV.transform, GEN_W, GEN_H);

    const tSeg0 = performance.now();
    const seg = segmentFluorescence(alignedUV, DEFAULT_SEG_PARAMS);
    const msSeg = performance.now() - tSeg0;
    const mRet = maskIoU(seg.retouchMask, ds.gt.retouch);
    const mFill = maskIoU(seg.fillMask, ds.gt.fill);
    const heatCorr = pearson(seg.heat, ds.gt.yellowing);

    // 清洗逆模型色差(用真值泛黄,验证模型可恢复性)
    const cleaned = composeCleanFrame(ds.visible, ds.gt.yellowing, 300, 5);
    const dEBefore = meanDeltaE(ds.visible, ds.gt.cleanTruth, ds.gt.label, 48);
    const dEAfter = meanDeltaE(cleaned, ds.gt.cleanTruth, ds.gt.label, 48);

    const passAlign = errUV.mean < 2 && errIR.mean < 2;
    const passIoU = mRet.iou > 0.85;
    if (!passAlign || !passIoU) allPass = false;
    rows.push({
      seed,
      uvMeanErr: +errUV.mean.toFixed(3), uvMaxErr: +errUV.max.toFixed(3), uvP95: +errUV.p95.toFixed(3), uvScore: +regUV.score.toFixed(3),
      irMeanErr: +errIR.mean.toFixed(3), irMaxErr: +errIR.max.toFixed(3), irP95: +errIR.p95.toFixed(3), irScore: +regIR.score.toFixed(3),
      retouchIoU: +mRet.iou.toFixed(4), retouchPrecision: +mRet.precision.toFixed(4), retouchRecall: +mRet.recall.toFixed(4),
      fillIoU: +mFill.iou.toFixed(4),
      heatCorr: +heatCorr.toFixed(3),
      dEBefore: +dEBefore.toFixed(2), dEAfter: +dEAfter.toFixed(2),
      msGenerate: Math.round(msGenerate), msAlignUV: Math.round(msAlignUV), msAlignIR: Math.round(msAlignIR), msSeg: Math.round(msSeg),
      passAlign, passIoU,
    });

    // 诊断图
    writePNG(join(dir, '01-visible.png'), ds.visible.data as Uint8ClampedArray, GEN_W, GEN_H);
    writePNG(join(dir, '02-uv-photo.png'), ds.uv.data as Uint8ClampedArray, GEN_W, GEN_H);
    writePNG(join(dir, '03-ir-photo.png'), ds.ir.data as Uint8ClampedArray, GEN_W, GEN_H);
    writePNG(join(dir, '04-uv-aligned.png'), alignedUV.data as Uint8ClampedArray, GEN_W, GEN_H);
    writePNG(join(dir, '05-gt-label.png'), labelToRGBA(ds.gt.label, [[24, 28, 38], [64, 220, 120], [255, 158, 48], [214, 224, 96]]), GEN_W, GEN_H);
    writePNG(join(dir, '06-pred-label.png'), labelToRGBA(seg.label, [[24, 28, 38], [64, 220, 120], [255, 158, 48], [214, 224, 96]]), GEN_W, GEN_H);
    writePNG(join(dir, '07-iou-overlay.png'), overlayIoU(alignedUV, seg.retouchMask, ds.gt.retouch), GEN_W, GEN_H);
    writePNG(join(dir, '08-heat.png'), heatRGBA(seg.heat), GEN_W, GEN_H);
    writePNG(join(dir, '09-checker-vis-uv.png'), checker(ds.visible, alignedUV), GEN_W, GEN_H);
    writePNG(join(dir, '10-clean-recovered.png'), cleaned.data as Uint8ClampedArray, GEN_W, GEN_H);

    console.log(
      `seed=${seed} | UV err ${errUV.mean.toFixed(2)}px(max ${errUV.max.toFixed(1)}, ncc ${regUV.score.toFixed(2)}) | ` +
      `IR err ${errIR.mean.toFixed(2)}px(max ${errIR.max.toFixed(1)}, ncc ${regIR.score.toFixed(2)}) | ` +
      `IoU ret=${mRet.iou.toFixed(4)} P=${mRet.precision.toFixed(3)} R=${mRet.recall.toFixed(3)} fill=${mFill.iou.toFixed(3)} | ` +
      `heatR=${heatCorr.toFixed(2)} dE ${dEBefore.toFixed(1)}->${dEAfter.toFixed(1)} | ` +
      `time gen ${Math.round(msGenerate)}s?ms align ${Math.round(msAlignUV)}/${Math.round(msAlignIR)} seg ${Math.round(msSeg)}ms`,
    );
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    thresholds: { alignMeanPx: 2, retouchIoU: 0.85 },
    allPass,
    meanUvMeanErr: +(rows.reduce((s, r) => s + r.uvMeanErr, 0) / rows.length).toFixed(3),
    meanIrMeanErr: +(rows.reduce((s, r) => s + r.irMeanErr, 0) / rows.length).toFixed(3),
    minRetouchIoU: +Math.min(...rows.map((r) => r.retouchIoU)).toFixed(4),
    meanRetouchIoU: +(rows.reduce((s, r) => s + r.retouchIoU, 0) / rows.length).toFixed(4),
    rows,
  };
  writeFileSync(join(OUT, 'metrics.json'), JSON.stringify(summary, null, 2), 'utf-8');
  console.log('\n================ 汇总 ================');
  console.log(`平均 UV 配准误差: ${summary.meanUvMeanErr} px(门槛 <2)`);
  console.log(`平均 IR 配准误差: ${summary.meanIrMeanErr} px(门槛 <2)`);
  console.log(`补笔 IoU 均值: ${summary.meanRetouchIoU}  最低: ${summary.minRetouchIoU}(门槛 >0.85)`);
  console.log(`逐种子门槛: ${rows.every((r) => r.passAlign && r.passIoU) ? '全部通过 ✅' : '存在未通过 ❌'}`);
  console.log(`诊断图与 metrics.json 已写入 ${OUT}`);
  if (!allPass) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(2); });
