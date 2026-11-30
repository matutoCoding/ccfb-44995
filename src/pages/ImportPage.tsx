import { useState } from 'react';
import { workerApi } from '../workers/workerClient';
import { useSession } from '../state/SessionContext';
import { ImageViewer } from '../components/ImageViewer';
import { blobToImageBuffer, imageBufferToBlob } from '../utils/imageConvert';
import { newId, putArtwork, putImage } from '../storage/db';
import { ArtworkRecord, ImageKind, ImageRecord, RegistrationResult } from '../imaging/types';
import type { PageKey } from '../App';

export function ImportPage({ onNavigate }: { onNavigate: (p: PageKey) => void }) {
  const { session, set, loadSynthetic } = useSession();
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 1_000_000) + 1);
  const [size, setSize] = useState(512);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const generate = async () => {
    setBusy('正在生成测试油画(构图/清漆/补笔/龟裂/相机仿真)…');
    const { dataset } = await workerApi.generate(seed, size);
    setBusy('正在配准 UV / IR…');
    const uvReg = await workerApi.register(dataset.vis, dataset.uv, 'uv');
    const irReg = await workerApi.register(dataset.vis, dataset.ir, 'ir');

    const artworkId = newId('art');
    loadSynthetic(dataset, artworkId, dataset.vis, dataset.uv, dataset.ir);
    set({
      registrations: { uv: uvReg.result, ir: irReg.result },
      aligned: { vis: dataset.vis, uv: uvReg.aligned, ir: irReg.aligned },
      contours: [],
    });

    // 持久化
    const artwork: ArtworkRecord = {
      id: artworkId,
      title: `程序生成油画 #${seed}`,
      artist: '合成数据生成器',
      year: '19 世纪(模拟)',
      medium: '布面油彩',
      accessionNo: `SYN-${seed}`,
      note: '内置测试样本:含老化清漆、新补笔、填补层、龟裂与已知错位真值',
      dimensions: `${size} × ${size} px`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      synthetic: true,
      seed,
      thumbnail: undefined,
    };
    await putArtwork(artwork);
    const kinds: { kind: ImageKind; buf: typeof dataset.vis; reg?: RegistrationResult }[] = [
      { kind: 'vis', buf: dataset.vis },
      { kind: 'uv', buf: dataset.uv, reg: uvReg.result },
      { kind: 'ir', buf: dataset.ir, reg: irReg.result },
    ];
    for (const { kind, buf, reg } of kinds) {
      const id = newId('img');
      const rec: ImageRecord = {
        id,
        artworkId,
        kind,
        width: buf.width,
        height: buf.height,
        createdAt: Date.now(),
        blobId: id,
        registration: reg,
      };
      await putImage(rec, await imageBufferToBlob(buf));
    }
    setBusy(null);
    setMsg(`生成并配准完成:UV 误差置信度 ${uvReg.result.confidence.toFixed(2)},IR ${irReg.result.confidence.toFixed(2)}`);
  };

  const onImport = async (kind: ImageKind, file: File) => {
    setBusy(`导入 ${kind.toUpperCase()} 图像…`);
    const buf = await blobToImageBuffer(file);
    const next = { ...session.raw, [kind]: buf };
    set({ raw: next });
    if (kind === 'vis') set({ aligned: { vis: buf } });
    setBusy(null);
    setMsg(`${kind.toUpperCase()} 已载入(${buf.width}×${buf.height})`);
  };

  const register = async (kind: ImageKind) => {
    if (!session.raw.vis || !session.raw[kind]) {
      setMsg('需要先载入 VIS 与待配准图像');
      return;
    }
    setBusy(`配准 ${kind.toUpperCase()}…`);
    const adjust = session.manualAdjust[kind];
    const r = await workerApi.register(session.raw.vis, session.raw[kind]!, kind, adjust);
    set({
      registrations: { ...session.registrations, [kind]: r.result },
      aligned: { ...session.aligned, [kind]: r.aligned },
    });
    setBusy(null);
    setMsg(`${kind.toUpperCase()} 配准完成:平移(${r.result.shiftX.toFixed(2)}, ${r.result.shiftY.toFixed(2)}) 旋转 ${r.result.rotationDeg.toFixed(2)}°`);
  };

  const adjust = async (kind: ImageKind, patch: Partial<{ dx: number; dy: number; rotationDeg: number }>) => {
    const cur = session.manualAdjust[kind] ?? { dx: 0, dy: 0, rotationDeg: 0 };
    const merged = { ...cur, ...patch };
    set({ manualAdjust: { ...session.manualAdjust, [kind]: merged } });
    if (session.raw.vis && session.raw[kind]) {
      const r = await workerApi.register(session.raw.vis, session.raw[kind]!, kind, merged);
      set({
        registrations: { ...session.registrations, [kind]: r.result },
        aligned: { ...session.aligned, [kind]: r.aligned },
      });
    }
  };

  const reg = session.registrations;

  return (
    <div className="grid" style={{ gap: 18 }}>
      <h2 style={{ margin: 0 }}>图像导入与配准</h2>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>① 程序生成测试油画(含真值,可验证精度)</h3>
        <div className="row">
          <label className="field" style={{ minWidth: 160 }}>
            <span>随机种子</span>
            <input type="number" value={seed} onChange={(e) => setSeed(Number(e.target.value))} />
          </label>
          <label className="field" style={{ minWidth: 140 }}>
            <span>画面尺寸</span>
            <select value={size} onChange={(e) => setSize(Number(e.target.value))}>
              <option value={384}>384 × 384(快)</option>
              <option value={512}>512 × 512(标准)</option>
            </select>
          </label>
          <button className="btn" disabled={!!busy} onClick={generate}>
            生成并自动配准
          </button>
        </div>
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>② 或导入真实三模态照片</h3>
        <div className="grid grid-3">
          {(['vis', 'uv', 'ir'] as ImageKind[]).map((kind) => (
            <label key={kind} className="field" style={{ marginBottom: 0 }}>
              <span>{kind.toUpperCase()} {kind === 'vis' ? '可见光' : kind === 'uv' ? '紫外荧光' : '红外'}</span>
              <input
                type="file"
                accept="image/*"
                onChange={(e) => e.target.files?.[0] && onImport(kind, e.target.files[0])}
              />
            </label>
          ))}
        </div>
      </div>

      {busy && <div className="toast">{busy}</div>}
      {msg && <div className="card muted" style={{ padding: 12 }}>{msg}</div>}

      {(session.raw.uv || session.raw.ir) && (
        <div className="grid grid-3">
          {(['uv', 'ir'] as ImageKind[]).map((kind) => (
            <div className="card" key={kind}>
              <h4 style={{ margin: '0 0 10px' }}>{kind.toUpperCase()} 配准</h4>
              {reg[kind] ? (
                <div className="muted mono" style={{ fontSize: 12, lineHeight: 1.8 }}>
                  <div>平移 X: {reg[kind]!.shiftX.toFixed(3)} px</div>
                  <div>平移 Y: {reg[kind]!.shiftY.toFixed(3)} px</div>
                  <div>旋转: {reg[kind]!.rotationDeg.toFixed(3)}°</div>
                  <div>置信度: {reg[kind]!.confidence.toFixed(3)}</div>
                  <div>耗时: {reg[kind]!.elapsedMs.toFixed(0)} ms</div>
                </div>
              ) : (
                <div className="muted">尚未配准</div>
              )}
              <div style={{ margin: '12px 0' }}>
                <button className="btn secondary" onClick={() => register(kind)}>
                  {reg[kind] ? '重新自动配准' : '自动配准'}
                </button>
              </div>
              <ManualAdjust kind={kind} onAdjust={adjust} />
            </div>
          ))}
        </div>
      )}

      <div className="grid grid-3">
        {(['vis', 'uv', 'ir'] as ImageKind[]).map((kind) => (
          <div className="card" key={kind}>
            <h4 style={{ margin: '0 0 8px' }}>{kind.toUpperCase()} {kind === 'vis' ? '可见光' : kind === 'uv' ? '紫外荧光(已对齐)' : '红外(已对齐)'}</h4>
            <ImageViewer image={kind === 'vis' ? session.aligned.vis : session.aligned[kind]} height={300} />
          </div>
        ))}
      </div>

      <div className="row">
        <button className="btn" disabled={!session.aligned.uv} onClick={() => onNavigate('analysis')}>
          进入荧光分析 →
        </button>
      </div>
    </div>
  );
}

