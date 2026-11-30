/**
 * 全局领域类型定义
 *
 * 坐标系约定:
 *  - 所有图像与掩膜均以 VIS(可见光)图为基准,宽高一致
 *  - 配准变换 reg 表示「把 UV / IR 像素坐标变换到 VIS 坐标」的 2x3 仿射矩阵
 *    [a b tx; b? ...] 这里用 {a,b,c,d,tx,ty}:x' = a*x + c*y + tx, y' = b*x + d*y + ty
 *  - 掩膜为 Uint8Array,每像素 1 字节,类别 id 见 SegClass
 */

export type ImageKind = 'vis' | 'uv' | 'ir';

/** 荧光分割类别 */
export enum SegClass {
  /** 背景(画布/无显著荧光) */
  Background = 0,
  /** 老化清漆(中等强度、黄绿荧光) */
  Varnish = 1,
  /** 新补笔(高亮、近白/淡蓝荧光) */
  Retouch = 2,
  /** 填补层(中低强度、暖橙荧光) */
  Filling = 3,
}

export const SEG_CLASS_META: Record<
  SegClass,
  { label: string; color: [number, number, number]; short: string }
> = {
  [SegClass.Background]: { label: '背景', color: [40, 40, 48], short: 'BG' },
  [SegClass.Varnish]: { label: '老化清漆', color: [210, 180, 60], short: 'VA' },
  [SegClass.Retouch]: { label: '新补笔', color: [90, 200, 255], short: 'RT' },
  [SegClass.Filling]: { label: '填补层', color: [235, 120, 70], short: 'FL' },
};

