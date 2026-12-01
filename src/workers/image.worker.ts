/**
 * 图像处理 Web Worker:程序生成、自动配准、warp、荧光分割、缺损模拟。
 * 所有重 CPU 计算都在这里执行,主线程 UI 保持流畅。
 */
import { generateDataset } from '../core/paint/generator';
import { registerAlignment } from '../core/align/register';
import { segmentFluorescence } from '../core/analysis/segment';
import { warpRasterToCanonical } from '../core/raster';
import { generateDamageLayer } from '../core/sim/damage';
import type { WorkerRequest, WorkerResponse } from '../core/workerProtocol';
import type { GeneratedDataset } from '../core/paint/generator';

interface WorkerScope {
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse, transfer?: Transferable[]) => void;
}

const ctx = self as unknown as WorkerScope;

/** 收集生成数据集中可转移的 ArrayBuffer,减少结构化克隆开销;同一 buffer 只传一次 */
function datasetTransfers(ds: GeneratedDataset): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const bufs: Transferable[] = [];
  const pushBuf = (b: ArrayBuffer | undefined): void => {
    if (b && !seen.has(b)) { seen.add(b); bufs.push(b); }
  };
  const pushR = (r: { data: ArrayBufferView } | undefined): void => {
    if (r) pushBuf(r.data.buffer as ArrayBuffer);
  };
  pushR(ds.visible); pushR(ds.uv); pushR(ds.ir);
  pushR(ds.visibleCanon); pushR(ds.uvCanon); pushR(ds.irCanon);
  pushR(ds.gt.cleanTruth);
  for (const arr of [ds.gt.label, ds.gt.retouch, ds.gt.fill, ds.gt.damage, ds.gt.varnish, ds.gt.yellowing]) {
    pushBuf(arr.buffer as ArrayBuffer);
  }
  return bufs;
}

function segTransfers(seg: ReturnType<typeof segmentFluorescence>): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const out: Transferable[] = [];
  for (const arr of [seg.label, seg.retouchMask, seg.fillMask, seg.varnishMask, seg.heat]) {
    const b = arr.buffer as ArrayBuffer;
    if (!seen.has(b)) { seen.add(b); out.push(b); }
  }
  return out;
}

ctx.onmessage = (e: MessageEvent<WorkerRequest>): void => {
  const req = e.data;
  try {
    if (req.kind === 'generate') {
      const dataset = generateDataset(req.seed);
      ctx.postMessage({ id: req.id, ok: true, kind: 'generate', dataset }, datasetTransfers(dataset));
      return;
    }
    if (req.kind === 'align') {
      const result = registerAlignment(req.ref, req.moving);
      ctx.postMessage({ id: req.id, ok: true, kind: 'align', result });
      return;
    }
    if (req.kind === 'warp') {
      const raster = warpRasterToCanonical(req.image, req.transform, req.outWidth, req.outHeight);
      ctx.postMessage({ id: req.id, ok: true, kind: 'warp', raster }, [raster.data.buffer as ArrayBuffer]);
      return;
    }
    if (req.kind === 'segment') {
      const result = segmentFluorescence(req.uvAligned, req.params);
      ctx.postMessage({ id: req.id, ok: true, kind: 'segment', result }, segTransfers(result));
      return;
    }
    if (req.kind === 'damage') {
      const raster = generateDamageLayer(req.mask, req.width, req.height, { seed: req.seed, severity: req.severity ?? 0.8 });
      ctx.postMessage({ id: req.id, ok: true, kind: 'damage', raster }, [raster.data.buffer as ArrayBuffer]);
      return;
    }
  } catch (err) {
    const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    ctx.postMessage({ id: req.id, ok: false, error: message });
  }
};
