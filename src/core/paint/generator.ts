/**
 * 测试画作与「可见光 / 紫外荧光 / 红外」三种照片的程序生成器。
 *
 * 真值全部随数据集返回:
 *  - gt.align.uv / ir : 照片像素 -> canonical(可见光) 空间的真实仿射
 *  - gt.label/retouch/fill/damage : canonical 空间的类别与缺损 mask
 *  - gt.yellowing/varnish : 清漆泛黄/厚度真值
 *  - gt.cleanTruth : 去掉清漆滤镜后的可见光理想恢复图
 *
 * 生成的错位模型与配准器、分割器共享同一坐标约定,便于在 Node 与浏览器中
 * 用完全相同的管线验证「配准 <2px、补笔 IoU>0.85」两项硬指标。
 */
import type { Affine, Artwork, GroundTruth, Region, Raster, Role } from '../types';
import { trsAffine, invertAffine } from '../affine';
import { mulberry32, clamp } from '../rng';
import { luma } from '../color';
import { Painter, blobPolygon, rasterizePolygonMask, rasterizePolylineMask } from './painter';
import { paintScene } from './scene';
import { WeaveTexture, generateCracks, buildVarnishField } from './texture';
import { warpRasterEdge, cloneRaster } from '../raster';

export const GEN_W = 960;
export const GEN_H = 720;
/** 画作物理尺寸 60cm × 45cm -> 0.625 mm/px */
export const DEFAULT_MM_PER_PX = 600 / GEN_W;

export interface GeneratedDataset {
  width: number;
  height: number;
  seed: number;
  /** 最终交付的三张「照片」(已含相机错位、噪声、暗角) */
  visible: Raster;
  uv: Raster;
  ir: Raster;
  /** 未加相机错位的 canonical 模态图(调试/对照用) */
  visibleCanon: Raster;
  uvCanon: Raster;
  irCanon: Raster;
  gt: GroundTruth;
}

export function hash01(n: number): number {
  let x = Math.imul(n | 0, 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function boxBlurRGBA(src: Uint8ClampedArray, w: number, h: number, radius: number): Uint8ClampedArray {
  if (radius <= 0) return src.slice();
  const tmp = new Uint8ClampedArray(src.length);
  const out = new Uint8ClampedArray(src.length);
  const k = radius * 2 + 1;
  for (let y = 0; y < h; y++) {
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      const row = y * w * 4;
      for (let x = -radius; x <= radius; x++) sum += src[row + clamp(x, 0, w - 1) * 4 + c];
      for (let x = 0; x < w; x++) {
        tmp[row + x * 4 + c] = sum / k;
        sum += src[row + clamp(x + radius + 1, 0, w - 1) * 4 + c] - src[row + clamp(x - radius, 0, w - 1) * 4 + c];
      }
    }
  }
  for (let x = 0; x < w; x++) {
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let y = -radius; y <= radius; y++) sum += tmp[clamp(y, 0, h - 1) * w * 4 + x * 4 + c];
      for (let y = 0; y < h; y++) {
        out[y * w * 4 + x * 4 + c] = sum / k;
        sum += tmp[clamp(y + radius + 1, 0, h - 1) * w * 4 + x * 4 + c] -
               tmp[clamp(y - radius, 0, h - 1) * w * 4 + x * 4 + c];
      }
    }
  }
  return out;
}

function applyVignette(data: Uint8ClampedArray, w: number, h: number, strength: number): void {
  const cx = w / 2, cy = h / 2;
  const maxD = Math.hypot(cx, cy);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = Math.hypot(x - cx, y - cy) / maxD;
      const v = 1 - strength * clamp((d - 0.55) / 0.5, 0, 1) ** 1.6;
      const i = (y * w + x) * 4;
      data[i] *= v; data[i + 1] *= v; data[i + 2] *= v;
    }
  }
}

