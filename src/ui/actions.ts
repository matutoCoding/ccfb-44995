/** 跨页面共用动作:生成测试工程(带进度模态)、新建导入作品 */
import { buildGeneratedProject } from './pipeline';
import { showModal, h, toast } from './dom';
import type { App } from './app';

/** 生成一套新的程序测试画作并跳转 */
export async function generateDemoAndOpen(app: App, seed?: number): Promise<void> {
  const useSeed = seed ?? Math.floor(Math.random() * 90000) + 1000;
  let statusEl: HTMLElement | null = null;
  const close = showModal('生成测试画作', h('div', { class: 'gen-progress' },
    h('div', { class: 'ring small' }),
    statusEl = h('p', { class: 'gen-status' }, '准备中…'),
  ), [
    { label: '后台运行中…', kind: 'ghost', onClick: () => false },
  ]);
  // 禁用按钮(模态动作只有一个不可点按钮)
  await new Promise((r) => setTimeout(r, 60));
  try {
    const built = await buildGeneratedProject(useSeed, (msg) => { if (statusEl) statusEl.textContent = msg; });
    app.cacheSet(built.artwork.id, built.project);
    await app.refreshArtworks();
    close();
    toast(`已生成《${built.artwork.title}》:配准误差 ${built.metrics.uvMeanErr?.toFixed(2)}px,补笔 IoU ${built.metrics.iou?.toFixed(3)}`, 'ok', 5200);
    location.hash = `#/analyze/${built.artwork.id}`;
  } catch (e) {
    close();
    toast(`生成失败:${e instanceof Error ? e.message : String(e)}`, 'err', 6000);
  }
}
