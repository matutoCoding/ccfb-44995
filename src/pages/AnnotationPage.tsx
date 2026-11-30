import { useRef, useState } from 'react';
import { workerApi } from '../workers/workerClient';
import { useSession } from '../state/SessionContext';
import { ImageViewer } from '../components/ImageViewer';
import { Contour, SegClass, SEG_CLASS_META } from '../imaging/types';
import { newId } from '../storage/db';

type Tool = 'view' | 'add' | 'delete';

export function AnnotationPage() {
  const { session, set } = useSession();
  const [tool, setTool] = useState<Tool>('view');
  const [classId, setClassId] = useState<SegClass>(SegClass.Retouch);
  const [selected, setSelected] = useState<string | null>(null);
  const draft = useRef<number[]>([]);
  const [, force] = useState(0);
  const seg = session.segmentation;

  const contours = session.contours.length ? session.contours : seg?.contours ?? [];

  const persist = async (next: Contour[]) => {
    set({ contours: next });
    if (seg) {
      const { labels } = await workerApi.rasterize(next, seg.width, seg.height, new Uint8Array(seg.width * seg.height));
      set({ segmentation: { ...seg, labels, contours: next } });
    }
  };

  // 在 canvas 坐标上点击(图像与画布等宽,按显示比例换算)
  const onCanvasClick = (e: React.MouseEvent<HTMLElement>) => {
    if (tool !== 'add') return;
    const canvas = e.currentTarget.querySelector('canvas');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * canvas.width;
    const y = ((e.clientY - rect.top) / rect.height) * canvas.height;
    draft.current.push(x, y);
    force((n) => n + 1);
  };

  const finishPolygon = async () => {
    if (draft.current.length < 6) return;
    const c: Contour = {
      id: newId('ct'),
      classId,
      points: draft.current,
      areaPx: polygonArea(draft.current),
      cx: centroid(draft.current, 'x'),
      cy: centroid(draft.current, 'y'),
    };
    draft.current = [];
    await persist([...contours, c]);
    setTool('view');
  };

  const removeSelected = async () => {
    if (!selected) return;
    await persist(contours.filter((c) => c.id !== selected));
    setSelected(null);
  };

  const moveVertex = async (contourId: string, idx: number, dx: number, dy: number) => {
    const next = contours.map((c) => {
      if (c.id !== contourId) return c;
      const points = [...c.points];
      points[idx] += dx;
      points[idx + 1] += dy;
      return {
        ...c,
        points,
        areaPx: polygonArea(points),
        cx: centroid(points, 'x'),
        cy: centroid(points, 'y'),
      };
    });
    await persist(next);
  };

  const retouch = contours.filter((c) => c.classId === SegClass.Retouch);
  const filling = contours.filter((c) => c.classId === SegClass.Filling);

  return (
    <div className="grid" style={{ gap: 18 }}>
      <div className="row">
        <h2 style={{ margin: 0 }}>补笔标注</h2>
        <div className="spacer" />
        <select value={classId} onChange={(e) => setClassId(Number(e.target.value))} style={{ width: 160 }}>
          <option value={SegClass.Retouch}>新补笔</option>
          <option value={SegClass.Filling}>填补层</option>
        </select>
        <button className={`btn ${tool === 'add' ? '' : 'secondary'}`} onClick={() => setTool('add')}>
          绘制多边形
        </button>
        <button className="btn" onClick={finishPolygon} disabled={draft.current.length < 6}>
          闭合({draft.current.length / 2}点)
        </button>
        <button className={`btn ${tool === 'delete' ? 'danger' : 'secondary'}`} onClick={() => setTool(tool === 'delete' ? 'view' : 'delete')}>
          删除模式
        </button>
        <button className="btn danger" disabled={!selected} onClick={removeSelected}>
          删除选中
        </button>
      </div>

      <div className="card">
        <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
          {tool === 'add'
            ? '在图上依次点击添加顶点,至少 3 个点后点「闭合」生成标注'
            : tool === 'delete'
              ? '点击轮廓将其删除'
              : '点击轮廓选中;选中后可用下方微调按钮移动顶点'}
        </div>
        <div onClick={onCanvasClick}>
          <ImageViewer
            image={session.aligned.uv}
            height={480}
            overlay={{
              labels: seg?.labels,
              contours: [
                ...contours.map((c) => ({ points: c.points, classId: c.classId })),
                ...(draft.current.length
                  ? [{ points: draft.current, classId }]
                  : []),
              ],
              craquelure: session.craquelure,
            }}
          />
        </div>
        {/* 透明点击层用于选择/删除轮廓(简化:列出轮廓按钮选择) */}
      </div>

      <div className="grid grid-2">
        <div className="card">
          <h3 style={{ marginTop: 0 }}>
            <span className="tag retouch">新补笔</span> {retouch.length} 处
          </h3>
          <ContourTable
            contours={retouch}
            selected={selected}
            onSelect={setSelected}
            onDelete={removeSelected}
            onMove={moveVertex}
            canDelete={tool === 'delete'}
          />
        </div>
        <div className="card">
          <h3 style={{ marginTop: 0 }}>
            <span className="tag filling">填补层</span> {filling.length} 处
          </h3>
          <ContourTable
            contours={filling}
            selected={selected}
            onSelect={setSelected}
            onDelete={removeSelected}
            onMove={moveVertex}
            canDelete={tool === 'delete'}
          />
        </div>
      </div>
    </div>
  );
}