function addGrain(data: Uint8ClampedArray, amount: number, rnd: () => number): void {
  for (let i = 0; i < data.length; i += 4) {
    const n = (rnd() * 2 - 1) * amount;
    data[i] = clamp(data[i] + n, 0, 255);
    data[i + 1] = clamp(data[i + 1] + n, 0, 255);
    data[i + 2] = clamp(data[i + 2] + n, 0, 255);
  }
}

/** 老清漆泛黄滤镜(正向模型,与 cleaning.ts 的逆模型常量保持一致) */
export const VARNISH_TINT: [number, number, number] = [178, 132, 52];
export function varnishForward(r: number, g: number, b: number, y: number): [number, number, number] {
  const gr = 1 + 0.10 * y;
  const gg = 1 + 0.035 * y;
  const gb = 1 - 0.17 * y;
  let rr = clamp(r * gr, 0, 255);
  let gg2 = clamp(g * gg, 0, 255);
  let bb = clamp(b * gb, 0, 255);
  const a = 0.05 + 0.30 * y;
  rr = rr * (1 - a) + VARNISH_TINT[0] * a;
  gg2 = gg2 * (1 - a) + VARNISH_TINT[1] * a;
  bb = bb * (1 - a) + VARNISH_TINT[2] * a;
  return [rr, gg2, bb];
}

// ---------------- 修复位点(补笔/填补)布局 ----------------

interface BlobSite {
  kind: 'blob';
  id: string;
  label: string;
  cx: number; cy: number; rx: number; ry: number;
  hasRetouch: boolean;
  inset: number;
}
interface StrokeSite {
  kind: 'stroke';
  id: string;
  label: string;
  pts: Array<[number, number]>;
  width: number;
}
type Site = BlobSite | StrokeSite;

function capsulePolygon(x0: number, y0: number, x1: number, y1: number, w: number): Array<[number, number]> {
  const r = w / 2;
  const ang = Math.atan2(y1 - y0, x1 - x0);
  const pts: Array<[number, number]> = [];
  // 端帽半圆 + 两侧
  for (let i = 0; i <= 10; i++) {
    const a = ang + Math.PI / 2 + (i / 10) * Math.PI;
    pts.push([x1 + Math.cos(a) * r, y1 + Math.sin(a) * r]);
  }
  for (let i = 0; i <= 10; i++) {
    const a = ang - Math.PI / 2 + (i / 10) * Math.PI;
    pts.push([x0 + Math.cos(a) * r, y0 + Math.sin(a) * r]);
  }
  return pts;
}

interface BuiltSite {
  site: Site;
  fillPoly: Array<[number, number]> | null;
  retouchPoly: Array<[number, number]> | null;
  fillMask: Uint8Array | null;
  retouchMask: Uint8Array | null;
  /** 该位点在全局 retouchSite 索引中的编号(用于颜色微差) */
  retouchIndex: number;
}

