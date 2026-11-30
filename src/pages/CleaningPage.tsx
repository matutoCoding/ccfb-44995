import { useEffect, useMemo, useState } from 'react';
import { workerApi } from '../workers/workerClient';
import { useSession } from '../state/SessionContext';
import { ImageViewer } from '../components/ImageViewer';
import { SegClass, SolventType, SOLVENT_META } from '../imaging/types';

export function CleaningPage() {
  const { session } = useSession();
  const [solvent, setSolvent] = useState<SolventType>('medium');
  const [minutes, setMinutes] = useState(4);
  const [cleaned, setCleaned] = useState(session.aligned.vis ?? null);
  const [removal, setRemoval] = useState(0);
  const [busy, setBusy] = useState(false);
  const [damage, setDamage] = useState<{ image: typeof cleaned; areaPx: number } | null>(null);

  // 黄化平面:优先分割结果,否则用合成清漆厚度
  const yellowing = useMemo<Float32Array | null>(() => {
    if (session.segmentation?.yellowing) return session.segmentation.yellowing;
    return session.varnishThickness ?? null;
  }, [session.segmentation, session.varnishThickness]);

  useEffect(() => {
    let alive = true;
    if (!session.aligned.vis || !yellowing) return;
    setBusy(true);
    workerApi
      .cleaning(session.aligned.vis, yellowing, solvent, minutes)
      .then((r) => {
        if (alive) {
          setCleaned(r.image);
          setRemoval(r.removal);
          setBusy(false);
        }
      })
      .catch(() => setBusy(false));
    return () => {
      alive = false;
    };
  }, [session.aligned.vis, yellowing, solvent, minutes]);

  const runDamage = async () => {
    if (!cleaned) return;
    const contours = (session.contours.length ? session.contours : session.segmentation?.contours ?? []).filter(
      (c) => c.classId === SegClass.Retouch,
    );
    const r = await workerApi.damage(cleaned, contours, session.trueDamage ?? undefined, session.seed);
    setDamage({ image: r.image, areaPx: r.areaPx });
  };

  const steps = [1, 2, 4, 8, 12, 16];

  return (
    <div className="grid" style={{ gap: 18 }}>
      <h2 style={{ margin: 0 }}>清洗与缺损模拟</h2>

      <div className="card">
        <div className="grid grid-3">
          <label className="field">
            <span>溶剂类型</span>
            <select value={solvent} onChange={(e) => setSolvent(e.target.value as SolventType)}>
              {(['mild', 'medium', 'strong'] as SolventType[]).map((s) => (
                <option key={s} value={s}>
                  {SOLVENT_META[s].label}(最大强度 {(SOLVENT_META[s].maxStrength * 100).toFixed(0)}%)
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>作用时间:{minutes} 分钟(清漆去除 {(removal * 100).toFixed(1)}%)</span>
            <input type="range" min={0} max={20} step={0.5} value={minutes}
              onChange={(e) => setMinutes(Number(e.target.value))} />
          </label>
          <div className="row" style={{ alignItems: 'flex-end' }}>
            {steps.map((m) => (
              <button key={m} className={`btn ${minutes === m ? '' : 'secondary'}`} style={{ padding: '6px 10px' }}
                onClick={() => setMinutes(m)}>
                {m}′
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-2">
        <div className="card">
          <h4 style={{ margin: '0 0 8px' }}>清洗前(现状,含黄化清漆)</h4>
          <ImageViewer image={session.aligned.vis} height={380} />
        </div>
        <div className="card">
          <h4 style={{ margin: '0 0 8px' }}>
            清洗后预测 {busy && <span className="muted" style={{ fontSize: 12 }}>计算中…</span>}
          </h4>
          <ImageViewer image={cleaned} height={380} overlay={{ texture: true, craquelure: session.craquelure }} />
        </div>
      </div>

      <div className="card">
        <div className="row">
          <h3 style={{ margin: 0 }}>补笔去除后的底层缺损模拟</h3>
          <div className="spacer" />
          <button className="btn" onClick={runDamage}>
            模拟去除补笔
          </button>
        </div>
        <p className="muted" style={{ fontSize: 12 }}>
          基于标注的补笔区域,在其下方程序生成不规则缺损(画布底料 + 织理),用于评估修复风险。
          {session.trueDamage ? ' 当前为合成样本,缺损形状与生成真值一致。' : ''}
        </p>
        {damage && (
          <>
            <ImageViewer image={damage.image} height={380} overlay={{ texture: true, craquelure: session.craquelure}} />
            <div className="muted" style={{ marginTop: 8 }}>缺损总面积:{damage.areaPx.toLocaleString()} px</div>
          </>
        )}
      </div>
    </div>
  );
}
