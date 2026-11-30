/**
 * 紫外荧光物理模型常量
 *
 * 生成器按这些波段合成荧光,分割器按同一标定阈值分类,
 * 类别之间保留明确的强度/色相间隔(模拟真实材料的荧光特性):
 *
 *  类别        强度 I(0..255)   色相 H(°)        饱和度
 *  背景/颜料   20 – 65          低饱和,色相弥散  0.05–0.25
 *  老化清漆    85 – 140         55 – 95(黄绿)   0.45–0.70
 *  填补层      115 – 175        5 – 35(暖橙)    0.55–0.80
 *  新补笔      190 – 245        175 – 225(淡蓝白)0.20–0.45
 */

export const FLUORO = {
  /** 强度阈值 */
  intensity: {
    bgMax: 72,
    varnishMin: 78,
    retouchMin: 182,
    fillingMin: 108,
    fillingMax: 182,
  },
  /** 色相阈值(度) */
  hue: {
    varnishMin: 48,
    varnishMax: 105,
    fillingMin: 0,
    fillingMax: 42,
    retouchMin: 160,
    retouchMax: 235,
  },
  /** 饱和度下限(低于则归背景) */
  saturation: {
    classMin: 0.18,
  },
  /** 生成器使用的类别波段中心 */
  bands: {
    varnish: { i: 112, iSpread: 20, h: 76, hSpread: 9, s: 0.58, sSpread: 0.07 },
    filling: { i: 146, iSpread: 12, h: 21, hSpread: 7, s: 0.68, sSpread: 0.06 },
    retouch: { i: 216, iSpread: 12, h: 200, hSpread: 12, s: 0.32, sSpread: 0.06 },
    background: { i: 42, iSpread: 14 },
  },
  /** 传感器噪声 σ(8bit) */
  sensorNoiseSigma: 5,
} as const;

/** 老化清漆的可见光颜色(透明黄棕)与 α 上限 */
export const VARNISH_VIS = {
  color: [172, 128, 42] as const,
  alphaMax: 0.34,
  alphaMin: 0.16,
};
