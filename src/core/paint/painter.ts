/**
 * 轻量软件光栅画笔:在 RGBA Raster 上绘制渐变、多边形、柔边笔 dab、粗线。
 * 不依赖 Canvas/DOM,因此同一份生成代码可在 Node 自检脚本与浏览器 Worker 中运行。
 */
import type { RGB } from '../color';
import { clamp } from '../rng';

export class Painter {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;

  constructor(width: number, height: number, bg: RGB = { r: 0, g: 0, b: 0 }) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      this.data[i * 4] = bg.r;
      this.data[i * 4 + 1] = bg.g;
      this.data[i * 4 + 2] = bg.b;
      this.data[i * 4 + 3] = 255;
    }
  }

  toRaster() {
    return { width: this.width, height: this.height, data: this.data, channels: 4 as const };
  }

  /** source-over 混合一个像素 */
  blend(x: number, y: number, r: number, g: number, b: number, alpha: number): void {
    const ix = x | 0, iy = y | 0;
    if (ix < 0 || iy < 0 || ix >= this.width || iy >= this.height || alpha <= 0) return;
    const i = (iy * this.width + ix) * 4;
    const a = clamp(alpha, 0, 1);
    const ia = this.data[i + 3] / 255;
    const outA = a + ia * (1 - a);
    if (outA <= 0) return;
    this.data[i] = (r * a + this.data[i] * ia * (1 - a)) / outA;
    this.data[i + 1] = (g * a + this.data[i + 1] * ia * (1 - a)) / outA;
    this.data[i + 2] = (b * a + this.data[i + 2] * ia * (1 - a)) / outA;
    this.data[i + 3] = outA * 255;
  }

  setOpaque(x: number, y: number, c: RGB): void {
    const ix = x | 0, iy = y | 0;
    if (ix < 0 || iy < 0 || ix >= this.width || iy >= this.height) return;
    const i = (iy * this.width + ix) * 4;
    this.data[i] = c.r; this.data[i + 1] = c.g; this.data[i + 2] = c.b; this.data[i + 3] = 255;
  }

  /** 垂直多段渐变;stops 的 y 为 0..1 比例 */
  verticalGradient(stops: Array<{ at: number; color: RGB }>): void {
    for (let y = 0; y < this.height; y++) {
      const t = y / (this.height - 1);
      let c = stops[0].color;
      for (let k = 0; k < stops.length - 1; k++) {
        const s0 = stops[k], s1 = stops[k + 1];
        if (t >= s0.at && t <= s1.at) {
          const kt = (t - s0.at) / Math.max(1e-6, s1.at - s0.at);
          c = {
            r: s0.color.r + (s1.color.r - s0.color.r) * kt,
            g: s0.color.g + (s1.color.g - s0.color.g) * kt,
            b: s0.color.b + (s1.color.b - s0.color.b) * kt,
          };
          break;
        }
      }
      if (t > stops[stops.length - 1].at) c = stops[stops.length - 1].color;
      for (let x = 0; x < this.width; x++) {
        const i = (y * this.width + x) * 4;
        this.data[i] = c.r; this.data[i + 1] = c.g; this.data[i + 2] = c.b; this.data[i + 3] = 255;
      }
    }
  }

  fillRect(x: number, y: number, w: number, h: number, c: RGB, alpha = 1): void {
    const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w)), y1 = Math.min(this.height, Math.ceil(y + h));
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) this.blend(xx, yy, c.r, c.g, c.b, alpha);
  }

  /** 扫描线多边形填充 */
  polygon(points: Array<[number, number]>, c: RGB, alpha = 1): void {
    if (points.length < 3) return;
    let minY = Infinity, maxY = -Infinity;
    for (const [, py] of points) { minY = Math.min(minY, py); maxY = Math.max(maxY, py); }
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(this.height - 1, Math.ceil(maxY));
    const xs: number[] = [];
    for (let y = y0; y <= y1; y++) {
      const yc = y + 0.5;
      xs.length = 0;
      for (let k = 0; k < points.length; k++) {
        const [ax, ay] = points[k];
        const [bx, by] = points[(k + 1) % points.length];
        if ((ay <= yc && by > yc) || (by <= yc && ay > yc)) {
          xs.push(ax + ((yc - ay) / (by - ay)) * (bx - ax));
        }
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xa = Math.max(0, Math.ceil(xs[k] - 0.5));
        const xb = Math.min(this.width - 1, Math.floor(xs[k + 1] - 0.5));
        for (let x = xa; x <= xb; x++) this.blend(x, y, c.r, c.g, c.b, alpha);
      }
    }
  }

  /** 柔边椭圆笔 dab;hard 越小边缘越柔 */
  ellipse(cx: number, cy: number, rx: number, ry: number, c: RGB, alpha = 1, hard = 0.35): void {
    const x0 = Math.max(0, Math.floor(cx - rx - 1));
    const x1 = Math.min(this.width - 1, Math.ceil(cx + rx + 1));
    const y0 = Math.max(0, Math.floor(cy - ry - 1));
    const y1 = Math.min(this.height - 1, Math.ceil(cy + ry + 1));
    const edge = clamp(1 - hard, 0.05, 0.95);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = (x + 0.5 - cx) / rx;
        const dy = (y + 0.5 - cy) / ry;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d > 1) continue;
        let cov = 1;
        if (d > hard) cov = clamp((1 - d) / edge, 0, 1);
        // 轻微颗粒,避免塑料感
        this.blend(x, y, c.r, c.g, c.b, alpha * cov);
      }
    }
  }

  /** 粗线(圆头),带抗锯齿 */
  line(x0: number, y0: number, x1: number, y1: number, width: number, c: RGB, alpha = 1): void {
    const r = width / 2;
    const minX = Math.max(0, Math.floor(Math.min(x0, x1) - r - 1));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(x0, x1) + r + 1));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1) - r - 1));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(y0, y1) + r + 1));
    const dx = x1 - x0, dy = y1 - y0;
    const lenSq = dx * dx + dy * dy || 1;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5, py = y + 0.5;
        let t = ((px - x0) * dx + (py - y0) * dy) / lenSq;
        t = clamp(t, 0, 1);
        const qx = x0 + t * dx, qy = y0 + t * dy;
        const dist = Math.hypot(px - qx, py - qy);
        if (dist > r + 0.6) continue;
        const cov = clamp(r + 0.5 - dist, 0, 1);
        this.blend(x, y, c.r, c.g, c.b, alpha * cov);
      }
    }
  }

  polyline(pts: Array<[number, number]>, width: number, c: RGB, alpha = 1): void {
    for (let i = 0; i < pts.length - 1; i++) this.line(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], width, c, alpha);
  }

  /** 全图颗粒噪声(直接加 RGB) */
  grain(amount: number, rnd: () => number): void {
    for (let i = 0; i < this.data.length; i += 4) {
      const n = (rnd() * 2 - 1) * amount;
      this.data[i] = clamp(this.data[i] + n, 0, 255);
      this.data[i + 1] = clamp(this.data[i + 1] + n, 0, 255);
      this.data[i + 2] = clamp(this.data[i + 2] + n, 0, 255);
    }
  }
}

