/**
 * 领域类型定义 —— 紫外荧光油画修复检查系统
 * 所有核心算法模块只依赖这里的纯数据类型,可同时被浏览器 Worker 与 Node 自检脚本引用。
 */

/** 栅格图像:RGBA 或灰度均用 Uint8ClampedArray/Uint8Array 承载,长度 = width*height*channels */
export interface Raster {
  width: number;
  height: number;
  /** RGBA 时长度 w*h*4;灰度图长度 w*h(由调用方约定 channels) */
  data: Uint8ClampedArray | Uint8Array;
  channels?: 1 | 3 | 4;
}

/**
 * 二维仿射变换(Canvas 矩阵约定 [a,b,c,d,e,f]):
 *   x' = a*x + c*y + e
 *   y' = b*x + d*y + f
 * 语义:把「源图像素坐标」映射到「目标(参考)像素坐标」。
 */
export interface Affine {
  a: number; b: number; c: number; d: number; e: number; f: number;
}

export type Role = 'visible' | 'uv' | 'ir';

export const ROLE_LABEL: Record<Role, string> = {
  visible: '可见光照片',
  uv: '紫外荧光照片',
  ir: '红外照片',
};

/** 作品档案 */
export interface Artwork {
  id: string;
  title: string;
  artist: string;
  year: string;
  technique: string;
  createdAt: number;
  updatedAt: number;
  /**  canonical 工作分辨率(三图配准后的统一坐标空间) */
  width: number;
  height: number;
  /** 物理比例尺:毫米 / 像素(用于面积统计) */
  mmPerPx: number;
  source: 'generated' | 'imported';
  seed?: number;
  note?: string;
}

/** 三图配准状态:transform 把该照片像素坐标 -> 可见光 canonical 坐标 */
export interface AlignmentState {
  uv: Affine;
  ir: Affine;
  uvScore?: number;
  irScore?: number;
  /** 仅程序生成测试数据时存在:相对真值的平均/最大误差(像素) */
  uvMeanErr?: number;
  uvMaxErr?: number;
  irMeanErr?: number;
  irMaxErr?: number;
  manualUv?: boolean;
  manualIr?: boolean;
  alignedAt?: number;
}

export interface SegParams {
  /** 灵敏度 0..1(影响阈值松紧) */
  sensitivity: number;
  /** k-means 聚类数 */
  kClusters: number;
  /** 最小连通域面积(px) */
  minComponentArea: number;
  /** 形态学半径(px) */
  morphRadius: number;
}

export const DEFAULT_SEG_PARAMS: SegParams = {
  sensitivity: 0.55,
  kClusters: 6,
  minComponentArea: 180,
  morphRadius: 2,
};

/** 标注区域(多边形轮廓为 canonical 坐标的扁平 [x0,y0,x1,y1,...]) */
export interface Region {
  id: string;
  kind: 'retouch' | 'fill';
  source: 'auto' | 'manual';
  areaPx: number;
  areaMm2: number;
  cx: number;
  cy: number;
  bbox: { x: number; y: number; w: number; h: number };
  /** 九宫格位置:左上/中上/... */
  zone: string;
  contour: number[];
}

export interface ClassPixelCounts {
  other: number;
  varnish: number;
  retouch: number;
  fill: number;
}

export interface SegMetrics {
  iou: number;
  precision: number;
  recall: number;
  tp: number;
  fp: number;
  fn: number;
}

export interface ClusterInfo {
  index: number;
  count: number;
  h: number; // 0..360
  s: number; // 0..1
  v: number; // 0..1
  assignment: 'varnish' | 'retouch' | 'fill' | 'other';
}

/** 荧光分割结果(全部在 canonical 空间) */
export interface SegResult {
  width: number;
  height: number;
  /** 类别标签:0=原作/其它,1=新补笔,2=填补层,3=老清漆(强荧光区) */
  label: Uint8Array;
  retouchMask: Uint8Array;
  fillMask: Uint8Array;
  varnishMask: Uint8Array;
  /** 清漆泛黄程度估计 0..1 */
  heat: Float32Array;
  regions: Region[];
  classPixels: ClassPixelCounts;
  clusters: ClusterInfo[];
  params: SegParams;
  createdAt: number;
  /** 与生成真值对比(仅测试作品) */
  metrics?: SegMetrics;
  heatCorr?: number;
}

/** 生成器产出的真值包(测试用画作) */
export interface GroundTruth {
  seed: number;
  /** 照片 -> canonical 的真实仿射 */
  align: { uv: Affine; ir: Affine };
  /** canonical 类别标签 0/1/2 */
  label: Uint8Array;
  retouch: Uint8Array;
  fill: Uint8Array;
  damage: Uint8Array;
  /** 清漆厚度/泛黄真值 0..1 */
  varnish: Float32Array;
  yellowing: Float32Array;
  /** 去除清漆滤镜后的可见光真值(清洗模拟对照) */
  cleanTruth: Raster;
  regions: Region[];
}

/** 一次完整工程(运行时状态,不落库的 Raster 在打开时重建) */
export interface Project {
  artwork: Artwork;
  /** 原始三照片(导入/生成时的照片像素,可能带相机错位) */
  photos: Partial<Record<Role, Raster>>;
  /** 配准后 warp 到 canonical 的 UV / IR */
  aligned: { uv?: Raster; ir?: Raster };
  alignment: AlignmentState | null;
  seg: SegResult | null;
  /** 用户编辑后的补笔/填补蒙版(初始来自 seg) */
  editRetouch: Uint8Array | null;
  editFill: Uint8Array | null;
  /** 程序化缺损层 RGBA */
  damageLayer: Raster | null;
  gt: GroundTruth | null;
}

/** 清洗溶剂参数 */
export interface Solvent {
  id: string;
  name: string;
  k: number; // 动力学速率常数
  risk: '低' | '中' | '中高' | '高';
  desc: string;
}

export const SOLVENTS: Solvent[] = [
  { id: 'white-spirit', name: '石油醚 / 白精油', k: 0.45, risk: '低', desc: '温和溶解老清漆,对大多数油画颜料安全,适合初次试洗。' },
  { id: 'ethanol', name: '无水乙醇', k: 0.95, risk: '中', desc: '溶解力较强,可去除较厚氧化清漆;需控制停留时间,警惕敏感颜料。' },
  { id: 'mixed', name: '乙醇-丙酮混合溶剂', k: 1.35, risk: '中高', desc: '经典修复溶剂体系,梯度溶解;需先在边角做溶出测试。' },
  { id: 'acetone', name: '丙酮', k: 1.8, risk: '高', desc: '强溶剂,快速去除顽固清漆,可能溶胀部分现代补笔与颜料,仅限局部。' },
];

export interface CleanParams {
  solventId: string;
  timeSec: number; // 0..180 模拟清洗时间
}