function ManualAdjust({
  kind,
  onAdjust,
}: {
  kind: ImageKind;
  onAdjust: (kind: ImageKind, patch: { dx?: number; dy?: number; rotationDeg?: number }) => void;
}) {
  const [dx, setDx] = useState(0);
  const [dy, setDy] = useState(0);
  const [rot, setRot] = useState(0);
  return (
    <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
      <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>手动微调(有错位时)</div>
      <div className="slider-row">
        <span className="muted" style={{ width: 50, fontSize: 12 }}>X {dx}px</span>
        <input type="range" min={-15} max={15} step={0.5} value={dx}
          onChange={(e) => { const v = Number(e.target.value); setDx(v); onAdjust(kind, { dx: v }); }} />
      </div>
      <div className="slider-row">
        <span className="muted" style={{ width: 50, fontSize: 12 }}>Y {dy}px</span>
        <input type="range" min={-15} max={15} step={0.5} value={dy}
          onChange={(e) => { const v = Number(e.target.value); setDy(v); onAdjust(kind, { dy: v }); }} />
      </div>
      <div className="slider-row">
        <span className="muted" style={{ width: 50, fontSize: 12 }}>旋转 {rot}°</span>
        <input type="range" min={-3} max={3} step={0.1} value={rot}
          onChange={(e) => { const v = Number(e.target.value); setRot(v); onAdjust(kind, { rotationDeg: v }); }} />
      </div>
    </div>
  );
}
