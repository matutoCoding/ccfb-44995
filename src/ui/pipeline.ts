/**
 * 工程编排:把 Worker 管线、IndexedDB 档案与运行时 Project 状态串起来。
 * 生成的测试工程会一次性跑通 生成->配准->warp->分割->真值指标 并持久化,
 * 使档案卡片与各页面打开即有完整数据。
 */
import { idb } from '../core/db/idb';
import { workerClient } from '../core/workerClient';
import { generatedArtworkMeta } from '../core/paint/generator';
import { affineError } from '../core/affine';
import { evaluateAgainstGT } from '../core/analysis/segment';
import { rasterToPNGBlob, blobToRaster } from './imageio';
import { fileToRaster } from './imageio';
import { uid } from './dom';
import { DEFAULT_SEG_PARAMS } from '../core/types';
import type {
  Artwork, Project, AlignmentState, SegResult, GroundTruth, Role, Raster,
} from '../core/types';

export interface PipelineMetrics {
  uvMeanErr?: number; uvMaxErr?: number; uvP95?: number;
  irMeanErr?: number; irMaxErr?: number; irP95?: number;
  uvScore: number; irScore: number;
  iou?: number; precision?: number; recall?: number; fillIou?: number;
  heatCorr?: number;
}

export interface BuiltProject {
  artwork: Artwork;
  project: Project;
  metrics: PipelineMetrics;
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

const ROLES: Role[] = ['visible', 'uv', 'ir'];

/** 持久化工程可变状态(kv) + 档案元数据 */
export async function persistProject(p: Project): Promise<void> {
  await idb.kvSet(`project:${p.artwork.id}`, {
    alignment: p.alignment,
    seg: p.seg,
    editRetouch: p.editRetouch,
    editFill: p.editFill,
    gt: p.gt,
  });
  p.artwork.updatedAt = Date.now();
  await idb.putArtwork(p.artwork);
}

/** 程序化生成一套测试画作与三照片,并跑通完整分析管线 */
export async function buildGeneratedProject(
  seed: number,
  onProgress?: (msg: string) => void,
): Promise<BuiltProject> {
  onProgress?.('正在程序生成油画、画布织纹、龟裂与三种照片…');
  const genResp = await workerClient.send({ kind: 'generate', seed });
  const ds = genResp.dataset;
  const now = Date.now();
  const meta = generatedArtworkMeta(seed);
  const artwork: Artwork = { ...meta, id: uid('art'), createdAt: now, updatedAt: now };
  await idb.putArtwork(artwork);

  onProgress?.('正在把三张照片写入档案库…');
  for (const role of ROLES) {
    const raster: Raster = role === 'visible' ? ds.visible : role === 'uv' ? ds.uv : ds.ir;
    const blob = await rasterToPNGBlob(raster);
    await idb.putAsset({
      key: `${artwork.id}__${role}`, artworkId: artwork.id, role,
      width: raster.width, height: raster.height, blob, createdAt: now,
    });
  }

  onProgress?.('正在自动配准紫外/红外照片(金字塔边缘 NCC)…');
  const [uvAlign, irAlign] = await Promise.all([
    workerClient.send({ kind: 'align', ref: ds.visible, moving: ds.uv }),
    workerClient.send({ kind: 'align', ref: ds.visible, moving: ds.ir }),
  ]);
  const uvT = uvAlign.result.transform;
  const irT = irAlign.result.transform;
  const uvErr = affineError(uvT, ds.gt.align.uv, ds.visible.width, ds.visible.height, 48);
  const irErr = affineError(irT, ds.gt.align.ir, ds.visible.width, ds.visible.height, 48);

  onProgress?.('正在把紫外/红外重采样到可见光坐标…');
  const [uvWarp, irWarp] = await Promise.all([
    workerClient.send({ kind: 'warp', image: ds.uv, transform: uvT, outWidth: ds.visible.width, outHeight: ds.visible.height }),
    workerClient.send({ kind: 'warp', image: ds.ir, transform: irT, outWidth: ds.visible.width, outHeight: ds.visible.height }),
  ]);

  onProgress?.('正在进行紫外荧光分类与补笔识别…');
  const segResp = await workerClient.send({ kind: 'segment', uvAligned: uvWarp.raster, params: DEFAULT_SEG_PARAMS });
  const seg = segResp.result;
  const ev = evaluateAgainstGT(seg, ds.gt.retouch, ds.gt.fill);
  const heatCorr = pearson(seg.heat, ds.gt.yellowing);
  seg.metrics = ev;
  seg.heatCorr = heatCorr;

  const alignment: AlignmentState = {
    uv: uvT, ir: irT,
    uvScore: uvAlign.result.score, irScore: irAlign.result.score,
    uvMeanErr: uvErr.mean, uvMaxErr: uvErr.max,
    irMeanErr: irErr.mean, irMaxErr: irErr.max,
    alignedAt: Date.now(),
  };
  const project: Project = {
    artwork,
    photos: { visible: ds.visible, uv: ds.uv, ir: ds.ir },
    aligned: { uv: uvWarp.raster, ir: irWarp.raster },
    alignment,
    seg,
    editRetouch: seg.retouchMask.slice(),
    editFill: seg.fillMask.slice(),
    damageLayer: null,
    gt: ds.gt,
  };
  await persistProject(project);

  const metrics: PipelineMetrics = {
    uvMeanErr: uvErr.mean, uvMaxErr: uvErr.max, uvP95: uvErr.p95,
    irMeanErr: irErr.mean, irMaxErr: irErr.max, irP95: irErr.p95,
    uvScore: uvAlign.result.score, irScore: irAlign.result.score,
    iou: ev.iou, precision: ev.precision, recall: ev.recall,
    fillIou: (ev as { fillIoU?: number }).fillIoU,
    heatCorr,
  };
  return { artwork, project, metrics };
}

/** 从 IndexedDB 加载工程(含照片解码与状态恢复) */
export async function loadProject(id: string, known?: Artwork[]): Promise<Project | null> {
  const list = known ?? await idb.listArtworks();
  const artwork = list.find((a) => a.id === id) ?? (await idb.listArtworks()).find((a) => a.id === id);
  if (!artwork) return null;
  const photos: Project['photos'] = {};
  for (const role of ROLES) {
    const rec = await idb.getAsset(id, role);
    if (rec) photos[role] = await blobToRaster(rec.blob);
  }
  const state = await idb.kvGet<{
    alignment: AlignmentState | null; seg: SegResult | null;
    editRetouch?: Uint8Array; editFill?: Uint8Array; gt?: GroundTruth | null;
  }>(`project:${id}`);
  const seg = state?.seg ?? null;
  return {
    artwork,
    photos,
    aligned: {},
    alignment: state?.alignment ?? null,
    seg,
    editRetouch: state?.editRetouch ? new Uint8Array(state.editRetouch) : seg ? seg.retouchMask.slice() : null,
    editFill: state?.editFill ? new Uint8Array(state.editFill) : seg ? seg.fillMask.slice() : null,
    damageLayer: null,
    gt: state?.gt ?? null,
  };
}

/** 新建「导入作品」档案并保存用户选择的三张照片(归一化到 ≤1280px) */
export async function createImportedProject(
  meta: { title: string; artist: string; year: string; technique: string; widthMm: number },
  files: Partial<Record<Role, File>>,
  onProgress?: (msg: string) => void,
): Promise<Project> {
  const now = Date.now();
  const id = uid('art');
  const rasters: Partial<Record<Role, Raster>> = {};
  for (const role of ROLES) {
    const file = files[role];
    if (!file) continue;
    onProgress?.(`正在解码${role === 'visible' ? '可见光' : role === 'uv' ? '紫外' : '红外'}照片…`);
    const { raster, blob } = await fileToRaster(file, 1280);
    rasters[role] = raster;
    await idb.putAsset({ key: `${id}__${role}`, artworkId: id, role, width: raster.width, height: raster.height, blob, createdAt: now });
  }
  const base = rasters.visible ?? rasters.uv ?? rasters.ir;
  if (!base) throw new Error('至少需要导入一张照片');
  const artwork: Artwork = {
    id,
    title: meta.title || '未命名作品',
    artist: meta.artist || '未知',
    year: meta.year || '',
    technique: meta.technique || '油画',
    createdAt: now, updatedAt: now,
    width: base.width, height: base.height,
    mmPerPx: meta.widthMm > 0 ? meta.widthMm / base.width : 0.6,
    source: 'imported',
    note: '用户导入照片;无生成真值,精度指标不适用。',
  };
  await idb.putArtwork(artwork);
  const project: Project = {
    artwork, photos: rasters, aligned: {}, alignment: null, seg: null,
    editRetouch: null, editFill: null, damageLayer: null, gt: null,
  };
  await persistProject(project);
  return project;
}

/** 对工程执行自动配准 + warp(导入页/重新配准用) */
export async function alignProject(p: Project, onProgress?: (msg: string) => void): Promise<AlignmentState> {
  const W = p.artwork.width, H = p.artwork.height;
  const alignment: AlignmentState = p.alignment ?? { uv: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, ir: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } };
  if (p.photos.visible && p.photos.uv) {
    onProgress?.('正在配准紫外荧光照片…');
    const r = await workerClient.send({ kind: 'align', ref: p.photos.visible, moving: p.photos.uv });
    alignment.uv = r.result.transform;
    alignment.uvScore = r.result.score;
    const w = await workerClient.send({ kind: 'warp', image: p.photos.uv, transform: alignment.uv, outWidth: W, outHeight: H });
    p.aligned.uv = w.raster;
  }
  if (p.photos.visible && p.photos.ir) {
    onProgress?.('正在配准红外照片…');
    const r = await workerClient.send({ kind: 'align', ref: p.photos.visible, moving: p.photos.ir });
    alignment.ir = r.result.transform;
    alignment.irScore = r.result.score;
    const w = await workerClient.send({ kind: 'warp', image: p.photos.ir, transform: alignment.ir, outWidth: W, outHeight: H });
    p.aligned.ir = w.raster;
  }
  alignment.alignedAt = Date.now();
  p.alignment = alignment;
  await persistProject(p);
  return alignment;
}

