/**
 * 通用图像查看器:Canvas 渲染、滚轮缩放、拖拽平移、多图层叠加、
 * 程序化肌理(经纬织理/龟裂)增强——放大到任意倍数都有连续细节。
 */
import { useEffect, useRef, useState, useCallback, ReactNode } from 'react';
import type { ImageBuffer, SegClass } from '../imaging/types';
import { SEG_CLASS_META } from '../imaging/types';
import { proceduralTextureAt } from '../imaging/simulation';

export interface OverlayOptions {
  /** 类别叠加掩膜(与底图同尺寸) */
  labels?: Uint8Array | null;
  /** 各类别透明度 */
  classAlpha?: Partial<Record<SegClass, number>>;
  /** 轮廓折线 [x0,y0,x1,y1,...] 数组 */
  contours?: { points: number[]; classId: SegClass }[];
  /** 黄化热力图 0..1 */
  heatmap?: Float32Array | null;
  /** 程序化肌理增强 */
  texture?: boolean;
  craquelure?: Uint8Array | null;
}

interface Props {
  image: ImageBuffer | null | undefined;
  overlay?: OverlayOptions;
  height?: number;
  children?: ReactNode;
}

export function ImageViewer({ image, overlay, height = 420, children }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !image) return;
    const ctx = canvas.getContext('2d')!;
    const w = image.width;
    const h = image.height;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.clearRect(0, 0, w, h);
    const base = new ImageData(new Uint8ClampedArray(image.data), w, h);
    ctx.putImageData(base, 0, 0);

    // 黄化热力图(伪彩色)
    if (overlay?.heatmap) {
      const hm = overlay.heatmap;
      const img = ctx.getImageData(0, 0, w, h);
      for (let i = 0; i < w * h; i++) {
        const v = hm[i];
        if (v > 0.05) {
          // 蓝→青→黄→红
          const r = Math.round(255 * Math.min(1, v * 1.4));
          const g = Math.round(180 * Math.min(1, v));
          const b = Math.round(120 * (1 - v));
          const a = 0.35 * Math.min(1, v);
          img.data[i * 4] = img.data[i * 4] * (1 - a) + r * a;
          img.data[i * 4 + 1] = img.data[i * 4 + 1] * (1 - a) + g * a;
          img.data[i * 4 + 2] = img.data[i * 4 + 2] * (1 - a) + b * a;
        }
      }
      ctx.putImageData(img, 0, 0);
    }

    // 类别掩膜叠加
    if (overlay?.labels) {
      const labels = overlay.labels;
      const img = ctx.getImageData(0, 0, w, h);
      for (let i = 0; i < w * h; i++) {
        const cls = labels[i] as SegClass;
        const alpha = overlay.classAlpha?.[cls] ?? (cls ? 0.42 : 0);
        if (alpha > 0 && SEG_CLASS_META[cls]) {
          const [r, g, b] = SEG_CLASS_META[cls].color;
          img.data[i * 4] = img.data[i * 4] * (1 - alpha) + r * alpha;
          img.data[i * 4 + 1] = img.data[i * 4 + 1] * (1 - alpha) + g * alpha;
          img.data[i * 4 + 2] = img.data[i * 4 + 2] * (1 - alpha) + b * alpha;
        }
      }
      ctx.putImageData(img, 0, 0);
    }

    // 程序化肌理:在放大观察时叠加连续经纬织理与龟裂
    if (overlay?.texture && zoom > 1.4) {
      const img = ctx.getImageData(0, 0, w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const t = proceduralTextureAt(x, y, zoom, overlay.craquelure ?? null, w, h);
          if (t.crack) {
            img.data[(y * w + x) * 4] *= 0.4;
            img.data[(y * w + x) * 4 + 1] *= 0.4;
            img.data[(y * w + x) * 4 + 2] *= 0.4;
          } else if (t.weave !== 0) {
            const k = 1 + t.weave * 0.18;
            img.data[(y * w + x) * 4] = Math.min(255, img.data[(y * w + x) * 4] * k);
            img.data[(y * w + x) * 4 + 1] = Math.min(255, img.data[(y * w + x) * 4 + 1] * k);
            img.data[(y * w + x) * 4 + 2] = Math.min(255, img.data[(y * w + x) * 4 + 2] * k);
          }
        }
      }
      ctx.putImageData(img, 0, 0);
    }

    // 轮廓折线
    if (overlay?.contours?.length) {
      ctx.lineWidth = Math.max(1, 2 / zoom);
      for (const c of overlay.contours) {
        const meta = SEG_CLASS_META[c.classId];
        if (!meta || c.points.length < 6) continue;
        ctx.strokeStyle = `rgb(${meta.color.join(',')})`;
        ctx.beginPath();
        ctx.moveTo(c.points[0], c.points[1]);
        for (let k = 2; k < c.points.length; k += 2) {
          ctx.lineTo(c.points[k], c.points[k + 1]);
        }
        ctx.closePath();
        ctx.stroke();
      }
    }
  }, [image, overlay, zoom]);

  useEffect(() => {
    draw();
  }, [draw]);

  const onWheel = (e: React.WheelEvent) => {
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    setZoom((z) => Math.min(8, Math.max(0.5, z * factor)));
  };
  const onDown = (e: React.MouseEvent) => {
    dragRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
  };
  const onMove = (e: React.MouseEvent) => {
    if (!dragRef.current) return;
    setPan({
      x: dragRef.current.px + (e.clientX - dragRef.current.x),
      y: dragRef.current.py + (e.clientY - dragRef.current.y),
    });
  };
  const onUp = () => {
    dragRef.current = null;
  };

  return (
    <div className="canvas-wrap" style={{ height }}>
      <div
        style={{
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          transformOrigin: 'center',
          cursor: dragRef.current ? 'grabbing' : 'grab',
          maxWidth: '100%',
        }}
        onWheel={onWheel}
        onMouseDown={onDown}
        onMouseMove={onMove}
        onMouseUp={onUp}
        onMouseLeave={onUp}
      >
        <canvas ref={canvasRef} style={{ width: image ? '100%' : 0 }} />
      </div>
      {children}
      <div
        style={{
          position: 'absolute',
          right: 12,
          bottom: 10,
          display: 'flex',
          gap: 6,
          background: 'rgba(0,0,0,0.5)',
          padding: '4px 8px',
          borderRadius: 6,
        }}
      >
        <button className="btn secondary" style={{ padding: '3px 9px' }} onClick={() => setZoom((z) => Math.max(0.5, z / 1.2))}>
          −
        </button>
        <span className="mono" style={{ minWidth: 48, textAlign: 'center', fontSize: 12 }}>
          {Math.round(zoom * 100)}%
        </span>
        <button className="btn secondary" style={{ padding: '3px 9px' }} onClick={() => setZoom((z) => Math.min(8, z * 1.2))}>
          +
        </button>
        <button className="btn secondary" style={{ padding: '3px 9px' }} onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }}>
          复位
        </button>
      </div>
    </div>
  );
}
