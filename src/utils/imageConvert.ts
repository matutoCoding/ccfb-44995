/**
 * 图像缓冲与 Canvas/Blob 互转工具(浏览器端)
 */
import { ImageBuffer } from '../imaging/types';

export function imageBufferToCanvas(img: ImageBuffer): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d')!;
  const imageData = new ImageData(
    new Uint8ClampedArray(img.data),
    img.width,
    img.height,
  );
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

export function canvasToImageBuffer(canvas: HTMLCanvasElement): ImageBuffer {
  const ctx = canvas.getContext('2d')!;
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return {
    width: canvas.width,
    height: canvas.height,
    data: new Uint8ClampedArray(imageData.data),
  };
}

export async function blobToImageBuffer(blob: Blob): Promise<ImageBuffer> {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvasToImageBuffer(canvas);
}

export function imageBufferToBlob(img: ImageBuffer, type = 'image/png'): Promise<Blob> {
  return new Promise((resolve, reject) => {
    imageBufferToCanvas(img).toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Canvas toBlob 返回空'));
    }, type);
  });
}

export function imageBufferToDataURL(img: ImageBuffer, type = 'image/png'): string {
  return imageBufferToCanvas(img).toDataURL(type);
}

/** 缩放图像到目标尺寸(双线性,用于缩略图) */
export function resizeImageBuffer(img: ImageBuffer, maxSide: number): ImageBuffer {
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  if (scale === 1) return img;
  const nw = Math.round(img.width * scale);
  const nh = Math.round(img.height * scale);
  const src = document.createElement('canvas');
  src.width = img.width;
  src.height = img.height;
  src.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0);
  const dst = document.createElement('canvas');
  dst.width = nw;
  dst.height = nh;
  const dctx = dst.getContext('2d')!;
  dctx.imageSmoothingEnabled = true;
  dctx.imageSmoothingQuality = 'high';
  dctx.drawImage(src, 0, 0, nw, nh);
  return canvasToImageBuffer(dst);
}