/** 若对齐后的 canonical 图缺失(例如刷新后从 IDB 恢复),用保存的变换重新 warp */
export async function ensureAligned(p: Project): Promise<void> {
  const W = p.artwork.width, H = p.artwork.height;
  if (!p.alignment) return;
  if ((!p.aligned.uv || p.aligned.uv.width !== W) && p.photos.uv) {
    const r = await workerClient.send({ kind: 'warp', image: p.photos.uv, transform: p.alignment.uv, outWidth: W, outHeight: H });
    p.aligned.uv = r.raster;
  }
  if ((!p.aligned.ir || p.aligned.ir.width !== W) && p.photos.ir) {
    const r = await workerClient.send({ kind: 'warp', image: p.photos.ir, transform: p.alignment.ir, outWidth: W, outHeight: H });
    p.aligned.ir = r.raster;
  }
}

/** 对工程执行荧光分割(分析页参数变化时重跑) */
export async function segmentProject(p: Project, params: typeof DEFAULT_SEG_PARAMS, onProgress?: (msg: string) => void): Promise<SegResult> {
  if (!p.aligned.uv) throw new Error('缺少配准后的紫外图,请先完成配准');
  onProgress?.('正在进行荧光分类与补笔识别…');
  const r = await workerClient.send({ kind: 'segment', uvAligned: p.aligned.uv, params });
  p.seg = r.result;
  p.editRetouch = r.result.retouchMask.slice();
  p.editFill = r.result.fillMask.slice();
  await persistProject(p);
  return p.seg;
}