/** 2x3 仿射变换(行主序): x' = a*x + c*y + tx; y' = b*x + d*y + ty */
export interface Affine2D {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

export function identityAffine(): Affine2D {
  return { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
}

export function affineFromArray(m: number[]): Affine2D {
  return { a: m[0], b: m[1], c: m[2], d: m[3], tx: m[4], ty: m[5] };
}

export function affineToArray(m: Affine2D): number[] {
  return [m.a, m.b, m.c, m.d, m.tx, m.ty];
}

export function invertAffine(m: Affine2D): Affine2D {
  const det = m.a * m.d - m.b * m.c;
  const inv = 1 / det;
  const a = m.d * inv;
  const b = -m.b * inv;
  const c = -m.c * inv;
  const d = m.a * inv;
  // 逆变换平移项
  const tx = -(a * m.tx + c * m.ty);
  const ty = -(b * m.tx + d * m.ty);
  return { a, b, c, d, tx, ty };
}

export function applyAffine(m: Affine2D, x: number, y: number): [number, number] {
  return [m.a * x + m.c * y + m.tx, m.b * x + m.d * y + m.ty];
}

/** 复合:先做 t1 再做 t2,返回 t2 ∘ t1 */
export function composeAffine(t1: Affine2D, t2: Affine2D): Affine2D {
  return {
    a: t2.a * t1.a + t2.c * t1.b,
    b: t2.b * t1.a + t2.d * t1.b,
    c: t2.a * t1.c + t2.c * t1.d,
    d: t2.b * t1.c + t2.d * t1.d,
    tx: t2.a * t1.tx + t2.c * t1.ty + t2.tx,
    ty: t2.b * t1.tx + t2.d * t1.ty + t2.ty,
  };
}

/** 通用 RGBA 图像缓冲 */
export interface ImageBuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** 单通道 8bit 缓冲(掩膜 / 强度图) */
export interface PlaneBuffer {
  width: number;
  height: number;
  data: Uint8Array;
}

/** 浮点单通道缓冲(热力图、强度) */
export interface FloatPlane {
  width: number;
  height: number;
  data: Float32Array;
}

/** 配准结果 */
export interface RegistrationResult {
  /** 从源图(UV/IR)到基准图(VIS)的仿射变换 */
  transform: Affine2D;
  /** 平移分量(像素,基准坐标系) */
  shiftX: number;
  shiftY: number;
  /** 估计的旋转角(度) */
  rotationDeg: number;
  /** 估计的缩放 */
  scale: number;
  /** 相位相关峰值 0..1,越大越可信 */
  confidence: number;
  /** 残差(亚像素峰拟合后的相关面能量占比) */
  residual: number;
  /** 自动配准耗时 ms */
  elapsedMs: number;
}

/** 多边形轮廓(基准图像素坐标) */
export interface Contour {
  id: string;
  classId: SegClass;
  /** 闭合多边形点 [x0,y0,x1,y1,...] */
  points: number[];
  areaPx: number;
  /** 质心 */
  cx: number;
  cy: number;
}

/** 分割结果 */
export interface SegmentationResult {
  width: number;
  height: number;
  /** 每像素类别 Uint8Array */
  labels: Uint8Array;
  contours: Contour[];
  /** 各类别面积(像素)与占比 */
  stats: SegStats[];
  /** 荧光强度平面(0..1),用于热力图 */
  intensity: Float32Array;
  /** 色相平面(度 0..360) */
  hue: Float32Array;
  /** 黄化程度热力图 0..1(由清漆带荧光强度标定) */
  yellowing: Float32Array;
  elapsedMs: number;
}

export interface SegStats {
  classId: SegClass;
  label: string;
  areaPx: number;
  percent: number;
}

/** 生成数据的真值(ground truth),用于精度校验 */
export interface GroundTruth {
  width: number;
  height: number;
  /** 与 labels 同尺寸的类别图(生成时写入) */
  labels: Uint8Array;
  /** 生成时施加给 UV/IR 的错位变换(源→VIS) */
  uvShift: { dx: number; dy: number; rotationDeg: number };
  irShift: { dx: number; dy: number; rotationDeg: number };
  /** 补笔区域数量 */
  retouchRegionCount: number;
  /** 填补区域数量 */
  fillingRegionCount: number;
  /** 清漆平均黄化参数 0..1 */
  varnishYellowing: number;
  seed: number;
}

/** 配准/分割精度指标 */
export interface AccuracyMetrics {
  /** 配准对齐误差(像素),基准坐标下变换残差的均值与最大值 */
  registrationMeanErrorPx: number;
  registrationMaxErrorPx: number;
  registrationPass: boolean;
  /** 补笔识别 IoU(对比真值) */
  retouchIoU: number;
  /** 各类别 IoU */
  classIoU: { classId: SegClass; iou: number }[];
  meanIoU: number;
  iouPass: boolean;
}

/** IndexedDB 中存储的作品档案 */
export interface ArtworkRecord {
  id: string;
  title: string;
  artist: string;
  year: string;
  medium: string;
  dimensions: string;
  accessionNo: string;
  note: string;
  createdAt: number;
  updatedAt: number;
  /** 缩略图 dataURL */
  thumbnail?: string;
  /** 是否为程序生成的测试样本 */
  synthetic: boolean;
  /** 生成种子 */
  seed?: number;
}

export interface ImageRecord {
  id: string;
  artworkId: string;
  kind: ImageKind;
  width: number;
  height: number;
  /** blob 存储 key(images store 的 key 与本 id 相同) */
  blobId: string;
  createdAt: number;
  /** 该图相对 VIS 的配准结果(UV/IR) */
  registration?: RegistrationResult;
  /** 手动微调(在自动配准基础上的附加平移/旋转) */
  manualAdjust?: { dx: number; dy: number; rotationDeg: number };
}

export interface AnalysisRecord {
  id: string;
  artworkId: string;
  updatedAt: number;
  /** 分割 labels(可被手工编辑) */
  labels: Uint8Array;
  contours: Contour[];
  stats: SegStats[];
  intensity: Float32Array;
  hue: Float32Array;
  /** 黄化热力图平面 0..1 */
  yellowing: Float32Array;
  /** 清洗模拟参数历史 */
  cleaningState?: CleaningState;
}

export interface CleaningState {
  /** 溶剂类型 */
  solvent: SolventType;
  /** 作用时间(分钟) */
  minutes: number;
  /** 清漆去除比例 0..1 */
  removal: number;
}

export type SolventType = 'mild' | 'medium' | 'strong';

export const SOLVENT_META: Record<
  SolventType,
  { label: string; ratePerMin: number; maxStrength: number; color: string }
> = {
  // ratePerMin: 每分钟去除清漆的比例
  mild: { label: '弱溶剂(矿物酒精)', ratePerMin: 0.04, maxStrength: 0.55, color: '#7fd0ff' },
  medium: { label: '中溶剂(丙酮混合)', ratePerMin: 0.11, maxStrength: 0.85, color: '#ffd166' },
  strong: { label: '强溶剂(二甲基甲酰胺)', ratePerMin: 0.22, maxStrength: 1.0, color: '#ff7b7b' },
};
