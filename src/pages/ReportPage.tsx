import { useState } from 'react';
import { workerApi } from '../workers/workerClient';
import { useSession } from '../state/SessionContext';
import { ImageViewer } from '../components/ImageViewer';
import { imageBufferToBlob, imageBufferToDataURL } from '../utils/imageConvert';
import { SegClass, SEG_CLASS_META } from '../imaging/types';

type CompareKey = 'vis' | 'uv' | 'ir' | 'labels' | 'heatmap' | 'clean';

export function ReportPage() {
  const { session } = useSession();
  const [left, setLeft] = useState<CompareKey>('vis');
  const [right, setRight] = useState<CompareKey>('labels');
  const [cleaned, setCleaned] = useState(session.aligned.vis ?? null);
  const seg = session.segmentation;

  const ensureClean = async () => {
    const yellowing = seg?.yellowing ?? session.varnishThickness;
    if (!session.aligned.vis || !yellowing) return;
    const r = await workerApi.cleaning(session.aligned.vis, yellowing, 'medium', 8);
    setCleaned(r.image);
  };

  const imageFor = (key: CompareKey) => {
    switch (key) {
      case 'vis':
        return session.aligned.vis;
      case 'uv':
        return session.aligned.uv;
      case 'ir':
        return session.aligned.ir;
      case 'labels':
      case 'heatmap':
        return session.aligned.uv;
      case 'clean':
        return cleaned;
      default:
        return undefined;
    }
  };

  const overlayFor = (key: CompareKey) => {
    if (key === 'labels')
      return { labels: seg?.labels, contours: seg?.contours, craquelure: session.craquelure };
    if (key === 'heatmap') return { heatmap: seg?.yellowing, craquelure: session.craquelure };
    if (key === 'clean') return { texture: true, craquelure: session.craquelure };
    return undefined;
  };

  const exportImage = async (key: CompareKey) => {
    const img = imageFor(key);
    if (!img) return;
    // 简化:直接导底图(分类叠加图由前端 canvas 合成,这里导出原始模态)
    const blob = await imageBufferToBlob(img);
    download(blob, `layer-${key}-${Date.now()}.png`);
  };

  const exportReport = () => {
    const report = {
      生成时间: new Date().toISOString(),
      合成样本: session.synthetic,
      种子: session.seed,
      配准: Object.fromEntries(
        Object.entries(session.registrations).map(([k, v]) => [
          k,
          v ? { 平移X: v.shiftX, 平移Y: v.shiftY, 旋转度: v.rotationDeg, 置信度: v.confidence } : null,
        ]),
      ),
      分割统计: seg?.stats.map((s) => ({
        类别: s.label,
        面积px: s.areaPx,
        占比: s.percent,
      })),
      轮廓数量: seg?.contours.length ?? 0,
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    download(blob, `inspection-report-${Date.now()}.json`);
  };

  const options: { key: CompareKey; label: string }[] = [
    { key: 'vis', label: '可见光' },
    { key: 'uv', label: '紫外荧光' },
    { key: 'ir', label: '红外' },
    { key: 'labels', label: '分类标注' },
    { key: 'heatmap', label: '黄化热力图' },
    { key: 'clean', label: '清洗预测' },
  ];

  return (
    <div className="grid" style={{ gap: 18 }}>
      <div className="row">
        <h2 style={{ margin: 0 }}>报告导出</h2>
        <div className="spacer" />
        <button className="btn secondary" onClick={ensureClean}>生成清洗预测图</button>
        <button className="btn" onClick={exportReport}>导出 JSON 报告</button>
      </div>

      <div className="grid grid-2">
        <div className="card">
          <div className="row" style={{ marginBottom: 8 }}>
            <select value={left} onChange={(e) => setLeft(e.target.value as CompareKey)} style={{ width: 160 }}>
              {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </select>
            <div className="spacer" />
            <button className="btn secondary" style={{ padding: '4px 10px' }} onClick={() => exportImage(left)}>PNG</button>
          </div>
          <ImageViewer image={imageFor(left)} overlay={overlayFor(left)} height={360} />
        </div>
        <div className="card">
          <div className="row" style={{ marginBottom: 8 }}>
            <select value={right} onChange={(e) => setRight(e.target.value as CompareKey)} style={{ width: 160 }}>
              {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </select>
            <div className="spacer" />
            <button className="btn secondary" style={{ padding: '4px 10px' }} onClick={() => exportImage(right)}>PNG</button>
          </div>
          <ImageViewer image={imageFor(right)} overlay={overlayFor(right)} height={360} />
        </div>
      </div>

      {seg && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>分割统计表</h3>
          <table>
            <thead>
              <tr><th>类别</th><th>颜色</th><th>面积(px)</th><th>占比</th></tr>
            </thead>
            <tbody>
              {seg.stats.map((s) => (
                <tr key={s.classId}>
                  <td>
                    <span className="tag" style={{
                      background: `rgba(${SEG_CLASS_META[s.classId as SegClass]?.color.join(',') ?? '150,150,150'},0.2)`,
                    }}>
                      {s.label}
                    </span>
                  </td>
                  <td>
                    <span className="legend-dot" style={{
                      background: `rgb(${SEG_CLASS_META[s.classId as SegClass]?.color.join(',') ?? '150,150,150'})`,
                    }} />
                  </td>
                  <td className="mono">{s.areaPx.toLocaleString()}</td>
                  <td className="mono">{(s.percent * 100).toFixed(2)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
          {session.synthetic && (
            <div className="muted" style={{ fontSize: 12, marginTop: 10 }}>
              提示:这是程序生成样本,数据库中保存了像素级真值,可在「荧光分析」页查看 IoU 精度验证。
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

void imageBufferToDataURL;