/**
 * 把一套程序生成的测试三图填充到当前(通常是空白导入)作品:
 * 重新生成指定种子数据 -> 覆盖照片资产/真值 -> 跑配准与分割 -> 持久化。
 */
export async function fillProjectWithGenerated(
  p: Project, seed: number, onProgress?: (msg: string) => void,
): Promise<PipelineMetrics> {
  onProgress?.('正在程序生成油画与三种照片…');
  const genResp = await workerClient.send({ kind: 'generate', seed });
  const ds = genResp.dataset;
  p.artwork.width = ds.width;
  p.artwork.height = ds.height;
  p.artwork.mmPerPx = 600 / ds.width;
  p.artwork.source = 'generated';
  p.artwork.seed = seed;
  p.artwork.note = '本作品的可见光/紫外/红外照片由系统程序生成,附带配准与补笔真值。';
  p.artwork.title = p.artwork.title === '未命名作品' ? generatedArtworkMeta(seed).title : p.artwork.title;
  await idb.putArtwork(p.artwork);
  for (const role of ROLES) {
    const raster: Raster = role === 'visible' ? ds.visible : role === 'uv' ? ds.uv : ds.ir;
    const blob = await rasterToPNGBlob(raster);
    await idb.putAsset({
      key: `${p.artwork.id}__${role}`, artworkId: p.artwork.id, role,
      width: raster.width, height: raster.height, blob, createdAt: Date.now(),
    });
  }
  p.photos = { visible: ds.visible, uv: ds.uv, ir: ds.ir };
  p.gt = ds.gt;
  p.damageLayer = null;

  onProgress?.('正在自动配准…');
  const [uvAlign, irAlign] = await Promise.all([
    workerClient.send({ kind: 'align', ref: ds.visible, moving: ds.uv }),
    workerClient.send({ kind: 'align', ref: ds.visible, moving: ds.ir }),
  ]);
  const uvT = uvAlign.result.transform, irT = irAlign.result.transform;
  const uvErr = affineError(uvT, ds.gt.align.uv, ds.width, ds.height, 48);
  const irErr = affineError(irT, ds.gt.align.ir, ds.width, ds.height, 48);
  const [uvWarp, irWarp] = await Promise.all([
    workerClient.send({ kind: 'warp', image: ds.uv, transform: uvT, outWidth: ds.width, outHeight: ds.height }),
    workerClient.send({ kind: 'warp', image: ds.ir, transform: irT, outWidth: ds.width, outHeight: ds.height }),
  ]);
  p.aligned = { uv: uvWarp.raster, ir: irWarp.raster };
  p.alignment = {
    uv: uvT, ir: irT,
    uvScore: uvAlign.result.score, irScore: irAlign.result.score,
    uvMeanErr: uvErr.mean, uvMaxErr: uvErr.max,
    irMeanErr: irErr.mean, irMaxErr: irErr.max, alignedAt: Date.now(),
  };
  onProgress?.('正在荧光分割…');
  const segResp = await workerClient.send({ kind: 'segment', uvAligned: uvWarp.raster, params: DEFAULT_SEG_PARAMS });
  const seg = segResp.result;
  const ev = evaluateAgainstGT(seg, ds.gt.retouch, ds.gt.fill);
  seg.metrics = ev;
  seg.heatCorr = pearson(seg.heat, ds.gt.yellowing);
  p.seg = seg;
  p.editRetouch = seg.retouchMask.slice();
  p.editFill = seg.fillMask.slice();
  await persistProject(p);
  return {
    uvMeanErr: uvErr.mean, uvMaxErr: uvErr.max, uvP95: uvErr.p95,
    irMeanErr: irErr.mean, irMaxErr: irErr.max, irP95: irErr.p95,
    uvScore: uvAlign.result.score, irScore: irAlign.result.score,
    iou: ev.iou, precision: ev.precision, recall: ev.recall,
    fillIou: (ev as { fillIoU?: number }).fillIoU,
    heatCorr: seg.heatCorr,
  };
}

/** 确保缺损层已生成(优先用生成真值 damage,否则用编辑区域并集程序模拟) */
export async function ensureDamageLayer(p: Project, seed = p.artwork.seed ?? 1234): Promise<Raster> {
  if (p.damageLayer) return p.damageLayer;
  if (p.gt?.damage) {
    // 真值缺损 mask 直接送入程序缺损纹理生成
    const r = await workerClient.send({
      kind: 'damage', mask: p.gt.damage, width: p.artwork.width, height: p.artwork.height,
      seed: seed + 9, severity: 0.85,
    });
    p.damageLayer = r.raster;
    return p.damageLayer;
  }
  const mask = new Uint8Array(p.artwork.width * p.artwork.height);
  const er = p.editRetouch, ef = p.editFill;
  for (let i = 0; i < mask.length; i++) mask[i] = (er?.[i] || ef?.[i]) ? 1 : 0;
  const r = await workerClient.send({ kind: 'damage', mask, width: p.artwork.width, height: p.artwork.height, seed: seed + 9, severity: 0.8 });
  p.damageLayer = r.raster;
  return p.damageLayer;
}
