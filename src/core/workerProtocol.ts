/** 主线程与图像 Worker 之间的消息协议 */
import type { Affine, SegParams, SegResult, Raster } from './types';
import type { GeneratedDataset } from './paint/generator';
import type { RegisterResult } from './align/register';

export type WorkerRequest =
  | { id: number; kind: 'generate'; seed: number }
  | { id: number; kind: 'align'; ref: Raster; moving: Raster }
  | { id: number; kind: 'warp'; image: Raster; transform: Affine; outWidth: number; outHeight: number }
  | { id: number; kind: 'segment'; uvAligned: Raster; params: SegParams }
  | { id: number; kind: 'damage'; mask: Uint8Array; width: number; height: number; seed: number; severity?: number };

export type WorkerResponse =
  | { id: number; ok: true; kind: 'generate'; dataset: GeneratedDataset }
  | { id: number; ok: true; kind: 'align'; result: RegisterResult }
  | { id: number; ok: true; kind: 'warp'; raster: Raster }
  | { id: number; ok: true; kind: 'segment'; result: SegResult }
  | { id: number; ok: true; kind: 'damage'; raster: Raster }
  | { id: number; ok: false; error: string };

export type { RegisterResult };
