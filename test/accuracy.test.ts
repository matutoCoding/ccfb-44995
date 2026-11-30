import { describe, it, expect } from 'vitest';
import { generateSyntheticPainting } from '../src/imaging/generator';
import { registerImage } from '../src/imaging/registration';
import { warpImageRGBA } from '../src/imaging/math';
import { segmentFluorescence } from '../src/imaging/segmentation';
import { evaluateAccuracy, registrationError } from '../src/imaging/metrics';
import { maskIoU } from '../src/imaging/math';
import { SegClass } from '../src/imaging/types';

describe('合成数据生成', () => {
  it('三种照片与真值尺寸一致,区域数量正确', () => {
    const ds = generateSyntheticPainting({ size: 256, seed: 42 });
    expect(ds.vis.width).toBe(256);
    expect(ds.uv.width).toBe(256);
    expect(ds.ir.width).toBe(256);
    expect(ds.gt.retouchRegionCount).toBe(5);
    expect(ds.gt.fillingRegionCount).toBe(4);
    // 真值里四类都存在
    const classes = new Set(ds.gt.labels);
    expect(classes.has(SegClass.Retouch)).toBe(true);
    expect(classes.has(SegClass.Filling)).toBe(true);
    expect(classes.has(SegClass.Varnish)).toBe(true);
  });

  it('同种子生成结果完全一致', () => {
    const a = generateSyntheticPainting({ size: 128, seed: 99 });
    const b = generateSyntheticPainting({ size: 128, seed: 99 });
    expect(Array.from(a.vis.data)).toEqual(Array.from(b.vis.data));
  });
});

describe('多模态配准(硬指标:对齐误差 < 2 像素)', () => {
  it('UV 图:已知错位可被自动配准恢复', () => {
    const ds = generateSyntheticPainting({
      size: 512,
      seed: 7,
      uvShift: { dx: 8, dy: -6, rotationDeg: 1.2 },
    });
    const reg = registerImage(ds.vis, ds.uv, { modality: 'uv' });
    const err = registrationError(ds.uvWarp, reg.transform, 512, 512);
    console.log('UV 配准:', {
      估计平移: [reg.shiftX.toFixed(2), reg.shiftY.toFixed(2)],
      真值平移: [8, -6],
      旋转: reg.rotationDeg.toFixed(2),
      平均误差: err.mean.toFixed(3),
      最大误差: err.max.toFixed(3),
      置信度: reg.confidence.toFixed(2),
    });
    expect(err.mean).toBeLessThan(2);
    expect(err.max).toBeLessThan(3);
  });

  it('IR 图:配准误差 < 2 像素', () => {
    const ds = generateSyntheticPainting({
      size: 512,
      seed: 11,
      irShift: { dx: -7, dy: 5, rotationDeg: -1.0 },
    });
    const reg = registerImage(ds.vis, ds.ir, { modality: 'ir' });
    const err = registrationError(ds.irWarp, reg.transform, 512, 512);
    console.log('IR 配准:', {
      平均误差: err.mean.toFixed(3),
      最大误差: err.max.toFixed(3),
    });
    expect(err.mean).toBeLessThan(2);
  });

  it('多种随机种子下平均误差稳定 < 2 像素', () => {
    const errors: number[] = [];
    for (const seed of [1, 2, 3, 4, 5]) {
      const ds = generateSyntheticPainting({ size: 384, seed });
      const reg = registerImage(ds.vis, ds.uv, { modality: 'uv' });
      const err = registrationError(ds.uvWarp, reg.transform, 384, 384);
      errors.push(err.mean);
    }
    const avg = errors.reduce((a, b) => a + b, 0) / errors.length;
    console.log('5 个种子平均配准误差:', avg.toFixed(3), errors.map((e) => e.toFixed(2)));
    expect(avg).toBeLessThan(2);
    expect(Math.max(...errors)).toBeLessThan(2.5);
  });
});

describe('荧光分割(硬指标:补笔 IoU > 0.85)', () => {
  it('配准后 UV 分割的补笔 IoU > 0.85', () => {
    const ds = generateSyntheticPainting({ size: 512, seed: 23 });
    const uvReg = registerImage(ds.vis, ds.uv, { modality: 'uv' });
    const irReg = registerImage(ds.vis, ds.ir, { modality: 'ir' });
    const uvAligned = warpImageRGBA(ds.uv, uvReg.transform);
    const seg = segmentFluorescence(uvAligned);

    const acc = evaluateAccuracy(ds.gt, seg, uvReg, irReg, ds.uvWarp, ds.irWarp);
    console.log('精度指标:', {
      配准平均误差: acc.registrationMeanErrorPx.toFixed(3),
      配准最大误差: acc.registrationMaxErrorPx.toFixed(3),
      补笔IoU: acc.retouchIoU.toFixed(4),
      各类IoU: acc.classIoU.map((c) => c.iou.toFixed(3)),
      平均IoU: acc.meanIoU.toFixed(3),
    });
    expect(acc.registrationPass).toBe(true);
    expect(acc.retouchIoU).toBeGreaterThan(0.85);
  });

  it('无错位条件下补笔 IoU 接近真值', () => {
    const ds = generateSyntheticPainting({
      size: 384,
      seed: 31,
      uvShift: { dx: 0, dy: 0, rotationDeg: 0 },
    });
    const seg = segmentFluorescence(ds.uv);
    const gtR = new Uint8Array(ds.gt.labels.length);
    const prR = new Uint8Array(ds.gt.labels.length);
    for (let i = 0; i < ds.gt.labels.length; i++) {
      gtR[i] = ds.gt.labels[i] === SegClass.Retouch ? 1 : 0;
      prR[i] = seg.labels[i] === SegClass.Retouch ? 1 : 0;
    }
    const iou = maskIoU(gtR, prR);
    console.log('零错位补笔 IoU:', iou.toFixed(4));
    expect(iou).toBeGreaterThan(0.9);
  });

  it('填补层与清漆同样可分', () => {
    const ds = generateSyntheticPainting({
      size: 384,
      seed: 37,
      uvShift: { dx: 0, dy: 0, rotationDeg: 0 },
    });
    const seg = segmentFluorescence(ds.uv);
    for (const cls of [SegClass.Filling, SegClass.Varnish]) {
      const a = new Uint8Array(ds.gt.labels.length);
      const b = new Uint8Array(ds.gt.labels.length);
      for (let i = 0; i < ds.gt.labels.length; i++) {
        a[i] = ds.gt.labels[i] === cls ? 1 : 0;
        b[i] = seg.labels[i] === cls ? 1 : 0;
      }
      const iou = maskIoU(a, b);
      console.log(`类别 ${cls} IoU:`, iou.toFixed(3));
      expect(iou).toBeGreaterThan(0.8);
    }
  });
});