function buildSites(seed: number): BuiltSite[] {
  const rnd = mulberry32(seed * 104729 + 7);
  const sites: Site[] = [
    { kind: 'blob', id: 's1', label: '天空云区补笔', cx: 205, cy: 150, rx: 48, ry: 38, hasRetouch: true, inset: 9 },
    { kind: 'blob', id: 's2', label: '远山山脊补笔', cx: 648, cy: 414, rx: 82, ry: 23, hasRetouch: true, inset: 7 },
    { kind: 'blob', id: 's3', label: '农舍墙面补笔', cx: 561, cy: 502, rx: 31, ry: 27, hasRetouch: true, inset: 6 },
    { kind: 'stroke', id: 's4', label: '小径笔触补笔', pts: [[246, 642], [292, 612], [336, 584]], width: 22 },
    { kind: 'blob', id: 's5', label: '树冠补笔', cx: 772, cy: 424, rx: 45, ry: 39, hasRetouch: true, inset: 8 },
    { kind: 'stroke', id: 's6', label: '河面笔触补笔', pts: [[428, 522], [472, 514], [522, 506]], width: 15 },
    { kind: 'blob', id: 's7', label: '前景缺损填补层', cx: 128, cy: 650, rx: 55, ry: 41, hasRetouch: false, inset: 0 },
    { kind: 'blob', id: 's8', label: '右上角缺损填补层', cx: 838, cy: 118, rx: 25, ry: 21, hasRetouch: false, inset: 0 },
    { kind: 'stroke', id: 's9', label: '云层细笔补色', pts: [[358, 202], [396, 208], [432, 216]], width: 12 },
  ];
  const built: BuiltSite[] = [];
  let retouchIndex = 0;
  for (const site of sites) {
    const b: BuiltSite = { site, fillPoly: null, retouchPoly: null, fillMask: null, retouchMask: null, retouchIndex: -1 };
    if (site.kind === 'blob') {
      b.fillPoly = blobPolygon(site.cx, site.cy, site.rx, site.ry, rnd, 18, 0.2);
      b.fillMask = rasterizePolygonMask(b.fillPoly, GEN_W, GEN_H);
      if (site.hasRetouch) {
        b.retouchIndex = retouchIndex++;
        b.retouchPoly = blobPolygon(
          site.cx + (rnd() - 0.5) * 5, site.cy + (rnd() - 0.5) * 4,
          Math.max(10, site.rx - site.inset), Math.max(10, site.ry - site.inset),
          rnd, 16, 0.16,
        );
        b.retouchMask = rasterizePolygonMask(b.retouchPoly, GEN_W, GEN_H);
      }
    } else {
      // 笔触位点:先有填补(沿笔触的窄底层),再覆补笔
      b.fillPoly = capsulePolygon(site.pts[0][0], site.pts[0][1], site.pts[site.pts.length - 1][0], site.pts[site.pts.length - 1][1], site.width + 8);
      b.fillMask = rasterizePolygonMask(b.fillPoly, GEN_W, GEN_H);
      b.retouchIndex = retouchIndex++;
      b.retouchPoly = capsulePolygon(site.pts[0][0], site.pts[0][1], site.pts[site.pts.length - 1][0], site.pts[site.pts.length - 1][1], site.width);
      b.retouchMask = rasterizePolylineMask(site.pts, site.width, GEN_W, GEN_H);
    }
    built.push(b);
  }
  return built;
}

