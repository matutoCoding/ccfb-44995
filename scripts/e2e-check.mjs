/**
 * 无头 Chrome E2E(零依赖,CDP over Node 内置 WebSocket):
 *  1. 打开 #/selftest,等待浏览器内 Worker 管线的三种种子指标全部达标
 *  2. 打开档案页,验证首次启动自动生成的测试作品卡片
 *  3. 依次进入 分析/标注/清洗/报告 页,验证 WebGL 画布与关键内容,截图存档
 *  4. 收集页面异常与 console 错误
 * 用法:先 `npm run build && npm run preview`(或脚本自行假设 4173),再 `npm run e2e`
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const CHROME = process.env.CHROME_BIN || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.E2E_BASE || 'http://127.0.0.1:4173';
const PORT = Number(process.env.CDP_PORT || 9222);
const ROOT = process.cwd();
const OUT = join(ROOT, 'test-output', 'e2e');
const PROFILE = join(ROOT, 'test-output', `chrome-profile-${PORT}`);
mkdirSync(OUT, { recursive: true });

const results = { steps: [], consoleErrors: [], exceptions: [], selftest: null, screenshots: [] };
function check(name, ok, detail = '') {
  results.steps.push({ name, ok: !!ok, detail: String(detail).slice(0, 500) });
  console.log(`[E2E] ${ok ? 'PASS' : 'FAIL'} ${name} ${detail ? '— ' + detail : ''}`);
}

const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${PROFILE}`,
  '--no-first-run', '--no-default-browser-check',
  '--disable-popup-blocking',
  '--ignore-gpu-blocklist',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--window-size=1680,1050',
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });
let chromeLog = '';
chrome.stdout.on('data', (d) => { chromeLog += d.toString(); });
chrome.stderr.on('data', (d) => { chromeLog += d.toString(); });

async function waitForCDP(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return;
    } catch { /* retry */ }
    await sleep(500);
  }
  throw new Error('Chrome CDP 未就绪。日志尾部:\n' + chromeLog.slice(-1500));
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.eventHandlers = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')));
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else {
        for (const h of this.eventHandlers) h(msg);
      }
    });
  }
  async connect() { await this.ready; }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  onEvent(h) { this.eventHandlers.push(h); }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('页面求值异常: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result?.value;
  }
  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    const file = join(OUT, name);
    writeFileSync(file, Buffer.from(r.data, 'base64'));
    results.screenshots.push(name);
    console.log(`[E2E] 截图 ${name}`);
  }
  close() { try { this.ws.close(); } catch { /* noop */ } }
}

async function poll(fn, { timeout = 120000, interval = 2000, label = 'condition' } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = { error: String(e) }; }
    await sleep(interval);
  }
  throw new Error(`等待超时: ${label}; 最后状态: ${JSON.stringify(last)?.slice(0, 300)}`);
}

