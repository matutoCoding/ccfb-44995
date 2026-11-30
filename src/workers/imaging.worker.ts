/**
 * 图像处理 Web Worker:所有重计算(生成、配准、分割、清洗/缺损模拟)在后台线程运行,
 * 主线程仅负责 UI 与 IndexedDB。TypedArray 通过 Transferable 零拷贝传输。
 */
import { generateSyntheticPainting, SyntheticDataset } from '../imaging/generator';
import { registerImage } from '../imaging/registration';
import { warpImageRGBA } from '../imaging/math';
import { segmentFluorescence, rasterizeContours } from '../imaging/segmentation';
import { simulateCleaning, simulateRetouchRemoval, removalFraction } from '../imaging/simulation';
import { evaluateAccuracy } from '../imaging/metrics';
import {
  Affine2D,
  Contour,
  ImageBuffer,
  ImageKind,
  SegClass,
  SolventType,
  identityAffine,
  composeAffine,
} from '../imaging/types';

export type WorkerRequest =
  | { type: 'generate'; seed: number; size: number }
  | {
      type: 'register';
      vis: ImageBuffer;
      src: ImageBuffer;
      kind: ImageKind;
      manualAdjust?: { dx: number; dy: number; rotationDeg: number };
    }
  | { type: 'warp'; img: ImageBuffer; transform: Affine2D }
  | { type: 'segment'; uv: ImageBuffer; intensityGain?: number }
  | {
      type: 'cleaning';
      vis: ImageBuffer;
      yellowing: Float32Array;
      solvent: SolventType;
      minutes: number;
    }
  | {
      type: 'damage';
      vis: ImageBuffer;
      contours: Contour[];
      trueDamage?: Uint8Array;
      seed?: number;
    }
  | { type: 'rasterize'; contours: Contour[]; width: number; height: number; base: Uint8Array }
  | {
      type: 'accuracy';
      gt: import('../imaging/types').GroundTruth;
      seg: import('../imaging/types').SegmentationResult;
      uvReg?: import('../imaging/types').RegistrationResult;
      irReg?: import('../imaging/types').RegistrationResult;
      uvWarp: Affine2D;
      irWarp: Affine2D;
    };

export type WorkerResponse =
  | { type: 'generated'; dataset: SerializedDataset }
  | { type: 'registered'; result: import('../imaging/types').RegistrationResult; aligned: ImageBuffer }
  | { type: 'warped'; image: ImageBuffer }
  | { type: 'segmented'; result: import('../imaging/types').SegmentationResult }
  | { type: 'cleaned'; image: ImageBuffer; removal: number }
  | { type: 'damaged'; image: ImageBuffer; damageMask: Uint8Array; areaPx: number }
  | { type: 'rasterized'; labels: Uint8Array }
  | { type: 'accuracy'; metrics: import('../imaging/types').AccuracyMetrics }
  | { type: 'error'; message: string };

/** 生成数据集的可传输序列化形式(真值与各平面一并交给主线程存档) */
export interface SerializedDataset {
  size: number;
  seed: number;
  vis: ImageBuffer;
  uv: ImageBuffer;
  ir: ImageBuffer;
  cleanVis: ImageBuffer;
  gtLabels: Uint8Array;
  varnishThickness: Float32Array;
  craquelure: Uint8Array;
  damageMask: Uint8Array;
  uvWarp: Affine2D;
  irWarp: Affine2D;
  retouchRegionCount: number;
  fillingRegionCount: number;
  yellowingBase: number;
  regions: import('../imaging/generator').SyntheticDataset['regions'];
}

function serialize(ds: SyntheticDataset): SerializedDataset {
  return {
    size: ds.size,
    seed: ds.seed,
    vis: ds.vis,
    uv: ds.uv,
    ir: ds.ir,
    cleanVis: ds.cleanVis,
    gtLabels: ds.gt.labels,
    varnishThickness: ds.varnishThickness,
    craquelure: ds.craquelure.data,
    damageMask: ds.damageMask.data,
    uvWarp: ds.uvWarp,
    irWarp: ds.irWarp,
    retouchRegionCount: ds.gt.retouchRegionCount,
    fillingRegionCount: ds.gt.fillingRegionCount,
    yellowingBase: ds.gt.varnishYellowing,
    regions: ds.regions,
  };
}

self.onmessage = (ev: MessageEvent<WorkerRequest & { reqId?: number }>) => {
  const req = ev.data;
  const reqId = req.reqId;
  // 回传时附加 reqId,供客户端匹配 Promise
  const reply = (payload: WorkerResponse) => self.postMessage({ ...payload, reqId });
  try {
    switch (req.type) {
      case 'generate': {
        const ds = generateSyntheticPainting({ seed: req.seed, size: req.size });
        reply({ type: 'generated', dataset: serialize(ds) });
        break;
      }
      case 'register': {
        let reg = registerImage(req.vis, req.src, { modality: req.kind });
        if (req.manualAdjust) {
          // 手动微调:在自动配准基础上叠加平移/旋转(observed→ref 方向组合)
          const adjust: Affine2D = {
            a: Math.cos((-req.manualAdjust.rotationDeg * Math.PI) / 180),
            b: Math.sin((-req.manualAdjust.rotationDeg * Math.PI) / 180),
            c: -Math.sin((-req.manualAdjust.rotationDeg * Math.PI) / 180),
            d: Math.cos((-req.manualAdjust.rotationDeg * Math.PI) / 180),
            tx: req.manualAdjust.dx,
            ty: req.manualAdjust.dy,
          };
          const composed = composeAffine(adjust, reg.transform);
          reg = { ...reg, transform: composed, shiftX: composed.tx, shiftY: composed.ty };
        }
        const aligned = warpImageRGBA(req.src, reg.transform);
        reply({ type: 'registered', result: reg, aligned });
        break;
      }
      case 'warp': {
        reply({ type: 'warped', image: warpImageRGBA(req.img, req.transform) });
        break;
      }
      case 'segment': {
        const result = segmentFluorescence(req.uv, { intensityGain: req.intensityGain });
        reply({ type: 'segmented', result });
        break;
      }
      case 'cleaning': {
        const out = simulateCleaning({
          vis: req.vis,
          yellowing: req.yellowing,
          solvent: req.solvent,
          minutes: req.minutes,
        });
        reply({
          type: 'cleaned',
          image: out.image,
          removal: out.removal,
        });
        break;
      }
      case 'damage': {
        const out = simulateRetouchRemoval({
          vis: req.vis,
          retouchContours: req.contours,
          trueDamage: req.trueDamage,
          seed: req.seed,
        });
        reply({
          type: 'damaged',
          image: out.image,
          damageMask: out.damageMask,
          areaPx: out.areaPx,
        });
        break;
      }
      case 'rasterize': {
        const labels = rasterizeContours(req.contours, req.width, req.height, req.base);
        reply({ type: 'rasterized', labels });
        break;
      }
      case 'accuracy': {
        const metrics = evaluateAccuracy(
          req.gt,
          req.seg,
          req.uvReg,
          req.irReg,
          req.uvWarp,
          req.irWarp,
        );
        reply({ type: 'accuracy', metrics });
        break;
      }
    }
  } catch (err) {
    reply({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};

// 类型占位,确保 SegClass/SolventType 等被引用(树摇友好)
export type { SegClass, SolventType };
void identityAffine;
