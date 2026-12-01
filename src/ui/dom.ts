/** 极简 DOM 构建工具与通用 UI 辅助 */

export type Child = Node | string | number | null | undefined | false;

type Attrs = Record<string, unknown>;

const SVG_TAGS = new Set(['svg', 'path', 'polyline', 'polygon', 'line', 'circle', 'rect', 'text', 'g', 'ellipse', 'defs', 'use']);
const SVG_NS = 'http://www.w3.org/2000/svg';

export function h(tag: string, attrs?: Attrs | null, ...children: Child[]): HTMLElement {
  const isSvg = SVG_TAGS.has(tag);
  const el = (isSvg ? document.createElementNS(SVG_NS, tag) : document.createElement(tag)) as unknown as HTMLElement;
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key.startsWith('on') && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      } else if (key === 'class' || key === 'className') {
        el.setAttribute('class', String(value));
      } else if (key === 'style' && typeof value === 'object') {
        Object.assign(el.style, value as CSSStyleDeclaration);
      } else if (key === 'dataset' && typeof value === 'object') {
        Object.assign(el.dataset, value as Record<string, string>);
      } else if (key === 'text') {
        el.textContent = String(value);
      } else if (key === 'html') {
        el.innerHTML = String(value);
      } else if (key === 'value') {
        (el as HTMLInputElement).value = String(value);
      } else if (key === 'checked') {
        (el as HTMLInputElement).checked = Boolean(value);
      } else if (!isSvg && key in el) {
        try { (el as unknown as Record<string, unknown>)[key] = value; } catch { el.setAttribute(key, String(value)); }
      } else {
        el.setAttribute(key, String(value));
      }
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export function clearEl(el: HTMLElement): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function mount(root: HTMLElement, node: Node): void {
  clearEl(root);
  root.append(node);
}

export function fmtPx(v: number): string { return `${v.toFixed(1)} px`; }
export function fmtMm2(px2: number, mmPerPx: number): string {
  return `${(px2 * mmPerPx * mmPerPx).toFixed(1)} mm²`;
}
export function fmtPct(v: number, digits = 1): string { return `${(v * 100).toFixed(digits)}%`; }

let toastContainer: HTMLElement | null = null;
export function toast(message: string, kind: 'info' | 'ok' | 'err' = 'info', ms = 3200): void {
  if (!toastContainer) {
    toastContainer = h('div', { class: 'toast-container' });
    document.body.append(toastContainer);
  }
  const t = h('div', { class: `toast toast-${kind}` }, message);
  toastContainer.append(t);
  setTimeout(() => {
    t.classList.add('toast-out');
    setTimeout(() => t.remove(), 300);
  }, ms);
}

/** 通用模态框;返回关闭函数;actions 为按钮定义 */
export interface ModalAction { label: string; kind?: 'primary' | 'ghost' | 'danger'; onClick?: (close: () => void) => void | boolean }
export function showModal(title: string, body: Node | string, actions: ModalAction[]): () => void {
  const overlay = h('div', { class: 'modal-overlay' });
  const close = (): void => overlay.remove();
  const btnRow = h('div', { class: 'modal-actions' });
  for (const a of actions) {
    btnRow.append(h('button', {
      class: `btn btn-${a.kind ?? 'ghost'}`,
      onclick: (): void => {
        const ret = a.onClick?.(close);
        if (ret !== false) close();
      },
    }, a.label));
  }
  const modal = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
    h('h3', { class: 'modal-title' }, title),
    h('div', { class: 'modal-body' }, typeof body === 'string' ? document.createTextNode(body) : body),
    btnRow,
  );
  overlay.append(modal);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
  document.body.append(overlay);
  return close;
}

/** 确认对话框(Promise) */
export function confirmDialog(title: string, message: string, okLabel = '确认删除'): Promise<boolean> {
  return new Promise((resolve) => {
    showModal(title, message, [
      { label: '取消', kind: 'ghost', onClick: () => resolve(false) },
      { label: okLabel, kind: 'danger', onClick: () => resolve(true) },
    ]);
  });
}

/** 下载文本/Blob */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadText(text: string, filename: string, mime = 'text/plain'): void {
  downloadBlob(new Blob([text], { type: `${mime};charset=utf-8` }), filename);
}

export function uid(prefix = 'id'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
