/** 页面 1:作品档案库 */
import { h, showModal, confirmDialog, toast, uid } from '../dom';
import { idb } from '../../core/db/idb';
import { generateDemoAndOpen } from '../actions';
import type { App, PageHandle } from '../app';
import type { Artwork } from '../../core/types';

function metaBadges(a: Artwork): HTMLElement {
  const wrap = h('div', { class: 'card-badges' });
  if (a.source === 'generated') wrap.append(h('span', { class: 'tag tag-gen' }, '程序生成 · 含真值'));
  else wrap.append(h('span', { class: 'tag tag-import' }, '用户导入'));
  return wrap;
}

async function cardMetrics(a: Artwork, card: HTMLElement): Promise<void> {
  try {
    const state = await idb.kvGet<{ alignment?: { uvMeanErr?: number } | null; seg?: { metrics?: { iou?: number } } | null }>(`project:${a.id}`);
    const row = h('div', { class: 'card-metrics' });
    if (state?.alignment?.uvMeanErr !== undefined) {
      row.append(h('span', { class: 'metric-chip', title: '自动配准平均误差(对生成真值)' },
        `配准 ${state.alignment.uvMeanErr.toFixed(2)}px`));
    }
    if (state?.seg?.metrics?.iou !== undefined) {
      const iou = state.seg.metrics.iou;
      row.append(h('span', { class: `metric-chip ${iou > 0.85 ? 'good' : 'warn'}`, title: '补笔识别 IoU(对生成真值)' },
        `IoU ${iou.toFixed(3)}`));
    }
    if (row.children.length) card.append(row);
  } catch { /* 无状态时忽略 */ }
}

async function thumbnail(a: Artwork, img: HTMLImageElement): Promise<void> {
  const rec = await idb.getAsset(a.id, 'visible');
  if (rec) img.src = URL.createObjectURL(rec.blob);
  else img.remove();
}

function openNewArtworkModal(app: App): void {
  const title = h('input', { class: 'input', placeholder: '例如:匿名肖像(19世纪末)', value: '' }) as HTMLInputElement;
  const artist = h('input', { class: 'input', placeholder: '作者(可留空)', value: '' }) as HTMLInputElement;
  const year = h('input', { class: 'input', placeholder: '年代,如 1887', value: '' }) as HTMLInputElement;
  const widthMm = h('input', { class: 'input', type: 'number', value: '600', min: '50' }) as HTMLInputElement;
  const body = h('div', { class: 'form-grid' },
    h('label', { class: 'field' }, h('span', null, '作品名称'), title),
    h('label', { class: 'field' }, h('span', null, '作者'), artist),
    h('label', { class: 'field' }, h('span', null, '年代'), year),
    h('label', { class: 'field' }, h('span', null, '画面物理宽度(mm,用于面积统计)'), widthMm),
    h('p', { class: 'form-hint' }, '创建后进入「图像导入与配准」页,可分别导入可见光 / 紫外 / 红外照片;也可在该页一键载入系统生成的测试三图。'),
  );
  showModal('新建作品档案', body, [
    { label: '取消', kind: 'ghost' },
    {
      label: '创建并进入导入', kind: 'primary',
      onClick: (close): void => {
        const now = Date.now();
        const a: Artwork = {
          id: uid('art'),
          title: title.value.trim() || '未命名作品',
          artist: artist.value.trim() || '未知作者',
          year: year.value.trim(),
          technique: '布面油彩',
          createdAt: now, updatedAt: now,
          width: 960, height: 720,
          mmPerPx: Number(widthMm.value) > 0 ? Number(widthMm.value) / 960 : 0.625,
          source: 'imported',
        };
        void idb.putArtwork(a).then(async () => {
          await app.refreshArtworks();
          app.cacheSet(a.id, { artwork: a, photos: {}, aligned: {}, alignment: null, seg: null, editRetouch: null, editFill: null, damageLayer: null, gt: null });
          close();
          location.hash = `#/import/${a.id}`;
        });
      },
    },
  ]);
}

export function renderArchivePage(app: App): PageHandle {
  const grid = h('div', { class: 'card-grid' });
  const empty = h('div', { class: 'panel empty-panel' },
    h('h3', null, '档案库为空'),
    h('p', null, '系统首次启动会自动生成一套带真值的测试画作;你也可以立即生成新的随机种子测试画,或新建档案导入自己的三张照片。'),
  );

  const head = h('div', { class: 'page-head' },
    h('div', null,
      h('h2', { class: 'page-title' }, '作品档案'),
      h('p', { class: 'page-desc' }, '所有作品、三波段照片、配准状态、标注与分析结果均保存在浏览器 IndexedDB 中,不上传服务器。'),
    ),
    h('div', { class: 'head-actions' },
      h('button', { class: 'btn btn-ghost', onclick: (): void => openNewArtworkModal(app) }, '新建导入作品'),
      h('button', { class: 'btn btn-primary', onclick: (): void => { void generateDemoAndOpen(app); } }, '🎲 生成测试画作'),
    ),
  );

  const listWrap = h('div', { class: 'archive-list' }, grid);

  const renderCards = async (): Promise<void> => {
    await app.refreshArtworks();
    grid.replaceChildren();
    if (app.artworks.length === 0) { listWrap.replaceChildren(empty); return; }
    listWrap.replaceChildren(grid);
    for (const a of app.artworks) {
      const img = h('img', { class: 'card-thumb', alt: a.title }) as HTMLImageElement;
      const hasAnalysis = !!app.cacheGet(a.id)?.seg;
      const openBtn = h('button', {
        class: 'btn btn-primary btn-sm',
        onclick: (): void => { location.hash = hasAnalysis ? `#/analyze/${a.id}` : `#/import/${a.id}`; },
      }, '打开工作台 →');
      const importBtn = h('button', {
        class: 'btn btn-ghost btn-sm',
        onclick: (): void => { location.hash = `#/import/${a.id}`; },
      }, '配准');
      const delBtn = h('button', {
        class: 'btn btn-danger-ghost btn-sm',
        title: '删除档案及其全部照片与分析',
        onclick: async (): Promise<void> => {
          const ok = await confirmDialog('删除作品', `确定删除《${a.title}》及其全部照片、标注与分析数据?此操作不可撤销。`);
          if (!ok) return;
          await app.deleteArtwork(a.id);
          toast('档案已删除', 'ok');
          void renderCards();
        },
      }, '删除');
      const card = h('article', { class: 'art-card' },
        h('div', { class: 'card-thumb-wrap' }, img, h('span', { class: 'card-source-corner' }, a.source === 'generated' ? 'TEST' : 'IMPORT')),
        h('div', { class: 'card-body' },
          h('h3', { class: 'card-title' }, a.title),
          h('p', { class: 'card-meta' }, `${a.artist}${a.year ? ` · ${a.year}` : ''}`),
          metaBadges(a),
          h('div', { class: 'card-actions' }, openBtn, importBtn, delBtn),
        ),
      );
      grid.append(card);
      void thumbnail(a, img);
      void cardMetrics(a, card);
    }
  };
  void renderCards();

  return { el: h('div', { class: 'page archive-page' }, head, listWrap) };
}