function regionFromMask(
  id: string, kind: Region['kind'], source: Region['source'],
  mask: Uint8Array, poly: Array<[number, number]>, label: string,
): Region {
  let area = 0, sx = 0, sy = 0, minX = GEN_W, minY = GEN_H, maxX = 0, maxY = 0;
  for (let y = 0; y < GEN_H; y++) {
    for (let x = 0; x < GEN_W; x++) {
      if (mask[y * GEN_W + x]) {
        area++; sx += x; sy += y;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  const cx = sx / area, cy = sy / area;
  const col = cx < GEN_W / 3 ? 0 : cx < (2 * GEN_W) / 3 ? 1 : 2;
  const row = cy < GEN_H / 3 ? 0 : cy < (2 * GEN_H) / 3 ? 1 : 2;
  const zoneNames = [['左上', '中上', '右上'], ['左中', '中心', '右中'], ['左下', '中下', '右下']];
  const contour: number[] = [];
  for (const [x, y] of poly) contour.push(Math.round(x * 10) / 10, Math.round(y * 10) / 10);
  void label;
  return {
    id, kind, source, areaPx: area, areaMm2: area * DEFAULT_MM_PER_PX * DEFAULT_MM_PER_PX,
    cx, cy, bbox: { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 },
    zone: zoneNames[row][col], contour,
  };
}

function randomCamera(rnd: () => number): Affine {
  const tx = (rnd() * 2 - 1) * 12;
  const ty = (rnd() * 2 - 1) * 10;
  const rot = (rnd() * 2 - 1) * 1.5 * Math.PI / 180;
  const s = 0.984 + rnd() * 0.032;
  return trsAffine(tx, ty, rot, s);
}

// ---------------- 主生成入口 ----------------

export function generateDataset(seed: number): GeneratedDataset {
  const W = GEN_W, H = GEN_H;
  const rnd = mulberry32(seed ^ 0x9e3779b9);

  // 1) 画面设计层(含笔触,不含织纹/龟裂)
  const scenePainter = paintScene(seed, W, H);
  const scene = scenePainter.data;
  const sceneBlur = boxBlurRGBA(scene, W, H, 1);

  // 2) 材质场
  const weave = new WeaveTexture(seed + 101, W, H);
  const cracks = generateCracks(seed + 202, W, H);
  const varnish = buildVarnishField(seed + 303, W, H);
  const fillNoise = (x: number, y: number): number =>
    hash01((x * 73856093) ^ (y * 19349663) ^ seed);

  // 3) 修复位点与真值 mask
  const sites = buildSites(seed);
  const label = new Uint8Array(W * H);
  const retouchGT = new Uint8Array(W * H);
  const fillGT = new Uint8Array(W * H);
  const retouchSiteId = new Int16Array(W * H).fill(-1);
  const gtRegions: Region[] = [];
  let regionSeq = 0;
  for (const b of sites) {
    if (b.fillMask) {
      for (let i = 0; i < W * H; i++) if (b.fillMask[i]) fillGT[i] = 1;
      const rid = `gt-${++regionSeq}`;
      gtRegions.push(regionFromMask(rid, 'fill', 'auto', b.fillMask, b.fillPoly!, b.site.id));
    }
    if (b.retouchMask) {
      for (let i = 0; i < W * H; i++) {
        if (b.retouchMask[i]) { retouchGT[i] = 1; retouchSiteId[i] = b.retouchIndex; }
      }
      const rid = `gt-${++regionSeq}`;
      gtRegions.push(regionFromMask(rid, 'retouch', 'auto', b.retouchMask, b.retouchPoly!, b.site.id));
    }
  }
  for (let i = 0; i < W * H; i++) {
    if (fillGT[i]) label[i] = 2;
    if (retouchGT[i]) label[i] = 1;
  }
  const damageGT = fillGT.slice();
  // 分类语义的填补层:未被补笔覆盖的 fill 像素(label==2)
  const fillClassGT = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) if (label[i] === 2) fillClassGT[i] = 1;

  // 每个补笔位点的人工配色微差(肉眼接近,紫外下材料不同)
  const retouchJitter: Array<[number, number, number]> = [];
  for (let k = 0; k < 9; k++) {
    retouchJitter.push([(rnd() - 0.5) * 7, (rnd() - 0.5) * 6, (rnd() - 0.5) * 8]);
  }

  // 4) 合成「清漆前」可见光底图(理想恢复目标)
  const pre = new Painter(W, H, { r: 0, g: 0, b: 0 });
  const pd = pre.data;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const si = i * 4;
      const lab = label[i];
      let r: number, g: number, b: number;
      const wsh = weave.shade(x, y);
      if (lab === 2) {
        // 填补层:暖灰填料,较平,带抹刀痕与填料颗粒
        const n = fillNoise(x, y) - 0.5;
        const trowel = Math.sin(y * 0.85 + x * 0.06) * 2.6 + Math.sin(x * 0.21) * 1.6;
        r = 184 + n * 16 + trowel;
        g = 167 + n * 13 + trowel * 0.8;
        b = 139 + n * 15 + trowel * 0.6;
        const wa = 1 + (wsh - 1) * 0.55;
        r *= wa; g *= wa; b *= wa;
      } else if (lab === 1) {
        // 新补笔:用虚化一档的原画面重建(手补笔触更平滑),加位点配色微差
        const sid = retouchSiteId[i];
        const j = retouchJitter[Math.max(0, sid)] ?? [0, 0, 0];
        const n = (hash01(i ^ (seed * 31)) - 0.5) * 5;
        r = sceneBlur[si] + j[0] + n;
        g = sceneBlur[si + 1] + j[1] + n;
        b = sceneBlur[si + 2] + j[2] + n;
        const wa = 1 + (wsh - 1) * 0.32; // 新颜料膜较光滑,织纹弱
        r *= wa; g *= wa; b *= wa;
      } else {
        r = scene[si]; g = scene[si + 1]; b = scene[si + 2];
        // 旧龟裂深色网络(仅原作区域)
        const ca = cracks.alpha[i];
        const dark = 1 - 0.6 * ca;
        r *= dark; g *= dark; b *= dark;
        const wa = wsh;
        r *= wa; g *= wa; b *= wa;
      }
      pd[si] = clamp(Math.round(r), 0, 255);
      pd[si + 1] = clamp(Math.round(g), 0, 255);
      pd[si + 2] = clamp(Math.round(b), 0, 255);
      pd[si + 3] = 255;
    }
  }
  const cleanTruth: Raster = { width: W, height: H, data: pd.slice(), channels: 4 };

  // 5) 可见光照片:老清漆泛黄滤镜 + 轻微退化
  const visData = pd.slice();
  for (let i = 0; i < W * H; i++) {
    const si = i * 4;
    const [r, g, b] = varnishForward(visData[si], visData[si + 1], visData[si + 2], varnish.yellowing[i]);
    visData[si] = r; visData[si + 1] = g; visData[si + 2] = b;
  }
  const visBlurred = boxBlurRGBA(visData, W, H, 1);
  const visibleCanon: Raster = { width: W, height: H, data: visBlurred, channels: 4 };
  addGrain(visibleCanon.data as Uint8ClampedArray, 3.2, rnd);
  applyVignette(visibleCanon.data as Uint8ClampedArray, W, H, 0.1);

  // 6) 紫外荧光照片
  const uvCanon = renderUV({ W, H, label, retouchGT, fillGT, yellowing: varnish.yellowing, cracks, weave, scene, seed, rnd });
  // 7) 红外照片
  const irCanon = renderIR({ W, H, label, fillGT, cracks, weave, scene, seed });

  // 8) 相机错位(canonical -> photo),生成最终照片
  const Kuv = randomCamera(rnd);
  const Kir = randomCamera(rnd);
  const uvPhoto = warpRasterEdge(uvCanon, Kuv, W, H);
  const irPhoto = warpRasterEdge(irCanon, Kir, W, H);

  const gt: GroundTruth = {
    seed,
    align: { uv: invertAffine(Kuv), ir: invertAffine(Kir) },
    label,
    retouch: retouchGT,
    fill: fillClassGT,
    damage: damageGT,
    varnish: varnish.thickness,
    yellowing: varnish.yellowing,
    cleanTruth,
    regions: gtRegions,
  };

  return {
    width: W, height: H, seed,
    visible: visibleCanon,
    uv: uvPhoto,
    ir: irPhoto,
    visibleCanon,
    uvCanon,
    irCanon,
    gt,
  };
}