try {
  await waitForCDP();
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const pageTarget = targets.find((t) => t.type === 'page');
  if (!pageTarget) throw new Error('未找到 page target');
  const cdp = new CDP(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Log.enable');
  cdp.onEvent((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      results.exceptions.push(d.exception?.description || d.text);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && (msg.params.type === 'error' || msg.params.type === 'warning')) {
      const text = msg.params.args.map((a) => a.value || a.description || '').join(' ');
      if (text && !text.includes('favicon')) results.consoleErrors.push(`[${msg.params.type}] ${text}`);
    }
    if (msg.method === 'Log.entryAdded' && msg.params.entry?.level === 'error') {
      results.consoleErrors.push('[log] ' + msg.params.entry.text);
    }
  });

  // ---------- 1) 自检页(浏览器 Worker 真值指标) ----------
  await cdp.send('Page.navigate', { url: `${BASE}/#/selftest` });
  await poll(async () => {
    const s = await cdp.eval(`window.__selftest && window.__selftest.status`);
    return s === 'pass' || s === 'fail' ? s : null;
  }, { timeout: 240000, interval: 2000, label: 'selftest 完成' });
  const st = await cdp.eval(`JSON.stringify(window.__selftest)`);
  results.selftest = JSON.parse(st);
  console.log('[E2E] 自检结果:', JSON.stringify(results.selftest.rows, null, 1));
  check('浏览器自检 status=pass', results.selftest.status === 'pass' && results.selftest.rows.length === 3,
    `status=${results.selftest.status} rows=${results.selftest.rows.length} ` +
    results.selftest.rows.map((r) => `seed${r.seed}:UV${r.uvMeanErr}/IoU${r.iou}`).join(' | '));
  check('自检配准全部 <2px', results.selftest.rows.length === 3 && results.selftest.rows.every((r) => r.passAlign));
  check('自检补笔 IoU 全部 >0.85', results.selftest.rows.length === 3 && results.selftest.rows.every((r) => r.passIoU));
  await sleep(1500);
  await cdp.shot('01-selftest.png');

  // ---------- 2) 档案页(首次启动自动 seed) ----------
  await cdp.eval(`location.hash='#/'`);
  await poll(() => cdp.eval(`document.querySelectorAll('.art-card').length`), { timeout: 90000, label: '档案卡片' });
  const cardCount = await cdp.eval(`document.querySelectorAll('.art-card').length`);
  const cardTitle = await cdp.eval(`document.querySelector('.card-title')?.textContent || ''`);
  check('档案页存在自动生成作品卡片', Number(cardCount) >= 1, `cards=${cardCount} title=${cardTitle}`);
  await sleep(1200);
  await cdp.shot('02-archive.png');

  // ---------- 2b) 导入与配准页(从卡片「配准」进入) ----------
  await cdp.eval(`document.querySelector('.card-actions .btn-ghost').click()`);
  await poll(() => cdp.eval(`!!document.querySelector('.import-page') && document.querySelectorAll('.slot-card').length===3`), { timeout: 30000, label: '导入页三槽位' });
  const resultCards = await cdp.eval(`document.querySelectorAll('.result-card').length`);
  const importGl = await cdp.eval(`(() => { const c = document.querySelector('.stage-gl'); return !!(c && c.width > 100 && c.height > 100); })()`);
  const sliderCount = await cdp.eval(`document.querySelectorAll('.slider').length`);
  check('导入页三个照片槽位', true);
  check('导入页显示 UV/IR 配准结果卡', Number(resultCards) === 2, `resultCards=${resultCards}`);
  check('导入页 WebGL 对比画布有尺寸', importGl === true || importGl === 'true', `gl=${importGl}`);
  check('导入页手动微调滑块齐全', Number(sliderCount) >= 4, `sliders=${sliderCount}`);
  await sleep(1500);
  await cdp.shot('02b-import.png');
  const id = await cdp.eval(`location.hash.split('/').pop()`);

  // ---------- 3) 分析页 ----------
  await cdp.eval(`location.hash='#/analyze/${id}'`);
  await poll(() => cdp.eval(`!!document.querySelector('.analyze-page') && !!document.querySelector('.metric-hero')`), { timeout: 60000, label: '分析页指标' });
  const iouText = await cdp.eval(`document.querySelector('.metric-hero-num')?.textContent || ''`);
  const glOk = await cdp.eval(`(() => { const c=document.querySelector('.stage-gl'); return !!(c && c.width>100 && c.height>100); })()`);
  check('分析页渲染且 IoU 指标显示', /^0\.\d+$/.test(iouText), `IoU=${iouText}`);
  check('分析页 WebGL 画布有尺寸', glOk === true || glOk === 'true', `gl=${glOk}`);
  await sleep(1500);
  await cdp.shot('03-analyze.png');

  // ---------- 4) 标注页 ----------
  await cdp.eval(`location.hash='#/retouch/${id}'`);
  await poll(() => cdp.eval(`document.querySelectorAll('.region-item').length`), { timeout: 45000, label: '标注区域列表' });
  const regionN = await cdp.eval(`document.querySelectorAll('.region-item').length`);
  check('标注页列出自动区域', Number(regionN) >= 5, `regions=${regionN}`);
  await sleep(1200);
  await cdp.shot('04-retouch.png');

  // ---------- 5) 清洗页 ----------
  await cdp.eval(`location.hash='#/clean/${id}'`);
  await poll(() => cdp.eval(`!!document.querySelector('.kinetics-curve') && document.querySelectorAll('.de-row').length>=1`), { timeout: 60000, label: '清洗页曲线与 ΔE' });
  const deText = await cdp.eval(`Array.from(document.querySelectorAll('.de-row strong')).map(e=>e.textContent).join('/')`);
  check('清洗页动力学曲线与 ΔE 评估', !!deText, `ΔE=${deText}`);
  await cdp.eval(`document.querySelector('.play-row .btn-primary').click()`);
  await sleep(3500);
  await cdp.shot('05-clean-playing.png');

  // ---------- 6) 报告页 ----------
  await cdp.eval(`location.hash='#/report/${id}'`);
  await poll(() => cdp.eval(`!!document.querySelector('.report-comparison-canvas')`), { timeout: 90000, label: '报告对比图' });
  const cmpSize = await cdp.eval(`(() => { const c=document.querySelector('.report-comparison-canvas'); return c ? c.width+'x'+c.height : ''; })()`);
  check('报告页生成 3×3 图层对比图', cmpSize === '1512x1314', `canvas=${cmpSize}`);
  await sleep(800);
  await cdp.shot('06-report.png');

  // 导出按钮存在性
  const exportBtns = await cdp.eval(`document.querySelectorAll('.report-actions .btn').length`);
  check('报告导出按钮齐全(PNG/CSV/JSON/HTML/打印)', Number(exportBtns) >= 5, `buttons=${exportBtns}`);

  await sleep(500);
  cdp.close();
} catch (e) {
  results.fatal = String(e && e.stack || e);
  console.error('[E2E] 致命错误:', results.fatal);
} finally {
  writeFileSync(join(OUT, 'e2e-result.json'), JSON.stringify(results, null, 2));
  console.log('[E2E] 结果写入 test-output/e2e/e2e-result.json');
  console.log('[E2E] 页面异常数:', results.exceptions.length, ' console 错误数:', results.consoleErrors.length);
  if (results.exceptions.length) console.log(results.exceptions.slice(0, 5).join('\n'));
  if (results.consoleErrors.length) console.log(results.consoleErrors.slice(0, 8).join('\n'));
  chrome.kill();
  const failed = results.steps.some((s) => !s.ok) || results.exceptions.length > 0 || !!results.fatal;
  process.exit(failed ? 1 : 0);
}
