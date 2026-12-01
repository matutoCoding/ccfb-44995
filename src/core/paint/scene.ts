/**
 * 程序化绘制一幅 19 世纪风格的风景油画(黄昏山谷、农舍、河流、树木、小径)。
 * 只生成「画面设计 + 笔触」层;画布织纹与龟裂在 generator 中按类别叠加,
 * 这样补笔区域可以不携带旧龟裂,符合材料逻辑。
 */
import { Painter } from './painter';
import { mulberry32 } from '../rng';
import { hexToRgb, type RGB } from '../color';

const C = (hex: string): RGB => hexToRgb(hex);

export function paintScene(seed: number, w: number, h: number): Painter {
  const rnd = mulberry32(seed * 7919 + 13);
  const p = new Painter(w, h, C('#6b7f9e'));

  // ---------- 天空:黄昏渐变 ----------
  p.verticalGradient([
    { at: 0.0, color: C('#586d92') },
    { at: 0.32, color: C('#8798b2') },
    { at: 0.5, color: C('#c3c2b4') },
    { at: 0.58, color: C('#e6d2a0') },
    { at: 0.62, color: C('#e0c489') },
  ]);

  // 天空笔触(横向扫笔)
  const skyColors = ['#7d90ad', '#93a3bb', '#aab4c4', '#d8cfb2', '#e9d8ab'].map(C);
  for (let i = 0; i < 1400; i++) {
    const y = rnd() * h * 0.58;
    const x = rnd() * w;
    const col = skyColors[Math.floor(rnd() * skyColors.length)];
    const len = 14 + rnd() * 46;
    p.line(x, y, x + len, y + (rnd() - 0.5) * 5, 2 + rnd() * 5, col, 0.10 + rnd() * 0.18);
  }

  // ---------- 落日与光晕 ----------
  const sunX = w * 0.70, sunY = h * 0.40;
  for (let i = 0; i < 26; i++) {
    const r = 130 - i * 4.2;
    p.ellipse(sunX, sunY, r, r * 0.92, C('#f4ddA6'.toLowerCase()), 0.05, 0.9);
  }
  p.ellipse(sunX, sunY, 34, 34, C('#f7e3b4'), 0.9, 0.2);
  p.ellipse(sunX, sunY, 20, 20, C('#fbf0d2'), 0.95, 0.15);

  // ---------- 云团 ----------
  const cloud = (cx: number, cy: number, scale: number): void => {
    const cols = [C('#e9e4d6'), C('#d6d8dc'), C('#c2c8d4'), C('#f0e6cc')];
    for (let i = 0; i < 90; i++) {
      const ang = rnd() * Math.PI * 2;
      const rad = Math.pow(rnd(), 0.6);
      const x = cx + Math.cos(ang) * 90 * scale * rad;
      const y = cy + Math.sin(ang) * 22 * scale * rad;
      p.ellipse(x, y, (10 + rnd() * 26) * scale, (6 + rnd() * 12) * scale, cols[Math.floor(rnd() * cols.length)], 0.16 + rnd() * 0.2, 0.5);
    }
  };
  cloud(w * 0.24, h * 0.16, 1.15);
  cloud(w * 0.52, h * 0.10, 0.9);
  cloud(w * 0.85, h * 0.22, 1.0);
  cloud(w * 0.40, h * 0.30, 0.7);

  // 飞鸟(细笔触,远景区结构)
  for (let i = 0; i < 7; i++) {
    const bx = w * (0.12 + rnd() * 0.5), by = h * (0.10 + rnd() * 0.16);
    const s = 4 + rnd() * 5;
    p.polyline([[bx - s, by], [bx, by + s * 0.5], [bx + s, by]], 1.6, C('#3a4252'), 0.7);
  }

  // ---------- 远山(三层大气透视) ----------
  const ridge = (baseY: number, amp: number, color: RGB, jag: number): Array<[number, number]> => {
    const pts: Array<[number, number]> = [[-20, h]];
    const top: Array<[number, number]> = [];
    let y = baseY;
    for (let x = -20; x <= w + 20; x += 26) {
      y = baseY + (rnd() - 0.5) * amp + Math.sin(x * 0.011 + seed) * amp * 0.4;
      y += (rnd() - 0.5) * jag;
      top.push([x, y]);
    }
    pts.push(...top, [w + 20, h]);
    p.polygon(pts, color, 0.96);
    // 山体笔触
    for (let i = 0; i < 500; i++) {
      const tx = rnd() * w;
      const ty = baseY - amp + rnd() * (h * 0.16);
      if (ty > baseY + amp) continue;
      p.line(tx, ty, tx + 8 + rnd() * 26, ty + (rnd() - 0.5) * 6, 2 + rnd() * 4, color, 0.12);
    }
    return top;
  };
  ridge(h * 0.50, 46, C('#8290ab'), 10);
  ridge(h * 0.55, 40, C('#677694'), 12);
  const nearRidge = ridge(h * 0.60, 34, C('#54637f'), 14);

  // 山脊高光(受光边缘)
  for (let i = 0; i < nearRidge.length - 1; i++) {
    if (rnd() < 0.5) p.line(nearRidge[i][0], nearRidge[i][1], nearRidge[i + 1][0], nearRidge[i + 1][1], 2.2, C('#9aa6bd'), 0.35);
  }

  // ---------- 中景丘陵 ----------
  const hillPts: Array<[number, number]> = [[-20, h * 0.66]];
  for (let x = -20; x <= w + 20; x += 40) {
    hillPts.push([x, h * 0.63 + Math.sin(x * 0.008 + 2) * 26 + (rnd() - 0.5) * 14]);
  }
  hillPts.push([w + 20, h], [-20, h]);
  p.polygon(hillPts, C('#6f7a4c'), 0.98);
  for (let i = 0; i < 900; i++) {
    const x = rnd() * w, y = h * (0.60 + rnd() * 0.12);
    const cols = ['#7d8a52', '#5f6c3e', '#8f9258', '#6b7546'].map(C);
    p.ellipse(x, y, 4 + rnd() * 12, 2 + rnd() * 5, cols[Math.floor(rnd() * cols.length)], 0.18, 0.5);
  }

  // ---------- 河流(从远方汇向前景) ----------
  const river: Array<[number, number]> = [
    [w * 0.47, h * 0.60], [w * 0.53, h * 0.60],
    [w * 0.60, h * 0.72], [w * 0.66, h * 0.86],
    [w * 0.62, h * 1.02], [w * 0.36, h * 1.02],
    [w * 0.40, h * 0.86], [w * 0.44, h * 0.72],
  ];
  p.polygon(river, C('#aebcc6'), 0.95);
  // 水面横向反光笔触
  const waterCols = ['#cdd6dc', '#93a7b8', '#e4d9b8', '#8298ac', '#b9c6cf'].map(C);
  for (let i = 0; i < 700; i++) {
    const y = h * (0.62 + rnd() * 0.38);
    const t = (y / h - 0.62) / 0.38;
    const cx = w * (0.47 + 0.06 * t) + (rnd() - 0.5) * w * (0.05 + 0.2 * t);
    const len = 8 + rnd() * (20 + 50 * t);
    p.line(cx, y, cx + len, y + (rnd() - 0.5) * 2, 1.6 + rnd() * 3.4, waterCols[Math.floor(rnd() * waterCols.length)], 0.22 + rnd() * 0.3);
  }
  // 落日在水面的金色倒影
  for (let i = 0; i < 90; i++) {
    const y = h * (0.66 + rnd() * 0.32);
    const t = (y / h - 0.66) / 0.34;
    const x = w * (0.55 + 0.02 * t) + (rnd() - 0.5) * (14 + 60 * t);
    p.line(x, y, x + 6 + rnd() * 26 * t, y, 2 + rnd() * 3, C('#e8c987'), 0.3 + rnd() * 0.3);
  }

  // ---------- 农舍 ----------
  const hx = w * 0.585, hy = h * 0.665;
  // 墙体
  p.polygon([[hx - 46, hy], [hx + 46, hy], [hx + 46, hy + 46], [hx - 46, hy + 46]], C('#c9b187'), 1);
  for (let i = 0; i < 120; i++) {
    p.line(hx - 44 + rnd() * 88, hy + rnd() * 44, hx - 44 + rnd() * 88, hy + rnd() * 44, 1.5, C('#b39a70'), 0.25);
  }
  // 屋顶
  p.polygon([[hx - 58, hy + 2], [hx, hy - 34], [hx + 58, hy + 2]], C('#7c3f30'), 1);
  for (let i = 0; i < 60; i++) {
    const rx = hx - 52 + rnd() * 104;
    const ry = hy - 30 + rnd() * 30;
    p.line(rx, ry, rx + 10 + rnd() * 14, ry + 6, 2.5, C('#93503c'), 0.3);
  }
  // 门与窗
  p.fillRect(hx - 8, hy + 18, 16, 28, C('#43301f'), 1);
  p.fillRect(hx - 34, hy + 12, 14, 14, C('#2c2620'), 1);
  p.fillRect(hx + 20, hy + 12, 14, 14, C('#2c2620'), 1);
  p.fillRect(hx - 32, hy + 14, 4, 4, C('#e8c878'), 0.85); // 窗内暖光
  // 烟囱
  p.fillRect(hx + 26, hy - 40, 10, 22, C('#6b4a3c'), 1);

  // ---------- 大树 ----------
  const tx = w * 0.80, ty = h * 0.66;
  p.line(tx, ty + 60, tx - 6, ty - 10, 13, C('#4a3726'), 1);
  p.line(tx - 2, ty + 10, tx - 26, ty - 26, 6, C('#4a3726'), 0.95);
  p.line(tx, ty + 6, tx + 24, ty - 24, 5, C('#4a3726'), 0.95);
  const leafCols = ['#33451f', '#40552a', '#4f6333', '#5f713c', '#6f8048'].map(C);
  for (let i = 0; i < 420; i++) {
    const ang = rnd() * Math.PI * 2;
    const rad = Math.pow(rnd(), 0.55);
    const x = tx + Math.cos(ang) * 78 * rad;
    const y = ty - 34 + Math.sin(ang) * 62 * rad;
    p.ellipse(x, y, 7 + rnd() * 17, 5 + rnd() * 11, leafCols[Math.floor(rnd() * leafCols.length)], 0.5 + rnd() * 0.4, 0.45);
  }
  // 受光叶簇
  for (let i = 0; i < 90; i++) {
    const x = tx - 30 + rnd() * 60, y = ty - 80 + rnd() * 50;
    p.ellipse(x, y, 5 + rnd() * 10, 4 + rnd() * 7, C('#82945a'), 0.35, 0.5);
  }

  // ---------- 前景地面 ----------
  const ground: Array<[number, number]> = [[-20, h * 0.74]];
  for (let x = -20; x <= w + 20; x += 50) ground.push([x, h * 0.72 + Math.sin(x * 0.01) * 10 + (rnd() - 0.5) * 8]);
  ground.push([w + 20, h + 20], [-20, h + 20]);
  p.polygon(ground, C('#57432d'), 1);
  // 地面大笔触
  const groundCols = ['#4a3826', '#63503a', '#6f5c40', '#3f3020', '#7a6744'].map(C);
  for (let i = 0; i < 1600; i++) {
    const x = rnd() * w, y = h * (0.74 + rnd() * 0.26);
    const len = 10 + rnd() * 34;
    p.line(x, y, x + len, y + (rnd() - 0.5) * 6, 2.5 + rnd() * 6, groundCols[Math.floor(rnd() * groundCols.length)], 0.16 + rnd() * 0.22);
  }
  // 草叶/杂草
  const grassCols = ['#6d7038', '#7e7c42', '#565c2e', '#8a844c'].map(C);
  for (let i = 0; i < 700; i++) {
    const x = rnd() * w, y = h * (0.78 + rnd() * 0.22);
    p.line(x, y, x + (rnd() - 0.5) * 8, y - 4 - rnd() * 10, 1.2 + rnd() * 1.6, grassCols[Math.floor(rnd() * grassCols.length)], 0.4 + rnd() * 0.3);
  }

  // ---------- 蜿蜒小径(通向农舍) ----------
  const path: Array<[number, number]> = [
    [w * 0.40, h + 10], [w * 0.52, h + 10],
    [w * 0.50, h * 0.90], [w * 0.55, h * 0.80],
    [hx + 6, hy + 48], [hx - 10, hy + 48],
    [w * 0.47, h * 0.80], [w * 0.44, h * 0.90],
  ];
  p.polygon(path, C('#9a8055'), 0.95);
  for (let i = 0; i < 300; i++) {
    const y = h * (0.78 + rnd() * 0.22);
    const t = (y / h - 0.78) / 0.22;
    const xc = w * (0.47 + 0.02 * Math.sin(t * 6));
    const x = xc + (rnd() - 0.5) * (30 + 70 * t);
    p.ellipse(x, y, 3 + rnd() * 9, 2 + rnd() * 4, [C('#b09668'), C('#846c46'), C('#a68c5e')][Math.floor(rnd() * 3)], 0.3, 0.5);
  }

  // ---------- 前景岩石 ----------
  const rock = (cx: number, cy: number, rx: number, ry: number): void => {
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < 9; i++) {
      const a = (i / 9) * Math.PI * 2;
      const wob = 0.8 + rnd() * 0.4;
      pts.push([cx + Math.cos(a) * rx * wob, cy + Math.sin(a) * ry * wob]);
    }
    p.polygon(pts, C('#6b5f50'), 1);
    p.polygon(pts.map(([x, y]) => [cx + (x - cx) * 0.55 - rx * 0.12, cy + (y - cy) * 0.55 - ry * 0.2] as [number, number]), C('#8a7d6a'), 0.8);
    for (let i = 0; i < 40; i++) {
      p.line(cx - rx + rnd() * rx * 2, cy - ry + rnd() * ry * 2, cx - rx + rnd() * rx * 2, cy - ry + rnd() * ry * 2, 2, C('#544a3e'), 0.3);
    }
  };
  rock(w * 0.16, h * 0.90, 52, 30);
  rock(w * 0.88, h * 0.93, 64, 34);
  rock(w * 0.68, h * 0.98, 40, 22);

  // 全局笔触统一颗粒(油画布上的颜料起伏)
  for (let i = 0; i < 2600; i++) {
    const x = rnd() * w, y = rnd() * h;
    p.line(x, y, x + 3 + rnd() * 10, y + (rnd() - 0.5) * 3, 1 + rnd() * 2, C(rnd() < 0.5 ? '#ffffff' : '#000000'), 0.025);
  }

  return p;
}
