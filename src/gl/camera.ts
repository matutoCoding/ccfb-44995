/**
 * 画布相机:canonical 图像像素坐标系(原点左上,y 向下)与 CSS 像素/设备像素互换。
 * WebGL 着色器的 uScale/uOffset 与 2D 覆盖层都由同一相机推导,保证蒙版/轮廓严格对齐。
 */
export class Camera {
  imageW = 960;
  imageH = 720;
  /** 相对 fit 的缩放倍数 */
  zoom = 1;
  /** 图像中心平移(canonical px) */
  panX = 0;
  panY = 0;
  dpr = 1;
  cssW = 800;
  cssH = 600;

  setImageSize(w: number, h: number): void {
    if (this.imageW !== w || this.imageH !== h) { this.imageW = w; this.imageH = h; this.reset(); }
  }
  setViewport(cssW: number, cssH: number, dpr: number): void {
    this.cssW = Math.max(1, cssW);
    this.cssH = Math.max(1, cssH);
    this.dpr = dpr;
  }
  get deviceW(): number { return Math.round(this.cssW * this.dpr); }
  get deviceH(): number { return Math.round(this.cssH * this.dpr); }
  /** fit 缩放:设备像素 / canonical 像素 */
  fitScale(): number {
    return Math.min(this.deviceW / this.imageW, this.deviceH / this.imageH);
  }
  /** 当前设备像素 / canonical 像素 */
  scaleDevice(): number { return this.fitScale() * this.zoom; }

  reset(): void { this.zoom = 1; this.panX = 0; this.panY = 0; }

  /** 相对画布左上角的 CSS 坐标 -> canonical 图像坐标 */
  screenToImage(cssX: number, cssY: number): [number, number] {
    const s = this.scaleDevice() / this.dpr; // CSS px per canonical px
    const x = (cssX - this.cssW / 2) / s + this.imageW / 2 - this.panX;
    const y = (cssY - this.cssH / 2) / s + this.imageH / 2 - this.panY;
    return [x, y];
  }
  /** canonical 图像坐标 -> 相对画布的 CSS 坐标 */
  imageToScreenCss(x: number, y: number): [number, number] {
    const s = this.scaleDevice() / this.dpr;
    const cx = this.imageW / 2 + this.panX;
    const cy = this.imageH / 2 + this.panY;
    return [this.cssW / 2 + (x - cx) * s, this.cssH / 2 + (y - cy) * s];
  }

  /** 以某 CSS 点为锚缩放 */
  zoomAt(cssX: number, cssY: number, factor: number): void {
    const [ix, iy] = this.screenToImage(cssX, cssY);
    this.zoom = Math.min(16, Math.max(0.6, this.zoom * factor));
    const s = this.scaleDevice() / this.dpr;
    // 保持锚点对应的图像点不动:反解 pan
    this.panX = (cssX - this.cssW / 2) / s + this.imageW / 2 - ix;
    this.panY = (cssY - this.cssH / 2) / s + this.imageH / 2 - iy;
  }

  /** 拖拽平移(CSS 像素增量) */
  panByCss(dxCss: number, dyCss: number): void {
    const s = this.scaleDevice() / this.dpr;
    this.panX += dxCss / s;
    this.panY += dyCss / s;
  }

  /** 限制平移范围,避免把图像拖丢 */
  clampPan(): void {
    const s = this.scaleDevice() / this.dpr;
    const maxPanX = Math.max(this.imageW * 0.25, (this.cssW / s - this.imageW) / 2 + this.imageW * 0.1);
    const maxPanY = Math.max(this.imageH * 0.25, (this.cssH / s - this.imageH) / 2 + this.imageH * 0.1);
    this.panX = Math.max(-maxPanX, Math.min(maxPanX, this.panX));
    this.panY = Math.max(-maxPanY, Math.min(maxPanY, this.panY));
  }

  /** 给着色器的裁剪变换 uniforms(设备像素系) */
  clipUniforms(): { uScale: [number, number]; uOffset: [number, number] } {
    const bw = this.deviceW, bh = this.deviceH;
    const s = this.scaleDevice();
    const uScale: [number, number] = [(2 * s) / bw, (-2 * s) / bh];
    const uOffset: [number, number] = [
      (2 * s * (this.panX - this.imageW / 2)) / bw,
      (-2 * s * (this.panY - this.imageH / 2)) / bh,
    ];
    return { uScale, uOffset };
  }
}