// ---------------- 紫外荧光模态 ----------------

interface UVArgs {
  W: number; H: number;
  label: Uint8Array; retouchGT: Uint8Array; fillGT: Uint8Array;
  yellowing: Float32Array;
  cracks: ReturnType<typeof generateCracks>;
  weave: WeaveTexture;
  scene: Uint8ClampedArray;
  seed: number;
  rnd: () => number;
}

function renderUV(a: UVArgs): Raster {
  const { W, H, label, yellowing, cracks, weave, scene, seed } = a;
  const rgb = new Float32Array(W * H * 3);
  // 灯照不均(大尺度)
  const lamp = (x: number, y: number): number => {
    const n = hash01((x >> 5) * 131 + (y >> 5) * 17 + seed);
    return 0.92 + 0.1 * n;
  };
  const maxD = Math.hypot(W / 2, H / 2);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const si = i * 4;
      const lab = label[i];
      const yv = yellowing[i];
      let r: number, g: number, b: number;
      if (lab === 1) {
        // 新补笔:现代材料的明亮冷色(蓝白)荧光 —— 高亮度、冷色相
        const hv = hash01(i ^ (seed * 7 + 1));
        const core = hash01(i * 3 + seed);
        r = 126 + hv * 34 + core * 18;
        g = 184 + hv * 26 + core * 22;
        b = 246 + hv * 9;
        const white = 0.18 + core * 0.3;
        r = r * (1 - white) + 236 * white;
        g = g * (1 - white) + 244 * white;
        b = b * (1 - white) + 255 * white;
      } else if (lab === 2) {
        // 填补层:暗淡、低饱和的紫灰荧光
        const hv = hash01(i ^ (seed * 13 + 2));
        r = 86 + hv * 20;
        g = 78 + hv * 15;
        b = 102 + hv * 22;
      } else {
        // 原作底层:极暗的弱荧光,带一点颜料结构(供配准共享边缘)
        const lum = luma(scene[si], scene[si + 1], scene[si + 2]) / 255;
        const struct = (lum - 0.4) * 26;
        r = 12 + scene[si] * 0.045 + struct * 0.9;
        g = 10 + scene[si + 1] * 0.04 + struct;
        b = 17 + scene[si + 2] * 0.06 + struct * 1.1;
        // 老清漆:强黄绿荧光,强度随泛黄厚度
        const fv = 0.22 + 0.78 * yv;
        const vr = 165 + 48 * yv;
        const vg = 205 + 18 * yv;
        const vb = 82 - 12 * yv;
        r += vr * fv * 0.98;
        g += vg * fv * 0.98;
        b += vb * fv * 0.98;
        // 龟裂缝隙富集清漆 -> 明亮细线(与可见光共享几何)
        const ca = cracks.alpha[i];
        r += 190 * ca * 0.55;
        g += 212 * ca * 0.55;
        b += 112 * ca * 0.42;
      }
      // 织纹对荧光的微弱调制(共享高频几何)
      const wm = 1 + (weave.shade(x, y) - 1) * 1.1;
      r *= wm; g *= wm; b *= wm;
      // 灯照与暗角
      const d = Math.hypot(x - W / 2, y - H / 2) / maxD;
      const vig = 1 - 0.13 * clamp((d - 0.5) / 0.55, 0, 1) ** 1.5;
      const L = lamp(x, y) * vig;
      rgb[i * 3] = clamp(r * L, 0, 255);
      rgb[i * 3 + 1] = clamp(g * L, 0, 255);
      rgb[i * 3 + 2] = clamp(b * L, 0, 255);
    }
  }
  // 轻微光学模糊 + 相机噪声
  const blurred = blurFloatRGB(rgb, W, H, 1);
  const data = new Uint8ClampedArray(W * H * 4);
  const rnd = mulberry32(seed + 999);
  for (let i = 0; i < W * H; i++) {
    const n = (rnd() * 2 - 1) * 5.5;
    data[i * 4] = clamp(blurred[i * 3] + n, 0, 255);
    data[i * 4 + 1] = clamp(blurred[i * 3 + 1] + n, 0, 255);
    data[i * 4 + 2] = clamp(blurred[i * 3 + 2] + n, 0, 255);
    data[i * 4 + 3] = 255;
  }
  return { width: W, height: H, data, channels: 4 };
}

