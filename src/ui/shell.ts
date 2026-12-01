/** 应用外壳:顶部导航栏 + 作品工作流步骤标签 */
import { h } from './dom';
import { generateDemoAndOpen } from './actions';
import type { App } from './app';
import type { Project } from '../core/types';

function logoMark(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 32 32');
  svg.classList.add('brand-mark');
  svg.innerHTML = `
    <rect x="3" y="4" width="26" height="24" rx="2" fill="none" stroke="#d9a441" stroke-width="1.6"/>
    <path d="M6 22 L12 14 L16 18 L20 11 L26 22" fill="none" stroke="#7fd4c1" stroke-width="1.6" stroke-linejoin="round"/>
    <circle cx="22" cy="9" r="2.2" fill="#d9a441"/>
    <path d="M8 26 h16" stroke="#d9a441" stroke-width="1.2" opacity=".6"/>`;
  return svg;
}

export function buildTopbar(app: App, current: string): HTMLElement {
  const navLink = (href: string, label: string, key: string): HTMLElement =>
    h('a', { class: `topnav-link ${current === key ? 'active' : ''}`, href }, label);
  return h('header', { class: 'topbar' },
    h('div', { class: 'brand' },
      logoMark(),
      h('div', { class: 'brand-text' },
        h('h1', null, '紫外荧光油画修复检查系统'),
        h('span', { class: 'brand-sub' }, 'UV Fluorescence · Registration · Retouch · Cleaning · Report'),
      ),
    ),
    h('nav', { class: 'topnav' },
      navLink('#/', '作品档案', 'archive'),
      navLink('#/selftest', '精度自检', 'selftest'),
      h('button', {
        class: 'btn btn-primary btn-sm',
        onclick: (): void => { void generateDemoAndOpen(app); },
      }, '＋ 生成测试画作'),
    ),
  );
}

interface TabDef { key: string; label: string; href: string; done: boolean; }

export function workflowTabs(app: App, p: Project, active: string): HTMLElement {
  const id = p.artwork.id;
  const hasAlign = !!p.alignment;
  const hasSeg = !!p.seg;
  const tabs: TabDef[] = [
    { key: 'import', label: '① 图像导入与配准', href: `#/import/${id}`, done: hasAlign },
    { key: 'analyze', label: '② 荧光分析', href: `#/analyze/${id}`, done: hasSeg },
    { key: 'retouch', label: '③ 补笔标注', href: `#/retouch/${id}`, done: hasSeg },
    { key: 'clean', label: '④ 清洗模拟', href: `#/clean/${id}`, done: hasSeg },
    { key: 'report', label: '⑤ 修复报告', href: `#/report/${id}`, done: hasSeg },
  ];
  const badges: HTMLElement[] = [];
  if (p.gt && p.alignment?.uvMeanErr !== undefined && p.seg?.metrics?.iou !== undefined) {
    badges.push(h('span', { class: 'badge badge-pass', title: '相对程序生成真值' },
      `配准 ${p.alignment.uvMeanErr.toFixed(2)}px`));
    badges.push(h('span', { class: 'badge badge-pass' },
      `补笔 IoU ${p.seg.metrics.iou.toFixed(3)}`));
  } else if (p.alignment?.uvScore !== undefined) {
    badges.push(h('span', { class: 'badge', title: '配准 NCC 相关度' },
      `配准相关度 ${(p.alignment.uvScore * 100).toFixed(0)}%`));
  }
  return h('div', { class: 'workflow-bar' },
    h('div', { class: 'workflow-title' },
      h('a', { class: 'workflow-back', href: '#/', title: '返回档案库' }, '←'),
      h('div', { class: 'workflow-name' },
        h('strong', null, p.artwork.title),
        h('span', { class: 'workflow-meta' },
          `${p.artwork.artist} · ${p.artwork.year || '年代不详'} · ${p.artwork.width}×${p.artwork.height}`,
          p.artwork.source === 'generated' ? h('span', { class: 'tag tag-gen' }, '程序生成测试') : h('span', { class: 'tag tag-import' }, '用户导入'),
        ),
      ),
      h('div', { class: 'workflow-badges' }, ...badges),
    ),
    h('nav', { class: 'stepper' },
      ...tabs.map((t) => h('a', {
        class: `step ${active === t.key ? 'active' : ''} ${t.done ? 'done' : ''}`,
        href: t.href,
      },
        h('span', { class: 'step-dot' }, t.done ? '✓' : ''),
        h('span', { class: 'step-label' }, t.label),
      )),
    ),
  );
}