/** 把多边形栅格化为 0/1 mask(扫描线) */
export function rasterizePolygonMask(points: Array<[number, number]>, w: number, h: number): Uint8Array {
  const mask = new Uint8Array(w * h);
  if (points.length < 3) return mask;
  let minY = Infinity, maxY = -Infinity;
  for (const [, py] of points) { minY = Math.min(minY, py); maxY = Math.max(maxY, py); }
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(h - 1, Math.ceil(maxY));
  const xs: number[] = [];
  for (let y = y0; y <= y1; y++) {
    const yc = y + 0.5;
    xs.length = 0;
    for (let k = 0; k < points.length; k++) {
      const [ax, ay] = points[k];
      const [bx, by] = points[(k + 1) % points.length];
      if ((ay <= yc && by > yc) || (by <= yc && ay > yc)) {
        xs.push(ax + ((yc - ay) / (by - ay)) * (bx - ax));
      }
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = Math.max(0, Math.ceil(xs[k] - 0.5));
      const xb = Math.min(w - 1, Math.floor(xs[k + 1] - 0.5));
      for (let x = xa; x <= xb; x++) mask[y * w + x] = 1;
    }
  }
  return mask;
}

/** 把折线(带宽度)栅格化为 mask */
export function rasterizePolylineMask(pts: Array<[number, number]>, width: number, w: number, h: number): Uint8Array {
  const mask = new Uint8Array(w * h);
  const r = width / 2;
  const stamp = (x0: number, y0: number, x1: number, y1: number): void => {
    const minX = Math.max(0, Math.floor(Math.min(x0, x1) - r - 1));
    const maxX = Math.min(w - 1, Math.ceil(Math.max(x0, x1) + r + 1));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1) - r - 1));
    const maxY = Math.min(h - 1, Math.ceil(Math.max(y0, y1) + r + 1));
    const dx = x1 - x0, dy = y1 - y0;
    const lenSq = dx * dx + dy * dy || 1;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5, py = y + 0.5;
        let t = ((px - x0) * dx + (py - y0) * dy) / lenSq;
        t = clamp(t, 0, 1);
        const dist = Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
        if (dist <= r + 0.5) mask[y * w + x] = 1;
      }
    }
  };
  for (let i = 0; i < pts.length - 1; i++) stamp(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
  return mask;
}

/** 生成不规则 Blob 多边形(径向扰动 + 椭圆缩放) */
export function blobPolygon(
  cx: number, cy: number, rx: number, ry: number,
  rnd: () => number, vertices = 16, irregular = 0.22,
): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  const phase = rnd() * Math.PI * 2;
  for (let i = 0; i < vertices; i++) {
    const ang = (i / vertices) * Math.PI * 2;
    const wob = 1 + (rnd() * 2 - 1) * irregular + 0.08 * Math.sin(ang * 3 + phase);
    pts.push([cx + Math.cos(ang) * rx * wob, cy + Math.sin(ang) * ry * wob]);
  }
  return pts;
}
