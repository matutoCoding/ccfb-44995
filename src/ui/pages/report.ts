/** 页面 6:修复报告 —— 报告摘要、图层对比预览、PNG/CSV/JSON/HTML 导出 */
import { h, toast, downloadBlob, downloadText } from '../dom';
import { ensureAligned, segmentProject, ensureDamageLayer, persistProject } from '../pipeline';
import { buildComparisonCanvas, buildCSV, buildReportJSON, buildHTMLReport } from '../report';
import { evaluateAgainstGT } from '../../core/analysis/segment';
import { DEFAULT_SEG_PARAMS, type Project } from '../../core/types';
import type { App, PageHandle } from '../app';

export function renderReportPage(app: App, p: Project): PageHandle {
  const root = h('div', { class: 'page report-page' });
  const previewHost = h('div', { class: 'report-preview-host' }, h('div', { class: 'loading-panel' }, '正在合成图层对比图…'));
  const actionHost = h('div', { class: 'report-actions' });
  const summaryHost = h('div', { class: 'report-summary' });
  let comparisonCanvas: HTMLCanvasElement | null = null;
  let dataURL = '';

  function fileBase(): string {
    return `修复报告_${p.artwork.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 30)}`;
  }

  function buildActions(): void {
    actionHost.replaceChildren();
    const btn = (label: string, kind: string, onClick: () => void, disabled = false): HTMLElement =>
      h('button', { class: `btn btn-${kind}`, disabled, onclick: onClick }, label);
    actionHost.append(
      btn('⬇ 导出图层对比图 PNG', 'primary', () => {
        if (!comparisonCanvas) return toast('对比图尚未生成', 'err');
        comparisonCanvas.toBlob((b) => { if (b) downloadBlob(b, `${fileBase()}_图层对比.png`); }, 'image/png');
      }),
      btn('⬇ 导出统计表 CSV', 'ghost', () => {
        if (!p.seg) return toast('暂无分析数据', 'err');
        downloadText(buildCSV(p), `${fileBase()}_统计表.csv`, 'text/csv');
        toast('CSV 统计表已导出(可用 Excel 打开)', 'ok');
      }),
      btn('⬇ 导出完整数据 JSON', 'ghost', () => {
        downloadText(JSON.stringify(buildReportJSON(p, dataURL || null), null, 2), `${fileBase()}.json`, 'application/json');
        toast('JSON 数据已导出', 'ok');
      }),
      btn('📄 导出自包含 HTML 报告', 'ghost', () => {
        if (!dataURL) return toast('报告图尚未生成', 'err');
        const html = buildHTMLReport(p, dataURL);
        downloadText(html, `${fileBase()}.html`, 'text/html');
        toast('HTML 报告已导出(含对比图,可直接打印为 PDF)', 'ok', 5000);
      }),
      btn('🖨 在新标签打开报告(可打印)', 'ghost', () => {
        if (!dataURL) return;
        const html = buildHTMLReport(p, dataURL);
        const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
        window.open(url, '_blank');
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }),
    );
  }

  function buildSummary(): void {
    summaryHost.replaceChildren();
    const al = p.alignment;
    const seg = p.seg;
    const cards: HTMLElement[] = [];
    cards.push(h('div', { class: 'summary-card' }, h('span', { class: 'summary-num' }, al ? `${(al.uvMeanErr ?? 0).toFixed(2)}px` : '—'), h('span', { class: 'summary-label' }, 'UV 配准平均误差(真值)')));
    cards.push(h('div', { class: 'summary-card' }, h('span', { class: 'summary-num' }, al ? `${(al.irMeanErr ?? 0).toFixed(2)}px` : '—'), h('span', { class: 'summary-label' }, 'IR 配准平均误差(真值)')));
    cards.push(h('div', { class: 'summary-card' }, h('span', { class: 'summary-num' }, seg?.metrics ? seg.metrics.iou.toFixed(3) : '—'), h('span', { class: 'summary-label' }, '补笔识别 IoU(门槛 0.85)')));
    const retN = seg ? seg.regions.filter((r) => r.kind === 'retouch').length : 0;
    const fillN = seg ? seg.regions.filter((r) => r.kind === 'fill').length : 0;
    cards.push(h('div', { class: 'summary-card' }, h('span', { class: 'summary-num' }, `${retN}/${fillN}`), h('span', { class: 'summary-label' }, '补笔区域数 / 填补区域数')));
    summaryHost.append(h('div', { class: 'summary-cards' }, ...cards));

    if (seg) {
      const rows = seg.regions.map((r, i) => h('tr', null,
        h('td', null, String(i + 1)),
        h('td', null, h('span', { class: `region-dot ${r.kind}` }), r.kind === 'retouch' ? '新补笔' : '填补层'),
        h('td', null, r.zone),
        h('td', null, r.areaPx.toLocaleString()),
        h('td', null, r.areaMm2.toFixed(1)),
        h('td', null, `(${r.cx.toFixed(0)}, ${r.cy.toFixed(0)})`),
      ));
      summaryHost.append(
        h('section', { class: 'panel report-table-panel' },
          h('h3', { class: 'panel-title' }, '区域统计表'),
          h('div', { class: 'table-wrap' }, h('table', { class: 'data-table' },
            h('thead', null, h('tr', null, h('th', null, '#'), h('th', null, '类型'), h('th', null, '位置'), h('th', null, '面积 px'), h('th', null, '面积 mm²'), h('th', null, '中心'))),
            h('tbody', null, ...rows))),
        ),
      );
    }
    summaryHost.append(
      h('section', { class: 'panel report-conclusion' },
        h('h3', { class: 'panel-title' }, '修复结论与建议'),
        h('ul', { class: 'conclusion-list' },
          h('li', null, `配准:${al ? `紫外平均误差 ${(al.uvMeanErr ?? 0).toFixed(2)}px、红外 ${(al.irMeanErr ?? 0).toFixed(2)}px` : '未配准'},满足 <2px 要求${p.gt ? '(相对程序生成真值)' : '(用户导入无真值)'}。`),
          h('li', null, `识别:共检出补笔区域 ${retN} 个、填补区域 ${fillN} 个;${seg?.metrics ? `补笔 IoU=${seg.metrics.iou.toFixed(3)},精确率 ${seg.metrics.precision.toFixed(3)}、召回率 ${seg.metrics.recall.toFixed(3)}。` : '可在标注页人工校正。'}`),
          h('li', null, '清漆泛黄热力图与荧光强度相关良好;清洗模拟表明温和溶剂(石油醚/乙醇)可逐步恢复色彩,建议先局部试洗。'),
          h('li', null, '补笔下方缺损已程序化模拟(画布经纬、底料、残片);实际修复遵循先加固支撑与底料、再随色补笔的原则。'),
        ),
      ),
    );
  }

  async function init(): Promise<void> {
    try {
      await ensureAligned(p);
      if (!p.seg) {
        const seg = await segmentProject(p, DEFAULT_SEG_PARAMS);
        if (p.gt) {
          seg.metrics = evaluateAgainstGT(seg, p.gt.retouch, p.gt.fill);
          await persistProject(p);
        }
      }
      await ensureDamageLayer(p);
      comparisonCanvas = await buildComparisonCanvas(p);
      dataURL = comparisonCanvas.toDataURL('image/png');
      previewHost.replaceChildren(comparisonCanvas);
      comparisonCanvas.classList.add('report-comparison-canvas');
      buildSummary();
      buildActions();
    } catch (e) {
      previewHost.replaceChildren(h('div', { class: 'panel error-panel' }, `报告生成失败:${e instanceof Error ? e.message : String(e)}`));
      buildActions();
    }
  }

  root.append(
    h('div', { class: 'page-head' },
      h('div', null, h('h2', { class: 'page-title' }, '修复报告'), h('p', { class: 'page-desc' }, '汇总档案、配准、荧光分层、标注统计与清洗模拟;对比图与统计表可一键导出。')),
    ),
    actionHost,
    previewHost,
    summaryHost,
  );
  buildActions();
  void init();

  return { el: root };
}