function blurFloatRGB(src: Float32Array, w: number, h: number, radius: number): Float32Array {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const k = radius * 2 + 1;
  for (let y = 0; y < h; y++) {
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let x = -radius; x <= radius; x++) sum += src[y * w * 3 + clamp(x, 0, w - 1) * 3 + c];
      for (let x = 0; x < w; x++) {
        tmp[y * w * 3 + x * 3 + c] = sum / k;
        sum += src[y * w * 3 + clamp(x + radius + 1, 0, w - 1) * 3 + c] -
               src[y * w * 3 + clamp(x - radius, 0, w - 1) * 3 + c];
      }
    }
  }
  for (let x = 0; x < w; x++) {
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let y = -radius; y <= radius; y++) sum += tmp[clamp(y, 0, h - 1) * w * 3 + x * 3 + c];
      for (let y = 0; y < h; y++) {
        out[y * w * 3 + x * 3 + c] = sum / k;
        sum += tmp[clamp(y + radius + 1, 0, h - 1) * w * 3 + x * 3 + c] -
               tmp[clamp(y - radius, 0, h - 1) * w * 3 + x * 3 + c];
      }
    }
  }
  return out;
}

// ---------------- 红外模态 ----------------

interface IRAArgs {
  W: number; H: number;
  label: Uint8Array;
  fillGT: Uint8Array;
  cracks: ReturnType<typeof generateCracks>;
  weave: WeaveTexture;
  scene: Uint8ClampedArray;
  seed: number;
}

