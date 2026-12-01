/** 页面 2:图像导入与三图配准(自动金字塔 NCC + 手动微调 + WebGL 实时对比) */
import { h, toast, showModal } from '../dom';
import { Stage } from '../stage';
import { workerClient } from '../../core/workerClient';
import { alignProject, fillProjectWithGenerated, persistProject } from '../pipeline';
import { fileToRaster, rasterToPNGBlob } from '../imageio';
import { idb } from '../../core/db/idb';
import { decomposeAffine, trsAffine, invertAffine } from '../../core/affine';
import { ROLE_LABEL, type Project, type Role } from '../../core/types';
import type { App, PageHandle } from '../app';

const ROLES: Role[] = ['visible', 'uv', 'ir'];

export function renderImportPage(app: App, p: Project): PageHandle {
  const root = h('div', { class: 'page import-page' });
  let stage: Stage | null = null;
  let destroyed = false;

  // 手动微调参数(当前编辑中的 T:照片->canonical)
  const mkParams = (pair: 'uv' | 'ir'): { tx: number; ty: number; rotDeg: number; s: number } => {
    if (!p.alignment) return { tx: 0, ty: 0, rotDeg: 0, s: 1 };
    const d = decomposeAffine(p.alignment[pair]);
    return { tx: d.tx, ty: d.ty, rotDeg: d.rotDeg, s: d.scale };
  };
  const editParams: Record<'uv' | 'ir', { tx: number; ty: number; rotDeg: number; s: number }> = {
    uv: mkParams('uv'), ir: mkParams('ir'),
  };
  let activePair: 'uv' | 'ir' = 'uv';
  let regView = 2;
  let regMix = 0.5;

  const statusLine = h('div', { class: 'align-status' }, '尚未自动配准');
  const resultsBox = h('div', { class: 'align-results' });
  const pairTabs = h('div', { class: 'seg-tabs' });
  const sliderHost = h('div', { class: 'slider-stack' });

  function currentT(pair: 'uv' | 'ir') {
    const q = editParams[pair];
    return trsAffine(q.tx, q.ty, (q.rotDeg * Math.PI) / 180, q.s);
  }

  function syncViewer(): void {
    if (!stage) return;
    const st = stage.state;
    st.regMode = true;
    st.regPair = activePair === 'uv' ? 0 : 1;
    st.regView = regView;
    st.regMix = regMix;
    st.moveMat = invertAffine(currentT(activePair));
    stage.redraw();
  }

  function uploadPhotos(): void {
    if (!stage) return;
    if (p.photos.visible) stage.viewer.uploadRGBA(0, p.photos.visible);
    if (p.photos.uv) stage.viewer.uploadRGBA(1, p.photos.uv);
    if (p.photos.ir) stage.viewer.uploadRGBA(2, p.photos.ir);
    syncViewer();
  }

  function renderResults(): void {
    resultsBox.replaceChildren();
    for (const pair of ['uv', 'ir'] as const) {
      const a = p.alignment?.[pair];
      const errMean = pair === 'uv' ? p.alignment?.uvMeanErr : p.alignment?.irMeanErr;
      const errMax = pair === 'uv' ? p.alignment?.uvMaxErr : p.alignment?.irMaxErr;
      const score = pair === 'uv' ? p.alignment?.uvScore : p.alignment?.irScore;
      if (!a) {
        resultsBox.append(h('div', { class: 'result-row muted' }, `${ROLE_LABEL[pair]}:未配准`));
        continue;
      }
      const d = decomposeAffine(a);
      const errBadge = errMean !== undefined
        ? h('span', { class: `badge ${errMean < 2 ? 'badge-pass' : 'badge-warn'}`, title: '相对生成真值的平均对齐误差' },
          `误差 ${errMean.toFixed(2)}px${errMax !== undefined ? ` / max ${errMax.toFixed(1)}` : ''}`)
        : h('span', { class: 'badge' }, `NCC ${((score ?? 0) * 100).toFixed(0)}%`);
      resultsBox.append(h('div', { class: 'result-card' },
        h('div', { class: 'result-head' }, h('strong', null, ROLE_LABEL[pair]), errBadge),
        h('div', { class: 'result-vals' },
          `dx ${d.tx.toFixed(2)} · dy ${d.ty.toFixed(2)} · 旋转 ${d.rotDeg.toFixed(3)}° · 缩放 ${d.scale.toFixed(4)}`,
        ),
      ));
    }
  }

  function buildSliders(): void {
    sliderHost.replaceChildren();
    const q = editParams[activePair];
    const mkSlider = (label: string, key: keyof typeof q, min: number, max: number, step: number, fmt: (v: number) => string): HTMLElement => {
      const val = h('span', { class: 'slider-val' }, fmt(q[key]));
      const input = h('input', {
        type: 'range', class: 'slider', min: String(min), max: String(max), step: String(step), value: String(q[key]),
        oninput: (e: Event): void => {
          const v = Number((e.target as HTMLInputElement).value);
          q[key] = v;
          val.textContent = fmt(v);
          syncViewer();
        },
      }) as HTMLInputElement;
      const nudge = (delta: number): void => {
        q[key] = Math.max(min, Math.min(max, q[key] + delta));
        input.value = String(q[key]); val.textContent = fmt(q[key]); syncViewer();
      };
      return h('div', { class: 'slider-row' },
        h('div', { class: 'slider-label' }, h('span', null, label), val),
        h('div', { class: 'slider-input-row' },
          h('button', { class: 'btn btn-mini', onclick: (): void => nudge(-step * 10) }, '−'),
          input,
          h('button', { class: 'btn btn-mini', onclick: (): void => nudge(step * 10) }, '＋'),
        ),
      );
    };
    sliderHost.append(
      mkSlider('水平平移 dx', 'tx', -24, 24, 0.05, (v) => `${v.toFixed(2)}px`),
      mkSlider('垂直平移 dy', 'ty', -24, 24, 0.05, (v) => `${v.toFixed(2)}px`),
      mkSlider('旋转', 'rotDeg', -4, 4, 0.01, (v) => `${v.toFixed(3)}°`),
      mkSlider('缩放', 's', 0.96, 1.04, 0.0005, (v) => v.toFixed(4)),
      h('div', { class: 'slider-actions' },
        h('button', {
          class: 'btn btn-ghost btn-sm',
          onclick: (): void => {
            if (p.alignment) {
              const d = decomposeAffine(p.alignment[activePair]);
              Object.assign(editParams[activePair], d);
            }
            buildSliders(); syncViewer();
          },
        }, '恢复自动结果'),
        h('button', {
          class: 'btn btn-primary btn-sm',
          onclick: async (): Promise<void> => {
            // 把手动微调写入 alignment 并持久化
            if (!p.alignment) {
              p.alignment = {
                uv: currentT('uv'), ir: currentT('ir'), alignedAt: Date.now(),
              };
            } else {
              p.alignment[activePair] = currentT(activePair);
              p.alignment.manualUv = activePair === 'uv' ? true : p.alignment.manualUv;
              p.alignment.manualIr = activePair === 'ir' ? true : p.alignment.manualIr;
              p.alignment.alignedAt = Date.now();
            }
            // 用最终变换重 warp,供分析页使用
            try {
              const role: Role = activePair === 'uv' ? 'uv' : 'ir';
              const img = p.photos[role];
              if (img) {
                const r = await workerClient.send({
                  kind: 'warp', image: img, transform: p.alignment[activePair],
                  outWidth: p.artwork.width, outHeight: p.artwork.height,
                });
                p.aligned[activePair] = r.raster;
              }
              await persistProject(p);
              statusLine.textContent = `手动微调已保存(${ROLE_LABEL[activePair]})`;
              toast('微调变换已保存', 'ok');
            } catch (e) { toast(`保存失败:${String(e)}`, 'err'); }
          },
        }, '保存微调'),
      ),
    );
  }

  function buildPairTabs(): void {
    pairTabs.replaceChildren();
    for (const pair of ['uv', 'ir'] as const) {
      pairTabs.append(h('button', {
        class: `seg-btn ${activePair === pair ? 'active' : ''}`,
        onclick: (): void => { activePair = pair; buildPairTabs(); buildSliders(); syncViewer(); },
      }, pair === 'uv' ? '紫外 UV' : '红外 IR'));
    }
  }

  // ---------- 照片槽 ----------
  function slotCard(role: Role): HTMLElement {
    const meta = h('div', { class: 'slot-meta' });
    const thumb = h('div', { class: 'slot-thumb' });
    const fileInput = h('input', { type: 'file', accept: 'image/*', class: 'hidden-input' }) as HTMLInputElement;
    const refreshSlot = async (): Promise<void> => {
      const r = p.photos[role];
      meta.replaceChildren();
      thumb.replaceChildren();
      if (r) {
        meta.append(h('span', { class: 'slot-status ok' }, '已导入'), h('span', { class: 'slot-dims' }, `${r.width}×${r.height}`));
        const url = URL.createObjectURL(await rasterToPNGBlob(r));
        thumb.append(h('img', { src: url, alt: ROLE_LABEL[role] }));
      } else {
        meta.append(h('span', { class: 'slot-status missing' }, '缺失'));
        thumb.append(h('div', { class: 'slot-placeholder' }, '暂无图像'));
      }
    };
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (file) void handleFile(role, file);
    });
    const drop = h('div', {
      class: 'slot-card',
      ondragover: (e: DragEvent): void => { e.preventDefault(); drop.classList.add('drag-over'); },
      ondragleave: (): void => drop.classList.remove('drag-over'),
      ondrop: (e: DragEvent): void => {
        e.preventDefault(); drop.classList.remove('drag-over');
        const f = e.dataTransfer?.files?.[0];
        if (f) void handleFile(role, f);
      },
    },
      h('div', { class: 'slot-head' },
        h('span', { class: `role-dot role-${role}` }),
        h('strong', null, ROLE_LABEL[role]),
        h('button', { class: 'btn btn-mini', onclick: (): void => fileInput.click() }, '选择文件')),
      thumb, meta, fileInput);
    void refreshSlot();
    return drop;
  }

  async function handleFile(role: Role, file: File): Promise<void> {
    try {
      statusLine.textContent = `正在解码 ${file.name}…`;
      const { raster, blob } = await fileToRaster(file, 1280);
      p.photos[role] = raster;
      await idb.putAsset({ key: `${p.artwork.id}__${role}`, artworkId: p.artwork.id, role, width: raster.width, height: raster.height, blob, createdAt: Date.now() });
      if (role === 'visible') { p.artwork.width = raster.width; p.artwork.height = raster.height; }
      // 图像变更后旧配准/分析失效
      p.alignment = null; p.aligned = {}; p.seg = null; p.editRetouch = null; p.editFill = null;
      Object.assign(editParams.uv, { tx: 0, ty: 0, rotDeg: 0, s: 1 });
      Object.assign(editParams.ir, { tx: 0, ty: 0, rotDeg: 0, s: 1 });
      await persistProject(p);
      toast(`${ROLE_LABEL[role]}已导入`, 'ok');
      build();
    } catch (e) { toast(`导入失败:${String(e)}`, 'err'); }
  }

  let refreshRoot: () => void = (): void => undefined;
  function rootDispatchRefresh(): void { refreshRoot(); }

  // ---------- 整体布局 ----------
  function build(): void {
    root.replaceChildren();
    if (stage) { stage.destroy(); stage = null; }

    const hasAnyPhoto = ROLES.some((r) => p.photos[r]);
    const left = h('aside', { class: 'side-panel import-side' },
      h('section', { class: 'panel' },
        h('h3', { class: 'panel-title' }, '三波段照片'),
        h('div', { class: 'slot-list' }, ...ROLES.map((r) => slotCard(r))),
        p.artwork.source === 'imported' && !p.gt ? h('button', {
          class: 'btn btn-ghost btn-block',
          onclick: async (): Promise<void> => {
            const seed = Math.floor(Math.random() * 90000) + 1000;
            const close = showModal('载入程序生成测试三图', h('div', { class: 'gen-progress' }, h('div', { class: 'ring small' }), h('p', { class: 'gen-status' }, '生成中…')),
              [{ label: '运行中…', kind: 'ghost', onClick: () => false }]);
            const status = document.querySelector('.gen-status') as HTMLElement | null;
            try {
              await fillProjectWithGenerated(p, seed, (m) => { if (status) status.textContent = m; });
              app.cacheSet(p.artwork.id, p);
              close();
              toast('测试三图与真值已载入,配准/分割已完成', 'ok', 5000);
              build();
            } catch (e) { close(); toast(`生成失败:${String(e)}`, 'err'); }
          },
        }, '🎲 一键载入程序生成测试三图(带真值)') : null,
      ),
      h('section', { class: 'panel' },
        h('h3', { class: 'panel-title' }, '自动配准'),
        statusLine,
        h('button', {
          class: 'btn btn-primary btn-block',
          disabled: !(p.photos.visible && (p.photos.uv || p.photos.ir)),
          onclick: async (): Promise<void> => {
            const close = showModal('自动配准中', h('div', { class: 'gen-progress' }, h('div', { class: 'ring small' }), h('p', { class: 'gen-status' }, '准备…')),
              [{ label: '处理中…', kind: 'ghost', onClick: () => false }]);
            const status = document.querySelector('.gen-status') as HTMLElement | null;
            try {
              await alignProject(p, (m) => { if (status) status.textContent = m; });
              Object.assign(editParams.uv, p.alignment ? decomposeAffine(p.alignment.uv) : editParams.uv);
              Object.assign(editParams.ir, p.alignment ? decomposeAffine(p.alignment.ir) : editParams.ir);
              close();
              renderResults(); buildSliders(); buildPairTabs(); uploadPhotos();
              statusLine.textContent = '自动配准完成;可在下方手动微调';
              toast('自动配准完成', 'ok');
            } catch (e) { close(); toast(`配准失败:${String(e)}`, 'err'); }
          },
        }, '开始自动配准(金字塔 NCC)'),
        resultsBox,
      ),
      h('section', { class: 'panel' },
        h('h3', { class: 'panel-title' }, '手动微调'),
        h('p', { class: 'panel-hint' }, '若自动配准有残差,拖动滑块或用 ± 按钮微调;右侧对比图实时更新。调整后请点「保存微调」。'),
        pairTabs,
        sliderHost,
        h('a', {
          class: 'btn btn-primary btn-block goto-next',
          href: `#/analyze/${p.artwork.id}`,
          onclick: (): void => { void persistProject(p); },
        }, '保存并进入荧光分析 →'),
      ),
    );

    const toolbar = h('div', { class: 'stage-toolbar' },
      h('div', { class: 'toolbar-group' },
        h('span', { class: 'toolbar-label' }, '对比:'),
        ...[
          ['ref', '仅可见光', 0],
          ['mov', '仅待配图', 1],
          ['blend', '混合', 2],
          ['checker', '棋盘', 3],
          ['diff', '差值', 4],
        ].map(([key, label, view]) => h('button', {
          class: `tool-btn ${regView === view ? 'active' : ''}`,
          onclick: (): void => { regView = view as number; build(); },
        }, label)),
      ),
      h('div', { class: 'toolbar-group' },
        h('span', { class: 'toolbar-label' }, '混合度'),
        (() => {
          const range = h('input', { type: 'range', min: '0', max: '1', step: '0.01', value: String(regMix), class: 'slider mini',
            oninput: (e: Event): void => { regMix = Number((e.target as HTMLInputElement).value); syncViewer(); } }) as HTMLInputElement;
          return range;
        })(),
      ),
      h('div', { class: 'toolbar-group zoom-group' },
        h('button', { class: 'tool-btn', onclick: (): void => stage?.zoomBy(1 / 1.25) }, '－'),
        h('button', { class: 'tool-btn', onclick: (): void => stage?.resetView() }, '适配'),
        h('button', { class: 'tool-btn', onclick: (): void => stage?.zoomBy(1.25) }, '＋'),
      ),
    );

    const stageWrap = h('div', { class: 'stage-panel' }, toolbar, h('div', { class: 'stage-host' }));
    root.append(h('div', { class: 'import-layout' }, left, stageWrap));

    if (!hasAnyPhoto) {
      const host = stageWrap.querySelector('.stage-host')!;
      host.append(h('div', { class: 'stage-empty' },
        h('h3', null, '尚未导入照片'),
        h('p', null, '从左侧分别导入可见光、紫外荧光、红外三张照片;或对测试作品一键载入程序生成的三图。'),
      ));
      return;
    }
    try {
      stage = new Stage();
      stage.container.classList.add('stage-fill');
      stageWrap.querySelector('.stage-host')!.append(stage.container);
      stage.onOverlayDraw = null;
      uploadPhotos();
      renderResults();
      buildSliders();
      buildPairTabs();
      if (p.alignment) {
        const uvErr = p.alignment.uvMeanErr;
        const irErr = p.alignment.irMeanErr;
        statusLine.textContent = uvErr !== undefined && irErr !== undefined
          ? `已载入自动配准结果(对真值平均误差 UV ${uvErr.toFixed(2)}px / IR ${irErr.toFixed(2)}px);可微调或重新自动配准`
          : `已载入配准结果(UV NCC ${((p.alignment.uvScore ?? 0) * 100).toFixed(0)}% / IR ${((p.alignment.irScore ?? 0) * 100).toFixed(0)}%);可微调或重新自动配准`;
      }
    } catch (e) {
      stageWrap.querySelector('.stage-host')!.append(h('div', { class: 'stage-empty error' }, `WebGL2 初始化失败:${String(e)}`));
    }
  }

  refreshRoot = build;
  build();

  return {
    el: root,
    cleanup: (): void => { destroyed = true; stage?.destroy(); stage = null; },
  };
}
