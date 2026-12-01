/**
 * Stage:WebGL 画布 + 2D 标注覆盖画布的组合体,统一处理
 * 缩放/平移/指针工具路由/覆盖层重绘。页面通过 onOverlayDraw 绘制轮廓与手柄。
 */
import { h } from './dom';
import { Camera } from '../gl/camera';
import { PaintingViewer, type ViewerState } from '../gl/viewer';

export interface PointerTool {
  /** 指针按下;返回 true 表示工具已消费(不进入平移) */
  onPointerDown?: (imgX: number, imgY: number, e: PointerEvent) => boolean | void;
  onPointerMove?: (imgX: number, imgY: number, e: PointerEvent) => boolean | void;
  onPointerUp?: (imgX: number, imgY: number, e: PointerEvent) => void;
  /** 指针离开 */
  onPointerLeave?: () => void;
}

export interface ContourStyle {
  stroke?: string;
  fill?: string;
  lineWidth?: number;
  dash?: number[];
}

export class Stage {
  readonly container: HTMLElement;
  readonly glCanvas: HTMLCanvasElement;
  readonly overlay: HTMLCanvasElement;
  readonly octx: CanvasRenderingContext2D;
  readonly camera = new Camera();
  readonly viewer: PaintingViewer;
  tool: PointerTool | null = null;
  onOverlayDraw: ((ctx: CanvasRenderingContext2D, cam: Camera) => void) | null = null;
  onResize?: () => void;

  private ro: ResizeObserver;
  private panning = false;
  private toolDown = false;
  private lastX = 0;
  private lastY = 0;
  private pointerCss: [number, number] | null = null;
  private destroyed = false;

  constructor() {
    this.container = h('div', { class: 'stage' });
    this.glCanvas = h('canvas', { class: 'stage-gl' }) as HTMLCanvasElement;
    this.overlay = h('canvas', { class: 'stage-overlay' }) as HTMLCanvasElement;
    this.container.append(this.glCanvas, this.overlay);
    const octx = this.overlay.getContext('2d');
    if (!octx) throw new Error('无法创建 2D 覆盖上下文');
    this.octx = octx;
    this.viewer = new PaintingViewer(this.glCanvas, this.camera);

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.container);
    this.bindEvents();
    this.resize();
  }

  get state(): ViewerState { return this.viewer.state; }

  resize(): void {
    if (this.destroyed) return;
    const rect = this.container.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.viewer.resize(rect.width, rect.height, dpr);
    this.overlay.width = Math.max(2, Math.round(rect.width * dpr));
    this.overlay.height = Math.max(2, Math.round(rect.height * dpr));
    this.redraw();
    this.onResize?.();
  }

  redraw(): void {
    if (this.destroyed) return;
    this.viewer.render();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.octx.clearRect(0, 0, this.camera.cssW, this.camera.cssH);
    this.onOverlayDraw?.(this.octx, this.camera);
  }

  zoomBy(factor: number): void {
    this.camera.zoomAt(this.camera.cssW / 2, this.camera.cssH / 2, factor);
    this.camera.clampPan();
    this.redraw();
  }
  resetView(): void { this.camera.reset(); this.redraw(); }

  private cssPos(e: PointerEvent | WheelEvent): [number, number] {
    const r = this.overlay.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  private bindEvents(): void {
    const ov = this.overlay;
    ov.addEventListener('wheel', (e: WheelEvent) => {
      e.preventDefault();
      const [cx, cy] = this.cssPos(e);
      const factor = Math.exp(-e.deltaY * 0.0012);
      this.camera.zoomAt(cx, cy, factor);
      this.camera.clampPan();
      this.redraw();
    }, { passive: false });

    ov.addEventListener('pointerdown', (e: PointerEvent) => {
      ov.setPointerCapture(e.pointerId);
      const [cx, cy] = this.cssPos(e);
      this.lastX = cx; this.lastY = cy;
      const [ix, iy] = this.camera.screenToImage(cx, cy);
      const consumed = this.tool?.onPointerDown?.(ix, iy, e);
      if (consumed) { this.toolDown = true; this.panning = false; }
      else { this.panning = true; this.toolDown = false; }
    });
    ov.addEventListener('pointermove', (e: PointerEvent) => {
      const [cx, cy] = this.cssPos(e);
      this.pointerCss = [cx, cy];
      const [ix, iy] = this.camera.screenToImage(cx, cy);
      if (this.toolDown) { this.tool?.onPointerMove?.(ix, iy, e); this.redraw(); return; }
      if (this.panning) {
        this.camera.panByCss(cx - this.lastX, cy - this.lastY);
        this.camera.clampPan();
        this.lastX = cx; this.lastY = cy;
        this.redraw();
        return;
      }
      this.tool?.onPointerMove?.(ix, iy, e);
      this.redraw();
    });
    const up = (e: PointerEvent): void => {
      const [cx, cy] = this.cssPos(e);
      const [ix, iy] = this.camera.screenToImage(cx, cy);
      if (this.toolDown) this.tool?.onPointerUp?.(ix, iy, e);
      this.toolDown = false; this.panning = false;
      try { ov.releasePointerCapture(e.pointerId); } catch { /* noop */ }
    };
    ov.addEventListener('pointerup', up);
    ov.addEventListener('pointercancel', up);
    ov.addEventListener('pointerleave', () => {
      this.pointerCss = null;
      this.tool?.onPointerLeave?.();
      this.redraw();
    });
  }

  /** 当前鼠标的 canonical 坐标(供页面画光标) */
  getPointerImage(): [number, number] | null {
    if (!this.pointerCss) return null;
    return this.camera.screenToImage(this.pointerCss[0], this.pointerCss[1]);
  }

  destroy(): void {
    this.destroyed = true;
    this.ro.disconnect();
    this.viewer.dispose();
    this.container.remove();
  }
}

/** 在 2D 覆盖层绘制扁平多边形轮廓(坐标为 canonical 像素角点/中心点系) */
export function drawContour(
  ctx: CanvasRenderingContext2D, cam: Camera, flat: number[], style: ContourStyle = {},
): void {
  if (flat.length < 6) return;
  ctx.save();
  ctx.beginPath();
  for (let i = 0; i < flat.length; i += 2) {
    const [sx, sy] = cam.imageToScreenCss(flat[i]!, flat[i + 1]!);
    if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
  }
  ctx.closePath();
  if (style.fill) { ctx.fillStyle = style.fill; ctx.fill(); }
  if (style.stroke) {
    ctx.strokeStyle = style.stroke;
    ctx.lineWidth = style.lineWidth ?? 2;
    ctx.setLineDash(style.dash ?? []);
    ctx.lineJoin = 'round';
    ctx.stroke();
  }
  ctx.restore();
}

/** 绘制十字/圆点手柄 */
export function drawHandle(ctx: CanvasRenderingContext2D, cam: Camera, x: number, y: number, color: string, r = 5): void {
  const [sx, sy] = cam.imageToScreenCss(x, y);
  ctx.save();
  ctx.beginPath(); ctx.arc(sx, sy, r, 0, Math.PI * 2);
  ctx.fillStyle = color; ctx.fill();
  ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.stroke();
  ctx.restore();
}
