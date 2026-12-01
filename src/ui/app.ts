/** 应用入口状态与哈希路由 */
import { idb } from '../core/db/idb';
import { buildGeneratedProject, loadProject } from './pipeline';
import { h } from './dom';
import { buildTopbar, workflowTabs } from './shell';
import type { Artwork, Project } from '../core/types';
import { renderArchivePage } from './pages/archive';
import { renderImportPage } from './pages/import';
import { renderAnalyzePage } from './pages/analyze';
import { renderRetouchPage } from './pages/retouch';
import { renderCleanPage } from './pages/clean';
import { renderReportPage } from './pages/report';
import { renderSelftestPage } from './pages/selftest';

export interface PageHandle {
  el: HTMLElement;
  cleanup?: () => void;
}

const PAGE_RENDERERS: Record<string, (app: App, p: Project) => PageHandle> = {
  import: renderImportPage,
  analyze: renderAnalyzePage,
  retouch: renderRetouchPage,
  clean: renderCleanPage,
  report: renderReportPage,
};

export class App {
  artworks: Artwork[] = [];
  private cache = new Map<string, Project>();
  private routeCleanup: (() => void) | null = null;

  cacheSet(id: string, p: Project): void { this.cache.set(id, p); }
  cacheGet(id: string): Project | undefined { return this.cache.get(id); }

  setBoot(msg: string): void {
    const el = document.getElementById('boot-msg');
    if (el) el.textContent = msg;
  }

  async refreshArtworks(): Promise<void> {
    this.artworks = await idb.listArtworks();
  }

  async init(): Promise<void> {
    this.setBoot('正在打开 IndexedDB 档案库…');
    this.artworks = await idb.listArtworks();
    if (this.artworks.length === 0) {
      this.setBoot('首次启动:正在生成示范测试画作、三种照片并跑通配准/识别管线(约 5–8 秒)…');
      try {
        const built = await buildGeneratedProject(1871, (m) => this.setBoot(m));
        this.cache.set(built.artwork.id, built.project);
        await this.refreshArtworks();
      } catch (e) {
        this.setBoot(`示范数据生成失败:${e instanceof Error ? e.message : String(e)}。可进入档案页手动生成。`);
        await new Promise((r) => setTimeout(r, 2600));
      }
    }
    document.getElementById('boot-splash')?.remove();
    window.addEventListener('hashchange', () => this.route());
    this.route();
  }

  async openProject(id: string): Promise<Project | null> {
    const cached = this.cache.get(id);
    if (cached) return cached;
    const p = await loadProject(id, this.artworks);
    if (p) this.cache.set(id, p);
    return p;
  }

  async deleteArtwork(id: string): Promise<void> {
    await idb.deleteArtwork(id);
    this.cache.delete(id);
    await this.refreshArtworks();
  }

  private route(): void {
    this.routeCleanup?.();
    this.routeCleanup = null;
    const root = document.getElementById('app');
    if (!root) return;
    root.innerHTML = '';
    const hash = location.hash || '#/';
    const segs = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    const section = segs[0] ?? 'archive';

    const main = h('main', { class: 'route-main' }, h('div', { class: 'loading-panel' }, '正在加载…'));
    const shell = h('div', { class: 'app-shell' }, buildTopbar(this, section), main);
    root.append(shell);

    void this.renderRoute(section, segs.slice(1), main);
  }

  private async renderRoute(section: string, rest: string[], main: HTMLElement): Promise<void> {
    try {
      if (section === 'archive' || section === '') {
        const page = renderArchivePage(this);
        main.replaceChildren(page.el);
        this.routeCleanup = page.cleanup ?? null;
        return;
      }
      if (section === 'selftest') {
        const page = renderSelftestPage(this);
        main.replaceChildren(page.el);
        this.routeCleanup = page.cleanup ?? null;
        return;
      }
      const id = rest[0];
      if (!id) { location.hash = '#/'; return; }
      const p = await this.openProject(id);
      if (!p) {
        main.replaceChildren(h('div', { class: 'panel empty-panel' },
          h('p', null, '未找到该作品档案(可能已被删除)。'),
          h('a', { class: 'btn btn-primary', href: '#/' }, '返回作品档案')));
        return;
      }
      const tabs = workflowTabs(this, p, section);
      const content = h('div', { class: 'page-content' });
      main.replaceChildren(tabs, content);
      const renderer = PAGE_RENDERERS[section];
      if (!renderer) { location.hash = `#/analyze/${id}`; return; }
      const page = renderer(this, p);
      content.replaceChildren(page.el);
      this.routeCleanup = page.cleanup ?? null;
    } catch (e) {
      main.replaceChildren(h('div', { class: 'panel error-panel' },
        h('h3', null, '页面渲染出错'),
        h('pre', { class: 'error-pre' }, e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e))));
    }
  }
}
