/**
 * 精度自检页(#/selftest):在浏览器内通过 Web Worker 跑完整管线,
 * 用生成真值核验两项硬指标,并把结果挂到 window.__selftest 供无头浏览器 E2E 读取。
 */
import { h } from '../dom';
import { workerClient } from '../../core/workerClient';
import { affineError } from '../../core/affine';
import { maskIoU } from '../../core/raster';
import { DEFAULT_SEG_PARAMS } from '../../core/types';
import type { PageHandle } from '../app';

const BROWSER_SEEDS = [1871, 2024, 42];

export interface SelfTestRow {
  seed: number;
  uvMeanErr: number; uvMaxErr: number;
  irMeanErr: number; irMaxErr: number;
  iou: number; fillIou: number;
  passAlign: boolean; passIoU: boolean;
  ms: number;
}

declare global {
  interface Window { __selftest?: { status: 'running' | 'pass' | 'fail'; rows: SelfTestRow[]; finishedAt?: string } }
}

export function renderSelftestPage(_app: unknown): PageHandle {
  const root = h('div', { class: 'page selftest-page' });
  const tableHost = h('div', { class: 'selftest-table-host' });
  const statusHost = h('div', { class: 'selftest-status' }, '准备运行…');
  const runBtn = h('button', { class: 'btn btn-primary' }, '重新运行浏览器自检') as HTMLButtonElement;

  window.__selftest = { status: 'running', rows: [] };

  async function run(): Promise<void> {
    runBtn.disabled = true;
    window.__selftest = { status: 'running', rows: [] };
    tableHost.replaceChildren();
    const rows: SelfTestRow[] = [];
    const t0 = performance.now();
    for (const seed of BROWSER_SEEDS) {
      statusHost.textContent = `正在运行种子 ${seed}(生成 → 配准 → 分割)…`;
      const ts = performance.now();
      try {
        const gen = await workerClient.send({ kind: 'generate', seed });
        const ds = gen.dataset;
        const [uvA, irA] = await Promise.all([
          workerClient.send({ kind: 'align', ref: ds.visible, moving: ds.uv }),
          workerClient.send({ kind: 'align', ref: ds.visible, moving: ds.ir }),
        ]);
        const uvErr = affineError(uvA.result.transform, ds.gt.align.uv, ds.width, ds.height, 48);
        const irErr = affineError(irA.result.transform, ds.gt.align.ir, ds.width, ds.height, 48);
        const uvWarp = await workerClient.send({
          kind: 'warp', image: ds.uv, transform: uvA.result.transform, outWidth: ds.width, outHeight: ds.height,
        });
        const segResp = await workerClient.send({ kind: 'segment', uvAligned: uvWarp.raster, params: DEFAULT_SEG_PARAMS });
        const m = maskIoU(segResp.result.retouchMask, ds.gt.retouch);
        const mf = maskIoU(segResp.result.fillMask, ds.gt.fill);
        const row: SelfTestRow = {
          seed,
          uvMeanErr: +uvErr.mean.toFixed(3), uvMaxErr: +uvErr.max.toFixed(2),
          irMeanErr: +irErr.mean.toFixed(3), irMaxErr: +irErr.max.toFixed(2),
          iou: +m.iou.toFixed(4), fillIou: +mf.iou.toFixed(4),
          passAlign: uvErr.mean < 2 && irErr.mean < 2,
          passIoU: m.iou > 0.85,
          ms: Math.round(performance.now() - ts),
        };
        rows.push(row);
        window.__selftest = { status: 'running', rows: [...rows] };
        renderTable(rows);
      } catch (e) {
        statusHost.textContent = `种子 ${seed} 失败:${e instanceof Error ? e.message : String(e)}`;
        console.error(e);
      }
    }
    const allPass = rows.length === BROWSER_SEEDS.length && rows.every((r) => r.passAlign && r.passIoU);
    window.__selftest = { status: allPass ? 'pass' : 'fail', rows, finishedAt: new Date().toISOString() };
    statusHost.replaceChildren(
      h('div', { class: `selftest-verdict ${allPass ? 'pass' : 'fail'}` },
        allPass ? '✅ 浏览器 Worker 管线全部达标:配准误差 < 2px,补笔 IoU > 0.85' : '❌ 存在未达标项,请检查'),
      h('div', { class: 'selftest-meta' }, `总耗时 ${((performance.now() - t0) / 1000).toFixed(1)}s · 种子 ${BROWSER_SEEDS.join(', ')} · Node 端 8 种子验证见 npm run metrics`),
    );
    runBtn.disabled = false;
  }

  function renderTable(rows: SelfTestRow[]): void {
    const trs = rows.map((r) => h('tr', null,
      h('td', null, String(r.seed)),
      h('td', null, `${r.uvMeanErr} / ${r.uvMaxErr}`),
      h('td', null, `${r.irMeanErr} / ${r.irMaxErr}`),
      h('td', null, h('span', { class: `badge ${r.passAlign ? 'badge-pass' : 'badge-warn'}` }, r.passAlign ? '<2px ✓' : '超标')),
      h('td', null, r.iou.toFixed(4)),
      h('td', null, r.fillIou.toFixed(3)),
      h('td', null, h('span', { class: `badge ${r.passIoU ? 'badge-pass' : 'badge-warn'}` }, r.passIoU ? '>0.85 ✓' : '未达标')),
      h('td', null, `${r.ms}ms`),
    ));
    tableHost.replaceChildren(h('div', { class: 'table-wrap' }, h('table', { class: 'data-table selftest-table' },
      h('thead', null, h('tr', null,
        h('th', null, '种子'), h('th', null, 'UV 误差 mean/max px'), h('th', null, 'IR 误差 mean/max px'),
        h('th', null, '配准判定'), h('th', null, '补笔 IoU'), h('th', null, '填补 IoU'),
        h('th', null, 'IoU 判定'), h('th', null, '耗时'))),
      h('tbody', null, ...trs))));
  }

  runBtn.addEventListener('click', () => { void run(); });
  root.append(
    h('div', { class: 'page-head' },
      h('div', null, h('h2', { class: 'page-title' }, '精度自检(浏览器内真实 Worker 管线)'),
        h('p', { class: 'page-desc' }, '用程序生成的真值核验:三图配准平均误差 < 2 像素;补笔识别与生成真值的交并比 IoU > 0.85。结果同时写入 window.__selftest。')),
      runBtn),
    statusHost,
    tableHost,
    h('div', { class: 'panel selftest-notes' },
      h('h3', { class: 'panel-title' }, '验证说明'),
      h('ul', { class: 'conclusion-list' },
        h('li', null, '数据由 src/core/paint/generator.ts 确定性生成:9 个修复位点(补笔/填补)、老清漆泛黄场、画布织纹与龟裂纹,并对 UV/IR 施加随机仿射错位。'),
        h('li', null, '配准:金字塔边缘 NCC + Top-K 多起点 + 亚像素模式搜索 + 全分辨率细网格抛光。'),
        h('li', null, '分割:HSV 亮度/色相规则 + k-means 聚类自适应 + 形态学/连通域/轮廓。'),
        h('li', null, '命令行 `npm run metrics` 会跑 8 个种子并在 test-output/ 输出诊断图与 metrics.json。'))),
  );
  void run();

  return { el: root };
}