function renderIR(a: IRAArgs): Raster {
  const { W, H, label, cracks, weave, scene, seed } = a;
  // 红外底稿线条(仅红外可见的构图草稿)
  const under = new Uint8Array(W * H);
  const underSegs: Array<[Array<[number, number]>, number]> = [
    [[[-20, 392], [120, 372], [260, 398], [420, 380], [560, 402], [720, 388], [980, 404]], 1.4],
    [[[515, 478], [561, 444], [607, 478]], 1.3],
    [[[768, 470], [742, 400], [770, 360], [800, 402], [772, 470]], 1.2],
    [[[300, 720], [360, 640], [470, 560], [548, 524]], 1.1],
  ];
  for (const [pts, wdt] of underSegs) {
    const m = rasterizePolylineMask(pts, wdt, W, H);
    for (let i = 0; i < W * H; i++) if (m[i]) under[i] = 1;
  }
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const si = i * 4;
      const lab = label[i];
      let L: number;
      if (lab === 2) {
        L = 148 + (hash01(i ^ seed) - 0.5) * 18; // 填料红外反射中等
      } else {
        const r = scene[si], g = scene[si + 1], b = scene[si + 2];
        const lum = luma(r, g, b) / 255;
        const warm = clamp((r - b) / 255, -1, 1);
        L = 255 * (0.1 + 0.82 * lum) * (1 + 0.16 * warm);
      }
      // 织纹在红外下很强
      L *= 1 + (weave.shade(x, y) - 1) * 1.7;
      // 龟裂
      L *= 1 - 0.5 * cracks.alpha[i];
      // 红外底稿
      if (under[i]) L *= 0.55;
      // 暗角
      const d = Math.hypot(x - W / 2, y - H / 2) / Math.hypot(W / 2, H / 2);
      L *= 1 - 0.09 * clamp((d - 0.5) / 0.55, 0, 1) ** 1.5;
      L = clamp(L + (hash01(i * 7 + seed) - 0.5) * 7, 0, 255);
      data[si] = clamp(L * 1.01, 0, 255);
      data[si + 1] = clamp(L * 0.99, 0, 255);
      data[si + 2] = clamp(L * 1.04, 0, 255); // 轻微冷调
      data[si + 3] = 255;
    }
  }
  const blurred = boxBlurRGBA(data, W, H, 1);
  return { width: W, height: H, data: blurred, channels: 4 };
}

/** 生成作品档案元数据(不含 id/时间戳,由调用方补全) */
export function generatedArtworkMeta(seed: number): Omit<Artwork, 'id' | 'createdAt' | 'updatedAt'> {
  return {
    title: `山谷暮色 · 19世纪油画(测试种子 ${seed})`,
    artist: '佚名(程序生成)',
    year: '约 1870',
    technique: '布面油彩 · 含老清漆与多次补笔',
    width: GEN_W,
    height: GEN_H,
    mmPerPx: DEFAULT_MM_PER_PX,
    source: 'generated',
    seed,
    note: '本作品及其可见光/紫外/红外三张照片均由系统程序生成,附带配准与补笔真值,用于精度验证。',
  };
}

export const ROLE_ORDER: Role[] = ['visible', 'uv', 'ir'];