function ContourTable({
  contours,
  selected,
  onSelect,
  onDelete,
  onMove,
  canDelete,
}: {
  contours: Contour[];
  selected: string | null;
  onSelect: (id: string) => void;
  onDelete: () => void;
  onMove: (id: string, idx: number, dx: number, dy: number) => void;
  canDelete: boolean;
}) {
  if (!contours.length) return <div className="muted">无</div>;
  const total = contours.reduce((s, c) => s + c.areaPx, 0);
  return (
    <>
      <table>
        <thead>
          <tr><th>#</th><th>面积 px</th><th>质心 (x,y)</th><th></th></tr>
        </thead>
        <tbody>
          {contours.map((c, i) => (
            <tr key={c.id} style={{ background: selected === c.id ? 'var(--panel-2)' : undefined }}>
              <td>{i + 1}</td>
              <td className="mono">{c.areaPx.toLocaleString()}</td>
              <td className="mono">({c.cx.toFixed(0)}, {c.cy.toFixed(0)})</td>
              <td>
                <button className="btn secondary" style={{ padding: '3px 8px' }} onClick={() => onSelect(c.id)}>
                  选择
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>合计面积:{total.toLocaleString()} px</div>
      {selected && contours.some((c) => c.id === selected) && (
        <div className="row" style={{ marginTop: 10 }}>
          <span className="muted" style={{ fontSize: 12 }}>选中轮廓顶点微调:</span>
          {([0, 2, 4] as const).map((idx) => (
            <span key={idx} className="row" style={{ gap: 4 }}>
              <button className="btn secondary" style={{ padding: '2px 7px' }}
                onClick={() => onMove(selected, idx, -1, 0)}>←</button>
              <button className="btn secondary" style={{ padding: '2px 7px' }}
                onClick={() => onMove(selected, idx, 1, 0)}>→</button>
              <button className="btn secondary" style={{ padding: '2px 7px' }}
                onClick={() => onMove(selected, idx, 0, -1)}>↑</button>
              <button className="btn secondary" style={{ padding: '2px 7px' }}
                onClick={() => onMove(selected, idx, 0, 1)}>↓</button>
            </span>
          ))}
          {canDelete && <button className="btn danger" onClick={onDelete}>删除该轮廓</button>}
        </div>
      )}
    </>
  );
}

function polygonArea(points: number[]): number {
  let a = 0;
  for (let i = 0, j = points.length / 2 - 1; i < points.length / 2; j = i++) {
    a += (points[j * 2] + points[i * 2]) * (points[j * 2 + 1] - points[i * 2 + 1]);
  }
  return Math.abs(a / 2);
}

function centroid(points: number[], axis: 'x' | 'y'): number {
  let s = 0;
  const n = points.length / 2;
  for (let i = 0; i < n; i++) s += points[i * 2 + (axis === 'x' ? 0 : 1)];
  return s / n;
}

void SEG_CLASS_META;
