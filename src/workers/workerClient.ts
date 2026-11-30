/**
 * 成像 Worker 的 Promise 化客户端
 */
import type { WorkerRequest, WorkerResponse } from './imaging.worker';
import type {
  AccuracyMetrics,
  Affine2D,
  Contour,
  ImageBuffer,
  ImageKind,
  RegistrationResult,
  SegmentationResult,
  SolventType,
} from '../imaging/types';
import type { SerializedDataset } from './imaging.worker';

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./imaging.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (ev: MessageEvent<WorkerResponse & { reqId?: number }>) => {
      const id = (ev.data as { reqId?: number }).reqId;
      if (id === undefined) return;
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (ev.data.type === 'error') {
        p.reject(new Error((ev.data as { message: string }).message));
      } else {
        p.resolve(ev.data as never);
      }
    };
    worker.onerror = (e) => {
      for (const [, p] of pending) p.reject(new Error(e.message));
      pending.clear();
    };
  }
  return worker;
}

function call<R extends WorkerResponse>(req: WorkerRequest): Promise<R> {
  const id = ++seq;
  return new Promise<R>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: never) => void, reject });
    getWorker().postMessage({ ...req, reqId: id });
  });
}

export const workerApi = {
  generate(seed: number, size: number) {
    return call<Extract<WorkerResponse, { type: 'generated' }>>({ type: 'generate', seed, size });
  },
  register(
    vis: ImageBuffer,
    src: ImageBuffer,
    kind: ImageKind,
    manualAdjust?: { dx: number; dy: number; rotationDeg: number },
  ) {
    return call<Extract<WorkerResponse, { type: 'registered' }>>({ type: 'register', vis, src, kind, manualAdjust });
  },
  warp(img: ImageBuffer, transform: Affine2D) {
    return call<Extract<WorkerResponse, { type: 'warped' }>>({ type: 'warp', img, transform });
  },
  segment(uv: ImageBuffer, intensityGain?: number) {
    return call<Extract<WorkerResponse, { type: 'segmented' }>>({ type: 'segment', uv, intensityGain });
  },
  cleaning(
    vis: ImageBuffer,
    yellowing: Float32Array,
    solvent: SolventType,
    minutes: number,
  ) {
    return call<Extract<WorkerResponse, { type: 'cleaned' }>>({ type: 'cleaning', vis, yellowing, solvent, minutes });
  },
  damage(
    vis: ImageBuffer,
    contours: Contour[],
    trueDamage?: Uint8Array,
    seed?: number,
  ) {
    return call<Extract<WorkerResponse, { type: 'damaged' }>>({ type: 'damage', vis, contours, trueDamage, seed });
  },
  rasterize(
    contours: Contour[],
    width: number,
    height: number,
    base: Uint8Array,
  ) {
    return call<Extract<WorkerResponse, { type: 'rasterized' }>>({ type: 'rasterize', contours, width, height, base });
  },
  accuracy(input: {
    gt: import('../imaging/types').GroundTruth;
    seg: SegmentationResult;
    uvReg?: RegistrationResult;
    irReg?: RegistrationResult;
    uvWarp: Affine2D;
    irWarp: Affine2D;
  }) {
    return call<Extract<WorkerResponse, { type: 'accuracy' }>>({ type: 'accuracy', ...input });
  },
};
