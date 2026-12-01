/** 浏览器图像编解码:Raster <-> PNG Blob / File / DataURL */
import type { Raster } from '../core/types';

function canvasOf(w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('无法创建 2D 画布上下文');
  return { canvas, ctx };
}

/** RGBA Raster -> PNG Blob */
export async function rasterToPNGBlob(r: Raster): Promise<Blob> {
  const { canvas, ctx } = canvasOf(r.width, r.height);
  const data = r.data instanceof Uint8ClampedArray ? r.data : new Uint8ClampedArray(r.data as Uint8Array);
  const img = new ImageData(r.width, r.height);
  img.data.set(data);
  ctx.putImageData(img, 0, 0);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 编码失败'))), 'image/png');
  });
}

/** PNG/JPEG Blob -> RGBA Raster */
export async function blobToRaster(blob: Blob): Promise<Raster> {
  const bmp = await createImageBitmap(blob);
  const { ctx } = canvasOf(bmp.width, bmp.height);
  ctx.drawImage(bmp, 0, 0);
  const img = ctx.getImageData(0, 0, bmp.width, bmp.height);
  bmp.close();
  return { width: bmp.width, height: bmp.height, data: img.data, channels: 4 };
}

/** 用户选择的图片文件 -> 归一化工作分辨率 Raster + PNG Blob */
export async function fileToRaster(file: File, maxDim = 1400): Promise<{ raster: Raster; blob: Blob }> {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
  const w = Math.max(8, Math.round(bmp.width * scale));
  const h = Math.max(8, Math.round(bmp.height * scale));
  const { canvas, ctx } = canvasOf(w, h);
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const img = ctx.getImageData(0, 0, w, h);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('图片编码失败'))), 'image/png');
  });
  return { raster: { width: w, height: h, data: img.data, channels: 4 }, blob };
}

/** Raster -> dataURL(报告内嵌图片用) */
export function rasterToDataURL(r: Raster): string {
  const { canvas, ctx } = canvasOf(r.width, r.height);
  const data = r.data instanceof Uint8ClampedArray ? r.data : new Uint8ClampedArray(r.data as Uint8Array);
  const img = new ImageData(r.width, r.height);
  img.data.set(data);
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

/** 把标签 map 着色为 RGBA(与分割器调色板一致) */
export function labelToRaster(label: Uint8Array, w: number, h: number): Raster {
  const palette: Array<[number, number, number]> = [
    [20, 22, 30],     // 0 其它(深)
    [54, 214, 120],    // 1 新补笔(绿)
    [255, 158, 48],    // 2 填补层(橙)
    [214, 224, 96],    // 3 老清漆(黄绿)
  ];
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const c = palette[label[i] ?? 0] ?? palette[0]!;
    data[i * 4] = c[0]; data[i * 4 + 1] = c[1]; data[i * 4 + 2] = c[2]; data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data, channels: 4 };
}

/** 热力 Float32 -> RGBA Raster(配色与 heatColor/GLSL 一致) */
export function heatToRaster(heat: Float32Array, w: number, h: number): Raster {
  // 内联避免与 color 模块循环依赖顾虑(无)
  const stops: Array<[number, [number, number, number]]> = [
    [0, [12, 8, 24]], [0.25, [88, 24, 96]], [0.5, [190, 52, 48]],
    [0.72, [238, 132, 38]], [0.88, [248, 214, 74]], [1, [255, 252, 214]],
  ];
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const t = Math.max(0, Math.min(1, heat[i] ?? 0));
    let c = stops[stops.length - 1]![1];
    for (let k = 0; k < stops.length - 1; k++) {
      const [t0, c0] = stops[k]!; const [t1, c1] = stops[k + 1]!;
      if (t >= t0 && t <= t1) {
        const kt = (t - t0) / (t1 - t0);
        c = [c0[0] + (c1[0] - c0[0]) * kt, c0[1] + (c1[1] - c0[1]) * kt, c0[2] + (c1[2] - c0[2]) * kt];
        break;
      }
    }
    data[i * 4] = c[0]; data[i * 4 + 1] = c[1]; data[i * 4 + 2] = c[2]; data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data, channels: 4 };
}
