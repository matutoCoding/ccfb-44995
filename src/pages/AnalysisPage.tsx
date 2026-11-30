import { useState } from 'react';
import { workerApi } from '../workers/workerClient';
import { useSession } from '../state/SessionContext';
import { ImageViewer } from '../components/ImageViewer';
import { AccuracyMetrics, SegClass, SEG_CLASS_META } from '../imaging/types';

type ViewMode = 'raw' | 'labels' | 'heatmap';

export function AnalysisPage() {
  const { session, set } = useSession();
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<ViewMode>('labels');
  const [metrics, setMetrics] = useState<AccuracyMetrics | null>(null);
  const [gain, setGain] = useState(1);
  const seg = session.segmentation;

  const runSegment = async () => {
    if (!session.aligned.uv) return;
    setBusy(true);
    const { result } = await workerApi.segment(session.aligned.uv, gain);
    set({ segmentation: result, contours: result.contours });
    // 合成样本:立即与真值比对
    if (session.groundTruth && session.trueWarp.uv && session.trueWarp.ir) {
      const { metrics: m } = await workerApi.accuracy({
        gt: session.groundTruth,
        seg: result,
        uvReg: session.registrations.uv,
        irReg: session.registrations.ir,
        uvWarp: session.trueWarp.uv,
        irWarp: session.trueWarp.ir,
      });
      setMetrics(m);
    }
    setBusy(false);
  };

  return (
    <div className="grid" style={{ gap: 18 }}>
      <div className="row">
        <h2 style={{ margin: 0 }}>荧光分析</h2>
        <div className="spacer" />
        <label className="field" style={{ margin: 0, minWidth: 200 }}>
          <span>亮度增益(分割灵敏度)</span>
          <input
            type="range" min={0.7} max={1.4} step={0.05} value={gain}
            onChange={(e) => setGain(Number(e.target.value))}
          />
        </label>
        <button className="btn" disabled={busy || !session.aligned.uv} onClick={runSegment}>
          {seg ? '重新分割' : '执行荧光分割'}
        </button>
      </div>

      {metrics && (
        <div className="grid grid-3">
          <Metric label="配准平均误差(px)" value={metrics.registrationMeanErrorPx.toFixed(2)}
            pass={metrics.registrationMeanErrorPx < 2} passText="< 2 px" />
          <Metric label="补笔识别 IoU(硬指标)" value={metrics.retouchIoU.toFixed(3)}
            pass={metrics.retouchIoU > 0.85} passText="> 0.85" />
          <Metric label="平均 IoU(三类)" value={metrics.meanIoU.toFixed(3)}
            pass={metrics.meanIoU > 0.8} passText="> 0.8" />
        </div>
      )}

      <div className="card">
        <div className="row" style={{ marginBottom: 12 }}>
          {(['raw', 'labels', 'heatmap'] as ViewMode[]).map((v) => (
            <button key={v} className={`btn ${view === v ? '' : 'secondary'}`} onClick={() => setView(v)}>
              {v === 'raw' ? '原始荧光' : v === 'labels' ? '分类叠加' : '黄化热力图'}
            </button>
          ))}
          <div className="spacer" />
          <Legend />
        </div>
        <ImageViewer
          image={session.aligned.uv}
          height={480}
          overlay={{
            labels: view === 'labels' ? seg?.labels : null,
            heatmap: view === 'heatmap' ? seg?.yellowing : null,
            contours: view === 'labels' ? seg?.contours : undefined,
            texture: view === 'raw',
            craquelure: session.craquelure,
          }}
        />
      </div>

      {seg && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>类别面积统计</h3>
          <table>
            <thead>
              <tr><th>类别</th><th>面积(px)</th><th>占画面比例</th></tr>
            </thead>
            <tbody>
              {seg.stats
                .filter((s) => s.classId !== SegClass.Background)
                .map((s) => (
                  <tr key={s.classId}>
                    <td>
                      <span className={`tag ${s.classId === SegClass.Varnish ? 'varnish' : s.classId === SegClass.Retouch ? 'retouch' : 'filling'}`}>
                        {s.label}
                      </span>
                    </td>
                    <td className="mono">{s.areaPx.toLocaleString()}</td>
                    <td className="mono">{(s.percent * 100).toFixed(2)}%</td>
                  </tr>
                ))}
            </tbody>
          </table>
          <div className="muted" style={{ fontSize: 12, marginTop: 10 }}>
            分割耗时 {seg.elapsedMs.toFixed(0)} ms · 轮廓 {seg.contours.length} 个
          </div>
        </div>
      )}
    </div>
  );
}

function Metric({ label, value, pass, passText }: { label: string; value: string; pass: boolean; passText: string }) {
  return (
    <div className="card metric">
      <span className="label">{label}</span>
      <span className={`value ${pass ? 'pass' : 'fail'}`}>{value}</span>
      <span className={pass ? 'pass' : 'fail'} style={{ fontSize: 12 }}>
        {pass ? '✓ 达标' : '✗ 未达标'} · 目标 {passText}
      </span>
    </div>
  );
}

function Legend() {
  return (
    <div className="muted" style={{ fontSize: 12 }}>
      {[SegClass.Varnish, SegClass.Retouch, SegClass.Filling].map((c) => (
        <span key={c} style={{ marginLeft: 12 }}>
          <span className="legend-dot" style={{ background: `rgb(${SEG_CLASS_META[c].color.join(',')})` }} />
          {SEG_CLASS_META[c].label}
        </span>
      ))}
    </div>
  );
}
